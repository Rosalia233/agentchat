// model-price —— 模型比价（2026-09-18，Nono）
// ═════════════════════════════════════════════════════════════════════════════
// 需求原话精炼：
//   「@桐子 mg沙扎比 多少钱」→ 她去搜淘宝/闲鱼/拼多多，数量较多且价格相近的
//   那一簇里取最低值回应；
//   「这个模型值得买吗」→ 综合素质+拼装体验 + 三大平台降幅 + 历史最低价 +
//   发行价日元换算（发行价到现在合几算）分析值不值得买；
//   「推荐点 MG 比例的模型」→ 按最近降价快且整体素质优秀推荐。
//
// 技术事实（决定设计）：
//   · 淘宝/闲鱼/拼多多没有公开搜索 API，且服务端反爬（无登录态拿不到列表价）；
//     Bing 搜「模型名 + 平台名」能召回比价聚合页/电商页快照，价格抽自标题/摘要。
//   · 实测可用的确定层数据源：
//     - hpoi.net 模型百科（SSR 直出发行价/日元/发售日，无需登录）；
//     - bandaihobbysite.cn 万代官网（SSR，有建议零售价）；
//     - open.er-api.com / frankfurter.app 免 key 汇率（CNY/JPY 实测可用）。
//   · 设计成两层：
//     ① 确定层（代码算）：搜索页抓到的发行日元价 + 汇率 → 发行价折算人民币；
//        台账累计的各次观察价 → 降幅/史低。同一模型多查几次会越来越准
//        （拟人：她记得的是她自己看过的行情，不是全网数据库）。
//     ② 聚类层（多数相近算法，Nono 的核心要求）：把抽到的 ¥数字 按
//        「价位差 ≤ tolerance 算相近」分簇，取**样本最多的簇**里的最低价 ——
//        单条钓鱼价成不了簇，天然被过滤。
//   · 台账：<DATA_DIR>/model-price.json，每模型一条 { jpy, obs[]: [{cny, at}],
//     low, high, firstSeen, lastSeen }。只记她查过的，不主动爬。
//
// 三个入口（tools.js 的 check_model_price 调）：
//   price   —— 多少钱；
//   verdict —— 值不值得买（价格数据 + 素质档案一起给）；
//   recs    —— 推荐（台账里降幅快 × 素质评分排序）。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { webSearch } from './web-search.js';

export const MODEL_PRICE_DEFAULTS = {
  enabled: true,
  // 聚类参数：价位差 ≤ tolerance（比例）的算「相近」，样本 ≥ minCluster 的簇
  // 才算「多数相近」；取最大簇的最低值。
  tolerance: 0.18,
  minCluster: 2,
  // 搜索词里拼的平台名（让 Bing 优先召回电商页快照）
  platforms: '淘宝 闲鱼 拼多多',
  // 汇率缓存时长；er-api 失败退 frankfurter，再失败用缓存/兜底值
  rateTtlMs: 6 * 3600000,
  rateFallback: 0.048,
  // 台账每模型最多记多少次观察（防膨胀）
  maxObservations: 40
};

