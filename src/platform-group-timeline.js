import fs from 'node:fs';
import path from 'node:path';

const QUIET_START_MIN = 23 * 60 + 45; // 23:45 Beijing time
const QUIET_END_MIN = 8 * 60 + 30;    // 08:30 Beijing time
const MIN_SLEEP_DURATION_MS = 6 * 60 * 60 * 1000; // slept at least 6h before natural wake-up

const SLEEP_CUE_RE = /(?:该睡(?:觉|了)|去睡(?:觉|吧)|先睡(?:了|啦)?|睡着了|晚安|熄灯|准备睡)/;
const INTIMATE_OR_SLEEP_RE = /(?:肉棒|阴蒂|小穴|蜜穴|后庭|屁眼|骚逼|淫水|射精|内射|高潮|潮吹|口交|足交|乳交|做爱|操我|操死|干死|好累|累死了|睡着了|先睡了|熄灯|晚安|困死了|睡衣|贴着睡|该睡(?:觉|了)|去睡(?:觉|吧))/;
const DO_NOT_DISTURB_RE = /(?:别吵|先别说话|都安静|别出声|我休息会儿|先休息一下|别闹了|去忙别的)/;
const OUTING_START_RE = /(?:出门(?:逛|玩|买|转)|去(?:商场|超市|街上|外头|外面|美食街|甜品店|奶茶店|电影院|逛街|挑东西)|我们(?:先)?去(?:逛|买|吃|挑)|玩去吧|快去早点回|逛完(?:就)?回来)/;
const PLAN_SETTLED_RE = /(?:(?:都)?回来了|到家了|回来啦|回屋了|逛完了|买好了|买回来了|拎回来|放在桌上|已经回家|吃饱回来|洗完了|先歇着)/;

