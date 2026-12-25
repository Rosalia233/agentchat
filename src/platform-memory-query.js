// C05: bounded query understanding. Resolve pronouns/deictic references only from the
// current visible conversation turn history; keep the original query and the basis.
// Never retry forever and never guess a referent from the whole memory store.
const DEICTIC = /她|他|它|上次|那次|那个|这个|那件事|这件事|刚才|刚刚|前面说的|之前说的/;

const STOPWORDS = new Set([
  '我们', '你们', '他们', '她们', '什么', '怎么', '为什么', '这个', '那个', '一下', '现在', '还是', '就是', '可以', '没有', '不是',
  '然后', '因为', '所以', '但是', '如果', '已经', '一个', '这里', '那里', '今天', '昨天', '明天', '刚才', '刚刚', '上次', '之前',
  '好的', '好吧', '嗯嗯', '知道', '明白', '收到', '对的', '是的', '行吧', '没关系',
]);

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.filter(part => part?.type === 'text').map(part => part.text).join('');
  return '';
}

function candidateTerms(text) {
  const out = [];
  for (const match of String(text || '').matchAll(/[\p{Script=Han}]{2,8}/gu)) {
    const word = match[0];
    if (STOPWORDS.has(word)) continue;
    if (word.length < 2) continue;
    // Deictic fragments ("就是那个/那个") carry no referent; skip when every segment is a stopword.
    const segments = word.replace(/就是|那个|这个|那个|的|了|吧|呢|吗/g, ' ').split(/\s+/).filter(Boolean).filter(segment => !STOPWORDS.has(segment));
    if (!segments.length) continue;
    out.push(word);
  }
  for (const match of String(text || '').matchAll(/[A-Za-z][A-Za-z0-9_-]{1,30}/g)) out.push(match[0]);
  return [...new Set(out)].filter(term => !STOPWORDS.has(term) && !/^(?:就是那个|那个|这个|那个东西|那个事)$/.test(term)).slice(0, 8);
}

/**
 * @param {string} query
 * @param {Array<{role:string,content:any}>} history visible current-turn history only
 * @returns {{original:string, queries:string[], basis:string[], resolved:boolean}}
 */
export function resolveQuery(query, history, { maxVariants = 2 } = {}) {
  const original = String(query || '').trim();
  const result = { original, queries: [original], basis: [], resolved: false };
  if (!original || !DEICTIC.test(original) || !Array.isArray(history) || !history.length) return result;
  // Use only the recent visible turns; never scan the whole archive for a guess.
  const recent = history.slice(-6).map(messageText).filter(Boolean);
  const terms = [];
  for (const text of recent.reverse()) {
    for (const term of candidateTerms(text)) {
      if (original.includes(term)) continue;
      if (!terms.includes(term)) terms.push(term);
      if (terms.length >= 4) break;
    }
    if (terms.length >= 4) break;
  }
  if (!terms.length) return result;
  const variants = [];
  for (const term of terms.slice(0, maxVariants)) variants.push(`${original} ${term}`);
  result.queries = [...new Set([original, ...variants])];
  result.basis = terms.slice(0, maxVariants);
  result.resolved = result.queries.length > 1;
  return result;
}

export const QUERY_RESOLUTION_VERSION = 'deictic-recent-v1';

/**
 * Domain synonym table for query expansion.
 * Keys are words likely to appear in a question; values are words likely to appear
 * in general conversation memory. Keep entries concrete and few — a bad synonym hurts precision.
 */
const DOMAIN_SYNONYMS = {
  '房间': ['书房', '卧室', '客厅', '屋里'],
  '在哪': ['书房', '房间', '屋里', '客厅'],
  '设备': ['工具', '器材', '电脑'],
  '上色': ['喷涂', '涂装'],
  '涂装': ['喷涂', '上色'],
  '手工': ['模型', '拼装', '涂装'],
  '模型': ['拼装', '手办', '涂装'],
  '吃的': ['炒饭', '泡面', '小笼包', '米粉', '面条', '水饺', '辣条'],
  '吃了': ['炒饭', '泡面', '小笼包', '米粉', '面条', '水饺'],
  '吃什么': ['炒饭', '泡面', '小笼包', '米粉', '面条', '水饺'],
  '零食': ['辣条', '小笼包'],
  '出门': ['遛狗', '散步', '出去'],
  '宠物': ['狗', '猫', '小狗', '小猫'],
  '工作': ['修bug', '敲代码', '写插件', '代工'],
  '代码': ['修bug', '敲代码', 'bug'],
  '软件': ['聊天软件', '网站', '平台'],
  '聊天软件': ['专属聊天软件', '聊天网站'],
};

/**
 * Expand a query with domain synonyms. Returns additional search variants only;
 * the caller always keeps the original query first.
 */
export function expandQuery(query, { maxVariants = 3 } = {}) {
  const original = String(query || '').trim();
  if (!original) return [];
  const extras = [];
  for (const [word, synonyms] of Object.entries(DOMAIN_SYNONYMS)) {
    if (!original.includes(word)) continue;
    for (const synonym of synonyms) {
      if (original.includes(synonym)) continue;
      const variant = `${original} ${synonym}`;
      if (!extras.includes(variant)) extras.push(variant);
      if (extras.length >= maxVariants) return extras;
    }
    if (extras.length >= maxVariants) return extras;
  }
  return extras;
}