// ── 素质档案（她作为真粉的口碑库；价格会过时，素质不会）────────────────────
// score 0~10：外形/分色/内构/组合度/把玩性综合。将来可在 config.modelPrice.ratings 覆盖。
const RATINGS = {
  'mg 沙扎比': { score: 9.2, note: 'Ka版典范，分色和金色电镀的排面，就是水口多、零件重，做的过程很爽' },
  'mg 沙扎比 ver.ka': { score: 9.2, note: 'Ka版典范，分色和金色电镀的排面，就是水口多、零件重，做的过程很爽' },
  'mg 独角兽': { score: 8.8, note: '变形机构是双刃剑：帅但松，OVA毁灭模式的灯组才是灵魂' },
  'mg 独角兽 ver.ka': { score: 8.8, note: '变形机构是双刃剑：帅但松，OVA毁灭模式的灯组才是灵魂' },
  'mg 报丧女妖': { score: 8.6, note: '独角兽系，金色精神力骨架版最帅但贵' },
  'mg ex-s': { score: 8.0, note: '老物，结构复杂件数爆炸，拼装是修行' },
  'mg zz 高达': { score: 8.2, note: '变形+合体机构，分色老，适合情怀' },
  'mg 灵格斯': { score: 8.4, note: '变形利落，件数友好' },
  'mg 卡碧尼': { score: 8.5, note: '优雅，浮游炮收纳讲究，水贴要求高' },
  'mg 百式': { score: 8.7, note: '金色电镀水口地狱，但成品排面值回票价' },
  'mg zeta 高达 2.0': { score: 8.9, note: '变形机构成熟的一版，比例站姿都好' },
  'mg zeta': { score: 8.9, note: '变形机构成熟的一版，比例站姿都好' },
  'mg strike 自由': { score: 8.3, note: '老版可动一般，金羽骨架亮，替代多' },
  'mg 强袭自由': { score: 8.3, note: '老版可动一般，金羽骨架亮，替代多' },
  'mg 自由 2.0': { score: 8.8, note: '比例标杆之一，分色强' },
  'mg 天使': { score: 8.5, note: '00系灯组玩法多，00 Raiser 更完整' },
  'mgex 独角兽': { score: 9.0, note: 'MGEX 旗舰，灯组+分色天花板，贵' },
  'rg 独角兽': { score: 8.9, note: 'RG 口碑天花板之一，变形+骨架细节塞进 1/144，件小是唯一劝退点' },
  'rg 独角兽 菲尼克斯': { score: 8.9, note: 'NT版菲尼克斯，金色骨架psycho frame，RG 的排面货' },
  'hg 沙扎比': { score: 8.4, note: 'HG 比例意外的饱满，便宜大碗的沙扎比解' },
  'mg 巴巴托斯': { score: 8.6, note: '铁血系骨架标杆，素组就有排面' },
  'mg 玉帘': { score: 9.1, note: '新规开模素质顶级，件数克制，近年MG甜点' },
  'mg 尚待补充': { score: 0, note: '' }
};

/** 归一化查询词：去「多少钱/值不值得/推荐」等口语尾巴，抽比例+机型名。 */
export function normalizeModelQuery(text) {
  const t = String(text ?? '')
    .replace(/[。！？!?，,、\s]+/g, ' ')
    .replace(/(多少钱|多少米|贵不贵|值不值得买|值得买吗|值得买不|推荐点?|推荐几个|来点?|几算|价格|报价)/g, ' ')
    .trim();
  // 比例词（MG/RG/HG/PG/SD/EG/MGEX）统一成小写 mg/rg… 供台账 key
  const scaleMatch = t.match(/\b(mgex|pg|mg|rg|hg|eg|sd|bb)\b/i);
  const scale = scaleMatch ? scaleMatch[1].toLowerCase() : '';
  // 机型名：去掉比例词后剩下的主体（最多 12 字，防把整句话当模型名）
  let name = t.replace(/\b(mgex|pg|mg|rg|hg|eg|sd|bb)\b/gi, ' ')
    .replace(/\b(ver\.?ka|ver|ka)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length > 12) name = name.slice(0, 12).trim();
  return { scale, name, key: [scale, name].filter(Boolean).join(' ').trim() };
}

