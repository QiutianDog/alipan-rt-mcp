import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../src/errors.js';
import { isAllowedRemotePath, normalizeRemotePath } from '../src/config.js';
import { SecretStore } from '../src/secret-store.js';
import { TokenManager } from '../src/token-manager.js';
import { splitRemoteParent } from '../src/drive.js';
import { sleep } from '../src/util.js';

const tmpdirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'alipan-rt-mcp-test-'));
  tmpdirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpdirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('path helpers', () => {
  it('normalizes remote paths and rejects traversal', () => {
    expect(normalizeRemotePath('/Test/demo.txt')).toBe('/Test/demo.txt');
    expect(normalizeRemotePath('/a//b/')).toBe('/a/b');
    expect(() => normalizeRemotePath('relative')).toThrow(AppError);
    expect(() => normalizeRemotePath('/a/../b')).toThrow(AppError);
    expect(() => normalizeRemotePath('/a\\b')).toThrow(AppError);
    expect(() => normalizeRemotePath('')).toThrow(AppError);
  });

  it('checks allowed roots boundary', () => {
    expect(isAllowedRemotePath('/Test/x', ['/Test'])).toBe(true);
    expect(isAllowedRemotePath('/Test', ['/Test'])).toBe(true);
    expect(isAllowedRemotePath('/Testx', ['/Test'])).toBe(false);
    expect(isAllowedRemotePath('/anything', ['/'])).toBe(true);
  });

  it('splits remote parent and name', () => {
    expect(splitRemoteParent('/Test/demo.txt')).toEqual({ parentPath: '/Test', name: 'demo.txt' });
    expect(splitRemoteParent('/x')).toEqual({ parentPath: '/', name: 'x' });
    expect(() => splitRemoteParent('/')).toThrow(AppError);
  });
});

