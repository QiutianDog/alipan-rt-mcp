import http from 'node:http';
import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';

export interface MockNode {
  file_id: string;
  name: string;
  type: 'file' | 'folder';
  parent_file_id: string;
  size: number;
  content_hash?: string;
  content_hash_name?: string;
  updated_at?: string;
  created_at?: string;
  category?: string;
  [k: string]: unknown;
}

interface UploadSession {
  fileId: string;
  name: string;
  parentId: string;
  size: number;
  partCount: number;
  parts: Map<number, Buffer>;
}

function sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}

/**
 * 本地模拟阿里云盘 OpenAPI + AList RT 中转，用于离线端到端测试。
 * 不访问外网、不持有真实凭证。
 */
export class MockAlipanServer {
  readonly nodes = new Map<string, MockNode>();
  readonly contents = new Map<string, Buffer>();
  readonly calls: string[] = [];
  readonly tokenCalls: Array<Record<string, unknown>> = [];
  readonly uploads = new Map<string, UploadSession>();
  readonly partPuts: Array<{ uploadId: string; partNumber: number; size: number }> = [];

  private server: http.Server | null = null;
  private nextId = 1;
  private tokenGeneration = 0;
  private currentRt: string;
  private readonly rotate: boolean;
  private readonly expiresIn: number;
  private readonly rejectAllTokens: boolean;

  port = 0;
  baseUrl = '';

  constructor(options: { initialRt?: string; rotateRefreshToken?: boolean; expiresIn?: number; rejectAllTokens?: boolean } = {}) {
    this.currentRt = options.initialRt ?? 'rt-initial';
    this.rotate = options.rotateRefreshToken ?? true;
    this.expiresIn = options.expiresIn ?? 3600;
    this.rejectAllTokens = options.rejectAllTokens ?? false;
    this.addFolder('root', 'Test');
    this.addFolder('root', '媒体');
  }

  get tokenUrl(): string {
    return `${this.baseUrl}/alist/ali_open/token`;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        sendJson(res, 500, { code: 'MockError', message: String(err) });
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    const addr = this.server.address() as AddressInfo;
    this.port = addr.port;
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    return this;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    this.server = null;
  }

  private newId(prefix: string): string {
    return `${prefix}-${this.nextId++}`;
  }

