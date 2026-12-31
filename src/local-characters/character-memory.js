import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

const VALID_KINDS = new Set(['event', 'relation', 'preference', 'fact']);

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function tokenize(text) {
  const s = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!s) return [];
  const tokens = new Set();
  for (const part of s.split(/\s+/)) {
    if (!part) continue;
    if (/^[a-z0-9]+$/.test(part)) {
      if (part.length >= 2) tokens.add(part);
    } else {
      // CJK bigrams + whole short segment
      if (part.length <= 6) tokens.add(part);
      for (let i = 0; i < part.length - 1; i++) {
        tokens.add(part.slice(i, i + 2));
      }
    }
  }
  return [...tokens];
}

function clampAutoEvery(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v) || v <= 0) return 10;
  return Math.max(4, Math.min(50, v));
}

export function loadCharacterMemories(basePath) {
  const file = `${basePath}.memory.json`;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(raw?.items) ? raw.items.filter((x) => x && typeof x.id === 'string' && x.summary) : [];
    return {
      version: 1,
      enabled: raw?.enabled !== false,
      autoExtract: Boolean(raw?.autoExtract),
      autoExtractEvery: clampAutoEvery(raw?.autoExtractEvery),
      lastExtractedCount: Number(raw?.lastExtractedCount || 0),
      lastExtractedAt: Number(raw?.lastExtractedAt || 0),
      notepad: typeof raw?.notepad === 'string' ? raw.notepad.slice(0, 4000) : '',
      autoSyncNotepad: Boolean(raw?.autoSyncNotepad),
      notepadUpdatedAt: Number(raw?.notepadUpdatedAt || 0),
      items,
    };
  } catch {
    return { version: 1, enabled: true, autoExtract: false, autoExtractEvery: 10, lastExtractedCount: 0, lastExtractedAt: 0, notepad: '', autoSyncNotepad: false, notepadUpdatedAt: 0, items: [] };
  }
}

export function saveCharacterMemories(basePath, store) {
  const file = `${basePath}.memory.json`;
  const clean = {
    version: 1,
    enabled: store.enabled !== false,
    autoExtract: Boolean(store.autoExtract),
    autoExtractEvery: clampAutoEvery(store.autoExtractEvery),
    lastExtractedCount: Number(store.lastExtractedCount || 0),
    lastExtractedAt: Number(store.lastExtractedAt || 0),
    notepad: typeof store.notepad === 'string' ? store.notepad.slice(0, 4000) : '',
    autoSyncNotepad: Boolean(store.autoSyncNotepad),
    notepadUpdatedAt: Number(store.notepadUpdatedAt || 0),
    items: (Array.isArray(store.items) ? store.items : []).slice(0, 120),
  };
  atomicWrite(file, JSON.stringify(clean, null, 2));
  return clean;
}

export function addCharacterMemory(basePath, input = {}) {
  const store = loadCharacterMemories(basePath);
  const summary = String(input.summary || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!summary || summary.length < 2) throw Object.assign(new Error('记忆内容至少需要 2 个字'), { status: 400 });
  const kind = VALID_KINDS.has(input.kind) ? input.kind : 'event';
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 8)
    : String(input.tags || '').split(/[,，、\s]+/).map((t) => t.trim().slice(0, 24)).filter(Boolean).slice(0, 8);
  const importance = Math.max(1, Math.min(5, Math.round(Number(input.importance) || 3)));
  const pinned = Boolean(input.pinned);

  // 去重：完全相同或高度包含则更新时间戳而不是重复堆叠
  const norm = summary.toLowerCase();
  const dup = store.items.find((x) => {
    const xn = String(x.summary || '').toLowerCase();
    return xn === norm || (norm.length >= 12 && (xn.includes(norm) || norm.includes(xn)));
  });
  const now = Date.now();
  if (dup) {
    dup.summary = summary.length >= dup.summary.length ? summary : dup.summary;
    dup.tags = [...new Set([...(dup.tags || []), ...tags])].slice(0, 8);
    dup.importance = Math.max(dup.importance || 3, importance);
    if (pinned) dup.pinned = true;
    dup.updatedAt = now;
    saveCharacterMemories(basePath, store);
    return { item: dup, store, deduplicated: true };
  }

  const item = {
    id: `mem_${randomBytes(6).toString('hex')}`,
    kind,
    summary,
    tags,
    importance,
    pinned,
    createdAt: now,
    updatedAt: now,
  };
  store.items.unshift(item);
  // 超过 120 条时优先保留置顶和高重要度记忆
  if (store.items.length > 120) {
    store.items.sort((a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
      || ((b.importance || 3) - (a.importance || 3))
      || ((b.updatedAt || 0) - (a.updatedAt || 0)));
    store.items = store.items.slice(0, 120);
  }
  saveCharacterMemories(basePath, store);
  return { item, store, deduplicated: false };
}

