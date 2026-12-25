// C03: pluggable vector channel for the memory network.
//
// Design rules from the plan:
//  - vectors are built per source chunk, inside the permitted partition only;
//  - encoder identity/version/dimensions/normalisation/chunk-version are stored;
//  - changing encoder never mixes old and new vectors (all become stale);
//  - embedding failure never blocks keyword search or chat.
//
// The bundled `LocalHashEncoder` is a deterministic lexical-hash encoder. It is a
// plumbing baseline for offline tests, NOT a semantic model. A deployment can supply
// `createHttpEncoder()` pointing at an embedding endpoint (local model preferred).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const VECTOR_SCHEMA = 1;
export const VECTOR_CHUNK_VERSION = 'sentence-v1';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function l2Normalize(vector) {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const length = Math.sqrt(sum);
  return length > 0 ? vector.map(value => value / length) : vector;
}

function tokenizeForHash(text) {
  const tokens = [];
  for (const match of String(text || '').toLowerCase().matchAll(/[a-z0-9_]+|[\p{Script=Han}]+/gu)) {
    const word = match[0];
    if (!/\p{Script=Han}/u.test(word)) { tokens.push(word); continue; }
    for (let n = 1; n <= 3; n += 1) for (let i = 0; i + n <= word.length; i += 1) tokens.push(word.slice(i, i + n));
  }
  return tokens;
}

/** Deterministic local encoder: hashed n-gram counts, L2-normalised. Not semantic. */
export function createLocalHashEncoder({ dimensions = 256 } = {}) {
  return Object.freeze({
    id: 'local-hash-ngram',
    version: 'v1',
    dimensions,
    normalization: 'l2',
    chunkVersion: VECTOR_CHUNK_VERSION,
    kind: 'lexical-hash',
    async embed(texts) {
      return texts.map(text => {
        const vector = new Array(dimensions).fill(0);
        for (const token of tokenizeForHash(text)) {
          const slot = parseInt(hash(token).slice(0, 8), 16) % dimensions;
          vector[slot] += 1;
        }
        return l2Normalize(vector);
      });
    },
  });
}

/** HTTP embedding adapter. Only the supplied texts (already permission-filtered) are sent. */
export function createHttpEncoder({ url, model = 'local-embedding', dimensions = 768, apiKey = '', timeoutMs = 15000 } = {}) {
  if (!url) throw new Error('embedding endpoint required');
  return Object.freeze({
    id: `http:${model}`,
    version: 'v1',
    dimensions,
    normalization: 'l2',
    chunkVersion: VECTOR_CHUNK_VERSION,
    kind: 'http-embedding',
    async embed(texts) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, input: texts }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`embedding endpoint ${response.status}`);
      const data = await response.json();
      const vectors = Array.isArray(data?.data) ? data.data.map(item => item.embedding) : Array.isArray(data?.embeddings) ? data.embeddings : null;
      if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new Error('embedding response shape mismatch');
      return vectors.map(vector => {
        if (!Array.isArray(vector) || vector.length !== dimensions) throw new Error('embedding dimension mismatch');
        return l2Normalize(vector.map(Number));
      });
    },
  });
}

export function encoderFingerprint(encoder) {
  if (!encoder || !encoder.id || !encoder.version || !encoder.dimensions) throw new Error('Invalid memory encoder');
  return hash([encoder.id, encoder.version, encoder.dimensions, encoder.normalization || 'l2', encoder.chunkVersion || VECTOR_CHUNK_VERSION].join('|'));
}

export class VectorMemoryIndex {
  #file;
  #encoder;
  #fingerprint;
  #records = new Map();
  #status;
  // F02: rebuild must be throttleable and pausable so it never starves the local model.
  #paused = false;
  #batchSize;
  #batchDelayMs;
  #rebuildStats = { batches: 0, embedded: 0, skipped: 0, lastBatchAt: null };

  constructor({ root, encoder, batchSize = 32, batchDelayMs = 25 }) {
    this.#file = path.join(path.resolve(root), 'memory-vectors.json');
    this.#encoder = encoder || null;
    this.#fingerprint = encoder ? encoderFingerprint(encoder) : null;
    this.#batchSize = Math.max(1, Math.min(512, Number(batchSize) || 32));
    this.#batchDelayMs = Math.max(0, Math.min(5000, Number(batchDelayMs) || 25));
    this.#status = { ready: false, encoder: encoder ? { id: encoder.id, version: encoder.version, dimensions: encoder.dimensions, normalization: encoder.normalization, chunkVersion: encoder.chunkVersion, kind: encoder.kind || 'unknown' } : null, total: 0, stale: 0, lastError: null, lastSyncAt: null, paused: false, pending: 0 };
    this.#load();
  }

  /** F02: pause/resume a long rebuild without losing already-embedded chunks. */
  setPaused(value) {
    this.#paused = value === true;
    this.#status.paused = this.#paused;
    return this.status();
  }

