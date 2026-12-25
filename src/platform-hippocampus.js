import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_RECENT_LIFE_MS = 4 * DAY_MS;
const TTL_OPEN_LOOPS_MS = 7 * DAY_MS;
const TTL_SHARED_NOTES_MS = 3 * DAY_MS;
const TTL_EPHEMERAL_MS = 8 * 60 * 60 * 1000;
const FRESH_GREETING_GAP_MS = 3 * 60 * 60 * 1000;

const MAX_RECENT_LIFE = 5;
const MAX_OPEN_LOOPS = 4;
const MAX_PREFERENCES = 10;
const MAX_SHARED_NOTES = 6;

export const INTIMATE_PRIVACY_RE = /做爱|性交|抽插|插进|内射|高潮|潮吹|肉棒|阴茎|小穴|阴道|乳头|乳交|口交|足交|后庭|屁眼|自慰|手淫|发情|性欲|性压抑|舔胸|揉胸|脱衣|脱裤|上床|干你|操你|操我|射进|射出来/i;
export const SHARED_PRIVATE_RE = /抑郁|自杀|不想活|崩溃|秘密|别告诉|密码|密钥|api.?key|token/i;
export const FAMILY_PRIVATE_RE = SHARED_PRIVATE_RE;
export const EPHEMERAL_ACTION_RE = /(?:等会儿|待会儿|一会儿|马上|刚(?:刚)?吃完|吃过饭|点(?:外卖|个|了?.*吃)|去吃|喝水|上厕所|洗澡|准备睡|先睡了|午饭|晚饭|早饭|夜宵|这会儿)/i;

const MATCH_STOPWORDS = /^(?:什么|怎么|觉得|可以|那个|这个|一下|然后|因为|所以|但是|如果|已经|今天|昨天|明天|晚上|白天|时候|还是|没有|不是|不错|差不多|打算|准备|有点|感觉|关系|意思|喜欢|最近)$/;
const TOPIC_BUCKETS = [
  /吃|饿|饭|菜|粉|面|外卖|零食|喝|茶|咖啡|奶茶|口味|辣|甜|酸|宵夜|点单|厨/,
  /睡|困|熬夜|作息|失眠|早起|赖床|起早|起床|午休|通宵/,
  /工作|上班|代码|项目|bug|开会|加班|学习|考试|文档|接口|部署|额度|插件/,
  /游戏|开黑|通关|联机|副本|动漫|电影|剧|音乐|小说|漫画/,
  /头疼|头痛|胃|感冒|发烧|生病|难受|医院|吃药|受伤|累|不舒服/,
  /出门|逛街|天气|下雨|散步|旅游|快递|买|超市|公园|遛/,
];

function extractMatchTokens(text) {
  const out = new Set();
  for (const match of String(text || '').toLowerCase().matchAll(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu)) {
    const word = match[0];
    if (!/\p{Script=Han}/u.test(word)) {
      out.add(word);
      continue;
    }
    if (!MATCH_STOPWORDS.test(word)) out.add(word);
    for (let n = 2; n <= 3; n += 1) {
      for (let i = 0; i + n <= word.length; i += 1) {
        const gram = word.slice(i, i + n);
        if (!MATCH_STOPWORDS.test(gram)) out.add(gram);
      }
    }
  }
  return out;
}

function itemRelevantToQuery(itemText, queryText) {
  const q = String(queryText || '').trim();
  const item = String(itemText || '').trim();
  if (!q || !item) return false;
  const qTokens = extractMatchTokens(q);
  const iTokens = extractMatchTokens(item);
  for (const token of iTokens) {
    if (token.length >= 2 && qTokens.has(token)) return true;
  }
  for (const bucket of TOPIC_BUCKETS) {
    if (bucket.test(q) && bucket.test(item)) return true;
  }
  return false;
}

