import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MockAlipanServer } from './helpers/mock-alipan.js';
import { loadConfig } from '../src/config.js';
import { buildServer, createContext, resumePendingJobs, type AppContext } from '../src/server.js';

let mock: MockAlipanServer;
let ctx: AppContext;
let server: ReturnType<typeof buildServer>;
let client: Client;
let tmp: string;
let rtPath: string;
let testEnv: NodeJS.ProcessEnv;

function textPayload(result: unknown): Record<string, unknown> {
  const r = result as { content?: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> };
  if (r.structuredContent) return r.structuredContent;
  const text = r.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  return textPayload(result);
}

beforeEach(async () => {
  mock = await new MockAlipanServer({ initialRt: 'rt-initial-abcdefghijklmnopqrstuvwxyz' }).start();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alipan-rt-mcp-e2e-'));
  rtPath = path.join(tmp, 'rt');
  fs.writeFileSync(rtPath, 'rt-initial-abcdefghijklmnopqrstuvwxyz\n', { mode: 0o600 });
  testEnv = {
    ...process.env,
    ALIPAN_RT_HOME: path.join(tmp, 'home'),
    ALIPAN_RT_FILE: rtPath,
    ALIPAN_API_BASE_URL: mock.baseUrl,
    ALIPAN_RT_TOKEN_URL: mock.tokenUrl,
    ALIPAN_RT_ALLOWED_SOURCE_ROOTS: `${tmp},${process.cwd()}`,
    ALIPAN_RT_DOWNLOAD_ROOT: path.join(tmp, 'downloads'),
    ALIPAN_RT_DRY_RUN: 'true',
    ALIPAN_RT_VERIFY: 'standard',
  };
  ctx = createContext(loadConfig(testEnv), testEnv);
  server = buildServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'e2e-test', version: '1.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  ctx.jobStore.close();
  await mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('MCP tool surface', () => {
  it('exposes all tools with the alipan_ prefix', async () => {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    for (const required of [
      'alipan_auth_status',
      'alipan_list',
      'alipan_search',
      'alipan_mkdir',
      'alipan_upload',
      'alipan_download',
      'alipan_move',
      'alipan_delete',
      'alipan_trash_preview',
      'alipan_trash',
      'alipan_job_status',
      'alipan_job_retry',
      'alipan_job_list',
    ]) {
      expect(names).toContain(required);
    }
    expect(names.every((n) => n.startsWith('alipan_'))).toBe(true);
  });

  it('auth_status reports authorization without leaking tokens', async () => {
    const p = await call('alipan_auth_status');
    expect(p.ok).toBe(true);
    expect(p.authorized).toBe(true);
    expect(p.drive_kind).toBe('resource');
    expect(p.account).toBe('default');
    expect(p.expires_in_seconds).toBeGreaterThan(0);
    const text = JSON.stringify(p);
    expect(text).not.toContain('at-1');
    expect(text).not.toContain('rt-initial');
    expect(text).not.toContain('rt-rotated');
    // RT 已轮换并写回文件
    expect(fs.readFileSync(rtPath, 'utf8').trim()).toBe('rt-rotated-1');
  });

  it('lists the root and paginates', async () => {
    const p = await call('alipan_list', { path: '/' });
    expect(p.ok).toBe(true);
    expect(Array.isArray(p.items)).toBe(true);
    const names = (p.items as Array<{ name: string }>).map((i) => i.name);
    expect(names).toContain('Test');
    expect(p.next_cursor).toBeNull();
  });
});

describe('upload → verify → conflict', () => {
  it('dry_run previews and does not create jobs, then uploads the 18-byte sample', async () => {
    const local = path.join(tmp, 'demo.txt');
    const body = Buffer.from('测试上传文件', 'utf8');
    expect(body.length).toBe(18);
    fs.writeFileSync(local, body);

    const preview = await call('alipan_upload', { local_path: local, remote_path: '/Test/demo.txt', dry_run: true });
    expect(preview.ok).toBe(true);
    expect(preview.dry_run).toBe(true);
    expect(preview.local_size).toBe(18);
    expect(preview.action).toBe('upload');
    expect(ctx.jobStore.listJobs(10).length).toBe(0);

    const started = await call('alipan_upload', { local_path: local, remote_path: '/Test/demo.txt', dry_run: false });
    expect(started.ok).toBe(true);
    expect(started.state).toBe('QUEUED');
    expect(typeof started.job_id).toBe('string');

    const done = await ctx.runner.waitFor(String(started.job_id), 30_000);
    expect(done?.state).toBe('VERIFIED');

    const node = mock.findByName('demo.txt');
    expect(node).toBeTruthy();
    expect(node?.size).toBe(18);
    expect(mock.contents.get(node?.file_id ?? '')?.toString('utf8')).toBe('测试上传文件');

    const st = await call('alipan_job_status', { job_id: String(started.job_id) });
    expect(st.state).toBe('VERIFIED');
    expect(st.size).toBe(18);
    expect(st.parts_done).toBe(1);

    const conflict = await call('alipan_upload', { local_path: local, remote_path: '/Test/demo.txt', dry_run: false, wait: true });
    expect(conflict.state).toBe('CONFLICT');
  });

  it('uploads the zero-byte test/1.txt to /Test', async () => {
    const local = path.join(process.cwd(), 'test', '1.txt');
    expect(fs.statSync(local).size).toBe(0);
    const r = await call('alipan_upload', { local_path: local, remote_path: '/Test/1.txt', dry_run: false, wait: true });
    expect(r.state).toBe('VERIFIED');
    const node = mock.findByName('1.txt');
    expect(node?.size).toBe(0);
  });

  it('downloads the uploaded file and verifies its content', async () => {
    const local = path.join(tmp, 'src.txt');
    const content = Buffer.from('hello alipan download', 'utf8');
    fs.writeFileSync(local, content);
    const up = await call('alipan_upload', { local_path: local, remote_path: '/Test/src.txt', dry_run: false, wait: true });
    expect(up.state).toBe('VERIFIED');

    const dest = path.join(tmp, 'downloads', 'src-copy.txt');
    const down = await call('alipan_download', { remote_path: '/Test/src.txt', local_path: dest, wait: true });
    expect(down.state).toBe('VERIFIED');
    expect(fs.readFileSync(dest).equals(content)).toBe(true);
  });
});

describe('chunked upload and resume', () => {
  it('splits a file into 5-byte parts and uploads them sequentially', async () => {
    ctx.config.chunkSize = 5;
    ctx.config.partConcurrency = 1;
    const local = path.join(tmp, 'chunked.txt');
    const content = Buffer.from('0123456789abcdefghij', 'utf8'); // 20 bytes
    fs.writeFileSync(local, content);

    const r = await call('alipan_upload', { local_path: local, remote_path: '/Test/chunked.txt', dry_run: false, wait: true });
    expect(r.state).toBe('VERIFIED');
    const st = await call('alipan_job_status', { job_id: String(r.job_id) });
    expect(st.parts).toBe(4);
    expect(st.parts_done).toBe(4);
    const node = mock.findByName('chunked.txt');
    expect(node?.size).toBe(20);
    expect(mock.contents.get(node?.file_id ?? '')?.equals(content)).toBe(true);
    const session = [...mock.uploads.values()].find((s) => s.name === 'chunked.txt');
    expect(session?.parts.size).toBe(4);
  });

  it('resumes after a simulated crash without re-uploading a done part', async () => {
    ctx.config.chunkSize = 5;
    ctx.config.partConcurrency = 1;
    const local = path.join(tmp, 'resume.txt');
    const content = Buffer.from('0123456789abcdefghij', 'utf8');
    fs.writeFileSync(local, content);

    const job = ctx.jobStore.createJob({ type: 'upload', local_path: local, remote_path: '/Test/resume.txt', size: 20 });
    const driveId = await ctx.drive.getDriveId();
    const parent = await ctx.drive.resolveParent('/Test/resume.txt', { createMissing: true });
    const created = await ctx.api.createFile({
      drive_id: driveId,
      parent_file_id: parent.parentId,
      name: parent.name,
      type: 'file',
      check_name_mode: 'refuse',
      size: 20,
      part_info_list: [1, 2, 3, 4].map((n) => ({ part_number: n })),
    });
    expect(created.file_id).toBeTruthy();
    expect(created.upload_id).toBeTruthy();
    ctx.jobStore.updateJob(job.id, { file_id: created.file_id ?? null, upload_id: created.upload_id ?? null });
    ctx.jobStore.insertParts(job.id, [0, 1, 2, 3].map((i) => ({ part_number: i + 1, offset: i * 5, length: 5 })));

    const urlResp = await ctx.api.getUploadUrl({
      drive_id: driveId,
      file_id: created.file_id ?? '',
      upload_id: created.upload_id ?? '',
      part_info_list: [{ part_number: 1 }],
    });
    const url = urlResp.part_info_list?.[0]?.upload_url ?? '';
    const put = await fetch(url, { method: 'PUT', body: content.subarray(0, 5), headers: { 'content-length': '5' } });
    expect(put.ok).toBe(true);
    ctx.jobStore.markPartDone(job.id, 1);
    ctx.jobStore.updateJob(job.id, { state: 'TRANSFERRING', bytes_done: 5, attempts: 1 });
    expect(mock.partPuts.filter((p) => p.partNumber === 1).length).toBe(1);

    const ctx2 = createContext(ctx.config, testEnv);
    try {
      expect(resumePendingJobs(ctx2)).toBe(1);
      const done = await ctx2.runner.waitFor(job.id, 30_000);
      expect(done?.state).toBe('VERIFIED');
      expect(done?.attempts).toBe(2);
      expect(mock.contents.get(created.file_id ?? '')?.equals(content)).toBe(true);
      expect(mock.partPuts.filter((p) => p.partNumber === 1).length).toBe(1);
      expect(mock.partPuts.filter((p) => p.partNumber === 4).length).toBe(1);
    } finally {
      ctx2.jobStore.close();
    }
  });
});

describe('trash preview → confirm, mkdir, move, search', () => {
  it('trash requires the issued one-time ticket', async () => {
    const local = path.join(tmp, 'trashme.txt');
    fs.writeFileSync(local, 'trash me');
    await call('alipan_upload', { local_path: local, remote_path: '/Test/trashme.txt', dry_run: false, wait: true });
    expect(mock.findByName('trashme.txt')).toBeTruthy();

    const preview = await call('alipan_trash_preview', { remote_path: '/Test/trashme.txt' });
    expect(preview.requires_confirmation).toBe(true);
    expect(preview.operation_id).toBeTruthy();
    expect(mock.findByName('trashme.txt')).toBeTruthy(); // preview 不删

    const done = await call('alipan_trash', { operation_id: String(preview.operation_id) });
    expect(done.state).toBe('TRASHED');
    expect(mock.findByName('trashme.txt')).toBeFalsy();

    const second = (await client.callTool({ name: 'alipan_trash', arguments: { operation_id: String(preview.operation_id) } })) as { isError?: boolean };
    expect(second.isError).toBe(true);
    expect(textPayload(second).code).toBe('TICKET_USED');
  });

  it('mkdir / move / search work through the MCP surface', async () => {
    const mk = await call('alipan_mkdir', { path: '/Test/subdir' });
    expect(mk.ok).toBe(true);
    expect(mk.created).toBe(true);

    const local = path.join(tmp, 'moveme.txt');
    fs.writeFileSync(local, 'move me');
    await call('alipan_upload', { local_path: local, remote_path: '/Test/moveme.txt', dry_run: false, wait: true });
    const mv = await call('alipan_move', { remote_path: '/Test/moveme.txt', destination_path: '/Test/subdir/moved.txt' });
    expect(mv.moved).toBe(true);
    expect(mock.findByName('moved.txt')).toBeTruthy();

    const sr = await call('alipan_search', { query: 'moved' });
    expect((sr.items as Array<{ name: string }>).some((x) => x.name === 'moved.txt')).toBe(true);
  });
});
