#!/usr/bin/env node
/**
 * 断点续传实测：通过 stdio MCP 客户端上传 /Test/2-resume.txt。
 * 在轮询到至少 1 个分片完成后，向 MCP 子进程发 SIGKILL 模拟崩溃；
 * 再启动一个新的 MCP 进程（会从 SQLite 里恢复 pending job），继续直到 VERIFIED。
 * 用法: ALIPAN_RT_HOME=... ALIPAN_RT_FILE=... node scripts/large-resume-check.mjs
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(root, 'dist', 'bin.js');
const localPath = path.join(root, 'test', '2.txt');
const remotePath = process.env.ALIPAN_RESUME_REMOTE ?? '/Test/2-resume.txt';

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

async function connect() {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: process.env });
  const client = new Client({ name: 'alipan-rt-large-resume-check', version: '0.1.0' });
  await client.connect(transport);
  return { client, transport };
}

const first = await connect();
const st = fs.statSync(localPath);
let jobId = '';
try {
  const status = payload(await first.client.callTool({ name: 'alipan_auth_status', arguments: {} }));
  if (!status.authorized) throw new Error('not authorized');
  const preview = payload(await first.client.callTool({ name: 'alipan_upload', arguments: { local_path: localPath, remote_path: remotePath, dry_run: true } }));
  console.log(JSON.stringify({ phase: 'preview', local_size: preview.local_size, parent_exists: preview.parent_exists, conflict: preview.conflict ?? null }));
  if (preview.conflict) throw new Error(`conflict: ${JSON.stringify(preview.conflict)}`);

  const started = payload(await first.client.callTool({ name: 'alipan_upload', arguments: { local_path: localPath, remote_path: remotePath, dry_run: false } }));
  jobId = started.job_id;
  console.log(JSON.stringify({ phase: 'started', job_id: jobId, state: started.state }));

  let killed = false;
  let last = '';
  for (let i = 0; i < 6000; i++) {
    const j = payload(await first.client.callTool({ name: 'alipan_job_status', arguments: { job_id: jobId } }));
    const line = JSON.stringify({ state: j.state, bytes_done: j.bytes_done, size: j.size, parts_done: j.parts_done, parts: j.parts, attempts: j.attempts });
    if (line !== last) {
      console.log(`[before-kill] ${line}`);
      last = line;
    }
    if (['VERIFIED', 'SIZE_ONLY', 'CONFLICT', 'FAILED', 'NEEDS_REVIEW', 'AUTH_REQUIRED'].includes(j.state)) throw new Error('upload finished before interruption: ' + j.state);
    if (Number(j.parts_done) >= 1) {
      const pid = first.transport.pid;
      if (!pid) throw new Error('no child pid');
      process.kill(pid, 'SIGKILL');
      killed = true;
      console.log(JSON.stringify({ phase: 'killed', pid, parts_done: j.parts_done, bytes_done: j.bytes_done, state: j.state }));
      break;
    }
    await sleep(20);
  }
  if (!killed) throw new Error('did not reach interruption point');
} finally {
  try { await first.client.close(); } catch { /* killed */ }
}

await sleep(300);
const second = await connect();
try {
  console.log(JSON.stringify({ phase: 'reconnected' }));
  const t0 = Date.now();
  let last = '';
  for (;;) {
    const j = payload(await second.client.callTool({ name: 'alipan_job_status', arguments: { job_id: jobId } }));
    const line = JSON.stringify({ state: j.state, bytes_done: j.bytes_done, size: j.size, parts_done: j.parts_done, parts: j.parts, attempts: j.attempts });
    if (line !== last) {
      console.log(`[after-restart ${((Date.now() - t0) / 1000).toFixed(1)}s] ${line}`);
      last = line;
    }
    if (['VERIFIED', 'SIZE_ONLY', 'CONFLICT', 'FAILED', 'NEEDS_REVIEW', 'AUTH_REQUIRED'].includes(j.state)) {
      console.log(JSON.stringify({ phase: 'final', elapsed_ms: Date.now() - t0, state: j.state, details: j.details, message: j.message ?? null }));
      if (j.state !== 'VERIFIED' && j.state !== 'SIZE_ONLY') process.exitCode = 1;
      break;
    }
    await sleep(500);
  }
  const after = payload(await second.client.callTool({ name: 'alipan_list', arguments: { path: '/Test', limit: 100 } }));
  const hits = (after.items ?? []).filter((x) => x.name === path.posix.basename(remotePath));
  console.log(JSON.stringify({ phase: 'after', hits }));
  if (hits.length !== 1 || hits[0].size !== st.size) process.exitCode = 1;
} finally {
  await second.client.close();
}
