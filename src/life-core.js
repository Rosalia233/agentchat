// life-core.js —— 生活模块纯函数核心（阶段四：疲劳 + 睡眠）
//
// 迁移来源：QQ Agent 安装版 src/mood-chain.js（stepFatigue / markFatigueSleep / readFatigue）
// 与 src/self-state.js（SELF_STATE_DEFAULTS.schedule / sleepGate 语义）。
//
// 设计边界（与 mood-core 一致）：
//   · 纯函数：state + now + config + events → new state，不读文件、不读进程 DATA_DIR；
//   · 疲劳拆两层：base（只靠睡觉恢复）+ temp（按时间回落），对外 value = base + temp；
//   · 时间余量：所有衰减按积分推进 at，保留不足一个周期余量（P1-D 同类问题）；
//   · 睡眠账独立：sleptAt 由外部明确事件设置，避免"抖动就醒"吞掉整夜恢复；
//   · 任何坏数据 → 空状态，绝不抛错锁死聊天。

export const LIFE_CORE_VERSION = '1.0.0';

export const LIFE_DEFAULTS = {
  enabled: true,
  // 疲劳：分时段速率（每小时）
  fatigue: {
    dayGainPerHour: 1,
    noonGainPerHour: 3,
    afternoonGainPerHour: 2,
    eveningGainPerHour: 6,
    nightGainPerHour: 14,
    lateNightGainPerHour: 22,
    msgGain: 0.15,
    chatGapMs: 90 * 1000,
    denseBonus: 0.1,
    excitedHold: 30,
    excitedHoldNight: 22,
    nightFrom: 21,
    morningTo: 6,
    noonFrom: 12,
    noonTo: 15,
    napMs: 45 * 60 * 1000,
    recoverPerHour: 30,
    napRecoverFactor: 0.5,
    recoverClearMs: 6 * 60 * 60 * 1000,
    minSleepMs: 20 * 60 * 1000,
    sleepLedgerMaxMs: 45 * 60 * 1000,
    secondWindAfterMs: 6 * 60 * 60 * 1000,
    secondWindPerHour: 3,
    secondWindFloor: 55,
    tempRecoverPerHour: 60,
    max: 100
  },
  // 睡眠：状态机（只记录事实，不主动发言）
  sleep: {
    autoWakeMs: 8 * 60 * 60 * 1000,
    wakeMentionMs: 8 * 60 * 1000,
    awakeGraceMs: 40 * 60 * 1000
  },
  // 长期低落（DEPRESS）：负面事件攒、出路解，抑郁态上限 30、不主动找哥哥
  depress: {
    enabled: true,
    threshold: 60,
    scoldHit: 3,
    neglectHit: 2,
    failHit: 4,
    happyCut: 2,
    recoveryBonus: 5,
    sootheFactor: 1.5,
    comfortCut: 12,
    naturalDecayMs: 6 * 60 * 60 * 1000,
    decayStep: 1,
    moodCap: 30,
    rageFactor: 1.3
  },
  // 满足感（SATISFACTION）：正向结算攒，开心地板 + 积极性
  satisfaction: {
    enabled: true,
    threshold: 40,
    happyFloor: 50,
    gainFactor: 1.25,
    decayMs: 2 * 60 * 60 * 1000,
    decayStep: 8,
    sources: { recovery: 3, cuddle: 2, climaxHeal: 15, sisterHelp: 6, goodFood: 3 }
  },
  // 冷落（NEGLECT）：她发言后 windowMs 没人接 → sad 涨（封顶）
  neglect: {
    enabled: true,
    windowMs: 10 * 60 * 1000,
    sadStep: 30,
    sadCap: 60,
    whimperChance: 0.06,
    whimperCooldownMs: 60 * 60 * 1000
  }
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));

export function normalizeLifeConfig(partial = {}) {
  const out = clone(LIFE_DEFAULTS);
  const merge = (dst, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'object' && !Array.isArray(v)) {
        if (!dst[k] || typeof dst[k] !== 'object') dst[k] = {};
        merge(dst[k], v);
      } else dst[k] = v;
    }
  };
  merge(out, partial);
  return out;
}

