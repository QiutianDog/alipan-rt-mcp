#!/usr/bin/env node
/**
 * 大文件分片上传验证：通过 stdio MCP 客户端把 test/2.txt（200,000,000 字符）
 * 用 alipan_upload 上传到 /Test/2.txt，并轮询 alipan_job_status 直到 VERIFIED。
 * 用法: ALIPAN_RT_HOME=... ALIPAN_RT_FILE=... node scripts/large-upload-check.mjs
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(root, 'dist', 'bin.js');
const localPath = path.join(root, 'test', '2.txt');
const remotePath = process.env.ALIPAN_LARGE_REMOTE ?? '/Test/2.txt';

function payload(result) {
  const text = result?.content?.find?.((c) => c.type === 'text')?.text;
  if (!text) return result?.structuredContent ?? {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: process.env });
const client = new Client({ name: 'alipan-rt-large-upload-check', version: '0.1.0' });
await client.connect(transport);

try {
  const st = fs.statSync(localPath);
  console.log(JSON.stringify({ local: localPath, bytes: st.size }));

  const status = payload(await client.callTool({ name: 'alipan_auth_status', arguments: {} }));
  console.log(JSON.stringify({ phase: 'auth', authorized: status.authorized, drive_kind: status.drive_kind }));
  if (!status.authorized) throw new Error('not authorized');

  const before = payload(await client.callTool({ name: 'alipan_list', arguments: { path: '/Test', limit: 100 } }));
  console.log(JSON.stringify({ phase: 'before', names: (before.items ?? []).map((x) => `${x.name}(${x.size})`) }));

  const preview = payload(await client.callTool({ name: 'alipan_upload', arguments: { local_path: localPath, remote_path: remotePath, dry_run: true } }));
  console.log(JSON.stringify({ phase: 'preview', ok: preview.ok, local_size: preview.local_size, parent_exists: preview.parent_exists, conflict: preview.conflict ?? null }));
  if (preview.conflict) throw new Error(`conflict: ${JSON.stringify(preview.conflict)}`);

  const t0 = Date.now();
  const started = payload(await client.callTool({ name: 'alipan_upload', arguments: { local_path: localPath, remote_path: remotePath, dry_run: false } }));
  if (!started.job_id) throw new Error(`no job_id: ${JSON.stringify(started)}`);
  console.log(JSON.stringify({ phase: 'started', job_id: started.job_id, state: started.state }));

  let last = '';
  for (;;) {
    const j = payload(await client.callTool({ name: 'alipan_job_status', arguments: { job_id: started.job_id } }));
    const line = JSON.stringify({ state: j.state, bytes_done: j.bytes_done, size: j.size, parts_done: j.parts_done, parts: j.parts, attempts: j.attempts });
    if (line !== last) {
      console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${line}`);
      last = line;
    }
    if (['VERIFIED', 'SIZE_ONLY', 'CONFLICT', 'FAILED', 'NEEDS_REVIEW', 'AUTH_REQUIRED'].includes(j.state)) {
      console.log(JSON.stringify({ phase: 'final', elapsed_ms: Date.now() - t0, state: j.state, details: j.details, message: j.message ?? null }));
      if (j.state !== 'VERIFIED' && j.state !== 'SIZE_ONLY') process.exitCode = 1;
      break;
    }
    await sleep(500);
  }

  const after = payload(await client.callTool({ name: 'alipan_list', arguments: { path: '/Test', limit: 100 } }));
  const hit = (after.items ?? []).find((x) => x.name === path.posix.basename(remotePath));
  console.log(JSON.stringify({ phase: 'after', hit: hit ?? null }));
  if (!hit || hit.size !== st.size) process.exitCode = 1;
} finally {
  await client.close();
}
