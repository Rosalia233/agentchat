// 每个会话（group:xxx / private:xxx）一个不断增长的 JSON 消息存储。
// 这是新架构的核心数据结构：模型不携带对话历史，每次运行都从这里拼接"过去状态"。
//
// 条目格式：
// {
//   id:        本地递增序号（自 1 起，同群唯一，用于 UI 定位）
//   mid:       QQ 消息 id（可为负数；自己主动发送的本地记录可能没有）
//   ts:        时间戳毫秒
//   senderId:  QQ 号（自己发送的为 selfId）
//   senderName:群名片/昵称（自己发送的为 botName）
//   text:      解析后的纯文本（[图片] 等占位符已内联）
//   self:      是否是机器人自己发的
//   read:      已读状态（运行开始时批量置 true）
//   reply:     可选 { sender, text }：该消息引用/回复的对象摘要
//   media:     可选 [{ kind, url, file, faceId, summary }] 原始媒体定位信息
// }
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { cleanDisplayName, cleanMessageText } from './util.js';

const MESSAGES_DIR = path.join(DATA_DIR, 'messages');

function chatFile(chatKey) {
  // chatKey 形如 group:123 / private:456
  const safe = String(chatKey).replace(/[^a-z0-9_]/gi, '_');
  return path.join(MESSAGES_DIR, `${safe}.json`);
}

/**
 * 存档里的老消息也清洗一遍（OneBot 给的群名片可能带控制字符/二进制残渣）。
 * 只改内存，dirty 时由调用方落盘 —— 见 #state()。
 */
function cleanState(state) {
  let changed = false;
  for (const m of state.messages || []) {
    if (m.self) continue;
    const name = cleanDisplayName(m.senderName, m.senderId);
    if (name !== m.senderName) { m.senderName = name; changed = true; }
    const text = clampText(cleanMessageText(m.text));
    if (text !== m.text) { m.text = text; changed = true; }
  }
  return changed;
}

/// 单条消息文本的硬上限：一条巨型消息（长文/日志粘贴）能顶爆体积闸，所以入口就截。
/// 2000 字 ≈ 6KB UTF-8，正常聊天（≤60 字）完全碰不到；超了多半是被粘进来的整篇东西。
const MAX_ENTRY_CHARS = 2000;

/** 单条消息的字节估算：文本 UTF-8 字节 + 每条 ~160B 的字段/JSON 结构开销。 */
function entryBytes(m) {
  const text = String(m?.text ?? '');
  return Buffer.byteLength(text, 'utf8') + 160;
}
function estimateBytes(messages) {
  let n = 0;
  for (const m of messages || []) n += entryBytes(m);
  return n;
}

/** 超长文本入库前截断（保留头部，尾部标记），避免单条把整个档顶爆。 */
function clampText(text) {
  const s = String(text ?? '');
  if (s.length <= MAX_ENTRY_CHARS) return s;
  return `${s.slice(0, MAX_ENTRY_CHARS)}…（超长已截断，原 ${s.length} 字）`;
}

function loadChat(chatKey) {
  try {
    let text = fs.readFileSync(chatFile(chatKey), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.messages)) {
      parsed.dirtyOnLoad = cleanState(parsed);
      return parsed;
    }
  } catch { /* 新会话 */ }
  return { chatKey, nextLocalId: 1, messages: [] };
}

function saveChat(state) {
  fs.mkdirSync(MESSAGES_DIR, { recursive: true });
  const tmp = `${chatFile(state.chatKey)}.${process.pid}.tmp`;
  delete state.dirtyOnLoad;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
  const target = chatFile(state.chatKey);
  try {
    fs.renameSync(tmp, target);
    return;
  } catch (error) {
    // Windows 上 rename 偶发 EPERM（杀软/索引器正开着这个文件）—— 实测一年里会遇到几次，
    // 而这一次失败会**直接丢掉一条已发出的消息**（2026-09-11 22:51 那条「唔…那我刚才白怼了」）。
    // 兜底：等一下重试，还不行就退化成"直接覆盖写"（失去原子性，但总比丢消息强）。
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
      fs.renameSync(tmp, target);
      return;
    } catch { /* 继续兜底 */ }
    try {
      fs.copyFileSync(tmp, target);
      fs.rmSync(tmp, { force: true });
    } catch (e2) {
      console.error(`[store] 保存 ${target} 失败：${String(e2?.message ?? e2)}（原始错误 ${String(error?.message ?? error)}）`);
      throw e2;
    }
  }
}

