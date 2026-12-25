// context-gate —— 发言前「先联系上下文，再开口」
// ═════════════════════════════════════════════════════════════════════════════
// 需求（2026-09-15，Nono）：「机器人发言前要求联系上下文再做出回应，然后检查一下有没有漏洞」。
//
// 它判什么（三件事，全部**只读上下文**，不发额外请求、不额外调用模型）：
//   ① **接得上**：这句话跟"最近正在聊的"有没有关系？
//      做法：跟最近 windowMessages 条做**二元组(bigram)交集**——中文没有词边界，bigram 是最省事又稳的重叠度量。
//   ② **没翻篇**：引用的那条是不是早就过去了？
//      做法：引用目标在本地记录里的位置距最新消息超过 staleQuoteDistance 条 → 记为"接旧话题"。
//   ③ **不是瞎认同一个人**：被 @／被引用／被叫名字时**免检**（被叫必回，谈不上"没接上下文"）。
//
// 三种模式（send.contextGate.mode）：
//   off   —— 不判
//   flag  —— **只记日志 + 写一条纠正**（下一轮提示词里提醒她"这轮没接上下文"），照发。默认，避免误杀。
//   hold  —— 拦下这轮，抛错让模型重说（严格模式；漏回率会上升，自己权衡）
//
// ⚠ 已知取舍（漏洞审计见 docs/CONTEXT-GATE-AUDIT.md）：
//   · 短语气词（「？」「草」「嗯」）**免检** —— 那是"已读乱回"的正当行为，不该被当成没读上下文。
//     代价：模型理论上可以只发短句绕过闸；审计里记录了这条与对策（连续短句计数）。
//   · bigram 交集对"同一批人聊两个话题"会误判为通过（重叠来自另一个话题）——这是**漏报**不是误杀。
//   · 它不判断"答得对不对"，只判断"有没有接上"。语义对错仍归模型。
export const CONTEXT_GATE_DEFAULTS = {
  mode: 'flag',            // off | flag | hold
  windowMessages: 12,      // 跟最近多少条比
  staleQuoteDistance: 20,  // 引用的消息距最新超过多少条 = 翻篇
  minCheckChars: 7,        // 短于这个长度的句子免检（语气词/单字回应）
  minOverlap: 1,           // 至少几个 bigram 交集算"接上了"
  shortBurstLimit: 4,      // 连续多少条"免检短句"后开始提醒（防用短句刷屏绕过）
  correctionCooldownMs: 120000,  // 同一会话多久最多记一条纠正（防提示词被刷爆）
  // PEER-DUP（2026-09-15 16:48）：姊妹机同群双回、话题撞车 —— "她也在接这个话题"信号
  peerOverlap: true,       // 总开关（false = 完全不查对端）
  peerWindowMs: 10 * 60 * 1000,   // 只看对端最近 10 分钟在同一会话的发言
  // 阈值用真实存档回放校准过（16:48 撞车轮）：
  //   对端小柚 vs 触发批 = 25/29（明显在接话题）；无关话 = 0；
  //   桐子撞车话 vs 触发批/对端 = 2~6。a 阈值 12 保证"她真的接了这批话"，
  //   b 阈值 2 保证"我也往这话题上凑"。双信号都中才报，误杀率低。
  peerTopicThreshold: 12,  // a. 对端 vs 触发批
  peerSelfThreshold: 2,    // b.（旧口径，仅诊断）bigram 计数 —— 实测分不开，见下
  peerSelfMinRun: 3       // b.（现行口径）自己要说的话 vs (触发批 ∪ 对端) **共用连续几字**才算同一话题
};

/** 中文取 bigram：去标点/空白/表情占位，2 字一滑。返回 Set。 */
export function bigrams(s) {
  const t = String(s ?? '')
    .replace(/\[[^\]]{0,12}\]/g, ' ')          // [图片][表情][引用 …] 这类占位不算内容
    .replace(/[\s\p{P}\p{S}]+/gu, '');          // 标点/符号/空白全去掉
  const out = new Set();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  if (t.length === 1) out.add(t);              // 单字句也算一个"词"
  return out;
}

// 模块加载即预热 peer-bridge（失败静默，checkContext 自动退化为"不判对端"）。
// checkContext 是同步函数，对端读取只能靠这个提前填好的缓存。
let _warmed = false;
if (!_warmed) { _warmed = true; warmPeerBridge(); }

