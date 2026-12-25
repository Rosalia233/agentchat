// 主动跨轮（PROACTIVE-WINDOW）：mood-chain 挂主动窗口 mod ——
// 「你主动点」→ 开 10 分钟窗口；窗口内 orchestrator 每轮结束后有概率再自发一轮
// （像她还在缠着他说话）；每轮自发前查他有没有新消息，有就停（他会得到完整回复
// 的那一轮已经覆盖新消息）。情欲/兴奋值越高窗口越长、自发概率越大。
//
// 2026-09-29 大修（Nono："色色时让 bot 主动，她只触发了一下"）——四个病根：
//   ① 字段名：mood.json 里根本没有 lust，兴奋值存的是 arousal → 窗口永不延长/加概率；
//   ② 状态存放：原先存 mood.json.proactiveWin，而 mood-chain 是全量读改写 mood.json 的，
//      窗口开 9 秒就被它的旧快照打回 until:0（09-28 椿花实锤）→ 搬独立文件 proactive-window.json；
//   ③ 首发自发死锁：lastSelfAt 原先初始化成开窗时刻，她的触发回应 5~10s 就发完，
//      被 minGapMs(12s) 拦死 → 第一次自发永远出不去。初始化为 0（守卫对 0 不生效）；
//   ④ 关窗规则：原先"他一说话就关窗"，可色色场景里他恰恰在不停说话（"继续快""你来"），
//      窗开 9 秒就被他下一句关掉 → 改成只有明确喊停（stopWords）才关，到点自然过期。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readImmersionState } from './immersion.js';

export const PROACTIVE_WINDOW_DEFAULTS = {
  enabled: true,
  // 2026-09-29 二扩：补上他指挥时的自然说法。旧词表只有「你主动点」一族——
  // 他实际说的「交给你了 你主动点」（命中）和「我不说话了，你来动」「你自己来」
  // 「你说的算」（全漏）。
  triggerWords: '你主动点 主动一点 主动些 你来主动 别等我 你先说 你主动 你来动 你来带 交给你了 全交给你 都交给你 你自己来 你说了算 你说的算 你做主',
  // 明确喊停才关窗（见 orchestrator CLOSE-RULE 二修；他的普通回话不再关窗）
  stopWords: '别主动了 不要主动 你停下 先停下 别动了 停吧 休息吧 休息一下 先休息 休息会儿 歇会儿 歇一会儿 去睡吧 睡觉吧 让我睡 先睡了 晚安',
  stopPatterns: ['休息', '歇一会', '歇会儿', '睡觉', '去睡', '让我睡', '晚安', '别再', '不要再', '先别', '停吧', '停下', '不做了', '算了'],
  baseWindowMs: 10 * 60 * 1000,        // 基础窗口 10 分钟
  lustBonusWindowMs: 8 * 60 * 1000,    // 兴奋 ≥60 时窗口延长
  baseChance: 0.45,                    // 窗口内每轮结束后自发下一轮的基础概率
  lustBonusChance: 0.25,               // 兴奋 ≥60 时加成
  minGapMs: 12 * 1000,                 // 两次自发之间至少隔这么久（防刷屏）
  maxFollowups: 4,                     // 一个窗口内最多自发几轮（2-4 条话的量）
  sceneMaxFollowups: 8                 // R18 场景激活时上限放宽（他要的就是她一直带节奏）
};

const STATE_FILE = 'proactive-window.json';

/** 读主动窗状态（独立文件；老状态在 mood.json.proactiveWin，读得到就迁）。 */
function readState() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, STATE_FILE), 'utf8'));
    if (j && typeof j === 'object') return j;
  } catch { /* 新文件不存在 → 试老位置 */ }
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mood.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (j && j.proactiveWin) return { proactiveWin: j.proactiveWin };
  } catch { /* 都没有 → 空 */ }
  return {};
}

