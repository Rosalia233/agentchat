// 表情包体系（移植自原版 sticker-lib.js）：本地表情知识库 + 搜索 + 提示词摘要。
// QQ 收藏表情（SnowLuma fetch_custom_face_detail）是"源"，本地库是 AI 认知层。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const STICKER_FILE = path.join(DATA_DIR, 'stickers.json');

export function nowIso() {
  return new Date().toISOString();
}

export function normalizeStickerEntry(raw) {
  const entry = raw && typeof raw === 'object' ? raw : {};
  const id = String(entry.id || entry.emoji_id || entry.resId || '').trim();
  if (!id) return null;
  const tags = Array.isArray(entry.tags)
    ? entry.tags.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 20)
    : [];
  return {
    id,
    resId: String(entry.resId || entry.emoji_id || id).trim(),
    url: String(entry.url || '').trim(),
    md5: String(entry.md5 || '').trim().toUpperCase(),
    desc: String(entry.desc ?? '').trim(),
    localNote: String(entry.localNote ?? '').trim(),
    tags,
    usage: String(entry.usage ?? '').trim(),
    source: entry.source === 'manual' ? 'manual' : (entry.source === 'ai' ? 'ai' : 'qq'),
    useCount: Math.max(0, Number(entry.useCount) || 0),
    lastUsedAt: Number(entry.lastUsedAt) || 0,
    lastContext: String(entry.lastContext ?? '').slice(0, 200),
    createdAt: String(entry.createdAt || nowIso()),
    updatedAt: String(entry.updatedAt || nowIso()),
    // 图源已失效（例如收藏表情的 rkey 过期）：仍留在库里，但不再进提示词、不再被选用
    deadAt: entry.deadAt ? String(entry.deadAt) : '',
    // 当前这条 url 是什么时候拿到的。QQ 的临时链接（rkey）会过期，
    // 靠"链接多久没换过"来判断要不要先刷新一次（2026-09-11）。
    urlAt: Math.max(0, Number(entry.urlAt) || 0)
  };
}

export function loadStickerStore(file = STICKER_FILE) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeStickerEntry).filter(Boolean);
  } catch {
    return [];
  }
}

export function saveStickerStore(entries, file = STICKER_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function mergeStickerLibrary(existing, fetched) {
  const out = existing.map(normalizeStickerEntry).filter(Boolean);
  const byId = new Map(out.map((e) => [e.id, e]));
  const fetchedIds = new Set();
  for (const item of Array.isArray(fetched) ? fetched : []) {
    const id = String(item?.emoji_id || item?.resId || item?.id || '').trim();
    if (id) fetchedIds.add(id);
  }
  for (const item of Array.isArray(fetched) ? fetched : []) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.emoji_id || item.resId || item.id || '').trim();
    if (!id) continue;
    const old = byId.get(id);
    const merged = normalizeStickerEntry({
      ...(old || {}),
      id,
      resId: String(item.resId || item.emoji_id || id).trim(),
      url: String(item.url || old?.url || '').trim(),
      md5: String(item.md5 || old?.md5 || '').trim().toUpperCase(),
      desc: String(item.desc ?? old?.desc ?? '').trim(),
      localNote: old?.localNote || '',
      tags: old?.tags || [],
      usage: old?.usage || '',
      source: old?.source || 'qq',
      useCount: old?.useCount || 0,
      lastUsedAt: old?.lastUsedAt || 0,
      lastContext: old?.lastContext || '',
      // 同步回来的链接如果是新的，记下它是"刚拿到的"（QQ 收藏表情的链接也会过期）
      urlAt: item.url && item.url !== old?.url ? Date.now() : (old?.urlAt || 0),
      deadAt: old?.deadAt || '',
      createdAt: old?.createdAt || nowIso(),
      updatedAt: nowIso()
    });
    if (!merged) continue;
    if (!byId.has(id)) {
      out.push(merged);
      byId.set(id, merged);
    } else {
      const idx = out.findIndex((e) => e.id === id);
      if (idx >= 0) out[idx] = merged;
    }
  }
  return out.filter((e) => e.source !== 'qq' || fetchedIds.has(e.id));
}

