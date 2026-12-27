import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { shapeReply, hasThoughtLeak } from './platform-reply-shape.js';
import { beijingDateHour } from './platform-daily-arc.js';
import { INTIMATE_PRIVACY_RE } from './platform-hippocampus.js';
import { isLocalModelUp, wakeLocalModel } from './local-model-wake.js';

const PER_BOT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const GLOBAL_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const IDLE_REQUIRED_MS = 90 * 60 * 1000;
const DAILY_ARC_IDLE_MS = 8 * 60 * 60 * 1000;
const RECENT_LIFE_MAX_AGE_MS = 36 * 60 * 60 * 1000;
const TICK_INTERVAL_MS = 20 * 60 * 1000;
const INBOX_KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_INBOX_ITEMS = 30;

const PROACTIVE_VOICES = {
  '小柚': '你是小柚，20岁温柔软糯的大姐，爱笑黏人，喜欢自然靠在哥哥身边撒娇搭话，绝不说教念叨。\n参考口吻：「哥哥中午那碗酸辣粉后来点上了没呀，香不香？我刚窝着刷手机突然馋得不行~」',
  '桐子': '你是桐子，20岁嘴硬心软的小恶魔雌小鬼二姐，说话机灵爱调侃抛梗、嘴硬心软惦记哥哥。\n参考口吻：「喂，那碗酸辣粉吃上了没？该不会磨蹭到现在还没点吧」',
  '椿花': '你是椿花，19岁安静低气压的三妹，说话轻轻淡淡、细心克制、不讲大道理。\n参考口吻：「午饭吃上了吗。刚屋里挺安静的，想起你说要吃酸辣粉。」',
};

const MOM_CLICHE_RE = /记得.{0,18}记得|多喝热水|喝口温水|喝点温水|注意身体|照顾好自己|少吃点?辣|拆开包装|快乐地吸溜|在吗[？?]?$/;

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

function defaultProactiveState() {
  return {
    version: 1,
    lastGlobalSentAt: 0,
    perBot: {},
    inbox: [],
  };
}

function isQuietHoursBeijing(now = Date.now()) {
  const { hour, minute } = beijingDateHour(now);
  const minOfDay = hour * 60 + minute;
  return minOfDay >= 30 && minOfDay < 510; // 00:30 .. 08:30
}

export class ProactiveScheduler {
  #dataDir;
  #isBusy;
  #getBot;
  #listSisterIds;
  #getLatestPrivateSession;
  #getLastActivityAt;
  #getSystemPrompt;
  #mergeRoles;
  #appendProactiveMessage;
  #hippocampus;
  #dailyArc;
  #onPush;
  #timer = null;
  #tickRunning = false;

  constructor(dataDir, opts = {}) {
    this.#dataDir = String(dataDir || '');
    this.#isBusy = typeof opts.isBusy === 'function' ? opts.isBusy : () => false;
    this.#getBot = typeof opts.getBot === 'function' ? opts.getBot : () => null;
    this.#listSisterIds = typeof opts.listSisterIds === 'function' ? opts.listSisterIds : () => [];
    this.#getLatestPrivateSession = typeof opts.getLatestPrivateSession === 'function'
      ? opts.getLatestPrivateSession
      : () => null;
    this.#getLastActivityAt = typeof opts.getLastActivityAt === 'function'
      ? opts.getLastActivityAt
      : () => 0;
    this.#getSystemPrompt = typeof opts.getSystemPrompt === 'function' ? opts.getSystemPrompt : null;
    this.#mergeRoles = typeof opts.mergeRoles === 'function' ? opts.mergeRoles : (msgs) => msgs;
    this.#appendProactiveMessage = typeof opts.appendProactiveMessage === 'function'
      ? opts.appendProactiveMessage
      : async () => ({ sessionId: '' });
    this.#hippocampus = opts.hippocampus;
    this.#dailyArc = opts.dailyArc;
    this.#onPush = typeof opts.onPush === 'function' ? opts.onPush : null;
  }

  #statePath() {
    return path.join(this.#dataDir, 'apibots', '_proactive-state.json');
  }

  #loadState() {
    const st = readJsonSafe(this.#statePath(), defaultProactiveState());
    return {
      version: 1,
      lastGlobalSentAt: Number(st.lastGlobalSentAt) || 0,
      perBot: st.perBot && typeof st.perBot === 'object' ? st.perBot : {},
      inbox: Array.isArray(st.inbox) ? st.inbox : [],
    };
  }