/** 台账读写（坏/缺 = 空台账，绝不抛）。 */
function readLedger() {
  try {
    const f = path.join(DATA_DIR, 'model-price.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' && j.models && typeof j.models === 'object' ? j : { models: {} };
  } catch { return { models: {} }; }
}
function writeLedger(ledger) {
  try {
    const f = path.join(DATA_DIR, 'model-price.json');
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...ledger, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch { return false; }
}

/** 从一段文本（标题/摘要/正文）里抽人民币价格（¥123 / 123元 / 售价123）。 */
export function extractCnyPrices(text) {
  const t = String(text ?? '');
  const out = [];
  for (const m of t.matchAll(/[¥￥]\s*(\d{2,6}(?:\.\d{1,2})?)|(\d{2,5}(?:\.\d{1,2})?)\s*[元块]/g)) {
    const n = Number(m[1] ?? m[2]);
    if (Number.isFinite(n) && n >= 15 && n <= 99999) out.push(n);
  }
  return out;
}

/** 从文本里抽日元发行价（9000日元 / 9,000日元 / 9000円；带税括号也认）。 */
export function extractJpyPrice(text) {
  const t = String(text ?? '');
  for (const m of t.matchAll(/(\d{1,3}(?:,\d{3})*|\d{3,6})\s*(?:日元|円)/g)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 500 && n <= 200000) return n;
  }
  return 0;
}

/**
 * 多数相近聚类（核心算法）：价位差 ≤ tolerance 的归同簇，
 * 取**样本最多**的簇；簇内返回最低价。
 * @param {number[]} prices 观察价数组
 * @returns {cluster: number[]|null, low: number|null} 样本不足/空 → null
 */
export function majorityCluster(prices, cfg = {}) {
  const c = { ...MODEL_PRICE_DEFAULTS, ...(cfg?.modelPrice || cfg || {}) };
  const tol = Math.max(0.05, Number(c.tolerance) || 0.18);
  const minCluster = Math.max(1, Number(c.minCluster) || 2);
  const arr = [...prices].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (arr.length < minCluster) return { cluster: null, low: null };
  // 排序后滑窗：以每个价为锚，窗口内 max/min ≤ 1+tol 的算同簇
  let best = null;
  for (let i = 0; i < arr.length; i++) {
    let j = i;
    while (j + 1 < arr.length && arr[j + 1] <= arr[i] * (1 + tol)) j += 1;
    const win = arr.slice(i, j + 1);
    if (!best || win.length > best.length || (win.length === best.length && win[0] < best[0])) {
      best = win;
    }
  }
  if (!best || best.length < minCluster) return { cluster: null, low: null };
  return { cluster: best, low: best[0] };
}

/** 汇率（CNY/JPY）：er-api → frankfurter → 缓存 → 兜底。带 6h 缓存。 */
let rateCache = { value: 0, at: 0 };
export async function jpyCnyRate(cfg = {}) {
  const c = { ...MODEL_PRICE_DEFAULTS, ...(cfg?.modelPrice || cfg || {}) };
  const now = Date.now();
  if (rateCache.value && now - rateCache.at < (Number(c.rateTtlMs) || 6 * 3600000)) {
    return rateCache.value;
  }
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/JPY', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const v = Number(j?.rates?.CNY);
    if (Number.isFinite(v) && v > 0.01 && v < 0.2) {
      rateCache = { value: v, at: now };
      return v;
    }
  } catch { /* 下一手 */ }
  try {
    const r = await fetch('https://api.frankfurter.app/latest?from=JPY&to=CNY', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const v = Number(j?.rates?.CNY);
    if (Number.isFinite(v) && v > 0.01 && v < 0.2) {
      rateCache = { value: v, at: now };
      return v;
    }
  } catch { /* 用兜底 */ }
  return rateCache.value || Number(c.rateFallback) || 0.048;
}

/**
 * hpoi 模型百科搜索（SSR 直出，无需登录；实测 2026-09-18）：
 *   /search?keyword=沙扎比 → 条目列表（hobby/NNN + 标题 + 比例/系列 tag）；
 *   /hobby/NNN 详情页 meta description 含「发售: [日期, 9,000日元, …]」。
 *   Bing 对「模型名+平台」的召回全是百科页/汽车（MG=名爵），不能当价格源。
 * 返回前 N 个 { id, title, url }。
 */
async function hpoiSearch(keyword, limit = 4) {
  const r = await fetch('https://www.hpoi.net/search?keyword=' + encodeURIComponent(String(keyword || '').slice(0, 40)), {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error('hpoi HTTP ' + r.status);
  const html = await r.text();
  // 条目：<a href="hobby/10116" ...>标题</a>（media-heading 里的主链接）
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/href="(hobby\/(\d+))"[^>]*>([^<]{2,60})<\/a>/g)) {
    const id = m[2];
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: m[3].trim(), url: 'https://www.hpoi.net/' + m[1] });
    if (out.length >= limit) break;
  }
  return out;
}

