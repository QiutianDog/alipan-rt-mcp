import { AppError } from './errors.js';
import type { AlipanApi, DriveInfoResponse, FileItem, PartInfo } from './alipan-api.js';
import { isAllowedRemotePath, normalizeRemotePath, type AppConfig } from './config.js';

const PAGE_LIMIT = 100;
const MAX_PAGES = 2000;

export interface ResolvedPath {
  path: string;
  fileId: string;
  parentId: string | null;
  name: string | null;
  isRoot: boolean;
  item: FileItem | null;
}

export function toPublicItem(item: FileItem): Record<string, unknown> {
  const out: Record<string, unknown> = {
    file_id: item.file_id,
    name: item.name,
    type: item.type,
    size: typeof item.size === 'number' ? item.size : 0,
  };
  if (item.updated_at) out.updated_at = item.updated_at;
  if (item.created_at) out.created_at = item.created_at;
  if (item.category) out.category = item.category;
  if (item.content_hash) out.content_hash = item.content_hash;
  if (item.content_hash_name) out.content_hash_name = item.content_hash_name;
  if (item.file_extension) out.file_extension = item.file_extension;
  return out;
}

export function splitRemoteParent(remotePath: string): { parentPath: string; name: string } {
  const p = normalizeRemotePath(remotePath);
  if (p === '/') throw new AppError('INVALID_ARGUMENT', '不能对根目录执行该操作');
  const idx = p.lastIndexOf('/');
  const parentPath = idx <= 0 ? '/' : p.slice(0, idx);
  const name = p.slice(idx + 1);
  if (!name) throw new AppError('INVALID_ARGUMENT', '路径缺少文件名');
  return { parentPath, name };
}

export class DriveService {
  private info: DriveInfoResponse | null = null;
  private infoPromise: Promise<DriveInfoResponse> | null = null;
  private driveIdCache: string | null = null;

  constructor(
    private readonly api: AlipanApi,
    private readonly config: AppConfig,
  ) {}

  async getDriveInfo(force = false): Promise<DriveInfoResponse> {
    if (this.info && !force) return this.info;
    if (this.infoPromise && !force) return this.infoPromise;
    const p = this.api.getDriveInfo();
    this.infoPromise = p;
    try {
      const v = await p;
      this.info = v;
      return v;
    } finally {
      if (this.infoPromise === p) this.infoPromise = null;
    }
  }

  /** 按 config.driveKind 选盘。资源库缺失时明确报错，绝不退回默认盘。 */
  async getDriveId(): Promise<string> {
    if (this.driveIdCache) return this.driveIdCache;
    const info = await this.getDriveInfo();
    const id = this.config.driveKind === 'resource' ? info.resource_drive_id : info.default_drive_id;
    if (!id || typeof id !== 'string') {
      throw new AppError(
        'UNSUPPORTED',
        this.config.driveKind === 'resource'
          ? '账号没有 resource_drive_id（资源库），已停止；不会改用默认盘'
          : '账号没有 default_drive_id（默认盘）',
      );
    }
    this.driveIdCache = id;
    return id;
  }

  assertAllowed(remotePath: string): string {
    const p = normalizeRemotePath(remotePath);
    if (!isAllowedRemotePath(p, this.config.allowedRemoteRoots)) {
      throw new AppError('FORBIDDEN_PATH', `路径不在允许的远端根内：${p}`);
    }
    return p;
  }

  async listPage(
    parentId: string,
    marker = '',
    limit = PAGE_LIMIT,
  ): Promise<{ items: FileItem[]; next_marker: string }> {
    const driveId = await this.getDriveId();
    const res = await this.api.listFiles({
      drive_id: driveId,
      parent_file_id: parentId,
      limit: Math.min(PAGE_LIMIT, Math.max(1, limit)),
      marker,
    });
    const items = Array.isArray(res.items) ? res.items : [];
    const next = typeof res.next_marker === 'string' ? res.next_marker : '';
    return { items, next_marker: next };
  }

