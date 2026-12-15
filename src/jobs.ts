import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from './util.js';

export type JobType = 'upload' | 'download';

export type JobState =
  | 'QUEUED'
  | 'TRANSFERRING'
  | 'VERIFYING'
  | 'VERIFIED'
  | 'SIZE_ONLY'
  | 'CONFLICT'
  | 'AUTH_REQUIRED'
  | 'RETRY_WAIT'
  | 'NEEDS_REVIEW'
  | 'FAILED';

export interface JobRecord {
  id: string;
  type: JobType;
  state: JobState;
  account: string;
  drive_kind: string;
  drive_id: string | null;
  local_path: string | null;
  remote_path: string | null;
  size: number | null;
  sha256: string | null;
  file_id: string | null;
  upload_id: string | null;
  bytes_done: number;
  attempts: number;
  verify: string | null;
  message: string | null;
  details: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobPart {
  job_id: string;
  part_number: number;
  offset: number;
  length: number;
  state: string;
}

export interface TrashTicket {
  operation_id: string;
  drive_id: string;
  file_id: string;
  path: string;
  name: string;
  size: number | null;
  type: string | null;
  operator: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

const JOB_COLUMNS = [
  'state',
  'drive_id',
  'local_path',
  'remote_path',
  'size',
  'sha256',
  'file_id',
  'upload_id',
  'bytes_done',
  'attempts',
  'verify',
  'message',
  'details',
] as const;

type JobPatch = Partial<Pick<JobRecord, (typeof JOB_COLUMNS)[number]>>;

export class JobStore {
  private readonly db: DatabaseSync;

  constructor(
    dbPath: string,
    private readonly account: string,
    private readonly driveKind: string,
  ) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        state TEXT NOT NULL,
        account TEXT NOT NULL,
        drive_kind TEXT NOT NULL,
        drive_id TEXT,
        local_path TEXT,
        remote_path TEXT,
        size INTEGER,
        sha256 TEXT,
        file_id TEXT,
        upload_id TEXT,
        bytes_done INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        verify TEXT,
        message TEXT,
        details TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);

      CREATE TABLE IF NOT EXISTS job_parts (
        job_id TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        offset INTEGER NOT NULL,
        length INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (job_id, part_number)
      );

      CREATE TABLE IF NOT EXISTS trash_tickets (
        operation_id TEXT PRIMARY KEY,
        drive_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER,
        type TEXT,
        operator TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );

    `);
  }

  close(): void {
    this.db.close();
  }

  createJob(input: {
    type: JobType;
    local_path: string | null;
    remote_path: string;
    size: number | null;
    sha256?: string | null;
    drive_id?: string | null;
  }): JobRecord {
    const id = newId('job');
    const now = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO jobs (id, type, state, account, drive_kind, drive_id, local_path, remote_path, size, sha256, created_at, updated_at)
       VALUES (?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    stmt.run(
      id,
      input.type,
      this.account,
      this.driveKind,
      input.drive_id ?? null,
      input.local_path,
      input.remote_path,
      input.size,
      input.sha256 ?? null,
      now,
      now,
    );
    const job = this.getJob(id);
    if (!job) throw new Error('createJob failed');
    return job;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? (row as unknown as JobRecord) : null;
  }

  listJobs(limit = 20): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as unknown as JobRecord[];
    return rows;
  }

  updateJob(id: string, patch: JobPatch): void {
    const keys = Object.keys(patch) as Array<keyof JobPatch>;
    if (keys.length === 0) return;
    const sets: string[] = [];
    const params: Array<unknown> = [];
    for (const k of keys) {
      if (!(JOB_COLUMNS as readonly string[]).includes(k)) continue;
      sets.push(`${k} = ?`);
      params.push(patch[k] ?? null);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(id);
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...(params as never[]));
  }

  insertParts(jobId: string, parts: Array<{ part_number: number; offset: number; length: number }>): void {
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO job_parts (job_id, part_number, offset, length, state) VALUES (?, ?, ?, ?, ?)',
    );
    for (const p of parts) {
      const existing = this.db
        .prepare('SELECT state FROM job_parts WHERE job_id = ? AND part_number = ?')
        .get(jobId, p.part_number) as { state?: string } | undefined;
      stmt.run(jobId, p.part_number, p.offset, p.length, existing?.state === 'done' ? 'done' : 'pending');
    }
  }

  getParts(jobId: string): JobPart[] {
    return this.db
      .prepare('SELECT * FROM job_parts WHERE job_id = ? ORDER BY part_number ASC')
      .all(jobId) as unknown as JobPart[];
  }

  markPartDone(jobId: string, partNumber: number): void {
    this.db.prepare("UPDATE job_parts SET state = 'done' WHERE job_id = ? AND part_number = ?").run(jobId, partNumber);
  }

  countDoneParts(jobId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM job_parts WHERE job_id = ? AND state = 'done'")
      .get(jobId) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  doneBytes(jobId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(length), 0) AS s FROM job_parts WHERE job_id = ? AND state = 'done'")
      .get(jobId) as { s: number } | undefined;
    return Number(row?.s ?? 0);
  }

  resetPartsForRetry(jobId: string): void {
    this.db.prepare("UPDATE job_parts SET state = 'pending' WHERE job_id = ? AND state != 'done'").run(jobId);
  }

  createTrashTicket(input: {
    drive_id: string;
    file_id: string;
    path: string;
    name: string;
    size: number | null;
    type: string | null;
    operator: string;
    ttlMs: number;
  }): TrashTicket {
    const operation_id = newId('trash');
    const created = nowIso();
    const expires = new Date(Date.now() + input.ttlMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO trash_tickets (operation_id, drive_id, file_id, path, name, size, type, operator, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        operation_id,
        input.drive_id,
        input.file_id,
        input.path,
        input.name,
        input.size,
        input.type,
        input.operator,
        created,
        expires,
      );
    return this.getTrashTicket(operation_id) as TrashTicket;
  }

  getTrashTicket(operationId: string): TrashTicket | null {
    const row = this.db.prepare('SELECT * FROM trash_tickets WHERE operation_id = ?').get(operationId) as
      | Record<string, unknown>
      | undefined;
    return row ? (row as unknown as TrashTicket) : null;
  }

  markTrashTicketConsumed(operationId: string): void {
    this.db.prepare('UPDATE trash_tickets SET consumed_at = ? WHERE operation_id = ?').run(nowIso(), operationId);
  }
}
