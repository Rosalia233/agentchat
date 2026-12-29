// 平台侧聊天记录。只存"这台账号看得见的那份"（谁跟自己的 Bot 说了什么），
// 用来在 Agent Chat 里上下翻滚回看；Bot 的完整记忆仍然只在它自己的 QQA 数据目录里。
import fs from 'node:fs';
import path from 'node:path';

const MAX_PER_CHAT = 800;

function historyAttachment(value) {
  if (!value || !value.url) return null;
  return { kind: ['video','audio','file'].includes(value.kind) ? value.kind : 'image', url: String(value.url), name: String(value.name || '').slice(0,120), size: Math.max(0,Math.min(Number(value.size)||0,200*1024*1024)), width: Number(value.width)||0, height: Number(value.height)||0, duration: Math.min(600,Math.max(0,Number(value.duration)||0)) };
}

function redactRevoked(item) {
  item.text = '';
  delete item.innerThought;
  item.attachment = null;
  delete item.attachments;
  item.quote = null;
}

export class HistoryStore {
  #saveEpoch = 0;
  #writeSeq = 0;
  #writingAsync = false;

  constructor(file) {
    this.file = file;
    // 分片目录：<file>.d/ ，每个会话一个 json。
    // 原来每次消息都同步写整个 43MB 文件，事件循环卡几百毫秒 —— 分成小文件后只写改动的那个。
    this.dir = `${file}.d`;
    this.timer = null;
    this.dirty = new Set();
    this.cacheRevision = 0;
    this.chatRevisions = new Map();
    this.chatsByUser = new Map();
    this.writing = false;
    const data = this.#load();
    const rawChats = data.chats && typeof data.chats === 'object' ? data.chats : {};
    this.chatsByUser = new Map();
    this.chats = new Proxy(rawChats, {
      set: (target, prop, value) => {
        target[prop] = value;
        if (typeof prop === 'string') this.#indexKey(prop);
        return true;
      },
      deleteProperty: (target, prop) => {
        const ok = delete target[prop];
        if (typeof prop === 'string') this.#unindexKey(prop);
        return ok;
      },
    });
    this.#migrateIfNeeded();
    for (const [key, messages] of Object.entries(rawChats)) {
      this.#indexKey(key);
      if (!Array.isArray(messages)) continue;
      for (const item of messages) {
        if (!item.revoked || (!item.text && !item.attachment && !item.attachments && !item.quote)) continue;
        redactRevoked(item);
        this.dirty.add(key);
      }
    }
    if (this.dirty.size) this.#saveSoon();
  }
  #indexKey(key) {
    const sep = key.indexOf('\u0000');
    if (sep <= 0) return;
    const userId = key.slice(0, sep);
    let set = this.chatsByUser.get(userId);
    if (!set) {
      set = new Set();
      this.chatsByUser.set(userId, set);
    }
    set.add(key);
  }
  #unindexKey(key) {
    const sep = key.indexOf('\u0000');
    if (sep <= 0) return;
    const userId = key.slice(0, sep);
    const set = this.chatsByUser.get(userId);
    if (!set) return;
    set.delete(key);
    if (!set.size) this.chatsByUser.delete(userId);
  }
  #load() {
    // 优先读分片目录；没有就退回老的单体文件。
    try {
      if (fs.existsSync(this.dir)) {
        const chats = {};
        for (const name of fs.readdirSync(this.dir)) {
          if (!name.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
            const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.messages) ? raw.messages : []);
            if (!list.length) continue;
            const key = raw?.__chatKey || name.replace(/\.json$/, '');
            chats[key] = list;
          } catch (shardErr) {
            console.error('[history] 跳过损坏分片:', name, shardErr?.message || shardErr);
          }
        }
        return { version: 1, chats };
      }
    } catch (error) {
      console.error('[history] 读分片失败，尝试旧文件:', error.message);
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch { /* 第一次运行，空记录 */ }
    return { version: 1, chats: {} };
  }
  #key(userId, chat) { return `${userId}\u0000${chat}`; }

  /** 会话 key 变成安全文件名：hash 一下，避免路径里出现奇怪字符。 */
  #fileName(key) {
    let hash = 0;
    for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) | 0;
    const safe = key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    return `${safe}-${(hash >>> 0).toString(36)}.json`;
  }

  /** 老的单体文件 → 分片目录。只做一次，原文件留着当备份。 */
  #migrateIfNeeded() {
    try {
      if (fs.existsSync(this.dir)) return;
      const keys = Object.keys(this.chats);
      if (!keys.length) { fs.mkdirSync(this.dir, { recursive: true }); return; }
      fs.mkdirSync(this.dir, { recursive: true });
      for (const key of keys) {
        const list = this.chats[key];
        if (!Array.isArray(list) || !list.length) continue;
        fs.writeFileSync(path.join(this.dir, this.#fileName(key)), JSON.stringify({ __chatKey: key, messages: list }), 'utf8');
      }
      // 成功后把旧文件改名，保留一份备份
      if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.pre-shard.bak`);
      console.log(`[history] 已迁移到分片存储：${keys.length} 个会话`);
    } catch (error) {
      console.error('[history] 分片迁移失败，继续用内存数据:', error.message);
    }
  }
  #saveSoon() {
    this.cacheRevision++;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#saveAsync().catch(() => {});
    }, 300);
    this.timer.unref?.();
  }
  async #saveAsync() {
    if (this.#writingAsync || !this.dirty.size) return;
    this.#writingAsync = true;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      while (this.dirty.size) {
        const myEpoch = this.#saveEpoch;
        const keys = [...this.dirty];
        this.dirty.clear();
        for (const key of keys) {
          if (myEpoch !== this.#saveEpoch) {
            this.dirty.add(key);
            continue;
          }
          const list = this.chats[key];
          if (!Array.isArray(list)) continue;
          const target = path.join(this.dir, this.#fileName(key));
          const temp = `${target}.${process.pid}.${++this.#writeSeq}.tmp`;
          try {
            const payload = JSON.stringify({ __chatKey: key, messages: list });
            await fs.promises.writeFile(temp, payload, 'utf8');
            if (myEpoch !== this.#saveEpoch) {
              await fs.promises.unlink(temp).catch(() => {});
              continue;
            }
            await fs.promises.rename(temp, target);
          } catch (err) {
            await fs.promises.unlink(temp).catch(() => {});
            this.dirty.add(key);
            console.error('[history] 异步保存失败:', err?.message || err);
          }
        }
      }
    } finally {
      this.#writingAsync = false;
    }
  }
  #save() {
    if (this.writing) return false;
    this.#saveEpoch += 1;
    const keys = [...this.dirty];
    this.dirty.clear();
    if (!keys.length) return true;
    this.writing = true;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      for (const key of keys) {
        const list = this.chats[key];
        if (!Array.isArray(list)) continue;
        const target = path.join(this.dir, this.#fileName(key));
        const temp = `${target}.${process.pid}.${++this.#writeSeq}.tmp`;
        // 每条都带 chatKey（不影响前端字段，只用于分片识别）
        try {
          fs.writeFileSync(temp, JSON.stringify({ __chatKey: key, messages: list }), 'utf8');
          fs.renameSync(temp, target);
        } catch (fileErr) {
          try { fs.unlinkSync(temp); } catch {}
          throw fileErr;
        }
      }
      return true;
    } catch (error) {
      console.error('[history] 保存失败:', error.message);
      // 写失败就放回去，下次重试
      for (const key of keys) this.dirty.add(key);
      return false;
    } finally {
      this.writing = false;
    }
  }

  /** 标记某个会话需要落盘。 */
  #touch(key) {
    this.dirty.add(key);
    this.chatRevisions.set(key, (this.chatRevisions.get(key) || 0) + 1);
    this.#saveSoon();
  }
  getChatRevision(userId, chat, also = []) {
    const uid = String(userId || '');
    const keys = [this.#key(uid, chat)];
    for (const extra of Array.isArray(also) ? also : []) {
      if (extra && extra !== chat) keys.push(this.#key(uid, extra));
    }
    return keys.map((k) => this.chatRevisions.get(k) || 0).join(':');
  }
  append(userId, chat, entry) {
    const key = this.#key(userId, chat);
    if (!this.chats[key]) {
      this.chats[key] = [];
      this.#indexKey(key);
    }
    const list = this.chats[key];
    const id = String(entry.id || '');
    if (id && list.some((item) => item.id === id)) return null;
    const attachments = Array.isArray(entry.attachments) ? entry.attachments.map(historyAttachment).filter(Boolean).slice(0,30) : [];
    const innerThought = typeof entry.innerThought === 'string' ? entry.innerThought.trim().slice(0, 220) : '';
    const item = {
      id: id || `h-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Number(entry.ts) || Date.now(),
      fromMe: entry.fromMe === true,
      senderName: String(entry.senderName || ''),
      // 说话人的账号 id：群聊里点开头像看资料就靠它（只存 id，不存 QQ 之类的隐私）。
      senderId: String(entry.senderId || ''),
      senderAvatar: String(entry.senderAvatar || ''),
      agentId: String(entry.agentId || ''),
      text: String(entry.text || ''),
      ...(innerThought ? { innerThought } : {}),
      attachment: historyAttachment(entry.attachment) || attachments[0] || null,
      attachments: attachments.length > 1 ? attachments : undefined,
      mentions: Array.isArray(entry.mentions) ? entry.mentions.map(String).slice(0, 50) : [],
      quote: entry.quote?.id ? { id: String(entry.quote.id), senderId: String(entry.quote.senderId || ''), senderName: String(entry.quote.senderName || ''), text: String(entry.quote.text || '').slice(0,4000), attachment: entry.quote.attachment || null } : null,
      editedAt: 0,
      revoked: false
    };
    list.push(item);
    if (list.length > MAX_PER_CHAT) list.splice(0, list.length - MAX_PER_CHAT);
    this.#touch(key);
    return item;
  }
  find(userId, chat, id) {
    const item = this.#find(userId, chat, id);
    return item ? { ...item } : null;
  }
  #find(userId, chat, id) {
    const list = this.chats[this.#key(userId, chat)] || [];
    return list.find((item) => String(item.id) === String(id)) || null;
  }
  completeAttachments(userId, chat, id, senderId, uploaded) {
    const item = this.#find(userId, chat, id);
    if (!item || item.revoked || item.senderId !== senderId) return null;
    const previous = item.attachments?.length ? item.attachments : [item.attachment].filter(Boolean);
    const pending = previous.filter(attachment => attachment.url.startsWith('blob:')).length;
    if (!pending) return item;
    if (uploaded.length > pending) throw new Error('上传结果超过待回填的附件数量');
    const replacements = uploaded.map(historyAttachment);
    const next = previous.map(attachment => attachment.url.startsWith('blob:') ? replacements.shift() : attachment).filter(Boolean);
    item.attachment = next[0] || null;
    item.attachments = next.length > 1 ? next : undefined;
    this.#touch(this.#key(userId, chat));
    return item;
  }
  // 改自己说过的话：只动平台这份显示记录，Bot 那边的记忆不会被改。
  edit(userId, chat, id, text) {
    const item = this.#find(userId, chat, id);
    if (!item) throw new Error('找不到这条消息');
    if (!item.fromMe) throw new Error('只能修改自己发的消息');
    if (item.revoked) throw new Error('这条消息已经撤回了');
    const next = String(text || '').trim().slice(0, 4000);
    if (!next) throw new Error('消息不能为空');
    item.text = next;
    item.editedAt = Date.now();
    this.#touch(this.#key(userId, chat));
    return item;
  }
  // 撤回：不删记录，只标成"已撤回"——她记得的事不能被平台抹掉，
  // 这里只是让界面上不再显示原文。两分钟的限制在服务端算，客户端改时间也没用。
  /**
   * 撤回消息。
   * @param {string} userId 操作者
   * @param {string} chat   会话 key
   * @param {string} id     消息 id
   * @param {object} options { asAdmin: boolean, operatorName: string }
   *   asAdmin = 群主/管理员撤回群友的消息：跳过"只能撤自己"和"两分钟"限制，
   *   并在返回值里带上 revokedBy 方便客户端显示"被管理员撤回"。
   */
  revoke(userId, chat, id, options = {}) {
    const item = this.#find(userId, chat, id);
    if (!item) throw new Error('找不到这条消息');
    const asAdmin = options.asAdmin === true;
    const asPeerSync = options.asPeerSync === true;
    if (!item.fromMe && !asAdmin && !asPeerSync) throw new Error('只能撤回自己发的消息');
    // 管理员撤回不受两分钟限制（群主要能清理历史里的脏消息）；对端同步已完成发起方校验
    if (!item.revoked && !asAdmin && !asPeerSync && Date.now() - Number(item.ts) > 2 * 60 * 1000) {
      throw new Error('超过两分钟的消息不能撤回');
    }
    options.beforeRevoke?.();
    if (item.revoked) return item;
    item.revoked = true;
    redactRevoked(item);
    item.revokedAt = Date.now();
    // 管理员撤回别人的消息 → 标记（撤回自己的或对端同步不标）
    if (asAdmin && options.byAdmin !== false) {
      const operatorId = String(options.operatorId || '');
      const authorId = String(item.senderId || '');
      if (!authorId || authorId !== operatorId) {
        item.revokedBy = String(options.operatorName || '管理员');
        item.revokedByAdmin = true;
      }
    }
    this.#touch(this.#key(userId, chat));
    return item;
  }

  /** 群主/管理员撤回：把同一个消息 id 在所有群成员的记录里都改成已撤回。 */
  revokeForUsers(userIds, chat, id, options = {}) {
    const results = [];
    const groupChat = chat.startsWith('group:') ? chat.split(':').slice(0, 2).join(':') : '';

    for (const userId of userIds) {
      const chats = [chat];
      if (groupChat && groupChat !== chat) chats.push(groupChat);
      if (groupChat === chat) {
        const prefix = this.#key(userId, chat) + ':';
        for (const key of this.chatsByUser.get(String(userId)) || []) {
          if (key.startsWith(prefix)) chats.push(key.slice(String(userId).length + 1));
        }
      }
      for (const realChat of chats) {
        const item = this.#find(userId, realChat, id);
        if (!item || (options.ownOnly && !item.fromMe)) continue;
        if (options.senderId && item.senderId !== options.senderId) continue;
        results.push({ userId, chat: realChat, item: this.revoke(userId, realChat, id, options) });
      }
    }
    return results;
  }

  flush() { return this.#save(); }
  // 翻页用「这条消息之前」当游标。只按时间戳会漏：同一毫秒发的几条会被 < 一刀切掉，
  // 所以优先用 id 定位，找不到再退回时间戳。
  // also：额外会话 key，一起并进来读。频道分组上线后老记录还留在 group:<groupId> 下面，
  // 读默认频道时把那份并进来 —— 只读不改，谁的记录都没丢。
  page(userId, chat, { before = 0, beforeId = '', limit = 50, also = [] } = {}) {
    let list = this.chats[this.#key(userId, chat)] || [];
    const extras = (Array.isArray(also) ? also : []).filter((key) => key && key !== chat);
    if (extras.length) {
      const merged = list.slice();
      for (const key of extras) {
        const extra = this.chats[this.#key(userId, key)];
        if (Array.isArray(extra) && extra.length) merged.push(...extra);
      }
      merged.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
      list = merged;
    }
    let filtered = list;
    if (beforeId) {
      const index = list.findIndex((item) => String(item.id) === String(beforeId));
      if (index >= 0) filtered = list.slice(0, index);
      else if (before > 0) filtered = list.filter((item) => Number(item.ts) < before);
    } else if (before > 0) {
      filtered = list.filter((item) => Number(item.ts) < before);
    }
    const size = Math.min(200, Math.max(1, Number(limit) || 50));
    const messages = filtered.slice(-size);
    return { messages, hasMore: filtered.length > messages.length };
  }
  /**
   * 聊天记录检索：按类型 / 关键词查当前会话，空会话查本账户全部记录。
   * 只读本地历史，不动 Bot 的记忆。type 用 all|text|image|video|audio|link|file。
   */
  search(userId, chat, { type = 'all', keyword = '', limit = 200, offset = 0, also = [] } = {}) {
    const prefix = this.#key(userId, '');
    const keys = chat ? [...new Set([chat, ...also.filter(Boolean)])]
      : [...(this.chatsByUser.get(String(userId)) || [])].map((key) => key.slice(prefix.length));
    const word = String(keyword || '').trim().toLowerCase();
    const kindOf = (item) => {
      const att = item.attachment || null;
      if (att?.kind === 'file' || (att?.url && String(att.url).startsWith('/files/'))) return 'file';
      if (att?.kind === 'video') return 'video';
      if (att?.kind === 'audio') return 'audio';
      if (att?.kind === 'image') return 'image';
      // 纯文字里的链接也算"链接"类，QQ 的聊天记录也这么分。
      if (/https?:\/\/[^\s]+/i.test(String(item.text || ''))) return 'link';
      return 'text';
    };
    const rows = [];
    for (const key of keys) for (const item of this.chats[prefix + key] || []) {
      if (item.revoked) continue;
      if (type && type !== 'all' && kindOf(item) !== type) continue;
      if (word) {
        const haystack = [item.text, item.senderName, item.attachment?.name].filter(Boolean).join(' ').toLowerCase();
        if (!haystack.includes(word)) continue;
      }
      rows.push({ item, key });
    }
    const size = Math.min(500, Math.max(1, Number(limit) || 200));
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    rows.sort((a, b) => (Number(a.item.ts) || 0) - (Number(b.item.ts) || 0)).reverse();
    const messages = rows.slice(start, start + size).map(({ item, key }) => chat ? item : { ...item, chat: key });
    return { messages, total: rows.length };
  }
  // 左侧列表要显示"最后一句"，不然重启后每个会话都只剩名字。
  summaries(userId) {
    const prefix = `${userId}\u0000`;
    const result = {};
    for (const key of this.chatsByUser.get(String(userId)) || []) {
      const list = this.chats[key];
      if (!list || !list.length) continue;
      const last = list[list.length - 1];
      const attachment = last.attachment;
      result[key.slice(prefix.length)] = {
        text: last.revoked
          ? (last.revokedByAdmin ? '[消息已被管理员撤回]' : '[消息已撤回]')
          : (last.text || (attachment?.kind === 'video' ? '[视频]' : attachment?.kind === 'audio' ? '[语音]' : attachment?.url ? '[图片]' : '')),
        at: Number(last.ts) || 0,
        channelId: last.channelId || '',
        channelName: last.channelName || ''
      };
    }
    return result;
  }
  clear(userId, chat) {
    const key = this.#key(userId, chat);
    delete this.chats[key];
    // 清空 = 写一个空数组覆盖，不然旧分片还在磁盘上
    this.chats[key] = [];
    this.#touch(key);
    return true;
  }
  close() {
    clearTimeout(this.timer);
    this.timer = null;
    this.#save();
  }
}
