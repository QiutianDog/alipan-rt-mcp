import type { TokenManager } from './token-manager.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';

export interface DriveInfoResponse {
  user_id?: string;
  name?: string;
  default_drive_id?: string;
  resource_drive_id?: string;
  backup_drive_id?: string;
  [k: string]: unknown;
}

export interface FileItem {
  file_id: string;
  name: string;
  type: string;
  size?: number;
  parent_file_id?: string;
  category?: string;
  content_hash?: string;
  content_hash_name?: string;
  file_extension?: string;
  updated_at?: string;
  created_at?: string;
  [k: string]: unknown;
}

export interface ListFilesResponse {
  items?: FileItem[];
  next_marker?: string;
  [k: string]: unknown;
}

export interface PartInfo {
  part_number: number;
  upload_url?: string;
  part_size?: number;
  content_type?: string;
  etag?: unknown;
}

export interface CreateFileResponse {
  file_id?: string;
  upload_id?: string;
  rapid_upload?: boolean;
  part_info_list?: PartInfo[];
  exist?: boolean;
  [k: string]: unknown;
}

export interface CreateFileRequest {
  drive_id: string;
  parent_file_id: string;
  name: string;
  type: 'file' | 'folder';
  check_name_mode?: 'refuse' | 'auto_rename' | 'overwrite' | 'ignore';
  size?: number;
  part_info_list?: Array<{ part_number: number }>;
  [k: string]: unknown;
}

export interface GetUploadUrlResponse {
  file_id?: string;
  upload_id?: string;
  part_info_list?: PartInfo[];
  [k: string]: unknown;
}

export interface DownloadUrlResponse {
  url?: string;
  expiration?: string;
  [k: string]: unknown;
}

export interface MoveResponse {
  file_id?: string;
  exist?: boolean;
  [k: string]: unknown;
}

const AUTH_CODES = new Set(['AccessTokenInvalid', 'AccessTokenExpired', 'I400JD', 'InvalidAccessToken']);

interface AttemptOk {
  status: 'ok';
  data: Record<string, unknown>;
}
interface AttemptError {
  status: 'error';
  http: number;
  code: string;
  message: string;
  auth: boolean;
  retryAfterSec?: number;
}
type Attempt = AttemptOk | AttemptError;

export interface AlipanApiOptions {
  baseUrl: string;
  tokenManager: TokenManager;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  userAgent?: string;
}

/** 阿里云盘 OpenAPI（adrive/v1.0）最小客户端。 */
export class AlipanApi {
  private readonly baseUrl: string;
  private readonly tokenManager: TokenManager;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;

