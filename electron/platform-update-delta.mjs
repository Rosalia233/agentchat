import fs from 'node:fs';
import crypto from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const magic = Buffer.from('ACDELTA1');
const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const maxAsarSize = 800 * 1024 * 1024;

export function readArchive(file) {
  const data = fs.readFileSync(file);
  const headerEnd = 8 + data.readUInt32LE(4);
  const length = data.readUInt32LE(12);
  if (data.readUInt32LE(0) !== 4 || headerEnd > data.length || length > headerEnd - 16) throw new Error('ASAR 包头无效');
  const header = JSON.parse(data.subarray(16, 16 + length).toString());
  const entries = new Map();
  function walk(tree) {
    for (const item of Object.values(tree.files || {})) {
      if (item.files) walk(item);
      else if (!item.unpacked && !item.link && item.size > 0) {
        const start = headerEnd + Number(item.offset);
        if (!Number.isSafeInteger(start) || start < headerEnd || start + item.size > data.length) throw new Error('ASAR 文件范围无效');
        const part = data.subarray(start, start + item.size);
        const digest = item.integrity?.hash || hash(part);
        entries.set(start, { start, part, digest });
      }
    }
  }
  walk(header);
  return { data, entries: [...entries.values()].sort((a, b) => a.start - b.start) };
}

export function archiveInventory(file) {
  return [...new Set(readArchive(file).entries.map(({ digest }) => digest))];
}

export function makeArchiveDelta(file, inventory) {
  const archive = readArchive(file);
  const available = new Set(inventory);
  const segments = [];
  const newData = [];
  let cursor = 0;
  const addLiteral = (part) => {
    if (!part.length) return;
    if (typeof segments.at(-1) === 'number') segments[segments.length - 1] += part.length;
    else segments.push(part.length);
    newData.push(part);
  };
  for (const { start, part, digest } of archive.entries) {
    if (start < cursor) throw new Error('ASAR 文件范围重叠');
    addLiteral(archive.data.subarray(cursor, start));
    if (available.has(digest)) segments.push([digest, part.length]);
    else addLiteral(part);
    cursor = start + part.length;
  }
  addLiteral(archive.data.subarray(cursor));
  const manifest = Buffer.from(JSON.stringify({ size: archive.data.length, segments }));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(manifest.length);
  return Buffer.concat([magic, brotliCompressSync(Buffer.concat([len, manifest, ...newData]), {
    params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
  })]);
}

export function applyArchiveDelta(baseFile, delta, expectedHash) {
  if (!/^[\da-f]{64}$/i.test(String(expectedHash)) || !delta.subarray(0, magic.length).equals(magic)) throw new Error('更新差量格式无效');
  const raw = brotliDecompressSync(delta.subarray(magic.length), { maxOutputLength: maxAsarSize });
  const manifestEnd = 4 + raw.readUInt32LE();
  if (manifestEnd > raw.length || manifestEnd > 10 * 1024 * 1024) throw new Error('更新差量清单损坏');
  const { size, segments } = JSON.parse(raw.subarray(4, manifestEnd).toString());
  if (!Number.isSafeInteger(size) || size < 16 || size > maxAsarSize || !Array.isArray(segments)) throw new Error('更新差量清单无效');
  const local = new Map(readArchive(baseFile).entries.map(({ part, digest }) => [digest, part]));
  const chunks = [];
  let total = 0;
  let offset = manifestEnd;
  for (const segment of segments) {
    const length = Array.isArray(segment) ? segment[1] : segment;
    if (!Number.isSafeInteger(length) || length < 1 || total + length > size) throw new Error('更新差量长度无效');
    if (Array.isArray(segment)) {
      const part = local.get(segment[0]);
      if (!part || part.length !== length) throw new Error('当前客户端与差量版本不匹配');
      chunks.push(part);
    } else {
      if (offset + length > raw.length) throw new Error('更新差量数据不完整');
      chunks.push(raw.subarray(offset, offset + length));
      offset += length;
    }
    total += length;
  }
  if (total !== size || offset !== raw.length) throw new Error('更新差量数据长度不符');
  const result = Buffer.concat(chunks, size);
  if (hash(result) !== expectedHash.toLowerCase()) throw new Error('更新差量校验失败');
  return result;
}

if (process.argv[1]?.endsWith('platform-update-delta.mjs')) {
  const [action, a, b, c, expected] = process.argv.slice(2);
  if (action === 'inventory') fs.writeFileSync(b, JSON.stringify(archiveInventory(a)));
  if (action === 'build') {
    const delta = makeArchiveDelta(a, JSON.parse(fs.readFileSync(b, 'utf8')));
    fs.writeFileSync(c, delta);
    console.log('Delta bytes: ' + delta.length);
  }
  if (action === 'apply') fs.writeFileSync(c, applyArchiveDelta(a, fs.readFileSync(b), expected));
}