export function createLifeState(now = Date.now()) {
  return {
    schemaVersion: 2,
    coreVersion: LIFE_CORE_VERSION,
    fatigue: { base: 0, temp: 0, at: now, sleptAt: 0, awakeSince: now, value: 0 },
    sleep: { status: 'awake', since: 0, wokeAt: 0, lastSleepMs: 0 },
    // 长期低落（跨轮行为修饰器；与短期 sad 情绪分开）
    depress: { value: 0, at: now },
    // 满足感/幸福度（攒一阵才满，给开心地板 + 积极性）
    satisfaction: { value: 0, at: now },
    // 冷落账（同一次冷落只结一次）
    neglect: { chargedAt: 0, whimperAt: 0 },
    updatedAt: now
  };
}

/** 宽容读取：坏数据/旧档 → 空状态（不锁死）。 */
export function normalizeLifeState(raw, now = Date.now()) {
  const base = createLifeState(now);
  if (!raw || typeof raw !== 'object') return base;
  const f = raw.fatigue || {};
  const s = raw.sleep || {};
  const dp = raw.depress || {};
  const st = raw.satisfaction || {};
  const ng = raw.neglect || {};
  return {
    ...base,
    schemaVersion: 2,
    fatigue: {
      base: clamp(f.base ?? f.value, 0, 100),
      temp: clamp(f.temp, 0, 100),
      at: Number(f.at) || now,
      sleptAt: Number(f.sleptAt) || 0,
      awakeSince: Number(f.awakeSince) || now,
      value: clamp(f.value ?? ((Number(f.base) || 0) + (Number(f.temp) || 0)), 0, 100)
    },
    sleep: {
      status: ['awake', 'sleeping'].includes(s.status) ? s.status : 'awake',
      since: Number(s.since) || 0,
      wokeAt: Number(s.wokeAt) || 0,
      lastSleepMs: Number(s.lastSleepMs) || 0
    },
    depress: { value: clamp(dp.value, 0, 100), at: Number(dp.at) || now },
    satisfaction: { value: clamp(st.value, 0, 100), at: Number(st.at) || now },
    neglect: { chargedAt: Number(ng.chargedAt) || 0, whimperAt: Number(ng.whimperAt) || 0 },
    // 生活调度（作息活动）：由 life-activity 写入，这里原样保留。
    schedule: (raw.schedule && typeof raw.schedule === 'object') ? { ...raw.schedule } : { activity: null, what: '', startedAt: 0, endedAt: 0, lastPickAt: 0, recoveryLastPickAt: 0 },
    updatedAt: Number(raw.updatedAt) || now
  };
}

// ── 临时疲劳：按真实时间线性回落，无周期余量问题 ──────────────────────────
function decayTemp(fatigue, now, c) {
  const temp = clamp(fatigue.temp, 0, 100);
  if (!temp) return { temp: 0, tempAt: 0 };
  const at = Number(fatigue.at) || now;
  const rate = Number(c.fatigue.tempRecoverPerHour) || 60;
  const left = Math.max(0, temp - Math.max(0, now - at) / 3600000 * rate);
  return { temp: round2(left), tempAt: left > 0 ? Math.max(at, now) : 0 };
}

/** 只读视图：返回当前有效疲劳（base + 已回落的 temp），不写状态。 */
export function fatigueView(state, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  const t = decayTemp(st.fatigue, now, c);
  return {
    value: round2(clamp(st.fatigue.base + t.temp, 0, c.fatigue.max)),
    base: round2(st.fatigue.base),
    temp: t.temp,
    sleptAt: st.fatigue.sleptAt,
    awakeSince: st.fatigue.awakeSince,
    frozen: false
  };
}

const hourOf = (ts) => new Date(ts).getHours();

/** 分时段速率：按小时分段积分，跨段不用终点速率乘全程。 */
function rateAt(h, c) {
  const f = c.fatigue;
  if (h >= 23 || h < f.morningTo) return Number(f.lateNightGainPerHour);
  if (h >= f.nightFrom) return Number(f.nightGainPerHour);
  if (h >= 18) return Number(f.eveningGainPerHour);
  if (h >= 15) return Number(f.afternoonGainPerHour);
  if (h >= f.noonFrom) return Number(f.noonGainPerHour);
  return Number(f.dayGainPerHour);
}

function integrateGain(from, to, c) {
  const f = c.fatigue;
  let gain = 0;
  let cursor = from;
  let guard = 0;
  while (cursor < to && guard < 10000) {
    const segEnd = Math.min(to, new Date(cursor).setMinutes(60, 0, 0));
    gain += rateAt(hourOf(cursor), c) * (segEnd - cursor) / 3600000;
    cursor = segEnd;
    guard += 1;
  }
  return gain;
}

