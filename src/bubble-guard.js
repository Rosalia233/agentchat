// BUBBLE-GUARD —— 批次层「读不通」修复
// ═════════════════════════════════════════════════════════════════════════════
// 为什么需要它：现有三道整形闸**都是单条视野**，跨气泡的断裂没人管。
//   · VOICE-GUARD   逐条剪"纯舞台指示"括号块
//   · REPLY-SHAPE   逐条收敛分句/字数/换行
//   · 本模块         只看**几条之间的关系**
//
// 实锤（2026-10-21 上午，Nono："去修他们私聊的语病" → "家庭群也一样的，优化她们的说话"）。
// 三台 × 私聊 + 家群全量 7128 条自己发的消息扫下来，机械缺陷 24 条（0.34%）：
//
//   ① 括号跨两条气泡（桐子 10-18 15:34:56 / 15:34:59）——**最刺眼的一类**：
//        「哼～哥哥手这么烫…（指尖在他掌心转了半圈」
//        「没抽开）才拼完模型就急着摸头啦？」
//      两条各自读都缺一半。VOICE-GUARD 判不了（逐条看：第一条括号没闭合、
//      第二条没有左括号），REPLY-SHAPE 也不会合并（各自都 ≥ minChars）。
//      根因是模型把一句话劈成了两个 list 元素 —— 提示词管不住（跟"群消息气泡里
//      不许有换行"同一个病），只能在出站口把两条接回去。
//   ② 引号残渣（椿花 10-17 18:08:45）：
//        「嗯…哥。" "那椿花就在这儿陪着你。」  ← `" "` 原样进了气泡
//   ③ 重复副词（椿花 10-18 11:42:52）：「刚才…刚把织补的毛衣拆了重织。」
//   ④ 孤立右括号（09-15 00:39:04）：「哟～姐姐正含着哥哥呢，怎么会想到桐子头上「偷笑）」
//      —— 注意这里还有个 `「` 当 `（` 用的变体。
//   ⑤ 末尾悬空连词：「…哥哥的手才不算小呢…不过」← 半截话，读着像断线。
//
// 另外一类不在"机械缺陷"里，但**是家群里最伤读的一类**：指代不清。
//   家群有三位姊妹，一句「她」有 3 个候选。近 7 天家群 2888 条里 165 条带「她」，
//   其中 **72 条同句没点名字**（2.5%）：
//     「伞那把本来就放在门边…她看见哥要出门。」
//     「她今天出门的时候把钥匙落在玄关了。就等我回来帮你开门。」
//     「结果刚想动。我早就说过让她别乱收伞了…」
//   规范本来就有（家群里对姊妹必须写名字，不许写"她"），但静态规则执行不了，
//   这里做出站检查。
//
// ⚠ 设计原则（和 ADDRESS-GUARD 一致）：
//   能**改写**的绝不丢（补括号、清引号、删悬空连词 —— 话是真的，只是长得歪）；
//   只有"改写出来是错的"才丢，而且**只在同批还有别的气泡时才敢丢**
//   （丢掉唯一一条 = 这轮哑火，"她没说话"比"她说了句含混的"更难看）。
//
// 纯函数、无副作用 —— 所以能离线断言（_scratch/verify-bubble-guard.mjs）。

export const BUBBLE_GUARD_DEFAULTS = {
  enabled: true,
  quotes: true,        // 引号残渣
  parens: true,        // 括号跨气泡 / 未闭合 / 孤立右括号
  pureParen: true,     // 纯括号气泡并进相邻条
  dupAdverb: true,     // 重复副词
  tailConj: true,      // 末尾悬空连词
  refClear: true,      // 家群「她」指代不清
  // 丢掉一条之后，整批至少还要剩几条。0 = 允许丢空（不建议）。
  minKeep: 1
};

// ── 括号 ─────────────────────────────────────────────────────────────────────

const OPEN = ['（', '('];
const CLOSE = ['）', ')'];
const isOpen = (ch) => OPEN.includes(ch);
const isClose = (ch) => CLOSE.includes(ch);

/** 扫一遍括号：还有几个没闭合、有几个是多出来的右括号。 */
export function scanParens(text) {
  let depth = 0;
  let orphanClose = 0;
  for (const ch of String(text ?? '')) {
    if (isOpen(ch)) depth += 1;
    else if (isClose(ch)) {
      if (depth > 0) depth -= 1;
      else orphanClose += 1;
    }
  }
  return { unclosed: depth, orphanClose };
}

