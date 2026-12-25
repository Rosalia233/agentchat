// thirst —— 口渴度/饮品/嘴馋组（生活系统轻波，2026-09-23，想法3 行27-33）
// ═════════════════════════════════════════════════════════════════════════════
// 需求原文（行27）："口渴度作为丰富日常的一个指数没那么重要，仅是为了增加奶茶
// 饮品等作为添头——口渴度随时间缓慢增加（默认100）低于一部分会主动去喝水
// （天热喝冰水，天冷喝温水）"。
// 行28-33 的配套：温水/冷水的数值表、"爽口/暖胃"两个效果态、嘴馋值
//（馋了想吃人设偏好的食物；口渴+嘴馋双高 → 从"喝水"切换成"想喝冷饮"）。
//
// 落法（与 mood-chain 同款铁律：数值只影响提示词，绝不拦消息）：
//   · 账本：thirst.json（{ value, at, effect, effectAt, craving }）——口渴刻度
//     反直觉但按行27 原文：**value = 口渴度**，随时间**下降**（喝水恢复向上充值）
//     → 统一语义：存"剩余水量感"，低于 drinkAt（默认 30）→ 想喝水；
//   · 推进：每个触发轮 stepThirst（时间驱动衰减；热天衰减 ×2）；
//   · 喝水/饮品结算：drinkFromText(text)（她自己说"喝了口水/买了奶茶"）
//     → 按 drinkType 结算数值 + 效果态；
//   · 注入：thirstBlock——口渴低/嘴馋高/效果态各给一行演出素材。
//
// CRAVING-TUNE（2026-09-23 一线调参，Nono："一天顶多嘴馋两三次才正常"）：
//   旧版嘴馋 4/h 只涨不落 + 喝水/喝茶也 +15 馋 + 说"想吃"没吃也结算 → 永远 100。
//   改四刀：① 昼夜分速（白天 1.5/h、夜里 0.4/h），饱和后停在 cravingAt 附近
//   （60 上 5 封顶——"常态微馋"不是"永远暴馋"）；② 嘝馋的自然出口：喝水/茶
//   解馋 -22/-18（水占肚子），甜饮 +15（奶茶可乐越喝越馋），白水温水从 +15 改负；
//   ③ 只认"喝了/点了一杯"这种**进行时**，"想喝/渴了想"不结算（想 ≠ 喝）；
//   ④ 想吃没吃不结算（hunger 侧同款），吃了才解馋（hunger 调 eatCravingDown）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { readSelfState, activityOf } from './self-state.js';   // THIRST-AUTO 户外判定

export const THIRST_DEFAULTS = {
  enabled: true,
  stateFile: 'thirst.json',
  startValue: 100,            // 满水感
  // THIRST-AUTO（2026-09-25，Nono："一天到晚都在说口干死了，减缓速度，有点渴就去喝"）：
  // decay 8→4.5/h：一天自然掉 ~108，两三次主动饮水就够循环，不再焊死在 0。
  decayPerHour: 4.5,          // 每小时掉多少
  hotDecayMul: 2,             // 天热（≥30 度）衰减翻倍
  // drinkAt 30→45： mildly 渴就进入注意区（配合 autoDrink 的早行动，不熬到"干死了"）
  drinkAt: 45,                // 低于 → 想喝水（注入素材）
  autoDrink: true,            // 渴了自动喝水（仅限人在家；在外面忍着——见 stepThirst）
  autoDrinkAt: 40,            // 低于 → 自动去喝一口（回血到 ~70，演出"顺手倒了杯水"）
  autoDrinkTo: 72,
  cravingAt: 60,              // 嘴馋高于 → 想吃东西（人设偏好食物）
  // 饮品表（行28/29/33）：喝什么补多少 + 效果 + 对嘴馋的增减（负 = 解馋）。
  // done = 进行时门词表（"想喝奶茶"没命中 done 就不结算——想 ≠ 喝）。
  drinks: {
    water: { words: '喝水 喝了口水 温水 白开水', value: 38, craving: -22, happy: 8, effect: 'warm', done: '喝了 倒了 倒杯 倒上 咕咚 抿了' },
    coldwater: { words: '冰水 冷水 冰的水', value: 28, craving: -18, happy: 20, effect: 'cool', done: '喝了 开了 开了瓶 咕咚 灌了 抿了' },
    milktea: { words: '奶茶 奶茶', value: 25, craving: 15, happy: 22, effect: null, done: '点了 买了 喝了 捧着 吸' },
    soda: { words: '可乐 雪碧 冰红茶 芬达', value: 23, craving: 12, happy: 20, effect: 'cool', done: '开了 喝了 买了 拧开' },
    energy: { words: '红牛 东鹏 补水啦 功能饮料', value: 30, craving: -8, happy: 15, effect: null, done: '开了 喝了 买了' },
    tea: { words: '东方树叶 茶 绿茶 乌龙', value: 45, craving: -18, happy: 10, effect: null, done: '泡了 喝了 冲了' }
  },
  // 效果态（行30/31）：爽口 = 衰减减半 + 不馋冷饮；暖胃 = 开心满足上涨快 + 不那么馋
  effectMs: { cool: 15 * 60 * 1000, warm: 22 * 60 * 1000 },
  // 嘴馋值：0-100。CRAVING-TUNE 后的节奏（Nono 口径：一天顶多两三次）：
  //   白天 15h × 2 = 30 + 夜里 9h × 0.4 = 3.6 → 正常一天净涨 ~34，
  //   加上喝水/吃饭解馋回落——起伏循环而不是焊死 100。
  cravingDayPerHour: 2,
  cravingNightPerHour: 0.4,
  cravingCeil: 65,            // 饱和封顶：停在馋线上 5（"常态微馋"而非永远暴馋）
  cravingDecayPerHour: 4,     // 兼容旧配置名（已废弃，见上两行新分速）
  maxCraving: 100
};

