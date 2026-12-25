// chat-api-override —— 会话级 API 覆盖注册表（api-switch 插件的落盘格式 + 读取口）
// ─────────────────────────────────────────────────────────────────────────────
// 为什么单独一个模块：
//   1) 写方是插件（plugins/api-switch，走 ctx.config.dataDir）；
//   2) 读方是 orchestrator（每轮开跑前查一次「这个会话要不要换个 API」）。
//   两边必须认同一个文件格式，所以格式只写在这一处，谁都不许自己拼 JSON。
//
// 文件：<DATA_DIR>/api-switch.json
//   {
//     "version": 1,
//     "updatedAt": 1690000000000,
//     "chats": {
//       "group:1074809763": {
//         "preset": "local4b",
//         "label": "省token（本机 4B）",
//         "provider": "custom_mu0x8szbk3a6",
//         "model": "qwen3.5-4b-agentic-coder-v4",
//         "baseUrl": "http://localhost:1234/v1",
//         "apiKey": "",
//         "tuning": { "maxRounds": 6, "timeoutMs": 90000, "localReplyTrial": { "enabled": true } },
//         "at": 1690000000000,
//         "by": "3292181367",
//         "expiresAt": 0            // 0 = 不过期；>0 = 到点自动失效（读取侧直接忽略）
//       }
//     }
//   }
//
// 设计取舍：
//   · **只读侧判过期**（读到过期条目 = 当作没配置）。这样即使没人去删文件，
//     机器人也绝不会一直挂在过期模式上；清理是插件那边的顺手活，不是正确性前提。
//   · mtime+size 缓存：每轮 agent 都要查一次，不能每轮都读盘。
//   · 任何异常都返回「没有覆盖」—— 注册表坏了顶多是不生效，绝不拖垮正常回复。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const OVERRIDE_FILE_NAME = 'api-switch.json';
export const OVERRIDE_VERSION = 1;

/** 覆盖文件的绝对路径（用函数而不是常量：DATA_DIR 是导入期确定的，但测试会换目录）。 */
export function overrideFilePath() {
  return path.join(DATA_DIR, OVERRIDE_FILE_NAME);
}

/** mtime + size 缓存：同一进程内每轮查一次也不会反复读盘。 */
let cache = { key: '', data: null };

export function invalidateOverrideCache() {
  cache = { key: '', data: null };
}

function emptyState() {
  return { version: OVERRIDE_VERSION, updatedAt: 0, chats: {} };
}

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/** 读整份注册表（永远返回可写对象；读不到就是空表）。 */
export function readOverrides() {
  const file = overrideFilePath();
  const key = statKey(file);
  if (!key) { cache = { key: '', data: null }; return emptyState(); }
  if (cache.data && cache.key === key) return structuredClone(cache.data);
  let parsed = null;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    parsed = JSON.parse(text);
  } catch {
    return emptyState();
  }
  const data = {
    version: Number(parsed?.version) || OVERRIDE_VERSION,
    updatedAt: Number(parsed?.updatedAt) || 0,
    chats: (parsed && typeof parsed.chats === 'object' && parsed.chats) ? parsed.chats : {}
  };
  cache = { key, data };
  return structuredClone(data);
}

/** 原子写整份注册表。 */
export function writeOverrides(state) {
  const file = overrideFilePath();
  const next = {
    version: OVERRIDE_VERSION,
    updatedAt: Date.now(),
    chats: (state && typeof state.chats === 'object' && state.chats) ? state.chats : {}
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  invalidateOverrideCache();
  return next;
}

/** 写一个会话的覆盖（chatKey 形如 group:123 / private:456）。 */
export function setChatOverride(chatKey, entry) {
  const st = readOverrides();
  st.chats[String(chatKey)] = { ...(entry || {}), at: Number(entry?.at) || Date.now() };
  return writeOverrides(st);
}

/** 摘掉一个会话的覆盖。返回是否真的删掉了。 */
export function clearChatOverride(chatKey) {
  const st = readOverrides();
  const k = String(chatKey);
  if (!Object.prototype.hasOwnProperty.call(st.chats, k)) return false;
  delete st.chats[k];
  writeOverrides(st);
  return true;
}

function expired(entry, now) {
  const exp = Number(entry?.expiresAt) || 0;
  return exp > 0 && now >= exp;
}

/** 列出所有会话覆盖（含是否过期），给状态接口/面板用。 */
export function listOverrides(now = Date.now()) {
  const st = readOverrides();
  return Object.entries(st.chats).map(([chatKey, entry]) => ({
    chatKey,
    preset: String(entry?.preset || ''),
    label: String(entry?.label || ''),
    provider: String(entry?.provider || ''),
    model: String(entry?.model || ''),
    baseUrl: String(entry?.baseUrl || ''),
    at: Number(entry?.at) || 0,
    by: String(entry?.by || ''),
    expiresAt: Number(entry?.expiresAt) || 0,
    expired: expired(entry, now)
  }));
}

/** 清掉所有过期条目，返回清理条数（插件侧顺手调用，不是正确性前提）。 */
export function pruneExpired(now = Date.now()) {
  const st = readOverrides();
  let n = 0;
  for (const [k, v] of Object.entries(st.chats)) {
    if (expired(v, now)) { delete st.chats[k]; n += 1; }
  }
  if (n) writeOverrides(st);
  return n;
}

/**
 * orchestrator 每轮开跑前调它。
 * 返回**可直接合并进 cfg.api 的字段**（模型/端点/密钥 + 该模型的调参），
 * 没有覆盖或已过期 → null。
 */
export function resolveChatApiOverride(chatKey, now = Date.now()) {
  const key = String(chatKey || '');
  if (!key) return null;
  const st = readOverrides();
  const entry = st.chats[key];
  if (!entry || typeof entry !== 'object') return null;
  if (expired(entry, now)) return null;

  const out = {};
  for (const f of ['provider', 'model', 'baseUrl', 'apiKey']) {
    if (entry[f] !== undefined && entry[f] !== null) out[f] = String(entry[f]);
  }
  // 调参按字段平铺（maxRounds / timeoutMs / temperature / maxTokens / localReplyTrial …）
  if (entry.tuning && typeof entry.tuning === 'object') Object.assign(out, entry.tuning);
  out.__preset = String(entry.preset || '');
  out.__expiresAt = Number(entry.expiresAt) || 0;
  return out;
}

/** 只取"该下发给 LLM 客户端的"那几个字段（orchestrator 的 overrides 用）。 */
export function llmOverridesFrom(fields) {
  if (!fields) return null;
  const out = {};
  for (const f of ['baseUrl', 'apiKey', 'model']) {
    if (fields[f] !== undefined) out[f] = fields[f];
  }
  return Object.keys(out).length ? out : null;
}

/** 这个端点是不是本机（本地模型 = 不花钱，多项策略会据此走不同分支）。 */
export function isLocalUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname;
    return ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(host);
  } catch {
    return false;
  }
}
