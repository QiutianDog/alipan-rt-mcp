import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { downloadFixture, timedDownload } from './helpers/download-fixture.js';

const fixtures: ReturnType<typeof downloadFixture>[] = [];
function setup(item: Parameters<typeof downloadFixture>[0] = {}) {
  const fixture = downloadFixture(item);
  fixtures.push(fixture);
  return fixture;
}
const hash = (algorithm: string, content: string) => createHash(algorithm).update(content).digest('hex');
function respond(body = 'abcdef', init?: ResponseInit) {
  vi.stubGlobal('fetch', async () => new Response(body, init));
}
async function until(predicate: () => boolean, timeout = 1_500) {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

describe('download integrity and publication', () => {
  it.each(['sha256', 'sha1'])('publishes matching %s content as VERIFIED', async (algorithm) => {
    const fixture = setup({ content_hash_name: algorithm.toUpperCase(), content_hash: hash(algorithm, 'abcdef').toUpperCase() });
    respond();
    expect((await fixture.run()).state).toBe('VERIFIED');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
    expect(fs.existsSync(fixture.partPath)).toBe(false);
  });

  it('retains an equal-size hash mismatch for review without publishing it', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'ABCDEF') });
    respond();
    expect((await fixture.run()).state).toBe('NEEDS_REVIEW');
    expect(fs.existsSync(fixture.finalPath)).toBe(false);
    expect(fs.readFileSync(fixture.partPath, 'utf8')).toBe('abcdef');
  });

  it.each([
    { label: 'missing', metadata: {} },
    { label: 'unsupported', metadata: { content_hash_name: 'crc64', content_hash: '1234' } },
  ])('reports SIZE_ONLY for $label content hash', async ({ metadata }) => {
    const fixture = setup(metadata);
    respond();
    expect((await fixture.run()).state).toBe('SIZE_ONLY');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
  });

  it('never replaces an existing final destination', async () => {
    const fixture = setup();
    fs.writeFileSync(fixture.finalPath, 'existing-data');
    respond();
    expect((await fixture.run()).state).toBe('CONFLICT');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('existing-data');
  });

  it('preserves a destination created after transfer starts but before publication', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    vi.stubGlobal('fetch', async () => {
      fs.writeFileSync(fixture.finalPath, 'created-during-download');
      return new Response('abcdef');
    });
    expect((await fixture.run()).state).toBe('CONFLICT');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('created-during-download');
    expect(fs.readFileSync(fixture.partPath, 'utf8')).toBe('abcdef');
  });
});

