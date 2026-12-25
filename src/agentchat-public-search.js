import { bingSearch, bingRssSearch, duckDuckGoLiteSearch } from './web-search.js';
import { getConfig } from './config.js';

const EXPLICIT = /^(?:(?:请|能不能|可以|麻烦|帮我|你)\s*)*(?:(?:联网|上网|网上|公开资料里)\s*)?(?:查一下|搜一下|搜索一下|查一查|搜一搜|查查|搜搜|搜索|核实一下|核实|查证|查询|查(?=\s*[\p{L}\p{N}]))\s*[:：]?\s*/u;
const EXPLICIT_EN = /^(?:please\s+)?(?:web\s+)?(?:search|google|bing|look\s+up)(?:\s+(?:online|the\s+web|on\s+the\s+web|for))?\s*[:：]?\s*/i;
const PUBLIC_FACT = /(?:官网|官方).{0,18}(?:怎么说|怎么写|支持|发布|公告|最新|版本|什么时候|哪天)|(?:最新|当前|现在|今天|本周).{0,12}(?:稳定版|测试版|版本|天气|价格|票价|上映|开幕|公告|发布|支持)|(?:公告|展览|展会|发布会).{0,15}(?:改到|改期|什么时候|哪天)|(?:版本|票价|开幕).{0,10}(?:现在|最新|改到|哪天)/u;
const TOOL_QUERY_FORBIDDEN = /(?:\bAPI\s*key\b|\btoken\b|sk-[\w-]+|密码|验证码|身份证|银行卡|收货地址|手机号|门牌|私聊|聊天记录|旧记忆|https?:\/\/|[a-z]:[\\/]|[\w.+-]+@[\w.-]+\.[a-z]{2,})/iu;
const PRIVATE_OR_FORBIDDEN = /(?:别|不要|不用|不许|禁止)(?:再|给我)?(?:联网|上网|搜索|查网)|我(?:的|和你|跟你|上次|刚才|先前|之前|以前|昨晚|昨天|今天说|说过|买的|在用|家里)|你(?:上次|刚才|之前|以前|昨晚|昨天|今天做|自己的|最近怎么样)|我们(?:之前|以前|说过|约好)|咱(?:俩|们)|你我之间|(?:跟我|和我).{0,8}(?:说过|聊过|说的|聊的|约好)|小柚|桐子|椿花|私聊|聊天记录|旧记忆|约定|身份证|住址|收货地址|密码|验证码|门牌|邮箱|手机号|银行卡|API\s*key|\btoken\b|sk-[\w-]+|https?:\/\/|[a-z]:[\\/]|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu;
const PROVIDED_MATERIAL = /^(?:请|帮我)?\s*(?:总结|翻译|润色|整理|提取|改写|缩写|续写|计算|打开|下载|运行|安装|发送|购买|预订)/u;

const SEARCH_SUFFIX = /[，,。！？?\s]*(?:(?:请|能不能|可以|麻烦|帮我|你|现在|再)\s*)*(?:(?:联网|上网|网上)\s*)?(?:查一下|搜一下|搜索一下|查一查|搜一搜|查查|搜搜|核实一下)(?:吧|吗|么)?[。？！?]*$/u;
const SEARCH_CAPABILITY = /^(?:\s*(?:啊|诶|咦|等等|所以|那|话说|对了)[？?，,。！!\s]*)*(?:你)?\s*(?:不是\s*)?(?:有|能|可以|会|能不能|可不可以|有没有|会不会|能否|是否支持|支持)\s*(?:(?:联网|上网|网上|网络)\s*(?:搜索|查资料|查公开资料|查东西|搜资料)?|搜索公开资料)(?:的?功能)?\s*(?:吗|么|嘛|了)?[。？！?]*$/u;

// Capability confirmations are local status checks, never external queries.
const SEARCH_CAPABILITY_UPDATE = /(?:^|[，,。！？?；;\s])你\s*(?:(?:现在|已经|应该|终于|这下|也|又)\s*)*(?:有\s*(?:联网|上网|网络)\s*(?:搜索|检索)\s*(?:工具|功能|能力)|(?:能|可以)\s*(?:联网|上网)\s*(?:搜索|检索|查公开资料|搜资料))(?:了|吧|吗|么|对吧)?\s*[。！!？?]*$/u;

export function asksAboutPublicWebSearch(userText) {
  const text = String(userText || '').trim();
  return SEARCH_CAPABILITY.test(text) || SEARCH_CAPABILITY_UPDATE.test(text);
}

export function looksLikeNoInternetRefusal(text) {
  return /无法联网|不能联网|没有联网|不支持联网|无法访问互联网|无法实时(?:搜索|获取|查询)|无法查看实时|知识(?:库)?截止|无法浏览网页|don'?t have access to (?:the )?internet|cannot (?:browse|search) the web/i.test(String(text || ''));
}

