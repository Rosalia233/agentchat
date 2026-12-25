// 联网搜索（移植自原版 bingSearch）：Bing 中文搜索，无需 API key。
// 搜索请求本身用普通 fetch（搜索 URL 是管理端配置的可信地址，只需清洗查询词）；
// 对外抓取网页正文一律走 safe-fetch（web_fetch 工具）。
import { getConfig } from './config.js';
import { safeFetch } from './safe-fetch.js';

/** 查询词清洗：去 CQ 码、控制字符、超长截断。 */
export function sanitizeQuery(query) {
  return String(query ?? '')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function decodeHtml(s) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Bing 搜索（解析 b_algo 结果块）。searchUrl 可在配置中替换（测试/换引擎）。 */
export async function bingSearch(query, { searchUrl: endpoint, signal } = {}) {
  const cfg = getConfig().webSearch ?? {};
  const searchUrl = String(endpoint || cfg.searchUrl || 'https://cn.bing.com/search');
  const maxResults = Math.max(1, Math.min(10, Number(cfg.maxResults) || 6));
  const url = new URL(searchUrl);
  url.searchParams.set('q', query);
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`搜索服务 HTTP ${res.status}`);
  const html = await res.text();
  const results = [];
  const blocks = html.split('<li class="b_algo"').slice(1);
  for (const block of blocks) {
    const hrefMatch = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch) continue;
    const urlStr = decodeHtml(hrefMatch[1]);
    const titleMatch = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtml(titleMatch[1]) : '';
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? decodeHtml(snippetMatch[1]) : '';
    if (urlStr && title) results.push({ title, url: urlStr, snippet });
    if (results.length >= maxResults) break;
  }
  return { query, results };
}

export async function bingRssSearch(query, { signal } = {}) {
  const url = new URL('https://www.bing.com/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'rss');
  const response = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'accept-language': 'zh-CN,zh;q=0.9' },
    signal,
  });
  if (!response.ok) throw new Error('Bing RSS HTTP ' + response.status);
  const xml = await response.text();
  const results = [];
  for (const [, item] of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const title = decodeHtml(/<title>([\s\S]*?)<\/title>/i.exec(item)?.[1]);
    const url = decodeHtml(/<link>([\s\S]*?)<\/link>/i.exec(item)?.[1]);
    const snippet = decodeHtml(/<description>([\s\S]*?)<\/description>/i.exec(item)?.[1]);
    if (title && url && snippet) results.push({ title, url, snippet });
  }
  return { results };
}

export async function duckDuckGoLiteSearch(query, { signal } = {}) {
  const url = new URL('https://lite.duckduckgo.com/lite/');
  url.searchParams.set('q', query);
  url.searchParams.set('kl', /[ぁ-ヿ]/u.test(query) ? 'jp-jp' : /\p{Script=Han}/u.test(query) ? 'cn-zh' : 'us-en');
  const response = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'accept-language': 'zh-CN,zh;q=0.9' },
    signal,
  });
  if (!response.ok) throw new Error('DuckDuckGo Lite HTTP ' + response.status);
  const html = await response.text();
  if (/anomaly\.js|challenge-form/i.test(html)) throw new Error('DuckDuckGo Lite returned a challenge');
  const results = [];
  const links = [...html.matchAll(/<a\b([^>]*\bclass=["\x27]result-link["\x27][^>]*)>([\s\S]*?)<\/a>/gi)];
  for (const [index, link] of links.entries()) {
    const href = /\bhref=(["\x27])(.*?)\1/i.exec(link[1])?.[2];
    if (!href) continue;
    let target;
    try {
      target = new URL(decodeHtml(href), url);
      if (target.hostname === 'duckduckgo.com' && target.pathname === '/l/') target = new URL(target.searchParams.get('uddg'));
    } catch { continue; }
    const end = links[index + 1]?.index ?? html.length;
    const details = html.slice(link.index + link[0].length, end);
    const snippet = /<td\b[^>]*\bclass=["\x27]result-snippet["\x27][^>]*>([\s\S]*?)<\/td>/i.exec(details)?.[1];
    if (snippet) results.push({ url: target.href, title: decodeHtml(link[2]), snippet: decodeHtml(snippet) });
  }
  return { results };
}

/**
 * Bing 图片搜索：解析 iusc 结果块里的 m 属性（一段 HTML 转义过的 JSON）。
 * 只取 http(s) 的 murl（原图地址），去重后返回。引擎地址从 webSearch.searchUrl
 * 的 origin 派生，所以换搜索引擎时不会写死在 cn.bing.com 上。
 */
export async function bingImageSearch(query) {
  const cfg = getConfig().webSearch ?? {};
  const maxResults = Math.max(1, Math.min(10, Number(cfg.maxResults) || 6));
  let origin = 'https://cn.bing.com';
  try { origin = new URL(String(cfg.searchUrl || 'https://cn.bing.com/search')).origin; } catch { /* 用默认 */ }
  const url = new URL('/images/search', origin);
  url.searchParams.set('q', query);
  url.searchParams.set('form', 'HDRSC2');
  url.searchParams.set('first', '1');
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`图片搜索服务 HTTP ${res.status}`);
  const html = await res.text();
  const results = [];
  const seen = new Set();
  const re = /class="iusc"[^>]*?\sm="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    let meta;
    try {
      meta = JSON.parse(decodeHtml(m[1]).replace(/&quot;/g, '"'));
    } catch { continue; }
    const imageUrl = String(meta?.murl || '');
    if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    results.push({
      title: decodeHtml(meta?.t || ''),
      imageUrl,
      pageUrl: String(meta?.purl || ''),
      width: Number(meta?.mw) || 0,
      height: Number(meta?.mh) || 0
    });
    if (results.length >= maxResults) break;
  }
  return { query, results };
}

