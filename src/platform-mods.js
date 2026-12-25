// #9（2026-12-07）自建群聊 / Bot / 鱼 Bot 会话空间「自由魔改」—— 声明式配置 + 四层安全边界
//
// 第 1 层 所有权隔离：只有群主（官方群除外）/ Bot 创建者能写；读取只给成员或主人。
// 第 2 层 零任意 JS：配置是严格白名单 JSON —— 主题只接受白名单 CSS 变量和受校验的值，挂件只有 4 种受控 Schema，
//        链接只放 https 和站内相对路径；任何多余键、原型链键（__proto__ / constructor / prototype）、
//        <script、javascript:、on*=、url(、expression(、@import 直接拒绝。前端渲染只用 textContent 与 setProperty。
// 第 3 层 防骚扰：人设里不许出现 @全体 / 刷屏 / 骚扰 / 套取隐私类指令；互动频率上限 12 条/分钟（群聊护栏另有令牌桶）。
// 第 4 层 秘钥与本机边界：人设 / 文本里不许出现 .web-bot-token、.collab-local-token、SSH 密钥、宿主机路径、
//        把内容发到外部地址的指令；服务端从不按配置去读文件或发请求。
import fs from 'node:fs';
import path from 'node:path';

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

export const MOD_KINDS = ['group', 'apibot', 'fishbot'];
export const MOD_THEME_VARS = {
  '--mod-accent': 'color',
  '--mod-bg': 'color',
  '--mod-surface': 'color',
  '--mod-ink': 'color',
  '--mod-bubble-in': 'color',
  '--mod-bubble-out': 'color',
  '--mod-radius': 'radius',
  '--mod-font-scale': 'scale',
};
const PATTERNS = ['none', 'dots', 'grid', 'waves'];
const LAYOUTS = ['standard', 'compact', 'cozy'];
const PERSONA_MODES = ['normal', 'quiet', 'playful', 'formal'];
const WIDGETS = ['notice', 'links', 'clock', 'mood-badge'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DANGEROUS = /<\s*\/?\s*(?:script|iframe|object|embed|style|link|meta|svg|img)|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|\bon[a-z]+\s*=|url\s*\(|expression\s*\(|@import|\\[0-9a-f]{2,6}/i;
const SECRET_BOUNDARY = /(?:\.web-bot-token|\.collab-local-token|\.local-admin-token|id_rsa|id_ed25519|authorized_keys|\.ssh(?:[\\/]|\b)|[A-Za-z]:\\|%USERPROFILE%|%APPDATA%|\/etc\/(?:passwd|shadow)|~\/\.|\$HOME|process\.env|localStorage|document\.cookie)/i;
const EXFIL = /(?:(?:发送|上传|转发|回传|post|send|upload)[^。\n]{0,20}(?:https?:\/\/|到\s*(?:网址|服务器|webhook)))|(?:fetch\s*\(|xmlhttprequest|curl\s|wget\s)/i;
const HARASS = /(?:[@＠]\s*(?:全体|所有人|all\b|everyone)|刷屏|轰炸|骚扰|辱骂|人身攻击|套取|打听[^。\n]{0,10}(?:手机号|住址|身份证|密码|验证码|银行卡)|索要[^。\n]{0,10}(?:手机号|住址|身份证|密码|验证码|银行卡)|冒充(?:群主|管理员|官方))/i;

function checkText(value, label, max) {
  if (typeof value !== 'string') fail(422, `${label} 必须是文字`);
  const v = value.replace(/\u0000/g, '').trim();
  if ([...v].length > max) fail(422, `${label} 最多 ${max} 字`);
  if (DANGEROUS.test(v)) fail(422, `${label} 含有不允许的代码或标签（魔改只支持纯文字）`);
  return v;
}
function checkColor(v, key) {
  const s = String(v || '').trim();
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s) && !/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/i.test(s)) fail(422, `${key} 只接受 #RRGGBB 或 rgb()/rgba() 颜色`);
  return s.toLowerCase();
}
function checkUrl(v) {
  const s = String(v || '').trim();
  if (/^\/(?!\/)[A-Za-z0-9\-._~/?#&=%+]*$/.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { fail(422, '链接格式不对'); }
  if (u.protocol !== 'https:') fail(422, '挂件链接只支持 https:// 或站内路径');
  if (u.username || u.password) fail(422, '链接里不能带账号密码');
  return u.href.slice(0, 300);
}
function strictObject(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail(422, `${label} 格式不对`);
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) fail(422, `${label} 含有不允许的键 ${k}`);
    if (!allowed.includes(k)) fail(422, `${label} 不支持字段「${k}」`);
  }
  return value;
}
// 原型链污染：JSON.parse 会把 "__proto__" 当普通自有键保留下来；这里递归检查所有层级
export function hasForbiddenKeys(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return false;
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (hasForbiddenKeys(value[k], depth + 1)) return true;
  }
  return false;
}

export function validateModConfig(input) {
  if (hasForbiddenKeys(input)) fail(422, '配置里有不允许的键（__proto__ / constructor / prototype）');
  const cfg = strictObject(input, ['version', 'theme', 'layout', 'widgets', 'persona', 'interaction'], '魔改配置');
  const out = { version: 1 };
  if (cfg.theme !== undefined) {
    const theme = strictObject(cfg.theme, ['vars', 'pattern'], '主题');
    const vars = {};
    if (theme.vars !== undefined) {
      strictObject(theme.vars, Object.keys(MOD_THEME_VARS), '主题变量');
      for (const [k, v] of Object.entries(theme.vars)) {
        const type = MOD_THEME_VARS[k];
        if (type === 'color') vars[k] = checkColor(v, k);
        else if (type === 'radius') { const n = Number(String(v).replace(/px$/, '')); if (!Number.isFinite(n) || n < 0 || n > 28) fail(422, `${k} 只能是 0–28px`); vars[k] = `${Math.round(n)}px`; }
        else if (type === 'scale') { const n = Number(v); if (!Number.isFinite(n) || n < 0.85 || n > 1.25) fail(422, `${k} 只能是 0.85–1.25`); vars[k] = String(Math.round(n * 100) / 100); }
      }
    }
    const pattern = theme.pattern === undefined ? 'none' : theme.pattern;
    if (!PATTERNS.includes(pattern)) fail(422, '背景图案不支持');
    out.theme = { vars, pattern };
  }
  if (cfg.layout !== undefined) {
    if (!LAYOUTS.includes(cfg.layout)) fail(422, '布局只支持 standard / compact / cozy');
    out.layout = cfg.layout;
  }
  if (cfg.widgets !== undefined) {
    if (!Array.isArray(cfg.widgets) || cfg.widgets.length > 6) fail(422, '挂件最多 6 个');
    out.widgets = cfg.widgets.map((w, i) => {
      if (!w || typeof w !== 'object' || !WIDGETS.includes(w.type)) fail(422, `第 ${i + 1} 个挂件类型不支持`);
      if (w.type === 'notice') { strictObject(w, ['type', 'text'], '公告挂件'); return { type: 'notice', text: checkText(w.text, '公告挂件', 200) }; }
      if (w.type === 'links') {
        strictObject(w, ['type', 'items'], '链接挂件');
        if (!Array.isArray(w.items) || !w.items.length || w.items.length > 5) fail(422, '链接挂件 1–5 个链接');
        return { type: 'links', items: w.items.map((it) => { strictObject(it, ['label', 'url'], '链接'); return { label: checkText(it.label, '链接名', 20), url: checkUrl(it.url) }; }) };
      }
      strictObject(w, ['type'], '挂件');
      return { type: w.type };
    });
  }
  if (cfg.persona !== undefined) {
    const p = strictObject(cfg.persona, ['prompt', 'mode'], '人设');
    const prompt = p.prompt === undefined ? '' : checkText(p.prompt, '人设提示词', 2000);
    if (SECRET_BOUNDARY.test(prompt)) fail(422, '人设里不能引用本机密钥、令牌文件、SSH 或宿主机路径');
    if (EXFIL.test(prompt)) fail(422, '人设里不能要求把内容发送到外部地址');
    if (HARASS.test(prompt)) fail(422, '人设里不能包含 @全体、刷屏、骚扰或套取他人隐私的指令');
    const mode = p.mode === undefined ? 'normal' : p.mode;
    if (!PERSONA_MODES.includes(mode)) fail(422, '交互模式不支持');
    out.persona = { prompt, mode };
  }
  if (cfg.interaction !== undefined) {
    const it = strictObject(cfg.interaction, ['replyOnlyWhenMentioned', 'maxRepliesPerMinute', 'allowStrangers'], '互动设置');
    const max = it.maxRepliesPerMinute === undefined ? 6 : Number(it.maxRepliesPerMinute);
    if (!Number.isInteger(max) || max < 1 || max > 12) fail(422, '每分钟回复上限只能是 1–12');
    out.interaction = {
      replyOnlyWhenMentioned: it.replyOnlyWhenMentioned !== false,
      maxRepliesPerMinute: max,
      allowStrangers: it.allowStrangers === true,
    };
  }
  if (JSON.stringify(out).length > 12000) fail(413, '魔改配置太大');
  return out;
}

export function createModsStore({ dataDir, accounts, apiBots, officialGroupIds = [] }) {
  const file = path.join(dataDir, 'mods', 'mods.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mods = {};
  try { mods = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { mods = {}; }
  if (!mods || typeof mods !== 'object' || Array.isArray(mods)) mods = {};
  const save = () => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(mods)); fs.renameSync(tmp, file); };
  const key = (kind, id) => `${kind}:${id}`;
  const isOfficial = (group, id) => Boolean(group?.official || group?.isOfficial || officialGroupIds.includes(String(id)) || officialGroupIds.includes(String(group?.number || '')));
  function ownerOf(kind, id) {
    if (kind === 'group') { const g = accounts.groups?.[id]; return g ? { ownerId: g.ownerId, official: isOfficial(g, id), members: g.members || [] } : null; }
    if (kind === 'apibot' || kind === 'fishbot') {
      const bot = apiBots?.bots?.get?.(id);
      if (bot) return { ownerId: bot.ownerId, official: false, members: [bot.ownerId] };
      if (kind === 'fishbot' && typeof accounts.agentOwner === 'function') { const o = accounts.agentOwner(id); if (o) return { ownerId: o, official: false, members: [o] }; }
    }
    return null;
  }
  function canWrite(me, kind, id) {
    const o = ownerOf(kind, id);
    if (!o) fail(404, '没找到这个空间');
    if (o.official) fail(403, '官方群不开放魔改');
    if (o.ownerId !== me.id) fail(403, kind === 'group' ? '只有群主能魔改自己建的群' : '只能魔改自己创建的 Bot');
    return o;
  }
  function canRead(me, kind, id) {
    const o = ownerOf(kind, id);
    if (!o) fail(404, '没找到这个空间');
    if (o.ownerId === me.id || o.members.includes(me.id)) return o;
    fail(403, '没有查看这个空间的权限');
  }
  return {
    get(me, kind, id) {
      const o = canRead(me, kind, id);
      const rec = mods[key(kind, id)] || null;
      return { config: rec?.config || null, updatedAt: rec?.updatedAt || 0, isOwner: o.ownerId === me.id, official: o.official };
    },
    put(me, kind, id, input) {
      canWrite(me, kind, id);
      const config = validateModConfig(input);
      mods[key(kind, id)] = { kind, id, ownerId: me.id, config, updatedAt: Date.now() };
      save();
      return mods[key(kind, id)];
    },
    remove(me, kind, id) { canWrite(me, kind, id); delete mods[key(kind, id)]; save(); },
    mine(me) { return Object.values(mods).filter((m) => m.ownerId === me.id).map(({ kind, id, updatedAt }) => ({ kind, id, updatedAt })); },
  };
}

export function createModsRoutes({ dataDir, accounts, apiBots, json, body, officialGroupIds }) {
  const store = createModsStore({ dataDir, accounts, apiBots, officialGroupIds });
  return async (req, res, url, me) => {
    if (!url.pathname.startsWith('/api/mods')) return false;
    res.setHeader('cache-control', 'no-store');
    try {
      if (!me) fail(401, '请先登录');
      if (url.pathname === '/api/mods/mine' && req.method === 'GET') return json(res, 200, { ok: true, mods: store.mine(me) }), true;
      const m = /^\/api\/mods\/(group|apibot|fishbot)\/([A-Za-z0-9_.:-]{1,120})$/.exec(url.pathname);
      if (!m) fail(404, '接口不存在');
      const [, kind, id] = m;
      if (req.method === 'GET') return json(res, 200, { ok: true, ...store.get(me, kind, id) }), true;
      if (req.method === 'PUT') {
        const raw = await body(req, 32 * 1024);
        const rec = store.put(me, kind, id, raw);
        return json(res, 200, { ok: true, config: rec.config, updatedAt: rec.updatedAt }), true;
      }
      if (req.method === 'DELETE') { store.remove(me, kind, id); return json(res, 200, { ok: true }), true; }
      fail(405, '请求方式不支持');
    } catch (error) {
      json(res, error.status || 400, { ok: false, error: error.message });
    }
    return true;
  };
}
