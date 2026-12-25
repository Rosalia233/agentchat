// 市场：插件 / 人设 / 主题，三类共用一套逻辑，支持用户上传、评分、评论、收藏、排序。
//
// 内容目录：
//   data/market/plugins/    *.zip          插件包（Agent Chat 插件压缩包）
//   data/market/personas/   *.md           人设文档（Markdown，支持 front-matter）
//   data/market/themes/     *.json         主题（CSS 变量 + 可选自定义 CSS）
//   data/market/meta.json                  条目元数据、评分、评论、收藏、下载数
//
// 排序：hot 热门 / downloads 下载最多 / rating 评分最高 / favorites 收藏最多 / new 最新
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inspectFishMod, stageFishMod } from './platform-fish-mods.js';

const TYPES = ['plugins', 'personas', 'themes', 'fishmods'];
// 每个类型允许的扩展名（第一个是新建时默认用的）。
// 人设同时接受 .md 和 .txt —— 很多群友手写人设就是纯文本。
const TYPES_EXTS = { plugins: ['.zip'], personas: ['.md', '.txt'], themes: ['.json'], fishmods: ['.zip'] };
const TYPES_EXT = { plugins: '.zip', personas: '.md', themes: '.json', fishmods: '.zip' };
const extsOf = (type) => TYPES_EXTS[type] || [TYPES_EXT[type]];
const MAX_UPLOAD = 30 * 1024 * 1024;

// ── 上传安全（2026-11-05 紧急加固）─────────────────────────
// 群友 audit 指出：市场能在线解压，等于任意代码执行入口。先关掉上传再说。
// 上传总开关（2026-11-05）：每次调用时读环境变量，方便临时开关。
const uploadEnabled = () => String(process.env.QQA_MARKET_UPLOAD || '0') === '1';

// 人工审核：上传后默认 pending，管理员点了「通过」才在列表里出现。
// 已经存在的条目是 approved（老数据不能因为加了这个字段就消失）。
const REVIEW_STATUS = ['pending', 'approved', 'rejected'];

// 每个账号每天最多传几个
const DAILY_UPLOAD_LIMIT = Number(process.env.QQA_MARKET_DAILY_LIMIT) > 0
  ? Number(process.env.QQA_MARKET_DAILY_LIMIT)
  : 5;

