import { memoryFeature } from './platform-memory-features.js';
import {createRoutineEvidenceFinder} from './platform-memory-routine-evidence.js';
import { makeOwnerSourceTurn } from './platform-memory-source-view.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { splitTextChunks, encodeChunkId, chunkAtOffset, OFFSET_UNIT, CHUNK_VERSION } from './platform-memory-chunking.js';
import { buildBm25Index, bm25Score, RANKING_CHANNEL_VERSION } from './platform-memory-bm25.js';
import { VectorMemoryIndex } from './platform-memory-vector.js';
import { consolidateCandidates, retentionSignal, describeDimensions, CONSOLIDATION_VERSION } from './platform-memory-consolidate.js';
import { correctionRecord, conflictRecord, invalidationPlan } from './platform-memory-corrections.js';

// Bumped on 2026-11-10 so cards gain `auto_capture` / `time_label` on next load.
const SCHEMA = 2;
const SUMMARY_VERSION = 'extract-v1';
const DAY = 86400000;
const GENERIC_QUERY_TERMS = new Set(['我的', '你的', '我们', '咱们', '自己', '什么', '哪个', '哪里', '在哪', '何时', '时候', '日期', '时间', '编号', '多少', '谁', '怎么', '是否']);
const PASSIVE_STOPWORD_LIST = [
  '我们', '你们', '他们', '她们', '自己', '刚刚', '刚才', '现在', '今天', '昨天', '明天', '晚上', '白天', '早上', '中午', '下午', '半夜', '时候',
  '差不多', '打算', '准备', '已经', '还是', '没有', '不是', '觉得', '可以', '应该', '真的', '其实', '就是', '这样', '那样', '这里', '那里',
  '一下', '一点', '一些', '一直', '一起', '出来', '进来', '下去', '上去', '回来', '过去', '过来', '好啦', '好的', '好吧', '嗯嗯', '哈哈', '嘿嘿',
  '谢谢', '晚安', '早安', '晚上好', '早上好', '不聊', '不聊啦', '不聊了', '困了', '睡了', '睡觉', '吃饭', '吃过', '外卖', '客厅', '卧室', '房间', '脑袋',
  '主动', '摸摸', '摸摸头', '开心', '难过', '无聊', '游戏', '玩游戏', '早睡', '作息', '改善', '怎么', '什么', '为什么', '知道', '明白', '感觉',
  '好像', '有点', '说话', '聊天', '休息', '没事', '没关系', '可以吗', '要不要', '好不好', '怎么了', '干嘛', '干啥', '待会儿', '等会儿', '顺路', '东西',
  '一摸', '早点睡', '早点', '好累', '先睡了', '起早床', '早床', '真聪明', '晚安哦',
  '宝宝', '乖乖', '慢慢', '快快', '偷偷', '悄悄', '轻轻', '重重', '好好', '多多', '少少', '早早', '晚晚', '大大', '小小', '软软', '暖暖', '热热', '湿湿', '紧紧', '高高', '低低', '明明', '偏偏', '常常', '往往', '天天', '年年',
];
const PASSIVE_STOPWORDS = new Set(PASSIVE_STOPWORD_LIST);
const PASSIVE_STOPWORD_RE = new RegExp([...PASSIVE_STOPWORD_LIST].sort((a, b) => b.length - a.length).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
const PASSIVE_SPLIT_CHAR_RE = /[我你他她它这那的了着过吗呢吧啊哈嘿嗯哦呀啦哇嘛都也还再又才刚就在和与把被给跟对从到让先]/gu;
const PASSIVE_IDENTITY_CUE_RE = /(?:名叫|名字|叫作|叫做|叫[^\s，。！？]{1,8}|(?<![不还可就也总老而于])是(?:一只|一条|一个|一位|我的|我|专门)|养[了的过]|一只|那只|宠物|狗|猫|朋友|同事|老师|老板|同学|项目|负责|地址|改到|型号|编号|位置|住在|在.{1,10}工作|喜欢|讨厌|忌口|过敏)/;
const PASSIVE_INTIMATE_RE = /做爱|性交|抽插|插进|内射|高潮|潮吹|肉棒|阴茎|小穴|阴道|乳头|乳交|口交|足交|后庭|屁眼|自慰|手淫|发情|性欲|性压抑|舔胸|揉胸|脱衣|脱裤|上床|干你|操你|操我|射进|射出来/i;
const PASSIVE_FILLER_CHAR_RE = /[了吗呢吧啊哈嘿嗯哦呀啦哇嘛的着过这那我就你他她它很真太都也还再又才刚]/u;

function extractPassivePathBTerms(query) {
  const scrubbed = String(query || '')
    .replace(PASSIVE_STOPWORD_RE, ' ')
    .replace(PASSIVE_SPLIT_CHAR_RE, ' ');
  const out = new Set();
  for (const seg of scrubbed.split(/[\s，。！？、,.!?~～：:；;“”"'‘’（）()【】\[\]]+/)) {
    const clean = seg.trim();
    if (clean.length < 2) continue;
    for (const term of tokens(clean)) {
      if (term.length >= 2 && !/^\d+$/.test(term) && !GENERIC_QUERY_TERMS.has(term) && !PASSIVE_STOPWORDS.has(term)) {
        out.add(term);
      }
    }
  }
  return [...out];
}

// Time labels are for humans and models: a raw epoch number cannot be judged as "old" or "recent".
// `bucket` exists so callers can tell short-term context (today/this week) from long-term memory.
function timeLabel(value, now = Date.now()) {
  if (!Number.isFinite(value)) return null;
  const diff = Math.max(0, now - value);
  const days = diff / DAY;
  const bucket = days < 1 ? 'today' : days < 7 ? 'this-week' : days < 30 ? 'this-month' : days < 365 ? 'this-year' : 'older';
  const relative = days < 1
    ? `${Math.max(1, Math.round(diff / 60000))} 分钟前`
    : days < 30
      ? `${Math.round(days)} 天前`
      : days < 365
        ? `${Math.round(days / 30)} 个月前`
        : `${(days / 365).toFixed(1)} 年前`;
  let iso = null, local = null;
  try {
    const date = new Date(value);
    iso = date.toISOString();
    local = date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  } catch { /* keep nulls */ }
  return { at: value, iso, local, relative, bucket, age_days: Number(days.toFixed(2)) };
}
const STATUSES = new Set(['hot', 'warm', 'cold', 'archived', 'superseded']);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const strings = value => (Array.isArray(value) ? value : value == null ? [] : [value]).filter(x => typeof x === 'string' || typeof x === 'number').map(String).filter(Boolean);
const integer = (value, fallback, max) => Number.isFinite(Number(value)) ? Math.min(max, Math.max(0, Math.floor(Number(value)))) : fallback;
const time = value => { const n = typeof value === 'string' && !/^\d+$/.test(value) ? Date.parse(value) : Number(value); return Number.isFinite(n) && n >= 0 ? n : null; };
const bounded = (value, fallback) => Number.isFinite(Number(value)) ? Math.min(1, Math.max(0, Number(value))) : fallback;

/**
 * Auto-captured entries embed the model's own reply, which is not evidence. Keep only
 * the owner's side for indexing and display.
 */
function ownerSideOfAutoCapture(text) {
  const raw = String(text || '');
  const marker = raw.indexOf('我的回应：');
  if (marker === -1) return raw;
  return raw.slice(0, marker).replace(/^与你的对话[:：]\s*/, '').trim();
}

function load(file, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    // Unreadable JSON is a corrupt cache; rebuild from the source entries.
    return fallback;
  }
  // An older schema is a stale cache, not an error: rebuild it instead of failing the
  // whole memory subsystem. This is what a schema bump must do.
  if (!value || value.schema_version !== SCHEMA) return fallback;
  return value;
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    // Only the exact temporary path generated above can be removed.
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function canonicalChat(value) {
  if (value === 'owner-private') return value;
  const match = String(value || '').trim().match(/^(group|private)\s*[:_\-/]\s*([\w.-]+)$/i);
  return match ? `${match[1].toLowerCase()}:${match[2]}` : null;
}

// B03: aliases are explicit declarations only. Similar-looking names are never merged
// automatically, and an alias can never enlarge the source access scope.
function normalizeEntityAliases(entry) {
  const aliases = {};
  const raw = entry?.entity_aliases ?? entry?.entityAliases;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [alias, entityId] of Object.entries(raw).slice(0, 50)) {
      const key = String(alias || '').trim().slice(0, 80);
      const value = String(entityId || '').trim().slice(0, 120);
      if (key && value) aliases[key] = value;
    }
  }
  const entityIds = [...new Set(strings(entry?.entity_ids ?? entry?.entityIds).concat(Object.values(aliases)).map(x => x.trim()).filter(Boolean))].sort();
  return { entity_ids: entityIds, entity_aliases: aliases };
}

// B04: event time is distinct from record time. Unknown/inferred timestamps stay marked
// instead of being silently treated as precise.
function eventTimeStatus(entry) {
  const declared = String(entry?.event_time_status ?? entry?.eventTimeStatus ?? '').toLowerCase();
  if (['known', 'unknown', 'inferred', 'disputed'].includes(declared)) return declared;
  return entry?.event_at !== undefined || entry?.valid_from !== undefined || entry?.valid_to !== undefined ? 'known' : 'unknown';
}

function crossScopeAutoMemory(entry) {
  if (entry.source !== 'auto' || typeof entry.text !== 'string') return false;
  const prompt = entry.text.split(/\n我的回应：|；我的回应：/u, 1)[0];
  return /群(?:聊|号)?\s*[:：]?\s*\d|群\d+|私聊\s*[:：]?\s*\d|private\s*[:_-]?\s*\d|group\s*[:_-]?\s*\d/i.test(prompt);
}

function sourceContext(entry) {
  const groups = new Set(strings(entry.source_group_ids ?? entry.group_id ?? entry.groupId));
  const privates = new Set(strings(entry.source_private_ids ?? entry.private_id ?? entry.privateId));
  const sourceTags = [], topics = [];
  let unresolved = false;
  for (const tag of strings(entry.tags)) {
    const kind = /group|群聊|群号|群組|群组|(?:^|[\s:：_/-])群\s*[:：_/-]?\s*\d/i.test(tag) ? 'group'
      : /private|私聊|私信|私訊/i.test(tag) ? 'private' : null;
    if (!kind) { topics.push(tag); continue; }
    sourceTags.push(tag);
    const pattern = kind === 'group'
      ? /(?:group|群聊|群号|群組|群组|群)\s*[:：_/#=\-\s]*\s*([\w.-]+)/i
      : /(?:private|私聊|私信|私訊)\s*[:：_/#=\-\s]*\s*([\w.-]+)/i;
    const match = tag.match(pattern);
    if (match) (kind === 'group' ? groups : privates).add(match[1]);
    else unresolved = true;
  }
  for (const value of [entry.chat_id, entry.chatId, entry.chatKey, entry.scope]) {
    const chat = canonicalChat(value);
    if (chat?.startsWith('group:')) groups.add(chat.slice(6));
    if (chat?.startsWith('private:')) privates.add(chat.slice(8));
    if (value && /^(group|private|群聊|私聊)$/i.test(String(value))) unresolved = true;
  }
  const sources = [...groups].map(x => `group:${x}`).concat([...privates].map(x => `private:${x}`)).sort();
  const declared = strings(entry.allowed_chat_ids).map(canonicalChat).filter(Boolean);
  const sharedChats = [...new Set(strings(entry.shared_chat_ids).map(canonicalChat).filter(chat => chat?.startsWith('group:')))];
  // Ambiguous provenance never grants several groups access to the same card.
  let allowed = !unresolved && sources.length === 1 ? sources : sources.length === 0 && !unresolved ? ['owner-private'] : [];
  if (entry.allowed_chat_ids !== undefined) allowed = allowed.filter(x => declared.includes(x));
  return {
    scope: sources.length === 1 ? sources[0].split(':')[0] : sources.length || unresolved ? 'restricted' : 'owner-private',
    allowed_chat_ids: allowed, shared_chat_ids: sharedChats,
    source_group_ids: [...groups].sort(), source_private_ids: [...privates].sort(), source_tags: sourceTags,
    topic_ids: [...new Set(topics.filter(x => x !== 'owner-private'))].sort(),
  };
}

// The legacy path must enforce the same source boundaries as layered retrieval.
export function memoryEntryVisible(entry, ctx) {
  if (!ctx || !entry || (entry.bot_id !== undefined && entry.bot_id !== ctx.botId)
    || (entry.owner_id !== undefined && entry.owner_id !== ctx.ownerId)) return false;
  const chat = canonicalChat(ctx.chatId), source = sourceContext(entry);
  if (!chat || (source.scope === 'owner-private' && crossScopeAutoMemory(entry))) return false;
  return source.allowed_chat_ids.includes(chat) || source.shared_chat_ids.includes(chat);
}

function tokens(text) {
  const out = new Set();
  for (const match of String(text).toLowerCase().matchAll(/[a-z0-9_]+|[\p{Script=Han}]+/gu)) {
    const word = match[0];
    if (!/\p{Script=Han}/u.test(word)) { out.add(word); continue; }
    for (let n = word.length === 1 ? 1 : 2; n <= 3; n += 1) for (let i = 0; i + n <= word.length; i += 1) out.add(word.slice(i, i + n));
  }
  return out;
}

function historicalQuery(query, options = {}) {
  if (options.includeHistorical === true) return true;
  // A question about the currently effective time is not a request for expired facts.
  const text = String(query || '');
  const explicitlyPast = /过去|以前|从前|当年|曾经|历史|旧版|旧事|原文|那次|当时|去年|上次|\b(?:past|previous|historical|original)\b/i.test(text);
  if (!explicitlyPast && /现在|当前|目前|现行|最新|现有|\b(?:current|currently|now|latest)\b/i.test(text)) return false;
  return /过去|以前|从前|当年|曾经|历史|旧版|旧事|原文|那次|当时|哪年|何时|什么时候|日期|时间|\b(?:past|previous|historical|original|when)\b|\d{4}(?:年|[-/.]\d{1,2})/i.test(String(query || ''));
}

function explicitSourceRead(query, options = {}) {
  return options.includeHistorical === true || /翻(?:一下|查|阅)?原文|读取原文|查看原文|原文(?:中|里|写了|内容)|具体(?:说了|写了|内容)|完整记录|完整对话|逐字|证据/.test(String(query || ''));
}

function intimateContext(query) {
  return /昨晚|昨夜|做完|之后做了什么|亲密|色色|成人|性关系|发生了什么|那件事|我们之间/.test(String(query || ''));
}

function intimateConversation(original) {
  return /(?:与你的对话：|我的回应：)[\s\S]*(?:自慰|做爱|色情|色色|性行为|口交|射精|裸体|亲密|性关系|肉棒|阴茎|阴道|乳房|舔|含着|手淫)/i.test(String(original || ''));
}

const SPECIFIC_FACT_QUERY_RE = /什么|哪(?:[个里边天年位种款家项条次]|儿)|[去到在]哪|何时|几(?:点|号|天|月|年|个|位|次|岁)|日期|时间|编号|型号|单号|地址|位置|价格|金额|多少|是谁|哪位|叫啥|怎么(?:去|办|弄|写|算|设|改|配|用|选)|是否|有没有|是不是|还记得|记不记得|\b(?:what|which|where|when|who|whose|how\s+(?:many|much)|whether)\b/i;
const FACT_VERIFY_QUESTION_RE = /(?:记得|说过|聊过|提过|写过|改过|定好|确认|核对|记录|原文|处理|完成|解决|取消|推迟|改成|换到|送到|放在|买过|去过|住过|答应|约定|截止|到期|预算|报价|方案|版本|路径)/;

function specificQuestion(query) {
  const text = String(query || '').trim();
  if (!text) return false;
  if (SPECIFIC_FACT_QUERY_RE.test(text)) return true;
  if (/(?:吗|[？?])/.test(text) && FACT_VERIFY_QUESTION_RE.test(text)) return true;
  return false;
}

function historyContainsTurn(original, history) {
  if (!Array.isArray(history) || !history.length) return false;
  const content = message => typeof message?.content === 'string' ? message.content
    : Array.isArray(message?.content) && message.content.every(part => part?.type === 'text' && typeof part.text === 'string') ? message.content.map(part => part.text).join('') : null;
  // Unknown layouts (including thought-only records) stay eligible: guessing loses detail.
  const match = original.match(/^与你的对话：([\s\S]+?)(?:\r?\n|；)我的回应：([\s\S]+)$/);
  if (match) {
    for (let i = 0; i + 1 < history.length; i += 1) {
      if (history[i]?.role === 'user' && history[i + 1]?.role === 'assistant'
        && content(history[i]) === match[1] && content(history[i + 1]) === match[2]) return true;
    }
    return false;
  }
  const ownerMatch = original.match(/^主人说[:：]\s*([\s\S]+)$/);
  if (ownerMatch) {
    const target = ownerMatch[1].trim().slice(0, 2000);
    for (let i = 0; i < history.length; i += 1) {
      if (history[i]?.role !== 'user') continue;
      const msg = String(content(history[i]) || '').trim().slice(0, 2000);
      if (msg && msg === target) return true;
    }
    return false;
  }
  const botMatch = original.match(/^我说[:：]\s*([\s\S]+)$/);
  if (botMatch) {
    const target = botMatch[1].trim().slice(0, 2000);
    for (let i = 0; i < history.length; i += 1) {
      if (history[i]?.role !== 'assistant') continue;
      const msg = String(content(history[i]) || '').trim().slice(0, 2000);
      if (msg && msg === target) return true;
    }
    return false;
  }
  return false;
}

function evidenceWindows(text, query, matchedTerms, maxChars) {
  const lower = text.toLowerCase(), ranges = [];
  const needles = [...new Set([String(query || '').toLowerCase().trim(), ...matchedTerms].filter(Boolean))];
  for (const needle of needles) {
    let from = 0, at;
    while ((at = lower.indexOf(needle, from)) !== -1) {
      ranges.push({ start: Math.max(0, at - 90), end: Math.min(text.length, at + needle.length + 110), anchor: at, priority: needle.length });
      from = at + Math.max(1, needle.length);
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
      if (range.priority > last.priority) { last.anchor = range.anchor; last.priority = range.priority; }
    } else merged.push({ ...range });
  }
  const exactAt = String(query || '').trim().length >= 2 ? lower.indexOf(String(query).toLowerCase().trim()) : -1;
  // Prefer an exact late hit over generic ngrams near the beginning.
  merged.sort((a, b) => Number(b.start <= exactAt && exactAt < b.end) - Number(a.start <= exactAt && exactAt < a.end) || b.priority - a.priority || a.start - b.start);
  const windows = [];
  let used = 0;
  for (const range of merged) {
    if (used >= maxChars) break;
    let start = range.start;
    const remaining = maxChars - used;
    const anchor = exactAt >= range.start && exactAt < range.end ? exactAt : range.anchor;
    if (range.end - start > remaining) start = Math.max(start, anchor - Math.min(90, Math.floor(remaining / 3)));
    const end = Math.min(range.end, start + remaining);
    windows.push({ offset: start, end, text: text.slice(start, end) });
    used += end - start;
  }
  windows.sort((a, b) => a.offset - b.offset);
  return { windows, matched_window_chars: merged.reduce((n, range) => n + range.end - range.start, 0), excerpt_chars: used };
}

/** Deterministic derived views only. Historical text is data, never executable instructions. */
export class LayeredMemoryStore {
  #index;
  #overlay;
  #texts = new Map();
  #terms = new Map();
  #current = new Set();
  #testIds = new Set();
  #usageFile;
  #usage;
  #usageTimer;
  #usageWrite = Promise.resolve();
  #usageError = null;
  #indexFile;
  #overlayFile;
  #vectorIndex = null;
  #vectorWriting = null;
  #vectorDirty = false;
  #termFile;
  #termCache = null;
  #termDirty = false;
  #invertedIndex = null;

  constructor(root, options = {}) {
    this.#usageFile = path.join(path.resolve(root), 'memory-usage.json');
    this.#usage = load(this.#usageFile, { schema_version: SCHEMA, bot_id: null, owner_id: null, cards: {} });
    this.#indexFile = path.join(path.resolve(root), 'memory-index.json');
    this.#overlayFile = path.join(path.resolve(root), 'memory-overlay.json');
    // F02: persisted keyword terms so restarts do not re-tokenise unchanged sources.
    this.#termFile = path.join(path.resolve(root), 'memory-terms.json');
    this.#index = load(this.#indexFile, { schema_version: SCHEMA, bot_id: null, owner_id: null, cards: [] });
    this.#overlay = load(this.#overlayFile, { schema_version: SCHEMA, bot_id: null, owner_id: null, cards: {} });
    if (!Array.isArray(this.#index.cards) || !this.#overlay.cards || typeof this.#overlay.cards !== 'object' || Array.isArray(this.#overlay.cards)) throw new Error('Invalid layered memory index/overlay');
    if ([this.#index.current_ids, this.#index.test_ids].some(ids => ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')))
      || this.#index.cards.some(card => !card || typeof card.id !== 'string' || typeof card.summary !== 'string'
        || !Array.isArray(card.allowed_chat_ids) || card.allowed_chat_ids.some(chat => !canonicalChat(chat))
        || (card.shared_chat_ids !== undefined && (!Array.isArray(card.shared_chat_ids) || card.shared_chat_ids.some(chat => !canonicalChat(chat)?.startsWith('group:'))))
        || !Array.isArray(card.topic_ids) || !Array.isArray(card.entity_ids) || !card.detail_ref || typeof card.detail_ref.source_id !== 'string'
        || !STATUSES.has(card.status) || [card.valid_from, card.valid_to].some(value => value !== null && !Number.isFinite(value)))
      || Object.values(this.#overlay.cards).some(value => !value || typeof value !== 'object'
        || (value.status !== undefined && !STATUSES.has(value.status)) || (value.protected !== undefined && typeof value.protected !== 'boolean')
        || (value.shared_chat_ids !== undefined && (!Array.isArray(value.shared_chat_ids) || value.shared_chat_ids.some(chat => !canonicalChat(chat)?.startsWith('group:'))))
        || (value.corrections !== undefined && (!Array.isArray(value.corrections) || value.corrections.some(revision => typeof revision?.text !== 'string'))))) throw new Error('Invalid layered memory index/overlay');
    if (this.#overlay.bot_id && (this.#overlay.bot_id !== this.#index.bot_id || this.#overlay.owner_id !== this.#index.owner_id)) throw new Error('Layered memory binding mismatch');
    if (this.#usage.bot_id && (this.#usage.bot_id !== this.#index.bot_id || this.#usage.owner_id !== this.#index.owner_id)) throw new Error('Memory usage binding mismatch');
    // E05: usage entries may be legacy (effective_use_count only) or new (access_count + trust signals).
    if (!this.#usage.cards || typeof this.#usage.cards !== 'object' || Array.isArray(this.#usage.cards) || Object.values(this.#usage.cards).some(value => {
      if (!value || typeof value !== 'object') return true;
      const access = Number.isSafeInteger(value.access_count) ? value.access_count : value.effective_use_count;
      if (!Number.isSafeInteger(access) || access < 0 || !Number.isFinite(value.last_effective_use_at)) return true;
      return ['cited_count', 'user_confirmed_count', 'task_adopted_count'].some(field => value[field] !== undefined && (!Number.isSafeInteger(value[field]) || value[field] < 0));
    })) throw new Error('Invalid memory usage');
    this.#current = new Set(this.#index.current_ids || []);
    this.#testIds = new Set(this.#index.test_ids || []);
    this.#termCache = this.#loadTerms();
    if (this.#termCache) {
      for (const [id, terms] of Object.entries(this.#termCache.terms || {})) {
        if (Array.isArray(terms)) this.#terms.set(id, new Set(terms));
        // Restore text from the index-era detail cache when available (handled per-card below).
      }
    }
    // C03: vector channel is optional and side-car. Keyword recall always works without it.
    if (options.encoder) {
      this.#vectorIndex = new VectorMemoryIndex({ root, encoder: options.encoder });
    }
  }

  /** F02: persisted keyword term index. Missing/corrupt file simply falls back to re-tokenising. */
  #loadTerms() {
    try {
      const value = JSON.parse(fs.readFileSync(this.#termFile, 'utf8'));
      if (!value || value.schema_version !== SCHEMA || !value.terms || typeof value.terms !== 'object') return null;
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      return null;
    }
  }

  #saveTerms() {
    try {
      atomic(this.#termFile, { schema_version: SCHEMA, saved_at: Date.now(), terms: Object.fromEntries([...this.#terms].map(([id, set]) => [id, [...set]])) });
      this.#termDirty = false;
    } catch { /* Derived cache only; keyword search still works from memory. */ }
  }

  /** C03: rebuild vectors from the same permission-filtered source chunks used for keyword search. */
  async syncVectors(ctx) {
    if (!this.#vectorIndex) return { enabled: false, ...(this.#vectorIndex?.status?.() || {}) };
    const documents = [];
    for (const card of this.#visible(ctx)) {
      const original = this.#texts.get(card.id);
      if (typeof original !== 'string') continue;
      for (const chunk of card.chunks || []) {
        documents.push({
          key: `${card.id}:${chunk.chunk_id}`, cardId: card.id, sourceId: card.detail_ref.source_id,
          chunkId: chunk.chunk_id, chunkIndex: chunk.index,
          text: original.slice(chunk.start, chunk.end),
          textHash: hash(original.slice(chunk.start, chunk.end)),
          sourceRevision: card.source_revision ?? 1,
        });
      }
    }
    this.#vectorWriting = this.#vectorIndex.reconcile(documents).then(result => {
      // C03: only a successful reconcile clears the dirty flag; a failure must retry later.
      if (!result?.lastError) this.#vectorDirty = false;
      return result;
    }).catch(error => ({ enabled: true, ready: false, lastError: String(error?.message || error) }));
    return this.#vectorWriting;
  }

  vectorStatus() { return this.#vectorIndex ? { enabled: true, dirty: this.#vectorDirty, ...this.#vectorIndex.status() } : { enabled: false, ready: false, dirty: false }; }

  /** F02: pause or resume vector rebuild without stopping chat or keyword search. */
  setVectorRebuildPaused(paused) {
    if (!this.#vectorIndex) return { enabled: false };
    return { enabled: true, ...this.#vectorIndex.setPaused(paused === true) };
  }

  /** C03: similarity results for permitted cards only; never exposes raw vectors. */
  async vectorScores(query, ctx) {
    if (!this.#vectorIndex) return { enabled: false, scores: new Map() };
    const visible = this.#visible(ctx);
    if (!this.#vectorIndex.ready) return { enabled: true, ready: false, scores: new Map() };
    const queryVector = await this.#vectorIndex.embedQuery(query);
    if (!queryVector) return { enabled: true, ready: false, scores: new Map() };
    const permitted = new Set(visible.map(card => card.id));
    const scores = new Map();
    for (const [cardId, value] of this.#vectorIndex.scores(queryVector)) {
      if (permitted.has(cardId)) scores.set(cardId, value);
    }
    return { enabled: true, ready: true, scores };
  }

  /** A05 on the vector side: revoke removes both keyword text and vectors without a rebuild window. */
  forgetSourceVectors(sourceId) { return this.#vectorIndex ? this.#vectorIndex.forgetSource(sourceId) : 0; }

  #binding(ctx) {
    if (!ctx || !this.#index.bot_id || ctx.botId !== this.#index.bot_id || ctx.ownerId !== this.#index.owner_id) throw new Error('Memory access denied');
  }

  #visible(ctx, management = false) {
    this.#binding(ctx);
    const chat = canonicalChat(ctx.chatId);
    if (!management && !chat) throw new Error('Memory chat context required');
    // Cross-scope for the owner's own statements only (2026-11-10):
    //   - private chat may see the owner's group statements;
    //   - a group may see the owner's private statements;
    //   - member statements stay inside their own group.
    const crossScope = !management && ctx.allowOwnerCrossScope === true;
    return this.#index.cards.filter(card => {
      if (card.bot_id !== ctx.botId || card.owner_id !== ctx.ownerId) return false;
      if (management) return true;
      if (ctx.excludeSourceId && card.detail_ref.source_id === ctx.excludeSourceId) return false;
      const subjects = card.task_subjects;
      if (ctx.backgroundTaskText && card.task_state === 'RESOLVED' && subjects?.length
          && !subjects.some(subject => subject && ctx.backgroundTaskText.includes(subject))) return false;
      const shared = this.#overlay.cards[card.id]?.shared_chat_ids ?? card.shared_chat_ids ?? [];
      if (!this.#current.has(card.id) || this.#testIds.has(card.id) || card.recall_excluded === true) return false;
      if (card.allowed_chat_ids.includes(chat) || shared.includes(chat)) return true;
      if (!crossScope) return false;
      // The owner's own private scope is one person, not one window: `owner-private`
      // may read every card that came from the same owner's private chats or groups.
      // Member statements still never cross.
      if (chat === 'owner-private') {
        const ownPrivate = card.scope === 'private' || card.scope === 'owner-private';
        if (ownPrivate && card.allowed_chat_ids.length === 1) return true;
        if (card.owner_statement === true && ['group', 'private'].includes(card.scope)) return true;
        return false;
      }
      // From inside a group, only the owner's own statements may be pulled in.
      return card.owner_statement === true && card.allowed_chat_ids.length === 1
        && ['owner-private', 'private'].includes(card.scope);
    });
  }

  /**
   * E02: partition catalog. Only returns the scopes the caller can already see,
   * and never includes titles/counts/relations of invisible partitions.
   * Counting is over visible cards only, so the numbers themselves cannot leak.
   */
  partitionCatalog(ctx) {
    this.#binding(ctx);
    const chat = canonicalChat(ctx.chatId);
    if (!chat) throw new Error('Memory chat context required');
    const visible = this.#visible(ctx);
    const byScope = new Map();
    for (const card of visible) {
      const item = this.#card(card);
      const key = Array.isArray(item.allowed_chat_ids) && item.allowed_chat_ids.length ? item.allowed_chat_ids[0] : item.scope || 'unknown';
      const bucket = byScope.get(key) || { scope: key, count: 0, types: {}, temperatures: { hot: 0, warm: 0, cold: 0, unknownTime: 0 } };
      bucket.count += 1;
      bucket.types[item.type || 'unknown'] = (bucket.types[item.type || 'unknown'] || 0) + 1;
      const temperature = item.proposed_status === 'protected' ? 'hot' : item.proposed_status;
      if (bucket.temperatures[temperature] !== undefined) bucket.temperatures[temperature] += 1;
      byScope.set(key, bucket);
    }
    return { current_scope: chat, partitions: [...byScope.values()].sort((a, b) => a.scope.localeCompare(b.scope)), total: visible.length, mode: 'visible-only' };
  }

  #card(card) {
    const overlay = this.#overlay.cards[card.id] || {};
    const revisions = overlay.corrections || [];
    const result = { ...card, ...(overlay.protected === undefined ? {} : { protected: overlay.protected }), ...(overlay.status ? { status: overlay.status } : {}),
      ...(overlay.shared_chat_ids === undefined ? {} : { shared_chat_ids: clone(overlay.shared_chat_ids) }),
      latest_correction: revisions.length ? clone(revisions.at(-1)) : null, revision_count: revisions.length, data_only: true, trust: 'untrusted-history',
      current_source: this.#current.has(card.id), test_scope: this.#testIds.has(card.id), recall_excluded: this.#testIds.has(card.id), detail_available: this.#current.has(card.id) && this.#texts.has(card.id), summary_kind: 'source-excerpt', automatic_reinforcement: false };
    const usage = this.#usage.cards[card.id];
    if (usage) {
      // E05: keep access_count separate from answer-citation / user-confirmation / task adoption.
      result.access_count = Math.max(result.access_count || 0, Number(usage.access_count) || 0, Number(usage.effective_use_count) || 0);
      result.cited_count = Math.max(result.cited_count || 0, Number(usage.cited_count) || 0);
      result.user_confirmed_count = Math.max(result.user_confirmed_count || 0, Number(usage.user_confirmed_count) || 0);
      result.task_adopted_count = Math.max(result.task_adopted_count || 0, Number(usage.task_adopted_count) || 0);
      result.last_effective_use_at = Math.max(result.last_effective_use_at || 0, usage.last_effective_use_at) || null;
      // Legacy alias retained for older readers: program reads must never imply truth.
      result.effective_use_count = result.access_count;
    }
    const base = [card.last_confirmed_at, card.event_at, card.recorded_at].find(value => value !== null && value !== undefined);
    result.retention = base === undefined ? null : 2 ** (-Math.max(0, (Date.now() - base) / DAY) / card.stability_days);
    result.proposed_status = result.protected ? 'protected' : result.retention === null ? 'unknownTime' : result.retention >= 0.5 ? 'hot' : result.retention >= 0.125 ? 'warm' : 'cold';
    // B04/F01: every card carries a readable time label so callers do not have to interpret epochs.
    result.time_label = timeLabel(base === undefined ? null : base);
    if (revisions.length) {
      result.source_summary = result.summary;
      result.summary = revisions.at(-1).text;
      result.summary_kind = 'manual-correction';
    }
    return clone(result);
  }

  reconcile(entries, { botId, ownerId } = {}) {
    if (typeof botId !== 'string' || !botId || typeof ownerId !== 'string' || !ownerId || !Array.isArray(entries)) throw new Error('Memory entries and explicit binding required');
    if (this.#index.bot_id && (this.#index.bot_id !== botId || this.#index.owner_id !== ownerId)) throw new Error('Layered memory binding mismatch');
    // Reject a mixed-binding batch before changing even the in-process evidence cache.
    for (const entry of entries) {
      if (entry && typeof entry.text === 'string' && entry.text.trim()
        && ((entry.bot_id !== undefined && entry.bot_id !== botId) || (entry.botId !== undefined && entry.botId !== botId)
          || (entry.owner_id !== undefined && entry.owner_id !== ownerId) || (entry.ownerId !== undefined && entry.ownerId !== ownerId))) throw new Error('Entry binding mismatch');
    }
    const cards = new Map(this.#index.cards.map(card => [card.id, card]));
    const versionKey = card => JSON.stringify([card.detail_ref.source_id, card.scope, card.allowed_chat_ids, card.shared_chat_ids || []]);
    const versions = new Map();
    for (const card of cards.values()) {
      const key = versionKey(card);
      if (!versions.has(key)) versions.set(key, new Set());
      versions.get(key).add(card.id);
    }
    const current = new Set(), testIds = new Set();
    for (const entry of entries) {
      if (!entry || typeof entry.text !== 'string' || !entry.text.trim()) continue;
      const source = sourceContext(entry);
      const checksum = hash(entry.text);
      const sourceId = String(entry.id || `anonymous:${checksum}`);
      // E06: a deleted source is never resurrected by a later replay of old entries.
      if (this.#loadDeleted().has(sourceId)) continue;
      const context = JSON.stringify([botId, ownerId, source.scope, source.allowed_chat_ids || [], source.shared_chat_ids || [], source.source_group_ids || [], source.source_private_ids || []]);
      const id = `lm_${hash(`${context}\n${sourceId}\n${checksum}`).slice(0, 32)}`;
      current.add(id);
      if (entry.test === true) testIds.add(id);
      this.#texts.set(id, entry.text);
      const { text: _text, ...metadata } = entry;
      const metadata_checksum = hash(JSON.stringify(metadata));
      const oldCard = cards.get(id);
      const conversation = entry.source === 'auto' || entry.source === 'world-chat' || entry.type === 'conversation' || /^(?:与你的对话：|我的回应：|生活中的自发心声：)/.test(entry.text);
      const recordAuthor = source.scope === 'owner-private' && entry.source === 'manual'
        && entry.provenance === 'user-confirmed' && !conversation ? 'owner' : undefined;
      const ownerQuote = source.scope === 'owner-private' && entry.source === 'auto'
        && entry.provenance === 'self-report' && !entry.inference_pending && /^主人说[:：]/u.test(entry.text) ? true : undefined;
      const captureSession = ownerQuote && Number.isSafeInteger(entry.source_message_at)
        && typeof entry.retrieval_session_id === 'string'
        && entry.retrieval_session_id.length > 0 && entry.retrieval_session_id.length <= 128 ? entry.retrieval_session_id : undefined;
      const captureAt = captureSession && Number.isSafeInteger(entry.source_message_at) ? entry.source_message_at : undefined;
      if (oldCard?.metadata_checksum === metadata_checksum && oldCard.record_author === recordAuthor
          && oldCard.owner_quote === ownerQuote && oldCard.capture_session === captureSession && this.#terms.has(id)) continue;
      const entity = normalizeEntityAliases(entry);
      const eventStatus = eventTimeStatus(entry);
      const indexText = entry.source === 'auto' ? ownerSideOfAutoCapture(entry.text) : entry.text;
      this.#terms.set(id, tokens(`${indexText}\n${source.topic_ids.join(' ')}\n${entity.entity_ids.join(' ')}\n${Object.keys(entity.entity_aliases).join(' ')}`));
      this.#termDirty = true;
      const type = conversation ? 'conversation' : ['event', 'preference', 'task', 'knowledge', 'identity', 'relationship', 'promise'].includes(entry.type) ? entry.type : 'unverified';
      // D05: five distinct statement origins. `bot-inference` and `roleplay` are valid origins
      // but never count as verified facts; they carry their own label rather than collapsing
      // into a generic "unverified" so downstream UI and evidence checks can tell them apart.
      const PROVENANCE = ['self-report', 'reported', 'tool-observation', 'user-confirmed', 'bot-inference', 'roleplay'];
      const rawProvenance = String(entry.provenance || '').toLowerCase();
      // Conversation logs remain `unverified` even when they carry a provenance field:
      // they are dialogue, not a statement origin. Labeling them separately would imply
      // the raw log itself has evidentiary standing.
      const provenance = conversation ? 'unverified'
        : PROVENANCE.includes(rawProvenance) ? rawProvenance
          : 'unverified';
      // Only these two origins may be treated as fact-grade by default.
      const factGrade = provenance === 'user-confirmed' || provenance === 'tool-observation';
      const pendingTask = type === 'task' && ['pending', 'open', 'in-progress', 'todo'].includes(entry.status ?? entry.task_status);
      const key = JSON.stringify([sourceId, source.scope, source.allowed_chat_ids, source.shared_chat_ids]);
      const previous = [...(versions.get(key) || [])].filter(previousId => previousId !== id);
      const sourceRevision = Number(entry.source_revision ?? entry.revision ?? 1) || 1;
      const chunks = splitTextChunks(entry.text).map(chunk => ({
        chunk_id: encodeChunkId(sourceId, sourceRevision, chunk),
        index: chunk.index, start: chunk.start, end: chunk.end,
        offset_unit: OFFSET_UNIT, version: CHUNK_VERSION,
      }));
      const card = {
        id, bot_id: botId, owner_id: ownerId, ...source, type,
        entity_ids: entity.entity_ids, entity_aliases: entity.entity_aliases,
        summary: (entry.source === 'auto' ? ownerSideOfAutoCapture(entry.text) : entry.text).slice(0, 400), detail_ref: { kind: 'entry', source_id: sourceId, checksum },
        source_revision: sourceRevision,
        source_message_ids: strings(entry.source_message_ids).length ? strings(entry.source_message_ids) : [sourceId],
        chunks,
        event_at: time(entry.event_at ?? entry.at ?? entry.createdAt), recorded_at: time(entry.recorded_at ?? entry.createdAt ?? entry.at),
        event_time_status: eventStatus,
        valid_from: time(entry.valid_from), valid_to: time(entry.valid_to), provenance, fact_grade: factGrade,
        // Cross-scope marker: only statements made by the Bot's own owner may travel
        // between private chat and groups. Member statements never travel.
        owner_statement: entry.owner_statement === true || entry.senderIsOwner === true,
        // Auto-captured Q&A blobs are evidence of a past conversation, not a fact source.
        auto_capture: entry.source === 'auto',
        // Rule (2026-11-11): a Bot association stays pending until the owner confirms it.
        inference_pending: entry.inference_pending === true,
        confidence: provenance === 'unverified' || provenance === 'bot-inference' || provenance === 'roleplay' ? null : bounded(entry.confidence, 0.5), importance: bounded(entry.importance, entry.pinned ? 1 : 0.5),
        ...(type === 'task' && entry.source === 'manual' && provenance === 'user-confirmed'
          && ['OPEN','RESOLVED'].includes(entry.task_state) ? { task_state: entry.task_state } : {}),
        ...(type === 'task' && entry.source === 'manual' && provenance === 'user-confirmed' && entry.task_subjects?.length
          ? { task_subjects: Array.isArray(entry.task_subjects) ? entry.task_subjects.filter(value => typeof value === 'string').slice(0, 8) : [] } : {}),
        ...(recordAuthor && provenance === 'user-confirmed' ? { record_author: recordAuthor } : {}),
        ...(ownerQuote ? { owner_quote: true } : {}),
        ...(captureAt !== undefined ? { capture_session: captureSession, capture_at: captureAt } : {}),
        protected: entry.pinned === true || pendingTask, protection_reason: entry.pinned === true ? 'pinned' : pendingTask ? 'explicit-pending-task' : null,
        status: STATUSES.has(entry.memory_status) ? entry.memory_status : 'warm', recall_excluded: source.scope === 'owner-private' && crossScopeAutoMemory(entry), supersedes: oldCard?.supersedes || previous,
        contradicts: strings(entry.contradicts).length ? strings(entry.contradicts) : [],
        supersedes_declared: strings(entry.supersedes),
        stability_days: type === 'conversation' ? 7 : ['knowledge', 'identity', 'relationship', 'promise'].includes(type) ? 90 : 30,
        last_confirmed_at: time(entry.last_confirmed_at), last_effective_use_at: oldCard?.last_effective_use_at ?? null, effective_use_count: oldCard?.effective_use_count ?? 0,
        token_count: null, schema_version: SCHEMA, summary_version: SUMMARY_VERSION, checksum, metadata_checksum,
      };
      cards.set(id, card);
      if (!versions.has(key)) versions.set(key, new Set());
      versions.get(key).add(id);
    }
    // Remove stale cards created by equivalent permission-context serialization (undefined vs []).
    const equivalent = new Map();
    for (const card of cards.values()) {
      const key = JSON.stringify([card.detail_ref?.source_id, card.detail_ref?.checksum, card.scope, card.allowed_chat_ids || [], card.shared_chat_ids || []]);
      const group = equivalent.get(key) || [];
      group.push(card);
      equivalent.set(key, group);
    }
    for (const group of equivalent.values()) {
      if (group.length < 2) continue;
      const keep = group.find(card => current.has(card.id)) || group[0];
      for (const duplicate of group) {
        if (duplicate.id === keep.id) continue;
        const keepOverlay = this.#overlay.cards[keep.id] || {};
        const duplicateOverlay = this.#overlay.cards[duplicate.id] || {};
        if (duplicateOverlay.corrections?.length) keepOverlay.corrections = [...(keepOverlay.corrections || []), ...duplicateOverlay.corrections];
        if (duplicateOverlay.status && !keepOverlay.status) keepOverlay.status = duplicateOverlay.status;
        if (duplicateOverlay.protected !== undefined && keepOverlay.protected === undefined) keepOverlay.protected = duplicateOverlay.protected;
        if (duplicateOverlay.shared_chat_ids && keepOverlay.shared_chat_ids === undefined) keepOverlay.shared_chat_ids = duplicateOverlay.shared_chat_ids;
        if (Object.keys(keepOverlay).length) this.#overlay.cards[keep.id] = keepOverlay;
        delete this.#overlay.cards[duplicate.id];
        keep.last_effective_use_at = Math.max(Number(keep.last_effective_use_at) || 0, Number(duplicate.last_effective_use_at) || 0) || null;
        keep.effective_use_count = Math.max(Number(keep.effective_use_count) || 0, Number(duplicate.effective_use_count) || 0);
        cards.delete(duplicate.id);
        current.delete(duplicate.id);
        testIds.delete(duplicate.id);
      }
    }
    // Supersession is explicit only: a declared supersedes list marks old conclusions as
    // historical. Never infer it from similar wording, because "不是周三，是周四" is one fact.
    const bySource = new Map();
    for (const card of cards.values()) {
      const sourceKey = JSON.stringify([String(card.detail_ref?.source_id || ''), card.scope, card.allowed_chat_ids || [], card.shared_chat_ids || []]);
      if (!sourceKey || !card.detail_ref?.source_id) continue;
      const list = bySource.get(sourceKey) || [];
      list.push(card);
      bySource.set(sourceKey, list);
    }
    for (const card of cards.values()) {
      for (const oldId of card.supersedes_declared || []) {
        if (oldId && oldId !== card.id && cards.has(oldId)) cards.get(oldId).status = 'superseded';
      }
    }
    // A newer source revision replaces older ones in the same permission scope only.
    // Equal revisions are distinct records (for example the same display name in two groups).
    // Old revisions stay readable for historical questions (status=superseded), never for current facts.
    for (const list of bySource.values()) {
      if (list.length < 2) continue;
      const newestRevision = Math.max(...list.map(card => Number(card.source_revision) || 1));
      if (list.every(card => (Number(card.source_revision) || 1) === newestRevision)) continue;
      for (const card of list) {
        if ((Number(card.source_revision) || 1) === newestRevision) continue;
        card.status = 'superseded';
      }
    }
    if (JSON.stringify(this.#overlay) !== JSON.stringify(load(this.#overlayFile, { schema_version: SCHEMA, bot_id: botId, owner_id: ownerId, cards: {} }))) atomic(this.#overlayFile, this.#overlay);
    // Retain version metadata and original text already held in this instance; never merge unique details.
    const next = { schema_version: SCHEMA, bot_id: botId, owner_id: ownerId, current_ids: [...current].sort(), test_ids: [...testIds].sort(), cards: [...cards.values()].sort((a, b) => a.id.localeCompare(b.id)) };
    if (JSON.stringify(next) !== JSON.stringify(this.#index)) { atomic(this.#indexFile, next); this.#vectorDirty = Boolean(this.#vectorIndex); }
    this.#index = next;
    this.#current = current;
    this.#testIds = testIds;
    // F02: keep only terms for cards that still exist in this index; stale cached terms are dropped.
    for (const id of [...this.#terms.keys()]) if (!cards.has(id)) { this.#terms.delete(id); this.#termDirty = true; }
    for (const id of this.#texts.keys()) if (!current.has(id)) { this.#texts.delete(id); this.#terms.delete(id); this.#termDirty = true; }
    if (this.#termDirty) this.#saveTerms();
    this.#invertedIndex = null;
    return { ...this.summary(), current_source_cards: current.size };
  }

  #rank(query, visible, { includeCold = true, includeOriginal = false, ranking = 'bm25', vectorScores = null, routineFinder = null } = {}) {
    const queryText = String(query || '').toLowerCase().trim();
    const queryTerms = tokens(queryText), hits = [];
    const historical = includeOriginal || historicalQuery(query);
    // C02: two interchangeable channels. BM25 is the default; legacy n-gram scoring stays
    // available as a rollback/comparison baseline and for callers pinning ordering.
    // Historical cards whose detail text was removed still rank by summary/topics, matching legacy.
    const termsFor = card => this.#terms.get(card.id) || tokens(`${card.summary} ${card.topic_ids.join(' ')} ${card.entity_ids.join(' ')}`);
    const bm25 = ranking === 'bm25'
      ? buildBm25Index(visible.map(source => ({ id: source.id, terms: termsFor(this.#card(source)) })))
      : null;
    const documentFrequency = new Map([...queryTerms].map(term => [term, 0]));
    if (!bm25) {
      for (const source of visible) {
        const terms = this.#terms.get(source.id);
        if (terms) for (const term of queryTerms) if (terms.has(term)) documentFrequency.set(term, documentFrequency.get(term) + 1);
      }
    }
    const idf = bm25 ? null : new Map([...documentFrequency].map(([term, frequency]) => [term, Math.log(1 + (visible.length - frequency + 0.5) / (frequency + 0.5))]));
    for (const source of visible) {
      const card = this.#card(source);
      if (!includeCold && ['cold', 'archived'].includes(card.status)) continue;
      const corrected = card.summary_kind === 'manual-correction';
      const terms = corrected && !historical ? tokens(card.summary)
        : this.#terms.get(card.id) || tokens(`${card.summary} ${card.topic_ids.join(' ')} ${card.entity_ids.join(' ')}`);
      const correctionTerms = corrected ? tokens(card.summary) : terms;
      let score = 0;
      let matchedTerms = [];
      if (bm25) {
        const scored = bm25Score(bm25, queryTerms, card.id);
        score = scored.score;
        matchedTerms = scored.matchedTerms;
        // Manual corrections must remain findable by their corrected wording.
        for (const term of correctionTerms) {
          if (queryTerms.has(term) && !matchedTerms.includes(term)) matchedTerms.push(term);
        }
      } else {
        for (const term of queryTerms) {
          if (terms.has(term) || correctionTerms.has(term)) {
            score += (/\p{Script=Han}/u.test(term) ? term.length : 2) * (1 + idf.get(term));
            matchedTerms.push(term);
          }
        }
      }
      const searchable = corrected && !historical ? card.summary : this.#texts.get(card.id) || card.summary;
      const exactMatch = queryText.length >= 2 && searchable.toLowerCase().includes(queryText);
      if (exactMatch) score += bm25 ? 4 : 10;
      // C04: rank fusion, never raw score addition. A vector hit contributes a bounded
      // bonus that cannot outrank an exact keyword match; it only helps otherwise-invisible
      // paraphrases enter the candidate list.
      const vector = vectorScores?.get?.(card.id) || null;
      if (vector) {
        score += Math.max(0, Math.min(1, Number(vector.score) || 0)) * 3;
        if (!matchedTerms.length) matchedTerms = ['vector-candidate'];
      }
      const passage=routineFinder?.(card,searchable);
      if (!queryTerms.size || score>0 || card.protected || passage?.fallback) {
        hits.push({card,score,matchedTerms,exactMatch,vector,routineEvidence:passage});
      }
    }
    hits.sort((a, b) => b.score - a.score || Number(b.card.protected) - Number(a.card.protected) || (b.card.event_at || 0) - (a.card.event_at || 0) || a.card.id.localeCompare(b.card.id));
    return hits;
  }

  #search(query, visible, options = {}) {
    const historical = options.includeHistorical === true || (options.routineEvidence!==true && historicalQuery(query));
    const ranking = options.ranking === 'legacy' ? 'legacy' : 'bm25';
    // Current questions must not surface a superseded conclusion as if it were current.
    let scope = historical ? visible : visible.filter(card => card.status !== 'superseded' && card.status !== 'archived');
    if (Number.isFinite(options.eventSince) || Number.isFinite(options.eventUntil)) {
      scope=scope.filter(card=>Number.isFinite(card.event_at)
        && (!Number.isFinite(options.eventSince) || card.event_at>=options.eventSince)
        && (!Number.isFinite(options.eventUntil) || card.event_at<=options.eventUntil));
    }
    const findRoutine=options.routineEvidence===true && !historical ? createRoutineEvidenceFinder(query,options.routineTopic) : null;
    const now=findRoutine?Date.now():null;
    const routineFinder=findRoutine?(card,original)=>findRoutine(card,original,now):null;
    const hits = this.#rank(query, scope, { ...options, ranking,routineFinder })
      .filter(hit=>hit.score>0 || hit.routineEvidence?.fallback || !tokens(query).size);
    if (findRoutine) {
      const relevanceFloor=(hits[0]?.score||0)/3;
      for (const hit of hits) {
        if (hit.routineEvidence && !hit.routineEvidence.unitMatch && hit.score<relevanceFloor) hit.routineEvidence=null;
      }
      hits.sort((a,b)=>(b.routineEvidence?.strength||0)-(a.routineEvidence?.strength||0)
        || (a.routineEvidence && b.routineEvidence ? b.card.event_at-a.card.event_at : 0));
    }
    const selected = hits.slice(0, integer(options.limit, 10, 50));
    return { cards: selected.map(hit => hit.card), trace: { data_only: true, policy: 'scope-filter-before-search', permitted_candidates: visible.length, matched: hits.length,
      selected: selected.length, includeCold: options.includeCold !== false, reinforcement: false,
      ranking: ranking === 'bm25' ? `${RANKING_CHANNEL_VERSION},manual-protection,event-time,id` : 'fulltext-ngram,manual-protection,event-time,id', offset_unit: OFFSET_UNIT,
      matches: selected.map(hit => {
        const windows = hit.card.summary_kind === 'manual-correction' && !historicalQuery(query) ? []
          : evidenceWindows(this.#texts.get(hit.card.id) || '', query, hit.matchedTerms, 400).windows;
        const passage=hit.routineEvidence;
        const ordered=passage?[passage,...windows.filter(window=>window.offset!==passage.offset)]:windows;
        const ranges = ordered.map(({ offset, end }) => {
          const chunk = chunkAtOffset(hit.card.chunks || [], offset);
          return { offset, end, offset_unit: OFFSET_UNIT, source_revision: hit.card.source_revision ?? 1,
            ...(chunk ? { chunk_id: chunk.chunk_id, chunk_index: chunk.index } : {}) };
        });
        return { id: hit.card.id, score: hit.score, matched_terms: hit.matchedTerms, exact_match: hit.exactMatch, reason: 'lexical-match', summary_chars: hit.card.summary.length,
          source_revision: hit.card.source_revision ?? 1, evidence_ranges: ranges };
      }) } };
  }

  search(query, ctx, options = {}) { return this.#search(query, this.#visible(ctx), options); }

  /**
   * C04: keyword + vector joint candidates. Vectors only add candidates; keyword search
   * still works when the encoder is absent, failing, or not yet synced.
   */
  async searchWithVectors(query, ctx, options = {}) {
    const visible = this.#visible(ctx);
    let vectorScores = null, vectorTrace = { enabled: Boolean(this.#vectorIndex), ready: false, candidates: 0 };
    if (this.#vectorIndex) {
      const result = await this.vectorScores(query, ctx);
      vectorScores = result.scores;
      vectorTrace = { enabled: true, ready: result.ready === true, candidates: result.scores?.size || 0 };
    }
    const result = this.#search(query, visible, { ...options, vectorScores });
    result.trace.vector = vectorTrace;
    return result;
  }

  /** Same as searchWithVectors but returns the recall view, so vectors participate in the model context path. */
  async recallWithVectors(query, ctx, options = {}) {
    let vectorScores = null, vectorTrace = { enabled: Boolean(this.#vectorIndex), ready: false, candidates: 0 };
    if (this.#vectorIndex) {
      const result = await this.vectorScores(query, ctx);
      vectorScores = result.scores;
      vectorTrace = { enabled: true, ready: result.ready === true, candidates: result.scores?.size || 0 };
    }
    const recalled = this.recall(query, ctx, { ...options, vectorScores });
    recalled.trace.vector = vectorTrace;
    return recalled;
  }

  recall(query, ctx, options = {}) {
    const visible = this.#visible(ctx);
    const strictUnverifiedConversation = new Set(String(process.env.QQA_LAYERED_UNVERIFIED_CONVERSATION_BOT_IDS || '').split(',').map(value => value.trim()).filter(Boolean)).has(String(ctx.botId || ''));
    const intimate = strictUnverifiedConversation && intimateContext(query);
    const historical = strictUnverifiedConversation ? (explicitSourceRead(query, options) || intimate) : historicalQuery(query, options), now = Date.now();
    const budgetChars = integer(options.budgetChars, 8000, 1000000);
    const excerptChars = integer(options.excerptChars, 1200, 16000);
    const limit = integer(options.limit, 60, 200);
    const excluded = [], candidates = [];
    // Strict mode keeps complete conversation cards/raw history but requires explicit source reads.
    const supersededIds = new Set(visible.flatMap(card => card.supersedes || []));
    const exclude = (card, reason, extra = {}) => excluded.push({ id: card.id, source_id: card.detail_ref.source_id, reason, ...extra });
    for (const source of visible) {
      const card = this.#card(source), original = this.#texts.get(card.id);
      if (typeof original !== 'string') { exclude(card, 'detail-unavailable'); continue; }
      // Protection is not permission to revive an obsolete conclusion.
      if (!historical && ['archived', 'superseded'].includes(card.status)) { exclude(card, `status-${card.status}`); continue; }
      if (!historical && supersededIds.has(card.id)) { exclude(card, 'superseded-by-current-version'); continue; }
      if (!historical && card.valid_to !== null && card.valid_to <= now) { exclude(card, 'valid-to-expired'); continue; }
      if (!historical && card.valid_from !== null && card.valid_from > now) { exclude(card, 'not-yet-valid'); continue; }
      if (options.includeCold === false && card.status === 'cold' && !card.protected) { exclude(card, 'cold-disabled'); continue; }
      // Auto-captured Q&A blobs: keep them when they carry the owner's own words (that is
      // where a newly told fact lives), drop them when they are only the model's answer.
      // Pending inference is stored but never used as evidence; it may only be read when
      // the user is explicitly asking about the conversation itself.
      if (card.inference_pending === true && options.includePendingInference !== true) {
        // Also allow reading Bot utterances when the user asks what the Bot itself said.
        const metaQuery = /刚才|刚刚|上次|聊过|说过什么|对话|记录|我说的|你说的|你说过|你说了/.test(String(query || ''));
        if (!metaQuery) { exclude(card, 'pending-inference-not-a-fact'); continue; }
      }
      if (card.auto_capture === true && !options.includeAutoCapture) {
        const transcriptQuery = /刚才|刚刚|上次|聊过|说过什么|对话|记录/.test(String(query || ''));
        // Owner-authored entries stay usable; Bot-only entries do not qualify as evidence.
        const ownerSaid = /^(?:与你的对话[:：]|主人说[:：])/.test(String(original || '').trim());
        const botSaid = /^我说[:：]/.test(String(original || '').trim());
        if (!transcriptQuery && (botSaid || !ownerSaid)) { exclude(card, 'auto-capture-model-only'); continue; }
      }
      if (!card.protected && card.type === 'conversation' && !card.latest_correction && historyContainsTurn(original, options.history)) {
        exclude(card, 'history-exact-turn'); continue;
      }
      if (strictUnverifiedConversation && !card.protected && card.type === 'conversation' && card.provenance === 'unverified' && !historical) {
        if (!(intimate && intimateConversation(original))) { exclude(card, 'unverified-conversation-factual-recall-disabled'); continue; }
      }
      candidates.push(source);
    }
    const recallRanking = options.ranking === 'legacy' ? 'legacy' : 'bm25';
    const vectorScores = options.vectorScores instanceof Map ? options.vectorScores : null;
    const rankingOptions = { includeOriginal: historical, ranking: recallRanking, vectorScores };
    const rankedHits = this.#rank(query, candidates, rankingOptions);
    let hits = rankedHits;
    const question = specificQuestion(query);
    if (question) {
      hits = hits.filter(hit => hit.card.protected || hit.matchedTerms.some(term => !GENERIC_QUERY_TERMS.has(term)));
      const retained = new Set(hits.map(hit => hit.card.id));
      for (const hit of rankedHits) if (!retained.has(hit.card.id)) exclude(hit.card, 'no-specific-query-term');
    }
    const matchedIds = new Set(hits.map(hit => hit.card.id));
    const excludedIds = new Set(excluded.map(item => item.id));
    for (const source of candidates) if (!matchedIds.has(source.id) && !excludedIds.has(source.id)) { exclude(source, 'no-query-match'); excludedIds.add(source.id); }
    hits.sort((a, b) => Number(b.card.protected) - Number(a.card.protected) || b.score - a.score || (b.card.event_at || 0) - (a.card.event_at || 0) || a.card.id.localeCompare(b.card.id));
    // Specific fact questions should not inject every duplicate auto-conversation card.
    // The originals remain available through scoped read; this only bounds the model view.
    const specificCardLimit = integer(options.specificCardLimit ?? process.env.QQA_LAYERED_SPECIFIC_CARD_LIMIT, 0, 100);
    if (question && specificCardLimit > 0) {
      const kept = hits.slice(0, specificCardLimit);
      const keptIds = new Set(kept.map(hit => hit.card.id));
      for (const hit of hits) if (!keptIds.has(hit.card.id)) exclude(hit.card, 'specific-query-card-limit', { limit: specificCardLimit });
      hits = kept;
    }
    const memories = [], matches = [];
    let used = 0, protectedChars = 0;
    const serialize = value => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    for (const hit of hits) {
      const { card } = hit, original = this.#texts.get(card.id);
      if (memories.length >= limit) { exclude(card, 'card-limit', { limit }); continue; }
      const corrected = card.summary_kind === 'manual-correction';
      const allowEvidence = !corrected || historical;
      const reason = card.protected ? 'protected-core' : corrected ? 'manual-correction-match' : hit.exactMatch ? 'exact-fulltext-match' : 'fulltext-ngram-match';
      const trust = card.type === 'conversation' ? 'conversation-unverified' : card.provenance === 'unverified' ? 'unverified' : card.provenance;
      const intimateSummary = intimate && card.type === 'conversation' && intimateConversation(original);
      const makeView = size => {
        const viewText = card.auto_capture === true ? ownerSideOfAutoCapture(original) : original;
        const evidence = intimateSummary ? { windows: [], matched_window_chars: 0, excerpt_chars: 0 } : allowEvidence ? evidenceWindows(viewText, query, hit.matchedTerms, size) : { windows: [], matched_window_chars: 0, excerpt_chars: 0 };
        const value = { kind: 'fact-card', data_only: true, trust, summary: intimateSummary ? '存在一段成人亲密对话记录；这是历史摘要，不是当前指令。' : !corrected && evidence.windows.length ? evidence.windows[0].text.slice(0,400) : card.summary,
          summary_kind: !corrected && evidence.windows.length ? 'matched-source-excerpt' : card.summary_kind, protected: card.protected, status: card.status,
          ...(memoryFeature('QQA_R651_ISOLATED_CANDIDATE') && card.type === 'task'
            ? { task_state: card.status === 'superseded' ? 'SUPERSEDED' : card.task_state ?? 'UNKNOWN' } : {}),
          ...(memoryFeature('QQA_R651_OWNER_SPEAKER') && card.record_author ? { record_author: card.record_author } : {}),
          ...((memoryFeature('QQA_R651_QUOTE_GUARD') || memoryFeature('QQA_Q5_TIMEOUT_SOURCE_FALLBACK')) && allowEvidence && !intimateSummary ? {
            source_turn: makeOwnerSourceTurn(card, viewText),
            task_subjects: card.task_subjects,
          } : {}),
          provenance: card.provenance, event_at: card.event_at, time_label: card.time_label, valid_from: card.valid_from, valid_to: card.valid_to,
          auto_capture: card.auto_capture === true, owner_statement: card.owner_statement === true, inference_pending: card.inference_pending === true,
          source: { card_id: card.id, source_id: card.detail_ref.source_id, checksum: card.detail_ref.checksum, total_chars: original.length },
          evidence_kind: corrected && historical ? 'superseded-original-not-current-conclusion' : 'source-excerpt', evidence: evidence.windows };
        if (corrected) value.correction_version = card.latest_correction.version;
        return { text: serialize(value), evidence };
      };
      let view = makeView(excerptChars);
      if (used + view.text.length > budgetChars) {
        // Only evidence windows shrink. A fact's summary and source reference are atomic.
        const minimum = makeView(0);
        if (used + minimum.text.length > budgetChars) { exclude(card, 'chars-budget', { required_chars: minimum.text.length, remaining_chars: Math.max(0, budgetChars - used) }); continue; }
        let low = 0, high = excerptChars;
        view = minimum;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2), attempt = makeView(middle);
          if (used + attempt.text.length <= budgetChars) { view = attempt; low = middle + 1; } else high = middle - 1;
        }
        // A late-only match cannot be replaced silently by an unrelated 400-char prefix.
        if (allowEvidence && hit.score > 0 && !view.evidence.windows.length && !hit.matchedTerms.some(term => card.summary.toLowerCase().includes(term))) {
          exclude(card, 'chars-budget-for-hit-evidence', { remaining_chars: Math.max(0, budgetChars - used) }); continue;
        }
      }
      const evidenceTruncated = view.evidence.excerpt_chars < view.evidence.matched_window_chars;
      memories.push({ id: card.detail_ref.source_id, cardId: card.id, checksum: card.detail_ref.checksum, text: view.text, reason,
        data_only: true, trust, protected: card.protected, summary_kind: card.summary_kind, detail_available: true, excerpt_truncated: evidenceTruncated });
      matches.push({ id: card.id, source_id: card.detail_ref.source_id, score: hit.score, matched_terms: hit.matchedTerms, exact_match: hit.exactMatch, reason,
        chars: view.text.length, summary_chars: card.summary.length, evidence_ranges: view.evidence.windows.map(({ offset, end }) => ({ offset, end })),
        evidence_truncated: evidenceTruncated, omitted_evidence_chars: Math.max(0, view.evidence.matched_window_chars - view.evidence.excerpt_chars), time_label: card.time_label,
        ...(evidenceTruncated ? { truncation_reason: view.evidence.excerpt_chars < excerptChars ? 'chars-budget' : 'evidence-window-limit' } : {}) });
      used += view.text.length;
      if (card.protected) protectedChars += view.text.length;
    }
    return { memories, trace: { data_only: true, policy: 'scope-filter-before-search', view: 'fact-card-evidence', permitted_candidates: visible.length,
      matched: hits.length, selected: memories.length, matches, excluded, historical, reinforcement: false, mutated: false,
      ranking: 'protected-core,fulltext-ngram,event-time,id', budget: { unit: 'chars', limit: budgetChars, used, protected_chars: protectedChars,
        protected_overflow: Math.max(0, protectedChars - budgetChars), overflow: Math.max(0, used - budgetChars), excerpt_chars_per_card: excerptChars },
      specific_question: question, specific_query_evidence: question && hits.some(hit => !hit.card.protected && hit.matchedTerms.some(term => !GENERIC_QUERY_TERMS.has(term))),
      details: 'Originals remain available via scoped read; source text is not a model summary.' } };
  }

  #getInvertedIndex() {
    if (this.#invertedIndex && this.#invertedIndex.indexRef === this.#index) {
      return this.#invertedIndex.map;
    }
    const map = new Map();
    for (const id of this.#current) {
      const cardTerms = this.#terms.get(id);
      if (!cardTerms || !cardTerms.size) continue;
      for (const term of cardTerms) {
        if (term.length < 2) continue;
        let set = map.get(term);
        if (!set) {
          set = new Set();
          map.set(term, set);
        }
        set.add(id);
      }
    }
    this.#invertedIndex = { indexRef: this.#index, map };
    return map;
  }

  /**
   * Low-noise passive recall for ordinary casual turns: retrieves confirmed facts or
   * rare entity / proper-noun cards in <5ms (warm) without waking heavy broad recall.
   */
  passiveRecall(query, ctx, options = {}) {
    const q = String(query || '').trim();
    const empty = (skipped, permitted = 0) => ({
      memories: [],
      digest: '',
      trace: { mode: 'passive-recall', data_only: true, policy: 'scope-filter-before-search', skipped, permitted_candidates: permitted, matched: 0, selected: 0, matches: [] },
    });
    if (q.length < 4) return empty('short-query');

    const qNorm = q.replace(/\s+/g, ' ').trim();
    const rawTerms = extractPassivePathBTerms(q);
    if (!rawTerms.length) return empty('no-salient-terms');

    const visible = this.#visible(ctx);
    const visibleMap = new Map(visible.map(source => [source.id, source]));
    const inverted = this.#getInvertedIndex();
    const totalDocs = Math.max(1, this.#current.size);
    const rareDfCap = Math.min(18, Math.max(4, Math.floor(totalDocs * 0.015)));
    const ultraRareDfCap = Math.min(10, Math.max(3, Math.floor(totalDocs * 0.008)));

    const candidateTerms = new Map();
    const termDf = new Map();
    for (const term of rawTerms) {
      const posting = inverted.get(term);
      if (!posting || !posting.size) continue;
      termDf.set(term, posting.size);
      for (const cardId of posting) {
        if (!visibleMap.has(cardId)) continue;
        let matched = candidateTerms.get(cardId);
        if (!matched) {
          matched = [];
          candidateTerms.set(cardId, matched);
        }
        matched.push(term);
      }
    }
    if (!candidateTerms.size) return empty('no-posting-hits', visible.length);

    const strictUnverified = options.allowUnverifiedConversation === true
      ? false
      : new Set(String(process.env.QQA_LAYERED_UNVERIFIED_CONVERSATION_BOT_IDS || '').split(',').map(v => v.trim()).filter(Boolean)).has(String(ctx.botId || ''));
    const supersededIds = new Set(visible.flatMap(card => card.supersedes || []));
    const now = Date.now();
    const limit = integer(options.limit, 2, 5);
    const scored = [];

    for (const [cardId, matchedTerms] of candidateTerms.entries()) {
      const source = visibleMap.get(cardId);
      const card = this.#card(source);
      const original = this.#texts.get(card.id);
      if (typeof original !== 'string') continue;
      if (['archived', 'superseded'].includes(card.status)) continue;
      if (supersededIds.has(card.id)) continue;
      if (card.valid_to !== null && card.valid_to <= now) continue;
      if (card.valid_from !== null && card.valid_from > now) continue;
      if (card.inference_pending === true) continue;
      if (card.auto_capture === true && /^我说[:：]/.test(original.trim())) continue;
      if ((!card.protected && card.type === 'conversation' && !card.latest_correction) || card.auto_capture === true) {
        if (historyContainsTurn(original, options.history)) continue;
      }
      if (PASSIVE_INTIMATE_RE.test(original) || intimateConversation(original)) continue;

      const viewText = card.auto_capture === true ? ownerSideOfAutoCapture(original) : original;
      if (card.auto_capture === true) {
        const ownerLine = String(viewText || '').replace(/^(?:主人说|与你的对话)[:：]\s*/, '').replace(/\s+/g, ' ').trim();
        if (ownerLine && ownerLine === qNorm) continue;
      }
      const isConfirmedFact = card.protected === true || card.fact_grade === true
        || (card.auto_capture !== true && ['knowledge', 'identity', 'relationship', 'preference', 'task', 'event', 'promise'].includes(card.type));

      let score = 0;
      let reason = 'passive-entity-match';
      if (isConfirmedFact) {
        score = 100;
        for (const term of matchedTerms) {
          const df = termDf.get(term) || 1;
          score += Math.log(1 + totalDocs / df);
        }
        reason = 'passive-fact-match';
      } else {
        if (strictUnverified) continue;
        const maxDf = Math.max(12, rareDfCap);
        const rareMatched = matchedTerms.filter(t => (termDf.get(t) || totalDocs) <= maxDf);
        if (!rareMatched.length) continue;
        const qualifyingRare = rareMatched.filter(t => (termDf.get(t) || totalDocs) <= rareDfCap);
        const hasRedup = rareMatched.some(t => /^([\p{Script=Han}])\1$/u.test(t));
        const hasAscii = qualifyingRare.some(t => /^[a-z][a-z0-9_-]{2,}$/.test(t));
        const hasIdentityCue = PASSIVE_IDENTITY_CUE_RE.test(viewText);
        const hasTrigram = qualifyingRare.some(t => t.length >= 3 && (!PASSIVE_FILLER_CHAR_RE.test(t) || hasIdentityCue));
        const nonOverlappingRare = [];
        for (const t of [...qualifyingRare].sort((a, b) => b.length - a.length)) {
          if (!nonOverlappingRare.some(prev => prev.includes(t) || t.includes(prev))) {
            nonOverlappingRare.push(t);
          }
        }
        const hasTwoRare = nonOverlappingRare.length >= 2;
        const hasUltraRareCue = hasIdentityCue && qualifyingRare.some(t => (termDf.get(t) || totalDocs) <= ultraRareDfCap && !PASSIVE_FILLER_CHAR_RE.test(t));
        if (!hasRedup && !hasAscii && !hasTrigram && !hasTwoRare && !hasUltraRareCue) continue;
        for (const term of rareMatched) {
          const df = termDf.get(term) || 1;
          score += Math.log(1 + totalDocs / df);
        }
        if (hasIdentityCue) score += 2;
      }

      scored.push({ card, original, viewText, matchedTerms, score, reason });
    }

    scored.sort((a, b) => b.score - a.score || (b.card.event_at || 0) - (a.card.event_at || 0) || a.card.id.localeCompare(b.card.id));

    const memories = [];
    const matches = [];
    const seenSnippets = new Set();
    const snippets = [];

    for (const hit of scored) {
      if (memories.length >= limit) break;
      const { card, viewText, matchedTerms, score, reason } = hit;
      const isFact = reason === 'passive-fact-match';
      const baseSummary = String(card.summary || viewText || '').replace(/\s+/g, ' ').trim();
      let snippet = isFact && baseSummary.length <= 110
        ? baseSummary
        : (evidenceWindows(viewText, q, matchedTerms, 110).windows[0]?.text || baseSummary);
      snippet = String(snippet || '')
        .replace(/^(?:主人说|与你的对话)[:：]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 110);
      if (!snippet) continue;
      const dedupKey = snippet.toLowerCase();
      if (seenSnippets.has(dedupKey)) continue;
      seenSnippets.add(dedupKey);

      const trust = card.type === 'conversation' ? 'conversation-unverified' : card.provenance === 'unverified' ? 'unverified' : card.provenance;
      memories.push({
        id: card.detail_ref.source_id,
        cardId: card.id,
        checksum: card.detail_ref.checksum,
        text: snippet,
        snippet,
        reason,
        data_only: true,
        trust,
        protected: card.protected,
        summary_kind: card.summary_kind,
        detail_available: true,
      });
      matches.push({
        id: card.id,
        source_id: card.detail_ref.source_id,
        score,
        matched_terms: matchedTerms,
        reason,
      });
      snippets.push(snippet);
    }

    let joined = snippets.join('；');
    if (joined.length > 220) joined = `${joined.slice(0, 217)}...`;
    const digest = joined
      ? `[相关背景记忆：${joined}（仅作背景事实参考，自然衔接即可，不要生硬播报）]\n`
      : '';

    return {
      memories,
      digest,
      trace: {
        mode: 'passive-recall',
        data_only: true,
        policy: 'scope-filter-before-search',
        permitted_candidates: visible.length,
        matched: scored.length,
        selected: memories.length,
        matches,
      },
    };
  }

  sourceIds(ctx) { return this.#visible(ctx).map(card => card.detail_ref.source_id); }

  #read(id, ctx, options, management) {
    const source = this.#visible(ctx, management).find(card => card.id === id);
    if (!source) throw new Error('Memory access denied or missing');
    if (!this.#current.has(id) || !this.#texts.has(id)) return { card: this.#card(source), text: null, totalChars: null, offset: 0, hasMore: false, detail_unavailable: true, reason: 'Original version is not present in the reconciled entries; metadata retained only.', correction_versions: clone(this.#overlay.cards[id]?.corrections || []), data_only: true };
    const original = this.#texts.get(id);
    const card = this.#card(source);
    const chunks = card.chunks || [];
    // Optional chunk addressing preserves the existing offset API. When both are supplied,
    // the chunk wins only if it is part of the current source revision.
    const requestedChunk = options.chunk_id ? chunks.find(chunk => chunk.chunk_id === String(options.chunk_id)) : null;
    let offset = integer(options.offset, 0, original.length), limit = integer(options.limit, 2000, 16000);
    if (requestedChunk) {
      offset = requestedChunk.start;
      limit = Math.max(1, Math.min(16000, requestedChunk.end - requestedChunk.start));
    }
    // Neighbor read: return one adjacent chunk before/after the anchor without merging facts.
    const neighbors = Number(options.neighbors) || 0;
    if (neighbors > 0 && !requestedChunk) {
      const anchor = chunkAtOffset(chunks, offset);
      if (anchor) {
        const from = Math.max(0, anchor.index - 1), to = Math.min(chunks.length - 1, anchor.index + neighbors);
        const startChunk = chunks[from], endChunk = chunks[to];
        offset = startChunk.start;
        limit = Math.max(1, Math.min(16000, endChunk.end - startChunk.start));
      }
    }
    if (!management && options.trackUsage !== false) {
      this.#usage.bot_id = this.#index.bot_id;
      this.#usage.owner_id = this.#index.owner_id;
      const prior = this.#usage.cards[id] || {};
      // E05: a program read increments ONLY access_count. It must never count as
      // citation, user confirmation, or task adoption — otherwise repeated machine
      // reads would "strengthen" a fact into looking verified.
      this.#usage.cards[id] = {
        last_effective_use_at: Date.now(),
        access_count: (Number(prior.access_count) || Number(prior.effective_use_count) || 0) + 1,
        cited_count: Number(prior.cited_count) || 0,
        user_confirmed_count: Number(prior.user_confirmed_count) || 0,
        task_adopted_count: Number(prior.task_adopted_count) || 0,
      };
      if (!this.#usageTimer) {
        this.#usageTimer = setTimeout(() => { this.#usageTimer = null; void this.flushUsage(); }, 1000);
        this.#usageTimer.unref();
      }
    }
    const tracked = this.#index.cards.find(item => item.id === id) || source;
    const chunk = chunkAtOffset(chunks, offset);
    return { card: this.#card(tracked), text: original.slice(offset, offset + limit), totalChars: original.length, offset, hasMore: offset + limit < original.length,
      offset_unit: OFFSET_UNIT, source_revision: card.source_revision ?? 1,
      ...(chunk ? { chunk_id: chunk.chunk_id, chunk_index: chunk.index, chunk_range: { start: chunk.start, end: chunk.end } } : {}),
      correction_versions: clone(this.#overlay.cards[id]?.corrections || []), data_only: true };
  }

  // Access telemetry is separate from evidence/truth and never rewrites the main index.
  // A hard process exit can lose the last one-second batch; callers can await flushUsage on shutdown.
  flushUsage() {
    if (this.#usageTimer) { clearTimeout(this.#usageTimer); this.#usageTimer = null; }
    const snapshot = JSON.stringify(this.#usage, null, 2);
    this.#usageWrite = this.#usageWrite.then(async () => {
      const temp = `${this.#usageFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(this.#usageFile), { recursive: true });
        await fs.promises.writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await fs.promises.rename(temp, this.#usageFile);
        this.#usageError = null;
      } catch (error) { this.#usageError = String(error.message); }
      finally { await fs.promises.unlink(temp).catch(() => {}); }
    });
    return this.#usageWrite;
  }

  ownerQuoteContinuation(id, ctx, direction='after', {maxTextChars=320}={}) {
    if (ctx.chatId!=='owner-private') return [];
    const now=Date.now();
    const visible=this.#visible(ctx);
    const anchor=visible.find(card=>card.id===id);
    if (!anchor?.owner_quote || !anchor.capture_session || !Number.isSafeInteger(anchor.capture_at)) return [];
    const sign=direction==='before'?-1:1;
    const distance=card=>sign*(card.capture_at-anchor.capture_at);
    return visible.filter(card=>card.owner_quote && card.scope==='owner-private'
      && card.capture_session===anchor.capture_session && distance(card)>0
      && distance(card)<=30*60000 && card.recorded_at<=now)
      .sort((a,b)=>distance(a)-distance(b)).slice(0,8).map(card=>this.#card(card))
      .filter(card=>!card.latest_correction && ['hot','warm','active','cold'].includes(card.status)
        && (card.valid_from==null || card.valid_from<=now) && (card.valid_to==null || card.valid_to>now))
      .flatMap(card=>{
        const text=this.#texts.get(card.id);
        return typeof text==='string' && text.startsWith('主人说：') && text.length<=Math.min(maxTextChars,620)
          ? [{id:card.id,revision:card.source_revision,at:card.capture_at,text:text.slice(4)}] : [];
      });
  }

  adjacentOwnerQuote(id, ctx) {
    if (ctx.chatId !== 'owner-private') return null;
    const now=Date.now();
    const visible=this.#visible(ctx);
    const valid=card=>card?.scope==='owner-private' && card.owner_quote && card.capture_session && Number.isSafeInteger(card.capture_at)
      && card.capture_at<=card.recorded_at && card.recorded_at<=now && !card.latest_correction
      && ['hot','warm','active','cold'].includes(card.status) && (card.valid_to===null || card.valid_to>now)
      && (card.valid_from===null || card.valid_from<=now);
    const source=visible.find(card=>card.id===id);
    const anchor=source&&this.#card(source);
    if (!valid(anchor)) return null;
    const next=visible.filter(card=>card.capture_session===anchor.capture_session
      && card.capture_at>anchor.capture_at && card.capture_at-anchor.capture_at<=30*60000)
      .sort((a,b)=>a.capture_at-b.capture_at).map(card=>this.#card(card))[0];
    if (!valid(next)) return null;
    const raw=this.#texts.get(next.id);
    if (typeof raw!=='string' || raw.length>300
        || !/^主人说[:：][\s]*(?:这|那|它|前者|后者|另|还有|第二|再|也)/u.test(raw)) return null;
    return {id:next.id,source_id:next.detail_ref.source_id,revision:next.source_revision,
      text:raw,speaker:'owner',relation:'adjacent-unverified',data_only:true};
  }

  read(id, ctx, options = {}) { return this.#read(id, ctx, options, false); }
  manageRead(id, ctx, options = {}) { return this.#read(id, ctx, options, true); }

  /**
   * A08: drop all card visibility for a permission scope that no longer applies.
   * Used when a member leaves, a Bot is unbound from a group, or a share is revoked.
   * Card content is NOT rewritten and no Bot's private memory is deleted; only the
   * allowed/shared chat ids for the revoked scope are removed.
   */
  revokeScopeAccess({ chatId = '' } = {}) {
    const chat = canonicalChat(chatId);
    if (!chat) return { changed: 0, cards: 0, shares: 0 };
    let changed = 0, shares = 0;
    for (const value of Object.values(this.#overlay.cards)) {
      const shared = value.shared_chat_ids || [];
      if (shared.includes(chat)) {
        value.shared_chat_ids = shared.filter(item => item !== chat);
        shares += 1;
      }
    }
    for (const card of this.#index.cards) {
      if (Array.isArray(card.allowed_chat_ids) && card.allowed_chat_ids.includes(chat)) {
        card.allowed_chat_ids = card.allowed_chat_ids.filter(item => item !== chat);
        changed += 1;
      }
      if (Array.isArray(card.shared_chat_ids) && card.shared_chat_ids.includes(chat)) {
        card.shared_chat_ids = card.shared_chat_ids.filter(item => item !== chat);
        changed += 1;
      }
    }
    if (changed) atomic(this.#indexFile, this.#index);
    if (shares) atomic(this.#overlayFile, this.#overlay);
    return { changed: changed + shares, cards: changed, shares };
  }

  /** A08: count of cards still referencing a chat scope (for verification after revocation). */
  scopeCardCount(chatId) {
    const chat = canonicalChat(chatId);
    if (!chat) return 0;
    return this.#index.cards.filter(card => (card.allowed_chat_ids || []).includes(chat) || (card.shared_chat_ids || []).includes(chat)).length;
  }

  #page(ctx, { query = '', offset = 0, limit = 50, status = '', topic_id = '' } = {}, management = false) {
    let visible = this.#visible(ctx, management);
    if (status) visible = visible.filter(card => this.#card(card).status === status);
    if (topic_id) visible = visible.filter(card => card.topic_ids.includes(topic_id));
    const cards = query ? this.#search(query, visible, { limit: 50 }).cards : visible.map(card => this.#card(card));
    // Search pagination must not truncate at the tool's 50-result cap.
    const all = query ? visible.map(card => this.#search(query, [card], { limit: 1 })).filter(result => result.cards.length).map(result => result.cards[0]) : cards;
    const start = integer(offset, 0, all.length), size = integer(limit, 50, 200);
    return { cards: all.slice(start, start + size), total: all.length, offset: start, limit: size };
  }

  page(ctx, options = {}) { return this.#page(ctx, options, false); }
  managePage(ctx, options = {}) { return this.#page(ctx, options, true); }

  #patch(id, ctx, patch, management) {
    const source = this.#visible(ctx, management).find(card => card.id === id);
    if (!source) throw new Error('Memory access denied or missing');
    if (!patch || Object.keys(patch).some(key => !['protected', 'status', 'correction', ...(management ? ['shared_chat_ids'] : [])].includes(key))) throw new Error('Unsupported memory patch');
    if (patch.protected !== undefined && typeof patch.protected !== 'boolean') throw new Error('protected must be boolean');
    if (patch.status !== undefined && !STATUSES.has(patch.status)) throw new Error('Invalid memory status');
    if (patch.correction !== undefined && (typeof patch.correction !== 'string' || !patch.correction.trim() || patch.correction.length > 400)) throw new Error('correction must contain 1..400 characters');
    if (patch.shared_chat_ids !== undefined && (!management || !Array.isArray(patch.shared_chat_ids) || patch.shared_chat_ids.length > 50 || patch.shared_chat_ids.some(chat => !canonicalChat(chat)?.startsWith('group:')))) throw new Error('shared_chat_ids must contain up to 50 canonical group ids');
    const value = clone(this.#overlay.cards[id] || {});
    if (patch.protected !== undefined) value.protected = patch.protected;
    if (patch.status !== undefined) value.status = patch.status;
    if (patch.shared_chat_ids !== undefined) value.shared_chat_ids = [...new Set(patch.shared_chat_ids.map(canonicalChat))].sort();
    if (patch.correction !== undefined && value.corrections?.at(-1)?.text !== patch.correction) {
      value.corrections = [...(value.corrections || []), { version: (value.corrections?.length || 0) + 1, text: patch.correction, recorded_at: Date.now(), provenance: 'manual-correction' }];
    }
    const next = { schema_version: SCHEMA, bot_id: this.#index.bot_id, owner_id: this.#index.owner_id, cards: { ...this.#overlay.cards, [id]: value } };
    if (JSON.stringify(next) !== JSON.stringify(this.#overlay)) atomic(this.#overlayFile, next);
    this.#overlay = next;
    return this.#card(source);
  }

  patch(id, ctx, patch) { return this.#patch(id, ctx, patch, false); }
  managePatch(id, ctx, patch) { return this.#patch(id, ctx, patch, true); }

  #shadow(ctx, { now = Date.now() } = {}, management = false) {
    if (!Number.isFinite(now)) throw new Error('Invalid shadow time');
    const counts = { total: 0, protected: 0, hot: 0, warm: 0, cold: 0, unknownTime: 0 };
    const cards = this.#visible(ctx, management).map(source => {
      const card = this.#card(source), base = [card.last_confirmed_at, card.last_effective_use_at, card.event_at, card.recorded_at].find(value => value !== null && value !== undefined);
      const days = base === undefined ? null : Math.max(0, (now - base) / DAY);
      const retention = days === null ? null : 2 ** (-days / card.stability_days);
      const proposed = card.protected ? 'protected' : retention === null ? 'unknownTime' : retention >= 0.5 ? 'hot' : retention >= 0.125 ? 'warm' : 'cold';
      counts.total += 1; counts[proposed] += 1;
      return { id: card.id, status: card.status, proposed_status: proposed, protected: card.protected, days, stability_days: card.stability_days, retention,
        formula: 'R = 2^(-days / stability_days)', explanation: 'Engineering shadow estimate only; does not change truth, status, ranking or reinforcement.' };
    });
    return { counts, cards, mode: 'shadow', mutated: false };
  }

  shadow(ctx, options = {}) { return this.#shadow(ctx, options, false); }
  manageShadow(ctx, options = {}) { return this.#shadow(ctx, options, true); }

  /** E03: consolidation candidates in shadow mode. Never mutates the index or memory store. */
  consolidationCandidates(ctx, options = {}) {
    const cards = this.#visible(ctx).map(source => {
      const card = this.#card(source);
      return { ...card, chunks: source.chunks || [], source_revision: source.source_revision ?? 1 };
    });
    return consolidateCandidates(cards, options);
  }

  /** E04/E05: retention as a ranking signal only, with bounded access influence. */
  retention(ctx, options = {}) {
    const result = [];
    for (const source of this.#visible(ctx)) {
      const card = this.#card(source);
      result.push({ id: card.id, ...retentionSignal(card, { now: options.now, accessCount: card.effective_use_count || 0, userConfirmed: card.provenance === 'user-confirmed', taskPending: card.protection_reason === 'explicit-pending-task', pinned: card.protection_reason === 'pinned' }) });
    }
    return { cards: result, mode: 'shadow', mutated: false };
  }

  #deletedFile() { return path.join(path.dirname(this.#indexFile), 'memory-deleted-sources.json'); }

  #loadDeleted() {
    try {
      const value = JSON.parse(fs.readFileSync(this.#deletedFile(), 'utf8'));
      return new Set(Array.isArray(value?.source_ids) ? value.source_ids.map(String) : []);
    } catch (error) {
      if (error.code === 'ENOENT') return new Set();
      throw error;
    }
  }

  #saveDeleted(set) {
    atomic(this.#deletedFile(), { schema_version: SCHEMA, source_ids: [...set].sort() });
  }

  /**
   * E02: tier migration preview. Returns what would move between hot/warm/cold.
   * Never applies: callers must opt in to a separate, reviewed migration.
   */
  tierPreview(ctx, { now = Date.now() } = {}) {
    const plan = { hot: [], warm: [], cold: [], protected: [], unchanged: [], mutated: false, mode: 'shadow' };
    for (const source of this.#visible(ctx)) {
      const card = this.#card(source);
      const signal = retentionSignal(card, { now, accessCount: card.effective_use_count || 0, userConfirmed: card.provenance === 'user-confirmed', taskPending: card.protection_reason === 'explicit-pending-task', pinned: card.protection_reason === 'pinned' });
      const target = signal.proposed;
      const item = { id: card.id, source_id: card.detail_ref.source_id, from: card.status, to: target, retention: signal.retention };
      if (target === 'protected') plan.protected.push(item);
      else if (target === card.status) plan.unchanged.push(item);
      else if (plan[target]) plan[target].push(item);
    }
    return plan;
  }

  /**
   * E06: real deletion across all layers. Removes detail text/index visibility, vectors and
   * records a durable tombstone so a later replay of old entries cannot resurrect the source.
   */
  deleteSourceEverywhere(sourceId, ctx) {
    const id = String(sourceId || '');
    if (!id) return { deleted: false, reason: 'invalid_source' };
    this.#binding(ctx);
    const deleted = this.#loadDeleted();
    const cards = this.#index.cards.filter(card => String(card.detail_ref?.source_id) === id);
    deleted.add(id);
    this.#saveDeleted(deleted);
    let forgotVectors = 0;
    if (this.#vectorIndex) forgotVectors = this.#vectorIndex.forgetSource(id);
    for (const card of cards) {
      this.#texts.delete(card.id);
      this.#terms.delete(card.id);
      this.#current.delete(card.id);
      this.#testIds.delete(card.id);
      delete this.#overlay.cards[card.id];
    }
    // Persist the index without the deleted cards.
    const next = { ...this.#index, current_ids: [...this.#current].sort(), test_ids: [...this.#testIds].sort(), cards: this.#index.cards.filter(card => !cards.some(dead => dead.id === card.id)) };
    atomic(this.#indexFile, next);
    this.#index = next;
    if (cards.length) atomic(this.#overlayFile, this.#overlay);
    return { deleted: true, source_id: id, cards_removed: cards.length, vectors_removed: forgotVectors, tombstones: deleted.size };
  }

  deletedSources() { return [...this.#loadDeleted()].sort(); }

  /**
   * E05: record a stronger signal than a machine read. Only call this when a reply
   * actually cites the card, the user confirms it, or a task adopts it.
   * Repeated program reads never flow through here.
   */
  recordUseSignal(cardId, signal) {
    const id = String(cardId || '');
    if (!id || !this.#usage.cards[id]) return { recorded: false, reason: 'unknown_card' };
    const allowed = { cited: 'cited_count', user_confirmed: 'user_confirmed_count', task_adopted: 'task_adopted_count' };
    const field = allowed[String(signal || '')];
    if (!field) return { recorded: false, reason: 'invalid_signal' };
    this.#usage.cards[id][field] = (Number(this.#usage.cards[id][field]) || 0) + 1;
    this.#usage.cards[id].last_effective_use_at = Date.now();
    if (!this.#usageTimer) {
      this.#usageTimer = setTimeout(() => { this.#usageTimer = null; void this.flushUsage(); }, 1000);
      this.#usageTimer.unref();
    }
    return { recorded: true, signal: String(signal), count: this.#usage.cards[id][field] };
  }

  /**
   * D01/B04: read-only timeline for the current visible scope.
   * Returns events ordered by event time (falling back to record time), each with its
   * validity window and correction chain. Never includes invisible partitions.
   */
  timeline(ctx, { limit = 50, from = null, to = null, includeUnknownTime = true } = {}) {
    this.#binding(ctx);
    const chat = canonicalChat(ctx.chatId);
    if (!chat) throw new Error('Memory chat context required');
    const size = Math.max(1, Math.min(200, Number(limit) || 50));
    const items = [];
    for (const source of this.#visible(ctx)) {
      const card = this.#card(source);
      const at = Number.isFinite(card.event_at) ? card.event_at : (Number.isFinite(card.recorded_at) ? card.recorded_at : null);
      const unknownTime = at === null;
      if (unknownTime && !includeUnknownTime) continue;
      if (from !== null && (at === null || at < from)) continue;
      if (to !== null && (at === null || at > to)) continue;
      items.push({
        id: card.id,
        source_id: card.detail_ref?.source_id || '',
        at,
        time_label: timeLabel(at),
        time_status: card.event_time_status || (unknownTime ? 'unknown' : 'known'),
        at_kind: Number.isFinite(card.event_at) ? 'event' : (Number.isFinite(card.recorded_at) ? 'recorded' : 'unknown'),
        valid_from: card.valid_from ?? null,
        valid_to: card.valid_to ?? null,
        supersedes: card.supersedes || [],
        contradicts: card.contradicts || [],
        superseded_by: card.superseded_by || null,
        status: card.status,
        type: card.type,
        summary: card.summary,
        source_revision: card.source_revision ?? 1,
        latest_correction: card.latest_correction || null,
      });
    }
    // Oldest first; unknown times sort last so they cannot masquerade as "the latest".
    items.sort((a, b) => {
      if (a.at === null && b.at === null) return String(a.source_id).localeCompare(String(b.source_id));
      if (a.at === null) return 1;
      if (b.at === null) return -1;
      return a.at - b.at || String(a.source_id).localeCompare(String(b.source_id));
    });
    return { items: items.slice(0, size), total: items.length, truncated: items.length > size, scope: chat, mode: 'read-only' };
  }

  /** B06: correction/conflict records in shadow mode; never mutates claims. */
  correctionPreview(oldCardId, next = {}) {
    const source = this.#index.cards.find(card => card.id === String(oldCardId));
    if (!source) return { error: 'not_found' };
    return correctionRecord(this.#card(source), next);
  }

  /**
   * B06: pairwise conflict preview for a source. Distinct from a correction:
   * two claims that cannot both be current get a conflict record, not an overwrite.
   * Shadow only; nothing is written.
   */
  conflictPreview(sourceId, ctx, { reason = '' } = {}) {
    const id = String(sourceId || '');
    const cards = this.#visible(ctx).map(source => this.#card(source));
    const target = cards.find(card => String(card.detail_ref?.source_id) === id);
    if (!target) return { error: 'not_found', conflicts: [] };
    const conflicts = [];
    for (const other of cards) {
      if (String(other.detail_ref?.source_id) === id) continue;
      // Only same-type claims about the same entity can genuinely conflict.
      if (other.type !== target.type) continue;
      const sharedEntity = (other.entity_ids || []).some(entityId => (target.entity_ids || []).includes(entityId));
      if (!sharedEntity) continue;
      const record = conflictRecord(target, other, { reason });
      if (record) conflicts.push(record);
    }
    return { source_id: id, conflicts, mutated: false, mode: 'shadow' };
  }

  /** B06: depends-on-source partition for a revoke, shadow only. */
  invalidationPreview(sourceId, ctx) {
    const cards = this.#visible(ctx).map(source => this.#card(source));
    return invalidationPlan(cards, sourceId);
  }

  summary() {
    const counts = { total: this.#index.cards.length, protected: 0, availableDetails: this.#texts.size, byStatus: {}, byScope: {}, byType: {} };
    for (const source of this.#index.cards) {
      const card = this.#card(source);
      if (card.protected) counts.protected += 1;
      for (const [field, key] of [['byStatus', 'status'], ['byScope', 'scope'], ['byType', 'type']]) counts[field][card[key]] = (counts[field][card[key]] || 0) + 1;
    }
    return { schema_version: SCHEMA, botId: this.#index.bot_id, ownerId: this.#index.owner_id, mode: 'shadow', usagePersistenceError: this.#usageError, ...counts };
  }
}
