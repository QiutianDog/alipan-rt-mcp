import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  expandHome,
  isPathInside,
  loadConfig,
  type AppConfig,
} from './config.js';
import { AppError, asAppError, errorEnvelope } from './errors.js';
import { SecretStore } from './secret-store.js';
import { TokenManager } from './token-manager.js';
import { AlipanApi } from './alipan-api.js';
import { DriveService, splitRemoteParent } from './drive.js';
import { JobStore, type JobRecord } from './jobs.js';
import { JobRunner } from './runner.js';
import { hashFile } from './util.js';
import { AUTH_HELP } from './auth-help.js';

export const SERVER_ID = 'alipan-rt';
export const SERVER_VERSION = '0.1.1';

export interface AppContext {
  config: AppConfig;
  secretStore: SecretStore;
  tokenManager: TokenManager;
  api: AlipanApi;
  drive: DriveService;
  jobStore: JobStore;
  runner: JobRunner;
}

export function createContext(config: AppConfig = loadConfig(), env: NodeJS.ProcessEnv = process.env): AppContext {
  const secretStore = new SecretStore(env, config.home);
  const tokenManager = new TokenManager({
    store: secretStore,
    tokenUrl: config.tokenUrl,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    timeoutMs: config.requestTimeoutMs,
  });
  const api = new AlipanApi({ baseUrl: config.apiBaseUrl, tokenManager, timeoutMs: config.requestTimeoutMs });
  const drive = new DriveService(api, config);
  fs.mkdirSync(config.home, { recursive: true, mode: 0o700 });
  const jobStore = new JobStore(path.join(config.home, 'state.sqlite'), config.account, config.driveKind);
  const runner = new JobRunner({ config, api, drive, store: jobStore });
  return { config, secretStore, tokenManager, api, drive, jobStore, runner };
}

/** 从上次中断中恢复未完成的队列：重启后继续，不新建别的 job。 */
export function resumePendingJobs(ctx: AppContext): number {
  let n = 0;
  for (const job of ctx.jobStore.listJobs(200)) {
    if (job.state === 'QUEUED' || job.state === 'TRANSFERRING' || job.state === 'VERIFYING' || job.state === 'RETRY_WAIT') {
      if (job.state !== 'QUEUED') ctx.jobStore.updateJob(job.id, { state: 'QUEUED' });
      ctx.runner.enqueue(job.id);
      n += 1;
    }
  }
  return n;
}

function ok(payload: Record<string, unknown>): CallToolResult {
  const p = { ok: true, ...payload };
  return {
    content: [{ type: 'text', text: JSON.stringify(p) }],
    structuredContent: p,
  };
}

function fail(err: unknown): CallToolResult {
  const p = errorEnvelope(err);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(p) }],
    structuredContent: p as Record<string, unknown>,
  };
}