function isFreshReturnGreeting(query, sessionGapMs) {
  const text = String(query || '').trim();
  if (Number(sessionGapMs) < FRESH_GREETING_GAP_MS) return false;
  if (!text || text.length > 24) return false;
  return /^(?:早|早安|早上好|中午好|下午好|晚上好|在吗|在不在|回来了|我回来|忙完了|刚忙完|哈喽|hi|hello|睡醒了|起床了)/i.test(text);
}

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
}

function isLoopbackUrl(url) {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(String(url || '').trim());
}

function normKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，。！？、,.!?~～：:；;“”"'‘’（）()【】\[\]]+/g, '');
}

function isSimilarText(a, b) {
  const ka = normKey(a);
  const kb = normKey(b);
  if (!ka || !kb) return true;
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, payload, 'utf8');
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonObjectFromModel(rawText) {
  const cleaned = String(rawText || '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('Hippocampus model reply contained no JSON object');
  }
  const candidate = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    let out = '';
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let i = 0; i < candidate.length; i += 1) {
      const ch = candidate[i];
      if (inString) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        out += ch;
      } else if (ch === '{' || ch === '[') {
        stack.push(ch);
        out += ch;
      } else if (ch === '}' || ch === ']') {
        const expected = ch === '}' ? '{' : '[';
        while (stack.length && stack[stack.length - 1] !== expected) {
          const unclosed = stack.pop();
          out += unclosed === '[' ? ']' : '}';
        }
        if (stack.length && stack[stack.length - 1] === expected) {
          stack.pop();
          out += ch;
        }
      } else {
        out += ch;
      }
    }
    if (inString) out += '"';
    while (stack.length) {
      const unclosed = stack.pop();
      out += unclosed === '[' ? ']' : '}';
    }
    out = out.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(out);
  }
}

function defaultState() {
  return {
    version: 1,
    lastConsolidatedAt: 0,
    lastMessageAt: 0,
    recentLife: [],
    openLoops: [],
    preferences: [],
  };
}

function defaultSharedNotes() {
  return {
    version: 1,
    updatedAt: 0,
    notes: [],
  };
}

export class HippocampusStore {
  #dataDir;
  #isBusy;
  #getBot;
  #getLatestPrivateSession;
  #getApiKey;
  #timers = new Map();
  #running = new Set();

  constructor(dataDir, opts = {}) {
    this.#dataDir = String(dataDir || '');
    this.#isBusy = typeof opts.isBusy === 'function' ? opts.isBusy : () => false;
    this.#getBot = typeof opts.getBot === 'function' ? opts.getBot : () => null;
    this.#getLatestPrivateSession = typeof opts.getLatestPrivateSession === 'function'
      ? opts.getLatestPrivateSession
      : () => null;
    this.#getApiKey = typeof opts.getApiKey === 'function' ? opts.getApiKey : () => '';
  }

  #apibotsDir() {
    return path.join(this.#dataDir, 'apibots');
  }

  #botPath(botId) {
    return path.join(this.#apibotsDir(), safeId(botId), 'hippocampus.json');
  }

