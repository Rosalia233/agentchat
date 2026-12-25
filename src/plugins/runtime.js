// 插件宿主（Plugin Runtime）
// ─────────────────────────────────────────────────────────────────────────────
// 零依赖、纯 Node ESM。给 QQ Agent 加一层"热插拔"扩展面：
//   plugins/<id>/package.json  { name, version, description, main, qqAgentPlugin }
//   plugins/<id>/index.js      export default function (ctx) { return { name, setup(ctx){} , dispose(){} } }
//
// 可用钩子（全部可选，返回 true = 已处理，主流程跳过）：
//   onMessage({ chatKey, kind, id, senderId, senderName, role, isAtMe, text, raw, event })
//   onEvent(event)
//
// setup(ctx) 里可挂载：ctx.on('message', fn) / ctx.on('event', fn) / ctx.injectApi(register)
// ctx 暴露：config / memory / orchestrator / store / sender / onebot / 日志 / 存储目录。
//
// 设计取舍：所有插件调用一律 await + try/catch，插件抛错只记日志，
// 绝不让主流程（记录消息、唤醒会话）因为插件崩掉而中断。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 单个插件允许注册的钩子类型。 */
const HOOK_KINDS = ['message', 'event'];

/** 把任意值安全转成日志文本（插件可能抛非 Error）。 */
function errText(error) {
  if (error instanceof Error) return error.stack || error.message;
  try { return String(error); } catch { return '[无法序列化]'; }
}

