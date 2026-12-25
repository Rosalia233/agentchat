// Agent Chat 插件运行时（2026-11-09，2026-12-10 新增面板 UI 托管与沙箱调用桥）
//
// 设计目标：
//   · 用户在「市场」里下载插件 → 在桌面端「插件」页一键安装运行
//   · 创作者按固定格式打 zip：根目录（或单层目录）放 plugin.json + index.js + 可选 panel.html
//   · 插件跑在桌面客户端本机 / 个人服务端进程里，能注册 HTTP 路由、监听消息事件并注册设置/交互面板
//
// 插件包格式：
//   plugin.json {
//     "id": "my-plugin",             必填，唯一标识（字母数字-_，2-40 字符）
//     "name": "我的插件",             必填，显示名
//     "version": "1.0.0",            必填
//     "description": "说明",          可选
//     "author": "作者",               可选
//     "main": "index.js",            可选，默认 index.js
//     "permissions": ["http", "ui"], 可选，声明要用的能力（展示与审核参考）
//     "agentChat": ">=2.5.42",       可选，要求的客户端版本
//     "ui": {                        可选，面板 UI 注册（也可直接放根目录 panel.html）
//       "entry": "panel.html",       默认 panel.html
//       "title": "我的面板",          默认 manifest.name
//       "width": 740,                可选 360-1200，默认 740
//       "height": 520                可选 260-900，默认 520
//     }
//   }
//   index.js   ESM 模块，默认导出：
//     export default function setup(ctx) {
//       ctx.log('插件已加载');
//       ctx.on('message', async (msg) => { ... });
//       ctx.route('GET', '/hello', async (req, res, body, subPath) => { ... });
//       return { dispose() {} };
//     }
//
// ctx 实际注入的能力：
//   ctx.id / ctx.manifest            插件 ID 与解析后的 plugin.json 对象
//   ctx.dataDir                      插件专属持久化数据目录（宿主自动创建）
//   ctx.appVersion                   当前 Agent Chat 版本号
//   ctx.log(...) / ctx.warn(...)     输出带 [plugin:<id>] 前缀的日志
//   ctx.on('message' | 'event', fn)  注册事件钩子，返回取消订阅函数
//   ctx.route(method, path, handler) 注册 HTTP 路由，挂载到 /api/plugin/<id><path>
//   ctx.listBots() / ctx.getBot(ownerId, botId)  个人服务端运行时注入的 Bot 只读视图（桌面独立运行时可能不存在，使用前请做 typeof 检查）
//
// UI 面板注册：
//   插件目录中存在 panel.html（或 manifest.ui.entry 指定文件）时，插件卡片自动显示「打开面板」按钮；
//   面板运行在受限沙箱 iframe 中，通过 fetch('/api/plugin/<id>/...') 或 window.AgentChatPlugin.request(...) 与 index.js 注册的路由通信。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const HOOK_KINDS = ['message', 'event'];
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/i;
const PLUGIN_PANEL_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch { return null; }
}

function errText(error) {
  if (error instanceof Error) return error.stack || error.message;
  try { return String(error); } catch { return '[无法序列化]'; }
}

/** 极简 zip 解包（只支持 stored / deflate，够插件包用）。 */
export function unzipBuffer(buf) {
  const files = [];
  // 找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到目录结尾）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('zip 目录损坏');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;

    // 本地头
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('zip 本地头损坏: ' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('不支持的压缩方式: ' + method);
    files.push({ name, data });
  }
  return files;
}

