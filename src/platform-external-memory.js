// #4（2026-12-07）外部 Agent 全量会话记忆接入：DeepSeek Harness / Claude Code / Codex / 通用 JSONL·JSON·Markdown·SQLite。
//
// 边界（与 #9 第 4 层一致）：
//   - 服务端**不读任何本机路径**：文件由浏览器里用户亲手选的文件 / 文件夹读出来再上传（webkitdirectory），
//     这里只解析上传内容；SQLite 写到系统临时目录的随机文件里只读打开，用完即删。
//   - 预览不落盘；导入写进目标 API Bot 的记忆库（apiBots.addMemory），每条打上来源标签与批次号；
//     批次账本记在 dataDir/external-memory/batches.json，按批次一键撤销（apiBots.removeMemory）。
//   - 默认脱敏：邮箱、手机号、身份证号、各类密钥 / 令牌、私钥块、用户目录路径。
//   - 只能挂到自己名下的 API Bot（apiBots.get(ownerId, botId)）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXTERNAL_SOURCES = {
  'deepseek-harness': { label: 'DeepSeek Harness', tag: '外部接入 · DeepSeek Harness' },
  'claude-code': { label: 'Claude Code', tag: '外部接入 · Claude Code' },
  codex: { label: 'Codex', tag: '外部接入 · Codex' },
  generic: { label: '通用会话', tag: '外部接入 · 通用会话' },
};
const MAX_FILES = 400;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const TURN_TEXT = { user: 300, assistant: 480 };

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