export class ChatStore {
  /**
   * @param {number} maxPerChat      每会话最多保留几条（0 = 不限）
   * @param {number} maxBytesPerChat 每会话文件体积上限（字节；0 = 不限）
   *
   * CHATLOG-CAP（2026-09-15）：此前 maxMessagesPerChat=0（不限）→ 桐子那个大群攒到 **8.12 MB / 26847 条**，
   * 只涨不降。现在两把闸一起用：条数管"多少句"、字节管"多大"（一条巨型消息能顶爆条数闸）。
   * 上限不是随便定的，见 DEFAULT 注释里的取值依据。
   */
  constructor(maxPerChat = 0, maxBytesPerChat = 0) {
    this.maxPerChat = Math.max(0, Number(maxPerChat) || 0);
    this.maxBytesPerChat = Math.max(0, Number(maxBytesPerChat) || 0);
    this.chats = new Map(); // chatKey -> state
  }

  setMaxPerChat(cap) {
    this.maxPerChat = Math.max(0, Number(cap) || 0);
  }

  setMaxBytesPerChat(bytes) {
    this.maxBytesPerChat = Math.max(0, Number(bytes) || 0);
  }

  #state(chatKey) {
    if (!this.chats.has(chatKey)) {
      const st = loadChat(chatKey);
      const dropped = this.#trim(st);           // 载入就裁：不然 8 MB 的旧档要等到"下一条消息"才缩
      this.chats.set(chatKey, st);
      // 载入时清洗过老数据 / 裁过 → 立刻落盘一次，别等到下次写入（否则每次启动都白洗一遍）
      if (st.dirtyOnLoad || dropped) saveChat(st);
    }
    return this.chats.get(chatKey);
  }

  /** 本地聊天记录的保留策略（给面板/体检脚本看）。 */
  retention() {
    return { maxPerChat: this.maxPerChat, maxBytesPerChat: this.maxBytesPerChat };
  }

  /** 每个会话现在有多少条 / 多大（估算，按 UTF-8 字节 + 每条 160B 结构开销）。 */
  stats() {
    const out = [];
    for (const [chatKey, st] of this.chats) {
      const bytes = estimateBytes(st.messages);
      const last = st.messages[st.messages.length - 1];
      out.push({
        chatKey, count: st.messages.length, bytes,
        oldestTs: st.messages[0]?.ts ?? 0, newestTs: last?.ts ?? 0
      });
    }
    return out.sort((a, b) => b.bytes - a.bytes);
  }

  listChats() {
    // 从磁盘文件名还原（group_123.json -> group:123），已加载的直接带上
    try {
      const files = fs.readdirSync(MESSAGES_DIR).filter((f) => /^(group|private)_\d+\.json$/.test(f));
      for (const f of files) {
        const m = /^(group|private)_(\d+)\.json$/.exec(f);
        if (m) this.#state(`${m[1]}:${m[2]}`);
      }
    } catch { /* 目录不存在 */ }
    return [...this.chats.keys()];
  }

  getChatMeta(chatKey) {
    const st = this.#state(chatKey);
    const unread = st.messages.filter((m) => !m.read).length;
    const last = st.messages[st.messages.length - 1] || null;
    return { chatKey, total: st.messages.length, unread, lastTs: last?.ts ?? 0, lastText: last?.text ?? '' };
  }

  /**
   * 会话级身份上下文（谁是我的主人 / 这个群叫什么 / 群主是谁）。
   * 只存公开名册，不碰消息与记忆条数；落盘是为了重启后、主动开口时也认得出主人。
   */
  setChatContext(chatKey, patch = {}) {
    const st = this.#state(chatKey);
    const prev = st.context && typeof st.context === 'object' ? st.context : {};
    const next = { ...prev, ...patch };
    for (const key of Object.keys(next)) {
      if (next[key] === undefined || next[key] === null || next[key] === '') delete next[key];
      else if (typeof next[key] === 'string') next[key] = String(next[key]).slice(0, 500);
    }
    if (!Object.keys(next).length) return null;
    st.context = next;
    saveChat(st);
    return next;
  }

  getChatContext(chatKey) {
    const st = this.#state(chatKey);
    return st.context && typeof st.context === 'object' ? st.context : null;
  }

  /** 追加一条收到的消息（未读）。返回写入的条目。 */
  appendIncoming(chatKey, { mid, ts, senderId, senderName, text, reply = null, media = [], owner = false }) {
    const st = this.#state(chatKey);
    const entry = {
      id: st.nextLocalId++,
      mid: mid ?? null,
      ts: ts || Date.now(),
      senderId: String(senderId ?? ''),
      // 入口就清洗：OneBot 给的群名片可能带控制字符/二进制残渣（见 cleanDisplayName 注释）
      senderName: cleanDisplayName(senderName, senderId),
      text: clampText(cleanMessageText(text)),
      self: false,
      read: false,
      reply: reply || null,
      media: Array.isArray(media) ? media : [],
      ...(owner ? { owner: true } : {})
    };
    st.messages.push(entry);
    this.#trim(st);
    saveChat(st);
    return entry;
  }

  /** 记录机器人自己发出的消息（已读）。origin='proactive' = 主动找聊发出的话（PROACTIVE-FRAME 用）。 */
  appendSelf(chatKey, { text, ts, mid = null, origin = null }) {
    const st = this.#state(chatKey);
    const entry = {
      id: st.nextLocalId++,
      mid: mid ?? null,
      ts: ts || Date.now(),
      senderId: 'self',
      senderName: '我',
      text: clampText(text),
      self: true,
      read: true,
      reply: null,
      media: [],
      origin: origin || null
    };
    st.messages.push(entry);
    this.#trim(st);
    saveChat(st);
    return entry;
  }

  /** 快照当前未读并全部置为已读（运行开始时调用）。 */
  drainUnread(chatKey) {
    const st = this.#state(chatKey);
    const unread = st.messages.filter((m) => !m.read && !m.self);
    for (const m of st.messages) m.read = true;
    saveChat(st);
    return unread;
  }

  /**
   * 把当前所有未读标记为已读，**但不取走它们**。
   *
   * 这是"档位控制是否响应"的关键：机器人判断"这次不回应"时调用它，
   * 消息就沉入历史（已读），不会产生会话、不消耗 token；
   * 但内容仍留在存档里，日后被艾特时还能作为"已读上下文"带进提示词。
   * 与 drainUnread 的区别：drainUnread 取走并作为触发批，这个只标记。
   *
   * @returns {number} 被标记为已读的条数
   */
  markAllRead(chatKey) {
    const st = this.#state(chatKey);
    let n = 0;
    for (const m of st.messages) {
      if (!m.read && !m.self) { m.read = true; n++; }
    }
    if (n) saveChat(st);
    return n;
  }

  /**
   * JUST-REPLIED（2026-09-19）的回退：把 drainUnread 刚置为已读的一批消息
   * 翻回"未读"——顺延合并那一下（orchestrator）需要触发批原样留到下一轮。
   * 只翻 read=true 且 id 在清单里的非 self 条目，幂等。
   * @returns {number} 翻回未读的条数
   */
  unreadAgain(chatKey, entries = []) {
    const ids = new Set((entries || []).map((m) => m && m.id).filter(Boolean));
    if (!ids.size) return 0;
    const st = this.#state(chatKey);
    let n = 0;
    for (const m of st.messages) {
      if (ids.has(m.id) && m.read && !m.self) { m.read = false; n++; }
    }
    if (n) saveChat(st);
    return n;
  }

  // ── FOCUS（2026-09-27，《设计思路交接文档》§3.2 坑2：聚焦接管的消息按 id 标已读）──
  /** 只把指定 id 的消息标已读（多人群里不能 markAllRead——会把别人的话一起吞）。 */
  markReadByIds(chatKey, ids = []) {
    const st = this.#state(chatKey);
    const set = new Set((ids || []).map((x) => Number(x) || x).filter(Boolean));
    if (!set.size) return 0;
    let n = 0;
    for (const m of st.messages) {
      if (set.has(m.id) && !m.read && !m.self) { m.read = true; n++; }
    }
    if (n) saveChat(st);
    return n;
  }

  unreadCount(chatKey) {
    const st = this.#state(chatKey);
    return st.messages.filter((m) => !m.read && !m.self).length;
  }

  clearChat(chatKey) {
    const st = this.#state(chatKey);
    st.messages = [];
    if ('summary' in st) delete st.summary;
    saveChat(st);
    return true;
  }

  // ── RECALL（2026-09-27，Nono："错别字撤回重发"）─────────────────────────
  /** 把撤回的消息在存档里改写成占位（供 orchestrator 判定）；返回被改的条目数组。 */
  markRecalled(chatKey, mid) {
    const st = this.#state(chatKey);
    const key = String(mid ?? '');
    if (!key) return [];
    const hits = st.messages.filter((m) => !m.self && String(m.mid ?? '') === key);
    for (const m of hits) {
      m.text = '[已撤回]';
      m.media = [];
    }
    if (hits.length) saveChat(st);
    return hits;
  }

  /** 未读里剔除被撤回的（read=true 但不是真读）——防止防抖窗口结束后拿撤回消息当触发。 */
  dropRecalledFromUnread(chatKey, mid) {
    const st = this.#state(chatKey);
    const key = String(mid ?? '');
    if (!key) return 0;
    let n = 0;
    for (const m of st.messages) {
      if (!m.read && !m.self && String(m.mid ?? '') === key) { m.read = true; n++; }
    }
    if (n) saveChat(st);
    return n;
  }

  /** 查看当前未读消息（不置已读），用于“等待中”会话的触发摘要。 */
  peekUnread(chatKey, limit = 3) {
    const st = this.#state(chatKey);
    return st.messages.filter((m) => !m.read && !m.self).slice(0, Math.max(1, Number(limit) || 3));
  }

  recent(chatKey, { limit = 80, offset = 0, includeSelf = true } = {}) {
    const st = this.#state(chatKey);
    const all = includeSelf ? st.messages : st.messages.filter((m) => !m.self);
    // offset = 跳过最近 N 条（用于工具翻页）。只读，绝不能修改 st.messages！
    const start = Math.max(0, all.length - Math.max(0, Number(offset) || 0));
    return all.slice(0, start).slice(-Math.max(1, Number(limit) || 1));
  }

  findByMid(chatKey, mid) {
    const st = this.#state(chatKey);
    const target = String(mid);
    return st.messages.find((m) => String(m.mid) === target) || null;
  }

  /**
   * 按 QQ 消息 id 更新一条已存档消息（文本/补媒体），并落盘。
   * 用途：read_forward 工具把"合并转发占位符"永久升级成展开后的文本
   * —— 一次展开，以后谁（模型/存档页/金句）都直接读到内容。
   */
  updateByMid(chatKey, mid, { text, appendMedia = [] } = {}) {
    const st = this.#state(chatKey);
    const target = String(mid);
    const m = st.messages.find((x) => String(x.mid) === target);
    if (!m) return false;
    if (text != null) m.text = String(text);
    if (appendMedia.length) {
      m.media = Array.isArray(m.media) ? m.media : [];
      const seen = new Set(m.media.map((x) => x && x.url));
      for (const x of appendMedia) {
        if (x && x.url && !seen.has(x.url)) { m.media.push(x); seen.add(x.url); }
      }
    }
    saveChat(st);
    return true;
  }

  findByLocalId(chatKey, localId) {
    const st = this.#state(chatKey);
    return st.messages.find((m) => m.id === Number(localId)) || null;
  }

  /** 最近 senderId 出现过的活跃成员（带最后发言时间）。 */
  activeMembers(chatKey, limit = 10) {
    const st = this.#state(chatKey);
    const map = new Map();
    for (const m of st.messages) {
      if (m.self) continue;
      const prev = map.get(m.senderId);
      if (!prev || prev.lastTs < m.ts) {
        map.set(m.senderId, { userId: m.senderId, name: m.senderName, lastTs: m.ts, count: (prev?.count || 0) + 1 });
      } else {
        prev.count += 1;
      }
    }
    return [...map.values()].sort((a, b) => b.lastTs - a.lastTs).slice(0, Math.max(1, limit));
  }

  /**
   * 双闸裁剪：先按条数，再按体积（从最新往老累加，超了就丢掉更老的）。
   * @returns {number} 被丢掉的消息条数（0 = 没裁）
   */
  #trim(st) {
    let dropped = 0;
    if (this.maxPerChat > 0 && st.messages.length > this.maxPerChat) {
      const n = st.messages.length - this.maxPerChat;
      dropped += n;
      st.messages.splice(0, n);
      // 条数裁剪也要留痕：不然"本地记录被裁过"这件事在日志里完全看不见（发布后排查很需要）。
      const now0 = Date.now();
      if (now0 - (this._lastCountTrimLogAt || 0) > 60000) {
        this._lastCountTrimLogAt = now0;
        console.log(`[store] 本地记录超条数上限（${this.maxPerChat} 条），丢掉最老的 ${n} 条`);
      }
    }
    if (this.maxBytesPerChat > 0) {
      let bytes = 0, keepFrom = st.messages.length;
      for (let i = st.messages.length - 1; i >= 0; i--) {
        bytes += entryBytes(st.messages[i]);
        if (bytes > this.maxBytesPerChat) { keepFrom = i + 1; break; }
        keepFrom = i;
      }
      // KEEP-NEWEST（2026-09-15 漏洞修复）：**最新那条永远不能删**。
      // 原实现的边界：单条就超上限时循环第一轮就 bytes > cap → keepFrom = len → splice(0, len) 把
      // 刚 append 进来的这条**一起删掉**（消息静默丢失）。所以这里把 keepFrom 夹到"至多删到剩最后一条"。
      keepFrom = Math.min(keepFrom, Math.max(0, st.messages.length - 1));
      if (keepFrom > 0) {
        dropped += keepFrom;
        st.messages.splice(0, keepFrom);
        // 日志节流：一旦超了上限，**每条新消息**都会再来裁一次 —— 不节流就是无限刷屏。
        const now = Date.now();
        if (now - (this._lastByteTrimLogAt || 0) > 60000) {
          this._lastByteTrimLogAt = now;
          console.log(`[store] 本地记录超体积上限（${(this.maxBytesPerChat / 1048576).toFixed(1)}MB），丢掉最老的 ${keepFrom} 条`);
        }
      }
    }
    return dropped;
  }
}