describe('download progress and safe resume', () => {
  it('persists known size and live progress, including after a stream failure', async () => {
    const fixture = setup({ size: 524_288 });
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(Buffer.alloc(262_144, 65)); } })));
    const running = fixture.run();
    let during: ReturnType<typeof fixture.current>;
    try {
      await until(() => fixture.current().bytes_done > 0);
      during = fixture.current();
    } finally {
      stream.error(new Error('connection interrupted'));
      await running;
    }
    expect(during!.state).toBe('TRANSFERRING');
    expect(during!.size).toBe(524_288);
    expect(during!.bytes_done).toBeGreaterThan(0);
    expect(fixture.current().bytes_done).toBe(fs.statSync(fixture.partPath).size);
    expect(fixture.current().bytes_done).toBe(262_144);
    expect(JSON.parse(fixture.current().details!).download_snapshot).toMatchObject({ file_id: 'remote-file', size: 524_288 });
    expect(fs.existsSync(fixture.finalPath)).toBe(false);
  });

  it('uses Range and appends a valid 206 response to an identity-matched partial file', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    fixture.seedPart('abc');
    let range: string | null = null;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      range = new Headers(init?.headers).get('range');
      return new Response('def', { status: 206, headers: { 'content-range': 'bytes 3-5/6', 'content-length': '3' } });
    });
    expect((await fixture.run()).state).toBe('VERIFIED');
    expect(range).toBe('bytes=3-');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
    expect(fixture.current().bytes_done).toBe(6);
  });

  it('resumes a truncated response on the same runner using its persisted progress and identity', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    respond('abc');
    const interrupted = await fixture.run();
    expect(interrupted.state).toBe('RETRY_WAIT');
    expect(interrupted.size).toBe(6);
    expect(interrupted.bytes_done).toBe(3);
    expect(interrupted.bytes_done).toBe(fs.statSync(fixture.partPath).size);
    expect(JSON.parse(interrupted.details!).download_snapshot).toEqual(fixture.snapshot());
    expect(fs.readFileSync(fixture.partPath, 'utf8')).toBe('abc');
    expect(fs.existsSync(fixture.finalPath)).toBe(false);

    let range: string | null = null;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      range = new Headers(init?.headers).get('range');
      return new Response('def', { status: 206, headers: { 'content-range': 'bytes 3-5/6', 'content-length': '3' } });
    });
    const completed = await fixture.run();
    expect(completed.state).toBe('VERIFIED');
    expect(range).toBe('bytes=3-');
    expect(completed.bytes_done).toBe(6);
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
    expect(fs.existsSync(fixture.partPath)).toBe(false);
  });

  it('restarts instead of appending when a Range request receives 200', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    fixture.seedPart('abc');
    let range: string | null = null;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      range = new Headers(init?.headers).get('range');
      return new Response('abcdef');
    });
    expect((await fixture.run()).state).toBe('VERIFIED');
    expect(range).toBe('bytes=3-');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
  });

  it('rejects a 206 with a mismatched Content-Range without extending the partial file', async () => {
    const fixture = setup();
    fixture.seedPart('abc');
    respond('def', { status: 206, headers: { 'content-range': 'bytes 2-4/6' } });
    expect((await fixture.run()).state).toBe('NEEDS_REVIEW');
    expect(fs.readFileSync(fixture.partPath, 'utf8')).toBe('abc');
    expect(fs.existsSync(fixture.finalPath)).toBe(false);
  });

  it('verifies and publishes an already complete partial file without requesting another range', async () => {
    const fixture = setup({ content_hash_name: 'sha1', content_hash: hash('sha1', 'abcdef') });
    fixture.seedPart('abcdef');
    let requested = false;
    vi.stubGlobal('fetch', async () => { requested = true; throw new Error('Complete partial file needs no GET'); });
    expect((await fixture.run()).state).toBe('VERIFIED');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
    expect(fs.existsSync(fixture.partPath)).toBe(false);
    expect(requested).toBe(false);
  });

  it.each([
    { label: 'file identity', change: { file_id: 'replaced-file' } },
    { label: 'size', change: { size: 9 } },
    { label: 'hash', change: { content_hash: 'different-hash' } },
  ])('does not mix a partial file with a changed remote $label', async ({ change }) => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    fixture.seedPart('abc');
    Object.assign(fixture.remote, change);
    respond();
    expect((await fixture.run()).state).toBe('NEEDS_REVIEW');
    expect(fs.existsSync(fixture.finalPath)).toBe(false);
    expect(fs.readFileSync(fixture.partPath, 'utf8')).toBe('abc');
  });

  it('safely starts over for a legacy partial file without an identity snapshot', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    fixture.seedPart('WRONG', null);
    let range: string | null = null;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      range = new Headers(init?.headers).get('range');
      return new Response('abcdef');
    });
    expect((await fixture.run()).state).toBe('VERIFIED');
    expect(range).toBeNull();
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
  });

  it.each(['XXX', 'XXXXXX'])('does not trust legacy bytes %s after a failed request and another retry', async (legacy) => {
    const fixture = setup();
    fixture.seedPart(legacy, null);
    vi.stubGlobal('fetch', async () => { throw new TypeError('connection reset before response'); });
    expect((await fixture.run()).state).toBe('RETRY_WAIT');
    let range: string | null = null;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      range = new Headers(init?.headers).get('range');
      return range ? new Response('def', { status: 206, headers: { 'content-range': 'bytes 3-5/6' } }) : new Response('abcdef');
    });
    expect((await fixture.run()).state).toBe('SIZE_ONLY');
    expect(range).toBeNull();
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
  });
});

describe('download lifetime and I/O failures', () => {
  it('resets the idle timeout on each chunk while outliving the API request timeout with total timeout disabled', async () => {
    const fixture = setup({ content_hash_name: 'sha256', content_hash: hash('sha256', 'abcdef') });
    fixture.config.downloadIdleTimeoutMs = 70;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => timedDownload([
      { after: 40, text: 'ab' }, { after: 40, text: 'cd' }, { after: 40, text: 'ef' },
    ], init?.signal));
    expect((await fixture.run()).state).toBe('VERIFIED');
    expect(fs.readFileSync(fixture.finalPath, 'utf8')).toBe('abcdef');
  });

  it('aborts a stalled response using the configured download idle timeout', async () => {
    const fixture = setup();
    fixture.config.downloadIdleTimeoutMs = 40;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => timedDownload([{ after: 300, text: 'abcdef' }], init?.signal));
    expect((await fixture.run()).state).toBe('RETRY_WAIT');
    expect(fs.existsSync(fixture.finalPath)).toBe(false);
  });

  it('enforces an optional total timeout even while chunks keep arriving', async () => {
    const fixture = setup();
    fixture.config.downloadIdleTimeoutMs = 200;
    fixture.config.downloadTotalTimeoutMs = 80;
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => timedDownload([
      { after: 30, text: 'ab' }, { after: 30, text: 'cd' }, { after: 120, text: 'ef' },
    ], init?.signal));
    expect((await fixture.run()).state).toBe('RETRY_WAIT');
    expect(fs.existsSync(fixture.finalPath)).toBe(false);
    expect(fixture.current().bytes_done).toBeGreaterThan(0);
  });

  it('records an actual write error without crashing the process', async () => {
    const fixture = setup();
    const childRoot = path.join(fixture.root, 'write-error-child');
    const child = fileURLToPath(new URL('./helpers/download-write-error.ts', import.meta.url));
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', child, childRoot], { timeout: 5_000 });
    expect(JSON.parse(result.stdout)).toEqual({ state: 'FAILED', finalExists: false });
  });
});