// ---------------- 脱敏 ----------------
const REDACTORS = [
  ['privateKey', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[已脱敏:私钥]'],
  ['apiKey', /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '[已脱敏:密钥]'],
  ['bearer', /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '$1 [已脱敏:令牌]'],
  ['secretFile', /[^\s"'`]*(?:\.web-bot-token|\.collab-local-token|\.local-admin-token|id_rsa|id_ed25519|\.ssh[\\/][^\s"'`]*)/gi, '[已脱敏:凭据文件]'],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[已脱敏:邮箱]'],
  ['idCard', /(?<!\d)\d{17}[\dXx](?!\d)/g, '[已脱敏:证件号]'],
  ['phone', /(?<![\d+])(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[已脱敏:手机号]'],
  ['userPath', /\b([A-Za-z]:\\(?:Users|Documents and Settings)\\)[^\\/\s"'`]+/g, '$1<用户>'],
  ['homePath', /(\/(?:home|Users)\/)[^/\s"'`]+/g, '$1<用户>'],
  ['longToken', /\b[A-Fa-f0-9]{40,}\b/g, '[已脱敏:长令牌]'],
];
export function redactText(text, counter = null) {
  let out = String(text || '');
  for (const [key, re, rep] of REDACTORS) {
    out = out.replace(re, (...args) => {
      if (counter) counter[key] = (counter[key] || 0) + 1;
      return typeof rep === 'string' ? rep.replace('$1', args[1] || '') : rep;
    });
  }
  return out;
}

// ---------------- 解析 ----------------
function partText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.type === 'text' || p?.type === 'input_text' || p?.type === 'output_text' ? String(p.text || '') : '')).filter(Boolean).join('\n');
  if (content && typeof content === 'object') return partText(content.text ?? content.parts ?? content.content ?? '');
  return '';
}
function roleOf(raw) {
  const r = String(raw || '').toLowerCase();
  if (['user', 'human', 'me', 'prompt', 'input', 'user_message'].includes(r)) return 'user';
  if (['assistant', 'ai', 'bot', 'model', 'agent_message', 'response', 'output'].includes(r)) return 'assistant';
  return '';
}
// 一条 JSON 事件 → { role, text, at, session } 或 null（工具调用 / 思考 / 状态一律跳过）
export function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  const at = Number(ev.at || ev.ts || ev.time) || Date.parse(ev.timestamp || ev.created_at || ev.createdAt || '') || 0;
  const session = String(ev.sessionId || ev.session_id || ev.session || ev.conversation_id || '').slice(0, 80);
  const type = String(ev.type || '').toLowerCase();
  if (['thinking', 'reasoning', 'tool_call', 'tool_result', 'tool_use', 'function_call', 'function_call_output', 'status', 'session', 'system', 'summary'].includes(type)) return null;
  // DeepSeek Harness（dsh-jsonl）：{type:'text', text} 是助手输出；{type:'user'|'prompt'|'input', text} 是用户输入
  if (type === 'text' && typeof ev.text === 'string' && !ev.part) return { role: 'assistant', text: ev.text, at, session };
  if (['user', 'prompt', 'input', 'user_message'].includes(type) && (typeof ev.text === 'string' || ev.message || ev.content)) {
    return { role: 'user', text: partText(ev.text ?? ev.message?.content ?? ev.content), at, session };
  }
  // Claude Code：{type:'user'|'assistant', message:{role, content}}
  if (ev.message && typeof ev.message === 'object') {
    const role = roleOf(ev.message.role || type);
    if (role) return { role, text: partText(ev.message.content), at, session };
  }
  // Codex：{type:'response_item', payload:{type:'message', role, content}}
  if (ev.payload && typeof ev.payload === 'object' && String(ev.payload.type || '') === 'message') {
    const role = roleOf(ev.payload.role);
    if (role) return { role, text: partText(ev.payload.content), at, session };
  }
  const role = roleOf(ev.role || ev.author?.role || ev.sender || ev.from || type);
  if (role) return { role, text: partText(ev.content ?? ev.text ?? ev.message ?? ''), at, session };
  return null;
}
function sessionsFromJsonValue(value, fallbackId) {
  const out = [];
  const push = (id, events) => { const msgs = events.map(normalizeEvent).filter((m) => m && m.text && m.text.trim()); if (msgs.length) out.push({ id, messages: msgs }); };
  if (Array.isArray(value)) {
    if (value.length && value.every((x) => x && typeof x === 'object' && (Array.isArray(x.messages) || x.mapping))) value.forEach((c, i) => out.push(...sessionsFromJsonValue(c, `${fallbackId}#${i + 1}`)));
    else push(fallbackId, value);
  } else if (value && typeof value === 'object') {
    if (Array.isArray(value.conversations)) value.conversations.forEach((c, i) => out.push(...sessionsFromJsonValue(c, `${fallbackId}#${i + 1}`)));
    else if (value.mapping && typeof value.mapping === 'object') {
      // ChatGPT 导出：mapping 节点按 create_time 排
      const nodes = Object.values(value.mapping).map((n) => n?.message).filter(Boolean).sort((a, b) => (a.create_time || 0) - (b.create_time || 0));
      push(String(value.id || value.title || fallbackId), nodes.map((m) => ({ role: m.author?.role, content: m.content?.parts ?? m.content, at: (m.create_time || 0) * 1000 })));
    } else if (Array.isArray(value.messages)) push(String(value.id || value.sessionId || value.title || fallbackId), value.messages);
    else if (Array.isArray(value.events)) push(String(value.id || value.sessionId || fallbackId), value.events);
  }
  return out;
}
export function parseJsonl(text, fileId) {
  const bySession = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s[0] !== '{') continue;
    let ev;
    try { ev = JSON.parse(s); } catch { continue; }
    const m = normalizeEvent(ev);
    if (!m || !m.text.trim()) continue;
    const sid = m.session || fileId;
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(m);
  }
  return [...bySession].map(([id, messages]) => ({ id, messages }));
}
export function parseMarkdown(text, fileId) {
  const messages = [];
  let role = '', buf = [];
  const flush = () => { const t = buf.join('\n').trim(); if (role && t) messages.push({ role, text: t, at: 0 }); buf = []; };
  for (const line of String(text).split(/\r?\n/)) {
    const h = /^(?:#{1,4}\s*|\*\*|>\s*)?(用户|我|User|Human|You|助手|Assistant|AI|Claude|DeepSeek|Codex|Bot)\s*[:：]?\s*(?:\*\*)?\s*[:：]?\s*(.*)$/i.exec(line);
    if (h && (line.startsWith('#') || line.startsWith('**') || /^[^\s]{1,12}[:：]/.test(line))) {
      flush();
      role = /^(用户|我|User|Human|You)$/i.test(h[1]) ? 'user' : 'assistant';
      if (h[2]) buf.push(h[2]);
    } else buf.push(line);
  }
  flush();
  if (!messages.length) {
    // 没有角色标记：按段落当作一份笔记，全部记为用户侧资料
    const paras = String(text).split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length >= 8);
    for (const p of paras.slice(0, 400)) messages.push({ role: 'user', text: p, at: 0 });
  }
  return messages.length ? [{ id: fileId, messages }] : [];
}
async function parseSqlite(bytes, fileId) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return { sessions: [], warning: '当前运行环境不支持读取 SQLite，请先在 DeepSeek Harness 里导出 JSONL / Markdown 再导入' }; }
  const tmp = path.join(os.tmpdir(), `acx-${crypto.randomUUID()}.sqlite`);
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  let db;
  try {
    db = new DatabaseSync(tmp, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name));
    const sessions = new Map();
    for (const t of tables) {
      if (!/^[A-Za-z0-9_]+$/.test(t)) continue;
      const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => String(c.name));
      const roleCol = cols.find((c) => /^(role|sender|author|speaker)$/i.test(c));
      const textCol = cols.find((c) => /^(content|text|message|body)$/i.test(c));
      if (!roleCol || !textCol) continue;
      const sesCol = cols.find((c) => /^(session_?id|conversation_?id|thread_?id|chat_?id)$/i.test(c));
      const atCol = cols.find((c) => /^(created_?at|timestamp|ts|time)$/i.test(c));
      const rows = db.prepare(`SELECT "${roleCol}" AS r, "${textCol}" AS x${sesCol ? `, "${sesCol}" AS s` : ''}${atCol ? `, "${atCol}" AS a` : ''} FROM "${t}" LIMIT 20000`).all();
      for (const row of rows) {
        let content = row.x;
        if (typeof content === 'string' && /^\s*[[{]/.test(content)) { try { content = JSON.parse(content); } catch { /* 原文 */ } }
        const role = roleOf(row.r);
        const text = partText(content);
        if (!role || !text.trim()) continue;
        const sid = `${fileId}:${row.s ?? t}`;
        if (!sessions.has(sid)) sessions.set(sid, []);
        sessions.get(sid).push({ role, text, at: Number(row.a) || Date.parse(row.a || '') || 0 });
      }
    }
    return { sessions: [...sessions].map(([id, messages]) => ({ id, messages })) };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { force: true });
  }
}
function safeName(name) { return String(name || 'file').replace(/[\\/]+/g, '/').split('/').filter((p) => p && p !== '..').slice(-3).join('/').slice(0, 160) || 'file'; }

