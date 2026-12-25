import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TEN_MINUTES_MS = 10 * 60 * 1000;
const DEFAULT_GROUP_CMD_MAX_AGE_MS = 30 * 60 * 1000;
const STYLE_EXAMPLE_SLOP_RE = /(?:不过\s*既然|既然|一抹|不由自主|坏心眼|仿佛|要不要.{0,20}(?:或者|换个)|作为一个\s*(?:AI|人工智能))/i;
const STYLE_EXAMPLE_INTIMATE_RE = /(?:肉棒|鸡巴|肉茎|龟头|阴蒂|肉核|小穴|嫩穴|骚穴|骚逼|阴道|子宫|宫口|淫水|高潮|潮吹|喷水|口交|深喉|足交|乳交|后庭|屁眼|插进|射精|内射|颜射|精液|自慰|色色|涩涩|做爱|啪啪)/;
const STYLE_EXAMPLE_GREETING_RE = /^(?:早安|早上好|上午好|中午好|下午好|晚上好|晚安)[啊呀呢嘛啦哦~～!！。\s]*$/;
const GROUP_DPO_CMD_RE = /^[/／](正样本|负样本|正|赞|好|good|负|踩|差|bad)(?=$|[\s:：,，|｜])([\s\S]*)$/i;

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
}

function normKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，。！？、,.!?~～：:；;“”"'‘’（）()【】\[\]]+/g, '');
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, text, 'utf8');
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Parse an owner's quick DPO labeling slash command inside group chat.
 * Accepts leading `/` or `／` followed by positive (`正/赞/好/good/正样本`) or negative (`负/踩/差/bad/负样本`) keyword.
 */
export function parseGroupDpoCommand(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const m = GROUP_DPO_CMD_RE.exec(s);
  if (!m) return null;
  const kw = m[1].toLowerCase();
  const rating = (kw === '正' || kw === '正样本' || kw === '赞' || kw === '好' || kw === 'good') ? 'good' : 'bad';
  const restNoLeadPunct = String(m[2] || '').replace(/^[\s:：,，]+/, '');
  const pipeIdx = restNoLeadPunct.search(/[|｜]/);
  let head = '';
  let preferredText = '';
  if (pipeIdx >= 0) {
    head = restNoLeadPunct.slice(0, pipeIdx).trim();
    preferredText = restNoLeadPunct.slice(pipeIdx + 1).trim();
  } else {
    head = restNoLeadPunct.trim();
  }
  return {
    rating,
    head,
    preferredText,
    rawRest: restNoLeadPunct.trim(),
  };
}

/**
 * Resolve which owned bot message in a chronological group slice is targeted by a DPO command.
 */
