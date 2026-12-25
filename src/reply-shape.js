// REPLY-SHAPE —— 一次回复"几条 / 每条多少字"的收敛器
// ─────────────────────────────────────────────────────────────────────────────
// 之前这两件事是**写死**的：
//   src/prompt.js 第 49 行：'普通对话默认 1 条，最多 2 条…单条尽量短，多数 ≤30 字'
//   src/sender.js 只按 send.hardSplitAt(4000) 硬切 —— 4000 字以内一条都不拦
// 结果就是"模型想多说也只会给一两句，想调也没地方调"。
// 现在：
//   ① 提示词那一行由 replyShapeRule() 按配置生成（模型知道当前预算）
//   ② 发送前 sendTextBatch() 调 shapeReply() 真收敛（模型没照做也不会失控）
//   ③ 面板「发送保护」里 4 个数字可调
//
// 纯函数，无副作用 —— 所以能离线断言（scripts/verify-reply-shape.mjs）。

// 谓语词表与 PROP-SALVAGE 共用一份（别各写一份，改一处忘另一处就静默失配）
import { PREDICATE_HINT } from './repeat-guard.js';

export const DEFAULT_REPLY_SHAPE = {
  maxBubbles: 3,        // 一次回复最多几条气泡（0 = 不限）
  minChars: 4,          // 单条至少几个字（更短的相邻气泡会并起来）
  maxChars: 60,         // 单条最多几个字（超了按标点切成多条）
  maxTotalChars: 0,     // 一次回复总字数上限（0 = 不限）
  // 单条最多几个分句。默认 2 是实测出来的，不是拍的：私聊真人 63% 一条只有一个分句、
  // 32% 两个、只有 5% 三个、4 个以上几乎为零（0.5%）。姊妹反过来——37% 三个、32% 超三个。
  // 设 2 = 把 95% 的情况对齐；设 3 只对齐到 68%，等于没管。
  maxClauses: 2,
  mergeShort: true      // 太短的气泡自动并进上一条
};

const EMPTY = new Set(['', '[object Object]']);
// 优先在这些位置切句（越靠前越"像句子边界"）
const HARD_BREAKS = ['。', '！', '？', '!', '?', '…', '；', ';', '\n'];
const SOFT_BREAKS = ['，', ',', '、', '：', ':', '）', ')', '～', '~', ' '];

/** 合并配置（容错：坏值一律退回默认，0 视作"不限"而不是"坏值"）。
 *  传 send.reply 那一段、或者传整个 config 都能吃 —— 避免"传错层级就永远用默认值"这种坑。 */
export function normalizeReplyShape(cfg) {
  const src = (cfg && typeof cfg === 'object' && cfg.send && typeof cfg.send === 'object')
    ? (cfg.send.reply || {})
    : cfg;
  const out = { ...DEFAULT_REPLY_SHAPE };
  for (const k of Object.keys(DEFAULT_REPLY_SHAPE)) {
    const v = src?.[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'mergeShort') { out[k] = !!v; continue; }
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) out[k] = Math.floor(n);
  }
  return out;
}

/**
 * 把一段长文本切成 ≤maxChars 的多段：优先在句末标点切，其次逗号，最后硬切。
 * 切点上的标点留在前一段（"我吃过了。你呢" → ["我吃过了。","你呢"]）。
 */
