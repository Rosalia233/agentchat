import fs from 'node:fs';
import path from 'node:path';

export const SESSION_ANCHOR_GAP_MS = 3 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_BOT = 20;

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

const ASSISTANT_INVITE_ITEM_RE = /^(?:(?:助手|对方|她|他|我|bot)?(?:邀请|提议|建议|想给|要给|问)(?:用户|对方)?|建议(?:用户)?(?:一起|过来|试试|换成|听|看|歇))/i;

function isIgnoredAssistantInvite(text, botName = '') {
  const s = String(text || '').trim();
  if (!s) return false;
  if (ASSISTANT_INVITE_ITEM_RE.test(s)) return true;
  if (botName && s.startsWith(botName) && /(?:邀请|提议|建议|问)/.test(s)) return true;
  return false;
}

function cleanScalar(value, maxChars) {
  const text = String(value || '').trim().replace(/\s+/g, ' ');
  if (!text) return '';
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function cleanList(arr, maxItems, maxChars) {
  const list = Array.isArray(arr) ? arr : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const text = cleanScalar(raw, maxChars);
    if (!text) continue;
    const key = normKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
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
    throw new Error('SessionAnchor model reply contained no JSON object');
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

function sliceActiveSegment(messages, gapMs = SESSION_ANCHOR_GAP_MS) {
  if (!Array.isArray(messages) || !messages.length) return [];
  let startIdx = 0;
  let prevAt = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const curAt = Number(messages[i]?.at) || 0;
    if (prevAt > 0 && curAt > 0 && (curAt - prevAt) >= gapMs) {
      startIdx = i;
    }
    if (curAt > 0) prevAt = curAt;
  }
  return messages.slice(startIdx);
}

function defaultStore() {
  return { version: 1, sessions: {} };
}

export class SessionAnchorStore {
  #dataDir;
  #isBusy;
  #getBot;
  #getSession;
  #getApiKey;
  #timers = new Map();
  #running = new Set();

  constructor(dataDir, opts = {}) {
    this.#dataDir = String(dataDir || '');
    this.#isBusy = typeof opts.isBusy === 'function' ? opts.isBusy : () => false;
    this.#getBot = typeof opts.getBot === 'function' ? opts.getBot : () => null;
    this.#getSession = typeof opts.getSession === 'function' ? opts.getSession : () => null;
    this.#getApiKey = typeof opts.getApiKey === 'function' ? opts.getApiKey : () => '';
  }

  #storePath(botId) {
    return path.join(this.#dataDir, 'apibots', safeId(botId), 'session-anchors.json');
  }

  #readStore(botId) {
    const raw = readJsonSafe(this.#storePath(botId), defaultStore());
    const sessions = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
      ? raw.sessions
      : {};
    return { version: 1, sessions };
  }

  #pruneSessions(sessions) {
    const entries = Object.entries(sessions || {})
      .filter(([sid, val]) => sid && val && typeof val === 'object')
      .sort((a, b) => (Number(a[1].updatedAt) || 0) - (Number(b[1].updatedAt) || 0));
    const trimmed = entries.slice(-MAX_SESSIONS_PER_BOT);
    const out = {};
    for (const [sid, val] of trimmed) out[sid] = val;
    return out;
  }

  scheduleUpdate(botId, sessionId, delayMs = 12000, retryCount = 0) {
    if (!botId || !sessionId) return;
    const key = `${safeId(botId)}:${safeId(sessionId)}`;
    const prev = this.#timers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      if (this.#isBusy() || this.#running.has(key)) {
        if (retryCount < 5) {
          this.scheduleUpdate(botId, sessionId, 15000, retryCount + 1);
        }
        return;
      }
      this.update(botId, sessionId).catch((err) => {
        console.warn('[session-anchor] background update failed:', err?.message || err);
      });
    }, Math.max(500, Number(delayMs) || 12000));
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  async update(botId, sessionId, { force = false } = {}) {
    if (!botId || !sessionId) return { ok: false, skipped: 'missing-id' };
    const sid = String(sessionId);
    const key = `${safeId(botId)}:${safeId(sid)}`;
    if (this.#running.has(key)) return { ok: false, skipped: 'already-running' };
    this.#running.add(key);
    try {
      const now = Date.now();
      const bot = this.#getBot(botId);
      const session = this.#getSession(botId, sid);
      if (!bot || !bot.baseUrl) return { ok: true, skipped: 'no-bot-or-url' };
      if (!session || session.groupId || !Array.isArray(session.messages)) {
        return { ok: true, skipped: 'no-private-session' };
      }

      const eligible = session.messages.filter((m) => (
        m && !m.failed && !m.test
        && (m.role === 'user' || m.role === 'assistant')
        && typeof m.content === 'string' && m.content.trim()
      ));
      const active = sliceActiveSegment(eligible, SESSION_ANCHOR_GAP_MS);
      if (active.length < 2) {
        return { ok: true, skipped: 'insufficient-messages', count: active.length };
      }

      const store = this.#readStore(botId);
      const existing = store.sessions[sid] || null;
      const latestAt = Number(active[active.length - 1]?.at) || 0;
      const anchorFresh = Boolean(
        existing
        && Number(existing.lastMessageAt) > 0
        && latestAt > 0
        && (latestAt - Number(existing.lastMessageAt)) < SESSION_ANCHOR_GAP_MS
      );
      const newCount = anchorFresh
        ? active.filter((m) => (Number(m.at) || 0) > Number(existing.lastMessageAt)).length
        : active.length;
      if (!force && newCount < 4) {
        return { ok: true, skipped: 'insufficient-new-messages', newCount };
      }

      const botName = String(bot.name || '助手');
      const fmtClock = (ts) => (Number(ts) > 0
        ? `[${new Date(ts).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' })}] `
        : '');
      const picked = active.slice(-20);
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

      const prevOpenItems = (existing?.openItems || []).filter((x) => !isIgnoredAssistantInvite(x, botName));
      const prevAnchorHint = anchorFresh
        ? `\n上一版会话锚点参考：${JSON.stringify({
          scene: existing.scene || '',
          topic: existing.topic || '',
          facts: existing.facts || [],
          constraints: existing.constraints || [],
          openItems: prevOpenItems,
        })}`
        : '';

      const payload = {
        model: bot.model || 'gemma-4-26b-a4b',
        temperature: 0.15,
        max_tokens: 340,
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
              '你是当前会话状态锚点提取器，只输出严格合法的 JSON，不要任何解释、前缀、后缀或 Markdown 代码块。',
              '固定格式：{"scene":"","topic":"","facts":[],"constraints":[],"openItems":[]}',
              '提取规则：',
              '1. 只根据本段对话中已经明确出现的信息归纳当前即时状态，严禁臆造未提及的细节。',
              '2. scene（<=24字）：当前具体的物理场景或双方的空间位置状态（如“客厅沙发边，用户靠在助手身边”）；严禁写“用户与XX的私聊”“聊天”这种空泛元描述，纯抽象聊天没有具体场景就填 ""。',
              '3. topic（<=28字）：当前这段对话的主线话题或核心目标；没有就填 ""。',
              '4. facts（0-5条，每条<=28字）：当前已确认的具体事实；必须最优先记录用户明确写出的动作与位置状态（如“（靠边上）/坐旁边/躺下”记为“用户已靠在助手身边”），其次记录物件、偏好（同类偏好合并为1条）、已定决定；优先采信用户的陈述与确认。',
              '5. constraints（0-3条，每条<=28字）：用户在本段对话中提出的明确要求、边界、立场、主导/配合约定或风格约束。',
              '6. openItems（0-2条，每条<=28字）：仅记录用户主动提出或双方已同意、尚未完成的事项；严禁把助手单方面提议但用户未接受/已拒绝的邀请（如“助手邀请用户过来歇会儿”）写入 openItems；已结束的不再保留。',
              '7. 若后续消息推翻或更新了早先状态，一律以较新消息为准替换旧状态。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `当前连续会话片段如下（用户与${botName}的私聊）：\n${transcript}${prevAnchorHint}\n\n请只输出 JSON：`,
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

      const rawScene = cleanScalar(parsed.scene, 24);
      const filteredOpen = (Array.isArray(parsed.openItems) ? parsed.openItems : [])
        .filter((x) => !isIgnoredAssistantInvite(x, botName));
      const anchor = {
        sessionId: sid,
        updatedAt: now,
        lastMessageAt: latestAt || Number(existing?.lastMessageAt) || now,
        sourceMsgCount: active.length,
        scene: /^(?:用户与.{0,16}的私聊|私聊|聊天|对话)$/.test(rawScene) ? '' : rawScene,
        topic: cleanScalar(parsed.topic, 28),
        facts: cleanList(parsed.facts, 5, 28),
        constraints: cleanList(parsed.constraints, 3, 28),
        openItems: cleanList(filteredOpen, 2, 28),
      };

      store.sessions[sid] = anchor;
      const nextStore = {
        version: 1,
        sessions: this.#pruneSessions(store.sessions),
      };
      atomicWriteJson(this.#storePath(botId), nextStore);
      return { ok: true, anchor };
    } finally {
      this.#running.delete(key);
    }
  }

  contextTag(botId, sessionId, nowMs = Date.now(), { maxGapMs = SESSION_ANCHOR_GAP_MS } = {}) {
    if (!botId || !sessionId) return '';
    const store = this.#readStore(botId);
    const sid = String(sessionId);
    const anchor = store.sessions?.[sid] || store.sessions?.[safeId(sid)];
    if (!anchor) return '';
    if (Number(anchor.lastMessageAt) > 0 && (nowMs - Number(anchor.lastMessageAt)) >= maxGapMs) {
      return '';
    }
    const pieces = [];
    if (anchor.scene) pieces.push(`场景:${anchor.scene}`);
    if (anchor.topic) pieces.push(`主线:${anchor.topic}`);
    if (Array.isArray(anchor.facts) && anchor.facts.length) pieces.push(`已确认:${anchor.facts.join('、')}`);
    if (Array.isArray(anchor.constraints) && anchor.constraints.length) pieces.push(`约定:${anchor.constraints.join('、')}`);
    if (Array.isArray(anchor.openItems) && anchor.openItems.length) pieces.push(`待续:${anchor.openItems.join('、')}`);
    if (!pieces.length) return '';

    let digest = pieces.join('；');
    if (digest.length > 200) digest = `${digest.slice(0, 197)}...`;
    return `[当前会话锚点：${digest}（仅用于保持前后一致，若用户最新消息有变化以最新消息为准）]\n`;
  }

  view(botId, sessionId = '') {
    const store = this.#readStore(botId);
    if (sessionId) {
      const sid = String(sessionId);
      const anchor = store.sessions?.[sid] || store.sessions?.[safeId(sid)] || null;
      return {
        sessionId: sid,
        anchor,
        tag: this.contextTag(botId, sid),
      };
    }
    return store;
  }
}
