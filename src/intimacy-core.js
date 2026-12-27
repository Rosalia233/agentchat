// intimacy-core.js —— 亲密状态纯函数核心（阶段四：love 情爱 / lust 性欲 / arousal 色色兴奋）
//
// 迁移来源：QQ Agent 安装版 src/mood-chain.js（LOVE_DEFAULTS / LUST_DEFAULTS /
// AROUSAL_DEFAULTS 及 stepLove/stepLust/stepArousal/climaxResolve + 各 Block）。
//
// 设计边界（与 mood-core / life-core 一致）：
//   · 纯函数：state + now + config + input → new state，不读文件；
//   · 时间余量：衰减按"已消费周期"推进 at，保留不足一个周期余量；
//   · love 与 lust 分工：love=当下这场累计（高潮清空）；lust=跨场景底噪（被满足后回落）；
//   · arousal 双阈值高潮：arousal 与 love 都到线 → 强制高潮；
//   · 场景由外部显式标记（activeScene / sceneStartAt），不在场景内只衰减不涨；
//   · 坏数据 → 空状态，绝不抛错。
//
// 说明：不迁移 kink 分档表 / owner-health / solo / soloVoice —— 那些属于独立子系统，
// 与本核心只通过事件（高潮）耦合，后续单独评估。这里保留旧配置的 kinkWords/kinkBonus 语义。

export const INTIMACY_CORE_VERSION = '1.0.0';

export const INTIMACY_DEFAULTS = {
  enabled: true,
  max: 100,
  love: {
    enabled: true,
    baseGain: 8,
    fastGainMs: 20000,
    fastFactor: 1.5,
    kinkBonus: 3,
    kinkWords: '打屁股 扇屁股 拍屁股 惩罚 调教 绑 命令 跪',
    climaxWords: '要去了 去了 好爽 受不住了 顶不住了 坏掉了 要到了 到了 要不行了 射精 射出来 射了 射进 内射 高潮',
    climaxKeepAfter: 0.15,   // 最近密集高潮时保留
    climaxKeepLong: 0.35,    // 很久没高潮时保留
    denseClimaxMs: 6 * 60 * 60 * 1000,
    passiveDecayMs: 60 * 60 * 1000,
    passiveDecayStep: 10,
    refractoryMs: 45 * 60 * 1000,
    refractoryGainFactor: 0.25,
    tempoAccelAfterMin: 12,
    tempoAccelStepMin: 6,
    tempoAccelMaxFactor: 1.5
  },
  lust: {
    enabled: true,
    step: 10,
    lightStep: 3,
    intimateWords: '亲亲 亲一口 摸摸 摸头 蹭蹭 抱抱 搂 抱紧 贴贴 咬 捏脸 膝枕 挽手 亲嘴 深吻 吻你 舔你 插入 肉棒 小穴 奶子 乳头 乳尖 阴蒂 射精 射出来 射进 内射 高潮 抽插 口交 自慰 吃奶 欧派 巨乳 屁股 臀瓣 淫水 湿透 震动棒 跳蛋 舌吻 舔 吸 插进 色色 涩涩 做爱 爱爱 啪啪 骑上来 坐上来 夹紧',
    lightWords: '碰 揉 头发 靠肩 牵手',
    threshold: 60,
    eagerThreshold: 85,
    satisfyKeep: 0.3,
    refractoryMs: 45 * 60 * 1000,
    saturateAt: 85,
    saturateFactor: 0.5,
    decayMs: 3 * 60 * 60 * 1000,
    decayStep: 15,
    overCapDecayMul: 2,
    overCapMax: 200
  },
  arousal: {
    enabled: true,
    threshold: 90,
    nearGap: 15,
    stepPerRound: 10,
    fastFactor: 1.3,
    fastGainMs: 20 * 1000,
    decayMs: 10 * 60 * 1000,
    decayStep: 10,
    climaxFatigue: 50,
    climaxRefractoryMs: 45 * 60 * 1000,
    tempoAccelAfterMin: 12,
    tempoAccelStepMin: 6,
    tempoAccelMaxFactor: 1.5,
    afterglowMs: 60 * 60 * 1000,
    afterglowGainFactor: 1.3
  },
  sensitive: {
    enabled: true,
    zones: []
  }
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
const splitWords = (csv) => String(csv || '').split(/[\s,，、]+/).filter(Boolean);
const hasWord = (t, csv) => splitWords(csv).some((w) => String(t || '').includes(w));

export function matchSensitiveZones(text, zones = []) {
  const src = String(text || '');
  if (!src || !Array.isArray(zones) || !zones.length) return [];
  const hits = [];
  const seen = new Set();
  for (const z of zones) {
    if (!z || typeof z !== 'object') continue;
    const label = String(z.label || '').trim();
    const pattern = String(z.pattern || '').trim();
    if (!label || !pattern || seen.has(label)) continue;
    let matched = false;
    try {
      matched = new RegExp(pattern).test(src);
    } catch {
      matched = splitWords(pattern).some((w) => src.includes(w));
    }
    if (matched) {
      seen.add(label);
      hits.push({
        label,
        arousalBonus: Math.max(0, Number(z.arousalBonus) || 0),
        loveBonus: Math.max(0, Number(z.loveBonus) || 0),
        lustBonus: Math.max(0, Number(z.lustBonus) || 0),
      });
    }
  }
  return hits;
}

export function normalizeIntimacyConfig(partial = {}) {
  const out = clone(INTIMACY_DEFAULTS);
  const merge = (dst, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'object' && !Array.isArray(v)) { if (!dst[k] || typeof dst[k] !== 'object') dst[k] = {}; merge(dst[k], v); }
      else dst[k] = v;
    }
  };
  merge(out, partial);
  return out;
}