export function splitByChars(text, maxChars, minChars = 0) {
  const s = String(text ?? '');
  const max = Math.floor(Number(maxChars) || 0);
  if (max <= 0 || s.length <= max) return s ? [s] : [];
  const out = [];
  let rest = s;
  let guard = 0;
  while (rest.length > max && guard++ < 200) {
    const window = rest.slice(0, max + 1);
    let cut = -1;
    for (const ch of HARD_BREAKS) {
      const i = window.lastIndexOf(ch);
      if (i >= 0 && i + 1 > cut) cut = i + 1;      // 标点归前一段
    }
    if (cut <= 0) {
      for (const ch of SOFT_BREAKS) {
        const i = window.lastIndexOf(ch);
        if (i >= 0 && i + 1 > cut) cut = i + 1;
      }
    }
    if (cut <= 0) cut = max;                        // 没有标点可切 → 硬切
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  // 切出来的尾巴太短（比如只剩一个"。"）就并回上一段，别为两个字单独发一条
  const min = Math.max(0, Math.floor(Number(minChars) || 0));
  if (min > 0 && out.length > 1 && out[out.length - 1].length < min) {
    const tail = out.pop();
    out[out.length - 1] = out[out.length - 1] + tail;
  }
  return out.filter((x) => x && !EMPTY.has(x));
}

/**
 * 一条里分句太多 → 砍掉超出的部分，保留最前面的 maxClauses 个分句。
 *
 * 为什么是"砍"不是"拆"：真人九成情况只发一条（91%），她已经发得太多（4 条以上占 18%，
 * 真人 0.7%）。拆成多条只会更像刷屏。真正该做的是**把话减到一件事**。
 *
 * 保留靠前的分句而不是靠后的：中文语序里重点常在前面（"我在剥蒜，晚上炒辣子鸡"
 * 前一句是当下的状态，后一句是补充信息）。而且砍尾巴不会让句子变成半截。
 *
 * ⚠ 砍完必须仍是完整句子：不砍到标点中间，也不砍到括号中间。
 * 实在砍不动（比如只有两个分句但都很长）就原样返回，交给字数闸处理。
 */
export function trimExtraClauses(text, maxClauses = 3) {
  const s = String(text ?? '').trim();
  const max = Math.floor(Number(maxClauses) || 0);
  if (!s || max <= 0) return s;

  // ⚠ SENT-ATOM（2026-10-21 22:5x，Nono："我指的是现在发的"）：
  // **原子段 = 整句**，不再按逗号/省略号挑小块。
  //
  // 实锤（22:38 小柚的原始草稿 vs 实际发出，数据来自 data/sessions 的 replyDrafts）：
  //   原稿「明天早上…该干什么，哥比你更清楚。所以…别逼我拆了你的围裙。」
  //   发出「该干什么。别逼我拆了你的围裙。」      ← 「明天早上」「哥比你更清楚」被当没用的小块扔了
  //   原稿「就…只给哥看。别人碰了…线会断的。」   发出「（指尖…）就…线会断的。」
  //   原稿「哥…手好凉。」                        发出「哥…」（WORN-TEMP 剥掉了半句）
  // 中文的状语/条件/主语几乎都在逗号前半截（"明天早上""别人碰了"）——按小块挑"哪个有信息"，
  // 挑出来的必然是拆瘸的句子。所以现在**只有句号/问号/感叹号/分号/换行**算边界，
  // 逗号、省略号、破折号都算句子内部；要砍就整句砍。
  //
  // ⚠ 必须按**码点数组**扫，不能 `for (const ch of s)` 逐字符：破折号是「——」
  // 两个字符，逐字符扫会把它切成两段（实测「诶诶诶——背上突然…」变成
  // 「诶诶诶—。—。背上突然…」，直接毁了句子）。
  //
  // ⚠ 括号内部不切：括号里是一个整体动作（「（低头，把碗推过去）」），
  // 从中间切开就成了「（低头。」—— 括号没闭合，读着是坏的。
  const atoms = [];
  let buf = '';
  let depth = 0;
  const chars = Array.from(s);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    // 括号深度跟踪：进括号后所有标点都不算边界
    if (ch === '（' || ch === '(') { depth++; continue; }
    if (ch === '）' || ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue;
    if (ch === '\n') { atoms.push(buf.trim()); buf = ''; continue; }
    // 连续句号（"。。"）是省略号的打字形态 → 句内，不切
    if (ch === '。') {
      if (chars[i + 1] === '。') { while (chars[i + 1] === '。') { buf += chars[++i]; } continue; }
      atoms.push(buf.trim()); buf = '';
      continue;
    }
    // 省略号/破折号是"还有下文" → 句内，不切
    if (ch === '…') continue;
    if (ch === '—') { while (chars[i + 1] === '—') { buf += chars[++i]; } continue; }
    if (/[！？!?；;]/.test(ch)) {
      while (/[！？!?]/.test(chars[i + 1] || '')) { buf += chars[++i]; }   // 「？！」算一个句末
      atoms.push(buf.trim()); buf = '';
    }
  }
  if (buf.trim()) atoms.push(buf.trim());
  // ⚠ 只有标点的原子段不是分句：「亮黑打底？！你疯了吗？！」会被切成
  // ["亮黑打底？","！","你疯了吗？","！"]，那两个裸「！」必须丢掉 ——
  // 否则它会被当成"下一段"拼出「？，！」这种东西（活体验证实锤）。
  let clean = atoms.filter((x) => x && !/^[。！？!?，,、；;…—～~\s]+$/.test(x));

  // ⚠ SHORT-LEAD（2026-10-21 22:5x）：太短的原子是"起手/应声"，不是一个独立句子。
  // 实锤：「谢礼？…桐子才不是那种随便说给就给你的人呢。」里的「谢礼？」被当成独立句，
  // 收句时先被扔掉，剩下那句以「…」开头 —— 读者看到的就是半截话。
  // 处理：核心不足 4 字的原子并进**下一句**（「…好。那就…由大姐来拆。」整句保住）。
  //
  // 🩸 SHORT-LEAD-GUARD（2026-10-25，Nono"现在她们说话会像gemini一样了吗"顺线查出）：
  // 原实现是 `clean[i+1] = cur + clean[i+1]` —— **中间不补任何标点**。
  // 它按"核心不足 4 字"判，把**短谓语**也当成应声词了：
  //   「碗收了」+「料都备好了」→「碗收了料都备好了」  ← 两个谓语挤在一句里，这是硬语病
  // 实测同一形态 14 个短谓语全中（碗收了/手洗了/地扫了/汤热了/水开了…），
  // 是纯函数确定性产出，不是模型偶尔写坏。
  //
  // 修法：**只在 cur 已经带句末标点时**才粘。
  //   · 「谢礼？」→ 带「？」，照粘，原文那条用例不变
  //   · 「好。」→ 带「。」，照粘
  //   · 「碗收了」→ 不带标点，不粘，交给下面的 joinClauses 补「。」
  // 不带的那些本来就是完整小句，让它自己成句才对；强行拼只会造出病句。
  const LEAD_PUNCT = /[。！？!?…～~—]$/;
  if (clean.length > 1) {
    const glued = [];
    for (let i = 0; i < clean.length; i++) {
      const cur = clean[i];
      const core = cur.replace(/[\p{P}\s]/gu, '');
      // 🩸 只认"带标点的短起手"：裸短句不粘（见上面 SHORT-LEAD-GUARD）
      if (core.length < 4 && LEAD_PUNCT.test(cur.trim()) && i + 1 < clean.length) {
        clean[i + 1] = cur + clean[i + 1];
        continue;
      }
      glued.push(cur);
    }
    clean = glued;
  }

  // ⚠ 称呼不是独立分句，无论出现在开头还是中间。
  // 「桐子，模型零件装完了」里的「桐子」只是叫一声；
  // 「我吃过了，小椿。我看小柚在喊饿」里的「小椿」也是插进去叫一声。
  // 当成独立分句砍出来会变成「桐子。模型零件装完了。」「我吃过了。小椿。」——
  // 后者尤其糟：话说到一半喊了个人名，读着像精神分裂。
  // 真人语料里 5% 的误伤主要来自这两处。
  let vocMerged = false;
  if (clean.length > 1) {
    const merged = [];
    for (let i = 0; i < clean.length; i++) {
      const cur = clean[i];
      // 开头/中间出现孤立称呼 → 并进**后**一段（"小椿。我看小柚在喊饿" → "小椿，我看小柚在喊饿"）
      // ⚠ 称呼后面已经带省略号/破折号的不加逗号：「哥哥…内裤那句」拼成
      // 「哥哥…，内裤那句」读着像卡带，而且省略号本身已经表示停顿了。
      // ⚠ VOCATIVE-PUNCT（2026-10-20 03:0x）：分段器切出来的称呼**自带句号**
      // （「桐子。」「小椿。」）。原来直接 cur + '，' + next → 「桐子。，模型零件装完了」，
      // 一个「。，」把整句弄脏。称呼后面那个句号本来就该被逗号取代，先剥掉再说。
      if (isVocative(cur) && i + 1 < clean.length) {
        const mark = (cur.match(/[。！？!?…～~—，,、；;：:]+$/) || [''])[0];
        if (/[…—]/.test(mark)) merged.push(cur + clean[i + 1]);
        else merged.push(cur.replace(/[。！？!?，,、；;：:]+$/, '') + '，' + clean[i + 1]);
        i++;
        vocMerged = true;
        continue;
      }
      merged.push(cur);
    }
    clean = merged;
  }
  // ⚠ VOCATIVE-KEEP（2026-10-20 03:0x）：原来这里无条件 `return s`（原样返回）。
  // 但称呼合并的结果就在 clean 里 —— 分句数已经达标时直接返回 s，
  // 等于把刚合并好的「小椿，我看小柚在喊饿」又扔了，输出还是「我吃过了。小椿。」
  // 所以：**合并过就按合并结果拼**，没合并过才原样返回（原样返回是为了不改写用户原文的标点）。
  // ⚠ BARE-TAIL（2026-10-21 22:3x）：结尾孤零零一个副词 = 半截话。
  // 实锤桐子 22:22「姐姐这算什么惩罚啊…明明」—— 「明明」单独占一个分句发出来，
  // 读着就是断线。这类词不能独立成句，收尾时直接删（它本来要修饰的下一句被砍了）。
  let tailTrimmed = false;
  while (clean.length > 1 && /^(明明|偏偏|难道|简直|本来|反正|果然|居然|竟然|干脆|索性|甚至|反而|况且|何况)[。！？…～~—\s]*$/.test(clean[clean.length - 1])) {
    clean.pop();
    tailTrimmed = true;
  }

  if (clean.length <= max) return stripBareTail((vocMerged || tailTrimmed) ? joinClauses(clean) : s);

  // ── 砍哪些分句？──
  // 不能简单砍尾巴：实测被砍掉的部分**含具体信息的比例，真人是 25~50%、
  // 姊妹 43~56%，差别不大** —— 说明"尾巴"不等于"废话"，直接砍会砍掉真信息
  // （实锤：「@藤田琴音画是画好了，但审查这会儿连不上……按群里的规矩不审不发」
  //  被砍成「画是画好了。但审查这会儿连不上……」，后半截才是重点）。
  //
  // 改成按"这个分句有没有信息"排序，优先砍纯表态的：
  //   纯表态 = 只有情绪/态度/呼应，没有具体的人干了什么、什么东西怎么样
  //   「才不是呢」「哼」「就这？」「你别管」= 可砍
  //   「砂纸换到一千目了」「排骨泡上了」「雨下一天了」= 保留
  const keep = pickClauses(clean, max);

  // 按原顺序拼回去（不能按打分顺序拼，那样语序会乱）
  const ordered = clean.filter((x) => keep.has(x));
  let out = joinClauses(ordered);
  // 收尾的裸副词再补一刀：分句挑完之后才暴露出来的（「…啊。明明…」）也删掉，
  // 别让一句半截话占着最后一个分句的位置发出去。
  out = stripBareTail(out);
  // 砍完几乎没字了 → 说明原文全是碎渣，砍了也没意义，原样返回。
  if (!out.replace(/[。！？，、\s]/g, '')) return s;

  // ⚠ TAIL-HANG（2026-10-21 22:2x）：砍掉的正好是**后半句**时，留下的那句是悬空的。
  // 实锤：「…哥要是反悔不认账…」+「就把这照片丢进垃圾桶里。」—— 把后半句砍了，
  // 「要是」的"那么"没了，读着就是断线。判据：最后保留的分句不是原句最后一个分句，
  // 且它以省略号/破折号/逗号/虚词收尾 → 不砍，原样发。
  const lastKept = ordered[ordered.length - 1];
  const droppedAfter = clean[clean.length - 1] !== lastKept;
  if (droppedAfter && /[…—，,、；;：:]$|[的和跟把被是连就都也才让给对向从为而但可]$/.test(out)) return s;

  // ⚠ SENTENCE-MIN（2026-10-21 22:2x，Nono："语病太多了"）：
  // 砍完必须还是**一句能读的话** —— 台词里得有谓语。
  // 实锤：模型原文
  //   「刚刚那几下的位置。（指尖点了点屏幕）哥要是反悔不认账…就把这照片丢进垃圾桶里。」
  // maxClauses=2 时，评分把括号动作（+4）和名词短语挑走，剩下
  //   「刚刚那几下的位置。（指尖点了点屏幕）」
  // —— 没有谓语的残句，21:53 就是这么发进家群的（Nono 当场说"语病太多"）。
  // 判据只看**括号外的台词**（动作有没有谓语不算），且原文有谓语才管：
  // 不砍就发长一点，比发半截强。
  const speechOf = (x) => String(x ?? '').replace(/[（(][^（）()]*[）)]/g, '');
  if (!PREDICATE_HINT.test(speechOf(out)) && PREDICATE_HINT.test(speechOf(s))) return s;
  return out;
}

/** 删掉收尾孤零零一个副词（「姐姐这算什么惩罚啊…明明」→「姐姐这算什么惩罚啊…」）。
 *  这类词不能独立成句，它要修饰的下一句被砍了，留着就是半截话。
 *  删完什么都不剩（整条就是「明明…」）就原样返回，别把话删空。 */
function stripBareTail(text) {
  const t = String(text ?? '');
  const cut = t.replace(/([。！？；…—])\s*(?:明明|偏偏|难道|简直|本来|反正|果然|居然|竟然|干脆|索性|甚至|反而|况且|何况)[。！？…～~—\s]*$/, '$1');
  return cut.trim() || t;
}

/** 把若干分句按原顺序拼回一句话。
 *  已经带标点收尾的段（「哥哥…」「诶诶诶——」）不再补句号，
 *  否则会变成「哥哥…。」这种双标点 —— 读着像卡带。 */
function joinClauses(pieces) {
  let out = '';
  for (const piece of pieces) {
    if (!out) { out = piece; continue; }
    // ）」』】 收尾也算"说完了" —— 括号动作后面直接接下一句，
    // 别补成「（指尖…）。那这张…」这种括号后跟句号的怪形态。
    out += /[。！？!?…～~—）)」』】”’]$/.test(out) ? piece : '。' + piece;
  }
  if (!/[。！？!?…～~）)」』】”’—]$/.test(out)) out += '。';
  // 破折号收尾 → 换成句号。破折号是"还有下文"的信号，砍掉下文还留着它，
  // 就成了「让人家窝进你怀里——。」这种明显被截断的形态，比砍掉更难看。
  return out.replace(/[—]+\s*[。]?$/, '。');
}