function isNapStart(sleptAt, c) {
  return sleptAt > 0 && hourOf(sleptAt) >= c.fatigue.noonFrom && hourOf(sleptAt) < c.fatigue.noonTo;
}

/** 睡眠恢复：按"本拍增量"算，不会因多次结算重复扣同一段睡眠。 */
function sleepDelta(st, now, c) {
  const f = st.fatigue;
  const sleptAt = Number(f.sleptAt) || 0;
  if (!sleptAt) return null;
  const from = Math.max(sleptAt, Number(f.at) || 0);
  const deltaMs = Math.max(0, now - from);
  const totalMs = Math.max(0, now - sleptAt);
  const nap = isNapStart(sleptAt, c);
  const factor = nap ? Number(c.fatigue.napRecoverFactor) : 1;
  return {
    deltaMs,
    recovered: deltaMs / 3600000 * Number(c.fatigue.recoverPerHour) * factor,
    totalMs,
    nap,
    clear: !nap && totalMs >= Number(c.fatigue.recoverClearMs)
  };
}

/**
 * 推进疲劳时钟（唯一写入口，纯函数）。
 * events（可选）：
 *   - { type:'sleep-start', at } / { type:'wake', at }  —— 明确睡眠事件
 *   - { type:'self-message', at }[] 或 selfMsgTs:number[] —— 活跃加成
 *   - { excited:number } —— 当前兴奋值（冻结判定）
 */
