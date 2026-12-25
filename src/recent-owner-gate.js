// RECENT-OWNER-GATE —— owner 刚说过话时，后台主动轮暂缓
// ─────────────────────────────────────────────────────────────────────────────
// 这是对 REST-GATE 的补充，不替代它：
//   REST-GATE 判「明确休息/收尾」；本闸判「最近仍在聊天」——即使 owner 没说休息，
//   后台 proactive 也不该插进一段正在进行的对话。
//
// 只认 owner 最后一条已落盘消息，窗口从该消息时间算；不看姊妹/其他群友消息。
// 未知 owner、无历史、坏时间一律 fail-open。显式 lead-mode / owner summon 是用户明确要求，
// 保留豁免；普通定时、follow-up、fam-lively、sister-reply 和所有 peer-triggered urge 都让路。

export const RECENT_OWNER_DEFAULTS = {
  enabled: true,
  windowMs: 10 * 60 * 1000
};

/**
 * @param {Array} recent 时间正序的消息
 * @param {{ownerQq?:string, now?:number, windowMs?:number, enabled?:boolean, allowRecent?:boolean}} opts
 * @returns {{block:boolean, reason:string, at?:number, ageMs?:number}}
 */
export function recentOwnerGate(recent, opts = {}) {
  if (opts.enabled === false) return { block: false, reason: 'disabled' };
  if (opts.allowRecent === true) return { block: false, reason: 'explicit-owner-intent' };
  const ownerQq = String(opts.ownerQq || '').trim();
  if (!ownerQq) return { block: false, reason: 'no-owner' };
  const now = Number(opts.now) || Date.now();
  const windowMs = Math.max(0, Number(opts.windowMs) || RECENT_OWNER_DEFAULTS.windowMs);
  const list = Array.isArray(recent) ? recent : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.self || String(m.senderId || '') !== ownerQq) continue;
    const at = Number(m.ts) || 0;
    if (!at || at > now) return { block: false, reason: 'invalid-owner-time' };
    const ageMs = now - at;
    return ageMs < windowMs
      ? { block: true, reason: 'recent-owner', at, ageMs }
      : { block: false, reason: 'owner-idle', at, ageMs };
  }
  return { block: false, reason: 'no-owner-message' };
}