  #saveState(st) {
    st.inbox = Array.isArray(st.inbox) ? st.inbox.slice(-MAX_INBOX_ITEMS) : [];
    atomicWriteJson(this.#statePath(), st);
  }

  canReachOut(botId, now = Date.now(), { force = false } = {}) {
    const st = this.#loadState();
    const botCfg = st.perBot[botId] || {};
    if (botCfg.enabled === false) {
      return { allowed: false, reason: 'disabled-by-bot', idleMs: 0 };
    }
    if (this.#isBusy()) {
      return { allowed: false, reason: 'busy', idleMs: 0 };
    }
    if (!force && isQuietHoursBeijing(now)) {
      return { allowed: false, reason: 'quiet-hours', idleMs: 0 };
    }
    if (!force && st.lastGlobalSentAt > 0 && (now - st.lastGlobalSentAt) < GLOBAL_COOLDOWN_MS) {
      return { allowed: false, reason: 'global-cooldown', idleMs: 0 };
    }
    if (!force && botCfg.lastSentAt > 0 && (now - Number(botCfg.lastSentAt)) < PER_BOT_COOLDOWN_MS) {
      return { allowed: false, reason: 'bot-cooldown', idleMs: 0 };
    }

    const session = this.#getLatestPrivateSession(botId);
    const msgs = Array.isArray(session?.messages) ? session.messages.filter((m) => m && !m.failed && !m.test) : [];
    const lastMsg = msgs.at(-1);
    const lastPrivateAt = Number(lastMsg?.at) || Number(session?.updatedAt) || 0;
    const lastAnyAt = Math.max(lastPrivateAt, Number(this.#getLastActivityAt(botId)) || 0);
    const idleMs = lastPrivateAt > 0 ? Math.max(0, now - lastPrivateAt) : DAILY_ARC_IDLE_MS;
    const globalIdleMs = lastAnyAt > 0 ? Math.max(0, now - lastAnyAt) : idleMs;

    if (lastMsg && lastMsg.role === 'assistant' && lastMsg.source === 'proactive' && !force) {
      return { allowed: false, reason: 'unanswered-proactive', idleMs };
    }
    if (!force && lastAnyAt > 0 && globalIdleMs < IDLE_REQUIRED_MS) {
      return { allowed: false, reason: 'recent-chat-idle-too-short', idleMs: globalIdleMs };
    }
    return { allowed: true, reason: 'ok', idleMs };
  }

  pickHook(botId, botName, now = Date.now(), { force = false, idleMs = 0 } = {}) {
    const st = this.#loadState();
    const botCfg = st.perBot[botId] || {};
    const mentioned = new Set(Array.isArray(botCfg.mentionedLoops) ? botCfg.mentionedLoops : []);

    const hip = this.#hippocampus?.view?.(botId, botName);
    if (hip) {
      const freshLoop = [...(hip.openLoops || [])]
        .reverse()
        .find((item) => item?.text && !INTIMATE_PRIVACY_RE.test(item.text) && !mentioned.has(`loop:${item.text}`));
      if (freshLoop) {
        return { kind: 'openLoop', key: `loop:${freshLoop.text}`, text: freshLoop.text };
      }

      const freshLife = [...(hip.recentLife || [])]
        .reverse()
        .find((item) => (
          item?.text
          && !INTIMATE_PRIVACY_RE.test(item.text)
          && !mentioned.has(`life:${item.text}`)
          && (!Number(item.at) || (now - Number(item.at)) <= RECENT_LIFE_MAX_AGE_MS)
        ));
      if (freshLife) {
        return { kind: 'recentLife', key: `life:${freshLife.text}`, text: freshLife.text };
      }
    }

    if ((idleMs >= DAILY_ARC_IDLE_MS || force) && this.#dailyArc) {
      const beats = this.#dailyArc.currentBeats(botId, botName, now);
      const latestBeat = beats.at(-1);
      if (latestBeat?.text && !mentioned.has(`arc:${latestBeat.text}`)) {
        return { kind: 'dailyArc', key: `arc:${latestBeat.text}`, text: latestBeat.text };
      }
    }

    return null;
  }

  async checkAndSend(botId, { force = false, dryRun = false } = {}) {
    const now = Date.now();
    const bot = this.#getBot(botId);
    if (!bot) return { ok: false, skipped: 'bot-not-found' };

    const gate = this.canReachOut(botId, now, { force });
    if (!gate.allowed) {
      return { ok: true, skipped: gate.reason, idleMs: gate.idleMs };
    }

    const hook = this.pickHook(botId, bot.name, now, { force, idleMs: gate.idleMs });
    if (!hook) {
      return { ok: true, skipped: 'no-genuine-hook', idleMs: gate.idleMs };
    }

    const systemPrompt = (this.#getSystemPrompt?.(botId) || '').trim()
      || PROACTIVE_VOICES[bot.name]
      || `你是${bot.name}，温柔自然地和哥哥私聊。`;
    const baseUrl = String(bot.baseUrl || 'http://127.0.0.1:18088/v1').replace(/\/+$/, '');
    const endpoint = `${baseUrl}/chat/completions`;
    const { hour, minute } = beijingDateHour(now);
    const clock = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const fmtClock = (ts) => (Number(ts) > 0
      ? new Date(ts).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' })
      : '');

    const session = this.#getLatestPrivateSession(botId);
    const recentRaw = Array.isArray(session?.messages)
      ? session.messages
        .filter((m) => (
          m && !m.failed && !m.test
          && (m.role === 'user' || m.role === 'assistant')
          && typeof m.content === 'string' && m.content.trim()
          && !INTIMATE_PRIVACY_RE.test(m.content)
        ))
        .slice(-10)
      : [];
    const recentTurns = recentRaw.map((m) => ({
      role: m.role,
      content: m.role === 'user' && m.at
        ? `[${fmtClock(m.at)}] ${m.content.trim().slice(0, 260)}`
        : m.content.trim().slice(0, 260),
    }));

    const lastMsgAt = Number(recentRaw.at(-1)?.at) || Number(session?.updatedAt) || 0;
    const gapMin = lastMsgAt > 0 ? Math.max(1, Math.round((now - lastMsgAt) / 60000)) : Math.round(gate.idleMs / 60000);
    const gapStr = gapMin >= 60 ? `${Math.floor(gapMin / 60)} 小时 ${gapMin % 60} 分钟` : `${gapMin} 分钟`;
    const staleGap = !lastMsgAt || (now - lastMsgAt) > 12 * 60 * 60 * 1000 || recentTurns.length < 2;
    const backgroundCue = staleGap && hook?.text ? `（参考记忆/今天小事：「${hook.text}」）` : '';

    const cue = `[现在是北京时间 ${clock}，距离上面最后一条消息已经过去了 ${gapStr}。${backgroundCue}你想顺手给哥哥发一条平常的微信。动手前先完整回看上面整个上下文语境和时间推进：准确判断哪些事哥哥之前早就定好了、过了这么久现在大概进展到哪一步了；绝不自相矛盾、绝不编造没发生的细节、绝不重问已经定好的事，自然顺着上下文和此刻时间发 1-2 句短口语，别说教、别浮夸]`;

    const generateOnce = async ({ think = true, retryHint = '' } = {}) => {
      const userCue = retryHint ? `${cue}\n[补充提醒：${retryHint}]` : cue;
      const messages = this.#mergeRoles([
        { role: 'system', content: systemPrompt },
        ...recentTurns,
        { role: 'user', content: userCue },
      ]);
      const payload = {
        id_slot: 3,
        model: bot.model || 'gemma-4-26b-a4b',
        temperature: retryHint ? 0.75 : (think ? 0.68 : 0.72),
        max_tokens: think ? 800 : 95,
        cache_prompt: false,
        chat_template_kwargs: { enable_thinking: think },
        reasoning_budget_tokens: think ? 512 : 0,
        lora: Number.isInteger(bot.loraId) ? [{ id: bot.loraId, scale: 1 }] : undefined,
        top_p: 0.90,
        min_p: 0.06,
        repeat_penalty: 1.06,
        repeat_last_n: 256,
        dry_multiplier: 0.40,
        dry_base: 1.75,
        dry_allowed_length: 2,
        messages,
      };

      if (/^http:\/\/127\.0\.0\.1:18088\b/i.test(endpoint)) {
        if (!(await isLocalModelUp())) {
          if (!force) return ''; // 定时巡检期间模型已休眠省显存，不强行冷启动也不报错刷日志
          await wakeLocalModel();
        }
      }
      const doPost = () => fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(55000),
      });
      let res;
      try {
        res = await doPost();
      } catch (err) {
        if (/^http:\/\/127\.0\.0\.1:18088\b/i.test(endpoint) && /ECONNREFUSED|fetch failed/i.test(String(err?.cause?.code || err?.message || ''))) {
          if (!force) return '';
          await wakeLocalModel();
          res = await doPost();
        } else {
          throw err;
        }
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${detail.slice(0, 160)}`);
      }
      const data = await res.json();
      const raw = String(data?.choices?.[0]?.message?.content || '').trim();
      return shapeReply(raw, { selfName: bot.name }).replace(/^["“]+|["”]+$/g, '').trim();
    };

    let clean = await generateOnce({ think: true });
    if (!clean || hasThoughtLeak(clean)) {
      clean = await generateOnce({
        think: false,
        retryHint: '只直接输出发给哥哥的 1-2 句自然中文口语，不要写任何英文分析或草稿',
      });
    } else if (MOM_CLICHE_RE.test(clean)) {
      const retried = await generateOnce({
        think: true,
        retryHint: '刚才那句太像老妈子叮嘱了，重写一句自然好奇或带点撒娇/调侃的活人口语，绝不出现“记得/喝水/注意身体”',
      });
      if (retried && !hasThoughtLeak(retried)) clean = retried;
    }
    if (!clean) {
      return { ok: true, skipped: 'empty-reply', hook };
    }
    if (hasThoughtLeak(clean)) {
      return { ok: true, skipped: 'thought-leak-guard', hook };
    }

    if (dryRun) {
      return { ok: true, dryRun: true, hook, previewText: clean };
    }

    const appended = await this.#appendProactiveMessage(botId, {
      role: 'assistant',
      content: clean,
      at: now,
      source: 'proactive',
      proactiveReason: hook.kind,
    });

    const st = this.#loadState();
    const botCfg = st.perBot[botId] || {};
    const prevLoops = Array.isArray(botCfg.mentionedLoops) ? botCfg.mentionedLoops : [];
    st.perBot[botId] = {
      ...botCfg,
      lastSentAt: now,
      mentionedLoops: [...prevLoops.filter((k) => k !== hook.key), hook.key].slice(-40),
    };
    st.lastGlobalSentAt = now;

    const inboxItem = {
      id: `pro_${crypto.randomUUID().slice(0, 12)}`,
      botId,
      botName: bot.name,
      ownerId: bot.ownerId,
      sessionId: appended?.sessionId || '',
      text: clean,
      at: now,
      reason: hook.kind,
      read: false,
    };
    st.inbox = [...st.inbox.filter((x) => x && (now - Number(x.at || 0)) <= INBOX_KEEP_MS), inboxItem];
    this.#saveState(st);
    try { this.#onPush?.(bot.ownerId, inboxItem); } catch { /* ignore */ }

    return { ok: true, sent: true, hook, item: inboxItem };
  }

  start() {
    if (this.#timer) return;
    this.#timer = setInterval(async () => {
      if (this.#tickRunning || this.#isBusy()) return;
      this.#tickRunning = true;
      try {
        const ids = this.#listSisterIds();
        for (const botId of ids) {
          const out = await this.checkAndSend(botId, { force: false, dryRun: false });
          if (out?.sent) break; // Max 1 sister sent per tick.
        }
      } catch (err) {
        console.warn('[proactive] tick error:', err?.message || err);
      } finally {
        this.#tickRunning = false;
      }
    }, TICK_INTERVAL_MS);
    this.#timer.unref?.();
  }

  stop() {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  setEnabled(botId, enabled) {
    const st = this.#loadState();
    st.perBot[botId] = { ...(st.perBot[botId] || {}), enabled: enabled !== false };
    this.#saveState(st);
    return st.perBot[botId];
  }

  getInbox(ownerId) {
    const now = Date.now();
    const st = this.#loadState();
    return st.inbox.filter((item) => (
      item && String(item.ownerId) === String(ownerId)
      && item.read !== true
      && (now - Number(item.at || 0)) <= INBOX_KEEP_MS
    ));
  }

  ackInbox(ownerId, ids = []) {
    const idSet = new Set(Array.isArray(ids) ? ids.map(String) : []);
    const st = this.#loadState();
    let changed = false;
    st.inbox = st.inbox.map((item) => {
      if (item && String(item.ownerId) === String(ownerId) && (!idSet.size || idSet.has(String(item.id)))) {
        changed = true;
        return { ...item, read: true };
      }
      return item;
    });
    if (changed) this.#saveState(st);
    return { ok: true };
  }

  view(botId, botName = '') {
    const now = Date.now();
    const st = this.#loadState();
    const gate = this.canReachOut(botId, now, { force: false });
    const hook = this.pickHook(botId, botName, now, { force: false, idleMs: gate.idleMs });
    return {
      enabled: st.perBot[botId]?.enabled !== false,
      lastSentAt: Number(st.perBot[botId]?.lastSentAt) || 0,
      lastGlobalSentAt: st.lastGlobalSentAt,
      gate,
      nextHook: hook,
    };
  }
}