  #sharedNotesPath(ownerId = '') {
    const cleanOwner = String(ownerId || '').trim();
    return cleanOwner
      ? path.join(this.#apibotsDir(), `_shared-notes-${safeId(cleanOwner)}.json`)
      : path.join(this.#apibotsDir(), '_shared-notes.json');
  }

  #legacySharedNotesPath() {
    return path.join(this.#apibotsDir(), '_shared-notes.json');
  }

  #pruneState(raw, now = Date.now()) {
    const base = { ...defaultState(), ...(raw || {}) };
    const cleanItems = (arr, ttlMs, cap, { ephemeralCheck = false } = {}) => {
      const list = Array.isArray(arr) ? arr : [];
      const kept = list
        .filter((x) => x && typeof x.text === 'string' && x.text.trim())
        .filter((x) => !INTIMATE_PRIVACY_RE.test(x.text))
        .filter((x) => {
          if (!Number(x.at)) return ttlMs <= 0;
          const effectiveTtl = ephemeralCheck && EPHEMERAL_ACTION_RE.test(x.text)
            ? (ttlMs > 0 ? Math.min(ttlMs, TTL_EPHEMERAL_MS) : TTL_EPHEMERAL_MS)
            : ttlMs;
          return effectiveTtl <= 0 || (now - Number(x.at)) <= effectiveTtl;
        })
        .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
      return kept.slice(-cap);
    };
    return {
      version: 1,
      lastConsolidatedAt: Number(base.lastConsolidatedAt) || 0,
      lastMessageAt: Number(base.lastMessageAt) || 0,
      recentLife: cleanItems(base.recentLife, TTL_RECENT_LIFE_MS, MAX_RECENT_LIFE, { ephemeralCheck: true }),
      openLoops: cleanItems(base.openLoops, TTL_OPEN_LOOPS_MS, MAX_OPEN_LOOPS, { ephemeralCheck: true }),
      preferences: cleanItems(base.preferences, 0, MAX_PREFERENCES),
    };
  }

