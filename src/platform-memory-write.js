// D03/D04: controlled memory writes.
//
// Principles from the plan:
//  - propose first, apply only when the user allowed auto-recording AND the rule is low-risk;
//  - every proposal is audited with its source references and a stable idempotency key;
//  - revise requires expected_revision; a conflict returns, it never overwrites blindly;
//  - merge only touches derived memories and keeps evidence links;
//  - model output is never executed as a write command.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const WRITE_SCHEMA = 1;
export const RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

const ALLOWED_TYPES = new Set(['preference', 'event', 'task', 'knowledge', 'identity', 'relationship', 'promise']);
const ALLOWED_PROVENANCE = new Set(['self-report', 'reported', 'tool-observation', 'user-confirmed', 'bot-inference']);

function clampText(value, max = 2000) {
  return String(value ?? '').trim().slice(0, max);
}

function validSourceRefs(refs) {
  if (!Array.isArray(refs) || !refs.length) return null;
  const out = [];
  for (const ref of refs.slice(0, 8)) {
    if (!ref || typeof ref !== 'object') return null;
    const sourceId = clampText(ref.source_id ?? ref.sourceId, 200);
    if (!sourceId) return null;
    out.push({ source_id: sourceId, ...(ref.quote ? { quote: clampText(ref.quote, 500) } : {}), ...(ref.chunk_id ? { chunk_id: clampText(ref.chunk_id, 200) } : {}) });
  }
  return out;
}

/** Low-risk rule set: explicit user statements only, never third-party or bot guesses. */
export function classifyRisk({ type, provenance, text }) {
  const value = clampText(text, 4000);
  if (!ALLOWED_TYPES.has(type)) return 'high';
  if (provenance === 'bot-inference') return 'high';
  if (provenance === 'reported') return 'medium';
  if (type === 'identity' || type === 'relationship') return 'medium';
  if (/(?:密码|口令|密钥|验证码|银行卡|身份证|token|api[_-]?key)/i.test(value)) return 'high';
  if (value.length > 400) return 'medium';
  return provenance === 'user-confirmed' || provenance === 'self-report' ? 'low' : 'medium';
}

export class MemoryWriteController {
  #root;
  #file;
  #state;
  #adapter;

  constructor(root, adapter) {
    this.#root = path.resolve(root);
    this.#file = path.join(this.#root, 'memory-writes.json');
    this.#adapter = adapter;
    this.#state = this.#load();
  }