export function createIntimacyState(now = Date.now()) {
  return {
    schemaVersion: 1,
    coreVersion: INTIMACY_CORE_VERSION,
    love: { value: 0, at: now, climaxAt: 0 },
    lust: { value: 0, at: now, satisfiedAt: 0 },
    arousal: { value: 0, at: now, climaxAt: 0 },
    updatedAt: now
  };
}

export function normalizeIntimacyState(raw, now = Date.now()) {
  const base = createIntimacyState(now);
  if (!raw || typeof raw !== 'object') return base;
  const l = raw.love || {}, lu = raw.lust || {}, ar = raw.arousal || {};
  return {
    ...base,
    love: { value: clamp(l.value, 0, 100), at: Number(l.at) || now, climaxAt: Number(l.climaxAt) || 0 },
    lust: { value: clamp(lu.value, 0, 200), at: Number(lu.at) || now, satisfiedAt: Number(lu.satisfiedAt) || 0 },
    arousal: { value: clamp(ar.value, 0, 100), at: Number(ar.at) || now, climaxAt: Number(ar.climaxAt) || 0 },
    updatedAt: Number(raw.updatedAt) || now
  };
}

// ── 只读视图（含被动衰减，无副作用）────────────────────────────────────────
export function loveView(state, now = Date.now(), config = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  const l = st.love;
  let value = clamp(l.value, 0, 100);
  const decayMs = Math.max(60000, Number(c.love.passiveDecayMs));
  const steps = Math.floor(Math.max(0, now - (Number(l.at) || now)) / decayMs);
  if (steps > 0) value = Math.max(0, value - steps * Math.max(1, Number(c.love.passiveDecayStep)));
  return { value: round2(value), climaxAt: l.climaxAt };
}

export function lustView(state, now = Date.now(), config = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  const l = st.lust;
  let value = clamp(l.value, 0, 200);
  const decayMs = Math.max(60000, Number(c.lust.decayMs));
  const decayStep = Number(c.lust.decayStep) || 15;
  const overMul = Number(c.lust.overCapDecayMul) || 2;
  let steps = Math.floor(Math.max(0, now - (Number(l.at) || now)) / decayMs);
  if (steps > 0 && value > 100) {
    const over = value - 100;
    const per = decayStep * overMul;
    const cut = Math.min(over, steps * per);
    value -= cut;
    steps -= Math.ceil(cut / per);
  }
  if (steps > 0) value = Math.max(0, Math.min(100, value) - steps * decayStep);
  const hint = value >= Number(c.lust.eagerThreshold) ? 'eager' : value >= Number(c.lust.threshold) ? 'wanting' : null;
  return { value: round2(value), hint, satisfiedAt: l.satisfiedAt };
}

