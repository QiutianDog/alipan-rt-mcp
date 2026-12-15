import type { SecretStore } from './secret-store.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';
import { AUTH_HELP } from './auth-help.js';

export type TokenState = 'NOT_CONFIGURED' | 'IDLE' | 'OK' | 'AUTH_REQUIRED';

export interface TokenManagerOptions {
  store: SecretStore;
  tokenUrl: string;
  clientId?: string;
  clientSecret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface TokenResponseShape {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  code?: unknown;
  message?: unknown;
  error?: unknown;
}

const AUTH_ERROR_CODES = new Set([
  'InvalidParameter.RefreshToken',
  'InvalidRefreshToken',
  'invalid_grant',
  'invalid_token',
  'AccessTokenInvalid',
  'AccessTokenExpired',
]);

/**
 * 令牌管理器：唯一持有 RT 的地方之一。
 * - AT 只存在内存里，按 expires_in 计算到期，提前量为 min(300s, 10% 寿命)。
 * - 同一账户同一时刻只允许一个刷新请求（promise 互斥）。
 * - 若响应返回新 RT：先原子写回存储，再发布新 AT；写失败保留内存新 RT 并记录 persist_failed。
 * - 任何日志只记录状态码、错误码，不含令牌。
 */
export class TokenManager {
  private readonly store: SecretStore;
  private readonly tokenUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private accessToken: string | null = null;
  private expiresAtMs = 0;
  private expiresInSec = 0;
  private state: TokenState;
  private inflight: Promise<string> | null = null;
  private generation = 0;
  private lastExchangeStatus: number | null = null;
  private lastExchangeCode: string | null = null;
  private persistFailed = false;
  private memoryOnlyRotation = false;

  constructor(opts: TokenManagerOptions) {
    this.store = opts.store;
    this.tokenUrl = opts.tokenUrl;
    this.clientId = opts.clientId ?? '';
    this.clientSecret = opts.clientSecret ?? '';
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
    this.state = this.store.has() ? 'IDLE' : 'NOT_CONFIGURED';
  }

  getStatus(): {
    configured: boolean;
    state: TokenState;
    authorized: boolean;
    has_access_token: boolean;
    expires_in_seconds: number | null;
    source: { kind: string; path: string | null; env_backed: boolean };
    persist_failed: boolean;
    memory_only_rotation: boolean;
    generation: number;
    last_exchange_status: number | null;
    last_exchange_code: string | null;
  } {
    const valid = this.accessToken !== null && this.now() < this.expiresAtMs;
    return {
      configured: this.store.has(),
      state: this.state,
      authorized: valid,
      has_access_token: this.accessToken !== null,
      expires_in_seconds: this.accessToken === null ? null : Math.max(0, Math.floor((this.expiresAtMs - this.now()) / 1000)),
      source: this.store.describe(),
      persist_failed: this.persistFailed,
      memory_only_rotation: this.memoryOnlyRotation,
      generation: this.generation,
      last_exchange_status: this.lastExchangeStatus,
      last_exchange_code: this.lastExchangeCode,
    };
  }

  expiresInSeconds(): number {
    return this.expiresInSec;
  }

  async getAccessToken(): Promise<string> {
    if (this.accessToken !== null && this.now() < this.expiresAtMs) return this.accessToken;
    return this.refresh();
  }

  /**
   * OpenAPI 报告当前 AT 无效时调用：若别的并发请求已经换到了新 AT，直接用新的；
   * 否则清除当前 AT 并走一次统一刷新。
   */
  async refreshAfterInvalid(usedToken: string): Promise<string> {
    if (this.accessToken !== null && this.accessToken !== usedToken && this.now() < this.expiresAtMs) {
      return this.accessToken;
    }
    this.accessToken = null;
    return this.refresh();
  }

  /** 单飞（single-flight）刷新：同一时刻只有一个刷新请求。 */
  async refresh(): Promise<string> {
    if (this.inflight) return this.inflight;
    const p = this.doRefresh().finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  private async doRefresh(): Promise<string> {
    let rt: string | null;
    try {
      rt = this.store.read();
    } catch (err) {
      this.state = 'AUTH_REQUIRED';
      throw new AppError('AUTH_REQUIRED', (err as Error).message);
    }
    if (!rt) {
      this.state = 'NOT_CONFIGURED';
      throw new AppError(
        'AUTH_REQUIRED',
        `未配置 Refresh Token（必填）：请设置 ALIPAN_RT 或 ALIPAN_RT_FILE。获取：${AUTH_HELP.get_refresh_token_url}`,
      );
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: rt,
          client_id: this.clientId,
          client_secret: this.clientSecret,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        throw new AppError('TIMEOUT', '刷新令牌请求超时', { retryable: true });
      }
      logger.warn('token exchange network error', { error_name: e.name });
      throw new AppError('NETWORK', '刷新令牌请求失败（网络错误）', { retryable: true });
    }

    this.lastExchangeStatus = res.status;
    let text = '';
    try {
      text = await res.text();
    } catch {
      text = '';
    }
    let data: TokenResponseShape = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object') data = parsed as TokenResponseShape;
    } catch {
      /* non-JSON */
    }
    const bodyCode = typeof data.code === 'string' ? data.code : typeof data.error === 'string' ? data.error : null;
    this.lastExchangeCode = bodyCode;

    if (res.status === 429) {
      throw new AppError('RATE_LIMITED', '刷新令牌被限流（HTTP 429）', { retryable: true });
    }
    if (!res.ok) {
      const authFail = res.status === 400 || res.status === 401 || res.status === 403 || (bodyCode !== null && AUTH_ERROR_CODES.has(bodyCode));
      if (authFail) {
        this.state = 'AUTH_REQUIRED';
        this.accessToken = null;
        logger.warn('token exchange rejected', { status: res.status, code: bodyCode ?? 'unknown' });
        throw new AppError('AUTH_REQUIRED', `Refresh Token 无效或已撤销（HTTP ${res.status}${bodyCode ? ` ${bodyCode}` : ''}）`);
      }
      logger.warn('token exchange failed', { status: res.status, code: bodyCode ?? 'unknown' });
      throw new AppError('API_ERROR', `刷新令牌失败（HTTP ${res.status}）`, { retryable: res.status >= 500 });
    }

    const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
    const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in);
    if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      this.state = 'AUTH_REQUIRED';
      logger.warn('token exchange invalid payload', { status: res.status, code: bodyCode ?? 'invalid_payload' });
      throw new AppError('AUTH_REQUIRED', '刷新令牌响应缺少有效的 access_token 或 expires_in');
    }

    const newRefresh = typeof data.refresh_token === 'string' ? data.refresh_token.trim() : '';
    if (newRefresh && newRefresh !== rt) {
      try {
        const mode = this.store.save(newRefresh);
        this.persistFailed = false;
        if (mode === 'memory') this.memoryOnlyRotation = true;
      } catch (err) {
        // 按规格：保留内存中的新 RT，标记 persist_failed，后续应优先重试保存
        this.persistFailed = true;
        logger.error('refresh token persist failed', { error: (err as Error).name });
      }
    }

    this.accessToken = accessToken;
    this.expiresInSec = expiresIn;
    const marginSec = Math.min(300, expiresIn * 0.1);
    this.expiresAtMs = this.now() + Math.max(0, (expiresIn - marginSec) * 1000);
    this.generation += 1;
    this.state = 'OK';
    return accessToken;
  }
}
