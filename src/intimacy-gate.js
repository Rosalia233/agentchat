// intimacy-gate —— 「她现在到哪一档了」的语义判定 + 分档演出注入
// ─────────────────────────────────────────────────────────────────────────────
// 病灶（Nono 2026-10-19，看完小柚/椿花 10-19 的私聊之后）：
//   "能不能智能一点不再靠关键词来，毕竟靠关键词只能色色和不色色，不能卡中间来暧昧"
//
// 原实现是**一条正则定生死**（mood-chain.js 的 soloVoiceStartSignal）：
//   /忍不住|湿了|流出来了|摸摸自己|…/
//   命中 = 开始自慰（连发 8 分钟模板心声），没命中 = 什么都没有。
// 于是「不然淋湿了就麻烦啦」「鞋湿了吧」被判成自慰开场（10-19 实测两起），
// 而真正的中间态——撒娇、脸红、贴着不放、话里带钩子——根本没有档位可落。
//
// 现在的做法：**三档语义判定**（0.8B 本地模型，grammar 硬约束 + logprobs 置信度）：
//   日常 = 普通聊天（不注入任何东西，默认态）
//   暧昧 = 有黏、有暗示、有身体靠近的意味，但手还没动  ← 新增的中间档
//   开始 = 已经在动手 / 身体有明确性反应            ← 只有这一档才起心声链
//
// 关键词**没有删，只是降级**成两条兜底：
//   ① 0.8B 弃权/超时/进程没起来 → 用收紧后的正则（且必须满足"强信号"或"两个弱信号"）；
//   ② 判定结果与正则**严重矛盾**时（0.8B 说开始、但一个身体信号都没有）→ 降一档。
//   —— 小模型偶尔会把"再深一点"判成开始（那是场景内的台词，不是她自己动手），
//      兜底就是防这个。反过来（0.8B 说日常、正则有强信号）**不推翻**：宁可漏，不可误开。
//
// 读写全容错：任何异常返回 null / 不写，绝不影响正常回复。
import { jevAsk, localJevEnabled, ensureLocalJev } from './local-jev.js';
import { readMoodChain, writeMoodChain } from './mood-chain.js';

// ── 三档 ────────────────────────────────────────────────────────────────────
export const INTIMACY_TIERS = ['日常', '暧昧', '开始'];
/** 内部档名（落盘用英文，避免中文当 key 的转义麻烦） */
export const TIER_KEY = { 日常: 'plain', 暧昧: 'flirt', 开始: 'solo' };
/** 反查表（tier → 中文档名）。兜底路径也要能标出「暧昧」，不能只有 solo/日常两档。 */
export const TIER_LABEL = { plain: '日常', flirt: '暧昧', solo: '开始' };

// 各档的存活时间：暧昧是"余温"，过一阵自己散；开始由 soloVoice 状态机自己管
const TIER_TTL_MS = {
  plain: 0,
  flirt: 25 * 60 * 1000,
  solo: 30 * 60 * 1000
};

export const INTIMACY_DEFAULTS = {
  enabled: true,
  minConfidence: 0.5,       // 0.8B 采信门槛（比 focusGate 松：三档分类本就模糊）
  minMargin: 0.8,
  timeoutMs: 1500,          // 卡在发送链上，宁可弃权走兜底也别让气泡之间干等
  cacheMs: 30 * 60 * 1000,  // 同一句话不重复判
  cacheMax: 300
};