function writeField(key, value) {
  const f = path.join(DATA_DIR, STATE_FILE);
  let j = {};
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch { /* 新文件 */ }
  j[key] = { ...value, updatedAt: Date.now() };
  const tmp = `${f}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch {
    // 兜底：rename 失败（Windows 偶发 EPERM）→ 直接写原文件
    try { fs.writeFileSync(f, JSON.stringify(j, null, 2), 'utf8'); return true; } catch { return false; }
  }
}

/** 兴奋值（0~100）：mood.json 没有 lust 字段，真字段是 arousal（09-28 实锤）；lust 留作兼容。 */
function arousalValue() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mood.json'), 'utf8').replace(/^\uFEFF/, ''));
    const lustRaw = Number(j?.lust?.value);
    const arousalRaw = Number(j?.arousal?.value);
    if (Number.isFinite(lustRaw) && lustRaw > 0) return Math.max(0, Math.min(100, lustRaw));
    if (Number.isFinite(arousalRaw)) return Math.max(0, Math.min(100, arousalRaw));
  } catch { /* 没有就当 0 */ }
  return 0;
}

/** 命中「你主动点」类触发词（入站消息判；sender/orchestrator 都能调）。 */
export function proactiveTriggerHit(text, cfg = {}) {
  const c = { ...PROACTIVE_WINDOW_DEFAULTS, ...((cfg?.proactiveWindow) || {}) };
  if (c.enabled === false) return false;
  const t = String(text ?? '');
  if (!t) return false;
  return String(c.triggerWords).split(/[\s,，、]+/).filter(Boolean).some((w) => w && t.includes(w));
}

/** 他明确喊停（「别动了/停吧」）→ 关窗。 */
export function proactiveStopHit(text, cfg = {}) {
  const c = { ...PROACTIVE_WINDOW_DEFAULTS, ...((cfg?.proactiveWindow) || {}) };
  const t = String(text ?? '');
  if (!t) return false;
  const words = String(c.stopWords).split(/[\s,，、]+/).filter(Boolean);
  const patterns = Array.isArray(c.stopPatterns) ? c.stopPatterns.map(String) : [];
  return words.some((w) => w && t.includes(w)) || patterns.some((p) => p && t.includes(p));
}

/**
 * 开主动窗口（他触发那一刻调）：窗口长度 = 基础 + 兴奋加成。
 * 返回 { until, chance } 供日志/状态。
 */
export function openProactiveWindow(cfg = {}, now = Date.now()) {
  const c = { ...PROACTIVE_WINDOW_DEFAULTS, ...((cfg?.proactiveWindow) || {}) };
  if (c.enabled === false) return null;
  const lust = arousalValue();
  const hot = lust >= 60;
  const until = now + (Number(c.baseWindowMs) || 600000) + (hot ? (Number(c.lustBonusWindowMs) || 480000) : 0);
  const chance = Math.min(0.9, (Number(c.baseChance) || 0.45) + (hot ? (Number(c.lustBonusChance) || 0.25) : 0));
  // lastSelfAt 初始化为 0：守卫 `if (w.lastSelfAt && …)` 对 0 不生效 → 首次自发不被 minGap 拦
  writeField('proactiveWin', { until, chance, followups: 0, lastSelfAt: 0, openedAt: now });
  return { until, chance };
}

/**
 * 窗口内要不要再自发一轮（sender 出口在**她发完一轮**后调）：
 *   在窗内 + 距上次自发 ≥ minGapMs + 没超上限 + 概率命中 → true。
 * 调用方在 true 时安排一次 orchestrator.wake(chatKey, { proactive: true })。
 */
export function shouldFollowUp(chatKey, cfg = {}, now = Date.now(), rnd = Math.random) {
  const c = { ...PROACTIVE_WINDOW_DEFAULTS, ...((cfg?.proactiveWindow) || {}) };
  if (c.enabled === false) return false;
  const w = readState()?.proactiveWin;
  if (!w || !w.until) return false;
  if (now > Number(w.until)) return false;
  const followups = Number(w.followups) || 0;
  // COLD-SHUTDOWN（"乱言乱语"②，2026-10-07 晚）：群聊冷场自嗨封窗。
  // 实锤：肥鱼群里桐子对空群连发"还在找中文的吗"×3 变体、椿花"……弄完了"×4——
  // 没人接话她还在 followup 链里硬找话，把旧记忆碎片（渗线液剧情）当群聊现场。
  // 修法：群聊 + 本次窗口已自发 ≥2 条 + 冷场（该会话最后一条别人消息早于窗口开启）→
  // 直接关窗 2 小时。私聊不受此条管（私聊冷场另有 WAIT-NAG/SCENE-COOLDOWN 管着）。
  try {
    if (String(chatKey || '').startsWith('group:') && followups >= 2 && w.openedAt) {
      let lastOther = 0;
      try {
        // groupMsgLastOtherAt 由 sender 出口在每次发送后写入状态文件（本文件下方注入）
        lastOther = Number(readState()?.groupLastOtherAt?.[String(chatKey)]) || 0;
      } catch {}
      if (!lastOther || lastOther < Number(w.openedAt)) {
        const until = now + 2 * 60 * 60 * 1000;
        writeField('proactiveWin', { until: 0, chance: 0, followups: 0, lastSelfAt: 0 });
        const cur = readState()?.groupColdUntil || {};
        writeField('groupColdUntil', { ...cur, [String(chatKey)]: until });
        return false;
      }
    }
    const coldUntil = Number(readState()?.groupColdUntil?.[String(chatKey)]) || 0;
    if (coldUntil > now) return false;
  } catch { /* 冷场封窗判不了就放行，别锁死 */ }
  // SCENE-MAX（2026-09-29）：R18 场景激活时上限放宽（他要的就是她一直带节奏）
  let maxF = Number(c.maxFollowups) || 4;
  try {
    const e = readImmersionState().chats[String(chatKey || '')];
    if (e && now - (Number(e.at) || 0) < (Number(e.ttlMs) || 20 * 60 * 1000) && String(e.text || '').trim()) {
      maxF = Number(c.sceneMaxFollowups) || 8;
    }
  } catch { /* 判不了场景就用默认上限 */ }
  if (followups >= maxF) return false;
  if (w.lastSelfAt && now - Number(w.lastSelfAt) < (Number(c.minGapMs) || 12000)) return false;
  const chance = Math.max(0, Math.min(0.9, Number(w.chance) || 0.45));
  if ((typeof rnd === 'function' ? rnd() : Math.random()) > chance) return false;
  writeField('proactiveWin', { ...w, followups: followups + 1, lastSelfAt: now });
  return true;
}

/** 关窗（他明确喊停 / 窗口自然过期后的清理）。 */
export function closeProactiveWindow() {
  writeField('proactiveWin', { until: 0, chance: 0, followups: 0, lastSelfAt: 0 });
  return true;
}

/** 窗口还开着吗（状态查询用）。 */
export function proactiveWindowOpen(now = Date.now()) {
  const w = readState()?.proactiveWin;
  return !!(w && Number(w.until) > now);
}


/** 记录群聊最后一条别人消息时刻（COLD-SHUTDOWN 用；sender 出口在收消息时调）。 */
export function recordGroupOtherMsg(chatKey, now = Date.now()) {
  try {
    const key = String(chatKey || '');
    if (!key.startsWith('group:')) return false;
    const cur = readState()?.groupLastOtherAt || {};
    writeField('groupLastOtherAt', { ...cur, [key]: now });
    return true;
  } catch { return false; }
}