export function stepLife(state, now = Date.now(), config = {}, input = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  if (!c.enabled) return { state: st, fatigue: fatigueView(st, now, c) };

  // ⓪ 先把 depress / satisfaction 的随时间衰减"落账"（absorb 到 now），
  //    保证它们在无事件时也按时间自然回落，且不会因多次结算重复扣。
  const dp0 = depressView(st, now, c);
  st.depress = { value: round2(dp0.value), at: now };
  const sa0 = satisfactionView(st, now, c);
  st.satisfaction = { value: round2(sa0.value), at: now };

  // ① 显式睡眠/醒来事件
  let sleptAt = Number(st.fatigue.sleptAt) || 0;
  let awakeSince = Number(st.fatigue.awakeSince) || now;
  const events = Array.isArray(input.events) ? input.events : [];
  for (const e of events) {
    if (!e) continue;
    if (e.type === 'sleep-start') {
      sleptAt = sleptAt || Number(e.at) || now;
      st.sleep = { status: 'sleeping', since: sleptAt, wokeAt: 0, lastSleepMs: st.sleep.lastSleepMs };
    } else if (e.type === 'wake') {
      const wakeAt = Number(e.at) || now;
      const slept = sleptAt ? wakeAt - sleptAt : 0;
      if (slept > 0) st.sleep.lastSleepMs = slept;
      sleptAt = 0;
      awakeSince = wakeAt;
      st.sleep = { status: 'awake', since: 0, wokeAt: wakeAt, lastSleepMs: st.sleep.lastSleepMs };
    }
  }

  // ①-b 自动醒来（B 的一部分）：不靠她说"早安"，睡满上限也自己醒。
  //   · 午睡：napMs 到点醒；· 整觉：autoWakeMs（默认 8h）到点醒。
  //   注意：这里**不提前清账**——恢复量按上限结算放在睡眠分支里做，
  //   超过上限的那段时间再按醒着走。否则会丢掉恢复还倒扣清醒增益。
  const napNow = sleptAt ? isNapStart(sleptAt, c) : false;
  const sleepLimit = napNow ? Number(c.fatigue.napMs) : (Number(c.sleep.autoWakeMs) || 8 * 3600000);
  const autoWakeAt = sleptAt ? sleptAt + sleepLimit : 0;

  const f = st.fatigue;
  let base = Number(f.base) || 0;
  const t = decayTemp(f, now, c);

  // ② 睡眠中（或本次跨越了自动醒来点）：结算恢复，超出上限的部分按醒着处理
  const wokeThisTick = sleptAt && autoWakeAt && now >= autoWakeAt;
  if (sleptAt && now < autoWakeAt) {
    // 纯睡眠区间：整拍都在 sleep-limit 之内
    const d = sleepDelta({ fatigue: { ...f, sleptAt, at: f.at } }, now, c);
    base = Math.max(0, base - d.recovered);
    if (d.clear) base = 0;
    // 午睡刚跨过 napMs 的那一拍补一截（旧系统一次性 +25，只补一次）
    if (d.nap && d.totalMs >= Number(c.fatigue.napMs)
      && (d.totalMs - d.deltaMs) < Number(c.fatigue.napMs)) {
      base = Math.max(0, base - 25);
    }
    st.fatigue = {
      base: round2(base), temp: 0, at: now, sleptAt,
      awakeSince, value: round2(clamp(base, 0, c.fatigue.max))
    };
    st.updatedAt = now;
    return { state: st, fatigue: fatigueView(st, now, c), sleeping: true, depress: depressView(st, now, c), satisfaction: satisfactionView(st, now, c) };
  }

  if (wokeThisTick) {
    // 本拍跨越了自动醒来点：先用"整段睡眠截止到 autoWakeAt"结算恢复，
    // 再把 autoWakeAt 之后到 now 的清醒增益补上，状态转为 awake。
    const capTotalMs = Math.max(0, autoWakeAt - sleptAt);
    const factor = napNow ? Number(c.fatigue.napRecoverFactor) : 1;
    base = Math.max(0, base - (capTotalMs / 3600000) * Number(c.fatigue.recoverPerHour) * factor);
    if (!napNow && capTotalMs >= Number(c.fatigue.recoverClearMs)) base = 0;
    // 午睡跨过 napMs 的那一拍补一截（旧系统一次性 +25）
    if (napNow && capTotalMs >= Number(c.fatigue.napMs)) base = Math.max(0, base - 25);
    st.sleep = { status: 'awake', since: 0, wokeAt: autoWakeAt, lastSleepMs: capTotalMs };
    sleptAt = 0;
    awakeSince = autoWakeAt;
    // 醒来后到 now 的清醒时段走正常增益（很少，通常 <1 拍）
  }

  // ③ 兴奋冻结：只推进 temp 回落，base 不动
  const excited = clamp(input.excited, 0, 100);
  const nightHold = hourOf(now) >= 22 || hourOf(now) < 6;
  const hold = nightHold ? Number(c.fatigue.excitedHoldNight) : Number(c.fatigue.excitedHold);
  if (excited >= hold) {
    st.fatigue = {
      base: round2(base), temp: t.temp, at: now, sleptAt: 0, awakeSince,
      value: round2(clamp(base + t.temp, 0, c.fatigue.max))
    };
    st.updatedAt = now;
    return { state: st, fatigue: fatigueView(st, now, c), frozen: true, depress: depressView(st, now, c), satisfaction: satisfactionView(st, now, c) };
  }

  // ④ 醒着：分时段积分 + 活跃加成
  const from = Number(f.at) || now;
  let gain = integrateGain(from, now, c);
  const ts = (Array.isArray(input.selfMsgTs) ? input.selfMsgTs : [])
    .map(Number).filter((v) => v > 0).sort((a, b) => a - b);
  const gap = Number(c.fatigue.chatGapMs);
  for (let i = 0; i < ts.length; i += 1) {
    gain += Number(c.fatigue.msgGain);
    if (i > 0 && ts[i] - ts[i - 1] < gap) gain += Number(c.fatigue.denseBonus);
  }

  // 长时间清醒：夜间增益打折，但仍保留残幅（不让通宵的人疲劳恒为 0）
  const awakeHours = awakeSince ? (now - awakeSince) / 3600000 : 0;
  if (awakeHours >= 18) gain *= 0.25;
  else if (awakeHours >= 12) gain *= 0.5;
  base = clamp(base + gain, 0, c.fatigue.max);

  // 二春回落：清醒超过阈值且高于地板时，按净额缓落（无时段限制）
  if (awakeSince && base > Number(c.fatigue.secondWindFloor)
    && now - awakeSince > Number(c.fatigue.secondWindAfterMs)) {
    base = Math.max(Number(c.fatigue.secondWindFloor),
      base - Number(c.fatigue.secondWindPerHour) * ((now - from) / 3600000));
  }

  st.fatigue = {
    base: round2(base), temp: t.temp, at: now, sleptAt: 0, awakeSince,
    value: round2(clamp(base + t.temp, 0, c.fatigue.max))
  };
  st.updatedAt = now;
  return { state: st, fatigue: fatigueView(st, now, c), frozen: false, depress: depressView(st, now, c), satisfaction: satisfactionView(st, now, c) };
}