/**
 * 从若干分句里挑出要保留的 max 个。
 *
 * 打分（越像"有内容的话"分越高）：
 *   +3 含具体名词/动作/数量（排骨、砂纸、一千目、阳台、遛狗）
 *   +2 含时间/地点
 *   +1 长度 ≥5 字（太短的多半是语气词）
 *   -3 纯表态（才不/哼/就这/你别管/我不管）
 *   -2 纯呼应（嗯/哦/好/行/是/对）
 *
 * 平手时**保留靠前的**（中文语序重点常在前），这样砍完读着自然。
 */
function pickClauses(clean, max) {
  if (clean.length <= max) return new Set(clean);
  const scores = clean.map((c) => scoreClause(c));
  // ⚠ CONTIG-WINDOW（2026-10-21 22:5x）：取**连续的** max 个整句，不再全篇挑分数最高的几块。
  // 实锤（22:40 桐子的草稿）：「谢礼？…桐子才不是那种随便说给就给你的人呢。／不过…既然是哥的话…」
  // 原来按分数挑会把中间那句扔掉，留下「既然…的话」这种**依赖被删句**的转折，读着就是接不上。
  // 连续窗口 = 真人"说前两句"的剪法：丢掉的是开头或结尾，不会在句子中间挖洞。
  // 同分保留最靠前的窗口（中文重点常在前）。
  let bestStart = 0;
  let bestScore = -Infinity;
  for (let i = 0; i + max <= clean.length; i++) {
    let sum = 0;
    for (let j = i; j < i + max; j++) sum += scores[j];
    if (sum > bestScore) { bestScore = sum; bestStart = i; }
  }
  return new Set(clean.slice(bestStart, bestStart + max));
}

