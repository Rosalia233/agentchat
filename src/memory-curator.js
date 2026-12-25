// memory-curator.js —— 群友印象的"策展 / 遗忘"引擎（纯本地，零 token）
//
// ── 解决什么 ──────────────────────────────────────────────────────────
//   data/memory/<chatKey>/<uid>.json 里的印象条目原本只有 { content, createdAt }，
//   所有条目**同权重**：管理员要求记住的身份/关系，和模型随口观察到的"爱接梗"
//   一起躺在数组里。没有优先级 → 就没法"定期清掉不重要的"，只能全留（越长越乱，
//   4B 每次注入都被无关印象淹没）或全删（把重要的也删了）。
//
// ── 三层 ──────────────────────────────────────────────────────────────
//   core   永不删。来源：管理员明确要求 / 模型标了 remember / 身份·关系类硬锚点
//   long   按分数衰减。score 由「基础分 × 时间衰减 × 被用到次数」算；低于阈值且长期
//          没被用到 → 淘汰
//   short  短期观察，TTL 到期就删
//
//   全部是纯函数，可以离线断言（verify-long-memory.mjs）。
//
// ── 数据兼容 ──────────────────────────────────────────────────────────
//   老条目没有 tier/score 字段 → tierOf() 按内容和来源**现算**，不要求迁移。
//   策展跑过一次后会把算出来的 tier/score 写回，之后就稳定了。

export const TIER = { CORE: 'core', LONG: 'long', SHORT: 'short' };

export const CURATOR_DEFAULTS = {
  curatorEnabled: true,
  longHalfLifeDays: 30,     // long 层半衰期：这么久没用，权重减半
  longDropBelow: 0.15,      // long 层分数低于此值（且闲置够久）→ 淘汰
  longIdleDropDays: 14,     // 闲置超过这么多天才允许淘汰（防"刚记下就被删"）
  shortTtlDays: 7,          // short 层存活天数
  maxPerMember: 12,         // 每人印象条数上限（core 不占额度优先保留）
  maxMembersPerChat: 300,   // 单群成员档案上限（超了按"最后活跃"淘汰）
  maxContentChars: 160,     // 单条印象最大长度（过长多半是模型写飞了）
  // ── 每周遗忘清扫 ──────────────────────────────────────────────────
  // "不重要"的定义：**这一周里一次都没被用到**（没被注入给模型 / 没被提起），
  // 且分数已经掉到 longKeepScore 以下，且不是刚记下的（过了保护期）。
  // core 层（管理员要求记住的 / 身份关系雷点）**不参与**，永不删。
  forgetEveryDays: 7,       // 清扫周期（天）
  longKeepScore: 0.35,      // 这周没用过、但分数还在这之上 → 留
  graceDays: 14             // 新记忆保护期：这么久内不管有没有用到都不删
};

// ── 硬锚点：命中就算"值得长期留"────────────────────────────────────────
/** 明确要求记住 —— 这种直接进 core。 */
const EXPLICIT_REMEMBER = /(记住|记一下|记下|别忘|不要忘|帮我记|必须记|牢记|存一下)/;
/** 身份 / 称呼 —— 认人最关键的一类。 */
const IDENTITY_RE = /(我是|我叫|叫我|别叫我|我的名字|自称|外号|昵称|群名片)/;
/** 关系 —— "谁是哥哥""谁是管理员"。 */
const RELATION_RE = /(管理员|群主|主人|哥哥|妹妹|姐姐|弟弟|老公|老婆|对象|cp)/i;
/** 红线 / 雷点 —— 踩了就出事。 */
const REDLINE_RE = /(雷点|底线|最讨厌|绝对不要|禁止|不许|别碰|受不了)/;
/** 硬事实 —— 生日、忌口、约定。 */
const FACT_RE = /(生日|忌口|过敏|生病|约好|说好|答应|答应过|约定)/;

/**
 * 判定一条印象属于哪一层。
 * @param {object} imp
 * @param {object} [member] 所属成员（用户是管理员时整档提级）
 * @param {object} [opts] { ownerIds:Set, ownerOnly:boolean }
 */
export function tierOf(imp, member = null, opts = {}) {
  if (!imp) return TIER.LONG;
  if (imp.tier === TIER.CORE || imp.tier === TIER.SHORT || imp.tier === TIER.LONG) return imp.tier;
  const content = String(imp.content ?? '');
  if (!content) return TIER.LONG;
  // 显式置顶
  if (imp.pinned === true || imp.pinnedBy) return TIER.CORE;
  // 管理员要求记的
  if (imp.source === 'owner' && EXPLICIT_REMEMBER.test(content)) return TIER.CORE;
  if (imp.source === 'owner' && (RELATION_RE.test(content) || IDENTITY_RE.test(content))) return TIER.CORE;
  // 谁说的"记住"都算
  if (imp.source === 'manual' && EXPLICIT_REMEMBER.test(content)) return TIER.CORE;
  // 短期观察
  if (imp.source === 'model-short' || imp.ttl) return TIER.SHORT;
  return TIER.LONG;
}