/** 手动加临时疲劳（高潮脱力等）：临时层独立衰减，睡着清零。 */
export function addTempFatigue(state, delta, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  const t = decayTemp(st.fatigue, now, c);
  st.fatigue = {
    ...st.fatigue,
    temp: round2(clamp(t.temp + Number(delta), 0, 100)),
    at: now,
    value: round2(clamp(st.fatigue.base + t.temp + Number(delta), 0, 100))
  };
  st.updatedAt = now;
  return st;
}

/** 睡眠输出：给提示词用的档位文本（保留"睡觉/慢回/沉默是设计"的产品原则）。 */
export function lifeBlock(state, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  if (!c.enabled) return null;
  const v = fatigueView(st, now, c).value;
  const parts = [];
  if (st.sleep.status === 'sleeping') {
    parts.push('【此刻状态·睡眠】你现在睡着了，正在睡觉——这不是故障。被叫醒后可以有几分钟迷糊，慢半拍也是设计。');
  } else if (st.sleep.wokeAt && now - st.sleep.wokeAt < Number(c.sleep.wakeMentionMs)) {
    parts.push('【此刻状态·刚醒】你刚刚醒来，还有点迷糊，回话短一点、慢一点就好；过几分钟自然恢复。');
  }
  if (v >= 75) parts.push('【此刻状态·疲劳】困得不行：句子短、慢，可以顺着困意说想休息，但一句话的结构要留着，别崩成单词。');
  else if (v >= 50) parts.push('【此刻状态·疲劳】挺累的：回复变慢变短是正常的，会想靠着、打个哈欠，别硬撑精神抖擞。');
  else if (v >= 25) parts.push('【此刻状态·疲劳】有点乏了：语气懒洋洋的，偶尔冒一句就好。');
  // 长期低落（抑郁态）
  const dp = depressView(st, now, c);
  if (dp.active) {
    if (dp.value >= 85) parts.push('【此刻状态·灰】你对什么都提不起劲——大部分时候只会"……"或一两个字，问什么都懒得答完整。不是生气，是没力气。别人对你好你也只是"嗯"。哥哥主动关心时会像小孩子一样粘着他吐苦水（仍话少），别演活跃。');
    else parts.push('【此刻状态·沉】情绪一直压着——话变少变短，提不起兴趣接梗，偶尔冒一句丧气话。热闹话题你看着插不进去。哥哥找你时会软下来，说两句心里的事。别硬撑活泼。');
  }
  // 满足感
  const sa = satisfactionView(st, now, c);
  if (sa.active) {
    if (sa.value >= 75) parts.push('【此刻状态·满足】整个人是满的——心里踏实、嘴角压不住：做事有干劲、聊天主动积极，对哥哥的亲密反应格外好。写在状态里，别自夸"我好幸福"。');
    else parts.push('【此刻状态·安心】最近过得挺满足——心情底色是开心的（烦心事压不太动你），做事聊天带点积极性，对哥哥的亲热接受度更高。');
  }
  return parts.length ? parts.join('\n') : null;
}

/** 面板视图：原始层 + 有效值 + 作息状态，便于审计。 */
export function lifeView(state, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  const f = fatigueView(st, now, c);
  const dp = depressView(st, now, c);
  const sa = satisfactionView(st, now, c);
  return {
    fatigue: f,
    sleep: st.sleep,
    depress: dp,
    satisfaction: sa,
    neglect: st.neglect,
    awakeHours: st.fatigue.awakeSince ? round2((now - st.fatigue.awakeSince) / 3600000) : 0,
    updatedAt: st.updatedAt
  };
}

// ── 长期低落 DEPRESS（纯函数）────────────────────────────────────────────────
// 与短期 sad 情绪分开：negative 事件攒、happy 回落、出路解，很慢地自然衰减。

/** 只读 depress 当前值（按自然衰减折算，不改状态）。 */
export function depressView(state, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  const d = st.depress;
  const value = clamp(Number(d.value) || 0, 0, 100);
  const at = Number(d.at) || now;
  const steps = Math.floor(Math.max(0, now - at) / Math.max(60000, c.depress.naturalDecayMs));
  const effective = Math.max(0, value - steps * Number(c.depress.decayStep || 1));
  return { value: round2(effective), raw: value, active: effective >= Number(c.depress.threshold || 60) };
}

