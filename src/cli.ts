#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, loadConfig } from './config.js';
import { SecretStore } from './secret-store.js';
import { TokenManager } from './token-manager.js';
import { AppError } from './errors.js';
import { AUTH_HELP, missingRefreshTokenMessage } from './auth-help.js';

function usage(): void {
  process.stdout.write(
    [
      'alipan-rt — alipan-rt-mcp 命令行',
      '',
      '用法：',
      '  alipan-rt auth init [--file PATH]   隐藏输入 Refresh Token 并保存（推荐）',
      '  alipan-rt auth status               查看授权状态（不打印令牌）',
      '  alipan-rt auth help                 打印获取 Refresh Token 的地址与步骤',
      '  alipan-rt doctor                    检查配置与授权',
      '  alipan-rt --version | --help',
      '',
      '环境变量：ALIPAN_RT（内存中的 RT）或 ALIPAN_RT_FILE（RT 文件路径）',
      '数据目录：$ALIPAN_RT_HOME（默认 ~/.alipan-rt-mcp）',
      '',
    ].join('\n'),
  );
}

async function readHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(question);
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(Buffer.from(c as Buffer));
    process.stderr.write('\n');
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  return await new Promise<string>((resolve, reject) => {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const finish = (err: unknown, out?: string): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      if (err) reject(err);
      else resolve(out ?? '');
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(null, value);
        if (ch === '\u0003') return finish(new Error('已取消'));
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function saveRtFile(filePath: string, rt: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${rt.trim()}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? '--help';
  if (cmd === '--version' || cmd === '-v') {
    process.stdout.write('alipan-rt-mcp 0.1.1\n');
    return;
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    usage();
    return;
  }

  const config = loadConfig();

  if (cmd === 'auth' && argv[1] === 'help') {
    process.stdout.write(missingRefreshTokenMessage());
    return;
  }

  if (cmd === 'auth' && argv[1] === 'init') {
    let outPath = process.env.ALIPAN_RT_FILE
      ? path.resolve(expandHome(process.env.ALIPAN_RT_FILE))
      : path.join(config.home, 'rt');
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--file' && argv[i + 1]) outPath = path.resolve(expandHome(argv[i + 1] as string));
    }
    process.stderr.write(`获取 Refresh Token：${AUTH_HELP.get_refresh_token_url}\n`);
    const rt = await readHidden('粘贴 Refresh Token（输入隐藏，回车确认）：');
    if (!rt || rt.length < 20 || /\s/.test(rt)) {
      throw new AppError('INVALID_ARGUMENT', 'RT 输入为空或格式不对（不应包含空白）');
    }
    saveRtFile(outPath, rt);
    process.stdout.write(`Refresh Token 已保存到 ${outPath}（权限 600）\n`);
    process.stdout.write(`请在 MCP 客户端设置 ALIPAN_RT_FILE=${outPath}\n`);
    return;
  }

  if (cmd === 'auth' && (argv[1] === 'status' || argv[1] === undefined)) {
    const store = new SecretStore(process.env, config.home);
    const tm = new TokenManager({
      store,
      tokenUrl: config.tokenUrl,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      timeoutMs: config.requestTimeoutMs,
    });
    process.stdout.write(`${JSON.stringify(tm.getStatus(), null, 2)}\n`);
    return;
  }

  if (cmd === 'doctor') {
    const store = new SecretStore(process.env, config.home);
    const summary = {
      home: config.home,
      account: config.account,
      drive_kind: config.driveKind,
      allowed_source_roots: config.allowedSourceRoots,
      download_root: config.downloadRoot,
      allowed_remote_roots: config.allowedRemoteRoots,
      chunk_size: config.chunkSize,
      dry_run_default: config.dryRunDefault,
      verify_mode: config.verifyMode,
      secret: store.describe(),
      rt_present: store.has(),
      config_file: path.join(config.home, 'config.json'),
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  usage();
  process.exitCode = 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`错误：${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
