import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LayeredMemoryStore } from './platform-layered-memory.js';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const SCHEMA = 2;
const POLICY_VERSION = 'group-policy-v2';
const stringList = value => (Array.isArray(value) ? value : value == null ? [] : [value]).map(String).map(x => x.trim()).filter(Boolean);

function normalizePolicy(options = {}) {
  return {
    botIds: [...new Set(stringList(options.botIds ?? options.bot_ids ?? (options.botId ? [options.botId] : [])))],
    botNames: [...new Set(stringList(options.botNames ?? options.bot_names ?? (options.botName ? [options.botName] : [])))],
    ownerIds: [...new Set(stringList(options.ownerIds ?? options.owner_ids ?? (options.ownerId ? [options.ownerId] : [])))],
    participantIds: [...new Set(stringList(options.participantIds ?? options.participant_ids ?? []))],
    captureAll: options.captureAll === true,
    policyVersion: String(options.policyVersion || POLICY_VERSION),
  };
}

function messageTime(message) {
  return Math.max(0, Number(message?.at || message?.ts || message?.createdAt || 0) || 0);
}

function messageActor(message) {
  return String(message?.agentId || message?.userId || message?.senderId || message?.sender?.id || '');
}

function messageRevision(message) {
  const explicit = Number(message?.revision ?? message?.rev ?? message?.version ?? 0);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  return 1 + (message?.editedAt ? 1 : 0) + (message?.revokedAt ? 1 : 0) + (message?.deletedAt ? 1 : 0);
}

function messageUpdatedAt(message) {
  return Math.max(
    Number(message?.revokedAt || 0),
    Number(message?.deletedAt || 0),
    Number(message?.editedAt || 0),
    messageTime(message),
  );
}

function quoteTargets(message) {
  const values = [];
  for (const candidate of [message?.quote, message?.replyTo, message?.reply]) {
    if (!candidate) continue;
    if (typeof candidate === 'string') { values.push({ id: candidate }); continue; }
    if (typeof candidate !== 'object') continue;
    values.push({
      id: String(candidate.senderAgentId || candidate.agentId || candidate.senderId || ''),
      name: String(candidate.senderName || candidate.name || ''),
    });
  }
  return values;
}

/** Dynamic relevance: stable bot ids first, then names; configured owners participate. */
function isRelevant(message, policy) {
  if (!message || typeof message !== 'object') return false;
  if (policy.captureAll) return true;
  const text = String(message.text || '');
  const actorId = messageActor(message);
  const botIds = new Set(policy.botIds);
  const botNames = policy.botNames.filter(Boolean);
  // 1. A bot's own message is conversation context.
  if (message.agentId && botIds.has(String(message.agentId))) return true;
  // 2. Explicitly configured bot owners participate in the shared partition.
  if (actorId && policy.ownerIds.includes(actorId)) return true;
  // 3. Name mention without an @ payload (legacy clients).
  if (botNames.some(name => text.includes(name))) return true;
  // 4. Stable ids in mention payloads.
  const mentions = [
    ...(Array.isArray(message.mentions) ? message.mentions : []),
    ...(Array.isArray(message.mentionIds) ? message.mentionIds : []),
  ];
  for (const mention of mentions) {
    const value = String(mention?.id || mention?.agentId || mention?.name || mention);
    if (botIds.has(value)) return true;
    if (mention?.name && botNames.some(name => String(mention.name).includes(name))) return true;
  }
  // 5. Reply/quote target by stable id or name.
  for (const target of quoteTargets(message)) {
    if (target.id && botIds.has(target.id)) return true;
    if (target.name && botNames.some(name => target.name.includes(name))) return true;
  }
  return false;
}

function entryText(message) {
  const actorId = messageActor(message);
  const senderName = String(message.senderName || message.sender?.name || actorId || '未知来源');
  return `[${message.agentId ? 'Bot' : '群成员'} ${senderName}] ${String(message.text || '')}`;
}