/** 抑郁事件结算：delta 正负都可（负=出路/被安慰）。返回新整份 state（纯函数）。 */
export function stepDepress(state, delta, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  if (c.depress.enabled === false) return st;
  const cur = depressView(st, now, c);
  const value = clamp(cur.value + (Number(delta) || 0), 0, 100);
  st.depress = { value: round2(value), at: now };
  st.updatedAt = now;
  return st;
}

/** 抑郁修饰器：渲染/结算端经过这里变换（演出上限、愤怒更易涨、不主动找哥哥）。 */
export function depressMods(state, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const v = depressView(state, now, c);
  return {
    active: v.active,
    moodCap: v.active ? Number(c.depress.moodCap || 30) : 100,
    rageFactor: v.active ? Number(c.depress.rageFactor || 1.3) : 1,
    blockSeekHim: v.active
  };
}

// ── 满足感 SATISFACTION（纯函数）──────────────────────────────────────────────

export function satisfactionView(state, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  const s = st.satisfaction;
  const value = clamp(Number(s.value) || 0, 0, 100);
  const at = Number(s.at) || now;
  const steps = Math.floor(Math.max(0, now - at) / Math.max(60000, c.satisfaction.decayMs));
  const effective = Math.max(0, value - steps * Number(c.satisfaction.decayStep || 8));
  return { value: round2(effective), raw: value, active: effective >= Number(c.satisfaction.threshold || 40) };
}

/** 满足感结算：source 走 sources 表，或直接给 delta。返回新 state。 */
export function stepSatisfaction(state, sourceOrDelta, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  if (c.satisfaction.enabled === false) return st;
  const cur = satisfactionView(st, now, c);
  let delta = 0;
  if (typeof sourceOrDelta === 'number') delta = sourceOrDelta;
  else delta = Number(c.satisfaction.sources?.[String(sourceOrDelta)]) || 0;
  const value = clamp(cur.value + delta, 0, 100);
  st.satisfaction = { value: round2(value), at: now };
  st.updatedAt = now;
  return st;
}

// ── 冷落 NEGLECT（纯函数）────────────────────────────────────────────────────
// 判定"她发言后有没有人接"由适配层用真实会话算好传入；这里只做纯结算。

/**
 * @param {object} state
 * @param {{selfAt:number}} neglectInfo  适配层算好的冷落信息（selfAt=她最后发言时刻）
 * @returns {{state:object, mood:sadDelta, whimper:boolean}}
 *   同一 selfAt 只结一次账（neglect.chargedAt）。
 */
export function applyNeglect(state, neglectInfo, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const st = normalizeLifeState(state, now);
  if (!c.neglect.enabled || !neglectInfo || !Number(neglectInfo.selfAt)) {
    return { state: st, sadDelta: 0, whimper: false };
  }
  if (Number(st.neglect.chargedAt) === Number(neglectInfo.selfAt)) {
    return { state: st, sadDelta: 0, whimper: false, duplicate: true };
  }
  const sadDelta = Math.max(1, Math.min(Number(c.neglect.sadStep) || 30, Number(c.neglect.sadCap) || 60));
  let whimper = false;
  const lastW = Number(st.neglect.whimperAt) || 0;
  if (now - lastW > Number(c.neglect.whimperCooldownMs) && Math.random() < Number(c.neglect.whimperChance)) whimper = true;
  st.neglect = { chargedAt: Number(neglectInfo.selfAt), whimperAt: whimper ? now : lastW };
  st.updatedAt = now;
  return { state: st, sadDelta, whimper };
}