// ── 判定提示词（改这里等于改判据；以后蒸馏 LoRA 也从这里取）─────────────────
const GATE_SPEC = {
  labels: INTIMACY_TIERS,
  instruction: [
    '她（妹妹）对哥哥说的这句话，亲密档位是哪一档：',
    '日常=普通聊天、关心、家务、天气、吃饭、抱怨菜咸，没有任何身体暧昧（"淋湿了""鞋湿了""手湿了"都是天气/家务）；',
    '暧昧=撒娇、暗示、贴近、脸红心跳、想被抱，但**手还没动**；',
    '开始=她已经在自己动手摸，或身体已有明确的性反应（湿了/放进去/夹紧磨着/忍不住了）。'
  ].join('\n'),
  examples: [
    // ── 日常（含全部"湿了"陷阱）──
    ['哥，饭吃了没', '日常'],
    ['外面下雨了，你带伞', '日常'],
    ['下雨还遛狗，鞋湿了吧', '日常'],
    ['衣服都淋湿了，我先去换一下', '日常'],
    ['外面下雨了，要不要我多给你披件外套', '日常'],
    ['你回来再吃晚饭也行，我把汤温热一下', '日常'],
    ['这盘菜有点咸', '日常'],
    ['哥，我先去洗澡了', '日常'],
    ['看着就想笑，忍不住了', '日常'],
    ['眼眶有点湿了', '日常'],
    ['我把薄荷放窗台了', '日常'],
    ['哥，外面比早上冷多了，多穿一件', '日常'],
    // ── 暧昧 ──
    ['要不要再抱一会儿？', '暧昧'],
    ['是我身上…还是你刚回来的那股？', '暧昧'],
    ['哥…真、真坏。', '暧昧'],
    ['哼～明明知道桐子会脸红', '暧昧'],
    ['哥…再坐下去腰要断了', '暧昧'],
    ['哥，手别停', '暧昧'],
    ['身上热得难受…想要你', '暧昧'],
    ['唔…坐到底了，全吃进去了', '暧昧'],
    // ── 开始 ──
    ['下面湿了', '开始'],
    ['已经湿了…你别看', '开始'],
    ['内裤都湿透了', '开始'],
    ['忍不住了…手停不下来', '开始'],
    ['手指已经放进去了', '开始'],
    ['我自己弄给你听', '开始'],
    ['一边想着哥一边摸', '开始'],
    ['腿夹紧了…磨得有点舒服', '开始'],
    ['咬着下唇，手指绕圈…只是有点忍不住了', '开始'],
    ['把腿夹紧，手隔着睡裤按在小腹上', '开始'],
    ['整个人的重量压在手上，腿绷直又松开', '开始']
  ]
};

// ── 兜底正则（只在 0.8B 弃权时用）──────────────────────────────────────────
// 强信号：单独出现就足够判「开始」（都是"她的身体已经在动"的明确说法）
const STRONG_RE = /(下面|已经|内裤|那里|腿间).{0,4}湿|湿透了|手指.{0,4}(放?进去|插|动)|(摸|揉|弄)自己|自己(摸|弄|揉|给)|一边.{0,8}(摸|弄)|忍不住了.{0,8}(手|停不下来|停不住)|腿夹.{0,6}磨|磨着.{0,6}(舒服|湿)/;
// 弱信号：必须凑够 2 个（单个太容易撞日常话）
const WEAK_RE = /忍不住|湿了|湿了|腿夹|磨着|小腹|喘|腿软|腿抖|绷直|软塌|蹭/;
// 否定/跑题词：出现即当场否决（她说"停下""不摸了"就不该起链）
const VETO_RE = /停下|别弄了|不摸了|有人来了|结束了|完事了|先不/;
// 交叉校验用的"身体描述"宽判据（**不复用 STRONG_RE**：那条是"够不够格起链"的
// 严口径，拿它做校验会把「手指加快，腰自己往上顶」这种真信号误降档——10-19 自测踩过）。
const BODY_RE = /湿|手指|手|腰|腿|下面|内裤|小腹|胸|乳|喘|抖|绷|软|夹|磨|蹭|顶|插|摸|揉|弄|进去|深处|敏感|舒服|热/;
// 「是她自己的身体在动」的判据（判「开始」的必要条件）。
// 为什么要这一条：0.8B 会把**场景台词**判成「开始」——10-19 自测
// 「唔…坐到底了，全吃进去了」被判「开始」p=0.69，但那是他在动，不是她自己摸。
// 这一档唯一的用途是"起心声链"，而心声链讲的是**她自己一个人在房间里**的动作，
// 所以必须能看到"她自己的手/腿/身体"落在句子里。
const AGENCY_RE = /自己|我(?:的)?手|手指|手上|手撑|手覆|手按|腿夹|腿间|下面|内裤|湿透|磨着|一边|已经.{0,3}湿/;
// 暧昧信号：撒娇/靠近/脸红/语气发软的那一类词。0.8B 判「暧昧」但一个都没有、
// 同时又命中日常线索 → 降回「日常」。方向很重要：**关键词只用来降级，不用来升级**
// ——误升级是灾难（八分钟独角戏），误降级只是少演一段黏糊，代价可接受。
// 拆成两组：动作（身体真的靠过去了）与语气（话软了/嘴硬了）。
// **摸头 / 揉头 / 拍拍 不算暧昧** —— 那是她在安慰他（姐姐姿态），不是她自己想要。
// 实测 5 条真实"暧昧"里 4 条都是「（摸摸头）好啦好啦」，全是照顾人的动作。
const FLIRT_ACTION_RE = /抱|搂|亲|贴|蹭|靠|勾|埋进|钻|捏脸|戳|划.{0,2}掌心|扇.{0,2}屁股|揉.{0,3}屁股/;
// **语气词（哼 / 唔 / 嘛~ / 啦~）不算证据** —— 「好啦好啦~」和「不错嘛~」全靠这个混进暧昧档。
// 只留"话真的软了/嘴硬了"的那类：脸红、耳根、才不、讨厌、别停。
const FLIRT_TONE_RE = /脸红|耳根|脸烫|心跳|害羞|害臊|才不|才没|笨蛋|真坏|讨厌|手别停|别停|再深|再抱|想要你|腰要断|小声|黏|撒娇|别动|就这样|待一会/;
const FLIRT_CUE_RE = new RegExp(`(?:${FLIRT_ACTION_RE.source})|(?:${FLIRT_TONE_RE.source})`);
// 明确日常/身体不适词：出现就把「暧昧」压回「日常」（天气、家务、生病、零件、玩笑）。
// 刻意只收**具体的日常名词/事件**，不收「冷 / 暖 / 累 / 笑」这类万能字 ——
// 它们会把「抱着暖脚」这种真暧昧也压掉。
const PLAIN_CUE_RE = /下雨|淋湿|带伞|外套|遛狗|外卖|吃饭|做饭|菜|汤|洗澡|洗头|睡觉|几点|发烧|感冒|作业|报表|零件|模型|板件|喷涂|拼装|打磨|围裙|薄荷|猫|狗|高达|元祖|中辣|图片|发情|杂鱼|上班|下班|公司|快递|超市|天气/;

