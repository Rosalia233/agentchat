// surf —— 她们的网线（2026-10-25，Nono：「她们可以自由上网冲浪、刷b站视频、
// 看我qq的聊天记录，我全部允许，只要求她们能自由且学到知识」）
// ─────────────────────────────────────────────────────────────────────────────
// 主通路是 **self-life 定时活动**（9B 不会自己决定调工具，§1.2i-d 的结论仍然成立）：
// 安静时段真去拉 B 站热门、真去 Bing 搜一个词读正文、真去翻哥哥的聊天记录，
// 看到的东西写进自己房间的 笔记本/ —— 这就是「学到知识」的载体。
//
// B 站用的是**匿名公开接口**（热门 / 排行），不需要登录态：
//   https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1
//   https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all
// 实测 2026-10-25 直连可用（code:0）。必须带浏览器 UA，否则 412。
//
// 聊天记录：读的是本机 store 的 messages 文件（<data>/messages/*.json，
// 结构 {chatKey, messages:[{ts,senderId,senderName,text,self}]}）。
// Nono 原话「我全部允许」——他是机主，这是他自己的数据。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** 三姐妹各自的兴趣词——刷B站挑片、上网挑题都靠它（贴卡里的爱好）。 */
// INTERESTS-DIGITAL（2026-10-26 15:2x）：**这张表和 CURIOSITY 是同一个坑。**
// 小柚原来写的是 `料理/烘焙/做饭/收纳/缝纫/甜点` —— §1.2k 删的是"她在灶台前干活"，
// 但兴趣词留在"做饭"上，她就会**专挑做饭视频看**，然后聊起来还是"今天看了个炖汤教程"。
// 区别要分清：「做饭 / 烘焙 / 收纳」= 家务动作（删）；「美食 / 探店 / 深夜食堂」= 看别人的视频（留）。
// 桐子（游戏/整活）本来就是屏幕生活不动；椿花（手工/木工/纪录片）是性格不是家务，保留。
export const INTERESTS = {
  xiaoyou: ['猫', '萌宠', '美食', '探店', '治愈', '手作', '日常', '动画'],
  tongzi: ['游戏', '搞笑', '整活', '鬼畜', '动画', '电子', '挑战', '梗', '操作'],
  chunhua: ['手工', '木工', '缝纫', '绘画', '纪录片', '音乐', '安静', '自然', '编织']
};

/** 她们各自「好奇去搜」的种子词（surf 活动用；以后可以换成从哥哥聊天里抽）。 */
// CURIOSITY-DIGITAL（2026-10-26 14:0x，Nono："神神叨叨"→ 看昨晚家庭群记录定位）：
// 这张表是 self-life「上网查东西」的选题池，条目会**逐字变成【今日小事】里的一行**
// （`上网查了「${q}」，记了条笔记`），所以她聊起来会说"我查了围裙裁剪"。
// §1.2k 已经把卡里的家务叙事删干净了（做饭/炖汤/围裙/点心），**但漏了这张表** ——
// 实测 10-26 的 data/daily-events.json 里仍然是：
//   刷B站看了《写了全国所有省份的love me！》 / 上网查了「怎么让汤更浓」 / 上网查了「围裙裁剪」
// 于是"日子是屏幕上发生的事"这条口径被这张表从后门推翻了：她一边没有灶台，一边天天查汤。
// 按 §1.2k 的正向口径重写 —— 小柚的好奇心落在**屏幕上能看见的东西**上，不落在厨房。
// 桐子（游戏/口是心非）本来就是屏幕生活，不动；椿花（手工/气味）保留，那是她的性格不是家务。
const CURIOSITY = {
  xiaoyou: ['弹幕为什么老刷同一句话', '猫为什么踩奶', '视频的倍速到底影响什么', '收藏夹怎么分类才找得到', '秋天适合补什么番', '4K 和 1080 到底差多少'],
  tongzi: ['最近什么游戏好玩', '速通世界纪录', '为什么人会口是心非', '电子斗蛐蛐', '最离谱的游戏BUG', '怎么装作没在意'],
  chunhua: ['蜡烛是怎么做的', '安静的手工艺', '为什么下雨天人想睡觉', '手工装订', '线香的味道', '木头刨花为什么卷']
};

