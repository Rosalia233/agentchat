// Read-only compact view over the prompt history. Original messages and ids stay untouched.
//
// SUMMARY-FREEZE（2026-10-30，Nono："回复速度有点太慢了"）
// 实测 2,037 对相邻轮：【过去状态】内部 98.2% 全同（量子粘性是好的），而压缩摘要
// 【较早历史】内部公共前缀只有 47.1%、全同率 32.3% —— 它是真正的前缀断裂源。
// 机制：older 集合随窗口追加而变 → scoreLine 排名一变 → slice(0, selectCount)
// 选中的高信息句**整批换掉** → 摘要重写 → 它身后的【最近对话·原文】跟着全量重算。
// 这里的修法是**只追加、不替换**：按 chatKey 记住上一轮选中的消息 id，
// 只要这些 id 还在 older 里，就原样保留它们（连同原来的顺序），新句子只在
// 还有空位时往尾部补。**一行都不删** —— 她能看到的内容只可能变多，不会变少。
const HIGH_VALUE = /(\?|？|为什么|怎么|哪个|几点|多少|记得|别忘|约定|答应|计划|打算|明天|下次|生日|地址|名字|喜欢|不喜欢|讨厌|不能|不要|别|没|还没|已经|完成|结束|停|休息|取消|改成|改为|不是|纠正|其实)/;
const NOISE_ONLY = /^(嗯+|啊+|哦+|好+|行+|哈哈+|\.{2,}|…+)$/i;
const STAMP_RE = /^\[(\d{2}-\d{2} \d{2}:\d{2})\]/;

/** chatKey -> 上一轮摘要里选中的消息 id（有序）。globalThis 防多实例各存一份。 */
const FROZEN = globalThis.__HIST_SUMMARY_FREEZE__ || (globalThis.__HIST_SUMMARY_FREEZE__ = new Map());
/** 只按 id 记忆，和 store 里的 mid/id 两套编号都对得上。 */
function idKeyOf(m) {
  if (m?.mid !== undefined && m?.mid !== null && String(m.mid)) return `m:${m.mid}`;
  if (m?.id !== undefined && m?.id !== null) return `l:${m.id}`;
  return '';
}

function readableId(m) {
  if (m?.mid !== undefined && m?.mid !== null && String(m.mid)) return `#${m.mid}`;
  if (m?.id !== undefined && m?.id !== null) return `L${m.id}`;
  return '';
}

function lineOf(m) {
  const who = m?.self ? '我' : String(m?.senderName || m?.senderId || '?');
  const stamp = new Date(Number(m?.ts) || 0);
  const when = Number(m?.ts)
    ? `${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')} ${String(stamp.getHours()).padStart(2, '0')}:${String(stamp.getMinutes()).padStart(2, '0')}`
    : '时间未知';
  const id = readableId(m);
  const text = String(m?.text || '').replace(/\s+/g, ' ').trim();
  return { who, when, id, text, raw: `[${when}] ${id ? `${id} ` : ''}${who}：${text}` };
}

function scoreLine(line) {
  const t = line.text;
  if (!t) return -Infinity;
  let score = Math.min(16, t.length / 20);
  if (HIGH_VALUE.test(t)) score += 8;
  if (/[?？]/.test(t)) score += 3;
  if (NOISE_ONLY.test(t)) score -= 20;
  return score;
}

/**
 * Build a compact, reversible-by-pointer view of older history.
 * Recent messages remain verbatim; selected older lines remain verbatim with ids.
 * @returns {{text:string, compressed:boolean, rawChars:number, outputChars:number, pointers:number}}
 */
