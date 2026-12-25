// 离线暂存队列。
//
// 以前 Bot 的 QQA 没开（或者网断了），用户在平台上发的消息就只剩平台历史里那一份，
// 她的 store 里永远不会有 —— 等于她"没看见"。这跟「不得删她看到的东西」是反的。
//
// 这里按「账号 + Bot」各存一小队，Bot 重连时按原顺序补发；溢出时丢最旧的。
// 丢弃只从队头发生，所以缺口永远在最前面 —— 补发时先给她一条 delivery-gap，
// 让她知道"中间断了多少条"，而不是把两段毫不相干的话连起来读。
//
// 设计参考星邮的 events/ack/prune 与 starchat-bridge 的 observer 缓冲（200 条），
// 但键改成 userId+agentId，因为我们不是一个全局事件流，而是每个账号各自的信箱。
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_LIMIT = 1000;

export function needsDeliveryAck(frame) {
  return frame.type === 'private-message' && Boolean(frame.id);
}

export class RelayOutbox {
  constructor({ limit = process.env.QQA_PLATFORM_OUTBOX_LIMIT, file = '' } = {}) {
    const capacity = Number(limit);
    this.limit = Number.isSafeInteger(capacity) && capacity > 0 ? capacity : DEFAULT_LIMIT;
    this.file = String(file || '');
    this.boxes = new Map(); // `${userId}\u0000${agentId}` -> { items: [], dropped: number, oldestAt: number }
    this.totalQueued = 0;
    this.totalDelivered = 0;
    this.totalDropped = 0;
    this.timer = null;
    this.#load();
  }

  #key(userId, agentId) { return `${userId}\u0000${agentId}`; }

