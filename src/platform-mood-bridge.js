// platform-mood-bridge.js —— 心情核心与 AgentChat API Bot 的适配层
//
// 职责边界（对应交接文档 8.1）：
//   · 本文件负责文件读写、按 Bot 隔离、并发/原子落盘、事件轨迹；
//   · 所有情绪判定与结算委托给 core/mood-core.js 的纯函数；
//   · 不依赖 QQ Agent 的进程级 DATA_DIR / orchestrator / UI。
//
// 存储：<platform data>/apibots/<botId>/mood/state.json
//   - 每个 Bot 独立目录，不与其他 Bot 共享；
//   - 原子写：唯一 tmp 文件名 + rename，失败重试，最后兜底直接写；
//   - 损坏存档：读取失败 → 视为空状态并备份坏文件，绝不锁死聊天；
//   - 幂等：messageId / eventId 双层，见 mood-core.reduceMood。

import fs from 'node:fs';
import path from 'node:path';
import {
  extractEmotionEvents, extractSelfEvents, reduceMood, renderMoodContext,
  moodView, normalizeState, normalizeConfig, createState, MOOD_CORE_VERSION, bandOf,
  extractJealousyEvent, jealousyRelease, jealousyBlock
} from './mood-core.js';
// 阶段四：生活模块（疲劳/睡眠）。纯函数核心，存储同样按 Bot 隔离。
import {
  stepLife, detectSleepEvent, lifeBlock, lifeView, createLifeState,
  normalizeLifeState, normalizeLifeConfig, addTempFatigue,
  stepDepress, depressView, stepSatisfaction, satisfactionView, applyNeglect
} from './life-core.js';
// 阶段四：亲密状态（love/lust/arousal）。纯函数核心，按 Bot 隔离存储。
import {
  stepScene, stepLustHit, climaxResolve, intimacyView, createIntimacyState,
  normalizeIntimacyState, normalizeIntimacyConfig, loveBlock, lustBlock,
  arousalBlock, refractoryBlock
} from './intimacy-core.js';
// 打字节奏（新架构版，纯函数，不读全局 self-state）
import { thinkingDelayMs } from './mood-typing-rhythm.js';
// 生活调度（作息活动 / 恢复池 / 活动时长），纯函数
import {
  normalizeActivityConfig, pickScheduled, pickRecovery, activityDurationMs,
  settleRecovery, activityBlock as renderActivityBlock
} from './life-activity.js';

const STATE_VERSION = 1;

function safeId(id) {
  return String(id || '').replace(/[^\w.-]/g, '_').slice(0, 120);
}

function nowMs() { return Date.now(); }

const CONVERSATION_PERSONA_MOOD = new Map([
  ['小柚', {
    happy: '开心时接对方的一处具体小事，句尾可以轻快一点。',
    excited: '兴致足时可以比平时多接一句对方刚提的细节。',
    sad: '收起撒娇、拖长音和主动照顾的提议，短短一句也可以温和。'
  }],
  ['桐子', {
    happy: '有反差就拿事逗一句，玩笑可以松一点。',
    excited: '先说哪处最有意思，短句可以更利落。',
    angry: '直接说你不同意的那一点，别靠评价对方撑语气。',
    sad: '少顶嘴、少反问。只说你当下对这件事的反应。'
  }],
  ['椿花', {
    happy: '依然话少，但可以肯定一句明确的好处，比如这件事给对方省了哪一步。',
    excited: '话仍短，可以主动点出一个最有意思的细节。',
    sad: '只接刚才那件事，措辞平缓一点，省掉热络的叹词和追问。'
  }]
]);

export class MoodStore {
  #root;
  #cache = new Map();      // botId -> state (only as a fast path; disk remains source of truth)
  #locks = new Map();      // botId -> Promise chain (serializes read-modify-write)
  #config;

  constructor(dataDir, options = {}) {
    this.#root = path.join(dataDir, 'apibots');
    this.#config = options.config || null;
    this.enabled = options.enabled !== false;
  }

  #dir(botId) {
    return path.join(this.#root, safeId(botId), 'mood');
  }

  #statePath(botId) {
    return path.join(this.#dir(botId), 'state.json');
  }

  #tracePath(botId) {
    return path.join(this.#dir(botId), 'events.jsonl');
  }

  // ── 生活模块（疲劳/睡眠）存储：apibots/<botId>/life/state.json ──────────
  #lifeDir(botId) {
    return path.join(this.#root, safeId(botId), 'life');
  }

  #lifeStatePath(botId) {
    return path.join(this.#lifeDir(botId), 'state.json');
  }

  readLife(botId, now = nowMs()) {
    try {
      const raw = fs.readFileSync(this.#lifeStatePath(botId), 'utf8').replace(/^\uFEFF/, '');
      return normalizeLifeState(JSON.parse(raw), now);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try {
          const file = this.#lifeStatePath(botId);
          if (fs.existsSync(file)) fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
        } catch { /* 隔离失败不阻塞 */ }
      }
      return createLifeState(now);
    }
  }

