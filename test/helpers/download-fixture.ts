import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { JobStore } from '../../src/jobs.js';
import { JobRunner } from '../../src/runner.js';
import type { FileItem, AlipanApi } from '../../src/alipan-api.js';
import type { DriveService } from '../../src/drive.js';

export function downloadFixture(
  item: Partial<FileItem> = {},
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'alipan-download-')),
) {
  const config = Object.assign(loadConfig({ ALIPAN_RT_HOME: path.join(root, 'home') }), {
    requestTimeoutMs: 25,
    downloadIdleTimeoutMs: 60_000,
    downloadTotalTimeoutMs: 0,
  });
  const remote: FileItem = {
    file_id: 'remote-file', name: 'file.bin', type: 'file', size: 6,
    updated_at: '2026-01-01T00:00:00.000Z', ...item,
  };
  const store = new JobStore(path.join(root, 'jobs.sqlite'), 'test', 'resource');
  const finalPath = path.join(root, 'file.bin');
  const job = store.createJob({ type: 'download', local_path: finalPath, remote_path: '/file.bin', size: null });
  const partPath = `${finalPath}.part-${job.id}`;
  const api = { getDownloadUrl: async () => ({ url: 'https://download.invalid/file.bin' }) } as unknown as AlipanApi;
  const drive = {
    getDriveId: async () => 'drive-test',
    resolvePath: async () => ({ path: '/file.bin', fileId: remote.file_id, parentId: 'root', name: remote.name, isRoot: false, item: remote }),
  } as unknown as DriveService;
  const runner = new JobRunner({ config, api, drive, store });
  const snapshot = () => ({
    file_id: remote.file_id, drive_id: 'drive-test', size: remote.size,
    content_hash_name: remote.content_hash_name ?? null,
    content_hash: remote.content_hash ?? null, updated_at: remote.updated_at ?? null,
  });
  return {
    root, config, remote, store, finalPath, partPath, job, runner, snapshot,
    seedPart(content: string, savedSnapshot: Record<string, unknown> | null = snapshot()) {
      fs.writeFileSync(partPath, content);
      store.updateJob(job.id, {
        state: 'RETRY_WAIT', bytes_done: Buffer.byteLength(content),
        details: savedSnapshot ? JSON.stringify({ download_snapshot: savedSnapshot }) : null,
      });
    },
    current: () => store.getJob(job.id)!,
    async run() { await runner.runJob(job.id); return store.getJob(job.id)!; },
    cleanup() { store.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

// Respect the request's abort signal, as fetch does, but keep all bytes local.
export function timedDownload(chunks: Array<{ after: number; text: string }>, signal?: AbortSignal | null): Response {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let index = 0;
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let ended = false;
      const finish = (error?: unknown) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) controller.error(error); else controller.close();
      };
      const onAbort = () => finish(signal?.reason ?? new Error('aborted'));
      stop = () => finish();
      const next = () => {
        const chunk = chunks[index++];
        if (!chunk) return finish();
        timer = setTimeout(() => { controller.enqueue(Buffer.from(chunk.text)); next(); }, chunk.after);
      };
      if (signal?.aborted) onAbort();
      else { signal?.addEventListener('abort', onAbort, { once: true }); next(); }
    },
    cancel() { stop(); },
  });
  return new Response(body);
}