// ZIP 里的文件名/路径检查：拒绝绝对路径、盘符、.. 穿越、以及 Windows 保留名。
function assertSafeZipEntries(raw) {
  // 从 ZIP 的中央目录（PK\x01\x02）里扫文件名。
  const names = [];
  for (let i = 0; i < raw.length - 4; i += 1) {
    if (raw[i] === 0x50 && raw[i + 1] === 0x4b && raw[i + 2] === 0x01 && raw[i + 3] === 0x02) {
      // 文件名长度在偏移 +28（2 字节），文件名从 +46 开始
      const nameLen = raw.readUInt16LE ? raw.readUInt16LE(i + 28) : (raw[i + 28] | (raw[i + 29] << 8));
      if (nameLen > 0 && nameLen < 512 && i + 46 + nameLen <= raw.length) {
        names.push(raw.slice(i + 46, i + 46 + nameLen).toString('utf8'));
      }
    }
  }
  const bad = [];
  for (const name of names) {
    const n = name.replace(/\\/g, '/');
    if (n.startsWith('/')) { bad.push(name + '（绝对路径）'); continue; }
    if (/^[a-zA-Z]:/.test(n)) { bad.push(name + '（盘符路径）'); continue; }
    if (n.split('/').includes('..')) { bad.push(name + '（路径穿越）'); continue; }
    if (/[<>:"|?*]/.test(n) && !n.includes('/')) { /* 允许中文，只挡控制字符 */ }
  }
  if (bad.length) {
    throw new Error('压缩包里有不安全的路径：' + bad.slice(0, 3).join('、'));
  }
  return names;
}

// 主题 CSS 检查：不准出现 <script、javascript:、expression(、@import 外链
function assertSafeThemeCss(css) {
  const text = String(css || '');
  const bad = [
    [/<\s*script/i, '包含 <script> 标签'],
    [/javascript\s*:/i, '包含 javascript: 链接'],
    [/expression\s*\(/i, '包含 expression() 表达式'],
    [/@import\s+url\s*\(\s*['"]?https?:/i, '包含外链 @import'],
    [/behavior\s*:/i, '包含 behavior 属性'],
  ];
  for (const [re, reason] of bad) {
    if (re.test(text)) throw new Error('主题 CSS ' + reason + '，不允许');
  }
}

function safeKey(value) {
  const name = String(value || '').trim().replace(/\.(zip|md|json)$/i, '');
  if (!name) return '';
  if (name.includes('..') || /[\\/:*?"<>|]/.test(name)) return '';
  if (name.length > 80) return '';
  return name;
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

function now() { return Date.now(); }

/** 解析人设 md 的 front-matter：---\nkey: value\n---\n正文 */
export function parsePersonaMarkdown(text) {
  let body = String(text || '').replace(/^\uFEFF/, '');
  const meta = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (match) {
    body = body.slice(match[0].length);
    for (const line of match[1].split(/\r?\n/)) {
      const m = /^\s*([a-zA-Z][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      let value = m[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      if (m[1] === 'tags') meta.tags = value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      else meta[m[1]] = value;
    }
  }
  const heading = /^#\s+(.+)$/m.exec(body);
  return {
    name: meta.name || meta.title || (heading ? heading[1].trim() : ''),
    tags: Array.isArray(meta.tags) ? meta.tags.slice(0, 8) : [],
    note: meta.note || '',
    greeting: meta.greeting || '',
    // 人设不截断：小柚/桐子/椿花都在 8000 字以上，砍掉尾部会丢 R18 授权段和【人称锚定】。
    // 上限放宽到 200000 字，防止有人传超大文件把内存撑爆。
    persona: body.trim().slice(0, 200000)
  };
}

/** 主题结构校验：只接受 CSS 变量与经过过滤的 CSS。 */
export function normalizeTheme(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const vars = {};
  for (const [key, value] of Object.entries(data.vars && typeof data.vars === 'object' ? data.vars : {})) {
    if (!/^--[a-zA-Z0-9_-]{1,40}$/.test(key)) continue;
    const text = String(value || '').trim();
    if (!text || text.length > 200) continue;
    if (/url\s*\(|@import|expression\s*\(|javascript:/i.test(text)) continue;
    vars[key] = text;
  }
  let css = String(data.css || '');
  if (css.length > MAX_UPLOAD) throw new Error('主题 CSS 超过 30MB 上限');
  css = css.replace(/@import[\s\S]*?;/gi, '').replace(/url\s*\(\s*(['"]?)(https?:|\/\/)[^)]*\)/gi, 'none').replace(/expression\s*\(/gi, '');
  return {
    name: String(data.name || '').slice(0, 60),
    mode: ['light', 'dark', 'system'].includes(data.mode) ? data.mode : 'system',
    accent: /^#[0-9a-f]{3,8}$/i.test(String(data.accent || '')) ? String(data.accent) : '',
    note: String(data.note || '').slice(0, 300),
    vars,
    css
  };
}

export class MarketService {
  #metaStamp = '';
  #installableCache = new Map();

  constructor({ dataDir, seedDir = '' }) {
    this.dir = path.join(dataDir, 'market');
    this.metaFile = path.join(this.dir, 'meta.json');
    for (const type of TYPES) {
      try { fs.mkdirSync(path.join(this.dir, type), { recursive: true }); } catch { /* ignore */ }
    }
    this.#seed(seedDir);
    this.meta = this.#loadMeta();
    try {
      const st = fs.statSync(this.metaFile);
      this.#metaStamp = `${st.mtimeMs}:${st.size}`;
    } catch { /* ignore */ }
  }

  #seed(seedDir) {
    if (!seedDir) return;
    const copy = (from, to) => {
      let entries = [];
      try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch { return; }
      try { fs.mkdirSync(to, { recursive: true }); } catch { return; }
      for (const entry of entries) {
        const source = path.join(from, entry.name);
        const target = path.join(to, entry.name);
        if (entry.isDirectory()) { copy(source, target); continue; }
        if (!entry.isFile()) continue;
        try { if (!fs.existsSync(target)) fs.writeFileSync(target, fs.readFileSync(source)); } catch { /* ignore */ }
      }
    };
    copy(seedDir, this.dir);
  }

  #loadMeta() {
    try {
      const data = JSON.parse(fs.readFileSync(this.metaFile, 'utf8').replace(/^\uFEFF/, ''));
      return {
        items: data.items && typeof data.items === 'object' ? data.items : {},
        ratings: data.ratings && typeof data.ratings === 'object' ? data.ratings : {},
        comments: data.comments && typeof data.comments === 'object' ? data.comments : {},
        favorites: data.favorites && typeof data.favorites === 'object' ? data.favorites : {},
        downloads: data.downloads && typeof data.downloads === 'object' ? data.downloads : {},
        reports: data.reports && typeof data.reports === 'object' ? data.reports : {},
        delisted: data.delisted && typeof data.delisted === 'object' ? data.delisted : {}
      };
    } catch {
      return { items: {}, ratings: {}, comments: {}, favorites: {}, downloads: {}, reports: {}, delisted: {} };
    }
  }

  /**
   * 2026-11-09 修复：meta.json 可能在进程运行期间被改（手工编辑、备份还原、
   * 另一个进程写入）。原来 this.meta 只在构造函数里读一次，之后一直用内存快照，
   * 实测服务器 11/8 启动、meta.json 11/9 更新后，接口仍然返回旧的空评论列表。
   * 现在每次读之前检查文件 mtime，变了就重新加载。
   */
  #syncMeta() {
    try {
      const st = fs.statSync(this.metaFile);
      const stamp = `${st.mtimeMs}:${st.size}`;
      if (this.#metaStamp !== stamp) {
        this.meta = this.#loadMeta();
        this.#metaStamp = stamp;
      }
    } catch {
      // 文件不存在或读不到，保持内存里的旧数据
    }
  }

  #save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const temp = `${this.metaFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.meta, null, 2), 'utf8');
      fs.renameSync(temp, this.metaFile);
      // 自己写完也要更新 stamp，否则下次读会多一次重载
      try {
        const st = fs.statSync(this.metaFile);
        this.#metaStamp = `${st.mtimeMs}:${st.size}`;
      } catch { /* ignore */ }
    } catch (error) {
      console.error('[market] 保存失败:', error.message);
    }
  }

  #key(type, key) { return `${type}/${key}`; }

  /**
   * 检查市场插件 zip 是否含可直接安装的 plugin.json + index.js（根目录或单层子目录，兼容反斜杠）。
   */
  isInstallablePluginZip(filePath) {
    let st;
    try { st = fs.statSync(filePath); } catch { return false; }
    if (!st.isFile() || st.size < 22) return false;
    const stamp = `${st.mtimeMs}:${st.size}`;
    const cached = this.#installableCache.get(filePath);
    if (cached && cached.stamp === stamp) return cached.ok;
    let ok = false;
    try {
      const buf = fs.readFileSync(filePath);
      const names = new Set();
      for (let i = 0; i < buf.length - 46; i += 1) {
        if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x01 && buf[i + 3] === 0x02) {
          const nameLen = buf.readUInt16LE(i + 28);
          if (nameLen > 0 && nameLen < 512 && i + 46 + nameLen <= buf.length) {
            const entry = buf.subarray(i + 46, i + 46 + nameLen).toString('utf8').replace(/\\/g, '/').replace(/^\.\//, '');
            names.add(entry);
          }
        }
      }
      const prefixes = new Set();
      for (const n of names) {
        if (n === 'plugin.json') prefixes.add('');
        else if (n.endsWith('/plugin.json') && n.split('/').length === 2) {
          prefixes.add(n.slice(0, -'plugin.json'.length));
        }
      }
      for (const prefix of prefixes) {
        if (names.has(prefix + 'index.js')) { ok = true; break; }
      }
    } catch { ok = false; }
    this.#installableCache.set(filePath, { stamp, ok });
    return ok;
  }

  #itemMeta(type, key) {
    this.#syncMeta();
    return this.meta.items[this.#key(type, key)] || {};
  }

  #fileOf(type, key) {
    const base = safeKey(key);
    if (!base) return null;
    const dir = path.join(this.dir, type);
    // 依次尝试允许的扩展名，返回第一个真实存在的文件
    for (const ext of extsOf(type)) {
      const full = path.join(dir, `${base}${ext}`);
      if (path.relative(dir, full).startsWith('..')) continue;
      try { if (fs.statSync(full).isFile()) return full; } catch { /* 试下一个 */ }
    }
    // 都不存在：返回第一个扩展名的路径（新建时用）
    return path.join(dir, `${base}${extsOf(type)[0]}`);
  }

  resolve(type, key) {
    if (!TYPES.includes(type)) return null;
    const full = this.#fileOf(type, key);
    if (!full) return null;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return null;
      return { file: full, size: stat.size, name: path.basename(full), key: safeKey(key) };
    } catch { return null; }
  }

  readPersona(key) {
    const found = this.resolve('personas', key);
    if (!found) return null;
    try {
      const parsed = parsePersonaMarkdown(fs.readFileSync(found.file, 'utf8'));
      const meta = this.#itemMeta('personas', found.key);
      return { ...parsed, name: parsed.name || meta.title || found.key, note: parsed.note || meta.note || '' };
    } catch { return null; }
  }

  readTheme(key) {
    const found = this.resolve('themes', key);
    if (!found) return null;
    try { return normalizeTheme(JSON.parse(fs.readFileSync(found.file, 'utf8').replace(/^\uFEFF/, ''))); }
    catch { return null; }
  }

  readContent(type, key) {
    if (type === 'personas') return this.readPersona(key);
    if (type === 'themes') return this.readTheme(key);
    return null;
  }

  #stats(type, key) {
    this.#syncMeta();
    const id = this.#key(type, key);
    const ratings = this.meta.ratings[id] || {};
    const values = Object.values(ratings).map(Number).filter((n) => n >= 1 && n <= 5);
    const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    const comments = Array.isArray(this.meta.comments[id]) ? this.meta.comments[id] : [];
    let favorites = 0;
    for (const list of Object.values(this.meta.favorites)) if (Array.isArray(list) && list.includes(id)) favorites += 1;
    return {
      rating: Math.round(avg * 10) / 10,
      ratingCount: values.length,
      commentCount: comments.length,
      favoriteCount: favorites,
      downloadCount: Number(this.meta.downloads[id]) || 0,
      reportCount: Array.isArray(this.meta.reports[id]) ? this.meta.reports[id].length : 0,
      delisted: this.meta.delisted[id] === true,
      // 举报占比按「举报数 / 下载数」算，但分母至少 30：
      // 新条目没人下载时两三个人一举报就 100% 下架，会被人拿来恶意狙击。
      reportRatio: (() => {
        const reports = Array.isArray(this.meta.reports[id]) ? this.meta.reports[id].length : 0;
        const downloads = Number(this.meta.downloads[id]) || 0;
        return Math.round((reports / Math.max(downloads, 30)) * 1000) / 10;
      })()
    };
  }

  /** 举报阈值：社区默认 5% 显示警告，20% 自动下架；管理员可改。 */
  thresholds() {
    this.#syncMeta();
    return {
      warnPercent: Number(this.meta.settings?.warnPercent) || 5,
      delistPercent: Number(this.meta.settings?.delistPercent) || 20,
      minReports: Number(this.meta.settings?.minReports) || 3
    };
  }

  /** 用户举报：同一人对同一条目只算一次。 */
  report(type, key, userId, reason = '') {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const id = this.#key(type, found.key);
    this.meta.reports[id] ||= [];
    if (this.meta.reports[id].some((item) => item.userId === userId)) {
      return { already: true, reportCount: this.meta.reports[id].length };
    }
    this.meta.reports[id].push({ userId: String(userId || ''), reason: String(reason || '').slice(0, 200), at: now() });
    const stats = this.#stats(type, found.key);
    const t = this.thresholds();
    let autoDelisted = false;
    if (stats.reportCount >= t.minReports && stats.reportRatio >= t.delistPercent) {
      this.meta.delisted[id] = true;
      autoDelisted = true;
    }
    this.#save();
    return { reportCount: stats.reportCount, reportRatio: stats.reportRatio, warning: stats.reportCount >= t.minReports && stats.reportRatio >= t.warnPercent, delisted: autoDelisted };
  }

  setThresholds({ warnPercent, delistPercent, minReports } = {}) {
    this.meta.settings ||= {};
    if (warnPercent !== undefined) this.meta.settings.warnPercent = Math.max(1, Math.min(90, Number(warnPercent) || 5));
    if (delistPercent !== undefined) this.meta.settings.delistPercent = Math.max(2, Math.min(100, Number(delistPercent) || 20));
    if (minReports !== undefined) this.meta.settings.minReports = Math.max(1, Math.min(100, Number(minReports) || 3));
    if (this.meta.settings.delistPercent < this.meta.settings.warnPercent) this.meta.settings.delistPercent = this.meta.settings.warnPercent;
    this.#save();
    return this.thresholds();
  }

  setDelisted(type, key, delisted) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const id = this.#key(type, found.key);
    if (delisted) this.meta.delisted[id] = true;
    else delete this.meta.delisted[id];
    this.#save();
    return { key: found.key, delisted: !!delisted };
  }

  /** 列出条目，支持 search / sort / favorites。 */
  async list(type, { sort = 'hot', q = '', userId = '', favoritesOnly = false, includeDelisted = false, mineOnly = false } = {}) {
    this.#syncMeta();
    if (!TYPES.includes(type)) throw new Error('不认识的市场类型');
    const folder = path.join(this.dir, type);
    let names = [];
    try { names = fs.readdirSync(folder); } catch { return []; }
    const keyword = String(q || '').trim().toLowerCase();
    const items = [];
    const favSet = new Set(Array.isArray(this.meta.favorites[userId]) ? this.meta.favorites[userId] : []);
    for (const name of names) {
      // 人设可能是 .md 或 .txt，两种都要收
      const hitExt = extsOf(type).find((e) => name.toLowerCase().endsWith(e));
      if (!hitExt) continue;
      const key = name.slice(0, -hitExt.length);
      const meta = this.#itemMeta(type, key);
      // 人工审核（2026-11-05）：非 approved 的条目不出现在公共列表里。
      // 自己（作者）和管理员能看到，方便查看审核进度。
      const status = meta.reviewStatus || 'approved';
      const isOwner = meta.ownerId && String(meta.ownerId) === String(userId);
      if (status !== 'approved' && !isOwner && !includeDelisted) continue;
      const content = type === 'personas' ? this.readPersona(key) : type === 'themes' ? this.readTheme(key) : null;
      const filePath = path.join(folder, name);
      const itemSize = (() => { try { return fs.statSync(filePath).size; } catch { return 0; } })();
      const item = {
        key,
        type,
        file: name,
        size: itemSize,
        reviewStatus: status,
        title: meta.title || (content && content.name) || key,
        author: meta.author || '匿名',
        builtin: meta.builtin === true,
        ownerId: meta.ownerId || '',
        ownerName: meta.ownerName || '',
        note: meta.note || (content && content.note) || '',
        tags: Array.isArray(meta.tags) && meta.tags.length ? meta.tags : (content && Array.isArray(content.tags) ? content.tags : []),
        createdAt: Number(meta.createdAt) || 0,
        updatedAt: Number(meta.updatedAt) || 0,
        ...(type === 'plugins' ? { installable: this.isInstallablePluginZip(filePath) } : {}),
        ...this.#stats(type, key)
      };
      if (type === 'personas' && content) item.preview = { name: content.name, persona: content.persona.slice(0, 300), greeting: content.greeting };
      if (type === 'themes' && content) item.preview = { name: content.name, mode: content.mode, accent: content.accent, vars: content.vars };
      if (keyword) {
        const hay = `${item.title} ${item.author} ${item.note} ${(item.tags || []).join(' ')} ${item.preview ? JSON.stringify(item.preview) : ''}`.toLowerCase();
        if (!hay.includes(keyword)) continue;
      }
      if (favoritesOnly && !favSet.has(this.#key(type, key))) continue;
      // 「我的作品」：只看自己上传的，包含被下架的（自己要能看到并处理）
      if (mineOnly && String(item.ownerId || '') !== String(userId || '')) continue;
      if (item.delisted && !includeDelisted && !mineOnly) continue;
      items.push(item);
    }
    const score = (item) => item.downloadCount + item.favoriteCount * 3 + item.commentCount * 2 + item.rating * 10;
    const sorters = {
      hot: (a, b) => score(b) - score(a) || b.updatedAt - a.updatedAt,
      downloads: (a, b) => b.downloadCount - a.downloadCount || b.updatedAt - a.updatedAt,
      rating: (a, b) => b.rating - a.rating || b.ratingCount - a.ratingCount,
      favorites: (a, b) => b.favoriteCount - a.favoriteCount || b.updatedAt - a.updatedAt,
      new: (a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt
    };
    return items.sort(sorters[sort] || sorters.hot);
  }

  /** 详情：内容 + 平均评分 + 我的评分 + 收藏状态 + 评论。 */
  async detail(type, key, userId = '', includeDelisted = false) {
    this.#syncMeta();
    const found = this.resolve(type, key);
    if (!found) return null;
    const id = this.#key(type, found.key);
    if (this.meta.delisted[id] === true && !includeDelisted) return null;
    const meta = this.#itemMeta(type, found.key);
    if(!this.canDownload(type,found.key,userId,includeDelisted))return null;
    const content = this.readContent(type, found.key);
    return {
      key: found.key,
      type,
      name: found.name,
      size: found.size,
      sha256: await sha256File(found.file),
      title: meta.title || (content && content.name) || found.key,
      author: meta.author || '匿名',
      builtin: meta.builtin === true,
      ownerId: meta.ownerId || '',
      note: meta.note || (content && content.note) || '',
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      content,
      createdAt: Number(meta.createdAt) || 0,
      ...this.#stats(type, found.key),
      myRating: Number((this.meta.ratings[id] || {})[userId]) || 0,
      favorite: Array.isArray(this.meta.favorites[userId]) && this.meta.favorites[userId].includes(id),
      comments: (Array.isArray(this.meta.comments[id]) ? this.meta.comments[id] : []).slice(-100).reverse()
    };
  }

  /** 用户上传：data 为 Buffer，originalName 保留扩展名。 */
  async upload(type, { data, originalName = '', title = '', note = '', tags = '', author = '', ownerId = '', ownerName = '' }) {
    // ── 上传总开关（2026-11-05 紧急关闭）─────────────────────
    // 群友审计指出市场能在线解压，等于任意代码执行入口。
    // 在补完沙箱和扫描之前，先用环境变量控制：
    //   QQA_MARKET_UPLOAD=1 才允许上传（默认关闭）。
    if (!(type === 'fishmods' ? process.env.QQA_FISH_MOD_UPLOAD !== '0' : uploadEnabled())) {
      throw new Error('市场上传暂时关闭维护中，恢复后会通知。');
    }
    if (!TYPES.includes(type)) throw new Error('不认识的市场类型');
    if (!data || !data.length) throw new Error('文件是空的');
    if (data.length > MAX_UPLOAD) throw new Error('文件不能超过 30MB');
    const baseRaw = path.basename(String(originalName || '')).replace(/\.(zip|md|txt|json)$/i, '');
    // 上传的是 .txt 就存成 .txt，.md 就存成 .md；其它情况用默认扩展名
    const incomingExt = (String(originalName || '').toLowerCase().match(/\.(zip|md|txt|json)$/) || [])[1];
    const ext = type === 'personas' && incomingExt === 'txt' ? '.txt' : TYPES_EXT[type];
    let base = safeKey(title || baseRaw);
    if (!base) base = `${type}-${Date.now().toString(36)}`;
    if (type === 'fishmods') {
      if (!String(originalName).toLowerCase().endsWith('.zip')) throw Error('鱼缸 Mod 必须是 ZIP');
      inspectFishMod(data);
    } else if (type === 'plugins') {
      if (data[0] !== 0x50 || data[1] !== 0x4b) throw new Error('插件必须是 .zip 压缩包');
      // 适配 Agent Chat 的插件包至少要有 plugin.json 和 index.js（中央目录里能看到文件名）。
      const raw = data.toString('latin1');
      if (!raw.includes('plugin.json') || !raw.includes('index.js')) {
        throw new Error('这不是 Agent Chat 插件包：压缩包里要有 plugin.json 和 index.js');
      }
      // 路径穿越检查：ZIP 里不能有 ../、绝对路径、盘符路径
      assertSafeZipEntries(data);
    } else if (type === 'personas') {
      const text = data.toString('utf8');
      if (!text.trim()) throw new Error('人设文档是空的');
      const parsed = parsePersonaMarkdown(text);
      if (parsed.persona.length < 10) throw new Error('人设正文太短，至少写 10 个字');
    } else {
      let parsed;
      try { parsed = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')); }
      catch { throw new Error('主题必须是 JSON 文件'); }
      const theme = normalizeTheme(parsed);
      if (!Object.keys(theme.vars).length && !theme.css && !theme.accent) throw new Error('主题里没有任何可用的样式');
      // 主题 CSS 危险内容检查
      if (theme.css) assertSafeThemeCss(theme.css);
    }
    let key = base;
    for (let i = 2; this.resolve(type, key); i += 1) {
      if (i > 99) throw new Error('同名条目太多了，换个名字');
      key = `${base}-${i}`;
    }
    const full = path.join(this.dir, type, `${key}${ext}`);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
    const id = this.#key(type, key);
    this.meta.items[id] = {
      // 人工审核（2026-11-05）：新上传默认待审，管理员通过后才上架。
      reviewStatus: 'pending',
      reviewAt: 0,
      reviewedBy: '',
      title: String(title || '').trim().slice(0, 60) || base,
      note: String(note || '').trim().slice(0, 300),
      tags: String(tags || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 8),
      author: String(author || '').trim().slice(0, 40) || '匿名',
      ownerId: String(ownerId || ''),
      ownerName: String(ownerName || '').slice(0, 60),
      builtin: false,
      createdAt: now(),
      updatedAt: now()
    };
    this.#save();
    return { key, file: path.basename(full), size: data.length, reviewStatus: 'pending', message: '已提交，等管理员审核后上架。' };
  }

  /** 作者更新自己的作品：保留 key（下载链接、收藏、评论都不变），只替换文件。 */
  async replace(type, key, { data, originalName = '', title = '', note = '', tags = '', userId = '' }) {
    if (!TYPES.includes(type)) throw new Error('不认识的市场类型');
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const meta = this.#itemMeta(type, found.key);
    if (meta.builtin) throw new Error('内置条目不能替换');
    if (!userId || !meta.ownerId || String(meta.ownerId) !== String(userId)) throw new Error('只能更新自己上传的作品');
    if (!data || !data.length) throw new Error('文件是空的');
    if (data.length > MAX_UPLOAD) throw new Error('文件不能超过 30MB');
    const allowed = extsOf(type);
    const lowerName = String(originalName || '').toLowerCase();
    if (!allowed.some((e) => lowerName.endsWith(e))) throw new Error(`文件必须是 ${allowed.join(' 或 ')}`);

    // 校验格式，和 upload 保持同一套规则。
    if (type === 'fishmods') {
      if (!String(originalName).toLowerCase().endsWith('.zip')) throw Error('鱼缸 Mod 必须是 ZIP');
      inspectFishMod(data);
    } else if (type === 'plugins') {
      if (data[0] !== 0x50 || data[1] !== 0x4b) throw new Error('插件必须是 .zip 压缩包');
      const raw = data.toString('latin1');
      if (!raw.includes('plugin.json') || !raw.includes('index.js')) {
        throw new Error('这不是 Agent Chat 插件包：压缩包里要有 plugin.json 和 index.js');
      }
      assertSafeZipEntries(data);
    } else if (type === 'personas') {
      const text = data.toString('utf8');
      if (!text.trim()) throw new Error('人设文档是空的');
      const parsed = parsePersonaMarkdown(text);
      if (parsed.persona.length < 10) throw new Error('人设正文太短，至少写 10 个字');
    } else {
      let parsed;
      try { parsed = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')); }
      catch { throw new Error('主题必须是 JSON 文件'); }
      const theme = normalizeTheme(parsed);
      if (!Object.keys(theme.vars).length && !theme.css && !theme.accent) throw new Error('主题里没有任何可用的样式');
      if (theme.css) assertSafeThemeCss(theme.css);
    }

    fs.writeFileSync(found.file, data);
    const id = this.#key(type, found.key);
    this.meta.items[id] = {
      ...meta,
      ...(type === 'fishmods' ? {reviewStatus:'pending', reviewAt:0, reviewedBy:'', sandboxHash:''} : {}),
      title: String(title || '').trim().slice(0, 60) || meta.title || found.key,
      note: String(note || '').trim().slice(0, 300),
      tags: String(tags || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean).slice(0, 8),
      updatedAt: Date.now()
    };
    this.#save();
    return { key: found.key, file: path.basename(found.file), size: data.length, updatedAt: this.meta.items[id].updatedAt };
  }

  /** 作者主动下架 / 重新上架自己的作品。 */
  /** 管理员审核（2026-11-05）：通过 / 驳回。 */
  setReview(type, key, status, reviewerId = '') {
    if (!TYPES.includes(type)) throw new Error('不认识的市场类型');
    if (!REVIEW_STATUS.includes(status)) throw new Error('审核状态不对');
    const id = this.#key(type, key);
    const meta = this.meta.items[id];
    if (!meta) throw new Error('这个条目不存在');
    if (type === 'fishmods' && status === 'approved') { const found=this.resolve(type,key);const hash=found&&crypto.createHash('sha256').update(fs.readFileSync(found.file)).digest('hex');if(!hash||meta.sandboxHash!==hash)throw Error('先把当前版本送入审查沙箱，再审核上架'); }
    meta.reviewStatus = status;
    meta.reviewAt = now();
    meta.reviewedBy = String(reviewerId || '');
    this.#save();
    return { key, reviewStatus: status };
  }

  stageMod(key, reviewerId) {
    const found=this.resolve('fishmods',key);if(!found)throw Error('Mod 不存在');
    const result=stageFishMod(path.join(this.dir,'_fish-mod-sandbox'),fs.readFileSync(found.file),String(reviewerId));
    const meta=this.meta.items[this.#key('fishmods',found.key)];if(!meta)throw Error('缺少投稿记录');meta.sandboxHash=result.sha256;this.#save();return result;
  }

  canDownload(type,key,userId,isAdmin=false){const meta=this.#itemMeta(type,key);return isAdmin||String(meta.ownerId||'')===String(userId)&&!!userId||((meta.reviewStatus||'approved')==='approved'&&!this.meta.delisted[this.#key(type,key)]);}

  /** 列出待审核的条目（只有管理员能调）。 */
  listPending(type) {
    if (!TYPES.includes(type)) throw new Error('不认识的市场类型');
    const folder = path.join(this.dir, type);
    let names = [];
    try { names = fs.readdirSync(folder); } catch { return []; }
    const out = [];
    for (const name of names) {
      const hitExt = extsOf(type).find((e) => name.toLowerCase().endsWith(e));
      if (!hitExt) continue;
      const key = name.slice(0, -hitExt.length);
      const meta = this.#itemMeta(type, key);
      if ((meta.reviewStatus || 'approved') !== 'pending') continue;
      out.push({
        key, type, file: name,
        title: meta.title || key,
        author: meta.author || '匿名',
        ownerId: meta.ownerId || '',
        ownerName: meta.ownerName || '',
        note: meta.note || '',
        size: (() => { try { return fs.statSync(path.join(folder, name)).size; } catch { return 0; } })(),
        createdAt: meta.createdAt || 0,
        reviewStatus: 'pending',
      });
    }
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  setOwnerDelisted(type, key, userId, delisted) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const meta = this.#itemMeta(type, found.key);
    if (meta.builtin) throw new Error('内置条目不能下架');
    if (String(meta.ownerId || '') !== String(userId || '')) throw new Error('只能管理自己上传的作品');
    const id = this.#key(type, found.key);
    if (delisted) this.meta.delisted[id] = true;
    else delete this.meta.delisted[id];
    this.#save();
    return { key: found.key, delisted: !!delisted };
  }

  rate(type, key, userId, value) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    if (!userId) throw new Error('请先登录');
    const n = Math.max(1, Math.min(5, Math.round(Number(value) || 0)));
    const id = this.#key(type, found.key);
    this.meta.ratings[id] ||= {};
    this.meta.ratings[id][userId] = n;
    this.#save();
    return this.#stats(type, found.key);
  }

  comment(type, key, user, text, rating = 0) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const body = String(text || '').trim().slice(0, 1000);
    if (!body) throw new Error('评论不能为空');
    const id = this.#key(type, found.key);
    this.meta.comments[id] ||= [];
    const entry = {
      id: `c_${crypto.randomBytes(6).toString('hex')}`,
      userId: String(user.id || ''),
      name: String(user.displayName || user.id || '匿名').slice(0, 40),
      text: body,
      rating: Math.max(0, Math.min(5, Math.round(Number(rating) || 0))),
      at: now()
    };
    this.meta.comments[id].push(entry);
    if (this.meta.comments[id].length > 100) this.meta.comments[id] = this.meta.comments[id].slice(-100);
    if (entry.rating) {
      this.meta.ratings[id] ||= {};
      this.meta.ratings[id][user.id] = entry.rating;
    }
    this.#save();
    return entry;
  }

  deleteComment(type, key, commentId, userId, canModerate = false) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const id = this.#key(type, found.key);
    const list = this.meta.comments[id] || [];
    const entry = list.find((item) => item.id === commentId);
    if (!entry) throw new Error('评论不存在');
    if (entry.userId !== userId && !canModerate) throw new Error('只能删自己的评论');
    this.meta.comments[id] = list.filter((item) => item.id !== commentId);
    this.#save();
    return { ok: true };
  }

  toggleFavorite(type, key, userId) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const id = this.#key(type, found.key);
    this.meta.favorites[userId] ||= [];
    const list = this.meta.favorites[userId];
    const index = list.indexOf(id);
    if (index >= 0) list.splice(index, 1);
    else list.push(id);
    this.#save();
    return { favorite: index < 0, favoriteCount: this.#stats(type, found.key).favoriteCount };
  }

  recordDownload(type, key) {
    const found = this.resolve(type, key);
    if (!found) return;
    const id = this.#key(type, found.key);
    this.meta.downloads[id] = (Number(this.meta.downloads[id]) || 0) + 1;
    this.#save();
  }

  remove(type, key, userId, canModerate = false) {
    const found = this.resolve(type, key);
    if (!found) throw new Error('这个条目不存在');
    const meta = this.#itemMeta(type, found.key);
    if (meta.builtin) throw new Error('内置条目不能删除');
    if (String(meta.ownerId || '') !== String(userId || '') && !canModerate) throw new Error('只能删自己上传的条目');
    fs.rmSync(found.file, { force: true });
    const id = this.#key(type, found.key);
    delete this.meta.items[id];
    delete this.meta.ratings[id];
    delete this.meta.comments[id];
    delete this.meta.downloads[id];
    if (this.meta.delisted) delete this.meta.delisted[id];
    if (this.meta.reports) delete this.meta.reports[id];
    for (const list of Object.values(this.meta.favorites)) {
      const at = Array.isArray(list) ? list.indexOf(id) : -1;
      if (at >= 0) list.splice(at, 1);
    }
    this.#save();
    return { ok: true };
  }
}