  #load() {
    try {
      const value = JSON.parse(fs.readFileSync(this.#file, 'utf8'));
      if (!value || value.schema !== WRITE_SCHEMA) throw new Error('Unsupported memory write schema');
      return { schema: WRITE_SCHEMA, proposals: Array.isArray(value.proposals) ? value.proposals : [], applied: Array.isArray(value.applied) ? value.applied : [], idempotency: value.idempotency && typeof value.idempotency === 'object' ? value.idempotency : {} };
    } catch (error) {
      if (error.code === 'ENOENT') return { schema: WRITE_SCHEMA, proposals: [], applied: [], idempotency: {} };
      throw error;
    }
  }

  #save() {
    const temp = `${this.#file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.mkdirSync(this.#root, { recursive: true });
    try {
      fs.writeFileSync(temp, JSON.stringify(this.#state, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.#file);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  list({ status = '', limit = 100 } = {}) {
    const items = [...this.#state.proposals].reverse().filter(item => !status || item.status === status).slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
    return items;
  }

  /**
   * Record a proposal. `mode` is 'observe' unless the Bot's memoryEngine explicitly allows
   * autoCapture. Even in auto mode only low-risk, source-backed statements are applied.
   */
  propose({ type, statement, provenance = 'self-report', scope = 'owner-private', source_refs, reason = '', mode = 'observe', autoCapture = false, idempotencyKey = '' } = {}) {
    const text = clampText(statement);
    if (!text) throw new Error('memory statement required');
    if (!ALLOWED_TYPES.has(type)) throw new Error('unsupported memory type');
    if (!ALLOWED_PROVENANCE.has(provenance)) throw new Error('unsupported provenance');
    const refs = validSourceRefs(source_refs);
    if (!refs) throw new Error('proposal requires at least one source reference');
    const idempotency = clampText(idempotencyKey, 200) || `auto:${hash([type, text, refs.map(r => r.source_id).join(','), scope].join('|')).slice(0, 32)}`;
    if (this.#state.idempotency[idempotency]) return { ...this.#state.idempotency[idempotency], idempotent_replay: true };
    const risk = classifyRisk({ type, provenance, text });
    const proposal = {
      proposal_id: `mp_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`,
      type, statement: text, provenance, scope: clampText(scope, 120) || 'owner-private',
      source_refs: refs, reason: clampText(reason, 500), risk,
      status: mode === 'auto' && autoCapture && risk === 'low' ? 'applied' : 'observed',
      created_at: Date.now(), idempotency_key: idempotency,
      applied_memory_id: '', applied_revision: 0,
    };
    this.#state.proposals.push(proposal);
    this.#state.proposals = this.#state.proposals.slice(-1000);
    if (proposal.status === 'applied') {
      try {
        const applied = this.#adapter.addEntry({
          text: proposal.statement,
          tags: ['模型建议', `类型:${proposal.type}`, `来源:${proposal.provenance}`],
          source: 'model-proposal',
          type: proposal.type,
          provenance: proposal.provenance,
          source_message_ids: proposal.source_refs.map(ref => ref.source_id),
        });
        proposal.applied_memory_id = applied?.id || '';
        proposal.applied_revision = Number(applied?.revision) || 1;
        this.#state.applied.push({ proposal_id: proposal.proposal_id, memory_id: proposal.applied_memory_id, at: Date.now() });
      } catch (error) {
        proposal.status = 'rejected';
        proposal.error = String(error?.message || error);
      }
    }
    this.#state.idempotency[idempotency] = { ...proposal };
    this.#save();
    return proposal;
  }

  /**
   * Revise a memory with optimistic concurrency. expected_revision must match the current
   * revision; a mismatch returns a conflict for the model to re-read instead of overwriting.
   */
  revise({ memoryId, expectedRevision, statement, source_refs, idempotencyKey = '', provenance = 'user-confirmed' } = {}) {
    const id = clampText(memoryId, 200);
    if (!id) throw new Error('memory id required');
    const text = clampText(statement);
    if (!text) throw new Error('revision text required');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('expected_revision must be a positive integer');
    const refs = validSourceRefs(source_refs);
    if (!refs) throw new Error('revision requires source reference');
    const key = clampText(idempotencyKey, 200) || `revise:${id}:${expectedRevision}:${hash(text).slice(0, 24)}`;
    if (this.#state.idempotency[key]) return { ...this.#state.idempotency[key], idempotent_replay: true };
    const current = this.#adapter.getEntry(id);
    if (!current) return { status: 'not_found', memory_id: id, error: 'memory not found' };
    const revision = Number(current.revision) || 1;
    if (revision !== expectedRevision) {
      const conflict = { status: 'conflict', memory_id: id, expected_revision: expectedRevision, actual_revision: revision, error: 'memory changed; re-read before revising' };
      this.#state.idempotency[key] = conflict;
      this.#save();
      return conflict;
    }
    const updated = this.#adapter.updateEntry(id, { text, provenance, source_message_ids: refs.map(ref => ref.source_id) });
    const result = { status: 'applied', memory_id: id, revision: Number(updated?.revision) || revision + 1, statement: text, evidence: refs };
    this.#state.idempotency[key] = result;
    this.#state.proposals.push({ proposal_id: `mp_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`, type: 'revision', statement: text, provenance, scope: 'owner-private', source_refs: refs, reason: 'model revise', risk: 'low', status: 'applied', created_at: Date.now(), idempotency_key: key, applied_memory_id: id, applied_revision: result.revision });
    this.#save();
    return result;
  }

  /**
   * Merge derived memories only. Raw user statements are never rewritten; the merged card
   * points at its evidence. If any input is a raw user record the merge is rejected.
   */
  merge({ memoryIds, statement, source_refs, idempotencyKey = '' } = {}) {
    const ids = Array.isArray(memoryIds) ? [...new Set(memoryIds.map(value => clampText(value, 200)).filter(Boolean))].slice(0, 20) : [];
    if (ids.length < 2) throw new Error('merge requires at least two memory ids');
    const text = clampText(statement);
    if (!text) throw new Error('merged statement required');
    const refs = validSourceRefs(source_refs);
    if (!refs) throw new Error('merge requires source reference');
    const key = clampText(idempotencyKey, 200) || `merge:${ids.sort().join(',')}:${hash(text).slice(0, 24)}`;
    if (this.#state.idempotency[key]) return { ...this.#state.idempotency[key], idempotent_replay: true };
    const cards = ids.map(id => this.#adapter.getEntry(id)).filter(Boolean);
    if (cards.length !== ids.length) return { status: 'not_found', error: 'one or more memories not found', missing: ids.filter(id => !cards.some(card => card.id === id)) };
    const raw = cards.find(card => card.source === 'auto' || card.source === 'room' || card.source === 'manual');
    if (raw) return { status: 'rejected', error: 'merge only applies to derived memories; raw user statements must not be rewritten' };
    const created = this.#adapter.addEntry({ text, tags: ['合并记忆', 'derived'], source: 'merge', type: 'knowledge', provenance: 'user-confirmed', source_message_ids: refs.map(ref => ref.source_id), merged_from: ids });
    const result = { status: 'applied', memory_id: created?.id || '', merged_from: ids, evidence: refs };
    this.#state.idempotency[key] = result;
    this.#state.proposals.push({ proposal_id: `mp_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`, type: 'merge', statement: text, provenance: 'user-confirmed', scope: 'owner-private', source_refs: refs, reason: 'model merge', risk: 'low', status: 'applied', created_at: Date.now(), idempotency_key: key, applied_memory_id: result.memory_id, applied_revision: 1 });
    this.#save();
    return result;
  }
}
