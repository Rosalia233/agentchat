// Conservative UTF-8 byte estimate, NOT measured tokenizer usage. Includes framing
// allowance; check actual server context size before setting the deployment limit.
export const estimatedTokens = value => {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  let images = 0;
  const text = JSON.stringify(value, (_key, part) => {
    if (part && typeof part === 'object' && (part.type === 'image_url' || part.type === 'image')) {
      images++;
      return { type: part.type, image: '[image]' };
    }
    return part;
  });
  return Buffer.byteLength(text, 'utf8') + images * 4096;
};
export function contextLimits(bot) {
  const requested = Number(bot.contextWindowTokens ?? process.env.QQA_CONTEXT_WINDOW_TOKENS ?? 32768);
  const window = Number.isSafeInteger(requested) && requested >= 1024 ? requested : 32768;
  const output = Number.isFinite(Number(bot.maxTokens)) && Number(bot.maxTokens) > 0 ? Math.ceil(Number(bot.maxTokens)) : 2048;
  return { window, output, input: window - output - 512, method: 'conservative-utf8-bytes-plus-framing; estimated-not-tokenized' };
}
export function checkRequestBudget(bot, messages, tools) {
  const limits = contextLimits(bot);
  const used = estimatedTokens(messages) + (tools?.length ? estimatedTokens(tools) : 0) + 256;
  if (used > limits.input) throw new Error('上下文超过配置预算：本次需要约 ' + used + ' tokens，但窗口 ' + limits.window + ' 只留了 ' + limits.input + ' 给输入（最大回复预留 ' + limits.output + '）。请把「模型上下文窗口」调大（右键 Bot 头像 →「⚙ 编辑 Bot 设置」），或缩短输入/减少启用技能。');
  return { ...limits, estimatedInputTokens: used };
}
export function fitMemoryContext(bot, systemParts, memories, history, text) {
  const limits = contextLimits(bot);
  const source = systemParts[3] || '';
  const first = memories[0]?.text;
  const at = first ? source.indexOf(first) : -1;
  const header = at >= 0 ? source.slice(0, at) : source;
  const fixedParts = systemParts.slice();
  fixedParts[3] = header;
  const fixed = [{ role: 'system', content: fixedParts.filter(Boolean).join('\n\n') }, { role: 'user', content: text }];
  // Reserve room for tool definitions before the actual schemas are known.
  const room = limits.input - estimatedTokens(fixed) - 256 - 4096;
  if (room < 0) {
    // 2026-11-22：报错要能指导用户怎么办 —— 带出当前窗口值、已用估算、该去哪改。
    const usedFixed = estimatedTokens(fixed);
    const hint = '当前「模型上下文窗口」按 ' + limits.window + ' tokens 计算，最大回复预留 ' + limits.output +
      '，可用输入约 ' + limits.input + '；人设+当前输入已占约 ' + usedFixed + '（估算按 UTF-8 字节，中文偏保守）。' +
      '解决：打开这个 Bot 的设置（右键它的头像 →「⚙ 编辑 Bot 设置」），把「模型上下文窗口」改成你的模型/中转站真实支持的值（如 20 万填 200000），或缩短人设。';
    throw new Error('上下文预算不足：' + hint);
  }
  const selected = [], seen = new Set();
  let memoryCost = 0;
  const memoryCap = history.length ? Math.floor(room / 2) : room;
  for (const memory of memories) {
    if (seen.has(memory.text)) continue;
    seen.add(memory.text);
    const cost = estimatedTokens(memory.text) + 8;
    if (memoryCost + cost > memoryCap) continue;
    selected.push(memory); memoryCost += cost;
  }
  const kept = history.slice();
  while (kept.length && estimatedTokens(kept) + memoryCost > room) {
    kept.shift();
    // Retain complete user/assistant turns, never an orphaned old assistant answer.
    while (kept.length && kept[0].role !== 'user') kept.shift();
  }
  const memoryPart = at >= 0 ? header + selected.map(memory => memory.text).join('\n') : header;
  return { memoryPart, projectedMemories: at >= 0 ? selected : [], history: kept, trace: { ...limits, memoryCards: selected.length,
    omittedCards: memories.length - selected.length, historyMessages: kept.length,
    omittedHistoryMessages: history.length - kept.length, estimatedMemoryTokens: memoryCost } };
}
// Query only a loopback backend; cache capability metadata, never memory or permissions.
const contextCapabilities = new Map();
export async function resolveContextBot(bot) {
  if (bot.contextWindowTokens || process.env.QQA_CONTEXT_WINDOW_TOKENS || !bot.localProfile) return bot;
  let url;
  try { url = new URL(bot.baseUrl); } catch { return bot; }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) return bot;
  const key = url.origin;
  let cached = contextCapabilities.get(key);
  if (!cached || Date.now() - cached.at > 60000) {
    cached = { at: Date.now(), promise: (async () => {
      try {
        const response = await fetch(`${key}/props`, { signal: AbortSignal.timeout(1000) });
        if (!response.ok) return null;
        const props = await response.json();
        const n = props.default_generation_settings?.n_ctx;
        return Number.isSafeInteger(n) && n >= 1024 ? n : null;
      } catch { return null; }
    })() };
    contextCapabilities.set(key, cached);
  }
  const n = await cached.promise;
  return n ? { ...bot, contextWindowTokens: n } : bot;
}
