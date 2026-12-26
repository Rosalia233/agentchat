import { pathToFileURL as localPluginUrl } from 'node:url';
import { existsSync as pluginExists } from 'node:fs';
import { join as pluginPath } from 'node:path';
import { localPaths } from './platform-local-paths.js';
// 原生工具集（OpenAI function calling 格式）。
// 与原版 MCP 工具的关键区别：每个工具自动绑定本次运行对应的会话（chatKey），
// 不再需要 key/token 参数 —— 模型物理上无法把消息发到别的群/私聊，安全性反而更强。
//
// 工具命名去掉了 qq_ 前缀（更短，省 token）。
import { getConfig } from './config.js';

// ── IMAGE-GUARD：发图三道闸（2026-09-15）──────────────────────────────────
// 实测：他发了一张图 + 一条技术任务，桐子**把那张图原样发回来两次**（他回「这什么玩意」）。
// 病根是 send_image 的描述允许「会话里出现过的地址」—— 那包含他刚发来的图。
const IMAGE_POOL = new Map();   // chatKey -> [{ url, at }]（search_images 给过的地址）
const POOL_TTL_MS = 30 * 60 * 1000;
function noteImagePool(chatKey, urls = []) {
  const now = Date.now();
  const keep = (IMAGE_POOL.get(chatKey) || []).filter((x) => now - x.at < POOL_TTL_MS);
  for (const u of urls) if (u) keep.push({ url: String(u), at: now });
  IMAGE_POOL.set(String(chatKey), keep.slice(-30));
}
export function inImagePool(chatKey, url) {
  const now = Date.now();
  const list = (IMAGE_POOL.get(String(chatKey)) || []).filter((x) => now - x.at < POOL_TTL_MS);
  return list.some((x) => x.url === String(url));
}
/** QQ 图链的 rkey/query 每次都变 —— 比 host+path 才靠得住 */
function normImgUrl(u) {
  try { const x = new URL(String(u)); return x.host + x.pathname; } catch { return String(u || ''); }
}
/** 别人（尤其哥哥）刚发来的图地址集合 */
function incomingImageUrls(ctx) {
  const out = new Set();
  const trig = Array.isArray(ctx?.session?.trigger) ? ctx.session.trigger : [];
  for (const m of trig) for (const md of (m?.media || [])) {
    if (!String(md?.kind || '').includes('image')) continue;
    if (md.url) out.add(normImgUrl(md.url));
    if (md.file) out.add(String(md.file));
  }
  try {
    for (const m of (ctx?.store?.recent?.(ctx.chatKey, { limit: 20 }) || [])) {
      if (!m || m.self) continue;
      for (const md of (m.media || [])) {
        if (!String(md?.kind || '').includes('image')) continue;
        if (md.url) out.add(normImgUrl(md.url));
        if (md.file) out.add(String(md.file));
      }
    }
  } catch { /* 拿不到就只靠 trigger */ }
  return out;
}
const IMG_SENT = new Map();   // chatKey -> number[]（本会话发过图的时间）
function countRecentImages(chatKey, windowMs) {
  const now = Date.now();
  const arr = (IMG_SENT.get(String(chatKey)) || []).filter((t) => now - t < windowMs);
  IMG_SENT.set(String(chatKey), arr);
  return arr.length;
}

