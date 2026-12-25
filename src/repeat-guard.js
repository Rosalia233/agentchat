// repeat-guard —— 出站防复读（同一句话别再说第二遍）
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-09-15 01:54~01:56，小柚私聊）：
//   哥哥：「你们两个，来睡觉吧」→ 她：「来了来了…哥哥催什么嘛」
//   …几分钟后哥哥说「晚安哦」→ 她：「来了来了…人家早就爬过去了嘛，就等哥哥开口」
//   两句几乎一模一样，而且**该收尾的时候还在加码**。
//
// 这里只做一件事：拿她要发的话和**她最近说过的话**比相似度，太像就拦下（顺便记一条纠正，
// 让她下一轮知道"你刚复读过了"）。判据用字符二元组的 Jaccard，对中文短句够用且零依赖。
//
// 刻意放在 sender 汇点上（所有出站消息都过它）：工具发的、抢救层发的、插件发的都拦得住。
export const DEDUPE_DEFAULTS = {
  enabled: true,
  windowMs: 10 * 60 * 1000,   // 只跟最近 10 分钟自己说过的话比
  threshold: 0.78,            // 二元组重合度阈值（换了几个字的同一句）
  prefixRatio: 0.4,           // 公共前缀占短句的比例阈值（"来了来了…" 这种开头复读）
  minLen: 6,                  // 太短的话（"嗯""好"）不比
  phraseLen: 8,               // ④ 最长公共子串阈值（2026-09-29：换了开头结尾、中间整段照抄的语义复读）
  lcsRatio: 0.45,             // ④ 撞车段还得占旧句的这个比例（2026-10-26 CITE-SHELF，见下方注释）
  gibberishExempt: true       // 浪语/纯语气短句豁免（见 isGibberishLine）
};

/** 浪语起头字（齁哦嗯唔啊…这类只剩音节的） */
const GIBBER_HEAD = /^(齁|哦|噢|嗯|唔|啊|呀|哈|呜|嗷|呃|呼|嘶|嘿|唉)/;

/**
 * 这句话是不是"浪语/纯语气"（临界的浪叫、重复的小段、只剩音节）。
 *
 * 为什么要它：2026-09-15 加了「临界的句子要碎、要重复」这条演出要求
 * （「齁哦哦哦…」「要去…要去…去了去了去了…」），可防复读是按**逐字相似**判的——
 * 会把用户点名要的那些浪叫当成"复读"拦掉。所以这类短句豁免：
 *   · 同一个小段重复 ≥2 遍        → 去了去了去了 / 不行了不行了 / 哦哦哦
 *   · 起头是语气字且整句没几个不同的字 → 齁哦哦哦 / 嗯嗯啊 / 呜…呜…
 *   · 一共就两三个不同的字        → 啊啊啊
 * 长句（>18 字）永远不豁免 —— 那是内容，复读就该拦。
 */
export function isGibberishLine(text, opts = {}) {
  const norm = normalizeForRepeat(text);
  if (!norm) return true;                                  // 纯标点/表情 = 没内容
  if (norm.length > (opts.maxLen ?? 18)) return false;
  // ① 小段连着重复**且够长**（去了去了去了 / 不行了不行了）—— 门槛放到 6 字，
  //    否则「来了来了」「晚安哦」这种**有实义的短句复读**会被豁免掉（审计脚本抓出来的漏洞）
  if (norm.length >= 6 && /^(.{1,3})\1+$/.test(norm)) return true;
  // ② 整句只剩语气字（啊啊啊 / 齁哦哦哦 / 嗯嗯）—— 用白名单，不再用"不同字少"这种粗判据
  if (/^[啊嗯唔哦噢哈呜呀齁嗷呃呼嘶嘿唉哟~～…]+$/.test(norm)) return true;
  return false;
}

