// 群友印象记忆：每个会话一个文件夹，每个群友一个以 QQ 号命名的 JSON 文件。
// 目录结构：
//   data/memory/group_<群号>/<QQ>.json
//   data/memory/private_<QQ>/<QQ>.json
// 每个成员文件：{ userId, name, impressions: [{ content, createdAt }], updatedAt, lastConsolidatedAt }
// 旧版单文件 data/memory/group_<群号>.json 会在首次访问时自动迁移。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig, updateConfig } from './config.js';
import { cleanDisplayName, shortName, displayNameOf } from './util.js';
// LONG-MEMORY: 三层分级 + 打分 + 遗忘（纯函数，见 memory-curator.js）
import { TIER, tierOf, initialScore, scoreOf, curateMember, curateChat, describeCurate, CURATOR_DEFAULTS,
         weeklyForget, describeWeekly, WEEKLY_DEFAULTS, markMentions, mentions } from './memory-curator.js';

const MEMORY_DIR = path.join(DATA_DIR, 'memory');

function chatDirName(chatKey) {
  // 平台群按频道分会话，但"她对一个人的印象"是群级的：同一个群的闲聊区、
  // 攻略区共用一份记忆目录，换个区她还认得这个人。
  const key = String(chatKey).replace(/(:web_[^:]+):_[^:]*$/, '$1');
  return key.replace(/[^a-z0-9_]/gi, '_');
}

function legacyFile(chatKey) {
  return path.join(MEMORY_DIR, `${chatDirName(chatKey)}.json`);
}

function chatDir(chatKey) {
  return path.join(MEMORY_DIR, chatDirName(chatKey));
}

function metaFile(chatKey) {
  return path.join(chatDir(chatKey), '_meta.json');
}

function memberFileName(userId, name = '') {
  if (String(userId ?? '').trim()) {
    const id = String(userId).trim();
    return /^\d+$/.test(id) ? `${id}.json` : `u_${id.replace(/[^a-z0-9_]/gi, '_')}.json`;
  }
  const safe = String(name || 'unknown').trim().replace(/[^a-z0-9_\u4e00-\u9fa5]/gi, '_').slice(0, 40);
  return `_n_${safe || 'unknown'}.json`;
}

function memberFile(chatKey, userId, name = '') {
  return path.join(chatDir(chatKey), memberFileName(userId, name));
}

/**
 * 名字归一化：去掉零宽字符、合并空白。
 *
 * 群里改昵称是常态，而且昵称常混着不可见字符（实测有「翼⁧⁧～⭐⁧」这种，
 * 同一个人的名字带不带零宽符会被当成两个名字）。不归一化，"识别绰号"就无从谈起。
 */