const CONCRETE_WORDS = /[0-9０-９]|[一二三四五六七八九十百千万半][个块张只条根碗盘杯罐盒袋斤两步天号分秒年月日]|排骨|汤|面|饭|菜|蒜|姜|葱|辣|咸|甜|被子|衣服|外套|围裙|针|线|布|砂纸|渗线|光油|模型|底座|零件|薄荷|窗|灯|门|锅|碗|杯|狗|猫|楼下|阳台|厨房|客厅|卧室|浴室|抽屉|冰箱|灶台|湿|干|凉|热|烫|亮|暗|脏|乱/;
const STANCE_ONLY = /^(才不|才没|哼|啧|就这|你别管|我不管|随便|算了|不要|不行|谁想|哪有|没有|不是|知道了|嗯|哦|啊|好|行|是|对|在|对呀|对啊)/;
const TIME_PLACE = /今天|明天|昨天|刚才|刚刚|等会|待会|马上|晚上|早上|中午|下午|现在|已经|正在|还在/;

function scoreClause(c) {
  const s = String(c ?? '').trim();
  if (!s) return -99;
  let n = 0;
  const isParen = /[（(][^）)]*[）)]/.test(s);
  const coreLen = s.replace(/[。！？，、…—\s]/g, '').length;
  // 括号动作加分，但**不能压过实际内容**。
  // 早先给 +5 是错的：实测「（腰猛地弓了一下，整个人往你掌心里缩了缩，穴口抖得厉害）
  // 唔…好紧…被摸到的地方都烫起来了…（手指死死扣住床单）」被砍成两个长括号，
  // 中间那句「好紧…被摸到的地方都烫起来了」才是这条消息的内容，反而没了。
  // 括号是余韵不是主体 —— 加分只用来在平手时优先保留短括号动作。
  // 括号动作加成从 +4 降到 +3（2026-10-21 22:5x）：改成连续窗口之后，+4 会把整窗
  // 拉到"动作 + 一句"上，把真正带转折的下一句（"不过…既然是哥的话"）挤掉。
  // +3 = 和"有具体内容"同分，平手时靠位置决定；动作只是余韵，不该当主体。
  if (isParen) n += coreLen <= 12 ? 3 : 1;
  if (CONCRETE_WORDS.test(s)) n += 3;
  if (TIME_PLACE.test(s)) n += 2;
  if (coreLen >= 5) n += 1;
  // 短语气起手（「诶诶诶——」「唔…」「啊…」）加分：真人就是这么开口的，
  // 砍掉它整条会变成「背上突然压上来一整只哥哥」，语气一下就没了。
  if (coreLen <= 6 && /^[诶啊唔嗯哦哈呀哎嘿]+[—…～~]*$/.test(s.replace(/[。！？，、\s]/g, ''))) n += 2;
  // 纯表态：整段就是情绪/呼应，没有具体内容
  if (STANCE_ONLY.test(s) && !CONCRETE_WORDS.test(s)) n -= 3;
  // 只有标点的碎渣
  if (!coreLen) n -= 99;
  return n;
}

