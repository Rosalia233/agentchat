// topic-continuation —— 话题延续判定（2026-09-19，Nono："群里艾特聊完后他又发了消息，
// 检索这句和刚聊的内容是不是同一个话题，是就回复而不是静默"）
//
// 病根（群 1098345913 / 1073975400 实案）：他 @ 她聊完一段，几秒后又补一句**没 @** 的
// 同话题尾巴（「又没说不让色色」「逛街去了啊，行」）。档位判定里没 @ / 没关键词 /
// 随机骰子没中 → shouldRespond=false → 消息被标已读静默。真人不会聊到一半突然装死。
//
// 修法（纯本地、零 token、不调模型）：群聊未命中档位时，用**轻量词面相似度**比
// 「这批未读」和「她刚说完的那段对话」——命中同话题特征就救回（shouldRespond=true）。
//
// 设计原则（和 self-state 事故同一课）：
//   · 只救**她刚刚参与过**的对话（他的补句紧跟着她的发言），不主动开新话头；
//   · 阈值宁可偏高：救错一条 = 她多说一句（无害），漏救 = 聊天断链（体验差）；
//   · 判定失败/存档读不到 → 一律不救，绝不挡正常消息流。
//
// 相似度算法（不用 embedding，零成本）：
//   1. 双向词重叠：取两边的中文 2-gram + 英文/数字词，Jaccard 相似度；
//   2. 同话题补充信号：他的新消息很短（≤12 字）且出现在她发言后 N 分钟内
//      （真人接话习惯：短句 = 追加/回应，长段 = 新话头）；
//   3. 两边都满足阈值才算同话题。

export const TOPIC_CONT_DEFAULTS = {
  enabled: true,
  // 时间窗：她最后一发言到现在多久内，他的话还算"接这段"
  windowMs: 10 * 60 * 1000,
  // 词面相似度阈值（Jaccard 0-1）：达到就救
  simThreshold: 0.12,
  // 短句直通：她刚说完 ≤90s 内、他这句 ≤12 字（带问号/语气词更算）→ 不看词面直接算接话
  shortFollowMs: 90 * 1000,
  shortFollowMaxLen: 12,
  // 救回后带的条数（对齐 tier 3 的 randomCount）
  count: 12
};

/** 中文 2-gram + 英文/数字词的粗分词（够用即可，不追求语言学正确）。 */
function tokens(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return new Set();
  const out = new Set();
  // 英文/数字串
  for (const m of s.match(/[a-z0-9]+/g) || []) if (m.length >= 2) out.add(m);
  // 中文 2-gram
  const han = s.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 1 < han.length; i += 1) out.add(han.slice(i, i + 2));
  // 单字兜底（很短的消息，比如「？」）
  if (han.length === 1) out.add(han);
  return out;
}

/** Jaccard 相似度（0-1）。 */
export function textSimilarity(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/**
 * 话题延续判定：这批未读是不是「她刚参与的对话」的同话题接续？
 *
 * @param {object} p
 * @param {Array}  p.entries      本批未读（triggerEntries，peek 来的就行）
 * @param {Array}  p.recent       存档尾部（store.recent，含 self；调用方已排除本批）
 * @param {number} [p.now]        现在时间戳
 * @param {object} [p.cfg]        完整 config（读 topicContinuation 段）
 * @returns {{hit:boolean, sim:number, reason:string, via:string}|null} null=不适用（不是群聊/没有她发言/坏档），hit=true 才救
 */
export function topicContinuationHit({ entries = [], recent = [], now = Date.now(), cfg = null } = {}) {
  try {
    const c = { ...TOPIC_CONT_DEFAULTS, ...((cfg?.topicContinuation) || {}) };
    if (c.enabled === false) return null;
    const texts = (entries || []).map((e) => String(e?.text ?? '')).filter(Boolean);
    if (!texts.length) return null;

    // 只看群聊场景（私聊本来就近乎必回）——由调用方传 kind，这里不重复判

    // 她最近的发言（self），排除本批
    const selfMsgs = (recent || []).filter((m) => m && m.self && m.ts && String(m.text || '').trim());
    if (!selfMsgs.length) return null;
    const lastSelf = selfMsgs[selfMsgs.length - 1];
    const sinceSelf = Number(now) - Number(lastSelf.ts);
    if (sinceSelf < 0 || sinceSelf > Number(c.windowMs)) return null;

    // 他这批最早的时间（都在窗内才算接话）
    const firstTs = Math.min(...(entries || []).map((m) => Number(m?.ts) || Infinity).filter(Number.isFinite));
    if (!Number.isFinite(firstTs) || firstTs < Number(lastSelf.ts) - 5000) return null; // 早于她发言 = 不是接她的话

    // 对话参照文本：她最后一条发言 + 之后别人的发言（他这句之前，同一小段里聊的东西）
    const after = (recent || []).filter((m) => m && m.ts >= Number(lastSelf.ts) && !m.self && String(m.text || '').trim());
    const refTexts = [String(lastSelf.text || ''), ...after.map((m) => String(m.text || ''))];
    const ref = refTexts.join(' ');

    const incoming = texts.join('\n');

    // ① 词面相似度
    const sim = textSimilarity(incoming, ref);
    if (sim >= Number(c.simThreshold)) {
      return { hit: true, sim: Math.round(sim * 100) / 100, reason: '话题延续·词面相似', via: 'sim' };
    }

    // ② 短句接话：她刚说完不久 + 他这句很短（追补/回应的形态）。
    // 词面关不住短句（「逛街去了啊，行」和她的话零词重叠也是真接话），但阈值测试
    // 口径要能全关：simThreshold > 0.5 视为"用户明确只要强相似"——短句路也让位。
    const sinceSelfShort = Number(firstTs) - Number(lastSelf.ts);
    const shortLen = Math.max(...texts.map((t) => t.length));
    if (c.shortFollowMs > 0 && sinceSelfShort >= 0 && sinceSelfShort <= Number(c.shortFollowMs)
      && shortLen <= Number(c.shortFollowMaxLen) && Number(c.simThreshold) <= 0.5) {
      return { hit: true, sim: Math.round(sim * 100) / 100, reason: '话题延续·短句接话', via: 'short' };
    }

    return { hit: false, sim: Math.round(sim * 100) / 100, reason: '话题不延续', via: '' };
  } catch {
    return null;   // 判定出错就当不适用，绝不挡消息
  }
}