// ── WBI 签名（登录态推荐流必需，2026-10-26）──────────────────────────────────
// 病根：原来只走 popular / ranking 两个**匿名**接口 → 她们刷到的永远是"全站热门大路货"，
// 跟哥哥平时看什么毫无关系。Nono：「能不能真的让她们根据我网页登录的账号去刷视频」。
// 登录态首页推荐 /x/web-interface/wbi/index/top/feed/rcmd 需要 wbi 签名：
//   nav 拿 img_key / sub_key → 按 WBI_TAB 重排取前 32 位当 mixinKey
//   → md5(排序后的query + wts + mixinKey) = w_rid
// cookie 缺失时整条链降级回匿名 popular，老行为一点不变。
const WBI_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

function signWbi(params, imgKey, subKey) {
  const raw = imgKey + subKey;
  const mk = WBI_TAB.map((n) => raw[n] || '').join('').slice(0, 32);
  const wts = Math.round(Date.now() / 1000);
  const q = Object.keys(params)
    .filter((k) => /^[a-zA-Z0-9_-]{1,20}$/.test(k))
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  const query = `${q}&wts=${wts}`;
  return `${query}&w_rid=${crypto.createHash('md5').update(query + mk).digest('hex')}`;
}

/** 取 wbi 两把 key。登录态时顺带返回昵称 —— 用来判断 cookie 还有效没。 */
export async function wbiKeys(cookie, timeoutMs = 12000) {
  const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', ...(cookie ? { cookie } : {}), referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`nav HTTP ${res.status}`);
  const j = await res.json();
  const pick = (u) => String(u || '').split('/').pop().split('.')[0];
  const imgKey = pick(j?.data?.wbi_img?.img_url);
  const subKey = pick(j?.data?.wbi_img?.sub_url);
  if (!imgKey || !subKey) throw new Error('nav 没给 wbi key');
  return { imgKey, subKey, isLogin: j?.data?.isLogin === true, uname: String(j?.data?.uname || '') };
}