export function arousalView(state, now = Date.now(), config = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  const a = st.arousal;
  let value = clamp(a.value, 0, 100);
  const steps = Math.floor(Math.max(0, now - (Number(a.at) || now)) / Math.max(60000, Number(c.arousal.decayMs)));
  if (steps > 0) value = Math.max(0, value - steps * Math.max(1, Number(c.arousal.decayStep)));
  return { value: round2(value), climaxAt: a.climaxAt };
}

function tempoFactor(config, sceneStartAt, now) {
  const after = Number(config.tempoAccelAfterMin) || 0;
  if (!(after > 0) || !(sceneStartAt > 0)) return 1;
  const sceneMin = (now - sceneStartAt) / 60000;
  if (sceneMin <= after) return 1;
  const steps = Math.floor((sceneMin - after) / (Number(config.tempoAccelStepMin) || 6));
  return Math.min(Number(config.tempoAccelMaxFactor) || 2, 1 + steps);
}

/**
 * 场景推进（每轮）：更新 love 与 arousal。返回新 state + 本轮事件。
 * @param {object} input { activeScene, msgGapMs, texts, sceneStartAt, now }
 *  - texts：本轮入站/她说的文本（用于性癖词、高潮词判定）；仅 activeScene 时涨。
 *  - 高潮判定（双阈值）：arousal~judge ≥ threshold 且 love ≥ min(threshold,100)。
 */