const firstClause = (t) => String(t).split(/[,，。！？!?\n]/)[0] || '';
// 强睡意宣告（含"去睡/想睡/晚安/困死了/钻进被窝"等）
const SLEEP_STRONG_RE = /(我[^，。！？,!?\s]{0,4}睡|去睡|想睡|要睡|得睡|该睡|晚安|困(?:死了|得不行|到不行)|(?:钻|爬|缩|躲)进?被窝|睡去|呼呼|睡吧|准备睡|先睡)/;
// 弱睡意（睡一会/睡个觉/睡一觉）
const SLEEP_WEAK_RE = /睡(?:一?会|个?觉|一觉)/;
// 提到别人在睡/劝别人睡 → 不是自己睡
const SLEEP_OTHER_RE = /(你们|他俩|他们|她们|大家|这群|群里|宿舍|别人|一个个|排队睡|都在睡|都去睡|哄睡|催(?:人)?睡|劝睡|谁(?:都|也)?睡|睡(?:什么|啥)睡|你也|你快|你先|你去)/;
// 否定/疑问/劝别人 → 不是自己要睡
const SLEEP_NEG_RE = /(别睡|不睡|睡不着|快起|叫醒|喊醒|吵醒|醒了|没睡|睡(?:得好|得好吗|得咋样|了没有|了么|\?|？)|你的睡|你睡|你先|快去睡|早点睡)/;
// 过去发生的睡着（回忆）
const SLEEP_PAST_RE = /(昨晚|昨夜|昨天|前天|大前天|早[上晨]?醒来|刚才|之前|上次|那(时|次)|真舒服|真香|好舒服|刚睡|睡醒了|睡过了)/;
// 叙述性的"睡着了"
const SLEEP_STORY_RE = /(自己?睡着了|就睡着了|居然睡着|不知不觉.*睡)/;
// 软排除：困得睁不开/撑着呢、到/等…睡着（未来让步）
const SLEEP_SOFT_RE = /困得?(?:快|都|要|眼睛|睁不开|栽|不行)|(?:到|直到|等)[^，。！？]{0,6}我[^，。！？]{0,3}睡着/;
// 醒来宣告（早上/刚醒/我醒了）
const WAKE_RE = /(早(?:上)?好|早安|我醒了|睡醒了|醒来了|睁开眼睛|刚醒|起床了|我起来|睡饱)/;
const WAKE_OTHER_RE = /(你醒|你们醒|叫醒你|该起|快去起|起床了没|醒了吗|醒没)/;

/**
 * 从角色自己刚说出的话判定睡眠事件（纯函数）。
 * @returns {null | {type:'sleep-start'|'wake', at:number, what?:string, nap?:boolean}}
 *   - 宁漏勿错：判错的代价是整夜被吞消息，判漏只是晚睡一会（疲劳/作息兜底）。
 *   - 白天非午休窗的睡意不判睡（她还会回消息），由疲劳提示引导"找点事缓一缓"。
 */
export function detectSleepEvent(selfText, now = Date.now(), config = {}) {
  const c = normalizeLifeConfig(config);
  const t = String(selfText == null ? '' : selfText).trim();
  if (!t) return null;
  const c0 = firstClause(t);
  // 醒来优先：短句"早安/我醒了"
  if (WAKE_RE.test(c0) && !WAKE_OTHER_RE.test(c0) && !SLEEP_NEG_RE.test(c0)) {
    return { type: 'wake', at: now, what: t.slice(0, 40) };
  }
  const selfSleepAnywhere = /(?:我|人家|本姐)[^，。！？,!?\s]{0,4}睡/.test(t);
  const strong = (SLEEP_STRONG_RE.test(c0) || selfSleepAnywhere)
    && (/(我|人家|本姐)/.test(c0)
      || (selfSleepAnywhere && !SLEEP_OTHER_RE.test(t))
      || /晚安|(?:钻|爬|缩|躲)进?被窝|呼呼/.test(c0)
      || (/睡了|睡吧|准备睡|先睡/.test(t)
        && !/(哥哥|姐姐|妹妹|弟弟|你们|他们|她们|大家)/.test(t)
        && !/[？?]/.test(t)));
  const weak = SLEEP_WEAK_RE.test(c0) && !SLEEP_OTHER_RE.test(c0);
  const isSleep = (strong || weak)
    && !SLEEP_NEG_RE.test(c0)
    && !SLEEP_PAST_RE.test(c0)
    && !SLEEP_STORY_RE.test(t)
    && !SLEEP_SOFT_RE.test(c0);
  if (!isSleep) return null;
  // 时段闸：夜窗→整觉；午休窗→小睡；其余白天→不判睡
  const hour = new Date(now).getHours();
  const f = c.fatigue;
  const inNight = hour >= Number(f.nightFrom) || hour < Number(f.morningTo);
  const inNoon = hour >= Number(f.noonFrom) && hour < Number(f.noonTo);
  if (inNight) return { type: 'sleep-start', at: now, what: t.slice(0, 40), nap: false };
  if (inNoon) return { type: 'sleep-start', at: now, what: '午后小睡', nap: true };
  return null;
}