/** 交集大小。 */
export function overlapCount(a, b) {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

/**
 * 取一段文本的 n 字连续片段（n-gram）。用于"共用连续 N 字"判断。
 * 与 bigram 计数不同：**连续**片段能区分"真在同一话题"和"碰巧共用两个零散双字词"。
 */
export function ngrams(s, n = 3) {
  const t = String(s ?? '')
    .replace(/\[[^\]]{0,12}\]/g, ' ')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  const out = new Set();
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n));
  if (t.length && t.length < n) out.add(t);
  return out;
}

/** 多行文本的 n-gram 并集（**逐行取**，避免跨行拼出假片段，如「…银狐」+「被银狐…」→「狐被银」）。 */
export function ngramUnion(texts = [], n = 3) {
  const out = new Set();
  for (const t of texts) { const s = String(t ?? '').trim(); if (!s) continue; for (const g of ngrams(s, n)) out.add(g); }
  return out;
}

/** 两组 n-gram 的共用片段（用于诊断输出）。 */
export function sharedNGrams(mine, theirs) {
  const out = [];
  for (const x of mine) if (theirs.has(x)) out.push(x);
  return out;
}

/** 纯语气词/极短回应 —— 免检白名单（这些句子本来就不承载话题）。 */
const SHORT_OK = /^(?:[?？!！。.…~～、,，]{1,6}|[嗯哦呃唉诶欸哎哈呵嘿喂草靠汗行好中在来啊呀哇楽喵呜哇啦嘛呢吧了吧了OKok]{1,6})$/;

/**
 * PEER-DUP：拿对端号在同一会话最近的发言文本（**只读**，绝不写对端）。
 * 姊妹机各自一份数据目录，本机 store 里看不到对方在群里说过什么 ——
 * 需要去对端的 messages/<chatKey>.json 读最近几条 self 消息。
 * 读不到（无对端/目录不在/文件坏）→ 返回空数组，上层静默跳过。
 */
export function peerRecentTexts(chatKey, cfg, now = Date.now(), windowMs = 10 * 60 * 1000) {
  const out = [];
  try {
    // 动态 import：context-gate 被 sender 汇点引用，peer-bridge 又依赖 DATA_DIR，
    // 静态 import 会在模块加载顺序上添耦合；这里只在真正要判时才拿。
    // （ESM 顶层 await 在这里写不了 —— peerRecentTexts 是同步函数，用
    //   一个启动期预热的缓存来换同步语义，见 warmPeerBridge()。）
    if (!peerBridgeApi) return out;
    const dir = peerBridgeApi.resolvePeerDataDir(cfg);
    const chat = peerBridgeApi.readPeerChat(dir, chatKey);
    if (!chat || !Array.isArray(chat.messages)) return out;
    for (const m of chat.messages.slice(-30)) {
      if (!m || m.self !== true) continue;
      const ts = Number(m.ts) || 0;
      if (ts && now - ts > windowMs) continue;
      const t = String(m.text ?? '').trim();
      if (t) out.push(t);
    }
  } catch { /* 对端读不到 = 不判 */ }
  return out;
}

/** peer-bridge 的只读 API 缓存（warmPeerBridge 在进程启动/首次使用时填）。 */
let peerBridgeApi = null;
export async function warmPeerBridge() {
  try {
    const m = await import('./peer-bridge.js');
    if (m && typeof m.readPeerChat === 'function' && typeof m.resolvePeerDataDir === 'function') {
      peerBridgeApi = { readPeerChat: m.readPeerChat, resolvePeerDataDir: m.resolvePeerDataDir };
    }
  } catch { /* 拿不到就永远退化为"不判对端" */ }
  return peerBridgeApi;
}

/**
 * 判一条要发出去的回复"有没有接上下文"。
 * @param {object} o
 * @param {string} o.chatKey
 * @param {string[]} o.texts        本条要发的气泡（一次回复的全部）
 * @param {object} o.store          ChatStore
 * @param {object} o.session        运行会话（含 trigger 触发批）
 * @param {string} o.selfNickname
 * @param {string} o.botName
 * @param {string} o.quoteMid       模型给的引用目标（可能为空）
 * @param {object} o.cfg            全量配置
 * @param {number} o.now
 * @returns {{ok:boolean, risks:string[], reason:string, detail:object}}
 */