export function resolveGroupDpoTarget(cmd, messages, botEntries, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const entries = Array.isArray(botEntries) ? botEntries : [];
  const maxAgeMs = Number(opts.maxAgeMs) > 0 ? Number(opts.maxAgeMs) : DEFAULT_GROUP_CMD_MAX_AGE_MS;
  const now = Number(opts.now) || Date.now();

  const botById = new Map();
  const nameAliasPairs = [];
  for (const raw of entries) {
    if (!raw || !raw.id) continue;
    const id = String(raw.id);
    const name = String(raw.name || id).trim() || id;
    const entry = {
      id,
      name,
      aliases: Array.isArray(raw.aliases) ? raw.aliases.map((a) => String(a || '').trim()).filter(Boolean) : [],
    };
    botById.set(id, entry);
    const seenAlias = new Set();
    for (const candidate of [name, ...entry.aliases]) {
      const k = candidate.toLowerCase();
      if (!candidate || seenAlias.has(k)) continue;
      seenAlias.add(k);
      nameAliasPairs.push({ bot: entry, alias: candidate });
    }
  }
  nameAliasPairs.sort((a, b) => b.alias.length - a.alias.length);

  const matchBotOfMsg = (m) => {
    if (!m || m.revoked === true) return null;
    const aid = String(m.agentId || '').trim();
    if (aid) return botById.get(aid) || null;
    if (m.role === 'bot') {
      const sName = String(m.senderName || '').trim().toLowerCase();
      if (sName) {
        const pair = nameAliasPairs.find((p) => p.alias.toLowerCase() === sName);
        if (pair) return pair.bot;
      }
    }
    return null;
  };

  const preferredText = String(cmd?.preferredText || '').trim();
  const rawHead = String(cmd?.head || '').trim();

  // 1. Quote-reply takes priority and ignores maxAgeMs.
  const quote = cmd?.quote && typeof cmd.quote === 'object' ? cmd.quote : null;
  if (quote) {
    const quoteId = String(quote.id || quote.messageId || quote.msgId || '').trim();
    const quoteSender = String(quote.senderName || '').trim();
    const quoteTextKey = normKey(quote.text || quote.content || '');
    if (quoteId) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        if (!m || m.revoked === true) continue;
        if (String(m.id || '') !== quoteId) continue;
        const owned = matchBotOfMsg(m);
        if (owned) {
          return {
            ok: true,
            botId: owned.id,
            botName: owned.name,
            targetIndex: i,
            targetMessage: m,
            reason: rawHead,
            preferredText,
            matchedBy: 'quote-id',
          };
        }
        return { ok: false, error: 'quoted_not_owned_bot' };
      }
    }
    if (quoteTextKey || quoteSender) {
      let nonOwnedMatched = false;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        if (!m || m.revoked === true) continue;
        const mSender = String(m.senderName || '').trim();
        if (quoteSender && mSender && mSender !== quoteSender) continue;
        const mTextKey = normKey(m.text || m.content || '');
        const textMatches = !quoteTextKey || (
          mTextKey && (
            mTextKey === quoteTextKey
            || (quoteTextKey.length >= 4 && mTextKey.startsWith(quoteTextKey))
            || (mTextKey.length >= 4 && quoteTextKey.startsWith(mTextKey))
          )
        );
        if (!textMatches) continue;
        const owned = matchBotOfMsg(m);
        if (owned) {
          return {
            ok: true,
            botId: owned.id,
            botName: owned.name,
            targetIndex: i,
            targetMessage: m,
            reason: rawHead,
            preferredText,
            matchedBy: 'quote-text',
          };
        }
        nonOwnedMatched = true;
      }
      if (nonOwnedMatched) return { ok: false, error: 'quoted_not_owned_bot' };
    }
    if (quoteId || quoteTextKey) {
      return { ok: false, error: 'quoted_target_not_found' };
    }
  }

  // 2. Explicit bot name/alias prefix in command text (e.g. `/负 BotName 太长了`).
  const headNoAt = rawHead.replace(/^@\s*/, '');
  for (const { bot, alias } of nameAliasPairs) {
    const prefixRe = new RegExp(`^${escapeRegExp(alias)}(?=$|[\\s:：,，])`, 'i');
    if (!prefixRe.test(headNoAt)) continue;
    const strippedReason = headNoAt.slice(alias.length).replace(/^[\s:：,，]+/, '').trim();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      const owned = matchBotOfMsg(m);
      if (!owned || owned.id !== bot.id) continue;
      const at = Number(m.at || m.ts || 0);
      if (at > 0 && (now - at) > maxAgeMs) continue;
      return {
        ok: true,
        botId: bot.id,
        botName: bot.name,
        targetIndex: i,
        targetMessage: m,
        reason: strippedReason,
        preferredText,
        matchedBy: 'bot-prefix',
      };
    }
    return { ok: false, error: 'bot_no_recent_message', botId: bot.id, botName: bot.name };
  }

  // 2.5 Contrast-clause bot attribution (e.g. `/负 我说的是A但B认为是在说自己` -> B).
  if (rawHead) {
    const contrastHits = new Set();
    for (const { bot, alias } of nameAliasPairs) {
      const esc = escapeRegExp(alias);
      const contrastRe = new RegExp(`(?:但|但是|可是|结果|却|而)[^，。！？\\n]{0,4}${esc}`, 'i');
      if (contrastRe.test(rawHead)) contrastHits.add(bot.id);
    }
    if (contrastHits.size === 1) {
      const targetBotId = [...contrastHits][0];
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        const owned = matchBotOfMsg(m);
        if (!owned || owned.id !== targetBotId) continue;
        const at = Number(m.at || m.ts || 0);
        if (at > 0 && (now - at) > maxAgeMs) continue;
        return {
          ok: true,
          botId: owned.id,
          botName: owned.name,
          targetIndex: i,
          targetMessage: m,
          reason: rawHead,
          preferredText,
          matchedBy: 'contrast-mention',
        };
      }
    }
  }

  // 3. Fallback: latest message from any owned bot in this group within maxAgeMs.
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    const owned = matchBotOfMsg(m);
    if (!owned) continue;
    const at = Number(m.at || m.ts || 0);
    if (at > 0 && (now - at) > maxAgeMs) continue;
    return {
      ok: true,
      botId: owned.id,
      botName: owned.name,
      targetIndex: i,
      targetMessage: m,
      reason: rawHead,
      preferredText,
      matchedBy: 'latest-bot',
    };
  }
  return { ok: false, error: 'no_recent_bot_message' };
}