/** 这条表情是不是"收藏来的"（id = collected_<原消息id>）—— 图源是 QQ 的临时链接。 */
export function isCollectedStickerId(id) {
  return /^collected_-?\d+$/.test(String(id ?? '').trim());
}

/**
 * 图源是不是该换新了？
 *
 * QQ 的 `multimedia.nt.qq.com.cn/download` 链接带 rkey 签名，**会过期**
 * （实测库里 12 条抽查有 8 条已死：`400 invalid rkey` / `download url has expired`）。
 * 三种情况判为需要刷新：
 *   1. 链接里没有 `rkey` —— 存下来就是过期快照；
 *   2. 链接拿到超过 12 小时（带 rkey 的也会过期）；
 *   3. 之前标过失效（deadAt）—— 再给它一次机会。
 */
export function stickerUrlNeedsRefresh(entry, { ttlMs = 12 * 3600 * 1000, now = Date.now() } = {}) {
  const e = entry || {};
  if (e.deadAt) return true;
  const u = String(e.url || '');
  if (!u) return false;
  if (!/multimedia\.nt\.qq\.com\.cn\/download/i.test(u)) return false;
  if (!/[?&]rkey=/i.test(u)) return true;
  const urlAt = Number(e.urlAt) || 0;
  return now - urlAt > ttlMs;
}

/** 从表情条目里解出"原消息 id"（collected_<mid> → mid）。 */
export function collectedMessageId(entry) {
  const m = /^collected_(-?\d+)$/.exec(String(entry?.id ?? ''));
  return m ? m[1] : null;
}

/** 找一条表情时给的候选提示（找不到/发不出时让模型知道能用什么）。 */
export function describeSticker(entry) {
  if (!entry) return '';
  return `${entry.id}：${String(entry.localNote || entry.desc || '无备注').slice(0, 40)}`;
}

export function findSticker(entries, ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const md5 = raw.toUpperCase();
  const urlNormalized = raw.replace(/\/+$/, '').replace(/^https?:\/\//i, '');
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean);
  const byRef = list.find((e) => {
    if (!e) return false;
    if (e.id === raw || e.resId === raw) return true;
    if (e.md5 && e.md5 === md5) return true;
    const eUrl = String(e.url || '').replace(/\/+$/, '').replace(/^https?:\/\//i, '');
    if (eUrl && urlNormalized && (eUrl === urlNormalized || eUrl.includes(urlNormalized) || urlNormalized.includes(eUrl))) return true;
    return false;
  });
  if (byRef) return byRef;

  // 回退：拿**备注文字**当 id 传进来。
  //
  // 为什么必须支持：提示词里的【可用表情包】只列了备注/描述（id 又长又占 token），
  // 模型很自然地把那句话当参数传回来 —— 24 小时内 45 次 `找不到表情 <整句描述>`，
  // 每次都白烧一轮上下文。这里按"完全相等 → 前缀 → 包含"三档认，多个命中取用过最多的（2026-09-11）。
  const key = raw.toLowerCase();
  const text = (e) => `${e.localNote || ''} ${e.desc || ''} ${e.usage || ''} ${(e.tags || []).join(' ')}`.toLowerCase().trim();
  const tier = (e) => {
    const hay = text(e);
    if (!hay) return 0;
    if (hay === key || e.localNote === raw || e.desc === raw) return 4;
    if (hay.startsWith(key) || key.startsWith(hay)) return 3;
    if (hay.includes(key)) return 2;
    // 双向包含：模型可能只截了备注的前半段
    if (key.includes(hay.slice(0, Math.min(6, hay.length))) && hay.length >= 6) return 1;
    return 0;
  };
  let best = null;
  let bestTier = 0;
  for (const e of list) {
    const t = tier(e);
    if (t > bestTier || (t === bestTier && t > 0 && (e.useCount || 0) > (best?.useCount || 0))) {
      best = e;
      bestTier = t;
    }
  }
  return bestTier > 0 ? best : null;
}

export function formatStickerList(entries, query = '', limit = 48) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean).filter((e) => !e.deadAt);
  const q = String(query ?? '').trim().toLowerCase();
  // 多词查询要**分词打分**，不能再拿整串去 includes。
  // 以前 `"害羞 开心 可爱 吃"` 会 matched=0（没有任何一条备注里含这整串），
  // 模型只好 `limit:100` 把 104 条全捞出来 —— 一次几百 token，还挑不准（2026-09-11）。
  const tokens = q ? q.split(/[\s,，、;；|/]+/).map((t) => t.trim()).filter(Boolean) : [];
  const hay = (e) => [e.desc, e.localNote, e.usage, e.id, e.resId, e.md5, ...(e.tags || [])].join(' ').toLowerCase();
  let scored = list.map((e) => {
    const h = hay(e);
    const score = tokens.length ? tokens.filter((t) => h.includes(t)).length : 0;
    return { e, score };
  });
  if (tokens.length) {
    scored = scored.filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (b.e.useCount || 0) - (a.e.useCount || 0));
  }
  const max = Math.max(1, Math.min(500, Number(limit) || 48));
  const items = scored.slice(0, max).map(({ e }) => ({
    id: e.id,
    desc: e.desc || '',
    localNote: e.localNote || '',
    tags: e.tags || [],
    useCount: e.useCount || 0
  }));
  return {
    total: list.length,
    matched: tokens.length ? scored.length : list.length,
    truncated: scored.length > max,
    // 搜索没命中时明确告知，省得它再换个词把整个库 dump 出来
    note: tokens.length && !scored.length
      ? '没有表情的备注包含这些词。可以先用 list_stickers（不带 query）看一批，或直接换个说法/只发文字。'
      : undefined,
    stickers: items
  };
}