/** hpoi 详情页：meta description 抽发行日元价 + JSON-LD aggregateRating（用户口碑）。 */
async function hpoiDetail(url) {
  try {
    const r = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'accept-language': 'zh-CN,zh;q=0.9'
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) return { jpy: 0, rating: null, ratingCount: 0 };
    const html = await r.text();
    const md = html.match(/<meta\s+name="description"\s+content="([^"]*)"/i);
    const jpy = extractJpyPrice(decodeHtmlEntities(md ? md[1] : html.slice(0, 4000)));
    // JSON-LD：aggregateRating { ratingValue: "4.76", ratingCount: "728" }
    let rating = null, ratingCount = 0;
    const am = html.match(/"aggregateRating":\s*\{[^}]*?"ratingValue":\s*"?([\d.]+)"?[^}]*?"ratingCount":\s*"?(\d+)"?/);
    if (am) {
      rating = Number(am[1]);
      ratingCount = Number(am[2]);
    }
    return { jpy, rating, ratingCount };
  } catch { return { jpy: 0, rating: null, ratingCount: 0 }; }
}

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * B 站口碑抓取（免登接口，实测 2026-09-18）：
 *   搜索「<模型名> 评测」（召回最准）→ 按播放量取前 3 支 → 各拿 5 条热评。
 * @returns {Promise<{videos:Array<{aid:number,title:string,play:number}>, comments:string[]}>}
 */
export async function biliReviews(keyword) {
  const out = { videos: [], comments: [] };
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(String(keyword || '').slice(0, 40) + ' 评测'), {
      headers: { 'user-agent': BILI_UA, 'referer': 'https://search.bilibili.com/', accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    });
    const j = await r.json();
    out.videos = (j?.data?.result || [])
      .filter((v) => Number(v.play) > 5000)
      .sort((a, b) => Number(b.play) - Number(a.play))
      .slice(0, 3)
      .map((v) => ({ aid: Number(v.aid), title: String(v.title).replace(/<[^>]+>/g, ''), play: Number(v.play) }));
  } catch { /* 搜索失败 → 空评论 */ }
  for (const v of out.videos) {
    try {
      const r2 = await fetch('https://api.bilibili.com/x/v2/reply?type=1&oid=' + v.aid + '&sort=1&ps=5', {
        headers: { 'user-agent': BILI_UA, 'referer': 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(10000)
      });
      const j2 = await r2.json();
      for (const c of (j2?.data?.replies || []).slice(0, 5)) {
        const msg = String(c?.content?.message || '').trim();
        if (msg && msg.length > 4) out.comments.push(msg.slice(0, 120));
      }
    } catch { /* 单视频评论失败继续 */ }
  }
  return out;
}

// 素质口碑的正负词表（统计用，不是判定——结论让模型自己措辞）
const QUALITY_POS_WORDS = ['神' + '物', '殿堂', '优秀', '良心', '值得', '推荐', '好评', '喜欢', '帅', '好看', '排面', '分色', '细节', '扎实', '厚实', '满足', '香', '完美', '顶'];
const QUALITY_NEG_WORDS = ['翻车', '松', '垮', '站不稳', '裂', '水口地狱', '水口多', '贵', '不值', '垃圾', '缩水', '组合度差', '缝隙', '色差', '掉漆', '断', '脆', '劝退', '失望', '坑'];

/** 评论文本数组 → 正负词频统计（素质查询的客观数据）。 */
export function qualitySignals(comments) {
  const pos = [];
  const neg = [];
  const joined = (Array.isArray(comments) ? comments : []).map((c) => String(c ?? '')).join('\n');
  for (const w of QUALITY_POS_WORDS) {
    const n = joined.split(w).length - 1;
    if (n > 0) pos.push(w + '×' + n);
  }
  for (const w of QUALITY_NEG_WORDS) {
    const n = joined.split(w).length - 1;
    if (n > 0) neg.push(w + '×' + n);
  }
  return { pos, neg };
}

/**
 * 素质查询（quality 入口，2026-09-18 Nono：「问她这个模型素质怎么样，
 * 去 hpoi 评论区（=评分聚合）和 B 站相关视频的评论区多看看整合考虑」）。
 * 三路汇总：
 *   ① hpoi 百科用户评分（ratingValue × ratingCount ——「千万人打分的口碑」）；
 *   ② B 站评测视频热评（正负词频 ——「我翻了翻评论」）；
 *   ③ 内置素质档案（她自己的经验分，兜底）。
 * 结论不给 —— 给的是她整合考虑的原材料。
 */