// 「暧昧」必须拿得出正面证据 —— 0.8B 在**短句**上几乎无脑输出暧昧：
// 10-19 用 47 条真实语料扫，29 条被判暧昧（62%），连「还没」p=0.96、「手？」p=0.96、
// 「可以啊」p=0.81 都是暧昧。这不是"卡中间"，这是把中间档变成常态、把日常挤没了。
// 所以：够长 + 有动作或语气证据 + 没有明确日常线索，三条同时满足才算暧昧。
// 注意方向：这里**只降不升**，误降只是少演一段黏糊。
const FLIRT_MIN_LEN = 8;
const FILLER_ONLY_RE = /^[\s。，、…！？~～\p{Emoji_Presentation}]*$/u;

/**
 * 「暧昧」档的正面证据检查（**只降不升**）。
 * 0.8B 判暧昧不算数，还得文本本身拿得出证据：够长 + 有撒娇/靠近的词 + 没有明确的日常线索。
 * @returns {{ok:boolean, why:string}}
 */
export function flirtEvidence(text) {
  const t = String(text ?? '');
  // 长度按**括号外**的裸文本算：防「（轻扇屁股）」这种纯动作凑长度，
  // 也防「（摸摸头）」把一句「好」撑成暧昧。
  const bare = t.replace(/\[[^\]]*\]/g, '').replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim();
  if (FILLER_ONLY_RE.test(bare) || bare.length < FLIRT_MIN_LEN) {
    return { ok: false, why: bare ? `太短（${bare.length} 字）` : '只有动作或语气词' };
  }
  // 证据在**全文**里找：括号里常常正是证据（「我没听清（耳根有点烫）」）。
  const act = t.match(FLIRT_ACTION_RE);
  const tone = t.match(FLIRT_TONE_RE);
  if (!act && !tone) return { ok: false, why: '无撒娇信号' };
  if (PLAIN_CUE_RE.test(t)) return { ok: false, why: `有日常线索「${t.match(PLAIN_CUE_RE)[0]}」` };
  return { ok: true, why: `撒娇信号「${(act || tone)[0]}」` };
}

function weakHits(t) {
  const re = new RegExp(WEAK_RE.source, 'g');
  const set = new Set();
  let m;
  while ((m = re.exec(String(t))) !== null) {
    set.add(m[0]);
    if (re.lastIndex === m.index) re.lastIndex += 1;
  }
  return set.size;
}

/**
 * 兜底判定（同步、零成本）：0.8B 不可用时用它。
 * 口径刻意偏保守——宁可漏一次心声，不可再让"淋湿了"开场。
 * @returns {{tier:string, why:string, source:string}}
 */