/**
 * Build alternating multi-speaker `{ userText, history }` context preceding `targetIndex` from `targetBotId`'s viewpoint.
 */
export function buildGroupDpoSampleContext(messages, targetIndex, targetBotId, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const idx = Math.max(0, Math.min(list.length, Number(targetIndex) || 0));
  const maxWindow = Math.max(1, Math.min(30, Number(opts.maxWindow) || 12));
  const targetId = String(targetBotId || '').trim();

  const rawPrev = [];
  for (let i = Math.max(0, idx - maxWindow); i < idx; i += 1) {
    const m = list[i];
    if (!m || m.revoked === true) continue;
    const txt = String(m.text ?? m.content ?? '').trim();
    if (!txt) continue;
    rawPrev.push({ ...m, _cleanText: txt });
  }

  // Drop immediate trailing consecutive bubbles by targetBotId so the prompt context ends on a trigger turn.
  while (rawPrev.length > 0 && targetId && String(rawPrev[rawPrev.length - 1].agentId || '').trim() === targetId) {
    rawPrev.pop();
  }

  const turns = [];
  let seenUser = false;
  for (const m of rawPrev) {
    const isTargetBot = Boolean(targetId && String(m.agentId || '').trim() === targetId);
    let role;
    let content;
    if (isTargetBot) {
      if (!seenUser) continue;
      role = 'assistant';
      content = m._cleanText;
    } else {
      seenUser = true;
      role = 'user';
      const sender = String(m.senderName || '成员').trim().slice(0, 40) || '成员';
      let qp = String(m.quotePrefix || '').trim();
      if (!qp && m.quote && typeof m.quote === 'object' && m.quote.text) {
        const qs = String(m.quote.senderName || '某条消息').trim().slice(0, 40) || '某条消息';
        qp = `（引用 ${qs}：「${String(m.quote.text).trim().slice(0, 120)}」）`;
      }
      const body = qp ? `${qp} ${m._cleanText}` : m._cleanText;
      content = /^\[[^\]]+\]\s*/.test(body) ? body : `[${sender}] ${body}`;
    }
    const prev = turns[turns.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n${content}`;
    } else {
      turns.push({ role, content });
    }
  }

  if (turns.length && turns[turns.length - 1].role === 'user') {
    const userText = turns.pop().content;
    return { userText, history: turns.slice(-10) };
  }
  return { userText: '', history: turns.slice(-10) };
}

function normalizePromptHistory(history, userText) {
  const raw = Array.isArray(history) ? history : [];
  const out = [];
  let seenUser = false;
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : (m.role === 'user' ? 'user' : '');
    const content = typeof m.content === 'string' ? m.content.trim() : '';
    if (!role || !content) continue;
    if (!seenUser && role === 'assistant') continue;
    seenUser = true;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n${content}`;
    } else {
      out.push({ role, content });
    }
  }
  const cleanUser = String(userText || '').trim();
  if (cleanUser) {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user') {
      if (normKey(prev.content) !== normKey(cleanUser)) {
        prev.content = `${prev.content}\n${cleanUser}`;
      }
    } else {
      out.push({ role: 'user', content: cleanUser });
    }
  }
  return out.slice(-10);
}