/** 删掉"前面没有对应左括号"的右括号。
 *  来源：上一条气泡被别的闸丢掉（VOICE-GUARD / PROP-LOOP / 复读），
 *  它开的那个括号就只剩右半边留在下一条里。 */
export function dropOrphanCloses(text) {
  let depth = 0;
  let out = '';
  let dropped = 0;
  for (const ch of String(text ?? '')) {
    if (isOpen(ch)) { depth += 1; out += ch; continue; }
    if (isClose(ch)) {
      if (depth > 0) { depth -= 1; out += ch; }
      else dropped += 1;
      continue;
    }
    out += ch;
  }
  return { text: out, dropped };
}

/**
 * 括号跨气泡修复。**这是本模块的核心**。
 *
 * 一条气泡里括号没闭合、后面还有气泡 → 把后面那条接回来（不加分隔符：
 * 括号里的动作本来就是连续的，「…转了半圈」+「没抽开）」接起来正好）。
 * 接到底还没有闭合 → 补一个右括号（动作是完整的，只是右半边被模型漏了）。
 */
export function fixCrossBubbleParens(parts, notes = []) {
  const src = Array.isArray(parts) ? parts.map((p) => String(p ?? '')) : [];
  const out = [];
  for (let i = 0; i < src.length; i++) {
    let cur = src[i];
    // ① 先删孤立右括号（它一定来自上一条被丢的消息）
    const orphan0 = dropOrphanCloses(cur);
    if (orphan0.dropped) {
      cur = orphan0.text;
      notes.push(`孤立右括号：删 ${orphan0.dropped} 个`);
    }
    // ② 没闭合就把下一条接回来（最多接 6 条，防死循环）
    let guard = 0;
    while (scanParens(cur).unclosed > 0 && i + 1 < src.length && guard++ < 6) {
      cur = cur + src[i + 1];
      i += 1;
      notes.push('括号跨气泡：把下一条接回同一句');
      const orphan = dropOrphanCloses(cur);
      if (orphan.dropped) cur = orphan.text;
    }
    // ③ 接到最后仍未闭合 → 补右括号。
    //    2026-10-21 22:2x：原来只补 1 个，**嵌套两层就修不干净** —— 实锤小柚 21:53
    //    「桐子才不管热不热呢。（轻笑一声，…你这一口凉的。（耳尖微微抖了一下，…。」
    //    两个左括号、一个右括号，补一个还剩一个，发出去括号照样对不上。
    //    深度几层就补几个（上限 3，再多说明这条本来就烂了，多补会把台词包进动作里）。
    const left = scanParens(cur).unclosed;
    if (left > 0) {
      const add = Math.min(left, 3);
      cur = cur.replace(/\s+$/, '') + '）'.repeat(add);
      notes.push(`括号未闭合：补 ${add} 个右括号`);
    }
    out.push(cur.trim());
  }
  return out.filter(Boolean);
}

// ── 引号 ─────────────────────────────────────────────────────────────────────

/**
 * 引号残渣。
 *
 * 判据分两层：
 *   ① 相邻引号（中间夹空格也算）—— `" "` `""` `“”` —— 一定是残渣，
 *      因为中文里两个引号不可能并排。直接删。
 *   ② 整条里引号**个数是奇数** → 一定有一个落单。落单的那个我们分不清是
 *      头还是尾，但这条本来就已经坏了 —— **全删**最干净。
 *      （成对的引号一律不碰：「桐子说"大妹做得比她强"」是正常引用。）
 */