/**
 * 按"时间桶"取样的确定性洗牌（缓存友好版，2026-09-17）。
 *
 * 原来每次渲染都 Math.random() 洗牌 → 提示词每轮都不一样；而这一块恰好落在
 * **跨会话稳定区**里，于是把后面的缓存前缀全打断了（实测命中率上不去的元凶之一）。
 * 改成"同一小时内抽到同一批"：同一小时的所有请求前缀一致（缓存能命中），
 * 跨小时才换一批 —— 原来"别老翻来覆去用同几张"的设计意图照样保留。
 */
function seededShuffle(arr, seed) {
  const a = [...arr];
  let s = (Number(seed) >>> 0) || 1;
  const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 100000) / 100000; };
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const tmp = a[i]; a[i] = a[j]; a[j] = tmp; }
  return a;
}
/** 提示词里的【可用表情包】摘要（不暴露完整 URL，控制上下文体积）。 */
export function buildStickerContext(entries, max = 10) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean).filter((e) => !e.deadAt);
  if (!list.length) return '';
  const limit = Math.max(1, Math.min(30, Number(max) || 10));

  // 常用的一半 + 随机抽的一半。
  //
  // 为什么不是纯按使用次数排：那样每次都给模型**同一批**（实测前 4 张各用过 7~10 次，
  // 反复出现在提示词里），它就翻来覆去用这几张 —— 卡片写着"不要每次都用同一张"也没用，
  // 因为提示词本身在给它同一批。掺一半随机进来才换得动（2026-09-11）。
  const byUse = [...list].sort((a, b) => (b.useCount || 0) - (a.useCount || 0));
  const topN = Math.max(1, Math.ceil(limit / 2));
  const picked = byUse.slice(0, topN);
  const pickedIds = new Set(picked.map((e) => e.id));
  const rest = byUse.filter((e) => !pickedIds.has(e.id));
  // 优先从"有备注"的里面随机：没备注的模型不知道是什么，容易发错
  const annotated = rest.filter((e) => e.localNote || e.desc);
  const pool = annotated.length ? annotated : rest;
  // CACHE-STABLE：同一小时内固定同一批（见 seededShuffle 注释）
  const shuffled = seededShuffle(pool, Math.floor(Date.now() / 3600000));
  for (const e of shuffled) {
    if (picked.length >= limit) break;
    picked.push(e);
  }

  const lines = picked.map((e) => {
    // 优先用 localNote：那是模型自己写的理解，比 QQ 表情包原名更说明"什么时候用"
    const label = e.localNote || e.desc || '（无备注，可先看图）';
    const extra = e.tags?.length ? ` [${e.tags.join('/')}]` : '';
    const used = e.useCount ? `（用过${e.useCount}次）` : '';
    return `- ${label}${extra}${used}`;
  });
  const randCount = picked.length - Math.min(topN, byUse.length);
  return [
    `【可用表情包】你的 QQ 收藏表情里有 ${list.length} 个表情（以下是常用的 ${Math.min(topN, byUse.length)} 张 + 轮换的 ${Math.max(0, randCount)} 张，完整列表可用 list_stickers 搜索）：`,
    ...lines,
    '- **别连着用同一张**。表情要和**当前这句话的情绪**对得上（对方在笑就别发自个儿委屈的、在闹别扭就别发大笑的）；对不上就别发，只发文字也行。'
  ].join('\n');
}

