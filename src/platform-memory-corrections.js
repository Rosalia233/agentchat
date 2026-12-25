// B06: correction, conflict and invalidation propagation (shadow mode).
//
// Rules from the plan:
//  - an explicit user correction creates a NEW claim that points at the old one;
//  - a time change, a real contradiction and two different people's preferences are
//    three different relations and must not collapse into one "overwrite";
//  - after a source is revoked, dependent summaries are re-checked: if independent
//    evidence remains, mark for recompute; otherwise invalidate.
import crypto from 'node:crypto';

export const CORRECTION_VERSION = 'correction-shadow-v1';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

export const RELATIONS = Object.freeze(['correction', 'time-change', 'contradiction', 'different-person']);

function sourceIdOf(card) {
  return String(card?.detail_ref?.source_id || card?.source_id || '');
}

function evidenceIds(card) {
  const ids = new Set();
  for (const id of card?.source_message_ids || []) ids.add(String(id));
  const direct = sourceIdOf(card);
  if (direct) ids.add(direct);
  return [...ids];
}

/** Classify the relation between an old claim and a new statement. */
export function classifyRelation(oldCard, next = {}) {
  if (!oldCard) return 'correction';
  const declared = String(next.relation || '').trim();
  if (RELATIONS.includes(declared)) return declared;
  const oldEntities = [...(oldCard.entity_ids || [])].sort().join(',');
  const newEntities = [...(next.entity_ids || [])].sort().join(',');
  if (oldEntities && newEntities && oldEntities !== newEntities) return 'different-person';
  if (next.validFrom || next.validTo || next.eventAt) return 'time-change';
  if (next.contradicts === true) return 'contradiction';
  return 'correction';
}

/**
 * Build a correction record. Shadow only: returns the link and a recompute plan,
 * never mutates the store.
 */
export function correctionRecord(oldCard, next = {}) {
  const oldId = sourceIdOf(oldCard);
  if (!oldId) throw new Error('old card source id required');
  const relation = classifyRelation(oldCard, next);
  const statement = String(next.statement || '').trim();
  if (!statement) throw new Error('correction statement required');
  const newSourceIds = (next.source_refs || []).map(ref => String(ref?.source_id || ref)).filter(Boolean);
  if (!newSourceIds.length) throw new Error('correction requires source reference');
  return {
    correction_id: `cx_${hash([CORRECTION_VERSION, oldId, statement, newSourceIds.join(',')].join('|')).slice(0, 24)}`,
    version: CORRECTION_VERSION,
    relation,
    old_source_id: oldId,
    old_entities: [...(oldCard.entity_ids || [])].sort(),
    new_statement: statement,
    new_source_ids: newSourceIds,
    status: 'shadow',
    applies_to: 'claim',
  };
}

/**
 * After a source is revoked, partition cards that depend on it.
 *  - invalidated: no evidence left besides the revoked source
 *  - needs_recompute: independent evidence remains (another source id)
 * Never deletes here; E06 performs real deletion when explicitly requested.
 */
export function invalidationPlan(cards, revokedSourceId) {
  const revoked = String(revokedSourceId || '');
  const invalidated = [], needsRecompute = [], untouched = [];
  for (const card of cards || []) {
    const evidence = evidenceIds(card);
    if (!evidence.includes(revoked)) { untouched.push(card.id); continue; }
    const remaining = evidence.filter(id => id !== revoked);
    if (remaining.length) needsRecompute.push({ id: card.id, source_id: sourceIdOf(card), remaining_evidence: remaining });
    else invalidated.push({ id: card.id, source_id: sourceIdOf(card) });
  }
  return { invalidated, needsRecompute, untouched, mutated: false, mode: 'shadow' };
}

/** Conflict list between two claims that cannot both be current. */
export function conflictRecord(a, b, { reason = '' } = {}) {
  const left = sourceIdOf(a), right = sourceIdOf(b);
  if (!left || !right || left === right) return null;
  return {
    conflict_id: `cf_${hash([left, right, reason].join('|')).slice(0, 24)}`,
    version: CORRECTION_VERSION,
    left_source_id: left,
    right_source_id: right,
    left_entities: [...(a.entity_ids || [])].sort(),
    right_entities: [...(b.entity_ids || [])].sort(),
    reason: String(reason || ''),
    status: 'open',
    resolution: null,
  };
}
