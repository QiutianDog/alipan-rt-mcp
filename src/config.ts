import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from './errors.js';

export interface AppConfig {
  home: string;
  account: string;
  driveKind: 'resource' | 'default';
  allowedSourceRoots: string[];
  downloadRoot: string;
  allowedRemoteRoots: string[];
  chunkSize: number;
  partConcurrency: number;
  dryRunDefault: boolean;
  verifyMode: 'standard' | 'strong';
  requestTimeoutMs: number;
  downloadIdleTimeoutMs: number;
  downloadTotalTimeoutMs: number;
  apiBaseUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  autoCreateDirs: boolean;
  trashTicketTtlMs: number;
}

export const DEFAULT_TOKEN_URL = 'https://api.alistgo.com/alist/ali_open/token';
export const DEFAULT_API_BASE_URL = 'https://openapi.alipan.com';
export const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;
// 实测阿里云盘该上传会话要求按 part_number 顺序上传（并发会返回 400 PartNotSequential），默认 1。
export const DEFAULT_PART_CONCURRENCY = 1;
export const DEFAULT_TRASH_TICKET_TTL_MS = 5 * 60 * 1000;

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function str(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    if (v === '1' || v.toLowerCase() === 'true') return true;
    if (v === '0' || v.toLowerCase() === 'false') return false;
  }
  return fallback;
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function downloadTimeout(v: unknown, fallback: number, name: string, minimum: number): number {
  if (v === undefined) return fallback;
  const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < minimum || n > 2147483647) {
    throw new AppError('INVALID_ARGUMENT', `${name} 必须是 ${minimum} 到 2147483647 之间的整数（毫秒）`);
  }
  return n;
}

function normalizeRoots(roots: string[]): string[] {
  const out: string[] = [];
  for (const r of roots) {
    let p = r.trim();
    if (!p) continue;
    if (!p.startsWith('/')) p = `/${p}`;
    // 去掉末尾斜杠（根目录保留 "/"）
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    if (!out.includes(p)) out.push(p);
  }
  return out.length > 0 ? out : ['/'];
}

export function configPathFor(home: string): string {
  return path.join(home, 'config.json');
}

function readConfigFile(home: string): Record<string, unknown> {
  const p = configPathFor(home);
  try {
    if (!fs.existsSync(p)) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error('config.json 顶层必须是对象');
  } catch (err) {
    throw new Error(`读取配置失败 (${p}): ${(err as Error).message}`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const home = path.resolve(expandHome(str(env.ALIPAN_RT_HOME, path.join(os.homedir(), '.alipan-rt-mcp'))));
  let file: Record<string, unknown> = {};
  try {
    file = readConfigFile(home);
  } catch (err) {
    throw new Error((err as Error).message);
  }

  const sourceRoots = splitList(env.ALIPAN_RT_ALLOWED_SOURCE_ROOTS)
    ?? (Array.isArray(file.allowed_source_roots) ? (file.allowed_source_roots as string[]) : undefined)
    ?? [process.cwd()];
  const remoteRoots = splitList(env.ALIPAN_RT_ALLOWED_REMOTE_ROOTS)
    ?? (Array.isArray(file.allowed_remote_roots) ? (file.allowed_remote_roots as string[]) : undefined)
    ?? ['/'];

  const driveRaw = (env.ALIPAN_RT_DRIVE ?? file.drive ?? 'resource').toString();
  const driveKind: 'resource' | 'default' = driveRaw === 'default' ? 'default' : 'resource';

  return {
    home,
    account: str(env.ALIPAN_RT_ACCOUNT, str(file.account, 'default')),
    driveKind,
    allowedSourceRoots: sourceRoots.map((x) => path.resolve(expandHome(x))),
    downloadRoot: path.resolve(expandHome(str(env.ALIPAN_RT_DOWNLOAD_ROOT, str(file.download_root, path.join(home, 'downloads'))))),
    allowedRemoteRoots: normalizeRoots(remoteRoots),
    chunkSize: Math.trunc(num(env.ALIPAN_RT_CHUNK_SIZE, num(file.chunk_size, DEFAULT_CHUNK_SIZE))),
    partConcurrency: Math.trunc(num(env.ALIPAN_RT_PART_CONCURRENCY, num(file.part_concurrency, DEFAULT_PART_CONCURRENCY))),
    dryRunDefault: bool(env.ALIPAN_RT_DRY_RUN, bool(file.dry_run, true)),
    verifyMode: (env.ALIPAN_RT_VERIFY ?? file.verify ?? 'standard') === 'strong' ? 'strong' : 'standard',
    requestTimeoutMs: num(env.ALIPAN_RT_TIMEOUT_MS, 30_000),
    downloadIdleTimeoutMs: downloadTimeout(env.ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS ?? file.download_idle_timeout_ms, 60_000, 'download_idle_timeout_ms', 1),
    downloadTotalTimeoutMs: downloadTimeout(env.ALIPAN_RT_DOWNLOAD_TOTAL_TIMEOUT_MS ?? file.download_total_timeout_ms, 0, 'download_total_timeout_ms', 0),
    apiBaseUrl: str(env.ALIPAN_API_BASE_URL, str(file.api_base_url, DEFAULT_API_BASE_URL)).replace(/\/+$/, ''),
    tokenUrl: str(env.ALIPAN_RT_TOKEN_URL, str(file.token_url, DEFAULT_TOKEN_URL)),
    clientId: str(env.ALIPAN_CLIENT_ID, str(file.client_id, '')),
    clientSecret: str(env.ALIPAN_CLIENT_SECRET, str(file.client_secret, '')),
    autoCreateDirs: bool(env.ALIPAN_RT_AUTO_CREATE_DIRS, bool(file.auto_create_dirs, true)),
    trashTicketTtlMs: num(env.ALIPAN_RT_TRASH_TTL_MS, num(file.trash_ticket_ttl_ms, DEFAULT_TRASH_TICKET_TTL_MS)),
  };
}

/**
 * 检查目标路径是否落在允许的远端根下（已规范化为绝对 POSIX 路径）。
 */
export function isAllowedRemotePath(p: string, roots: string[]): boolean {
  if (p === '/') return true;
  for (const root of roots) {
    if (root === '/') return true;
    if (p === root) return true;
    if (p.startsWith(root.endsWith('/') ? root : `${root}/`)) return true;
  }
  return false;
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 规范化远端路径：必须绝对、禁止 .. 与空字节；返回无尾斜杠的规范形式。 */
export function normalizeRemotePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new AppError('INVALID_ARGUMENT', '路径不能为空');
  }
  if (input.includes('\0') || input.includes('\\')) {
    throw new AppError('INVALID_ARGUMENT', '路径包含非法字符');
  }
  if (!input.startsWith('/')) {
    throw new AppError('INVALID_ARGUMENT', '远端路径必须是以 / 开头的绝对路径');
  }
  const parts = input.split('/');
  if (parts.some((s) => s === '..' || s === '.')) {
    throw new AppError('INVALID_ARGUMENT', '远端路径不允许包含 . 或 .. 段');
  }
  const segs = parts.filter(Boolean);
  return `/${segs.join('/')}`;
}