// ── QUOTE-REPLY：模型没给引用时，自动补上"它正在回的那条" ────────────────
// 为什么放在发送层而不是只改提示词：4B 守不住格式，实测 65% 的回复没引用；
// 靠"教它"是概率问题，靠这里补是确定性的。
// 取哪条：
//   ① 模型给了 atUserId → 触发批里该发送者的**最后一条**
//   ② 否则            → 触发批里**最后一条**非自己发的消息（她正在回的那句）
//   ③ 触发批为空（主动找聊/冷场开话题）→ 不引用（没有可引用的东西）
/** PEOPLE-AWARE：这条消息是不是**在跟我说话**（@我 / 引用我 / 叫我名字 / 提问我）。 */
function isTalkingToMe(m, session) {
  if (!m || m.self === true) return false;
  const text = String(m.text ?? '');
  const nick = String(session?.selfNickname || '').trim();
  const bot = String(session?.botName || session?.selfNickname || '').trim();
  if (text.includes('@你')) return true;                                   // 入站渲染成「@你」
  if (nick && text.includes(nick)) return true;
  if (bot && text.includes(bot)) return true;
  // [引用 X：…] 里 X 是我
  const q = text.match(/^\[引用\s*([^：:]{1,20})[：:]/);
  if (q) {
    const who = String(q[1]).trim();
    if (who === '我' || (nick && who.includes(nick)) || (bot && who.includes(bot))) return true;
  }
  return false;
}

/**
 * 选引用目标。优先级（越靠前越可靠）：
 *   ① 模型显式给的
 *   ② 模型给的 atUserId → 那个人的最后一条
 *   ③ 触发批里**确实在跟我说话**的最后一条（@我/引用我/叫我名字）
 *   ④ 触发批里**主人发的**最后一条
 *   ⑤ 触发批里最后一条非自己的
 * ⚠️ 但 ③④⑤ 只在"这一批确实有人冲我说话"时才用兜底。
 *    整批都是别人之间的闲聊 → **一个都不引**（宁可不引，也别像实测那样去引用无关群友的
 *    「关我什么事」）。
 * QUOTE-ANCHOR-FIX（2026-10-02，Nono："应该引用的是我摸摸头的那句话才对"）：
 *   大肥鱼群 10:35 实锤——哥哥 10:31:49 说「摸摸头」，同批混着群友互聊，她回复却
 *   引到了批尾群友的话。病根：兜底⑤"最后一条非自己的"在多人混聊批里几乎必然引错。
 *   修法：兜底链里把「跟我说话的人的最后一条」排在「主人」之后、批尾之前——
 *   即优先级变为 ③①②④ → 冲我说话者的最后一条 → 主人 → 最后才批尾；
 *   且主人不在批里时，若有人冲我说话，直接引那个人（而不是掉到⑤）。
 */
function pickQuoteTarget(session, atUserId = null, ownerId = '') {
  const tr = Array.isArray(session?.trigger) ? session.trigger : [];
  const usable = (m) => m && m.self !== true
    && m.mid !== null && m.mid !== undefined && String(m.mid) !== '';
  if (!tr.length) return null;
  const at = String(atUserId ?? '').trim();
  if (at) {
    for (let i = tr.length - 1; i >= 0; i -= 1) {
      if (usable(tr[i]) && String(tr[i].senderId ?? '') === at) return tr[i].mid;
    }
  }
  // ③ 冲我说话的人的最后一条（QUOOTE-ANCHOR-FIX：这是最该引的那句）
  for (let i = tr.length - 1; i >= 0; i -= 1) {
    if (usable(tr[i]) && isTalkingToMe(tr[i], session)) return tr[i].mid;
  }
  const hasAnyAddressed = tr.some((m) => usable(m) && isTalkingToMe(m, session));
  if (!hasAnyAddressed) {
    // 整批没人冲我说话 → 只认主人，否则不引（宁可不引，也别引无关群友）
    const owner = String(ownerId || '').trim();
    if (owner) {
      for (let i = tr.length - 1; i >= 0; i -= 1) {
        if (usable(tr[i]) && String(tr[i].senderId ?? '') === owner) return tr[i].mid;
      }
    }
    return null;
  }
  // 理论不可达（hasAnyAddressed=true 时 ③ 已返回），保险丝：仍不引批尾之外的无主消息
  return null;
}

/**
 * QUOTE-ID-GUARD：这个 mid 在会话里真的存在吗？
 *
 * 为什么必须有：实测模型会**编 mid**。2026-09-14 18:48:48 那轮，真实触发 mid 是
 * 526673462，模型给的却是 526673461 / 526673460（往前递减）。这两个 id 在群里不存在，
 * QQ 的引用卡片就渲染成 1970/01/01 08:00。onebot.sendText 只校验格式，管不了存在性。
 *
 * 查三处：① 本次触发批 ② 最近记录（模型可能引用【过去状态】里的旧消息）
 *         ③ store.findByMid（精确查）
 */
function quoteIdExists(ctx, id) {
  const target = String(id ?? '').trim();
  if (!target) return false;
  const tr = ctx?.session?.trigger;
  if (Array.isArray(tr) && tr.some((m) => m && String(m.mid) === target)) return true;
  try {
    if (ctx?.store?.findByMid?.(ctx.chatKey, target)) return true;
  } catch { /* 查询失败就当不存在，宁可不引 */ }
  try {
    const recent = ctx?.store?.recent?.(ctx.chatKey, { limit: 200 }) || [];
    if (recent.some((m) => m && String(m.mid) === target)) return true;
  } catch { /* 同上 */ }
  return false;
}

/** 统一入口：模型给的优先，没给就按上面规则补。alwaysQuote=false 可整体关掉。 */
function resolveQuoteTarget(ctx, args) {
  const given = args?.replyToMessageId;
  if (given !== undefined && given !== null && String(given).trim() !== '') {
    // QUOTE-ID-FIX①: 提示词里 id 渲染成 "#数字"，模型常把 # 一起抄回来
    // （实测 2026-09-15：#1719555969 / #-390303497 都因带 # 被判"不存在"，
    // 模型想引的其实就是那条）。先剥 # 再查。
    // QUOTE-ID-GUARD: 编出来的 id 一律作废 —— 否则 QQ 渲染成 1970/01/01 08:00
    // TYPE-KEEP（2026-09-15 修）：**类型要保持一致**。原来无条件 `return id`（字符串），
    // 模型给数字 111 会变成 '111' 一路传到 onebot。现在：原样没改就回原值；剥过 # 的按数字还原。
    const raw = String(given).trim();
    const id = raw.replace(/^#/, '').trim();
    if (id && quoteIdExists(ctx, id)) {
      if (raw === id) return given;                             // 没动过 → 原值/原类型
      return /^-?\d+$/.test(id) ? Number(id) : id;              // 剥了 # → 纯数字就还原成数字
    }
    // QUOTE-ID-FIX②: 模型把 atUserId 塞进了 replyToMessageId（实测 2026-09-15：
    // 直接传了主人 QQ 3292181367）。这个"id"正好是触发批里某个发送者的 QQ 时，
    // 按"引用那个人最后一条"处理 —— 这正是模型想要的效果。
    const tr = Array.isArray(ctx?.session?.trigger) ? ctx.session.trigger : [];
    const asSender = tr.filter((m) => m && m.self !== true
      && String(m.senderId ?? '') === id && String(m.mid ?? '') !== '');
    if (asSender.length) return asSender[asSender.length - 1].mid;
    // QUOTE-ID-FIX③: 模型明确想引一条、但 id 查无此消息 → 宁可不引。
    // 以前会掉进下面的兜底链去引"触发批最后一条"——那往往是另一个人在说另一件事，
    // 卡片一挂出来就是"瞎引用"。不引比错引好。
    console.warn(`[quote] 丢弃模型给的不存在的 replyToMessageId=${given}（会话里查无此消息，本轮不引用）`);
    return null;
  }
  const shape = getConfig().send?.reply || {};
  if (shape.alwaysQuote === false) return null;
  try {
    const picked = pickQuoteTarget(ctx?.session, args?.atUserId, ctx?.ownerId || ctx?.session?.ownerId || '');
    // 兜底路径理论上只会挑到触发批里的 mid，但既然有校验函数就一起过一遍
    return picked && quoteIdExists(ctx, picked) ? picked : null;
  } catch { return null; }
}
export { resolveQuoteTarget, pickQuoteTarget };
import { normalizeMessageList, unquoteJsonString } from './util.js';
// 02-reply-safety: 参数兜底解析（模型把数组文本/表情注解塞进参数里）
import { recoverLooseSend, extractStickerAnnotation } from './inline-calls.js';
import { formatStickerList, stickerUrlNeedsRefresh } from './stickers.js';
import { emoteLabel, isStickerMessage, renderMediaText } from './util.js';
import { validateImageUrl, probeImageAlive, safeFetchBinary } from './safe-fetch.js';
import { webSearch, webFetch, bingImageSearch, hd2WikiLookup, sanitizeQuery } from './web-search.js';
import { queryModelPrice, modelVerdict, modelRecommendations, normalizeModelQuery, queryModelQuality } from './model-price.js';   // MODEL-PRICE：模型比价 + 素质口碑
import { expandForwardNodes, extractMediaFromSegments } from './onebot.js';

async function downloadImageAsDataUrl(url, timeoutMs = 30000) {
  const safeUrl = await validateImageUrl(url);
  const { buffer, contentType } = await safeFetchBinary(safeUrl);
  if (!buffer || !buffer.length) throw new Error('图片内容为空');
  const mime = detectMime(buffer) || String(contentType || 'image/jpeg').split(';')[0];
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function detectMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (buf.toString('ascii', 0, 8) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

import { getConversationMemoryTools } from './conversation-memory/bridge.js';   // WIRE:07-conversation-memory:cm-import
import { isAddressedTo, conversationIsWithMe, filterFillerBatch } from './self-talk-guard.js';   // SELF-TALK-GUARD
import { sanitizeBatch } from './leak-guard.js';   // LEAK-GUARD

import { getMemeTools } from './memes-bridge.js';   // WIRE:09-knowledge-memes:memes-import

import { reverseImageSearch } from './reverse-image.js';   // WIRE:10-reverse-image:import
import { buildComputerTools } from './tools-computer.js';  // COMPUTER-TOOLS（2026-10-25）：list_dir/read_file/write_file/delete_file/run_command

function ok(payload) {
  return { content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 1) };
}

function err(message) {
  return { content: `错误：${message}`, isError: true };
}

// ── 检索预算：一次运行里"查东西"的次数上限 ─────────────────────────────────
//
// 为什么需要（2026-09-11 实测数据）：一次运行里模型会**换着词反复试**——
//   `#查询 野狼 数值`   → 24 次检索（hd2_wiki 换了 8 种拼写 Wolf/Lone Wolf/Vehicles/…）
//   `@你 查询魔虚罗…`    → 24 次检索
//   `#DSH …`（跑偏到旧话题）→ 22 次检索
// 这 9 个"检索 ≥6 次"的会话一共吃掉 **199 万 token**，而且换词并没有换来答案。
// 每次工具调用都要把**整段上下文**重发一遍，所以检索次数是成本的乘数，不是加法。
//
// 两道闸：soft 之后每次结果尾巴上加一句"别再换词了"；hard 直接拒绝并让它拿现有材料回答。
const RETRIEVAL_LIMITS = {
  web_search: { soft: 3, hard: 5 },
  web_fetch: { soft: 3, hard: 5 },
  hd2_wiki: { soft: 2, hard: 4 },
  search_images: { soft: 2, hard: 3 },
  list_stickers: { soft: 3, hard: 6 }
};
// 所有检索类工具加起来的上限（防止"每个都没超但一共查了十几次"）
const RETRIEVAL_TOTAL_HARD = 9;

/** 取（必要时初始化）本次运行的检索计数器 / 同轮查重缓存。 */
function retrievalStore(ctx) {
  if (!ctx.session || typeof ctx.session !== 'object') return null;
  if (!ctx.session.retrieval || typeof ctx.session.retrieval !== 'object') {
    ctx.session.retrieval = { counts: {}, cache: {} };
  }
  const r = ctx.session.retrieval;
  if (!r.counts || typeof r.counts !== 'object') r.counts = {};
  if (!r.cache || typeof r.cache !== 'object') r.cache = {};
  return r;
}

/** 同一个查询归一化成缓存键（忽略大小写和空白）。 */
function retrievalKey(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * 检索前的闸门。
 * @returns {{go:true, n:number, lim:object, cacheKey:string}|{go:false, response:object}}
 */
function beginRetrieval(ctx, name, key = '') {
  const store = retrievalStore(ctx);
  const lim = RETRIEVAL_LIMITS[name] || { soft: 3, hard: 6 };
  const cacheKey = key ? `${name}|${retrievalKey(key)}` : '';
  if (!store) return { go: true, n: 1, lim, cacheKey };
  // 同一轮里查过一模一样的东西 → 直接把上次结果还给它，不再发一次网络请求
  if (cacheKey && store.cache[cacheKey]) {
    return {
      go: false,
      response: ok(`【同一次运行里已经查过「${key}」，这里直接给上次的结果，没有重复请求】\n${store.cache[cacheKey]}`)
    };
  }
  const n = (store.counts[name] = (store.counts[name] || 0) + 1);
  const total = (store.counts.total = (store.counts.total || 0) + 1);
  if (n > lim.hard || total > RETRIEVAL_TOTAL_HARD) {
    return {
      go: false,
      response: err(
        `本轮检索次数已经用完（${name} 第 ${n} 次，本轮共 ${total} 次）。`
        + '**不要再调用任何检索类工具了**：用上面已经拿到的内容回答；'
        + '如果确实没查到，就直接说"没查到 / 这个我不确定"，不要继续换关键词碰运气。'
      )
    };
  }
  return { go: true, n, lim, cacheKey };
}

/** 检索后：存进同轮缓存 + 超软上限时在结果尾巴上贴一句收敛提醒。 */
function endRetrieval(ctx, name, pre, response) {
  if (!response || typeof response !== 'object') return response;
  const content = typeof response.content === 'string' ? response.content : '';
  const store = retrievalStore(ctx);
  if (store && pre?.cacheKey && content && !response.isError) store.cache[pre.cacheKey] = content;
  if (!pre || response.isError || !content) return response;
  if (pre.n > pre.lim.soft) {
    response.content = `${content}\n\n⚠️ 本轮 ${name} 已经查了 ${pre.n} 次（够用了）。**别再换关键词试**：`
      + '用上面的内容回答；实在不够就说"没查到"，或者换个方向问群友。';
  }
  return response;
}

/** 每个检索类工具要拿什么当"同一件事"去重。 */
function retrievalKeyOf(name, args) {
  if (name === 'web_fetch') return String(args?.url ?? '');
  return String(args?.query ?? args?.stickerId ?? '');
}

/** 给检索类工具统一套上预算（在 buildToolDefs 出口处一次性包，不改各工具本体）。 */
function withRetrievalBudget(def) {
  if (!RETRIEVAL_LIMITS[def.name]) return def;
  const inner = def.execute;
  return {
    ...def,
    async execute(ctx, args) {
      const pre = beginRetrieval(ctx, def.name, retrievalKeyOf(def.name, args));
      if (!pre.go) return pre.response;
      const response = await inner(ctx, args ?? {});
      return endRetrieval(ctx, def.name, pre, response);
    }
  };
}

// 找不到消息 id 时，把当前会话真实可见的 id 告诉模型，避免它继续瞎猜。
function midHint(ctx) {
  const mids = ctx.store.recent(ctx.chatKey, { limit: 60 })
    .map((m) => m.mid)
    .filter((v) => v !== null && v !== undefined && String(v) !== '');
  const uniq = [...new Set(mids.map(String))].slice(-8);
  return uniq.length
    ? `消息 id 只能用聊天记录里每条消息前的 #数字（最近可见：${uniq.join(' ')}），不要自己编`
    : '聊天记录里还没有带 #id 的消息';
}

/**
 * 想看图却传了不存在的 id 时给的提示：直接列出**最近确实带图的消息**。
 *
 * 为什么要单做一版：实测 `get_message_images` 报"找不到消息"基本都发生在模型凭印象编 id 的时候，
 * 而它真正需要的是"哪几条有图"。把带图消息的 id 摆出来，它下一轮就能直接调对，
 * 不用再翻 history、也不用试第二次（2026-09-11）。
 */
function imageMidHint(ctx) {
  const rows = ctx.store.recent(ctx.chatKey, { limit: 120 })
    .filter((m) => (m.media || []).some((x) => x.kind === 'image' && x.url) && m.mid !== null && m.mid !== undefined && String(m.mid) !== '')
    .slice(-6)
    .map((m) => `#${m.mid}（${String(m.senderName || '').slice(0, 8)}：${String(m.text || '[图片]').slice(0, 14)}）`);
  return rows.length
    ? `最近带图的消息是：${rows.join('　')} —— 直接用这些 #数字，不要自己编。`
    : '最近没有带图的消息（也可能图已经过期）。';
}

// 需要数字 QQ 号但模型传了名字时，把当前会话真实可见的成员列出来，让它选一个。
function memberHint(ctx) {
  const members = ctx.store.activeMembers(ctx.chatKey, 8);
  if (!members.length) return '当前没有可用的成员列表，请先等有群友发言后再试';
  const lines = members.map((m) => `- ${m.name}：${m.userId}`).join('\n');
  return `请从当前会话成员里选一个 QQ 号填进去：\n${lines}`;
}

/**
 * 找不到表情时给的提示：直接把当前会话真实存在的表情（id + 备注）列几条出来。
 *
 * 以前只写"请先用 list_stickers 获取有效 id"，而**提示词里的表情清单只有备注、没有 id**，
 * 于是模型把备注当 id 传进来 → 24 小时内 45 次"找不到表情 <整整一句描述>"。
 * 与其让它再花一轮去 list_stickers，不如就地把它刚看到的那些表情的真实 id 给它（2026-09-11）。
 */
function stickerHint(ctx, ref = '') {
  try {
    const entries = (ctx.stickers?.entries || []).filter((e) => !e.deadAt);
    if (!entries.length) return '现在没有可用的表情。';
    const key = String(ref ?? '').toLowerCase();
    const score = (e) => {
      const hay = `${e.desc || ''} ${e.localNote || ''} ${(e.tags || []).join(' ')}`.toLowerCase();
      if (!key) return e.useCount || 0;
      let s = 0;
      for (const ch of new Set(key)) if (ch.trim() && hay.includes(ch)) s += 1;
      if (hay && key && (hay.includes(key) || key.includes(hay.trim()))) s += 5;
      return s * 10 + (e.useCount || 0);
    };
    const top = [...entries].sort((a, b) => score(b) - score(a)).slice(0, 5);
    const lines = top.map((e) => `- ${e.id}：${(e.localNote || e.desc || '无备注').slice(0, 40)}`).join('\n');
    return `可用的表情长这样（把 **id** 原样传进来，不要传描述）：\n${lines}`;
  } catch {
    return '可以先用 list_stickers 看可用 id。';
  }
}

/**
 * 这个图源要不要先换新？规则在 stickers.js（发送前判断 + 启动时批量修，共用同一套标准）。
 * 换一次只要一次 get_msg（几十毫秒），比"发失败 → 报错 → 再换"省一整轮上下文（2026-09-11）。
 */
function needsFreshUrl(sticker) {
  return stickerUrlNeedsRefresh(sticker);
}

/**
 * 把"收藏来的表情"（id = collected_<原消息id>）的图源刷新成 QQ 当前签发的链接。
 *
 * 为什么需要：collect_sticker 存下的是消息里那条 `multimedia.nt.qq.com.cn/download?...&rkey=…`，
 * **rkey 会过期**（实测 400 invalid rkey）。但原消息还在，用 get_msg 能拿回一条**带新 rkey** 的链接。
 *
 * @returns 刷新成功返回带新 url 的条目（并写回表情库），否则 null
 */
async function refreshCollectedStickerUrl(ctx, sticker) {
  try {
    const m = /^collected_(-?\d+)$/.exec(String(sticker?.id || ''));
    if (!m || !ctx.onebot?.getMsg) return null;
    const mid = m[1];
    const data = await ctx.onebot.getMsg(mid);
    const segs = Array.isArray(data?.message) ? data.message : [];
    const media = extractMediaFromSegments(segs).find((x) => x.kind === 'image' && x.url);
    if (!media?.url || media.url === sticker.url) return null;
    const updated = ctx.stickers.refreshUrl?.(sticker.id, media.url);
    return updated || { ...sticker, url: media.url };
  } catch {
    return null;
  }
}

function imageParts(text, dataUrls) {
  const parts = [{ type: 'text', text }];
  for (const url of dataUrls) parts.push({ type: 'image_url', image_url: { url } });
  return parts;
}

// ── VISION-PROXY（2026-10-24）──────────────────────────────────────────────
// 为什么要有这个：本机聊天模型 18085（qwen3.8-9b-q4_k_m）**没有 mmproj**，
// 实测把 image_url 发过去直接 HTTP 500「image input is not supported」。
// 而 get_message_images 原来的实现就是 imageParts() → 塞给聊天模型。
// 结论：三姐妹「看图」这条路一直是死的（config 里 api.vision 也因此被关成 false）。
//
// 正确形态：先用本地 VL（18086）把图**变成文字**，再把文字交给看不见图的聊天模型。
// 这不是降级 —— 对 2B 级 VL 来说，让它自由描述比让它按结构化 JSON 答更准
//（实测 D1 短问法 9.3s/280tok 能正确说出「脚边有一只黑猫」「三个粉色头发的小人」）。
const VISION_DESCRIBE_PROMPT =
  '用一句中文说清这张图里有什么（谁、在做什么、有什么物件）。'
  + '如果图里有文字或截图内容，把关键文字念出来。不超过 40 字，只描述不评价。';

/**
 * 调本地 VL 把一张图变成一段文字描述。
 * @returns {Promise<string>} 描述文本（失败抛错，由调用方决定降级）
 */
async function describeImageViaProxy(baseUrl, dataUrl, { model = 'vl', timeoutMs = 60000 } = {}) {
  const url = String(baseUrl).replace(/\/+$/, '') + '/chat/completions';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: VISION_DESCRIBE_PROMPT },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      }],
      max_tokens: 120,
      temperature: 0.2,
      // Qwen3-VL 的 thinking 会吃掉 max_tokens，显式关掉
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`视觉代理 HTTP ${res.status}：${(await res.text()).slice(0, 120)}`);
  const d = await res.json();
  const text = String(d?.choices?.[0]?.message?.content ?? '').trim();
  if (!text) throw new Error('视觉代理返回空描述');
  return text;
}

