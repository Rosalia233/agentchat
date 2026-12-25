// F06: local-inference cooperation helpers.
//
// The plan does not promise that shorter prompts or embeddings speed up local models;
// it requires measuring first. This module only provides the switches and gates:
//  - embeddings can be deferred while a chat turn is in flight (avoid VRAM contention);
//  - memory prompt can be rendered compactly when configured;
//  - stable prefix caching is reported as available only when the backend opts in.
export const RUNTIME_VERSION = 'memory-runtime-v1';

export class MemoryEmbeddingGate {
  #limit;
  #active = 0;
  #queue = [];
  #chatBusy;
  #deferred = 0;
  #completed = 0;

  constructor({ limit = 1, isChatBusy = () => false, maxQueue = 8 } = {}) {
    this.#limit = Math.max(1, Math.min(4, Number(limit) || 1));
    this.#chatBusy = typeof isChatBusy === 'function' ? isChatBusy : () => false;
    this.maxQueue = Math.max(1, Math.min(64, Number(maxQueue) || 8));
  }

  get deferred() { return this.#deferred; }
  get completed() { return this.#completed; }
  status() { return { version: RUNTIME_VERSION, limit: this.#limit, active: this.#active, queued: this.#queue.length, deferred: this.#deferred, completed: this.#completed }; }

  async run(task) {
    if (typeof task !== 'function') throw new Error('task required');
    // Never compete with the main chat model: defer one turn when it is busy.
    if (this.#chatBusy()) { this.#deferred += 1; return { deferred: true }; }
    if (this.#active >= this.#limit) {
      if (this.#queue.length >= this.maxQueue) return { deferred: true, reason: 'queue-full' };
      await new Promise(resolve => this.#queue.push(resolve));
    }
    this.#active += 1;
    try {
      const value = await task();
      this.#completed += 1;
      return { deferred: false, value };
    } finally {
      this.#active -= 1;
      const next = this.#queue.shift();
      if (next) next();
    }
  }
}

/**
 * Render the memory block. Compact mode keeps the first line of each memory and drops
 * repeated separators; it is a display choice only, evidence stays available via tools.
 */
export function renderMemoryPrompt(memories, { compact = false, maxChars = 16000, maxItems = 60 } = {}) {
  const list = (memories || []).slice(0, Math.max(1, Math.min(200, Number(maxItems) || 60)));
  let used = 0;
  const lines = [];
  for (const memory of list) {
    const raw = String(memory?.text ?? '');
    if (!raw) continue;
    const text = compact ? raw.split('\n')[0].slice(0, 200) : raw;
    if (used + text.length > maxChars) continue;
    used += text.length;
    lines.push(compact ? `- ${text}` : text);
  }
  return { text: lines.join('\n'), used, compact: compact === true, count: lines.length, version: RUNTIME_VERSION };
}

/**
 * Report whether stable prefix / KV caching can be enabled for this backend.
 * The server must explicitly opt in; memory-bearing prompts are never treated as shared.
 */
export function kvCachePolicy({ backendSupports = false, containsPersonalMemory = true, env = process.env } = {}) {
  const enabled = backendSupports === true && env.QQA_MEMORY_KV_CACHE === '1' && containsPersonalMemory !== true;
  return {
    version: RUNTIME_VERSION,
    enabled,
    reason: enabled ? 'explicit backend opt-in with non-personal prefix' : containsPersonalMemory ? 'personal memory prompts must not use shared KV cache' : 'backend does not support stable prefix caching',
  };
}