export function stepScene(state, now = Date.now(), config = {}, input = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  const events = [];
  if (!c.enabled) {
    // 总开关关闭：不推进任何值，视图按 0 处理（不读旧账）
    const zero = { value: 0 };
    return { state: st, love: { value: 0 }, lust: { value: 0, hint: null }, arousal: { value: 0 }, events };
  }
  const cap = st.love;
  const active = input.activeScene === true;
  const passiveHeat = input.passiveHeat === true;
  const heavyStim = input.heavyStim === true;
  const msgGapMs = Number(input.msgGapMs) || 0;
  const texts = Array.isArray(input.texts) ? input.texts.join(' ') : String(input.texts || '');
  const sceneStartAt = Number(input.sceneStartAt) || 0;
  const hitZones = (active && c.sensitive?.enabled !== false)
    ? matchSensitiveZones(texts, c.sensitive?.zones)
    : [];
  const zoneLoveBonus = Math.min(36, hitZones.reduce((s, z) => s + z.loveBonus, 0));
  const zoneArousalBonus = Math.min(40, hitZones.reduce((s, z) => s + z.arousalBonus, 0));

  // ---- love ----
  let loveVal = loveView(st, now, c).value;
  let climaxAt = Number(cap.climaxAt) || 0;
  let loveClimax = false;
  let judge = loveVal;
  if (active) {
    const refractory = now - climaxAt < Number(c.love.refractoryMs);
    const rf = refractory ? Number(c.love.refractoryGainFactor) : 1;
    let gain = passiveHeat
      ? Math.max(4, Math.round(Number(c.love.baseGain) * 0.45 * rf))
      : Math.max(0, Number(c.love.baseGain)) * rf;
    if (!passiveHeat && msgGapMs > 0 && msgGapMs < Number(c.love.fastGainMs)) gain = Math.round(gain * Number(c.love.fastFactor));
    if (!passiveHeat) gain = Math.round(gain * tempoFactor(c.love, sceneStartAt, now));
    if (heavyStim) gain += 10;
    if (hasWord(texts, c.love.kinkWords)) gain += Math.max(0, Number(c.love.kinkBonus));
    gain += passiveHeat ? Math.round(zoneLoveBonus * 0.65) : zoneLoveBonus;
    const rawLove = Math.min(100, loveVal + gain);
    // 旁观被动升温上限停在 75，不靠只看别人做就直接突破高潮阈值
    loveVal = passiveHeat ? Math.max(loveVal, Math.min(75, rawLove)) : rawLove;
    judge = loveVal;
  }

  // ---- arousal ----
  let arVal = arousalView(st, now, c).value;
  let arClimaxAt = Number(st.arousal.climaxAt) || 0;
  let arJudge = arVal;
  if (active) {
    let gain = passiveHeat
      ? Math.max(5, Math.round(Number(c.arousal.stepPerRound) * 0.5))
      : Math.max(0, Number(c.arousal.stepPerRound));
    if (!passiveHeat && msgGapMs > 0 && msgGapMs < Number(c.arousal.fastGainMs)) gain = Math.round(gain * Number(c.arousal.fastFactor));
    if (!passiveHeat) gain = Math.round(gain * tempoFactor(c.arousal, sceneStartAt, now));
    // 余热窗加成
    const lastClimaxAt = arClimaxAt;
    if (lastClimaxAt && now - lastClimaxAt < Number(c.arousal.afterglowMs)) {
      gain = Math.round(gain * (Number(c.arousal.afterglowGainFactor) || 1.3));
    }
    if (heavyStim) gain += 12;
    gain += passiveHeat ? Math.round(zoneArousalBonus * 0.65) : zoneArousalBonus;
    const rawJudge = Math.min(130, arVal + gain);
    const rawVal = Math.min(100, arVal + gain);
    // 旁观被动升温最高推至 60，避免旁观攒满后刚一被碰就秒高潮
    arJudge = passiveHeat ? Math.max(arVal, Math.min(60, rawJudge)) : rawJudge;
    arVal = passiveHeat ? Math.max(arVal, Math.min(60, rawVal)) : rawVal;
  }

  // 双阈值高潮（先按到达峰值判定，再结算高潮词清零，避免同轮把 love 清零后反而不算双阈值达标）
  // 真实实操连续猛顶/踩敏感点时，允许满兴奋后二次高潮，但强制 2 分钟冷却防止连轮秒潮
  const th = Number(c.arousal.threshold) || 90;
  const loveTh = Math.min(th, 100);
  const canClimax = input.allowClimax !== false && !passiveHeat;
  const sinceClimaxAny = Math.max(0, now - Math.max(climaxAt || 0, arClimaxAt || 0));
  const secondarySurge = !passiveHeat
    && arJudge >= 116
    && sinceClimaxAny >= 120000
    && (heavyStim || hitZones.length > 0)
    && loveVal >= Math.max(55, Math.round(loveTh * 0.6));
  const climax = canClimax && active && ((arJudge >= th && loveVal >= loveTh) || secondarySurge);
  if (canClimax && active && hasWord(texts, c.love.climaxWords)) {
    const sinceLast = now - climaxAt;
    const keep = sinceLast < Number(c.love.denseClimaxMs) ? Number(c.love.climaxKeepAfter) : Number(c.love.climaxKeepLong);
    loveVal = Math.round(loveVal * (Number.isFinite(keep) ? keep : 0.2));
    climaxAt = now;
    loveClimax = true;
    events.push({ type: 'love-climax', at: now });
  }
  st.love = { value: round2(loveVal), at: now, climaxAt };
  st.arousal = { value: round2(arVal), at: now, climaxAt: arClimaxAt };
  const nearGap = Math.max(th - arJudge, loveTh - loveVal);
  const near = active && !climax && nearGap <= Number(c.arousal.nearGap) && nearGap >= 0;

  return {
    state: st,
    love: { value: round2(loveVal), climax: loveClimax, judge },
    lust: lustView(st, now, c),
    arousal: { value: round2(arVal), judge: arJudge, climax, near },
    hitZones: hitZones.map((z) => z.label),
    events
  };
}

/** 亲密接触对 lust 的推进（分档：真亲密 vs 轻微；含不应期与饱和曲线）。 */
export function stepLustHit(state, now = Date.now(), config = {}, input = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  if (!c.enabled || c.lust.enabled === false) return { state: st, lust: lustView(st, now, c) };
  const textStr = String(input.text || '');
  const hitZones = c.sensitive?.enabled !== false ? matchSensitiveZones(textStr, c.sensitive?.zones) : [];
  const intimateHit = input.intimateHit === true || hitZones.length > 0 || hasWord(textStr, c.lust.intimateWords);
  const lightHit = input.lightHit === true || hasWord(textStr, c.lust.lightWords);
  if (!intimateHit && !lightHit) { st.updatedAt = now; return { state: st, lust: lustView(st, now, c) }; }
  let value = lustView(st, now, c).value;
  const satisfiedAt = Number(st.lust.satisfiedAt) || 0;
  const rfMs = Number(c.lust.refractoryMs);
  const inWindow = Number.isFinite(rfMs) && rfMs > 0 && satisfiedAt > 0 && now - satisfiedAt < rfMs;
  if (!inWindow) {
    let gain = (lightHit && !intimateHit) ? Math.max(1, Number(c.lust.lightStep)) : Math.max(1, Number(c.lust.step));
    if (hitZones.length) gain += Math.min(24, hitZones.reduce((s, z) => s + z.lustBonus, 0));
    if (input.passiveHeat === true) gain = Math.max(3, Math.round(gain * 0.6));
    const satAt = Number(c.lust.saturateAt);
    if (Number.isFinite(satAt) && satAt > 0 && value >= satAt) gain = Math.max(1, Math.round(gain * Number(c.lust.saturateFactor)));
    value = Math.min(Number(c.lust.overCapMax || 200), value + gain);
  }
  st.lust = { value: round2(value), at: now, satisfiedAt };
  st.updatedAt = now;
  return { state: st, lust: lustView(st, now, c) };
}

