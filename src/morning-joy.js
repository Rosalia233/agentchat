// morning-joy —— 心情晨间结算（波4，2026-09-23，想法4 行1-2）
// ═════════════════════════════════════════════════════════════════════════════
// 行1："bot 最近一些开心的事情可以反复在记忆里咀嚼，每当回想起来都会增加很多
// 开心值；且每天醒来都会固定拥有开心值（开心的事情越多越开心）；如果最近记忆里
// 有烦心事则会慢慢抵消这个效果（减少每天醒来自带的开心值）；如果最近全是烦心事
// 则会早上起来获得部分抑郁情绪"
//
// 行2："抑郁值细分——情绪的抑郁值改为伤心值方便区分；正常有增加伤心值的行为
// 都会同步小幅度增加抑郁值；抑郁值变得没那么容易增长但还是会像病瘤一样留着；
// bot 的心情指数将全部不可调整"
//
// 落法：
//   · 记忆咀嚼源 = mood-chain 的既有账本（satisfaction 满足账 + depress 抑郁账 +
//     moods.happy/sad 的近期事件）——"记忆里有什么"用账本近似（真实记忆条目扫描
//     留 TODO：需要记忆插件的检索接口，成本高收益边际）。
//   · 晨醒结算（markWoken 钩子 → settleMorningJoy）：好事存量 → happy 基础值；
//     烦心事存量抵消；全是烦心事 → depress + 8（行1 尾句）。一天只结一次。
//   · 伤心→抑郁联动（行2）：stepMood 的 sad 增量 ×0.25 同步进 depress（病瘤式：
//     增长慢但不清零——现有 soothe 通道不动，抑郁的出口仍是高潮/姊妹互助/安慰）。
//   · "心情指数不可调整"（行2 尾句）= 管理员控制台不再提供手动改心情的入口
//     （现本就没有——这条是"确认现状"并写死防线：morning-joy 的账本不暴露写接口）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { socialDayKey } from './util.js';

export const MORNING_JOY_DEFAULTS = {
  enabled: true,
  stateFile: 'morning-joy.json',
  // 晨起基础开心 = goodBase × 好事存量档 - badCut × 烦心事存量档（下限 0）
  goodBase: 12,          // 好事多（满足账高）时晨起自带开心
  goodAt: 50,            // satisfaction ≥ 此值 = "最近有不少好事"
  badCut: 8,             // 抑郁账每档抵消多少
  badAt: 40,             // depress ≥ 此值 = "有烦心事"
  allBadDepress: 8,      // 好事档=0 且烦心事档≥2 → 晨起 depress + 此值（行1 尾句）
  // 伤心→抑郁联动（行2）：sad 增量的多少同步进抑郁账
  // DEPRESS-SLOW（2026-09-26，Nono："抑郁值涨太快"）：难过→抑郁联动比率 0.25→0.08（难过+30 只带 2~3 点抑郁）
  sadToDepressRatio: 0.08,
  sadToDepressMin: 1     // 联动的最小绝对量（sad +8 → depress +2）
};

function readJoyLedger(now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, MORNING_JOY_DEFAULTS.stateFile);
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const dayKey = localDayKey(now);
    if (String(j?.dayKey || '') === dayKey) return { settledToday: true, happyAdded: Number(j?.happyAdded) || 0 };
    return { settledToday: false, happyAdded: 0 };
  } catch { return { settledToday: false, happyAdded: 0 }; }
}

// SOCIAL-DAY：晨间结算"一天一次"的日界同口径——凌晨 <5 点仍算前一天的账，
// 免得 0 点后醒来被当成"新的一天"又结一次晨起开心。
function localDayKey(now) {
  return socialDayKey(now);
}

/** 好事/烦心事存量档（从 mood.json 的账本读；读不到 = 0 档）。 */
export function joyOutlook(now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, 'mood.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const satisfaction = clamp01(Number(j?.satisfaction?.value) / 100);
    const depress = clamp01(Number(j?.depress?.value) / 100);
    // 好事档：满足账 0~2 档（0/50/80）
    const goodTier = satisfaction >= 0.8 ? 2 : (satisfaction >= 0.5 ? 1 : 0);
    // 烦心档：抑郁账 0~2 档（0/40/70）
    const badTier = depress >= 0.7 ? 2 : (depress >= 0.4 ? 1 : 0);
    return { goodTier, badTier, satisfaction, depress };
  } catch { return { goodTier: 0, badTier: 0, satisfaction: 0, depress: 0 }; }
}