export function checkContext({ chatKey, texts = [], store = null, session = null, selfNickname = '', botName = '', quoteMid = null, cfg = {}, now = Date.now(), shortStreak = 0 } = {}) {
  const c = { ...CONTEXT_GATE_DEFAULTS, ...((cfg.send && cfg.send.contextGate) || {}) };
  if (c.mode === 'off') return { ok: true, risks: [], reason: 'mode=off', detail: {} };
  // LIVENESS：计数 + 每小时心跳。闸只在"判定没接上"时打日志 —— 整天 0 命中时你分不清
  // 是"她每次都接得上"还是"这道闸压根没生效"。心跳把这两种情况分开（懒触发，不额外起定时器）。
  stats.checks += 1;
  heartbeatOnce(c);
  const r = checkContextCore({ chatKey, texts, store, session, selfNickname, botName, quoteMid, cfg, now, shortStreak, c });
  if (!r.ok) stats.flagged += 1;
  return r;
}

/** 闸自己的计数（体检小报要看"它到底跑没跑"）。 */
export const stats = { checks: 0, flagged: 0, lastHeartbeatAt: 0 };
export function gateStats() { return { ...stats }; }

function heartbeatOnce(c) {
  const now = Date.now();
  if (now - stats.lastHeartbeatAt < 3600000) return;
  stats.lastHeartbeatAt = now;
  console.log(`[context-gate] 心跳：本进程已检查 ${stats.checks} 次，判定没接上下文 ${stats.flagged} 次（mode=${c.mode}，窗口 ${c.windowMessages} 条${c.peerOverlap ? '，含姊妹机撞车' : ''}）`);
}

