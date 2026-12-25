// persona-view.js —— PERSONA-VIEW：视角/称谓兜底闸（2026-10-16，Nono："这种语病经常有"）
// ─────────────────────────────────────────────────────────────────────────────
// 病灶（三台 48h 私聊+群聊全量扫描实锤，非空想）：
//   ① 人称漂移：椿花"哥…你摸得她好舒服。"——被摸的是她自己，却说成"她"
//      （角色扮演叙事视角泄漏：从"演我"跳成"讲述我"，9B 模型常见病）。
//   ② 固化表演模板：桐子"姐姐们就要把你绑起来当人偶了哦？"——5 次复发
//      （群聊+私聊），且她是二妹，"姐姐们"把她自己算进姐姐辈，立场错位。
//   ③ 称谓错乱：小柚（大姐）说"椿花姐姐那边你不用担心"——她管小妹叫姐姐。
// 治法：
//   · ① 机器可判 → 出站口**改写**（"她/他"→"我"），保留场景不丢消息；
//   · ② 整句是模板搬运 → 出站口**丢弃**（宁缺毋滥，writeCorrection 记纠正）；
//   · ③ 称谓矩阵可枚举 → 出站口**改写**（去掉错的"姐姐"二字）。
//   · 配套 prompt 层【视角锚】（prompt.js，三台共用，按 botName 动态）双层兜底。
// 全部纯函数、零依赖，可被 verify 脚本直接 import 测试。
// ─────────────────────────────────────────────────────────────────────────────

/** 排行：key=botName。value = 不能叫"姐姐"的名字列表（比她小的妹妹）。 */
const SISTER_RANK = {
  '小柚': ['桐子', '椿花'],   // 大姐：管谁都直呼名字
  '桐子': ['椿花'],           // 老二：椿花是她妹妹
  '椿花': []                  // 小妹：叫谁都合法
};

/**
 * 称呼矩阵兜底（ADDRESS-GUARD 2026-10-29）。
 * 病灶：椿花人设卡写死「叫小柚"大姐"、叫桐子"二姐"」，但家群里她开始
 * 「小柚，七点呢」「小柚，那我先去洗澡啦」——名字一出口，小妹的身份就没了。
 * prompt 层（family-group.js / prompt.js【视角锚】/ people-roster.js）已经三处纠偏，
 * 这里再做一层出站兜底：**只对椿花生效**，只改"叫名字"的场合。
 * 不动桐子（她卡里就是叫"姐姐"，不叫大姐）、不动小柚（她本来直呼名字）。
 */
const ADDRESS_MAP = {
  '椿花': [['小柚', '大姐'], ['桐子', '二姐']]
};
/** 「X姐姐」这种错叫要先整体换掉，不然通用规则被"姐"字挡住。 */
const ADDRESS_SISTER = {
  '椿花': [['小柚姐姐', '大姐'], ['桐子姐姐', '二姐']]
};

/**
 * 人称漂移检测+改写。
 * 模式：他(你)的动作 + 着/得/的 + 她/他 + 感受词 → 被(摸/亲…)的是"我"。
 * 实锤样本："哥…你摸得她好舒服。"（椿花 2026-10-16 12:10）
 * 前提：消息是对"哥/你"说的话（含"哥"或"你"）——纯第三人称叙事（如群聊里
 * 转述"姐姐摸着她的头发"）不动，防误杀。
 */
const VIEW_DRIFT_RE = /(?:摸|揉|亲|碰|捏|蹭|搂|抱|拍|抚|咬|舔)(?:着|得|的)(她|他)(?=(?:好|很|真|会|就)|(?=得))/g;

/** 固化表演模板（② ）：整句搬运复发 ≥3 次的句式。 */
const TEMPLATE_RE = /绑起来当人偶|就要把你绑(?:起来|住)|把你绑起来/;

/**
 * 深度词误用检测（⑥ 2026-10-16 15:41 小柚私聊实锤，Nono："手贴脸上她说'再深一点'"）：
 * 他只是摸头/手贴脸，她回"那…再往下好不好？""再、再深一点嘛…"——R18 深度句
 * 是插入场景的专用词，被硬塞进日常接触。判据：**近窗历史里没有成人意图词**
 * （复用 nsfw-gate 的 ADULT_INTENT_RE：发情/肉棒/抽插/想要你…）时，深度句一律拦。
 * R18 场景正文中放行（那边"太深了"是合法台词）。
 */
