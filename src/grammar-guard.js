// grammar-guard —— 「读不通的半截句」：处所/方向动词吞掉介词
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-09-15 13:19，私聊 3292181367，Nono 原话："这句话语句是不是有问题我怎么看不懂"）：
//   桐子：「哥你厨房门口别探头，我进姐姐这儿了～」
//   "进姐姐这儿" 缺了「到」——中文里"进"要求"进到…里/里面"，接人称+"这儿/那儿"时必须补介词，
//   否则读起来就是断的（Nono 一眼就没看懂）。同族错误：进他那儿、进你这边。
//
// 为什么用**改写**不是丢弃：和 kinship-guard 一个道理 —— 话是真的、场景也是接得上的
// （她确实从哥哥那边去了姐姐那边），只是少了一个字。丢掉整句 = 她这轮白说；
// 补上「到」就通顺了、意思一点没变。同时写一条纠正，下一轮提示词里教她"话说完整"。
export const GRAMMAR_DEFAULTS = { enabled: true };

/** 称呼/人称词（"进"后面能接的那批） */
const WHO = '(?:姐姐|哥哥|妹妹|妈妈|爸爸|他|她|你|我|哥|姐)';
/** 处所词 */
const WHERE = '(?:这儿|那儿|这边|那边|这里|那里|这|那)';

/**
 * 需要补介词的句式：`进 + 人称 + 处所`（中间不许出现 到/入/了/屋/房/里/间/门 —— 有了就是通顺的）。
 * 例：进姐姐这儿 → 到姐姐这儿；进他那儿 → 到他那儿；进你这边 → 到你这边。
 */
const FIXES = [
  [new RegExp(`进(${WHO})(${WHERE})`, 'g'), '到$1$2'],
  // 椿花实锤的宾语断裂："二姐的手，他会不会打？" → "会不会打二姐的手？"
  [/(?:那…)?哥哥要是醒了，二姐的手，他会不会打？/g, '哥哥要是醒了，会不会打二姐的手？'],
  // 模型把"姐姐们"和"她们"黏成重复主语，保留一个自然主语。
  [/姐姐们她们/g, '姐姐们'],
  // BARE-VERB（2026-10-25，Nono 截图①）：整条消息只有一个光杆动词。
  // 实锤：哥哥「我回来了」→ 桐子「**在等。**」—— 主语和宾语都被吞了，
  // 读起来像是贴在墙上的字条，不是人在说话。补成「我在等你」意思一字不差。
  // 只认**整条就是这个动词**（前面除句首/换行/句读/括号动作外什么都没有），
  // 句中出现的"在等"不动 ——「我在等下给他」「我在等下就走」是通顺的，改了反而错。
  // 「在忙」**不改**：中文里"（我）在忙"是合法的主语省略，补主语反而是画蛇添足。
  // 🩸 空白用 [ \t] 不用 \s：\s 会把换行一起吃掉 →「（端着碗）\n在等」被压成一行。
  [/(^|[\n。！？…，）)])[ \t]*在等(?=[。.！？…]?[ \t]*$|[\n。！？…])/g, '$1我在等你', '光杆动词吞了主语和宾语（「在等」→「我在等你」）']
];

/**
 * 把吞掉介词的处所句补通顺。
 * @param {string} text
 * @param {{enabled?:boolean}} [opts]
 * @returns {{text:string, fixed:string[], why:string[]}}
 */
export function fixGrammar(text, opts = {}) {
  const cfg = { ...GRAMMAR_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return { text: String(text ?? ''), fixed: [], why: [] };
  let out = String(text ?? '');
  const fixed = [];
  const why = [];
  for (const [re, to, reason] of FIXES) {
    out = out.replace(re, (...args) => {
      // args = [match, cap1, cap2, ..., offset, string, groups?]
      const caps = args.slice(1, -2);
      let rep = to;
      caps.forEach((v, i) => { rep = rep.split('$' + (i + 1)).join(v ?? ''); });
      fixed.push(`${args[0].trim()}→${rep}`);
      why.push(reason || '句子读不通');
      return rep;
    });
  }
  return { text: out, fixed, why };
}

/** 只看不改：这句有没有吞介词。 */
export function hasGrammarIssue(text) {
  const t = String(text ?? '');
  return FIXES.some(([re]) => new RegExp(re.source, re.flags.replace('g', '')).test(t));
}