/** 发送前的表情包策略提示（软策略）。 */
export function buildStickerStrategyHint(level = 1) {
  // 活跃度引导放在系统提示的策略段里（而不是"本次输入"的【表情包用法】）——
  // 同一主题两处引导会左右脑互搏（Kondius 2026-09-07）：策略讲时机、档位讲频率，
  // 合并成一处由档位直接改写频率行。
  // ⚠️ 索引严格对应 0~3 档，与 ui 的 STICKER_LEVELS 一致。
  const freqByLevel = [
    '表情包是备选项，不勉强；纯文字回应完全没问题。',
    '频率：普通闲聊不用每条都配；大约每 3~5 轮来一张就够，热闹/玩梗时可以更密，但不要连续刷屏。',
    '频率：回应、吐槽、接梗时优先考虑配一个贴切的表情，让对话更有活人感；别每次都用同一张。',
    '频率：你是表情包爱好者——能配表情的地方尽量配，接梗/调侃/附和时几乎都会带一张，聊天要有表情包的烟火气；注意换着用，不要连发同一张。'
  ][Math.min(3, Math.max(0, Number(level) || 0))];
  return [
    '【表情包策略：像真人一样用，不刷屏】',
    '- 合适时机：被戳中笑点/槽点、接梗、怼人、赞同、自嘲、安慰、无语、赢了/输了、告别/晚安、别人发了表情时回一张，都可以自然用。',
    `- ${freqByLevel}`,
    '- 选择：优先用备注（desc）和你的记忆（localNote/tags）能准确对上语境的；没有备注/不确定的表情，先 get_sticker_image 看图再决定，不要瞎发。',
    '- 发送：用 send_sticker；一条消息只能是一张表情，不能在同一气泡里附带文字；想说的话先用 send_message 作为单独气泡发出，再单独发表情。',
    '- 不要：在严肃/正式/敏感话题硬塞表情；不要每次都用同一个；不要一条消息里塞多个表情；不要把文字和表情混在同一个气泡里。'
  ].join('\n');
}

export function applyStickerNote(entries, id, patch = {}) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({
    ...target,
    localNote: patch.note !== undefined ? String(patch.note ?? '').trim() : target.localNote,
    tags: Array.isArray(patch.tags) ? patch.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : target.tags,
    usage: patch.usage !== undefined ? String(patch.usage ?? '').trim() : target.usage,
    source: patch.source || target.source || 'ai',
    updatedAt: nowIso()
  });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}

export function markStickerUsed(entries, id, context = '') {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({
    ...target,
    useCount: (target.useCount || 0) + 1,
    lastUsedAt: Date.now(),
    lastContext: String(context || '').slice(0, 200),
    updatedAt: nowIso()
  });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}

/** 换掉一条表情的图源（收藏表情的临时链接过期后，用 get_msg 拿到的新链接顶上来）。 */
export function refreshStickerUrl(entries, id, url) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target || !url) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({ ...target, url: String(url), urlAt: Date.now(), deadAt: '', updatedAt: nowIso() });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}

/** 标记一条表情的图源已失效：仍留在库里，但不再进提示词、不再被选用。 */
export function markStickerDead(entries, id, reason = '') {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({ ...target, deadAt: nowIso(), updatedAt: nowIso() });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}