describe('SecretStore', () => {
  it('reads ALIPAN_RT from env and keeps rotation in memory', () => {
    const s = new SecretStore({ ALIPAN_RT: 'rt-from-env-abcdefghijklmnopqrstuvwxyz' }, tmp());
    expect(s.kind).toBe('env');
    expect(s.read()).toBe('rt-from-env-abcdefghijklmnopqrstuvwxyz');
    expect(s.save('rt-new-value-1234567890')).toBe('memory');
    expect(s.read()).toBe('rt-new-value-1234567890');
  });

  it('reads ALIPAN_RT_FILE and atomically replaces it on save', () => {
    const d = tmp();
    const p = path.join(d, 'rt');
    fs.writeFileSync(p, 'rt-from-file-abcdefghijklmnop\n', { mode: 0o600 });
    const s = new SecretStore({ ALIPAN_RT_FILE: p }, d);
    expect(s.kind).toBe('file');
    expect(s.read()).toBe('rt-from-file-abcdefghijklmnop');
    expect(s.save('rt-rotated-value-1234567890')).toBe('persisted');
    expect(fs.readFileSync(p, 'utf8')).toBe('rt-rotated-value-1234567890\n');
    expect(fs.statSync(p).mode & 0o777).toBe(0o600);
  });

  it('accepts JSON-shaped RT files', () => {
    const d = tmp();
    const p = path.join(d, 'rt.json');
    fs.writeFileSync(p, JSON.stringify({ refresh_token: 'rt-json-abcdefghijklmnopqrstuvwxyz' }));
    const s = new SecretStore({ ALIPAN_RT_FILE: p }, d);
    expect(s.read()).toBe('rt-json-abcdefghijklmnopqrstuvwxyz');
  });

  it('reports kind none when nothing configured', () => {
    const s = new SecretStore({}, tmp());
    expect(s.kind).toBe('none');
    expect(s.has()).toBe(false);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('TokenManager', () => {
  it('exchanges RT, rotates the stored RT and counts down with 10% margin', async () => {
    const d = tmp();
    const p = path.join(d, 'rt');
    fs.writeFileSync(p, 'rt-initial-abcdefghijklmnopqrstuvwxyz\n', { mode: 0o600 });
    const store = new SecretStore({ ALIPAN_RT_FILE: p }, d);
    let now = 1_000_000_000;
    let bodySeen: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      bodySeen = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-rotated-1', expires_in: 100, token_type: 'Bearer' });
    }) as unknown as typeof fetch;
    const tm = new TokenManager({ store, tokenUrl: 'https://example.invalid/token', fetchImpl, now: () => now });

    expect(await tm.getAccessToken()).toBe('at-1');
    expect(bodySeen?.grant_type).toBe('refresh_token');
    expect(bodySeen?.refresh_token).toBe('rt-initial-abcdefghijklmnopqrstuvwxyz');
    expect(fs.readFileSync(p, 'utf8').trim()).toBe('rt-rotated-1');
    expect(tm.getStatus().authorized).toBe(true);
    // expires_in=100 -> margin=10 -> expires after 90s
    expect(tm.getStatus().expires_in_seconds).toBeGreaterThan(80);
    expect(tm.getStatus().expires_in_seconds).toBeLessThanOrEqual(90);

    now += 91_000;
    expect(await tm.getAccessToken()).toBe('at-1');
    // after expiry the manager asks again; mock returns the same shape again
    expect(tm.getStatus().authorized).toBe(true);
  });

  it('single-flights concurrent refreshes', async () => {
    const d = tmp();
    const p = path.join(d, 'rt');
    fs.writeFileSync(p, 'rt-initial-abcdefghijklmnopqrstuvwxyz\n', { mode: 0o600 });
    const store = new SecretStore({ ALIPAN_RT_FILE: p }, d);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      await sleep(20);
      return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-rotated-1', expires_in: 3600 });
    }) as unknown as typeof fetch;
    const tm = new TokenManager({ store, tokenUrl: 'https://example.invalid/token', fetchImpl });
    const values = await Promise.all([1, 2, 3, 4, 5].map(() => tm.getAccessToken()));
    expect(values.every((v) => v === 'at-1')).toBe(true);
    expect(calls).toBe(1);
  });

  it('maps invalid refresh token to AUTH_REQUIRED', async () => {
    const d = tmp();
    const p = path.join(d, 'rt');
    fs.writeFileSync(p, 'rt-bad-abcdefghijklmnopqrstuvwxyz\n', { mode: 0o600 });
    const store = new SecretStore({ ALIPAN_RT_FILE: p }, d);
    const fetchImpl = (async () => jsonResponse({ code: 'invalid_grant', message: 'bad' }, 400)) as unknown as typeof fetch;
    const tm = new TokenManager({ store, tokenUrl: 'https://example.invalid/token', fetchImpl });
    await expect(tm.getAccessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(tm.getStatus().state).toBe('AUTH_REQUIRED');
  });

  it('keeps the new RT in memory and marks persist_failed when save fails', async () => {
    const fakeStore = {
      has: () => true,
      read: () => 'rt-initial-abcdefghijklmnopqrstuvwxyz',
      save: () => {
        throw new Error('disk full');
      },
      describe: () => ({ kind: 'file', path: '/tmp/x', env_backed: false }),
    };
    const fetchImpl = (async () => jsonResponse({ access_token: 'at-1', refresh_token: 'rt-new-1', expires_in: 3600 })) as unknown as typeof fetch;
    const tm = new TokenManager({ store: fakeStore as never, tokenUrl: 'https://example.invalid/token', fetchImpl });
    expect(await tm.getAccessToken()).toBe('at-1');
    expect(tm.getStatus().persist_failed).toBe(true);
    expect(tm.getStatus().state).toBe('OK');
  });

  it('refreshAfterInvalid reuses an already-rotated token instead of refreshing again', async () => {
    const d = tmp();
    const p = path.join(d, 'rt');
    fs.writeFileSync(p, 'rt-initial-abcdefghijklmnopqrstuvwxyz\n', { mode: 0o600 });
    const store = new SecretStore({ ALIPAN_RT_FILE: p }, d);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ access_token: `at-${calls}`, refresh_token: `rt-${calls}`, expires_in: 3600 });
    }) as unknown as typeof fetch;
    const tm = new TokenManager({ store, tokenUrl: 'https://example.invalid/token', fetchImpl });
    expect(await tm.getAccessToken()).toBe('at-1');
    // 别的并发请求已换到新的 AT 时，旧 token 报无效直接使用新版，不再刷新
    expect(await tm.refreshAfterInvalid('at-old-used-by-another')).toBe('at-1');
    expect(calls).toBe(1);
    // 当前 AT 就是被拒的那个 → 清空并刷新一次
    expect(await tm.refreshAfterInvalid('at-1')).toBe('at-2');
    expect(calls).toBe(2);
  });
});
