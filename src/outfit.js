// outfit —— 换装系统（生活系统轻波，2026-09-23，想法4 行3）
// ═════════════════════════════════════════════════════════════════════════════
// 需求原文："bot每天早上醒来会根据心情和天气选合适的衣服——心情好精挑细选一身
// 喜欢的、天气好换上适合户外的、心情差选一身黑暗系死气沉沉生人勿进的、抑郁了
// 不想换衣服随便穿一身身上邋里邋遢心情极差"
//
// 设计（数值系统铁律：只改提示词不拦消息）：
//   · 衣橱：**机位各一份**（config.selfState.outfit.wardrobe——小柚的人设卡着装段
//     / 桐子的黑丝白丝清单直接搬），不硬编码在代码里；
//   · 选衣时机：晨醒（self-state 的状态从 sleeping → awake，settleSleepTick 后）
//     ——wakeSettle 那一拍调 pickOutfit 选一身 + 落 outfit.json；
//   · 选衣依据：心情（readMoodChain 的 happy 档）+ 天气（weather.json 的体感温度）
//     + 抑郁态（depressMods）——四档规则见 OUTFIT_RULES；
//   · 注入：selfStateBlock 旁边接 outfitBlock——"她今天这身"自然带进提示词
//     （模型自己演"扯了扯裙摆"这种细节，不报机制）。
//   · 失败静默：衣橱没配/读不到天气 → 用默认档，绝不影响正常回复。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const OUTFIT_DEFAULTS = {
  enabled: true,
  stateFile: 'outfit.json',
  // 衣橱：tag → 衣服描述数组。tag 决定什么时候被选中（心情/天气联动）。
  // 每机位在 config.selfState.outfit.wardrobe 覆盖（人设卡着装段搬进来）。
  wardrobe: {
    favorite: [],      // 心情好：精挑细选的喜欢款
    outdoor: [],       // 天气好：适合户外的
    dark: [],          // 心情差：黑暗系死气沉沉
    lazy: [],          // 抑郁/邋遢：随便一身
    home: [],          // 居家默认（起床没出门打算）
    cold: [],          // 天冷
    hot: []            // 天热
  },
  // 各档权重之外的兜底（ wardrobe 某档为空时用）
  fallback: '就穿了件舒服的旧T恤'
};

/** 读 outfit.json（今天的穿着；无/坏 = null）。 */
export function readOutfit(now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, OUTFIT_DEFAULTS.stateFile);
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    // 当天的才算（昨天那身已经换过了）。本地日键（toISOString 是 UTC——
    // 东八区早 8 点前写的会被判隔天失效，晨醒选衣恰好在早 7-9 点，必踩）。
    const dayKey = localDayKey(now);
    if (String(j?.dayKey || '') !== dayKey) return null;
    return { outfit: String(j?.outfit || ''), tag: String(j?.tag || ''), at: Number(j?.at) || 0 };
  } catch { return null; }
}

/** 本地日键（跟 morning-joy/sister 的日界同款口径）。 */
function localDayKey(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 写今天的穿着。 */
function writeOutfit(outfit, tag, now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, OUTFIT_DEFAULTS.stateFile);
    const dayKey = localDayKey(now);
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ outfit, tag, at: now, dayKey, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch { return false; }
}