export class GroupMemoryStore {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'group-memory');
    this.groups = new Map();
  }

  #dir(groupId) {
    if (!/^[\w][\w.-]{0,119}$/.test(String(groupId)) || String(groupId).includes('..')) throw Error('Invalid group memory context');
    return path.join(this.root, hash(groupId));
  }

  #defaultManifest() {
    return { schema: SCHEMA, policy_version: POLICY_VERSION, initialized: false, cursor: { ts: 0, id: '' }, cleared_at: 0, updated_at: 0 };
  }

  #loadManifest(file) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value || value.schema !== SCHEMA) return this.#defaultManifest();
      return { ...this.#defaultManifest(), ...value, cursor: { ...this.#defaultManifest().cursor, ...(value.cursor || {}) } };
    } catch (error) {
      if (error.code === 'ENOENT') return this.#defaultManifest();
      throw error;
    }
  }

  #saveManifest(state) {
    const file = path.join(state.dir, 'manifest.json');
    const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.mkdirSync(state.dir, { recursive: true });
    try {
      fs.writeFileSync(temp, JSON.stringify(state.manifest, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  #loadTombstones(file) {
    const result = new Set();
    try {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
        const value = JSON.parse(line);
        if (value?.source_id) result.add(String(value.source_id));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return result;
  }

  #appendTombstone(state, sourceId, { reason = '', operator = '' } = {}) {
    const file = path.join(state.dir, 'tombstones.jsonl');
    fs.mkdirSync(state.dir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ source_id: String(sourceId), at: Date.now(), reason: String(reason || ''), operator: String(operator || '') }) + '\n', { mode: 0o600 });
    state.tombstones.add(String(sourceId));
  }

  #stableId(groupId, sourceId) {
    return `gm_${hash(`${groupId}\u0000${sourceId}`).slice(0, 32)}`;
  }

  #normalizeEntry(groupId, entry) {
    const sourceId = String(entry.source_id || (Array.isArray(entry.source_message_ids) && entry.source_message_ids[0]) || entry.id || '');
    const id = entry.source_id ? String(entry.id || this.#stableId(groupId, sourceId)) : this.#stableId(groupId, sourceId);
    const status = entry.status || (entry.deleted === true ? 'deleted' : entry.revoked === true ? 'revoked' : 'active');
    const text = String(entry.text || '');
    const raw = entry.raw_text !== undefined ? String(entry.raw_text) : text.replace(/^\[[^\]]*\]\s?/, '');
    return {
      ...entry,
      schema: SCHEMA,
      event: 'upsert',
      id,
      source_id: sourceId,
      source_message_ids: Array.isArray(entry.source_message_ids) && entry.source_message_ids.length ? entry.source_message_ids.map(String) : [sourceId],
      group_id: groupId,
      text,
      raw_text: raw,
      status,
      recall_excluded: status === 'active' ? entry.recall_excluded === true : true,
      revision: Number(entry.revision || 1) || 1,
      updated_at: Number(entry.updated_at || entry.created_at || 0) || 0,
    };
  }

  #isNewer(incoming, current) {
    const incomingTerminal = incoming.status === 'revoked' || incoming.status === 'deleted';
    const currentTerminal = current.status === 'revoked' || current.status === 'deleted';
    if (currentTerminal && !incomingTerminal) return false;
    if (incomingTerminal && !currentTerminal) return true;
    if (Number(incoming.revision || 0) !== Number(current.revision || 0)) return Number(incoming.revision || 0) > Number(current.revision || 0);
    return Number(incoming.updated_at || 0) >= Number(current.updated_at || 0);
  }

  state(groupId) {
    if (this.groups.has(groupId)) return this.groups.get(groupId);
    const dir = this.#dir(groupId), file = path.join(dir, 'events.jsonl'), manifestFile = path.join(dir, 'manifest.json');
    const entries = new Map();
    let hadEvents = false;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      hadEvents = raw.trim().length > 0;
      for (const line of raw.split(/\r?\n/).filter(Boolean)) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.event === 'clear') {
          for (const entry of entries.values()) {
            entry.status = 'deleted';
            entry.deleted_at = Number(event.at || Date.now());
            entry.recall_excluded = true;
          }
          continue;
        }
        if (!event || typeof event !== 'object') continue;
        const entry = this.#normalizeEntry(groupId, event);
        if (!entry.source_id) continue;
        const previous = entries.get(entry.id);
        if (!previous || this.#isNewer(entry, previous)) entries.set(entry.id, entry);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const manifest = this.#loadManifest(manifestFile);
    const tombstones = this.#loadTombstones(path.join(dir, 'tombstones.jsonl'));
    for (const entry of entries.values()) {
      if (tombstones.has(entry.source_id)) {
        entry.status = 'deleted';
        entry.recall_excluded = true;
      }
    }
    const state = { dir, file, manifestFile, entries, store: new LayeredMemoryStore(dir), dirty: true, hadEvents, manifest, tombstones };
    this.groups.set(groupId, state);
    return state;
  }

  /** Build a source record from a platform message. Revisions of the same id keep one stable source. */
  #entryFromMessage(groupId, message, policy, now = Date.now()) {
    const sourceId = String(message.id || '');
    if (!sourceId) return null;
    const actorId = messageActor(message);
    const revoked = message.revoked === true;
    const deleted = message.deleted === true;
    const status = deleted ? 'deleted' : revoked ? 'revoked' : 'active';
    const relevant = status === 'active' ? isRelevant(message, policy) : false;
    const text = entryText(message);
    const updatedAt = messageUpdatedAt(message) || now;
    return {
      event: 'upsert',
      schema: SCHEMA,
      id: this.#stableId(groupId, sourceId),
      source_id: sourceId,
      source_message_ids: [sourceId],
      group_id: groupId,
      channel_id: String(message.channelId || ''),
      sender_id: actorId,
      sender_name: String(message.senderName || message.sender?.name || actorId || ''),
      sender_kind: message.agentId ? 'bot' : 'member',
      text,
      raw_text: String(message.text || ''),
      text_hash: hash(text),
      tags: [`group:${groupId}`],
      entity_ids: actorId ? [actorId] : [],
      source: 'room',
      type: 'conversation',
      created_at: messageTime(message) || now,
      updated_at: updatedAt,
      edited_at: Number(message.editedAt || 0) || 0,
      revoked_at: Number(message.revokedAt || 0) || 0,
      deleted_at: Number(message.deletedAt || 0) || 0,
      revision: messageRevision(message),
      status,
      relevant,
      recall_excluded: status !== 'active' || !relevant,
      mentions: Array.isArray(message.mentions) ? message.mentions.map(String).slice(0, 50) : [],
      quote: message.quote && typeof message.quote === 'object' ? {
        id: String(message.quote.id || '').slice(0, 128),
        senderAgentId: String(message.quote.senderAgentId || message.quote.agentId || '').slice(0, 128),
        senderName: String(message.quote.senderName || '').slice(0, 120),
        text: String(message.quote.text || '').slice(0, 4000),
      } : null,
      // Cross-scope marker: only statements made by a Bot owner may travel between
      // that owner's private chat and the groups the Bot serves. Member words stay put.
      owner_statement: policy.ownerIds.includes(actorId),
      policy_version: policy.policyVersion,
    };
  }

  #appendEntries(state, entries) {
    if (!entries.length) return;
    fs.mkdirSync(state.dir, { recursive: true });
    fs.appendFileSync(state.file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
    for (const entry of entries) state.entries.set(entry.id, entry);
    state.dirty = true;
  }

  ingest(groupId, messages, options = {}) {
    const state = this.state(groupId);
    const policy = normalizePolicy(options);
    const added = [];
    const clearedAt = Number(state.manifest.cleared_at || 0);
    for (const message of messages) {
      if (!message?.id) continue;
      const entry = this.#entryFromMessage(groupId, message, policy);
      if (!entry) continue;
      const previous = state.entries.get(entry.id);
      // Deleted sources stay deleted when an old event is replayed.
      if (!previous && entry.status === 'active' && state.tombstones.has(entry.source_id)) continue;
      // A clear marker blocks older active sources, but not genuinely newer messages.
      if (!previous && entry.status === 'active' && clearedAt && Number(entry.created_at || 0) <= clearedAt) continue;
      // A brand-new irrelevant message never enters the group source set.
      if (!previous && entry.status === 'active' && entry.recall_excluded) continue;
      // Revocation/deletion is terminal even when the update carries empty text or lost the bot name.
      if (previous && !this.#isNewer(entry, previous)) continue;
      if (previous && previous.text === entry.text && previous.status === entry.status
        && previous.revision === entry.revision && previous.updated_at === entry.updated_at) continue;
      added.push(entry);
    }
    this.#appendEntries(state, added);
    // Advance the import cursor on live traffic so seed stays incremental instead of rescanning history.
    let maxTs = Number(state.manifest.cursor?.ts || 0);
    for (const entry of added) maxTs = Math.max(maxTs, Number(entry.created_at || 0));
    if (maxTs !== Number(state.manifest.cursor?.ts || 0)) {
      state.manifest.cursor = { ts: maxTs, id: '' };
      state.manifest.initialized = true;
      state.manifest.updated_at = Date.now();
      this.#saveManifest(state);
    }
  }

  #activeEntries(state) {
    return [...state.entries.values()].filter(entry => entry.status === 'active' && entry.recall_excluded !== true && entry.text && entry.text.trim());
  }

  access(groupId, { currentMessageId } = {}) {
    const state = this.state(groupId);
    const binding = { botId: `group-${hash(groupId).slice(0, 24)}`, ownerId: `group-${hash(groupId).slice(0, 24)}` };
    const ensure = () => {
      if (!state.dirty) return;
      state.store.reconcile(this.#activeEntries(state), binding);
      state.dirty = false;
    };
    ensure();
    const ctx = { ...binding, chatId: `group:${groupId}`,
      excludeSourceId: currentMessageId ? this.#stableId(groupId, currentMessageId) : undefined };
    return {
      store: {
        search: (q, _ctx, options) => { ensure(); return state.store.search(q, ctx, options); },
        read: (id, _ctx, options) => { ensure(); return state.store.read(id, ctx, options); },
        recall: (q, _ctx, options) => { ensure(); return state.store.recall(q, ctx, options); },
        page: (_ctx, options) => { ensure(); return state.store.page(ctx, options); },
      },
      ctx,
    };
  }

  /**
   * A06: dry-run preview for history backfill. Returns exactly which messages would be
   * imported, which are skipped and why, without writing anything.
   * The plan requires "历史补齐先生成导入预览" before any import.
   */
  seedPreview(groupId, history, options = {}) {
    const state = this.state(groupId);
    const messages = [];
    for (const [key, list] of Object.entries(history?.chats || {})) {
      const chat = key.split('\u0000')[1] || '';
      if (chat === `group:${groupId}` || chat.startsWith(`group:${groupId}:`)) messages.push(...list);
    }
    const unique = new Map();
    for (const message of messages) {
      if (!message?.id) continue;
      const id = String(message.id);
      const previous = unique.get(id);
      if (!previous || messageUpdatedAt(message) >= messageUpdatedAt(previous)) unique.set(id, message);
    }
    const sorted = [...unique.values()].sort((a, b) => messageTime(a) - messageTime(b));
    const fresh = !state.manifest.initialized;
    const cursor = Number(state.manifest.cursor?.ts || 0);
    const clearedAt = Number(state.manifest.cleared_at || 0);
    const report = { groupId, dryRun: true, fresh, cursor, cleared_at: clearedAt, total: sorted.length, import: [], skipped: [], truncated: 0, mutated: false };
    for (const message of sorted) {
      const ts = messageTime(message);
      const id = String(message.id);
      if (ts && ts <= clearedAt) { report.skipped.push({ id, at: ts, reason: 'cleared' }); continue; }
      if (!fresh && ts <= cursor) { report.skipped.push({ id, at: ts, reason: 'before_cursor' }); continue; }
      if (state.entries.has(this.#stableId(groupId, id))) { report.skipped.push({ id, at: ts, reason: 'already_imported' }); continue; }
      if (ts <= 0) { report.skipped.push({ id, at: ts, reason: 'unknown_time' }); continue; }
      report.import.push({ id, at: ts, actor: messageActor(message), text_preview: String(message.text || '').slice(0, 60) });
    }
    const LIMIT = 500;
    if (report.import.length > LIMIT) { report.truncated = report.import.length - LIMIT; report.import = report.import.slice(0, LIMIT); }
    report.summary = { import: report.import.length, skipped: report.skipped.length, truncated: report.truncated };
    return report;
  }

  /**
   * Import history with a cursor, not an empty-store sentinel.
   * Existing event files are treated as already initialized so a cleared partition cannot be re-filled
   * by an upgrade or restart. A clear marker also blocks older history.
   */
  seed(groupId, history, options = {}) {
    if (options.preview === true) return this.seedPreview(groupId, history, options);
    const state = this.state(groupId);
    const policy = normalizePolicy(options);
    const messages = [];
    for (const [key, list] of Object.entries(history?.chats || {})) {
      const chat = key.split('\u0000')[1] || '';
      if (chat === `group:${groupId}` || chat.startsWith(`group:${groupId}:`)) messages.push(...list);
    }
    // Different member perspectives represent the same source messages.
    const unique = new Map();
    for (const message of messages) {
      if (!message?.id) continue;
      const id = String(message.id);
      const previous = unique.get(id);
      if (!previous || messageUpdatedAt(message) >= messageUpdatedAt(previous)) unique.set(id, message);
    }
    const sorted = [...unique.values()].sort((a, b) => messageTime(a) - messageTime(b));
    const fresh = !state.manifest.initialized;
    if (fresh && (state.hadEvents || state.entries.size > 0)) {
      // Upgrade path: never treat an existing partition as a reason to import the full archive again.
      state.manifest.initialized = true;
      state.manifest.updated_at = Date.now();
      this.#saveManifest(state);
      return;
    }
    const cursor = Number(state.manifest.cursor?.ts || 0);
    const clearedAt = Number(state.manifest.cleared_at || 0);
    const candidates = sorted.filter(message => {
      const ts = messageTime(message);
      if (ts && ts <= clearedAt) return false;
      if (!fresh && ts <= cursor) return false;
      return true;
    });
    if (candidates.length) this.ingest(groupId, candidates, policy);
    let maxTs = cursor;
    for (const message of sorted) maxTs = Math.max(maxTs, messageTime(message));
    if (fresh || maxTs !== cursor) {
      state.manifest.initialized = true;
      state.manifest.cursor = { ts: maxTs, id: '' };
      state.manifest.updated_at = Date.now();
      this.#saveManifest(state);
    }
  }

  deleteSource(groupId, sourceId, options = {}) {
    const state = this.state(groupId);
    const id = String(sourceId || '');
    if (!id) return 0;
    let changed = 0;
    for (const entry of state.entries.values()) {
      if (entry.source_id !== id && !entry.source_message_ids.includes(id)) continue;
      if (entry.status !== 'deleted') {
        entry.status = 'deleted';
        entry.deleted_at = Date.now();
        entry.recall_excluded = true;
        changed += 1;
      }
    }
    this.#appendTombstone(state, id, options);
    state.dirty = true;
    return changed;
  }

  deleteCard(groupId, cardId, options = {}) {
    const state = this.state(groupId);
    const binding = { botId: `group-${hash(groupId).slice(0, 24)}`, ownerId: `group-${hash(groupId).slice(0, 24)}` };
    state.store.reconcile(this.#activeEntries(state), binding);
    const card = state.store.managePage(binding).cards.find(item => item.id === String(cardId));
    if (!card) return 0;
    // detail_ref.source_id is the stable entry id; tombstones use the original message id.
    const entry = state.entries.get(String(card.detail_ref.source_id));
    const sourceId = entry?.source_id || String(card.detail_ref.source_id);
    return this.deleteSource(groupId, sourceId, options);
  }

  /** Clear is a sync invalidation marker: all current cards leave the retrieval view immediately. */
  clear(groupId, options = {}) {    const state = this.state(groupId);
    const at = Date.now();
    const count = state.entries.size;
    fs.mkdirSync(state.dir, { recursive: true });
    // Multiple clears in the same millisecond must still be ordered after older messages.
    const marker = state.manifest.cleared_at >= at ? state.manifest.cleared_at + 1 : at;
    fs.appendFileSync(state.file, JSON.stringify({ event: 'clear', at: marker, reason: String(options.reason || ''), operator: String(options.operator || '') }) + '\n', { mode: 0o600 });
    for (const entry of state.entries.values()) {
      entry.status = 'deleted';
      entry.deleted_at = marker;
      entry.recall_excluded = true;
    }
    state.manifest.cleared_at = marker;
    state.manifest.initialized = true;
    state.manifest.updated_at = marker;
    this.#saveManifest(state);
    state.dirty = true;
    return count;
  }
}