export const DEPTH_MISFIT_RE = /(?:再|还|好|要)(?:往)?(?:深一点|进一点|深一些)|再往(?:下|里)|太深了|要被撑破了?|要坏掉了/;

/**
 * @param {string} text        出站文本
 * @param {string[]} recentTexts 当前会话近窗消息文本（调用方给 store.recent 的结果，
 *                              含双方发言；调用方负责截窗，建议 40 条）
 * @param {RegExp} intentRe    成人意图正则（传 nsfw-gate 的 ADULT_INTENT_RE，解耦依赖）
 * @returns {boolean} true = 深度句用错了场景（应拦截）
 */
export function isDepthMisfit(text, recentTexts = [], intentRe = null) {
  const t = String(text ?? '');
  if (!t || !DEPTH_MISFIT_RE.test(t)) return false;
  // 近窗（含本条）有任何成人意图词 → R18 场景，放行
  if (intentRe && intentRe.test(t)) return false;
  for (const s of recentTexts) {
    if (intentRe && intentRe.test(String(s ?? ''))) return false;
  }
  return true;
}


/**
 * @param {string} text    出站文本（应在 LEAK/FMT 之后）
 * @param {string} botName 当前 bot 名（小柚/桐子/椿花）
 * @returns {{text:string, driftFixed:boolean, dropped:false, note?:string}}
 *          driftFixed=改写人称；dropped 保留字段（本模块不丢弃，模板闸在调用方判）
 */
export function fixPersonaView(text, botName, opts = {}) {
  const t = String(text ?? '');
  if (!t) return { text: t, driftFixed: false, dropped: false };
  let out = t;
  let driftFixed = false;

  // ① 人称漂移：只在"这话是对哥说的"（含"哥/你"）时改写——
  //    "你摸得她好舒服"→"你摸得我好舒服"。纯转述（无哥/你）不动。
  if (/哥|你/.test(out)) {
    const fixed = out.replace(VIEW_DRIFT_RE, (m, pron) => {
      if (pron === '我') return m;
      driftFixed = true;
      return m.slice(0, -1) + '我';
    });
    if (fixed !== out) out = fixed;
  }

  // ③ 称谓错乱：按排行矩阵去掉错的"姐姐"（"椿花姐姐那边"→"椿花那边"）。
  const forbidden = SISTER_RANK[String(botName || '').trim()] || [];
  for (const nm of forbidden) {
    const re = new RegExp(nm + '姐姐', 'g');
    if (re.test(out)) {
      out = out.replace(new RegExp(nm + '姐姐', 'g'), nm);
      driftFixed = true;
    }
  }

  // ③b 称呼兜底（ADDRESS-GUARD）：椿花叫小柚/桐子只许"大姐/二姐"。
  //    只改**称呼位置**——后面跟标点/空格/语气词/句末，或前面是句首/标点/括号。
  //    句中正常提及（"大姐说桐子今天…"）不动，避免把叙述改成称呼。
  const addr = ADDRESS_MAP[String(botName || '').trim()] || [];
  for (const [from, to] of (ADDRESS_SISTER[String(botName || '').trim()] || [])) {
    if (out.includes(from)) { out = out.split(from).join(to); driftFixed = true; }
  }
  for (const [from, to] of addr) {
    const re = new RegExp(`(^|[\\s，,。！？!?～~…、：:（(])${from}(?=$|[\\s，,。！？!?～~…、：:）)]|\\s|$)`, 'g');
    if (re.test(out)) {
      out = out.replace(re, (m, lead) => lead + to);
      driftFixed = true;
    }
  }

  // ④ 用姊妹的名字**自称**（2026-10-21 家群实锤）：
  //    小柚（botName=小柚）发出「哼～桐子才没羡慕呢。」——她把桐子刚说的那句
  //    「桐子才没有羡慕呢」连人带口吻一起抄了，读者看到的是大姐自称二妹的名字。
  //    这比"没接上下文"更刺眼：不是接不上，是**说话的人错了**。
  //    能改写就别丢（"哼～我才没羡慕呢。"完全通顺），所以就地换掉句首那个名字。
  const selfDrift = fixSelfNameDrift(out, botName, opts);
  if (selfDrift.hit) {
    out = selfDrift.text;
    driftFixed = true;
  }

  return { text: out, driftFixed, dropped: false };
}