/** mood-chain 的当前开心档（读不到 = null = 不按心情判）。 */
function happyLevelOf() {
  try {
    // 动态读 mood.json（避免和 mood-chain 循环依赖：这里直接读文件，同源同格式）
    const f = path.join(DATA_DIR, 'mood.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const v = Number(j?.moods?.happy?.level);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/** 抑郁态（mood.json 的 depress 字段 > 阈值 = 抑郁；读不到 = false）。 */
function depressActive() {
  try {
    const f = path.join(DATA_DIR, 'mood.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    return Number(j?.depress?.value) >= 60;
  } catch { return false; }
}

/** 体感温度（weather-care 写的 weather.json；读不到 = null）。 */
function feelsLikeOf() {
  try {
    const f = path.join(DATA_DIR, 'weather.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const v = Number(j?.current?.temp ?? j?.current?.feelsLike ?? j?.temp);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/**
 * 选一身衣服（晨醒时调）。
 * 规则优先级（想法4 行3 原文顺序）：
 *   抑郁 > 心情差(黑暗系) > 天气极端(冷/热) > 心情好+天气好(户外/精挑) > 居家默认
 * @returns {{outfit:string, tag:string}|null}
 */
export function pickOutfit(cfg, now = Date.now()) {
  const c = { ...OUTFIT_DEFAULTS, ...((cfg?.selfState?.outfit) || {}) };
  if (c.enabled === false) return null;
  const wardrobe = c.wardrobe || {};
  const pick = (tag) => {
    const list = wardrobe[tag];
    const arr = Array.isArray(list) ? list.map(String).filter(Boolean) : [];
    if (!arr.length) return null;
    return { outfit: arr[Math.floor(Math.random() * arr.length)], tag };
  };

  // ① 抑郁：不想换衣服，随便一身（邋里邋遢）
  if (depressActive()) {
    const r = pick('lazy') || { outfit: String(c.fallback), tag: 'lazy' };
    writeOutfit(r.outfit, r.tag, now);
    return r;
  }
  const happy = happyLevelOf();
  const temp = feelsLikeOf();
  // ② 心情差（happy < 35）：黑暗系死气沉沉
  if (happy !== null && happy < 35) {
    const r = pick('dark') || pick('home') || { outfit: String(c.fallback), tag: 'dark' };
    writeOutfit(r.outfit, r.tag, now);
    return r;
  }
  // ③ 天气极端：冷/热优先穿合适的（身体感受 > 装扮心情）
  if (temp !== null && temp <= 8) {
    const r = pick('cold') || pick('home') || { outfit: String(c.fallback), tag: 'cold' };
    writeOutfit(r.outfit, r.tag, now);
    return r;
  }
  if (temp !== null && temp >= 30) {
    const r = pick('hot') || pick('home') || { outfit: String(c.fallback), tag: 'hot' };
    writeOutfit(r.outfit, r.tag, now);
    return r;
  }
  // ④ 心情好 + 天气好：户外款 / 精挑细选
  const goodMood = happy !== null && happy >= 60;
  const goodWeather = temp === null || (temp > 15 && temp < 28);
  if (goodMood && goodWeather) {
    const r = pick('outdoor') || pick('favorite') || { outfit: String(c.fallback), tag: 'outdoor' };
    writeOutfit(r.outfit, r.tag, now);
    return r;
  }
  if (goodMood) {
    const r = pick('favorite') || { outfit: String(c.fallback), tag: 'favorite' };
    writeOutfit(r.outfit, r.tag, now);
    return r;
  }
  // ⑤ 默认：居家
  const r = pick('home') || { outfit: String(c.fallback), tag: 'home' };
  writeOutfit(r.outfit, r.tag, now);
  return r;
}

/**
 * 拿"今天这身"；今天还没选就**就地补选**一次。
 *
 * 为什么需要它：pickOutfit 唯一的自动调用点是"睡醒"那一拍
 * （self-state.js 的 markWoken → pickOutfit）。可那天要是压根没经历
 * 「睡着 → 醒来」—— 实例中途重启、整天没睡、或醒来那一拍没走到 ——
 * 就永远不会产出 outfit.json，于是**她一整天"没有衣服"**：
 * 面板显示"今天还没选"，提示词里也不会有【今天这身】那一段
 * （2026-09-25 Nono："都晚上了还没选好，难道一天都裸体？"）。
 * 所以凡是"读今天这身"的地方都走这个，读不到就补一身再返回。
 * 读取路径里写盘有点副作用，但它是幂等且必要的：补出来的就是她今天要穿的那身。
 */
export function ensureOutfit(cfg, now = Date.now()) {
  const o = readOutfit(now);
  if (o && o.outfit) return o;
  try { return pickOutfit(cfg, now); } catch { return null; }
}

/**
 * 提示词注入块：今天的穿着（有才注入）。
 * 文案刻意"人话"——只描述这身，让模型自己演穿脱/整理细节，不解释为什么选它。
 */
export function outfitBlock(cfg, now = Date.now()) {
  const c = { ...OUTFIT_DEFAULTS, ...((cfg?.selfState?.outfit) || {}) };
  if (c.enabled === false) return null;
  const o = ensureOutfit(cfg, now);
  if (!o || !o.outfit) return null;
  const feel = {
    lazy: '今天没什么精神打扮，随手抓了一身就穿上了',
    dark: '今天就想穿得沉沉的，不想被搭话的那种',
    cold: '裹得厚实，暖和最要紧',
    hot: '穿得清爽凉快',
    outdoor: '天气这么好，穿了一身适合出门的',
    favorite: '心情不错，特意挑了喜欢的一身',
    home: '就穿平常在家那套'
  }[o.tag] || '今天这身';
  return `【今天这身】${o.outfit}——${feel}。穿着会影响你的动作和心情（拽裙摆、拢外套、扯袖口这种小动作自然带出来），别报"我换了衣服"这种流水账。`;
}
