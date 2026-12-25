// Agent Chat 的平台会话载体。平台只负责投递，历史与记忆仍由本地 QQA 存储。
import crypto from 'node:crypto';
import { cleanMessageText } from './util.js';

export function createWebChatService({ store, orchestrator, emit = null } = {}) {
  const activeWebChats = new Set();
  // ── 入站合批（2026-10-30）──────────────────────────────────────────────
  // 平台会把一条长消息拆成几帧发（换行、图片先说一句再补图），以前的实现是
  // 每帧都调一次 onIncoming —— 她会被叫起来好几次，模型排队、每条都答一遍，
  // 又慢又像失忆。这里半天窗口内只唤醒一次，醒来时历史里已经躺着全部新消息。
  const wakeQueue = new Map(); // chatKey -> { timer, count }
  const WAKE_WINDOW_MS = 450;
  function scheduleWake(chatKey) {
    const key = String(chatKey);
    const existing = wakeQueue.get(key);
    if (existing) { existing.count += 1; return; }
    const item = { count: 1, timer: null };
    item.timer = setTimeout(() => {
      wakeQueue.delete(key);
      try { orchestrator.onIncoming(key); } catch { /* 唤醒失败不能让入站路径炸掉 */ }
    }, WAKE_WINDOW_MS);
    item.timer.unref?.();
    wakeQueue.set(key, item);
  }
  function clearWakeQueue() {
    for (const item of wakeQueue.values()) { try { clearTimeout(item.timer); } catch { /* ignore */ } }
    wakeQueue.clear();
  }
  // 群聊按频道分会话（Discord 式分组）：默认频道沿用老的 group:web_<群>，
  // 别的频道加 `:_<频道>` 后缀 —— 老会话的文件名和历史一条都不用动。
  const keyFor = ({ kind = 'private', userId = 'owner', groupId = '', agentId = '', channelId = '' } = {}) => {
    if (kind !== 'group') return `private:web_${String(userId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)}${agentId ? `_bot_${String(agentId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}` : ''}`;
    const base = `group:web_${String(groupId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)}`;
    const channel = String(channelId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
    return channel ? `${base}:_${channel}` : base;
  };
  // 群名片缓存：只在内存里，重启后第一条群消息又会带上，不需要落盘。
  // 她的记忆和历史都还在自己的 store 里，这里只是"这个群有哪些人"的展示信息。
  const groupContexts = new Map();
  function rememberGroupContext(chatKey, { groupName, groupRoster, groupBots, ownerId, ownerName, groupOwnerId, groupOwnerName, channelId, channelName } = {}) {
    const prev = groupContexts.get(chatKey) || {};
    const next = {
      groupName: String(groupName || prev.groupName || '').slice(0, 120),
      channelId: String(channelId ?? prev.channelId ?? '').slice(0, 40),
      channelName: String(channelName ?? prev.channelName ?? '').slice(0, 60),
      ownerId: String(ownerId || prev.ownerId || '').slice(0, 80),
      ownerName: String(ownerName || prev.ownerName || '').slice(0, 120),
      groupOwnerId: String(groupOwnerId || prev.groupOwnerId || '').slice(0, 80),
      groupOwnerName: String(groupOwnerName || prev.groupOwnerName || '').slice(0, 120),
      roster: Array.isArray(groupRoster) && groupRoster.length
        ? groupRoster.filter((m) => m && m.id).slice(0, 2000).map((m) => ({ id: String(m.id).slice(0, 80), name: String(m.name || m.id).slice(0, 120) }))
        : (prev.roster || []),
      bots: Array.isArray(groupBots) && groupBots.length
        ? groupBots.slice(0, 50).map((b) => ({ id: String(b.id || '').slice(0, 80), name: String(b.name || 'Agent').slice(0, 120), ownerId: String(b.ownerId || '').slice(0, 80), ownerName: String(b.ownerName || '').slice(0, 120) }))
        : (prev.bots || [])
    };
    groupContexts.set(chatKey, next);
    // 同一个群的所有频道共享"这个群叫什么、群主是谁、都有谁"——频道只是分区，
    // 认人的信息是群级的。切到还没有人说过话的新频道时也要能认出主人。
    // 群级副本不带 channelId/channelName：那两个字段只属于具体某条会话。
    const baseKey = String(chatKey).split(':_')[0];
    if (baseKey !== chatKey) groupContexts.set(baseKey, { ...next, channelId: '', channelName: '' });
    // 落盘：主动开口（她先说话）时内存里可能还没有这条群消息，得从存档认人。
    try { store.setChatContext?.(chatKey, next); } catch { /* 落盘失败不影响收消息 */ }
    return next;
  }
  const descriptorFor = (key) => {
    const [kind, ...rest] = String(key).split(':');
    const id = rest.join(':');
    if (kind === 'group') {
      // group:web_<群>[: _<频道>] —— 频道后缀要原样交回去，回复才知道落哪个区。
      const [base, ...tail] = id.replace(/^web_/, '').split(':_');
      return { kind, groupId: base, channelId: tail.join(':_') };
    }
    const match = /^web_(.+?)_bot_([a-zA-Z0-9_-]+)$/.exec(id);
    return match ? { kind: 'private', userId: match[1], agentId: match[2] } : { kind: 'private', userId: id.replace(/^web_/, '') };
  };
  return {
    botName: 'Agent Chat',
    chatKeyFor: (userId) => keyFor({ userId }),
    keyFor,
    descriptorFor,
    isWebChatKey: (key) => activeWebChats.has(String(key)),
    history({ userId = 'owner', groupId = '', agentId = '', kind = 'private', channelId = '', limit = 500 } = {}) {
      return store.recent(keyFor({ userId, groupId, agentId, kind, channelId }), { limit: Math.min(5000, Math.max(1, Number(limit) || 500)) }).map((m) => ({ id: m.id, role: m.self ? 'assistant' : 'user', content: m.text, at: m.ts, senderName: m.senderName }));
    },
    /** 退出前把还没醒的会话放掉，别留悬着的定时器。 */
    close() { clearWakeQueue(); },
    clearChat({ kind = 'private', userId = 'owner', groupId = '', agentId = '', channelId = '' } = {}) {
      const chatKey = keyFor({ kind, userId, groupId, agentId, channelId });
      const pending = wakeQueue.get(chatKey);
      if (pending) {
        try { clearTimeout(pending.timer); } catch { /* ignore */ }
        wakeQueue.delete(chatKey);
      }
      store.clearChat?.(chatKey);
      if (kind !== 'group' && agentId) {
        const legacyKey = keyFor({ kind: 'private', userId, agentId: '' });
        const legacyPending = wakeQueue.get(legacyKey);
        if (legacyPending) {
          try { clearTimeout(legacyPending.timer); } catch { /* ignore */ }
          wakeQueue.delete(legacyKey);
        }
        store.clearChat?.(legacyKey);
      }
      emit?.('chat-update', chatKey);
      return { ok: true, chatKey };
    },
    /** 供自检/调试看有没有积压（不需要就不调）。 */
    pendingWakes: () => wakeQueue.size,
    /** 这个群叫什么、都有谁 —— 给 prompt 层拼「本群的人」用。 */
    groupContext: (chatKey) => groupContexts.get(String(chatKey)) || null,
    /** 重启后也能认出主人：内存没有就回落到存档里的会话上下文。 */
    contextFor(chatKey) {
      const key = String(chatKey);
      const own = groupContexts.get(key) || (() => { try { return store.getChatContext?.(key) || null; } catch { return null; } })();
      if (own) return own;
      // 新频道还没人说过话：退到同群的上下文（群名/群主/主人是群级的）。
      const baseKey = key.split(':_')[0];
      if (baseKey !== key) return groupContexts.get(baseKey) || (() => { try { return store.getChatContext?.(baseKey) || null; } catch { return null; } })();
      return null;
    },
    // mentioned=false：群里没被 @，消息照存（不丢记忆），但不叫醒她接话。
    // muted=true：被群主禁言，只能看不能说。
    // groupRoster/groupBots/groupName/ownerId/ownerName：群里"都有谁"的公开名单。
    //   她被别人拉进群时，得知道这个群叫什么、群里还有谁、自己的主人是谁 ——
    //   否则她只看到一句没头没尾的话，认不出说话的人是主人还是陌生人。
    //   名单只写进会话上下文（meta），不碰她的记忆与历史条数。
    receive({ kind = 'private', userId = 'owner', groupId = '', agentId = '', text, senderName = 'Nono', messageId = null, attachment = null, mentioned = true, muted = false, fromAgent = false, senderAgentId = '', groupRoster = null, groupBots = null, groupName = '', ownerId = '', ownerName = '', senderIsOwner = null, groupOwnerId = '', groupOwnerName = '', channelId = '', channelName = '' } = {}) {
      const content = cleanMessageText(String(text ?? '').trim());
      const hasAttachment = Boolean(attachment?.url);
      if (!content && !hasAttachment) throw new Error('消息不能为空');
      if (content.length > 4000) throw new Error('消息过长（最多 4000 字）');
      const chatKey = keyFor({ kind, userId, groupId, agentId, channelId });
      activeWebChats.add(chatKey);
      if (kind === 'group') rememberGroupContext(chatKey, { groupName, groupRoster, groupBots, ownerId, ownerName, groupOwnerId, groupOwnerName, channelId, channelName });
      else if (ownerId || ownerName) {
        // 私聊也要记住"这是我主人"——主动开口时同样认人。
        const ctx = { ownerId: String(ownerId || userId), ownerName: String(ownerName || senderName || userId).slice(0, 120) };
        groupContexts.set(chatKey, { ...(groupContexts.get(chatKey) || {}), ...ctx });
        try { store.setChatContext?.(chatKey, ctx); } catch { /* ignore */ }
      }
      const media = hasAttachment ? [{ kind: ['video', 'audio'].includes(attachment.kind) ? attachment.kind : 'image', url: String(attachment.url), file: '', summary: '' }] : [];
      // 群里别的 Bot 说的话要标成 agent:<id>，否则会被当成"主人说的"，她就分不清谁在说话。
      const senderId = fromAgent ? `agent:${senderAgentId || senderName}` : String(userId);
      const isOwner = !fromAgent && (senderIsOwner === true || (ownerId ? String(userId) === String(ownerId) : false));
      const entry = store.appendIncoming(chatKey, { mid: messageId || `web-${crypto.randomUUID()}`, ts: Date.now(), senderId, senderName: String(senderName || userId), text: content || (attachment.kind === 'video' ? '[视频]' : attachment.kind === 'audio' ? '[语音]' : '[图片]'), ...(media.length ? { media } : {}), owner: isOwner });
      emit?.('chat-update', chatKey);
      if (mentioned && !muted) scheduleWake(chatKey);
      return { ok: true, chatKey, muted, mentioned, message: { id: entry.id, role: 'user', content: entry.text, at: entry.ts } };
    }
  };
}