/** 新建一条印象时的初始分（0~1）。 */
export function initialScore(content, source = 'model') {
  const s = String(content ?? '');
  let score = 0.5;
  if (source === 'owner') score += 0.25;                 // 管理员说的更值钱
  if (source === 'manual') score += 0.15;
  if (IDENTITY_RE.test(s)) score += 0.15;
  if (RELATION_RE.test(s)) score += 0.15;
  if (REDLINE_RE.test(s)) score += 0.20;
  if (FACT_RE.test(s)) score += 0.15;
  if (EXPLICIT_REMEMBER.test(s)) score += 0.25;
  if (s.length >= 90) score -= 0.10;                     // 太长多半是模型写飞
  if (s.length <= 6) score -= 0.15;                      // 太短的没信息量
  if (/^(哈哈|草|乐|典|6+|嗯|哦|啊|诶)/.test(s)) score -= 0.25;
  return Math.max(0.05, Math.min(1, Number(score.toFixed(3))));
}

/**
 * 一条印象当下的权重。三个因子相乘：
 *   基础分 × 时间衰减（半衰期可配）× 被用到次数加成
 * "被用到"由 formatForPrompt 注入时回写 hits/lastUsedAt —— 用得多 = 真的重要。
 */
export function scoreOf(imp, now = Date.now(), cfg = {}) {
  const c = { ...CURATOR_DEFAULTS, ...(cfg || {}) };
  const base = Number.isFinite(Number(imp?.score)) ? Number(imp.score) : 0.5;
  const halfLife = Math.max(1, Number(c.longHalfLifeDays) || 30);
  const seen = Number(imp?.lastUsedAt || imp?.createdAt || now);
  const ageDays = Math.max(0, (now - seen) / 86400000);
  const decay = Math.pow(0.5, ageDays / halfLife);
  const hitBoost = 1 + Math.min(0.5, (Number(imp?.hits) || 0) * 0.1);
  return Math.max(0, Math.min(1.5, Number((base * decay * hitBoost).toFixed(4))));
}

/**
 * 策展一个成员档案：分出 keep / drop。
 * @returns {{keep:object[], drop:object[], stats:object}}
 */
export function curateMember(member, cfg = {}, now = Date.now(), opts = {}) {
  const c = { ...CURATOR_DEFAULTS, ...(cfg || {}) };
  const all = Array.isArray(member?.impressions) ? member.impressions : [];
  const drop = [];
  const core = [], long = [], short = [];

  for (const imp of all) {
    const content = String(imp?.content ?? '').trim();
    if (!content) { drop.push({ imp, why: '空内容' }); continue; }
    if (content.length > Number(c.maxContentChars) * 3) { drop.push({ imp, why: '内容异常长（多半是模型写飞）' }); continue; }
    const tier = tierOf(imp, member, opts);
    const withMeta = { ...imp, content, tier, score: tier === TIER.CORE ? 1 : (Number.isFinite(Number(imp.score)) ? Number(imp.score) : initialScore(content, imp.source)) };
    if (tier === TIER.CORE) { core.push(withMeta); continue; }
    if (tier === TIER.SHORT) {
      const ageDays = (now - Number(imp.createdAt || now)) / 86400000;
      if (ageDays > Number(c.shortTtlDays)) { drop.push({ imp, why: `short 层已 ${ageDays.toFixed(1)} 天 > ${c.shortTtlDays}` }); continue; }
      short.push(withMeta); continue;
    }
    // long
    const sc = scoreOf(withMeta, now, c);
    const idleDays = (now - Number(imp.lastUsedAt || imp.createdAt || now)) / 86400000;
    if (sc < Number(c.longDropBelow) && idleDays >= Number(c.longIdleDropDays)) {
      drop.push({ imp, why: `分数 ${sc.toFixed(2)} < ${c.longDropBelow} 且闲置 ${idleDays.toFixed(0)} 天` });
      continue;
    }
    long.push({ ...withMeta, score: sc });
  }

  // 去重（同样内容只留最高分那条）
  const uniq = (arr) => {
    const m = new Map();
    for (const x of arr) {
      const k = String(x.content).replace(/\s+/g, '');
      const prev = m.get(k);
      if (!prev || (x.score || 0) > (prev.score || 0)) m.set(k, x);
      else drop.push({ imp: x, why: '与另一条重复' });
    }
    return [...m.values()];
  };
  const coreU = uniq(core), longU = uniq(long), shortU = uniq(short);

  // 容量上限：core 优先，其余按分数
  const max = Math.max(1, Number(c.maxPerMember) || 12);
  longU.sort((a, b) => (b.score || 0) - (a.score || 0));
  shortU.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const keptLong = longU.slice(0, Math.max(0, max - coreU.length));
  for (const x of longU.slice(keptLong.length)) drop.push({ imp: x, why: `超出每人 ${max} 条上限` });
  const keptShort = shortU.slice(0, Math.max(0, max - coreU.length - keptLong.length));
  for (const x of shortU.slice(keptShort.length)) drop.push({ imp: x, why: `超出每人 ${max} 条上限` });

  const keep = [...coreU, ...keptLong, ...keptShort];
  return {
    keep,
    drop,
    stats: { total: all.length, core: coreU.length, long: keptLong.length, short: keptShort.length, dropped: drop.length }
  };
}

