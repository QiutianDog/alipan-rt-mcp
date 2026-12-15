/** 统一错误类型与错误信封。所有工具错误都返回 {ok:false, code, retryable, job_id, message}。 */

export type AppErrorCode =
  | 'AUTH_REQUIRED'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN_PATH'
  | 'UNSUPPORTED'
  | 'API_ERROR'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'TICKET_EXPIRED'
  | 'TICKET_USED'
  | 'TICKET_STALE'
  | 'TICKET_NOT_FOUND'
  | 'JOB_NOT_FOUND'
  | 'JOB_NOT_RETRYABLE'
  | 'QBIT_NOT_CONFIGURED'
  | 'NEEDS_REVIEW'
  | 'INTERNAL';

export class AppError extends Error {
  readonly code: AppErrorCode | string;
  readonly retryable: boolean;
  readonly jobId: string | null;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: AppErrorCode | string,
    message: string,
    options: { retryable?: boolean; jobId?: string | null; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.jobId = options.jobId ?? null;
    this.details = options.details;
  }

  toEnvelope(): {
    ok: false;
    code: string;
    retryable: boolean;
    job_id: string;
    message: string;
    details?: Record<string, unknown>;
  } {
    const out: {
      ok: false;
      code: string;
      retryable: boolean;
      job_id: string;
      message: string;
      details?: Record<string, unknown>;
    } = {
      ok: false,
      code: String(this.code),
      retryable: this.retryable,
      job_id: this.jobId ?? '',
      message: this.message,
    };
    if (this.details && Object.keys(this.details).length > 0) out.details = this.details;
    return out;
  }
}

export function asAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error) {
    const name = err.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new AppError('TIMEOUT', `请求超时：${err.message}`, { retryable: true });
    }
    return new AppError('INTERNAL', err.message || '内部错误');
  }
  return new AppError('INTERNAL', String(err));
}

export function errorEnvelope(err: unknown): Record<string, unknown> {
  const e = asAppError(err);
  return e.toEnvelope() as unknown as Record<string, unknown>;
}