/**
 * 构建绑定一次运行的工具集。
 * ctx: {
 *   chatKey, kind, chatId, selfId, selfNickname, botName,
 *   onebot, store, memory, stickers, sender, session,
 *   emit  (事件上报给 UI/日志)
 * }
 */
export function buildToolDefs() {
  const defs = [
    // ── DRAW-IMAGE（2026-09-26，Nono："根据她的自拍画一个自己头像时只会画一个莫名其妙的女人
    //    和机器人，得像自拍插件一样跟着人设来"）─────────────────────────────
    // 病根：模型手里从来没有画图工具——自然语言让她画，只能 search_images 搜网图
    //（随机二次元女/机器人）。#画图 命令走的 image-draw 插件有一整套人设链路
    //（SELF-PORTRAIT 特征词重组 / SELFIE 状态注入），但模型叫不到它。
    // 修：给模型这个工具，走 image-draw 同款构造 + 生成 + 发图。
    {
      name: 'draw_image',
      description: 'AI 画图并直接发出去（独立气泡）。三种用法：'
        + '① 画你自己/你自拍 → kind="self"（会自动带上你的长相、穿着、此刻状态，别自己描述外貌）；'
        + '② 按他给的话画任意东西 → kind="custom"（prompt 写完整画面描述，中文）；'
        + '③ 他发来一张图让你参考着画/扩展 → kind="custom" + refMessageId（引用那张图的 #数字）+ prompt 写要改什么。'
        + '被要"画你自己/画你头像/来张自拍"时**必须**用这个（kind="self"），别用 search_images 搜网图——搜来的不是你。'
        + '一张图要画几十秒，等结果时别刷屏。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: 'self（画你自己/自拍）或 custom（按描述画）' },
          prompt: { type: 'string', description: 'custom 时：完整画面描述。self 时可留空或补充修饰（如"在阳台上"）' },
          selfie: { type: 'boolean', description: 'kind=self 时：true=此刻自拍视角，false=立绘/头像式全身像。默认 false' },
          refMessageId: { type: ['integer', 'string'], description: '参考图的消息 id（他刚发的那张图的 #数字）——把那张图当底子改' }
        },
        required: ['kind']
      },
      async execute(ctx, args) {
        try {
          const c = getConfig();
          const idc = (c.plugins?.imageDraw) || {};
          if (idc.enabled === false) return err('画图功能已在设置里关闭。');
          // image-draw 插件的同款构造器（人设特征词重组，绝不"画个莫名其妙的机器人"）
          const PLUGIN = [pluginPath(localPaths.app, 'plugins', 'image-draw', 'index.js'),
            ...(!localPaths.packed ? ['D:/deepseek/QQ Agent/resources/app/plugins/image-draw/index.js'] : [])].find(pluginExists);
          const idraw = PLUGIN ? await import(localPluginUrl(PLUGIN).href + '?v=' + Math.floor(Date.now() / 60000)).catch(() => null) : null;
          if (!idraw) return err('画图插件不可用（image-draw 未安装）。');
          const kind = String(args.kind || 'custom').trim().toLowerCase();
          const roleText = String(c.persona?.roleText || '');
          let finalPrompt = '';
          const isSelfie = kind === 'self' && args.selfie === true;
          if (kind === 'self') {
            // self → 人设特征词重组（image-draw SELF-PORTRAIT 同款）
            const style = String(idc.selfPortraitStyle || 'anime style, full body, standing, soft lighting, gentle smile');
            finalPrompt = idraw.buildSelfPortraitPrompt(String(args.prompt || ''), roleText, { style });
          } else {
            const raw = String(args.prompt || '').trim();
            if (!raw) return err('custom 画法需要 prompt（要画什么）。');
            finalPrompt = idraw.sanitizePrompt ? idraw.sanitizePrompt(raw) : raw;
          }
          // API 凭据口径：plugins.imageDraw > 当前 provider（image-draw 同款）
          const apiKey = String(idc.apiKey || c.api?.apiKey || '').trim();
          const baseUrl = String(idc.baseUrl || c.api?.baseUrl || '').trim();
          const model = String(idc.model || 'gpt-image-2.5-sunburst');
          if (!apiKey || !baseUrl) return err('画图接口没配（plugins.imageDraw 或 api.apiKey/baseUrl）。');
          // REF-EDIT（2026-09-26，Nono："发给他一个二次元角色让他根据这个图来生图"）：
          // 他给了参考图（refMessageId）→ getMsg 拿图 → /images/edits 以图扩写；
          // 拿不到图或中转不支持 edits → 兜底纯文字生图（别让整个请求落空）。
          let refNote = '';
          if (args.refMessageId !== undefined && args.refMessageId !== null && String(args.refMessageId) !== '') {
            try {
              const mid = String(args.refMessageId);
              const data = await ctx.onebot.getMsg(mid);
              const segs = Array.isArray(data?.message) ? data.message : [];
              let refUrl = '';
              for (const seg of segs) {
                if (seg?.type === 'image' && seg?.data?.url) { refUrl = String(seg.data.url); break; }
              }
              if (refUrl) {
                const dataUrl = await downloadImageAsDataUrl(refUrl);
                const base64 = String(dataUrl).split(',')[1] || '';
                const buf = Buffer.from(base64, 'base64');
                const mime = String(dataUrl).slice(5, String(dataUrl).indexOf(';'));
                const blob = new Blob([buf], { type: mime || 'image/png' });
                const red = await idraw.generateImageEdit(finalPrompt, blob, {
                  baseUrl, apiKey, model, size: idc.size,
                  timeoutMs: Number(idc.timeoutMs) || 300000,
                  fallbackModels: Array.isArray(idc.fallbackModels) ? idc.fallbackModels : []
                });
                if (red.b64 || red.url) {
                  let rfile = null;
                  if (red.b64) {
                    const fs = await import('node:fs');
                    const path = await import('node:path');
                    const dir = path.join(String(process.env.QQ_AGENT_DATA_DIR || './data'), 'images');
                    fs.mkdirSync(dir, { recursive: true });
                    rfile = path.join(dir, `draw-edit-${Date.now()}.png`);
                    fs.writeFileSync(rfile, Buffer.from(red.b64, 'base64'));
                  }
                  const [ck2, ...cid2Parts] = String(ctx.chatKey).split(':');
                  if (ctx.onebot?.sendSegments) {
                    await ctx.onebot.sendSegments(ck2, cid2Parts.join(':'), [{ type: 'image', data: { file: rfile || red.url } }]);
                    ctx.session.sent.push({ type: 'image', text: '[图片:参考图扩写]', at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
                    ctx.emit('session-update', ctx.session.id);
                    return ok({ sent: true, note: '已按参考图扩写并发送。' });
                  }
                }
              }
            } catch (e) {
              refNote = `（参考图不可用，按文字直画：${String(e?.message ?? e).slice(0, 60)}）`;
            }
          }
          const r = await idraw.generateImage(finalPrompt, {
            baseUrl, apiKey, model,
            size: idc.size, timeoutMs: Number(idc.timeoutMs) || 300000,
            fallbackModels: Array.isArray(idc.fallbackModels) ? idc.fallbackModels : []
          });
          if (!r.b64 && !r.url) return err('画图接口没返回图（' + String(r.error || '未知') + '）。');
          // 发图：b64 落盘后 sendSegments；url 直接发
          let file = null;
          if (r.b64) {
            const fs = await import('node:fs');
            const path = await import('node:path');
            const dir = path.join(String(process.env.QQ_AGENT_DATA_DIR || './data'), 'images');
            fs.mkdirSync(dir, { recursive: true });
            file = path.join(dir, `draw-${Date.now()}.png`);
            fs.writeFileSync(file, Buffer.from(r.b64, 'base64'));
          }
          // URL-SELF-FETCH（2026-09-26）：中转只回 url 时，OneBot 直发外链偶发超时——
          // 失败就服务端自己下载落盘再发文件段，绝不把 URL 当文本漏出去。
          if (!file && r.url) {
            try {
              const dl = await fetch(r.url, { signal: AbortSignal.timeout(60000) });
              if (dl.ok) {
                const buf = Buffer.from(await dl.arrayBuffer());
                if (buf.length > 1000) {
                  const fs = await import('node:fs');
                  const path = await import('node:path');
                  const dir = path.join(String(process.env.QQ_AGENT_DATA_DIR || './data'), 'images');
                  fs.mkdirSync(dir, { recursive: true });
                  file = path.join(dir, `draw-${Date.now()}.png`);
                  fs.writeFileSync(file, buf);
                }
              }
            } catch { /* 自取失败走下面的原 url 直发 */ }
          }
          const [ck, ...cidParts] = String(ctx.chatKey).split(':');
          if (ctx.onebot?.sendSegments) {
            await ctx.onebot.sendSegments(ck, cidParts.join(':'), [{ type: 'image', data: { file: file || r.url } }]);
          } else {
            return err('发送通道不可用（onebot.sendSegments 缺失）。');
          }
          ctx.session.sent.push({
            type: 'image', text: `[图片:${kind === 'self' ? (isSelfie ? '自拍' : '自画像') : '画图'}]`,
            at: new Date().toLocaleTimeString('zh-CN', { hour12: false })
          });
          ctx.emit('session-update', ctx.session.id);
          return ok({ sent: true, note: '图已发出。' });
        } catch (error) {
          return err(`画图失败：${String(error?.message ?? error).slice(0, 120)}`);
        }
      }
    },

    // WIRE:10-reverse-image:identify-tool —— 以图反查（复用本文件里的 downloadImageAsDataUrl / imageMidHint / ok / err）
    {
      name: 'identify_image',
      description: '以图反查：认人 / 认角色 / 找出处（表情、头像、截图、角色图都行）。传 messageId（聊天记录里带图的 #数字）、stickerId（收藏表情 id）或 url 三者之一。'
        + '只在"这是谁 / 哪部作品 / 什么梗"这类要看图溯源时用；认不出就如实说，**不要凭印象猜**。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '消息 id（聊天记录里的 #数字，可能为负）' },
          stickerId: { type: 'string', description: '收藏表情 id（list_stickers 拿）或该表情的备注文字' },
          url: { type: 'string', description: '图片直链 http(s)' }
        }
      },
      async execute(ctx, args) {
        try {
          // 开关在 security.reverseImage（安装器写在那儿）；顶层 reverseImage 也认，方便手写配置
          const revCfg = getConfig().security?.reverseImage || getConfig().reverseImage || {};
          if (revCfg.enabled === false) return err('以图反查已在设置里关闭（security.reverseImage.enabled = false）。');
          let url = String(args?.url || '').trim();
          if (!url && args?.stickerId) {
            const sticker = await ctx.stickers.find(String(args.stickerId));
            if (!sticker) return err(`找不到表情 ${args.stickerId}`);
            url = String(sticker.url || '');
            if (!url) return err(`表情 ${sticker.id} 没有可反查的图片地址`);
          }
          if (!url && args?.messageId !== undefined && args?.messageId !== null && String(args.messageId) !== '') {
            const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
            if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${imageMidHint(ctx)}`);
            const img = (entry.media || []).find((m) => m.kind === 'image' && m.url);
            if (!img) return err(`消息 ${args.messageId} 没有可反查的图片`);
            url = img.url;
          }
          if (!url) return err('要传 messageId / stickerId / url 之一。');
          // QQ 图链（带 rkey）第三方抓不到 → 先落本地 data URL 再传图床；普通公网直链直接交出去
          let dataUrl = '';
          if (/qpic\.cn|multimedia\.nt\.qq|qq\.com/i.test(url) || !/^https?:\/\//i.test(url)) {
            try { dataUrl = await downloadImageAsDataUrl(url); }
            catch (error) { return err(`图片下载失败：${error?.message ?? error}`); }
          }
          const r = await reverseImageSearch(dataUrl ? { dataUrl } : { url });
          const lines = [];
          if (!r.matches.length) lines.push('没查到匹配结果 —— 可以换张更清晰的图，或者如实说认不出来。');
          else {
            lines.push(`以图反查命中 ${r.matches.length} 条：`);
            for (const [i, m] of r.matches.slice(0, 6).entries()) {
              lines.push(`${i + 1}. ${m.title || '(无标题)'}${m.source ? ` [${m.source}]` : ''}${m.url ? `\n   ${m.url}` : ''}`);
            }
          }
          const failed = (r.providers || []).filter((p) => p.error).map((p) => `${p.name}: ${p.error}`);
          if (failed.length) lines.push(`（部分来源不可用：${failed.join('；')}）`);
          if (r.uploaded) lines.push('（这张图是本地图，已上传到临时图床再反查）');
          lines.push('外部识图结果可能有误，拿不准就说不确定，别硬认。');
          return ok(lines.join('\n'));
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'send_message',
      // TOOL-SLIM（2026-09-16）：描述压缩 —— 每轮 12 个工具定义进 prompt（约 2.7k tok），
      // 其中大半是"教学式长文"。压成要点式短句，语义一字不变。错误兜底都在 execute 里，
      // 描述短了模型传错参数也会被 recoverLooseSend / normalizeMessageList 救回来。
      // RELAY（2026-10-15，14:51 实锤）：他说"去家庭群和椿花小柚也说一声"，她只能傲娇打岔——
      // send_message 写死当前会话，她没有任何工具能去别的会话说话。加 targetChatKey：
      // 仅用户明确要求传话/转告时用，白名单校验同合并转发。
      description: '发消息到当前会话。messages：字符串=一条，数组=分多条（推荐）。用户明确让你"去XX群说/转告"时，可加 targetChatKey（群号或群名）发到那个会话。',
      parameters: {
        type: 'object',
        properties: {
          messages: { description: '内容：字符串=一条；数组=分多条', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
          replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id（记录里的 #数字）' },
          atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' },
          targetChatKey: { type: 'string', description: '可选：目标群号/群名。仅当用户明确要求"去那个群说/转告"时填，别自己乱发' }
        },
        required: ['messages']
      },
      async execute(ctx, args) {
        try {
          // RELAY-FIX（2026-10-16 晨，"__sendKey is not defined" 全链路发送报错实锤）：
          // 16:15 加 RELAY 时漏了这段解析——__sendKey 在 send_message 的 execute 内
          // **从未声明**，每次调用都抛 ReferenceError → 发送失败 → 抢救层发原始草稿
          // （未经清洗、未过闸）→ 夜间群聊心声全漏。补上目标解析 + __sendKey 声明。
          let __sendKey = ctx.chatKey;
          {
            const rawTarget = String(args.targetChatKey ?? '').trim();
            if (rawTarget) {
              try {
                __sendKey = await resolveForwardTarget(ctx, rawTarget) || ctx.chatKey;
              } catch (error) {
                return err(String(error?.message ?? error));
              }
              const cfgAllow = getConfig().allow || {};
              const [rk, rid] = String(__sendKey).split(':');
              const rlist = (rk === 'private' ? (cfgAllow.private || cfgAllow.privates || []) : (cfgAllow.groups || []));
              if (Array.isArray(rlist) && rlist.length && !rlist.map(String).includes(String(rid))) {
                return err(`目标 ${__sendKey} 不在白名单里，不能发过去。只能传话到白名单内的会话。`);
              }
              if (rk !== 'group' && rk !== 'private') return err('目标会话非法');
            }
          }
          // 02-reply-safety: 模型有时把 send_message 的**参数**写成整段数组文本
          //   {"messages":"[\"好嘞～\"] [\"初音嘛～\"] [collected_1979302071]"}
          // 正文解析救不到这种情况，必须在参数这一层兜一次。
          let rawMessages = args.messages;
          const loose = recoverLooseSend(rawMessages);
          if (loose && (loose.messages?.length || loose.stickerId)) {
            if (loose.scratchpad && !loose.messages.length) {
              return err('参数里是一整坨草稿（含工具语法），已丢弃；请直接用自然语言重发要说的内容。');
            }
            rawMessages = loose.messages;
            ctx.emit?.('session-update', ctx.session?.id);
            if (loose.stickerId) {
              // 顺便把夹带的表情发出去（失败不影响文字）
              try {
                const st = await ctx.stickers.find(loose.stickerId);
                if (st?.url) await ctx.sender.sendSticker?.(__sendKey, st, {});
              } catch { /* 表情失败忽略 */ }
            }
          }
          let messagesIn = normalizeMessageList(rawMessages);
          // 02-reply-safety: 文字里的 [stickerId=xxx] 注解 → 剥出来单独发表情
          const ann = messagesIn.length ? extractStickerAnnotation(messagesIn.join('\n')) : null;
          if (ann) {
            messagesIn = ann.message ? [ann.message] : [];
            for (const id of ann.ids) {
              try {
                const st = await ctx.stickers.find(id);
                if (st?.url) await ctx.sender.sendSticker?.(__sendKey, st, {});
              } catch { /* 表情失败忽略 */ }
            }
          }
          const messages = messagesIn;
          // TOOL-ARG-CLEAN: 空 messages 以前返回 ok —— 模型以为"成功了"，下一轮继续这么干。
          // 实测一轮里出现了 4 次 {"messages":""} / "[]"。改成 err，让它拿到明确信号。
          if (!messages.length) return err(ann?.ids?.length
            ? '只带了表情注解、没有文字；表情已发出，这轮不用再调 send_message 了。'
            : '消息内容为空。messages 要传字符串或字符串数组，例如 ["在的","咋了"]；不打算说话就什么都别调，直接停。');
          // SELF-TALK-GUARD: 没人在跟她说话时，纯语气词（"诶？""？""草"）不发。
          // 抢话插一句会把自己变成"对话中"：随机概率从 4.3% 抬到 80%，
          // 下一条闲聊又触发她 —— 旁观者看到的就是"自问自答"。
          // 注意：必须放在上面的空消息判定**之后**，否则 "" 会被误报成"只有语气词"。
          let __final = messages;
          try {
            const __ids = {
              selfNickname: ctx.selfNickname || getConfig().persona?.selfNickname || '',
              botName: ctx.botName || getConfig().persona?.botName || '',
              selfId: ctx.selfId || ''
            };
            const __entries = Array.isArray(ctx.session?.trigger) ? ctx.session.trigger : [];
            // 私聊一律算"在跟她说话"；群里则要求被点名，或她正处于有人接话的交流里
            // （RELAY：跨会话传话时看**目标会话**的尾部，别拿当前会话误判）
            const __tail = ctx.store?.recent?.(__sendKey, { limit: 12 }) || [];
            const __addressed = (String(__sendKey).startsWith('private:')
              || isAddressedTo(__entries, __ids)
              || conversationIsWithMe(__tail, __ids));
            const __kept = filterFillerBatch(messages, { addressed: __addressed });
            if (!__addressed && !__kept.length) {
              return err('这批只有语气词/极短句，而且没人在跟你说话 —— 别插话。要么说点有内容的，要么什么都别调，直接停。');
            }
            __final = __kept.length ? __kept : messages;
          } catch { __final = messages; }
          // LEAK-GUARD: 出口再筛一遍（汇点还有一道，双保险）。
          // 被砍光 = 整条都是系统内容 → 明确告诉她只准说人话，别让她以为发成功了。
          let __clean = __final;
          try {
            const __lg = sanitizeBatch(__final);
            if (__lg.leaks.length) {
              const names = [...new Set(__lg.leaks.map((x) => x.name))].join('、');
              if (!__lg.kept.length) {
                return err(`要发的内容里全是系统信息（${names}）—— 那些不许出现在消息里。只说人话：你想做什么、他会不会生气或开心、你什么心情。`);
              }
              __clean = __lg.kept;
            }
          } catch { __clean = __final; }
          const result = await ctx.sender.sendTextBatch(__sendKey, __clean, {
            // QUOTE-REPLY: 没给引用就自动补"正在回的那条"（见 resolveQuoteTarget）。
            // RELAY：跨会话传话不带引用（resolveQuoteTarget 绑的是当前会话的消息）。
            replyToMessageId: __sendKey === ctx.chatKey ? resolveQuoteTarget(ctx, args) : null,
            atUserId: args.atUserId ?? null,
            // PROACTIVE-FRAME：主动找聊轮把标记带给 sender，落进存档（origin='proactive'）
            origin: ctx.session?.proactive === true ? 'proactive' : null,
            // CONTEXT-GATE：把这轮的会话上下文一并交给发送层 —— 它在"发之前"会检查
            // 这句话有没有接上下文（要拿触发批判断"是不是在跟我说话"，要昵称判断"有没有被叫"）。
            // RELAY：传话目标是别的会话，那边的闸要靠目标自己的语境，session 别带过去。
            session: __sendKey === ctx.chatKey ? (ctx.session ?? null) : null,
            selfNickname: ctx.selfNickname || '',
            botName: ctx.botName || ''
          });
          ctx.session.sent.push(...result.sent.map((s) => ({ type: 'text', text: s.text, at: s.at })));
          ctx.emit('session-update', ctx.session.id);
          // SELF-REPLY-LOOP（2026-09-16 00:45 实锤）：一轮里模型连发 6 批，每批都在
          // 回应自己上一批的话（"谁拽挡箭牌"→"我哪敢拽挡箭牌"）。旧 note 说"继续思考
          // 下一步"，等于在鼓励它接着说；而且不告诉它已经发过什么，它忘了就会把
          // 自己的话当成别人的话来接。改法：note 明确"这轮发言已完整，停下来"，
          // 并把已发内容摘要回给它 —— 模型看得见自己刚说了什么，就不会再接自己的话。
          const sentSoFar = (ctx.session.sent || []).map((s) => String(s.text || '').slice(0, 40));
          const note = [
            __sendKey !== ctx.chatKey
              ? `已发到「${__relayName || '目标会话'}」（${sentSoFar.length} 条）。传话完成，本轮到此为止。`
              : `已发送（本轮累计 ${sentSoFar.length} 条）。`,
            '这轮的话已经说完，**到此为止**：不要再调 send_message 发下一批，除非有人刚发来新消息需要回应。',
            '你刚发出的内容：'
          ];
          // GROUP-HUSH（2026-10-15）：群消息被跨机位节流扣下——明确告诉她别重发。
          if (result.hushed) {
            note.unshift('⚠️ 这批**没有发出去**：群里这会儿消息已经很密，被节流扣下了。这是正常的——安静一会儿，别重发。');
          }
          for (const t of sentSoFar.slice(-6)) note.push(`「${t}」`);
          if (sentSoFar.length > 6) note.push(`（更早还有 ${sentSoFar.length - 6} 条，从略）`);
          if (result.failed.length) note.push(`（另有 ${result.failed.length} 条发送失败：${result.failed.map((f) => f.error).join('；')}——成功的不需要重发，失败的请稍后再试或减少条数）`);
          // STALE-GUARD：这批里有"因为对方刚说了新话而作废"的气泡 —— 必须让她知道，
          // 否则她会以为说过了，接着按旧内容往下演（就是"前言不搭后语"的成因）。
          if (result.stale) {
            note.push(`⚠️ 有 ${(result.skipped || []).length} 条**没有发出去**：他在你打字的这段延迟里又说了新话，那几句已经过时了。`
              + '现在**先读他最新那条**，针对它重新组织一句话，别再重复刚才那批的内容。');
          }
          return ok({ sent: result.sent.length, messageIds: result.sent.map((s) => s.messageId), sentTexts: result.sent.map((s) => String(s.text ?? '').slice(0, 60)), note: note.join('\n') });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'send_sticker',
      description: '发一个收藏表情（一条只能一张，不能带文字）。stickerId 从 list_stickers 拿；记不住可传备注文字，会自动认。',
      parameters: {
        type: 'object',
        properties: {
          stickerId: { type: 'string', description: '表情 id（list_stickers 返回的 id），或那张表情的备注文字' },
          replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id（聊天记录里的 #数字）' },
          atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' }
        },
        required: ['stickerId']
      },
      async execute(ctx, args) {
        try {
          // TOOL-ARG-CLEAN: 提示词里每张表情是 `id：备注（用过N次）`，
          // 4B 会把**整行**（含"（用过30次）"）当 stickerId 传回来 —— 实测就是这样。
          const ref = unquoteJsonString(args.stickerId)
            .replace(/[（(]\s*用过\s*\d+\s*次\s*[)）]\s*$/g, '')
            .replace(/[（(]\s*已用\s*\d+\s*次\s*[)）]\s*$/g, '')
            .trim();
          let sticker = await ctx.stickers.find(ref);
          if (!sticker) return err(`找不到表情 ${args.stickerId}。${stickerHint(ctx, ref)}`);
          if (!sticker.url) return err(`表情 ${sticker.id} 没有可发送的图片地址`);
          // 已知会过期的图源：先换新链接再发，省掉那一次注定失败的往返。
          if (needsFreshUrl(sticker)) {
            const healed = await refreshCollectedStickerUrl(ctx, sticker);
            if (healed) sticker = healed;
          }
          // STICKER-PROBE（2026-09-18，Nono："表情包发不出来却说已经发了"）：
          // OneBot 对 image 段的 URL 是"自己去下载"，下载失败会被**静默丢弃**
          //（HTTP 仍回 ok）—— 模型拿到 sent:true，QQ 里却没图。
          // 发送前自己 HEAD 探活一次：死链先尝试换新（collected 系），
          // 换不到就如实报错 + 标死，绝不把"已发送"说出口。
          {
            const probe = await probeImageAlive(sticker.url);
            if (!probe.alive) {
              if (/^collected_/.test(String(sticker.id))) {
                const healed = await refreshCollectedStickerUrl(ctx, sticker);
                if (healed) {
                  const reprobe = await probeImageAlive(healed.url);
                  if (reprobe.alive) {
                    sticker = healed;
                  } else {
                    ctx.stickers.markDead?.(sticker.id, `探活 ${reprobe.status}`);
                    return err(`表情 ${sticker.id} 的图源已失效（HTTP ${reprobe.status}），换新链也没救活。**换一张**，或先 list_stickers 看看还有什么。`);
                  }
                } else {
                  ctx.stickers.markDead?.(sticker.id, `探活 ${probe.status}`);
                  return err(`表情 ${sticker.id} 的图源已失效（HTTP ${probe.status}）。**换一张**，别再试这张。`);
                }
              } else {
                // 非收藏表情（商城/自定义）链接死了也能标记，提示换图
                return err(`表情 ${sticker.id} 的图源当前不可用（HTTP ${probe.status}）。**换一张**试试；如果反复失败，这个表情可能已经失效了。`);
              }
            }
          }
          const send = async (target) => {
            await validateImageUrl(target.url); // 只允许公网 http(s)，防止本地库被污染后诱导 OneBot 抓内网
            // STICKER-RELAY（2026-09-18）：URL 直交 OneBot 会被它自己去下载，
            // 失败时**静默丢图**（HTTP 仍回 ok）。改为本地中转：自己把图拉下来
            //（safeFetchBinary，8MB 限 + SSRF 防护），以 base64 直传 ——
            // OneBot 拿到的是现成字节，不存在"下载失败"这个分支。
            // 注意 safeFetchBinary 返回 { buffer, contentType }（不是裸 Buffer）。
            try {
              const fetched = await safeFetchBinary(target.url, 8 * 1024 * 1024);
              const bin = fetched?.buffer || fetched;
              if (bin && bin.length > 32) {
                const b64 = `base64://${Buffer.from(bin).toString('base64')}`;
                return ctx.sender.sendSticker(ctx.chatKey, { ...target, url: b64 }, {
                  replyToMessageId: resolveQuoteTarget(ctx, args),
                  atUserId: args.atUserId ?? null
                });
              }
            } catch { /* 本地中转失败 → 回退 URL 直发（老路径），让 OneBot 自己试 */ }
            return ctx.sender.sendSticker(ctx.chatKey, target, {
              // QUOTE-REPLY: 表情同样补引用，口径与 send_message 一致
              replyToMessageId: resolveQuoteTarget(ctx, args),
              atUserId: args.atUserId ?? null
            });
          };
          let result;
          try {
            result = await send(sticker);
          } catch (first) {
            // 收藏来的表情（collected_<消息id>）存的是 QQ 的一条**带 rkey 的临时下载链接**，
            // rkey 会过期 —— 实测 24 小时内 132 次发送失败里 76 次都是它
            // （OneBot 回 400 / invalid rkey）。这里用原消息 id 找 QQ 要一条**新签名**的链接再发一次，
            // 并把新链接写回表情库，下次直接用（2026-09-11）。
            const healed = await refreshCollectedStickerUrl(ctx, sticker);
            if (!healed) {
              ctx.stickers.markDead?.(sticker.id, String(first?.message ?? first));
              return err(`发这张表情失败（${String(first?.message ?? first).slice(0, 120)}）。图源可能已经失效了，**换一张**，别再试这张。`);
            }
            sticker = healed;
            try {
              result = await send(sticker);
            } catch (second) {
              ctx.stickers.markDead?.(sticker.id, String(second?.message ?? second));
              return err(`发这张表情失败（${String(second?.message ?? second).slice(0, 120)}）。图源已经失效，**换一张**，别再试这张。`);
            }
          }
          ctx.stickers.markUsed(sticker.id, String(ctx.session.triggerText || '').slice(0, 100));
          ctx.session.sent.push({ type: 'sticker', text: `[表情包:${sticker.desc || sticker.localNote || sticker.id}]`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
          ctx.emit('session-update', ctx.session.id);
          // STICKER-VERIFY（2026-09-18）：OneBot 回 ok ≠ QQ 里真有图。
          // send 发出的 URL 由 OneBot 自己下载，下载失败会被静默丢段。
          // 发送前已经探活过（STICKER-PROBE），这里再留一道回查：mid 反查消息段，
          // 图片段还在才算真送达。查不到/没图段就如实报告，让模型下一轮能补救。
          let verifyNote = '表情已发送。';
          try {
            const mid = result?.message_id;
            if (mid) {
              const data = await ctx.onebot.getMsg(mid);
              const segs = Array.isArray(data?.message) ? data.message : [];
              const hasImage = segs.some((s) => s?.type === 'image');
              if (!hasImage) {
                ctx.stickers.markDead?.(sticker.id, '发送后回查无图片段');
                verifyNote = '⚠ 发送返回成功但回查消息里没有图片（图源可能被丢弃）。这张表情可能坏了，下次换一张。';
              }
            }
          } catch { /* 回查失败不影响主流程（探活已兜过大头） */ }
          return ok({ sent: true, messageId: result?.message_id ?? null, note: verifyNote });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'list_stickers',
      description: '查看/搜索你的 QQ 收藏表情（含备注和你的本地笔记）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选搜索词，匹配备注/笔记/标签' },
          limit: { type: 'integer', description: '最多返回条数，默认 24' }
        }
      },
      async execute(ctx, args) {
        try {
          const result = await ctx.stickers.list(String(args.query ?? ''), Math.min(100, Math.max(1, Number(args.limit) || 24)));
          return ok(result);
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'get_sticker_image',
      description: '查看一个没有备注/不确定含义的表情的图片（视觉模型可直接"看懂"）。',
      parameters: {
        type: 'object',
        properties: { stickerId: { type: 'string', description: '表情 id' } },
        required: ['stickerId']
      },
      async execute(ctx, args) {
        try {
          const sticker = await ctx.stickers.find(args.stickerId);
          if (!sticker) return err(`找不到表情 ${args.stickerId}`);
          if (!sticker.url) return err('该表情没有图片地址');
          const dataUrl = await downloadImageAsDataUrl(sticker.url);
          // VISION-PROXY：同 get_message_images —— 看不见图的聊天模型只能读文字。
          // 这条也走代理，否则打开 api.vision 之后这里会变成 500。
          const vp = getConfig()?.api || {};
          const vpUrl = String(vp.visionProxyUrl || '').trim();
          if (vpUrl) {
            const desc = await describeImageViaProxy(vpUrl, dataUrl, {
              model: String(vp.visionProxyModel || 'vl'),
              timeoutMs: Number(vp.visionProxyTimeoutMs) || 60000,
            });
            return ok({
              stickerId: sticker.id,
              viewed: true,
              localNote: sticker.desc || '',
              description: desc,
              note: `表情 ${sticker.id}（备注：${sticker.desc || '无'}）的图片内容：${desc}`,
            });
          }
          return { content: imageParts(`表情 ${sticker.id}（备注：${sticker.desc || '无'}）：`, [dataUrl]) };
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'sticker_note',
      description: '给一个表情记下你的理解（含义/用法/标签），下次能更准地选用。',
      parameters: {
        type: 'object',
        properties: {
          stickerId: { type: 'string' },
          note: { type: 'string', description: '你的理解/含义' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签列表（可选）' },
          usage: { type: 'string', description: '适用场景（可选）' }
        },
        required: ['stickerId']
      },
      async execute(ctx, args) {
        try {
          const entry = ctx.stickers.note(String(args.stickerId), { note: args.note, tags: args.tags, usage: args.usage });
          if (!entry) return err(`找不到表情 ${args.stickerId}`);
          return ok({ updated: true, id: entry.id, localNote: entry.localNote, tags: entry.tags });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'collect_sticker',
      description: '收藏别人刚发的表情/图片到你的表情库（偶尔用，收藏前先 get_message_images 看图确认）。需要备注一句简短说明。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '那条消息的 QQ 消息 id（聊天记录里的 #数字）' },
          note: { type: 'string', description: '一句简短备注（帮未来的你识别）' }
        },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
          if (!entry) return err(`在当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          const imageMedia = (entry.media || []).find((m) => m.kind === 'image' && m.url);
          if (!imageMedia) return err('该消息没有可收藏的图片');
          const saved = ctx.stickers.collect(args.messageId, { url: imageMedia.url, note: String(args.note ?? '') });
          return ok({ collected: true, id: saved.id, note: saved.localNote });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'send_poke',
      description: '拍一拍。群聊必须传 targetUserId（数字 QQ 号，不知道就先查），私聊默认拍对方。适合代替一句废话、回应别人的拍一拍。别频繁。',
      parameters: {
        type: 'object',
        properties: { targetUserId: { type: ['integer', 'string'], description: '要拍的群友 QQ 号（数字，群聊必填；不知道就先查 get_active_members）' } }
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind === 'group' && (args.targetUserId === undefined || args.targetUserId === null || String(args.targetUserId).trim() === '')) {
            return err(`群聊拍一拍必须传 targetUserId（数字 QQ 号）。${memberHint(ctx)}`);
          }
          let target = args.targetUserId;
          if (target !== undefined && target !== null && String(target).trim() !== '') {
            target = Number(target);
            if (!Number.isInteger(target) || target <= 0) {
              return err(`targetUserId 必须是正整数的 QQ 号（收到：${JSON.stringify(args.targetUserId)}）。${memberHint(ctx)}`);
            }
            await ctx.sender.poke(ctx.chatKey, target);
          } else {
            await ctx.sender.poke(ctx.chatKey, null);
          }
          return ok({ poked: true });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'get_recent_messages',
      description: '往前翻当前会话的更多历史（提示词里只带了最近一段）。返回带 #数字 id，可用于引用/看图。见 [合并转发聊天记录] 用 read_forward 展开。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '最多返回条数，默认 30，最大 100' },
          offset: { type: 'integer', description: '跳过最近 N 条，用于翻更早的消息' }
        }
      },
      async execute(ctx, args) {
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
        const offset = Math.max(0, Number(args.offset) || 0);
        const messages = ctx.store.recent(ctx.chatKey, { limit, offset: offset + (ctx.session.pastStateCount || 0) });
        return ok({
          count: messages.length,
          messages: messages.map((m) => ({
            messageId: m.mid ?? undefined,
            time: new Date(m.ts).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
            sender: m.self ? '我' : m.senderName,
            text: m.text
          }))
        });
      }
    },
    {
      name: 'read_forward',
      description: '展开查看合并转发的聊天记录。消息文本出现 [合并转发聊天记录] 或 [转发消息 …] 占位符时用。参数填那条转发消息前的 #数字（千万别用方括号里那串长 id，会过期报错）。展开结果会写回存档，以后再看就是展开的文本，不用重复调。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '转发消息自己的 QQ 消息 id（聊天记录里的 #数字，可能为负数）' }
        },
        required: ['messageId']
      },
      async execute(ctx, args) {
        // ⚠️ entry 必须在 try **外面**声明：`const entry = …` 写在 try 里的话，
        // catch 里看不到它（块级作用域），一进 catch 就变成 "entry is not defined"（踩过）。
        let entry = null;
        try {
          entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          // 存档里已是展开文本（收消息时已展开/之前展开过）→ 直接给，不再请求 QQ
          if (String(entry.text || '').startsWith('[合并转发 共')) {
            return ok({ messageId: entry.mid, text: entry.text, note: '该转发已展开（读的是存档）' });
          }
          const r = await ctx.onebot.call('get_forward_msg', { message_id: Number(entry.mid) });
          const nodes = Array.isArray(r?.messages) ? r.messages : [];
          const ex = await expandForwardNodes(nodes);
          if (!ex || !ex.text) return err('转发内容为空或已被 QQ 服务端丢弃（发送时间太久）');
          // 写回存档：一次展开，永久升级这条记录（模型/存档页/金句墙都受益）
          ctx.store.updateByMid(ctx.chatKey, entry.mid, { text: ex.text, appendMedia: ex.media || [] });
          return ok({ messageId: entry.mid, text: ex.text, images: (ex.media || []).length });
        } catch (error) {
          // 展开失败（实测 3/3 都是 "download forward message payload is empty" —— QQ 服务端那边已丢弃）：
          // 明确告诉它**这条别再试**，并把占位文本还回去，省掉重复调用。
          return ok({
            messageId: args.messageId,
            expanded: false,
            text: String(entry?.text || ''),
            note: `QQ 没给出这条转发的内容（${String(error?.message ?? error).slice(0, 80)}）。这条已经展不开了，**别再对同一条调用 read_forward**；就按现有文字理解，或者忽略它。`
          });
        }
      }
    },
    {
      name: 'get_active_members',
      description: '查当前会话最近活跃的成员（QQ号、名字、外号、发言时间/数），用于 @、拍一拍或记外号时找人。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '默认 10，最大 20' } }
      },
      async execute(ctx, args) {
        const members = ctx.store.activeMembers(ctx.chatKey, Math.min(20, Math.max(1, Number(args.limit) || 10)));
        return ok({
          members: members.map((m) => {
            // 带上别名：别人喊外号时模型得知道是谁（记忆里可能有 QQ 昵称和它自己听来的外号）
            let aliases = [];
            try { aliases = (ctx.memory?.getMember?.(ctx.chatKey, m.userId)?.aliases || []).filter((a) => a && a !== m.name).slice(0, 5); } catch { /* 记忆读不到就算了 */ }
            return {
              userId: m.userId,
              name: m.name,
              aliases,
              lastSeen: new Date(m.lastTs).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
              recentCount: m.count
            };
          })
        });
      }
    },
    {
      name: 'get_message_detail',
      description: '按 QQ 消息 id 查看单条消息详情（完整文本、发送者、时间）。id 用聊天记录里每条消息前的 #数字，不要自己编。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: 'QQ 消息 id（聊天记录里的 #数字，可能为负数）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
        if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
        return ok({
          messageId: entry.mid,
          time: new Date(entry.ts).toLocaleString('zh-CN', { hour12: false }),
          sender: entry.self ? '我' : entry.senderName,
          senderId: entry.senderId,
          text: entry.text,
          reply: entry.reply
        });
      }
    },
    {
      name: 'get_message_images',
      description: '看懂**真图片**（照片/截图/带字图）。只在正文写 [图片] 且需要图里信息时才用。`[表情]`/`[表情·委屈]` 是情绪不是内容：**别看、别解读**，按情绪接话即可。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: 'QQ 消息 id（聊天记录里的 #数字，可能为负数）' },
          force: { type: 'boolean', description: '仅当群友明确要求"看看这个表情是什么意思"时才传 true 强看表情' }
        },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
          // 编错 id 时直接给"最近确实带图的消息"（它要的就是这个），别让它再猜一轮
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${imageMidHint(ctx)}`);
          const images = (entry.media || []).filter((m) => m.kind === 'image' && m.url);
          if (!images.length) return ok(`消息 ${args.messageId} 没有可查看的图片`);
          // 表情包不下载、不喂给视觉模型：那只是情绪，看懂了也只会让回复变生硬。
          // 实测近 4 小时 79 次看图里 62 次（78%）看的是表情，全是浪费（2026-09-11）。
          if (isStickerMessage(images) && args.force !== true) {
            const labels = [...new Set(images.map((m) => emoteLabel(m.summary)))].join('、');
            return ok({
              messageId: entry.mid,
              viewed: false,
              kind: labels || '表情',
              note: `这条是**表情/表情包**（${labels || '表情'}），它表达的是**情绪**、不是内容 —— 不用看懂它画的是什么。`
                + '直接按这个情绪接一句，或者回一个表情；如果群友明确在问"这表情什么意思"，再传 force: true 看它。'
            });
          }
          const dataUrls = [];
          const failed = [];
          for (const m of images) {
            try { dataUrls.push(await downloadImageAsDataUrl(m.url)); } catch (e) { failed.push(String(e?.message ?? e)); }
          }
          if (!dataUrls.length) return err(`图片获取失败：${failed.join('；')}`);
          const note = failed.length ? `（另有 ${failed.length} 张获取失败）` : '';
          // VISION-PROXY：聊天模型看不见图（18085 无 mmproj，实测 500）→ 先转文字再交。
          // 没配代理时保持老行为（云端视觉模型能直接吃 image_url）。
          const proxy = getConfig()?.api || {};
          const proxyUrl = String(proxy.visionProxyUrl || '').trim();
          if (proxyUrl) {
            const descs = [];
            for (const u of dataUrls) {
              try {
                descs.push(await describeImageViaProxy(proxyUrl, u, {
                  model: String(proxy.visionProxyModel || 'vl'),
                  timeoutMs: Number(proxy.visionProxyTimeoutMs) || 60000,
                }));
              } catch (e) {
                failed.push(`视觉代理：${String(e?.message ?? e)}`);
              }
            }
            if (!descs.length) return err(`图片获取成功但看不懂：${failed.join('；')}`);
            // 返回**文字**而不是图片 part —— 看不见图的聊天模型只能读文字。
            const body = descs.length === 1
              ? descs[0]
              : descs.map((d, i) => `${i + 1}. ${d}`).join('\n');
            return ok({
              messageId: entry.mid,
              viewed: true,
              kind: '图片',
              description: body,
              note: `消息 ${args.messageId} 的图片内容${note}（由本地视觉模型转成文字）：${body}`,
            });
          }
          return { content: imageParts(`消息 ${args.messageId} 的图片内容${note}：`, dataUrls) };
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'memory_append',
      description: '记一条对群友的长期印象（下次自动带上）。只记稳定的：身份关系、风格、爱玩的梗、雷点。userId=QQ号。管理员说"记住…"时必须传 remember=true。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['memberImpression'] },
          userId: { type: ['integer', 'string'], description: '对方 QQ 号（数字）' },
          target: { type: 'string', description: '对方名字（备注名/群名片/昵称）' },
          content: { type: 'string', description: '印象内容（≤120字，稳定、可跨多次聊天使用）' },
          remember: {
            type: 'boolean',
            description: 'true=永久保存。管理员明确说"记住…"时必须传 true'
          },
          importance: { type: 'string', enum: ['normal', 'high'], description: 'high = 重要（分数更高，更不容易被每周清理掉）' },
          evidence: {
            type: 'string',
            enum: ['self_report', 'hearsay', 'inferred'],
            description: '证据来源：self_report=他本人亲口说的；hearsay=别人转述他的事；inferred=你从言行推测的。不确定就传 inferred'
          }
        },
        required: ['category', 'userId', 'content']
      },
      async execute(ctx, args) {
        let userId = String(args.userId ?? '').trim();
        if (!/^\d{1,15}$/.test(userId)) {
          // 常见错误：把聊天记录里的 `#消息id` 当 QQ 号传进来（例：#-1595391258）。
          // 消息 id 是可负数的，QQ 号不会 —— 顺手替它查一次那条消息的发送者，别为这个白跑一轮（2026-09-11）。
          const guess = String(args.userId ?? '').replace(/^#/, '').trim();
          const entry = /^-?\d+$/.test(guess) ? ctx.store.findByMid(ctx.chatKey, guess) : null;
          if (entry && entry.senderId && !entry.self && /^\d{1,15}$/.test(String(entry.senderId))) {
            userId = String(entry.senderId);
          } else {
            return err(`userId 必须是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。${memberHint(ctx)}`);
          }
        }
        // EVIDENCE（2026-09-23 记忆可靠性波）：模型不传 evidence 时按内容开头自动判——
        // "他说/他自述/他自己提过"开头 = self_report（第一手）；"听说/据说是他" = hearsay；
        // 其余（包括"感觉他/应该是/看起来"）= inferred。宁可错标 inferred 不可错标 self_report。
        let evidenceKind = String(args.evidence ?? '').trim();
        if (!['self_report', 'hearsay', 'inferred'].includes(evidenceKind)) {
          const c = String(args.content ?? '');
          if (/^(他说|他自述|他自己(说|提过|讲过)|他亲口)/.test(c)) evidenceKind = 'self_report';
          else if (/^(听说|据说|别人说他|群友说他|他们说)/.test(c)) evidenceKind = 'hearsay';
          else evidenceKind = 'inferred';
        }
        const entry = ctx.memory.append(ctx.chatKey, 'memberImpression', String(args.content ?? ''), {
          userId,
          target: String(args.target ?? '').trim(),
          // LONG-MEMORY: remember=true 进核心层（管理员要求记住的，永不被每周清理）
          source: args.remember === true ? 'owner' : 'model',
          remember: args.remember === true,
          tier: args.importance === 'high' ? 'core' : undefined,
          evidenceKind
        });
        return ok({
          saved: true,
          entry,
          tier: entry?.tier === 'core' ? 'core（永久保存，不会被自动遗忘）' : 'long（会被每周清理按使用频率淘汰）',
          note: `已记在 QQ ${userId} 名下。`
        });
      }
    },
    {
      // LONG-MEMORY：把某条印象钉进核心层 / 取消置顶。管理员专用。
      name: 'memory_pin',
      description: '把某位群友的印象**永久置顶**（核心层，永不被自动遗忘），或取消置顶。管理员要求"记住这个"时用它。传 userId + content（取包含匹配）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pin', 'unpin'], description: 'pin=永久记住；unpin=取消置顶降回普通' },
          userId: { type: ['integer', 'string'], description: '对方 QQ 号' },
          content: { type: 'string', description: '要置顶/取消的内容（pin 时必填；unpin 留空 = 取消该人全部置顶）' }
        },
        required: ['action', 'userId']
      },
      async execute(ctx, args) {
        const userId = String(args.userId ?? '').trim();
        if (!/^\d{1,15}$/.test(userId)) return err(`userId 必须是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。`);
        const content = String(args.content ?? '').trim();
        if (args.action === 'unpin') {
          const r = ctx.memory.unpin(ctx.chatKey, { userId, content });
          return ok({ ...r, note: r.ok ? `已取消 ${r.removed} 条置顶（降回普通印象，会被每周清理）。` : '没找到匹配的置顶项。' });
        }
        if (!content) return err('pin 需要传 content（要永久记住的内容）。');
        const who = String(args.target ?? '').trim() || userId;
        const r = ctx.memory.pin(ctx.chatKey, { userId, target: who, content, byQq: String(ctx.selfId ?? '') });
        if (!r.ok) return err(r.reason || '置顶失败');
        return ok({ ...r, note: `已永久记住（核心层）：${content.slice(0, 40)}` });
      }
    },
    {
      name: 'set_member_alias',
      description: '记群友的外号/别名，下次就能对上人。userId=数字QQ号。只记真听人叫过的。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: ['integer', 'string'], description: '对方的数字 QQ 号' },
          aliases: { type: 'array', items: { type: 'string' }, description: '外号列表，一次可传多个，如 ["灰灰","灰"]' },
          name: { type: 'string', description: '可选：他的现用群名片/简称，用于展示' }
        },
        required: ['userId', 'aliases']
      },
      async execute(ctx, args) {
        const uid = String(args.userId ?? '').replace(/^#/, '').trim();
        if (!/^\d{1,15}$/.test(uid)) {
          const entry = /^-?\d+$/.test(uid) ? ctx.store.findByMid(ctx.chatKey, uid) : null;
          if (!entry?.senderId) return err(`userId 必须是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。${memberHint(ctx)}`);
          args.userId = String(entry.senderId);
        }
        const list = (Array.isArray(args.aliases) ? args.aliases : [args.aliases]).map(String).filter(Boolean);
        const saved = ctx.memory.setAliases(ctx.chatKey, String(args.userId), list, { name: String(args.name ?? '') });
        if (!saved) return err('外号没记上（QQ 号或外号是空的）。');
        return ok({ saved: true, userId: String(args.userId), aliases: saved.aliases, note: '下次运行起会出现在【记忆】里。' });
      }
    },
    {
      name: 'memory_query',
      description: '查看当前会话里你对群友的长期印象。不传 userId 返回全部；传 userId 只看某一个人。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: ['integer', 'string'], description: '可选：只看这个 QQ 号的印象' }
        }
      },
      async execute(ctx, args) {
        const mem = ctx.memory.query(ctx.chatKey);
        const userId = String(args.userId ?? '').trim();
        const list = userId
          ? mem.memberImpression.filter((e) => String(e.userId) === userId)
          : mem.memberImpression;
        return ok({ memberImpression: list });
      }
    },
    {
      name: 'memory_remove',
      description: '删过时/不准的印象。传 userId（推荐）或 target；都不传=删全部。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['memberImpression'] },
          userId: { type: ['integer', 'string'], description: '对方 QQ 号（优先）' },
          target: { type: 'string', description: '对方名字（没有 QQ 号时用）' },
          content: { type: 'string', description: '可选：只删这条' }
        },
        required: ['category']
      },
      async execute(ctx, args) {
        const removed = ctx.memory.remove(ctx.chatKey, 'memberImpression', {
          userId: String(args.userId ?? '').trim(),
          target: String(args.target ?? '').trim(),
          content: String(args.content ?? '').trim()
        });
        return ok({ removed });
      }
    },
    {
      name: 'report_feedback',
      description: '向管理员（控制台）反馈你遇到的问题、困惑或需要人工介入的情况。不要用于聊天。',
      parameters: {
        type: 'object',
        properties: {
          level: { type: 'string', enum: ['info', 'warning', 'error'] },
          message: { type: 'string' }
        },
        required: ['message']
      },
      async execute(ctx, args) {
        const level = ['info', 'warning', 'error'].includes(args.level) ? args.level : 'info';
        ctx.session.feedbacks.push({ level, message: String(args.message ?? '').slice(0, 500), at: Date.now() });
        ctx.emit('feedback', { sessionId: ctx.session.id, chatKey: ctx.chatKey, level, message: String(args.message ?? '') });
        return ok({ reported: true });
      }
    },
    {
      name: 'web_search',
      // TOOL-SLIM：教学细节（连搜 2~3 次 / 用 web_fetch 读正文）压成一句 ——
      // web_fetch 的自动读正文已在 execute 里默认做了，不需要模型配合。
      description: '联网搜索（Bing），返回标题/URL/摘要 + 自动附第 1 条正文。适用：实时信息、梗的含义、不确定的事实。⚠️ 只搜会话里正在聊的事——搜索词必须是别人说过的原词；占位符（[卡片][图片][表情]）就当不知道，别猜话题。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索词（必须来自会话里真实出现过的字面内容）' } },
        required: ['query']
      },
      async execute(ctx, args) {
        try {
          const result = await webSearch(String(args.query ?? ''));
          if (!result.results.length) {
            return ok({ query: result.query, results: [], note: '没有搜到结果，试试换关键词或更具体的说法。' });
          }
          // 自动把第 1 条结果的正文一并读回来。
          //
          // 为什么这么做：工具描述一直写着"对最相关的 1~2 个结果用 web_fetch 读正文，不要只看摘要"，
          // 但实测累计 1580 次工具调用里 web_fetch 只被调过 **1 次** —— 模型就是不肯自己走这一步，
          // 于是回答全靠标题和摘要。与其继续叮嘱，不如把正文直接塞进返回值（2026-09-11）。
          let topPage = null;
          try {
            const first = result.results[0];
            if (first?.url) {
              const page = await webFetch(first.url);
              const body = String(page?.body || '').replace(/\s*\n\s*/g, '\n').trim();
              if (body) {
                topPage = {
                  url: first.url,
                  title: String(first.title || '').slice(0, 120),
                  content: body.slice(0, 1500),
                  truncated: body.length > 1500
                };
              }
            }
          } catch { /* 抓不到就算了：搜索结果本身仍然有用，不要让整次搜索失败 */ }
          return ok({
            query: result.query,
            results: result.results,
            topPage,
            note: topPage
              ? '已自动附上第 1 条结果的正文（topPage.content）。这些内容够用就直接回答；不够再用 web_fetch 读别的结果。'
              : '自动读正文没成功（可能被站点拒绝）。需要细节时用 web_fetch 抓具体那一条。'
          });
        } catch (error) {
          return err(`搜索失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'web_fetch',
      description: '只读抓取网页正文（≤2 万字符）。群友发来链接问"写了什么"时直接抓；配合 web_search 阅读搜索结果的详细内容。禁止访问内网/本机地址。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '要抓取的 http(s) URL' } },
        required: ['url']
      },
      async execute(ctx, args) {
        try {
          const result = await webFetch(String(args.url ?? ''));
          const body = String(result.body || '');
          return ok({
            url: result.url,
            statusCode: result.statusCode,
            truncated: result.truncated || body.length > 8000,
            content: body.slice(0, 8000)
          });
        } catch (error) {
          return err(`抓取失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'search_images',
      description: '联网搜图，返回候选图地址。选定后用 send_image 发。搜不到就换更具体的关键词，别编地址。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '想找什么图，用具体的词（如「Q版 龙娘 表情包」）' },
          limit: { type: 'integer', description: '最多返回几张，默认 6，上限 10' }
        },
        required: ['query']
      },
      async execute(ctx, args) {
        try {
          const q = sanitizeQuery(String(args.query ?? ''));
          if (!q) return err('查询词为空');
          const r = await bingImageSearch(q);
          const limit = Math.max(1, Math.min(10, Number(args.limit) || 6));
          const results = (r.results || []).slice(0, limit).map((x) => ({
            title: x.title,
            imageUrl: x.imageUrl,
            size: x.width && x.height ? `${x.width}x${x.height}` : ''
          }));
          // IMAGE-GUARD：记下给过她的地址 —— send_image 只认这些
          noteImagePool(ctx.chatKey, results.map((x) => x.imageUrl));
          if (!results.length) return ok({ query: q, results: [], note: '没搜到图，换个关键词或更具体的说法再试。' });
          return ok({
            query: q,
            results,
            note: '挑一张用 send_image 发出去。图是独立气泡，不能附带文字；想说话先用 send_message。'
          });
        } catch (error) {
          return err(`搜图失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'send_image',
      description: '发一张网图（独立气泡，不能带文字）。imageUrl 只能用 search_images 刚给的地址，绝不自己编、绝不把别人发来的图丢回去。同会话十分钟内最多发一张。',
      parameters: {
        type: 'object',
        properties: {
          imageUrl: { type: 'string', description: '要发送的图片地址（http/https）' },
          label: { type: 'string', description: '可选：一句话说明这是什么图（只留档，不会发送出去）' },
          replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id' },
          atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' }
        },
        required: ['imageUrl']
      },
      async execute(ctx, args) {
        try {
          const raw = unquoteJsonString(String(args.imageUrl ?? ''));
          const url = await validateImageUrl(raw);   // 只允许公网 http(s)，挡住内网/本机地址
          // IMAGE-GUARD：① 别把他刚发来的图原样丢回去（实测他因此回过「这什么玩意」）
          {
            const mine = normImgUrl(url);
            const his = incomingImageUrls(ctx);
            const hit = [...his].some((x) => x && (x === mine || (x.length > 8 && (mine.includes(x) || String(url).includes(x)))));
            if (hit) return err("这张图是他刚发过来的 —— 别把他的话原样丢回去。要么用话回他，要么用 search_images 另找一张。");
          }
          // ② 只认 search_images 本次给过的地址（send.image.poolOnly:false 可关）
          if (getConfig()?.send?.image?.poolOnly !== false && !inImagePool(ctx.chatKey, url)) {
            return err("这个图片地址不是 search_images 刚给你的 —— 先用 search_images 搜，再用它给的地址发。");
          }
          // ③ 同一个会话短时间内别连发图（默认 10 分钟最多 1 张）
          {
            const win = Number(getConfig()?.send?.image?.windowMs) || 10 * 60 * 1000;
            const max = Number(getConfig()?.send?.image?.maxPerWindow ?? 1);
            if (max > 0 && countRecentImages(ctx.chatKey, win) >= max) {   // maxPerWindow=0 = 不限张数
              return err("这个会话刚发过图了 —— 先用话回他，别一直丢图。");
            }
          }
          const r = await ctx.sender.sendImage(ctx.chatKey, url, {
            label: String(args.label ?? ''),
            // QUOTE-ID-GUARD: 与 send_message 同口径，编造的 mid 一律丢掉
            replyToMessageId: resolveQuoteTarget(ctx, args),
            atUserId: args.atUserId ?? null
          });
          ctx.session.sent.push({
            type: 'image',
            text: `[图片:${String(args.label || url).slice(0, 40)}]`,
            at: new Date().toLocaleTimeString('zh-CN', { hour12: false })
          });
          ctx.emit('session-update', ctx.session.id);
          IMG_SENT.set(ctx.chatKey, [...(IMG_SENT.get(ctx.chatKey) || []), Date.now()].slice(-10));
          return ok({ sent: true, messageId: r?.message_id ?? null, note: '图片已发送。' });
        } catch (error) {
          return err(`发图失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'hd2_wiki',
      description: '查《绝地潜兵2》官方 Wiki（敌人/武器/战略配备/星球/机制）。**别凭印象答**，这游戏更新勤。查询词用**英文**（机炮→Autocannon，终结者→Terminid，机器人→Automaton，光能者→Illuminate，战略配备→Stratagem，战争债券→Warbond）。返回英文，**用中文答**。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '英文关键词，如 "Terminid"、"Autocannon"、"Major Order"' } },
        required: ['query']
      },
      async execute(ctx, args) {
        try {
          const r = await hd2WikiLookup(String(args.query ?? ''));
          return ok(r);
        } catch (error) {
          return err(`查绝地潜兵2 Wiki 失败：${error?.message ?? error}`);
        }
      }
    },
{
      name: 'send_forward',
      description: '把聊天记录打成合并转发发出。默认发当前会话。用户说群名时 targetChatKey 填群名（如「大肥鱼」），不要编造群号；只有数字群号可直接填。最多 20 条。',
      parameters: {
        type: 'object',
        properties: {
          nodes: {
            type: 'array',
            description: '节点列表；与 fromArchive 二选一',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                uin: { type: ['string', 'integer'] },
                content: { type: 'string' }
              },
              required: ['content']
            }
          },
          fromArchive: { type: 'boolean', description: 'true=从存档打包' },
          sourceChatKey: { type: 'string', description: '从哪个会话取存档，默认当前；发到别的群时可填源群' },
          query: { type: 'string', description: 'fromArchive 时可选过滤关键词' },
          limit: { type: 'integer', description: 'fromArchive 时取最近多少条，默认 10，最大 20' },
          targetChatKey: { type: 'string', description: '目标：群号、group:123，或用户说的群名（会模糊匹配群列表）。仅当用户明确要求发到某群时使用' },
          replyToMessageId: { type: ['integer', 'string'] }
        }
      },
      async execute(ctx, args) {
        try {
          if (!ctx.chatKey) return err('缺少当前会话');
          // RELAY（2026-10-15）：目标解析 + 白名单——与合并转发同一套（resolveForwardTarget +
          // cfg.allow）。默认当前会话；用户明确要求跨会话传话才允许改投。
          let __relayTarget = ctx.chatKey;
          let __relayName = '';
          {
            const rawTarget = String(args.targetChatKey ?? '').trim();
            if (rawTarget) {
              try {
                __relayTarget = await resolveForwardTarget(ctx, rawTarget) || ctx.chatKey;
              } catch (error) {
                return err(String(error?.message ?? error));
              }
              const cfgAllow = getConfig().allow || {};
              const [rk, rid] = String(__relayTarget).split(':');
              const rlist = (rk === 'private' ? (cfgAllow.private || cfgAllow.privates || []) : (cfgAllow.groups || []));
              if (Array.isArray(rlist) && rlist.length && !rlist.map(String).includes(String(rid))) {
                return err(`目标 ${__relayTarget} 不在白名单里，不能发过去。只能传话到白名单内的会话。`);
              }
              if (rk !== 'group' && rk !== 'private') return err('目标会话非法');
              if (__relayTarget !== ctx.chatKey) {
                try {
                  const gs = await ctx.onebot.getGroupList();
                  __relayName = (gs.find((x) => x.id === String(rid)) || {}).name || String(rid);
                } catch { __relayName = String(rid); }
              }
            }
          }
          const __sendKey = __relayTarget;
          const cfg = getConfig();
          // 解析目标：默认当前；用户指定才跨会话
          let target = ctx.chatKey;
          const rawTarget = String(args.targetChatKey ?? '').trim();
          if (rawTarget) {
            try {
              target = await resolveForwardTarget(ctx, rawTarget) || target;
            } catch (error) {
              return err(String(error?.message ?? error));
            }
            // 白名单：空名单=全开；非空必须包含目标
            const allow = cfg.allow || {};
            const [kind, id] = target.split(':');
            const list = (kind === 'private' ? (allow.private || allow.privates || []) : (allow.groups || []));
            if (Array.isArray(list) && list.length && !list.map(String).includes(String(id))) {
              // 带上白名单里的真实群，方便模型/人改口
              const names = await (async () => {
                try {
                  const gs = await ctx.onebot.getGroupList();
                  return list.map((gid) => {
                    const g = gs.find((x) => x.id === String(gid));
                    return g ? `${g.name}(${g.id})` : String(gid);
                  }).join('、');
                } catch {
                  return list.join('、');
                }
              })();
              return err(`目标 ${target} 不在白名单里，不能转发过去。白名单有：${names}`);
            }
          }
          const [tKind, tId] = target.split(':');
          if (tKind !== 'group' && tKind !== 'private') return err('目标会话非法');

          const sourceKey = String(args.sourceChatKey || '').trim() || ctx.chatKey;
          let list = [];
          if (args.fromArchive === true) {
            const lim = Math.min(20, Math.max(1, Number(args.limit) || 10));
            const q = String(args.query || '').trim().toLowerCase();
            const recent = ctx.store.recent(sourceKey, { limit: Math.min(200, lim * 8) }) || [];
            list = recent
              .filter((m) => {
                const t = String(m.text || '').trim();
                if (!t || /^\[合并转发聊天记录\]$/.test(t)) return false;
                if (!q) return true;
                return t.toLowerCase().includes(q);
              })
              .slice(-lim)
              .map((m) => ({
                name: m.self ? (ctx.botName || '我') : (m.senderName || String(m.senderId || '群友')),
                uin: m.self ? (ctx.selfId || '0') : String(m.senderId || '0'),
                content: String(m.text || '').slice(0, 500)
              }));
          } else if (Array.isArray(args.nodes)) {
            list = args.nodes.slice(0, 20).map((n) => ({
              name: String(n?.name || '消息').slice(0, 20),
              uin: String(n?.uin || ctx.selfId || '0'),
              content: String(n?.content ?? '').slice(0, 500)
            }));
          }
          list = list.filter((n) => n.content && n.content.trim());
          if (!list.length) return err('没有可转发的内容');
          if (list.length > 20) list = list.slice(-20);

          const result = await ctx.sender.sendForward(target, list, {
            // QUOTE-ID-GUARD: 只有目标就是当前会话时才谈引用；且照样要过存在性校验
            replyToMessageId: target === ctx.chatKey ? resolveQuoteTarget(ctx, args) : null
          });
          // 若发到别的会话，也在那边留一条 self 记录（sender 已 appendSelf 到 target）
          if (target === ctx.chatKey) {
            ctx.session.sent.push({
              type: 'forward',
              text: `[合并转发 共${result.count}条]`,
              at: new Date().toLocaleTimeString('zh-CN', { hour12: false })
            });
          }
          ctx.emit('session-update', ctx.session.id);
          ctx.emit('chat-update', target);
          return ok({
            sent: true,
            target,
            messageId: result.messageId,
            count: result.count,
            note: target === ctx.chatKey ? '已发合并转发到当前会话' : `已转发到 ${target}（用户指定）`
          });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      // MODEL-PRICE（2026-09-18，Nono）：模型比价三合一。
      // 触发话路：别人问「XX 多少钱」→ action=price；
      // 「XX 值得买吗」→ action=verdict；「推荐点 XX 比例的模型」→ action=recs。
      name: 'check_model_price',
      description: '查高达/拼装模型在淘宝、闲鱼、拼多多三平台的行情价。action=price 查某模型多少钱（多数卖家相近价里的最低值）；action=verdict 分析值不值得买（素质+降幅+史低+日元发行价折算）；action=recs 按比例推荐最近降价快且素质优秀的模型；action=quality 查模型素质口碑（hpoi 用户评分 + B站评测视频评论区的正负反馈整合）。有人在聊某个模型的价格/买不买/素质怎么样/求推荐时用这个，别自己编。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['price', 'verdict', 'recs', 'quality'], description: 'price=查价格；verdict=值不值得买；recs=求推荐；quality=素质口碑怎么样' },
          query: { type: 'string', description: '模型名（尽量带比例词，如「mg 沙扎比」；action=recs 时可只传「mg」这样的比例）' },
          limit: { type: 'integer', description: 'action=recs 时最多推荐几个（默认 3）' }
        },
        required: ['action', 'query']
      },
      async execute(ctx, args) {
        try {
          const action = String(args.action || 'price');
          const query = String(args.query ?? '').trim();
          if (!query) return err('模型名是空的——把别人原话里的模型名（最好带比例，如「mg 沙扎比」）传进来。');
          if (action === 'price') {
            const info = await queryModelPrice(query);
            if (info.low === null && !info.jpy) {
              return ok({
                found: false,
                key: info.key,
                note: '三平台都没搜到能用的价格快照。如实说搜不到，别编数字；可以建议换个更常见的写法（带比例词/通假名）。'
              });
            }
            return ok({
              found: true,
              key: info.key,
              low: info.low,
              clusterSize: info.clusterSize,
              allPrices: info.allPrices,
              issueJpy: info.jpy,
              issueCny: info.issueCny,
              rate: info.rate,
              historyLow: info.historyLow,
              dropPct: info.dropPct,
              samples: info.samples,
              sources: info.sources,
              note: 'low = 多数卖家相近价里的最低值（钓鱼价成不了多数簇，天然被滤掉）。issueJpy 是发行日元价、issueCny 是按当前汇率的折算。用它自己的语气回答，别说「根据数据」。'
            });
          }
          if (action === 'verdict') {
            const info = await queryModelPrice(query);
            const v = modelVerdict(query, info);
            return ok({
              ...v,
              allPrices: info.allPrices,
              sources: info.sources,
              note: '这是判据不是结论：calc 是「几算」（每 1000 日元合多少人民币，行话 4.8 算）；vsIssuePct 是现价比发行折算便宜的百分比；dropPct 是她台账里记的降幅；rating 是她对这台的素质评分和拼装体验。综合这些用她自己的判断下结论。'
            });
          }
          if (action === 'recs') {
            const q = normalizeModelQuery(query);
            const recs = modelRecommendations({ scale: q.scale || (query.length <= 4 ? query.toLowerCase() : ''), limit: Number(args.limit) || 3 });
            if (!recs.length) {
              return ok({
                recs: [],
                note: '台账里暂时没有「降幅明显 + 素质优秀」的候选（推荐靠她查过记下的行情积累）。如实说现在还没看到特别值得推的，或者先让她查几台感兴趣的攒行情。'
              });
            }
            return ok({ recs, note: '排序 = 降幅 × 素质评分。用自己的口气推，每台可以带一句体验短评（ratingNote）。' });
          }
          if (action === 'quality') {
            const info = await queryModelQuality(query);
            const hasAny = info.hpoi || (info.bili && (info.bili.commentCount > 0 || info.bili.videos.length > 0)) || info.ownRating;
            if (!hasAny) {
              return ok({
                found: false,
                key: info.key,
                note: 'hpoi 和 B 站都没搜到这台的口碑数据。如实说没查到，别编；可以建议换更常见的写法（带比例词/通假名）。'
              });
            }
            return ok(info);
          }
          return err('action 只能是 price / verdict / recs / quality。');
        } catch (error) {
          return err(`比价失败：${error?.message ?? error}`);
        }
      }
    },
    {
      // ⚠️ 这里**故意没有 finish 工具**（原来是最后一项）。
      //
      // 以前有个 finish(summary) 让模型"明确收尾"，实测 544 轮里被调用 **533 次** —— 每次都要把
      // 整段上下文（约 1.6 万 token）再发一遍，只为了说一句"我完事了"。而循环本来就支持
      // "没有工具调用 = 模型结束思考"（orchestrator 的 `if (!toolCalls.length) break`），
      // 所以这个工具纯粹白花钱：**去掉它 = 每轮少一次 API 调用**（实测 2.06 → 1.1 次左右）。
      // 收尾理由改由 orchestrator 从模型最后输出的文本里截取，诊断信息不丢（2026-09-11）。
      name: 'noop_unused_placeholder',
      description: '',
      parameters: { type: 'object', properties: {} },
      async execute() { return ok({ ok: true }); }
    }
  ];
  // 检索类工具统一套上预算/查重（见 RETRIEVAL_LIMITS 的注释：这一步省的是 token 的大头）
  // 末尾那个占位工具只是为了让上面的数组以 `}` 结尾好改，这里直接滤掉，绝不进 API 请求。
  // WIRE:07-conversation-memory:cm-tools —— 挂上 07 包的长期记忆工具（memory_search / memory_archive / memory_status）
  // WIRE:09-knowledge-memes:memes-tools —— 挂上知识库工具（memory_meme_save / memory_meme_search / memory_meme_tips）
  return [...defs, ...getConversationMemoryTools(), ...getMemeTools(), ...buildComputerTools()].map(withRetrievalBudget).filter((d) => d.name !== 'noop_unused_placeholder');
}