/** 归一化：去标点/空白/表情/波浪号，只留字与数字。 */
export function normalizeForRepeat(text) {
  return String(text ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：,.!?;:"'“”‘’（）()【】\[\]{}<>《》~～…—\-—_*#@￥$%^&+=|\\/]/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .toLowerCase();
}

/** 字符二元组集合。 */
function bigrams(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  if (!out.size && s.length) out.add(s);
  return out;
}

/** 相似度（0~1）。 */
export function similarity(a, b) {
  const x = normalizeForRepeat(a);
  const y = normalizeForRepeat(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigrams(x);
  const B = bigrams(y);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  const union = A.size + B.size - inter;
  return union ? inter / union : 0;
}

/** 最长公共子串长度（归一化后；语义复读判据用）。 */
function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

/**
 * 这句话是不是复读。
 * 四个信号，命中任一即算：
 *   ① 归一化后完全相同；
 *   ② **公共前缀**够长（实测那两句是「来了来了…」开头一模一样）：
 *      前缀 ≥ max(4, 短句长度 × prefixRatio)；
 *   ③ 二元组重合度（换了几个字的同一句）：Jaccard ≥ threshold；
 *   ④ **最长公共子串** ≥ phraseLen（2026-09-29，Nono 复读实锤：重试队列里挤出的两批回复
 *      「哥，我箱子里全是黑的」整段照抄但首尾换话——Jaccard 0.5x / 前缀 0 都拦不住）。
 *      阈值 8 字：人名+实义片段连抄 8 字就当复读；浪叫豁免照常先行。
 * @param {string} text 待发文本
 * @param {string[]} prevTexts 她最近说过的话
 * @param {object} [opts]
 * @returns {{hit:boolean, score:number, quote:string, why:string}|null}
 */
export function findRepeat(text, prevTexts = [], opts = {}) {
  const cfg = { ...DEDUPE_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const norm = normalizeForRepeat(text);
  if (norm.length < cfg.minLen && norm.length < 2) return null;
  // 浪语/纯语气短句豁免：临界的浪叫本来就该重复（"去了去了去了"），别当复读拦掉
  if (cfg.gibberishExempt !== false && isGibberishLine(text)) return null;
  let best = null;

  for (const prev of prevTexts || []) {
    const p = String(prev ?? '');
    if (!p) continue;
    const pn = normalizeForRepeat(p);
    // ⚠️ 一字不差的**短句**也要拦：原来先过滤 minLen(6)，于是「晚安哦」「来了来了」这种
    //    3~5 字的整句复读原样放过去（审计脚本拿真机数据跑出来的漏洞）。
    //    短句只走"完全相同"这条判据，不走相似度（否则"嗯"和"嗯嗯"就误伤了）。
    if (pn === norm) {
      if (norm.length >= 2 && (!best || best.score < 1)) best = { hit: true, score: 1, quote: p.slice(0, 40), why: 'exact' };
      continue;
    }
    if (pn.length < cfg.minLen) continue;

    let why = '';
    let score = 0;
    {
      // ② 公共前缀
      let i = 0;
      while (i < norm.length && i < pn.length && norm[i] === pn[i]) i += 1;
      const shorter = Math.min(norm.length, pn.length);
      const prefixRatio = shorter ? i / shorter : 0;
      if (i >= Math.max(4, Math.round(shorter * (cfg.prefixRatio ?? DEDUPE_DEFAULTS.prefixRatio)))) {
        why = `prefix(${i})`;
        score = Math.max(score, Math.min(0.99, prefixRatio));
      }
      // ③ 二元组 Jaccard
      const j = similarity(text, p);
      if (j >= cfg.threshold) {
        if (j > score) { why = `jaccard(${j})`; score = j; }
      }
      // ④ 最长公共子串（2026-09-29：换头换尾、中段照抄的语义复读——
      //    重试队列挤出的两批回复就长这样，Jaccard/前缀都拦不住）
      // CITE-SHELF（2026-10-26 21:5x，Nono 截图"这是固定回复吗 跑题了"）：
      // 加一条**撞车段必须占较短文本的相当比例**的下限。旧句可能长于待发文本，
      // 这种情况下待发文本就是能撞上的全部范围；用较长一侧做分母会误放原本要抓的整段复读。
      const phraseLen = Number(cfg.phraseLen) || 8;
      const lcs = longestCommonSubstring(norm, pn);
      const lcsNeed = Math.max(phraseLen, Math.round(Math.min(norm.length, pn.length) * (cfg.lcsRatio ?? DEDUPE_DEFAULTS.lcsRatio)));
      if (lcs >= lcsNeed) {
        const s = Math.min(0.99, lcs / 10);
        if (s > score) { why = `lcs(${lcs})`; score = s; }
      }
    }
    if (why && (!best || score > best.score)) best = { hit: true, score: Math.round(score * 100) / 100, quote: p.slice(0, 40), why };
  }
  return best;
}

// ═══ CITE-SHELF（2026-10-26 21:5x，Nono 截图"这是固定回复吗 跑题了"）════════════
// 实锤（小柚 家群）：
//   21:33 她「唔…哥哥真坏，明明都被我亲够了…还贪心。（脸颊在他胸口蹭了蹭…）那…再亲一下下～」✓
//   21:34 哥哥「@小柚 mua~! mua! 够不够 不够继续亲死你」
//   21:34 她「（脸颊在他胸口蹭了蹭）唔……哥哥真坏～明明都亲到我了……还要」→ REPEAT-GUARD **lcs(9)** 拦
//   → 整批全灭 → ADDRESSED-PAD 垫「嗯，我在。」→ 截图里那句答非所问。
//
// 两个数字摆一起就看清了：那次 **similarity 只有 0.372**（③ 判据根本没到 0.78），
// 唯一命中的是 ④「连续 9 个字相同」（哥哥真坏/明明都）。撒娇戏里这九字是固定搭配，
// 不是复读。④ 当初是为抓"换头换尾、中段整段照抄"（重试队列那批，撞车段占旧句一半以上），
// 结果被短套话命中了。
//
// 所以给 ④ 补一条下限：撞车段还得占旧句的 ≥ lcsRatio。0.45 是拿实锤两侧量出来的：
//   · 误伤那条：lcs 9 / 旧句 30 字 = 0.30 → 放行 ✓
//   · 目标复读：lcs 9 / 旧句 17 字 = 0.53 → 照拦 ✓（"换头换尾整段照抄"正是这个形态）
// ③ 的 0.78 一字未动 —— 真复读（整句换几个字）仍然照拦。
export const CITE_SHELF = { lcsRatio: 0.45 };

// ═══ SHORT-REPLAY（2026-10-26 20:3x，Nono："刚刚才说了一次手酸结果又说"）════════
// 实锤（椿花 家群）：
//   19:41:32「哥…手、好酸。（指尖在他掌心蹭了蹭）」
//   19:42:52「拆坏了。拆到关节的时候，卡住了。拧了半天才出来。」
//   20:17:31「哥。手好酸。」              ← 36 分钟后，同一件事当新闻再说一遍
//
// 为什么三道现成闸全漏：
//   · REPEAT-GUARD 窗口只有 10 分钟 → 36 分钟在窗外；
//   · REPLAY-GUARD 要求"归一化后 ≥10 字全等"→「哥手好酸」只有 4 字，够不着；
//   · REPHRASE-GUARD 要求双侧 ≥10 字 → 同上。
// 于是「手酸/好累/饿了」这类**短句状态重复**三条路全通。它们恰恰是最刺眼的：
// 长句重复还能当"强调"，4 个字重复就是"她忘了自己刚说过"。
//
// 判据只认**包含关系**（不认相似度）：短句太短，Jaccard 天然不稳
// （「哥手好酸」vs「哥手好酸指尖在他掌心蹭了蹭」Jaccard 只有 0.23）。
// 短句 A 被已说过的 B 包含（或反之）→ 同一件事说第二遍。
//
// 实测误伤面（2026-10-26 用三台 24h 真实存档跑）：212 条自己发的短句里只命中 **1 条**，
// 就是上面那条「哥。手好酸。」。所以门槛定 4 字（"嗯/好/在/我知道了"里的纯语气由
// isGibberishLine 先放行），不另设白名单。
export const SHORT_REPLAY_DEFAULTS = {
  enabled: true,
  minLen: 4,          // 4 字起判（"嗯""在""好"这类天然重复放过）
  maxLen: 10,         // ≥10 字归 REPLAY-GUARD / REPHRASE-GUARD 管，这里不重复管
  containment: true   // 允许"被包含"（长句里提过一次，隔一阵又拿短句提）
};

/**
 * 短句状态重复：这句话是不是"24h 内已经用另一句话说过一遍"。
 * @param {string} text 待发文本
 * @param {string[]} prevTexts 她 24h 内自己说过的话
 * @param {object} [opts]
 * @returns {{hit:boolean, score:number, quote:string, why:string}|null}
 */
export function findShortReplay(text, prevTexts = [], opts = {}) {
  const cfg = { ...SHORT_REPLAY_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const norm = normalizeForRepeat(text);
  if (!norm || norm.length < cfg.minLen || norm.length >= cfg.maxLen) return null;
  // 浪语/纯语气先放行（"啊啊啊""嗯嗯"本来就该重复）
  if (cfg.gibberishExempt !== false && isGibberishLine(text)) return null;
  for (const prev of prevTexts || []) {
    const p = String(prev ?? '');
    if (!p) continue;
    const pn = normalizeForRepeat(p);
    if (pn.length < cfg.minLen) continue;
    if (pn === norm) return { hit: true, score: 1, quote: p.slice(0, 40), why: 'short-exact' };
    if (cfg.containment !== false && (pn.includes(norm) || norm.includes(pn))) {
      return { hit: true, score: 0.9, quote: p.slice(0, 40), why: 'short-contain' };
    }
  }
  return null;
}

// ═══ FAM-LOOP（2026-10-15，Nono："去检查家庭群聊天记录查毛病"）═════════════════
// 实测（10-14 家群 16:14~21:04）：五小时死锁——"汤要糊了"×8、"五点半"×49、
// "拼好了"×22、"（不聊了，省点电）"×16。REPEAT-GUARD 拦不住：lcs≥8 挡不住 5 字
// 短语换皮（"汤要糊了…""汤要糊了啦"），Jaccard 也够不到（每句都在重新组装）。
// 真正的病是**短语传染**：一个 4+ 字短语被全场转述 N 遍。这里按"零件"判——
// 近窗池子里同一短语已被 ≥N 条不同消息说过、待发文本又大半由这些旧零件拼成 → 拦。
export const PHRASE_LOOP_DEFAULTS = {
  enabled: true,
  windowMs: 30 * 60 * 1000,   // 池子窗口：近 30 分钟（自己 + 姊妹）说过的话
  minLen: 3,                  // 短语最短长度（"汤要糊"3 字——实测 5 字门槛漏掉主犯；误伤由 coverage 挡）
  maxLen: 12,                 // 短语最长长度
  minCount: 2,                // 近窗内 ≥2 条**不同**消息含同一短语即可参评（实测死锁期零件频次 2~4）
  maxCheck: 40,               // 最多比近 40 条
  coverageMin: 0.45           // 待发文本被"成环短语"覆盖的比例下限（近半是旧零件才拦；新话占大头放行）
};

/** 剥单字虚词（"盒子**也**给你" vs 池里"盒子给你了"——虚词插队/收尾是同义复读，10-15 实测）。 */
const STRIP_PARTICLES = /[的了也又呢吧啊呀嘛哦哟哈嗯]/g;
// SYNONYM-FOLD（2026-10-15，15:11 家群实锤 + 17:41 私聊"三板斧"实锤）：
// "手好烫/手好热/手好暖"和"手好重/手好痒/手太粗糙"——字面不同、同族同构，逐字
// 计数全漏。归一化时把**手感评价家族**全部折叠成同一个字，整个家族进同一个计数桶
// （只影响成环判定，不影响发送文本）。
const foldSynonyms = (t) => t.replace(/[烫暖凉冷冰热重痒软酸麻糙]/g, () => '热');

/**
 * 短语成环检测。返回 {hit, score, phrase, count, coverage} 或 null。
 * 做法：池内每条消息取全部 [minLen, maxLen] 字子串（归一化+剥虚词后），统计每个子串
 * 出现在多少条**不同**消息里；再看待发文本包含哪些"已成环短语"，按最长优先
 * 贪心覆盖——覆盖率达到 coverageMin 才算命中（一句话里顺嘴提一次不拦）。
 */
export function findPhraseLoop(text, poolTexts = [], opts = {}) {
  const cfg = { ...PHRASE_LOOP_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const strip = (t) => foldSynonyms(normalizeForRepeat(t).replace(STRIP_PARTICLES, ''));
  const norm = strip(text);
  if (norm.length < cfg.minLen) return null;
  const pool = (poolTexts || [])
    .map(strip)
    .filter((t) => t && t.length >= cfg.minLen)
    .slice(-Math.max(1, cfg.maxCheck));
  if (pool.length < cfg.minCount) return null;
  // 短语 → 出现在多少条不同消息里（同一条消息内重复只算一次）
  const counts = new Map();
  for (const p of pool) {
    const seen = new Set();
    const maxL = Math.min(cfg.maxLen, p.length);
    for (let L = cfg.minLen; L <= maxL; L += 1) {
      for (let i = 0; i + L <= p.length; i += 1) seen.add(p.slice(i, i + L));
    }
    for (const s of seen) counts.set(s, (counts.get(s) || 0) + 1);
  }
  // 待发文本里命中的"成环短语"，按长度降序贪心覆盖（长短语优先吃掉字符，避免短词重复计）
  const hits = [];
  for (const [phrase, count] of counts) {
    if (count >= cfg.minCount && norm.includes(phrase)) hits.push({ phrase, count });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.phrase.length - a.phrase.length || b.count - a.count);
  let rest = norm;
  let covered = 0;
  let bestPhrase = '';
  let bestCount = 0;
  for (const h of hits) {
    if (rest.includes(h.phrase)) {
      covered += h.phrase.length;
      rest = rest.replace(h.phrase, '　');
      if (!bestPhrase) { bestPhrase = h.phrase; bestCount = h.count; }
    }
  }
  const coverage = norm.length ? covered / norm.length : 0;
  if (coverage < cfg.coverageMin) return null;
  return { hit: true, score: Math.min(0.99, coverage), phrase: bestPhrase, count: bestCount, coverage: Math.round(coverage * 100) / 100 };
}

// ═══ REPHRASE-GUARD（2026-10-16 深夜，HANDOFF 待办"salvage 通道口子"）═══════════
// 实测病：冷场主动轮从【过去状态】历史里抄自己的旧台词**换皮重发**——同一事件换词
// 重述（"刚把厨房收拾完了，累死我了" → "厨房收拾完啦，好累哦"）。三个既有闸都漏：
//   · REPLAY-GUARD：全等比较，换皮即过；
//   · REPEAT-GUARD：窗口只有 10 分钟 + 阈值 0.78 是为"近逐字"调的；
//   · PHRASE-LOOP：管的是短语成环，整句换皮不在它的 coverage 语义里。
// 判据：**三元组 Dice**（比二元组 Jaccard 更抗语序重排——换皮的核心手法就是换语序
// 换虚词），窗口 24h 同 REPLAY-GUARD，双侧 ≥10 字（寒暄惯用语天然豁免），
// 长度比 [0.5, 2.0]（换皮的两句 substance 相当）。阈值 0.55 偏激进——按"宁漏勿错"
// 原则本该调低门槛，但这是 24h 窗的**内容级**闸，误杀一天内的同话题新话代价更高，
// 故卡在真换皮样本实测值之上；R18 演出中调用方整体豁免（连续哀求天然同构）。
export const REPHRASE_DEFAULTS = {
  enabled: true,
  minLen: 10,          // 双侧规范化后最小长度（对齐 REPLAY-GUARD 的 ≥10）
  threshold: 0.35,     // 三元组 Dice 阈值（2026-10-16 深夜定标：真换皮 0.35~0.90，
                       // 同题新话 ≤0.10，无关 0——分离带 0.1~0.35，取 3.5 倍余量；
                       // 初值 0.55 是拍脑袋，实测连中等强度换皮 0.35~0.46 都漏）
  minRatio: 0.5,       // 长度比下限（待发/池句）
  maxRatio: 2.0,       // 长度比上限
  maxCheck: 300,       // 最多比最近 300 条（24h 池实测远小于此）
  gibberishExempt: true, // 浪语/纯语气豁免照常先行
  // CROSS-SISTER-ECHO（2026-10-17 语义层巡检发现）：三台共享同一个群、各自独立判复读，
  // 于是「雨变小了」三个人各说一遍（雨小了些呢／比刚才轻多了／雨小点了／雨声小点了…）
  // ——自复读闸只看自己 24h，看不见"姐妹三分钟前刚说过"。
  // 这里把群里他人（**排除哥哥**，因为接他的话是合法应答）近窗发言也纳入池子。
  // ⚠ 只能拦字面相似的那部分；"比刚才轻多了"这类换词同意图仍拦不住，
  //   彻底解要靠事件槽位（P1 轨道 B），此处先止血。
  crossSister: true,
  crossThreshold: 0.45,   // 跨人比自复读更严一档（避免误伤正常接话）
  crossWindowMs: 30 * 60 * 1000
};

/** 三元组集合。 */
function trigrams(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 2; i += 1) out.add(s.slice(i, i + 3));
  if (!out.size && s.length) out.add(s);
  return out;
}

/**
 * 换皮复读检测。返回 {hit, score, quote, why} 或 null。
 * @param {string} text 待发文本
 * @param {string[]} prevTexts 24h 内自己说过的话（调用方过滤，同 REPLAY-GUARD 池）
 * @param {object} [opts] REPHRASE_DEFAULTS 覆盖
 */
export function findRephrasedEcho(text, prevTexts = [], opts = {}) {
  const cfg = { ...REPHRASE_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const norm = normalizeForRepeat(text);
  if (norm.length < cfg.minLen) return null;
  if (cfg.gibberishExempt !== false && isGibberishLine(text)) return null;
  const A = trigrams(norm);
  let best = null;
  const pool = (prevTexts || []).slice(-Math.max(1, cfg.maxCheck));
  for (const prev of pool) {
    const p = String(prev ?? '');
    if (!p) continue;
    const pn = normalizeForRepeat(p);
    if (pn.length < cfg.minLen) continue;
    const ratio = pn.length ? norm.length / pn.length : 0;
    if (ratio < cfg.minRatio || ratio > cfg.maxRatio) continue;
    if (pn === norm) continue;   // 全等归 REPLAY-GUARD 管（语义分层，别双计）
    const B = trigrams(pn);
    let inter = 0;
    for (const g of A) if (B.has(g)) inter += 1;
    const dice = (A.size + B.size) ? (2 * inter) / (A.size + B.size) : 0;
    if (dice >= cfg.threshold && (!best || dice > best.score)) {
      best = { hit: true, score: Math.round(dice * 100) / 100, quote: p.slice(0, 40), why: `trigram-dice(${Math.round(dice * 100) / 100})` };
    }
  }
  return best;
}

// ─────────────────────────────────────────────────────────────────────────────
// PROP-LOOP —— 物件复读（同一件东西被反复提起）
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-10-19 巡检）：近 7 天家群里「汤」被提了 175 次、「围裙」74 次；
// 最狠的一段是 10-14 20:04 起 30 分钟内提「汤」14 次 —— 三姐妹围着一锅汤演。
//
// 为什么提示词管不住：familyGroupBlock 里写了「同一件东西全场最多提两次」，
// 但那是一条**静态规则**，模型读到它的时候正沉浸在这个话题里，规则敌不过上下文惯性。
// 而且三台各自判各自的，A 提完 B 看不到"这是第 3 次"。
//
// 这里做的是**出站计数闸**：拿待发文本里出现的物件词，跟**群里最近 30 分钟**
// （含姊妹和哥哥，因为"他也在聊这个"会强化话题）的提及次数比。超过上限就拦这一条。
//
// 刻意只在家庭群生效：公开群里"这个零件/那个配件"反复提是正常的，
// 家里围着锅汤说半小时才是病。
export const PROP_LOOP_DEFAULTS = {
  enabled: true,
  windowMs: 30 * 60 * 1000,   // 只看最近 30 分钟
  maxMentions: 6,             // 同一物件 30 分钟内被提 ≥6 次 → 这条别再提它
  minTextLen: 4,              // 太短的（"汤？"）不判
  // 只有这些"家里有具体所指的物件"才计数 —— 不写通用名词表，
  // 免得把"手机/门/灯"这类每句话都合法出现的词误判。
  // 2026-10-20 22:3x 补「伞 / 雨伞 / 葱花 / 肥牛」：今日家群实测 伞 21 次、雨 13 次、葱花 6 次，
  //   一个"下雨 + 伞"的梗从 17:30 撑到 18:30（29 条无哥哥参与的连发），
  //   而这个闸一次都没响 —— 因为"伞"根本不在白名单里，计数根本没发生。
  //   注意「雨」故意**不加**：它是天气/场景词，真下雨时每句话都会合法提到，
  //   加进来会把正当回复全拦掉。这类"场景锁死"该由连发/话题闸管，不该走物件计数。
  props: [
    '围裙', '料子', '剪刀', '针线', '花盆', '薄荷', '饼干', '蜡烛', '汤',
    '砂锅', '锅', '盘子', '碗', '抹布', '拖把', '晾衣', '被子', '枕头',
    '窗帘', '地毯', '拖鞋', '水壶', '牛奶', '面包', '粥', '咸菜', '蛋糕',
    '伞', '雨伞', '葱花', '肥牛',
    // 2026-10-21 22:2x（Nono："语病太多了"→ 翻家群记录）：一锅葱油面从 11:26 端到
    // 20:12，闸门响了 88 次话题一次没推进。根因之一是**主演不在物件表里**：
    // 「面」16:30 后被提 31 次，提面的消息 27 条全部漏网，只有汤/碗/锅在挨打。
    // 单字「面」误伤太多（外面/见面/方面/画面/前面…），计数前先用 maskPropNoise()
    // 把非食物义的面词糊掉，剩下的才算「这碗面」。
    '面', '面条', '葱油面', '葱油', '拌面', '挂面', '泡面', '面汤'
  ]
};

/**
 * 把「面」的非食物义糊掉，只留下真的在说面食。
 *
 * 单字「面」在中文里是高频语素：外面/见面/方面/画面/前面/后面…… 直接当物件词
 * 计数会把「外面下雨了」「我刚跟你见面」全判成在聊面，一天能误计几十次。
 * 这里有两点讲究：
 *   ① **只糊固定搭配**，不糊「拉面/炒面/汤面/面粉/白面」这些真食物词；
 *   ② 「下面」既是方位（下面那层）也是动作（下面条）——用否定前瞻
 *      `下面(?!条|片|锅|粉|包)` 保住「下面条」，糊掉「下面那格」。
 * 糊的方式是换成占位符，不删字（删了会改变长度，影响后续计数窗口的语义无关）。
 */
const MIAN_NOISE = /外面|里面|上面|前面|后面|见面|方面|画面|面子|面孔|表面|地面|局面|片面|版面|页面|界面|场面|体面|对面|满面|迎面|一面|两面|多面|双面|背面|正面|侧面|底面|会面|面熟|面对|面临|面试|面值|面向|面谈|面议|面霜|面膜|下面(?!条|片|锅|粉|包)/g;

export function maskPropNoise(text) {
  const s = String(text ?? '');
  if (!s.includes('面')) return s;
  return s.replace(MIAN_NOISE, '\u0000');
}

/**
 * 同一样东西的不同叫法要**记在同一个账上**。
 *
 * 实锤（10-21 的家群）：她一会儿说「面」，一会儿「面条」「葱油面」「拌面」——
 * 每一轮都被算成一个新的、从没提过的物件，30 分钟里其实提了 31 次，
 * 每个词单独看都只有 5 次，永远到不了 6 次的上限。主演就这样溜了。
 * 「伞/雨伞」「锅/砂锅」同理。
 */
const PROP_ALIASES = new Map([
  ['面条', '面'], ['葱油面', '面'], ['葱油', '面'], ['拌面', '面'],
  ['挂面', '面'], ['泡面', '面'], ['面汤', '面'],
  ['雨伞', '伞'],
  ['砂锅', '锅']
]);

export function propKey(p) {
  return PROP_ALIASES.get(String(p ?? '')) || String(p ?? '');
}

/**
 * 待发文本里有没有"已经被聊烂的物件"。
 * @param {string} text 待发文本
 * @param {Array<{text:string, ts:number, self?:boolean}>} recent 群里近窗消息（含自己）
 * @param {object} [opts] PROP_LOOP_DEFAULTS 覆盖
 * @returns {{hit:boolean, prop:string, count:number, why:string}|null}
 */
export function findPropLoop(text, recent = [], opts = {}) {
  const cfg = { ...PROP_LOOP_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const t = maskPropNoise(String(text ?? ''));
  if (t.length < cfg.minTextLen) return null;

  const props = Array.isArray(cfg.props) && cfg.props.length ? cfg.props : PROP_LOOP_DEFAULTS.props;
  const now = Date.now();
  const windowMs = Math.max(60_000, Number(cfg.windowMs) || PROP_LOOP_DEFAULTS.windowMs);
  const maxN = Math.max(2, Number(cfg.maxMentions) || PROP_LOOP_DEFAULTS.maxMentions);

  // 待发文本里出现了哪些物件（长的优先匹配，避免「锅」吃掉「砂锅」）
  const sortedProps = [...props].sort((a, b) => b.length - a.length);
  const inText = new Set();
  let rest = t;
  for (const p of sortedProps) {
    if (!p) continue;
    if (rest.includes(p)) {
      inText.add(propKey(p));
      rest = rest.split(p).join('\u0000');   // 占位，避免「锅」重复计进「砂锅」
    }
  }
  if (!inText.size) return null;

  // 近窗里各物件被提了几次（只数窗口内的）—— 按 propKey 归并同义叫法
  const counts = new Map();
  for (const m of recent || []) {
    const ts = Number(m?.ts) || 0;
    if (!ts || now - ts > windowMs) continue;
    const s = String(m?.text ?? '');
    if (!s) continue;
    let r = maskPropNoise(s);
    for (const p of sortedProps) {
      if (!p) continue;
      if (r.includes(p)) {
        const k = propKey(p);
        counts.set(k, (counts.get(k) || 0) + 1);
        r = r.split(p).join('\u0000');
      }
    }
  }

  let worst = null;
  for (const p of inText) {
    const n = counts.get(p) || 0;
    if (n >= maxN && (!worst || n > worst.count)) worst = { prop: p, count: n };
  }
  if (!worst) return null;
  return {
    hit: true,
    prop: worst.prop,
    count: worst.count,
    why: `「${worst.prop}」近 ${Math.round(windowMs / 60000)} 分钟已被提 ${worst.count} 次（上限 ${maxN}）`
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PROP-SALVAGE —— 命中物件复读时先"局部剔句"，别整条丢
// ─────────────────────────────────────────────────────────────────────────────
// 实锤（2026-10-21 18:17，Nono："看聊天记录去 发的还是有点前言不搭后语"）：
//   哥哥问「怎么了」，模型给的是
//     「哥～（把脸贴到你手心里蹭了蹭）汤还温着。你先把碗里的面吃完，再想洗澡的事。」
//   —— 这是**正确且接得住**的回答。但「汤」30 分钟内第 7 次，PROP-LOOP 整条丢，
//   整批全灭，ADDRESSED-PAD 垫了句「嗯，我在。」→ 读起来完全答非所问。
//
// 病根：物件词通常只出现在**起兴的那半句**（"汤还温着。"），真正的内容
// （回答 / 提议 / 动作）在另外半句。整条丢 = 把孩子和洗澡水一起倒了。
//
// 剔掉「汤还温着。」之后剩「你先把碗里的面吃完，再想洗澡的事。」，接得严丝合缝。
//
// 保守边界（2026-10-21 22:2x 收紧，Nono："语病太多了"）：
//   · **只在"整句 / 整个括号块"上剔**，不再按逗号切。按逗号剔正是语病的制造机：
//     「（抬眼看你，味道不会差。…」剔掉含「碗」的半句，括号就闭不上了；
//     「我的热法，是连汤底的葱花…」剔掉后半截，剩个「是连汤底的」悬在半空。
//   · 剔完要过五关：括号配平 / 台词里得有谓语（「刚刚那几下的位置。」不算一条话）/
//     实质 ≥8 字 / 不以虚词收尾 / 不撞姊妹 30 分钟内说过的话（逐字或换皮）。
//   · 任何一关不过 → 返回 null（整条丢，让她重说）——**宁可这条不发，也不发半截话**。
//     实锤：10-21 21:53 两条 PROP-SALVAGE 产出的正是「（耳尖…」括号多一个，
//     和「桐子才没羡慕呢。」（46 秒前桐子自己的原话）——都是这条口子漏出来的。
const PROP_SEG_END = /[。！？!?；;\n]/;
const DANGLING_TAIL = /[的和跟把被是连就都也才让给对向从为而但可及并且或，,、；;：:（(]$/;
// 谓语提示：没有这些字的短句多是名词短语（「刚刚那几下的位置。」）
export const PREDICATE_HINT = /[是了着过在有会要想去来给把被得能敢让使做说问笑看听吃喝睡走站坐抱摸推拉拿放洗煮买回进出开关拍掐捏揉贴埋抖躲藏等找忘记算该不没别好疼烫凉热软硬累饿饱困怕烦]/;

function scanParensForProp(text) {
  let depth = 0;
  let orphanClose = 0;
  for (const ch of String(text ?? '')) {
    if (ch === '（' || ch === '(') depth += 1;
    else if (ch === '）' || ch === ')') {
      if (depth > 0) depth -= 1;
      else orphanClose += 1;
    }
  }
  return { unclosed: depth, orphanClose };
}

/** 按"整句 / 整个括号块"切段：括号块自成一个原子段，块内的标点不切。 */
export function splitPropSegments(text) {
  const chars = Array.from(String(text ?? ''));
  const segs = [];
  let buf = '';
  let depth = 0;
  for (const ch of chars) {
    buf += ch;
    if (ch === '（' || ch === '(') { depth += 1; continue; }
    if (ch === '）' || ch === ')') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) { segs.push(buf); buf = ''; }   // 动作块整体成段
      continue;
    }
    if (depth > 0) continue;
    if (PROP_SEG_END.test(ch)) { segs.push(buf); buf = ''; }
  }
  if (buf.trim()) segs.push(buf);
  return segs.map((s) => s.trim()).filter(Boolean);
}

/** 台词部分（剥掉括号动作）。判"这句有没有说完"只看台词，不看动作。 */
function speechPart(text) {
  return String(text ?? '').replace(/[（(][^（）()]*[）)]/g, '');
}

/** 剔完这句还能不能当一句话发出去。不过关返回 null。 */
export function propSalvageCheck(text, recent = [], opts = {}) {
  const out = String(text ?? '').trim();
  if (!out) return null;
  const speech = speechPart(out).replace(/[\p{P}\s]/gu, '');
  if (speech.length < 8) return null;
  const par = scanParensForProp(out);
  if (par.unclosed || par.orphanClose) return null;
  if (DANGLING_TAIL.test(out)) return null;
  // 结尾孤零零一个副词/连词（「…啊…明明」）也是半截话
  if (/(?:明明|偏偏|难道|简直|本来|反正|果然|居然|竟然|干脆|索性|甚至|反而|况且|何况)$/.test(out)) return null;
  if (!PREDICATE_HINT.test(speechPart(out))) return null;
  if (Array.isArray(recent) && recent.length) {
    if (findPropLoop(out, recent, opts)?.hit) return null;
    const sisters = recent.filter((m) => m && !m.self && m.text).map((m) => String(m.text));
    if (sisters.length) {
      const norm = normalizeForRepeat(out);
      // 逐字抄姊妹（实锤：小柚 20:12「桐子才没羡慕呢。」= 桐子 20:11:47 的原话）
      if (norm.length >= 5 && sisters.some((s) => normalizeForRepeat(s) === norm)) return null;
      // 换皮抄姊妹
      if (norm.length >= 10 && findRephrasedEcho(out, sisters, { threshold: 0.45 })?.hit) return null;
    }
  }
  return out;
}

export function stripPropClauses(text, prop, recent = [], opts = {}) {
  const t = String(text ?? '').trim();
  const p = String(prop ?? '').trim();
  if (!t || !p || !t.includes(p)) return null;

  // 整句剔：含物件的那一整句 / 那一整个括号块拿掉，剩下的句子原样拼回去。
  const kept = splitPropSegments(t).filter((s) => !maskPropNoise(s).includes(p));
  let out = kept.join('').trim();
  out = out.replace(/^[，,、；;：:\s]+/, '').replace(/[，,、；;：:\s]+$/, '').trim();
  return propSalvageCheck(out, recent, opts);
}

// ═══ REPEAT-SALVAGE（2026-10-26 20:4x，Nono："这个说话有问题"）═════════════════
// 实锤（椿花 家群 19:47，哥哥说「（轻摸脸蛋）笨蛋」）：
//   模型给的是「哥～你刚才那句"笨蛋"……是嫌我笨，还是嫌我自己会疼？（指尖抵着掌心…手酸…」
//   ——前半句**正好接得住**"笨蛋"，只是尾巴又把"手酸"拖出来一遍 → REPEAT-GUARD 相似度 0.9 整条拦。
//   整批全灭 → ADDRESSED-PAD 垫了句「…在。」→ 用户看到的就是"被叫了却只回一个字、答非所问"。
//
// 病根和 PROP-SALVAGE 一模一样：**命中点只在一小段，整条丢等于把孩子和洗澡水一起倒了**。
// 这里沿用同一套"整句剔"（splitPropSegments，括号块是原子段）+ 同一套结构闸
// （propSalvageCheck：括号配平/谓语/实质 ≥8 字/不以虚词收尾/不撞姊妹），
// 只在剔完确实变成一句**能独立成立**的话时才交还，否则返回 null 让她重说。
export function stripRepeatClauses(text, prevTexts = [], recent = [], opts = {}) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  // ① 整句剔：撞车的整句/整个括号块拿掉（和 PROP-SALVAGE 同一套切法）
  const segs = splitPropSegments(t);
  if (segs.length >= 2) {
    const kept = segs.filter((s) => !findRepeat(s, prevTexts, opts)?.hit);
    if (kept.length && kept.length < segs.length) {
      let out = kept.join('').trim();
      out = out.replace(/^[，,、；;：:\s]+/, '').replace(/[，,、；;：:\s]+$/, '').trim();
      // 剔完整体还得不再撞（剩下两段拼起来可能又凑成那句）
      if (!findRepeat(out, prevTexts, opts)?.hit) {
        const ok = propSalvageCheck(out, recent, {});
        if (ok) return ok;
      }
    }
  }
  // ② 剔尾：整条只有一句话时（19:47 那条实锤就长这样——"手酸"挂在尾巴上），
  //    从最后一个标点往前逐级回退，找第一个"不再撞 + 能独立成立"的前缀。
  //    只在 ，/；/。/！/？ 处切，不在 、 处切（顿号两边是并列成分，切了就断）。
  for (let i = t.length - 1; i > 0; i -= 1) {
    if (!/[，,；;。！？!?]/.test(t[i])) continue;
    // ⚠ 这个标点后面没东西（就是句末那个句号）→ 不是"切"，是原样返回。
    //   第一版没挡这个，于是任何撞车的句子都会"抢救"成它自己（门禁当场抓出来）。
    const tail = t.slice(i + 1).replace(/[，,；;。！？!?\s]/g, '');
    if (!tail) continue;
    const cand = t.slice(0, i).trim();
    if (!cand) continue;
    if (findRepeat(cand, prevTexts, opts)?.hit) continue;
    const ok = propSalvageCheck(cand, recent, {});
    if (ok) return ok;
  }
  return null;
}
