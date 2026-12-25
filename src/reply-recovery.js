// Validation around the model judge: it may select source text, not invent a reply.
export function comparableReply(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function isQuietProtocolText(text) {
  const t = String(text || '').normalize('NFKC').trim();
  // 原有：finish/skip/不回复/安静结束
  if (/^(?:finish|skip|\(?不回复\)?|\(?安静结束\)?)\s*[。.!！]?$/i.test(t)) return true;
  // TOOL-LEAK（2026-10-12）：模型把工具名/系统术语当正文输出 → salvage 放行 → 群里发"发送记录"
  // 实锤：10-11 19:44 桐子、10-12 09:32 桐子×2 + 椿花×1，全是"发送记录"四字
  // 规则：纯工具调用名/系统术语（不带任何口语内容）= 协议文本，不是人话
  if (/^(?:发送记录|发送消息|调用工具|工具调用|send_message|send_sticker|send_image|send_poke|发送表情|发送图片|拍一拍|安静结束|skip|finish)\s*[。.!！]?$/i.test(t)) return true;
  return false;
}

// A quoted alternative can sound like a finished reply when read in isolation.
// Reject the entire editing draft, even if the judge selects its nicest line.
// 2026-10-11 扩：我回她/我回他/分钟没说话 = 元规划实锤（08:34 桐子把规划当消息发出去的家族）
export function isReplyPlanningText(text) {
  return /(?:^|\n)\s*(?:或者|或是|选一个最自然的[。！!]?|回一句[^\n]*|用数组[^\n]*(?:发|回复)[：:]?)\s*(?:\n|$)|(?:->|→)\s*(?:太长|太短|有点|还行|不错|不行|更好)|(?:备选回复|候选回复|结合角色性格|最终回复[：:])|(?:^|\n)[^\n]{0,40}(?:我回[她他一句]|要回应|\d+ ?分钟没说话)[^\n]*(?:\n|$)/u.test(String(text || ''));
}

/**
 * DEGENERATE-GUARD（2026-10-29）：模型坏掉时会把整段输出退化成同一个符号。
 * 实锤：S3 睡眠回来后 CUDA 上下文失效，9B 对任何输入只吐 560 个 '?'，
 * 抢救链路把它当"成品消息"发进群里（group:1051103978 / group:873450564 各 2 条）。
 *
 * 判据刻意收得极窄 —— 她的语气词、浪语、笑声、省略号都是刻意输出，绝不能误杀：
 *   ① 整条**只有标点**且 ≥ 12 个：'????????????' '……………………'。
 *      人不会打 12 个标点；'？' '……' '？？？' '！！！！！！' 这些短气泡全部放行。
 *      （用原始字符数，不做 NFKC —— NFKC 会把 '……' 拆成 6 个点，误伤她的省略号）
 *   ② 整条是同一个 ASCII 字符重复 ≥ 20 次：'GGGGGGGG…'（模型坏掉的另一种形态）。
 *      20 这个长度避开 '23333333' 'hhhhhh' 这类真人笑声。
 *   ③ emoji / 颜文字连发（'😱😱😱😱'）不算 —— 群友真这么发，不拦。
 */
export function isDegenerateOutput(text) {
  const visible = String(text ?? '').replace(/\s+/g, '');
  if (!visible) return false;   // 空串由上游处理，这里不管
  const chars = Array.from(visible);
  if (chars.length >= 12 && !visible.replace(/\p{P}/gu, '')) return true;
  if (/^([\x21-\x7e])\1{19,}$/.test(visible)) return true;
  return false;
}

export function rememberReplyDraft(drafts, text) {
  const t = String(text || '').trim();
  if (!t || isQuietProtocolText(t) || isReplyPlanningText(t) || isDegenerateOutput(t)) return;
  // Never send a chopped draft: oversized outputs are left to the normal tool path.
  if (t.length > 2400) return;
  const key = comparableReply(t) || t;
  if (!drafts.some(d => (comparableReply(d) || d) === key)) drafts.push(t);
  while (drafts.length > 4 || drafts.join('\n\n').length > 4800) drafts.shift();
}

export function draftReplyLines(text) {
  if (isReplyPlanningText(text)) return [];
  return String(text || '').split(/\n+/).map(line => line.trim()
    .replace(/^\[引用[^\]]*\]\s*/, '')
    .replace(/^(?:回复\s*)?#-?\d{4,}\s*/, '')
    .replace(/^我[：:]\s*/, '').trim())
    .filter(line => line && line.length <= 1200 && !isQuietProtocolText(line) && !isDegenerateOutput(line));
}

export function selectGroundedReplies(proposed, drafts, sent = []) {
  drafts = drafts.filter(d => !isReplyPlanningText(d));
  const sources = drafts.map(comparableReply);
  const sentKeys = sent.filter(s => s.type === 'text').map(s => comparableReply(s.text));
  const kept = [];
  for (const value of proposed || []) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || text.length > 1200 || isQuietProtocolText(text) || isDegenerateOutput(text)) continue;
    if (/【(?:本次唤醒|过去状态|角色设定|引导说明)】|<\/?(?:think|tool_call)>|#-?\d{4,}/i.test(text)) continue;
    if (/(?:算式是|原因是|分别是|如下|接下来|[:：])[\s…。.]*$/.test(text)) continue;
    // 思考/计划腔：裁判或模型误选分析行时在这里拦一刀
    // 2026-10-11 扩：我回[她他]/要回应/分钟没说话（元规划家族，08:34 泄漏同款）
    if (/(?:根据|按照)(?:角色卡|人设|设定|规则|铁律|提示)|(?:我应该|我得|打算|准备先|这轮(?:该|要)|该不该(?:回|接|损)|得回一下|得回应|他这句|她这句)|(?:我|先)回[她他一句]|要回应|\d+ ?分钟没说话/.test(text)) continue;
    const key = comparableReply(text);
    // A one-character punctuation reply is valid only if it was itself a draft.
    if (!key ? !drafts.some(d => d.trim() === text) : !sources.some(s => s.includes(key))) continue;
    // Also reject a whole reply that embeds an earlier delivered phrase, instead
    // of resending that phrase plus a new suffix. The judge is asked to split it.
    if (sentKeys.some(k => k && key && (k === key || k.includes(key) || (k.length >= 4 && key.includes(k))))) continue;
    if (sent.some(s => s.type === 'text' && String(s.text).trim() === text)) continue;
    if (kept.some(k => (comparableReply(k) || k) === (key || text))) continue;
    kept.push(text);
  }
  return kept;
}

// Fit the remaining bubble budget without throwing away the end of a reply.
export function fitReplyBubbles(messages, slots) {
  const limit = Math.max(0, Math.floor(Number(slots) || 0));
  if (!limit) return [];
  if (messages.length <= limit) return messages;
  const result = [];
  for (let i = 0; i < messages.length;) {
    const size = Math.ceil((messages.length - i) / (limit - result.length));
    result.push(messages.slice(i, i + size).join('\n'));
    i += size;
  }
  return result;
}