  get paused() { return this.#paused; }

  #load() {
    if (!this.#encoder) return;
    try {
      const value = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
      if (value?.schema !== VECTOR_SCHEMA) return;
      if (value.encoder_fingerprint !== this.#fingerprint) {
        // Encoder changed: old vectors are unusable and must be rebuilt from the same sources.
        this.#status.stale = Object.keys(value.records || {}).length;
        return;
      }
      for (const [key, record] of Object.entries(value.records || {})) {
        if (!record || !Array.isArray(record.vector) || record.vector.length !== this.#encoder.dimensions) continue;
        this.#records.set(key, record);
      }
      this.#status.total = this.#records.size;
      this.#status.ready = this.#records.size > 0;
    } catch (error) {
      if (error.code !== 'ENOENT') this.#status.lastError = String(error.message || error);
    }
  }

  #save() {
    const value = { schema: VECTOR_SCHEMA, encoder_fingerprint: this.#fingerprint, encoder: this.#status.encoder, records: Object.fromEntries(this.#records) };
    const temp = `${this.#file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    try {
      fs.writeFileSync(temp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.#file);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  get encoder() { return this.#encoder; }
  get ready() { return this.#status.ready; }
  get fingerprint() { return this.#fingerprint; }
  status() { return { ...this.#status, records: this.#records.size, fingerprint: this.#fingerprint, rebuild: { ...this.#rebuildStats, batchSize: this.#batchSize, batchDelayMs: this.#batchDelayMs } }; }

  /** Reconcile against permission-filtered chunk documents. Unchanged chunks are not re-embedded. */
  async reconcile(documents) {
    if (!this.#encoder) return this.status();
    const wanted = new Map();
    for (const doc of documents || []) {
      if (!doc?.key || !doc?.text) continue;
      wanted.set(doc.key, doc);
    }
    // Remove records for sources/chunks that no longer exist or changed text/revision.
    for (const [key, record] of this.#records) {
      const doc = wanted.get(key);
      if (!doc || doc.textHash !== record.textHash || doc.sourceRevision !== record.sourceRevision) this.#records.delete(key);
    }
    const missing = [...wanted.values()].filter(doc => !this.#records.has(doc.key));
    this.#status.pending = missing.length;
    if (missing.length && this.#paused) {
      // F02: paused rebuild keeps existing vectors usable and reports the backlog.
      this.#status.total = this.#records.size;
      this.#status.ready = this.#records.size > 0;
      return this.status();
    }
    if (missing.length) {
      // F02: embed in bounded batches with a yield between them, so a large rebuild
      // never monopolises the GPU/CPU that the chat model needs.
      for (let start = 0; start < missing.length; start += this.#batchSize) {
        if (this.#paused) break;
        const batch = missing.slice(start, start + this.#batchSize);
        try {
          const vectors = await this.#encoder.embed(batch.map(doc => doc.text));
          batch.forEach((doc, index) => {
            const vector = vectors[index];
            if (!Array.isArray(vector) || vector.length !== this.#encoder.dimensions) throw new Error('encoder returned invalid vector');
            this.#records.set(doc.key, { vector, textHash: doc.textHash, sourceRevision: doc.sourceRevision, cardId: doc.cardId, sourceId: doc.sourceId, chunkId: doc.chunkId, chunkIndex: doc.chunkIndex });
          });
          this.#rebuildStats.batches += 1;
          this.#rebuildStats.embedded += batch.length;
          this.#rebuildStats.lastBatchAt = Date.now();
          this.#status.lastError = null;
        } catch (error) {
          this.#status.lastError = String(error?.message || error);
          this.#status.pending = Math.max(0, missing.length - (start + batch.length));
          this.#status.total = this.#records.size;
          this.#status.ready = this.#records.size > 0;
          this.#save();
          return this.status();
        }
        this.#status.pending = Math.max(0, missing.length - (start + batch.length));
        if (this.#batchDelayMs > 0 && start + this.#batchSize < missing.length) {
          await new Promise(resolve => setTimeout(resolve, this.#batchDelayMs));
        }
      }
    }
    this.#status.total = this.#records.size;
    this.#status.ready = this.#records.size > 0;
    this.#status.lastSyncAt = Date.now();
    this.#status.stale = 0;
    this.#status.pending = this.#paused ? this.#status.pending : 0;
    this.#save();
    return this.status();
  }

  async embedQuery(text) {
    if (!this.#encoder || !this.#status.ready) return null;
    try {
      const [vector] = await this.#encoder.embed([String(text || '')]);
      return Array.isArray(vector) ? vector : null;
    } catch (error) {
      this.#status.lastError = String(error?.message || error);
      return null;
    }
  }

  /** Cosine similarity is valid only against vectors from the same encoder fingerprint. */
  scores(queryVector) {
    const results = new Map();
    if (!queryVector || !this.#status.ready) return results;
    for (const [key, record] of this.#records) {
      if (!Array.isArray(record.vector) || record.vector.length !== queryVector.length) continue;
      let dot = 0;
      for (let i = 0; i < queryVector.length; i += 1) dot += queryVector[i] * record.vector[i];
      const score = dot; // both sides are L2-normalised
      const previous = results.get(record.cardId);
      if (!previous || score > previous.score) results.set(record.cardId, { score, chunkId: record.chunkId, chunkIndex: record.chunkIndex, key });
    }
    return results;
  }

  /** Remove vectors for a source immediately after revoke/delete. */
  forgetSource(sourceId) {
    let removed = 0;
    for (const [key, record] of this.#records) {
      if (String(record.sourceId) === String(sourceId)) { this.#records.delete(key); removed += 1; }
    }
    if (removed) { this.#status.total = this.#records.size; this.#status.ready = this.#records.size > 0; this.#save(); }
    return removed;
  }
}
