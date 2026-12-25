// C01: replaceable retrieval pipeline.
//
// The plan asks to separate candidate generation, permission constraint, merge, rerank,
// original read and context assembly, and to record per-stage timing and match reasons.
// This module is the stable seam; the existing recall() remains the default adapter so
// behaviour does not change until a caller opts into the pipeline.
export const PIPELINE_VERSION = 'memory-retrieval-v1';

const nowMs = () => Number(performance.now().toFixed(2));

function defaultStageFactory() {
  return {
    // Permission filtering happens before any candidate search (C06).
    permission: ({ store, ctx }) => {
      const visible = typeof store.visibleFor === 'function' ? store.visibleFor(ctx) : null;
      return { visibleCount: visible?.length ?? null };
    },
    keyword: ({ store, query, ctx, options }) => store.search(query, ctx, { ...options, limit: options.candidateLimit || 20, includeCold: true }),
    vector: async ({ store, query, ctx }) => {
      if (!store || typeof store.vectorScores !== 'function') return { enabled: false, scores: new Map() };
      return store.vectorScores(query, ctx);
    },
    merge: ({ keyword, vector, limit }) => {
      const cards = new Map();
      for (const card of keyword?.cards || []) cards.set(card.id, { card, reason: 'keyword' });
      for (const [cardId, hit] of vector?.scores || []) {
        if (!cards.has(cardId)) cards.set(cardId, { card: null, reason: 'vector-only', score: hit.score });
      }
      return [...cards.values()].slice(0, Math.max(1, limit));
    },
    rerank: ({ merged }) => merged,
    assemble: ({ reranked, keyword }) => ({
      cards: reranked.map(item => item.card).filter(Boolean),
      vectorOnlyCandidates: reranked.filter(item => !item.card).length,
      keywordMatches: keyword?.cards?.length || 0,
    }),
  };
}

export class MemoryRetrievalPipeline {
  #stages;
  constructor(stages = {}) { this.#stages = { ...defaultStageFactory(), ...stages }; }

  /**
   * A/B wrapper: run both the pipeline and a baseline recall over the same store/query,
   * returning only comparison metadata (ids, counts, timings). Never changes behavior.
   */
  async compare(store, query, ctx, { baseline, options = {} } = {}) {
    const pipelineStarted = nowMs();
    const pipeline = await this.run(store, query, ctx, options);
    const pipelineMs = Number((nowMs() - pipelineStarted).toFixed(2));
    if (typeof baseline !== 'function') return { pipeline, pipelineMs, baseline: null };
    const baselineStarted = nowMs();
    const base = await baseline();
    const baselineMs = Number((nowMs() - baselineStarted).toFixed(2));
    const pipelineIds = new Set((pipeline.cards || []).map(card => card.detail_ref?.source_id || card.id));
    const baselineIds = new Set((base?.memories || base?.cards || []).map(item => item.id));
    return {
      pipeline, pipelineMs, baseline: base, baselineMs,
      comparison: {
        version: PIPELINE_VERSION,
        pipelineCount: pipelineIds.size,
        baselineCount: baselineIds.size,
        overlap: [...pipelineIds].filter(id => baselineIds.has(id)).length,
        pipelineOnly: [...pipelineIds].filter(id => !baselineIds.has(id)).length,
        baselineOnly: [...baselineIds].filter(id => !pipelineIds.has(id)).length,
        deltaMs: Number((pipelineMs - baselineMs).toFixed(2)),
      },
    };
  }
  /**
   * Run the pipeline. Each stage is timed separately; failures in optional stages
   * (vector) degrade to keyword-only rather than failing the turn.
   */
  async run(store, query, ctx, options = {}) {
    const trace = { version: PIPELINE_VERSION, stages: [], degraded: [], options: { limit: options.limit || 20 } };
    const time = async (name, fn, { optional = false } = {}) => {
      const started = nowMs();
      try {
        const value = await fn();
        trace.stages.push({ name, ms: Number((nowMs() - started).toFixed(2)), ok: true });
        return value;
      } catch (error) {
        trace.stages.push({ name, ms: Number((nowMs() - started).toFixed(2)), ok: false, error: String(error?.message || error).slice(0, 200) });
        if (optional) { trace.degraded.push(name); return null; }
        throw error;
      }
    };
    const permission = await time('permission', () => this.#stages.permission({ store, ctx, query, options }));
    const keyword = await time('keyword', () => this.#stages.keyword({ store, ctx, query, options }));
    // Record the vector stage even when explicitly disabled so the trace shape is stable.
    const vector = options.vectorEnabled === false
      ? (trace.stages.push({ name: 'vector', ms: 0, ok: true, skipped: true }), null)
      : await time('vector', () => this.#stages.vector({ store, ctx, query, options }), { optional: true });
    const merged = await time('merge', () => this.#stages.merge({ keyword, vector, limit: options.candidateLimit || 20, query }));
    const reranked = await time('rerank', () => this.#stages.rerank({ merged, query, options }));
    const assembled = await time('assemble', () => this.#stages.assemble({ reranked, keyword, query, options }));
    return { ...assembled, permission, trace };
  }
}