function readThirst(now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, THIRST_DEFAULTS.stateFile);
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const value = Math.max(0, Math.min(100, Number(j?.value)));
    const craving = Math.max(0, Math.min(100, Number(j?.craving) || 0));
    const at = Number(j?.at) || now;
    return { value, craving, at, effect: String(j?.effect || '') || null, effectAt: Number(j?.effectAt) || 0 };
  } catch {
    return { value: THIRST_DEFAULTS.startValue, craving: 0, at: now, effect: null, effectAt: 0 };
  }
}

function writeThirst(st, now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, THIRST_DEFAULTS.stateFile);
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...st, at: now, updatedAt: now }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch { return false; }
}

/** 体感温度（weather-care 的 weather.json；读不到 = null = 常温）。 */
function feelsLikeOf() {
  try {
    const f = path.join(DATA_DIR, 'weather.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const v = Number(j?.current?.temp ?? j?.current?.feelsLike ?? j?.temp);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/**
 * 嘴馋昼夜积分（CRAVING-TUNE）：把 [from, to) 切进夜窗（22:00-07:00）内外两段
 * 分别乘夜速/日速——不能用"终点时刻"采样速率（23:00→07:00 会整段误算白天速）。
 */
function cravingGainBetween(from, to, dayRate, nightRate) {
  if (to <= from) return 0;
  let nightMs = 0;
  let cur = from;
  while (cur < to) {
    const d = new Date(cur);
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const nextDay = dayStart + 24 * 3600000;
    // 夜窗 22:00-24:00（今天）与 00:00-07:00（明天凌晨）
    const s1 = Math.max(cur, dayStart + 22 * 3600000);
    const e1 = Math.min(to, dayStart + 24 * 3600000);
    if (e1 > s1) nightMs += e1 - s1;
    const s2 = Math.max(cur, dayStart);
    const e2 = Math.min(to, dayStart + 7 * 3600000);
    if (e2 > s2) nightMs += e2 - s2;
    cur = nextDay;
  }
  const totalH = (to - from) / 3600000;
  const nightH = nightMs / 3600000;
  return nightH * nightRate + Math.max(0, totalH - nightH) * dayRate;
}

/**
 * 时间推进（orchestrator 每触发轮调）：口渴衰减 + 嘴馋涨 + 效果态过期。
 * @returns {{value:number, craving:number, effect:string|null, thirsty:boolean, cravingHigh:boolean}}
 */
export function stepThirst(cfg = null, now = Date.now()) {
  const c = { ...THIRST_DEFAULTS, ...((cfg?.selfState?.thirst) || {}) };
  if (c.enabled === false) return { value: 100, craving: 0, effect: null, thirsty: false, cravingHigh: false };
  const cur = readThirst(now);
  const hours = Math.max(0, (now - cur.at) / 3600000);
  let decay = (Number(c.decayPerHour) || 4.5) * hours;
  const temp = feelsLikeOf();
  if (temp !== null && temp >= 30) decay *= (Number(c.hotDecayMul) || 2);
  // 爽口：衰减减半（行30）
  if (cur.effect === 'cool' && now - cur.effectAt < (c.effectMs.cool || 15 * 60 * 1000)) decay *= 0.5;
  let value = Math.max(0, cur.value - decay);
  // 嘴馋：昼夜分速按夜窗积分（夜里睡觉不怎么馋）；暖胃时再减半（行31"不那么馋嘴"）
  const dayRate = Number(c.cravingDayPerHour ?? c.cravingDecayPerHour ?? 1.5);
  const nightRate = Number(c.cravingNightPerHour ?? c.cravingDecayPerHour ?? 0.4);
  let cravingGain = cravingGainBetween(cur.at, now, dayRate, nightRate);
  if (cur.effect === 'warm' && now - cur.effectAt < (c.effectMs.warm || 22 * 60 * 1000)) cravingGain *= 0.5;
  // 饱和封顶：停在 cravingCeil（馋线上 5）——馋而不暴
  const ceil = Number(c.cravingCeil) || 65;
  const craving = Math.min(ceil, cur.craving + cravingGain);
  // 效果态过期清掉
  let effect = cur.effect;
  if (effect && now - cur.effectAt >= (c.effectMs[effect] || 0)) effect = null;
  // ── THIRST-AUTO 自动喝水（2026-09-25，Nono："有点渴了就会去喝水，
  //    除非在外面不能随时喝"）──
  // 真人在家渴了就顺手倒水，不会念叨一下午"干死了"却不喝。旧机制只能靠台词
  // 说"喝水"回血（桐子/椿花上线以来一次都没喝过 → value 永远焊 0 → 天天喊渴）。
  // 修：stepThirst（每触发轮都跑）发现 value < autoDrinkAt 且**人不在户外**
  // → 直接回血到 autoDrinkTo。户外（self-state outdoor busy）不自动喝——
  // 外面没水杯，渴着才是对的，回家自然就喝上了。
  let autoDrank = false;
  if (c.autoDrink !== false && value < (Number(c.autoDrinkAt) || 40)) {
    const outdoors = isOutdoorsNow();
    if (!outdoors) {
      value = Math.max(value, Number(c.autoDrinkTo) || 72);
      autoDrank = true;
    }
  }
  const st = { value: Math.round(value * 10) / 10, craving: Math.round(craving * 10) / 10, effect, effectAt: cur.effectAt };
  writeThirst(st, now);
  return { ...st, thirsty: value <= (Number(c.drinkAt) || 45), cravingHigh: craving >= (Number(c.cravingAt) || 60), autoDrank };
}

/** 户外判定（THIRST-AUTO 用）：self-state 的 busy 是 outdoor 类 → 在外面。
 *  读不到状态按在家算（自动喝水是安全默认）。 */
function isOutdoorsNow(now = Date.now()) {
  try {
    const s = readSelfState(now);
    if (!s || s.status !== 'busy' || !s.what) return false;
    const ac = activityOf(String(s.what), null);
    return ac?.outdoor === true;
  } catch {
    return false;
  }
}

/**
 * 喝东西结算（sender 出口观察她的发言调用）：她说了喝什么 → 补水 + 效果。
 * CRAVING-TUNE：只认**进行时**（喝了/点了/开了瓶）——"想喝奶茶/渴了想喝冰的"
 * 这类念头不算（想 ≠ 喝，否则嘴馋被自己的白日梦喂到 100）。甜饮 +馋、水/茶解馋。
 * @returns {{drink:string, value:number, effect:string|null}|null} 没喝 = null
 */
export function drinkFromText(text, cfg = null, now = Date.now()) {
  const c = { ...THIRST_DEFAULTS, ...((cfg?.selfState?.thirst) || {}) };
  if (c.enabled === false) return null;
  const t = String(text ?? '');
  if (!t.trim()) return null;
  const cur = readThirst(now);
  for (const [key, d] of Object.entries(c.drinks || {})) {
    const words = String(d.words || '').split(/[\s,，、]+/).filter(Boolean);
    if (words.some((w) => w && t.includes(w))) {
      // 进行时门：喝了/点了/开了/杯罐瓶量词任一命中才算真喝（"想喝"过掉）
      const doneWords = String(d.done || '').split(/[\s,，、]+/).filter(Boolean);
      const reallyDrank = doneWords.some((w) => w && t.includes(w));
      if (!reallyDrank) continue;
      const value = Math.min(100, cur.value + (Number(d.value) || 20));
      const craving = Math.max(0, Math.min(Number(c.maxCraving) || 100, cur.craving + (Number(d.craving) || 0)));
      const effect = d.effect || null;
      writeThirst({ value, craving, effect, effectAt: effect ? now : cur.effectAt }, now);
      return { drink: key, value, craving, effect };
    }
  }
  return null;
}

/**
 * 吃东西解馋（hunger.foodFromText 命中真吃了之后调）：吃饱了馋就散——
 * 正餐 -30、零食档 -15。thirst ↔ hunger 单向依赖不引模块，由 sender 串。
 */
export function eatCravingDown(kind = 'meal', cfg = null, now = Date.now()) {
  const c = { ...THIRST_DEFAULTS, ...((cfg?.selfState?.thirst) || {}) };
  if (c.enabled === false) return null;
  const cur = readThirst(now);
  const cut = kind === 'snack' ? 15 : 30;
  const craving = Math.max(0, cur.craving - cut);
  writeThirst({ ...cur, craving }, now);
  return craving;
}

/**
 * 提示词注入块：口渴低 / 嘴馋高 / 效果态 → 演出素材（人话，不报数字）。
 */
export function thirstBlock(cfg = null, now = Date.now()) {
  const c = { ...THIRST_DEFAULTS, ...((cfg?.selfState?.thirst) || {}) };
  if (c.enabled === false) return null;
  const cur = readThirst(now);
  const lines = [];
  if (cur.effect === 'cool' && now - cur.effectAt < (c.effectMs.cool || 15 * 60 * 1000)) {
    lines.push('嘴里还留着那口冰凉的劲儿——整个人清爽了一点，暂时不想碰冷的了。');
  }
  if (cur.effect === 'warm' && now - cur.effectAt < (c.effectMs.warm || 22 * 60 * 1000)) {
    lines.push('胃里暖暖的，舒服——心情也松快了些，没那么馋了。');
  }
  // THIRST-AUTO（2026-09-25）：在家时渴了自动喝（stepThirst 已回血）→ 素材改叙事：
  // 不再是"想喝水"的持续态（那会让她们念叨一下午），而是偶尔提一嘴的已完成动作。
  const outdoors = isOutdoorsNow(now);
  if (cur.value <= (Number(c.drinkAt) || 45) && cur.craving >= (Number(c.cravingAt) || 60)) {
    lines.push(outdoors
      ? '在外面逛得有点渴又有点馋——手边没水，先忍着，回家第一件事就是翻冰箱。'
      : '有点渴又有点馋——比起白水，这时候更想喝点带味的（奶茶/冰可乐那种）。');
  } else if (cur.value <= (Number(c.drinkAt) || 45)) {
    const temp = feelsLikeOf();
    if (outdoors) {
      lines.push('嗓子干得冒烟——在外面没水喝，忍着，顺便惦记一下回家要先灌一杯。');
    } else {
      const hint = temp !== null && temp >= 30 ? '刚灌了一大口冰水' : (temp !== null && temp <= 10 ? '倒了杯温水捧着' : '顺手倒了杯水喝');
      lines.push(`嗓子有点干，${hint}——这是刚做完的事，顺口提一嘴就行，别反复念叨渴。`);
    }
  } else if (cur.craving >= (Number(c.cravingAt) || 60)) {
    lines.push('嘴有点馋，想吃点什么零嘴——零食/奶茶这种念头在脑子里转。');
  }
  if (!lines.length) return null;
  return `【身体状态】${lines.join('')}（这是身体感受不是旁白，自然带出来，别报数值、别解说机制，同一件事别反复说。）`;
}