export async function parseUploads(files) {
  if (!Array.isArray(files) || !files.length) fail(400, '请先选择会话文件或文件夹');
  if (files.length > MAX_FILES) fail(413, `一次最多 ${MAX_FILES} 个文件，请分批导入`);
  let total = 0;
  const sessions = [];
  const formats = {};
  const warnings = [];
  for (const f of files) {
    const name = safeName(f?.name);
    const raw = String(f?.content || '');
    const bytes = f?.encoding === 'base64' ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) fail(413, '文件总大小超过 24 MB，请分批导入');
    const lower = name.toLowerCase();
    let got = [];
    let fmt = 'skip';
    if (/\.(sqlite3?|db)$/.test(lower) || bytes.subarray(0, 15).toString('latin1') === 'SQLite format 3') {
      fmt = 'sqlite';
      const r = await parseSqlite(bytes, name);
      got = r.sessions;
      if (r.warning) warnings.push(r.warning);
    } else {
      const text = bytes.toString('utf8');
      if (/\.jsonl$/.test(lower) || (/^\s*\{/.test(text) && /\}\s*\r?\n\s*\{/.test(text.slice(0, 20000)))) { fmt = 'jsonl'; got = parseJsonl(text, name); }
      else if (/\.json$/.test(lower) || /^\s*[[{]/.test(text)) {
        fmt = 'json';
        try { got = sessionsFromJsonValue(JSON.parse(text), name); } catch { warnings.push(`${name}：JSON 解析失败，已跳过`); }
      } else if (/\.(md|markdown|txt)$/.test(lower)) { fmt = 'markdown'; got = parseMarkdown(text, name); }
    }
    formats[fmt] = (formats[fmt] || 0) + 1;
    for (const s of got) sessions.push({ ...s, file: name });
  }
  return { sessions, formats, warnings };
}

// 会话 → 记忆条目：每轮「用户 → 助手」压成一条要点（不调模型，纯截断拼接）
export function sessionsToEntries(sessions, { source = 'generic', redact = true, dedupe = true, existingTexts = [], maxEntries = MAX_ENTRIES } = {}) {
  const meta = EXTERNAL_SOURCES[source] || EXTERNAL_SOURCES.generic;
  const redactions = {};
  const seen = new Set(dedupe ? existingTexts.map((t) => fingerprint(t)) : []);
  let duplicates = 0, messages = 0;
  const entries = [];
  const clip = (t, n) => { const s = String(t).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
  for (const s of sessions) {
    messages += s.messages.length;
    let pendingUser = null;
    let lastAt = 0;
    const emit = (u, a) => {
      if (!u && !a) return;
      const at = (u && u.at) || (a && a.at) || lastAt;
      if (at) lastAt = at;
      const day = at ? new Date(at).toISOString().slice(0, 10) : '';
      let text = `[${meta.label}${day ? ` · ${day}` : ''}] ${u ? `我：${clip(u.text, TURN_TEXT.user)}` : ''}${u && a ? '；' : ''}${a ? `助手：${clip(a.text, TURN_TEXT.assistant)}` : ''}`;
      if (redact) text = redactText(text, redactions);
      const fp = fingerprint(text);
      if (dedupe && seen.has(fp)) { duplicates += 1; return; }
      seen.add(fp);
      if (entries.length < maxEntries) entries.push({ text, at, session: s.id });
    };
    for (const m of s.messages) {
      if (m.role === 'user') { if (pendingUser) emit(pendingUser, null); pendingUser = m; }
      else { emit(pendingUser, m); pendingUser = null; }
    }
    if (pendingUser) emit(pendingUser, null);
  }
  return { entries, duplicates, messages, redactions, truncated: Math.max(0, entries.length >= maxEntries ? 1 : 0), tag: meta.tag, label: meta.label };
}
function fingerprint(text) {
  return crypto.createHash('sha1').update(String(text).replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, '').toLowerCase()).digest('hex');
}

// ---------------- 批次账本 ----------------
export class ExternalMemoryBatches {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'external-memory');
    this.file = path.join(this.dir, 'batches.json');
    fs.mkdirSync(this.dir, { recursive: true });
    try { this.batches = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.batches = []; }
    if (!Array.isArray(this.batches)) this.batches = [];
  }
  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.batches));
    fs.renameSync(tmp, this.file);
  }
  list(ownerId, botId = '') {
    return this.batches.filter((b) => b.ownerId === ownerId && (!botId || b.botId === botId)).sort((a, b) => b.createdAt - a.createdAt).map(({ entryIds, ...rest }) => ({ ...rest, count: entryIds.length }));
  }
  add(batch) { this.batches.push(batch); this.save(); return batch; }
  get(ownerId, id) { return this.batches.find((b) => b.id === id && b.ownerId === ownerId) || null; }
}

