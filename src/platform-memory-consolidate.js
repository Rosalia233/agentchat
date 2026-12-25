// E01–E03: consolidation and forgetting in shadow mode.
//
// E01 keeps three dimensions separate and never lets one "star zone" field decide all three:
//   permission  : owner-private | group / channel partition
//   contentType : identity | preference | event | relationship | task | knowledge
//   temperature : hot | warm | cold (storage/retrieval priority only)
//
// E03 consolidation is evidence-constrained: every consolidated candidate carries source
// references and a version, and nothing is written to the memory store in shadow mode.
import crypto from 'node:crypto';

export const CONSOLIDATION_VERSION = 'consolidate-shadow-v1';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

export const CONTENT_TYPES = Object.freeze(['identity', 'preference', 'event', 'relationship', 'task', 'knowledge']);

/** E01: derive the three dimensions independently; ambiguous values stay explicit. */
export function describeDimensions(card) {
  if (!card || typeof card !== 'object') throw new Error('card required');
  const permission = card.scope === 'owner-private' ? 'owner-private'
    : card.scope === 'group' ? `group:${(card.source_group_ids || []).join(',') || 'unknown'}`
      : card.scope === 'private' ? `private:${(card.source_private_ids || []).join(',') || 'unknown'}`
        : 'restricted';
  const contentType = CONTENT_TYPES.includes(card.type) ? card.type : 'knowledge';
  const temperature = ['hot', 'warm', 'cold', 'archived', 'superseded'].includes(card.status) ? card.status : 'warm';
  return { permission, contentType, temperature, independent: true };
}

/**
 * E03: cluster cards that describe the same subject and produce a consolidated candidate.
 * Only cards with explicit evidence and compatible partition/type are grouped.
 * Never merges: different permissions, different people (entity ids), or raw user statements
 * of different types.
 */
export function consolidateCandidates(cards, { minGroup = 2, maxGroups = 20 } = {}) {
  const groups = new Map();
  for (const card of cards || []) {
    if (!card || !card.detail_ref?.source_id) continue;
    if (card.status === 'superseded' || card.status === 'archived') continue;
    const dims = describeDimensions(card);
    if (dims.permission === 'restricted') continue;
    const entities = [...(card.entity_ids || [])].sort().join(',') || '-';
    const key = JSON.stringify([dims.permission, dims.contentType, entities]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(card);
  }
  const candidates = [];
  for (const [key, list] of groups) {
    if (list.length < minGroup) continue;
    const [permission, contentType, entities] = JSON.parse(key);
    const evidence = list.map(card => ({
      source_id: card.detail_ref.source_id,
      source_revision: card.source_revision ?? 1,
      chunk_id: card.chunks?.[0]?.chunk_id || '',
      summary: String(card.summary || '').slice(0, 200),
    }));
    // Deterministic key so repeated shadow runs return the same candidate, not duplicates.
    const candidateId = `mc_${hash([CONSOLIDATION_VERSION, permission, contentType, entities, evidence.map(item => item.source_id).join(',')].join('|')).slice(0, 24)}`;
    candidates.push({
      candidate_id: candidateId,
      version: CONSOLIDATION_VERSION,
      permission, contentType, temperature: 'warm',
      entity_ids: entities === '-' ? [] : entities.split(','),
      evidence,
      evidence_count: evidence.length,
      // Shadow only: the model/server may later propose this text, never auto-write it here.
      proposed_summary: list.map(card => String(card.summary || '').split('\n')[0]).join('；').slice(0, 600),
      status: 'shadow',
      applied: false,
    });
    if (candidates.length >= maxGroups) break;
  }
  return candidates;
}

/**
 * E04/E05 calibration: retention is a ranking/caching signal only. It is not truth,
 * not deletion, and cannot be strengthened by repeated program reads alone.
 */
export function retentionSignal(card, { now = Date.now(), accessCount = 0, userConfirmed = false, taskPending = false, pinned = false } = {}) {
  if (!card || typeof card !== 'object') throw new Error('card required');
  const base = [card.last_confirmed_at, card.event_at, card.recorded_at].find(value => Number.isFinite(value));
  const days = base === undefined ? null : Math.max(0, (now - base) / 86400000);
  const stability = Number(card.stability_days) || 30;
  const recency = days === null ? null : 2 ** (-days / stability);
  // Access count has deliberately bounded influence; user confirmation and open tasks dominate.
  const accessBoost = Math.min(0.15, Math.max(0, Number(accessCount) || 0) * 0.01);
  const retention = recency === null ? null : Math.min(1, recency * (1 + accessBoost) + (userConfirmed ? 0.1 : 0));
  const proposed = pinned || taskPending ? 'protected' : retention === null ? 'unknownTime' : retention >= 0.5 ? 'hot' : retention >= 0.125 ? 'warm' : 'cold';
  return {
    retention, proposed, days, stability_days: stability,
    formula: 'R = 2^(-days / stability) * (1 + min(0.15, access*0.01)) + confirmation',
    signals: { accessCount: Number(accessCount) || 0, userConfirmed: userConfirmed === true, taskPending: taskPending === true, pinned: pinned === true },
    isDeletion: false,
    note: 'Retention only orders retrieval and caching; it never deletes sources or proves a fact.',
  };
}