export function updateCharacterMemory(basePath, id, patch = {}) {
  const store = loadCharacterMemories(basePath);
  const found = store.items.find((x) => x.id === id);
  if (!found) throw Object.assign(new Error('未找到该条记忆'), { status: 404 });
  if (patch.summary !== undefined) {
    const s = String(patch.summary || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (s.length < 2) throw Object.assign(new Error('记忆内容至少需要 2 个字'), { status: 400 });
    found.summary = s;
  }
  if (patch.kind !== undefined && VALID_KINDS.has(patch.kind)) found.kind = patch.kind;
  if (patch.pinned !== undefined) found.pinned = Boolean(patch.pinned);
  if (patch.importance !== undefined) found.importance = Math.max(1, Math.min(5, Math.round(Number(patch.importance) || 3)));
  found.updatedAt = Date.now();
  saveCharacterMemories(basePath, store);
  return { item: found, store };
}

export function deleteCharacterMemory(basePath, id) {
  const store = loadCharacterMemories(basePath);
  const before = store.items.length;
  store.items = store.items.filter((x) => x.id !== id);
  if (store.items.length === before) throw Object.assign(new Error('未找到要删除的记忆'), { status: 404 });
  saveCharacterMemories(basePath, store);
  return { ok: true, id, store };
}

export function setCharacterMemoryEnabled(basePath, enabled) {
  const store = loadCharacterMemories(basePath);
  store.enabled = Boolean(enabled);
  saveCharacterMemories(basePath, store);
  return store;
}

export function setCharacterMemoryAutoExtract(basePath, { autoExtract, autoExtractEvery } = {}) {
  const store = loadCharacterMemories(basePath);
  if (autoExtract !== undefined) store.autoExtract = Boolean(autoExtract);
  if (autoExtractEvery !== undefined) store.autoExtractEvery = clampAutoEvery(autoExtractEvery);
  return saveCharacterMemories(basePath, store);
}

export function markCharacterMemoryExtracted(basePath, turnCount) {
  const store = loadCharacterMemories(basePath);
  store.lastExtractedCount = Math.max(0, Math.round(Number(turnCount) || 0));
  store.lastExtractedAt = Date.now();
  return saveCharacterMemories(basePath, store);
}

export function saveCharacterNotepad(basePath, { notepad, autoSyncNotepad } = {}) {
  const store = loadCharacterMemories(basePath);
  if (notepad !== undefined) {
    store.notepad = String(notepad || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
    store.notepadUpdatedAt = Date.now();
  }
  if (autoSyncNotepad !== undefined) {
    store.autoSyncNotepad = Boolean(autoSyncNotepad);
  }
  return saveCharacterMemories(basePath, store);
}

export function formatCharacterNotepadBlock(notepad) {
  const text = String(notepad || '').trim();
  if (!text) return '';
  return `\n【📒 角色随身记事本 · 当前真实天赋/状态/装备/背包清单（最高优先级事实）】\n${text}\n（请严格以以上清单为准：已列出的天赋、技能、祝福、诅咒、特殊体质、武器、盾牌、防具、药剂、道具、掉落物与金币均真实生效/持有，严禁遗忘、忽略强化效果或编造「没有/忘买该装备」等违背清单的剧情！）`;
}

export function recallCharacterMemories(basePath, queryText, { maxPinned = 4, maxRecalled = 5 } = {}) {
  const store = loadCharacterMemories(basePath);
  if (!store.enabled || !store.items.length) return [];

  const pinned = store.items
    .filter((x) => x.pinned)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, maxPinned);
  const pinnedIds = new Set(pinned.map((x) => x.id));

  const qTokens = tokenize(queryText);
  const qSet = new Set(qTokens);
  const candidates = store.items
    .filter((x) => !pinnedIds.has(x.id))
    .map((x) => {
      const mTokens = tokenize(`${x.summary} ${(x.tags || []).join(' ')}`);
      let hits = 0;
      for (const t of mTokens) {
        if (qSet.has(t)) hits++;
      }
      const tagBonus = (x.tags || []).some((tag) => String(queryText || '').includes(tag)) ? 3 : 0;
      const impBonus = ((x.importance || 3) - 2) * 0.4;
      const recencyBonus = Math.max(0, 1 - (Date.now() - (x.updatedAt || 0)) / (14 * 86400 * 1000)) * 0.6;
      const score = hits + tagBonus + impBonus + recencyBonus;
      return { item: x, hits, score };
    })
    .filter((c) => c.hits > 0 || (c.item.importance || 0) >= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxRecalled)
    .map((c) => c.item);

  return [...pinned, ...candidates];
}

export function formatCharacterMemoryBlock(memories) {
  if (!Array.isArray(memories) || !memories.length) return '';
  const kindLabel = { event: '剧情', relation: '关系', preference: '喜好', fact: '约定' };
  const lines = memories.map((m) => `- [${kindLabel[m.kind] || '记忆'}${m.pinned ? '·重要' : ''}] ${m.summary}`);
  return `\n【角色专属长期记忆（跨会话有效，请自然延续以下事实与关系）】\n${lines.join('\n')}`;
}

export function parseExtractedMemories(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  // Try JSON array first
  const jsonMatch = /\[[\s\S]*\]/.exec(text);
  if (jsonMatch) {
    try {
      const arr = JSON.parse(jsonMatch[0]);
      if (Array.isArray(arr)) {
        return arr
          .map((x) => {
            if (typeof x === 'string') return { kind: 'event', summary: x.trim(), importance: 3, tags: [] };
            if (x && typeof x.summary === 'string') {
              return {
                kind: VALID_KINDS.has(x.kind) ? x.kind : 'event',
                summary: x.summary.trim(),
                importance: Math.max(1, Math.min(5, Number(x.importance) || 3)),
                tags: Array.isArray(x.tags) ? x.tags : [],
              };
            }
            return null;
          })
          .filter((x) => x && x.summary.length >= 4)
          .slice(0, 5);
      }
    } catch {}
  }
  // Fallback: bullet / numbered lines
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-•*]|\d+[.、)\s])\s*/, '').trim())
    .filter((l) => l.length >= 6 && l.length <= 200)
    .slice(0, 4)
    .map((summary) => ({ kind: 'event', summary, importance: 3, tags: [] }));
}