/**
 * 策展一个群的全部档案（只做成员级策展；成员档案本身的淘汰由调用方决定）。
 * @returns {{members:object[], stats:object}}
 */
export function curateChat(members, cfg = {}, now = Date.now(), opts = {}) {
  const out = [];
  const stats = { members: 0, core: 0, long: 0, short: 0, dropped: 0, emptied: 0 };
  for (const m of (members || [])) {
    const r = curateMember(m, cfg, now, opts);
    const next = { ...m, impressions: r.keep };
    out.push(next);
    stats.members += 1;
    stats.core += r.stats.core;
    stats.long += r.stats.long;
    stats.short += r.stats.short;
    stats.dropped += r.stats.dropped;
    if (r.keep.length === 0 && (m.impressions || []).length > 0) stats.emptied += 1;
  }
  return { members: out, stats };
}

/** 一行摘要（日志/面板用）。 */
export function describeCurate(stats) {
  if (!stats) return '';
  return `成员 ${stats.members} · 保留 core ${stats.core} / long ${stats.long} / short ${stats.short} · 淘汰 ${stats.dropped}${stats.emptied ? ` · ${stats.emptied} 人清空` : ''}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 每周遗忘清扫（"不重要"的可操作定义）
// ─────────────────────────────────────────────────────────────────────────────
// 用户口径：**每周把使用频率较低的记忆删掉，除了管理员要求保存的**。
// 翻译成判定：
//   core（管理员要求 / 身份·关系·雷点）           → 永不删
//   本周被用到过（weekHits ≥ weekMinHits）        → 留，周计数清零，进入下一周
//   刚记下的（年龄 < graceDays）                  → 留（保护期）
//   分数还高（≥ longKeepScore）                   → 留（虽然这周没用到，但底子厚）
//   以上都不满足                                  → 删
// "自我辨别"就是这套：用得多→分数涨→留得住；没人用→分数衰减→被清掉。
// 模型不需要理解规则，规则从它的**使用行为**里长出来。
export const WEEKLY_DEFAULTS = {
  forgetEveryDays: 7,
  weekMinHits: 1,
  longKeepScore: 0.35,
  graceDays: 14
};

// ─────────────────────────────────────────────────────────────────────────────
// 提及密度：把"被注入"换成"真的被聊到"
// ─────────────────────────────────────────────────────────────────────────────
// 原实现把"这条印象被塞进提示词"就记一次 hit —— 实测**一次注入 45 条一起涨**，
// 区分度接近 0（group_1073975400：70 条印象里一次注入 45 条）。
// 改成：只有**该群友自己的发言里出现了这条印象的关键词**才算"用到"。
//   印象"喜欢猫" + 他这轮说"我家猫又拆家了" → 命中，+1
//   印象"喜欢猫" + 他这轮说"今天好累"       → 不命中
// 这才是"使用频率"，也才配拿来当淘汰依据。
const STOP2 = new Set(['一个', '什么', '怎么', '可以', '没有', '就是', '这个', '那个', '但是', '因为', '所以', '还是', '如果', '现在', '时候', '我们', '你们', '他们', '自己', '一下', '不是', '知道', '然后', 'over']);
// 单字停用表：只滤功能字，不滤实词。
// ⚠️ 为什么需要单字：光靠 2-gram 会漏掉最典型的命中 ——
//    印象「喜欢猫」vs 发言「我家猫又拆家了」，共享的只有「猫」这一个字，
//    2-gram 里（喜欢/欢猫/养了/了两/两只）一个都不在发言里 → 判成没聊到。
//    加了单字后：命中 {猫} → 算聊到；而「今天好累」对「喜欢猫」仍然 0 命中。
const STOP1 = new Set('的了一是我你他她它们这那有和与及或在会要能对上下里外还都也才让给被把从到向于之其并且或很太真就只又再也没不'.split(''));

/** 从一段文本里抽关键片段（中文 2-gram + 单字实词，英文按词）。 */
export function keyFragments(text, limit = 32) {
  const s = String(text ?? '');
  const out = new Set();
  // 中文：连续汉字
  for (const run of s.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const g = run.slice(i, i + 2);
      if (!STOP2.has(g)) out.add(g);
    }
    for (const ch of run) if (!STOP1.has(ch)) out.add(ch);
  }
  // 英文/数字
  for (const w of s.match(/[a-zA-Z0-9_]{3,}/g) || []) out.add(w.toLowerCase());
  return [...out].slice(0, limit);
}

/**
 * 这段发言里有没有"聊到"这条印象。
 * @param {string} speech 该群友本轮的发言（拼接）
 * @param {string} content 印象内容
 * @param {object} [opts] { minHits=1 } 至少命中几个关键片段才算
 *
 * minHits 默认 1：这个信号只用来**加分 / 保命**，不是删除的充分条件
 * （真要删还得"分数低 + 过了保护期"），所以宁可宽一点。
 * 误命中只会让某条多活一阵，不会删错。
 */
export function mentions(speech, content, { minHits = 1 } = {}) {
  const hay = String(speech ?? '').toLowerCase();
  if (!hay) return false;
  const frags = keyFragments(content, 24);
  if (!frags.length) return false;
  let hit = 0;
  for (const f of frags) if (hay.includes(f)) { hit += 1; if (hit >= minHits) return true; }
  return false;
}

/** 按本轮语料给某个成员的印象记"提及"。返回被命中的条目数。 */
export function markMentions(member, speech, now = Date.now()) {
  let n = 0;
  for (const e of (member?.impressions || [])) {
    if (!mentions(speech, e.content)) continue;
    e.hits = (Number(e.hits) || 0) + 1;
    e.weekHits = (Number(e.weekHits) || 0) + 1;
    e.lastUsedAt = now;
    // 被真的聊到 = 分数往上抬一点（自我强化的那一半）
    e.score = Math.min(1, (Number(e.score) || 0.5) + 0.08);
    n += 1;
  }
  return n;
}

/**
 * 对一个成员档案做每周清扫。
 * @returns {{keep:object[], drop:object[], stats:object}}
 */
export function weeklyForget(member, cfg = {}, now = Date.now(), opts = {}) {
  const c = { ...CURATOR_DEFAULTS, ...WEEKLY_DEFAULTS, ...(cfg || {}) };
  const all = Array.isArray(member?.impressions) ? member.impressions : [];
  const keep = [], drop = [];
  const stats = { total: all.length, core: 0, keptByUse: 0, keptByScore: 0, keptByGrace: 0, dropped: 0 };

  for (const imp of all) {
    const content = String(imp?.content ?? '').trim();
    if (!content) { drop.push({ imp, why: '空内容' }); continue; }
    const tier = tierOf(imp, member, opts);
    if (tier === TIER.CORE) { keep.push({ ...imp, weekHits: 0 }); stats.core += 1; continue; }

    const ageDays = (now - Number(imp.createdAt || now)) / 86400000;
    const wh = Number(imp.weekHits) || 0;
    const sc = scoreOf(imp, now, c);

    if (wh >= Number(c.weekMinHits)) { keep.push({ ...imp, weekHits: 0 }); stats.keptByUse += 1; continue; }
    if (ageDays < Number(c.graceDays)) { keep.push(imp); stats.keptByGrace += 1; continue; }
    if (sc >= Number(c.longKeepScore)) { keep.push({ ...imp, score: sc }); stats.keptByScore += 1; continue; }

    drop.push({ imp, why: `本周用到 ${wh} 次（< ${c.weekMinHits}），分数 ${sc.toFixed(2)}（< ${c.longKeepScore}），已 ${ageDays.toFixed(0)} 天` });
    stats.dropped += 1;
  }
  return { keep, drop, stats };
}

/** 一行摘要。 */
export function describeWeekly(stats) {
  if (!stats) return '';
  return `扫 ${stats.total} 条 · 保住 core ${stats.core} / 本周用过 ${stats.keptByUse} / 底子厚 ${stats.keptByScore} / 保护期 ${stats.keptByGrace} · **清掉 ${stats.dropped}**`;
}
