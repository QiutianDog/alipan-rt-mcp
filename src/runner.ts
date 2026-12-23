import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { AppError, asAppError } from './errors.js';
import type { AppConfig } from './config.js';
import type { AlipanApi, PartInfo } from './alipan-api.js';
import type { DriveService } from './drive.js';
import type { JobRecord, JobStore } from './jobs.js';
import { hashFile, sleep } from './util.js';
import { logger, redactText } from './logger.js';

export const TERMINAL_STATES: ReadonlySet<string> = new Set([
  'VERIFIED',
  'SIZE_ONLY',
  'CONFLICT',
  'FAILED',
  'NEEDS_REVIEW',
  'AUTH_REQUIRED',
]);

export function isTerminalState(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

function jitter(ms: number): number {
  return Math.max(0, Math.round(ms + (Math.random() - 0.5) * ms * 0.3));
}

function jobDetails(job: JobRecord): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(job.details ?? '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Old or incomplete job metadata cannot establish a resume identity. */ }
  return {};
}

async function localStat(filePath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function retryTransient<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const ae = asAppError(err);
      if (!ae.retryable || i === attempts) throw err;
      let delay = Math.min(8000, 250 * 2 ** (i - 1));
      const ra = ae.details?.retry_after_sec;
      if (typeof ra === 'number' && ra > 0) delay = Math.min(60000, ra * 1000);
      logger.warn('transient error, retrying', { code: ae.code, attempt: i, delay_ms: delay });
      await sleep(jitter(delay));
    }
  }
  throw lastErr;
}

async function readSlice(filePath: string, offset: number, length: number): Promise<Buffer> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    if (bytesRead !== length) {
      throw new AppError('NEEDS_REVIEW', `读取分片时字节数不足：期望 ${length} 实际 ${bytesRead}`);
    }
    return buf;
  } finally {
    await fh.close();
  }
}