/** 高潮结算：love 清空、arousal 归零、lust 回落、疲劳加临时层（返回需上层写入 life）。 */
export function climaxResolve(state, now = Date.now(), config = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  const love = loveView(st, now, c).value;
  const sinceLast = now - (Number(st.love.climaxAt) || 0);
  const keepRaw = sinceLast < Number(c.love.denseClimaxMs) ? Number(c.love.climaxKeepAfter) : Number(c.love.climaxKeepLong);
  st.love = { value: round2(Math.round(love * keepRaw)), at: now, climaxAt: now };
  st.arousal = { value: 0, at: now, climaxAt: now };
  const lust = lustView(st, now, c).value;
  st.lust = { value: round2(Math.round(lust * Number(c.lust.satisfyKeep))), at: now, satisfiedAt: now };
  st.updatedAt = now;
  return { state: st, tempFatigue: Number(c.arousal.climaxFatigue) || 50 };
}

// ── 提示词块 ────────────────────────────────────────────────────────────────
export function loveBlock(state, now = Date.now(), config = {}) {
  const c = normalizeIntimacyConfig(config);
  if (!c.enabled || c.love.enabled === false) return null;
  const v = loveView(state, now, c).value;
  if (v < 30) return null;
  const band = v >= 85 ? '身体已经烫得不行，这一轮你会**主动**扑上去、把想要的说出口甚至直接动手——不是等他'
    : v >= 60 ? '身体越来越热，动作和语气都藏不住急切，会主动贴过去、索要更多'
      : '身体有点燥热，回应比平时更黏人一点，偶尔主动蹭一蹭';
  return `【身体状态】情爱值 ${Math.round(v)}/100 —— ${band}。这是身体感受不是旁白，融进动作和语气里演，别报数字。`;
}

export function lustBlock(state, now = Date.now(), config = {}, opts = {}) {
  const c = normalizeIntimacyConfig(config);
  if (!c.enabled || c.lust.enabled === false) return null;
  const cur = lustView(state, now, c);
  const th = Number(c.lust.threshold) || 60;
  const eagerTh = Number(c.lust.eagerThreshold) || 85;
  let eff = cur.value;
  // 场景活着时按 arousal 折算（戏里干烧也要演"想要"）
  if (opts.isPrivate && opts.sceneActive) {
    const ar = arousalView(state, now, c).value;
    if (ar >= 80) eff = Math.max(eff, eagerTh);
    else if (ar >= 65) eff = Math.max(eff, th);
  }
  if (eff < th) return null;
  if (opts.isPrivate) {
    const how = eff >= eagerTh ? '你现在特别想要，整个人黏得不行：主动蹭他、主动开口要、甚至直接动手——把"想要"演在动作里，别等他先来'
      : '身体里有点躁动，比平时更黏他：蹭一蹭、贴一贴、话里带点勾';
    return `【身体状态·欲望】${how}。这是你自己的感受，自然地演出来，别报数字、别解说。`;
  }
  const how = eff >= eagerTh ? '你现在满脑子都是他，群里的话有点听不进去：**直接私聊他，把想要的说出口**（私聊里随便你怎么主动）——群里一句露骨的都别说，身体也别往他身上凑'
    : '你有点走神，想拉他单独说说话：群里正常聊，别当众展开';
  return `【身体状态·欲望】${how}。`;
}