/**
 * 这一段是不是"只是在叫一声"（称呼 / @ / 语气起手），而不是一个完整分句。
 *
 * 为什么要单独判：「桐子，模型零件装完了」里「桐子」不是一句话，是称呼。
 * 把它当分句砍出来，会变成「桐子。模型零件装完了。」—— 读着像在点名。
 * 真人语料里 6.4% 的误伤主要就是这个。
 *
 * 判据：长度 ≤4 且不含谓语性成分（动词/形容词/数量）。「哥」「姐姐」「小柚」
 * 「@桐子」「唔」「诶诶诶」算；「我吃了」「在剥蒜」不算。
 *
 * ⚠ VOCATIVE-WHITELIST（2026-10-20 03:0x，活体验证实锤）：
 * 原来靠「2~5 字 + 全中文 + 一张小黑名单」判，看着能用，实测全线误判：
 *   「别熬太晚啦」「天凉别着凉」「记得带水杯」「亮黑打底」——**四个全被判成称呼**
 *   （黑名单里只有「了」没有「啦」，只有「好」没有「别」……永远补不完）。
 * 后果不是"稍微生硬"，是把话劈开再硬拼：
 *   「亮黑打底？！你疯了吗？！」 → 「亮黑打底？，！你疯了吗？」
 *   「别熬太晚啦。记得带水杯」   → 「别熬太晚啦。，记得带水杯」
 * 中文里"像称呼的短句"比"真称呼"多得多，黑名单这条路走不通。
 * → 改成**白名单**：只认真正的叫法 + 三种可枚举的构词（叠字/小X/阿X）。
 *   判漏的代价只是"称呼单独占一条气泡"，判错的代价是把句子说瘸，两者不对称。
 */