async function putPart(uploadUrl: string, buf: Buffer, timeoutMs: number): Promise<void> {
  // 签名 URL 使用独立请求：绝不携带 AT / RT / Cookie。
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'content-length': String(buf.length) },
    body: buf,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  // 部分对象存储对重复分片返回 409，按 AList 驱动逻辑同样视为成功。
  if (!res.ok && res.status !== 409) {
    let detail = '';
    try {
      detail = redactText((await res.text()).slice(0, 500));
    } catch {
      /* ignore */
    }
    throw new AppError('API_ERROR', `分片 PUT 失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`, {
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  // 释放响应体
  try {
    await res.arrayBuffer();
  } catch {
    /* ignore */
  }
}

export interface RunnerOptions {
  config: AppConfig;
  api: AlipanApi;
  drive: DriveService;
  store: JobStore;
}

export class JobRunner {
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private pumping = false;
  private readonly waiters = new Map<string, Array<(j: JobRecord | null) => void>>();

  constructor(private readonly opts: RunnerOptions) {}

  enqueue(jobId: string): void {
    if (this.queued.has(jobId)) return;
    this.queued.add(jobId);
    this.queue.push(jobId);
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift() as string;
        this.queued.delete(id);
        try {
          await this.runJob(id);
        } catch (err) {
          logger.error('runner unexpected error', { job_id: id, code: asAppError(err).code });
        }
        this.notify(id);
      }
    } finally {
      this.pumping = false;
    }
  }

  private notify(id: string): void {
    const list = this.waiters.get(id);
    if (!list) return;
    const job = this.opts.store.getJob(id);
    if (job && isTerminalState(job.state)) {
      for (const fn of list) fn(job);
      this.waiters.delete(id);
    }
  }

  async waitFor(jobId: string, timeoutMs = 60_000): Promise<JobRecord | null> {
    const first = this.opts.store.getJob(jobId);
    if (first && isTerminalState(first.state)) return first;
    return await new Promise<JobRecord | null>((resolve) => {
      const timer = setTimeout(() => {
        const arr = this.waiters.get(jobId);
        if (arr) {
          const i = arr.indexOf(handler);
          if (i >= 0) arr.splice(i, 1);
        }
        resolve(this.opts.store.getJob(jobId));
      }, timeoutMs);
      const handler = (j: JobRecord | null): void => {
        clearTimeout(timer);
        resolve(j);
      };
      const arr = this.waiters.get(jobId) ?? [];
      arr.push(handler);
      this.waiters.set(jobId, arr);
    });
  }

  private fail(job: JobRecord, err: unknown): void {
    const ae = asAppError(err);
    let state: JobRecord['state'] = 'FAILED';
    if (ae.code === 'AUTH_REQUIRED') state = 'AUTH_REQUIRED';
    else if (ae.retryable || ae.code === 'RATE_LIMITED' || ae.code === 'NETWORK' || ae.code === 'TIMEOUT') state = 'RETRY_WAIT';
    else if (ae.code === 'CONFLICT') state = 'CONFLICT';
    else if (ae.code === 'NEEDS_REVIEW') state = 'NEEDS_REVIEW';
    const current = this.opts.store.getJob(job.id) ?? job;
    this.opts.store.updateJob(job.id, {
      state,
      message: ae.message,
      details: JSON.stringify({ ...jobDetails(current), ...ae.details, code: ae.code, retryable: ae.retryable }),
    });
    logger.warn('job failed', { job_id: job.id, code: String(ae.code), state });
  }

  async runJob(jobId: string): Promise<void> {
    const job = this.opts.store.getJob(jobId);
    if (!job) return;
    if (isTerminalState(job.state) && job.state !== 'FAILED' && job.state !== 'AUTH_REQUIRED') return;
    try {
      if (job.type === 'upload') await this.runUpload(job);
      else await this.runDownload(job);
    } catch (err) {
      this.fail(job, err);
    }
  }

  private async runUpload(job: JobRecord): Promise<void> {
    const store = this.opts.store;
    const local = job.local_path;
    const remote = job.remote_path;
    if (!local || !remote) throw new AppError('INVALID_ARGUMENT', '上传任务缺少路径');

    const st = await fs.promises.stat(local).catch(() => null);
    if (!st || !st.isFile()) throw new AppError('NEEDS_REVIEW', '源文件不存在或不是普通文件');
    if (job.size !== null && st.size !== job.size) {
      throw new AppError('NEEDS_REVIEW', '源文件大小已变化，已中止，禁止把两个版本拼在一起');
    }

    const sha = job.sha256 ?? (await hashFile(local, 'sha256'));
    const driveId = await this.opts.drive.getDriveId();
    store.updateJob(job.id, {
      state: 'TRANSFERRING',
      drive_id: driveId,
      sha256: sha,
      attempts: job.attempts + 1,
      message: null,
      details: null,
    });

    const parent = await this.opts.drive.resolveParent(remote, { createMissing: this.opts.config.autoCreateDirs });
    const chunkSize = this.opts.config.chunkSize;
    const partCount = st.size === 0 ? 0 : Math.ceil(st.size / chunkSize);
    if (partCount > 10000) {
      throw new AppError('INVALID_ARGUMENT', `文件过大：${partCount} 片超过上限 10000，请调大 chunk 配置`);
    }

    let fileId = job.file_id;
    let uploadId = job.upload_id;

    if (!fileId || !uploadId) {
      const existing = await this.opts.drive.findChild(parent.parentId, parent.name);
      if (existing) {
        store.updateJob(job.id, {
          state: 'CONFLICT',
          message: '同名文件已存在，拒绝覆盖',
          details: JSON.stringify({ existing_file_id: existing.file_id, existing_size: existing.size ?? null }),
        });
        return;
      }
      const createBody: Record<string, unknown> = {
        drive_id: driveId,
        parent_file_id: parent.parentId,
        name: parent.name,
        type: 'file',
        check_name_mode: 'refuse',
        size: st.size,
      };
      if (partCount > 0) {
        createBody.part_info_list = Array.from({ length: partCount }, (_, i) => ({ part_number: i + 1 }));
      }
      let created;
      try {
        created = await this.opts.api.createFile(createBody as never);
      } catch (err) {
        const ae = asAppError(err);
        if (ae.code === 'CONFLICT') {
          store.updateJob(job.id, { state: 'CONFLICT', message: '同名文件已存在，拒绝覆盖' });
          return;
        }
        throw err;
      }
      if (!created.file_id || !created.upload_id) {
        throw new AppError('API_ERROR', 'openFile/create 响应缺少 file_id 或 upload_id');
      }
      fileId = created.file_id;
      uploadId = created.upload_id;
      store.updateJob(job.id, { file_id: fileId, upload_id: uploadId });
    }

    if (partCount > 0) {
      const parts = Array.from({ length: partCount }, (_, i) => ({
        part_number: i + 1,
        offset: i * chunkSize,
        length: Math.min(chunkSize, st.size - i * chunkSize),
      }));
      store.insertParts(job.id, parts);
      const pending = store.getParts(job.id).filter((p) => p.state !== 'done');
      if (pending.length > 0) {
        const urlResp = await this.opts.api.getUploadUrl({
          drive_id: driveId,
          file_id: fileId,
          upload_id: uploadId,
          part_info_list: pending.map((p) => ({ part_number: p.part_number })),
        });
        const urlByPart = new Map<number, string>();
        for (const pi of (urlResp.part_info_list ?? []) as PartInfo[]) {
          if (pi && typeof pi.part_number === 'number' && typeof pi.upload_url === 'string') {
            urlByPart.set(pi.part_number, pi.upload_url);
          }
        }
        const concurrency = Math.max(1, Math.min(this.opts.config.partConcurrency, pending.length));
        let cursor = 0;
        const worker = async (): Promise<void> => {
          for (;;) {
            const p = pending[cursor++];
            if (!p) return;
            const url = urlByPart.get(p.part_number);
            if (!url) throw new AppError('API_ERROR', `getUploadUrl 未返回第 ${p.part_number} 片的 upload_url`);
            const buf = await readSlice(local, p.offset, p.length);
            await retryTransient(() => putPart(url, buf, this.opts.config.requestTimeoutMs));
            store.markPartDone(job.id, p.part_number);
            store.updateJob(job.id, { bytes_done: store.doneBytes(job.id) });
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
      }
    }

    await this.opts.api.completeUpload({ drive_id: driveId, file_id: fileId, upload_id: uploadId });

    await this.verifyAfterUpload(job, driveId, parent.parentId, parent.name, fileId, st.size, sha, local);
  }

  private async verifyAfterUpload(
    job: JobRecord,
    driveId: string,
    parentId: string,
    name: string,
    fileId: string,
    size: number,
    sha256: string,
    localPath: string,
  ): Promise<void> {
    const store = this.opts.store;
    store.updateJob(job.id, { state: 'VERIFYING' });
    const items = await this.opts.drive.listAll(parentId);
    const found = items.find((x) => x.file_id === fileId) ?? items.find((x) => x.name === name);
    if (!found) throw new AppError('NEEDS_REVIEW', '完成上传后重新列目录未找到该文件');

    const sizeOk = Number(found.size ?? -1) === size;
    const hashName = (found.content_hash_name ?? '').toLowerCase();
    let hashOk = false;
    if (found.content_hash && (hashName === 'sha256' || hashName === 'sha1')) {
      const localHash = hashName === 'sha1' ? await hashFile(localPath, 'sha1') : sha256;
      hashOk = localHash.toLowerCase() === String(found.content_hash).toLowerCase();
    }

    if (sizeOk && hashOk) {
      store.updateJob(job.id, {
        state: 'VERIFIED',
        bytes_done: size,
        message: null,
        details: JSON.stringify({ verify: 'content_hash', content_hash_name: hashName, file_id: found.file_id, size: found.size }),
      });
      return;
    }
    if (sizeOk && !found.content_hash) {
      if (this.opts.config.verifyMode === 'strong') {
        const urlResp = await this.opts.api.getDownloadUrl({ drive_id: driveId, file_id: fileId });
        if (!urlResp.url) throw new AppError('NEEDS_REVIEW', '强校验：未能取得下载地址');
        const ok = await this.downloadHashMatches(urlResp.url, sha256);
        if (ok) {
          store.updateJob(job.id, {
            state: 'VERIFIED',
            bytes_done: size,
            message: null,
            details: JSON.stringify({ verify: 'download_sha256', file_id: found.file_id, size: found.size }),
          });
          return;
        }
        throw new AppError('NEEDS_REVIEW', '强校验失败：下载内容 SHA-256 不一致');
      }
      store.updateJob(job.id, {
        state: 'SIZE_ONLY',
        bytes_done: size,
        message: '只有大小可核对（无同算法摘要）',
        details: JSON.stringify({ verify: 'size_only', file_id: found.file_id, size: found.size }),
      });
      return;
    }
    if (sizeOk && found.content_hash && !hashOk) {
      throw new AppError('NEEDS_REVIEW', '校验失败：内容摘要不一致');
    }
    throw new AppError('NEEDS_REVIEW', `校验失败：大小不一致（期望 ${size}，实际 ${String(found.size)}）`);
  }

  private async withDownloadResponse<T>(
    url: string,
    headers: Record<string, string>,
    consume: (response: Response, signal: AbortSignal, touch: () => void) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const idleMs = this.opts.config.downloadIdleTimeoutMs ?? 60_000;
    const totalMs = this.opts.config.downloadTotalTimeoutMs ?? 0;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let response: Response | undefined;
    const touch = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new AppError('TIMEOUT', '下载连续无数据，等待重试', { retryable: true })), idleMs);
      idleTimer.unref();
    };
    touch();
    if (totalMs > 0) {
      totalTimer = setTimeout(() => controller.abort(new AppError('TIMEOUT', '下载达到配置的总传输时限', { retryable: true })), totalMs);
      totalTimer.unref();
    }
    try {
      // Signed URLs use only transfer headers, never API credentials.
      response = await fetch(url, { redirect: 'follow', headers: { 'accept-encoding': 'identity', ...headers }, signal: controller.signal });
      touch();
      return await consume(response, controller.signal, touch);
    } catch (err) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (err instanceof TypeError || ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET'].includes(String((err as NodeJS.ErrnoException)?.code))) {
        throw new AppError('NETWORK', '下载连接中断，等待重试', { retryable: true });
      }
      throw err;
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }

  private async downloadHashMatches(url: string, expectedSha256: string): Promise<boolean> {
    return this.withDownloadResponse(url, {}, async (res, signal, touch) => {
      if (res.status !== 200) throw new AppError('API_ERROR', `强校验下载失败（HTTP ${res.status}）`, { retryable: res.status >= 500 || res.status === 429 });
      const h = createHash('sha256');
      if (res.body) {
        for await (const chunk of Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>, { signal })) {
          touch();
          h.update(chunk as Buffer);
        }
      }
      return h.digest('hex') === expectedSha256;
    });
  }

  private async runDownload(job: JobRecord): Promise<void> {
    const store = this.opts.store;
    if (!job.remote_path || !job.local_path) throw new AppError('INVALID_ARGUMENT', '下载任务缺少路径');
    store.updateJob(job.id, { state: 'TRANSFERRING', attempts: job.attempts + 1, message: null });
    const remote = await this.opts.drive.resolvePath(job.remote_path);
    if (remote.isRoot || remote.item?.type !== 'file') throw new AppError('INVALID_ARGUMENT', '只能下载文件，不能下载目录');
    if (!remote.item?.file_id) throw new AppError('NOT_FOUND', '远端文件缺少 file_id');
    const driveId = await this.opts.drive.getDriveId();
    const size = remote.item.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new AppError('NEEDS_REVIEW', '远端文件大小缺失或无效');
    const finalPath = job.local_path;
    const tmpPath = `${finalPath}.part-${job.id}`;
    await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
    if (await localStat(finalPath)) throw new AppError('CONFLICT', '本地目标已存在，拒绝覆盖');
    const partial = await localStat(tmpPath);
    if (partial?.isSymbolicLink()) throw new AppError('FORBIDDEN_PATH', '下载临时文件不能是符号链接');
    const snapshot: Record<string, unknown> = {
      file_id: remote.item.file_id, drive_id: driveId, size,
      content_hash_name: remote.item.content_hash_name?.toLowerCase() ?? null,
      content_hash: remote.item.content_hash?.toLowerCase() ?? null,
      updated_at: remote.item.updated_at ?? null,
    };
    const saved = jobDetails(job).download_snapshot;
    let offset = 0;
    if (partial?.isFile() && saved && typeof saved === 'object') {
      const previous = saved as Record<string, unknown>;
      const matches = Object.keys(snapshot).every((key) => {
        const before = String(previous[key] ?? '');
        const after = String(snapshot[key] ?? '');
        return key.startsWith('content_hash') ? before.toLowerCase() === after : before === after;
      });
      if (!matches) throw new AppError('NEEDS_REVIEW', '远端文件身份已变化，保留临时文件并停止续传');
      if (partial.size > size) throw new AppError('NEEDS_REVIEW', '临时文件大于远端文件，停止续传');
      offset = partial.size;
    } else if (partial?.isFile()) {
      // Discard untrusted legacy bytes BEFORE binding this path to a new snapshot.
      // A failed URL request must not make a later retry trust the old contents.
      await fs.promises.truncate(tmpPath, 0);
    }
    const details = { download_snapshot: snapshot, local_path: finalPath, size };
    store.updateJob(job.id, { size, file_id: remote.item.file_id, drive_id: driveId, bytes_done: offset, verify: null, details: JSON.stringify(details) });

    if (!partial?.isFile() || offset < size || !saved) {
      const urlResp = await this.opts.api.getDownloadUrl({ drive_id: driveId, file_id: remote.item.file_id, expire_sec: 14400 });
      if (!urlResp.url) throw new AppError('API_ERROR', 'getDownloadUrl 未返回 url');
      await this.withDownloadResponse(urlResp.url, offset > 0 ? { Range: `bytes=${offset}-` } : {}, async (res, signal, touch) => {
        let responseEnd = size;
        if (res.status === 206) {
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
          const [start = NaN, end = NaN, total = NaN] = match ? match.slice(1).map(Number) : [];
          if (![start, end, total].every(Number.isSafeInteger) || start !== offset || total !== size || end < start || end >= total) {
            throw new AppError('NEEDS_REVIEW', 'Content-Range 与下载快照不匹配，停止续传');
          }
          responseEnd = end + 1;
        } else if (res.status === 200) {
          // A server ignoring Range sent the whole file: safely restart, never append.
          offset = 0;
          store.updateJob(job.id, { bytes_done: 0 });
        } else if (res.status === 416) {
          throw new AppError('NEEDS_REVIEW', '远端拒绝临时文件对应的范围，停止续传');
        } else {
          throw new AppError('API_ERROR', `下载 GET 失败（HTTP ${res.status}）`, { retryable: res.status >= 500 || res.status === 429 });
        }
        if (!res.body) throw new AppError('API_ERROR', '下载响应没有 body');
        let written = offset;
        let lastProgress = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            written += chunk.length;
            if (written > responseEnd) return callback(new AppError('NEEDS_REVIEW', '下载数据超过远端声明的范围'));
            touch();
            if (Date.now() - lastProgress >= 1000) {
              store.updateJob(job.id, { bytes_done: written });
              lastProgress = Date.now();
            }
            callback(null, chunk);
          },
        });
        try {
          await pipeline(
            Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>, { signal }),
            counter,
            fs.createWriteStream(tmpPath, { flags: offset > 0 ? 'a' : 'w' }),
            { signal },
          );
        } finally {
          const actual = await localStat(tmpPath);
          store.updateJob(job.id, { bytes_done: actual?.isFile() ? actual.size : 0 });
        }
        if (written !== responseEnd || written !== size) throw new AppError('NETWORK', '下载内容尚未完整，保留进度等待续传', { retryable: true });
      });
    }

    store.updateJob(job.id, { state: 'VERIFYING' });
    const actualSize = (await fs.promises.stat(tmpPath)).size;
    if (actualSize !== size) throw new AppError('NEEDS_REVIEW', `下载大小不一致：期望 ${size} 实际 ${actualSize}`);
    const hn = snapshot.content_hash_name as string | null;
    let actualHash: string | null = null;
    const canVerify = Boolean(snapshot.content_hash && (hn === 'sha256' || hn === 'sha1'));
    if (canVerify) {
      actualHash = await hashFile(tmpPath, hn as 'sha256' | 'sha1');
      if (actualHash.toLowerCase() !== snapshot.content_hash) {
        throw new AppError('NEEDS_REVIEW', '下载内容摘要不匹配，未发布最终文件', {
          details: { content_hash_name: hn, expected_hash: snapshot.content_hash, actual_hash: actualHash },
        });
      }
    }

    try {
      // Same-directory hard-link publication is atomic and never overwrites a target.
      await fs.promises.link(tmpPath, finalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new AppError('CONFLICT', '本地目标已存在，拒绝覆盖');
      throw err;
    }
    await fs.promises.unlink(tmpPath).catch((err: NodeJS.ErrnoException) => {
      logger.warn('download temporary link cleanup failed', { job_id: job.id, code: err.code ?? 'UNKNOWN' });
    });
    store.updateJob(job.id, {
      state: canVerify ? 'VERIFIED' : 'SIZE_ONLY',
      size,
      bytes_done: size,
      verify: canVerify ? 'content_hash' : 'size_only',
      details: JSON.stringify({ ...details, verify: canVerify ? 'content_hash' : 'size_only', content_hash_name: hn, actual_hash: actualHash }),
      message: canVerify ? null : '只有大小可核对（无可比较的远端摘要）',
    });
  }
}