export function createExternalMemoryRoutes({ dataDir, apiBots, json, body }) {
  const ledger = new ExternalMemoryBatches(dataDir);
  const ownedBot = (me, botId) => {
    const id = String(botId || '').trim();
    if (!id || !apiBots.get(me.id, id)) fail(404, '只能挂到你自己的 AI Bot 上');
    return id;
  };
  async function prepare(me, input) {
    const source = EXTERNAL_SOURCES[input?.source] ? input.source : 'generic';
    const botId = ownedBot(me, input?.botId);
    const opts = input?.options && typeof input.options === 'object' ? input.options : {};
    const parsed = await parseUploads(input?.files);
    const existing = opts.dedupe === false ? [] : (apiBots.memory(me.id, botId) || []).map((e) => e.text);
    const result = sessionsToEntries(parsed.sessions, { source, redact: opts.redact !== false, dedupe: opts.dedupe !== false, existingTexts: existing });
    return { source, botId, parsed, result };
  }
  return async (req, res, url, me) => {
    if (!url.pathname.startsWith('/api/external-memory/')) return false;
    res.setHeader('cache-control', 'no-store');
    try {
      if (!me) fail(401, '请先登录');
      const route = url.pathname;
      if (route === '/api/external-memory/preview' && req.method === 'POST') {
        const { source, parsed, result } = await prepare(me, await body(req, 34 * 1024 * 1024));
        return json(res, 200, { ok: true, preview: {
          source, label: result.label, tag: result.tag,
          files: Object.values(parsed.formats).reduce((a, b) => a + b, 0), formats: parsed.formats, warnings: parsed.warnings.slice(0, 10),
          sessions: parsed.sessions.length, messages: result.messages, entries: result.entries.length,
          duplicates: result.duplicates, redactions: result.redactions,
          samples: result.entries.slice(0, 6).map((e) => e.text.slice(0, 240)),
        } }), true;
      }
      if (route === '/api/external-memory/import' && req.method === 'POST') {
        const input = await body(req, 34 * 1024 * 1024);
        const { source, botId, parsed, result } = await prepare(me, input);
        if (!result.entries.length) fail(422, '没有可导入的新条目（可能都重复了）');
        const batchId = `xb_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
        const label = String(input?.label || '').trim().slice(0, 40) || result.label;
        const entryIds = [];
        try {
          for (const e of result.entries) {
            const item = apiBots.addMemory(me.id, botId, { text: e.text, tags: [result.tag], source: 'manual', provenance: `external:${source}`.slice(0, 40) });
            if (item?.id) entryIds.push(item.id);
          }
        } catch (error) {
          // 写到一半失败：已写入的这部分立刻回滚，不留半个批次
          for (const id of entryIds) { try { apiBots.removeMemory(me.id, botId, id); } catch { /* ignore */ } }
          throw error;
        }
        const batch = ledger.add({ id: batchId, ownerId: me.id, botId, source, label, tag: result.tag, sessions: parsed.sessions.length, entryIds, createdAt: Date.now(), revertedAt: 0 });
        return json(res, 201, { ok: true, batch: { ...batch, entryIds: undefined, count: entryIds.length }, duplicates: result.duplicates, redactions: result.redactions }), true;
      }
      if (route === '/api/external-memory/batches' && req.method === 'GET') {
        return json(res, 200, { ok: true, batches: ledger.list(me.id, String(url.searchParams.get('botId') || '')) }), true;
      }
      const m = /^\/api\/external-memory\/batches\/(xb_[a-f0-9]{12})\/revert$/.exec(route);
      if (m && req.method === 'POST') {
        const batch = ledger.get(me.id, m[1]);
        if (!batch) fail(404, '批次不存在');
        if (batch.revertedAt) return json(res, 200, { ok: true, removed: 0, alreadyReverted: true }), true;
        let removed = 0;
        const alive = new Set((apiBots.memory(me.id, batch.botId) || []).map((e) => e.id));
        for (const id of batch.entryIds) {
          if (!alive.has(id)) continue;
          apiBots.removeMemory(me.id, batch.botId, id);
          removed += 1;
        }
        batch.revertedAt = Date.now();
        ledger.save();
        return json(res, 200, { ok: true, removed }), true;
      }
      fail(404, '接口不存在');
    } catch (error) {
      const status = error.status || (error instanceof SyntaxError || error.message === '请求体过大' ? 400 : 500);
      json(res, status, { ok: false, error: status === 500 ? `外部记忆接入失败：${error.message}` : error.message });
    }
    return true;
  };
}
