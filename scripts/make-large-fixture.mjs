#!/usr/bin/env node
/**
 * 生成大文件测试夹具（默认 test/2.txt，200,000,000 个 ASCII 字符 = 200,000,000 字节）。
 * 内容确定性可复现：0-9 的数字循环。
 *
 * 用法: node scripts/make-large-fixture.mjs [--size 200000000] [--out test/2.txt]
 * 注意: test/2.txt 已在 .gitignore 中，不进 git / npm。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const size = Number(arg('--size', '200000000'));
const out = path.resolve(process.cwd(), arg('--out', 'test/2.txt'));
if (!Number.isSafeInteger(size) || size <= 0) throw new Error('--size must be a positive integer');

const block = Buffer.from('0123456789'.repeat(100), 'ascii'); // 1000 chars
const hash = createHash('sha256');
const fd = fs.openSync(out, 'w');
let written = 0;
try {
  while (written < size) {
    const n = Math.min(block.length, size - written);
    fs.writeSync(fd, block, 0, n);
    hash.update(block.subarray(0, n));
    written += n;
  }
} finally {
  fs.closeSync(fd);
}
console.log(JSON.stringify({ path: out, size: written, sha256: hash.digest('hex') }));
