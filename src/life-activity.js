// life-activity.js —— 生活调度（作息活动 / 恢复事项池 / 活动时长）纯函数核心
//
// 移植来源：QQ Agent 安装版 src/self-state.js 的
//   scheduleSlotOf / pickScheduled / pickRecovery / settleRecovery / activityOf。
//
// 设计边界（与 mood-core / life-core 一致）：
//   · 纯函数：state + now + config + rnd → 结果，不读文件、不读全局 DATA_DIR；
//   · 时间/随机可注入，便于测试；
//   · 只负责"现在该做什么 / 做完怎么结算"，不负责提示词注入（由 bridge 负责）；
//   · 状态存 life/state.json 的 schedule 子对象：{ activity, what, startedAt, endedAt, lastPickAt, recoveryLastPickAt }。

export const ACTIVITY_DEFAULTS = {
  enabled: true,
  // 作息表：时段 → 候选事项 + 权重（与旧 SELF_STATE_DEFAULTS.schedule.slots 一致）
  slots: [
    { from: 7, to: 9, what: { '吃好吃的': 1.4, '煮面': 1.6, '刷牙': 1.2 }, note: '刚起来，吃早饭' },
    { from: 9, to: 12, what: { '拼装': 1.2, '撸猫': 1.0, '看风景': 0.8, '收拾': 1.0 }, note: '上午，做点自己喜欢的事' },
    { from: 12, to: 14, what: { '煮面': 1.6, '吃好吃的': 1.3, '午睡': 1.4 }, note: '午饭 + 午休' },
    { from: 14, to: 18, what: { '玩游戏': 1.3, '拼装': 1.1, '逛街': 0.9, '撸猫': 0.9, '洗澡': 1.0 }, note: '下午，玩或出门' },
    { from: 18, to: 20, what: { '做饭': 1.5, '吃好吃的': 1.3 }, note: '晚饭时段' },
    { from: 20, to: 23, what: { '玩游戏': 1.2, '洗澡': 0.7, '拼装': 1.0, '看风景': 0.9 }, note: '晚上，休闲' },
    { from: 23, to: 24, what: { '看风景': 1.0, '睡觉': 1.5 }, note: '深夜，准备睡' },
    { from: 0, to: 7, what: { '睡觉': 3.0, '看风景': 0.4 }, note: '该睡了' }
  ],
  chancePerCheck: 0.18,
  checkEveryMs: 8 * 60 * 1000,
  cooldownMs: 50 * 60 * 1000,
  boredChance: 0.12,
  boredAfterMs: 30 * 60 * 1000,
  // 恢复事项池（疲劳驱动）
  recovery: {
    enabled: true,
    threshold: 50,
    chancePerCheck: 0.3,
    checkEveryMs: 10 * 60 * 1000,
    cooldownMs: 90 * 60 * 1000,
    weights: { '看风景': 1.0, '撸猫': 0.8, '玩游戏': 0.8, '洗澡': 0.9, '吃好吃的': 1.0, '和哥哥贴贴': 1.2, '逛街': 0.5 },
    effects: {
      '看风景': { fatigue: -20, happy: 3, note: '在窗边/阳台吹风看外面' },
      '撸猫': { fatigue: -10, happy: 6, note: 'rua 猫，被猫踩来踩去' },
      '玩游戏': { fatigue: 5, happy: 8, excited: 8, note: '打两把游戏（越打越精神）' },
      '洗澡': { fatigue: -25, happy: 2, note: '洗个热水澡' },
      '吃好吃的': { fatigue: -10, happy: 8, note: '翻出好吃的边吃边瘫' },
      '和哥哥贴贴': { fatigue: -12, happy: 8, excited: 3, note: '凑到哥哥身边贴着' },
      '逛街': { fatigue: -8, happy: 4, note: '自己出去转转' }
    }
  },
  // 活动时长表（typicalMin + 余味 nextMin）
  activities: [
    { words: '看风景 吹风 窗边 阳台', typicalMin: 90, nextMin: 30 },
    { words: '撸猫 猫 猫咪', typicalMin: 40, nextMin: 15 },
    { words: '玩游戏 游戏 打两把 上号', typicalMin: 75, nextMin: 20 },
    { words: '出门 逛街 买菜 取快递 散步 转转', typicalMin: 60, outdoor: true },
    { words: '洗澡 洗头 泡澡 淋浴', typicalMin: 40, nextMin: 25, immersive: true },
    { words: '修 修东西 缝 拧', typicalMin: 60, nextMin: 20 },
    { words: '吃 吃好吃的 零食 宵夜 奶茶', typicalMin: 30, nextMin: 15 },
    { words: '贴贴 贴着 蹭 挨着 靠着', typicalMin: 30, nextMin: 20 },
    { words: '煮面 煮饭 做饭 烧水 泡面 炒菜', typicalMin: 45, nextMin: 10, immersive: true },
    { words: '拼 组装 素组 渗线 打磨 喷漆', typicalMin: 120, nextMin: 30 },
    { words: '洗衣服 晾衣服 收衣服', typicalMin: 20, nextMin: 10 },
    { words: '收拾 整理 打扫 拖地 扫地', typicalMin: 45, nextMin: 15 },
    { words: '刷牙 洗脸 卸妆 敷面膜', typicalMin: 15, nextMin: 5 },
    { words: '写 画 剪 赶稿 学习 看资料', typicalMin: 60, nextMin: 20 }
  ]
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

export function normalizeActivityConfig(partial = {}) {
  const out = clone(ACTIVITY_DEFAULTS);
  const merge = (dst, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) dst[k] = clone(v);
      else if (typeof v === 'object') { if (!dst[k] || typeof dst[k] !== 'object') dst[k] = {}; merge(dst[k], v); }
      else dst[k] = v;
    }
  };
  merge(out, partial);
  return out;
}

