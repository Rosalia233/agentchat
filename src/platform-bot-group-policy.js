export function normalizeGroupResponse(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('群响应配置无效');
  const mode = ['addressed','active','silent'].includes(value.mode) ? value.mode : 'addressed';
  return { mode, mention: value.mention !== false, quote: value.quote !== false, name: value.name !== false, atAll: false };
}
export function groupResponseDecision(bot, message) {
  const policy=normalizeGroupResponse(bot?.groupResponse), mentions=Array.isArray(message.mentions)?message.mentions.map(String):[];
  const explicit=policy.mention&&mentions.includes(String(bot.id));
  const quoted=policy.quote&&!!message.quote?.id&&String(message.quote.senderAgentId||'')===String(bot.id);
  const named=policy.name&&String(bot.name||'').length>=2&&String(message.text||'').includes(bot.name);
  const addressed=!!(explicit||quoted||named);
  if(message.fromAgent===true||policy.mode==='silent')return {addressed,reply:false};
  if(mentions.includes('@all')&&!addressed)return {addressed:false,reply:false};
  return {addressed,reply:addressed||policy.mode==='active'};
}
export function botCanSpeakIn(accounts, apiBots, agentId, groupId) {
  if (!accounts.agentCanSpeakIn(agentId, groupId)) return false;
  const bot = apiBots.bots.get(agentId);
  const group = accounts?.groups?.[groupId];
  const members = Array.isArray(group?.members) ? [...new Set(group.members.map(String).filter(Boolean))] : [];
  if (bot && members.length === 1 && members[0] === String(bot.ownerId || '') && (!group.ownerId || String(group.ownerId) === members[0])) {
    return true;
  }
  const allowed = Array.isArray(bot?.allowedGroups) ? bot.allowedGroups : [];
  return !allowed.length || allowed.includes(String(groupId));
}
