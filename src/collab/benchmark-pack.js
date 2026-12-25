import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const MAX_ZIP = 64 * 1024 * 1024;
const MAX_UNPACKED = 128 * 1024 * 1024;
const BASE_IDS = ['T2_hard_scheduler', 'T3_hardcore_txkv', 'T4_review', 'T5_arch_rigor'];
const PRO_IDS = ['T2_pro_scheduler', 'T3_pro_txkv', 'T4_pro_repro'];
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex');
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function invalidPack(reason) {
  return Object.assign(new Error(`题包校验失败：${reason}`), { code: 'BENCHMARK_PACK_INVALID' });
}

function safeName(name) {
  return name.split('/').every((part) =>
    /^[A-Za-z0-9_.-]+$/.test(part) && !part.startsWith('..') && !part.endsWith('.')
    && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(part));
}

function checkExtra(zip, start, end) {
  for (let pos = start; pos < end;) {
    if (pos + 4 > end) throw invalidPack('ZIP 扩展字段损坏');
    const id = zip.readUInt16LE(pos);
    const size = zip.readUInt16LE(pos + 2);
    if (![0x5455, 0x7875, 0x000a].includes(id) || pos + 4 + size > end) {
      throw invalidPack('ZIP 含不支持的扩展字段');
    }
    pos += 4 + size;
  }
}

function readZip(zip) {
  let end = zip.length - 22;
  while (end >= Math.max(0, zip.length - 65557)) {
    if (zip.readUInt32LE(end) === 0x06054b50 && end + 22 + zip.readUInt16LE(end + 20) === zip.length) break;
    end--;
  }
  if (end < Math.max(0, zip.length - 65557)) throw invalidPack('ZIP 目录缺失');
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(end + 4) || zip.readUInt16LE(end + 8) !== count
      || start + zip.readUInt32LE(end + 12) !== end || !count || count > 10000) {
    throw invalidPack('ZIP 目录无效');
  }

  const files = new Map();
  const names = new Map();
  const ranges = [];
  let pos = start;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || zip.readUInt32LE(pos) !== 0x02014b50) throw invalidPack('ZIP 目录项损坏');
    const flags = zip.readUInt16LE(pos + 8);
    const method = zip.readUInt16LE(pos + 10);
    const crc = zip.readUInt32LE(pos + 16);
    const compressed = zip.readUInt32LE(pos + 20);
    const length = zip.readUInt32LE(pos + 24);
    const nameSize = zip.readUInt16LE(pos + 28);
    const nameEnd = pos + 46 + nameSize;
    const extraEnd = nameEnd + zip.readUInt16LE(pos + 30);
    const next = extraEnd + zip.readUInt16LE(pos + 32);
    const attributes = zip.readUInt32LE(pos + 38);
    const offset = zip.readUInt32LE(pos + 42);
    const fileType = (attributes >>> 16) & 0o170000;
    if (next > end || offset + 30 > start || zip.readUInt16LE(pos + 34)
        || !(flags & 0x800) || (flags & ~0x80e) || ![0, 8].includes(method)
        || (attributes & 0x400) || zip.readUInt32LE(offset) !== 0x04034b50) {
      throw invalidPack('ZIP 标志或文件属性无效');
    }
    checkExtra(zip, nameEnd, extraEnd);
    const rawName = zip.subarray(pos + 46, nameEnd);
    const entryName = rawName.toString('latin1');
    const directory = entryName.endsWith('/');
    const name = directory ? entryName.slice(0, -1) : entryName;
    if (!safeName(name) || names.has(name.toLowerCase())
        || (fileType && fileType !== (directory ? 0o040000 : 0o100000))
        || (!directory && (attributes & 0x10)) || (directory && length !== 0)) {
      throw invalidPack('ZIP 存在不安全路径、重复项或链接');
    }
    names.set(name.toLowerCase(), { name, directory });
    const localNameEnd = offset + 30 + zip.readUInt16LE(offset + 26);
    const data = localNameEnd + zip.readUInt16LE(offset + 28);
    let dataEnd = data + compressed;
    if (dataEnd > start || zip.readUInt16LE(offset + 6) !== flags || zip.readUInt16LE(offset + 8) !== method
        || !zip.subarray(offset + 30, localNameEnd).equals(rawName)) throw invalidPack('ZIP 本地头不一致');
    checkExtra(zip, localNameEnd, data);
    if (flags & 8) {
      if (dataEnd + 4 <= start && zip.readUInt32LE(dataEnd) === 0x08074b50) dataEnd += 4;
      if (dataEnd + 12 > start || zip.readUInt32LE(dataEnd) !== crc
          || zip.readUInt32LE(dataEnd + 4) !== compressed || zip.readUInt32LE(dataEnd + 8) !== length) {
        throw invalidPack('ZIP 数据描述不一致');
      }
      dataEnd += 12;
    } else if (zip.readUInt32LE(offset + 14) !== crc || zip.readUInt32LE(offset + 18) !== compressed
        || zip.readUInt32LE(offset + 22) !== length) {
      throw invalidPack('ZIP 文件长度或校验值不一致');
    }
    ranges.push([offset, dataEnd]);
    total += length;
    if (total > MAX_UNPACKED) throw invalidPack('ZIP 解压大小超限');
    const stored = zip.subarray(data, data + compressed);
    const contents = method === 0 ? stored : inflateRawSync(stored, { maxOutputLength: Math.max(1, length) });
    if (contents.length !== length || crc32(contents) !== crc) throw invalidPack('ZIP 文件内容损坏');
    if (!directory) files.set(name, contents);
    pos = next;
  }
  let previous = 0;
  for (const [offset, last] of ranges.sort((a, b) => a[0] - b[0])) {
    if (offset !== previous) throw invalidPack('ZIP 文件区重叠或有未登记数据');
    previous = last;
  }
  if (pos !== end || previous !== start) throw invalidPack('ZIP 目录大小不一致');
  const prefixes = new Map();
  for (const { name } of names.values()) {
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      const prefix = name.slice(0, slash);
      const key = prefix.toLowerCase();
      const parent = names.get(key);
      if ((parent && (!parent.directory || parent.name !== prefix))
          || (prefixes.has(key) && prefixes.get(key) !== prefix)) throw invalidPack('ZIP 路径大小写或目录冲突');
      prefixes.set(key, prefix);
    }
  }
  return files;
}

