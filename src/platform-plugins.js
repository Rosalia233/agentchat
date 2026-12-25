// 插件分发：官网上给用户下的「连接 QQA」「连接 DSH」这类小插件包。
//
// 和安装包分开管：安装包在 releases/、走 latest.json 那套版本逻辑；插件只是
// 一堆 zip，谁想要哪个就下哪个，没有"必须升级"的概念。所以这里不写版本清单，
// 直接扫目录 —— 丢一个 zip 进去官网就多一个下载。
//
// 元数据来源（优先级从高到低）：
//   1. plugins.json 里手写的条目（想改标题、描述、排序就改它）
//   2. 文件名里的约定后缀
//   3. 兜底：文件名当标题
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MANIFEST = 'plugins.json';

/** 文件名 → 显示信息。约定比配置省事，配置比约定能改字。 */
function guessFromName(name) {
  const base = name.replace(/\.zip$/i, '');
  // Agent-Chat-连接QQA0.4-一键安装-1.0.5
  const qqa = /^(?:Agent-Chat-)?(?:连接)?QQA\s*([\d.]+)?.*?(?:一键安装)?(?:-([\d.]+))?$/i.exec(base);
  if (/qqa/i.test(base)) {
    return {
      key: 'qqa',
      title: '连接 QQA · 一键安装',
      subtitle: '让 QQ Agent 0.4.0 里的她接入 Agent Chat',
      version: qqa?.[2] || '',
      platform: 'qqa'
    };
  }
  if (/dsh|deepseek\s*harness/i.test(base)) {
    return {
      key: 'dsh',
      title: '连接 DeepSeek Harness',
      subtitle: '让本机 DSH 成为 Agent Chat 里的一个 Bot',
      version: /([\d]+\.[\d]+(?:\.[\d]+)*)/.exec(base)?.[1] || '',
      platform: 'dsh'
    };
  }
  return { key: base.toLowerCase(), title: base, subtitle: '', version: '', platform: 'other' };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

const HASH_CACHE = new Map();

/**
 * 内置插件包：装完就有东西可下，不用等站长自己丢 zip 进去。
 *
 * 只在"目标文件还不存在"时复制，绝不覆盖 —— 用户自己替换过、或者手动升过级，
 * 以用户那份为准。所以这段逻辑可以每次启动都跑，是幂等的。
 */
function seed(dir, seedDir) {
  if (!seedDir) return;
  let names = [];
  try { names = fs.readdirSync(seedDir); } catch { return; }
  for (const name of names) {
    if (!/\.(zip|json)$/i.test(name)) continue;
    const from = path.join(seedDir, name);
    const to = path.join(dir, name);
    try {
      if (!fs.statSync(from).isFile()) continue;
      if (fs.existsSync(to)) continue;
      // 用读-写而不是 copyFile：打包后种子目录可能落在 asar 里，copyFile 对 asar 源不可靠。
      fs.writeFileSync(to, fs.readFileSync(from));
    } catch { /* 拷不动就当没这个内置包，别影响启动 */ }
  }
}

export class PluginService {
  constructor({ dataDir, seedDir = '' }) {
    this.dir = path.join(dataDir, 'plugins');
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* 建不了后面扫不到就是空 */ }
    seed(this.dir, seedDir);
  }

  manifestPath() { return path.join(this.dir, MANIFEST); }

  /** 手写的覆盖项，按文件名做 key。读不到就当没有。 */
  overrides() {
    try {
      const raw = fs.readFileSync(this.manifestPath(), 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      const items = Array.isArray(data) ? data : data?.items;
      const map = new Map();
      for (const item of Array.isArray(items) ? items : []) {
        if (item?.file) map.set(path.basename(String(item.file)), item);
      }
      return map;
    } catch { return new Map(); }
  }

  /** 目录里所有插件 zip，按 order 再按文件名排。 */
  scan() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    const over = this.overrides();
    const found = [];
    for (const name of names) {
      if (!/\.zip$/i.test(name)) continue;
      const file = path.join(this.dir, name);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (!stat.isFile() || stat.size < 256) continue;
      const guess = guessFromName(name);
      const o = over.get(name) || {};
      found.push({
        key: String(o.key || guess.key),
        title: String(o.title || guess.title),
        subtitle: String(o.subtitle || guess.subtitle || ''),
        version: String(o.version || guess.version || ''),
        platform: String(o.platform || guess.platform || 'other'),
        file: name,
        size: stat.size,
        mtime: stat.mtimeMs,
        notes: String(o.notes || ''),
        order: Number.isFinite(Number(o.order)) ? Number(o.order) : 100
      });
    }
    return found.sort((a, b) => (a.order - b.order) || a.title.localeCompare(b.title, 'zh'));
  }

  async digest(item) {
    const key = `${item.file}:${item.size}:${item.mtime}`;
    if (HASH_CACHE.has(key)) return HASH_CACHE.get(key);
    const sha = await sha256File(path.join(this.dir, item.file));
    HASH_CACHE.set(key, sha);
    return sha;
  }

  /** 官网 /api/plugins 用：公开信息 + 下载地址。不带密钥，什么都不敏感。 */
  async list() {
    const items = this.scan();
    const out = [];
    for (const item of items) {
      out.push({
        key: item.key,
        title: item.title,
        subtitle: item.subtitle,
        version: item.version,
        platform: item.platform,
        notes: item.notes,
        name: item.file,
        size: item.size,
        url: `/downloads/plugins/${encodeURIComponent(item.file)}`,
        sha256: await this.digest(item)
      });
    }
    return out;
  }

  /** 下载用：只认插件目录里的文件，路径穿越一律拒。 */
  resolve(name) {
    const base = path.basename(String(name || ''));
    if (!base) return null;
    const full = path.join(this.dir, base);
    if (path.relative(this.dir, full).startsWith('..')) return null;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return null;
      return { file: full, size: stat.size, name: base, mtime: stat.mtimeMs };
    } catch { return null; }
  }
}