export function publicWebQuery(userText) {
  const text = String(userText || '').trim();
  if (!text || text.length > 160 || /[\r\n]/.test(text) || PRIVATE_OR_FORBIDDEN.test(text) || PROVIDED_MATERIAL.test(text) || asksAboutPublicWebSearch(text)) return '';
  const explicit = EXPLICIT.test(text) || EXPLICIT_EN.test(text);
  const suffix = SEARCH_SUFFIX.test(text);
  if (!explicit && !suffix && !PUBLIC_FACT.test(text)) return '';
  let query = text;
  if (EXPLICIT.test(query)) query = query.replace(EXPLICIT, '');
  else if (EXPLICIT_EN.test(query)) query = query.replace(EXPLICIT_EN, '');
  query = query
    .replace(SEARCH_SUFFIX, '')
    .replace(/(?:帮我|替我)?(?:查一下官网|查一下官方|联网查一下)[。？！?]*$/u, '')
    .replace(/[。？！?]+$/u, '')
    .trim();
  return query.length >= 2 ? query : '';
}

export const publicSearchTool = {
  type: 'function',
  function: {
    name: 'search_public_web',
    description: '搜索公开网页。遇到近期信息、新闻、天气、价格、版本更新、冷门公开人物或作品、需要核实的外部事实，或用户希望查资料时，主动调用此工具。闲聊、简单计算、私聊回忆和询问你是否能联网本身无需搜索。仅提交简短公开关键词，不发送个人信息、密钥或本地文件路径。',
    parameters: { type: 'object', properties: { query: { type: 'string', description: '简短的公开搜索关键词，例如项目名、人物或问题。' } }, required: ['query'], additionalProperties: false },
  },
};

export function publicSearchQueryFromTool(value) {
  if (typeof value !== 'string') return '';
  const query = value.trim();
  return query.length >= 2 && query.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(query)
    && !TOOL_QUERY_FORBIDDEN.test(query) ? query : '';
}

export function publicSearchOptedOut(text) {
  return /(?:别|不要|不用|不许|禁止)\s*(?:再|给我|用)?\s*(?:联网|上网|搜索|查网)|(?:只|仅)用(?:本地|已有)资料/u.test(text);
}

const asLine = (text, limit) => String(text || '').replace(/\s+/gu, ' ').trim().slice(0, limit);

export function publicSearchSources(results) {
  const sources = [];
  const seen = new Set();
  for (const result of results || []) {
    let url;
    try { url = new URL(result.url); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.hostname.includes('.') ||
        seen.has(url.href) || /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(url.hostname)) continue;
    const excerpt = asLine(result.snippet, 420);
    if (!excerpt) continue;
    seen.add(url.href);
    sources.push({ title: asLine(result.title, 100) || url.hostname, url: url.href, excerpt });
    if (sources.length >= 4) break;
  }
  return sources;
}

export async function readPublicSearch(query, signal, onAttempt) {
  const configuredUrl = new URL(getConfig().webSearch?.searchUrl || 'https://cn.bing.com/search');
  const useDefaultBing = configuredUrl.hostname === 'cn.bing.com' && configuredUrl.pathname === '/search';
  // Preserve a long explicit CJK term when the fallback engine over-expands it.
  const terms = query.trim().split(/\s+/u).filter(term => /^\p{Script=Han}{4,}$/u.test(term));
  const exactTerm = terms.length === 1 ? terms[0] : '';
  const providers = useDefaultBing ? [
    ['Bing RSS', bingRssSearch, exactTerm ? '"' + exactTerm + '"' : query],
    ['Bing Web', (text, options) => bingSearch(text, { ...options, searchUrl: 'https://www.bing.com/search' }), query],
    ['Bing CN', (text, options) => bingSearch(text, { ...options, searchUrl: 'https://cn.bing.com/search' }), query],
    ['DuckDuckGo Lite', duckDuckGoLiteSearch, query],
  ] : [['Bing', bingSearch, query]];
  const errors = [];
  for (const [name, search, searchText] of providers) {
    signal?.throwIfAborted();
    const started = performance.now();
    const timeout = AbortSignal.timeout(8000);
    try {
      const response = await search(searchText, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      const sources = publicSearchSources(response.results);
      const relevant = exactTerm && useDefaultBing && name !== 'DuckDuckGo Lite'
        ? sources.filter(({ title, excerpt }) => (title + ' ' + excerpt).includes(exactTerm)) : sources;
      const finalSources = relevant.length ? relevant : sources;
      onAttempt?.({ provider: name, outcome: finalSources.length ? 'found' : 'empty', elapsedMs: Math.round(performance.now() - started) });
      if (finalSources.length) return finalSources;
    } catch (error) {
      signal?.throwIfAborted();
      const reason = error?.cause?.code || error?.message || error?.name || 'Error';
      errors.push(name + ': ' + reason);
      onAttempt?.({ provider: name, outcome: 'failed', reason, elapsedMs: Math.round(performance.now() - started) });
    }
  }
  if (errors.length === providers.length) throw new Error(errors.join(', '));
  return [];
}