function jobView(job: JobRecord): Record<string, unknown> {
  let details: unknown = null;
  if (job.details) {
    try {
      details = JSON.parse(job.details);
    } catch {
      details = null;
    }
  }
  return {
    job_id: job.id,
    type: job.type,
    state: job.state,
    account: job.account,
    drive_kind: job.drive_kind,
    local_path: job.local_path,
    remote_path: job.remote_path,
    size: job.size,
    bytes_done: job.bytes_done,
    attempts: job.attempts,
    file_id: job.file_id,
    upload_id: job.upload_id,
    verify: job.verify,
    message: job.message,
    details,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

export function buildServer(ctx: AppContext): McpServer {
  const server = new McpServer({ name: SERVER_ID, version: SERVER_VERSION });
  const cfg = ctx.config;

  const wrap = <T>(fn: (args: T) => Promise<CallToolResult>) => {
    return async (args: T): Promise<CallToolResult> => {
      try {
        return await fn(args);
      } catch (err) {
        return fail(err);
      }
    };
  };

  // ---------- 授权状态 ----------
  server.registerTool(
    'alipan_auth_status',
    {
      title: '阿里云盘授权状态',
      description: '查看授权状态、剩余有效秒数与盘别。不返回任何令牌。',
      inputSchema: z.object({}).strict(),
    },
    wrap(async () => {
      const base = ctx.tokenManager.getStatus();
      const payload: Record<string, unknown> = {
        configured: base.configured,
        authorized: base.authorized,
        state: base.state,
        expires_in_seconds: base.expires_in_seconds,
        drive_kind: cfg.driveKind,
        account: cfg.account,
        source: base.source.kind,
        has_access_token: base.has_access_token,
        persist_failed: base.persist_failed,
        refresh_token_required: true,
        refresh_token_help_url: AUTH_HELP.get_refresh_token_url,
        refresh_token_guide_url: AUTH_HELP.guide_url,
      };
      if (base.configured) {
        try {
          await ctx.tokenManager.getAccessToken();
          const info = await ctx.drive.getDriveInfo();
          const s2 = ctx.tokenManager.getStatus();
          payload.authorized = s2.authorized;
          payload.state = s2.state;
          payload.expires_in_seconds = s2.expires_in_seconds;
          payload.has_access_token = s2.has_access_token;
          payload.drive_available = Boolean(cfg.driveKind === 'resource' ? info.resource_drive_id : info.default_drive_id);
          payload.user_id = info.user_id ?? null;
        } catch (err) {
          const ae = asAppError(err);
          payload.authorized = false;
          payload.state = ae.code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'ERROR';
          payload.message = ae.message;
        }
      }
      return ok(payload);
    }),
  );

  // ---------- 列目录 ----------
  server.registerTool(
    'alipan_list',
    {
      title: '列出阿里云盘目录',
      description: '列出指定目录的条目、文件 ID、大小与下一页游标。path 省略时列根目录。',
      inputSchema: z
        .object({
          path: z.string().optional(),
          cursor: z.string().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .strict(),
    },
    wrap(async (args) => {
      const r = await ctx.drive.listDirectory(args.path ?? '/', args.cursor ?? '', args.limit ?? 50);
      return ok({ ...r, drive_kind: cfg.driveKind });
    }),
  );

  // ---------- 搜索 ----------
  server.registerTool(
    'alipan_search',
    {
      title: '搜索阿里云盘文件',
      description: '在 path 下按名称子串递归搜索（实现为逐目录 openFile/list，受 max_depth 限制）。',
      inputSchema: z
        .object({
          query: z.string().min(1),
          path: z.string().optional(),
          max_depth: z.number().int().min(0).max(10).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .strict(),
    },
    wrap(async (args) => {
      const r = await ctx.drive.search(args.query, {
        path: args.path ?? '/',
        maxDepth: args.max_depth ?? 3,
        limit: args.limit ?? 50,
      });
      return ok({ ...r, drive_kind: cfg.driveKind });
    }),
  );

  // ---------- 新建目录 ----------
  server.registerTool(
    'alipan_mkdir',
    {
      title: '新建阿里云盘目录',
      description: '在允许根下创建目录（缺失的父目录也会创建），返回目录 ID。',
      inputSchema: z.object({ path: z.string().min(1) }).strict(),
    },
    wrap(async (args) => {
      const r = await ctx.drive.createFolderPath(args.path);
      return ok({ ...r, drive_kind: cfg.driveKind });
    }),
  );

  // ---------- 上传 ----------
  server.registerTool(
    'alipan_upload',
    {
      title: '上传本地文件到阿里云盘',
      description:
        'dry_run=true 只预览（默认取配置，初始为 true）；dry_run=false 入队并返回 job_id。默认拒绝覆盖同名文件。可用 wait=true 等待完成。',
      inputSchema: z
        .object({
          local_path: z.string().min(1),
          remote_path: z.string().min(1),
          dry_run: z.boolean().optional(),
          wait: z.boolean().optional(),
        })
        .strict(),
    },
    wrap(async (args) => {
      const localAbs = path.resolve(expandHome(args.local_path));
      const remote = ctx.drive.assertAllowed(args.remote_path);
      const st = await fs.promises.stat(localAbs).catch(() => null);
      if (!st || !st.isFile()) throw new AppError('INVALID_ARGUMENT', `本地文件不存在或不是普通文件：${localAbs}`);
      const allowed = cfg.allowedSourceRoots.some((root) => isPathInside(root, localAbs));
      if (!allowed) throw new AppError('FORBIDDEN_PATH', `本地路径不在 allowed_source_roots 内：${localAbs}`);

      const dryRun = args.dry_run ?? cfg.dryRunDefault;
      if (dryRun) {
        let sha256: string | null = null;
        try {
          sha256 = await hashFile(localAbs, 'sha256');
        } catch {
          sha256 = null;
        }
        const preview: Record<string, unknown> = {
          dry_run: true,
          action: 'upload',
          local_path: localAbs,
          local_size: st.size,
          sha256,
          remote_path: remote,
          drive_kind: cfg.driveKind,
        };
        try {
          const parent = await ctx.drive.resolveParent(remote, { createMissing: false });
          preview.parent_exists = true;
          preview.parent_file_id = parent.parentId;
          const existing = await ctx.drive.findChild(parent.parentId, parent.name);
          preview.conflict = existing
            ? { exists: true, file_id: existing.file_id, size: existing.size ?? null }
            : null;
        } catch (err) {
          const ae = asAppError(err);
          if (ae.code === 'NOT_FOUND') preview.parent_exists = false;
          else throw err;
        }
        return ok(preview);
      }

      const job = ctx.jobStore.createJob({
        type: 'upload',
        local_path: localAbs,
        remote_path: remote,
        size: st.size,
      });
      ctx.runner.enqueue(job.id);
      if (args.wait) {
        const done = await ctx.runner.waitFor(job.id, 120_000);
        return ok({ job_id: job.id, state: done?.state ?? 'QUEUED', drive_kind: cfg.driveKind, remote_path: remote, job: done ? jobView(done) : null });
      }
      return ok({ job_id: job.id, state: 'QUEUED', drive_kind: cfg.driveKind, remote_path: remote });
    }),
  );

  // ---------- 下载 ----------
  server.registerTool(
    'alipan_download',
    {
      title: '下载阿里云盘文件',
      description: '入队下载到 download_root 内的本地路径（默认同目录同名）。成功后核对大小与可用摘要。',
      inputSchema: z
        .object({
          remote_path: z.string().min(1),
          local_path: z.string().optional(),
          wait: z.boolean().optional(),
        })
        .strict(),
    },
    wrap(async (args) => {
      const remote = ctx.drive.assertAllowed(args.remote_path);
      const root = cfg.downloadRoot;
      let dest: string;
      if (args.local_path) dest = path.resolve(expandHome(args.local_path));
      else dest = path.join(root, path.posix.basename(remote));
      if (!isPathInside(root, dest)) throw new AppError('FORBIDDEN_PATH', `本地下载目标必须在 download_root 内：${root}`);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });

      const job = ctx.jobStore.createJob({ type: 'download', local_path: dest, remote_path: remote, size: null });
      ctx.runner.enqueue(job.id);
      if (args.wait) {
        const done = await ctx.runner.waitFor(job.id, 120_000);
        return ok({ job_id: job.id, state: done?.state ?? 'QUEUED', drive_kind: cfg.driveKind, remote_path: remote, local_path: dest, job: done ? jobView(done) : null });
      }
      return ok({ job_id: job.id, state: 'QUEUED', drive_kind: cfg.driveKind, remote_path: remote, local_path: dest });
    }),
  );

  // ---------- 移动 ----------
  server.registerTool(
    'alipan_move',
    {
      title: '移动/重命名阿里云盘文件',
      description: '把 remote_path 移动到 destination_path（同目录即重命名）。默认拒绝覆盖同名目标。',
      inputSchema: z
        .object({ remote_path: z.string().min(1), destination_path: z.string().min(1), dry_run: z.boolean().optional() })
        .strict(),
    },
    wrap(async (args) => {
      const src = await ctx.drive.resolvePath(args.remote_path);
      if (src.isRoot) throw new AppError('INVALID_ARGUMENT', '不能移动根目录');
      const destPath = ctx.drive.assertAllowed(args.destination_path);
      if (destPath === src.path) throw new AppError('INVALID_ARGUMENT', '源路径与目标路径相同');
      const { parentPath, name } = splitRemoteParent(destPath);
      const parent = await ctx.drive.resolvePath(parentPath);
      if (!parent.isRoot && parent.item?.type !== 'folder') throw new AppError('INVALID_ARGUMENT', '目标父路径不是目录');
      const existing = await ctx.drive.findChild(parent.fileId, name);
      if (existing && existing.file_id !== src.fileId) throw new AppError('CONFLICT', `目标已存在：${destPath}`);
      if (args.dry_run) return ok({ dry_run: true, action: 'move', from: src.path, to: destPath, file_id: src.fileId });
      const driveId = await ctx.drive.getDriveId();
      const req: {
        drive_id: string;
        file_id: string;
        to_parent_file_id: string;
        new_name?: string;
        check_name_mode: 'refuse';
      } = { drive_id: driveId, file_id: src.fileId, to_parent_file_id: parent.fileId, check_name_mode: 'refuse' };
      if (name !== src.name) req.new_name = name;
      const r = await ctx.api.move(req);
      return ok({ ok: true, moved: true, from: src.path, to: destPath, file_id: r.file_id ?? src.fileId });
    }),
  );

  // ---------- 回收站：预览 + 确认 ----------
  const makeTrashPreview = async (remotePath: string): Promise<Record<string, unknown>> => {
    const resolved = await ctx.drive.resolvePath(remotePath);
    if (resolved.isRoot) throw new AppError('INVALID_ARGUMENT', '不能把根目录移入回收站');
    const driveId = await ctx.drive.getDriveId();
    const ticket = ctx.jobStore.createTrashTicket({
      drive_id: driveId,
      file_id: resolved.fileId,
      path: resolved.path,
      name: resolved.name ?? '',
      size: resolved.item?.size ?? null,
      type: resolved.item?.type ?? null,
      operator: process.env.USER ?? 'local',
      ttlMs: cfg.trashTicketTtlMs,
    });
    return {
      requires_confirmation: true,
      operation_id: ticket.operation_id,
      expires_at: ticket.expires_at,
      target: {
        path: ticket.path,
        name: ticket.name,
        file_id: ticket.file_id,
        size: ticket.size,
        type: ticket.type,
        drive_kind: cfg.driveKind,
      },
      message: '预览已生成：请让用户在可信客户端确认后，用 alipan_trash(operation_id) 执行移入回收站。',
    };
  };

  server.registerTool(
    'alipan_trash_preview',
    {
      title: '预览移入回收站',
      description: '返回待确认操作 ID 与目标详情（不执行删除）。默认删除语义为移入回收站。',
      inputSchema: z.object({ remote_path: z.string().min(1) }).strict(),
    },
    wrap(async (args) => ok(await makeTrashPreview(args.remote_path))),
  );

  server.registerTool(
    'alipan_delete',
    {
      title: '移入回收站（第一步：预览）',
      description: 'alipan_delete 的默认语义是移入回收站，且必须先预览：本工具返回 operation_id，确认后调用 alipan_trash。',
      inputSchema: z.object({ remote_path: z.string().min(1) }).strict(),
    },
    wrap(async (args) => ok(await makeTrashPreview(args.remote_path))),
  );

  server.registerTool(
    'alipan_trash',
    {
      title: '执行移入回收站',
      description: '仅执行已通过 alipan_trash_preview 签发、未过期且未使用过的 operation_id。执行前再次核对文件身份。',
      inputSchema: z.object({ operation_id: z.string().min(1) }).strict(),
    },
    wrap(async (args) => {
      const ticket = ctx.jobStore.getTrashTicket(args.operation_id);
      if (!ticket) throw new AppError('TICKET_NOT_FOUND', 'operation_id 不存在');
      if (ticket.consumed_at) throw new AppError('TICKET_USED', 'operation_id 已使用');
      if (Date.parse(ticket.expires_at) <= Date.now()) throw new AppError('TICKET_EXPIRED', 'operation_id 已过期');
      let now;
      try {
        now = await ctx.drive.resolvePath(ticket.path);
      } catch {
        throw new AppError('TICKET_STALE', '目标已不存在，operation_id 失效');
      }
      if (now.fileId !== ticket.file_id || (ticket.size !== null && Number(now.item?.size ?? -1) !== Number(ticket.size))) {
        throw new AppError('TICKET_STALE', '目标身份已变化，operation_id 失效');
      }
      await ctx.api.trash({ drive_id: ticket.drive_id, file_id: ticket.file_id });
      ctx.jobStore.markTrashTicketConsumed(ticket.operation_id);
      return ok({ state: 'TRASHED', operation_id: ticket.operation_id, file_id: ticket.file_id, path: ticket.path });
    }),
  );

  // ---------- 作业 ----------
  server.registerTool(
    'alipan_job_status',
    {
      title: '查看作业状态',
      description: '按 job_id 查看上传/下载作业的状态、进度与校验结果。',
      inputSchema: z.object({ job_id: z.string().min(1) }).strict(),
    },
    wrap(async (args) => {
      const job = ctx.jobStore.getJob(args.job_id);
      if (!job) throw new AppError('JOB_NOT_FOUND', `job 不存在：${args.job_id}`);
      const parts = ctx.jobStore.getParts(job.id);
      return ok({ ...jobView(job), parts: parts.length, parts_done: parts.filter((p) => p.state === 'done').length });
    }),
  );

  server.registerTool(
    'alipan_job_retry',
    {
      title: '重试已失败作业',
      description: '把 FAILED / RETRY_WAIT / AUTH_REQUIRED 的作业重新入队（保留原 job_id，不新建重复文件）。',
      inputSchema: z.object({ job_id: z.string().min(1) }).strict(),
    },
    wrap(async (args) => {
      const job = ctx.jobStore.getJob(args.job_id);
      if (!job) throw new AppError('JOB_NOT_FOUND', `job 不存在：${args.job_id}`);
      if (!['FAILED', 'RETRY_WAIT', 'AUTH_REQUIRED'].includes(job.state)) {
        throw new AppError('JOB_NOT_RETRYABLE', `状态 ${job.state} 不允许重试`);
      }
      ctx.jobStore.updateJob(job.id, { state: 'QUEUED', message: null });
      ctx.runner.enqueue(job.id);
      return ok({ job_id: job.id, state: 'QUEUED' });
    }),
  );

  server.registerTool(
    'alipan_job_list',
    {
      title: '列出最近作业',
      description: '列出最近的作业记录（按创建时间倒序）。',
      inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
    },
    wrap(async (args) => ok({ jobs: ctx.jobStore.listJobs(args.limit ?? 20).map(jobView) })),
  );

  return server;
}
