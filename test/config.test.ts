import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';

const homes: string[] = [];
function configHome(file: Record<string, unknown> = {}): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'alipan-rt-config-test-'));
  homes.push(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(file));
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('download timeout configuration', () => {
  it('defaults to a 60 second idle timeout without a total download deadline', () => {
    const config = loadConfig({ ALIPAN_RT_HOME: configHome() });
    expect(config.downloadIdleTimeoutMs).toBe(60_000);
    expect(config.downloadTotalTimeoutMs).toBe(0);
    expect(config.requestTimeoutMs).toBe(30_000);
  });

  it('reads idle and total timeouts from JSON', () => {
    const config = loadConfig({ ALIPAN_RT_HOME: configHome({
      download_idle_timeout_ms: 12_000,
      download_total_timeout_ms: 180_000,
    }) });
    expect(config.downloadIdleTimeoutMs).toBe(12_000);
    expect(config.downloadTotalTimeoutMs).toBe(180_000);
  });

  it('prefers environment timeouts over JSON and preserves an explicit total of zero', () => {
    const config = loadConfig({
      ALIPAN_RT_HOME: configHome({ download_idle_timeout_ms: 12_000, download_total_timeout_ms: 180_000 }),
      ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS: '9000',
      ALIPAN_RT_DOWNLOAD_TOTAL_TIMEOUT_MS: '0',
      ALIPAN_RT_TIMEOUT_MS: '7000',
    });
    expect(config.downloadIdleTimeoutMs).toBe(9000);
    expect(config.downloadTotalTimeoutMs).toBe(0);
    expect(config.requestTimeoutMs).toBe(7000);
  });

  it('accepts JSON zero to disable the total timeout', () => {
    const config = loadConfig({ ALIPAN_RT_HOME: configHome({ download_total_timeout_ms: 0 }) });
    expect(config.downloadTotalTimeoutMs).toBe(0);
  });

  it('accepts the smallest positive integer timeout from the environment', () => {
    const config = loadConfig({
      ALIPAN_RT_HOME: configHome(),
      ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS: '1',
      ALIPAN_RT_DOWNLOAD_TOTAL_TIMEOUT_MS: '1',
    });
    expect(config.downloadIdleTimeoutMs).toBe(1);
    expect(config.downloadTotalTimeoutMs).toBe(1);
  });

  it('accepts the maximum timer delay from the environment', () => {
    const config = loadConfig({
      ALIPAN_RT_HOME: configHome(),
      ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS: '2147483647',
      ALIPAN_RT_DOWNLOAD_TOTAL_TIMEOUT_MS: '2147483647',
    });
    expect(config.downloadIdleTimeoutMs).toBe(2147483647);
    expect(config.downloadTotalTimeoutMs).toBe(2147483647);
  });

  it('accepts the maximum timer delay from JSON', () => {
    const config = loadConfig({ ALIPAN_RT_HOME: configHome({
      download_idle_timeout_ms: 2147483647,
      download_total_timeout_ms: 2147483647,
    }) });
    expect(config.downloadIdleTimeoutMs).toBe(2147483647);
    expect(config.downloadTotalTimeoutMs).toBe(2147483647);
  });

  it('does not validate JSON timeout values shadowed by valid environment values', () => {
    const config = loadConfig({
      ALIPAN_RT_HOME: configHome({ download_idle_timeout_ms: -1, download_total_timeout_ms: -1 }),
      ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS: '8000',
      ALIPAN_RT_DOWNLOAD_TOTAL_TIMEOUT_MS: '120000',
    });
    expect(config.downloadIdleTimeoutMs).toBe(8000);
    expect(config.downloadTotalTimeoutMs).toBe(120_000);
  });

  for (const [envKey, fileKey] of [
    ['ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS', 'download_idle_timeout_ms'],
    ['ALIPAN_RT_DOWNLOAD_TOTAL_TIMEOUT_MS', 'download_total_timeout_ms'],
  ]) {
    it.each(['-1', '1.5', '2147483648', 'Infinity', '-Infinity', 'NaN', 'invalid', '', ' '])(
      `rejects invalid ${envKey}=%j instead of falling back to JSON`,
      (value) => {
        const env = { ALIPAN_RT_HOME: configHome({ [fileKey]: 5000 }), [envKey]: value };
        expect(() => loadConfig(env)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
      },
    );

    it.each([-1, 1.5, 2147483648, 'Infinity', 'NaN', 'invalid', null, true, [], {}].map((value) => ({ value })))(
      `rejects invalid JSON ${fileKey}=$value instead of using a default`,
      ({ value }) => {
        const env = { ALIPAN_RT_HOME: configHome({ [fileKey]: value }) };
        expect(() => loadConfig(env)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
      },
    );
  }

  it('rejects an idle timeout of zero from JSON', () => {
    const env = { ALIPAN_RT_HOME: configHome({ download_idle_timeout_ms: 0 }) };
    expect(() => loadConfig(env)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('rejects an environment idle timeout of zero instead of falling back to JSON', () => {
    const env = {
      ALIPAN_RT_HOME: configHome({ download_idle_timeout_ms: 5000 }),
      ALIPAN_RT_DOWNLOAD_IDLE_TIMEOUT_MS: '0',
    };
    expect(() => loadConfig(env)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