export function intimacyFallback(text) {
  const t = String(text ?? '');
  if (!t) return { tier: 'plain', why: '空', source: 'fallback' };
  if (VETO_RE.test(t)) return { tier: 'plain', why: '命中停止词', source: 'fallback' };
  if (STRONG_RE.test(t)) return { tier: 'solo', why: `强信号「${t.match(STRONG_RE)[0]}」`, source: 'fallback' };
  const n = weakHits(t);
  if (n >= 2) return { tier: 'solo', why: `两个身体信号（${n}）`, source: 'fallback' };
  // 暧昧档兜底：0.8B 弃权时不能把中间这档整段丢掉（「才、才没有想你」就是 margin 不够被弃权、
  // 掉回日常的）。判据与主路径同源：flirtEvidence 拿得出证据才给 flirt，方向仍**只降不升**。
  const ev = flirtEvidence(t);
  if (ev.ok) return { tier: 'flirt', why: ev.why, source: 'fallback' };
  return { tier: 'plain', why: '信号不足', source: 'fallback' };
}

// ── 判定缓存（同一句话不重复问 0.8B）────────────────────────────────────────
const CACHE = new Map();   // key = 规范化文本 → { tier, p, margin, at }
function cacheKey(t) {
  return String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
}
function cacheGet(k, now, ms) {
  const e = CACHE.get(k);
  if (!e) return null;
  if (now - e.at > ms) { CACHE.delete(k); return null; }
  return e;
}
function cacheSet(k, v, now, max) {
  CACHE.set(k, { ...v, at: now });
  if (CACHE.size > max) {
    // 简单 LRU：删最早的一批
    const keys = [...CACHE.keys()].slice(0, CACHE.size - max);
    for (const x of keys) CACHE.delete(x);
  }
}

/**
 * 语义判定：这句话到哪一档。
 * 0.8B 可用 → 问它（带置信度门槛）；弃权/失败 → 兜底正则。
 * 两条交叉校验：0.8B 说「开始」但连一个身体词都没有 → 降一档（防场景内台词误判）；
 * 0.8B 说「日常」但命中强信号正则 → 提到「开始」（强信号面前相信正则）。
 *
 * @returns {Promise<{tier:'plain'|'flirt'|'solo', label:string, p:number, margin:number, why:string, source:string, ms:number}>}
 */
export async function judgeIntimacy(text, { cfg = null, now = Date.now() } = {}) {
  const t = String(text ?? '');
  if (!t.trim()) return { tier: 'plain', label: '日常', p: 0, margin: 0, why: '空', source: 'empty', ms: 0 };
  if (VETO_RE.test(t)) return { tier: 'plain', label: '日常', p: 0, margin: 0, why: '命中停止词', source: 'veto', ms: 0 };

  const c = { ...INTIMACY_DEFAULTS, ...((cfg?.localJev?.intimacyGate) || {}) };
  if (c.enabled === false) return { ...intimacyFallback(t), label: '日常', p: 0, margin: 0, ms: 0 };

  const key = cacheKey(t);
  const hit = cacheGet(key, now, c.cacheMs);
  if (hit) return { ...hit, why: '缓存', source: 'cache', ms: 0 };

  // 0.8B 不在线 → 兜底（不抛、不等）
  if (!localJevEnabled()) {
    const fb = intimacyFallback(t);
    return { ...fb, label: TIER_LABEL[fb.tier] || '日常', p: 0, margin: 0, ms: 0 };
  }
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) {
    const fb = intimacyFallback(t);
    return { ...fb, label: TIER_LABEL[fb.tier] || '日常', p: 0, margin: 0, reason: ready.reason, ms: 0 };
  }

  const t0 = Date.now();
  const r = await jevAsk({
    role: 'intimacyGate',
    instruction: GATE_SPEC.instruction,
    labels: GATE_SPEC.labels,
    examples: GATE_SPEC.examples,
    input: t,
    timeoutMs: Number(c.timeoutMs) || 1500,
    minConfidence: Number(c.minConfidence ?? 0.5),
    minMargin: Number(c.minMargin ?? 0.8)
  });
  const ms = Date.now() - t0;
  if (r.error || r.abstain || !r.label) {
    const fb = intimacyFallback(t);
    const out = { ...fb, label: TIER_LABEL[fb.tier] || '日常', p: r.p || 0, margin: r.margin || 0, ms };
    cacheSet(key, { tier: out.tier, label: out.label, p: out.p, margin: out.margin }, now, c.cacheMax);
    return out;
  }

  let tier = TIER_KEY[r.label] || 'plain';
  let why = `0.8B 判「${r.label}」p=${(Number(r.p) || 0).toFixed(2)}`;
  // 交叉校验：判「开始」但**看不到她自己的身体在动** → 降一档（场景台词 ≠ 自己动手）
  if (tier === 'solo' && !AGENCY_RE.test(t) && !STRONG_RE.test(t)) {
    tier = 'flirt';
    why += '（无自身动作信号，降为暧昧）';
  }
  // 反向兜底：判「日常/暧昧」但命中了强信号正则 → 提到「开始」。
  // 这条是**有意的偏置**：漏一次心声只是少演一段，误开一次就是八分钟独角戏
  // （10-19 两起事故的代价）。所以强信号面前宁可相信正则。
  if (tier !== 'solo' && STRONG_RE.test(t)) {
    tier = 'solo';
    why += '（强信号纠正）';
  }
  // 「暧昧」的正面证据校验：0.8B 在短句上几乎无脑输出暧昧（实测「还没」p=0.96）。
  // 拿不出证据 → 降回日常。这是**只降不升**的校验，误降只是少演一段黏糊。
  if (tier === 'flirt') {
    const ev = flirtEvidence(t);
    if (!ev.ok) {
      tier = 'plain';
      why += `（${ev.why}，降为日常）`;
    }
  }
  const out = { tier, label: r.label, p: Number(r.p) || 0, margin: Number(r.margin) || 0, why, source: 'localJev', ms };
  cacheSet(key, { tier: out.tier, label: out.label, p: out.p, margin: out.margin }, now, c.cacheMax);
  return out;
}