const VOCATIVE_WORDS = new Set([
  // 亲属 / 情侣
  '哥哥', '哥', '姐姐', '姐', '妹妹', '妹', '弟弟', '弟', '主人', '小主人',
  '老公', '老婆', '宝贝', '宝宝', '亲爱的', '乖乖', '笨蛋', '傻瓜', '小笨蛋', '小傻瓜',
  // 三姐妹（本项目的实际叫法）
  '小柚', '柚子', '小柚子', '桐子', '小桐', '桐桐', '椿花', '小椿', '椿椿', '琴音',
  // 群体
  '大家', '各位', '诸位',
]);

function isVocative(s) {
  const raw = String(s ?? '').trim();
  // 「@某人 称呼」也整体算称呼（「@藤田琴音 哥，天都亮了」里的前半截不是一句话）
  const at = /^@\S+\s*/.test(raw);
  const t = raw.replace(/^@\S+\s*/, '').trim() || raw;
  // ⚠ 必须先剥掉收尾标点再判：分段器切出来的「小椿。」带句号，
  // 直接拿去匹配「纯汉字」会失败，结果称呼还是被当独立分句砍出来。
  const core = t.replace(/[。！？!?…～~，,、；;：:\s]+$/, '').trim();
  if (!core) return false;

  // ① 带 @ 的一律算（@ 是显式点名的语法，不可能是句子）
  if (at) return core.length <= 8;
  // ② 白名单
  if (VOCATIVE_WORDS.has(core)) return true;
  // ③ 可枚举的构词：叠字（桐桐/椿椿）、小X（小柚/小椿）、阿X（阿椿）
  if (core.length >= 2 && core.length <= 3) {
    const chars = Array.from(core);
    if (chars.length === 2 && chars[0] === chars[1]) return true;
    if (chars[0] === '小' || chars[0] === '阿') return true;
  }
  return false;
}

/** 两段并一段：前一段以标点结尾就直接接，否则补个逗号，读起来才像人话。 */
function joinPieces(a, b) {
  const left = String(a ?? '');
  let right = String(b ?? '');
  if (!left) return right;
  if (!right) return left;
  // ⚠ JOIN-DEDUP（2026-10-20 03:0x）：右段**自带的**前置标点先剥掉。
  // 不剥就会拼出「。，」「？，！」这种一眼假的垃圾（活体验证实锤）。
  right = right.replace(/^[，,、；;：:\s]+/, '');
  if (!right) return left;
  // 括号/引号收尾也算"说完了"——「（动作）」，下一句直接接，别补逗号变成
  // 「（动作），不过…」这种读着别扭的拼接。
  if (/[。！？!?…～~、，,；;：:\n）)」』】”’]$/.test(left)) return left + right;
  return left + '，' + right;
}