  #pruneSharedNotes(raw, now = Date.now()) {
    const base = { ...defaultSharedNotes(), ...(raw || {}) };
    const list = Array.isArray(base.notes) ? base.notes : [];
    const kept = list
      .filter((x) => x && typeof x.text === 'string' && x.text.trim())
      .filter((x) => !INTIMATE_PRIVACY_RE.test(x.text) && !SHARED_PRIVATE_RE.test(x.text))
      .filter((x) => !Number(x.at) || (now - Number(x.at)) <= TTL_SHARED_NOTES_MS)
      .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    return {
      version: 1,
      updatedAt: Number(base.updatedAt) || 0,
      notes: kept.slice(-MAX_SHARED_NOTES),
    };
  }

  #readSharedNotes(ownerId, now = Date.now()) {
    const scopedPath = this.#sharedNotesPath(ownerId);
    const genericPath = this.#legacySharedNotesPath();
    const candidates = ownerId ? [scopedPath, genericPath] : [genericPath];
    for (const filePath of candidates) {
      if (fs.existsSync(filePath)) {
        return this.#pruneSharedNotes(readJsonSafe(filePath, defaultSharedNotes()), now);
      }
    }
    return defaultSharedNotes();
  }

  #mergeItems(existing, incoming, now, cap, extraFields = {}) {
    const out = existing.map((x) => ({ ...x }));
    for (const rawText of incoming) {
      const text = String(rawText || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length < 2) continue;
      if (INTIMATE_PRIVACY_RE.test(text)) continue;
      const clipped = text.length > 42 ? text.slice(0, 42) : text;
      const matchIdx = out.findIndex((item) => isSimilarText(item.text, clipped));
      if (matchIdx >= 0) {
        if (clipped.length > out[matchIdx].text.length) {
          out[matchIdx].text = clipped;
        }
        out[matchIdx].at = now;
        Object.assign(out[matchIdx], extraFields);
      } else {
        out.push({ text: clipped, at: now, ...extraFields });
      }
    }
    return out.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)).slice(-cap);
  }

  scheduleConsolidation(botId, delayMs = 30000, retryCount = 0) {
    if (!botId) return;
    const key = safeId(botId);
    const prev = this.#timers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      if (this.#isBusy() || this.#running.has(key)) {
        if (retryCount < 5) {
          this.scheduleConsolidation(botId, 30000, retryCount + 1);
        }
        return;
      }
      this.consolidate(botId).catch((err) => {
        console.warn('[hippocampus] background consolidate failed:', err?.message || err);
      });
    }, Math.max(500, Number(delayMs) || 30000));
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  scheduleStartupSweep(botIds, { initialDelayMs = 25000, staggerMs = 4500 } = {}) {
    if (!Array.isArray(botIds) || !botIds.length) return [];
    const scheduled = [];
    const now = Date.now();
    for (const botId of botIds) {
      if (!botId) continue;
      const bot = this.#getBot(botId);
      if (!bot || !bot.baseUrl || bot.hippocampus?.enabled === false) continue;
      const session = this.#getLatestPrivateSession(botId);
      if (!session || session.groupId || !Array.isArray(session.messages)) continue;
      const state = this.#pruneState(readJsonSafe(this.#botPath(botId), defaultState()), now);
      const freshEligible = session.messages.filter((m) => (
        m && !m.failed && !m.test
        && (m.role === 'user' || m.role === 'assistant')
        && typeof m.content === 'string' && m.content.trim()
        && !INTIMATE_PRIVACY_RE.test(m.content)
        && (Number(m.at) || 0) > state.lastMessageAt
      ));
      if (freshEligible.length < 2) continue;
      const delay = initialDelayMs + scheduled.length * staggerMs;
      this.scheduleConsolidation(botId, delay);
      scheduled.push({ botId, delayMs: delay, freshCount: freshEligible.length });
    }
    return scheduled;
  }

  async consolidate(botId, { force = false } = {}) {
    const key = safeId(botId);
    if (!botId) return { ok: false, skipped: 'missing-bot-id' };
    if (this.#running.has(key)) return { ok: false, skipped: 'already-running' };
    this.#running.add(key);
    try {
      const now = Date.now();
      const bot = this.#getBot(botId);
      if (!bot || !bot.baseUrl) {
        return { ok: true, skipped: 'no-base-url' };
      }
      const session = this.#getLatestPrivateSession(botId);
      if (!session || session.groupId || !Array.isArray(session.messages)) {
        return { ok: true, skipped: 'no-session' };
      }

      const state = this.#pruneState(readJsonSafe(this.#botPath(botId), defaultState()), now);
      const eligible = session.messages.filter((m) => (
        m && !m.failed && !m.test
        && (m.role === 'user' || m.role === 'assistant')
        && typeof m.content === 'string' && m.content.trim()
        && !INTIMATE_PRIVACY_RE.test(m.content)
      ));

      const fresh = eligible.filter((m) => (Number(m.at) || 0) > state.lastMessageAt);
      const picked = fresh.length >= 2
        ? fresh.slice(-16)
        : (force ? eligible.slice(-14) : []);
      if (picked.length < 2) {
        return { ok: true, skipped: 'insufficient-messages', count: picked.length };
      }

      const botName = String(bot.name || '助手');
      const ownerId = String(bot.ownerId || '');
      const fmtClock = (ts) => (Number(ts) > 0
        ? `[${new Date(ts).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' })}] `
        : '');
      const transcript = picked.map((m) => {
        const who = m.role === 'user' ? '用户' : botName;
        const msg = String(m.content || '').trim().replace(/\s+/g, ' ').slice(0, 260);
        return `${fmtClock(m.at)}${who}：${msg}`;
      }).join('\n');

      const baseUrl = String(bot.baseUrl || '').replace(/\/+$/, '');
      const endpoint = `${baseUrl}/chat/completions`;
      const loopback = isLoopbackUrl(baseUrl);
      const apiKey = String(this.#getApiKey(bot) || '').trim();
      if (!loopback && !apiKey) {
        return { ok: true, skipped: 'no-api-key' };
      }

      const payload = {
        model: bot.model || 'gemma-4-26b-a4b',
        temperature: 0.2,
        max_tokens: 360,
        ...(loopback ? {
          id_slot: 3,
          cache_prompt: false,
          chat_template_kwargs: { enable_thinking: false },
          reasoning_budget_tokens: 0,
        } : {}),
        messages: [
          {
            role: 'system',
            content: [
              '你是对话记忆提炼器，只输出严格合法的 JSON，不要任何解释、前缀、后缀或 Markdown 代码块。',
              '固定格式：{"recentLife":[],"openLoops":[],"preferences":[],"sharedNotes":[]}',
              '提炼规则：',
              '1. 只从“用户”说的话里提炼确定事实、计划或偏好；忽略助手自己的玩笑、猜测和客套话。',
              '2. 保留用户说过的关键限定细节（如特定地点、明确时间、已定决定、前提条件），不要把已确认的事弱化成模糊猜测。',
              '3. recentLife：0-2条，用户近期有跨天延续价值的事件或进展（每条<=35字）；吃过饭了/等会儿点外卖/刚起床/发呆等一次性日常状态一律不记录。',
              '4. openLoops：0-2条，用户明确跨天或尚未了结的打算、约定或待办事（每条<=35字）；几小时内就会过时的一次性念头不要记录。',
              '5. preferences：0-2条，仅记录用户明确表达的长期固定喜好、习惯或忌讳（每条<=35字）；切勿把“打算今晚早睡/今天想做某事”这类单次计划误当成长期偏好。',
              '6. sharedNotes：0-1条，完全健康、无隐私且可跨助手共享的生活/日程动态（每条<=30字；涉及私密情绪、身体、秘密或亲密互动一律留空）。',
              '7. 若只是纯寒暄或一次性琐碎近况、没有值得长期记住的新事实，四个数组全返回 []。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `最近一段对话如下（来自用户与${botName}的私聊）：\n${transcript}\n\n请只输出 JSON：`,
          },
        ],
      };

      const headers = {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${detail.slice(0, 160)}`);
      }
      const data = await res.json();
      const rawReply = data?.choices?.[0]?.message?.content || '';
      const parsed = parseJsonObjectFromModel(rawReply);

      const nextRecentLife = this.#mergeItems(
        state.recentLife,
        Array.isArray(parsed.recentLife) ? parsed.recentLife : [],
        now,
        MAX_RECENT_LIFE
      );
      const nextOpenLoops = this.#mergeItems(
        state.openLoops,
        Array.isArray(parsed.openLoops) ? parsed.openLoops : [],
        now,
        MAX_OPEN_LOOPS
      );
      const nextPreferences = this.#mergeItems(
        state.preferences,
        Array.isArray(parsed.preferences) ? parsed.preferences : [],
        now,
        MAX_PREFERENCES
      );

      const maxMsgAt = picked.reduce((mx, m) => Math.max(mx, Number(m.at) || 0), state.lastMessageAt);
      const nextState = {
        version: 1,
        lastConsolidatedAt: now,
        lastMessageAt: maxMsgAt,
        recentLife: nextRecentLife,
        openLoops: nextOpenLoops,
        preferences: nextPreferences,
      };
      atomicWriteJson(this.#botPath(botId), nextState);

      const allowShared = bot.hippocampus?.shareNotes !== false;
      const rawShared = parsed.sharedNotes ?? parsed.familyNotes;
      const safeShared = allowShared && Array.isArray(rawShared)
        ? rawShared
          .map((x) => String(x || '').trim().replace(/\s+/g, ' '))
          .filter((x) => x.length >= 2 && !INTIMATE_PRIVACY_RE.test(x) && !SHARED_PRIVATE_RE.test(x))
          .slice(0, 1)
        : [];

      if (safeShared.length) {
        const room = this.#readSharedNotes(ownerId, now);
        room.notes = this.#mergeItems(room.notes, safeShared, now, MAX_SHARED_NOTES, { from: botName, fromId: String(botId) });
        room.updatedAt = now;
        atomicWriteJson(this.#sharedNotesPath(ownerId), room);
      }

      return {
        ok: true,
        extracted: parsed,
        state: nextState,
        sharedAdded: safeShared,
        familyAdded: safeShared,
      };
    } finally {
      this.#running.delete(key);
    }
  }

  contextTag(botId, botName = '', options = {}) {
    const now = Date.now();
    const bot = this.#getBot(botId);
    const ownerId = String(bot?.ownerId || '');
    const allowShared = bot?.hippocampus?.shareNotes !== false;
    const state = this.#pruneState(readJsonSafe(this.#botPath(botId), defaultState()), now);
    const room = allowShared ? this.#readSharedNotes(ownerId, now) : defaultSharedNotes();

    const otherShared = room.notes.filter((x) => {
      if (x.fromId && String(x.fromId) === String(botId)) return false;
      if (!x.fromId && botName && x.from === botName) return false;
      return true;
    });

    const hasQuery = typeof options?.query === 'string';
    const strict = options?.forceAll !== true && (hasQuery || options?.strictRelevance === true);

    let pickedRecent;
    let pickedLoops;
    let pickedPrefs;
    let pickedShared;

    if (!strict) {
      pickedRecent = state.recentLife.slice(-3);
      pickedLoops = state.openLoops.slice(-2);
      pickedPrefs = state.preferences.slice(-3);
      pickedShared = otherShared.slice(-2);
    } else {
      const gapMs = Number(options?.sessionGapMs) || 0;
      const queryText = [
        options?.query || '',
        gapMs < FRESH_GREETING_GAP_MS ? (options?.recentUserText || '') : '',
      ].filter(Boolean).join(' ');

      pickedRecent = state.recentLife.filter((x) => itemRelevantToQuery(x.text, queryText)).slice(-3);
      pickedLoops = state.openLoops.filter((x) => itemRelevantToQuery(x.text, queryText)).slice(-2);
      pickedPrefs = state.preferences.filter((x) => itemRelevantToQuery(x.text, queryText)).slice(-3);
      pickedShared = otherShared.filter((x) => itemRelevantToQuery(x.text, queryText)).slice(-2);

      if (isFreshReturnGreeting(options?.query, gapMs)) {
        if (!pickedLoops.length) {
          const gentleLoop = [...state.openLoops]
            .reverse()
            .find((x) => !EPHEMERAL_ACTION_RE.test(x.text) && (!Number(x.at) || (now - Number(x.at)) <= 3 * DAY_MS));
          if (gentleLoop) pickedLoops = [gentleLoop];
        }
        if (!pickedShared.length) {
          const freshShared = [...otherShared]
            .reverse()
            .find((x) => !Number(x.at) || (now - Number(x.at)) <= DAY_MS);
          if (freshShared) pickedShared = [freshShared];
        }
      }
    }

    const pieces = [];
    const recent = pickedRecent.map((x) => x.text);
    const loops = pickedLoops.map((x) => x.text);
    const prefs = pickedPrefs.map((x) => x.text);
    const shared = pickedShared.map((x) => (x.from ? `听${x.from}提起${x.text}` : x.text));

    if (recent.length) pieces.push(`近况:${recent.join('、')}`);
    if (loops.length) pieces.push(`未完:${loops.join('、')}`);
    if (prefs.length) pieces.push(`偏好:${prefs.join('、')}`);
    if (shared.length) pieces.push(`共享动态:${shared.join('、')}`);
    if (!pieces.length) return '';

    let digest = pieces.join('；');
    if (digest.length > 240) digest = `${digest.slice(0, 237)}...`;
    return `[长期记忆近况：${digest}（自然参考即可，话题相关再提及，不要生硬播报）]\n`;
  }

  view(botId, botName = '') {
    const now = Date.now();
    const bot = this.#getBot(botId);
    const ownerId = String(bot?.ownerId || '');
    const allowShared = bot?.hippocampus?.shareNotes !== false;
    const state = this.#pruneState(readJsonSafe(this.#botPath(botId), defaultState()), now);
    const room = allowShared ? this.#readSharedNotes(ownerId, now) : defaultSharedNotes();
    return {
      ...state,
      sharedNotes: room.notes,
      familyNotes: room.notes,
      tag: this.contextTag(botId, botName, { forceAll: true }),
    };
  }
}
