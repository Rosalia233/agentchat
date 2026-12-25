// F01/F03: phase timing and versioned memory cache.
//
// F03 rule from the plan: TTL is a supplement, not a substitute for active invalidation.
// The cache key must include tenant, bot/group scope, permission version, query resolution
// context, source/index version and retrieval config. Never cache full answer text.
export const CACHE_VERSION = 'memory-cache-v1';

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

export class MemoryTraceCache {
  #entries = new Map();
  #ttlMs;
  #maxEntries;
  #hits = 0;
  #misses = 0;

  constructor({ ttlMs = 60000, maxEntries = 200 } = {}) {
    this.#ttlMs = Math.max(1000, Number(ttlMs) || 60000);
    this.#maxEntries = Math.max(1, Math.min(5000, Number(maxEntries) || 200));
  }

  key({ tenant, bot, scope, permissionVersion, query, queryResolution = '', sourceVersion, indexVersion, config = {} }) {
    return stable({ v: CACHE_VERSION, tenant, bot, scope, permissionVersion, query, queryResolution, sourceVersion, indexVersion, config });
  }

  get(key) {
    const entry = this.#entries.get(this.key(key));
    if (!entry) { this.#misses += 1; return null; }
    if (entry.expiresAt <= Date.now()) { this.#entries.delete(this.key(key)); this.#misses += 1; return null; }
    this.#hits += 1;
    return entry.value;
  }

  set(key, value) {
    // Only derived evidence metadata is cached; whole answers are explicitly dropped.
    const safe = value && typeof value === 'object' ? { value: value.value ?? null, cards: Array.isArray(value.cards) ? value.cards : undefined } : { value };
    delete safe.answer;
    const id = this.key(key);
    this.#entries.set(id, { value: safe, expiresAt: Date.now() + this.#ttlMs });
    if (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      this.#entries.delete(oldest);
    }
    return safe;
  }

  invalidate({ tenant, bot } = {}) {
    let removed = 0;
    for (const id of [...this.#entries.keys()]) {
      const entry = JSON.parse(id);
      if (tenant && entry.tenant !== tenant) continue;
      if (bot && entry.bot !== bot) continue;
      this.#entries.delete(id);
      removed += 1;
    }
    return removed;
  }

  stats() { return { size: this.#entries.size, hits: this.#hits, misses: this.#misses, version: CACHE_VERSION }; }
}

export function phaseTimer() {
  const started = performance.now();
  const phases = [];
  return {
    begin(name) { const phase = { name: String(name), startedAt: performance.now() }; phases.push(phase); return phase; },
    end(phase) { if (phase && phase.endedAt == null) phase.endedAt = performance.now(); },
    trace() {
      return {
        totalMs: Number((performance.now() - started).toFixed(1)),
        // F01: status is part of the trace so a failed phase cannot look like a slow success.
        phases: phases.map(phase => ({
          name: phase.name,
          ms: phase.endedAt == null ? null : Number((phase.endedAt - phase.startedAt).toFixed(1)),
          status: phase.status || 'ok',
          ...(phase.firstTokenMs != null ? { firstTokenMs: phase.firstTokenMs } : {}),
          ...(phase.error ? { error: phase.error } : {}),
        })),
      };
    },
  };
}