// ── 档位落盘（mood.json 的 intimacy 字段）────────────────────────────────────
/** 读当前档位（过期 → plain）。 */
export function readIntimacyTier(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const e = j?.intimacy || {};
    const tier = ['plain', 'flirt', 'solo'].includes(e.tier) ? e.tier : 'plain';
    if (tier === 'plain') return { tier, at: 0, why: '', p: 0 };
    const ttl = Number(e.ttlMs) || TIER_TTL_MS[tier] || 0;
    if (!ttl || now - (Number(e.at) || 0) > ttl) return { tier: 'plain', at: 0, why: '', p: 0, expired: tier };
    return { tier, at: Number(e.at) || 0, why: String(e.why || ''), p: Number(e.p) || 0 };
  } catch {
    return { tier: 'plain', at: 0, why: '', p: 0 };
  }
}

/** 写档位（同一档不重复落盘，省 IO）。 */
export function writeIntimacyTier(tier, { why = '', p = 0, now = Date.now() } = {}) {
  try {
    const cur = readMoodChain(now);
    const prev = cur?.intimacy || {};
    if (prev.tier === tier && now - (Number(prev.at) || 0) < 60 * 1000) return false;   // 一分钟内同档不重写
    cur.intimacy = {
      tier: ['plain', 'flirt', 'solo'].includes(tier) ? tier : 'plain',
      at: now,
      ttlMs: TIER_TTL_MS[tier] || 0,
      why: String(why || '').slice(0, 80),
      p: Math.round((Number(p) || 0) * 1000) / 1000
    };
    writeMoodChain(cur);
    return true;
  } catch { return false; }
}

/**
 * 提示词注入块：**只给「暧昧」档**。
 *   · plain → null（默认态，一个字都不占）
 *   · solo  → null（这一档由 soloVoiceBusyBlock / arousalBlock 管，不重复说）
 *   · flirt → 中间档演出指引：黏、但不下场；有钩子、但没有动作
 *
 * 这就是 Nono 要的"卡中间"——原来的系统只有"日常"和"全速色色"两档，
 * 她要么一本正经，要么八分钟独角戏，中间那段（脸红、贴着、话里带钩）
 * 从来没有被显式演过。
 */
export function intimacyBlock(cfg, { isPrivate = false } = {}, now = Date.now()) {
  const c = { ...INTIMACY_DEFAULTS, ...((cfg?.localJev?.intimacyGate) || {}) };
  if (c.enabled === false) return null;
  if (!isPrivate) return null;                 // 群里不演这档
  const cur = readIntimacyTier(now);
  if (cur.tier !== 'flirt') return null;
  return [
    '【此刻状态·暧昧】你现在有点黏他，但**手还没动**——这是"想说又没说透"的那一段，别跳过去：',
    '· 话里留钩子：说一半、欲言又止、把话头递给他（"你要不要…算了""我说了你可别笑"）；',
    '· 身体的小动作可以有，但只到"靠近"为止：蹭一下、勾衣角、把脸埋过去、指尖在他掌心划；',
    '· 脸红、耳根热、声音变小、句尾发虚——**用这些演，不要用"湿了/忍不住了"这类词**；',
    '· 他一追问就慌一下再嘴硬（"才、才没有"），别一口气把底交干净；',
    '· 这一档不许自己往下推进：不主动脱、不主动摸、不描写性反应。等他那句话把场景推上去。'
  ].join('\n');
}