function readJson(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 插件宿主。
 *
 * @param {object} opts
 * @param {string} opts.dir        插件根目录（默认 <ROOT>/plugins）
 * @param {object} opts.ctx        注入给每个插件的上下文（懒取值，函数形式优先）
 * @param {(msg:string, ...rest:any[])=>void} opts.log 日志函数
 */
export class PluginHost {
  constructor({ dir, ctx = {}, log = console.log } = {}) {
    this.dir = dir;
    this.baseCtx = ctx;
    this.log = log;
    /** @type {Map<string, {id:string, name:string, version:string, instance:object, hooks:Map<string, Function[]>, loadedAt:number, error:string}>} */
    this.plugins = new Map();
    /** 插件注册的 HTTP 路由：{ method, pattern(RegExp), handler(ctx, req, res, url, body) } */
    this.routes = [];
    /** 运行期统计：插件 id -> { hits, errors } */
    this.stats = new Map();
  }

  #stat(id) {
    if (!this.stats.has(id)) this.stats.set(id, { hits: 0, errors: 0 });
    return this.stats.get(id);
  }

  /**
   * 构建给单个插件的上下文。
   * 每次调用生成新对象（浅冻结），插件之间互不干扰。
   */
  #makeCtx(id, manifest) {
    const host = this;
    const { on, ...rest } = this.baseCtx;
    const ctx = {
      ...rest,
      id,
      manifest,
      log: (...args) => host.log(`[plugin:${id}]`, ...args),
      warn: (...args) => host.log(`[plugin:${id}][warn]`, ...args),
      /** 注册钩子。kind: 'message' | 'event' */
      on(kind, fn) {
        if (!HOOK_KINDS.includes(kind)) throw new Error(`未知钩子类型：${kind}（可用：${HOOK_KINDS.join(' / ')}）`);
        if (typeof fn !== 'function') throw new Error('钩子必须是一个函数');
        this.__hooks.push([kind, fn]);
        return () => { const i = this.__hooks.findIndex(([k, f]) => k === kind && f === fn); if (i >= 0) this.__hooks.splice(i, 1); };
      },
      /** 注册一个 HTTP 路由（挂在主服务的 /api/plugin/<id>/... 下）。 */
      injectApi(pattern, handler, { method = 'POST' } = {}) {
        if (typeof pattern === 'string') pattern = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (!(pattern instanceof RegExp)) throw new Error('injectApi 第一个参数需为字符串或正则');
        if (typeof handler !== 'function') throw new Error('injectApi 第二个参数需为函数');
        const entry = { id, method: String(method || 'POST').toUpperCase(), pattern, handler };
        host.routes.push(entry);
        return () => { const i = host.routes.indexOf(entry); if (i >= 0) host.routes.splice(i, 1); };
      },
      __hooks: []
    };
    // on hook 内部用到 __hooks，需要先于冻结前建好（上面已建）
    return ctx;
  }

  /** 扫描插件目录，返回候选清单（按 id 排序，稳定顺序）。 */
  discover() {
    const out = [];
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return out;   // 目录不存在 = 没有插件，正常情况
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const root = path.join(this.dir, ent.name);
      const manifest = readJson(path.join(root, 'package.json'));
      if (!manifest || manifest.qqAgentPlugin === false || manifest.disabled === true) continue;
      const main = String(manifest.main || 'index.js');
      const entryFile = path.resolve(root, main);
      // 越界保护：main 不许跳出插件目录
      if (!entryFile.startsWith(path.resolve(root) + path.sep)) continue;
      if (!fs.existsSync(entryFile)) continue;
      out.push({ id: String(manifest.name || ent.name), dirName: ent.name, root, entryFile, manifest });
    }
    return out;
  }

  /** 加载全部启用的插件。enableSet 为 null 时全部启用。 */
  async loadAll(enableSet = null) {
    const found = this.discover();
    for (const item of found) {
      if (enableSet && enableSet.size && !enableSet.has(item.id)) continue;
      await this.loadOne(item).catch(() => { /* loadOne 内部已记账 */ });
    }
    return this.status();
  }

  /** 加载单个插件（重复 id 时先卸载旧的）。 */
  async loadOne(item) {
    const { id } = item;
    if (this.plugins.has(id)) await this.unload(id);
    const ctx = this.#makeCtx(id, item.manifest);
    let instance = null;
    try {
      const mod = await import(`${pathToFileURL(item.entryFile).href}?t=${Date.now()}`);
      const factory = mod?.default ?? mod?.plugin ?? mod;
      if (typeof factory !== 'function' && typeof factory?.setup !== 'function') {
        throw new Error('插件必须默认导出一个函数（或带 setup() 的对象）');
      }
      instance = typeof factory === 'function' ? await factory(ctx) : factory;
      if (typeof instance?.setup === 'function') await instance.setup(ctx);
    } catch (error) {
      this.#stat(id).errors += 1;
      this.plugins.set(id, {
        id, name: String(item.manifest.name || item.dirName), version: String(item.manifest.version || '0.0.0'),
        instance: null, hooks: new Map(), loadedAt: Date.now(), dir: item.root, error: String(error?.message ?? error)
      });
      this.log(`[plugin] 加载失败 ${id}：${errText(error)}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
    const hooks = new Map(HOOK_KINDS.map((k) => [k, []]));
    for (const [kind, fn] of ctx.__hooks) hooks.get(kind).push(fn);
    this.plugins.set(id, {
      id,
      name: String(instance?.name || item.manifest.name || item.dirName),
      version: String(item.manifest.version || '0.0.0'),
      instance, hooks, loadedAt: Date.now(), dir: item.root, error: ''
    });
    this.log(`[plugin] 已加载 ${id}@${item.manifest.version || '0.0.0'}（message 钩子 ${hooks.get('message').length} 个）`);
    return { ok: true, id };
  }

  /** 卸载一个插件（调 dispose + 摘掉它注册的路由）。 */
  async unload(id) {
    const entry = this.plugins.get(id);
    if (!entry) return false;
    try { await entry.instance?.dispose?.(); } catch (error) { this.log(`[plugin] ${id} dispose 出错：${errText(error)}`); }
    for (let i = this.routes.length - 1; i >= 0; i -= 1) if (this.routes[i].id === id) this.routes.splice(i, 1);
    this.plugins.delete(id);
    return true;
  }

  /** 卸载全部（进程退出/重启插件子系统时用）。 */
  async unloadAll() {
    for (const id of [...this.plugins.keys()]) await this.unload(id);
  }

  /**
   * 分发一个钩子。任一插件返回 true（或 {handled:true}）即视为已处理并停止后续。
   * 永不抛错。
   * @returns {Promise<boolean>} 是否已被处理
   */
  async dispatch(kind, payload) {
    if (!HOOK_KINDS.includes(kind)) return false;
    for (const entry of this.plugins.values()) {
      const fns = entry.hooks.get(kind) || [];
      for (const fn of fns) {
        try {
          const r = await fn(payload);
          if (r === true || r?.handled === true) {
            this.#stat(entry.id).hits += 1;
            return true;
          }
        } catch (error) {
          this.#stat(entry.id).errors += 1;
          this.log(`[plugin] ${entry.id} 的 ${kind} 钩子抛错：${errText(error)}`);
        }
      }
    }
    return false;
  }

  /** 处理插件注册的 HTTP 路由。返回 true = 已应答。 */
  async handleHttp(method, pathname, req, res, url, body) {
    for (const route of this.routes) {
      if (route.method !== String(method).toUpperCase()) continue;
      const m = route.pattern.exec(pathname);
      if (!m) continue;
      try {
        await route.handler(this.baseCtx.httpCtx || {}, req, res, url, body, m);
      } catch (error) {
        this.#stat(route.id).errors += 1;
        this.log(`[plugin] ${route.id} 的路由出错：${errText(error)}`);
        try {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
        } catch { /* 响应已发出 */ }
      }
      return true;
    }
    return false;
  }

  /**
   * 插件目录里有没有 panel.html（自带设置面板）。
   * 有的话 UI 的「插件」区块会给一个入口按钮，把 /api/plugin/<id>/panel 内嵌进来；
   * 没有这个字段的话，面板 HTML 在磁盘上、路由也注册了，但界面上**没有任何入口**
   * —— 2026-09-16 的现象：切账号 / 插一脚 / 群活跃度…… 一堆面板全成了"隐形功能"。
   */
  #panelUrl(entry) {
    try {
      if (!entry?.dir) return null;
      if (!fs.existsSync(path.join(entry.dir, 'panel.html'))) return null;
      return `/api/plugin/${encodeURIComponent(entry.id)}/panel`;
    } catch { return null; }
  }

  /** 状态快照（给 UI / 日志用）。 */
  status() {
    return [...this.plugins.values()].map((p) => ({
      id: p.id,
      name: p.name,
      version: p.version,
      dir: p.dir,
      loadedAt: p.loadedAt,
      hooks: Object.fromEntries([...p.hooks].map(([k, v]) => [k, v.length])),
      panel: this.#panelUrl(p),
      error: p.error || '',
      hits: this.#stat(p.id).hits,
      errors: this.#stat(p.id).errors
    }));
  }
}
