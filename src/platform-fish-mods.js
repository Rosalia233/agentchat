import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

// Inspect ZIP data without extracting or executing submissions.
export function inspectFishMod(data) {
  if (!Buffer.isBuffer(data) || data.length < 22 || data.length > 30 * 1024 * 1024) throw Error('鱼缸 Mod 必须是30MB以内的 ZIP');
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50 && i + 22 + data.readUInt16LE(i + 20) === data.length) { end = i; break; }
  }
  if (end < 0 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) throw Error('不支持分卷或损坏的 ZIP');
  const count = data.readUInt16LE(end + 10), size = data.readUInt32LE(end + 12), start = data.readUInt32LE(end + 16);
  if (!count || count > 512 || count !== data.readUInt16LE(end + 8) || start + size !== end) throw Error('ZIP 文件数量或目录不正确');
  const files = [], seen = new Set(); let cursor = start, total = 0, manifest;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || data.readUInt32LE(cursor) !== 0x02014b50) throw Error('ZIP 目录损坏');
    const flags = data.readUInt16LE(cursor + 8), method = data.readUInt16LE(cursor + 10), compressed = data.readUInt32LE(cursor + 20), expanded = data.readUInt32LE(cursor + 24), len = data.readUInt16LE(cursor + 28), extra = data.readUInt16LE(cursor + 30), comment = data.readUInt16LE(cursor + 32), offset = data.readUInt32LE(cursor + 42);
    const next = cursor + 46 + len + extra + comment;
    if (next > end || !len || len > 240) throw Error('ZIP 文件名不正确');
    const name = data.subarray(cursor + 46, cursor + 46 + len).toString('utf8'), normalized = name.replace(/\\/g, '/');
    if (name !== normalized || normalized.startsWith('/') || /[:\x00-\x1f\x7f]/.test(name) || normalized.split('/').some(p => p === '..' || p === '.' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || seen.has(name.toLowerCase())) throw Error('ZIP 包含不安全或重复路径');
    if ((data.readUInt32LE(cursor + 38) >>> 16 & 0xf000) === 0xa000 || flags & 1 || ![0, 8].includes(method)) throw Error('ZIP 不支持符号链接、加密或这种压缩方式');
    total += expanded;
    if (expanded > 16 * 1024 * 1024 || total > 64 * 1024 * 1024 || offset + 30 > start || data.readUInt32LE(offset) !== 0x04034b50) throw Error('ZIP 展开体积过大或内容损坏');
    const localLen = data.readUInt16LE(offset + 26), localExtra = data.readUInt16LE(offset + 28), body = offset + 30 + localLen + localExtra;
    if (body + compressed > start || data.subarray(offset + 30, offset + 30 + localLen).toString('utf8') !== name || data.readUInt16LE(offset + 8) !== method || data.readUInt16LE(offset + 6) !== flags) throw Error('ZIP 文件头与目录不一致');
    if (name === 'fish-mod.json') {
      if (expanded > 32768) throw Error('fish-mod.json 太大');
      const raw = data.subarray(body, body + compressed), text = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: 32768 });
      if (text.length !== expanded) throw Error('Mod 清单体积不正确');
      try { manifest = JSON.parse(text.toString('utf8').replace(/^\uFEFF/, '')); } catch { throw Error('fish-mod.json 不是有效 JSON'); }
    }
    files.push({ name, size: expanded }); seen.add(name.toLowerCase()); cursor = next;
  }
  if (cursor !== end || !manifest || manifest.format !== 'agentchat-fish-mod' || manifest.schemaVersion !== 1 || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(manifest.id || '') || typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 60 || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(manifest.version || '')) throw Error('根目录须有有效 fish-mod.json：format、schemaVersion、id、name、version');
  return { id: manifest.id, name: manifest.name, version: manifest.version, files, expandedBytes: total, sha256: crypto.createHash('sha256').update(data).digest('hex') };
}

// Quarantine is a private review archive, never an executable game directory.
export function stageFishMod(sandboxRoot, data, reviewerId) {
  const report = inspectFishMod(data), dir = path.join(sandboxRoot, report.sha256);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'submission.zip'), data);
  fs.writeFileSync(path.join(dir, 'inspection.json'), JSON.stringify({ ...report, reviewerId, stagedAt: Date.now(), enabled: false }, null, 2));
  return { sha256: report.sha256, fileCount: report.files.length, enabled: false };
}