export class DpoFeedbackStore {
  #dataDir;
  #exportDir;

  constructor(dataDir, opts = {}) {
    this.#dataDir = String(dataDir || '');
    this.#exportDir = String(opts.exportDir || 'D:\\StrataBench\\gemma4-cloud-kit\\data');
  }

  #feedbackPath(botId) {
    return path.join(this.#dataDir, 'apibots', safeId(botId), 'dpo-feedback.jsonl');
  }

  #exportPath(botName, botId = '') {
    const cleanName = String(botName || safeId(botId) || 'bot').replace(/[\\/:*?"<>|]/g, '_');
    return path.join(this.#exportDir, `dpo-${cleanName}.jsonl`);
  }

  #sftExportPath(botName, botId = '') {
    const cleanName = String(botName || safeId(botId) || 'bot').replace(/[\\/:*?"<>|]/g, '_');
    return path.join(this.#exportDir, `sft-good-${cleanName}.jsonl`);
  }

  #readAll(botId) {
    const file = this.#feedbackPath(botId);
    try {
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const rows = [];
      for (const line of raw.split(/\r?\n/)) {
        const s = line.trim();
        if (!s) continue;
        try {
          const obj = JSON.parse(s);
          if (obj && typeof obj === 'object') rows.push(obj);
        } catch { /* skip corrupt line */ }
      }
      return rows;
    } catch {
      return [];
    }
  }

  /**
   * Collapse append-only log rows so each messageId keeps only its latest non-removed record.
   */
  #effectiveRows(botId) {
    const rows = this.#readAll(botId);
    const lastIndexByMsgId = new Map();
    for (let i = 0; i < rows.length; i += 1) {
      const msgId = String(rows[i]?.messageId || '').trim();
      if (msgId) lastIndexByMsgId.set(msgId, i);
    }
    const effective = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (!r || typeof r !== 'object') continue;
      const msgId = String(r.messageId || '').trim();
      if (msgId) {
        if (lastIndexByMsgId.get(msgId) !== i) continue;
        if (r.removed === true) continue;
      } else if (r.removed === true) {
        continue;
      }
      effective.push(r);
    }
    return effective;
  }

  #appendRecord(botId, rec) {
    const file = this.#feedbackPath(botId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8');
  }

