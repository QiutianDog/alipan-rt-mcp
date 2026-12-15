import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('mandatory Refresh Token', () => {
  it('refuses to start without ALIPAN_RT / ALIPAN_RT_FILE and prints the获取地址', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'alipan-rt-mcp-no-rt-'));
    dirs.push(home);
    const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx');
    const binTs = path.join(process.cwd(), 'src', 'bin.ts');
    const r = spawnSync(tsx, [binTs], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, ALIPAN_RT_HOME: home, ALIPAN_RT: '', ALIPAN_RT_FILE: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('缺少必需的 Refresh Token');
    expect(r.stderr).toContain('https://alistgo.com/zh/tool/aliyundrive/request.html');
    expect(r.stderr).toContain('ALIPAN_RT_FILE');
  });

  it('auth help prints the RT acquisition address', () => {
    const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx');
    const cliTs = path.join(process.cwd(), 'src', 'cli.ts');
    const r = spawnSync(tsx, [cliTs, 'auth', 'help'], { cwd: process.cwd(), encoding: 'utf8', timeout: 20000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('https://alistgo.com/zh/tool/aliyundrive/request.html');
  });
});