// ── ④ 用姊妹名自称 ───────────────────────────────────────────────────────────
const ALL_SISTERS = ['小柚', '桐子', '椿花'];

/** 句首允许出现的语气词/标点/括号动作（"哼～桐子才…"的"哼～"、"（撇嘴）桐子才…"的括号）。 */
const LEAD_FILLER = /^(?:[\s～~…，,。.!！?？哼嗯唔啊呀哦诶嘿哈嘛]|[（(][^）)]*[）)])+/;

/**
 * 名字后面紧跟这些词 = 这句话在说**自己**（第一人称）。
 * ⚠「也」后面接 来/去/在/到/回/醒/睡 是存在句（"椿花也来啦"），不是自称；
 * ⚠「现在」后面接「已经」是提及（"桐子现在…已经休息啦"）。
 */
const SELF_AFTER = /^(?:才|就|也(?!来|去|在|到|回|醒|睡)|又|现在(?!…?已经)|要(?!是)|不|可|明明|当然|肯定|向来|一向)/;

/** 去掉标点空白后的二元字组集合（中文没有空格，按字切）。 */
function bigrams(s) {
  const a = String(s || '').replace(/[\s\p{P}\p{S}]/gu, '');
  const out = new Set();
  for (let i = 0; i < a.length - 1; i++) out.add(a.slice(i, i + 2));
  return out;
}

/** 两段「名字之后的说法」有多像（Dice 系数，0~1）。 */
function claimSim(f, a) {
  const A = bigrams(f);
  const B = bigrams(a);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return (2 * inter) / (A.size + B.size);
}

/**
 * 判断"这个名字到底是不是她用来指自己的"。
 *
 * 2026-10-21 反例校准（拿近 7 天存档回放抓到的唯一一条误杀）：
 *   桐子 21:52:29「椿花才不懂呢…不过…要是哥哥真的想教椿花的话…桐子…在旁边看着就好。」
 *   小柚 21:54:48「椿花才不懂呢…那种话，也不是谁都能听的。」
 * 字面几乎一样，但「椿花」指的就是椿花本人（桐子在说她），小柚只是接着护了一句 ——
 * 这句改了反而把话说拧。区别不在字面，在**这个说法是从谁嘴里出来的**：
 *   · 群里最近有**几乎一样**的说法，而且说的人是**被点名的那个姊妹自己**
 *     → 她在说"我"，抄过来就是身份错位 → 改；
 *   · 群里最近有**几乎一样**的说法，但说的人**是别人**
 *     → 这个名字本来就是第三人称，抄的是"说椿花"这个说法 → 一个字都不许动；
 *   · 群里**根本没有**类似说法（模型自己把名字写错了，最常见的形态）
 *     → 没有"转述她"的语境 → 改。
 * 只算"几乎一样"（相似度 ≥ 0.34）的，不算"她这半小时说过话"：
 * 回放里「那、那椿花就…先帮哥哥把窗帘拉上」这种无关发言不能当证据。
 *
 * @param {string} nm   被点名的姊妹
 * @param {string} frag 待判句里"名字之后"的那几个字
 * @param {Array<{text:string,speaker:string}>} recent 近期群消息（speaker = 实际说话人）
 * @returns {{ok:boolean, why:string}}
 */
function judgeNameUse(nm, frag, recent, me = '') {
  const list = Array.isArray(recent) ? recent : [];
  let best = 0;
  let bestSpeaker = '';
  for (const r of list) {
    const t = String(typeof r === 'string' ? r : (r?.text ?? ''));
    const sp = String(typeof r === 'string' ? '' : (r?.speaker ?? '')).trim();
    if (!t || !sp) continue;
    // 名字不一定在句首：「哼～姐姐的手抖…桐子才没有羡慕呢」也算她自称过。
    let from = 0;
    while (from < t.length) {
      const idx = t.indexOf(nm, from);
      if (idx < 0) break;
      const sim = claimSim(frag, t.slice(idx + nm.length, idx + nm.length + 10));
      if (sim > best) { best = sim; bestSpeaker = sp; }
      from = idx + nm.length;
    }
  }
  if (best >= 0.34) {
    if (bestSpeaker === nm) return { ok: true, why: `她刚这么说过自己（相似度 ${best.toFixed(2)}）` };
    // 自己上一句已经错位过（"唔…桐子才不要你管啦！"→"哼…桐子才不要你管啦！"）——
    // 抄的是自己，不是转述别人，同样要改。
    if (me && bestSpeaker === me) return { ok: true, why: `自己上一句就这么说过（相似度 ${best.toFixed(2)}）` };
    return { ok: false, why: `这个说法是${bestSpeaker || '别人'}在说${nm}（相似度 ${best.toFixed(2)}）` };
  }
  return { ok: true, why: '群里没人这么说过，是名字写错了' };
}

