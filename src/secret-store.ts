import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './config.js';
import { AppError } from './errors.js';

export type SecretSourceKind = 'env' | 'file' | 'none';

function parseRtText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ['refresh_token', 'refreshToken', 'rt']) {
        const v = parsed[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
      return null;
    } catch {
      return null;
    }
  }
  // 允许文件里只有一行 RT（前后空白、换行忽略）
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? '';
  return firstLine || null;
}

export class SecretStore {
  readonly kind: SecretSourceKind;
  readonly path: string | null;
  private memory: string | null = null;
  private readonly envBacked: boolean;

  constructor(env: NodeJS.ProcessEnv = process.env, home: string) {
    const direct = (env.ALIPAN_RT ?? '').trim();
    if (direct) {
      this.kind = 'env';
      this.path = null;
      this.memory = direct;
      this.envBacked = true;
      return;
    }
    const fromFile = (env.ALIPAN_RT_FILE ?? '').trim();
    if (fromFile) {
      this.kind = 'file';
      this.path = path.resolve(expandHome(fromFile));
      this.envBacked = false;
      return;
    }
    const defaultFile = path.join(home, 'rt');
    if (fs.existsSync(defaultFile)) {
      this.kind = 'file';
      this.path = defaultFile;
      this.envBacked = false;
      return;
    }
    this.kind = 'none';
    this.path = null;
    this.envBacked = false;
  }

  /** 是否已提供 RT（不返回内容）。 */
  has(): boolean {
    try {
      return this.read() !== null;
    } catch {
      return false;
    }
  }

  read(): string | null {
    if (this.kind === 'none') return null;
    if (this.kind === 'env') return this.memory;
    try {
      const text = fs.readFileSync(this.path as string, 'utf8');
      return parseRtText(text);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw new AppError('INVALID_ARGUMENT', `无法读取 ALIPAN_RT_FILE：${code ?? 'unknown'}`);
    }
  }

  /**
   * 保存新的 RT（轮换后的值）。文件模式：同目录临时文件 + fsync + rename 原子替换，权限 0600。
   * 环境变量模式：只能更新内存，无法在进程重启后保留；返回 "memory"。
   */
  save(next: string): 'persisted' | 'memory' {
    if (this.kind === 'env') {
      this.memory = next;
      return 'memory';
    }
    if (this.kind === 'none' || !this.path) {
      throw new AppError('AUTH_REQUIRED', '没有可写的 RT 文件（请设置 ALIPAN_RT_FILE）');
    }
    const dir = path.dirname(this.path);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    try {
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, `${next.trim()}\n`, { encoding: 'utf8' });
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        /* chmod 在某些文件系统上可能失败，忽略 */
      }
      fs.renameSync(tmp, this.path);
      return 'persisted';
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* noop */
      }
      throw new AppError('INTERNAL', `RT 原子保存失败：${(err as Error).message}`);
    }
  }

  /** 描述来源，绝不包含值。 */
  describe(): { kind: SecretSourceKind; path: string | null; env_backed: boolean } {
    return { kind: this.kind, path: this.path, env_backed: this.envBacked };
  }
}