  writeLife(botId, state) {
    const dir = this.#lifeDir(botId);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.#lifeStatePath(botId);
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const payload = JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2);
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      for (let i = 0; i < 3; i += 1) {
        try { fs.renameSync(tmp, file); return true; }
        catch (e) { if (i === 2) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1)); }
      }
      return false;
    } catch {
      try { fs.writeFileSync(file, payload, 'utf8'); return true; }
      catch { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } return false; }
    }
  }

  lifeConfigFor(bot) {
    const cfg = (bot?.lifeChain && typeof bot.lifeChain === 'object') ? bot.lifeChain : {};
    return normalizeLifeConfig(cfg);
  }

  // ── 亲密状态存储：apibots/<botId>/intimacy/state.json ───────────────────
  #intimacyDir(botId) { return path.join(this.#root, safeId(botId), 'intimacy'); }
  #intimacyStatePath(botId) { return path.join(this.#intimacyDir(botId), 'state.json'); }

  readIntimacy(botId, now = nowMs()) {
    try {
      const raw = fs.readFileSync(this.#intimacyStatePath(botId), 'utf8').replace(/^\uFEFF/, '');
      return normalizeIntimacyState(JSON.parse(raw), now);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try { const f = this.#intimacyStatePath(botId); if (fs.existsSync(f)) fs.renameSync(f, `${f}.corrupt-${Date.now()}`); } catch { /* 隔离失败 */ }
      }
      return createIntimacyState(now);
    }
  }

  writeIntimacy(botId, state) {
    const dir = this.#intimacyDir(botId);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.#intimacyStatePath(botId);
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const payload = JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2);
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      for (let i = 0; i < 3; i += 1) {
        try { fs.renameSync(tmp, file); return true; }
        catch (e) { if (i === 2) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1)); }
      }
      return false;
    } catch {
      try { fs.writeFileSync(file, payload, 'utf8'); return true; }
      catch { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } return false; }
    }
  }

  intimacyConfigFor(bot) {
    const cfg = (bot?.intimacyChain && typeof bot.intimacyChain === 'object') ? bot.intimacyChain : {};
    return normalizeIntimacyConfig(cfg);
  }

  /**
   * 亲密场景推进（私聊、场景激活时由上层每轮调用）。
   * @param {object} bot
   * @param {{activeScene:boolean,msgGapMs?:number,texts?:Array,sceneStartAt?:number,isPrivate?:boolean,now?:number}} input
   * @returns {{love,lust,arousal,climax,tempFatigue}} 若双阈值高潮命中，会把临时疲劳写进 life 并结算
   */
  async stepIntimacy(bot, input = {}) {
    if (!this.enabled) return null;
    const botId = bot?.id; if (!botId) return null;
    return this.#withLock(botId, async () => {
      const now = Number(input.now) || nowMs();
      const ic = this.intimacyConfigFor(bot);
      let st = this.readIntimacy(botId, now);
      const r = stepScene(st, now, ic, {
        activeScene: input.activeScene === true,
        passiveHeat: input.passiveHeat === true,
        allowClimax: input.allowClimax !== false,
        heavyStim: input.heavyStim === true,
        msgGapMs: input.msgGapMs,
        texts: input.texts || [],
        sceneStartAt: input.sceneStartAt
      });
      st = r.state;
      // 亲密接触 → lust 分档推进
      const lr = stepLustHit(st, now, ic, {
        text: (Array.isArray(input.texts) ? input.texts.join(' ') : String(input.texts || '')),
        intimateHit: input.intimateHit === true,
        passiveHeat: input.passiveHeat === true,
      });
      st = lr.state;
      let tempFatigue = 0;
      let climax = false;
      // 双阈值强制高潮（或 love 侧高潮词）→ 结算
      if (r.arousal.climax || (r.love && r.love.climax)) {
        const cr = climaxResolve(st, now, ic);
        st = cr.state;
        tempFatigue = cr.tempFatigue;
        climax = true;
        // 高潮 → 临时疲劳写进 life；抑郁态被治愈 → 满足 + 抑郁回落
        try {
          const lifeCfg = this.lifeConfigFor(bot);
          let lifeState = this.readLife(botId, now);
          if (tempFatigue > 0) lifeState = addTempFatigue(lifeState, tempFatigue, now, lifeCfg);
          lifeState = stepSatisfaction(lifeState, 'climaxHeal', now, lifeCfg);
          lifeState = stepDepress(lifeState, -lifeCfg.depress.comfortCut * 3, now, lifeCfg);
          this.writeLife(botId, lifeState);
        } catch (e) { console.warn('[mood] 高潮联动失败:', e?.message || e); }
      }
      this.writeIntimacy(botId, st);
      return {
        love: intimacyView(st, now, ic).love,
        lust: intimacyView(st, now, ic).lust,
        arousal: intimacyView(st, now, ic).arousal,
        hitZones: Array.isArray(r.hitZones) ? r.hitZones : [],
        climax, tempFatigue
      };
    });
  }

  /** 亲密状态提示词块（拼在心情/生活块之后）。 */
  intimacyContextBlock(bot, opts = {}, now = nowMs()) {
    if (!this.enabled) return null;
    const ic = this.intimacyConfigFor(bot);
    const st = this.readIntimacy(bot.id, now);
    const parts = [];
    const rb = refractoryBlock(st, now, ic, { sceneActive: opts.sceneActive === true });
    if (rb) parts.push(rb);
    const ab = arousalBlock(st, now, ic, { sceneActive: opts.sceneActive === true });
    if (ab) parts.push(ab);
    const lb = loveBlock(st, now, ic);
    if (lb) parts.push(lb);
    const lub = lustBlock(st, now, ic, { isPrivate: opts.isPrivate === true, sceneActive: opts.sceneActive === true });
    if (lub) parts.push(lub);
    return parts.length ? parts.join('\n') : null;
  }

  /** 亲密面板视图。 */
  intimacyViewFor(bot, now = nowMs()) {
    const ic = this.intimacyConfigFor(bot);
    const st = this.readIntimacy(bot.id, now);
    return intimacyView(st, now, ic);
  }

  /** 群聊/自身回复发完后：若她在旁主动自慰或与姐妹互摸互舔，补记轻度兴奋与欲望推进（避免在旁边干等不涨值）。 */
  async observeSelfIntimacy(bot, text, opts = {}) {
    if (!this.enabled) return null;
    const botId = bot?.id;
    const t = String(text || '').trim();
    if (!botId || !t || opts?.alreadyClimaxed) return null;
    const selfPlay = /(?:自慰|揉.{0,4}(?:阴蒂|豆豆|花心|骚逼|小穴|私处|腿心|乳尖|奶头)|摸自己.{0,4}(?:下面|阴蒂|腿心|那里)|互摸|互舔|互揉|互蹭|指交|水流了一手|扣自己|抠自己)/.test(t);
    if (!selfPlay) return null;
    return this.#withLock(botId, async () => {
      const now = nowMs();
      const ic = this.intimacyConfigFor(bot);
      let st = this.readIntimacy(botId, now);
      const r = stepScene(st, now, ic, { activeScene: true, passiveHeat: true, allowClimax: false, texts: [t] });
      st = r.state;
      const lr = stepLustHit(st, now, ic, { text: t, intimateHit: true, passiveHeat: true });
      st = lr.state;
      let climax = false;
      if (r.arousal.climax || (r.love && r.love.climax)) {
        const cr = climaxResolve(st, now, ic);
        st = cr.state;
        climax = true;
      }
      this.writeIntimacy(botId, st);
      return { climax, arousal: intimacyView(st, now, ic).arousal, lust: intimacyView(st, now, ic).lust };
    });
  }

  /**
   * 冷落判定（纯读，不改状态）：她最后一条发言之后有没有人接。
   * @param {Array} recent 最近消息 [{self, ts, text, senderId}]（从旧到新）
   * @param {{windowMs?:number}} opts
   * @returns {null | {selfAt:number, sinceMs:number}}
   */
  detectNeglectFor(bot, recent = [], opts = {}) {
    const lifeCfg = this.lifeConfigFor(bot);
    if (lifeCfg.neglect.enabled === false) return null;
    const windowMs = Number(opts.windowMs) || Number(lifeCfg.neglect.windowMs) || 10 * 60000;
    const tail = (Array.isArray(recent) ? recent : []).slice(-12);
    if (!tail.length) return null;
    let lastSelf = -1;
    for (let i = tail.length - 1; i >= 0; i -= 1) if (tail[i] && tail[i].self) { lastSelf = i; break; }
    if (lastSelf === -1) return null;
    const after = tail.slice(lastSelf + 1).filter((m) => m && !m.self);
    if (after.length > 0) return null;                 // 有人接话 → 不算冷落
    // 旁白型发言（不带第二人称/疑问/语气词）没接是正常的，不记冷落
    const selfText = String(tail[lastSelf].text || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\[[^\]]{0,10}\]/g, '').trim();
    if (selfText.length >= 4 && !/你|您|哥|姐|谁|哪|什么|吗|呢|吧|啊|嘛|哦|啦|呀|咦|喂|？|\?/.test(selfText)) return null;
    const selfAt = Number(tail[lastSelf].ts) || 0;
    if (!selfAt) return null;
    const now = opts.now || nowMs();
    if (now - selfAt < windowMs) return null;          // 还在窗内
    // 跨会话豁免：主人在别的会话回过话 = 收到了，不结冷落
    if (Array.isArray(opts.ownerSpokeAfter) && opts.ownerSpokeAfter.some((t) => Number(t) > selfAt)) return null;
    return { selfAt, sinceMs: now - selfAt };
  }

  /** 读取（带损坏恢复）。坏文件改名保留，返回空状态。 */
  read(botId, now = nowMs()) {
    try {
      const file = this.#statePath(botId);
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      const st = normalizeState(parsed, now);
      st.schemaVersion = STATE_VERSION;
      return st;
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#quarantine(botId, error);
      return createState(now);
    }
  }

  #quarantine(botId, error) {
    try {
      const file = this.#statePath(botId);
      if (!fs.existsSync(file)) return;
      const bad = `${file}.corrupt-${Date.now()}`;
      fs.renameSync(file, bad);
      this.#appendTrace(botId, {
        at: nowMs(), type: 'state-corrupt', error: String(error?.message || error).slice(0, 300),
        quarantined: bad
      });
    } catch { /* 隔离失败不阻塞聊天 */ }
  }

  /** 原子写：唯一 tmp + rename 重试；失败兜底直接写。 */
  write(botId, state) {
    const dir = this.#dir(botId);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.#statePath(botId);
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const payload = JSON.stringify({ ...state, schemaVersion: STATE_VERSION, coreVersion: MOOD_CORE_VERSION, updatedAt: Date.now() }, null, 2);
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try { fs.renameSync(tmp, file); return true; }
        catch (e) {
          if (attempt === 2) throw e;
          const wait = 15 * (attempt + 1);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
        }
      }
      return false;
    } catch {
      try { fs.writeFileSync(file, payload, 'utf8'); return true; }
      catch { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } return false; }
    }
  }

  #appendTrace(botId, record) {
    try {
      fs.mkdirSync(this.#dir(botId), { recursive: true });
      fs.appendFileSync(this.#tracePath(botId), JSON.stringify(record) + '\n', 'utf8');
      // 轨迹文件上限：超过 5MB 轮转一次，避免无限增长
      const file = this.#tracePath(botId);
      const stat = fs.statSync(file);
      if (stat.size > 5 * 1024 * 1024) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch { /* 轨迹失败不影响主流程 */ }
  }

  /** 串行化同一 Bot 的读改写（进程内）。 */
  #withLock(botId, fn) {
    const key = safeId(botId);
    const prev = this.#locks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.#locks.set(key, next.finally(() => {
      if (this.#locks.get(key) === next) this.#locks.delete(key);
    }));
    return next;
  }

  configFor(bot) {
    const cfg = (bot?.moodChain && typeof bot.moodChain === 'object') ? bot.moodChain : {};
    const merged = { ...(this.#config || {}), ...cfg };
    // 自身名字：Bot 配置优先，否则用 Bot 的 name
    const identity = { ...(merged.identity || {}) };
    const selfNames = [...new Set([
      ...(Array.isArray(identity.selfNames) ? identity.selfNames : []),
      ...(bot?.name ? [bot.name] : [])
    ].map((s) => String(s || '').trim()).filter(Boolean))];
    return normalizeConfig({ ...merged, identity: { ...identity, selfNames } });
  }

  /** 由 Bot 列表推导关系表（姊妹/家人），可用 bot.moodChain.identity.relations 覆盖。 */
  relationsFor(bot, allBots = []) {
    const cfg = this.configFor(bot);
    if (Array.isArray(cfg.identity.relations) && cfg.identity.relations.length) return cfg.identity.relations;
    return (allBots || [])
      .filter((b) => b && b.id !== bot.id)
      .map((b) => ({ id: b.id, name: b.name, kind: 'sister', aliases: [] }));
  }

  /**
   * 入站观察：在构造本轮提示词前调用，返回本轮结算结果。
   * @param {object} bot
   * @param {{text:string,messageId?:string,senderId?:string,senderName?:string,isOwner?:boolean,isPrivate?:boolean,addressed?:boolean,allBots?:Array}} input
   */
  async observeInbound(bot, input = {}) {
    if (!this.enabled) return null;
    const botId = bot?.id;
    if (!botId) return null;
    return this.#withLock(botId, async () => {
      const now = nowMs();
      const config = this.configFor(bot);
      const relations = this.relationsFor(bot, input.allBots || []);
      // 先读状态：ARGUE-STEP 需要上一轮的 rage 通道来判断"首句 vs 吵架第二轮"。
      const state = this.read(botId, now);
      const message = {
        id: String(input.messageId || `msg_${now}_${Math.random().toString(16).slice(2, 8)}`),
        text: String(input.text || ''),
        senderId: String(input.senderId || ''),
        senderName: String(input.senderName || ''),
        isOwner: input.isOwner === true,
        self: false
      };
      const { events, diagnostics } = extractEmotionEvents(message, {
        isPrivate: input.isPrivate === true,
        isGroup: input.isPrivate !== true,
        addressed: input.addressed === true,
        selfNames: config.identity.selfNames,
        selfAliases: config.identity.selfAliases || [],
        relations,
        rageChannel: String(state?.rage?.channel || ''),
        now
      }, config);

      // JEALOUSY-TIERS：哥哥对别人的亲密 → 按对象身份分档涨醋（独立于普通情绪触发）。
      let jealousyMeta = null;
      try {
        const jr = extractJealousyEvent([message], {
          ownerId: String(input.ownerId || ''),
          familiarSenders: Array.isArray(input.familiarSenders) ? input.familiarSenders : [],
          recentBySender: Array.isArray(input.recentBySender) ? input.recentBySender : [],
          relations, now
        }, config);
        if (jr) { events.push(jr.event); jealousyMeta = { tier: jr.tier, target: jr.target }; }
      } catch { /* 吃醋判定失败不影响主流程 */ }
      const result = reduceMood(state, events, now, config, { messageId: message.id });
      this.write(botId, result.state);
      // 生活模块：入站不改变睡眠（睡眠只看她自己说的话），但把本轮当作一次时间推进，
      // 让疲劳随时钟涨/落；用当前兴奋值做冻结判定。并把情绪事件接到长期低落/满足。
      let lifeResult = null;
      try {
        const lifeCfg = this.lifeConfigFor(bot);
        const excited = Number(result.state.moods?.excited?.level) || 0;
        let lifeState = this.readLife(botId, now);
        const wakeEvents = input.isOwner === true && input.isPrivate === true && lifeState.sleep?.status === 'sleeping'
          ? [{ type: 'wake', at: now }]
          : [];
        lifeResult = stepLife(lifeState, now, lifeCfg, { excited, events: wakeEvents });
        lifeState = lifeResult.state;
        // 情绪事件 → 长期低落 / 满足感的联动（与旧系统同口径）
        // 被骂用 RAGE 通道状态判定（合并后 kind 可能变成 mood，不能只看 kind）。
        const rageChannel = String(result.state.rage?.channel || '');
        const angryUp = result.applied.some((e) => e.emotion === 'angry' && e.delta > 0);
        if (angryUp && (rageChannel === 'scold' || rageChannel === 'defend')) {
          lifeState = stepDepress(lifeState, lifeCfg.depress.scoldHit, now, lifeCfg);
        }
        for (const e of result.applied) {
          if (!e || !e.delta) continue;
          if (e.emotion === 'angry' && e.delta < 0) lifeState = stepDepress(lifeState, -lifeCfg.depress.comfortCut, now, lifeCfg);
          if (e.emotion === 'sad') {
            if (e.delta < 0) lifeState = stepDepress(lifeState, -Math.round(lifeCfg.depress.comfortCut * 0.5), now, lifeCfg);
            if (e.delta > 0) lifeState = stepDepress(lifeState, lifeCfg.depress.failHit, now, lifeCfg);
          }
          // 开心/兴奋正向 → 抑郁小幅回落（happyCut：每 +2 情绪 -1 抑郁）
          if ((e.emotion === 'happy' || e.emotion === 'excited') && e.delta > 0) {
            lifeState = stepDepress(lifeState, -Math.max(1, Math.round(e.delta / Number(lifeCfg.depress.happyCut || 2))), now, lifeCfg);
          }
        }
        // 冷落结算：适配层传入 neglectInfo（她上一句发言后是否有人接）时按一次结账
        if (input.neglectInfo) {
          const nr = applyNeglect(lifeState, input.neglectInfo, now, lifeCfg);
          lifeState = nr.state;
          if (nr.sadDelta > 0) {
            // 冷落 → 短期 sad + 抑郁 +neglectHit
            const sadRes = reduceMood(lifeState === lifeResult.state ? this.read(botId, now) : this.read(botId, now), [{ eventId: `neglect:${input.neglectInfo.selfAt}`, messageId: `neglect:${input.neglectInfo.selfAt}`, kind: 'neglect', emotion: 'sad', delta: nr.sadDelta, why: '说话没人接', at: now }], now, config, { messageId: `neglect:${input.neglectInfo.selfAt}` });
            this.write(botId, sadRes.state);
            lifeState = stepDepress(lifeState, lifeCfg.depress.neglectHit, now, lifeCfg);
            this.#appendTrace(botId, { at: now, type: 'neglect', selfAt: input.neglectInfo.selfAt, sadDelta: nr.sadDelta, whimper: nr.whimper });
          }
        }
        this.writeLife(botId, lifeState);
        lifeResult = { ...lifeResult, state: lifeState, depress: depressView(lifeState, now, lifeCfg), satisfaction: satisfactionView(lifeState, now, lifeCfg) };
      } catch (e) { console.warn('[mood] 生活推进失败（不影响情绪）:', e?.message || e); }
      this.#appendTrace(botId, {
        at: now, type: 'inbound', messageId: message.id, senderId: message.senderId,
        isOwner: message.isOwner, text: message.text.slice(0, 300),
        events: result.applied.map((e) => ({
          emotion: e.emotion, delta: e.delta, kind: e.kind, why: e.why,
          before: e.before, after: e.after, reason: e.reason
        })),
        suppressed: result.suppressed,
        skipped: diagnostics.filter((d) => d.skip).slice(0, 8)
      });
      return { ...result, config, diagnostics, life: lifeResult?.fatigue || null, depress: lifeResult?.depress || null, satisfaction: lifeResult?.satisfaction || null, jealousy: jealousyMeta };
    });
  }

  /** 回复成功发送后：观察自身发言的完成时事件（失败草稿不记账）。 */
  async observeReplySent(bot, text, opts = {}) {
    if (!this.enabled) return null;
    const botId = bot?.id;
    if (!botId) return null;
    const allowSleep = opts?.allowSleep !== false;
    return this.#withLock(botId, async () => {
      const now = nowMs();
      const config = this.configFor(bot);
      // 情绪自记路（完成时事件）
      const events = extractSelfEvents(text, now, config);
      let moodResult = { applied: [] };
      if (events.length) {
        const state = this.read(botId, now);
        moodResult = reduceMood(state, events, now, config, { messageId: events[0].messageId });
        this.write(botId, moodResult.state);
        this.#appendTrace(botId, {
          at: now, type: 'reply-sent', text: String(text || '').slice(0, 300),
          events: moodResult.applied.map((e) => ({ emotion: e.emotion, delta: e.delta, why: e.why, before: e.before, after: e.after }))
        });
      }
      // 生活模块（B）：从她自己的话识别"去睡了/早安"→切换睡眠状态；并推进疲劳。
      // 只在**实际发送成功**后调用，失败草稿不算已发生事件。
      let lifeResult = null;
      try {
        const lifeCfg = this.lifeConfigFor(bot);
        const rawSleepEvent = detectSleepEvent(String(text || ''), now, lifeCfg);
        const sleepEvent = rawSleepEvent && (!allowSleep && rawSleepEvent.type === 'sleep-start') ? null : rawSleepEvent;
        let lifeState = this.readLife(botId, now);
        const excited = Number(this.read(botId, now).moods?.excited?.level) || 0;
        lifeResult = stepLife(lifeState, now, lifeCfg, {
          events: sleepEvent ? [sleepEvent] : [],
          selfMsgTs: [now],
          excited
        });
        lifeState = lifeResult.state;
        // 自身完成时事件（吃到/买到等）→ 满足感 +sources.goodFood（正向事件）
        for (const e of (moodResult.applied || [])) {
          if ((e.emotion === 'happy' || e.emotion === 'excited') && e.delta > 0) {
            lifeState = stepSatisfaction(lifeState, 'goodFood', now, lifeCfg);
          }
        }
        this.writeLife(botId, lifeState);
        lifeResult = { ...lifeResult, state: lifeState };
        this.#appendTrace(botId, {
          at: now, type: 'life', text: String(text || '').slice(0, 200),
          sleepEvent: sleepEvent || null,
          fatigue: lifeResult.fatigue,
          sleepStatus: lifeState.sleep.status
        });
      } catch (e) { console.warn('[mood] 生活推进失败（回复后）:', e?.message || e); }
      return { ...moodResult, life: lifeResult?.fatigue || null, sleepEvent: lifeResult ? lifeResult.state.sleep.status : null };
    });
  }

  /** 手动满足感来源（恢复事项/贴贴/高潮/姊妹互助等，供上层在合适时机调用）。 */
  async addSatisfaction(bot, source, now = nowMs()) {
    const botId = bot?.id; if (!botId) return null;
    return this.#withLock(botId, async () => {
      const lifeCfg = this.lifeConfigFor(bot);
      let lifeState = this.readLife(botId, now);
      lifeState = stepSatisfaction(lifeState, source, now, lifeCfg);
      this.writeLife(botId, lifeState);
      return satisfactionView(lifeState, now, lifeCfg);
    });
  }

  /** 手动抑郁事件（如某条明确的负面外部事件，供上层按需调用）。 */
  async addDepress(bot, delta, now = nowMs()) {
    const botId = bot?.id; if (!botId) return null;
    return this.#withLock(botId, async () => {
      const lifeCfg = this.lifeConfigFor(bot);
      let lifeState = this.readLife(botId, now);
      lifeState = stepDepress(lifeState, delta, now, lifeCfg);
      this.writeLife(botId, lifeState);
      return depressView(lifeState, now, lifeCfg);
    });
  }

  /** 构造本轮提示词里的心情块。 */
  contextBlock(bot, now = nowMs(), { conversationTone = false, isPrivate = false } = {}) {
    if (!this.enabled) return null;
    const config = this.configFor(bot);
    let state = this.read(bot.id, now);
    if (!config.enabled && conversationTone) return null;
    const base = conversationTone ? null : renderMoodContext(state, now, config, { rage: state.rage });
    let jb = null;
    try {
      const rel = jealousyRelease(state, now, config, { consume: true });
      if (rel.release) { state = rel.state; this.write(bot.id, state); }
      if (!conversationTone) jb = jealousyBlock(state, now, config);
    } catch { /* 吃醋块失败不影响 */ }
    if (!conversationTone) return [base, jb].filter(Boolean).join('\n') || null;

    const dominant = moodView(state, now, config).dominant;
    if (!dominant) return null;
    const expression = {
      happy: '你心情好，措辞放松一点；对方轻松时可以顺势开个小玩笑。',
      excited: '你兴致高，节奏可以更明快；有具体想分享的事时多说一句。',
      angry: '你有点来气，措辞可以短、直、克制。只有刚才的话确实涉及你的界限时，才针对那句话说清楚。',
      jealous: isPrivate
        ? '你心里有点酸；如果话题确实和这份情绪相关，可以轻轻露一句，别要求对方证明在意你。'
        : '你现在有些在意，公开回复可以稍微收着些，私下的情绪和缘由留在私下。',
      sad: '心情低落时，先把眼前这件事轻声说清楚。闲聊通常发一句，把主动介绍自己在忙什么的冲动收起来。'
    }[dominant.emotion];
    const { band } = bandOf(dominant.level);
    const intensity = band === 0 ? '只有一点，措辞略变即可。'
      : band >= 3 ? '这股情绪比较明显，让用词和句子的节奏有区别。'
      : '语气可以听出一点变化。';
    const personaMood = band > 0 ? CONVERSATION_PERSONA_MOOD.get(bot.name)?.[dominant.emotion] || '' : '';
    const text = `【本轮心情对语气的影响】${expression}${intensity}${personaMood}按你自己的性格说。先接对方这句话，让情绪从用词和节奏出来。日常消息以直接说出口的话为主，有画面感时可偶用一处简短口语动作括号，不写书面心理总结。没在场就别写成见到了，也别编自己做过什么来表现心情。`;
    return { text, emotion: dominant.emotion, band };
  }

  /** 构造本轮提示词里的生活块（疲劳/睡眠）。拼接在心情块之后。 */
  lifeContextBlock(bot, now = nowMs()) {
    if (!this.enabled) return null;
    const lifeCfg = this.lifeConfigFor(bot);
    const lifeState = this.readLife(bot.id, now);
    return lifeBlock(lifeState, now, lifeCfg);
  }

  /** 生活模块面板视图。 */
  lifeViewFor(bot, now = nowMs()) {
    const lifeCfg = this.lifeConfigFor(bot);
    const lifeState = this.readLife(bot.id, now);
    return lifeView(lifeState, now, lifeCfg);
  }

  activityConfigFor(bot) {
    const cfg = (bot?.activityChain && typeof bot.activityChain === 'object') ? bot.activityChain : {};
    return normalizeActivityConfig(cfg);
  }

  /**
   * 生活调度每轮推进（纯读改写 life/state.json 的 schedule 子对象）：
   *   1) 若当前活动已结束 → 结算恢复效果（疲劳/心情）+ 清空；
   *   2) 若闲着且 fatigued → 恢复池可能选一件；否则作息表按概率选一件；
   *   3) "睡觉"选择 → 切 sleep-start 事件（与睡眠识别同一条路）。
   * @returns {{activity:string|null, settled:string|null, sleep:boolean}}
   */
  async advanceActivity(bot, now = nowMs(), opts = {}) {
    if (!this.enabled) return null;
    const botId = bot?.id; if (!botId) return null;
    const allowSleep = opts?.allowSleep !== false;
    return this.#withLock(botId, async () => {
      const acfg = this.activityConfigFor(bot);
      const lifeCfg = this.lifeConfigFor(bot);
      let lifeState = this.readLife(botId, now);
      const sc = lifeState.schedule || { activity: null, what: '', startedAt: 0, endedAt: 0, lastPickAt: 0, recoveryLastPickAt: 0 };
      let settled = null;
      // 1) 结算到期的活动
      if (sc.what && sc.startedAt) {
        const dur = activityDurationMs(sc.what, { config: acfg });
        const expired = dur ? now - sc.startedAt > dur.ms + (dur.nextMin || 0) * 60000 : now - sc.startedAt > 2 * 3600000;
        if (expired) {
          const eff = settleRecovery(sc.activity || sc.what, acfg);
          if (eff) {
            lifeState = addTempFatigue(lifeState, eff.fatigue, now, lifeCfg);
            if (eff.happy) lifeState = stepSatisfaction(lifeState, eff.source && lifeCfg.satisfaction.sources[eff.source] ? eff.source : 'recovery', now, lifeCfg);
            settled = sc.activity || sc.what;
          }
          lifeState.schedule = { activity: null, what: '', startedAt: 0, endedAt: now, lastPickAt: sc.lastPickAt || 0, recoveryLastPickAt: sc.recoveryLastPickAt || 0 };
        }
      }
      // 2) 选下一件（only when idle & awake）
      let picked = null, sleep = false;
      if (!lifeState.schedule?.what && lifeState.sleep?.status !== 'sleeping') {
        const fatigueValue = Number(lifeView(lifeState, now, lifeCfg).fatigue?.value) || 0;
        const rec = pickRecovery({ config: acfg, status: 'awake', fatigueValue, now, recoveryLastPickAt: sc.recoveryLastPickAt, rnd: Math.random });
        if (rec) {
          picked = { pick: rec.pick, what: rec.note || rec.pick, kind: 'recovery' };
          lifeState.schedule = { activity: rec.pick, what: rec.note || rec.pick, startedAt: now, endedAt: 0, lastPickAt: sc.lastPickAt || 0, recoveryLastPickAt: now };
        } else {
          const sch = pickScheduled({ config: acfg, status: 'awake', now, lastPickAt: sc.lastPickAt, rnd: Math.random });
          if (sch) {
            if (sch.sleep) { if (allowSleep) sleep = true; }
            else {
              picked = { pick: sch.pick, what: sch.pick, kind: 'schedule' };
              lifeState.schedule = { activity: sch.pick, what: sch.pick, startedAt: now, endedAt: 0, lastPickAt: now, recoveryLastPickAt: sc.recoveryLastPickAt || 0 };
            }
          }
        }
      }
      if (sleep) {
        const sl = stepLife(lifeState, now, lifeCfg, { events: [{ type: 'sleep-start', at: now }] });
        lifeState = sl.state;
      }
      this.writeLife(botId, lifeState);
      return { activity: picked?.what || null, kind: picked?.kind || null, settled, sleep };
    });
  }

  /** 生活活动块（"你正在做的事"），由 apibot 拼进提示词。 */
  activityContextBlock(bot, now = nowMs()) {
    if (!this.enabled) return null;
    const acfg = this.activityConfigFor(bot);
    const lifeState = this.readLife(bot.id, now);
    return renderActivityBlock(lifeState, now, acfg);
  }

  /**
   * 打字节奏：计算该 Bot 本轮回复的建议延迟（ms）。
   * 用 life（疲劳/刚醒）+ intimacy（兴奋/情爱）驱动；配置来自 bot.send.typing / bot.typing。
   */
  typingDelayFor(bot, opts = {}) {
    if (!this.enabled) return 0;
    const now = Number(opts.now) || nowMs();
    const lifeCfg = this.lifeConfigFor(bot);
    const life = lifeView(this.readLife(bot.id, now), now, lifeCfg);
    let intimacy = null;
    try { intimacy = this.intimacyViewFor(bot, now); } catch { intimacy = null; }
    const cfg = (bot?.send && typeof bot.send === 'object') ? bot.send : (bot?.typing || {});
    return thinkingDelayMs({
      texts: Array.isArray(opts.texts) ? opts.texts : [opts.text || ''],
      cfg, life, intimacy,
      activeWindow: opts.activeWindow === true,
      chatKind: opts.chatKind || '',
      now
    });
  }

  /** 面板/调试视图。 */
  view(bot, now = nowMs()) {
    const config = this.configFor(bot);
    const state = this.read(bot.id, now);
    return {
      ...moodView(state, now, config),
      config: { enabled: config.enabled, step: config.step, decayStep: config.decayStep },
      life: this.lifeViewFor(bot, now),
      intimacy: this.intimacyViewFor(bot, now)
    };
  }

  /** 事件轨迹尾部（审计用）。 */
  trace(botId, limit = 50) {
    try {
      const file = this.#tracePath(botId);
      if (!fs.existsSync(file)) return [];
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-Math.max(1, Math.min(500, Number(limit) || 50)))
        .map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }

  /** 清空某 Bot 状态（测试/重置用；先备份）。 */
  reset(botId, options = {}) {
    const dir = this.#dir(botId);
    if (!fs.existsSync(dir)) return false;
    if (options.backup !== false) {
      const backup = path.join(dir, `state-backup-${Date.now()}.json`);
      try { fs.copyFileSync(this.#statePath(botId), backup); } catch { /* ignore */ }
    }
    try { fs.rmSync(this.#statePath(botId), { force: true }); return true; } catch { return false; }
  }

  /**
   * 面板调参（MOOD-TUNE）：白名单字段手动改心情/生活数值与开关。
   * input 支持：
   *   moods: { happy/excited/angry/jealous/sad: number(0-100) }
   *   life: { fatigue: number, depress: number, satisfaction: number }
   *   intimacy: { love: number, lust: number(0-200), arousal: number }
   *   enabled: boolean（心情模块开关 → 写入 bot.moodChain.enabled）
   * 写入前自动备份；越界值钳到合法范围；非法字段忽略。
   * @returns {{mood:object, life:object, intimacy:object, changed:string[]}}
   */
  tune(bot, input = {}) {
    const botId = bot?.id;
    if (!botId) throw new Error('缺少 Bot');
    const now = nowMs();
    const changed = [];
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));

    // 备份现有三个存档
    const stamp = `tune-${now}`;
    for (const [dir, name] of [[this.#dir(botId), 'mood-state'], [this.#lifeDir(botId), 'life-state'], [this.#intimacyDir(botId), 'intimacy-state']]) {
      try { const src = path.join(dir, 'state.json'); if (fs.existsSync(src)) { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(src, path.join(dir, `${name}-${stamp}.json`)); } } catch { /* ignore */ }
    }

    // 心情数值
    if (input.moods && typeof input.moods === 'object') {
      const st = this.read(botId, now);
      for (const em of ['happy', 'excited', 'angry', 'jealous', 'sad']) {
        if (input.moods[em] === undefined) continue;
        const lv = Math.round(clamp(input.moods[em], 0, 100));
        if (lv <= 0) { delete st.moods[em]; }
        else st.moods[em] = { level: lv, why: '（面板手动调整）', at: now, decayMs: (st.moods[em]?.decayMs) || (this.configFor(bot).emotions[em].decayMs) };
        changed.push('mood.' + em);
      }
      this.write(botId, st);
    }

    // 生活数值
    if (input.life && typeof input.life === 'object') {
      const ls = this.readLife(botId, now);
      if (input.life.fatigue !== undefined) { const v = clamp(input.life.fatigue, 0, 100); ls.fatigue = { ...ls.fatigue, base: v, temp: 0, at: now, value: v }; changed.push('life.fatigue'); }
      if (input.life.depress !== undefined) { ls.depress = { value: clamp(input.life.depress, 0, 100), at: now }; changed.push('life.depress'); }
      if (input.life.satisfaction !== undefined) { ls.satisfaction = { value: clamp(input.life.satisfaction, 0, 100), at: now }; changed.push('life.satisfaction'); }
      this.writeLife(botId, ls);
    }

    // 亲密数值
    if (input.intimacy && typeof input.intimacy === 'object') {
      const is = this.readIntimacy(botId, now);
      if (input.intimacy.love !== undefined) { is.love = { ...is.love, value: clamp(input.intimacy.love, 0, 100), at: now }; changed.push('intimacy.love'); }
      if (input.intimacy.lust !== undefined) { is.lust = { ...is.lust, value: clamp(input.intimacy.lust, 0, 200), at: now }; changed.push('intimacy.lust'); }
      if (input.intimacy.arousal !== undefined) { is.arousal = { ...is.arousal, value: clamp(input.intimacy.arousal, 0, 100), at: now }; changed.push('intimacy.arousal'); }
      this.writeIntimacy(botId, is);
    }

    // 模块开关（写入 bot 配置，由调用方 save）
    if (input.enabled !== undefined) {
      bot.moodChain = { ...(bot.moodChain || {}), enabled: input.enabled === true };
      changed.push('enabled');
    }

    return { mood: this.view(bot, now), life: this.lifeViewFor(bot, now), intimacy: this.intimacyViewFor(bot, now), changed };
  }
}

/** 为 ApiBotStore 生成稳定 messageId（同一会话同一时刻不重复）。 */
export function inboundMessageId({ botId, sessionId, text, at = Date.now() }) {
  const h = (s) => {
    let x = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) { x ^= s.charCodeAt(i); x = Math.imul(x, 0x01000193) >>> 0; }
    return x.toString(16).padStart(8, '0');
  };
  return `in_${h(`${botId}|${sessionId}|${at}|${text}`)}`;
}

export default MoodStore;