export async function queryModelQuality(query, cfg = {}) {
  const q = normalizeModelQuery(query);
  const key = q.key || String(query ?? '').trim().slice(0, 20);
  if (!key) throw new Error('模型名是空的');

  // ① hpoi 评分
  let hpoiRating = null, hpoiCount = 0, hpoiTitle = '';
  try {
    const keyword = [q.scale ? q.scale.toUpperCase() : '', q.name].filter(Boolean).join(' ') || key;
    const entries = await hpoiSearch(keyword, 4);
    if (entries.length) {
      const pick = entries.find((e) => !q.name || e.title.includes(q.name)) || entries[0];
      const d = await hpoiDetail(pick.url);
      hpoiRating = d.rating;
      hpoiCount = d.ratingCount;
      hpoiTitle = pick.title;
    }
  } catch { /* hpoi 挂了 → 只用 B 站 */ }

  // ② B 站评论
  const bili = await biliReviews([q.scale ? q.scale.toUpperCase() : '', q.name].filter(Boolean).join(' ') || key);
  const signals = qualitySignals(bili.comments);

  // ③ 内置档案（modelVerdict 的 RATINGS 查找逻辑复用）
  const v = modelVerdict(query, {});

  return {
    key,
    hpoi: hpoiRating ? { rating: hpoiRating, count: hpoiCount, title: hpoiTitle } : null,
    bili: {
      videos: bili.videos.map((v2) => ({ title: v2.title.slice(0, 40), play: v2.play })),
      commentCount: bili.comments.length,
      sampleComments: bili.comments.slice(0, 6),
      positiveSignals: signals.pos,
      negativeSignals: signals.neg
    },
    ownRating: v.rating !== null ? { score: v.rating, note: v.ratingNote } : null,
    note: '整合这三路考虑：hpoi 是模型百科的用户评分，B站是评测视频下的热评（原话在 sampleComments，正负词频是统计），ownRating 是她自己拼过的经验。结论用她自己的口气给，别报数字、别列清单。'
  };
}

