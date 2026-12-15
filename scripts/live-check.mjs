#!/usr/bin/env node
/**
 * 真实云端验证脚本：通过 stdio MCP 客户端调用本仓库的 alipan-rt-mcp 服务器。
 * 用法：ALIPAN_RT_HOME=... ALIPAN_RT_FILE=... node scripts/live-check.mjs
 * 不打印任何令牌。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(root, 'dist', 'bin.js');

function payload(result) {
  const text = result?.content?.find?.((c) => c.type === 'text')?.text;
  return text ? JSON.parse(text) : result?.structuredContent ?? {};
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env: process.env,
});
const client = new Client({ name: 'alipan-rt-live-check', version: '0.1.0' });
await client.connect(transport);

try {
  const status = payload(await client.callTool({ name: 'alipan_auth_status', arguments: {} }));
  console.log('auth_status:', JSON.stringify({ authorized: status.authorized, state: status.state, drive_kind: status.drive_kind, expires_in_seconds: status.expires_in_seconds, source: status.source, drive_available: status.drive_available }));

  const rootList = payload(await client.callTool({ name: 'alipan_list', arguments: { path: '/', limit: 100 } }));
  console.log('root entries:', (rootList.items ?? []).map((i) => i.name).join(', '));
  const testDir = (rootList.items ?? []).find((i) => i.name === 'Test');
  if (!testDir) throw new Error('root 下没有 Test 目录');
  console.log('Test dir file_id:', testDir.file_id);

  const before = payload(await client.callTool({ name: 'alipan_list', arguments: { path: '/Test', limit: 100 } }));
  console.log('Test before:', (before.items ?? []).map((i) => `${i.name}(${i.size})`).join(', ') || '(empty)');

  const local = path.join(root, 'test', '1.txt');
  console.log('local:', local, fs.statSync(local).size, 'bytes');

  const preview = payload(await client.callTool({ name: 'alipan_upload', arguments: { local_path: local, remote_path: '/Test/1.txt', dry_run: true } }));
  console.log('preview:', JSON.stringify({ ok: preview.ok, dry_run: preview.dry_run, local_size: preview.local_size, parent_exists: preview.parent_exists, conflict: preview.conflict ?? null }));

  const started = payload(await client.callTool({ name: 'alipan_upload', arguments: { local_path: local, remote_path: '/Test/1.txt', dry_run: false, wait: true } }));
  console.log('upload:', JSON.stringify({ ok: started.ok, job_id: started.job_id, state: started.state, message: started.message ?? null, details: started.job?.details ?? null }));

  const job = payload(await client.callTool({ name: 'alipan_job_status', arguments: { job_id: started.job_id } }));
  console.log('job_status:', JSON.stringify({ state: job.state, size: job.size, bytes_done: job.bytes_done, attempts: job.attempts }));

  const after = payload(await client.callTool({ name: 'alipan_list', arguments: { path: '/Test', limit: 100 } }));
  console.log('Test after:', (after.items ?? []).map((i) => `${i.name}(${i.size})`).join(', ') || '(empty)');
  const hit = (after.items ?? []).find((i) => i.name === '1.txt');
  console.log('found 1.txt:', hit ? JSON.stringify(hit) : 'NO');
} finally {
  await client.close();
}
