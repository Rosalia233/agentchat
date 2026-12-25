/* avatar-pipeline.js —— #10（2026-12-07）AI / 协作双场景通用头像管线
 * 三层优先级（必保）：
 *   1. 用户 DIY 自定义头像：协作成员单独设的（本机保存）> 成员自带 avatar > AI Bot 在「AI」页设的头像（服务端，两边共用）
 *   2. 识别模型自动换头像：resolveModelBrandAvatar(member)（deepseek / gpt / glm / qwen / claude / kimi / gemini）
 *   3. 都没有：Agent 画元素方块，真人画首字（由调用方兜底）
 * 用户也可以把某个成员明确设成「元素方块」（值 'element'），这时跳过前两层。
 * 只接受站内路径、https 与 base64 图片，防止把 javascript: 之类塞进 src。
 */
(function (root) {
  'use strict';
  const KEY = 'agentchat.avatar.diy';
  const LIBRARY_KEY = 'agentchat.avatar.library';
  const MAX_LIBRARY = 48;
  const URL_OK = /^(?:\/(?!\/)|https:\/\/|data:image\/(?:png|jpeg|webp|gif);base64,)/i;
  const isUrl = (u) => typeof u === 'string' && u.length < 600000 && URL_OK.test(u);
  function diyKey(member) {
    if (!member) return '';
    if (member.kind === 'apibot' && member.botId) return `apibot:${member.botId}`;
    return member.id ? `collab:${member.id}` : '';
  }
  function readMap(storage) {
    try { const v = JSON.parse(storage?.getItem(KEY) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
  }
  function makeLibraryId(url) {
    let h = 2166136261;
    const s = String(url || '');
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `av_${(h >>> 0).toString(36)}_${s.length.toString(36)}`;
  }
  function normalizeLibraryItems(list) {
    if (!Array.isArray(list)) return [];
    const byUrl = new Map();
    for (const raw of list) {
      const url = typeof raw === 'string' ? raw : raw?.url;
      if (!isUrl(url)) continue;
      const savedAtRaw = Number(raw?.savedAt);
      const savedAt = Number.isFinite(savedAtRaw) && savedAtRaw > 0 ? Math.round(savedAtRaw) : 0;
      const label = typeof raw?.label === 'string' ? raw.label.trim().slice(0, 40) : '';
      const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : makeLibraryId(url);
      const prev = byUrl.get(url);
      if (!prev || savedAt >= prev.savedAt) {
        byUrl.set(url, {
          id: id || prev?.id || makeLibraryId(url),
          url,
          label: label || prev?.label || '',
          savedAt: Math.max(savedAt, prev?.savedAt || 0),
        });
      } else if (!prev.label && label) {
        prev.label = label;
      }
    }
    return [...byUrl.values()].sort((a, b) => b.savedAt - a.savedAt).slice(0, MAX_LIBRARY);
  }
  function listLibrary(storage) {
    if (!storage) return [];
    try {
      return normalizeLibraryItems(JSON.parse(storage.getItem(LIBRARY_KEY) || '[]'));
    } catch {
      return [];
    }
  }
  function writeLibrary(items, storage) {
    if (!storage) return false;
    try {
      storage.setItem(LIBRARY_KEY, JSON.stringify(normalizeLibraryItems(items)));
      return true;
    } catch {
      return false;
    }
  }
  function isInLibrary(url, storage) {
    if (!isUrl(url)) return false;
    return listLibrary(storage).some((x) => x.url === url);
  }
  function addToLibrary(url, { label = '', storage = null, id = '', savedAt = 0 } = {}) {
    const existing = listLibrary(storage);
    if (!isUrl(url)) return { ok: false, error: 'INVALID_AVATAR_URL', items: existing };
    const cleanLabel = String(label || '').trim().slice(0, 40);
    const prev = existing.find((x) => x.url === url);
    const item = {
      id: (typeof id === 'string' && id.trim()) ? id.trim().slice(0, 64) : (prev?.id || makeLibraryId(url)),
      url,
      label: cleanLabel || prev?.label || '',
      savedAt: Number(savedAt) > 0 ? Math.round(Number(savedAt)) : Date.now(),
    };
    const next = normalizeLibraryItems([item, ...existing.filter((x) => x.url !== url)]);
    writeLibrary(next, storage);
    return { ok: true, item, items: next };
  }
  function removeFromLibrary(idOrUrl, storage) {
    const target = String(idOrUrl || '').trim();
    const existing = listLibrary(storage);
    if (!target) return { ok: true, items: existing };
    const next = existing.filter((x) => x.id !== target && x.url !== target);
    writeLibrary(next, storage);
    return { ok: true, items: next };
  }
  function mergeLibrary(remoteItems = [], storage = null) {
    const merged = normalizeLibraryItems([...(Array.isArray(remoteItems) ? remoteItems : []), ...listLibrary(storage)]);
    if (storage) writeLibrary(merged, storage);
    return merged;
  }
  function resolve(member, { storage = null, apiBots = [], brandAvatar = () => '', isUser = false } = {}) {
    if (!member) return { tier: 'fallback', url: '' };
    const key = diyKey(member);
    const pick = key ? readMap(storage)[key] : '';
    if (pick === 'element' || (!pick && member.avatar === 'element')) return { tier: 'fallback', url: '' };
    const bot = member.kind === 'apibot' ? (apiBots || []).find((b) => b && b.id === member.botId) : null;
    const diy = [pick, member.avatar, bot?.avatar].find(isUrl);
    if (diy) return { tier: 'diy', url: diy };
    if (!isUser) {
      const brand = brandAvatar(member);
      if (isUrl(brand)) return { tier: 'brand', url: brand };
    }
    return { tier: 'fallback', url: '' };
  }
  function save(member, value, storage) {
    const key = diyKey(member);
    if (!key || !storage) return false;
    const map = readMap(storage);
    if (value === '' || value == null || value === 'auto') delete map[key];
    else if (value === 'element' || isUrl(value)) map[key] = value;
    else return false;
    try { storage.setItem(KEY, JSON.stringify(map)); } catch { return false; }
    return true;
  }
  root.AgentChatAvatarPipeline = {
    resolve,
    save,
    diyKey,
    isUrl,
    KEY,
    LIBRARY_KEY,
    listLibrary,
    addToLibrary,
    removeFromLibrary,
    mergeLibrary,
    isInLibrary,
  };
})(typeof window !== 'undefined' ? window : globalThis);