/** 登录态首页推荐流：刷到的就是他平时看的那类东西。 */
export async function fetchBiliRcmd(cookie, timeoutMs = 15000) {
  const { imgKey, subKey } = await wbiKeys(cookie, timeoutMs);
  const params = { ps: 20, fresh_type: 4, fresh_idx: 1, fresh_idx_1h: 1, homepage_ver: '', brush: 0, y_num: 4, feed_version: 'V8' };
  const url = `https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?${signWbi(params, imgKey, subKey)}`;
  const res = await fetch(url, {
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', ...(cookie ? { cookie } : {}), referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`rcmd HTTP ${res.status}`);
  const j = await res.json();
  if (j.code !== 0) throw new Error(`rcmd code=${j.code} ${j.message || ''}`);
  return (j.data?.item || [])
    .map((v) => ({
      title: String(v.title || '').trim(),
      up: String(v.owner?.name || '').trim(),
      view: Number(v.stat?.view) || 0,
      like: Number(v.stat?.like) || 0,
      desc: String(v.desc || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      tname: String(v.tname || ''),
      bvid: String(v.bvid || '')
    }))
    .filter((v) => v.title && v.bvid);
}

// ── B 站 ──────────────────────────────────────────────────────────────────
export async function fetchBiliFeed(kind = 'popular', timeoutMs = 15000) {
  // RCMD-LOGIN（2026-10-26）：有 cookie 就走**哥哥账号的首页推荐**（kind='rcmd'/'auto'），
  // 刷到的东西才跟他平时看的相关；没 cookie / 接口挂了就照旧走匿名热门或排行。
  // 降级必须静默且留痕——她"今天没刷到东西"和"cookie 过期了"要看得出区别。
  if (kind === 'rcmd' || kind === 'auto') {
    let cred = null;
    try { cred = biliCredentials(); } catch { /* 没凭据 = 走匿名 */ }
    if (cred?.cookie) {
      try {
        const list = await fetchBiliRcmd(cred.cookie, timeoutMs);
        if (list.length) return list;
      } catch (e) {
        try {
          fs.mkdirSync(path.dirname(BILI_CRED_FILE), { recursive: true });
          fs.appendFileSync(BILI_CRED_FILE + '.rcmd-err.log', `${new Date().toISOString()} ${kind} ${String(e?.message ?? e).slice(0, 200)}\n`);
        } catch { /* 留痕失败不影响降级 */ }
      }
    }
    kind = 'popular';   // 走到这里说明没凭据或推荐流失败 → 匿名
  }
  const url = kind === 'ranking'
    ? 'https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all'
    : 'https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1';
  const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`B站接口 HTTP ${res.status}`);
  const j = await res.json();
  if (j.code !== 0) throw new Error(`B站接口 code=${j.code} ${j.message || ''}`);
  const list = j.data?.list || [];
  return list.slice(0, 20).map((v) => ({
    title: String(v.title || '').trim(),
    up: String(v.owner?.name || '').trim(),
    view: Number(v.stat?.view) || 0,
    like: Number(v.stat?.like) || 0,
    desc: String(v.desc || '').replace(/\s+/g, ' ').trim().slice(0, 160),
    tname: String(v.tname || ''),
    bvid: String(v.bvid || '')
  })).filter((v) => v.title);
}

/** 按兴趣词挑一条：命中兴趣词的优先，全不命中就在热门里挑。 */
// DEDUP-ROOM（2026-10-26 15:2x）：接上登录态之后三个人**刷到同一个视频**了 ——
// 实测连着三次 watchVideo 都是「瞎问虾猜丶·断网补全计划」的不同集。
// 原因：命中为空时 `pool = list` 再取 view 最高，三个人算出来必然是同一条。
// 后果不是"重复"而是**三个人聊同一件事**（handoff §1.3 记的 14:00-17:00 作息撞车同款病）。
// 改法：热门前 8 里按 roomId 定点取——同一实例每次都稳定，三台之间错开。
export function pickByInterest(list, roomId) {
  if (!list.length) return null;
  const words = INTERESTS[roomId] || [];
  const hit = list.filter((v) => words.some((w) => v.title.includes(w) || v.tname.includes(w) || v.desc.includes(w)));
  const pool = hit.length ? hit : list;
  const sorted = [...pool].sort((a, b) => b.view - a.view);
  const top = sorted.slice(0, Math.min(8, sorted.length));
  const seed = [...String(roomId)].reduce((a, c) => a + c.charCodeAt(0), 0);
  return top[seed % top.length];
}

// ── 「看」一个视频：元数据 + 弹幕样本 + 热评（都是匿名文本通路）──────────
// 她们的主模型是纯文本 9B，2B VL 只在出图审查用——所以「看视频」落到文字投影上：
// 弹幕是观众在时间轴上的实时反应、热评往往复述/吐槽内容，拼起来的观感有真依据。
// 弹幕 list.so 返回 deflate XML（Node fetch 自动解压）；热评 /v2/reply 匿名可用（2026-10-25 实测）。

async function biliGet(url, timeoutMs = 15000) {
  const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`B站 HTTP ${res.status}`);
  return res.json();
}

/** 拿视频的 cid/aid/简介/标签（匿名）。 */
export async function fetchVideoDetail(bvid) {
  const j = await biliGet(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  if (j.code !== 0) throw new Error(`view code=${j.code}`);
  const d = j.data || {};
  return { aid: d.aid, cid: d.cid, desc: String(d.desc || '').slice(0, 200), tags: (d.tag || '').split(',').filter(Boolean).slice(0, 6) };
}

/** 弹幕样本：整包最多取 40 条（按出现顺序均匀抽样）。 */
export async function fetchDanmaku(cid) {
  const res = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) return [];
  const xml = await res.text();
  const all = [...xml.matchAll(/<d[^>]*>([^<]+)<\/d>/g)].map((m) => m[1].trim()).filter((s) => s && s.length <= 30);
  if (!all.length) return [];
  const step = Math.max(1, Math.floor(all.length / 40));
  const sample = [];
  for (let i = 0; i < all.length && sample.length < 40; i += step) sample.push(all[i]);
  return sample;
}

/** 热评前几条（sort=1 按点赞）。 */
export async function fetchReplies(aid, limit = 5) {
  const j = await biliGet(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=1&ps=${limit}`);
  if (j.code !== 0) return [];
  return (j.data?.replies || []).slice(0, limit).map((r) => ({
    text: String(r.content?.message || '').replace(/\s+/g, ' ').slice(0, 80),
    like: Number(r.like) || 0
  })).filter((r) => r.text);
}

/** 完整「看一个视频」：挑片 → 详情 → 弹幕 + 热评 → 组装成她看到的文本。失败的部分静默降级。 */
export async function watchVideo(roomId) {
  // 'auto'：有 B站 cookie 就刷他账号的推荐流，没有就退回匿名热门/排行（见 fetchBiliFeed）
  const feed = await fetchBiliFeed('auto');
  const picked = pickByInterest(feed, roomId);
  if (!picked) return null;
  const out = { video: picked, danmaku: [], replies: [], detail: null };
  try {
    out.detail = await fetchVideoDetail(picked.bvid);
    out.danmaku = await fetchDanmaku(out.detail.cid);
    out.replies = await fetchReplies(out.detail.aid);
  } catch { /* 详情拿不到也照样「看」——标题/简介/数据都在 */ }
  return out;
}

// ── 发评论（Nono 2026-10-25：「运行她们用b站账号发评论，我会给她们创一个的」）──
// 凭据：sisters/.bili-credentials.json  { "cookie": "SESSDATA=xxx; buvid3=xxx; …", "bili_jct": "xxx" }
// Nono 创好号把浏览器里的 Cookie 填进去，评论即生效；没这个文件 = 只看评不发。
// 频控（新号防风控）：每天 ≤2 条、距上条 ≥3 小时；全部留痕 .bili-comment-log.jsonl。

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BILI_CRED_FILE = path.join(APP_ROOT, 'sisters', '.bili-credentials.json');
export const BILI_COMMENT_LOG = path.join(APP_ROOT, 'sisters', '.bili-comment-log.jsonl');

export function biliCredentials() {
  try {
    const j = JSON.parse(fs.readFileSync(BILI_CRED_FILE, 'utf8'));
    // CRED-MIN-COOKIE（2026-10-26）：**看视频只要 cookie，不再要求 bili_jct**。
    // bili_jct 是发评论的 CSRF token，只有 postBiliComment 需要；原来一并卡着，
    // 结果"只想刷他账号的推荐流"也得凑齐两个字段。现在 cookie 在就算有凭据。
    if (j?.cookie) return j;
  } catch { /* 没填凭据 = 走匿名，正常状态 */ }
  return null;
}

/** 频控判断：还允许发吗（每天 ≤2、间隔 ≥3h）。 */
export function biliCommentAllowed(now = Date.now()) {
  let entries = [];
  try { entries = fs.readFileSync(BILI_COMMENT_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* 空日志 */ }
  const day = new Date(now).toISOString().slice(0, 10);
  const today = entries.filter((e) => String(e.ts || '').startsWith(day));
  if (today.length >= 2) return { ok: false, why: 'daily-max' };
  const last = entries[entries.length - 1];
  if (last?.ts && now - Date.parse(last.ts) < 3 * 3600000) return { ok: false, why: 'cooldown' };
  return { ok: true };
}

/** 发一条评论。返回 {ok, code, message}。凭据缺失/频控/接口失败都不抛——降级为"没发"。 */
export async function postBiliComment(aid, message, { who = '?', now = Date.now() } = {}) {
  const text = String(message || '').trim().slice(0, 200);
  if (!text) return { ok: false, message: '评论是空的' };
  const gate = biliCommentAllowed(now);
  if (!gate.ok) return { ok: false, message: '频控未过（' + gate.why + '）' };
  const cred = biliCredentials();
  if (!cred) return { ok: false, message: '还没填 B 站凭据（sisters/.bili-credentials.json）' };
  // 发评论比看视频多要一个 bili_jct（CSRF token）—— biliCredentials 现在只保证 cookie。
  if (!cred.bili_jct) return { ok: false, message: '发评论需要 bili_jct（只看视频不需要）' };
  try {
    const body = new URLSearchParams({ type: '1', oid: String(aid), message: text, plat: '1', csrf: cred.bili_jct });
    const res = await fetch('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST',
      headers: { 'user-agent': UA, 'cookie': cred.cookie, 'content-type': 'application/x-www-form-urlencoded', 'referer': 'https://www.bilibili.com/' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000)
    });
    const j = await res.json();
    const okResp = j.code === 0;
    try {
      fs.mkdirSync(path.dirname(BILI_COMMENT_LOG), { recursive: true });
      fs.appendFileSync(BILI_COMMENT_LOG, JSON.stringify({ ts: new Date(now).toISOString(), who, aid, text, code: j.code, ok: okResp }) + '\n');
    } catch { /* 留痕失败不影响 */ }
    return { ok: okResp, code: j.code, message: j.message || '' };
  } catch (e) {
    return { ok: false, message: String(e?.message ?? e) };
  }
}

// ── 搜索 + 读正文（复用 src/web-search.js，不重复造）─────────────────────
export async function searchAndRead(query, timeoutMs = 20000) {
  const { webSearch, webFetch } = await import('./web-search.js');
  // webSearch 返回 { query, results: [{title, url, snippet}] }（不是裸数组）
  const { results } = await webSearch(String(query || '').slice(0, 60));
  const first = Array.isArray(results) && results[0];
  if (!first?.url) return { query, title: first?.title || '', body: '', url: '' };
  let text = '';
  try {
    const r = await webFetch(first.url);
    text = typeof r === 'string' ? r : String(r?.body || '');
  } catch { /* 正文拿不到 → 用摘要兜底（不少站点反爬，这不是失败） */ }
  if (text.replace(/\s+/g, '').length < 40) text = String(first.snippet || '');   // 正文是空壳/被拦 → 摘要也能当知识点
  return { query, title: String(first.title || '').slice(0, 80), body: text.slice(0, 1200), url: first.url };
}

// ── 笔记本（学到的东西落在这儿）───────────────────────────────────────────
export function noteDir(room) { return path.join(room, '笔记本'); }

export function writeNote(room, { kind = 'note', title = '', body = '', now = Date.now() }) {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dir = noteDir(room);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${stamp}-${kind}-${Math.floor(Math.random() * 900 + 100)}.md`);
  fs.writeFileSync(file, `# ${title || kind}\n\n${body}\n`, 'utf8');
  return file;
}

/** 最新一条笔记（room digest 用：让她们聊天时能自然聊出「我今天看到…」）。 */
export function latestNote(room) {
  try {
    const dir = noteDir(room);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
      .map((f) => ({ f, mt: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mt - a.mt);
    if (!files.length) return null;
    const text = fs.readFileSync(path.join(dir, files[0].f), 'utf8');
    return { file: files[0].f, title: (text.match(/^# (.+)$/m) || [])[1] || files[0].f, body: text.replace(/^# .+$/m, '').trim().slice(0, 400) };
  } catch { return null; }
}

// ── 哥哥的聊天记录（他明说全部允许）──────────────────────────────────────
export function chatDigest(dataDir, ownerQq, { hours = 72, maxLines = 14 } = {}) {
  const dir = path.join(String(dataDir || ''), 'messages');
  const cutoff = Date.now() - hours * 3600000;
  const lines = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^(group|private)_\d+\.json$/.test(f)); }
  catch { return { lines: [], chats: 0 }; }
  for (const f of files) {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const key = j.chatKey || f.replace(/\.json$/, '').replace('_', ':');
    for (const m of (j.messages || [])) {
      if (m.self) continue;
      if (String(m.senderId || '') !== String(ownerQq || '')) continue;
      const ts = Number(m.ts) || 0;
      if (ts < cutoff) continue;
      const text = String(m.text || '').replace(/\s+/g, ' ').trim();
      if (!text || text.startsWith('[图片]') || text.startsWith('[表情')) continue;
      lines.push({ ts, key, text: text.slice(0, 60) });
    }
  }
  lines.sort((a, b) => b.ts - a.ts);
  return { lines: lines.slice(0, maxLines), chats: files.length };
}

/**
 * 从哥哥最近的话里抽一个"她可能好奇的词"（surf 活动的题源）。
 *
 * QUERY-SANITIZE（2026-10-27 13:2x，家群实锤）：原来只要他最新一句 ≥4 字就有一半概率
 * 直接拿去当搜索词，不过滤。实测产出的笔记是：
 *   · 搜了「睡觉了 你们几个别玩了」 来源: 睡觉（生理现象）_百度百科
 *   · 上网查了「[图片]」
 * 这两类都不该当"好奇心"：**指令/晚安/告白是对她说的，不是知识题**；占位符根本没有内容。
 * 现在只在他那句话像一个**可查的事实问题**时才采用（疑问句 / 提到具体东西），否则走兴趣池。
 */
export function curiosityFrom(facts, roomId) {
  const seed = CURIOSITY[roomId] || CURIOSITY.xiaoyou;
  const raw = String(facts.lastOwner || '').replace(/\[[^\]]*\]/g, ' ');   // 先去掉 [图片][表情] 这类占位符
  const his = raw.replace(/[，。！？、…「」（）"'“”]/g, ' ').replace(/\s+/g, ' ').trim();
  // 明显不是"可查的事"：晚安/睡觉/叫她做事/纯情绪/亲昵称呼
  const NOT_A_TOPIC = /(晚安|睡了|睡觉|休息|别玩|起床|过来|抱抱|亲亲|摸摸|乖|想你|爱你|在吗|在不在|干嘛呢|辛苦了|早点睡)/;
  const looksLikeQuestion = /[?？]|为什么|怎么|是什么|哪|谁|多少|是不是|能不能|有没有/.test(String(facts.lastOwner || ''));
  const concreteEnough = his.length >= 6 && his.length <= 30 && !NOT_A_TOPIC.test(his) && !/^[\d\s]+$/.test(his);
  const usable = concreteEnough && (looksLikeQuestion || his.length >= 8);
  if (usable && Math.random() < 0.5) return his.slice(0, 24);   // 一半时候直接搜他刚说的事
  return seed[Math.floor(Math.random() * seed.length)];
}