export class PluginRuntime {
  constructor({ dataDir, appVersion = '0.0.0', baseCtx = {}, log = console.log }) {
    this.dir = path.join(dataDir, 'plugins');
    this.dataDir = dataDir;
    this.appVersion = appVersion;
    this.baseCtx = baseCtx;
    this.log = log;
    this.plugins = new Map();   // id -> { id, manifest, instance, hooks, routes, error, loadedAt, dir }
    this.enabled = new Set();
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* ignore */ }
    this.#loadEnabled();
  }

  #stateFile() { return path.join(this.dir, 'state.json'); }

  #loadEnabled() {
    const st = readJson(this.#stateFile());
    if (st && Array.isArray(st.enabled)) this.enabled = new Set(st.enabled);
  }

  #saveEnabled() {
    try {
      fs.writeFileSync(this.#stateFile(), JSON.stringify({ enabled: [...this.enabled] }, null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  /** 扫描已安装的插件目录。 */
  scan() {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(this.dir, { withFileTypes: true }); } catch { return out; }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const root = path.join(this.dir, ent.name);
      const manifest = readJson(path.join(root, 'plugin.json'));
      if (!manifest || !manifest.id) continue;
      const main = String(manifest.main || 'index.js');
      const entry = path.resolve(root, main);
      if (!entry.startsWith(path.resolve(root) + path.sep)) continue;
      if (!fs.existsSync(entry)) continue;
      out.push({ id: String(manifest.id), dirName: ent.name, root, entry, manifest });
    }
    return out;
  }

  #resolvePluginFile(root, relPath) {
    const raw = String(relPath || '').replace(/\\/g, '/').trim();
    if (!raw || raw.includes('\0')) return null;
    const clean = raw.replace(/^\/+/, '');
    if (!clean || clean.endsWith('/') || /^[a-zA-Z]:/.test(clean)) return null;
    const parts = clean.split('/').filter(Boolean);
    if (!parts.length || parts.some((p) => p === '.' || p === '..')) return null;
    const rel = parts.join('/');
    let rootReal;
    try { rootReal = fs.realpathSync(root); } catch { return null; }
    const target = path.resolve(rootReal, rel);
    if (!target.startsWith(rootReal + path.sep)) return null;
    try {
      const targetReal = fs.realpathSync(target);
      if (!targetReal.startsWith(rootReal + path.sep)) return null;
      if (!fs.statSync(targetReal).isFile()) return null;
      return { full: targetReal, rel };
    } catch {
      return null;
    }
  }

  #readIconDataUrl(root) {
    for (const [fileName, mime] of [['icon.svg', 'image/svg+xml'], ['icon.png', 'image/png']]) {
      const resolved = this.#resolvePluginFile(root, fileName);
      if (!resolved) continue;
      try {
        const buf = fs.readFileSync(resolved.full);
        if (buf.length > 0 && buf.length <= 64 * 1024) {
          return `data:${mime};base64,${buf.toString('base64')}`;
        }
      } catch { /* ignore */ }
    }
    return '';
  }

  /** 列出所有已安装插件（含状态）。 */
  list() {
    const installed = new Map(this.scan().map((it) => [it.id, it]));
    const out = [];
    for (const it of installed.values()) {
      const live = this.plugins.get(it.id);
      const uiCfg = it.manifest?.ui && typeof it.manifest.ui === 'object' ? it.manifest.ui : {};
      const panelEntry = String(uiCfg.entry || 'panel.html').trim() || 'panel.html';
      const panelAsset = this.#resolvePluginFile(it.root, panelEntry);
      out.push({
        id: it.id,
        name: String(it.manifest.name || it.id),
        version: String(it.manifest.version || '0.0.0'),
        description: String(it.manifest.description || ''),
        author: String(it.manifest.author || ''),
        icon: this.#readIconDataUrl(it.root),
        enabled: this.enabled.has(it.id),
        loaded: Boolean(live && !live.error),
        error: live?.error || '',
        routes: live ? live.routes.map((r) => `${r.method} ${r.path}`) : [],
        hooks: live ? Object.fromEntries([...live.hooks].map(([k, v]) => [k, v.length])) : {},
        hasPanel: Boolean(panelAsset),
        panelEntry: panelAsset ? panelAsset.rel : '',
        panelTitle: String(uiCfg.title || it.manifest.name || it.id),
        panelWidth: clampInt(uiCfg.width, 360, 1200, 740),
        panelHeight: clampInt(uiCfg.height, 260, 900, 520),
        installedAt: Number(readJson(path.join(it.root, '.install.json'))?.at) || 0,
      });
    }
    return out;
  }

  /** 从 zip buffer 安装插件。 */
  async install(zipBuf, { source = 'market', itemKey = '' } = {}) {
    const files = unzipBuffer(zipBuf);
    const byName = new Map(files.map((f) => [f.name.replace(/\\/g, '/'), f.data]));
    // 找到 plugin.json（可能在根目录，也可能套一层文件夹）
    let prefix = '';
    let manifestRaw = byName.get('plugin.json');
    if (!manifestRaw) {
      for (const [name, data] of byName) {
        if (name.endsWith('/plugin.json') && name.split('/').length === 2) {
          prefix = name.slice(0, -'plugin.json'.length);
          manifestRaw = data;
          break;
        }
      }
    }
    if (!manifestRaw) throw new Error('插件包里没有 plugin.json');
    const manifest = JSON.parse(manifestRaw.toString('utf8').replace(/^\uFEFF/, ''));
    const id = String(manifest.id || '').trim();
    if (!ID_RE.test(id)) throw new Error('plugin.json 的 id 不合法（只能字母数字-_，2-40 字符）');
    const mainFile = String(manifest.main || 'index.js');
    if (!byName.has(prefix + mainFile)) throw new Error(`插件包里没有入口文件 ${mainFile}`);

    // 防路径穿越
    for (const name of byName.keys()) {
      if (name.includes('..') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
        throw new Error('插件包里包含非法路径: ' + name);
      }
    }

    const root = path.join(this.dir, id);
    fs.rmSync(root, { recursive: true, force: true });
    for (const [name, data] of byName) {
      const rel = name.startsWith(prefix) ? name.slice(prefix.length) : name;
      if (!rel) continue;
      const full = path.join(root, rel);
      if (!full.startsWith(path.resolve(root) + path.sep) && full !== path.resolve(root)) {
        throw new Error('插件包解压越界: ' + name);
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
    }
    fs.writeFileSync(path.join(root, '.install.json'), JSON.stringify({
      at: Date.now(), source, itemKey,
    }, null, 2), 'utf8');

    // 默认启用
    this.enabled.add(id);
    this.#saveEnabled();
    await this.load(id).catch(() => {});
    return { ok: true, id, name: String(manifest.name || id), version: String(manifest.version || '0.0.0') };
  }

  /** 卸载插件（删目录）。 */
  async uninstall(id) {
    await this.unload(id);
    const root = path.join(this.dir, id);
    fs.rmSync(root, { recursive: true, force: true });
    this.enabled.delete(id);
    this.#saveEnabled();
    return { ok: true, id };
  }

  /** 启用/禁用。 */
  async setEnabled(id, on) {
    if (on) {
      this.enabled.add(id);
      this.#saveEnabled();
      await this.load(id).catch(() => {});
    } else {
      this.enabled.delete(id);
      this.#saveEnabled();
      await this.unload(id);
    }
    return { ok: true, id, enabled: Boolean(on) };
  }

  #makeCtx(item) {
    const rt = this;
    const pluginDataDir = path.join(this.dataDir, 'plugin-data', item.id);
    try { fs.mkdirSync(pluginDataDir, { recursive: true }); } catch { /* ignore */ }
    const routes = [];
    const hooks = new Map(HOOK_KINDS.map((k) => [k, []]));
    const ctx = {
      id: item.id,
      manifest: item.manifest,
      dataDir: pluginDataDir,
      appVersion: this.appVersion,
      log: (...a) => rt.log(`[plugin:${item.id}]`, ...a),
      warn: (...a) => rt.log(`[plugin:${item.id}][warn]`, ...a),
      on(kind, fn) {
        if (!HOOK_KINDS.includes(kind)) throw new Error(`未知钩子：${kind}`);
        hooks.get(kind).push(fn);
        return () => {
          const arr = hooks.get(kind);
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        };
      },
      route(method, urlPath, handler) {
        const entry = { method: String(method || 'GET').toUpperCase(), path: String(urlPath || '/'), handler };
        routes.push(entry);
        return () => {
          const i = routes.indexOf(entry);
          if (i >= 0) routes.splice(i, 1);
        };
      },
      ...this.baseCtx,
    };
    return { ctx, routes, hooks };
  }

  async load(id) {
    const item = this.scan().find((x) => x.id === id);
    if (!item) throw new Error('插件不存在: ' + id);
    if (this.plugins.has(id)) await this.unload(id);
    const { ctx, routes, hooks } = this.#makeCtx(item);
    let instance = null;
    try {
      const mod = await import(`${pathToFileURL(item.entry).href}?t=${Date.now()}`);
      const factory = mod?.default ?? mod?.plugin;
      if (typeof factory !== 'function') throw new Error('index.js 必须默认导出一个函数');
      instance = await factory(ctx);
    } catch (error) {
      this.plugins.set(id, { id, manifest: item.manifest, instance: null, hooks, routes, error: String(error?.message ?? error), loadedAt: Date.now(), dir: item.root });
      this.log(`[plugin] 加载失败 ${id}: ${errText(error)}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
    this.plugins.set(id, { id, manifest: item.manifest, instance, hooks, routes, error: '', loadedAt: Date.now(), dir: item.root });
    this.log(`[plugin] 已加载 ${id}@${item.manifest.version || '0.0.0'}`);
    return { ok: true, id };
  }

  async unload(id) {
    const live = this.plugins.get(id);
    if (!live) return false;
    try { await live.instance?.dispose?.(); } catch (e) { this.log(`[plugin] ${id} dispose 出错: ${errText(e)}`); }
    this.plugins.delete(id);
    return true;
  }

  async loadAllEnabled() {
    for (const it of this.scan()) {
      if (!this.enabled.has(it.id)) continue;
      await this.load(it.id).catch(() => {});
    }
  }

  /** 分发钩子。 */
  async dispatch(kind, payload) {
    if (!HOOK_KINDS.includes(kind)) return false;
    for (const live of this.plugins.values()) {
      if (live.error) continue;
      for (const fn of live.hooks.get(kind) || []) {
        try {
          const r = await fn(payload);
          if (r === true || r?.handled === true) return true;
        } catch (e) {
          this.log(`[plugin] ${live.id} 的 ${kind} 钩子抛错: ${errText(e)}`);
        }
      }
    }
    return false;
  }

  /** 读取已安装插件的 UI 面板静态文件（严格限制在插件目录内）。 */
  readPanelAsset(id, relPath = '') {
    const item = this.scan().find((x) => x.id === String(id || ''));
    if (!item) return null;
    const uiCfg = item.manifest?.ui && typeof item.manifest.ui === 'object' ? item.manifest.ui : {};
    const targetRel = String(relPath || '').trim() || String(uiCfg.entry || 'panel.html').trim() || 'panel.html';
    const resolved = this.#resolvePluginFile(item.root, targetRel);
    if (!resolved) return null;
    const ext = path.extname(resolved.full).toLowerCase();
    const contentType = PLUGIN_PANEL_MIME[ext] || 'application/octet-stream';
    try {
      return {
        id: item.id,
        rel: resolved.rel,
        file: resolved.full,
        data: fs.readFileSync(resolved.full),
        contentType,
        manifest: item.manifest,
      };
    } catch {
      return null;
    }
  }

  /** 获取插件已启用面板的完整描述与 HTML 内容（供桌面端与本地网页沙箱渲染）。 */
  getPanelBundle(id) {
    const pluginId = String(id || '').trim();
    const item = this.scan().find((x) => x.id === pluginId);
    if (!item) return { ok: false, error: '插件不存在' };
    if (!this.enabled.has(pluginId)) return { ok: false, error: '插件已停用，请先启用后再打开面板' };
    const live = this.plugins.get(pluginId);
    if (!live) return { ok: false, error: '插件尚未加载，请点「重载」后再试' };
    if (live.error) return { ok: false, error: `插件加载失败：${live.error}` };
    const asset = this.readPanelAsset(pluginId, '');
    if (!asset) return { ok: false, error: '该插件未注册 UI 面板（缺少 panel.html）' };
    const uiCfg = item.manifest?.ui && typeof item.manifest.ui === 'object' ? item.manifest.ui : {};
    return {
      ok: true,
      id: item.id,
      title: String(uiCfg.title || item.manifest.name || item.id),
      width: clampInt(uiCfg.width, 360, 1200, 740),
      height: clampInt(uiCfg.height, 260, 900, 520),
      html: asset.data.toString('utf8'),
      manifest: item.manifest,
      routes: live.routes.map((r) => `${r.method} ${r.path}`),
    };
  }

  /** 通过内部请求/响应模拟器直接调用已加载插件的 HTTP 路由（供桌面端 UI 沙箱桥接使用）。 */
  async invokeRoute(id, { method = 'GET', subPath = '/', body = null, headers = {} } = {}) {
    const pluginId = String(id || '').trim();
    if (!this.enabled.has(pluginId)) return { ok: false, status: 400, error: '插件已停用' };
    const live = this.plugins.get(pluginId);
    if (!live) return { ok: false, status: 400, error: '插件尚未加载' };
    if (live.error) return { ok: false, status: 500, error: `插件加载失败：${live.error}` };

    const upperMethod = String(method || 'GET').toUpperCase();
    const rawSub = '/' + String(subPath || '/').replace(/^\/+/, '');
    const qIdx = rawSub.indexOf('?');
    const pathOnly = qIdx >= 0 ? (rawSub.slice(0, qIdx) || '/') : rawSub;

    for (const route of live.routes) {
      if (route.method !== upperMethod) continue;
      if (pathOnly !== route.path && !pathOnly.startsWith(route.path + '/') && route.path !== '/') continue;

      let statusCode = 200;
      const outHeaders = {};
      const chunks = [];
      let ended = false;
      let finishResolve;
      const donePromise = new Promise((resolve) => { finishResolve = resolve; });

      const mockReq = {
        method: upperMethod,
        url: `/api/plugin/${pluginId}${rawSub}`,
        headers: headers && typeof headers === 'object' ? { ...headers } : {},
      };
      const mockRes = {
        statusCode: 200,
        writableEnded: false,
        setHeader(k, v) { outHeaders[String(k).toLowerCase()] = v; },
        getHeader(k) { return outHeaders[String(k).toLowerCase()]; },
        writeHead(code, reasonOrHeaders, maybeHeaders) {
          statusCode = Number(code) || 200;
          mockRes.statusCode = statusCode;
          const hdrs = typeof reasonOrHeaders === 'object' ? reasonOrHeaders : maybeHeaders;
          if (hdrs && typeof hdrs === 'object') {
            for (const [k, v] of Object.entries(hdrs)) outHeaders[String(k).toLowerCase()] = v;
          }
          return mockRes;
        },
        write(chunk) {
          if (chunk !== undefined && chunk !== null && !ended) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
          }
          return true;
        },
        end(chunk) {
          if (ended) return;
          if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
          }
          ended = true;
          mockRes.writableEnded = true;
          finishResolve();
        },
      };

      try {
        await route.handler(mockReq, mockRes, body, pathOnly);
        if (!ended) await Promise.race([donePromise, new Promise((r) => setTimeout(r, 50))]);
      } catch (e) {
        this.log(`[plugin] ${live.id} 路由 ${route.path} 出错: ${errText(e)}`);
        return { ok: false, status: 500, error: String(e?.message ?? e) };
      }

      const textBody = Buffer.concat(chunks).toString('utf8');
      let jsonBody = null;
      const ct = String(outHeaders['content-type'] || '');
      if (ct.includes('json') || textBody.trim().startsWith('{') || textBody.trim().startsWith('[')) {
        try { jsonBody = JSON.parse(textBody); } catch { jsonBody = null; }
      }
      return {
        ok: statusCode >= 200 && statusCode < 400,
        status: statusCode,
        headers: outHeaders,
        body: textBody,
        json: jsonBody,
      };
    }

    return { ok: false, status: 404, error: '插件没有这个接口' };
  }

  /** 处理插件注册的 HTTP 路由。返回 true = 已应答。 */
  async handleHttp(method, pathname, req, res, body) {
    for (const live of this.plugins.values()) {
      if (live.error) continue;
      for (const route of live.routes) {
        if (route.method !== String(method).toUpperCase()) continue;
        const prefix = `/api/plugin/${live.id}`;
        if (!pathname.startsWith(prefix)) continue;
        const sub = pathname.slice(prefix.length) || '/';
        if (sub !== route.path && !sub.startsWith(route.path + '/') && route.path !== '/') continue;
        try {
          await route.handler(req, res, body, sub);
        } catch (e) {
          this.log(`[plugin] ${live.id} 路由 ${route.path} 出错: ${errText(e)}`);
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
          } catch { /* ignore */ }
        }
        return true;
      }
    }
    return false;
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 极简 Stored ZIP 打包器（零外部依赖，用于生成插件开发模板 zip）。 */
export function buildStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(String(item.name || '').replace(/\\/g, '/'), 'utf8');
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data || ''), 'utf8');
    const sum = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);        // version needed
    local.writeUInt16LE(0x0800, 6);    // UTF-8 filename flag
    local.writeUInt16LE(0, 8);         // method: stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, dataBuf);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centrals.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

let cachedStarterZip = null;
/** 生成最小可用的 Agent Chat 创作者插件模板压缩包（含 UI 面板注册示例）。 */
export function buildStarterPluginZip() {
  if (cachedStarterZip) return cachedStarterZip;
  const manifest = {
    id: 'agentchat-starter',
    name: 'Agent Chat 插件模板',
    version: '1.1.0',
    description: '开发者起步模板：演示消息钩子 ctx.on("message")、HTTP 接口 ctx.route()、dataDir 持久化与 panel.html 面板注册',
    author: 'Agent Chat',
    main: 'index.js',
    permissions: ['http', 'ui'],
    agentChat: '>=2.5.42',
    ui: {
      entry: 'panel.html',
      title: '示例插件面板',
      width: 720,
      height: 520,
    },
  };
  const indexJs = `// Agent Chat 插件入口示例（ESM）
import fs from 'node:fs';
import path from 'node:path';

export default function setup(ctx) {
  const statsFile = path.join(ctx.dataDir, 'stats.json');
  let state = { messageCount: 0, lastMessage: null };
  try {
    const saved = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    if (saved && typeof saved === 'object') {
      state.messageCount = Number(saved.messageCount) || 0;
      state.lastMessage = saved.lastMessage || null;
    }
  } catch { /* 首次运行忽略 */ }

  const saveStats = () => {
    try { fs.writeFileSync(statsFile, JSON.stringify(state, null, 2), 'utf8'); } catch {}
  };

  ctx.log('模板插件已启动，数据目录：', ctx.dataDir);

  // 1) 监听聊天消息（返回 true 或 { handled: true } 表示拦截，默认不拦截）
  const offMessage = ctx.on('message', async (msg) => {
    state.messageCount += 1;
    state.lastMessage = {
      kind: msg?.kind || '',
      senderName: msg?.senderName || '',
      text: String(msg?.text || '').slice(0, 120),
      at: Date.now(),
    };
    saveStats();
  });

  // 2) 注册自定义 GET 接口：/api/plugin/agentchat-starter/hello
  const offHello = ctx.route('GET', '/hello', async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      id: ctx.id,
      version: ctx.manifest?.version || '1.1.0',
      appVersion: ctx.appVersion,
      messageCount: state.messageCount,
      lastMessage: state.lastMessage,
      dataDir: ctx.dataDir,
    }));
  });

  // 3) 注册自定义 POST 接口：/api/plugin/agentchat-starter/echo
  const offEcho = ctx.route('POST', '/echo', async (_req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      id: ctx.id,
      received: body ?? null,
      messageCount: state.messageCount,
      at: Date.now(),
    }));
  });

  return {
    dispose() {
      offMessage?.();
      offHello?.();
      offEcho?.();
      ctx.log('模板插件已卸载');
    },
  };
}
`;
  const panelHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>示例插件面板</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 18px;
    background: var(--ac-bg, #161616);
    color: var(--ac-fg, #ededed);
    font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
  }
  .card {
    background: var(--ac-card, #232323);
    border: 1px solid var(--ac-border, #333333);
    border-radius: 10px;
    padding: 14px 16px;
    margin-bottom: 12px;
  }
  h2 { margin: 0 0 6px; font-size: 16px; }
  .muted { color: var(--ac-fg2, #a8a8a8); font-size: 12.5px; margin: 0; }
  .row { display: flex; gap: 8px; align-items: center; margin-top: 10px; flex-wrap: wrap; }
  input {
    flex: 1;
    min-width: 180px;
    height: 34px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--ac-border, #383838);
    background: var(--ac-panel, #1c1c1c);
    color: inherit;
    font: inherit;
  }
  button {
    height: 34px;
    padding: 0 14px;
    border-radius: 8px;
    border: 1px solid var(--ac-border, #383838);
    background: var(--ac-panel, #1c1c1c);
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  button.primary {
    background: var(--ac-accent, #80beff);
    color: #111111;
    border-color: transparent;
    font-weight: 600;
  }
  pre {
    margin: 10px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.25);
    border: 1px solid var(--ac-border, #333333);
    font: 12px/1.5 ui-monospace, Consolas, monospace;
    overflow: auto;
    max-height: 180px;
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
</head>
<body>
  <div class="card">
    <h2>Agent Chat 插件面板示例</h2>
    <p class="muted">本面板通过 <code>panel.html</code> 自动注册，可在桌面客户端和本地网页版中沙箱运行。</p>
    <div class="row">
      <button type="button" class="primary" id="btn-refresh">刷新插件状态 (GET /hello)</button>
      <span class="muted" id="meta-routes"></span>
    </div>
    <pre id="out-hello">正在读取 /api/plugin/agentchat-starter/hello …</pre>
  </div>

  <div class="card">
    <h2>测试双向通信 (POST /echo)</h2>
    <div class="row">
      <input id="echo-input" value="你好，来自插件面板的测试消息" placeholder="输入测试内容">
      <button type="button" id="btn-echo">发送 /echo</button>
    </div>
    <pre id="out-echo">等待发送…</pre>
  </div>

  <script>
    const helloOut = document.getElementById('out-hello');
    const echoOut = document.getElementById('out-echo');
    const routesMeta = document.getElementById('meta-routes');
    if (window.AgentChatPlugin && Array.isArray(window.AgentChatPlugin.routes)) {
      routesMeta.textContent = '已注册路由: ' + window.AgentChatPlugin.routes.join(' · ');
    }

    async function loadHello() {
      helloOut.textContent = '请求中…';
      try {
        const res = await fetch('/api/plugin/agentchat-starter/hello');
        const data = await res.json();
        helloOut.textContent = JSON.stringify(data, null, 2);
      } catch (err) {
        helloOut.textContent = '请求失败: ' + (err && err.message ? err.message : String(err));
      }
    }

    async function sendEcho() {
      const text = document.getElementById('echo-input').value;
      echoOut.textContent = '发送中…';
      try {
        const res = await fetch('/api/plugin/agentchat-starter/echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, sentFromPanel: true }),
        });
        const data = await res.json();
        echoOut.textContent = JSON.stringify(data, null, 2);
      } catch (err) {
        echoOut.textContent = '发送失败: ' + (err && err.message ? err.message : String(err));
      }
    }

    document.getElementById('btn-refresh').addEventListener('click', loadHello);
    document.getElementById('btn-echo').addEventListener('click', sendEcho);
    loadHello();
  </script>
</body>
</html>
`;
  const readmeMd = `# Agent Chat 插件开发模板

> 完整开发文档与接口说明见官网开发专区：https://agent-chat.top/dev

## 目录结构
\`\`\`
my-plugin.zip
├── plugin.json   (必填：元信息与 UI 注册声明)
├── index.js      (必填：ESM 默认导出 setup(ctx))
├── panel.html    (可选：存在即自动在插件卡片显示「打开面板」按钮)
├── icon.svg      (可选：插件卡片图标，支持 .svg / .png，建议 <= 64KB)
└── README.md     (可选)
\`\`\`

## 本地调试步骤
1. 把 \`plugin.json\` 里的 \`id\` 改成你自己的唯一英文标识（2-40 字符，允许字母/数字/\`-\`/\`_\`）。
2. 在 \`index.js\` 里用 \`ctx.on('message', fn)\` 监听消息，或用 \`ctx.route('GET', '/xxx', handler)\` 暴露 \`/api/plugin/<id>/xxx\` 接口。
3. 如需配置页/交互面板，保留并编辑 \`panel.html\`（或在 \`plugin.json\` 的 \`ui.entry\` 指定入口 HTML）。面板内直接用 \`fetch('/api/plugin/<你的id>/...')\` 即可调到 \`index.js\` 的后端路由（桌面端与本地网页版均自动桥接）。
4. 打包成 \`.zip\`（直接压缩文件，或只套一层文件夹均可；不要包含 \`node_modules\` 或 \`..\` 路径）。
5. 打开 Agent Chat 桌面客户端「插件」页，点右上角「从文件安装」即可立即加载调试并打开面板。
6. 调试完成后，可在「市场 → 插件」投稿，审核通过后会在官网插件市场与客户端市场展示。

## \`ctx\` 实际可用接口
- \`ctx.id\` / \`ctx.manifest\` / \`ctx.dataDir\` / \`ctx.appVersion\`
- \`ctx.log(...args)\` / \`ctx.warn(...args)\`
- \`ctx.on('message' | 'event', async (payload) => ...)\`
- \`ctx.route(method, subPath, async (req, res, body, subPath) => ...)\`
- \`ctx.listBots()\` / \`ctx.getBot(ownerId, botId)\`（仅本机/个人服务端运行时注入；桌面独立运行时请用 \`typeof ctx.listBots === 'function'\` 做兼容判断）
`;
  cachedStarterZip = buildStoredZip([
    { name: 'plugin.json', data: JSON.stringify(manifest, null, 2) + '\n' },
    { name: 'index.js', data: indexJs },
    { name: 'panel.html', data: panelHtml },
    { name: 'README.md', data: readmeMd },
  ]);
  return cachedStarterZip;
}
