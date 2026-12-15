import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

export function nowIso(): string {
  return new Date().toISOString();
}

/** 生成带前缀的随机 ID，例如 job-m8x2-3fa4c1d2。 */
export function newId(prefix: string): string {
  const time = Date.now().toString(36);
  const rand = randomBytes(4).toString('hex');
  return `${prefix}-${time}-${rand}`;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function fileSize(p: string): Promise<number> {
  const s = await stat(p);
  return s.size;
}

export function hashBuffer(data: Buffer | Uint8Array, algorithm: 'sha256' | 'sha1'): string {
  return createHash(algorithm).update(data).digest('hex');
}

export async function hashFile(
  p: string,
  algorithm: 'sha256' | 'sha1' = 'sha256',
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const h = createHash(algorithm);
    const stream = createReadStream(p);
    stream.on('data', (chunk) => h.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(h.digest('hex')));
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
