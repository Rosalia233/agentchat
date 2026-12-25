// 消息点赞 / 表情反应（2026-11-17）
//
// 需求（Nono）：能给发出来的消息点赞 👍 ❤️ 🌹 这种。
//
// 设计：
//   · 一个人对一条消息，每种表情只能点一次；再点取消
//   · 一条消息可以有多种表情、多人参与
//   · 数据落盘 reactions.json，跟着消息 id 走
//   · 通过 WS 广播 reaction-updated，同会话所有人实时看到
//
// 存储：
//   <dataDir>/platform-reactions.json
//   {
//     "version": 1,
//     "items": {
//        "<messageId>": { "👍": ["userId1","userId2"], "❤️": ["userId1"] }
//     }
//   }

import fs from 'node:fs';
import path from 'node:path';

const MAX_MESSAGES = 20000;        // 最多记 2 万条消息的反应
const MAX_USERS_PER_REACTION = 500; // 单个表情最多 500 人

export const REACTION_SET = ['👍', '❤️', '🌹', '😂', '😮', '😭', '😍', '🥰', '😊', '🤔', '😅', '😡', '🥺', '😴', '🤣', '😇', '🎉', '💔', '🔥', '💯'];

export class ReactionStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'platform-reactions.json');
    this.data = { version: 1, items: {} };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object' && raw.items && typeof raw.items === 'object') {
        this.data.items = raw.items;
      }
    } catch { /* 第一次还没有 */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const keys = Object.keys(this.data.items);
      if (keys.length > MAX_MESSAGES) {
        // 超出上限：丢掉最早的一批（按消息 id 无法排序，简单丢前 N 个）
        const drop = keys.length - MAX_MESSAGES;
        for (let i = 0; i < drop; i++) delete this.data.items[keys[i]];
      }
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[reaction] 保存失败:', error.message);
    }
  }

  /** 取一条消息的全部反应，形如 { '👍': { count: 3, mine: true }, ... } */
  get(messageId, userId) {
    const mid = String(messageId || '');
    if (!mid) return {};
    const bucket = this.data.items[mid];
    if (!bucket) return {};
    const out = {};
    for (const [emoji, users] of Object.entries(bucket)) {
      if (!Array.isArray(users) || !users.length) continue;
      out[emoji] = {
        count: users.length,
        mine: !!userId && users.includes(String(userId)),
      };
    }
    return out;
  }

  /** 批量取（给历史消息用）。ids 是消息 id 数组。 */
  getMany(ids, userId) {
    const out = {};
    for (const id of ids || []) {
      const one = this.get(id, userId);
      if (Object.keys(one).length) out[String(id)] = one;
    }
    return out;
  }

  /**
   * 切换某个用户对某条消息的某个表情。
   * 返回 { ok, emoji, count, mine, reactions }
   */
  toggle(messageId, userId, emoji) {
    const mid = String(messageId || '');
    const uid = String(userId || '');
    const emo = String(emoji || '');
    if (!mid || !uid || mid.length > 200 || ['__proto__', 'constructor', 'prototype'].includes(mid)) return { ok: false, error: '参数不全' };
    if (!REACTION_SET.includes(emo)) return { ok: false, error: '不支持的表情' };

    if (!this.data.items[mid]) this.data.items[mid] = {};
    const bucket = this.data.items[mid];
    if (!Array.isArray(bucket[emo])) bucket[emo] = [];

    const idx = bucket[emo].indexOf(uid);
    let mine;
    if (idx >= 0) {
      bucket[emo].splice(idx, 1);
      mine = false;
    } else {
      if (bucket[emo].length >= MAX_USERS_PER_REACTION) {
        return { ok: false, error: '这个表情点的人太多了' };
      }
      bucket[emo].push(uid);
      mine = true;
    }
    // 清空的表情直接删掉，别留空数组
    if (!bucket[emo].length) delete bucket[emo];
    if (!Object.keys(bucket).length) delete this.data.items[mid];

    this.save();
    return {
      ok: true,
      emoji: emo,
      count: bucket[emo]?.length || 0,
      mine,
      reactions: this.get(mid, uid),
    };
  }

  /** 删消息时一并清掉反应。 */
  clear(messageId) {
    const mid = String(messageId || '');
    if (!mid || !this.data.items[mid]) return false;
    delete this.data.items[mid];
    this.save();
    return true;
  }
}