  #box(userId, agentId, create = false) {
    const key = this.#key(userId, agentId);
    let box = this.boxes.get(key);
    if (!box && create) {
      box = { items: [], dropped: 0, oldestAt: 0, gap: null };
      this.boxes.set(key, box);
    }
    return box;
  }

  /** 压入一条待补发的平台帧。返回 { queued, dropped }。 */
  push(userId, agentId, frame) {
    if (!userId || !agentId) return { queued: 0, dropped: 0 };
    const box = this.#box(userId, agentId, true);
    if (needsDeliveryAck(frame) && box.items.some(item => needsDeliveryAck(item) && item.id === frame.id)) {
      return { queued: box.items.length, dropped: 0, duplicate: true };
    }
    // #57：重连补发途中再次断线会把没发出去的原样压回来，沿用原来的 _queuedAt，
    // kick 之前先补回本轮已摘出的条目，保证复用同一批记录、不重复排队。
    box.items.push({ ...frame, _queuedAt: Number(frame && frame._queuedAt) || Date.now() });
    if (!box.oldestAt) box.oldestAt = Date.now();
    let dropped = 0;
    while (box.items.length > this.limit) {
      const droppedFrame = box.items.shift();
      // 记下被丢掉的第一条属于哪个群/频道 —— 补发时的缺口提示要写对地方，
      // 不然群里的断档会跑到私聊里去（2026-10-31 频道分组一起修）。
      if (!box.gap) box.gap = { groupId: String(droppedFrame?.groupId || ''), channelId: String(droppedFrame?.channelId || '') };
      box.dropped += 1;
      dropped += 1;
    }
    box.oldestAt = box.items[0]?._queuedAt || 0;
    this.totalQueued += 1;
    this.totalDropped += dropped;
    if (needsDeliveryAck(frame)) this.#save(true);
    else this.#scheduleSave();
    return { queued: box.items.length, dropped };
  }

  /**
   * 取出并清空某个 Bot 的信箱。丢弃过就在最前面插一条 delivery-gap。
   * 返回 { events, dropped, oldestAt }。
   */
  peek(userId, agentId) {
    const box = this.#box(userId, agentId);
    return { events: box?.items.slice() || [], dropped: box?.dropped || 0, gap: box?.gap || null };
  }

  ack(userId, agentId, id) {
    const box = this.#box(userId, agentId);
    const frame = box?.items.find(item => needsDeliveryAck(item) && item.id === id);
    if (frame) this.delivered(userId, agentId, frame);
  }

  delivered(userId, agentId, frame) {
    const box = this.#box(userId, agentId);
    const index = box?.items.indexOf(frame) ?? -1;
    if (index < 0) return;
    box.items.splice(index, 1);
    box.oldestAt = box.items[0]?._queuedAt || 0;
    if (!box.items.length && !box.dropped) this.boxes.delete(this.#key(userId, agentId));
    this.totalDelivered += 1;
    this.#scheduleSave();
  }

  gapDelivered(userId, agentId, dropped) {
    const box = this.#box(userId, agentId);
    if (!box) return;
    box.dropped = Math.max(0, box.dropped - dropped);
    if (!box.dropped) box.gap = null;
    if (!box.items.length && !box.dropped) this.boxes.delete(this.#key(userId, agentId));
    this.#scheduleSave();
  }

  take(userId, agentId) {
    const box = this.#box(userId, agentId);
    if (!box || (!box.items.length && !box.dropped)) return { events: [], dropped: 0, oldestAt: 0, gap: null };
    const events = box.items;
    const dropped = box.dropped;
    const oldestAt = box.oldestAt;
    const gap = box.gap || null;
    this.boxes.delete(this.#key(userId, agentId));
    this.totalDelivered += events.length;
    this.#scheduleSave();
    return { events, dropped, oldestAt, gap };
  }

  /** 连接断了但队列还留着的信箱数量。 */
  stats() {
    let pending = 0;
    let dropped = 0;
    let oldestAt = 0;
    for (const box of this.boxes.values()) {
      pending += box.items.length;
      dropped += box.dropped;
      if (box.oldestAt && (!oldestAt || box.oldestAt < oldestAt)) oldestAt = box.oldestAt;
    }
    return {
      pendingMessages: pending,
      pendingBoxes: this.boxes.size,
      oldestPendingAt: oldestAt ? new Date(oldestAt).toISOString() : null,
      droppedNotYetTold: dropped,
      queuedTotal: this.totalQueued,
      deliveredTotal: this.totalDelivered,
      droppedTotal: this.totalDropped
    };
  }

  #load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [key, box] of Object.entries(raw.boxes || {})) {
        const [userId, agentId] = key.split('\u0000');
        if (!userId || !agentId || !Array.isArray(box.items)) continue;
        const trimmed = Math.max(0, box.items.length - this.limit);
        const items = box.items.slice(trimmed);
        const firstDropped = trimmed ? box.items[0] : null;
        const gap = box.gap && typeof box.gap === 'object' ? box.gap : firstDropped;
        this.boxes.set(key, {
          items,
          dropped: (Number(box.dropped) || 0) + trimmed,
          oldestAt: Number(items[0]?._queuedAt) || (trimmed ? 0 : Number(box.oldestAt) || 0),
          gap: gap ? { groupId: String(gap.groupId || ''), channelId: String(gap.channelId || '') } : null
        });
        this.totalDropped += trimmed;
      }
      this.totalQueued = Number(raw.totalQueued) || 0;
      this.totalDelivered = Number(raw.totalDelivered) || 0;
      this.totalDropped += Number(raw.totalDropped) || 0;
    } catch { /* 没有队列文件是正常情况 */ }
  }

  /** 300ms 合并写盘：发消息那一下不该被磁盘拖慢。 */
  #scheduleSave() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#save();
    }, 300);
    this.timer.unref?.();
  }

  #save(durable = false) {
    if (!this.file) return;
    try {
      const boxes = {};
      for (const [key, box] of this.boxes) boxes[key] = box;
      const tmp = `${this.file}.tmp`;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ boxes, totalQueued: this.totalQueued, totalDelivered: this.totalDelivered, totalDropped: this.totalDropped }), { flush: durable });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[outbox] Cannot persist delivery queue:', error.code || error.name);
      this.#scheduleSave();
    }
  }

  /** 退出前强制落盘。 */
  close() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.#save();
  }
}

export default RelayOutbox;