const HD2_WIKI_API = 'https://helldivers.wiki.gg/api.php';
const WIKI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** infobox 的值清理成可读文本：换行标签变分隔符、去模板外壳、解链接。 */
function cleanInfoboxValue(v) {
  let s = String(v ?? '');
  s = s.replace(/<br\s*\/?>/gi, ' / ').replace(/<hr\s*\/?>/gi, ' / ');
  s = s.replace(/\{\{\s*\*\s*\}\}/g, '·');
  // {{Damage|Ballistic|325 Projectile|notext}} → Ballistic 325 Projectile
  s = s.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => String(inner)
    .split('|')
    .filter((x) => x && !/^(notext|note|nbsp)$/i.test(x.trim()))
    .join(' ')
    .trim());
  s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1');
  s = s.replace(/'''?/g, '').replace(/&nbsp;/g, ' ');
  return s.replace(/\s+/g, ' ').replace(/\s*\/\s*/g, ' / ').replace(/^\s*\/\s*|\s*\/\s*$/g, '').trim();
}

/**
 * 从 wikitext 里抠出 infobox 的键值对。
 *
 * 为什么必须单独抠：`prop=extracts&explaintext` 会把**表格和模板整个剥掉** ——
 * 武器/战略配备的数值全在 infobox 模板里，所以只取 extracts 的正文是**看不到任何数值的**
 * （实测 AC-8 页面正文只剩「== Detailed Weapon Statistics ==」这种空标题）。
 * 用户问"数值"时这条最关键（2026-09-11）。
 */
function extractInfobox(wikitext) {
  const out = {};
  const src = String(wikitext || '');
  // 匹配最外层 {{Infobox ...}}，允许里面嵌套一层 {{...}}
  const m = /\{\{\s*Infobox[^{}]*((?:\{\{[^{}]*\}\}|[^{}])*)\}\}/i.exec(src);
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const kv = /^\s*\|\s*([A-Za-z0-9_ ]+?)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim();
    const val = cleanInfoboxValue(kv[2]);
    if (key && val) out[key] = val;
  }
  return out;
}

// infobox 里哪个字段最像"能发给群友的配图"（按优先级）
const INFOBOX_IMAGE_FIELDS = ['weapon_image', 'image', 'stratagem_image', 'render', 'portrait'];

/** 把 `File:xxx.png` 解析成真实可访问的图片 URL。 */
async function resolveWikiFileUrl(fileName) {
  const clean = String(fileName || '').replace(/^\s*(File|文件)\s*:\s*/i, '').trim();
  if (!clean) return '';
  try {
    const u = `${HD2_WIKI_API}?action=query&titles=File:${encodeURIComponent(clean)}&prop=imageinfo&iiprop=url&format=json&redirects=1`;
    const r = await fetch(u, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return '';
    const j = await r.json();
    const page = Object.values(j?.query?.pages || {})[0];
    const url = String(page?.imageinfo?.[0]?.url || '');
    // SVG 发不到 QQ（SnowLuma 拉不动），直接当没有
    return /\.svg(\?|$)/i.test(url) ? '' : url;
  } catch { return ''; }
}

/**
 * 找这一页最适合发出去的配图。
 *
 * 两个来源，优先级不同（实测结论）：
 *   1. infobox 的 `weapon_image` / `image` 等字段 —— 是**渲染图**（如 AC-8 的武器大图），
 *      正是想发给群友看的那种；
 *   2. `prop=pageimages` 的 original —— 常常只是**一枚 SVG 小图标**
 *      （图标、奖章之类），既不好看、SVG 还发不出去。
 * 所以先 infobox、后 pageimages，且一律跳过 SVG（2026-09-11）。
 */
async function pickWikiImage(wikitext, title) {
  const src = String(wikitext || '');
  for (const field of INFOBOX_IMAGE_FIELDS) {
    const re = new RegExp(`^\\s*\\|\\s*${field}\\s*=\\s*([^\\n|]+)`, 'im');
    const m = re.exec(src);
    if (!m) continue;
    // {{PAGENAME}} 这类模板要还原成真实页名（如「AR-23 Liberator Primary Render.png」）
    const name = m[1].trim().replace(/\{\{\s*PAGENAME\s*\}\}/gi, title);
    const url = await resolveWikiFileUrl(name);
    if (url) return url;
  }
  try {
    const u = `${HD2_WIKI_API}?action=query&prop=pageimages&piprop=original&format=json&redirects=1&titles=${encodeURIComponent(title)}`;
    const r = await fetch(u, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return '';
    const j = await r.json();
    const page = Object.values(j?.query?.pages || {})[0];
    const url = String(page?.original?.source || '');
    return /\.svg(\?|$)/i.test(url) ? '' : url;
  } catch { return ''; }
}

/** 正文里 `== 标题 ==` 转成【标题】，顺手去掉空标题行。 */function tidyExtract(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = /^=+\s*(.+?)\s*=+$/.exec(line.trim());
    if (h) {
      // 后面到下一个标题之间全空 → 这个标题是空壳（数值被剥走了），丢掉
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length || /^=+/.test(lines[j].trim())) continue;
      out.push(`【${h[1]}】`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 查《绝地潜兵2》Wiki（helldivers.wiki.gg 的 MediaWiki API）。
 *
 * 走 API 而不是抓 HTML：MediaWiki 有结构化的 search + extracts，
 * 两步就能拿到纯正文，比解析页面稳得多（也不受页面改版影响）。
 * **数值另取 wikitext 的 infobox** —— extracts 会把模板剥掉（见 extractInfobox 的说明）。
 * 注意：**只有英文站**，中文站不存在（zh 子域解析不到，中文搜索 0 条）。
 */
export async function hd2WikiLookup(query) {
  const clean = sanitizeQuery(query);
  if (!clean) throw new Error('查询词为空');

  const sUrl = `${HD2_WIKI_API}?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(clean)}`;
  const sRes = await fetch(sUrl, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(15000) });
  if (!sRes.ok) throw new Error(`Wiki 搜索 HTTP ${sRes.status}`);
  const sj = await sRes.json();
  const hits = Array.isArray(sj?.query?.search) ? sj.query.search : [];

  if (!hits.length) {
    // 搜不到时**给几个真实存在的条目名**，别只回一句"没搜到"。
    //
    // 为什么：实测模型搜不到就会换拼写硬试 —— `#查询 野狼 数值` 那一轮把 hd2_wiki 调了 8 次
    // （Wolf / Wild Wolf / Lone Wolf / Vehicles / Castellan's Creed …），加上 web_search/web_fetch
    // 一共 24 次联网，烧掉 37 万 token 还是没答案。给它候选名，它才能一次收敛（2026-09-11）。
    let suggestions = [];
    try {
      const oUrl = `${HD2_WIKI_API}?action=opensearch&format=json&limit=8&search=${encodeURIComponent(clean)}`;
      const oRes = await fetch(oUrl, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(10000) });
      if (oRes.ok) {
        const oj = await oRes.json();
        suggestions = (Array.isArray(oj?.[1]) ? oj[1] : []).map(String).filter(Boolean).slice(0, 8);
      }
    } catch { /* 拿不到建议不影响主流程 */ }
    return {
      query: clean,
      found: false,
      results: [],
      suggestions,
      note: suggestions.length
        ? `没有完全匹配「${clean}」的页面。Wiki 里面**确实存在**的相近条目是：${suggestions.join(' / ')} —— 直接从里面挑一个最像的再查一次（**最多再试 1~2 次**）；都不是就用 web_search，别再换拼写反复试同一个词库。`
        : '这个英文词在 Wiki 里没搜到，也没有相近条目。换更通用的英文词试**一次**（例：Terminid / Automaton / Illuminate / Stratagem / Warbond / Helldiver / Sample）；再不行就改用 web_search，或者直接说没查到。'
    };
  }

  const top = hits[0];
  let extract = '';
  let stats = {};
  let lastUpdated = '';
  let imageUrl = '';
  let pageUrl = `https://helldivers.wiki.gg/wiki/${encodeURIComponent(String(top.title).replace(/ /g, '_'))}`;

  // 正文（explaintext）和 wikitext 是两次**互不依赖**的请求（都只需要页面标题）——
  // 并行发，省掉一个网络来回。实测串行约 1.2~1.9s，并行后约 0.9s（2026-09-11 优化）。
  const [extractSettled, wikiSettled] = await Promise.allSettled([
    (async () => {
      const eUrl = `${HD2_WIKI_API}?action=query&prop=extracts&explaintext=1&exlimit=1&redirects=1&format=json&titles=${encodeURIComponent(top.title)}`;
      const r = await fetch(eUrl, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const page = Object.values(j?.query?.pages || {})[0];
      return { extract: tidyExtract(String(page?.extract || '')), fullurl: String(page?.fullurl || '') };
    })(),
    (async () => {
      const wUrl = `${HD2_WIKI_API}?action=parse&page=${encodeURIComponent(top.title)}&prop=wikitext&format=json&redirects=1`;
      const r = await fetch(wUrl, { headers: { 'user-agent': WIKI_UA }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      return String(j?.parse?.wikitext?.['*'] || '');
    })()
  ]);

  // 取不到都不算失败：正文没有还有数值，数值没有还有正文
  if (extractSettled.status === 'fulfilled') {
    extract = extractSettled.value.extract;
    if (extractSettled.value.fullurl) pageUrl = extractSettled.value.fullurl;
  }
  if (wikiSettled.status === 'fulfilled' && wikiSettled.value) {
    const wt = wikiSettled.value;
    stats = extractInfobox(wt);
    const lu = /\{\{\s*Last Updated\s*\|\s*([^}]+)\}\}/i.exec(wt);
    if (lu) lastUpdated = String(lu[1]).trim();
    imageUrl = await pickWikiImage(wt, String(top.title));   // 配图（跳过 SVG）—— 依赖 wikitext，只能跟在后面
  }

  return {
    query: clean,
    found: true,
    title: String(top.title),
    url: pageUrl,
    lastUpdated,                                    // Wiki 标注的版本号：提醒模型数据有时效
    stats,                                          // infobox 数值（伤害/射速/DPS/冷却…）
    imageUrl,                                       // 该页配图直链（可直接喂给 send_image 发出去）
    extract: extract.slice(0, 2200),
    truncated: extract.length > 2200,
    results: hits.map((h) => ({ title: String(h.title), snippet: String(h.snippet || '').replace(/<[^>]+>/g, '') })),
    note: [
      stats && Object.keys(stats).length ? 'stats 里是这一页的**数值表**（伤害/射速/DPS/冷却/解锁等级等），问数值就直接用它。' : '',
      imageUrl ? `imageUrl 是这一页的配图，**用 send_image 发出去**（label 写一句说明，如「${String(top.title)} · 图源 helldivers.wiki.gg」）。` : '这一页没有可发送的配图（可能是 SVG 图标），**不要发图**。',
      extract ? 'extract 是正文说明。**用中文回答群友**，挑要点说，别整段翻译。' : '',
      lastUpdated ? `Wiki 标注的版本：${lastUpdated} —— 如果和当前版本对不上，说明可能过时，可以说一句"按 Wiki 数据"。` : ''
    ].filter(Boolean).join(' ')
  };
}

/** 给工具用的统一入口：搜索 + 紧凑序列化。 */
export async function webSearch(query) {  const clean = sanitizeQuery(query);
  if (!clean) throw new Error('查询词为空');
  const cfg = getConfig().webSearch ?? {};
  const provider = String(cfg.provider || 'bing').toLowerCase();
  if (provider === 'deepseek') return deepSeekSearch(clean);
  if (provider === 'zhipu') return zhipuSearch(clean);
  if (provider === 'bocha') return bochaSearch(clean);
  if (provider === 'baidu') return baiduSearch(clean);
  if (provider === 'metaso') return metasoSearch(clean);
  // 自定义：'custom'（旧单槽位）或 'custom:<id>'（设置页添加的多个之一）
  if (provider === 'custom' || provider.startsWith('custom:')) {
    return customSearch(clean, provider);
  }
  return bingSearch(clean);
}

/**
 * DeepSeek 服务端原生搜索（Responses API，web_search 工具）。
 * 文档：https://api-docs.deepseek.com/zh-cn/guides/responses_api
 * 说明：搜索在 DeepSeek 服务端完成并注入上下文，客户端能拿到的是模型基于
 * 搜索结果生成的最终回答；URL/标题/摘要为黑盒，拿不到结构化来源。适合
 * “只要能搜到并总结”的场景；需要引用列表时请用 Bing / 其他搜索 API。
 */
export async function deepSeekSearch(query) {
  const cfg = getConfig().webSearch?.deepseek ?? {};
  const apiKey = String(cfg.apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
  if (!apiKey) throw new Error('DeepSeek 搜索需要 API Key（设置里填，或环境变量 DEEPSEEK_API_KEY）');
  const baseUrl = String(cfg.baseUrl || 'https://api.deepseek.com/responses').replace(/\/+$/, '');
  const model = String(cfg.model || 'deepseek-v4-flash');

  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      input: `请联网搜索并回答（用中文，简洁、只给结论和关键信息）：${query}`,
      tools: [{ type: 'web_search' }],
      stream: false
    }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 60000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`DeepSeek 搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await res.json().catch(() => { throw new Error('DeepSeek 搜索返回了无法解析的 JSON'); });
  const outputText = String(data?.output_text ?? '').trim();
  if (!outputText) {
    // 兼容不同字段位置
    const alt = data?.output?.find?.((item) => item?.type === 'message' && item?.content?.length)
      ?.content?.map((c) => c?.text ?? '').join('') ?? '';
    if (!alt) throw new Error('DeepSeek 搜索没有返回文本（可能是模型不支持 web_search 工具）');
    return { query, results: [{ title: 'DeepSeek 搜索', url: '', snippet: alt }] };
  }
  return { query, results: [{ title: 'DeepSeek 搜索', url: '', snippet: outputText }] };
}

/**
 * 把 HTML 粗加工成可读文本。
 *
 * 为什么必须做：safeFetch 返回的是**原始 HTML**，而 web_fetch 工具原样把 body 交给模型。
 * 于是模型拿到的是 `<!DOCTYPE html>…<script>…` 这种汤 —— 实测累计 1580 次工具调用里
 * web_fetch 只被用过 **1 次**，很可能就是因为它"抓回来没法看"（2026-09-11）。
 */
export function htmlToText(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  // 整块丢掉：脚本 / 样式 / 模板 / 图形 / 内嵌框架 / head 元信息
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ');
  // 块级标签 → 换行；其余标签 → 空格
  s = s.replace(/<\/?(p|div|br|li|tr|h[1-6]|section|article|header|footer|nav|blockquote|pre|table|ul|ol|dl|dd|dt|hr|form|figure)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, ' ');
  // 实体
  s = s.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d{1,7});/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch { return ' '; } })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } });
  // 收拾空白
  return s
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[\s\n]+|[\s\n]+$/g, '');
}

/** 抓取网页正文（走 safe-fetch 的 SSRF 全防护）。HTML 会被转成可读文本。 */
export async function webFetch(url) {
  const result = await safeFetch(url, { browseLocked: true });   // PORT-WIRE:webFetch-lock
  const body = String(result.body || '');
  // safeFetch 不返回 content-type，只能看正文长相判断是不是 HTML
  const looksHtml = /^\s*(<!doctype\s+html|<html|<\?xml|<head|<body)/i.test(body) || /<\/html>\s*$/i.test(body);
  if (!looksHtml) return result;
  const text = htmlToText(body);
  // 剥完几乎没内容（比如整页是 JS 渲染的）→ 保留原文，至少让模型知道发生了什么
  if (text.length < 80) return { ...result, body: text, htmlStripped: true, note: '页面正文极少（可能是 JS 渲染的空壳）' };
  return { ...result, body: text, htmlStripped: true };
}

/** 智谱 Web Search API（结构化结果：标题/链接/摘要/网站名/日期）。 */
export async function zhipuSearch(query) {
  const cfg = getConfig().webSearch?.zhipu ?? {};
  const apiKey = String(cfg.apiKey || process.env.ZHIPU_API_KEY || '').trim();
  if (!apiKey) throw new Error('智谱搜索需要 API Key（设置里填，或环境变量 ZHIPU_API_KEY）');
  const endpoint = String(cfg.baseUrl || 'https://open.bigmodel.cn/api/paas/v4/web_search').replace(/\/+$/, '');
  const engine = String(cfg.engine || 'search_std');
  const count = Math.min(50, Math.max(1, Number(cfg.count) || 10));

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ search_engine: engine, search_query: query, count }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`智谱搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await res.json().catch(() => { throw new Error('智谱搜索返回了无法解析的 JSON'); });
  const arr = Array.isArray(data?.search_result) ? data.search_result : [];
  const results = arr
    .filter((r) => r?.link || r?.url)
    .map((r) => ({
      title: String(r.title ?? r.name ?? '').trim() || '（无标题）',
      url: String(r.link ?? r.url ?? ''),
      snippet: String(r.content ?? r.summary ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('智谱搜索没有返回有效结果（检查 API Key 或搜索引擎编码）');
  return { query, results };
}

/** 博查 Web Search API（国内中文优化，网页结果在 data.webPages.value）。 */
export async function bochaSearch(query) {
  const cfg = getConfig().webSearch?.bocha ?? {};
  const apiKey = String(cfg.apiKey || process.env.BOCHA_API_KEY || '').trim();
  if (!apiKey) throw new Error('博查搜索需要 API Key（设置里填，或环境变量 BOCHA_API_KEY）');
  const endpoint = String(cfg.baseUrl || 'https://api.bochaai.com/v1/web-search').replace(/\/+$/, '');
  const count = Math.min(50, Math.max(1, Number(cfg.count) || 10));

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ query, count, freshness: 'noLimit', summary: false }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`博查搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await res.json().catch(() => { throw new Error('博查搜索返回了无法解析的 JSON'); });
  if (data?.code && Number(data.code) !== 200) {
    throw new Error(`博查搜索 API 错误（code ${data.code}）：${data.message || data.msg || '未知'}`);
  }
  const arr = Array.isArray(data?.data?.webPages?.value) ? data.data.webPages.value : [];
  const results = arr
    .filter((r) => r?.url)
    .map((r) => ({
      title: String(r.name ?? r.title ?? '').trim() || '（无标题）',
      url: String(r.url ?? ''),
      snippet: String(r.snippet ?? r.summary ?? r.content ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('博查搜索没有返回网页结果');
  return { query, results };
}

/** 百度千帆 AI Search（web_search，返回 references）。 */
export async function baiduSearch(query) {
  const cfg = getConfig().webSearch?.baidu ?? {};
  const apiKey = String(cfg.apiKey || process.env.BAIDU_SEARCH_API_KEY || '').trim();
  if (!apiKey) throw new Error('百度搜索需要 API Key（设置里填，或环境变量 BAIDU_SEARCH_API_KEY）');
  const endpoint = String(cfg.baseUrl || 'https://qianfan.baidubce.com/v2/ai_search/web_search').replace(/\/+$/, '');
  const topK = Math.min(10, Math.max(1, Number(cfg.count) || 6));

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      messages: [{ role: 'user', content: query }],
      search_source: 'baidu_search_v2',
      resource_type_filter: [{ type: 'web', top_k: topK }]
    }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`百度搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await res.json().catch(() => { throw new Error('百度搜索返回了无法解析的 JSON'); });
  if (data?.error_code && Number(data.error_code) !== 0) {
    throw new Error(`百度搜索 API 错误（code ${data.error_code}）：${data.error_msg || data.message || '未知'}`);
  }
  const arr = Array.isArray(data?.references) ? data.references : [];
  const results = arr
    .filter((r) => r?.url || r?.link)
    .map((r) => ({
      title: String(r.title ?? r.name ?? '').trim() || '（无标题）',
      url: String(r.url ?? r.link ?? ''),
      snippet: String(r.content ?? r.snippet ?? r.summary ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('百度搜索没有返回有效结果');
  return { query, results };
}

/** 秘塔 AI 搜索（metaso.cn，每天 100 次免费）。 */
export async function metasoSearch(query) {
  const cfg = getConfig().webSearch?.metaso ?? {};
  const apiKey = String(cfg.apiKey || process.env.METASO_API_KEY || '').trim();
  const endpoint = String(cfg.baseUrl || 'https://metaso.cn/api/open/v1/search').replace(/\/+$/, '');

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
    },
    body: JSON.stringify({ query, top_k: Math.min(10, Math.max(1, Number(cfg.count) || 6)) }),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`秘塔搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await res.json().catch(() => { throw new Error('秘塔搜索返回了无法解析的 JSON'); });
  const arr = Array.isArray(data?.results) ? data.results
    : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.sources) ? data.sources
    : [];
  const results = arr
    .filter((r) => r?.url || r?.link)
    .map((r) => ({
      title: String(r.title ?? r.name ?? '').trim() || '（无标题）',
      url: String(r.url ?? r.link ?? ''),
      snippet: String(r.content ?? r.snippet ?? r.summary ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) throw new Error('秘塔搜索没有返回有效结果（可能已用完免费额度或接口地址需要更新）');
  return { query, results };
}

/**
 * 解析自定义搜索配置。
 * providerId 形如 'custom:abc123' 时从 webSearch.providers 数组里取对应项；
 * 否则退回旧的单槽位 webSearch.custom（兼容早期配置）。
 */
function resolveCustomConfig(providerId = null) {
  const ws = getConfig().webSearch ?? {};
  if (providerId && String(providerId).startsWith('custom:')) {
    const id = String(providerId).slice('custom:'.length);
    const found = (Array.isArray(ws.providers) ? ws.providers : []).find((p) => String(p?.id) === id);
    if (found) return found;
    // 列表里找不到 → 回退单槽位，避免配置丢失后完全搜不了
  }
  return ws.custom ?? {};
}

/**
 * 用户自定义的搜索服务（provider = 'custom' 或 'custom:<id>'）。
 *
 * 两种类型：
 *   - 'openai'：POST 一个 JSON 搜索接口。为兼容各家实现，会尝试多种常见请求体字段
 *     （query / q / messages）与响应结构（results / data / sources / references / webPages）。
 *     适合 SearXNG、Tavily、自建聚合搜索等。
 *   - 'bing'：GET 一个搜索页并用 b_algo 块解析（兼容 Bing 结果格式的引擎，如部分 SearXNG 实例）。
 */
export async function customSearch(query, providerId = null) {
  const cfg = resolveCustomConfig(providerId);
  const type = String(cfg.type || 'openai').toLowerCase();

  if (type === 'bing') {
    return bingSearchWithUrl(query, String(cfg.baseUrl || ''));
  }

  const endpoint = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!endpoint) throw new Error('自定义搜索未配置接口地址（设置 → 模型 API → 搜索提供方 → 自定义）');
  const apiKey = String(cfg.apiKey || '').trim();
  const model = String(cfg.model || '').trim();
  const topK = Math.min(10, Math.max(1, Number(cfg.count) || 6));

  // 兼容多种请求体：优先 query / q，带 model 时额外附上 messages（Responses API 风格）
  const body = { query, q: query, top_k: topK, count: topK };
  if (model) {
    body.model = model;
    body.messages = [{ role: 'user', content: query }];
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(10000, Number(cfg.timeoutMs) || 20000))
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`自定义搜索 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  const data = await res.json().catch(() => { throw new Error('自定义搜索返回了无法解析的 JSON'); });

  // 兜住各家字段名
  const arr = Array.isArray(data?.results) ? data.results
    : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.sources) ? data.sources
    : Array.isArray(data?.references) ? data.references
    : Array.isArray(data?.webPages?.value) ? data.webPages.value
    : Array.isArray(data) ? data
    : [];

  const results = arr
    .filter((r) => r && (r.url || r.link))
    .map((r) => ({
      title: String(r.title ?? r.name ?? r.headline ?? '').trim() || '（无标题）',
      url: String(r.url ?? r.link ?? ''),
      snippet: String(r.content ?? r.snippet ?? r.summary ?? r.body ?? '').trim()
    }))
    .slice(0, Math.max(1, Number(getConfig().webSearch?.maxResults) || 6));
  if (!results.length) {
    throw new Error('自定义搜索没有返回可识别的结果（请检查接口返回是否包含 results/data/sources 等数组，或改用 bing 类型抓页面）');
  }
  return { query, results };
}

/** 用指定 URL 跑一次 Bing 结果的 HTML 解析（供自定义 bing 类型复用）。 */
async function bingSearchWithUrl(query, searchUrl) {
  const cfg = getConfig().webSearch ?? {};
  const url = String(searchUrl || cfg.searchUrl || 'https://cn.bing.com/search');
  const maxResults = Math.max(1, Math.min(10, Number(cfg.maxResults) || 6));
  const target = new URL(url);
  target.searchParams.set('q', query);
  const res = await fetch(target, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`自定义搜索（bing 类型）HTTP ${res.status}`);
  const html = await res.text();
  const results = [];
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    const hrefMatch = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i);
    if (!hrefMatch) continue;
    const urlStr = decodeHtml(hrefMatch[1]);
    const titleMatch = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const title = titleMatch ? decodeHtml(titleMatch[1]) : '';
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? decodeHtml(snippetMatch[1]) : '';
    if (urlStr && title) results.push({ title, url: urlStr, snippet });
    if (results.length >= maxResults) break;
  }
  if (!results.length) throw new Error('自定义搜索（bing 类型）没有解析到结果，请确认该引擎返回 b_algo 结构');
  return { query, results };
}

/* ==== PORT:03-image-browse BEGIN（由 scripts/port-image-browse.mjs 生成，勿手改）==== */
// 来源：C:\Users\ZUOHQ\Desktop\deepseek\_incoming\03-image-browse\03-image-browse\src\web-search.js

export async function searchImages(query, { limit = 8 } = {}) {
  const key = `${String(query).trim()}|${Number(limit) || 8}`;
  const hit = imageSearchCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return { ...hit.result, cached: true };

  let result = null;
  try {
    const r = await baiduImageSearch(query, { limit });
    if (r.images.length) result = r;
  } catch (error) {
    console.warn('[image-search] 百度搜图失败：' + (error?.message ?? error));
  }
  if (!result) {
    try {
      result = { ...(await bingImageSearch(query, { limit })), provider: 'bing' };
    } catch (error) {
      console.warn('[image-search] Bing 搜图也失败：' + (error?.message ?? error));
    }
  }
  if (!result) return { query, images: [], provider: '' };
  if (imageSearchCache.size > 200) imageSearchCache.clear();
  imageSearchCache.set(key, { at: Date.now(), result });
  return result;
}
export function extractImageUrls(html, baseUrl, max = 10) {
  const text = String(html ?? '');
  if (!text) return [];
  const limit = Math.max(1, Math.min(50, Number(max) || 10));
  const out = [];
  const seen = new Set();
  const push = (raw, alt = '') => {
    const value = String(raw || '').trim();
    if (!value || out.length >= limit) return;
    let abs;
    try { abs = new URL(value, baseUrl).toString(); } catch { return; }
    if (!/^https?:\/\//i.test(abs)) return;
    const key = abs.replace(/#.*$/, '');
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url: key, alt: String(alt || '').slice(0, 60) });
  };

  // 1) og:image / twitter:image（content 属性可能在 property 前面，所以逐标签扫）
  for (const m of text.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const key = (attrOf(tag, 'property') || attrOf(tag, 'name')).toLowerCase();
    if (key === 'og:image' || key === 'og:image:url' || key === 'twitter:image' || key === 'twitter:image:src') {
      push(attrOf(tag, 'content'));
    }
  }
  // 2) <img> 各种写法
  for (const m of text.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const alt = attrOf(tag, 'alt');
    const direct = attrOf(tag, 'src') || attrOf(tag, 'data-src') || attrOf(tag, 'data-original')
      || attrOf(tag, 'data-lazy-src') || attrOf(tag, 'data-echo');
    if (direct) push(direct, alt);
    const srcset = attrOf(tag, 'srcset') || attrOf(tag, 'data-srcset');
    if (srcset) push(firstFromSrcset(srcset), alt);
    if (out.length >= limit) break;
  }
  return out;
}
export function buildSiteSearchUrl(template, query) {
  const raw = String(template ?? '').trim();
  if (!raw) return '';
  const q = String(query ?? '');
  for (const p of QUERY_PLACEHOLDERS) {
    if (raw.includes(p)) return raw.split(p).join(encodeURIComponent(q));
  }
  try {
    const u = new URL(raw);
    let filled = false;
    for (const [k, v] of [...u.searchParams.entries()]) {
      if (!v || /^\{.*\}$/.test(v) || /^\$\{.*\}$/.test(v) || /^%[^%]+%$/.test(v)) {
        u.searchParams.set(k, q);
        filled = true;
      }
    }
    if (filled) return u.toString();
    if (!u.search) {
      u.searchParams.set('s', q);
      return u.toString();
    }
    return u.toString();
  } catch { /* 不是完整 URL，退回直接拼 */ }
  return raw + encodeURIComponent(q);
}
export async function baiduImageSearch(query, { limit = 8 } = {}) {
  const cfg = getConfig().webSearch ?? {};
  const url = new URL(String(cfg.imageSearchUrlBaidu || 'https://image.baidu.com/search/acjson'));
  url.searchParams.set('tn', 'resultjson_com');
  url.searchParams.set('ipn', 'rj');
  url.searchParams.set('word', query);
  url.searchParams.set('pn', '0');
  url.searchParams.set('rn', String(Math.max(10, Math.min(30, (Number(limit) || 8) * 3))));
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      referer: 'https://image.baidu.com/',
      'accept-language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`百度图片 HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  const list = Array.isArray(data?.data) ? data.data : [];
  const max = Math.max(1, Math.min(12, Number(limit) || 8));
  const out = [];
  const seen = new Set();
  for (const it of list) {
    const imageUrl = String(it?.middleURL || it?.thumbURL || it?.hoverURL || '').trim();
    if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue;
    if (!/\.(jpe?g|png|gif|webp|bmp|avif)(\?|$)/i.test(imageUrl) && !/baidu\.com\/it\//i.test(imageUrl)) continue;
    seen.add(imageUrl);
    out.push({
      index: out.length + 1,
      url: imageUrl,
      thumb: String(it?.thumbURL || ''),
      title: String(it?.fromPageTitleEnc || it?.hoverTitle || it?.fromPageTitle || '').slice(0, 60),
      source: String(it?.fromURLHost || '') || (() => { try { return new URL(imageUrl).hostname; } catch { return ''; } })()
    });
    if (out.length >= max) break;
  }
  return { query, images: out, provider: 'baidu' };
}
const imageSearchCache = new Map();
function attrOf(tag, name) {
  const re = new RegExp(`(?<![\\w-])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return '';
  return String(m[1] ?? m[2] ?? m[3] ?? '').trim();
}
function firstFromSrcset(value) {
  const first = String(value || '').split(',')[0] || '';
  return first.trim().split(/\s+/)[0] || '';
}
const QUERY_PLACEHOLDERS = ['{query}', '{q}', '{keyword}', '{kw}', '{word}', '{search}', '{text}', '{关键词}', '{搜索词}', '%s'];

/* ==== PORT:03-image-browse END ==== */
