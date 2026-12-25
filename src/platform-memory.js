// 内置记忆库 —— 平台侧的「只读镜像 + 可编辑副本」。
//
// 设计原则（不能破坏的东西）：
//   · Bot 真正的记忆仍然在 QQA / DSH 自己的数据目录里，一个字都不搬。
//   · 平台存的是镜像：方便在网页上翻、搜、改。改了以后通过插件推回去。
//   · 平台永远不会因为「删条目」就让 Bot 忘掉什么 —— 删除只删镜像，不动本体。
//
// 数据形态：
//   data/memory.json
//   {
//     version: 1,
//     bots: {
//       "<agentId>": {
//         name: "小柚",
//         persona: "……",            // 人设摘要（可编辑）
//         entries: [                // 记忆条目
//           { id, text, tags: [], at, source: 'manual'|'reef'|'plugin', pinned: false }
//         ],
//         updatedAt: 0
//       }
//     }
//   }
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_ENTRIES = 500;
const MAX_TEXT = 2000;

function nowId() {
  return `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export class MemoryStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'memory.json');
    this.data = this.#load();
    this.timer = null;
  }

  #load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') {
        return {
          version: 1,
          bots: data.bots && typeof data.bots === 'object' ? data.bots : {},
          changes: Array.isArray(data.changes) ? data.changes : [],
          applies: Array.isArray(data.applies) ? data.applies : []
        };
      }
    } catch { /* 第一次运行 */ }
    return { version: 1, bots: {}, changes: [], applies: [] };
  }

  #logChange(agentId, action, entry = {}, silent = false) {
    if (silent) return;
    this.data.changes ||= [];
    this.data.changes.push({
      id: `ch_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      agentId: String(agentId || ''),
      action,
      entryId: String(entry.id || ''),
      text: String(entry.text || '').slice(0, 2000),
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      pinned: Boolean(entry.pinned),
      at: Date.now()
    });
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.data.changes = this.data.changes.filter((item) => item.at >= cutoff).slice(-2000);
  }

  /** 用户主动要求同步到 Bot 的变更（与普通镜像改动分开）。 */
  markApply(agentId, action, entry = {}) {
    this.data.applies ||= [];
    this.data.applies.push({
      agentId: String(agentId || ''),
      action,
      text: String(entry.text || '').slice(0, 4000),
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      at: Date.now()
    });
    this.data.applies = this.data.applies.slice(-200);
    this.#saveSoon();
  }

  /** 取出并清空某个 Bot 待应用的变更。 */
  takeApplies(agentId) {
    const key = String(agentId || '').trim();
    if (!key) return [];
    const mine = (this.data.applies || []).filter((item) => item.agentId === key);
    if (!mine.length) return [];
    this.data.applies = (this.data.applies || []).filter((item) => item.agentId !== key);
    this.#saveSoon();
    return mine;
  }

  /** 取出并清空"人设套用"（市场 → 本地 roleText）。 */
  takePersonaApply(agentId) {
    const key = String(agentId || '').trim();
    if (!key) return '';
    const list = this.data.applies || [];
    const item = list.filter((row) => row.agentId === key && row.action === 'persona').pop();
    if (!item) return '';
    this.data.applies = list.filter((row) => !(row.agentId === key && row.action === 'persona' && row.at === item.at));
    this.#saveSoon();
    return item.text;
  }

  #saveSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#save(), 250);
    this.timer.unref?.();
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(temp, this.file);
    } catch (error) {
      console.error('[memory] 保存失败:', error.message);
    }
  }

  /** 某个 Bot 的记忆；没有就建一个空壳。 */
  bot(agentId, name = '') {
    const key = String(agentId || '').trim();
    if (!key) return null;
    this.data.bots[key] ||= { name: String(name || '').slice(0, 60), persona: '', entries: [], updatedAt: Date.now() };
    if (name && !this.data.bots[key].name) this.data.bots[key].name = String(name).slice(0, 60);
    return this.data.bots[key];
  }

  /** 列表：所有 Bot 的记忆概况。 */
  list() {
    return Object.entries(this.data.bots).map(([agentId, item]) => ({
      agentId,
      name: item.name || agentId,
      persona: item.persona || '',
      count: (item.entries || []).length,
      pinned: (item.entries || []).filter((e) => e.pinned).length,
      updatedAt: item.updatedAt || 0
    }));
  }

  /** 读一个 Bot 的完整记忆。 */
  read(agentId) {
    const item = this.data.bots[String(agentId || '').trim()];
    if (!item) return null;
    return { agentId, ...item, entries: [...(item.entries || [])].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.at || 0) - (a.at || 0)) };
  }

  /** 写一条记忆。文本上限 2000 字，条目上限 500（超了丢最旧的非置顶）。 */
  add(agentId, { text, tags, source = 'manual', pinned = false } = {}) {
    const body = String(text || '').trim().slice(0, MAX_TEXT);
    if (!body) throw new Error('记忆内容不能为空');
    const item = this.bot(agentId);
    item.entries ||= [];
    const entry = {
      id: nowId(),
      text: body,
      tags: Array.isArray(tags) ? tags.map((t) => String(t).slice(0, 20)).filter(Boolean).slice(0, 8) : [],
      at: Date.now(),
      source,
      pinned: Boolean(pinned)
    };
    item.entries.push(entry);
    if (item.entries.length > MAX_ENTRIES) {
      const keepPinned = item.entries.filter((e) => e.pinned);
      const rest = item.entries.filter((e) => !e.pinned).sort((a, b) => (a.at || 0) - (b.at || 0));
      const overflow = item.entries.length - MAX_ENTRIES;
      const dropped = new Set(rest.slice(0, overflow).map((e) => e.id));
      item.entries = item.entries.filter((e) => !dropped.has(e.id));
    }
    item.updatedAt = Date.now();
    this.#logChange(agentId, 'add', entry, source === 'plugin');
    this.#saveSoon();
    return entry;
  }

  /** 改一条记忆（只改镜像，不动 Bot 本体）。 */
  update(agentId, entryId, patch = {}) {
    const item = this.data.bots[String(agentId || '').trim()];
    if (!item) throw new Error('这个 Bot 还没有记忆库');
    const entry = (item.entries || []).find((e) => e.id === entryId);
    if (!entry) throw new Error('找不到这条记忆');
    if (patch.text !== undefined) {
      const body = String(patch.text || '').trim().slice(0, MAX_TEXT);
      if (!body) throw new Error('记忆内容不能为空');
      entry.text = body;
    }
    if (patch.tags !== undefined) {
      entry.tags = Array.isArray(patch.tags) ? patch.tags.map((t) => String(t).slice(0, 20)).filter(Boolean).slice(0, 8) : [];
    }
    if (patch.pinned !== undefined) entry.pinned = Boolean(patch.pinned);
    entry.editedAt = Date.now();
    item.updatedAt = Date.now();
    this.#logChange(agentId, 'update', entry);
    this.#saveSoon();
    return entry;
  }

  /** 删一条记忆（只删镜像）。 */
  remove(agentId, entryId) {
    const item = this.data.bots[String(agentId || '').trim()];
    if (!item) throw new Error('这个 Bot 还没有记忆库');
    const before = (item.entries || []).length;
    const removedEntry = (item.entries || []).find((e) => e.id === entryId) || {};
    item.entries = (item.entries || []).filter((e) => e.id !== entryId);
    if (item.entries.length === before) throw new Error('找不到这条记忆');
    item.updatedAt = Date.now();
    this.#logChange(agentId, 'remove', { id: entryId, text: removedEntry.text || '' });
    this.#saveSoon();
    return { ok: true };
  }

  /** 改人设摘要。 */
  setPersona(agentId, persona, { silent = false } = {}) {
    const item = this.bot(agentId);
    item.persona = String(persona || '').slice(0, 4000);
    item.updatedAt = Date.now();
    this.#logChange(agentId, 'persona', { text: item.persona }, silent);
    this.#saveSoon();
    return { ok: true, persona: item.persona };
  }

  /** 搜索：跨全部 Bot 找关键词。 */
  search(keyword) {
    const q = String(keyword || '').trim().toLowerCase();
    if (!q) return [];
    const hits = [];
    for (const [agentId, item] of Object.entries(this.data.bots)) {
      const name = item.name || agentId;
      for (const entry of item.entries || []) {
        const text = String(entry.text || '');
        if (!text.toLowerCase().includes(q) && !(entry.tags || []).some((t) => t.toLowerCase().includes(q))) continue;
        hits.push({
          agentId, agentName: name, id: entry.id, text,
          tags: entry.tags || [], at: entry.at || 0, pinned: Boolean(entry.pinned), source: entry.source || ''
        });
      }
    }
    return hits.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200);
  }

  /** 用户改过、还没被插件取走的变更（按时间升序）。 */
  changesSince(agentId, timestamp = 0) {
    const key = String(agentId || '').trim();
    if (!key) return [];
    return (this.data.changes || [])
      .filter((item) => item.agentId === key && item.at > Number(timestamp || 0))
      .sort((a, b) => a.at - b.at)
      .slice(0, 500);
  }

  /** 给插件用的：拉某段时间内新增的镜像条目。 */
  since(agentId, timestamp) {
    const item = this.data.bots[String(agentId || '').trim()];
    if (!item) return [];
    return (item.entries || []).filter((e) => (e.at || 0) > Number(timestamp || 0));
  }
}