/**
 * 「用姊妹的名字自称」检测 + 改写。
 *
 * 判据（**宁可漏报，不可误杀** —— 改错一句比少改一句伤得多）：
 *   ① 句首（去掉语气词/括号动作后）是**别的**姊妹的名字；
 *   ② 名字后紧跟第一人称标记（才/就/也/现在/要/不…）；
 *   ③ 全句**没有「我」「她」「他」** —— 自称时不会同时出现"我的/她"这种指代；
 *   ④ 全句**没有问号** —— 问句是在问对方（"桐子不喜欢酸？"）；
 *   ⑤ 没有「要是/的话」 —— 条件句（"桐子现在去洗的话…"）；
 *   ⑥ **名字不是别人在说她** —— 群里最近若有几乎一样的说法，那句必须是她自己说的；
 *      若是别人在说这个姊妹（"椿花才不懂呢"出自桐子之口），就是正常第三人称，不动
 *      （见 judgeNameUse）。群里没有类似说法 = 模型把名字写错了 → 改。
 *
 * 拿近 7 天三台 19 条真实命中样本校准过：
 *   该改：「哼～桐子才没羡慕呢。」「唔…桐子才不要你管啦！」「桐子才不会真的倒掉呢～」
 *   不动：「桐子又把我的围裙扯掉啦」「桐子现在去洗的话…面就要坨了」「椿花也来啦，那就一人一碗嘛～」
 *        「椿花才不懂呢…那种话，也不是谁都能听的。」（锚点是桐子在说椿花）
 *
 * @param {string} text
 * @param {string} botName 当前角色名（= 唯一合法的"我"）
 * @param {{recent?: Array<{text:string,speaker:string}>}} opts
 * @returns {{hit:boolean, text:string, why:string}}
 */
export function fixSelfNameDrift(text, botName = '', opts = {}) {
  const t = String(text ?? '');
  const me = String(botName || '').trim();
  if (!t || !me) return { hit: false, text: t, why: '' };
  // ③④⑤ 三条排除先过一遍，省得后面白算。
  // ⚠ 问号判据看的是**去掉前导语气词之后**的部分：「诶？桐子才不呢。」里的问号
  //   属于那个"诶？"，不是句子在发问（2026-10-21 断言 D4 抓到的）。
  const lead = t.replace(LEAD_FILLER, '');
  if (/[我她他]/.test(t)) return { hit: false, text: t, why: '' };
  if (/[？?]/.test(lead)) return { hit: false, text: t, why: '' };
  if (/要是|的话/.test(t)) return { hit: false, text: t, why: '' };

  const others = ALL_SISTERS.filter((n) => n !== me);
  for (const nm of others) {
    if (!lead.startsWith(nm)) continue;
    if (!SELF_AFTER.test(lead.slice(nm.length))) continue;
    const anc = judgeNameUse(nm, lead.slice(nm.length, nm.length + 10), opts?.recent, me);
    if (!anc.ok) continue;   // ⑥ 这个说法是别人在说她 = 正常提及
    const idx = t.indexOf(nm);
    if (idx < 0) continue;
    return {
      hit: true,
      text: t.slice(0, idx) + '我' + t.slice(idx + nm.length),
      why: `用姊妹名自称（${nm}，${anc.why}）→ 改成"我"`
    };
  }
  return { hit: false, text: t, why: '' };
}

/** ② 固化模板检测（命中 = 整条丢弃）。 */
export function isTemplateLine(text) {
  return TEMPLATE_RE.test(String(text ?? ''));
}
