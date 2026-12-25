// immersion —— 成人向「演出规范」的读取口（写方是 plugins/r18-immersion）
// ─────────────────────────────────────────────────────────────────────────────
// prompt.js 每轮调 immersionBlock()：如果**这个会话正处在场景里**，就把规范插进提示词末尾。
//
// 为什么要拆成"插件写、src 读"：
//   · 规范正文是要反复调口味的（语气词池、三条气泡的分工、按人设调味）——
//     放在插件里 → 改词只要热重载插件，不用重启 App（src 改动必须重启才加载）；
//   · 而"每轮拼提示词"必须挂在 prompt.js 上 —— 那是 src。
//
// 文件：<DATA_DIR>/immersion.json（插件写）
//   { "chats": { "private:3292181367": { at, level, ttlMs, text, reason } } }
//
// 读取侧的规矩（和 peer-urge 一致）：
//   · 过期 = 当作没标场景（她自己会冷掉，不需要谁去清理）；
//   · 群里不注入（当众展开太出戏，插件侧也已经只对私聊生效）；
//   · 任何异常 → null（等于没有这一段，绝不影响正常回复）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const IMMERSION_FILE = 'immersion.json';
/** 全局条目的 key：不针对某个会话，**群聊也注入**（表达规范那类"怎么说话"的规矩） */
export const GLOBAL_KEY = '*';

export function immersionFilePath() {
  return path.join(DATA_DIR, IMMERSION_FILE);
}

/** 读整份状态（读不到就是空表）。 */
export function readImmersionState() {
  try {
    const text = fs.readFileSync(immersionFilePath(), 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    return { chats: (j && typeof j.chats === 'object' && j.chats) ? j.chats : {} };
  } catch {
    return { chats: {} };
  }
}

/** 取某个会话的场景标记（过期/不存在 → null）。 */
export function readImmersion(chatKey, now = Date.now()) {
  const e = readImmersionState().chats[String(chatKey || '')];
  if (!e || typeof e !== 'object') return null;
  const ttl = Number(e.ttlMs) || 20 * 60 * 1000;
  if (now - (Number(e.at) || 0) > ttl) return null;
  if (!String(e.text || '').trim()) return null;
  return e;
}

/**
 * 清掉某个会话的**场景**标记（不动全局表达规范）。
 * 用途：哥哥说"结束/晚安"之后，别再让演出规范把她往戏里推（见 continuity-guard）。
 * @returns {boolean} 是否真的清掉了
 */
export function clearScene(chatKey) {
  try {
    const file = immersionFilePath();
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const chats = (j && typeof j.chats === 'object' && j.chats) || {};
    const k = String(chatKey || '');
    if (!Object.prototype.hasOwnProperty.call(chats, k)) return false;
    delete chats[k];
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), chats }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/** 写/覆盖一个会话的场景标记（插件用；也供测试）。 */
export function writeScene(chatKey, { text, ttlMs = 20 * 60 * 1000, kind = 'scene', reason = '' } = {}) {
  try {
    const file = immersionFilePath();
    let j = { chats: {} };
    try { j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { /* 新文件 */ }
    const chats = (j && typeof j.chats === 'object' && j.chats) || {};
    chats[String(chatKey)] = { at: Date.now(), ttlMs: Number(ttlMs) || 20 * 60 * 1000, kind, reason, text: String(text || '') };
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), chats }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/**
 * 给 prompt.js 用的注入块。两种内容：
 *   · **全局表达规范**（key `*`）：所有会话都注入，**群聊也注入** —— 治的是"〔雌小鬼语气〕"
 *     这类句尾标注（2026-09-15 真机截图），跟场景无关，群聊里同样要管；
 *   · **场景演出规范**（key = chatKey）：只在私聊 + 标记未过期时注入。
 * @param {object} cfg 整份配置（读 plugins.r18Immersion.enable 做总开关）
 * @param {string} chatKey
 * @returns {string|null}
 */
export function immersionBlock(cfg, chatKey, now = Date.now(), { includeScene = true } = {}) {
  try {
    if (cfg?.plugins?.r18Immersion?.enable === false) return null;   // 显式关掉 = 一个字都不插
    const parts = [];
    const g = readImmersion(GLOBAL_KEY, now);
    if (g) parts.push(String(g.text).trim());
    const key = String(chatKey || '');
    if (key && !key.startsWith('group:') && includeScene) {                          // 场景规范只在私聊演
      const e = readImmersion(key, now);
      if (e) parts.push(String(e.text).trim());
    }
    return parts.length ? parts.join('\n\n') : null;
  } catch {
    return null;
  }
}