  /** 翻完所有页；对重复游标做防护。 */
  async listAll(parentId: string): Promise<FileItem[]> {
    const out: FileItem[] = [];
    const seen = new Set<string>();
    let marker = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.listPage(parentId, marker, PAGE_LIMIT);
      out.push(...r.items);
      if (!r.next_marker) return out;
      if (seen.has(r.next_marker)) break;
      seen.add(r.next_marker);
      marker = r.next_marker;
    }
    throw new AppError('API_ERROR', '目录分页游标未终止，已停止以避免死循环');
  }

  async findChild(parentId: string, name: string): Promise<FileItem | null> {
    let marker = '';
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.listPage(parentId, marker, PAGE_LIMIT);
      for (const it of r.items) {
        if (it.name === name) return it;
      }
      if (!r.next_marker) return null;
      if (seen.has(r.next_marker)) return null;
      seen.add(r.next_marker);
      marker = r.next_marker;
    }
    return null;
  }

  private async makeFolder(parentId: string, name: string): Promise<FileItem> {
    const driveId = await this.getDriveId();
    const res = await this.api.createFile({
      drive_id: driveId,
      parent_file_id: parentId,
      name,
      type: 'folder',
      check_name_mode: 'refuse',
    });
    if (!res.file_id) {
      throw new AppError('API_ERROR', `创建目录失败：响应缺少 file_id（${name}）`);
    }
    return {
      file_id: res.file_id,
      name,
      type: 'folder',
      size: 0,
      parent_file_id: parentId,
    };
  }

  async resolvePath(remotePath: string, opts: { createMissing?: boolean } = {}): Promise<ResolvedPath> {
    const p = this.assertAllowed(remotePath);
    if (p === '/') {
      return { path: '/', fileId: 'root', parentId: null, name: null, isRoot: true, item: null };
    }
    const segs = p.split('/').filter(Boolean);
    let parentId = 'root';
    let lastParentId = 'root';
    let current: FileItem | null = null;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i] as string;
      let child = await this.findChild(parentId, seg);
      if (!child && opts.createMissing) {
        child = await this.makeFolder(parentId, seg);
      }
      if (!child) {
        throw new AppError('NOT_FOUND', `路径不存在：${p}（缺少「${seg}」）`);
      }
      if (i < segs.length - 1 && child.type !== 'folder') {
        throw new AppError('INVALID_ARGUMENT', `路径中的「${seg}」不是目录：${p}`);
      }
      current = child;
      lastParentId = parentId;
      parentId = child.file_id;
    }
    if (!current) throw new AppError('NOT_FOUND', `路径不存在：${p}`);
    return {
      path: p,
      fileId: current.file_id,
      parentId: lastParentId,
      name: current.name,
      isRoot: false,
      item: current,
    };
  }

  /** 解析 remotePath 的父目录；可选自动补建缺失目录。返回 parentId 与文件名。 */
  async resolveParent(remotePath: string, opts: { createMissing?: boolean } = {}): Promise<{ parentId: string; name: string; path: string }> {
    const p = this.assertAllowed(remotePath);
    const { parentPath, name } = splitRemoteParent(p);
    const parent = await this.resolvePath(parentPath, opts);
    if (!parent.isRoot && parent.item?.type !== 'folder') {
      throw new AppError('INVALID_ARGUMENT', `父路径不是目录：${parentPath}`);
    }
    return { parentId: parent.fileId, name, path: p };
  }

  async listDirectory(
    remotePath: string,
    cursor = '',
    limit = 50,
  ): Promise<{ path: string; parent_file_id: string; items: Record<string, unknown>[]; next_cursor: string | null }> {
    const r = await this.resolvePath(remotePath);
    if (!r.isRoot && r.item?.type !== 'folder') {
      throw new AppError('INVALID_ARGUMENT', `不是目录：${remotePath}`);
    }
    const res = await this.listPage(r.fileId, cursor, limit);
    return {
      path: r.path,
      parent_file_id: r.fileId,
      items: res.items.map(toPublicItem),
      next_cursor: res.next_marker ? res.next_marker : null,
    };
  }

  async search(
    query: string,
    opts: { path?: string; maxDepth?: number; limit?: number } = {},
  ): Promise<{ query: string; path: string; items: Record<string, unknown>[]; truncated: boolean; visited_dirs: number }> {
    const q = query.trim().toLowerCase();
    if (!q) throw new AppError('INVALID_ARGUMENT', 'query 不能为空');
    const root = await this.resolvePath(opts.path ?? '/');
    if (!root.isRoot && root.item?.type !== 'folder') {
      throw new AppError('INVALID_ARGUMENT', `搜索起点不是目录：${opts.path}`);
    }
    const maxDepth = Math.min(20, Math.max(0, opts.maxDepth ?? 3));
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    const out: Record<string, unknown>[] = [];
    let truncated = false;
    let visited = 0;
    const queue: Array<{ id: string; path: string; depth: number }> = [
      { id: root.fileId, path: root.path, depth: 0 },
    ];
    while (queue.length > 0 && !truncated) {
      const cur = queue.shift() as { id: string; path: string; depth: number };
      visited += 1;
      if (visited > 500) {
        truncated = true;
        break;
      }
      const items = await this.listAll(cur.id);
      for (const it of items) {
        const itemPath = cur.path === '/' ? `/${it.name}` : `${cur.path}/${it.name}`;
        if (it.name.toLowerCase().includes(q)) {
          out.push({ ...toPublicItem(it), path: itemPath });
          if (out.length >= limit) {
            truncated = true;
            break;
          }
        }
        if (it.type === 'folder' && cur.depth < maxDepth) {
          queue.push({ id: it.file_id, path: itemPath, depth: cur.depth + 1 });
        }
      }
    }
    return { query, path: root.path, items: out, truncated, visited_dirs: visited };
  }

  async createFolderPath(remotePath: string): Promise<{ created: boolean; file_id: string; path: string }> {
    const p = this.assertAllowed(remotePath);
    if (p === '/') throw new AppError('INVALID_ARGUMENT', '根目录已存在');
    const existing = await this.resolvePath(p).catch((err: unknown) => {
      if (err instanceof AppError && err.code === 'NOT_FOUND') return null;
      throw err;
    });
    if (existing) {
      if (existing.item?.type === 'folder') return { created: false, file_id: existing.fileId, path: p };
      throw new AppError('CONFLICT', `同名文件已存在（不是目录）：${p}`);
    }
    const { parentPath, name } = splitRemoteParent(p);
    const parent = await this.resolvePath(parentPath, { createMissing: true });
    if (!parent.isRoot && parent.item?.type !== 'folder') {
      throw new AppError('INVALID_ARGUMENT', `父路径不是目录：${parentPath}`);
    }
    const folder = await this.makeFolder(parent.fileId, name);
    return { created: true, file_id: folder.file_id, path: p };
  }
}

export type { PartInfo };