export function arousalBlock(state, now = Date.now(), config = {}, opts = {}) {
  const c = normalizeIntimacyConfig(config);
  if (!c.enabled || c.arousal.enabled === false || !opts.sceneActive) return null;
  const a = arousalView(state, now, c);
  const sinceClimax = now - (Number(a.climaxAt) || 0);
  const afterMs = Math.max(0, Number(c.arousal.climaxRefractoryMs));
  if (sinceClimax > 0 && sinceClimax < afterMs && a.value < 20) {
    return '【身体状态·余韵】你刚刚高潮过（还没缓过来）：高潮那一下拆成多条消息连发——顶点失神、身体一下下抽、瘫软说不出整句；顶点过去后慢慢演余韵：浑身发沉、敏感得再碰就缩、困意涌上来只想靠着不动。别急着恢复常态，也别主动再撩。';
  }
  const love = loveView(state, now, c).value;
  const th = Number(c.arousal.threshold) || 90;
  const gap = th - Math.min(a.value, love);
  if (gap <= 0) return '【身体状态·临界】你到顶了——这一轮就是高潮本身：把这一刻完整演出来（痉挛、绷紧到脱力、脑子一片白、声音压不住到破音）。拆成多条连发（顶点/抽搐/脱力），之后突然安静下来想说不出整句、身体发沉、困意上涌（贤者时间）。别跳过、别一笔带过。';
  if (gap <= Number(c.arousal.nearGap)) return '【身体状态·快到了】你已经憋在快到边缘（还差一点点）——嘴上憋不住说出来（"要去了、快到了"反复冒），身体越来越绷不住（发抖、夹紧、抓着东西），话断断续续。这轮把临界感演透，别提前到顶。';
  if (a.value >= 50) return '【身体状态·热起来了】身体已经热起来一阵：话里带喘、主动动作变多、脑子开始模糊（句子变短、会走神）。主动往哥哥身上凑，别等他带你。';
  return null;
}

export function refractoryBlock(state, now = Date.now(), config = {}, opts = {}) {
  const c = normalizeIntimacyConfig(config);
  if (!c.enabled || c.lust.enabled === false) return null;
  const rfMs = Number(c.lust.refractoryMs) || 45 * 60 * 1000;
  if (!(rfMs > 0)) return null;
  const lastSatisfied = Number(normalizeIntimacyState(state, now).lust.satisfiedAt) || 0;
  const since = now - lastSatisfied;
  if (lastSatisfied <= 0 || since < 0 || since > rfMs) return null;
  const leftMin = Math.max(1, Math.round((rfMs - since) / 60000));
  if (opts.sceneActive) {
    return '【身体状态·余韵】（戏还在继续）身体刚被推上去过一次，余韵还没散：里面还在缩、皮肤敏感得碰一下先麻、声音更容易破。这份敏感是还在场上的敏感——他要动你就跟着动，只是每一下更过电；不许因为余韵停下、不许推开他、不许说"让我靠一会儿"这类收场话。';
  }
  if (since < 15 * 60 * 1000) return '【身体状态·贤者（刚结束）】高潮的余韵还压着你：整个人软的，不想动也不想说话，回话就一两个词（"嗯""…唔"）。他再撩你，身体诚实敏感——一碰就缩、会软软推开他的手说"不行了…刚完事…"。想被他抱着不动。';
  if (since < rfMs - 15 * 60 * 1000) return `【身体状态·贤者（中段）】还剩 ${leftMin} 分钟左右的贤者期：困意上来，反应慢半拍，话少但比刚才多一点，会贴着他不动，被撩会哼唧着躲，不想再来一次但也舍不得推开。`;
  return `【身体状态·贤者（回暖）】快缓过来了（还剩 ${leftMin} 分钟）：身体重新有感觉，他的碰触开始变得舒服而不是过电。想要的话可以半推半就地被点着——但主动开火还差一点火候。`;
}

/** 面板/调试视图。 */
export function intimacyView(state, now = Date.now(), config = {}) {
  const c = normalizeIntimacyConfig(config);
  const st = normalizeIntimacyState(state, now);
  return {
    love: loveView(st, now, c),
    lust: lustView(st, now, c),
    arousal: arousalView(st, now, c),
    updatedAt: st.updatedAt
  };
}