/** 当前时段的作息档：{slot, note, hour} 或 null。 */
export function scheduleSlotOf(config = {}, now = Date.now()) {
  const c = normalizeActivityConfig(config);
  const slots = Array.isArray(c.slots) ? c.slots : [];
  const h = new Date(now).getHours();
  for (const s of slots) {
    const from = Number(s?.from) || 0, to = Number(s?.to) || 0;
    const hit = from <= to ? (h >= from && h < to) : (h >= from || h < to);
    if (hit) return { slot: s, note: String(s?.note || ''), hour: h };
  }
  return null;
}

function pickWeighted(what, rnd) {
  const entries = Object.entries(what || {}).filter(([k, w]) => k && Number(w) > 0);
  if (!entries.length) return null;
  const total = entries.reduce((n, [, w]) => n + Math.max(0, Number(w)), 0);
  let roll = rnd() * total;
  for (const [k, w] of entries) { roll -= Math.max(0, Number(w)); if (roll <= 0) return k; }
  return entries[0][0];
}

/**
 * 作息选事：只在 awake 且冷却外、按概率命中时返回一件事。
 * @param {{status?:string, lastPickAt?:number, now?:number, rnd?:Function, fatigueValue?:number}} opts
 * @returns {{pick:string, note:string, sleep?:boolean}|null}
 */
export function pickScheduled(opts = {}) {
  const c = normalizeActivityConfig(opts.config || {});
  if (c.enabled === false) return null;
  if (String(opts.status || 'awake') !== 'awake') return null;
  const now = Number(opts.now) || Date.now();
  const rnd = typeof opts.rnd === 'function' ? opts.rnd : Math.random;
  const lastPickAt = Number(opts.lastPickAt) || 0;
  if (lastPickAt && now - lastPickAt < c.cooldownMs) return null;
  if (rnd() > c.chancePerCheck) return null;
  const hit = scheduleSlotOf(opts.config || {}, now);
  if (!hit) return null;
  const pick = pickWeighted(hit.slot.what, rnd);
  if (!pick) return null;
  if (pick === '睡觉') return { pick: '__sleep__', note: hit.slot.note || '该去睡了', sleep: true };
  return { pick, note: hit.note || pick };
}

/**
 * 恢复事项池（疲劳驱动）。
 * @returns {{pick:string, note:string, effects:object}|null}
 */
export function pickRecovery(opts = {}) {
  const c = normalizeActivityConfig(opts.config || {});
  const r = c.recovery || {};
  if (r.enabled === false) return null;
  if (String(opts.status || 'awake') !== 'awake') return null;
  if (Number(opts.fatigueValue) < Number(r.threshold)) return null;
  const now = Number(opts.now) || Date.now();
  const last = Number(opts.recoveryLastPickAt) || 0;
  if (last && now - last < Number(r.cooldownMs)) return null;
  const rnd = typeof opts.rnd === 'function' ? opts.rnd : Math.random;
  if (rnd() > Number(r.chancePerCheck)) return null;
  const pick = pickWeighted(r.weights, rnd);
  if (!pick) return null;
  const effect = r.effects?.[pick] || {};
  return { pick, note: effect.note || pick, effects: effect };
}

/** 活动时长（含 ±20% 抖动）：返回毫秒；未识别返回 null。 */
export function activityDurationMs(what, opts = {}) {
  const c = normalizeActivityConfig(opts.config || {});
  const w = String(what || '');
  if (!w) return null;
  const rnd = typeof opts.rnd === 'function' ? opts.rnd : Math.random;
  for (const a of c.activities) {
    for (const word of String(a.words || '').split(/[\s,，、]+/).filter(Boolean)) {
      if (w.includes(word)) {
        const base = Math.max(3, Number(a.typicalMin) || 0);
        const jitter = 0.8 + rnd() * 0.4;   // ±20%
        return { typicalMin: base, nextMin: Number(a.nextMin) || 0, outdoor: a.outdoor === true, immersive: a.immersive === true, ms: Math.round(base * 60000 * jitter) };
      }
    }
  }
  return null;
}

/** 恢复事项做完的数值结算（fatigue/happy/excited/satisfied），返回 null 表示未识别。 */
export function settleRecovery(pick, config = {}) {
  const c = normalizeActivityConfig(config);
  const e = c.recovery?.effects?.[String(pick)];
  if (!e) return null;
  return { fatigue: Number(e.fatigue) || 0, happy: Number(e.happy) || 0, excited: Number(e.excited) || 0, satisfied: true, source: String(pick) };
}

/** 提示词块：本次在做什么（活跃活动时）。 */
export function activityBlock(state, now = Date.now(), config = {}) {
  const c = normalizeActivityConfig(config);
  if (c.enabled === false) return null;
  const sc = state?.schedule || {};
  const what = String(sc.what || '').trim();
  if (!what) return null;
  const startedAt = Number(sc.startedAt) || 0;
  const dur = activityDurationMs(what, { config });
  const mins = startedAt ? Math.round((now - startedAt) / 60000) : 0;
  if (dur && dur.nextMin && mins > dur.typicalMin + dur.nextMin) return null;   // 早该结束了
  const elapsed = mins > 0 ? `（已经${mins}分钟了）` : '';
  return `【你正在做的事】${what}${elapsed}。这是你此刻自己的日常，聊到相关话题可以自然带出来；没问就不必主动汇报、也别每句都提。`;
}
