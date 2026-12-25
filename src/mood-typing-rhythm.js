// mood-typing-rhythm.js —— 打字节奏（新架构版）：纯函数，按 Bot 注入 life/mood/intimacy 状态
//
// 移植旧 typing-rhythm.js 的核心：首条气泡前的"思考+打字"延迟。
// 差异：旧版直接 import 旧 mood-chain 的 fatigueFactor/spunkFactor/arousalFactor 并读
// 进程级 self-state.json；新版改为**传入该 Bot 的 life/intimacy 视图**，不读任何全局文件。
//
// 设计原则：纯函数 + 配置；任何异常返回 0（宁可瞬发，绝不卡死发送）。

export const TYPING_DEFAULTS = {
  enabled: true,
  speed: 'normal',
  speedPrivate: '',
  baseMinMs: 3000,
  baseMaxMs: 12000,
  msPerCharMin: 60,
  msPerCharMax: 120,
  typingFactor: 0.6,
  typingCapMs: 45000,
  wanderChance: 0.12,
  wanderFactor: 6,
  nightFactor: 1.8,
  nightFromHour: 23,
  nightToHour: 6,
  justWokenFactor: 2.0,
  spunkFloorMs: 2000,
  arousalFloorMs: 1500,
  maxMs: 15000
};

export const SPEED_LEVELS = {
  instant: { factor: 0, label: '瞬发（调试）' },
  express: { factor: 1, label: '快如闪电（私聊）' },
  turbo: { factor: 1, label: '秒回' },
  fast: { factor: 0.45, label: '快' },
  normal: { factor: 1, label: '真人' },
  slow: { factor: 2.5, label: '慢热' },
  custom: { factor: 1, label: '自定义' }
};

const TURBO_OVERRIDE = { baseMinMs: 2000, baseMaxMs: 3500, typingCapMs: 1500, wanderChance: 0.03, wanderFactor: 1.8, nightFactor: 1.3 };
const EXPRESS_OVERRIDE = { baseMinMs: 300, baseMaxMs: 900, typingCapMs: 600, wanderChance: 0.02, wanderFactor: 1.5, nightFactor: 1.1 };

export function speedFactorOf(c) {
  const lv = SPEED_LEVELS[String(c?.speed || 'normal')];
  return Number(lv?.factor ?? 1);
}

/** 疲劳 → 系数：0 = 正常，100 = ×1.8（困得不行打字慢 80%）。 */
export function fatigueFactorFrom(fatigueValue) {
  return 1 + (Math.max(0, Math.min(100, Number(fatigueValue) || 0)) / 100) * 0.8;
}

/** 刚醒 → 减速：life.sleep.wokeAt 在 window 内。 */
function justWoken(wokeAt, now, windowMs = 30 * 60 * 1000) {
  const w = Number(wokeAt) || 0;
  return w > 0 && now - w >= 0 && now - w < windowMs;
}

/** 场景兴奋/情爱 → 加速系数：arousal 或 love 高时压到 ×0.3。 */
export function arousalFactorFrom(intimacy, activeWindow, now) {
  if (!intimacy) return 1;
  let a = Number(intimacy.arousal?.value) || 0;
  let l = Number(intimacy.love?.value) || 0;
  let f = 1;
  if (a >= 50) f = Math.min(f, 1 - (a - 50) / 50 * 0.7);      // 50→1, 100→0.3
  if (l >= 50) f = Math.min(f, 1 - (l - 50) / 50 * 0.7);
  if (activeWindow === true) f = Math.min(f, 0.65);
  return Math.max(0.3, f);
}

/**
 * 计算首条气泡前的思考/打字延迟（ms）。
 * @param {object} opts
 *   texts        本轮气泡数组
 *   cfg          该 Bot 的打字配置（bot.send?.typing 或 bot.typing）
 *   life         { fatigue:{value}, sleep:{status,wokeAt} } 该 Bot 的生活视图（可空）
 *   intimacy     { arousal:{value}, love:{value} } 该 Bot 的亲密视图（可空）
 *   activeWindow 是否主动窗口（可空）
 *   now, rnd     时间戳 / 随机函数（测试可注入）
 *   chatKind     'private' | 'group'
 * @returns {number}
 */
export function thinkingDelayMs(opts = {}) {
  try {
    if (!opts || typeof opts !== 'object') return 0;
    const { texts = [], cfg = {}, life = null, intimacy = null, activeWindow = false, now = Date.now(), rnd = Math.random, chatKind = '' } = opts || {};
    let c = { ...TYPING_DEFAULTS, ...(cfg?.send?.typing || cfg?.typing || cfg || {}) };
    if (chatKind === 'private' && String(c.speedPrivate || '').trim()) c = { ...c, speed: String(c.speedPrivate).trim() };
    if (c.enabled === false) return 0;
    const isTurbo = String(c.speed) === 'turbo';
    const isExpress = String(c.speed) === 'express';
    if (isTurbo) c = { ...c, ...TURBO_OVERRIDE, speed: 'custom' };
    if (isExpress) c = { ...c, ...EXPRESS_OVERRIDE, speed: 'custom' };
    const factor = (isTurbo || isExpress) ? 1 : speedFactorOf(c);
    if (factor === 0) return 0;
    const r = typeof rnd === 'function' ? rnd : Math.random;
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

    const base = c.baseMinMs + r() * Math.max(0, c.baseMaxMs - c.baseMinMs);
    const longest = Math.max(0, ...[...texts].map((t) => String(t ?? '').length)) || 0;
    const msPerChar = c.msPerCharMin + r() * Math.max(0, c.msPerCharMax - c.msPerCharMin);
    const typing = Math.min(Number(c.typingCapMs) || 0, longest * msPerChar * (Number(c.typingFactor) || 0));
    let delay = base + typing;
    if (r() < (Number(c.wanderChance) || 0)) delay *= (Number(c.wanderFactor) || 1);

    const d = new Date(Number(now) || now);
    const h = Number.isFinite(d.getTime()) ? d.getHours() : -1;
    const from = Number(c.nightFromHour) || 0;
    const to = Number(c.nightToHour) || 0;
    const isNight = from <= to ? (h >= from && h < to) : (h >= from || h < to);
    if (isNight) delay *= (Number(c.nightFactor) || 1);

    // 刚醒（life.sleep.wokeAt）
    if (life && justWoken(life.sleep?.wokeAt, Number(now))) delay *= (Number(c.justWokenFactor) || 1);
    // 疲劳（life.fatigue.value）
    delay *= fatigueFactorFrom(life?.fatigue?.value);

    // 场景兴奋/情爱 → 加速
    const af = arousalFactorFrom(intimacy, activeWindow, now);
    if (af < 1) {
      const pre = delay;
      delay *= af;
      const afFloor = Math.max(0, Number(c.arousalFloorMs) || 1500);
      delay = Math.min(Math.max(delay, Math.min(afFloor, 2000)), Math.max(pre, 2000));
    }

    delay *= factor;
    return Math.round(clamp(delay, 0, Number(c.maxMs) || 0));
  } catch {
    return 0;
  }
}
