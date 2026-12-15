/**
 * 诊断日志只写 stderr（stdout 是 MCP 协议通道）。
 * 禁止把 token、Cookie、签名 URL 或响应正文写入日志。
 */

type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function enabled(level: Level): boolean {
  const raw = (process.env.ALIPAN_RT_LOG_LEVEL ?? 'info').toLowerCase();
  const threshold = LEVELS[(raw as Level) in LEVELS ? (raw as Level) : 'info'];
  return LEVELS[level] >= threshold;
}

export function log(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (!enabled(level)) return;
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg,
  };
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) record[k] = v;
    }
  }
  try {
    process.stderr.write(`${JSON.stringify(record)}\n`);
  } catch {
    /* 忽略 stderr 写入失败 */
  }
}

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => log('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => log('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => log('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => log('error', msg, fields),
};

/** 简单的敏感信息清洗：用于把异常消息/URL 输出到日志前。 */
export function redactText(input: string): string {
  let s = input;
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]');
  s = s.replace(/((?:access_token|refresh_token|token|secret|password|share_pwd)=)[^&\s]+/gi, '$1[REDACTED]');
  s = s.replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1?[REDACTED]');
  s = s.replace(/[A-Za-z0-9_-]{64,}/g, '[REDACTED]');
  return s;
}

/** 把 URL 的 query/hash 去掉，便于安全打印。 */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}
