/**
 * Cross-scope config: private chat may exchange memory with explicitly listed groups.
 * Default is disabled. An empty list with enabled=true means no group participates.
 */
export function crossScopeConfig(value) {
  if (value === undefined) return { enabled: false, groupIds: [] };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { enabled: false, groupIds: [] };
  const groupIds = Array.isArray(value.groupIds)
    ? [...new Set(value.groupIds.map(id => String(id || '').trim()).filter(id => /^[\w.-]{1,120}$/.test(id)))].slice(0, 50)
    : [];
  return { enabled: value.enabled === true, groupIds };
}

export function crossScopeAllows(config, groupId) {
  const value = crossScopeConfig(config);
  if (!value.enabled) return false;
  return value.groupIds.includes(String(groupId || ''));
}
export function memoryConfig(value, legacyAuto = false) {
  if(value!==undefined&&(!value||typeof value!=='object'||Array.isArray(value)))throw Error('记忆配置无效');
  const v=value||{};
  const number=(name,fallback,min,max)=>Number.isFinite(Number(v[name]))?Math.max(min,Math.min(max,Math.floor(Number(v[name])))):fallback;
  return {enhanced:v.enhanced===true,layered:v.layered!==false,recall:v.recall!==false,autoCapture:v.autoCapture===undefined?legacyAuto:v.autoCapture===true,
    // D03: model-initiated memory writes are opt-in and default off.
    propose:v.propose===true,
    // F05: fast | balanced | deep; anything else falls back to balanced.
    profile:['fast','balanced','deep'].includes(v.profile)?v.profile:'balanced',
    strictUnverified:v.strictUnverified===true,lowRelevanceSkip:v.lowRelevanceSkip!==false,
    budgetChars:number('budgetChars',8000,500,32000),excerptChars:number('excerptChars',1200,100,4000),specificCardLimit:number('specificCardLimit',0,0,50),
    // Cross-scope memory (private <-> group) is opt-in and default OFF.
    crossScope:crossScopeConfig(v.crossScope)};
}

export function sessionAnchorConfig(value) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw Error('会话锚点配置无效');
  const v = value || {};
  return { enabled: v.enabled !== false };
}

export function hippocampusConfig(value) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw Error('海马体配置无效');
  const v = value || {};
  return { enabled: v.enabled !== false, shareNotes: v.shareNotes !== false };
}