function decodeHtmlEntities(s) {
  return String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/**
 * 万代官网搜索（bandaihobbysite.cn，SSR 无需登录；实测 2026-09-18）：
 *   /index/index/search?keyword= → 卡片（detail/id/NNN + img alt 标题）；
 *   详情页有「日本地区建议零售价：10,340日元(含税)」（dd.pg-products__labelTxt）。
 *   ⚠ 官网搜索对短词召回差（「MG 沙扎比」空结果，「沙扎比 ver.ka」才命中）——
 *   调用方要传「机型名 ver.ka / 机型名」这种带修饰的形态，返回 null 表示没搜到。
 * @returns {Promise<{id:string,title:string,url:string,jpy:number}|null>}
 */
async function bandaiSearchIssue(keyword) {
  const kw = String(keyword || '').trim().slice(0, 40);
  if (!kw) return null;
  const r = await fetch('https://www.bandaihobbysite.cn/index/index/search?keyword=' + encodeURIComponent(kw), {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error('bandai HTTP ' + r.status);
  const html = await r.text();
  const entries = [];
  for (const m of html.matchAll(/detail\/id\/(\d+)"[^>]*>[\s\S]{0,400}?alt="([^"]{2,70})"/g)) {
    if (!entries.some((e) => e.id === m[1])) entries.push({ id: m[1], title: m[2].trim(), url: 'https://www.bandaihobbysite.cn/index/index/detail/id/' + m[1] });
  }
  if (!entries.length) return null;
  // 官网按新到旧排：优先「非限定/非透明」的普通版（标题不含 活动限定/透明/电镀NK 修饰）
  const pick = entries.find((e) => !/\[|（特别|限定|透明/.test(e.title)) || entries[0];
  // 详情页抽建议零售价
  const r2 = await fetch(pick.url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!r2.ok) return { ...pick, jpy: 0 };
  const h2 = await r2.text();
  const jm = h2.match(/日本地区建议零售价[\s\S]{0,200}?(\d{1,3}(?:,\d{3})*)\s*日元/);
  const jpy = jm ? Number(jm[1].replace(/,/g, '')) : 0;
  return { ...pick, jpy };
}

/**
 * 查一个模型的行情（price 入口）。
 * 流程（2026-09-18 实测后重定向）：
 *   ① hpoi 百科：/search?keyword= 找条目 → 详情页抽发行日元价（确定层）；
 *   ② 三平台现价：Bing 搜「万代 <名> <平台> 现货」抽 ¥ 快照 → 多数相近聚类；
 *      （淘宝/闲鱼/拼多多没有公开 API，Bing 快照是唯一免登 price 信号，
 *        抽不到就如实说只有发行价折算 —— 绝不编数字）；
 *   ③ 汇率折算 + 台账（obs/low/high）。
 * @returns {Promise<{key:string, low:number|null, clusterSize:number, allPrices:number[],
 *   jpy:number, issueCny:number, rate:number, historyLow:number|null, dropPct:number|null,
 *   samples:number, sources:string[]}>}
 */
export async function queryModelPrice(query, cfg = {}) {
  const c = { ...MODEL_PRICE_DEFAULTS, ...(cfg?.modelPrice || cfg || {}) };
  const q = normalizeModelQuery(query);
  const key = q.key || String(query ?? '').trim().slice(0, 20);
  if (!key) throw new Error('模型名是空的');

  // ① 确定层：hpoi 百科 → 万代官网（两边都是 SSR 直出，互相兜底）
  let jpy = 0;
  const sources = [];
  try {
    const keyword = [q.scale ? q.scale.toUpperCase() : '', q.name].filter(Boolean).join(' ') || key;
    const entries = await hpoiSearch(keyword);
    if (entries.length) {
      // 取第一个标题含机型名的条目（防「高达 WIKI」这类杂项）
      const pick = entries.find((e) => !q.name || e.title.includes(q.name)) || entries[0];
      const d = await hpoiDetail(pick.url);
      jpy = d.jpy;
      if (jpy) sources.push('hpoi:' + pick.title.slice(0, 30));
    }
  } catch { /* hpoi 挂了走官网 */ }
  if (!jpy) {
    try {
      // 官网搜索对「机型名 ver.ka」召回最好；带比例词反而空结果（实测）
      const kw = q.name ? q.name + ' ver.ka' : key;
      const b = await bandaiSearchIssue(kw);
      if (b && b.jpy) {
        jpy = b.jpy;
        sources.push('万代官网:' + b.title.slice(0, 30));
      }
    } catch { /* 官网也挂 → 只靠搜索层 */ }
  }

  // ② 三平台现价（Bing 快照 + 聚类）。
  //  ⚠ 实测（2026-09-18）：Bing 对「MG+机型」的召回会被名爵汽车/百科页污染，
  //  电商价格快照基本拿不到 —— 淘宝/闲鱼/拼多多没有免登 API 是硬现实。
  //  保留这层的意义：偶尔 Bing 能召回比价站快照（少数派）；抽不到就如实只报
  //  发行价折算（issueCny）+ 台账降幅，绝不编数字。词必须带「高达」绑语境。
  const allPrices = [];
  try {
    const r1 = await webSearch(`高达模型 ${q.name} ${q.scale.toUpperCase()} 淘宝 拼多多 价格`);
    for (const it of (r1?.results || [])) {
      const prices = extractCnyPrices(`${it.title} ${it.snippet}`);
      if (prices.length) {
        sources.push(String(it.title || '').slice(0, 30));
        allPrices.push(...prices);
      }
    }
  } catch { /* 搜索失败不影响发行价 */ }

  const rate = await jpyCnyRate(c);
  const issueCny = jpy ? Math.round(jpy * rate) : 0;

  // ③ 聚类 + 台账
  const { cluster, low } = majorityCluster(allPrices, c);
  const ledger = readLedger();
  const rec = ledger.models[key] || { obs: [], low: null, high: null, jpy: 0, firstSeen: Date.now(), lastSeen: 0 };
  if (low !== null && low > 0) {
    const now = Date.now();
    rec.obs = [...(rec.obs || []), { cny: low, at: now }].slice(-Number(c.maxObservations) || 40);
    rec.low = rec.low === null ? low : Math.min(rec.low, low);
    rec.high = rec.high === null ? low : Math.max(rec.high, low);
    rec.lastSeen = now;
  }
  if (jpy) rec.jpy = jpy;
  ledger.models[key] = rec;
  writeLedger(ledger);

  // 降幅与史低（台账口径：她记得的行情）
  const historyLow = rec.low;
  let dropPct = null;
  if (rec.high && rec.low && rec.high > rec.low) {
    dropPct = Math.round(((rec.high - rec.low) / rec.high) * 100);
  }

  return {
    key,
    low,
    clusterSize: cluster ? cluster.length : 0,
    allPrices: allPrices.slice(0, 12),
    jpy,
    issueCny,
    rate,
    historyLow,
    dropPct,
    samples: (rec.obs || []).length,
    sources: sources.slice(0, 4)
  };
}

/**
 * 值不值得买（verdict 入口）：行情 + 素质档案 → 结构化判据（结论让模型自己措辞，
 * 我们给的是她「心里的那杆秤」）。
 */
export function modelVerdict(query, priceInfo, cfg = {}) {
  const q = normalizeModelQuery(query);
  const key = q.key || priceInfo?.key || '';
  const lower = key.toLowerCase().replace(/\s+/g, ' ');
  // 素质档案查找：先精确，再模糊（「mg 沙扎比 ver.ka」→「mg 沙扎比」）
  let rating = RATINGS[lower];
  if (!rating) {
    const bare = lower.replace(/\s*(ver\.?ka|ver|ka|2\.0|改|豪华版)$/i, '').trim();
    for (const [k, v] of Object.entries(RATINGS)) {
      if (k === bare || (bare && k.includes(bare))) { rating = v; break; }
    }
  }
  const cfgRatings = cfg?.modelPrice?.ratings;
  if (cfgRatings && typeof cfgRatings === 'object') {
    rating = cfgRatings[lower] || rating;
  }
  // 判据（不替模型下结论，给分项）：
  //   ① 现价 vs 发行价折算（汇率几算：issueCny ÷ jpy × 1000 = 每 1000 日元合多少人民币）
  const jpy = Number(priceInfo?.jpy) || 0;
  const issueCny = Number(priceInfo?.issueCny) || 0;
  const nowLow = priceInfo?.low ?? priceInfo?.historyLow ?? null;
  let vsIssue = null;         // 现价相对发行折算的折扣（%）
  if (jpy && issueCny && nowLow) vsIssue = Math.round(((issueCny - nowLow) / issueCny) * 100);
  return {
    key,
    rating: rating ? rating.score : null,
    ratingNote: rating ? rating.note : null,
    currentLow: nowLow,
    issueJpy: jpy,
    issueCny,
    // 「几算」= 每 1000 日元合多少人民币（行话：4.8算=1000日元当4.8元卖）
    calc: jpy && nowLow ? Math.round((nowLow / jpy) * 1000) / 100 : null,
    vsIssuePct: vsIssue,
    dropPct: priceInfo?.dropPct ?? null,
    historyLow: priceInfo?.historyLow ?? null,
    samples: priceInfo?.samples ?? 0
  };
}

/**
 * 推荐（recs 入口）：台账里有降幅的模型 × 素质评分排序。
 * @param {object} opts { scale:'mg'|''（比例过滤）, limit:3 }
 * @returns {Array<{key, dropPct, low, rating, ratingNote}>} 按降幅×素质加权排序
 */
export function modelRecommendations(opts = {}) {
  const scale = String(opts.scale || '').toLowerCase();
  const limit = Math.max(1, Math.min(8, Number(opts.limit) || 3));
  const ledger = readLedger();
  const out = [];
  for (const [key, rec] of Object.entries(ledger.models || {})) {
    if (scale && !key.toLowerCase().startsWith(scale + ' ')) continue;
    if (!rec.high || !rec.low || rec.high <= rec.low) continue;
    const dropPct = Math.round(((rec.high - rec.low) / rec.high) * 100);
    if (dropPct < 5) continue;   // 没降过的不推荐（「最近价格下降快」）
    const lower = key.toLowerCase();
    let rating = RATINGS[lower];
    if (!rating) {
      const bare = lower.replace(/\s*(ver\.?ka|ver|ka|2\.0|改|豪华版)$/i, '').trim();
      for (const [k, v] of Object.entries(RATINGS)) {
        if (k === bare || (bare && k.includes(bare))) { rating = v; break; }
      }
    }
    if (!rating || !(rating.score >= 8)) continue;   // 「整体素质优秀」的门槛
    out.push({ key, dropPct, low: rec.low, rating: rating.score, ratingNote: rating.note });
  }
  // 排序：降幅 × 素质 的乘积（降得越快、素质越好越靠前）
  out.sort((a, b) => (b.dropPct * b.rating) - (a.dropPct * a.rating));
  return out.slice(0, limit);
}
