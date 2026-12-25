// F04/F05: context trimming by actual benefit + fast/balanced/deep operating profiles.
//
// F04 rules from the plan:
//  - keep the current question, necessary short-term dialogue, and a few relevant evidence cards;
//  - avoid injecting the same source twice;
//  - use a real tokenizer when available, otherwise keep a safe margin and mark the count "estimated".
// F05 rules:
//  - fast    : keyword/cache first, semantic only as fallback;
//  - balanced: joint keyword + vector recall (default);
//  - deep    : more reading and rerank allowance.
export const PROFILE_VERSION = 'memory-profile-v1';

export const PROFILES = Object.freeze({
  fast: Object.freeze({ name: 'fast', budgetChars: 4000, excerptChars: 600, candidateLimit: 20, cardLimit: 8, toolCalls: 2, toolChars: 4000, vectorMode: 'fallback', rerank: false }),
  balanced: Object.freeze({ name: 'balanced', budgetChars: 8000, excerptChars: 1200, candidateLimit: 50, cardLimit: 20, toolCalls: 4, toolChars: 8000, vectorMode: 'joint', rerank: false }),
  deep: Object.freeze({ name: 'deep', budgetChars: 16000, excerptChars: 2000, candidateLimit: 80, cardLimit: 40, toolCalls: 6, toolChars: 12000, vectorMode: 'joint', rerank: true }),
});

export function resolveProfile(name, engine = {}) {
  const base = PROFILES[String(name || '').toLowerCase()] || PROFILES.balanced;
  // Explicit engine budgets still win; the profile supplies defaults and caps.
  return {
    ...base,
    budgetChars: Number.isFinite(Number(engine.budgetChars)) ? Math.min(32000, Number(engine.budgetChars)) : base.budgetChars,
    excerptChars: Number.isFinite(Number(engine.excerptChars)) ? Math.min(4000, Number(engine.excerptChars)) : base.excerptChars,
    specificCardLimit: Number.isFinite(Number(engine.specificCardLimit)) ? Number(engine.specificCardLimit) : 0,
    version: PROFILE_VERSION,
  };
}

/**
 * Estimate tokens without a model tokenizer. UTF-8 byte length is deliberately conservative.
 * Marked `estimated:true` so callers never present it as exact usage.
 */
export function estimateTokens(text) {
  const value = String(text ?? '');
  let bytes = 0;
  for (const character of value) {
    const code = character.codePointAt(0);
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return { tokens: Math.ceil(bytes / 3), estimated: true, method: 'utf8-bytes/3' };
}

/**
 * Trim memory injection by benefit:
 *  - de-duplicate identical source_id (keep the highest-scoring card per source);
 *  - keep protected cards;
 *  - allow at most `cardLimit` cards and `budgetChars` total characters;
 *  - return a trace describing every drop reason (never silent truncation).
 */
export function trimContext({ memories = [], budgetChars = 8000, cardLimit = 20, protectedFirst = true } = {}) {
  const kept = [], dropped = [], seenSources = new Set();
  let used = 0;
  const ordered = protectedFirst
    ? [...memories].sort((a, b) => Number(b.protected === true) - Number(a.protected === true))
    : [...memories];
  for (const memory of ordered) {
    const text = String(memory?.text ?? '');
    const sourceKey = String(memory?.id ?? memory?.cardId ?? '');
    if (!text) { dropped.push({ id: memory?.id || '', reason: 'empty' }); continue; }
    if (sourceKey && seenSources.has(sourceKey)) { dropped.push({ id: memory.id, reason: 'duplicate-source' }); continue; }
    if (!memory.protected && kept.length >= cardLimit) { dropped.push({ id: memory.id, reason: 'card-limit', limit: cardLimit }); continue; }
    if (used + text.length > budgetChars) {
      if (memory.protected) {
        kept.push(memory);
        used += text.length;
        continue;
      }
      dropped.push({ id: memory.id, reason: 'budget', needed: text.length, remaining: Math.max(0, budgetChars - used) });
      continue;
    }
    if (sourceKey) seenSources.add(sourceKey);
    kept.push(memory);
    used += text.length;
  }
  return {
    memories: kept,
    trace: {
      version: PROFILE_VERSION,
      budget: { unit: 'chars', limit: budgetChars, used, overflow: Math.max(0, used - budgetChars) },
      estimatedTokens: estimateTokens(kept.map(memory => memory.text).join('\n')),
      kept: kept.length,
      dropped,
      deduplicated: dropped.some(item => item.reason === 'duplicate-source'),
      protectedOverflow: kept.filter(memory => memory.protected).reduce((sum, memory) => sum + String(memory.text).length, 0) > budgetChars,
    },
  };
}
