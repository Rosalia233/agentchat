// 持久化全平台公告（支持离线补发、QQ 群置顶与必须看完再关闭）
//
// 存储格式（兼容既有 platform-notices.json）：
//   <dataDir>/platform-notices.json
//   {
//     "version": 1,
//     "items": [ { id, title, text, at, by, groupNumber, qqGroup?, requireRead?, minReadSec?, archived? } ],
//     "read":  { "<userId>": ["pn_xxx", "pn_yyy"] }
//   }

import fs from 'node:fs';
import path from 'node:path';

const MAX_ITEMS = 200;
const MAX_READ_PER_USER = 500;

export class PlatformNoticeStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'platform-notices.json');
    this.data = { version: 1, items: [], read: {} };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object') {
        if (Array.isArray(raw.items)) this.data.items = raw.items.slice(-MAX_ITEMS);
        if (raw.read && typeof raw.read === 'object') this.data.read = raw.read;
      }
    } catch { /* 首次运行或文件尚不存在 */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[notice] 保存失败:', error.message);
    }
  }

  /** 发一条新公告并持久化存档。 */
  publish({ title, text, by = '', groupNumber = '59989018', qqGroup = '', requireRead = false, minReadSec, archiveOlder = false } = {}) {
    const id = 'pn_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const reqRead = requireRead === true;
    const rawMin = minReadSec === undefined || minReadSec === null || minReadSec === ''
      ? (reqRead ? 5 : 0)
      : Number(minReadSec);
    const clampedMinRead = Number.isFinite(rawMin)
      ? Math.max(0, Math.min(60, Math.round(rawMin)))
      : (reqRead ? 5 : 0);

    if (archiveOlder === true) {
      for (const old of this.data.items) {
        if (old && typeof old === 'object') old.archived = true;
      }
    }

    const cleanQq = String(qqGroup || '').trim().slice(0, 32);
    const item = {
      id,
      title: String(title || '平台公告').slice(0, 100),
      text: String(text || '').slice(0, 8000),
      at: Date.now(),
      by: String(by || '').slice(0, 40),
      groupNumber: String(groupNumber || '59989018').slice(0, 32),
      ...(cleanQq ? { qqGroup: cleanQq } : {}),
      ...(reqRead ? { requireRead: true, minReadSec: clampedMinRead } : {}),
    };
    this.data.items.push(item);
    if (this.data.items.length > MAX_ITEMS) this.data.items = this.data.items.slice(-MAX_ITEMS);
    this.save();
    return item;
  }

  /** 取某个用户还没看过的未归档公告。 */
  unread(userId) {
    const uid = String(userId || '');
    if (!uid) return [];
    const seen = new Set(this.data.read[uid] || []);
    return this.data.items.filter((item) => item && !item.archived && !seen.has(item.id));
  }

  /** 标记已读（可批量）。 */
  markRead(userId, ids) {
    const uid = String(userId || '');
    if (!uid) return { ok: false };
    const list = new Set(this.data.read[uid] || []);
    for (const id of (Array.isArray(ids) ? ids : [ids])) {
      if (id) list.add(String(id));
    }
    let arr = [...list];
    if (arr.length > MAX_READ_PER_USER) arr = arr.slice(-MAX_READ_PER_USER);
    this.data.read[uid] = arr;
    this.save();
    return { ok: true, readCount: arr.length };
  }

  /** 全部公告（管理员看历史用）。 */
  all() {
    return this.data.items.slice().reverse();
  }

  /** 删除一条（管理员）。 */
  remove(id) {
    const before = this.data.items.length;
    this.data.items = this.data.items.filter((item) => item.id !== String(id));
    if (this.data.items.length !== before) {
      this.save();
      return true;
    }
    return false;
  }
}