/**
 * 收敛一批待发消息。
 * @param {string[]} messages 模型给的（或插件给的）原始消息列表
 * @param {object} cfg send.reply 配置
 * @returns {{parts: string[], notes: string[]}}
 */
export function shapeReply(messages, cfg) {
  const c = normalizeReplyShape(cfg);
  const notes = [];
  let parts = (Array.isArray(messages) ? messages : [messages])
    .map((m) => String(m ?? '').trim())
    .filter((m) => m && !EMPTY.has(m));

  // ① 短气泡先并起来（别为了两个字单独发一条）
  if (c.mergeShort && c.minChars > 0) {
    const merged = [];
    for (const p of parts) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && p.length < c.minChars) {
        const joined = joinPieces(prev, p);
        if (c.maxChars <= 0 || joined.length <= c.maxChars) { merged[merged.length - 1] = joined; continue; }
      }
      merged.push(p);
    }
    if (merged.length !== parts.length) notes.push(`短气泡合并：${parts.length} → ${merged.length} 条`);
    parts = merged;
  }

  // ② 超长的一条切成多条
  if (c.maxChars > 0) {
    const split = [];
    for (const p of parts) split.push(...splitByChars(p, c.maxChars, c.minChars));
    if (split.length !== parts.length) notes.push(`超长切分：${parts.length} → ${split.length} 条（单条 ≤${c.maxChars} 字）`);
    parts = split;
  }

  // ②b 分句太多 → **砍掉尾巴**，不是拆成多条（CLAUSE-TRIM，2026-10-20 凌晨）。
  //
  // ⚠ 这里我第一版做错了，值得记下来：原本写成"超过 3 个分句就拆成多条"。
  // 拿真人的连发分布一对照，方向是反的：
  //   连发条数   真人        小柚
  //   1 条       91%         16%
  //   2 条        8%         52%
  //   3 条        1%         14%
  //   4 条以上   0.7%        18%
  // 真人**九成情况只发一条**。她已经发太多了，再拆只会更糟。
  // 所以真问题不是"一条装不下三件事"，是"一条里塞了三件事，其中两件本来就不该说"。
  // 砍掉超出的分句，让一条回到一个节拍 —— 这也顺带解决了"信息量少"：
  // 剩下那一件会被迫成为重点，而不是被两句废话稀释。
  if (c.maxClauses > 0) {
    let trimmed = 0;
    parts = parts.map((p) => {
      const r = trimExtraClauses(p, c.maxClauses);
      if (r !== p) trimmed++;
      return r;
    }).filter(Boolean);
    if (trimmed) notes.push(`分句收敛：${trimmed} 条超过 ${c.maxClauses} 个分句，已砍掉多余部分`);
  }

  // ③ 总字数上限（0 = 不限）：从尾巴整条砍，砍掉的写进备注，别静默丢
  if (c.maxTotalChars > 0) {
    let total = parts.reduce((n, p) => n + p.length, 0);
    while (parts.length > 1 && total > c.maxTotalChars) {
      const dropped = parts.pop();
      total -= dropped.length;
      notes.push(`超出总字数上限 ${c.maxTotalChars}，砍掉尾部一条（${dropped.slice(0, 12)}…）`);
    }
    if (parts.length === 1 && parts[0].length > c.maxTotalChars) {
      parts[0] = parts[0].slice(0, c.maxTotalChars);
      notes.push(`单条仍超总字数上限，已截断到 ${c.maxTotalChars} 字`);
    }
  }

  // ④ 条数上限（0 = 不限）：多出来的并进最后一条，不丢内容。
  // BUBBLE-JOIN（2026-10-19 23:55，巡检实锤）：原来是 `join('\n')` —— 直接把
  // 3~4 条并成"一条里好几个换行"的巨长气泡。实测 82 轮里 70 轮模型输出带换行，
  // 收敛后仍有 21 轮把换行发进了群（群里看到的是一个人连发好几行）。
  // 真人合并两句话是"接着说"，不是"换行写作文"——所以改成：把换行折成句号，
  // 一条气泡里只有一句话，超长的再交给 ② 按标点切开。
  if (c.maxBubbles > 0 && parts.length > c.maxBubbles) {
    const keep = parts.slice(0, c.maxBubbles - 1);
    const restParts = parts.slice(c.maxBubbles - 1);
    // 每条内部本来就带的换行也一起折平（模型爱写"动作\n台词"）
    const flat = restParts.map((p) => String(p).replace(/\s*\n+\s*/g, '。').replace(/。。+/g, '。').trim());
    let restText = '';
    for (const p of flat) {
      if (!p) continue;
      restText = restText ? joinPieces(restText, p) : p;
    }
    notes.push(`条数收敛：${parts.length} → ${c.maxBubbles} 条（多出的折成一句并进最后一条）`);
    keep.push(restText);
    parts = keep;
  }

  // ④b 兜底：不管上面怎么收敛，**发出去的气泡里不许留换行**（REPLY-SHAPE 的初衷就是
  // "一条消息一行"）。有换行就折成句号；折完如果超过 maxChars，交给 splitByChars 切。
  if (parts.some((p) => /\n/.test(p))) {
    const folded = [];
    for (const p of parts) {
      if (!/\n/.test(p)) { folded.push(p); continue; }
      const segs = String(p).split(/\s*\n+\s*/).map((x) => x.trim()).filter(Boolean);
      let acc = '';
      for (const s of segs) acc = acc ? joinPieces(acc, s) : s;
      acc = acc.replace(/。。+/g, '。');
      if (c.maxChars > 0 && acc.length > c.maxChars) folded.push(...splitByChars(acc, c.maxChars, c.minChars));
      else folded.push(acc);
    }
    if (folded.length !== parts.length) notes.push(`换行折平：${parts.length} → ${folded.length} 条`);
    else notes.push('换行折平：气泡内不再有换行');
    parts = folded;
  }

  // ④c 合并后复检（CLAUSE-RECHECK，2026-10-20 03:0x）。
  //
  // 为什么必须再跑一次：④ 的"把多出来的折成一句并进最后一条"会把 6 条拼回一条，
  // 于是 ②b 刚砍好的"一条一件事"被自己撤销了。活体验证实锤——模型一次吐 7 条
  // （「（凑近看了看）」「亮黑打底？！你疯了吗？！」「（伸手去摸）」…），
  // maxBubbles=2 把它们全并起来，出来就是一段 60 字的墙，正好是用户抱怨的那个形态。
  // 这一步把 maxClauses 的保证**最后再施加一次**，顺序是：先合并保内容，再砍到一件事。
  if (c.maxClauses > 0) {
    let again = 0;
    parts = parts.map((p) => {
      const r = trimExtraClauses(p, c.maxClauses);
      if (r !== p) again++;
      return r;
    }).filter(Boolean);
    if (again) notes.push(`分句收敛（合并后复检）：${again} 条被重新砍到 ${c.maxClauses} 个分句`);
  }

  return { parts: parts.filter((p) => p && !EMPTY.has(p)), notes };
}