export function normalizeDisplayName(name) {
  // 交给 util 的 cleanDisplayName 统一处理（控制字符 + 零宽/双向控制符 + 压空白 + 限长）。
  // 2026-09-11 补：原来只有零宽字符那一套，漏了 C0/C1 控制字符 —— 群里有个成员的名片
  // 是 OneBot 返回的二进制残渣（"\x12\x06糊狐…"），不清掉会污染提示词、拆散同一个人。
  return cleanDisplayName(name, '');
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

function loadMember(chatKey, userId, name = '') {
  const file = memberFile(chatKey, userId, name);
  const raw = readJson(file, null);
  return {
    userId: String(raw?.userId ?? userId ?? ''),
    name: String(raw?.name ?? name ?? ''),
    // 曾用名：群名片一改，同一个人的旧名字就断了线。留一份历史，提示词里一起交给模型，
    // 模型才能把"换了名字的老熟人"和记忆里的印象对上（2026-09-11）。
    aliases: Array.isArray(raw?.aliases)
      ? raw.aliases.map((s) => normalizeDisplayName(s)).filter(Boolean).slice(0, 10)
      : [],
    impressions: Array.isArray(raw?.impressions) ? raw.impressions : [],
    updatedAt: Number(raw?.updatedAt) || 0,
    lastConsolidatedAt: Number(raw?.lastConsolidatedAt) || 0
  };
}

function loadMeta(chatKey) {
  const raw = readJson(metaFile(chatKey), null);
  return { lastConsolidatedAt: Number(raw?.lastConsolidatedAt) || 0 };
}

export class MemoryStore {
  constructor() {
    this.cache = new Map(); // chatKey -> Map(userId|_n_xx, member)
  }

  /** MEMORY-RB：清掉内存缓存，让下一次读取从磁盘重来。
   *  记忆回档是直接在磁盘上换 data/memory/<会话>/ 的文件，不调这个的话
   *  模型下一轮还会拿内存里的旧印象 —— 「回档成功」就只是文件变了、行为没变。 */
  invalidate(chatKey = '') {
    if (!chatKey) { this.cache.clear(); return true; }
    return this.cache.delete(String(chatKey));
  }

  /** 扫描所有有记忆的会话（文件夹或旧版单文件）。 */
  listChats() {
    const out = new Set();
    try {
      for (const f of fs.readdirSync(MEMORY_DIR)) {
        if (fs.statSync(path.join(MEMORY_DIR, f)).isDirectory()) {
          const m = /^(group|private)_(\d+)$/.exec(f);
          if (m) out.add(`${m[1]}:${m[2]}`);
        } else {
          const m = /^(group|private)_(\d+)\.json$/.exec(f);
          if (m) out.add(`${m[1]}:${m[2]}`);
        }
      }
    } catch { /* 目录不存在 */ }
    return [...out];
  }

  /** 旧版单文件 → 新版每成员文件。迁移后旧文件移到 backups/。 */
  #migrateLegacy(chatKey) {
    const legacy = legacyFile(chatKey);
    if (!fs.existsSync(legacy)) return;
    try {
      if (fs.statSync(legacy).isDirectory()) return;
      const old = readJson(legacy, null);
      if (!old) return;
      const notes = getConfig().memberNotes || {};
      const nameToQq = {};
      for (const [qq, name] of Object.entries(notes)) {
        if (name) nameToQq[String(name)] = String(qq);
      }
      const migrated = [];
      for (const e of Array.isArray(old.memberImpression) ? old.memberImpression : []) {
        if (!e?.content) continue;
        const target = String(e.target || '').trim();
        let userId = /^\d{5,15}$/.test(target) ? target : (nameToQq[target] || '');
        migrated.push({
          userId,
          name: target,
          content: String(e.content).slice(0, 300),
          createdAt: Number(e.createdAt) || Date.now()
        });
      }
      // 旧的 activeTopic/pendingThought 直接丢弃（本版只保留群友印象）
      for (const m of migrated) this.#appendRaw(chatKey, m.userId, m.name, m.content, m.createdAt);
      const backupDir = path.join(MEMORY_DIR, 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const backup = path.join(backupDir, path.basename(legacy));
      if (fs.existsSync(backup)) fs.rmSync(backup, { force: true });
      fs.renameSync(legacy, backup);
    } catch (error) {
      console.error('[memory] 旧记忆迁移失败:', error?.message ?? error);
    }
  }

  #ensureChat(chatKey) {
    this.#migrateLegacy(chatKey);
    if (!this.cache.has(chatKey)) {
      const map = new Map();
      try {
        for (const f of fs.readdirSync(chatDir(chatKey))) {
          if (!f.endsWith('.json') || f === '_meta.json') continue;
          const raw = readJson(path.join(chatDir(chatKey), f), null);
          if (!raw) continue;
          const key = raw.userId ? String(raw.userId) : `_n_${f}`;
          map.set(key, loadMember(chatKey, raw.userId, raw.name));
        }
      } catch { /* 尚无文件夹 */ }
      this.#mergeNameDuplicates(chatKey, map);
      this.cache.set(chatKey, map);
    }
    return this.cache.get(chatKey);
  }

  /**
   * 合并"同一个人被存成两份"的历史数据。
   *
   * 背景：早期没有 QQ 号时会按名字落文件（_n_xxx.json）。后来拿到 QQ 号再次写入时，
   * 会新建 <QQ>.json，但旧的 _n_ 文件不会被清理 → 同一个人在记忆里出现两次，
   * 印象重复、整理时互相干扰，也让"印象总数"虚高。
   *
   * 规则：无 QQ 号的条目，只要有同名（且该名字对应的条目有 QQ 号），
   * 就把它的印象并入该 QQ 号条目，然后删除 _n_ 文件。
   */
  #mergeNameDuplicates(chatKey, map) {
    const nameToId = new Map();
    for (const m of map.values()) {
      const uid = String(m.userId || '').trim();
      const nm = String(m.name || '').trim();
      if (uid && nm) nameToId.set(nm, uid);
    }
    const toDelete = [];
    for (const [key, m] of map.entries()) {
      const uid = String(m.userId || '').trim();
      if (uid) continue;                       // 已有 QQ 号，不是兜底条目
      const nm = String(m.name || '').trim();
      const targetId = nameToId.get(nm);
      if (!targetId) continue;
      const target = map.get(targetId);
      if (!target) continue;

      const seen = new Set(target.impressions.map((e) => e.content));
      let added = 0;
      for (const e of m.impressions) {
        if (seen.has(e.content)) continue;
        seen.add(e.content);
        target.impressions.push({ ...e });
        added += 1;
      }
      if (added) {
        target.impressions.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        target.updatedAt = Math.max(Number(target.updatedAt) || 0, Number(m.updatedAt) || 0);
        writeJson(memberFile(chatKey, targetId, target.name), target);
      }
      // 删除已被并入的兜底文件
      try { fs.rmSync(memberFile(chatKey, '', nm), { force: true }); } catch { /* ignore */ }
      toDelete.push(key);
      console.log(`[memory] 合并重复记忆：${nm}（无 QQ 号）→ ${targetId}，并入 ${added} 条`);
    }
    for (const k of toDelete) map.delete(k);
  }

  #appendRaw(chatKey, userId, name, content, createdAt = Date.now(), meta = {}) {
    const map = this.#ensureChat(chatKey);
    const key = userId ? String(userId) : `_n_${memberFileName('', name)}`;
    const member = map.get(key) || loadMember(chatKey, userId, name);
    const text = String(content ?? '').slice(0, 300);
    const source = String(meta.source || 'model');
    // LONG-MEMORY：新条目直接带上分级与分数，老条目由 tierOf/scoreOf 现算
    const tier0 = meta.remember === true ? TIER.CORE : (meta.tier || tierOf({ content: text, source }, member));
    const entry = {
      content: text,
      createdAt: Number(createdAt) || Date.now(),
      tier: tier0,
      score: tier0 === TIER.CORE ? 1 : initialScore(text, source),
      hits: 0,
      lastUsedAt: 0,
      source,
      ...(meta.pinnedBy ? { pinnedBy: String(meta.pinnedBy) } : {}),
      // EVIDENCE（2026-09-23 记忆可靠性波）：印象带证据状态——self_report（他本人
      // 自述）/ hearsay（别人转述）/ inferred（模型推断）。老数据无此字段 = legacy。
      ...(['self_report', 'hearsay', 'inferred'].includes(String(meta.evidenceKind)) ? { evidence: { kind: String(meta.evidenceKind), at: Number(createdAt) || Date.now() } } : {})
    };
    const dup = member.impressions.find((e) => e.content === entry.content);
    if (dup) {
      // 重复写同一条 = 它在被反复提到 → 提分、往 core 靠
      dup.score = Math.min(1, (Number(dup.score) || 0.5) + 0.15);
      dup.hits = (Number(dup.hits) || 0) + 1;
      if (tier0 === TIER.CORE) { dup.tier = TIER.CORE; dup.score = 1; if (meta.pinnedBy) dup.pinnedBy = String(meta.pinnedBy); }
    } else {
      member.impressions.push(entry);
    }
    member.userId = String(userId ?? member.userId ?? '');
    member.name = String(name || member.name || '');
    member.updatedAt = Date.now();
    writeJson(memberFile(chatKey, userId, name), member);
    map.set(key, member);
    return entry;
  }

  /**
   * SUPERSEDE：新 content 落库后，扫描同成员旧印象，命中矛盾模式的降级。
   * 返回被降级的条数（日志用）。core 永不降级（管理员钉的）。
   */
  #supersedeConflicts(chatKey, userId, newContent) {
    const map = this.#ensureChat(chatKey);
    const key = userId ? String(userId) : `_n_${memberFileName('', userId)}`;
    const member = map.get(key);
    if (!member || !Array.isArray(member.impressions) || member.impressions.length < 2) return 0;
    const now = Date.now();
    let retired = 0;
    // 极性对：旧正向词 → 新负向句（同主题）
    const POS = /(喜欢|爱|常用|经常|总是|是|爱好)/;
    const NEG = /(不喜欢|不爱|不常用|不经常|不是|讨厌|戒了|改了|换了)/;
    // 主题词提取：取正向词后紧跟的 2~6 字名词段（粗切——规则模式拿不准就不动）
    const topicOf = (s) => {
      const m = String(s).match(/(?:喜欢|爱|讨厌|常用|不[^，。 ]{1,3})\s*([^，。,.\s]{2,6})/);
      return m ? m[1] : null;
    };
    const newTopic = topicOf(newContent);
    const newIsNeg = NEG.test(newContent);
    if (!newTopic || !newIsNeg) return 0;   // 新条不是"负向纠正句"就不扫
    for (const e of member.impressions) {
      if (e === undefined || e?.supersededAt || e?.tier === 'core') continue;
      // 跳过本条：按内容相等判（原「createdAt > now-1000」的毫秒窗在测试连跑/快速
      // 追加时会把旧条一起跳过——1790218135086 vs 1790218135090 只差 4ms 全中招）
      if (String(e.content ?? '') === String(newContent ?? '')) continue;
      const oldContent = String(e.content || '');
      // 旧条同主题且正向 → 矛盾
      if (POS.test(oldContent) && oldContent.includes(newTopic) && !NEG.test(oldContent)) {
        e.supersededAt = now;
        e.supersededBy = 'auto';
        retired += 1;
      }
    }
    if (retired > 0) {
      writeJson(memberFile(chatKey, member.userId, member.name), member);
      member.updatedAt = now;
    }
    return retired;
  }

  /** 记一条对群友的印象。extra: { userId, target } */
  append(chatKey, category, content, extra = {}) {
    if (category !== 'memberImpression') return null;
    const userId = String(extra.userId ?? '').trim();
    const target = String(extra.target ?? '').trim().slice(0, 60);
    if (!userId && !target) return null;
    // LONG-MEMORY: source / remember / tier / pinnedBy 透传下去
    const __entry = this.#appendRaw(chatKey, userId, target || userId, content, Date.now(), {
      source: extra.source, remember: extra.remember, tier: extra.tier, pinnedBy: extra.pinnedBy, evidenceKind: extra.evidenceKind
    });
    // SUPERSEDE（2026-09-24）：新印象入库后跑改口检测——旧矛盾条降级退役（不删，审计保留）。
    try {
      const __retired = this.#supersedeConflicts(chatKey, userId || target, content);
      if (__retired > 0) console.log(`[memory] SUPERSEDE ${chatKey}：降级 ${__retired} 条旧印象`);
    } catch (e) { console.error('[memory] SUPERSEDE 失败:', e?.message ?? e); }
    return __entry;
  }

  /**
   * LONG-MEMORY：把一条印象钉进 core 层（永不删）。
   * @returns {{ok:boolean, member?:object, entry?:object, reason?:string}}
   */
  pin(chatKey, { userId = '', target = '', content = '', byQq = '' } = {}) {
    const uid = String(userId || '').trim();
    const who = String(target || uid).trim();
    if (!content || (!uid && !who)) return { ok: false, reason: '需要 userId/target + content' };
    const entry = this.#appendRaw(chatKey, uid, who, content, Date.now(), { source: 'owner', remember: true, pinnedBy: byQq });
    return { ok: true, entry };
  }

  /** LONG-MEMORY：取消置顶（降回 long 层）。 */
  unpin(chatKey, { userId = '', content = '' } = {}) {
    const map = this.#ensureChat(chatKey);
    const m = map.get(String(userId)) || loadMember(chatKey, String(userId));
    let n = 0;
    const key = String(content || '').replace(/\s+/g, '');
    for (const e of m.impressions || []) {
      const hit = key ? String(e.content).replace(/\s+/g, '').includes(key) : true;
      if (!hit || e.tier !== TIER.CORE) continue;
      e.tier = TIER.LONG;
      e.score = 0.5;
      delete e.pinnedBy;
      n += 1;
    }
    if (n) { m.updatedAt = Date.now(); writeJson(memberFile(chatKey, userId), m); }
    return { ok: n > 0, removed: n };
  }

  /**
   * LONG-MEMORY：对一个群跑一遍策展（衰减 + 去重 + 淘汰 + 容量上限），落盘。
   * 纯本地、零 token。
   */
  curate(chatKey, cfg = null) {
    const c = { ...CURATOR_DEFAULTS, ...(getConfig()?.memory || {}), ...(cfg || {}) };
    if (c.curatorEnabled === false) return { skipped: true };
    const map = this.#ensureChat(chatKey);
    const stats = { members: 0, core: 0, long: 0, short: 0, dropped: 0, emptied: 0, removedMembers: 0 };
    const now = Date.now();
    for (const [key, m] of [...map.entries()]) {
      const r = curateMember(m, c, now);
      if (r.keep.length !== (m.impressions || []).length) {
        m.impressions = r.keep;
        m.updatedAt = now;
        writeJson(memberFile(chatKey, m.userId, m.name), m);
      }
      stats.members += 1;
      stats.core += r.stats.core; stats.long += r.stats.long; stats.short += r.stats.short;
      stats.dropped += r.stats.dropped; stats.emptied += r.stats.emptied;
      // 既没印象也没别名 → 整个档案清掉，别让 memory/ 无限膨胀
      if (!m.impressions.length && !(m.aliases || []).length) {
        try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); } catch { /* ignore */ }
        map.delete(key);
        stats.removedMembers += 1;
      }
    }
    this.invalidate(chatKey);
    return stats;
  }

  /** LONG-MEMORY：所有会话跑一遍策展。 */
  curateAll(cfg = null) {
    const out = [];
    for (const chatKey of this.listChats()) {
      try { out.push({ chatKey, ...this.curate(chatKey, cfg) }); } catch (e) { out.push({ chatKey, error: String(e?.message ?? e) }); }
    }
    return out;
  }

  /** 所有成员的印象（扁平列表，兼容旧消费方）。 */
  query(chatKey, category = '') {
    if (category && category !== 'memberImpression') return { [category]: [] };
    const map = this.#ensureChat(chatKey);
    const memberImpression = [];
    for (const m of map.values()) {
      for (const e of m.impressions) {
        memberImpression.push({
          userId: String(m.userId || ''),
          target: String(m.name || m.userId || '某人'),
          content: e.content,
          createdAt: e.createdAt,
          evidenceKind: String(e?.evidence?.kind || '') || null
        });
      }
    }
    memberImpression.sort((a, b) => b.createdAt - a.createdAt);
    return { memberImpression };
  }

  /** 成员级视图（记忆页签用）。 */
  members(chatKey) {
    const map = this.#ensureChat(chatKey);
    const list = [];
    for (const m of map.values()) {
      // 有印象、或至少有别名（别名本身就有用：别人喊外号时得知道是谁）
      if (!m.impressions.length && !(m.aliases || []).length) continue;
      list.push({
        userId: String(m.userId || ''),
        name: String(m.name || m.userId || '某人'),
        aliases: Array.isArray(m.aliases) ? [...m.aliases] : [],
        impressions: m.impressions.map((e) => ({ ...e })),
        updatedAt: m.updatedAt,
        lastConsolidatedAt: m.lastConsolidatedAt
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }

  /** 单个成员的印象（含空成员）。 */
  getMember(chatKey, userId) {
    const map = this.#ensureChat(chatKey);
    const m = map.get(String(userId)) || loadMember(chatKey, String(userId));
    return {
      userId: String(m.userId || userId || ''),
      name: String(m.name || ''),
      aliases: Array.isArray(m.aliases) ? [...m.aliases] : [],
      impressions: (m.impressions || []).map((e) => ({ ...e })),
      updatedAt: Number(m.updatedAt) || 0
    };
  }

  /**
   * 记录/补充某个群友的外号（别名）。
   *
   * 两种来源：① 机器人自己在群里听出来的（`灰灰`、`薯薯` 这类只有群内才懂的外号）；
   * ② 自动同步的 QQ 昵称 + 用过的群名片。
   *
   * 与 syncNames 的区别：**允许给还没有印象的人建条目** —— "别名叫什么"本身就有用
   * （别人喊"灰灰"时得知道是谁），不必等到聊出印象。为了不让记忆页塞满空条目，
   * 这类"只有别名没有印象"的条目在 formatForPrompt 里只占一行、没有印象正文（2026-09-11）。
   *
   * @returns {{created:boolean, aliases:string[]}|null} 失败/无有效入参返回 null
   */
  setAliases(chatKey, userId, aliases = [], { name = '' } = {}) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) return null;
    const add = (Array.isArray(aliases) ? aliases : [aliases])
      .map((s) => normalizeDisplayName(s)).filter(Boolean).slice(0, 10);
    if (!add.length) return null;
    const map = this.#ensureChat(chatKey);
    const created = !map.has(uid);
    const m = map.get(uid) || loadMember(chatKey, uid);
    m.userId = uid;
    const cur = Array.isArray(m.aliases) ? m.aliases : [];
    // 新的放前面（刚听到的优先），去重截断
    m.aliases = [...new Set([...add, ...cur])].slice(0, 10);
    if (name) m.name = normalizeDisplayName(name);
    if (!m.name) m.name = m.aliases[0] || uid;
    m.impressions = Array.isArray(m.impressions) ? m.impressions : [];
    m.updatedAt = Date.now();
    map.set(uid, m);
    try { writeJson(memberFile(chatKey, uid, m.name), { ...m }); } catch { return null; }
    return { created, aliases: [...m.aliases] };
  }

  /**
   * 刷新"这个人用过哪些名字"，顺便把现用名更新成最新的。
   *
   * @param {string} chatKey
   * @param {Array<{userId:string, names:string[]}>} entries names[0] = 最新用过的名字
   * @returns {number} 实际改动的成员数
   *
   * 只更新**已有记忆**的成员，不给没印象的人凭空建文件（否则记忆页会塞满空条目）。
   */
  syncNames(chatKey, entries = []) {
    const map = this.#ensureChat(chatKey);
    let changed = 0;
    for (const entry of entries) {
      const uid = String(entry?.userId || '').trim();
      const names = Array.isArray(entry?.names) ? entry.names.map((s) => normalizeDisplayName(s)).filter(Boolean) : [];
      if (!uid || !names.length) continue;
      const m = map.get(uid);
      if (!m) continue;
      const cur = Array.isArray(m.aliases) ? m.aliases : [];
      // 新的放前面（最新名优先），去重后截断
      const merged = [...new Set([...names, ...cur])].slice(0, 10);
      const latest = names[0];
      const sameAliases = merged.length === cur.length && merged.every((x, i) => x === cur[i]);
      const sameName = !latest || latest === m.name;
      if (sameAliases && sameName) continue;
      if (latest) m.name = latest;
      m.aliases = merged;
      m.updatedAt = Date.now();
      try { writeJson(memberFile(chatKey, uid, m.name), { ...m }); } catch { continue; }
      changed += 1;
    }
    return changed;
  }

  /** 编辑群友印象（管理端）：QQ 号由调用方提供，自动回填名字，保存备注到配置。 */
  editMemberImpression(chatKey, { userId, name = '', note = '', impressions = [] }) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) throw new Error('userId 必须是数字 QQ 号');
    const map = this.#ensureChat(chatKey);
    const old = map.get(uid) || loadMember(chatKey, uid, name);
    const finalName = String(name ?? '').trim().slice(0, 60) || String(old.name || '').trim() || uid;
    const list = Array.isArray(impressions) ? impressions : [impressions];
    const now = Date.now();
    const entries = list
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((content) => ({ content: content.slice(0, 300), createdAt: now }));
    const member = {
      userId: uid,
      name: finalName,
      impressions: entries,
      updatedAt: now,
      lastConsolidatedAt: old.lastConsolidatedAt || 0
    };
    writeJson(memberFile(chatKey, uid, finalName), member);
    map.set(uid, member);
    // 备注写入配置 memberNotes
    if (note !== undefined && note !== null) {
      const notes = { ...(getConfig().memberNotes || {}) };
      const n = String(note ?? '').trim();
      if (n) notes[uid] = n;
      else delete notes[uid];
      updateConfig({ memberNotes: notes });
    }
    return {
      userId: member.userId,
      name: member.name,
      impressions: member.impressions.map((e) => ({ ...e })),
      updatedAt: member.updatedAt,
      note: String(note ?? '').trim()
    };
  }

  /** 手动替换某成员的全部印象（管理端编辑用）。返回更新后的成员。 */
  replaceMember(chatKey, userId, name, contents) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) throw new Error('userId 必须是数字 QQ 号');
    const map = this.#ensureChat(chatKey);
    const old = map.get(uid) || loadMember(chatKey, uid, name);
    const finalName = String(name ?? '').trim().slice(0, 60) || String(old.name || '').trim() || uid;
    const list = Array.isArray(contents) ? contents : [contents];
    const now = Date.now();
    const impressions = list
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((content) => ({ content: content.slice(0, 300), createdAt: now }));
    const member = {
      userId: uid,
      name: finalName,
      impressions,
      updatedAt: now,
      lastConsolidatedAt: old.lastConsolidatedAt || 0
    };
    // 单个成员替换也备份原文件（保留最近一次）
    try {
      const backupDir = path.join(MEMORY_DIR, 'backups', chatDirName(chatKey));
      fs.mkdirSync(backupDir, { recursive: true });
      const src = memberFile(chatKey, uid, finalName);
      if (fs.existsSync(src)) {
        const dst = path.join(backupDir, path.basename(src));
        if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
        fs.copyFileSync(src, dst);
      }
    } catch { /* 备份失败不阻塞 */ }
    writeJson(memberFile(chatKey, uid, finalName), member);
    map.set(uid, member);
    return {
      userId: member.userId,
      name: member.name,
      impressions: member.impressions.map((e) => ({ ...e })),
      updatedAt: member.updatedAt
    };
  }

  /** 删除某成员的印象文件。 */
  removeMember(chatKey, userId) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) return false;
    const map = this.#ensureChat(chatKey);
    const m = map.get(uid) || loadMember(chatKey, uid);
    map.delete(uid);
    try { fs.rmSync(memberFile(chatKey, uid, m.name), { force: true }); } catch { /* ignore */ }
    return true;
  }

  remove(chatKey, category, { userId = '', target = '', content = '' } = {}) {
    if (category !== 'memberImpression') return false;
    const map = this.#ensureChat(chatKey);
    let removed = false;
    for (const [key, m] of [...map.entries()]) {
      if (userId) {
        if (String(m.userId) === String(userId)) {
          if (content) {
            const before = m.impressions.length;
            m.impressions = m.impressions.filter((e) => e.content !== content);
            removed = removed || m.impressions.length !== before;
          } else {
            removed = true;
            m.impressions = [];
          }
          if (!m.impressions.length) {
            map.delete(key);
            try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); } catch { /* ignore */ }
          } else {
            m.updatedAt = Date.now();
            writeJson(memberFile(chatKey, m.userId, m.name), m);
          }
        }
      } else if (target) {
        const matchName = String(target).trim();
        if (String(m.name || m.userId) === matchName) {
          if (content) {
            const before = m.impressions.length;
            m.impressions = m.impressions.filter((e) => e.content !== content);
            removed = removed || m.impressions.length !== before;
          } else {
            removed = true;
            m.impressions = [];
          }
          if (!m.impressions.length) {
            map.delete(key);
            try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); } catch { /* ignore */ }
          } else {
            m.updatedAt = Date.now();
            writeJson(memberFile(chatKey, m.userId, m.name), m);
          }
        }
      }
    }
    return removed;
  }

  clear(chatKey) {
    const map = this.#ensureChat(chatKey);
    for (const m of map.values()) {
      try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); } catch { /* ignore */ }
    }
    map.clear();
    writeJson(metaFile(chatKey), { lastConsolidatedAt: Date.now() });
  }

  /**
   * X-MEMORY：同人跨会话印象（第一刀的核心取数）。
   * 返回 Map<userId, impression[]>——当前会话里出现的人、在**其它**目录攒的
   * 最近 1 条印象（按 updatedAt 取最新目录）。失败静默（跨目录读挂了=只看本会话的）。
   * @param {string} chatKey 当前会话
   * @param {string[]|null} userIds 相关成员限定（null = 本会话 top15）
   */
  #crossChatImpressions(chatKey, userIds = null) {
    const out = new Map();
    try {
      const cfg = getConfig();
      const mode = String(cfg?.memory?.crossChat || 'default');   // default / open / strict
      if (mode === 'strict') return out;
      // 本会话的人清单（限定交集）
      const local = this.members(chatKey);
      const wanted = new Set((userIds ? local.filter((m) => userIds.map(String).includes(String(m.userId))) : local.slice(0, 15))
        .map((m) => String(m.userId || '')).filter(Boolean));
      if (!wanted.size) return out;
      // 当事人判定素材：当前会话是含哥哥的场合吗
      const owner = String(cfg?.persona?.ownerQq || '').trim();
      const meIsPrivate = String(chatKey || '').startsWith('private:');
      const myPeer = String(chatKey || '').split(':')[1] || '';
      const meHasOwner = !!(owner && (meIsPrivate ? myPeer === owner : true));   // 群聊无法逐个判谁在场——群聊默认公开场合，私聊印象只有哥哥私聊（peer=owner）的才进
      // 扫其它目录
      for (const dir of fs.readdirSync(MEMORY_DIR)) {
        if (!fs.statSync(path.join(MEMORY_DIR, dir)).isDirectory()) continue;
        const otherKey = dir.replace(/^group_/, 'group:').replace(/^private_/, 'private:').replace(/_/g, '');
        if (otherKey === String(chatKey)) continue;
        // 平台群按频道分会话（group:web_<群>:_<频道>）：印象是群级的，
        // 别把同一个群的另一个频道当成"别的群"重复注入。
        if (String(otherKey).replace(/:_[^:]*$/, '') === String(chatKey).replace(/:_[^:]*$/, '')) continue;
        const otherIsPrivate = otherKey.startsWith('private:');
        // 隐私口径：default = 私聊目录的印象只进"含当事人"的当前会话
        if (otherIsPrivate && mode !== 'open') {
          const peer = otherKey.split(':')[1] || '';
          if (!(owner && peer === owner && meHasOwner)) continue;   // 哥哥的私聊印象 → 含哥哥的场合才带
        }
        for (const uid of wanted) {
          const f = path.join(MEMORY_DIR, dir, `${uid}.json`);
          if (!fs.existsSync(f)) continue;
          try {
            const raw = readJson(f, null);
            const imps = Array.isArray(raw?.impressions) ? raw.impressions : [];
            if (!imps.length) continue;
            // 取最新一条（updatedAt 判新；把目录来源记进 why 供标注）
            const best = imps[imps.length - 1];
            const label = otherIsPrivate ? '私聊里' : '别的群';
            const item = { ...best, content: `${best.content}（${label}聊到过）` };
            const prev = out.get(uid);
            if (!prev || (Number(best.createdAt) || 0) > (Number(prev[0]?.createdAt) || 0)) out.set(uid, [item]);
          } catch { /* 单文件坏=跳过 */ }
        }
      }
    } catch { /* 跨目录读失败 = 只用本会话印象 */ }
    return out;
  }

  /**
   * 生成提示词里的【对群友的印象】摘要。
   * opts.userIds 提供时只包含这些成员（相关成员注入，控制 token）。
   */
  formatForPrompt(chatKey, { userIds = null, corpus = null, maxChars = 900, markUsed = true } = {}) {
    const all = this.members(chatKey);

    // X-MEMORY 第一刀（2026-09-23 跨群记忆互通）：同一个人在别处攒的印象拼进当前视图。
    const xMemo = this.#crossChatImpressions(chatKey, userIds);
    const allX = all.map((m) => {
      const extra = xMemo.get(String(m.userId || ''));
      return extra ? { ...m, impressions: [...(m.impressions || []), ...extra] } : m;
    });
    if (!all.length) return '';
    const filter = userIds ? new Set([...userIds].map(String)) : null;
    const now = Date.now();
    const mcfg = { ...CURATOR_DEFAULTS, ...(getConfig()?.memory || {}) };
    const scoreMap = new Map();
    const picked = (filter
      ? allX.filter((m) => !m.userId || filter.has(String(m.userId)))  // 无 QQ 号的旧数据始终带上（X-MEMORY：allX 含跨会话拼接）
      : allX.slice(0, 30)
    ).map((m) => {
      // LONG-MEMORY: 每一档按"core 优先 → 分数高者优先"排，只取前几条，受字符预算约束。
      const imps = (m.impressions || []).map((e) => {
        const tier = tierOf(e, m);
        const sc = tier === TIER.CORE ? 1 : scoreOf(e, now, mcfg);
        scoreMap.set(e, sc);
        return { ...e, __tier: tier, __score: sc };
      }).sort((a, b) => {
        if (a.__tier === TIER.CORE && b.__tier !== TIER.CORE) return -1;
        if (b.__tier === TIER.CORE && a.__tier !== TIER.CORE) return 1;
        return b.__score - a.__score;
      });
      return { ...m, __imps: imps, __top: imps.length ? imps[0].__score : 0, __owner: !!m.__owner };
    }).sort((a, b) => b.__top - a.__top);

    const budget = Math.max(200, Number(maxChars) || 900);
    const lines = ['【对群友的印象】（★=管理员要求长期记住的）'];
    let used = lines[0].length + 1;
    for (const m of picked) {
      const uid = String(m.userId || '');
      const who = displayNameOf(uid, m.name, getConfig());
      const tag = [];
      if (uid) tag.push(`QQ ${uid}`);
      const aliases = (m.aliases || []).filter((a) => a && a !== who);
      if (aliases.length) tag.push(`也叫 ${aliases.slice(0, 4).join('、')}`);
      const suffix = tag.length ? `（${tag.join('；')}）` : '';
      // EVIDENCE（2026-09-23）：证据标注拼进正文——"他自己说的"最有底、"听来的"
      // 要留疑心、"我推测的"最弱。标注短（前置方括号）；legacy（老数据）不标。
      // SUPERSEDE（2026-09-24）：退役条不注入——已被新印象取代
      const top = m.__imps.filter((e) => !e?.supersededAt).slice(0, 3).map((e) => {
        const c = `${e.__tier === TIER.CORE ? '★' : ''}${String(e.content).trim()}`;
        const k = String(e?.evidence?.kind || '');
        if (k === 'self_report') return `[他自己说的] ${c}`;
        if (k === 'hearsay') return `[听别人说的，待确认] ${c}`;
        if (k === 'inferred') return `[我推测的，不一定准] ${c}`;
        return c;
      });
      let line;
      if (top.length) line = `- ${who}${suffix}：${top.join(' ｜ ')}`;
      else if (aliases.length) line = `- ${who}${suffix}（还没聊出印象，但别人可能用这些外号叫他）`;
      else continue;
      if (used + line.length > budget && lines.length > 1) break;
      lines.push(line);
      used += line.length + 1;
    }
    // ── 回写"被用到" ────────────────────────────────────────────────────
    // ⚠️ 这里**不能**"注入即 +1"。实测：一次注入上限 45 条，而 group_1073975400 只有
    //    70 条印象 —— 45 条一起涨，hits 变成均匀噪声，拿它当淘汰依据等于掷骰子。
    //    改成**提及密度**：只有"该群友本轮的发言里真的出现了这条印象的关键词"才算用到。
    //    印象「喜欢猫」+ 他这轮说「我家猫又拆家了」→ +1；说「今天好累」→ 不加。
    if (markUsed) {
      try {
        const map = this.#ensureChat(chatKey);
        const speechBy = new Map();
        if (Array.isArray(corpus) && corpus.length) {
          for (const c of corpus) {
            if (!c || c.self) continue;
            const uid = String(c.senderId ?? '');
            if (!uid) continue;
            speechBy.set(uid, (speechBy.get(uid) || '') + ' ' + String(c.text ?? ''));
          }
        }
        // MARK-USED-WRITE（2026-10-29）：原实现只要有一个人的计数变了，就把**全群每个人的档案**
        // 重写一遍。实测 group_1098345913 有 1023 个档案 → 同步写 1.8 秒，直接卡住整个进程
        // （每条消息的注入路径都在这里，回复慢一半是它贡献的）。改成只写真的变了的那几个。
        // 语义完全不变：该 +1 的照样 +1，该落盘的照样落盘——只是不再顺带重写没动过的人。
        const dirty = [];
        for (const m of map.values()) {
          const speech = speechBy.get(String(m.userId));
          if (!speech) continue;                       // 这轮没说话 → 不动它的计数
          const n = markMentions(m, speech, now);
          if (n) dirty.push(m);
        }
        for (const m of dirty) writeJson(memberFile(chatKey, m.userId, m.name), m);
      } catch { /* 回写失败不影响注入 */ }
    }
    return lines.join('\n');
  }

  // ── 每周遗忘清扫（"不重要"的可操作定义）──────────────────────────────
  // 用户口径：每周清掉使用频率低的，除管理员要求保存的。
  // 判定：core 永不删 / 本周被真的聊到过 → 留 / 刚记下（保护期）→ 留 /
  //       分数还够高 → 留 / 其余 → 删。
  // 先跑 plan（dry-run）确认要删哪些，再 sweep 真删。

  /** 只算不删 —— 返回每个群会删掉哪些。 */
  forgetPlan(chatKey, cfg = null) {
    const c = { ...CURATOR_DEFAULTS, ...WEEKLY_DEFAULTS, ...(getConfig()?.memory || {}), ...(cfg || {}) };
    const map = this.#ensureChat(chatKey);
    const now = Date.now();
    const out = [];
    const total = { total: 0, core: 0, keptByUse: 0, keptByScore: 0, keptByGrace: 0, dropped: 0 };
    for (const m of map.values()) {
      const r = weeklyForget(m, c, now);
      for (const k of Object.keys(total)) total[k] += (r.stats[k] || 0);
      if (r.drop.length) {
        out.push({
          userId: String(m.userId || ''),
          name: String(m.name || m.userId || ''),
          drop: r.drop.map((d) => ({ content: String(d.imp?.content ?? '').slice(0, 80), why: d.why }))
        });
      }
    }
    return { chatKey, stats: total, members: out };
  }

  /** 真跑每周清扫，落盘。chatKey 为空 = 全部会话。 */
  forgetSweep(chatKey = '', cfg = null) {
    const c = { ...CURATOR_DEFAULTS, ...WEEKLY_DEFAULTS, ...(getConfig()?.memory || {}), ...(cfg || {}) };
    if (c.curatorEnabled === false) return { skipped: true };
    const keys = chatKey ? [chatKey] : this.listChats();
    const now = Date.now();
    const results = [];
    for (const k of keys) {
      const map = this.#ensureChat(k);
      const stats = { total: 0, core: 0, keptByUse: 0, keptByScore: 0, keptByGrace: 0, dropped: 0 };
      let removedMembers = 0, touched = 0;
      for (const [key, m] of [...map.entries()]) {
        const r = weeklyForget(m, c, now);
        for (const kk of Object.keys(stats)) stats[kk] += (r.stats[kk] || 0);
        if (r.drop.length) {
          m.impressions = r.keep;
          m.updatedAt = now;
          writeJson(memberFile(k, m.userId, m.name), m);
          touched += 1;
        }
        if (!m.impressions.length && !(m.aliases || []).length) {
          try { fs.rmSync(memberFile(k, m.userId, m.name), { force: true }); } catch { /* ignore */ }
          map.delete(key);
          removedMembers += 1;
        }
      }
      if (touched || removedMembers) this.invalidate(k);
      results.push({ chatKey: k, ...stats, touched, removedMembers });
    }
    return { results };
  }

  /** 每周清扫的调度状态（app.js 用，避免重启后重复跑）。 */
  weeklyState() {
    const f = path.join(MEMORY_DIR, '.weekly.json');
    return readJson(f, { lastRunAt: 0 });
  }

  markWeeklyRun(at = Date.now()) {
    try {
      fs.mkdirSync(MEMORY_DIR, { recursive: true });
      writeJson(path.join(MEMORY_DIR, '.weekly.json'), { lastRunAt: at });
    } catch { /* ignore */ }
  }

  // ── 自动整理（consolidation）──

  consolidationState(chatKey) {
    const map = this.#ensureChat(chatKey);
    let total = 0;
    let lastConsolidatedAt = 0;
    const members = [];
    for (const m of map.values()) {
      total += m.impressions.length;
      lastConsolidatedAt = Math.max(lastConsolidatedAt, m.lastConsolidatedAt || 0);
      members.push({
        userId: String(m.userId || ''),
        name: String(m.name || m.userId || ''),
        count: m.impressions.length,
        lastConsolidatedAt: m.lastConsolidatedAt || 0
      });
    }
    return {
      lastConsolidatedAt: loadMeta(chatKey).lastConsolidatedAt || lastConsolidatedAt,
      counts: { memberImpression: total },
      members
    };
  }

  /**
   * 记录一次整理完成的时间。
   * 同时写会话级 _meta.json（供冷却判断）与各成员文件的 lastConsolidatedAt。
   * userIds 为空时只更新会话级时间。
   */
  markConsolidated(chatKey, at = Date.now(), userIds = []) {
    try {
      fs.mkdirSync(chatDir(chatKey), { recursive: true });
      const prev = readJson(metaFile(chatKey), {}) || {};
      writeJson(metaFile(chatKey), { ...prev, lastConsolidatedAt: Number(at) || Date.now() });
    } catch (error) {
      console.warn('[memory] 写整理时间失败:', error?.message ?? error);
    }
    const map = this.#ensureChat(chatKey);
    for (const uid of userIds || []) {
      const key = String(uid ?? '').trim();
      if (!key) continue;
      const m = map.get(key);
      if (!m) continue;
      m.lastConsolidatedAt = Number(at) || Date.now();
      try { writeJson(memberFile(chatKey, m.userId, m.name), m); } catch { /* ignore */ }
    }
  }

  /**
   * 用整理结果整体替换本会话的印象（按成员写回各自文件）。
   * next.memberImpression: [{ userId?, target?, content }]
   */
  replaceConsolidated(chatKey, next) {
    const cut = (s, n) => String(s ?? '').trim().slice(0, n);
    const now = Date.now();
    const groups = new Map(); // key -> { userId, name, contents }
    for (const item of Array.isArray(next?.memberImpression) ? next.memberImpression.slice(0, 15) : []) {
      const content = cut(item?.content, 300);
      if (!content) continue;
      const userId = cut(item?.userId, 40) || '';
      const name = cut(item?.target, 60) || userId;
      const key = userId || `_n_${memberFileName('', name)}`;
      if (!groups.has(key)) groups.set(key, { userId, name, contents: [] });
      groups.get(key).contents.push(content);
    }
    const map = this.#ensureChat(chatKey);
    // 整理前把整个会话文件夹备份到 data/memory/backups/<会话>/（保留最近一次）
    try {
      const backupDir = path.join(MEMORY_DIR, 'backups', chatDirName(chatKey));
      fs.rmSync(backupDir, { recursive: true, force: true });
      fs.mkdirSync(backupDir, { recursive: true });
      for (const m of map.values()) {
        const src = memberFile(chatKey, m.userId, m.name);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, path.basename(src)));
      }
      const metaSrc = metaFile(chatKey);
      if (fs.existsSync(metaSrc)) fs.copyFileSync(metaSrc, path.join(backupDir, '_meta.json'));
    } catch { /* 备份失败不阻塞整理 */ }
    // 删除所有现有成员文件（整理结果会重建）
    for (const m of map.values()) {
      try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); } catch { /* ignore */ }
    }
    map.clear();
    for (const g of groups.values()) {
      for (const content of g.contents) {
        this.#appendRaw(chatKey, g.userId, g.name, content, now);
      }
      const file = memberFile(chatKey, g.userId, g.name);
      const member = loadMember(chatKey, g.userId, g.name);
      member.lastConsolidatedAt = now;
      member.updatedAt = now;
      writeJson(file, member);
      map.set(g.userId || `_n_${memberFileName('', g.name)}`, member);
    }
    writeJson(metaFile(chatKey), { lastConsolidatedAt: now });
    const totalAfter = [...map.values()].reduce((n, m) => n + m.impressions.length, 0);
    return { memberImpression: groups.size ? this.query(chatKey).memberImpression : [], count: totalAfter };
  }
}