  addFolder(parentId: string, name: string): MockNode {
    const node: MockNode = {
      file_id: this.newId('dir'),
      name,
      type: 'folder',
      parent_file_id: parentId,
      size: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.nodes.set(node.file_id, node);
    return node;
  }

  addFile(parentId: string, name: string, content: Buffer): MockNode {
    const id = this.newId('file');
    this.contents.set(id, content);
    const node: MockNode = {
      file_id: id,
      name,
      type: 'file',
      parent_file_id: parentId,
      size: content.length,
      content_hash: createHash('sha256').update(content).digest('hex'),
      content_hash_name: 'sha256',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.nodes.set(id, node);
    return node;
  }

  findChild(parentId: string, name: string): MockNode | undefined {
    return [...this.nodes.values()].find((n) => n.parent_file_id === parentId && n.name === name);
  }

  findByName(name: string): MockNode | undefined {
    return [...this.nodes.values()].find((n) => n.name === name);
  }

  private listChildren(parentId: string): MockNode[] {
    return [...this.nodes.values()].filter((n) => n.parent_file_id === parentId);
  }

  private okAuth(req: http.IncomingMessage): boolean {
    if (this.rejectAllTokens) return false;
    const h = req.headers['authorization'] ?? '';
    return typeof h === 'string' && h.startsWith('Bearer at-');
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', 'http://localhost');
    if (u.pathname === '/alist/ali_open/token' || u.pathname === '/oauth/access_token') {
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        /* ignore */
      }
      this.tokenCalls.push(body);
      if (body.grant_type !== 'refresh_token' || body.refresh_token !== this.currentRt) {
        sendJson(res, 400, { code: 'invalid_grant', message: 'refresh token invalid' });
        return;
      }
      this.tokenGeneration += 1;
      const nextRt = this.rotate ? `rt-rotated-${this.tokenGeneration}` : this.currentRt;
      this.currentRt = nextRt;
      sendJson(res, 200, {
        access_token: `at-${this.tokenGeneration}`,
        refresh_token: nextRt,
        expires_in: this.expiresIn,
        token_type: 'Bearer',
      });
      return;
    }

    if (u.pathname.startsWith('/upload/') && req.method === 'PUT') {
      const parts = u.pathname.split('/').filter(Boolean);
      const uploadId = parts[1] ?? '';
      const partNo = Number(parts[2]);
      const session = this.uploads.get(uploadId);
      if (!session) {
        res.writeHead(404);
        res.end();
        return;
      }
      const buf = await readBody(req);
      // 真实阿里云盘会返回 400 PartNotSequential：必须按 part_number 顺序上传。
      if (partNo !== session.parts.size + 1) {
        res.writeHead(400, { 'content-type': 'application/xml' });
        res.end('<Error><Code>PartNotSequential</Code><Message>must be sequential part number</Message></Error>');
        return;
      }
      session.parts.set(partNo, buf);
      this.partPuts.push({ uploadId, partNumber: partNo, size: buf.length });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (u.pathname.startsWith('/download/') && req.method === 'GET') {
      const id = decodeURIComponent(u.pathname.slice('/download/'.length));
      const content = this.contents.get(id);
      if (!content) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': content.length });
      res.end(content);
      return;
    }

    if (!u.pathname.startsWith('/adrive/')) {
      sendJson(res, 404, { code: 'NotFound', message: 'no route' });
      return;
    }

    this.calls.push(u.pathname);
    if (!this.okAuth(req)) {
      sendJson(res, 401, { code: 'AccessTokenInvalid', message: 'invalid access token' });
      return;
    }

    const raw = await readBody(req);
    let body: Record<string, unknown> = {};
    try {
      body = raw.length > 0 ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    } catch {
      sendJson(res, 400, { code: 'InvalidParameter', message: 'bad json' });
      return;
    }

    switch (u.pathname) {
      case '/adrive/v1.0/user/getDriveInfo':
        sendJson(res, 200, {
          user_id: 'mock-user-1',
          name: 'mock',
          default_drive_id: 'default-drive',
          resource_drive_id: 'resource-drive',
          backup_drive_id: 'backup-drive',
        });
        return;

      case '/adrive/v1.0/openFile/list': {
        const parentId = String(body.parent_file_id ?? '');
        const limit = Number(body.limit ?? 100);
        const marker = Number(body.marker ?? 0) || 0;
        const all = this.listChildren(parentId);
        const slice = all.slice(marker, marker + limit);
        const next = marker + limit < all.length ? String(marker + limit) : '';
        sendJson(res, 200, { items: slice, next_marker: next });
        return;
      }

      case '/adrive/v1.0/openFile/create': {
        const parentId = String(body.parent_file_id ?? '');
        const name = String(body.name ?? '');
        const type = String(body.type ?? 'file');
        const parentExists = parentId === 'root' || this.nodes.has(parentId);
        if (!parentExists) {
          sendJson(res, 404, { code: 'NotFound.File', message: 'parent not found' });
          return;
        }
        if (this.findChild(parentId, name)) {
          sendJson(res, 409, { code: 'AlreadyExist.File', message: 'file already exists' });
          return;
        }
        if (type === 'folder') {
          const node = this.addFolder(parentId, name);
          sendJson(res, 200, { file_id: node.file_id, type: 'folder', file_name: name });
          return;
        }
        const size = Number(body.size ?? 0);
        const partList = Array.isArray(body.part_info_list) ? (body.part_info_list as Array<{ part_number: number }>) : [];
        const partCount = partList.length;
        const fileId = this.newId('file');
        const uploadId = this.newId('upload');
        this.uploads.set(uploadId, { fileId, name, parentId, size, partCount, parts: new Map() });
        sendJson(res, 200, {
          file_id: fileId,
          upload_id: uploadId,
          rapid_upload: false,
          part_info_list: partList.map((p) => ({
            part_number: p.part_number,
            upload_url: `${this.baseUrl}/upload/${uploadId}/${p.part_number}`,
          })),
        });
        return;
      }

      case '/adrive/v1.0/openFile/getUploadUrl': {
        const uploadId = String(body.upload_id ?? '');
        const session = this.uploads.get(uploadId);
        if (!session) {
          sendJson(res, 404, { code: 'NotFound.Upload', message: 'upload not found' });
          return;
        }
        const list = Array.isArray(body.part_info_list) ? (body.part_info_list as Array<{ part_number: number }>) : [];
        sendJson(res, 200, {
          file_id: session.fileId,
          upload_id: uploadId,
          part_info_list: list.map((p) => ({
            part_number: p.part_number,
            upload_url: `${this.baseUrl}/upload/${uploadId}/${p.part_number}`,
          })),
        });
        return;
      }

      case '/adrive/v1.0/openFile/complete': {
        const uploadId = String(body.upload_id ?? '');
        const session = this.uploads.get(uploadId);
        if (!session) {
          sendJson(res, 404, { code: 'NotFound.Upload', message: 'upload not found' });
          return;
        }
        const chunks: Buffer[] = [];
        for (let i = 1; i <= session.partCount; i++) chunks.push(session.parts.get(i) ?? Buffer.alloc(0));
        const content = Buffer.concat(chunks);
        if (content.length !== session.size) {
          sendJson(res, 400, { code: 'InvalidParameter', message: `size mismatch ${content.length} != ${session.size}` });
          return;
        }
        this.contents.set(session.fileId, content);
        this.nodes.set(session.fileId, {
          file_id: session.fileId,
          name: session.name,
          type: 'file',
          parent_file_id: session.parentId,
          size: content.length,
          content_hash: createHash('sha256').update(content).digest('hex'),
          content_hash_name: 'sha256',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        sendJson(res, 200, {
          file_id: session.fileId,
          file_name: session.name,
          parent_file_id: session.parentId,
          size: content.length,
        });
        return;
      }

      case '/adrive/v1.0/openFile/getDownloadUrl': {
        const id = String(body.file_id ?? '');
        if (!this.contents.has(id)) {
          sendJson(res, 404, { code: 'NotFound.File', message: 'not found' });
          return;
        }
        sendJson(res, 200, { url: `${this.baseUrl}/download/${encodeURIComponent(id)}`, expiration: new Date(Date.now() + 3600e3).toISOString() });
        return;
      }

      case '/adrive/v1.0/openFile/recyclebin/trash': {
        const id = String(body.file_id ?? '');
        if (!this.nodes.has(id)) {
          sendJson(res, 404, { code: 'NotFound.File', message: 'not found' });
          return;
        }
        this.nodes.delete(id);
        sendJson(res, 200, {});
        return;
      }

      case '/adrive/v1.0/openFile/move': {
        const id = String(body.file_id ?? '');
        const node = this.nodes.get(id);
        if (!node) {
          sendJson(res, 404, { code: 'NotFound.File', message: 'not found' });
          return;
        }
        const toParent = String(body.to_parent_file_id ?? '');
        const newName = typeof body.new_name === 'string' ? body.new_name : node.name;
        if (this.findChild(toParent, newName)) {
          sendJson(res, 409, { code: 'AlreadyExist.File', message: 'target exists' });
          return;
        }
        node.parent_file_id = toParent;
        node.name = newName;
        sendJson(res, 200, { file_id: id, exist: false });
        return;
      }

      default:
        sendJson(res, 404, { code: 'NotFound', message: `no mock for ${u.pathname}` });
    }
  }
}