function clamp01(v) { return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0; }

/**
 * 晨醒结算（markWoken 钩子调）：按记忆存量给晨起开心/抑郁。
 * @returns {{settled:boolean, happyAdded:number, note:string}}
 */
export function settleMorningJoy(cfg = null, now = Date.now()) {
  const c = { ...MORNING_JOY_DEFAULTS, ...((cfg?.selfState?.morningJoy) || {}) };
  if (c.enabled === false) return { settled: false, happyAdded: 0, note: 'off' };
  const ledger = readJoyLedger(now);
  if (ledger.settledToday) return { settled: false, happyAdded: ledger.happyAdded, note: 'already-today' };
  const o = joyOutlook(now);
  // 晨起基础开心：好事给、烦心抵（下限 0）
  let happy = (Number(c.goodBase) || 12) * o.goodTier - (Number(c.badCut) || 8) * o.badTier;
  happy = Math.max(0, Math.round(happy));
  // 行1 尾句：全是烦心事（好事档 0 且烦心档 ≥2）→ 晨起部分抑郁
  let depressHit = 0;
  if (o.goodTier === 0 && o.badTier >= 2) depressHit = Number(c.allBadDepress) || 8;
  // 落账（一天一次标记）
  try {
    const f = path.join(DATA_DIR, MORNING_JOY_DEFAULTS.stateFile);
    fs.writeFileSync(f, JSON.stringify({ dayKey: localDayKey(now), at: now, happyAdded: happy, depressHit, updatedAt: now }, null, 2), 'utf8');
  } catch { /* 账本失败 = 今天不再结（宁缺勿滥） */ }
  return { settled: true, happyAdded: happy, depressHit, note: `goodTier=${o.goodTier} badTier=${o.badTier}` };
}

/**
 * 行2：伤心→抑郁联动（stepMood 的 sad 增量 → depress 小幅同步）。
 * 调用方：mood-chain.stepMood（sad 增量处）。返回同步量（0 = 不动）。
 */
export function sadToDepressGain(sadDelta, cfg = null) {
  const c = { ...MORNING_JOY_DEFAULTS, ...((cfg?.selfState?.morningJoy) || {}) };
  if (c.enabled === false) return 0;
  const d = Number(sadDelta) || 0;
  if (d <= 0) return 0;
  const gain = Math.max(Number(c.sadToDepressMin) || 1, Math.round(d * (Number(c.sadToDepressRatio) || 0.08)));
  return Math.min(gain, Math.round(d * 0.6));   // 封顶：抑郁涨得一定比伤心慢（行2：没那么容易增长）
}

/**
 * 记忆咀嚼（行1 前半句："开心的事反复回想会加开心值"）：她自己的发言里
 * 提到近期的好事（吃到了/买到了/和哥哥贴贴）→ 小幅开心（比首得低——回忆味）。
 * 调用方：sender 出口（selfMoodDelta 旁）。返回开心增量或 0。
 */
export function chewMemoryGain(text, cfg = null) {
  const c = { ...MORNING_JOY_DEFAULTS, ...((cfg?.selfState?.morningJoy) || {}) };
  if (c.enabled === false) return 0;
  const t = String(text ?? '');
  if (!t.trim()) return 0;
  // 咀嚼 = 主动回想语气（"刚才那顿/昨天那个/想起/还想/回味/又想到"）
  const CHEW_RE = /(刚才|昨天|那天|上次|之前|想起|回想|回味|还想|又想|还在想|又想起)/;
  const GOOD_RE = /(好吃|开心|高兴|舒服|甜|喜欢|幸福|满足|被夸|奖励|收到了|买到了|吃到了|贴贴|抱抱)/;
  if (CHEW_RE.test(t) && GOOD_RE.test(t)) return 4;   // 咀嚼一档 4 点（step 30 的零头，恰到"回味"）
  return 0;
}
