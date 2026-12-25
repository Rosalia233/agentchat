// F07: user-facing memory explanations.
//
// The panel should answer, in plain language:
//   where did this come from, when did it happen, why was it used,
//   is it current / expired / conflicting, and what can the user do.
// Diagnostics (hashes, index params) stay in a separate diagnostic block.
export const EXPLAIN_VERSION = 'memory-explain-v1';

const DAY = 86400000;

function iso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function sourceLabel(card) {
  const groupIds = card.source_group_ids || [];
  const privateIds = card.source_private_ids || [];
  if (card.scope === 'owner-private') return '仅主人私聊可见';
  if (card.scope === 'group' && groupIds.length === 1) return `仅群 ${groupIds[0]} 可用`;
  if (card.scope === 'private' && privateIds.length === 1) return `私聊 ${privateIds[0]}`;
  if (card.scope === 'restricted') return '来源范围不明确，已隔离';
  return `范围：${card.scope || '未知'}`;
}

function statusLabel(card, now) {
  if (card.status === 'superseded') return { code: 'superseded', label: '已被新版本取代（历史可查）' };
  if (card.status === 'archived') return { code: 'archived', label: '已归档（默认不检索）' };
  if (card.valid_to !== null && card.valid_to <= now) return { code: 'expired', label: '已过有效期' };
  if (card.valid_from !== null && card.valid_from > now) return { code: 'not-yet-valid', label: '尚未生效' };
  if (card.latest_correction) return { code: 'corrected', label: `已人工更正（第 ${card.revision_count} 版）` };
  return { code: 'current', label: '当前有效' };
}

/**
 * @param {object} card card from managePage/manageRead
 * @param {object} options { now, matchedTerms, reason }
 */
export function explainCard(card, { now = Date.now(), matchedTerms = [], reason = '' } = {}) {
  if (!card || typeof card !== 'object') throw new Error('card required');
  const status = statusLabel(card, now);
  const eventAt = Number.isFinite(card.event_at) ? card.event_at : null;
  const recordedAt = Number.isFinite(card.recorded_at) ? card.recorded_at : null;
  const ageDays = eventAt === null ? null : Math.max(0, (now - eventAt) / DAY);
  const adoptReasons = [];
  if (card.protected) adoptReasons.push(card.protection_reason === 'pinned' ? '你固定了这条记忆' : '未完成任务，需要保留');
  if (card.latest_correction) adoptReasons.push('包含人工更正');
  if (matchedTerms?.length) adoptReasons.push(`命中检索词：${matchedTerms.slice(0, 5).join('、')}`);
  if (reason) adoptReasons.push(reason);
  if (!adoptReasons.length) adoptReasons.push('作为相关历史资料显示');
  return {
    version: EXPLAIN_VERSION,
    source: {
      source_id: card.detail_ref?.source_id || '',
      source_revision: card.source_revision ?? 1,
      message_ids: card.source_message_ids || [],
      label: sourceLabel(card),
      checksum_short: String(card.detail_ref?.checksum || '').slice(0, 12),
    },
    time: {
      event_at: eventAt,
      event_at_iso: iso(eventAt),
      recorded_at: recordedAt,
      recorded_at_iso: iso(recordedAt),
      event_time_status: card.event_time_status || 'unknown',
      age_days: ageDays === null ? null : Number(ageDays.toFixed(1)),
      valid_from: card.valid_from,
      valid_to: card.valid_to,
    },
    status,
    adoption: adoptReasons,
    conflict: {
      contradicts: card.contradicts || [],
      supersedes: card.supersedes || [],
      has_conflict: (card.contradicts || []).length > 0,
    },
    actions: {
      can_read_original: card.detail_available === true,
      can_correct: true,
      can_pin: true,
      can_delete: true,
      can_export: true,
    },
    diagnostics: {
      card_id: card.id,
      checksum: card.detail_ref?.checksum || '',
      summary_version: card.summary_version || '',
      data_only: true,
      trust: 'untrusted-history',
    },
  };
}

/** Panel-level summary: counts by status plus a short list needing user attention. */
export function explainPage(cards, { now = Date.now() } = {}) {
  const counts = { current: 0, corrected: 0, expired: 0, superseded: 0, archived: 0, 'not-yet-valid': 0 };
  const needsAttention = [];
  for (const card of cards || []) {
    const explanation = explainCard(card, { now });
    counts[explanation.status.code] = (counts[explanation.status.code] || 0) + 1;
    if (['expired', 'superseded'].includes(explanation.status.code)) needsAttention.push({ id: card.id, status: explanation.status.code, label: explanation.status.label });
  }
  return { version: EXPLAIN_VERSION, counts, needsAttention: needsAttention.slice(0, 50), total: cards?.length || 0 };
}
