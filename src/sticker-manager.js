// 运行期表情库管理：同步 QQ 收藏表情 + 本地认知层（备注/笔记/使用计数）。
// 纯函数在 stickers.js；这里管缓存、TTL 和 OneBot 交互。
import { OneBotClient } from './onebot.js';
import { getConfig } from './config.js';
import {
  loadStickerStore, saveStickerStore, mergeStickerLibrary,
  findSticker, formatStickerList, applyStickerNote, markStickerUsed,
  refreshStickerUrl, markStickerDead,
  isCollectedStickerId, collectedMessageId, stickerUrlNeedsRefresh
} from './stickers.js';

export class StickerManager {
  constructor(onebot) {
    this.onebot = onebot;
    this.entries = loadStickerStore();
    this.syncedAt = 0;
    this.syncing = null;
    this.collectTimes = [];
    this.healing = null;
    this.healedAt = 0;
  }

  get enabled() {
    return getConfig().sticker?.enabled !== false;
  }

  /** 同步 QQ 收藏表情（带 TTL 缓存；force 立即刷新）。失败时退回本地缓存。 */
  async sync(force = false) {
    if (!this.enabled) return { entries: this.entries, fromCache: true, disabled: true };
    const ttl = 60000;
    const now = Date.now();
    if (!force && this.syncedAt && now - this.syncedAt < ttl) {
      return { entries: this.entries, fromCache: true };
    }
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      try {
        const count = Math.min(500, Math.max(1, Number(getConfig().sticker?.promptMaxStickers) * 10 || 100));
        const data = await this.onebot.call('fetch_custom_face_detail', { count });
        const fetched = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : null);
        if (!fetched) throw new Error('fetch_custom_face_detail 返回 data 不是数组');
        // 只有拿到合法数组才合并，避免异常响应清空本地库
        this.entries = mergeStickerLibrary(this.entries, fetched);
        this.syncedAt = Date.now();
        saveStickerStore(this.entries);
        // 顺手把过期的收藏表情图源修一遍（后台跑，不 await —— 别拖慢这一轮）
        this.healStaleUrls().catch(() => {});
        return { entries: this.entries, fromCache: false };
      } catch (error) {
        // 同步失败不致命：本地缓存继续用
        return { entries: this.entries, fromCache: true, error: String(error?.message ?? error) };
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  async list(query = '', limit = 48, force = false) {
    const synced = await this.sync(force);
    return formatStickerList(synced.entries, query, limit);
  }

  async find(ref) {
    const synced = await this.sync(false);
    return findSticker(synced.entries, ref);
  }

  /**
   * 后台把"图源明显过期"的收藏表情修一遍（不阻塞任何一次运行）。
   *
   * 为什么放在应用里而不是外部脚本：收藏表情的图源要用 OneBot 的 get_msg 换新签名，
   * 而 OneBot 是**应用自己**起的（应用一停，HTTP API 就没了）；表情库在应用内存里还有一份，
   * 外部改文件会被下一次保存覆盖。所以"谁有数据谁修"。
   *
   * 失败不致命：拿不回新链接的保持原样（发送时还会再试一次），不会误标失效。
   * 冷却 6 小时，避免每次 sync 都去问一遍。
   */
  async healStaleUrls({ max = 80, cooldownMs = 6 * 3600 * 1000 } = {}) {
    if (!this.enabled) return { skipped: 'disabled' };
    if (this.healing) return this.healing;
    if (this.healedAt && Date.now() - this.healedAt < cooldownMs) return { skipped: 'cooldown' };
    const targets = this.entries
      .filter((e) => isCollectedStickerId(e.id) && stickerUrlNeedsRefresh(e))
      .slice(0, max);
    if (!targets.length) { this.healedAt = Date.now(); return { checked: 0 }; }
    this.healing = (async () => {
      let healed = 0, revived = 0, failed = 0;
      for (const e of targets) {
        const mid = collectedMessageId(e);
        if (!mid) continue;
        try {
          const data = await this.onebot.call('get_msg', { message_id: Number(mid) });
          const segs = Array.isArray(data?.message) ? data.message : [];
          const url = String(segs.find((s) => s?.type === 'image')?.data?.url || '');
          if (url && url !== e.url) {
            const wasDead = Boolean(e.deadAt);
            this.refreshUrl(e.id, url);   // refreshUrl 会顺手清掉 deadAt
            healed++;
            if (wasDead) revived++;
            continue;
          }
        } catch { /* 消息可能已被 QQ 清掉，保持原样 */ }
        failed++;
      }
      this.healedAt = Date.now();
      console.log(`[stickers] 图源自检：检查 ${targets.length}，换新 ${healed}（其中复活 ${revived}），未取到 ${failed}`);
      return { checked: targets.length, healed, revived, failed };
    })().finally(() => { this.healing = null; });
    return this.healing;
  }

  note(id, patch) {
    const result = applyStickerNote(this.entries, id, patch);
    this.entries = result.entries;
    if (result.entry) saveStickerStore(this.entries);
    return result.entry;
  }

  markUsed(id, context = '') {
    const result = markStickerUsed(this.entries, id, context);
    this.entries = result.entries;
    if (result.entry) saveStickerStore(this.entries);
    return result.entry;
  }

  /** 图源过期后换新链接（收藏表情 rkey 失效用）。 */
  refreshUrl(id, url) {
    const result = refreshStickerUrl(this.entries, id, url);
    this.entries = result.entries;
    if (result.entry) saveStickerStore(this.entries);
    return result.entry;
  }

  /** 图源彻底失效：标记后不再进提示词、不再被选用。 */
  markDead(id, reason = '') {
    const result = markStickerDead(this.entries, id, reason);
    this.entries = result.entries;
    if (result.entry) saveStickerStore(this.entries);
    return result.entry;
  }

  /** 收藏一条消息里的图片（本地新增条目，不入 QQ 收藏）。 */
  collect(messageId, { url, note = '' } = {}) {
    if (!getConfig().sticker?.collectEnabled) throw new Error('收藏表情功能未开启');
    // 限频
    const now = Date.now();
    this.collectTimes = this.collectTimes.filter((t) => now - t < 3600000);
    if (this.collectTimes.length >= Math.max(1, Number(getConfig().sticker?.maxCollectPerHour) || 10)) {
      throw new Error('收藏太频繁了，一小时后再试');
    }
    url = String(url || '');
    if (!url) throw new Error('该消息没有可收藏的图片地址');
    const id = `collected_${messageId}`;
    const existing = this.entries.find((e) => e.id === id);
    if (existing) {
      return this.note(id, { note: String(note || '') });
    }
    const entry = {
      id,
      resId: id,
      url,
      md5: '',
      desc: String(note || '').slice(0, 20),
      localNote: String(note || ''),
      tags: [],
      usage: '',
      source: 'ai',
      useCount: 0,
      lastUsedAt: 0,
      lastContext: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.entries.push(entry);
    this.collectTimes.push(now);
    saveStickerStore(this.entries);
    return entry;
  }
}