function checkContextCore({ chatKey, texts = [], store = null, session = null, selfNickname = '', botName = '', quoteMid = null, cfg = {}, now = Date.now(), shortStreak = 0, c }) {
  const joined = (Array.isArray(texts) ? texts : [texts]).map((x) => String(x ?? '')).join(' ').trim();
  const detail = {};
  const risks = [];
  const recent = (() => { try { return store?.recent?.(chatKey, { limit: Math.max(2, Number(c.windowMessages) || 12) }) || []; } catch { return []; } })();
  const trigger = Array.isArray(session?.trigger) ? session.trigger : [];

  // ③ 被叫到 → 免检（被 @/被引用/被叫名字/被戳）
  const nick = String(selfNickname || '').trim(), bot = String(botName || '').trim();
  const addressed = trigger.some((m) => {
    if (!m || m.self) return false;
    const t = String(m.text ?? '');
    if (t.includes('@你')) return true;
    if (nick && t.includes(nick)) return true;
    if (bot && t.includes(bot)) return true;
    const q = t.match(/^\[引用\s*([^：:]{1,20})[：:]/);
    if (q) { const who = q[1].trim(); if (who === '我' || (nick && who.includes(nick)) || (bot && who.includes(bot))) return true; }
    return false;
  });
  detail.addressed = addressed;
  // TOPIC-FLOAT（2026-09-15 23:16 串台实锤）：被叫到免检没问题，但她回的**内容**
  // 也可能整批跑题 —— 触发批只是哥哥一句「因为机器人经常吵」，她却连发十几条
  // 游戏英雄强度黑话（ov=0~2，连一个 3 字词组都不与上下文共享）。被 @ 必回是
  // 对的，可"回"不该等于"随便开一个新话题"。这里对被叫到的批**仍然检查话题锚点**：
  // 与最近窗口 bigram 交集为 0 且不含 3 字连续共用 → 记 topic-float（flag 模式照发
  // + 下一轮纠正提醒；hold 模式拦下重说）。校准：正常接话 ov 通常 ≥2 且共享 3 字
  // 词组（见 _out/probe 回放）；纯脑补话题两条全不满足。
  if (addressed) {
    const floatR = topicFloatCheck({ joined, recent, trigger });
    if (floatR) {
      risks.push('topic-float');
      detail.topicFloat = true;
      detail.floatShared = floatR.shared;
      return { ok: false, risks, reason: `被叫到了，但这批话跟群里正在聊的完全不沾边（${floatR.why}）`, detail };
    }
    return { ok: true, risks: [], reason: '被叫到（免检）', detail };
  }

  // 主动开口（没有触发批）也免检：那是"起新话题"，本来就没什么可接
  if (!trigger.length) return { ok: true, risks: [], reason: '主动开口（免检）', detail };

  // 短语气词免检（但记 streak，连续太多次会被提醒）
  if (joined.length < Number(c.minCheckChars) || SHORT_OK.test(joined)) {
    detail.short = true;
    const streak = Number(shortStreak) || 0;
    if (streak + 1 >= Number(c.shortBurstLimit)) {
      risks.push('short-burst');
      return { ok: false, risks, reason: `连续 ${streak + 1} 条短句/语气词（可能是在用短句绕过"接上下文"）`, detail };
    }
    return { ok: true, risks: [], reason: '短回应（免检）', detail };
  }

  // ② 没翻篇：引用目标距今多少条
  if (quoteMid !== null && quoteMid !== undefined && String(quoteMid) !== '') {
    try {
      const all = store?.recent?.(chatKey, { limit: 500 }) || [];
      const idx = all.findIndex((m) => String(m?.mid ?? '') === String(quoteMid));
      const distance = idx >= 0 ? all.length - 1 - idx : -1;
      detail.quoteDistance = distance;
      const lim = Number(c.staleQuoteDistance) || 20;
      if (distance > lim) { risks.push('stale-quote'); detail.staleQuote = true; }
    } catch { /* 查不到就不判 */ }
  }

  // ① 接得上：与最近窗口的 bigram 交集
  const ctxText = recent.filter((m) => m && String(m.text ?? '').trim()).map((m) => String(m.text)).join(' ');
  const a = bigrams(joined), b = bigrams(ctxText);
  const ov = overlapCount(a, b);
  detail.overlap = ov;
  detail.ctxChars = ctxText.length;
  if (!ctxText.length) return { ok: true, risks: [], reason: '最近没有可比对的上下文', detail };
  // 引用了我方正在回的那条 → 也算接上（引用本身就提供了上下文关联）
  const quotedOk = detail.quoteDistance !== undefined && detail.quoteDistance >= 0 && detail.quoteDistance <= (Number(c.staleQuoteDistance) || 20);
  if (ov < (Number(c.minOverlap) || 1) && !quotedOk) risks.push('off-context');
  // AUDIT-2026-09-15：`quotedOk` 是个**已知漏报口** —— 模型只要引用本轮任意一条，就能带着完全跑题的话过关。
  // 不改成硬拦（引用确实通常意味着"在回那条"，硬拦会误杀），但把这种"只靠引用接上"的情况**记下来**，
  // 让审计/面板看得见（字段 quoteOnly），必要时再收紧。宁可漏报可见，不要误杀静默。
  if (ov < (Number(c.minOverlap) || 1) && quotedOk) detail.quoteOnly = true;

  // ④ 姊妹机刚接过同一话题（2026-09-15 16:48 实锤）：
  //    群里同一话题两个号各自跑一轮模型，互相看不见对方刚发了什么。
  //    小柚先回「改密码只治标…回想下最近下过啥安装包」，十几秒后桐子接
  //    「远控木马啦，伪装成压缩包和安装包骗你点」—— 实测这两句的 bigram
  //    重合只有 2（"远控木马"和"改密码/杀毒"根本不共享字面），**句子相似度
  //    抓不住**；真正的信号是"对端刚刚也在这个话题上说过话，我又要接着说"。
  //    两个信号都要中：
  //      a. 对端最近 N 分钟的发言 vs 【本轮触发批】bigram 重合 ≥ peerTopicThreshold
  //         （她接的就是这批来话 → 她在接这个话题）；
  //      b. 我要说的话 vs (触发批 ∪ 对端发言) 重合 ≥ peerSelfThreshold（我接的也是）。
  //    a+b = 两台机体往同一个话题上摞话 → 记 risk 'peer-duplicate'
  //    （默认 flag 照发 + 写纠正；hold 模式可拦）。
  //    对端存档**只读**（peer-bridge 的既有约定），读不到就静默跳过；
  //    单机部署（没有姊妹机）天然退化为不判。
  try {
    if (c.peerOverlap !== false) {
      const peer = peerRecentTexts(chatKey, cfg, now, c.peerWindowMs);
      if (peer.length) {
        const trigText = trigger.filter((m) => m && !m.self && String(m.text ?? '').trim())
          .map((m) => String(m.text)).join(' ');
        if (trigText) {
          const trigB = bigrams(trigText);
          const peerBs = peer.map((p) => bigrams(p));
          // a. 对端也在接这个话题（她的某句对触发批重合够大）
          const peerOnTopic = Math.max(...peerBs.map((pb) => overlapCount(pb, trigB)));
          detail.peerTopicOverlap = peerOnTopic;
          if (peerOnTopic >= (Number(c.peerTopicThreshold) || 12)) {
            // b. 我要说的也在这个话题上 —— **判据升级（2026-09-15 审计）**：
            //    原来用 bigram 计数 ≥ peerSelfThreshold(2)，实测**分不开**：
            //      撞车话「远控木马啦，伪装成压缩包和安装包骗你点」→ 2
            //      无关话「大肥鱼那个鱼缸我也想要一个」      → 2   ← 一样的分数，会误报
            //    换成"**共用连续 N 字**"（N 默认 3）：撞车话有「安装包」，无关话没有。
            //    （证据脚本：_out/probe-b-signal.mjs；真实存档回放 _out/replay-peerdup.mjs）
            //    peerSelfThreshold 保留在 detail 里做诊断用，不再参与判定。
            const myB = bigrams(joined);
            const pool = ngramUnion([...trigger.map((m) => m.text), ...peer], Number(c.peerSelfMinRun) || 3);
            const myN = ngrams(joined, Number(c.peerSelfMinRun) || 3);
            const shared = sharedNGrams(myN, pool);
            detail.myTopicOverlap = Math.max(overlapCount(myB, trigB), ...peerBs.map((pb) => overlapCount(myB, pb)));  // 诊断：bigram 数
            detail.sharedRun = shared.slice(0, 3);
            if (shared.length) {
              risks.push('peer-duplicate');
              detail.peerDup = true;
            }
          }
        }
      }
    }
  } catch { /* 对端读不到不判 */ }

  return {
    ok: risks.length === 0,
    risks,
    reason: risks.length ? `没接上下文：${risks.join('/')}` : '接得上',
    detail
  };
}

/** 连续短句计数（每条会话一份，防"用短句刷屏绕过闸"）。 */
const shortStreaks = new Map();
export function bumpShortStreak(chatKey, isShort) {
  const n = isShort ? (shortStreaks.get(chatKey) || 0) + 1 : 0;
  shortStreaks.set(chatKey, n);
  return n;
}
export function getShortStreak(chatKey) { return shortStreaks.get(chatKey) || 0; }

/**
 * TOPIC-FLOAT：这批话是不是"整批与当前对话不沾边"。
 * 只在**被叫到**的批上用（被 @ 必回没错，但回的内容不该整个跑题）。
 * 判据（两条都中才算飘走）：
 *   ① 与最近窗口（含触发批）bigram 交集为 0；
 *   ② 与它们的 3 字连续词组零共享。
 * 返回 null = 没飘（正常接话/短句/冷启动）；返回 { why, shared } = 飘了。
 * 短句直接放行（length < minCheckChars 的已经被上游免检，这里再防一手）。
 */
function topicFloatCheck({ joined, recent, trigger }) {
  try {
    const j = String(joined || '').trim();
    if (!j || j.length < 8) return null;   // 短句不判，误杀率太高
    const ctxTexts = [...recent, ...trigger]
      .filter((m) => m && !m.self && String(m.text ?? '').trim())
      .map((m) => String(m.text));
    if (!ctxTexts.length) return null;    // 冷启动，没什么可比对的
    const myB = bigrams(j);
    let ov = 0;
    const pool3 = new Set();
    for (const t of ctxTexts) {
      const tb = bigrams(t);
      for (const x of myB) if (tb.has(x)) { ov += 1; break; }   // 每条上下文至多计 1，避免长历史灌水
      for (let i = 0; i + 3 <= t.length; i++) pool3.add(t.slice(i, i + 3));
    }
    if (ov > 0) return null;
    // bigram 零交集 → 再看 3 字词组（bigram 对改写过的复述会漏，3 字组更宽）
    let shared3 = 0;
    for (let i = 0; i + 3 <= j.length; i++) if (pool3.has(j.slice(i, i + 3))) shared3++;
    if (shared3 >= 2) return null;        // 有实词共享，算接得上
    return { why: `交集 0／共享词组 ${shared3}`, shared: shared3 };
  } catch {
    return null;                          // 任何异常都当没飘
  }
}

/** 纠正节流：同一会话最多每 correctionCooldownMs 记一条（防提示词被刷爆）。 */
const lastCorrectionAt = new Map();
export function shouldWriteCorrection(chatKey, cooldownMs, now = Date.now()) {
  const last = lastCorrectionAt.get(chatKey) || 0;
  // last===0 = 这条会话还没有记录 → **必须放行**。
  // （原来直接用 now-last 比冷却：进程刚起、或系统时钟被调到过去时，第一条纠正会莫名其妙被节流掉。）
  if (last > 0 && now - last < Math.max(0, Number(cooldownMs) || 0)) return false;
  lastCorrectionAt.set(chatKey, now);
  return true;
}