/** 转成 OpenAI tools 参数格式。 */
export function toOpenAiTools(defs) {
  return defs.map((d) => ({
    type: 'function',
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters
    }
  }));
}

/** 找到并执行一个工具调用。返回 { content, isError }，content 为 string 或 parts 数组。 */
export async function executeTool(defs, ctx, name, argsJson) {
  const def = defs.find((d) => d.name === name);
  if (!def) return { content: `错误：未知工具 ${name}`, isError: true };
  let args = {};
  const raw = argsJson ?? '{}';
  try {
    args = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { content: `错误：工具 ${name} 的参数不是合法 JSON：${String(raw).slice(0, 200)}`, isError: true };
  }
  try {
    return await def.execute(ctx, args ?? {});
  } catch (error) {
    return { content: `错误：${error?.message ?? error}`, isError: true };
  }
}

/* ==== PORT:03-image-browse BEGIN（由 scripts/port-image-browse.mjs 生成，勿手改）==== */
// 来源：C:\Users\ZUOHQ\Desktop\deepseek\_incoming\03-image-browse\03-image-browse\src\tools.js

export async function downloadImagesAsDataUrls(urls, { limit = 3 } = {}) {
  const out = [];
  const failed = [];
  let skipped = 0;
  for (const url of (urls || []).slice(0, Math.max(1, limit))) {
    if (!url) continue;
    try {
      const dataUrl = await downloadImageAsDataUrl(url);
      if (visionUnsupported(/^data:(image\/[a-z0-9.+-]+)/i.exec(dataUrl)?.[1])) {
        skipped += 1;
        continue;
      }
      out.push(dataUrl);
    } catch (e) {
      failed.push(String(e?.message ?? e));
    }
  }
  return { dataUrls: out, failed, skipped };
}

/* ==== PORT:03-image-browse END ==== */