export function compressHistory(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const mode = String(opts.mode || 'normal');
  const raw = typeof opts.rawText === 'string' ? opts.rawText : '';
  const rawChars = raw.length;
  const protectedTail = Math.max(4, Math.min(list.length, Number(opts.keepRecent) || 12));
  const minMessages = Math.max(1, Number(opts.minMessages) || 24);
  if (mode === 'off' || list.length < minMessages + protectedTail) {
    return { text: raw, compressed: false, rawChars, outputChars: rawChars, pointers: 0 };
  }

  const keepRecent = Math.max(4, Math.min(list.length, Number(opts.keepRecent) || 12));
  const olderList = list.slice(0, -keepRecent);
  const older = olderList.map(lineOf);
  const recent = list.slice(-keepRecent).map(lineOf);
  const budget = Math.max(240, Number(opts.maxSummaryChars) || 1200);
  const selectCount = mode === 'aggressive' ? 10 : 18;

  // Keep high-information lines verbatim so polarity, speaker, and exact facts survive compression.
  const scored = older
    .map((line, index) => ({ ...line, index, score: scoreLine(line) }))
    .filter((line) => Number.isFinite(line.score));

  // ── SUMMARY-FREEZE：上一轮选中的 id 优先原样保留 ────────────────────────
  // 键用 chatKey（调用方从 prompt.js 传入）；没有 chatKey 时退化为旧的纯打分行为。
  const chatKey = String(opts.chatKey || '');
  const prevIds = chatKey ? (FROZEN.get(chatKey) || []) : [];
  const byId = new Map();
  olderList.forEach((m, index) => {
    const k = idKeyOf(m);
    if (k && !byId.has(k)) byId.set(k, index);
  });
  const keptIdx = [];
  if (prevIds.length) {
    for (const k of prevIds) {
      const at = byId.get(k);
      // id 还在 older 里才保留；掉出窗口的让它自然消失（它本来就已经不在她眼前了）
      if (at !== undefined && Number.isFinite(scored[at]?.score)) keptIdx.push(at);
    }
  }
  const keptSet = new Set(keptIdx);
  let ranked;
  if (keptIdx.length) {
    // 保留段按**原始时间顺序**排（不是按上一轮的选中顺序），保证它是正文的严格前缀；
    // 空位用本轮打分最高的新句补在尾部 —— 追加发生在末尾，不会推移前面的内容。
    const rest = scored
      .filter((line) => !keptSet.has(line.index))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, Math.max(0, selectCount - keptIdx.length));
    ranked = [...keptIdx.map((index) => scored[index]), ...rest].sort((a, b) => a.index - b.index);
  } else {
    ranked = scored
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, selectCount)
      .sort((a, b) => a.index - b.index);
  }
  if (chatKey) {
    // 记下这一轮选中的是谁，下一轮优先保留。窗口整体跳转时 id 自然失效，不会越攒越多。
    FROZEN.set(chatKey, ranked.map((line) => idKeyOf(olderList[line.index])).filter(Boolean));
    if (FROZEN.size > 400) {
      // 防无限增长：只留最近用过的会话
      const drop = FROZEN.size - 400;
      let n = 0;
      for (const k of FROZEN.keys()) { FROZEN.delete(k); if (++n >= drop) break; }
    }
  }

  const compactLines = ranked.map((line) => line.raw);
  let history = compactLines.join('\n');
  if (history.length > budget) {
    const out = [];
    let used = 0;
    for (const line of [...compactLines].reverse()) {
      if (used + line.length + 1 > budget) continue;
      out.unshift(line);
      used += line.length + 1;
    }
    history = out.join('\n');
  }

  const recentText = typeof opts.formatRecent === 'function'
    ? opts.formatRecent(list.slice(-keepRecent))
    : recent.map((line) => line.raw).join('\n');
  const parts = [];
  if (history) parts.push(`【较早历史·保留原句，可按日期和消息编号回查】\n${history}`);
  if (recentText) parts.push(`【最近对话·原文】\n${recentText}`);
  const text = parts.join('\n\n');
  const pointers = ranked.reduce((n, line) => n + (line.id ? 1 : 0), 0);
  const compressed = !!text && text.length < rawChars;
  return {
    text: compressed ? text : raw,
    compressed,
    rawChars,
    outputChars: compressed ? text.length : rawChars,
    pointers: compressed ? pointers : 0
  };
}

/** Extract exact message ids retained by this view for offline audits. */
export function extractHistoryPointers(text) {
  return [...String(text || '').matchAll(/(?:^|\s)(#\d+|L\d+)\s/gm)].map((m) => m[1]);
}

/** Tiny deterministic estimate for offline comparison; not a tokenizer replacement. */
export function estimateHistoryTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const other = s.length - cjk;
  return Math.ceil(cjk * 0.72 + other * 0.28);
}