  recordFeedback(botId, botName, input = {}) {
    const rating = String(input.rating || '').trim().toLowerCase();
    if (rating !== 'good' && rating !== 'bad') {
      throw new Error('rating must be "good" or "bad"');
    }
    const assistantText = String(input.assistantText || '').trim();
    if (!assistantText) {
      throw new Error('assistantText is required');
    }

    const now = Number(input.at) || Date.now();
    const userText = String(input.userText || '').trim();
    const sessionId = String(input.sessionId || '').trim();
    const reason = String(input.reason || '').trim().slice(0, 200);
    const preferredText = String(input.preferredText || '').trim();
    const mode = String(input.mode || 'everyday').trim() === 'intimate' ? 'intimate' : 'everyday';
    const rawScope = String(input.scope || '').trim();
    const scope = rawScope === 'private-group' || rawScope === 'public-group' ? rawScope : 'private';
    const groupId = String(input.groupId || '').trim().slice(0, 80);
    const groupName = String(input.groupName || '').trim().slice(0, 80);
    const channelId = String(input.channelId || '').trim().slice(0, 80);
    const messageId = String(input.messageId || '').trim().slice(0, 120);
    const history = Array.isArray(input.history)
      ? input.history
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-10)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 800) }))
      : [];

    const existing = this.#effectiveRows(botId);
    let chosenText = '';
    let rejectedText = '';
    let paired = false;
    let pairedWithId = '';

    if (rating === 'bad') {
      rejectedText = assistantText;
      if (preferredText && preferredText !== assistantText) {
        chosenText = preferredText;
        paired = true;
      }
    } else {
      chosenText = assistantText;
      const usedBadIds = new Set(
        existing.filter((r) => r.paired && r.pairedWithId).map((r) => String(r.pairedWithId))
      );
      const userKey = normKey(userText);
      const candidateBad = [...existing].reverse().find((r) => {
        if (r.rating !== 'bad' || usedBadIds.has(String(r.id))) return false;
        if (messageId && String(r.messageId || '') === messageId) return false;
        const rScope = (r.scope === 'private-group' || r.scope === 'public-group') ? r.scope : 'private';
        if (rScope !== scope) return false;
        if (scope !== 'private' && groupId && String(r.groupId || '') !== groupId) return false;
        if (!Number(r.at) || (now - Number(r.at)) > TEN_MINUTES_MS) return false;
        if (String(r.assistantText || '').trim() === assistantText) return false;
        const rUserKey = normKey(r.userText);
        if (userKey && rUserKey) return userKey === rUserKey;
        return Boolean(sessionId && r.sessionId === sessionId);
      });
      if (candidateBad) {
        rejectedText = String(candidateBad.assistantText || '').trim();
        paired = Boolean(rejectedText && rejectedText !== chosenText);
        pairedWithId = String(candidateBad.id || '');
      }
    }

    const record = {
      id: `dpo_${crypto.randomUUID().slice(0, 12)}`,
      at: now,
      botId,
      botName: String(botName || ''),
      sessionId,
      scope,
      ...(groupId ? { groupId } : {}),
      ...(groupName ? { groupName } : {}),
      ...(channelId ? { channelId } : {}),
      ...(messageId ? { messageId } : {}),
      rating,
      reason,
      userText,
      assistantText,
      chosenText,
      rejectedText,
      paired,
      ...(pairedWithId ? { pairedWithId } : {}),
      history,
      mode,
    };
    this.#appendRecord(botId, record);

    return {
      record,
      stats: this.stats(botId, botName),
    };
  }

  /** Remove any feedback label previously bound to `messageId`. */
  removeByMessageId(botId, botName, messageId) {
    const cleanMsgId = String(messageId || '').trim().slice(0, 120);
    if (!cleanMsgId) throw new Error('messageId is required');
    const rec = {
      id: `dpo_rm_${crypto.randomUUID().slice(0, 12)}`,
      at: Date.now(),
      botId,
      botName: String(botName || ''),
      messageId: cleanMsgId,
      removed: true,
    };
    this.#appendRecord(botId, rec);
    return {
      ok: true,
      removed: true,
      messageId: cleanMsgId,
      stats: this.stats(botId, botName),
    };
  }

  /** Map effective feedback records keyed by `messageId`. */
  markedByMessageId(botId) {
    const map = {};
    for (const r of this.#effectiveRows(botId)) {
      const msgId = String(r?.messageId || '').trim();
      if (!msgId) continue;
      map[msgId] = {
        id: String(r.id || ''),
        rating: r.rating,
        reason: String(r.reason || ''),
        preferredText: (r.rating === 'bad' && r.paired) ? String(r.chosenText || '') : '',
        mode: r.mode === 'intimate' ? 'intimate' : 'everyday',
        scope: r.scope || 'private',
        at: Number(r.at || 0),
        paired: Boolean(r.paired),
      };
    }
    return map;
  }

  recent(botId, limit = 20) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return this.#effectiveRows(botId).slice(-n).reverse();
  }

  /** Select clean recent positive everyday turns as style-imitation examples. */
  selectPositiveStyleExamples(botId, { mode = 'everyday', limit = 4, minReplyChars = 3, maxReplyChars = 95, includeGroup = false } = {}) {
    const rows = this.#effectiveRows(botId);
    const maxItems = Math.max(1, Math.min(8, Number(limit) || 4));
    const minChars = Math.max(1, Number(minReplyChars) || 3);
    const maxChars = Math.max(minChars, Number(maxReplyChars) || 95);
    const targetMode = String(mode || 'everyday').trim() === 'intimate' ? 'intimate' : 'everyday';
    const seenUsers = new Set();
    const seenReplies = new Set();
    const picked = [];

    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (!r || r.rating !== 'good') continue;
      const rowMode = String(r.mode || 'everyday').trim() === 'intimate' ? 'intimate' : 'everyday';
      if (rowMode !== targetMode) continue;
      const userText = String(r.userText || '').replace(/\s+/g, ' ').trim();
      const assistantText = String(r.assistantText || '').replace(/\s+/g, ' ').trim();
      if (!includeGroup && (r.scope === 'private-group' || r.scope === 'public-group' || /^\s*\[[^\]]+\]/.test(userText))) {
        continue;
      }
      if (!userText || userText.length > 120) continue;
      if (assistantText.length < minChars || assistantText.length > maxChars) continue;
      if (targetMode === 'everyday') {
        if (STYLE_EXAMPLE_SLOP_RE.test(assistantText)) continue;
        if (STYLE_EXAMPLE_GREETING_RE.test(assistantText)) continue;
        if (STYLE_EXAMPLE_INTIMATE_RE.test(userText) || STYLE_EXAMPLE_INTIMATE_RE.test(assistantText)) continue;
      }
      const userKey = normKey(userText);
      const replyKey = normKey(assistantText);
      if (!userKey || !replyKey || seenUsers.has(userKey) || seenReplies.has(replyKey)) continue;
      seenUsers.add(userKey);
      seenReplies.add(replyKey);
      picked.push({ userText, assistantText });
      if (picked.length >= maxItems) break;
    }

    return picked.reverse();
  }

  /** Format selected positive examples as a persona-neutral style reference block. */
  formatPositiveStylePrompt(botId, opts = {}) {
    const items = this.selectPositiveStyleExamples(botId, opts);
    if (!items.length) return '';
    return [
      '【近期自然接法参考（保持类似口语节奏与分寸，不要照抄原话）】',
      ...items.map((it) => `${it.userText} → ${it.assistantText}`),
    ].join('\n');
  }

  #collectPairs(botId) {
    const all = this.#effectiveRows(botId);
    const seen = new Set();
    const pairs = [];
    for (const r of all) {
      if (!r || r.paired !== true) continue;
      const userText = String(r.userText || '').trim();
      const chosen = String(r.chosenText || '').trim();
      const rejected = String(r.rejectedText || '').trim();
      if (!userText || !chosen || !rejected || chosen === rejected) continue;
      const dedupKey = `${r.scope || 'private'}||${normKey(userText)}||${normKey(chosen)}||${normKey(rejected)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      pairs.push(r);
    }
    return { all, pairs };
  }

  stats(botId, botName = '') {
    const { all, pairs } = this.#collectPairs(botId);
    const isGroup = (r) => r && (r.scope === 'private-group' || r.scope === 'public-group');
    const good = all.filter((r) => r.rating === 'good').length;
    const bad = all.filter((r) => r.rating === 'bad').length;
    const groupRows = all.filter(isGroup);
    const groupGood = groupRows.filter((r) => r.rating === 'good').length;
    const groupBad = groupRows.filter((r) => r.rating === 'bad').length;
    const groupPairs = pairs.filter(isGroup).length;
    const intimate = all.filter((r) => r.mode === 'intimate').length;
    return {
      total: all.length,
      good,
      bad,
      pairs: pairs.length,
      groupTotal: groupRows.length,
      groupGood,
      groupBad,
      groupPairs,
      privateTotal: all.length - groupRows.length,
      everyday: all.length - intimate,
      intimate,
      exportPath: this.#exportPath(botName, botId),
      sftExportPath: this.#sftExportPath(botName, botId),
    };
  }

  exportDpoDataset(botId, botName, { everydayPrompt = '', intimatePrompt = '' } = {}) {
    const { all, pairs } = this.#collectPairs(botId);
    const roleName = String(botName || '');
    const dpoLines = [];
    for (const r of pairs) {
      const sysPrompt = (r.mode === 'intimate' && intimatePrompt) ? intimatePrompt : everydayPrompt;
      const turnMsgs = normalizePromptHistory(r.history, r.userText);
      const prompt_messages = sysPrompt
        ? [{ role: 'system', content: sysPrompt }, ...turnMsgs]
        : turnMsgs;
      dpoLines.push(JSON.stringify({
        role: roleName || String(r.botName || ''),
        bucket: r.mode === 'intimate' ? 'intimate' : 'everyday',
        scope: r.scope || 'private',
        ...(r.groupId ? { groupId: r.groupId } : {}),
        ...(r.groupName ? { groupName: r.groupName } : {}),
        ...(r.messageId ? { messageId: r.messageId } : {}),
        prompt_messages,
        chosen: r.chosenText,
        rejected: r.rejectedText,
        reason: r.reason || '',
        at: r.at,
      }));
    }

    const sftSeen = new Set();
    const sftLines = [];
    for (const r of all) {
      const chosen = r.rating === 'good'
        ? String(r.chosenText || r.assistantText || '').trim()
        : (r.paired ? String(r.chosenText || '').trim() : '');
      if (!chosen) continue;
      const turnMsgs = normalizePromptHistory(r.history, r.userText);
      if (!turnMsgs.length || turnMsgs[turnMsgs.length - 1].role !== 'user') continue;
      const lastUser = turnMsgs[turnMsgs.length - 1].content;
      const dedupKey = `${r.scope || 'private'}||${normKey(lastUser)}||${normKey(chosen)}`;
      if (sftSeen.has(dedupKey)) continue;
      sftSeen.add(dedupKey);
      const sysPrompt = (r.mode === 'intimate' && intimatePrompt) ? intimatePrompt : everydayPrompt;
      const messages = sysPrompt
        ? [{ role: 'system', content: sysPrompt }, ...turnMsgs, { role: 'assistant', content: chosen }]
        : [...turnMsgs, { role: 'assistant', content: chosen }];
      sftLines.push(JSON.stringify({
        role: roleName || String(r.botName || ''),
        bucket: r.mode === 'intimate' ? 'intimate' : 'everyday',
        scope: r.scope || 'private',
        ...(r.groupId ? { groupId: r.groupId } : {}),
        ...(r.groupName ? { groupName: r.groupName } : {}),
        ...(r.messageId ? { messageId: r.messageId } : {}),
        messages,
        at: r.at,
      }));
    }

    const outPath = this.#exportPath(botName, botId);
    const sftOutPath = this.#sftExportPath(botName, botId);
    atomicWriteText(outPath, dpoLines.length ? `${dpoLines.join('\n')}\n` : '');
    atomicWriteText(sftOutPath, sftLines.length ? `${sftLines.join('\n')}\n` : '');
    const good = all.filter((r) => r.rating === 'good').length;
    const bad = all.filter((r) => r.rating === 'bad').length;
    return {
      ok: true,
      pairs: dpoLines.length,
      sftCount: sftLines.length,
      good,
      bad,
      exportPath: outPath,
      sftExportPath: sftOutPath,
    };
  }
}