export function fixQuoteResidue(text, notes = []) {
  let t = String(text ?? '');
  const before = t;
  // ① 相邻/夹空格的引号串
  t = t.replace(/["“”](?:[\s\u3000]*["“”])+/g, '');
  // ② 奇数个 → 全删
  const n = (t.match(/["“”]/g) || []).length;
  if (n % 2 === 1) {
    t = t.replace(/["“”]/g, '');
    notes.push('引号落单：已清');
  } else if (t !== before) {
    notes.push('引号残渣：已清');
  }
  // 清完可能在句首/句尾留下空白或多余逗号
  t = t.replace(/^[，,、；;：:\s]+/, '').replace(/[，,、；;：:\s]+$/, '').trim();
  return t || before;
}

// ── 重复副词 / 悬空连词 ───────────────────────────────────────────────────────

const DUP_ADVERB = [
  // 「刚才…刚把毛衣拆了」→「刚才把毛衣拆了」。「刚才刚好」是合法搭配，用 (?!好) 排掉。
  [/刚才\s*(?:…+|\.{2,}|，|,)\s*刚(?!好)/g, '刚才'],
  [/刚刚\s*(?:…+|\.{2,}|，|,)\s*刚(?!好)/g, '刚刚'],
  // 「已经…已经」「马上马上」
  [/(已经|马上|立刻|刚才|刚刚|现在)\s*(?:…+|，|,)?\s*\1/g, '$1'],
  // 逗号/句号堆积
  [/[，,]{2,}/g, '，'],
  [/[。]{3,}/g, '。'],
  [/[、]{2,}/g, '、']
];

export function fixDupAdverb(text, notes = []) {
  let t = String(text ?? '');
  for (const [re, to] of DUP_ADVERB) {
    const next = t.replace(re, to);
    if (next !== t) {
      notes.push('重复副词/标点：已收敛');
      t = next;
    }
  }
  return t;
}

/** 末尾悬空连词：一句话以「不过」「然后」「因为」收尾 = 半截话。
 *  删掉那个连词，前半句是完整的（「…才不算小呢…不过」→「…才不算小呢…」）。
 *  删完什么都不剩就原样返回（「不过…」单独一条时不能变成空串）。 */
const TAIL_CONJ = /[，,]?\s*(?:但是|但|而且|不过|所以|因为|然后|还有|或者|如果|虽然|要是|可是|于是|结果|不然|就是|反正)\s*[。！？…～~]*\s*$/;

export function fixTailConj(text, notes = []) {
  const t = String(text ?? '');
  if (!TAIL_CONJ.test(t)) return t;
  const cut = t.replace(TAIL_CONJ, '').replace(/\s+$/, '');
  // 只剩括号/标点的不算救回来了
  if (cut.replace(/[（()）\s\p{P}]/gu, '').length < 2) return t;
  notes.push('末尾悬空连词：已删');
  return cut;
}

// ── 纯括号气泡 ────────────────────────────────────────────────────────────────

/** 整条就是一个括号块（「（声音轻得像怕惊着风）」）。
 *  单独占一条气泡时读者拿不到任何台词 —— 并进相邻那条。 */
export function isPureParenBubble(text) {
  const t = String(text ?? '').trim();
  return /^[（(][^（）()]*[）)]$/.test(t);
}

/** 把纯括号气泡并进相邻条。优先并进**前**一条（动作在前、台词在后是她们的语序），
 *  没有前一条就并进后一条。只有一条气泡时保持原样（并无可并）。 */
export function mergePureParens(parts, notes = []) {
  const src = Array.isArray(parts) ? parts.map((p) => String(p ?? '')) : [];
  if (src.length < 2) return src.slice();
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const cur = src[i];
    if (isPureParenBubble(cur) && out.length) {
      out[out.length - 1] = out[out.length - 1] + cur;
      notes.push('纯括号气泡：并进上一条');
      continue;
    }
    if (isPureParenBubble(cur) && !out.length && i + 1 < src.length) {
      src[i + 1] = cur + src[i + 1];
      notes.push('纯括号气泡：并进下一条');
      continue;
    }
    out.push(cur);
  }
  return out;
}

// ── 指代不清（家群） ─────────────────────────────────────────────────────────

/**
 * 家群里的「她」有三位候选。同句没点名字 → 读者对不上是谁。
 *
 * 处理分两档，**能救就不丢**：
 *   ① 「她」只出现在括号里（「（把零食袋往她那边推了推）趁热吃」）→ 剥掉那个括号块，
 *      台词留下。丢的是一句读者本来就要跳过的动作描写，代价几乎为零。
 *   ② 「她」出现在台词里（「她今天出门把钥匙落在玄关了」）→ 救不了（改哪个名字都可能错），
 *      整条丢，让她重说一句点名的。
 *
 * 为什么不用"猜"：家群里上一句常是另一位姊妹说的，按"上一句发言人"去填，
 * 实测对得上七成 —— 剩下三成是**实打实的假信息**，比含混更糟。
 *
 * @returns {{hit:boolean, action:'none'|'strip'|'drop', text:string, why:string}}
 */
export function findAmbiguousShe(text, opts = {}) {
  const t = String(text ?? '');
  const none = { hit: false, action: 'none', text: t, why: '' };
  if (!/她/.test(t)) return none;
  const names = (Array.isArray(opts.sisterNames) ? opts.sisterNames : [])
    .map((n) => String(n || '').trim())
    .filter(Boolean);
  // 同句点了名 → 能对上（「桐子那身灰…她」这种，读者知道"她"是桐子）
  if (names.some((n) => t.includes(n))) return none;
  // 「她们」是复数指代，家群里就是另外两个 —— 含混但不算错得离谱，放行
  if (/她们/.test(t)) return none;

  // ① 先试着剥掉带「她」的括号块
  const stripped = t.replace(/[（(][^（）()]*她[^（）()]*[）)]/g, '').replace(/\s{2,}/g, ' ').trim();
  if (!/她/.test(stripped)) {
    const core = stripped.replace(/[（()）\s\p{P}]/gu, '');
    if (core.length >= 3) {
      return { hit: true, action: 'strip', text: stripped, why: '家群「她」只在括号里 → 剥掉括号块' };
    }
  }
  return { hit: true, action: 'drop', text: t, why: '家群里有三位"她"，同句没点名' };
}

// ── 总装 ─────────────────────────────────────────────────────────────────────

/**
 * 收敛一批待发气泡。
 *
 * @param {string[]} parts 已过逐条闸的气泡（sender.js 的 cleaned）
 * @param {object} [ctx]
 * @param {boolean} [ctx.family] 是不是家庭群（指代闸只在家群开）
 * @param {string[]} [ctx.sisterNames] 姊妹名字（判指代用）
 * @param {object} [ctx.cfg] BUBBLE_GUARD_DEFAULTS 覆盖
 * @returns {{parts:string[], notes:string[], dropped:string[], flagged:string[]}}
 */
export function repairBatch(parts, ctx = {}) {
  const cfg = { ...BUBBLE_GUARD_DEFAULTS, ...(ctx.cfg || {}) };
  const notes = [];
  const dropped = [];
  const flagged = [];
  let out = (Array.isArray(parts) ? parts : [parts]).map((p) => String(p ?? '').trim()).filter(Boolean);
  if (!out.length) return { parts: out, notes, dropped, flagged };
  if (cfg.enabled === false) return { parts: out, notes, dropped, flagged };

  // ① 逐条：引号 → 重复副词 → 悬空连词
  //    顺序有讲究：引号先清（`"` 会让后面的括号扫描看不出「（」是真括号吗？不会，
  //    但清完的文本更短，重复副词/连词判起来更准）。
  if (cfg.quotes || cfg.dupAdverb || cfg.tailConj) {
    out = out.map((p) => {
      let t = p;
      if (cfg.quotes) t = fixQuoteResidue(t, notes);
      if (cfg.dupAdverb) t = fixDupAdverb(t, notes);
      if (cfg.tailConj) t = fixTailConj(t, notes);
      return t.trim();
    }).filter(Boolean);
  }

  // ② 批次层：括号跨气泡（必须在纯括号合并之前 —— 合并会改变条数，
  //    但更重要的是：跨气泡修复会产生"整条都是括号"的新气泡，交给 ③ 处理）
  if (cfg.parens) out = fixCrossBubbleParens(out, notes);

  // ③ 纯括号气泡并进相邻条
  if (cfg.pureParen) out = mergePureParens(out, notes);

  // ④ 指代不清（只在家群）。能剥括号就剥，剥不了才丢；
  //    而且**同批还有别的气泡才敢丢** —— 丢掉唯一一条 = 这轮哑火。
  //    规则本来就写着"对姊妹要写名字"，所以拦下来让她重说是正当的；但哑火不是。
  if (cfg.refClear && ctx.family) {
    const keep = [];
    const total = out.length;
    for (let i = 0; i < total; i++) {
      const p = out[i];
      const r = findAmbiguousShe(p, { sisterNames: ctx.sisterNames });
      if (!r.hit) { keep.push(p); continue; }
      if (r.action === 'strip') {
        notes.push(`指代不清：${r.why}（${p.slice(0, 14)} → ${r.text.slice(0, 14)}）`);
        keep.push(r.text);
        continue;
      }
      // action === 'drop'：还剩几条？（已经收下的 + 后面没处理的）
      const remain = keep.length + (total - i - 1);
      if (remain >= (Number(cfg.minKeep) || 1)) {
        dropped.push(p);
        notes.push(`指代不清：${r.why} → 丢这一条（${p.slice(0, 18)}）`);
      } else {
        flagged.push(p);
        notes.push(`指代不清（唯一一条，放行）：${p.slice(0, 18)}`);
        keep.push(p);
      }
    }
    out = keep;
  }

  // ⑤ 最后一遍清空白/空串
  out = out.map((p) => p.trim()).filter(Boolean);
  return { parts: out, notes, dropped, flagged };
}