  constructor(opts: AlipanApiOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.tokenManager = opts.tokenManager;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.userAgent = opts.userAgent ?? 'alipan-rt-mcp/0.1.0';
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private async attempt(path: string, body: unknown, token: string): Promise<Attempt> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': this.userAgent,
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        throw new AppError('TIMEOUT', `OpenAPI 请求超时：${path}`, { retryable: true });
      }
      logger.warn('openapi network error', { path, error_name: e.name });
      throw new AppError('NETWORK', `OpenAPI 请求失败（网络错误）：${path}`, { retryable: true });
    }

    let text = '';
    try {
      text = await res.text();
    } catch {
      text = '';
    }
    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      /* 非 JSON 响应 */
    }
    const code = typeof data.code === 'string' ? data.code : '';
    const message = typeof data.message === 'string' ? data.message : '';
    const ok = res.ok && (code === '' || code === '0');
    if (ok) return { status: 'ok', data };
    let retryAfterSec: number | undefined;
    const ra = res.headers.get('retry-after');
    if (ra) {
      const n = Number(ra);
      if (Number.isFinite(n)) retryAfterSec = Math.max(0, Math.ceil(n));
      else {
        const t = Date.parse(ra);
        if (Number.isFinite(t)) retryAfterSec = Math.max(0, Math.ceil((t - Date.now()) / 1000));
      }
    }
    return {
      status: 'error',
      http: res.status,
      code: code || `HTTP_${res.status}`,
      message: message || `HTTP ${res.status}`,
      auth: AUTH_CODES.has(code) || res.status === 401,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    };
  }

  private toError(a: AttemptError, path: string): AppError {
    if (a.auth) {
      return new AppError('AUTH_REQUIRED', `阿里云盘授权失效（${a.code}）`, { details: { path, status: a.http } });
    }
    if (a.http === 429 || /throttl|rate/i.test(a.code)) {
      return new AppError('RATE_LIMITED', `请求被限流：${a.code}`, {
        retryable: true,
        details: { path, retry_after_sec: a.retryAfterSec ?? null },
      });
    }
    if (a.http >= 500) {
      return new AppError('API_ERROR', `阿里云盘服务端错误（HTTP ${a.http} ${a.code}）`, { retryable: true, details: { path } });
    }
    if (a.code === 'NotFound.File' || a.code === 'NotFound' || a.http === 404) {
      return new AppError('NOT_FOUND', `未找到：${a.code}`, { details: { path } });
    }
    if (a.code === 'AlreadyExist.File' || a.code.includes('AlreadyExist') || a.code.includes('Exist')) {
      return new AppError('CONFLICT', `同名冲突：${a.code}`, { details: { path } });
    }
    return new AppError('API_ERROR', `阿里云盘 API 错误（${a.code}）：${a.message}`, { details: { path, status: a.http } });
  }

  private async call<T = Record<string, unknown>>(
    path: string,
    body: unknown,
    options: { retryOnAuth?: boolean } = {},
  ): Promise<T> {
    const token = await this.tokenManager.getAccessToken();
    let result = await this.attempt(path, body, token);
    if (result.status === 'error' && result.auth && options.retryOnAuth !== false) {
      // 仅在 OpenAPI 明确报告 AT 无效时刷新一次并重放（只读请求）
      logger.info('access token rejected, refreshing once', { path, code: result.code });
      const fresh = await this.tokenManager.refreshAfterInvalid(token);
      result = await this.attempt(path, body, fresh);
    }
    if (result.status === 'error') throw this.toError(result, path);
    return result.data as T;
  }

  getDriveInfo(): Promise<DriveInfoResponse> {
    return this.call<DriveInfoResponse>('/adrive/v1.0/user/getDriveInfo', {}, { retryOnAuth: true });
  }

  listFiles(req: { drive_id: string; parent_file_id: string; limit?: number; marker?: string; order_by?: string; order_direction?: string }): Promise<ListFilesResponse> {
    return this.call<ListFilesResponse>('/adrive/v1.0/openFile/list', req, { retryOnAuth: true });
  }

  createFile(req: CreateFileRequest): Promise<CreateFileResponse> {
    return this.call<CreateFileResponse>('/adrive/v1.0/openFile/create', req, { retryOnAuth: false });
  }

  getUploadUrl(req: { drive_id: string; file_id: string; upload_id: string; part_info_list: Array<{ part_number: number }> }): Promise<GetUploadUrlResponse> {
    return this.call<GetUploadUrlResponse>('/adrive/v1.0/openFile/getUploadUrl', req, { retryOnAuth: false });
  }

  completeUpload(req: { drive_id: string; file_id: string; upload_id: string }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>('/adrive/v1.0/openFile/complete', req, { retryOnAuth: false });
  }

  getDownloadUrl(req: { drive_id: string; file_id: string; expire_sec?: number }): Promise<DownloadUrlResponse> {
    return this.call<DownloadUrlResponse>('/adrive/v1.0/openFile/getDownloadUrl', req, { retryOnAuth: true });
  }

  trash(req: { drive_id: string; file_id: string }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>('/adrive/v1.0/openFile/recyclebin/trash', req, { retryOnAuth: false });
  }

  move(req: {
    drive_id: string;
    file_id: string;
    to_parent_file_id: string;
    new_name?: string;
    check_name_mode?: 'refuse' | 'auto_rename' | 'ignore';
  }): Promise<MoveResponse> {
    return this.call<MoveResponse>('/adrive/v1.0/openFile/move', req, { retryOnAuth: false });
  }

  update(req: { drive_id: string; file_id: string; name: string }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>('/adrive/v1.0/openFile/update', req, { retryOnAuth: false });
  }
}