function cleanSnippet(text, maxLen = 72) {
  return String(text || '')
    .replace(/（[^）]{0,60}）/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function isBeijingQuietHour(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(nowMs));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  const mins = hour * 60 + minute;
  return mins >= QUIET_START_MIN || mins < QUIET_END_MIN;
}

export function formatClockHHMM(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

function emptyGroupState() {
  return {
    lastOwnerAt: 0,
    lastBotAt: 0,
    lastAnyAt: 0,
    lastSleepAt: 0,
    lastIntimateOrSleepAt: 0,
    doNotDisturbAt: 0,
    lastBurstAt: 0,
    lastBurstReason: '',
    lastStarterId: '',
    consecutiveIdleBursts: 0,
    plan: null,
  };
}

export class GroupTimelineLedger {
  #file;
  #data = { groups: {} };

  constructor({ dataDir = '', filePath = '' } = {}) {
    this.#file = filePath || (dataDir ? path.join(dataDir, 'group-timeline-ledger.json') : '');
    if (this.#file) {
      try {
        if (fs.existsSync(this.#file)) {
          const parsed = JSON.parse(fs.readFileSync(this.#file, 'utf8').replace(/^\uFEFF/, ''));
          if (parsed && typeof parsed.groups === 'object' && parsed.groups) {
            this.#data.groups = parsed.groups;
          }
        }
      } catch {
        this.#data = { groups: {} };
      }
    }
  }

  #ensure(groupKey) {
    const key = String(groupKey || 'default');
    if (!this.#data.groups[key] || typeof this.#data.groups[key] !== 'object') {
      this.#data.groups[key] = emptyGroupState();
    }
    return this.#data.groups[key];
  }

  #save() {
    if (!this.#file) return;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(this.#file, JSON.stringify(this.#data, null, 2), 'utf8');
    } catch { /* best-effort persistence */ }
  }

  getGroup(groupKey) {
    return this.#ensure(groupKey);
  }

  observeMessage(groupKey, entry = {}, { isSeed = false } = {}) {
    const text = String(entry?.text || '').trim();
    if (!text) return null;
    const at = Number(entry?.at || 0) || Date.now();
    const role = entry?.role === 'human' ? 'human' : 'bot';
    const g = this.#ensure(groupKey);
    const prevAnyAt = g.lastAnyAt || 0;
    const isOutOfOrderSeed = isSeed || (prevAnyAt > 0 && at < prevAnyAt - 1000);

    if (role === 'human') {
      if (at > g.lastOwnerAt) {
        g.lastOwnerAt = at;
        if (!isSeed) g.consecutiveIdleBursts = 0;
      }
      if (DO_NOT_DISTURB_RE.test(text) && at >= g.doNotDisturbAt) {
        g.doNotDisturbAt = at;
      }
    } else if (at > g.lastBotAt) {
      g.lastBotAt = at;
    }
    if (at > g.lastAnyAt) g.lastAnyAt = at;
    if (SLEEP_CUE_RE.test(text) && at > (g.lastSleepAt || 0)) {
      g.lastSleepAt = at;
    }

    if ((entry?.mode === 'intimate' || INTIMATE_OR_SLEEP_RE.test(text)) && at >= g.lastIntimateOrSleepAt) {
      g.lastIntimateOrSleepAt = at;
      if (g.plan && g.plan.status === 'active' && !isOutOfOrderSeed) {
        g.plan.status = 'settled';
        g.plan.settledAt = at;
      }
    }

    if (!INTIMATE_OR_SLEEP_RE.test(text)) {
      if (PLAN_SETTLED_RE.test(text) && g.plan && g.plan.status === 'active' && at >= g.plan.startedAt) {
        g.plan.status = 'settled';
        g.plan.settledAt = at;
        const sum = cleanSnippet(text, 64);
        if (sum) {
          g.plan.milestones.push({ at, actorName: String(entry?.senderName || ''), summary: sum });
          g.plan.milestones = g.plan.milestones.slice(-3);
        }
      } else if (OUTING_START_RE.test(text)) {
        const recentSamePlan = g.plan
          && g.plan.status === 'active'
          && Math.abs(at - g.plan.startedAt) <= 10 * 60 * 1000;
        const snippet = cleanSnippet(text, 68);
        if (recentSamePlan) {
          if (snippet && !g.plan.summary.includes(snippet.slice(0, 12)) && g.plan.summary.length < 70) {
            g.plan.summary = cleanSnippet(`${g.plan.summary}；${snippet}`, 96);
          }
        } else if (!g.plan || at >= g.plan.startedAt) {
          g.plan = {
            id: `plan_${at}`,
            startedAt: at,
            settledAt: 0,
            lastMilestoneAt: 0,
            milestoneCount: 0,
            status: 'active',
            summary: snippet,
            milestones: [],
          };
        }
      }
    }

    if (!isOutOfOrderSeed) this.#save();
    return g;
  }

  seedTimeline(groupKey, entries = []) {
    if (!Array.isArray(entries)) return;
    const sorted = [...entries].sort((a, b) => (Number(a?.at || 0) - Number(b?.at || 0)));
    for (const item of sorted) this.observeMessage(groupKey, item, { isSeed: true });
    this.#save();
  }

  recordProactiveMessage(groupKey, entry = {}, { reason = 'chatter', isMilestonePrimary = false } = {}) {
    const g = this.#ensure(groupKey);
    const text = String(entry?.text || '').trim();
    const at = Number(entry?.at || 0) || Date.now();
    if (at >= g.lastBotAt) g.lastBotAt = at;
    if (at >= g.lastAnyAt) g.lastAnyAt = at;

    if (reason === 'milestone' && g.plan && g.plan.status === 'active') {
      if (isMilestonePrimary) {
        g.plan.milestoneCount += 1;
        g.plan.lastMilestoneAt = at;
      }
      if (text) {
        g.plan.milestones.push({
          at,
          actorName: String(entry?.senderName || ''),
          summary: cleanSnippet(text, 68),
        });
        g.plan.milestones = g.plan.milestones.slice(-3);
      }
      if (PLAN_SETTLED_RE.test(text) || g.plan.milestoneCount >= 2) {
        g.plan.status = 'settled';
        g.plan.settledAt = at;
      }
    }
    this.#save();
  }

  markBurstCompleted(groupKey, { reason = 'chatter', starterId = '', at = Date.now(), aborted = false } = {}) {
    const g = this.#ensure(groupKey);
    g.lastBurstAt = at;
    g.lastBurstReason = reason;
    if (starterId) g.lastStarterId = String(starterId);
    if (!aborted && reason === 'chatter') {
      g.consecutiveIdleBursts += 1;
    }
    this.#save();
  }

  evaluateProactiveTrigger(groupKey, nowMs = Date.now(), {
    respectQuietHours = true,
    milestone1WaitMs = 22 * 60 * 1000,
    milestone2WaitMs = 35 * 60 * 1000,
    idleChatterWaitMs = 65 * 60 * 1000,
    burstCooldownMs = 60 * 60 * 1000,
    intimateCooldownMs = 3 * 60 * 60 * 1000,
    maxOwnerAwayMs = 16 * 60 * 60 * 1000,
  } = {}) {
    if (respectQuietHours && isBeijingQuietHour(nowMs)) return null;
    const g = this.#ensure(groupKey);
    if (g.doNotDisturbAt > 0 && (nowMs - g.doNotDisturbAt) < 2 * 60 * 60 * 1000) return null;
    if (g.lastIntimateOrSleepAt > 0 && (nowMs - g.lastIntimateOrSleepAt) < intimateCooldownMs) return null;
    if (g.lastBurstAt > 0 && (nowMs - g.lastBurstAt) < burstCooldownMs) return null;

    const plan = g.plan;
    if (plan && plan.status === 'active' && plan.startedAt > 0 && (nowMs - plan.startedAt) > 3 * 60 * 60 * 1000) {
      plan.status = 'settled';
      plan.settledAt = nowMs;
      this.#save();
    }
    if (plan && plan.status === 'active' && plan.milestoneCount < 2) {
      const anchor = Math.max(plan.lastMilestoneAt || 0, plan.startedAt || 0, g.lastAnyAt || 0);
      const waitMs = plan.milestoneCount === 0 ? milestone1WaitMs : milestone2WaitMs;
      if (anchor > 0 && (nowMs - anchor) >= waitMs) {
        return {
          reason: 'milestone',
          milestoneIndex: plan.milestoneCount + 1,
          isReturnPhase: plan.milestoneCount >= 1,
          elapsedMs: nowMs - (plan.startedAt || anchor),
          lastStarterId: g.lastStarterId || '',
          plan,
        };
      }
    }

    const putToSleep = (g.lastSleepAt || 0) > 0 && (g.lastSleepAt || 0) >= (g.lastOwnerAt || 0);
    const sleepBlocked = putToSleep && (nowMs - g.lastSleepAt) < MIN_SLEEP_DURATION_MS;
    if (
      !sleepBlocked
      && g.lastOwnerAt > 0
      && (nowMs - g.lastOwnerAt) <= maxOwnerAwayMs
      && g.lastAnyAt > 0
      && (nowMs - g.lastAnyAt) >= idleChatterWaitMs
      && g.consecutiveIdleBursts < 1
    ) {
      return {
        reason: 'chatter',
        naturalWake: putToSleep,
        elapsedMs: nowMs - g.lastAnyAt,
        lastStarterId: g.lastStarterId || '',
        plan: plan || null,
      };
    }

    return null;
  }

  formatPromptNote(groupKey, nowMs = Date.now()) {
    const g = this.#ensure(groupKey);
    const p = g.plan;
    if (!p || !p.startedAt) return '';
    const ageMs = Math.max(0, nowMs - p.startedAt);
    if (ageMs < 8 * 60 * 1000) return '';
    const startClock = formatClockHHMM(p.startedAt);
    const mins = Math.round(ageMs / 60000);
    if (p.status === 'active' && ageMs <= 4 * 60 * 60 * 1000) {
      const latest = p.milestones.length ? p.milestones[p.milestones.length - 1] : null;
      const latestPart = latest
        ? `；最新已知动态（${formatClockHHMM(latest.at)}）：“${latest.summary}”`
        : '；目前为止群里还没有人发过后续买完或回家的消息';
      return `[共同日程备忘：${startClock} 提到过「${p.summary}」，距当时已过去约 ${mins} 分钟${latestPart}。按真实经过的时间自然顺延进度或说明快逛完回来了，绝不假装还在刚出发那一秒，也不要编造未发生过的大事]`;
    }
    if (p.status === 'settled' && p.settledAt > 0 && (nowMs - p.settledAt) <= 2 * 60 * 60 * 1000) {
      return `[共同日程备忘：${startClock} 那趟「${p.summary}」已于 ${formatClockHHMM(p.settledAt)} 前后结束收尾，别再当成刚准备出门或还没去]`;
    }
    return '';
  }
}