function parseManifest(files, filename) {
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get('manifest.json')));
  if (!isRecord(manifest) || typeof manifest.packVersion !== 'string'
      || filename !== `probe-pack-${manifest.packVersion}.zip`
      || !isRecord(manifest.files) || !Array.isArray(manifest.tasks)) throw invalidPack('manifest 格式或版本错误');
  const entries = Object.entries(manifest.files);
  if (entries.length !== files.size - 1) throw invalidPack('包内文件清单不完整');
  for (const [name, digest] of entries) {
    if (name === 'manifest.json' || !files.has(name)
        || !/^(?:impl|tasks\/(?:base|pro)|examples)\//.test(name)
        || name.split('/').some((part) => /^(?:golden.*|verify|design|t4-corpus.*)$/i.test(part))
        || typeof digest !== 'string' || hash(files.get(name)) !== digest.toLowerCase()) {
      throw invalidPack(`包内文件校验失败：${name}`);
    }
  }
  if (!files.has('impl/grade-dir.mjs') || !files.has('impl/profile.mjs')) throw invalidPack('评分或资格入口缺失');
  const ids = new Set();
  for (const task of manifest.tasks) {
    if (!isRecord(task) || ids.has(task.taskId)
        || !(task.tier === 'base' ? BASE_IDS : task.tier === 'pro' ? PRO_IDS : []).includes(task.taskId)
        || typeof task.defaultEnabled !== 'boolean' || (task.tier === 'pro' && task.defaultEnabled)
        || !Number.isSafeInteger(task.graderTimeoutMs) || task.graderTimeoutMs < 1 || task.graderTimeoutMs > 2147483647
        || !Array.isArray(task.inputs) || !task.inputs.length || new Set(task.inputs).size !== task.inputs.length
        || !task.inputs.every((input) => input === 'dir' || input === 'answer')
        || (/^T[45]_/.test(task.taskId) && !task.inputs.includes('answer'))) {
      throw invalidPack('逐题声明无效');
    }
    ids.add(task.taskId);
  }
  return manifest;
}

export async function loadBenchmarkPack(zipPath) {
  let root;
  try {
    const filename = path.basename(zipPath);
    const checksum = await fs.readFile(zipPath.replace(/\.zip$/i, '') + '.sha256', 'utf8');
    const match = /^([a-f0-9]{64})(?:[ \t]+\*?([^\r\n]+))?\s*$/i.exec(checksum);
    if (!match || (match[2] && match[2] !== filename) || !/^probe-pack-[A-Za-z0-9_.-]+\.zip$/.test(filename)) {
      throw invalidPack('外部 SHA-256 清单无效');
    }
    if ((await fs.stat(zipPath)).size > MAX_ZIP) throw invalidPack('ZIP 大小超限');
    const zip = await fs.readFile(zipPath);
    if (zip.length > MAX_ZIP || hash(zip) !== match[1].toLowerCase()) throw invalidPack('ZIP SHA-256 不匹配');
    const files = readZip(zip);
    const manifest = parseManifest(files, filename);
    const tasks = manifest.tasks.map((task) => {
      const prefix = `tasks/${task.tier}/${task.taskId}/`;
      const prompt = files.get(`${prefix}prompt.md`);
      if (!prompt) throw invalidPack(`缺少题面：${task.taskId}`);
      const promptText = new TextDecoder('utf-8', { fatal: true }).decode(prompt);
      return {
        ...task,
        id: task.taskId,
        title: task.taskId,
        systemPrompt: '请按题目要求完成任务。',
        buildPrompt: () => promptText,
        async setupWorkspace(workspace) {
          for (const [name, contents] of files) {
            if (!name.startsWith(`${prefix}starter/`)) continue;
            const target = path.join(workspace, name.slice(`${prefix}starter/`.length));
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, contents, { flag: 'wx' });
          }
        },
      };
    });
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-probe-pack-'));
    for (const [name, contents] of files) {
      const target = path.join(root, name);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, contents, { flag: 'wx', mode: 0o600 });
    }
    return {
      root,
      tasks,
      version: manifest.packVersion,
      grader: path.join(root, 'impl', 'grade-dir.mjs'),
      async profile(grades) {
        const { recommendRoles } = await import(pathToFileURL(path.join(root, 'impl', 'profile.mjs')).href);
        const report = await recommendRoles(grades);
        if (report?.schemaVersion !== 'probe-report/1' || !isRecord(report.dimensions)
            || !Array.isArray(report.roleRecommendations)
            || !report.roleRecommendations.every((role) => typeof role?.role === 'string'
              && typeof role.eligible === 'boolean' && typeof role.reason === 'string'
              && Number.isFinite(role.confidence))) throw new Error('资格报告格式错误');
        return report;
      },
      cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }),
    };
  } catch (error) {
    if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
    if (error.code === 'BENCHMARK_PACK_INVALID') throw error;
    throw invalidPack(error.code === 'ENOENT' ? 'ZIP 或配套 SHA-256 缺失' : error.message);
  }
}