/**
 * 生成系统提示里那一行"分条发送"规则（随配置变）。
 * 注意：这段文字在提示词静态区，改配置才会变 —— 不会破坏缓存前缀。
 */
export function replyShapeRule(cfg) {
  const c = normalizeReplyShape(cfg);
  const bits = [];
  bits.push(c.maxBubbles > 0 ? `一次最多 ${c.maxBubbles} 条` : '条数不限');
  if (c.maxChars > 0) bits.push(c.minChars > 0 ? `单条 ${c.minChars}~${c.maxChars} 字` : `单条 ≤${c.maxChars} 字`);
  if (c.maxClauses > 0) bits.push(`单条最多 ${c.maxClauses} 个分句`);
  if (c.maxTotalChars > 0) bits.push(`一次总字数 ≤${c.maxTotalChars} 字`);
  const tone = c.maxBubbles > 2
    ? `想多说就分条说（有内容就多说两句，别硬憋成一句）；`
    : `能一条说完就一条；`;
  // CLAUSE-RULE：把"一条几个分句"写进规则，否则模型不知道会被砍。
  // 依据：私聊真人 63% 一条只有一个分句、32% 两个、只有 5% 三个。
  const clauseNote = c.maxClauses > 0
    ? `一条里别塞太多层意思——真人近六成的消息只有一个分句。`
    : '';
  return `8. 【分条发送】${bits.join('，')}。${clauseNote}${tone}列表里每个元素是一条完整消息，别把一句话拆到两条里；超出的条数/字数会被系统自动收敛。`;
}

/** 一行摘要（面板提示、日志用）。 */
export function describeReplyShape(cfg) {
  const c = normalizeReplyShape(cfg);
  const bits = [c.maxBubbles > 0 ? `最多 ${c.maxBubbles} 条` : '条数不限'];
  if (c.maxChars > 0) bits.push(c.minChars > 0 ? `单条 ${c.minChars}~${c.maxChars} 字` : `单条 ≤${c.maxChars} 字`);
  if (c.maxClauses > 0) bits.push(`单条 ≤${c.maxClauses} 分句`);
  if (c.maxTotalChars > 0) bits.push(`总字数 ≤${c.maxTotalChars}`);
  if (c.mergeShort) bits.push('短句自动合并');
  return bits.join(' · ');
}
