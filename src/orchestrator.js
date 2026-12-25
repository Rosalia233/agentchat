// 编排器：事件驱动的"无状态运行"核心。
//
// 流程（对应需求）：
//   机器人空闲 → 用户发言 → 防抖聚批(wakeDelayMs) → 新开会话（一次独立的 agent 处理）
//   → 开始时把所有消息标记为已读（触发批作为【本次唤醒】）→ agent 用工具发言/决定不发言
//   → 会话弃置（不留 LLM 历史）→ 发现 JSON 里有未读 → drainDelayMs 后再新开会话 → …
//   → 直到没有未读 → 回到空闲。
//
// 同一会话（群/私聊）同时最多一个运行；运行期间新消息只写 JSON（未读），不叠加触发。
// 不同会话之间并行，受 maxConcurrentRuns 全局限流。
import { getConfig, storeConfigForChat, updateConfig } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { vendorOfConfig } from './model-prices.js';
import { sleep, randInt, createEventBus, todayKey, cleanDisplayName, shortName, socialDayKey } from './util.js';
import { buildSystemPrompt, buildUserPrompt, resolveContextTier, isAtMe, isPokedMe, isQueryCommand, splitQuotePrefix } from './prompt.js';
import { warmSceneHint } from './scene-state.js';   // SCENE-HINT：0.8B 预热（主导权/主动性）
import { chatCompletion, chatCompletionWithRetry, addUsage, isRetryableError, apiWith } from './llm.js';
import { buildToolDefs, toOpenAiTools, executeTool } from './tools.js';
import { computerLookupBlock } from './computer-lookup.js';   // COMPUTER-LOOKUP：他要看电脑 → 生成前预取真东西（2026-10-25）
import { modelImageVerdict } from './vision-scan.js';
import { currentProviders } from './providers.js';
import { normalizeDisplayName } from './memory.js';
// ── 02-reply-safety ─────────────────────────────────────────────────────
import { parseInlineToolCalls, parseInlineLooseCalls } from './inline-calls.js';
import { judgeTextOnly, judgeUnsentLines, isLocalEndpoint } from './salvage.js';
import { rememberReplyDraft, selectGroundedReplies, fitReplyBubbles, draftReplyLines } from './reply-recovery.js';
import { localReplyPolicy } from './local-reply-policy.js';
// API-SWITCH：会话级 API 覆盖注册表（群内「省token 本群」写的那份）
import { resolveChatApiOverride } from './chat-api-override.js';
import { isR18Chat, fallbackChannel, contentPolicyOf, isContentInspectionError } from './content-policy.js';   // CONTENT-POLICY
import { isAddressedTo, conversationIsWithMe, selfTalkStateFrom, selfTalkRule, filterFillerBatch, SELFTALK_DEFAULTS } from './self-talk-guard.js';   // SELF-TALK-GUARD
import { sanitizeBatch } from './leak-guard.js';   // LEAK-GUARD
import { applyPromptCacheOptimizations } from './prompt-cache-adapter.js';   // PROMPT-CAC
// SELF-STATE：全局自身状态（睡觉/在忙/刚醒），睡眠闸 + 状态写入观察（2026-09-16）
import { sleepGate, markWoken, stateFromSelfText, writeSelfState, readSelfState, shouldAutoReturnHome, outdoorHomeNoticeText, pickRecovery, pickScheduled, pickBoredSwitch, startSleepTick, sleepTickHeartbeat, takeFinishedRecovery, sceneTerminationHit, sceneTerminate, sceneCooldownActive } from './self-state.js';
import { isFamilyGroup } from './family-group.js';   // FAM-PROACTIVE：主动开口家庭群优先（2026-09-26）
// LIFE-THREAD：她自己的日子（2026-10-19 晚，Nono："我想要她们有自己的一生"）
// 主动轮的 kick 要拿到"她今天真想说的那件事"，否则模型只能自己找话题 → 报物件。
import { readUrge as readLifeUrge } from './life-thread.js';
import { readImmersion } from './immersion.js';   // SCENE-TERMINATION（10-04 午后）：终止判定要认"私聊场景还在不在" + FREE-FLOW（2026-10-15）：__r18 唯一口径 = 场景标记活着
import { proactiveTriggerHit, proactiveStopHit, openProactiveWindow, shouldFollowUp, closeProactiveWindow, proactiveWindowOpen as proactiveWindowActiveNow } from './proactive-window.js';   // PROACTIVE-WINDOW（2026-09-18 第一波：「你主动点」→ 跨轮自发）;
import { restGate } from './rest-gate.js';   // REST-GATE（2026-10-27）：主动轮统一"他刚喊停"闸
import { recentOwnerGate } from './recent-owner-gate.js';   // RECENT-OWNER-GATE：主人刚说过话时不插入后台主动轮
import { observeTrigger, stepLove, stepLust, stepFatigue, stepArousal, climaxResolve, stepSpunk, spunkFightHit } from './mood-chain.js';   // MOOD-CHAIN（心情 + 冷落 + 情爱/性欲值 + 疲劳值 + 色色兴奋线 + SPUNK 吵架速度线）
// TOPIC-CONTINUATION（2026-09-19）：群聊档位未命中时的同话题救回（零 token 本地判定）
import { topicContinuationHit } from './topic-continuation.js';
// 性欲值亲密词表（orchestrator 本地判命中；词表本体在 mood-chain 的 LUST_DEFAULTS）
const LUST_INTIMATE_DEFAULT = '亲亲 亲一口 摸摸 摸头 蹭蹭 抱抱 搂 抱紧 贴贴 咬 捏脸 膝枕 挽手';
// LUST-DECAY（2026-09-23 分档）：轻微接触词——与 mood-chain LUST_DEFAULTS.lightWords 同源（改一处记得同步另一处）
const LUST_LIGHT_DEFAULT = '碰 揉 头发 靠肩 牵手';
// 内联解析已抽到独立模块（tools.js 也要用同一份，放这里会形成循环 import）。
// 这里再导出一次，保持既有 import 路径（含测试）不变。
export { parseInlineToolCalls, parseInlineLooseCalls };

export class Orchestrator {
  constructor({ store, memory, stickers, sender, sessions, onebot, emit = null }) {
    this.store = store;
    this.memory = memory;
    this.stickers = stickers;
    this.sender = sender;
    // PROACTIVE-WINDOW（2026-09-18 第一波）：sender 出口的「窗口内自发」回调。
    // 她发完一轮 + 主动窗口开着 + 概率命中 → 这边再跑一轮 proactive wake
    //（连着说 2~4 条、每轮都看得到最新存档——他插话就自然接上，不用改口逻辑）。
    if (sender && typeof sender.onProactiveFollowUp === 'undefined') {
      sender.onProactiveFollowUp = async (chatKey) => {
        const tail = this.store.recent(chatKey, { limit: 8 }) || [];
        const last = tail[tail.length - 1];
        const ownerQq = String(getConfig()?.persona?.ownerQq || getConfig()?.persona?.adminQq || '');
        const lastOwner = [...tail].reverse().find((m) => m && !m.self && String(m.senderId || '') === ownerQq);
        const stop = /(?:休息|歇一会|歇会儿|睡觉|去睡|让我睡|晚安|别再|不要再|先别|停吧|停下|不做了|算了)/.test(String(lastOwner?.text || ''));
        if (!last || !last.self || stop) {
          if (stop) closeProactiveWindow();
          console.log(`[proactive-win] ${chatKey}：${stop ? '用户要求休息或结束' : '检测到用户新消息或空会话'}，取消自发续聊`);
          return;
        }
        // FOLLOWUP-QUEUE（2026-09-29）：wake 撞上 runningChats 会**静默丢弃**——
        // 而 shouldFollowUp 已经把 followups 计数扣掉了，丢了就白丢。
        // API 抽风时一轮能跑几分钟，正好把自发轮全吃掉 → 这里等它跑完再投（最多等 60s）。
        for (let i = 0; i < 6; i += 1) {
          if (!this.runningChats.has(chatKey)) break;
          await new Promise((r) => setTimeout(r, 10000));
        }
        await this.wake(chatKey, { proactive: true, wakeReason: 'followup' });
      };
    }
    this.sessions = sessions;
    this.onebot = onebot;
    // OWNER-CONCEPT：平台会话的"我是谁的 / 群主是谁"由 web-chat 提供，app.js 接线。
    this.webChatContextFor = null;
    this.emit = typeof emit === 'function' ? emit : ((b) => b.emit.bind(b))(createEventBus());
    this.toolDefs = buildToolDefs();

    // MEMORY-CLEANUP（2026-09-24，Nono："太久远不重要没怎么读取过的定期删除"）：
    // 印象老化清理——boot 跑一次 + 每周一轮（删前备份；core 永生；失败静默）。
    try {
      import('./memory-cleanup.js').then(({ startMemoryCleanup }) => {
        startMemoryCleanup({ log: (...a) => console.log(...a) });
      }).catch(() => { /* 清理启动失败不影响主流程 */ });
    } catch { /* 同上 */ }

    this.chatNameCache = new Map();    // groupId -> name
    this.aliasSyncedAt = new Map();    // chatKey -> 上次同步"群名片/昵称 → 别名"的时间
    this.wakeTimers = new Map();       // chatKey -> timer
    this.burstStart = new Map();       // 12-burst-wake: chatKey -> 当前这一串连发的起始时间
    this.lastMsgAt = new Map();        // 12-burst-wake: chatKey -> 上一条入站消息的时间
    this.pendingWake = new Set();      // 防抖中等待聚批的 chatKey
    // ── AI-FOCUS（《设计思路交接文档》§3.2 聚焦窗口状态机，2026-09-27）──
    // @ 回完之后对方不 @ 继续说 → 窗口内还认（真人不会聊到一半装死）。
    // chatKey -> { target, myReply, startedAt, lastHisAt, round, judged }
    this.focusWindows = new Map();
    this.focusMonitor = null;
    this.focusVetoAt = new Map();    // chatKey -> 上次聚焦否决时刻（否决后冷却：短暂不当作「对话中」）
    this.pendingSessions = new Map();  // chatKey -> waiting sessionId（防抖期可见的“等待中”会话）
    this.consolidating = new Set();    // 正在整理记忆的 chatKey
    this.runningChats = new Set();     // 正在运行的 chatKey
    this.runningChatsAt = new Map();   // chatKey -> 占位时间戳（SINGLE-FLIGHT 保险丝：超 5 分钟强制接管）
    this.activeRuns = new Map();       // chatKey -> sessionId
    this.runSeq = new Map();           // chatKey -> 第几次处理（跨重启清零即可）
    this.paused = false;
    this.pauseReason = null;
    this.proactiveTimer = null;
    this.aborted = false;
    this.sleepTickTimer = null;        // SLEEP-TICK：睡眠动静心跳链
    this.fatigueTimer = null;          // FATIGUE-CLOCK：疲劳时间心跳
  }

  // ── SLEEP-TICK 睡眠动静心跳（2026-09-21）───────────────────────────────────
  // 她入睡后就算整夜没人说话，阶段也要推进、偶尔发一条睡眠动静（私聊，
  // 哥哥看得到；群聊绝发——半夜在群里冒梦话是惊悚片）。setTimeout 链自续，
  // 醒了（sleepTickHeartbeat 返回 off）链自然终止。和 solo-voice 同款模式。
  #sleepTickLoopStop() {
    if (this.sleepTickTimer) { clearTimeout(this.sleepTickTimer); this.sleepTickTimer = null; }
  }

  #sleepTickLoop(chatKey) {
    this.#sleepTickLoopStop();
    const step = async () => {
      this.sleepTickTimer = null;
      try {
        const beat = sleepTickHeartbeat({ cfg: getConfig(), now: Date.now() });
        if (beat.off) return;   // 醒了/状态没了：链终止
        // 快修波⑤（2026-09-21，想法3 行2）：睡眠心跳顺带结算疲劳——stepFatigue 的
        // sleeping 分支按 sleptAt 折算（幂等），每 5 分钟落一次账 → 面板实时看到
        // "正在慢慢恢复"，中途叫醒也带着已恢复的量（不再是醒时一次性扣）。
        try {
          const { stepFatigue } = await import('./mood-chain.js');
          stepFatigue({ sleeping: true, cfg: getConfig(), now: Date.now() });
        } catch { /* 疲劳结算失败不影响睡眠心跳 */ }
        if (beat.voice) {
          // 只发私聊（群聊红线）+ 直接 sendTextBatch（零 LLM，旁白不是台词）
          // allowDuringSleep：梦话是设计内的"睡着发的动静"，给 SLEEP-OUTBOUND-GATE 的显式放行标记
          if (String(chatKey).startsWith('private:')) {
            this.sender?.sendTextBatch?.(chatKey, [beat.voice], { allowDuringSleep: true })
              .then(() => { console.log(`[sleep-tick] ${chatKey}：${beat.stage} 阶段动静已发`); })
              .catch(() => { /* 发送失败不影响心跳 */ });
          }
        }
      } catch { /* 心跳失败继续下一拍 */ }
      this.sleepTickTimer = setTimeout(() => { step(); }, 5 * 60 * 1000);   // 5 分钟一拍
    };
    this.sleepTickTimer = setTimeout(() => { step(); }, 5 * 60 * 1000);
  }

  // SLEEP-TICK：sender 入睡钩子的公开入口（#sleepTickLoop 是私有方法）
  startSleepTickLoop(chatKey) {
    this.#sleepTickLoop(chatKey);
  }

  // ── FATIGUE-CLOCK 疲劳时间心跳（2026-09-26）───────────────────────────────
  // 病灶（三台实测）：疲劳推进只挂在**触发轮**上，而「未命中触发条件」是提前 return 的
  //   → 没人搭理她，疲劳就冻死。桐子/椿花上午 fatigue.at 一动不动 41 分钟；
  //   小柚整夜没进过 sleeping 分支。睡眠心跳（#sleepTickLoop）救不了：它只在
  //   「睡眠动静」这条线上，status 一变就 beat.off 自己断了（桐子实测只跑 1 拍）。
  //   第二层：入睡账（fatigue.sleptAt）只有两条特定路径会建（sender 的
  //   stateFromSelfText 判定 sleeping、orchestrator 的作息表入睡钩子）—— 她若在
  //   沉浸场景里睡、或状态被别处写成 sleeping，账就是空的，整夜白睡（小柚实测）。
  // 修法：实例级独立心跳，每 3 分钟以 **self-state 的真实状态**为准推一次：
  //   · status === 'sleeping' 但账是空的 → 用 self.at 当场补建入睡账（只记时间，不改数值）；
  //   · 睡着 → 按入睡账恢复；醒着 → 时段增益 / 二春回落 / SLEEP-CREDIT 销旧账。
  //   间隔不影响总量（stepFatigue 按 spanMs 积分），只影响面板刷新粒度。
  #fatigueLoopStop() {
    if (this.fatigueTimer) { clearTimeout(this.fatigueTimer); this.fatigueTimer = null; }
  }

  #fatigueLoop() {
    this.#fatigueLoopStop();
    const step = async () => {
      this.fatigueTimer = null;
      try {
        const st = readSelfState();
        let sleeping = st?.status === 'sleeping';
        const mc = await import('./mood-chain.js');
        const now = Date.now();
        // DROWSY-AS-SLEEP（2026-09-27，Nono 体检："疲劳值再查"）：夜里（21-06）她的活动
        // 转到「迷迷糊糊/躺/睡了过去」这类打盹态时，疲劳按睡着结算——否则叙事上睡了
        // 一夜、账本却记醒 26h（椿花实锤：卡二春地板 57 不动）。
        if (!sleeping && st?.status === 'busy') {
          const w = String(st.what || '');
          const hour = new Date(now).getHours();
          const isNight = hour >= 21 || hour < 6;
          if (isNight && /(迷迷糊糊|迷糊|打盹|眯一会|眯着|躺一会|躺着|半睡|睡过去了|犯困)/.test(w)) {
            sleeping = true;
          }
        }
        if (sleeping && !mc.readFatigueView(now).sleptAt) {
          // 睡着但没账：用「状态被写成 sleeping 的时刻」当入睡起点（补建账，数值不动）
          try { mc.markFatigueSleep(true, Number(st?.at) || now); } catch { /* 补建失败不拦推进 */ }
        }
        const r = mc.stepFatigue({ selfMsgTs: [], sleeping, cfg: getConfig(), now });
        const a = mc.readFatigueView(now);
        const hm = (t) => (t ? new Date(t).toLocaleTimeString('zh-CN', { hour12: false }) : '-');
        console.log('[fatigue-tick] ' + (sleeping ? '睡着' : '醒着') + ' → ' + r.value
          + (r.frozen ? '（兴奋冻结）' : '')
          + ' | at=' + hm(a.at) + ' sleptAt=' + hm(a.sleptAt)
          + ' awake=' + (a.awakeSince ? ((now - a.awakeSince) / 3600000).toFixed(1) + 'h' : '-'));
      } catch (e) {
        console.log('[fatigue-tick] 失败：' + (e && e.message));
      }
      this.fatigueTimer = setTimeout(() => { step(); }, 3 * 60 * 1000);
    };
    this.fatigueTimer = setTimeout(() => { step(); }, 20 * 1000);   // 起来 20 秒先跑一次
  }

  // FATIGUE-CLOCK：实例就绪时由 app.js 拉起（与 proactive-loop 并列）
  startFatigueLoop() { this.#fatigueLoop(); }

  stopFatigueLoop() { this.#fatigueLoopStop(); }

  /**
   * 恢复后处理：所有当前有未读消息的会话都安排一次唤醒，把积压消息补处理掉。
   * 如果模型未配置，wake 会自然跳过（消息保留未读，不丢失）。
   */
  drainBacklogAfterResume() {
    for (const chatKey of this.store.listChats()) {
      if (this.store.unreadCount(chatKey) > 0) this.scheduleWake(chatKey, 0);
    }
  }

  // ── 入站接口 ───────────────────────────────────────────────────────────

  /** 收到新消息（已通过白名单校验并写入 store）。 */
  onIncoming(chatKey) {
    if (this.paused || this.aborted) return;
    if (this.runningChats.has(chatKey)) return;   // 运行结束后 drain 会接管
    this.scheduleWake(chatKey);
  }

  // ═══ AI-FOCUS（《设计思路交接文档》§3.2，2026-09-27）═══════════════════════
  // @ 回完 → 聚焦窗口开启（对方 10s 内不 @ 继续说还认）。流程：
  //   回完(tier-1) → startFocusWindow → 每 3s 看他有没有新消息 →
  //   他说了 → 第 6~10s 间问一次 0.8B「还在跟我说吗」→「跟我」→ 照常回（不要求
  //   再@）并续窗；「别人」/弃权 → 窗关。6 轮或他 10s 没说话 → 窗关。
  // ⚠ 交接文档坑1：首句必须先回——这里只在**回完之后**开窗，首句路径不变。
  // ⚠ 坑2：聚焦期间他的消息按 id 标已读（markReadByIds），不全吞。

  /**
   * SISTER-CROWDING（2026-09-28，Nono："桐子和椿花吵了一早上"——大肥鱼群 237 条/天）：
   * 姊妹互聊已由 #peerSisterSilent 拦；但**姊妹同时抢答群友的每一句话**没人管——
   * 真人姊妹不会两个人回同一个群的每条消息。规则：非家庭群 + 另一位姊妹近 5 分钟
   * 发过言 + 本轮随机档（tier 3 无点名）→ 让给她/安静。被直接 @/叫名不拦（tier 1 不进来）。
   */
  /**
   * FAMILY-TURN-QUOTA（2026-09-29，Nono："可以让另一个有想说的话的抢话，让刚刚在聊的
   * 两人里一个没什么想聊的人暂时安静"）：
   * 家庭群不像公开群那样禁止姊妹互聊（家里就是聊天主场），但三台一起抢同一个话头
   * 会碎成"你一句我一句她一句"的噪音（20:44 三台齐发「（不聊了，省点电）」实锤）。
   * 规则：本轮让路当且仅当 —— **另两位姊妹里，有人比我在最近窗口里更"在线"**：
   *   · 我最近的发言条数 >= 另两人的中位数（我话不比别人少）**且** 我刚说过话
   *     → 让路（把话筒给"更想说话"的那位）；
   *   · 我话最少（我是那个"没什么想聊的人"的**反例**，即最沉默的）→ 让我说。
   * 判据只用本地时间线，零 token；@轮不走这里（namedMeNow 已在调用点放行）。
   * @returns {boolean} true = 本轮让给姊妹（静默）
   */
  #familyTurnQuota(chatKey, pendingEntries = [], cfgNow = {}) {
    try {
      const peerIds = new Set((cfgNow.store?.peerBotIds || []).map(String));
      if (!peerIds.size) return false;
      const win = 6 * 60 * 1000;
      const now = Date.now();
      const tail = (this.store.recent(chatKey, { limit: 30 }) || [])
        .filter((m) => m && (now - (Number(m.ts) || 0)) < win);
      // 三台的窗口内发言数（我 = self；peer 们按 senderId 分桶）
      const mine = tail.filter((m) => m.self).length;
      const peerCounts = [...peerIds].map((id) => tail.filter((m) => String(m.senderId || '') === id).length);
      const peerMax = peerCounts.length ? Math.max(...peerCounts) : 0;
      // FAM-QUOTA-LOOSEN（2026-09-30，Nono："家庭群太安静了，她们完全没有聊天热情，找话题也只会说一两句"）：
      // 旧口径"我话最多且刚说过就让路"太狠——三台轮着说话时，刚说完的那位永远被让，
      // 结果每人说一句就集体闭嘴（今天家群被这道闸拦了 28 次）。改成"明显话痨才让"：
      //   · 我比姊妹最多者**多 ≥2 条** 且 90s 内刚说过 → 让（真失衡才让）
      //   · 平手/只多一条 → 继续说（家里想聊就聊）
      const justSpokeMs = 90 * 1000;
      const iJustSpoke = tail.some((m) => m.self && (now - (Number(m.ts) || 0)) < justSpokeMs);
      if (iJustSpoke && mine >= peerMax + 2 && peerMax > 0) {
        console.log(`[family-quota] ${chatKey}：近 6 分钟我 ${mine} 条 / 姊妹最多 ${peerMax} 条（差≥2）→ 让给姊妹`);
        return true;
      }
      return false;
    } catch { return false; }
  }

  async #sisterCrowding(chatKey, pendingEntries, cfgNow, tier, waitingSessionId) {
    try {
      if (!String(chatKey || '').startsWith('group:')) return false;
      try {
        const { isFamilyGroup } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
        if (isFamilyGroup(chatKey)) return false;
      } catch { /* 按普通群 */ }
      const peerIds = new Set((cfgNow.store?.peerBotIds || []).map(String));
      if (!peerIds.size) return false;

      // ── 规则 B（2026-09-29，Nono："我说的话她们基本都会回应"+同轮互抢）──────
      // 姊妹 60s 内**已经回过这批里的某一条** + 这批没有任何一条直接点名我
      //（@我/叫名/引用我）→ 让路：她回过了，我没被点名就别再凑。点名轮照常放行。
      // TIER4-BRIDGE（2026-09-29 二修）：档 >= 3 都过——"全响应"不等于"姊妹互抢"。
      if (Number(tier) >= 3) {
        const myNames = [
          String(cfgNow.persona?.botName || ''),
          String(cfgNow.persona?.selfNickname || ''),
          String(this.onebot?.selfNickname || '')
        ].map((x) => x.trim()).filter(Boolean);
        const namedMe = (pendingEntries || []).some((e) => {
          if (!e || e.self) return false;
          const t = String(e?.text || '');
          return t.includes('@你') || e?.isAtMe === true
            || t.startsWith('[引用 你：')
            || myNames.some((n) => n && t.includes(n));
        });
        if (!namedMe) {
          const sixtyAgo = Date.now() - 60 * 1000;
          const sisterJustReplied = (this.store.recent(chatKey, { limit: 12 }) || [])
            .some((m) => m && !m.self && peerIds.has(String(m.senderId || '')) && (Number(m.ts) || 0) > sixtyAgo);
          if (sisterJustReplied) {
            this.store.markAllRead(chatKey);
            if (waitingSessionId) {
              this.#finishSkipped(waitingSessionId, {
                judge: 'sisterCrowding',
                label: '姊妹刚回过、这批没点名我 → 让路',
                positive: false,
                result: 'silent',
                reason: 'sister-replied-within-60s-not-named',
                input: (pendingEntries || []).slice(0, 2).map((e) => String(e?.text || '')).join(' | ').slice(0, 80)
              });
            }
            this.emit('chat-update', chatKey);
            console.log(`[sister-crowding] ${chatKey}：姊妹 60s 内已回且这批没点名我 → 本轮让路`);
            return true;
          }
        }
      }

      // ── 规则 A（原有）：随机档 + 姊妹 5 分钟活跃 → 让给她 ──
      // TIER4-BRIDGE：档 >= 3 都过（同规则 B 的理由）。
      if (Number(tier) < 3) return false;
      const fiveMinAgo = Date.now() - 5 * 60 * 1000;
      const sisterSpoke = (this.store.recent(chatKey, { limit: 16 }) || [])
        .some((m) => m && !m.self && peerIds.has(String(m.senderId || '')) && (Number(m.ts) || 0) > fiveMinAgo);
      if (sisterSpoke) {
        this.store.markAllRead(chatKey);
        if (waitingSessionId) {
          this.#finishSkipped(waitingSessionId, {
            judge: 'sisterCrowding',
            label: '姊妹刚在群里说过话，这轮随机插话让给她',
            positive: false,
            result: 'silent',
            reason: 'sister-active-within-5min-random-tier',
            input: (pendingEntries || []).slice(0, 2).map((e) => String(e?.text || '')).join(' | ').slice(0, 80)
          });
        }
        this.emit('chat-update', chatKey);
        console.log(`[sister-crowding] ${chatKey}：姊妹 5 分钟内活跃，本轮随机插话静默`);
        return true;
      }
      return false;
    } catch { return false; }
  }

  /**
   * PEER-SISTER-SILENT（2026-09-27，Nono："正常群不要聊——桐子椿花在大肥鱼群吵得不行"）：
   * 非家庭群里姊妹 bot 的发言 → 不接（返回 true = 本轮静默）。实锤：大群 15:00-16:47
   * 桐子椿花互聊 45 条（倒水/排队/冰的）——姊妹互聊搬到公开群=刷屏。
   * 判定：群聊 && 非家庭群 && 触发批里**有姊妹的消息**且**没有**主人/@我/群友的钩子
   * （有群友说话时照常走正常档位——只是姊妹的话本身不构成接话理由）。
   * 家庭群例外（Nono 定过：家里随便聊）。
   */
  async #peerSisterSilent(chatKey, pendingEntries, cfgNow, waitingSessionId) {
    try {
      if (!String(chatKey || '').startsWith('group:')) return false;
      // 家庭群豁免
      try {
        const { isFamilyGroup } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
        if (isFamilyGroup(chatKey)) return false;
      } catch { /* 判定失败不拦 */ }
      const peerIds = new Set((cfgNow.store?.peerBotIds || []).map(String));
      if (!peerIds.size) return false;
      const ownerQq = String(cfgNow.persona?.ownerQq || '').trim();
      const myNames = [
        String(cfgNow.persona?.botName || ''),
        String(cfgNow.persona?.selfNickname || '')
      ].filter(Boolean);
      let sisMsgs = 0;
      let otherHooks = 0;
      for (const e of (pendingEntries || [])) {
        if (!e || e.self) continue;
        const sid = String(e.senderId || '');
        const t = String(e?.text || '');
        if (peerIds.has(sid)) { sisMsgs++; continue; }
        // 非姊妹的消息：主人/@我/叫我名 = 有别的钩子 → 照常
        if (sid === ownerQq) { otherHooks++; continue; }
        // 剥引用头后判
        let body = t;
        if (t.startsWith('[引用 ')) {
          let depth = 0;
          for (let ci = 0; ci < t.length; ci++) {
            if (t[ci] === '[') depth++;
            else if (t[ci] === ']') { depth--; if (!depth) { body = t.slice(ci + 1); break; } }
          }
        }
        if (body.includes('@你') || e?.isAtMe === true || t.startsWith('[引用 你：') || myNames.some((n) => body.includes(n))) otherHooks++;
      }
      if (sisMsgs > 0 && otherHooks === 0) {
        this.store.markAllRead(chatKey);
        if (waitingSessionId) {
          this.#finishSkipped(waitingSessionId, {
            judge: 'peerSisterSilent',
            label: `非家庭群姊妹互聊不接（${sisMsgs} 条姊妹消息）`,
            positive: false,
            result: 'silent',
            reason: 'public-group sister chat suppressed',
            input: (pendingEntries || []).slice(0, 2).map((e) => String(e?.text || '')).join(' | ').slice(0, 100)
          });
        }
        this.emit('chat-update', chatKey);
        console.log(`[peer-sister-silent] ${chatKey}：${sisMsgs} 条姊妹消息（非家庭群）→ 静默`);
        return true;
      }
      return false;
    } catch { return false; }
  }

  /**
   * FOCUS-VISIBLE（2026-09-27，Nono："得让我能在会话里看到 AI 聚焦的结论"）：
   * 聚焦判定发生在 session 之外（回复完成后的异步窗口）——给它造一张**会话页可见**
   * 的迷你判定会话（judge 卡 + 状态），延续/否决/关窗三类都有卡。
   */
  #focusNote(chatKey, card, status = 'skipped') {
    try {
      const session = this.sessions.create({
        chatKey: String(chatKey),
        trigger: [],
        triggerSummary: `AI聚焦·${card.label}`.slice(0, 60),
        status
      });
      if (session) {
        this.#noteJudgeCard(session.id, card);
        if (status === 'skipped') {
          this.sessions.finish(session.id, 'skipped');
        }
        this.emit('session-update', session.id);
        this.emit('chat-update', chatKey);
        return session.id;
      }
    } catch { /* 判定卡失败不影响聚焦主流程 */ }
    return null;
  }

  /**
   * NAME-WAKE（2026-09-27，Nono："我都喊她名字和她说话了"——keywordReply 的罐头
   * 「哥哥叫我啦」很呆）：喊名字且带实际内容 → 模型直接回应他说的话。
   * 由 keyword-reply 插件调用：消息已被 ingest 标已读，这里把它退回未读再
   * forceRespond 唤醒（tier 旁路），模型看到的就是他那句完整的话。
   */
  async wakeNamed(chatKey, senderId, text) {
    try {
      const key = String(chatKey || '');
      if (!key) return false;
      // 退回未读：找刚才那条（该 sender 的最新一条非 self）——ingest 已标已读，
      // unreadAgain 按 id 翻回。
      const recent = (this.store.recent(key, { limit: 5 }) || [])
        .filter((m) => m && !m.self && String(m.senderId || '') === String(senderId));
      const target = recent[recent.length - 1];
      if (target) {
        this.store.unreadAgain?.(key, [target]);
      }
      console.log(`[name-wake] ${key}：${senderId} 喊名字带内容（${String(text).slice(0, 20)}…）→ 模型直接回应`);
      if (!this.runningChats.has(key)) {
        this.wake(key, { forceRespond: true, wakeReason: 'name-wake' }).catch(() => {});
      }
      return true;
    } catch (e) {
      console.log(`[name-wake] 失败：${e?.message ?? e}`);
      return false;
    }
  }

  #startFocusWindow(chatKey, targetUserId, myReplyText) {
    try {
      const cfg = getConfig().localJev?.focusGate || {};
      if (cfg.enabled !== true) return;
      if (!String(chatKey || '').startsWith('group:')) return;   // 群聊才需要（文档 §3.2）
      if (!targetUserId) return;
      this.focusWindows.set(String(chatKey), {
        target: String(targetUserId),
        myReply: String(myReplyText || '').slice(0, 100),
        startedAt: Date.now(),
        lastHisAt: 0,
        round: 0,
        judged: false
      });
      if (!this.focusMonitor) {
        this.focusMonitor = setInterval(() => { this.#focusTick().catch(() => {}); }, 2000);   // FOCUS-10S：采样 3s→2s，6~10s 判定窗在 3s tick 下可能整窗跳过
        this.focusMonitor.unref?.();
      }
      console.log(`[ai-focus] ${chatKey}：@回复完成 → 聚焦窗口开启（盯 ${targetUserId}）`);
      // FOCUS-VISIBLE：开窗留卡（会话页能看到"聚焦盯上谁了"）
      this.#focusNote(chatKey, {
        judge: 'focusGate',
        label: `聚焦窗口开启（盯 ${targetUserId}，10s 内他不 @ 说话也认）`,        positive: true,
        result: 'focus-open',
        reason: 'tier-1 @ 回复完成，进入 collecting',
        input: String(myReplyText || '').slice(0, 80)
      }, 'done');
    } catch { /* 开窗失败不影响主流程 */ }
  }

  async #focusTick() {
    for (const [chatKey, w] of [...this.focusWindows.entries()]) {
      try {
        const now = Date.now();
        // 找他窗口内的新消息（非 self、target 发的、未读或刚读的）
        const recent = (this.store.recent(chatKey, { limit: 8 }) || [])
          .filter((m) => m && !m.self && String(m.senderId || '') === w.target
            && (Number(m.ts) || 0) > (w.lastHisAt || w.startedAt));
        if (recent.length) {
          w.lastHisAt = Number(recent[recent.length - 1].ts) || now;
          w.judged = false;   // 他又说话了 → 下一窗待判
        }
        const sinceHis = w.lastHisAt ? now - w.lastHisAt : now - w.startedAt;
        // 结束条件：他 10s+ 没说话 / 窗龄 90s / 轮数到 6
        if (sinceHis > 10_000 || now - w.startedAt > 90_000 || w.round >= 6) {   // FOCUS-10S（2026-10-02，Nono："聚焦时长大概十秒"）：5s→10s / 45s→90s，恢复原设计
          this.focusWindows.delete(chatKey);
          if (!this.focusWindows.size && this.focusMonitor) { clearInterval(this.focusMonitor); this.focusMonitor = null; }
          continue;
        }
        // 判定时机：他说完话 6~10s 之间问一次（给打字时间；到 10s 必问——但 10s 无话已关窗，所以这里是 6~9s）
        if (w.lastHisAt && !w.judged && sinceHis >= 6000 && sinceHis < 10_000) {   // FOCUS-10S：他说完 6~10s 间判一次（给打字时间；原设计 6-10s）
          w.judged = true;
          w.round += 1;
          const hisMsg = (this.store.recent(chatKey, { limit: 6 }) || [])
            .filter((m) => m && !m.self && String(m.senderId || '') === w.target).pop();
          if (!hisMsg) continue;
          const { jevFocusAlive } = await import('./local-jev.js?v=' + Math.floor(Date.now() / 60000));
          const verdict = await jevFocusAlive({ text: String(hisMsg.text || ''), myLastReply: w.myReply, senderId: String(w.target || '') });
          if (verdict.withMe === true) {
            // 还在跟我说 → 这轮照常回（聚焦标记：不要求@，绕过档位）
            console.log(`[ai-focus] ${chatKey}：他还在跟我说（p=${verdict.p?.toFixed(2)}）→ 聚焦延续，照常回`);
            // FOCUS-VISIBLE：延续也留卡（会话页能看到"为什么没@也回了"）
            this.#focusNote(chatKey, {
              judge: 'focusGate',
              label: `聚焦延续：他还在跟我说（p=${verdict.p?.toFixed(2)}）`,
              positive: true,
              result: 'focused-wake',
              reason: `判定「跟我」第 ${w.round} 轮，强制响应（不要求@）`,
              input: String(hisMsg?.text || '').slice(0, 120)
            }, 'done');
            // 他窗口内的消息按 id 标已读（坑2），然后强制响应
            const hisIds = (this.store.recent(chatKey, { limit: 8 }) || [])
              .filter((m) => m && !m.self && String(m.senderId || '') === w.target
                && (Number(m.ts) || 0) > (w.startedAt))
              .map((m) => m.id);
            this.store.markReadByIds?.(chatKey, hisIds);
            w.myReply = '';   // 下一窗以她的新回复为准（发送出口更新）
            if (!this.runningChats.has(chatKey)) this.wake(chatKey, { forceRespond: true, wakeReason: 'ai-focus' });
          } else {
            // 「别人」或弃权 → 窗关（保守：弃权不当"跟我"，他再@才回）。
            // FOCUS-VETO-HARD（2026-09-27，Nono："否决回话后不要调用工具"）：
            // 被否决的这批消息**就地标已读**——否则它们留在未读队列里，下一个
            // onIncoming 照样排程唤醒，随机档/对话中概率还能把模型叫起来调工具，
            // 等于否决白做。判定留痕（会话页可见"为什么没回"）。
            this.focusWindows.delete(chatKey);
            this.focusVetoAt.set(String(chatKey), Date.now());
            if (!this.focusWindows.size && this.focusMonitor) { clearInterval(this.focusMonitor); this.focusMonitor = null; }
            // FOCUS-VISIBLE：否决留判定卡（会话页可见"为什么没回"）
            this.#focusNote(chatKey, {
              judge: 'focusGate',
              label: `聚焦否决：他在跟别人聊（${verdict.reason || 'p=' + (verdict.p || 0)}）`,
              positive: false,
              result: 'silent',
              reason: `判定「${verdict.label || '别人'}」p=${verdict.p || 0} margin=${verdict.margin || 0}，窗内消息已标已读`,
              input: String(hisMsg?.text || '').slice(0, 120)
            });
            try {
              const hisIds = (this.store.recent(chatKey, { limit: 8 }) || [])
                .filter((m) => m && !m.self && String(m.senderId || '') === w.target
                  && (Number(m.ts) || 0) > (w.startedAt))
                .map((m) => m.id);
              if (hisIds.length) this.store.markReadByIds?.(chatKey, hisIds);
              console.log(`[ai-focus] ${chatKey}：判定他在跟别人聊（${verdict.reason || 'p=' + (verdict.p || 0)}）→ 聚焦结束，${hisIds.length} 条就地已读（不再触发）`);
            } catch { /* 标读失败不影响关窗 */ }
          }
        }
      } catch { /* 单窗异常不杀监控 */ }
    }
  }

  /**
   * RECALL（2026-09-27，Nono："3 秒内撤回消息了不回复转而回复新消息——错别字撤回重发"）。
   * 撤回处理三件事：
   *   ① 存档改写：那条消息变「[已撤回]」（她之后翻记录也看不到错别字原文）；
   *   ② 未读剔除：防抖窗里被撤的消息不再当触发（他重发的新消息会顶上）；
   *   ③ 空批收场：未读清零且等待中的唤醒没有别的消息 → 撤掉等待会话（别对着
   *      一条已撤回的消息开跑）。
   * 运行中的会话**不打断**——STALE-GUARD 在发送侧兜底（发送前的打字延迟里
   * 已撤回消息已被改档，救不了的那部分由他重发的新消息触发新一轮）。
   * @param {string} chatKey
   * @param {string} mid QQ 消息 id（OneBot 的 message_id）
   * @param {{bySelf?:boolean}} [opts] 自己撤回的（显示效果）——也照做（撤回就是撤回）
   */
  onRecall(chatKey, mid, opts = {}) {
    try {
      if (!this.store?.markRecalled) return;
      const hits = this.store.markRecalled(chatKey, mid) || [];
      const dropped = this.store.dropRecalledFromUnread?.(chatKey, mid) || 0;
      if (hits.length || dropped) {
        console.log(`[recall] ${chatKey}：撤回 ${hits.length} 条存档、剔 ${dropped} 条未读（mid=${mid}）`);
        this.emit('chat-update', chatKey);
      }
      // 未读清零 → 等待中的唤醒没有靶子了 → 干净撤掉（他重发的新消息会重新排程）
      const unreadLeft = this.store.unreadCount?.(chatKey) ?? 0;
      if (dropped > 0 && unreadLeft === 0) {
        const waitingId = this.pendingSessions.get(chatKey);
        if (waitingId) {
          this.#discardWaiting(waitingId);
          this.pendingSessions.delete(chatKey);
          // 定时器也停掉：防止到点空跑
          const timer = this.wakeTimers.get(chatKey);
          if (timer) { clearTimeout(timer); this.wakeTimers.delete(chatKey); }
          this.pendingWake.delete(chatKey);
          console.log(`[recall] ${chatKey}：未读已被撤空，撤掉等待中的唤醒（等他的新消息）`);
          this.emit('chat-update', chatKey);
        }
      }
    } catch (e) {
      console.log(`[recall] 处理异常：${e?.message ?? e}`);
    }
  }

  /** 防抖聚批：等待 wakeDelayMs，期间每来一条消息重置计时。 */
  /**
   * 机器人是否"正在对话中"：最近几条（排除本次触发批）里有它自己的发言。
   *
   * 真人不会在别人接着自己话往下说的时候突然装死。用它把随机概率抬到
   * store.inConversationPercent（默认 80），解决"聊到一半掉链子"（2026-09-11）。
   */
  /**
   * GROUP-FOCUS：这一条是不是在跟"我"说话。
   * 判据与 resolveContextTier 的召唤信号一致：@我 / 引用我的消息 / 叫我的名字或昵称 / 戳我。
   * 只认**正文**里的名字（剥掉引用块），否则"他引用别人时提到我名字"会被误判。
   */
  #isAddressedToMe(m, chatKey, cfg = null, selfIdOverride = '') {
    try {
      const c = cfg || getConfig();
      const text = String(m?.text ?? '');
      if (!text) return false;
      const selfNickname = c.persona?.selfNickname || this.onebot.selfNickname || '';
      const botName = c.persona?.botName || '';
      const selfId = selfIdOverride || this.onebot?.selfId || this.onebot.selfId || '';
      if (isAtMe(text, { selfNickname, botName, selfId })) return true;
      if (isPokedMe([m])) return true;
      const q = splitQuotePrefix(text);
      if (q.quotedMe) return true;
      // 叫名字（群友常直接喊"小柚""桐子"而不 @）
      const names = [selfNickname, botName].map((x) => String(x || '').trim()).filter((x) => x.length >= 2);
      const body = q.body || text;
      return names.some((n) => body.includes(n));
    } catch {
      return true;   // 判不出来就当"是在叫我"——宁可多算一次，不能漏掉真被点名的
    }
  }

  #inActiveConversation(chatKey, triggerEntries = []) {
    try {
      // FOCUS-VETO-COOLDOWN（2026-09-27）：聚焦刚判「他在跟别人聊」→ 接下来
      // 一小段时间别把这场对话当「她还在参与中」——否则对话中概率(80%)立刻
      // 把她拽回来，否决等于没做。
      const vetoAt = Number(this.focusVetoAt.get(String(chatKey)) || 0);
      if (vetoAt && Date.now() - vetoAt < 60_000) return false;
      const exclude = new Set((triggerEntries || []).map((m) => m && m.id).filter(Boolean));
      const tail = this.store.recent(chatKey, { limit: 12 }) || [];
      // 去掉本次未读，只看"它这次触发之前"的对话尾部
      const before = tail.filter((m) => !exclude.has(m.id));
      // SELF-TALK-GUARD: 不能只看"尾部有没有她自己发的" —— 她一插话就永久为真，
      // 随机概率被抬到 inConversationPercent(80%) 后自我维持，
      // 实测出「诶？→ 诶～」的抢话链（2026-09-14 19:02）。
      // 现在要求：她最后一条之后**有人点名/引用她**，才算真在跟她聊。
      return conversationIsWithMe(before, this.#selfTalkIds());
    } catch {
      return false;
    }
  }

  /**
   * JUST-REPLIED（2026-09-19）：他这批最早的未读消息距她**上一条**发言多久。
   * 返回 -1 = 她没发过话（或读不到）→ 不适用顺延；≥0 = 毫秒数。
   * 口径：triggerEntries 是 drainUnread 刚取走的批，她的上一条要从存档里找
   *（排掉这批非 self 消息之后，最近的 self 发言时间戳）。
   */
  #msSinceLastSelf(chatKey, triggerEntries = []) {
    try {
      const exclude = new Set((triggerEntries || []).map((m) => m && m.id).filter(Boolean));
      const tail = this.store.recent(chatKey, { limit: 20 }) || [];
      const mine = tail.filter((m) => m && m.self && m.ts && !exclude.has(m.id));
      if (!mine.length) return -1;
      const firstUnread = Math.min(...(triggerEntries || []).map((m) => Number(m?.ts) || Infinity).filter(Number.isFinite));
      if (!Number.isFinite(firstUnread)) return -1;
      return Math.max(0, firstUnread - Number(mine[mine.length - 1].ts));
    } catch {
      return -1;
    }
  }

  /**
   * JUST-REPLIED 的回退辅助：把 drainUnread 置为已读的这批消息翻回"未读"。
   * （不翻回去的话，顺延的那次 wake 会拿不到触发批、直接空跑。）
   * 幂等：只翻 read=true 且属于这批 id 的条目。
   */
  #unreadAgain(chatKey, entries = []) {
    try {
      const n = this.store.unreadAgain?.(chatKey, entries) || 0;
      return n > 0;
    } catch {
      return false;
    }
  }

  /**
   * 对"当前这批未读"做档位预判：这批消息值不值得机器人响应？
   *
   * scheduleWake（建等待会话前）与 wake（真正运行前）共用这一个函数，
   * 避免两处各写一份判定、日后逻辑漂移。
   *
   * 注意：这里**不消费**未读（用 peekUnread 只看不取），
   * 所以防抖窗口期间每次来新消息都可以重新预判 ——
   * 先来一句闲聊（不命中、不显示），接着有人 @ 机器人（命中、立刻显示）。
   *
   * @returns {{shouldRespond:boolean, tier:number, count:number, reason:string}}
   */
  /**
   * 把"群名片 + QQ 昵称"同步成**别名**存进记忆（每 10 分钟最多一次，失败静默）。
   *
   * 为什么需要：这个群大量用外号喊人 —— 有人的群名片是 20 字菜名串（`肥美猪骨鲜嫩小鸡炖汤…`），
   * 大家却喊他"酥炸鱼片"（QQ 昵称）；还有人名片伪装成系统通知，真名反而是昵称里的"灰灰"。
   * 不把这些记下来，模型看到"灰灰是猪"根本不知道在说谁（2026-09-11）。
   *
   * 只给**最近活跃的成员**建条目（最多 20 个），避免一次给 50 多人群建一堆空记忆文件。
   */
  async #syncMemberAliases(chatKey) {
    const [kind, chatId] = String(chatKey).split(':');
    if (kind !== 'group' || !chatId) return;
    // 平台群（group:web_...）没有 OneBot 群号，名册由平台随消息给，别去问 QQ。
    if (String(chatId).startsWith('web_')) return;
    const now = Date.now();
    if (now - (this.aliasSyncedAt.get(chatKey) || 0) < 10 * 60 * 1000) return;
    this.aliasSyncedAt.set(chatKey, now);
    try {
      const data = await this.onebot.call('get_group_member_list', { group_id: Number(chatId) });
      const list = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : []);
      if (!list.length) return;
      const byId = new Map(list.map((m) => [String(m.user_id), m]));

      // ── ① 短名表：写进 config.memberShortNames（提示词里所有渲染都读它）──
      // 只在"群名片会被截断"（≥10 字）时给短名，正常长度不动 —— 免得把大家习以为常的名字改掉。
      const next = { ...(getConfig().memberShortNames || {}) };
      const used = new Map();   // 短名 → 已占用的 uid 列表（撞名时再区分）
      for (const [uid, m] of byId) {
        const card = String(m.card || '').trim();
        if (!card || card.length < 10) { used.set(uid, null); continue; }
        const nick = cleanDisplayName(String(m.nickname || ''));
        let short = nick && nick.length <= 8 ? nick : shortName(card);
        if (!short) short = shortName(card);
        const holder = used.get(short);
        used.set(short, uid);
        if (holder && holder !== uid) {
          // 撞名（实测有两人名片只差一个 emoji）：后缀 QQ 后 4 位，宁可丑也不能认错人
          short = `${short}(${uid.slice(-4)})`;
        }
        next[uid] = short;
      }
      const changed = Object.keys(next).some((k) => next[k] !== (getConfig().memberShortNames || {})[k])
        || Object.keys(getConfig().memberShortNames || {}).length !== Object.keys(next).length;
      if (changed) {
        try { updateConfig({ memberShortNames: next }); } catch { /* 写配置失败不影响聊天 */ }
      }

      // ── ② 别名：群名片 + QQ 昵称都记进记忆，供"别人喊外号"时对身份 ──
      let n = 0;
      for (const a of this.store.activeMembers(chatKey, 20)) {
        const m = byId.get(String(a.userId));
        if (!m) continue;
        const card = String(m.card || '').trim();
        const nick = String(m.nickname || '').trim();
        const aliases = [...new Set([card, nick].filter(Boolean))];
        if (!aliases.length) continue;
        if (this.memory.setAliases(chatKey, a.userId, aliases, { name: card || nick })) n += 1;
      }
      if (n) console.log(`[alias] ${chatKey} 同步 ${n} 位群友的群名片/昵称作为别名`);
    } catch { /* 拉不到成员列表不影响聊天 */ }
  }

  /**
   * CONTENT-POLICY：本会话该走哪个通道 + 要不要启用 R18 保护。
   *
   * ⚠️ 2026-09-15 拆开两件事（原来绑在一个开关上，是个陷阱）：
   *   · `preferFallbackForR18` 原本同时管"R18 直连备用通道"**和**"要不要给 __r18"。
   *     而 `__r18` 是 llm.js 里**三道 R18 保护的唯一开关**：
   *       ① 硬拒答（"我无法提供…"）→ 换通道重试
   *       ② 角色内推拒（"这种话我不接的"）→ 同通道补一次 + 语气重置
   *       ③ 预算重试
   *     于是"关掉 R18 直连备用"的代价是**连三道保护一起关掉** → 拒答反而变多。
   *     现在：只要是 R18 会话就带 __r18（保护永远在）；通道怎么选由开关决定。
   *   · preferFallbackForR18=true  → 主动走备用通道（躲审核，但备用模型语气平）
   *     preferFallbackForR18=false → 走主模型（语气最好），**被拒/被 400 拦时才临时切备用**
   *                                  （那两条兜底在 llm.js 里，与本开关无关，永远生效）
   */
  #contentPolicyChannel(cfg, chatKey, apiNow, triggerText = '') {
    try {
      const p = contentPolicyOf(cfg);
      if (!p.enabled) return {};
      if (!isR18Chat(cfg, chatKey)) return {};
      // FREE-FLOW（2026-10-15，Nono："太绕了，根据用户在说什么自由推演"）：
      // __r18 的唯一口径 = **场景标记活着**（r18-immersion 插件跟对话走——他说
      // "拉你们去洗澡"，场景词心跳自然标上）。动量/意图正则全拆（自续循环实锤）。
      // 场景没活着的轮次零 R18 机关，模型凭上下文自由说话；对话真走进去了，
      // 心跳自动标场景，机关自动回来。
      // ⚠ 只认 kind==='scene'——immersion.json 里还有 batch-fix/全局表达规范这类
      //   注解条目（batch-coherence 每轮都写），把它们当"场景"= 机关永远武装
      //   （13:55 实锤：batch-fix 条目 6min TTL 内 r18=1）。
      let sceneLive = false;
      try {
        const e = readImmersion(chatKey);
        sceneLive = !!e && e.kind === 'scene';
      } catch { sceneLive = false; }
      if (!sceneLive) return {};
      // 通道：只有显式开了 preferFallbackForR18 才主动切
      if (!p.preferFallbackForR18) return { __r18: true };
      const fb = fallbackChannel(cfg, { baseUrl: apiNow?.baseUrl || cfg.api?.baseUrl }, false);
      if (!fb) return { __r18: true };
      console.log(`[content-policy] ${chatKey} 是 R18 场景 → 本轮走备用通道 ${fb.model || '(默认模型)'}`);
      return { ...fb, __r18: true };
    } catch { return {}; }
  }

  /** SELF-TALK-GUARD: 我的三个身份标识（@我 / 叫我名字 / 引用我 都靠它们判）。 */
  #selfTalkIds() {
    let cfg = {};
    try { cfg = getConfig() || {}; } catch { /* 配置读不到就只靠 onebot */ }
    return {
      selfNickname: cfg.persona?.selfNickname || this.onebot.selfNickname || '',
      botName: cfg.persona?.botName || '',
      selfId: cfg.onebot?.selfId || this.onebot.selfId || ''
    };
  }

  /** SELF-TALK-GUARD: 尾部她的自发发言状态（现算，不存状态 —— 防抖期反复预判不会重复计数）。 */
  #selfTalkState(chatKey, triggerEntries = []) {
    try {
      const exclude = new Set((triggerEntries || []).map((m) => m && m.id).filter(Boolean));
      const tail = (this.store.recent(chatKey, { limit: 40 }) || []).filter((m) => m && !exclude.has(m.id));
      return selfTalkStateFrom(tail, this.#selfTalkIds());
    } catch {
      return { unpromptedStreak: 0, lastUnpromptedAt: 0, prompted: false };
    }
  }

  /**
   * SELF-TALK-GUARD: 随机插话闸。**只拦 tier 3（随机命中）** ——
   * 被 @ / 被引用 / 被戳 / 关键词 / 查询指令 一律原样放行，绝不误伤。
   * 拦住时把 shouldRespond 改成 false，调用方（wake 前的预判）就会直接把这批标记已读、不叫模型。
   */
  #selfTalkGate(chatKey, tierResult, entries = []) {
    try {
      if (Number(tierResult?.tier) !== 3) return tierResult;
      const ids = this.#selfTalkIds();
      if (isAddressedTo(entries, ids)) return tierResult;
      const st = this.#selfTalkState(chatKey, entries);
      let g = {};
      try { g = getConfig().selfTalk || {}; } catch { /* 用默认值 */ }
      const rule = selfTalkRule({
        tier: tierResult.tier,
        addressed: false,
        unpromptedStreak: st.unpromptedStreak,
        lastUnpromptedAt: st.lastUnpromptedAt,
        cooldownMs: Number(g.interjectCooldownMs) > 0 ? Number(g.interjectCooldownMs) : SELFTALK_DEFAULTS.interjectCooldownMs,
        maxStreak: Number.isFinite(Number(g.maxSelfStreak)) ? Number(g.maxSelfStreak) : SELFTALK_DEFAULTS.maxSelfStreak
      });
      if (rule.block) {
        return { ...tierResult, shouldRespond: false, reason: `自言自语闸·${rule.reason}`, selfTalkBlocked: rule.reason };
      }
      return tierResult;
    } catch {
      return tierResult;   // 闸门本身出错就当没闸，绝不因它挡了正常回话
    }
  }

  #predictTier(chatKey) {    const cfg = getConfig();
    const entries = this.store.peekUnread(chatKey, 200) || [];
    const r = resolveContextTier({
      triggerEntries: entries,
      selfNickname: cfg.persona?.selfNickname || this.onebot.selfNickname || '',
      botName: cfg.persona?.botName || '',
      selfId: cfg.onebot?.selfId || this.onebot.selfId || '',
      cfg: storeConfigForChat(chatKey),   // 按会话取档位：统一开关关闭时各群可以有独立滑条
      inConversation: this.#inActiveConversation(chatKey, entries),
      chatKey   // CTX-BREATH：档 3 扩窗只对群聊生效
    });
    // 没有未读就不算"需要响应"（防抖窗口刚建立时的空转）
    if (entries.length === 0) return { ...r, shouldRespond: false, reason: '无未读' };
    // SELF-TALK-GUARD: 随机插话闸（只拦 tier 3）
    const gated = this.#selfTalkGate(chatKey, r, entries);
    // ── TOPIC-CONTINUATION（2026-09-19，Nono："群里艾特聊完后他又发了消息，
    //    检索这句和刚聊的内容是不是同一个话题，是就回复而不是静默"）──
    // 实案（群 1098345913）：他 @ 她聊完，几秒后补一句没 @ 的同话题尾巴
    //（「又没说不让色色」「逛街去了啊，行」）→ 档位未命中 → 静默。真人不会聊到一半装死。
    // 只救**群聊 + 档位未命中 + 她刚参与过这段对话**的批；救回后按 tier 3 的条数带上下文。
    // 注意不救「自言自语闸」拦下的（那是她自说自话太密，不是他在接话）。
    if (gated.shouldRespond === false && !gated.selfTalkBlocked && String(chatKey).startsWith('group:')) {
      try {
        const exclude = new Set(entries.map((m) => m && m.id).filter(Boolean));
        const recent = (this.store.recent(chatKey, { limit: 40 }) || []).filter((m) => !exclude.has(m.id));
        const hit = topicContinuationHit({ entries, recent, now: Date.now(), cfg });
        if (hit?.hit) {
          return {
            ...gated,
            shouldRespond: true,
            tier: 3,
            count: hit.count || 12,
            reason: `${hit.reason}(${hit.sim})`,
            topicContinuation: true
          };
        }
      } catch { /* 判定失败就维持原判定（宁可少救，不能误救出新 bug） */ }
    }
    return gated;
  }

  /**
   * 自适应防抖窗口：同一个人连发几条时，别每条都单独跑一遍完整流程。
   *
   * 关键：一串的边界是"安静下来"，不是"跑过一次"。
   * 之前把状态在每次运行开始时清掉，结果窗口只在两条消息间隔小于 wakeDelayMs 时才生效 ——
   * 而真人连发的间隔是 10~30 秒，于是几乎永远不合并，只偶尔把快速两连击拖成 15 秒才回。
   *
   * 现在的规则：
   *   - 被点名（@ 或命中关键词）→ wakeDelayMs，秒回；
   *   - 距上一条消息超过 idle（默认 30s）→ 新的一串 → wakeDelayMs，单发也秒回；
   *   - 还在同一串里（上一条就在刚才）→ 等 burstSettleMs 看还有没有下文，
   *     整串最多等 burstMaxWaitMs，到点就开跑并重新开一串；
   *   - burstSettleMs / burstMaxWaitMs 任一为 0 = 关闭，退回固定 wakeDelayMs。
   *
   * 用真实消息时间线模拟（9/6-9/9，6,300 条入站消息）：
   *   settle=10s → 少跑 27% 的运行，平均晚回 +3.5s；settle=15s → 少跑 33%，平均晚回 +4.7s。
   */
  #burstDelayMs(chatKey, pointed) {
    const cfg = getConfig();
    // STAGGER（2026-10-11→2026-10-14 改）：三机位同触发时错峰。
    // 旧版：固定 wakeDelayExtraMs（小柚 0 / 桐子 3000 / 椿花 7000）→ 每次顺序一样。
    // 新版：动态优先级 —— 基础错峰 2000ms 保底（不撞车），额外延迟随机化（0-5000ms 随机），
    // 这样每次谁先回都不固定，但仍有错峰间距。
    // 性格对齐：保留轻微的性格倾向（大姐概率上更早），但不强制每次都她先。
    const botName = String(cfg.persona?.botName || '').trim();
    // 性格倾向权重：小柚偏快（权重高），椿花偏慢（权重低）
    const tendency = botName === '小柚' ? 0.7 : botName === '桐子' ? 0.5 : 0.3;
    // 随机 [0,1)，乘以性格倾向 → 小柚大概率靠前但不保证每次
    const randomFactor = Math.random();
    const dynamicExtra = Math.round(randomFactor * tendency * 5000); // 0-3500ms（小柚）/ 0-2500（桐子）/ 0-1500（椿花）
    // 加一个保底错峰（基于 slotId 的固定偏移，避免完全同时间）
    const slotOffset = Math.max(0, Number(cfg.api?.slotId) || 0) * 800; // 小柚 0 / 桐子 800 / 椿花 1600
    const base = Math.max(0, Number(cfg.wakeDelayMs) || 2000) + slotOffset + dynamicExtra;
    const settle = Math.max(0, Number(cfg.burstSettleMs) || 0);
    const maxWait = Math.max(settle, Number(cfg.burstMaxWaitMs) || 0);
    const now = Date.now();
    const idle = Math.max(30000, settle * 2);
    const prev = this.lastMsgAt.get(chatKey) || 0;
    this.lastMsgAt.set(chatKey, now);

    if (pointed || settle === 0 || maxWait === 0) return base;
    // 隔了好一阵子才说话 = 新的一串：单发照旧秒回
    if (!prev || now - prev > idle) {
      this.burstStart.set(chatKey, now);
      return base;
    }
    // 还在同一串里：等到没人再说话为止（但整串最多等 maxWait）
    let started = this.burstStart.get(chatKey) || prev;
    if (now - started >= maxWait) started = now;
    this.burstStart.set(chatKey, started);
    return Math.max(base, Math.min(settle, started + maxWait - now));
  }

  async scheduleWake(chatKey, delay = null) {
    // ── GROUP-FOCUS（2026-10-25，Nono：「会话卡死了，改成不是关键词@就不要思考；
    //    不包含已经在聊天的情况；需要聚焦在和自己聊天的人身上，不然会一直不回复」）──
    //
    // 亲测现场：3210 会话页 101 条 waiting（最老 15 天），同一个群十几条"等待中"堆着；
    // 她说完话之后群里别人聊别人的，她还在按 4.3% 掷骰子准备插嘴 → 每次都要预判、
    // 要建等待会话，**没人跟她说话时也在烧**。
    //
    // 规则：群聊里这批新消息**没有一句是在跟她说话**（没 @ / 没引用 / 没戳 / 没叫名字）
    // → 不排 wake、不建等待会话、不进模型。私聊永远放行（只有一个人，天然是"跟她聊"）。
    // 「已经在聊天」不在这里判 —— 那是 #inActiveConversation 的职责，而它要求的是
    // "她上一条之后有人点名/引用/叫她名字"，正好就是 #isAddressedToMe 认得出的那几种，
    // 所以这条闸不会把正在聊的人误杀。
    // ── PLATFORM-GROUP（2026-10-30，Nono："群聊应该有禁言 @ 功能"）──────────────
    // 自有平台的群聊（group:web_xxx）**已经由平台按 @ 名单筛过一遍**：没被 @ 的
    // Bot 根本收不到 onIncoming，禁言的连话都发不出去。这里再按 QQ 群的
    // "@我 / 叫我名字"文本启发式判一次，等于把自己筛过的消息再筛掉一遍 ——
    // 实测「大家都收到了吗」三台全静默，就是这个双闸。
    // 平台群直接放行，判定权留在平台侧（QQ 群逻辑一个字不改）。
    const isPlatformGroup = String(chatKey || '').startsWith('group:web_');
    if (String(chatKey || '').startsWith('group:') && !isPlatformGroup) {
      try {
        const cfgF = getConfig();
        const entriesF = (this.store.peekUnread(chatKey, 200) || []).filter((m) => m && !m.self);
        // ── FAMILY-ADMIT（2026-10-27 14:0x，Nono："我现在聊天她们只会有一个人回应太冷清了"）────
        // 病灶：这道闸对**家庭群**也一视同仁——他 @ 谁就只有谁"被点名"，另外两台在这里
        // 直接 return，**根本走不到**后面的 FAM-MUST-ANSWER / SECOND-VOICE。
        // 3 天 73 条他的消息实测：54 条只有 1 个 bot 回（被 @ 的那个），19 条 0 个
        // （没点名 → 三台全被这道闸挡掉），**从未出现 2 个以上**。
        // 家里不该这样：他在客厅说话，其他两个不该像不存在。
        // 修法：家庭群 + 他发的消息 → 放行到下面的必回/第二声音逻辑
        // （由 fam-claim 抢答锁保证不会三台齐上，SECOND-VOICE 最多再加一个声音）。
        // 非家庭群、以及家庭群里姊妹之间的消息，仍走原闸（不回头吃"句句都接"的亏）。
        let familyOwnerMsg = false;
        try {
          const ownerQq = String(cfgF?.persona?.ownerQq || '').trim();
          familyOwnerMsg = isFamilyGroup(chatKey) && ownerQq
            && entriesF.some((m) => String(m.senderId || '') === ownerQq);
        } catch { familyOwnerMsg = false; }
        if (entriesF.length && !familyOwnerMsg && !entriesF.some((m) => this.#isAddressedToMe(m, chatKey, cfgF))) {
          const stale = this.pendingSessions.get(chatKey);
          if (stale) { this.#discardWaiting(stale); this.pendingSessions.delete(chatKey); }
          // ── READ-FIX（2026-10-27 13:2x，家群实锤）────────────────────────────
          // 原来这里**只 return、不标已读** → 这批"跟她们无关"的消息永远挂在 unread 上。
          // 两个后果（10-27 家群实测）：
          //   ① `#proactiveCandidates` 要求 `meta.unread === 0` → 家群从此永远进不了
          //      fam-lively 自发开口（最后一次触发 10-25 14:19，之后一次没有）；
          //   ② 10 小时前的旧消息混进下一轮触发批 —— 他 12:32 说「还没起床吗」，
          //      触发批里却带着 01:57 的「睡觉了」，于是她中午回"这么早""你还没醒呢"。
          // 修法与该函数下面"档位未命中"的静默分支一致：**沉入历史（标已读），不建会话**。
          // 标已读不等于丢掉：下次真被点名时它们照样作为【过去状态】的已读历史带上。
          const marked = this.store.markAllRead(chatKey);
          if (marked) console.log(`[group-focus] ${chatKey}：${marked} 条与她们无关 → 标已读沉入历史（不建会话）`);
          return;   // 这批跟她们无关：不留等待会话、不进模型
        }
      } catch { /* 判定失败照旧走原流程（宁可多看一眼，不能漏接被点名的） */ }
    }
    // 12-burst-wake: 显式 delay（drain/补处理）照旧；否则走自适应连发窗口。
    // "被点名"必须**单独算**：档位结果看不出来 —— tier 配成 4 时 @ 也返回"全部响应"，
    // 拿 tier 判会让被 @ 的消息也白等一个连发窗口。
    const t0Burst = Date.now();
    let auto = null;
    if (delay === null || delay === undefined) {
      let pointed = false;
      try {
        const cfg0 = getConfig();
        const entries0 = this.store.peekUnread(chatKey, 200) || [];
        const texts0 = entries0.map((e) => String(e?.text ?? ''));
        const nick0 = cfg0.persona?.selfNickname || this.onebot.selfNickname || '';
        pointed = texts0.some((x) => isAtMe(x, { selfNickname: nick0, botName: cfg0.persona?.botName || '', selfId: this.onebot?.selfId || this.onebot.selfId || '' }))
          || isPokedMe(entries0) || isQueryCommand(entries0);
      } catch { pointed = false; }
      try { auto = this.#burstDelayMs(chatKey, pointed); } catch { auto = null; }
    }
    const ms = delay ?? auto ?? Math.max(0, Number(getConfig().wakeDelayMs) || 2000);
    if (this.pendingWake.has(chatKey)) clearTimeout(this.wakeTimers.get(chatKey));
    this.pendingWake.add(chatKey);

    // 等待窗口 > 0：在会话页立刻创建“等待中”会话，并随新消息重置倒计时
    //
    // ⚠️ 先预判再创建：档位非 4 时，若这批消息确定不会响应，
    //    就**不创建**"等待中"会话 —— 否则用户会在会话页看到一堆
    //    等半天最后变成"中止"的条目，既干扰又让人以为出了错。
    //    窗口结束前若来了新消息且命中，届时再创建（见下面 pendingSessions 分支）。
    if (ms > 0 && !this.runningChats.has(chatKey)) {
      const predicted = this.#predictTier(chatKey);
      if (predicted.shouldRespond === false) {
        // 不响应：把已存在的等待会话撤掉（例如刚被艾特、随后判定又不成立的情况）
        const stale = this.pendingSessions.get(chatKey);
        if (stale) {
          this.#discardWaiting(stale);   // 干净消失，不留"中止"
          this.pendingSessions.delete(chatKey);
        }
        this.emit('chat-update', chatKey);
        // 定时器仍然保留：窗口内可能来新消息，届时重新预判
      } else {
      const unread = this.store.peekUnread(chatKey, 3);
      const first = unread[0];
      const summary = first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '等待新消息聚批';
      const waitUntil = Date.now() + ms;
      const existing = this.pendingSessions.get(chatKey);
      if (existing) {
        const s = this.sessions.get(existing);
        if (s && s.status === 'waiting') {
          s.waitUntil = waitUntil;
          s.triggerSummary = summary;
          s.trigger = unread;
          s.triggerText = unread.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
          this.sessions.update(s.id);
          this.emit('session-update', s.id);
        } else {
          this.pendingSessions.delete(chatKey);
        }
      }
      if (!this.pendingSessions.has(chatKey)) {
        const session = this.sessions.create({
          chatKey,
          trigger: unread,
          triggerSummary: summary,
          status: 'waiting',
          waitUntil
        });
        this.pendingSessions.set(chatKey, session.id);
        this.emit('session-start', { sessionId: session.id, chatKey, status: 'waiting', triggerSummary: summary });
      }
      this.emit('chat-update', chatKey);
      }
    }

    const timer = setTimeout(() => {
      this.pendingWake.delete(chatKey);
      const waitingId = this.pendingSessions.get(chatKey);
      this.pendingSessions.delete(chatKey);
      if (this.paused || this.aborted || this.runningChats.has(chatKey)) {
        if (waitingId) this.#finishWaiting(waitingId, 'aborted');
        return;
      }
      this.wake(chatKey, { waitingSessionId: waitingId ?? null })
        .catch((error) => console.error(`[orchestrator] wake ${chatKey} 出错:`, error));
    }, ms);
    this.wakeTimers.set(chatKey, timer);

    // ── JEV burstSettleGate 连发防抖精修（2026-09-22 自沫铃整合版移植）────
    // 死计时（上面 setTimeout）照旧是兜底；这里**异步**问一次本地 0.8B「他说完了没」，
    // 判「完」且高置信（p≥0.8 margin≥1.0）就把等待窗口缩回 wakeDelayMs ——
    // 原版实测：「总是等」在串内只有 40%~47% 是对的（一半以上白等）；
    // 高置信判「完」时 25 次里 22 次真说完（88%）。只做缩短，不做延长。
    // 护栏：已排更早的定时器被替换时直接放弃；新消息进来（scheduleWake 重入）
    // 会清掉旧 timer，这里的提前触发只在 timer 还是"这一个"时生效。
    // BURST-IDLE（2026-10-19）：连发合并关着（settle/maxWait 为 0）时 ms 恒等于 base，
    // 提前触发时刻 = t0 + 判官耗时 + (base - 判官耗时) = 原定时器 —— 判定结果一次也改不了
    // 时序。台账 2.35 万条里这类空转占全部（1,401 超时 + 1,294 busy 都在挤并发槽）。
    // 没有合并窗口就根本不问。
    const __settle = Math.max(0, Number(getConfig().burstSettleMs) || 0);
    const __maxWait = Math.max(__settle, Number(getConfig().burstMaxWaitMs) || 0);
    if (__settle > 0 && __maxWait > 0 && ms > Math.max(0, Number(getConfig().wakeDelayMs) || 2000) + 50) {
      try {
        const { jevBurstDone } = await import('./local-jev.js');
        const unreadNow = this.store.peekUnread(chatKey, 4) || [];
        const lastMsg = [...unreadNow].reverse().find((m) => m && !m.self && String(m?.text || '').trim());
        const prevMsg = [...unreadNow].reverse().filter((m) => m && !m.self && String(m?.text || '').trim())[1] || null;
        if (lastMsg) {
          const r = await jevBurstDone({ text: String(lastMsg.text || ''), recent: prevMsg ? String(prevMsg.text || '') : '', senderId: String(lastMsg.senderId || '') });
          if (r && r.done === true && this.wakeTimers.get(chatKey) === timer && this.pendingWake.has(chatKey)) {
            clearTimeout(timer);
            const base = Math.max(0, Number(getConfig().wakeDelayMs) || 2000);
            const early = setTimeout(() => {
              this.pendingWake.delete(chatKey);
              const wid = this.pendingSessions.get(chatKey);
              this.pendingSessions.delete(chatKey);
              if (this.paused || this.aborted || this.runningChats.has(chatKey)) {
                if (wid) this.#finishWaiting(wid, 'aborted');
                return;
              }
              this.wake(chatKey, { waitingSessionId: wid ?? null })
                .catch((error) => console.error(`[orchestrator] wake ${chatKey} 出错:`, error));
            }, Math.max(300, base - (Date.now() - t0Burst)));
            this.wakeTimers.set(chatKey, early);
            console.log(`[localJev] 连发防抖提前触发（${chatKey}，判定「说完了」p=${(r.p || 0).toFixed(2)}）`);
          }
        }
      } catch { /* 防抖精修失败 = 死计时照旧，绝不影响 */ }
    }
  }

  /**
   * 丢弃一个"等待中"会话：让它从会话页**干净消失**，而不是变成"中止"。
   *
   * 用于档位判定"这次不响应"的场景 —— 用户看到的应该是"什么都没发生"，
   * 而不是一条等了半天最后标着"中止"的条目（那会让人以为机器人坏了）。
   * 只有真正运行过（消耗了 token）的会话才走 #finishWaiting 留痕。
   */
  #discardWaiting(sessionId) {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    this.sessions.discard(sessionId);
    this.emit('session-end', {
      sessionId,
      chatKey: s?.chatKey || '',
      status: 'discarded',
      discarded: true
    });
  }

  // ── JUDGE-CARD（2026-09-25，借鉴 QQ-Agent 设计交接文档："用户能看见它为什么没回，
  //    比它回了更重要"）────────────────────────────────────────────────────
  // 静默轮的判定证据挂到等待会话上：session.messages 里追加一条 auxiliary 标记的
  // 判定卡（不进模型对话，纯 UI/审计），然后把会话 finish 成 'skipped' 而不是
  // discard —— 会话列表里能看到"这轮为什么没说话"。判定卡统一结构：
  //   { kind:'judge', judge:'ctxGate', label, positive, result, reason, input, ms }
  // 走 sessions.messages 而不是另开文件：UI 会话页零改动渲染链（渲染层只挑
  // item.judge 分支），LoRA 淘洗时也能从 session 里拿到带上下文的判定样本。
  #noteJudgeCard(waitingSessionId, card) {
    try {
      if (!waitingSessionId) return;
      const s = this.sessions.current.get(waitingSessionId);
      if (!s) return;
      s.messages.push({
        role: 'assistant',
        content: `[判定] ${card.label}`,
        auxiliary: 'jev-judge',
        judge: {
          kind: 'judge',
          judge: String(card.judge || ''),
          label: String(card.label || ''),
          positive: card.positive === true,
          result: String(card.result || ''),
          reason: String(card.reason || ''),
          input: String(card.input || '').slice(0, 200),
          ms: Number(card.ms) || 0
        }
      });
      this.sessions.update(waitingSessionId);
    } catch { /* 判定卡失败绝不影响主流程 */ }
  }

  /** 静默收尾：记判定卡 + finish('skipped')（替代裸 discard —— 保留"为什么没回"）。 */
  #finishSkipped(waitingSessionId, card) {
    if (!waitingSessionId) return;
    this.#noteJudgeCard(waitingSessionId, card);
    const s = this.sessions.current.get(waitingSessionId);
    if (s && s.status === 'waiting') {
      this.sessions.finish(waitingSessionId, 'skipped');
      this.emit('session-end', { sessionId: waitingSessionId, chatKey: s.chatKey, status: 'skipped' });
    } else if (s) {
      // 已不处于 waiting（理论上不该到这）：至少卡片已挂上
    }
  }

  #finishWaiting(sessionId, status, error = '') {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    if (!s || s.status !== 'waiting') return;
    if (error) s.error = error;
    this.sessions.finish(sessionId, status);
    this.emit('session-end', { sessionId, chatKey: s.chatKey, status, error: s.error || null });
  }

  /** 手动触发一次处理（UI 按钮）。 */
  forceWake(chatKey) {
    if (this.runningChats.has(chatKey)) return false;
    this.scheduleWake(chatKey, 0);
    return true;
  }

  // ── 核心循环 ───────────────────────────────────────────────────────────

  async wake(chatKey, { proactive = false, waitingSessionId = null, wakeReason = '', forceRespond = false } = {}) {
    // ── SINGLE-FLIGHT（2026-10-16，Nono 截图实锤：同会话 3 轮并发抢槽卡死）──────
    // 旧逻辑 runningChats.add 发生在 L2297（drainUnread/档位判定等大量 await 之后）
    // —— 他连发 3 条消息，3 个 wake 并发进来时都还没走到 add → 全部通过 has() 检查
    // → 同一会话 3 轮并发（抢同一 slot 排队 + 各自回复一遍）。改为**入口占位**：
    // 第一轮立刻占住 chatKey，后续触发在门口被挡；消息留在未读里，由本轮
    // drainUnread 一起带进 trigger（合并成一条回复），或运行结束后 drain 接管。
    if (this.runningChats.has(chatKey)) {
      // 保险丝（2026-10-16，10:21 轮挂死致占位泄漏实锤）：占位超 5 分钟 = 上轮的
      // await 永不返回（inner 挂死）→ 壳 finally 永不执行 → 后续 wake 全被挡、
      // 全部积压成"等待中"。强制接管，别让一次挂死冻死整个会话。
      const since = Number(this.runningChatsAt.get(chatKey)) || 0;
      if (since && Date.now() - since < 5 * 60 * 1000) return;
      console.log(`[wake] ${chatKey}：占位超 5 分钟（上轮挂死）→ 强制接管重开一轮`);
    }
    this.runningChats.add(chatKey);
    this.runningChatsAt.set(chatKey, Date.now());
    try {
      return await this.#wakeInner(chatKey, { proactive, waitingSessionId, wakeReason, forceRespond });
    } finally {
      this.runningChats.delete(chatKey);   // 幂等：inner 主流程 finally 已删过也无妨
      this.runningChatsAt.delete(chatKey);
    }
  }

  async #wakeInner(chatKey, { proactive = false, waitingSessionId = null, wakeReason = '', forceRespond = false } = {}) {
    console.log(`[wake-DBG] ${chatKey} inner 进入 paused=${this.paused} aborted=${this.aborted} conc=${this.runningChats.size} waitingId=${waitingSessionId ?? '-'} reason=${wakeReason || '-'}${proactive ? ' proactive' : ''}`);
    if (this.aborted) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return; }
    if (this.paused && !proactive) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return; }
    // （壳的 wake 已占位，这里不再查 has——查了会撞自己的占位直接 return）

    // ── REST-GATE（2026-10-27）：主动轮的统一"他刚喊停"闸 ──────────────────
    // 五条主动路（lead-mode / sister-reply / jealousy-join / proactive-chat /
    // orchestrator 自己的 fam-lively）各自判停，谁漏一个词就漏一条：实锤 00:33
    // 他说「休息吧」、00:38/00:41 又说「快休息吧」，lead-mode 仍在 00:46 唤醒。
    // 统一放这里：只要**他最后一条消息**是休息/收尾（30 分钟内），任何主动轮都不开。
    // 只拦 proactive：真人消息轮永远放行（他休息后又开口说话，应该正常回）。
    if (proactive) {
      try {
        const __cfgRest = getConfig();
        const __rg = restGate(this.store.recent(chatKey, { limit: 12 }) || [], {
          now: Date.now(),
          ownerQq: String(__cfgRest.persona?.ownerQq || __cfgRest.persona?.adminQq || ''),
          cfg: __cfgRest.proactiveRest
        });
        if (__rg.block) {
          console.log(`[rest-gate] ${chatKey}：他最后一条是「${__rg.quote}」→ 主动轮取消（${wakeReason || 'proactive'}）`);
          if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', 'rest-gate');
          return;
        }
      } catch (e) {
        // 判不了就放行：主动线哑掉比多主动一次更糟
        console.log(`[rest-gate] ${chatKey}：判定异常（本轮放行）${e?.message || e}`);
      }
    }

    // SCENE-GATE（2026-10-28，Nono："分不清我在干什么色色"）────────────────
    // 病灶（实锤）：小柚 10-27 20:15~20:22 连开 7 轮、椿花 10-28 11:45~12:03 连开 20 轮
    // **全部插在他正在做的那种事中间**（距他上一条 31~117 秒）。每一轮的 prompt 里
    // 【场面进度·事实：已经进去了】和【你主动开口·今天的由头：累】同屏，而
    // 【本次唤醒】被 REPLY-ANCHOR 钉在最后 → 她照着"今天做了什么事"说话。
    // 修法：场景活着（r18-immersion 标了场景）时，任何后台主动轮一律不开。
    // 他要她说话会自己开口（真人消息轮永远放行）；lead/summon 是他显式点名，照旧豁免。
    if (proactive) {
      try {
        const __allowScene = ['lead', 'summon', 'owner-command'].includes(String(wakeReason || '').toLowerCase());
        if (!__allowScene && String(chatKey).startsWith('private:')) {
          const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 60000));
          if (readImmersion(chatKey)) {
            console.log(`[scene-gate] ${chatKey}：场景进行中 → 取消后台主动轮（${wakeReason || 'proactive'}）`);
            if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', 'scene-gate');
            return;
          }
        }
      } catch { /* 判不了就放行：主动线哑掉比多主动一次更糟 */ }
    }

    // RECENT-OWNER-GATE（2026-10-28）：主人刚说过话时，后台主动轮暂缓。
    // 症状：小柚私聊短时间内连发多个 proactive，会和 owner 正在进行的对话交错；
    // respectRecentReply 默认 false，且插件级设置漏不到 fam-lively / follow-up / 其它来源。
    // 统一在 wakeInner 入口判，避免插件分别维护静默规则。
    // 只有显式 lead-mode 或 owner summon 保留豁免；hot-urge 是后台根据对端消息推断的插话，
    // 即使是"吃醋加入"也要先等 owner 当前这段对话停下来。
    if (proactive) {
      try {
        const __cfgRecent = getConfig();
        const __allowRecent = ['lead', 'summon', 'owner-command'].includes(String(wakeReason || '').toLowerCase());
        const __rg = recentOwnerGate(this.store.recent(chatKey, { limit: 40 }) || [], {
          now: Date.now(),
          ownerQq: String(__cfgRecent.persona?.ownerQq || __cfgRecent.persona?.adminQq || ''),
          allowRecent: __allowRecent,
          windowMs: Number(__cfgRecent.proactiveRest?.recentOwnerWindowMs) || 10 * 60 * 1000
        });
        if (__rg.block) {
          console.log(`[recent-owner-gate] ${chatKey}：owner ${Math.round(__rg.ageMs / 1000)}s 前刚说过话 → 取消后台主动轮（${wakeReason || 'proactive'}）`);
          if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', 'recent-owner-gate');
          return;
        }
      } catch (e) {
        console.log(`[recent-owner-gate] ${chatKey}：判定异常（本轮放行）${e?.message || e}`);
      }
    }

    // 模型未设置：不产生报错会话，消息保留为未读；设置模型后（下一条消息或手动唤醒）自动补处理
    if (!String(getConfig().api.model || '').trim()) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '模型未设置');
      return;
    }

    // 全局并发限制：满了就稍后重试
    if (this.runningChats.size - 1 >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)) {
      // -1：壳已为本轮 add 占位（SINGLE-FLIGHT），size 含自己——不减会把"自己"算进
      // 并发数，maxConcurrentRuns=1 时每一轮都"并发满"无限重试（03:18 wake-DBG 实锤：
      // conc=1 即判满，全系统瘫痪）。减掉自己后，剩余名额才是真实的其它会话并发。
      console.log(`[wake-DBG] ${chatKey} 并发满（${this.runningChats.size - 1}）→ 3s 后重试`);
      if (waitingSessionId) {
        const s = this.sessions.get(waitingSessionId);
        if (s && s.status === 'waiting') {
          this.sessions.current.get(waitingSessionId).waitUntil = Date.now() + 3000;
          this.sessions.update(waitingSessionId);
          this.emit('session-update', waitingSessionId);
        }
      }
      setTimeout(() => {
        if (!this.runningChats.has(chatKey) && !this.paused && !this.aborted) {
          this.scheduleWake(chatKey, 0);
        }
      }, 3000);
      return;
    }

    // ── 档位：先判断"这批消息值不值得回应"，再决定要不要取走未读 ──
    //
    // 关键顺序：判定必须发生在 drainUnread() 之前。
    // drainUnread 会把未读取走并全部置为已读（作为触发批），
    // 如果先取走再判定，未命中时就拿不到"该标记已读"的对象了。
    //
    // 未命中时：标记已读、不创建会话、不调模型 —— 这才是省 token 的关键
    // （消息内容仍留在存档里，日后被艾特时会作为"已读历史"带进提示词）。
    const cfgNow = getConfig();
    let pendingEntries = [];
    // 门禁判定结果。**必须一路复用到下面算"带多少条历史"那里**——见下方注释。
    let gateTier = null;
    // ⭐ SLEEP-GATE-ROOT-FIX（2026-10-04，Nono"全修了"①·真凶）：__isFamily 必须声明在
    //    wake() 函数体层。原先它声明在下面的 if (!proactive) 块内——而 SELF-STATE 睡眠闸
    //    （函数体层）也引用它 → 消息触发的每一轮在闸里抛 "__isFamily is not defined"，
    //    被闸的 catch 静默吞掉 → **睡着的 bot 在消息轮全数放行**（椿花 10-04 凌晨实锤：
    //    status=sleeping 整晚、两群 24 条；主动轮因 `!proactive &&` 短路反而次次被拦）。
    //    现在声明上提，闸内赋值降级为纯赋值；闸异常另有响亮日志 + sender 出口硬闸兜底。
    let __isFamily = false;
    // ── FAM-CLAIM-RELEASE（2026-10-19 23:50，巡检发现）──
    //   抢答锁是"先到先得 + 90 秒租约"，但**抢到之后从不主动交还**：
    //   下面链路上有一串会让这一台放弃回复的出口（上下文闸 NO-REF-SKIP、姊妹拥挤、
    //   插嘴闸 REPLY-CHANCE、睡眠闸、生成失败、被出站闸全拦…）。任何一处 return，
    //   锁都还挂在这台上，另外两台一路让路 → 他这句话 90 秒没人接，
    //   比"三台都抢答"更难看。所以抢到锁就把 (key, who) 记下来，**每个出口都还**。
    let __famClaim = null;
    const __releaseFamClaim = () => {
      if (!__famClaim) return;
      const c = __famClaim; __famClaim = null;
      try {
        import('./fam-claim.js').then((m) => m.releaseClaim(c.key, c.who)).catch(() => {});
      } catch { /* 释放失败不影响主流程，租约到期自愈 */ }
    };
    if (!proactive) {
      // peekUnread 只看不取，limit 给足以免漏判（判定用的是这批的文本）
      pendingEntries = this.store.peekUnread(chatKey, 200) || [];
      if (pendingEntries.length === 0) {
        if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
        return; // 没有未读就不空跑
      }

      // AI-FOCUS：聚焦延续的强制响应（0.8B 判过「还在跟我说」）——跳过档位判定
      let tierResult0;
      if (forceRespond) {
        tierResult0 = { tier: 1, count: 8, reason: `AI聚焦延续${wakeReason ? '（' + wakeReason + '）' : ''}`, shouldRespond: true };
      } else {
        tierResult0 = this.#predictTier(chatKey);
      }
      gateTier = tierResult0;

      // ── FAM-MUST-ANSWER（2026-09-30，Nono："家庭群太清冷了，我喊她们都没有回应"）──
      // 病根：群档位默认 tier=3 + randomPercent≈4，她安静十几分钟后哥哥在**家里**
      // 问她一句「你们三都睡了吗」，三台各自掷骰子（4%）→ 全部静默，家群冷掉。
      // 家里不该这样：哥哥在客厅喊一声，必须有人应。规则（**只对家庭群**）：
      // 哥哥发的、明显在跟家里说话的消息 → 强制提到 tier 1（必回），跳过随机档。
      // 公开群一个字都不改（免得回到"句句都接"）。
      try {
        if (!proactive && String(chatKey).startsWith('group:') && tierResult0.shouldRespond === false) {
          const { isFamilyGroup, familyOwnerCall, FAMILY_BOOST_DEFAULTS } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
          const boostCfg = { ...FAMILY_BOOST_DEFAULTS, ...(cfgNow.familyGroupBoost || {}) };
          // PEER-AT-RESPECT（2026-10-19 23:20，日志实锤）：prompt.js 的 PEER-AT 互斥已经
          // 判了「@ 的是姊妹机，这轮让给她」，但下面这段必回把它**又强推回 tier 1** ——
          // 历史日志里 10-15 就有 6 次「强制响应（原判 0·艾特的是姊妹机，这轮让给她）」。
          // 他只 @ 了桐子，三台却全回，就是这么来的。让路判定必须优先于必回。
          const peerAtYield = String(tierResult0.reason || '').includes('艾特的是姊妹机');
          // ── SECOND-VOICE（2026-10-26 17:2x，Nono："不是很热闹了" → 选「开第二个声音」）──
          // 家群的问题从来不是"没人应"，是"永远只有一个声音应"：他 @ 了谁就只有谁答，
          // 另两台被 PEER-AT / NAME-CALL-OTHER / FAM-ONE-ENOUGH 三重让路全挡在门外
          // （实测 10-26 家群 18 条里 14 条 @椿花，于是桐子整整 26 小时没在家群说过话）。
          // 现在给让路的那几台再掷一次骰子：命中就也接一句。
          // 上限仍是「最多多一个人、一句话」——不会回到"一句话换 20-30 条"。
          const secondChance = Math.max(0, Math.min(1, Number(boostCfg.secondVoiceChance ?? 0.25)));
          // SECOND-VOICE-CLAIM（2026-10-27 14:1x）：第二个声音**跨进程只能有一个**。
          // 原来两台各掷一次独立骰子 → 70%×70% ≈ 49% 概率他一句话换来三个声音
          // （正是 10-15「一句话换 20-30 条」那类投诉的形态）。
          // 现在掷骰只决定「想不想补一句」，真正能不能补由 fam-claim 的第二个 key 裁定，
          // 先到先得 —— 上限恒为「主答 1 + 补一句 1」。
          const peerWantsSecond = peerAtYield && Math.random() < secondChance;
          if (boostCfg.enabled !== false && boostCfg.ownerMustRespond !== false
            && (!peerAtYield || peerWantsSecond)
            && isFamilyGroup(chatKey) && familyOwnerCall(chatKey, pendingEntries, cfgNow)) {
            // ── FAM-ONE-ENOUGH（2026-10-19 23:05，实测 23:04「椿花，过来」三台全回）──
            // FAM-ANSWER-ANY 之后必回变成了"他每句话三台都必回"——他一句「好嘛」，三个妹妹
            // 排队答一遍，这正是"一句话换 20-30 条"的另一半。必回的意思是**得有人接**，
            // 不是**三个人一起接**。所以：他最后一条之后群里已经有人（任一姊妹）回过了
            // → 这台就不再强推 tier 1，退回正常档位判定（想接才接，想安静就安静）。
            // 例外：他点名叫到**这一台**（@她 / 带她的名字）→ 无论别人回没回，她都必须应。
            let answeredByOther = false;
            let namedMe = false;
            // SECOND-CLAIM-KEY（2026-10-27 14:2x）：__lastTs 必须提到 try 外面。
            // 第一版写在 try 里 → 下面的第二声音抢锁引用不到 → ReferenceError 被
            // `catch { answeredSecondVoice = true }` 吞掉 → **永远放行**，等于上限失效。
            let __lastTs = 0;
            try {
              const __names = [
                String(cfgNow.persona?.botName || ''),
                String(cfgNow.persona?.selfNickname || ''),
                String(this.onebot?.selfNickname || '')
              ].map((x) => String(x || '').trim()).filter(Boolean);
              const __own = (pendingEntries || []).filter((e) => e && !e.self && String(e.senderId || '') === String(cfgNow.persona?.ownerQq || ''));
              __lastTs = __own.reduce((mx, e) => Math.max(mx, Number(e.ts) || 0), 0);
              // NAME-CALL-STRICT（2026-10-19 23:30，仿真实锤）：原来只要正文里出现她的名字
              // 就判"点名我"。可他说的「粉色挺适合**小柚**的」——小柚确实被判成"被点名"，
              // 跳过抢答锁抢先开口。**提到名字 ≠ 在叫她**：陈述句里出现名字是"在说她"，
              // 只有 @ 她 / 引用她 / 拍她 / 名字后面跟着"过来/来/帮我/你看看"这类召唤才算叫。
              // 判定收紧：@ 与引用仍然无条件算；纯名字必须配一个召唤词。
              const __CALL_AFTER = /(过来|来一下|来嘛|来帮|帮我|你来|你去|你看看|你听|你说|你呢|在吗|在不在|过来一下|出来|上楼|下楼|到我这)/;
              namedMe = __own.some((e) => {
                const t = String(e?.text || '');
                if (e?.isAtMe === true || t.includes('@你') || t.startsWith('[引用 你：')) return true;
                return __names.some((n) => {
                  if (!n) return false;
                  const i = t.indexOf(n);
                  if (i < 0) return false;
                  // 名字前面紧贴 @ 也算点名（@小柚）
                  if (i > 0 && t[i - 1] === '@') return true;
                  // 否则：名字之后不远处要有召唤词（允许"小柚，过来"这种中间夹标点）
                  return __CALL_AFTER.test(t.slice(i + n.length, i + n.length + 12));
                });
              });
              // ── NAME-CALL-OTHER（2026-10-19 23:35，仿真实锤）──
              // 他叫的是**别的姊妹**（"小柚，过来"）→ 本台让路。prompt.js 的 PEER-AT
              // 互斥只认 `@名字`，认不出"小柚，过来"这种自然点名；这里补上。
              // 没有这一条时会出现荒唐结果：被点名的那台不抢锁，锁空着，另一台反而抢到。
              let namedOther = false;
              try {
                const __peerNames = [
                  ...(Array.isArray(cfgNow.store?.peerBots) ? cfgNow.store.peerBots : []),
                  ...(Array.isArray(cfgNow.peerBots) ? cfgNow.peerBots : []),
                  ...(Array.isArray(cfgNow.peerBridge?.peers) ? cfgNow.peerBridge.peers : [])
                ].map((x) => String(x || '').trim()).filter((n) => n && !__names.includes(n));
                namedOther = !namedMe && __own.some((e) => {
                  const t = String(e?.text || '');
                  return __peerNames.some((pn) => {
                    const i = t.indexOf(pn);
                    if (i < 0) return false;
                    if (i > 0 && t[i - 1] === '@') return true;
                    return __CALL_AFTER.test(t.slice(i + pn.length, i + pn.length + 12));
                  });
                });
              } catch { /* 判定失败按没点名处理 */ }

              const __peerIds = new Set((cfgNow.store?.peerBotIds || []).map(String));
              answeredByOther = (this.store.recent(chatKey, { limit: 16 }) || [])
                .some((m) => m && (m.self || __peerIds.has(String(m.senderId || '')))
                  && (Number(m.ts) || 0) > __lastTs && (Number(m.ts) || 0) > 0);
              // ── FAM-CLAIM（2026-10-19 23:20）──
              // 上面这条只看"已经发出去的"。可三台是各自防抖、各自唤醒（错峰 2~6 秒），
              // 而生成一条要 10~30 秒 —— 第 2、3 台醒来时第 1 台还没发出来，抓不到。
              // 所以再加一道跨进程抢答锁：以「会话 + 他最后那条消息」为键先到先得，
              // 租约 90 秒。他点名叫到我就跳过锁（叫谁谁应）。
              if (namedOther) {
                answeredByOther = true;
                console.log(`[fam-must-answer] ${chatKey}：哥哥叫的是别的姊妹 → 本台让路（NAME-CALL-OTHER）`);
              }
              if (!namedMe && !namedOther && !answeredByOther && !peerWantsSecond) {
                const __key = `${chatKey}#${__own.reduce((mx, e) => Math.max(mx, Number(e.id) || Number(e.ts) || 0), 0)}`;
                const __claim = await import('./fam-claim.js');
                const __r = __claim.tryClaim(__key, String(cfgNow.persona?.botName || ''));
                if (!__r.ok) {
                  answeredByOther = true;
                  console.log(`[fam-claim] ${chatKey}：${__r.holder} 已在接这一句（${Math.round((__r.ageMs || 0) / 1000)}s 前抢到）→ 本台让路`);
                } else {
                  // 抢到了 → 记账，下面任何出口都要还（否则另外两台白等 90 秒）
                  __famClaim = { key: __key, who: String(cfgNow.persona?.botName || '') };
                }
              }
            } catch { /* 判定失败按必回处理 */ }

            // SECOND-VOICE：已经有姊妹接过（或者他 @ 的是别人）时，本台还有一次机会补一句。
            // 掷骰只决定"想不想"，能不能补由跨进程第二个 key 的租约裁定（先到先得，只许一个）。
            let answeredSecondVoice = false;
            if (!namedMe && answeredByOther && Math.random() < secondChance) {
              try {
                const __key2 = `${chatKey}#second#${__lastTs}`;
                const __claim2 = await import('./fam-claim.js');
                const __r2 = __claim2.tryClaim(__key2, String(cfgNow.persona?.botName || '') + '#2');
                answeredSecondVoice = __r2.ok === true;
                if (!__r2.ok) {
                  console.log(`[second-voice] ${chatKey}：${__r2.holder} 已补过一句 → 本台不再补（最多两个声音）`);
                }
              } catch { answeredSecondVoice = true; }   // 抢锁失败放行（宁可多一句，不哑）
            }
            if (namedMe || !answeredByOther || answeredSecondVoice || peerWantsSecond) {
              const __why = namedMe ? '哥哥点名必应'
                : (answeredSecondVoice || peerWantsSecond) ? '第二个声音（补一句）'
                : '哥哥说话必应';
              gateTier = {
                tier: 1, count: Math.max(8, Number(cfgNow.store?.atCount) || 0),
                reason: `家庭群·${__why}（FAM-MUST-ANSWER）`,
                shouldRespond: true
              };
              console.log(`[fam-must-answer] ${chatKey}：${__why} → 强制响应（原判 ${tierResult0.tier}·${tierResult0.reason}）`);
            } else {
              console.log(`[fam-must-answer] ${chatKey}：哥哥说话但已有姊妹接过 → 本台不抢答（FAM-ONE-ENOUGH）`);
            }
          }
        }
      } catch { /* 家庭群必应失败 = 维持原档位判定 */ }

      if (tierResult0.shouldRespond === false && !(gateTier && gateTier.shouldRespond === true)) {
        // 不响应：沉入历史（已读），不消耗 token。
        // 防抖窗口内后续到达的消息同样是"未读"状态，会在下一次唤醒时
        // 被一起判定 —— 若期间有人艾特机器人，它们会作为已读上下文带上。
        const marked = this.store.markAllRead(chatKey);
        // JUDGE-CARD：静默轮留痕（skipped 会话 + 判定卡），不再干净消失
        if (waitingSessionId) {
          this.#finishSkipped(waitingSessionId, {
            judge: 'tier',
            label: `未命中触发条件（档位 ${tierResult0.tier}）`,
            positive: false,
            result: 'silent',
            reason: String(tierResult0.reason || ''),
            input: (pendingEntries || []).slice(0, 3).map((e) => String(e?.text || '')).join(' | ').slice(0, 120)
          });
        }
        this.emit('chat-update', chatKey);
        if (marked) {
          console.log(`[orchestrator] ${chatKey} ${marked} 条未命中触发条件（档位 ${tierResult0.tier}），已标记已读、不响应`);
        }
        __releaseFamClaim();
        return;
      }

      // ── NO-REF-SKIP（2026-09-27，Nono："谁在叫我呀？这种真的很傻"）────────
      // 随机档唤醒后、调模型前的零 token 硬检：这批消息里**没有任何一个字**指向她
      // （没@她、没叫她名字/泛称、没引用她、她也不在这段对话里）→ 模型醒来只会
      // 困惑地回"谁在叫我呀"（实测大群随机轮三次）。直接静默——真人没被叫到
      // 也不会凑上去问"谁在叫我"。
      try {
        const __tierN = Number(gateTier?.tier) || 0;
        if (!proactive && String(chatKey).startsWith('group:') && __tierN === 3) {
          const __names = [
            String(cfgNow.persona?.botName || ''),
            String(cfgNow.persona?.selfNickname || ''),
            String(this.onebot?.selfNickname || ''),
            '妹妹', '姐姐', '大姐', '二姐', '三妹'
          ].map((x) => String(x || '').trim()).filter(Boolean);
          const __batch = (pendingEntries || []).filter((e) => e && !e.self && String(e?.text || '').trim());
          const __anyRef = __batch.some((e) => {
            const t = String(e?.text || '');
            // 内联剥引用头（避免 orchestrator→prompt 循环依赖）：找第一个配平的 ]
            let body = t;
            if (t.startsWith('[引用 ')) {
              let depth = 0;
              for (let ci = 0; ci < t.length; ci++) {
                if (t[ci] === '[') depth++;
                else if (t[ci] === ']') { depth--; if (!depth) { body = t.slice(ci + 1); break; } }
              }
            }
            const atMe = body.includes('@你') || e?.isAtMe === true;
            const namedMe = __names.some((n) => n && body.includes(n));
            const quotedMe = t.startsWith('[引用 你：');
            return atMe || namedMe || quotedMe;
          });
          const __inConv = this.#inActiveConversation(chatKey, pendingEntries || []);
          if (!__anyRef && !__inConv) {
            this.store.markAllRead(chatKey);
            if (waitingSessionId) {
              this.#finishSkipped(waitingSessionId, {
                judge: 'noRefSkip',
                label: '批里没有任何指向她的话（零引用静默）',
                positive: false,
                result: 'silent',
                reason: 'batch-has-no-reference-to-her',
                input: __batch.slice(0, 2).map((e) => String(e?.text || '').slice(0, 50)).join(' | ')
              });
            }
            this.emit('chat-update', chatKey);
            console.log(`[no-ref-skip] ${chatKey}：${__batch.length} 条消息无一指向她 → 静默（不调模型）`);
            __releaseFamClaim();
            return;
          }
        }
      } catch { /* 检查失败照常走模型 */ }

      // PEER-SISTER-SILENT（2026-09-27，Nono："正常群不要聊"）───────────
      // 非家庭群里姊妹互聊 → 不接（家庭群豁免：家里随便聊）。判定在 quiet-prescreen 前。
      // TDZ-FIX（2026-09-29）：__isFamily 的声明已在 wake() 函数体层（SLEEP-GATE-ROOT-FIX
      // 10-04 上提）——这里只赋值；原先声明在 if (!proactive) 块内，睡眠闸（函数体层）
      // 引用不到，消息轮必抛 ReferenceError 被静默吞（见 wake 顶部注释）。
      __isFamily = false;
      try {
        const { isFamilyGroup } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
        __isFamily = isFamilyGroup(chatKey);
      } catch { /* 判定失败按普通群走 */ }
      try {
        if (await this.#peerSisterSilent(chatKey, pendingEntries, cfgNow, waitingSessionId)) return;
      } catch { /* 判定异常照常走 */ }

      // ── AT-REPLY-COOLDOWN（2026-09-29，Nono："她们说话太主动"）────────────
      // 病灶（09-29 大肥鱼群实锤）：你 @ 她回完一轮，40 秒后她就自己凑上来补一句
      //（"哥哥你嘶什么""哥哥，在想什么"）——她把你上一次的 @ 当成持续聊天的许可。
      // 规则：非家庭群里，**她**刚在 3 分钟内发过言 + 这批没有任何一条点名我 + 这批里
      // 也没有她正参与对话的钩子 → 本轮静默（@冷却）。点名轮/她没刚说过话/私聊不拦。
      // TIER4-BRIDGE（2026-09-29 二修）：档 4 一样过这道闸——"全响应"指的是她**能看到**
      // 每条消息，不是每条都要接话；判断"值不值得"由 TIER4-GATE 和这道闸一起管。
      try {
        // FAMILY-SHARE（2026-09-29，Nono："可以让另一个有想说的话的抢话，让刚刚在聊的
        // 两人里一个没什么想聊的人暂时安静"）：家庭群**也**过这道闸，但判定口径放宽——
        // 姊妹互抢的"让路"在家庭群改成**额度制**（见下 FAMILY-TURN-QUOTA），
        // 而不是简单 return。这里先算基础的 namedMeNow / selfHeavy。
        // FAMILY-SKIP（2026-10-12，Nono："家庭群百分百回"）：家庭群整道闸跳过。
        // 防吵改由下方 TOPIC-WRAP 闸管（话题聊完可以不接收尾）。
        if (String(chatKey).startsWith('group:') && !proactive && !__isFamily) {
          // ADMIN-VERB-VETO（2026-09-29，Nono 截图"拉黑我干嘛"实锤）：
          // 「拉黑@小柚」「@小柚 禁言」这类是**指挥别人对我做管理动作**——
          // 名字出现只是宾语，不是在叫我。命中管理动词时名字判定视为 false。
          const ADMIN_VERB_RE = /(拉黑|禁言|踢出|踢了|封禁|封号|举报|屏蔽)/;
          const namedMeNow = (pendingEntries || []).some((e) => {
            if (!e || e.self) return false;
            const t = String(e?.text || '');
            const adminHit = ADMIN_VERB_RE.test(t);
            return (t.includes('@你') || e?.isAtMe === true || t.startsWith('[引用 你：')
              || (String(cfgNow.persona?.botName || '') && t.includes(String(cfgNow.persona?.botName)))
              || (String(cfgNow.persona?.selfNickname || '') && t.includes(String(cfgNow.persona?.selfNickname))))
              && !adminHit;
          });
          if (!namedMeNow) {
            const myId = String(this.onebot?.selfId || '');
            // FAM-LOOSEN（2026-09-30，Nono："家群太安静，找话题只会说一两句"）：
            // "刚说过话"冷却窗家群 3 分钟 → 90 秒。家里聊天有来回才像活的；
            // 3 分钟窗会把刚接完一句的她说成"刚说过"，下一句全被吞。
            const threeMinAgo = Date.now() - (__isFamily ? 90 * 1000 : 3 * 60 * 1000);
            const selfJustSpoke = (this.store.recent(chatKey, { limit: 12 }) || [])
              .some((m) => m && m.self && (Number(m.ts) || 0) > threeMinAgo);
            if (selfJustSpoke) {
              // 深检：这批和她刚说的那几句是不是在**同一对话**里（有人接她的话头 = 可以继续）
              const inConv = this.#inActiveConversation(chatKey, pendingEntries || []);
              // CHAT-LONG-GUARD（2026-09-29 三修，Nono："偶尔搭话可以但不要一直聊下去"）：
              // inConv 只看"她说完后有人点名/引用她"——群聊里这条件太容易满足（"椿花又出问题了？"
              // 这种围观讨论也算），于是 14:06-14:15 她以"有人接话"为由连聊 23 条。
              // 加一条硬上限：她在**本群最近 8 条**里自己已经说了 ≥3 条 → 无论 inConv 与否
              // 都闭嘴一轮（让出话筒）。点名轮不受此限（上面 namedMeNow 已放行）。
              // FAMILY-QUOTA（家庭群专用）：非家庭群照旧 selfHeavy≥3 就静默；家庭群改成
              // 「本轮最相关的那位可以抢话，另两个里话最密的那个安静」——
              // 额度判定封在 #familyTurnQuota 里，返回 true = 本轮让给姊妹。
              let familyYield = false;
              if (__isFamily) {
                familyYield = this.#familyTurnQuota(chatKey, pendingEntries || [], cfgNow);
              }
              const recentTailLong = (this.store.recent(chatKey, { limit: 8 }) || []);
              const selfHeavy = !__isFamily && recentTailLong.filter((m) => m && m.self).length >= 3;
              if (!inConv || selfHeavy || familyYield) {
                this.store.markAllRead(chatKey);
                if (waitingSessionId) {
                  this.#finishSkipped(waitingSessionId, {
                    judge: 'atReplyCooldown',
                    label: selfHeavy ? '她最近说太多了（8 条里占 3）→ 让出话筒'
                      : (familyYield ? '家庭群轮换：这轮让给想说话的姊妹' : '刚回过 @（3 分钟内），这批没点名我 → 冷却静默'),
                    positive: false,
                    result: 'silent',
                    reason: selfHeavy ? 'self-heavy-in-recent-window'
                      : (familyYield ? 'family-turn-quota-yield' : 'self-spoke-within-3min-batch-not-named'),
                    input: (pendingEntries || []).slice(0, 2).map((e) => String(e?.text || '')).join(' | ').slice(0, 80)
                  });
                }
                this.emit('chat-update', chatKey);
                console.log(`[at-cooldown] ${chatKey}：${selfHeavy ? `近期 8 条里她占了 ${recentTailLong.filter((m) => m && m.self).length} 条 → 闭嘴让话筒` : (familyYield ? '家庭群轮换：让给想说话的姊妹' : '她 3 分钟内刚说过话且这批没点名她')} → 本轮静默`);
                __releaseFamClaim();
                return;
              }
            }
          }
        }
      } catch { /* 冷却闸失败照常走 */ }

      // ── TIER4-GATE（2026-09-29，《设计思路交接文档》§3.3 档 4 的判定层）──────
      // 病灶（大肥鱼群 13:19 实锤）：滑条拉满=档 4=每批必回，椿花连发 14 条。
      // 文档设计：档 4 每批问 AI"值不值得回"，只回判是的；@轮照旧不问必回。
      // 实现：档 4 + 群聊 + 这批没点名我 → 问 0.8B「值/不值」：
      //   「不值」高置信 → 静默（消息照常标已读，她**看到了**但不接话——
      //   这正是 Nono 要的语义："开全响应可以让她们看到所有的消息来判断会不会"）；
      //   CONSERVATIVE-ABSTAIN（2026-09-29 三修，Nono："jev 的判断完全是坏的"）：
      //   timeout/busy 等**判了没判成**的弃权不再放行——"只有明确聊自己事才接话"
      //   的语义下，判不出来 = 不接（错杀成本一句，放行成本又刷屏）。
      //   功能性关闭（off/jev-off/not-ready）仍放行（退回档 4 旧行为）。
      try {
        // TIER4-SCOPE（三修 2026-09-29）：家庭群**也**走 tier4 判定——"全响应=看得到所有
        // 消息来判断会不会"在哪儿都成立；家庭群想让她们话多点，靠 TIER4 词表里「接自己
        // 话头/主人说话 = 值」已经覆盖，无需整群豁免。namedMe4 同样带管理动词否决。
        // TIER4-SCOPE（四修 2026-10-01 深夜）：家庭群豁免 tier4 判定。
      // 三修（09-29）让家庭群也走判定后实测翻车：0.8B 把家里的话大批判「不值」
      // (p=1.00) 静默丢掉——Nono 在家庭群喊人没人应（22:19-22:28 日志实锤）。
      // TIER4-SCOPE（五修 2026-10-02 凌晨）：四修的 `!__isFamily` 没生效——凌晨实锤
      // tier4-gate 仍在家庭群连刷「不值 p=1.00」（16:07-16:11 数十条），家里的日常
      // 闲聊被整批静默。五修把豁免条件补全（档 4 + 群聊两个条件都要避开家庭群），
      // 家庭群彻底不问 0.8B「值不值」——家里就这么几个人，每句都值得接。
      if (!__isFamily && String(chatKey).startsWith('group:')
          && !String(chatKey).startsWith('group:web_')
          && Number(gateTier?.tier) >= 4 && !proactive) {
          const namedMe4 = (pendingEntries || []).some((e) => {
            if (!e || e.self) return false;
            const t = String(e?.text || '');
            const adminHit = /(拉黑|禁言|踢出|踢了|封禁|封号|举报|屏蔽)/.test(t);
            return (t.includes('@你') || e?.isAtMe === true || t.startsWith('[引用 你：')
              || (String(cfgNow.persona?.botName || '') && t.includes(String(cfgNow.persona?.botName)))
              || (String(cfgNow.persona?.selfNickname || '') && t.includes(String(cfgNow.persona?.selfNickname))))
              && !adminHit;
          });
          if (!namedMe4) {
            const { jevTier4Worth } = await import('./local-jev.js?v=' + Math.floor(Date.now() / 60000));
            const batchText = (pendingEntries || [])
              .filter((e) => e && !e.self && String(e?.text || '').trim())
              .map((e) => String(e?.text || '').replace(/\s+/g, ' ').slice(0, 50))
              .join('；');
            const recentTail4 = (this.store.recent(chatKey, { limit: 5 }) || [])
              .filter((m) => !pendingEntries.some((p) => p && p.id === m.id))
              .map((m) => `${m?.self ? '我' : String(m?.senderName || '?')}：${String(m?.text || '').replace(/\s+/g, ' ').slice(0, 30)}`)
              .join('；');
            const worth = await jevTier4Worth({ text: batchText, recentTail: recentTail4, senderId: String([...(pendingEntries || [])].reverse().find((m) => m && !m.self && String(m?.text || '').trim())?.senderId || '') });
            // LOG-ALWAYS（2026-09-29 补）：三种结果都留一行——「值」放行不打日志的话，
            // 排查"她怎么又接话了"时整条闸像没跑过（14:06-14:15 实锤：23 条发送、0 行 tier4 日志）。
            // TIER4-OPEN（2026-10-02，Nono："聊天群可以适当放开让她们聊天搭话但得判断
            // 搭话是否正确"）：三档。值=放行必回；勉强=能接话但没人叫她 → 按
            // maybeChance（tier4Gate.maybeChance，默认 0.35）抽签放行，不每条都插嘴；
            // 不值=静默。抽签不放行时也标已读收尾（她看到了但不接话）。
            if (worth.worth === 'maybe') {
              const chance = Number(cfgNow.localJev?.tier4Gate?.maybeChance ?? 0.35);
              const roll = Math.random();
              const allow = roll < chance;
              console.log(`[tier4-gate] ${chatKey}：判定「勉强」(p=${(worth.p || 0).toFixed(2)}) → 抽签 ${roll.toFixed(2)}/${chance} → ${allow ? '放行搭话' : '不搭话'}`);
              if (!allow) {
                const marked = this.store.markAllRead(chatKey);
                if (waitingSessionId) {
                  this.#finishSkipped(waitingSessionId, {
                    judge: 'tier4Gate',
                    label: `全响应判定：能搭话但这轮抽签没抽上（p=${(worth.p || 0).toFixed(2)}）`,
                    positive: false,
                    result: 'silent',
                    reason: `tier4-gate-maybe-no-roll p=${(worth.p || 0).toFixed(2)}`,
                    input: batchText.slice(0, 120)
                  });
                }
                this.emit('chat-update', chatKey);
                __releaseFamClaim();
                return;
              }
              // 抽上了 → 落到底下照常走「放行」路径（不 return）
            } else {
            // TIMEOUT-FAILOPEN（2026-10-03，Nono 定 A 案）：闸门超时/busy 等「判了没判成」
            // 不再保守白扔批次（10-03 实测一天 96 批/16% 这么哑掉）——改走「勉强」同款
            // maybeChance 抽签兜底：抽上照常放行，没抽上照旧静默。刷屏风险不变（仍要过抽签）。
            const consAbstain = worth.worth === null && worth.conservative === true;
            const verdict = worth.worth === false ? '不接话'
              : (worth.worth === true ? '放行'
                : (consAbstain ? '判不成 → 超时兜底抽签' : '关闸 → 放行'));
            console.log(`[tier4-gate] ${chatKey}：判定「${worth.label || worth.reason || '?'}」(p=${(worth.p || 0).toFixed(2)}) → ${verdict}`);
            if (worth.worth === false) {
              const marked = this.store.markAllRead(chatKey);
              if (waitingSessionId) {
                this.#finishSkipped(waitingSessionId, {
                  judge: 'tier4Gate',
                  label: `全响应判定：这批和她无关（p=${(worth.p || 0).toFixed(2)}）`,
                  positive: false,
                  result: 'silent',
                  reason: `tier4-gate-not-worth p=${(worth.p || 0).toFixed(2)} margin=${(worth.margin || 0).toFixed(2)}`,
                  input: batchText.slice(0, 120)
                });
              }
              this.emit('chat-update', chatKey);
              __releaseFamClaim();
              return;
            }
            if (consAbstain) {
              const chance = Number(cfgNow.localJev?.tier4Gate?.maybeChance ?? 0.35);
              const roll = Math.random();
              console.log(`[tier4-gate] ${chatKey}：超时兜底抽签 ${roll.toFixed(2)}/${chance} → ${roll < chance ? '放行搭话' : '不搭话'}`);
              if (roll >= chance) {
                const marked = this.store.markAllRead(chatKey);
                if (waitingSessionId) {
                  this.#finishSkipped(waitingSessionId, {
                    judge: 'tier4Gate',
                    label: `全响应判定超时（${worth.reason}）→ 兜底抽签没抽上（${roll.toFixed(2)}/${chance}）`,
                    positive: false,
                    result: 'silent',
                    reason: `tier4-gate-timeout-lottery-no ${worth.reason}`,
                    input: batchText.slice(0, 120)
                  });
                }
                this.emit('chat-update', chatKey);
                __releaseFamClaim();
                return;
              }
              // 抽上了 → 落到底下照常走「放行」路径（不 return）
            }
            }
          }
        }
      } catch { /* 档 4 判定异常照常走（功能性关闭才放行） */ }

      // ── TOPIC-WRAP（2026-10-12，Nono："话题聊差不多就可以适当不用回复结束话题，
      // 没那么吵"）─────────────────────────────────────────────────────────────
      // 家庭群专用收尾闸：FAMILY-SKIP 后 atReplyCooldown 不再拦家庭群（百分百回），
      // 防吵改由这里管——问一次 0.8B「话题聊完了没」：判「完」且高置信 → 这轮静默
      //（消息照常标已读，她看到了）；「没」/弃权/判失败 → 照常回（不误杀该回的）。
      // 只对家庭群生效；普通群已有 tier4/ctx/插嘴三道闸，不加这层。
      try {
        if (__isFamily && String(chatKey).startsWith('group:') && !proactive) {
          const namedWrap = (pendingEntries || []).some((e) => {
            if (!e || e.self) return false;
            const t = String(e?.text || '');
            return t.includes('@你') || e?.isAtMe === true || t.startsWith('[引用 你：')
              || (String(cfgNow.persona?.botName || '') && t.includes(String(cfgNow.persona?.botName)))
              || (String(cfgNow.persona?.selfNickname || '') && t.includes(String(cfgNow.persona?.selfNickname)));
          });
          if (!namedWrap) {
            const { jevTopicWrap } = await import('./local-jev.js?v=' + Math.floor(Date.now() / 60000));
            const batchText = (pendingEntries || [])
              .filter((e) => e && !e.self && String(e?.text || '').trim())
              .map((e) => String(e?.text || '').replace(/\s+/g, ' ').slice(0, 50))
              .join('；');
            const recentTailW = (this.store.recent(chatKey, { limit: 5 }) || [])
              .filter((m) => !pendingEntries.some((p) => p && p.id === m.id))
              .map((m) => `${m?.self ? '我' : String(m?.senderName || '?')}：${String(m?.text || '').replace(/\s+/g, ' ').slice(0, 30)}`)
              .join('；');
            const wrap = await jevTopicWrap({ text: batchText, recentTail: recentTailW, senderId: String([...(pendingEntries || [])].reverse().find((m) => m && !m.self && String(m?.text || '').trim())?.senderId || '') });
            if (wrap.done === true) {
              const marked = this.store.markAllRead(chatKey);
              if (waitingSessionId) {
                this.#finishSkipped(waitingSessionId, {
                  judge: 'topicWrapGate',
                  label: `话题聊到头了（p=${(wrap.p || 0).toFixed(2)}）→ 这轮不接收尾`,
                  positive: false,
                  result: 'silent',
                  reason: `topic-wrap-done p=${(wrap.p || 0).toFixed(2)}`,
                  input: batchText.slice(0, 120)
                });
              }
              this.emit('chat-update', chatKey);
              console.log(`[topic-wrap] ${chatKey}：话题聊到头了（p=${(wrap.p || 0).toFixed(2)}）→ 这轮不接，让话题自然结束`);
              __releaseFamClaim();
              return;
            }
          }
        }
      } catch { /* 收尾闸失败照常走（家庭群百分百回是基调） */ }

      // ── QUIET-PRESCREEN 廉价静默预筛（2026-09-22 token 优化）────────────────
      // 病灶：199/300 会话是群聊 noreply（模型跑完 ~13k prompt 才决定不说），
      // 烧掉 66% 的 prompt token。档位说"要响应"之后、调模型之前，零 token
      // 再筛一道"注定不说话"的批（纯杂淡/纯媒体且没点名）——命中走同一条
      // 静默路径。护栏：私聊必筛不中、点名不筛、同话题救回不筛、R18 场景不筛。
      // FAMILY-GROUP（2026-09-23）：家庭群豁免两道闸——家里的碎碎念（"在吗"/"吃了吗"）
      // 正是生活气息，预筛和话题闸都不拦；家庭群的 token 花得值。
      // （__isFamily 已在闸链开头声明并赋值，TDZ-FIX 见 PEER-SISTER-SILENT 段。）
      try {
        // 平台已经按 @、禁言和会话权限筛过；不能再让 QQ 群的"无关碎碎念"
        // 预筛把平台群静默掉。消息仍全部留在记录里，这里只是不再二次吞唤醒。
        if (!__isFamily && !String(chatKey).startsWith('group:web_')) {
          const { quietPrescreenHit } = await import('./quiet-prescreen.js?v=' + Math.floor(Date.now() / 60000));
          const pre = quietPrescreenHit(pendingEntries, {
            chatKey,
            selfNames: [cfgNow.persona?.selfNickname, cfgNow.persona?.botName].filter(Boolean),
            selfId: String(this.onebot?.selfId || ''),
            tierReason: String(gateTier?.reason || ''),
            cfg: cfgNow
          });
          if (pre.quiet) {
            const marked = this.store.markAllRead(chatKey);
            if (waitingSessionId) {
              this.#finishSkipped(waitingSessionId, {
                judge: 'quietPrescreen',
                label: `预筛静默（${pre.rule}）`,
                positive: false,
                result: 'silent',
                reason: String(pre.rule || ''),
                input: (pendingEntries || []).slice(0, 3).map((e) => String(e?.text || '')).join(' | ').slice(0, 120)
              });
            }
            this.emit('chat-update', chatKey);
            if (marked && globalThis.__QUIET_PRESCREEN_LOG__ !== false) {
              console.log(`[orchestrator] ${chatKey} ${marked} 条预筛静默（${pre.rule}），不调模型`);
            }
            __releaseFamClaim();
            return;
          }
        }
      } catch { /* 预筛失败 = 照旧走模型（宁可多花一轮 token，不误杀该回的） */ }

      // ── CTX-GATE 上下文接续闸（2026-09-23 上下文修复第二刀，0.8B）───────────
      // 病灶：快群刷屏时随机档响应的触发话头距"现在"1-2 分钟，回复接旧话。
      // 只拦 tier 3（随机档）的群聊轮：拿触发批 vs 最近已读历史问一次 0.8B
      // 「话题翻篇没」——翻篇且高置信 → 这轮放弃（宁安静不接错话）。
      // 被点名/被引用（tier 1）不问：明确召唤必回。弃权/失败/关闸 = 照常回。
      try {
        if (!__isFamily && String(chatKey).startsWith('group:') && Number(gateTier?.tier) === 3) {
          const { jevCtxAlive } = await import('./local-jev.js?v=' + Math.floor(Date.now() / 60000));
          // 触发那句（取非 self 的最后一条）+ 群里最近的已读尾巴（触发批之后没有的上下文）
          const lastTrig = [...pendingEntries].reverse().find((e) => e && !e.self && String(e?.text || '').trim());
          const recentTail = (this.store.recent(chatKey, { limit: 6 }) || [])
            .filter((m) => !pendingEntries.some((p) => p && p.id === m.id))
            .map((m) => `${m?.self ? '我' : String(m?.senderName || '?')}：${String(m?.text || '').replace(/\s+/g, ' ').slice(0, 40)}`)
            .join('；');
          const ctx = await jevCtxAlive({ text: String(lastTrig?.text || ''), recentTail, senderId: String(lastTrig?.senderId || '') });
          if (ctx && ctx.alive === false) {
            const marked = this.store.markAllRead(chatKey);
            if (waitingSessionId) {
              this.#finishSkipped(waitingSessionId, {
                judge: 'ctxGate',
                label: `话题已翻篇（p=${(ctx.p || 0).toFixed(2)}）`,
                positive: false,
                result: 'silent',
                reason: `0.8B 判「翻」 p=${(ctx.p || 0).toFixed(2)} margin=${(ctx.margin || 0).toFixed(2)}`,
                input: `${String(lastTrig?.text || '').slice(0, 80)} || 尾巴: ${recentTail.slice(0, 80)}`
              });
            }
            this.emit('chat-update', chatKey);
            console.log(`[ctx-gate] ${chatKey}：话题已翻篇（p=${(ctx.p || 0).toFixed(2)}）→ 这轮不接旧话头`);
            __releaseFamClaim();
            return;
          }
        }
      } catch { /* 上下文闸失败 = 照常回（宁接错话不误杀该回的） */ }

      // ── SISTER-CROWDING（2026-09-28，Nono："桐子椿花吵了一早上"）──────────
      // 非家庭群：另一位姊妹近 5 分钟活跃 + 本轮随机档 → 让给她（点名轮不拦）
      try {
        if (await this.#sisterCrowding(chatKey, pendingEntries, cfgNow, Number(gateTier?.tier) || 0, waitingSessionId)) return;
      } catch { /* 判定异常照常走 */ }

      // ── REPLY-CHANCE-GATE 插嘴闸（202-09-24 Jef 第四闸，沫铃移植）─────────
      // 档 3 骰子已命中（走到这 = 掷骰说"回"）→ 再问 0.8B「这轮值不值得凑上去接
      // 一句」。NO → 放弃这轮（宁安静）。弃权/失败/关闸 = 维持掷骰结果。
      // 群活跃度自适应：刷屏（heat 高）时 minConfidence 抬到 0.8、冷却×3；
      // 冷清时放低。FAMILY-GROUP 不问（家里插嘴自由）。
      try {
        if (!__isFamily && String(chatKey).startsWith('group:') && Number(gateTier?.tier) === 3) {
          const rcg = getConfig().localJev?.replyChance || {};
          if (rcg.enabled === true) {
            const { jevReplyChance, computeGroupHeat, resolveReplyChanceParams } = await import('./reply-chance.js?v=' + Math.floor(Date.now() / 60000));
            // 活跃度从近窗消息现算（排除她自己的发言——她插一句不该抬高自己的门槛）
            const recentForHeat = (this.store.recent(chatKey, { limit: 40 }) || []).filter((m) => m && !m.self);
            const heat = computeGroupHeat(recentForHeat);
            const limits = resolveReplyChanceParams(rcg, heat);
            const lastTrig2 = [...pendingEntries].reverse().find((e) => e && !e.self && String(e?.text || '').trim());
            const recentTail2 = (this.store.recent(chatKey, { limit: 4 }) || [])
              .filter((m) => !pendingEntries.some((p) => p && p.id === m.id))
              .map((m) => String(m?.text || '').replace(/\s+/g, ' ').slice(0, 40))
              .join('；');
            const rc = await jevReplyChance({ text: String(lastTrig2?.text || ''), recent: recentTail2, limits });
            if (rc.reason && rc.reason !== 'off' && rc.reason !== 'jev-off') {
              console.log(`[reply-chance] ${chatKey}：${rc.speak ? '值得插（' : (rc.soft ? '不插但软（' : '不插（')}${rc.reason}，p=${(rc.p || 0).toFixed(2)} heat=${(heat || 0).toFixed(2)}）`);
            }
            // SOFT-NO（2026-09-27）：低置信 NO（soft）不再硬吞——维持掷骰结果照常回。
            // 只有明确 NO（高置信）才静默这轮。文档 P2 的「不确定时按误判代价退让」。
            if (!rc.speak && rc.abstain === false && !rc.soft) {
              const marked = this.store.markAllRead(chatKey);
              if (waitingSessionId) {
                this.#finishSkipped(waitingSessionId, {
                  judge: 'replyChanceGate',
                  label: `插嘴闸说不（p=${(rc.p || 0).toFixed(2)} heat=${(heat || 0).toFixed(2)}）`,
                  positive: false,
                  result: 'silent',
                  reason: String(rc.reason || ''),
                  input: `${String(lastTrig2?.text || '').slice(0, 80)}`
                });
              }
              this.emit('chat-update', chatKey);
              __releaseFamClaim();
              return;
            }
            // 弃权（abstain）= 维持掷骰结果照常回——宁多说不误杀
            // soft NO = 同样放行（拿不准就别说死）
          }
        }
      } catch { /* 插嘴闸失败 = 照常回 */ }
    }



    // 触发批：当前所有未读（含之前积压的）—— 到这说明确定要响应了
    let triggerEntries = proactive ? [] : this.store.drainUnread(chatKey);
    if (proactive) {
      // 主动机会：不打扰、无触发批，只带状态
      this.store.drainUnread(chatKey); // 把可能的零星未读一并处理掉
    }
    if (!proactive && triggerEntries.length === 0) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
      return; // 没有未读就不空跑
    }

    // ── JUST-REPLIED（2026-09-19，Nono："回复四句话但前后不搭后语"）──
    // 病根（12:08 实锤）：他连发两句（08:13 做饭 / 08:21 捏脚，间隔 8s），
    // 第一句触发 session A，A 运行 28 秒期间第二句到达 → onIncoming 见
    // runningChats 有 A 就直接 return（评论写着"drain 会接管"）→ A 结束时
    // drain 开 session B，B 只看到第二句。于是她把"做饭"答了一遍、又把
    // "捏脚"（同一话题的补句）当成新话头重新答一遍 —— 四条消息两两成对、
    // 前后不搭。真人不会这样：同一串话里的补句应该并进同一轮回答。
    // 修法：非 proactive 且她**刚刚说完话**（本触发批最早的未读消息距她
    // 上一条发言 < settleMs，默认 25s）→ 这批不是"他回来接话"，是同一串
    // 话的尾巴。把批放回未读、顺延 settleMs 再跑 —— 顺延期间若他还在说，
    // 计时跟着重置，最终一轮带齐他这串话再开口。
    try {
      const isPrivateChat = String(chatKey).startsWith('private:');
      if (!proactive && isPrivateChat && triggerEntries.length > 0) {
        const sinceSelfMs = this.#msSinceLastSelf(chatKey, triggerEntries);
        const settleMs = Math.max(0, Number(cfgNow.persona?.justRepliedSettleMs) ?? 25 * 1000);
        if (sinceSelfMs >= 0 && sinceSelfMs < settleMs) {
          // 放回未读（drainUnread 已置 read=true，这里翻回来）
          this.#unreadAgain(chatKey, triggerEntries);
          if (waitingSessionId) this.#discardWaiting(waitingSessionId);
          const delay = Math.max(1000, settleMs - sinceSelfMs);
          console.log(`[just-replied] ${chatKey}：她刚说完（${Math.round(sinceSelfMs / 1000)}s 前）、他这串还没落定 → 顺延 ${Math.round(delay / 1000)}s 合并处理（${triggerEntries.length} 条）`);
          this.scheduleWake(chatKey, delay);
          __releaseFamClaim();
          return;
        }
      }
    } catch { /* 顺延失败就按原逻辑直接响应（宁可多一轮，不能不回） */ }

    // ── WAIT-REPLY（2026-09-17，Nono："私聊说到要我回复的时候，等我回复了再继续聊"）──
    // 私聊里她刚发过话（尤其是问句/话头），之后**他没有新消息**却又来了一次唤醒
    //（proactive 心跳 / 插件拉起 / 续轮）→ 这次不开口：把话头留给他，等他接。
    // 实测抢话形态（22:41-22:43）：哥哥零发言，桐子每 30s 一轮×2 条连续 7 轮
    // 全是同一意图的变体 —— 她在"自说自话续场"。这道门只拦"没有他新消息"的轮次：
    // 他一回复（triggerEntries 有货）立刻照常放行。
    // 拦下的轮不丢：未读保持原状（这轮本来就没有新未读），等待会话干净消失。
    try {
      const isPrivateChat = String(chatKey).startsWith('private:');
      // SCENE-EXEMPT（2026-09-29，Nono："色色时让 bot 主动，她只触发了一下"）：
      // R18 场景激活时这道门必须让路——场景里她每一轮结尾都带话头（「你倒是出声啊」），
      // 按"她刚说完他没回"判，自发轮全被吞（09-28 实锤：21:36-21:40 主动窗内
      // wait-reply 连拦 12 次）。他真的走了会自然冷场，场景 TTL 到点自动收。
      let sceneActive = false;
      if (isPrivateChat) {
        try {
          const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 60000));
          sceneActive = !!readImmersion(chatKey);
        } catch { /* 判不了就按原逻辑 */ }
      }
      if (isPrivateChat && !sceneActive && (proactive || triggerEntries.length === 0)) {
        const recent = this.store.recent(chatKey, { limit: 8 }) || [];
        let lastSelf = null;
        let lastOther = null;
        for (let i = recent.length - 1; i >= 0; i -= 1) {
          const m = recent[i];
          if (!m || !m.ts) continue;
          if (m.self && !lastSelf) lastSelf = m;
          if (!m.self && !lastOther) lastOther = m;
          if (lastSelf && lastOther) break;
        }
        // 她说了话，且**之后他没有接**（或他接得比她早）
        const selfLast = lastSelf ? Number(lastSelf.ts) || 0 : 0;
        const otherLast = lastOther ? Number(lastOther.ts) || 0 : 0;
        const ownerQqForWait = String(cfgNow.persona?.ownerQq || '').trim();
        const fromOwner = (lastOther && ownerQqForWait && String(lastOther.senderId || '') === ownerQqForWait) || false;
        if (selfLast && selfLast > otherLast) {
          const graceMs = Math.max(0, Number(cfgNow.persona?.waitReplyGraceMs) || 90 * 1000);
          const sinceSelf = Date.now() - selfLast;
          // 宽限窗内一律等（她刚说完，话头还热）；窗外也拦 —— 但给主动开口留一条极窄的路：
          // 超过 waitReplyResumeMs（默认 40 分钟）没回，视为话题死了，允许下一次主动。
          const resumeMs = Math.max(10 * 60 * 1000, Number(cfgNow.persona?.waitReplyResumeMs) || 40 * 60 * 1000);
          const waiting = sinceSelf < resumeMs;
          if (waiting) {
            if (waitingSessionId) this.#discardWaiting(waitingSessionId);
            this.emit('chat-update', chatKey);
            console.log(`[wait-reply] ${chatKey}：她 ${Math.round(sinceSelf / 1000)}s 前说了话（${String(lastSelf.text || '').slice(0, 18)}…）他还没回，这轮不开口等他（${fromOwner ? '上次是他' : '宽限 ' + Math.round(graceMs / 1000) + 's'}）`);
            __releaseFamClaim();
            return;
          }
        }
      }
    } catch { /* 等回复门异常绝不影响正常回复 */ }

    // ── MOOD-CHAIN：观察触发批（心情 + 冷落）───────────────────────────────
    // 有人说话了才评估：夸/怼改心情；她之前发言没人接（超窗）→ 扣心情 + 也许哼唧。
    // 纯状态更新，不拦消息、不额外调模型；提示词侧由 moodChainBlock 注入。
    // P0-B（2026-10-16）：observeTrigger 已改**同步**函数——调用返回 = 本批账已
    // 落盘，本轮 prompt 读到含本批消息的新账（旧版 async fire-and-forget：本轮读
    // 旧账 + 异常静默吞）。JEV 0.8B 补判拆到后台自带 catch 的任务里，不阻塞这里。
    // SELF-MEMORY（2026-09-17）：requireAddressed 开着 → 群里不指向她的话
    // 不触发情绪；selfNames/selfId 用来判定"是不是在跟她说话"。
    try {
      observeTrigger(proactive ? [] : triggerEntries, {
        recent: (k, o) => this.store.recent(k, o),
        chatKey,
        cfg: cfgNow,
        ownerQq: String(cfgNow.persona?.ownerQq || '').trim(),
        selfNames: [cfgNow.persona?.selfNickname, cfgNow.persona?.botName].filter(Boolean),
        selfId: String(this.onebot?.selfId || ''),
        store: this.store   // CROSS-CHAT-REPLY（2026-10-15）：冷落判定要扫别的会话——他在群里回过=收到
      });
    } catch { /* 心情链失败不影响正常回复 */ }

    // ── OWNER-WHEREABOUTS：哥哥位置观察（2026-09-25，Nono："上一句说我在吃
    //    自助等会回去，下一句就说我到家了人呢"）──
    // 看触发批里**他的消息**（在外面/马上回去/到家了），维护 owner-state.json，
    // 提示词侧由 ownerWhereaboutsBlock 注入【哥哥位置】。核心修的是"回去
    // （将来时）被弱模型读成已到家"。纯观察，失败静默，绝不拦消息。
    try {
      const { stateFromOwnerText, writeOwnerState } = await import('./owner-whereabouts.js?v=' + Math.floor(Date.now() / 60000));
      const ownerQqNow = String(cfgNow.persona?.ownerQq || '').trim();
      for (const m of (proactive ? [] : triggerEntries)) {
        if (!m || m.self) continue;
        if (ownerQqNow && String(m.senderId || '') !== ownerQqNow) continue;   // 只看哥哥本人的
        const next = stateFromOwnerText(String(m.text || ''));
        if (next) { writeOwnerState(next); break; }
      }
    } catch { /* 位置观察失败不影响正常回复 */ }

    // ── THIRST 口渴度推进（2026-09-23 生活系统轻波，想法3 行27-33）──────────
    // 时间驱动：水感衰减（热天×2）+ 嘴馋上涨 + 效果态过期。零 LLM、失败静默。
    try {
      const { stepThirst } = await import('./thirst.js?v=' + Math.floor(Date.now() / 60000));
      stepThirst(cfgNow);
    } catch { /* 口渴推进失败不影响正常回复 */ }

    // ── HUNGER 生活系统大版推进（2026-09-23，想法3 行18-26/35-37）───────────
    // 饱腹衰减（昼夜分档）+ 肥胖代谢（锻炼日多扣）+ 热值/冷值按天气积退。零 LLM、失败静默。
    try {
      const { stepHunger } = await import('./hunger.js?v=' + Math.floor(Date.now() / 60000));
      stepHunger(cfgNow);
    } catch { /* 饥饿推进失败不影响正常回复 */ }

    // ── LOVE-VALUE：情爱值推进（2026-09-17 Ⓓ-情爱值）──────────────────────
    // 只在私聊 + r18 场景标记激活时涨（群聊不动，nsfw-gate 也不许群聊展开）；
    // 节奏快慢从对话尾部现算（和 detectNeglect 同款的无状态手法）。
    let loveClimaxed = false;
    try {
      const isPrivateChat = String(chatKey).startsWith('private:');
      if (isPrivateChat && !proactive) {
        // 场景是否激活：读 immersion 的场景标记（r18-immersion 插件写）
        const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 1000));
        const scene = readImmersion(chatKey);
        if (scene) {
          // 消息节奏：她和他最近几条的间隔均值
          const tail = (this.store.recent(chatKey, { limit: 8 }) || []).filter((m) => m && m.ts);
          let gapMs = 0;
          if (tail.length >= 2) {
            const gaps = [];
            for (let i = 1; i < tail.length; i += 1) gaps.push(Number(tail[i].ts) - Number(tail[i - 1].ts));
            gapMs = gaps.reduce((a, b) => a + b, 0) / gaps.length;
          }
          const r = stepLove({
            activeScene: true,
            msgGapMs: gapMs,
            texts: triggerEntries.map((e) => String(e?.text || '')),
            cfg: cfgNow,
            sceneStartAt: Number(scene.at) || 0,   // AROUSAL-TEMPO：场景起点（提速档用）
            // OWNER-CLIMAX-SOURCE（2026-09-22 行13）：健康账"只认他原话"——
            // 高潮词命中时甄别说话人：triggerEntries 里**非 self**的消息才算他说。
            // 她自己说"要去了"只清情爱值，不落他的健康账。
            ownerTexts: triggerEntries.filter((e) => e && !e.self).map((e) => String(e?.text || ''))
          });
          loveClimaxed = r.climax === true;
          // KINK-TABLE（2026-09-22 行9）：玩法分档的 arousalGain 从 love 结算带过来——
          // 同一轮的"他做了什么"两条线共享一份判定（kinkGainFromText 只跑一次）。
          kinkArousalGain = r?.kink?.arousalGain || 0;
          if (r.climax) {
            try { this.log?.(`[love] 情爱值高潮清空 → ${r.value}`); } catch { /* 日志可选 */ }
          }
        }
      }
    } catch { /* 情爱值失败不影响正常回复 */ }

    // ── LUST-VALUE：性欲值推进（2026-09-17 Ⓓ-性欲值）──────────────────────
    // 亲密词（亲亲/抱抱/摸摸…）在私聊命中就涨；情爱值高潮 = "被满足" → 回落大部分。
    // 群聊的亲密词不动它（当众贴贴不算数）。
    try {
      const isPrivateChat = String(chatKey).startsWith('private:');
      if (isPrivateChat && !proactive) {
        const joined = triggerEntries.map((e) => String(e?.text || '')).join(' ');
        // SOLO-REVIVE（2026-09-28）：命中词表改读 config.moodChain.lust（面板可配），
        // 没配再回退本地常量。旧代码在这里硬编码常量、完全无视配置——面板里改词表
        // 从来不生效。修法不改变现有数值节奏：轻微词永远按轻微档（2026-09-23 分档
        // 的本意），配置词表里混进的轻微词（小柚旧单表的 碰/揉/头发/靠肩/牵手）
        // 从亲密匹配里剔除，避免"摸个头 +30"倒退回分档前的误伤。
        const lustCfg = cfgNow?.moodChain?.lust || {};
        const lightWords = String(lustCfg.lightWords ?? LUST_LIGHT_DEFAULT).split(/[\s,，、]+/).filter(Boolean);
        const lightSet = new Set(lightWords);
        const intimateWords = String(lustCfg.intimateWords ?? LUST_INTIMATE_DEFAULT)
          .split(/[\s,，、]+/).filter(Boolean).filter((w) => !lightSet.has(w));
        const intimateHit = intimateWords.some((w) => w && joined.includes(w));
        const lightHit = !intimateHit && lightWords.some((w) => w && joined.includes(w));
        if (intimateHit || lightHit || loveClimaxed) {
          stepLust({ intimateHit, lightHit, satisfied: loveClimaxed, cfg: cfgNow });
        }
      }
    } catch { /* 性欲值失败不影响正常回复 */ }

    // ── LUST-NOTIFY（2026-09-24，Nono："bot 发情后自动发这张表情提醒用户"）────
    // 私聊里 lust 到 eager 档（85+）→ 自动发 <DATA_DIR>/lust-notify.jpg 一张。
    // 护栏：冷却 6h（进 eager 只发一次，不是每轮刷）；不在 R18 场景内发（场景里
    // 台词已经在演，图反而打断）；主动轮不发（没人说话时不要冷不丁发图）。
    // 冷却记账在 mood.json 的 lustNotify 字段（跨重启保留）。
    try {
      const isPrivateChat = String(chatKey).startsWith('private:');
      if (isPrivateChat && !proactive) {
        const { readMoodChain, writeMoodChain } = await import('./mood-chain.js?v=' + Math.floor(Date.now() / 60000));
        const j = readMoodChain();
        const st = j.lust || {};
        const value = Math.max(0, Math.min(100, Number(st.value) || 0));
        const lastAt = Number(j.lustNotify?.at) || 0;
        const cooldownMs = 6 * 60 * 60 * 1000;
        const eager = value >= 85;
        const cooled = Date.now() - lastAt > cooldownMs;
        if (eager && cooled) {
          const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 1000));
          const scene = readImmersion(chatKey);
          if (!scene) {
            const img = path.join(DATA_DIR, 'lust-notify.jpg');
            if (fs.existsSync(img)) {
              const r = await this.sender.sendImage(chatKey, 'file:///' + img.replace(/\\/g, '/'), { label: '发情提醒' });
              if (r) {
                j.lustNotify = { at: Date.now(), value };
                writeMoodChain(j);
                this.log?.(`[lust-notify] ${chatKey}：发情提醒图已发（lust=${value}）`);
              }
            }
          }
        }
      }
    } catch { /* 发情提醒失败不影响正常回复 */ }

    // ── AROUSAL：色色兴奋线推进 + 双阈值强制高潮（2026-09-18 第一波）──────────
    // 数据源 = immersion 场景标记（r18-immersion 插件写）：私聊+场景激活才涨。
    // 双阈值（arousal ≥90 且 love ≥90）→ climaxResolve：arousal 归零、love 清空、
    // 疲劳 +50（哑火）、lust 进贤者。高潮判定只在**这轮真的在场景里**才成立——
    // 兴奋值是色色专用线，跟吵架的 excited 完全分开（Nono 警告过的误触发）。
    let arousalClimax = false;
    let kinkArousalGain = 0;
    try {
      const isPrivateChat = String(chatKey).startsWith('private:');
      if (isPrivateChat && !proactive) {
        const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 1000));
        const scene = readImmersion(chatKey);
        if (scene) {
          // 消息节奏：和 love 同款算法
          const tail = (this.store.recent(chatKey, { limit: 8 }) || []).filter((m) => m && m.ts);
          let gapMs = 0;
          if (tail.length >= 2) {
            const gaps = [];
            for (let i = 1; i < tail.length; i += 1) gaps.push(Number(tail[i].ts) - Number(tail[i - 1].ts));
            gapMs = gaps.reduce((a, b) => a + b, 0) / gaps.length;
          }
          const ar = stepArousal({ activeScene: true, msgGapMs: gapMs, cfg: cfgNow, sceneStartAt: Number(scene.at) || 0, kinkGain: kinkArousalGain });
          // CLIMAX-UNIFY（2026-09-22，Nono："高潮的时候一直没清空情欲值和色色兴奋"
          // 复盘）：高潮有两条路径——stepLove 的高潮**词**路径（她说"要去了"→只清 love）
          // 和 stepArousal 的双阈值路径（→climaxResolve 全结算）。旧顺序里她先说了
          // 高潮词 → love 被清到 30 → 双阈值里 love>=90 永不成立 → climaxResolve
          // 永不触发 → arousal 钉在 100。修：loveClimaxed 也走 climaxResolve（两条
          // 路径收敛到同一结算器），且 stepArousal 的判定在结算前重读 love（防本内
          // 已清）。doubleResolve 防护：同一轮两条路径都触发时只结一次。
          const doubleResolve = loveClimaxed && ar.climax;
          if (ar.climax && !loveClimaxed) {
            arousalClimax = true;
            // KINK-TABLE·高潮档（行9）：结算带上本轮文本——内射/暴力档位决定清空力度
            const kinkText = triggerEntries.map((e) => String(e?.text || '')).join(' ');
            const r = climaxResolve({ cfg: cfgNow, kinkText });
            try { this.log?.(`[arousal] 双阈值到顶 → 强制高潮：arousal=0 love=${r.love} fatigue=+${r.fatigue} lust=${r.lust}${r.kinkTier ? ' 档=' + r.kinkTier : ''}`); } catch { /* 日志可选 */ }
          } else if (loveClimaxed && !doubleResolve) {
            // 她自己说了高潮词但双阈值没到（love 先被词路径清了 / arousal 还没满）——
            // 同样是"这轮高潮了"：全结算一次（arousal 归零、疲劳、贤者、账本）。
            // 注意 stepLove 已经清过 love → climaxResolve 会再清一次（幂等，值更低），
            // 但 arousal/疲劳/贤者/账本这些只有这里会结。
            const kinkText = triggerEntries.map((e) => String(e?.text || '')).join(' ');
            const r = climaxResolve({ cfg: cfgNow, kinkText });
            arousalClimax = true;
            try { this.log?.(`[arousal] 高潮词路径 → 补全结算：arousal=0 fatigue=+${r.fatigue} lust=${r.lust}${r.kinkTier ? ' 档=' + r.kinkTier : ''}`); } catch { /* 日志可选 */ }
          } else if (doubleResolve) {
            arousalClimax = true;
            const kinkText = triggerEntries.map((e) => String(e?.text || '')).join(' ');
            const r = climaxResolve({ cfg: cfgNow, kinkText });
            try { this.log?.(`[arousal] 双路径同轮 → 单次结算：fatigue=+${r.fatigue}${r.kinkTier ? ' 档=' + r.kinkTier : ''}`); } catch { /* 日志可选 */ }
          }

        }
      }
    } catch { /* 兴奋线失败不影响正常回复 */ }

    // ── PROACTIVE-WINDOW（2026-09-18 第一波，Nono：「触发"你主动点"这类词时
    //    完全没有主动起来——还是等回复后再回一两条」）──
    // 他的话里命中主动触发词 → 开 10 分钟窗口（兴奋 ≥60 延长 + 加概率）。
    // 窗口内她每发完一轮，sender 出口的 followup 钩子按概率再自发一轮
    //（连发 2~4 条、上下文连贯——每轮都带着「你在主动缠着他」的提示词状态）。
    // CLOSE-RULE 二修（2026-09-29，Nono："色色时让 bot 主动，她只触发了一下"）：
    //   旧规则"他一说话就关窗"在色色场景自相矛盾——他恰恰在不停说话（「继续快」「你来」），
    //   窗开 9 秒就被他下一句关掉（09-28 椿花实锤：21:33:58 开窗 → 21:34:08 被关）。
    //   改成：只有他**明确喊停**（stopWords：别动了/停吧…）才关窗；其余到点自然过期。
    try {
      const proactiveTextNow = (proactive ? '' : triggerEntries.map((e) => String(e?.text || '')).join(' '));
      if (!proactive && proactiveTriggerHit(proactiveTextNow, cfgNow)) {
        const w = openProactiveWindow(cfgNow);
        if (w) console.log(`[proactive-win] ${chatKey}：他喊了主动 → 窗口至 ${new Date(w.until).toLocaleTimeString('zh-CN')}（概率 ${(w.chance * 100) | 0}%）`);
      } else if (!proactive && proactiveStopHit(proactiveTextNow, cfgNow) && proactiveWindowActiveNow()) {
        // 他明确喊停 → 关窗（「别动了/停吧」）
        closeProactiveWindow();
        console.log(`[proactive-win] ${chatKey}：他喊停 → 主动窗口关闭`);
      }
      // ── SCENE-TERMINATION（"全修了"④⑧，2026-10-04 午后）──────────────────────
      // 硬终止/弃单话术（停/算了/不做了/别等了/你先忙/去找XX…）→ 关窗 + 撤演出规范 +
      // 冷却台账（12 分钟内 proactive 不出手、等待挽留句不发、下一轮注入"收尾"提醒）。
      // 只在"有东西可终止"时动手（主动窗开着 或 私聊场景标记在）——群里随口的"算了"
      // 不误触发。实锤：13:36「算了算了不做了，我找椿花一下」没拦住 → proactive 窗口
      // 继续喂了 9 分钟；13:50:13 一个「停」被叙事化吸收（「那两个字我看懂了」）又回 2 条。
      else if (!proactive && (proactiveWindowActiveNow() || (String(chatKey).startsWith('private:') && (() => { try { return !!readImmersion(chatKey); } catch { return false; } })()))) {
        const stHit = sceneTerminationHit(proactiveTextNow);
        if (stHit && sceneTerminate(chatKey, stHit.word, Date.now(), cfgNow)) {
          console.log(`[scene-termination] ${chatKey}：${stHit.why} → 场景冷却 + 主动窗关闭 + 演出规范撤除`);
        }
      }
    } catch { /* 主动窗口失败不影响正常回复 */ }

    // ── RECOVERY-PICK（2026-09-18 第一波）：疲惫时自主选恢复行为 ───────────────
    // 疲劳 ≥50 + 她闲着 + 概率命中 → 按人设权重选一个（看风景/撸猫/玩游戏/洗澡/
    // 吃好吃的/贴贴/逛街）写进 self-state 的 busy。ACTIVITY-CLOCK 自然接管演化
    //（「窗边吹风 90 分钟」就是这么来的——桐子案例的验收目标）。失败静默。
    try {
      const { readMoodChain } = await import('./mood-chain.js?v=' + Math.floor(Date.now() / 1000));
      const fatigueValue = Number(readMoodChain()?.fatigue?.value) || 0;
      const pick = pickRecovery(cfgNow, fatigueValue);
      if (pick) {
        writeSelfState({ status: 'busy', what: pick.pick + '（' + pick.note + '）', at: Date.now(), chatKeyOf: chatKey });
        console.log(`[recovery] ${chatKey}：疲劳 ${fatigueValue} → 她自己去「${pick.pick}」了`);
      }
    } catch { /* 恢复选择失败不影响正常回复 */ }

    // ── FATIGUE：疲劳值推进（2026-09-18 生活系统·疲劳度）────────────────────
    // 每个触发轮都走一次（包括 proactive）：按距上次推进的时长 × 时段速率累加，
    // 再叠她近期发言的活跃加成。兴奋 ≥ 门槛时在 mood-chain 内部冻结（不涨）。
    // 失败静默：疲劳丢了顶多回到"不困"。
    try {
      const sleepingNow = readSelfState()?.status === 'sleeping';
      const selfTs = (this.store.recent(chatKey, { limit: 12 }) || [])
        .filter((m) => m && m.self && m.ts).map((m) => Number(m.ts));
      stepFatigue({ selfMsgTs: selfTs, sleeping: sleepingNow, cfg: cfgNow });
    } catch { /* 疲劳推进失败不影响正常回复 */ }

    // ── RECOVERY-SETTLE：恢复事项"做完了"→ 把数值结算掉（2026-09-26 接线）──────
    // 此前 settleRecovery 零调用方，恢复池的 effects 全部没生效（见 self-state.js）。
    // 判据与幂等都封在 takeFinishedRecovery 里；这里只负责"结算 + 落地"。
    // 挂每个触发轮（含 proactive）：她做完事那一刻未必有人说话。
    try {
      const done = takeFinishedRecovery(cfgNow, Date.now());
      if (done) {
        const { applyRecoveryEffect, stepSatisfaction } = await import('./mood-chain.js');
        const eff = done.effects || {};
        applyRecoveryEffect({
          fatigue: eff.fatigue, happy: eff.happy, excited: eff.excited,
          cfg: getConfig(), now: Date.now()
        });
        if (eff.satisfied) stepSatisfaction('recovery', getConfig(), Date.now());
        console.log(`[recovery] ${chatKey}：「${done.pick}」做完了 → 疲劳 ${eff.fatigue || 0} / 开心 ${eff.happy || 0} / 兴奋 ${eff.excited || 0}`);
      }
    } catch { /* 恢复结算失败不影响正常回复 */ }

    // ── SPUNK：吵架速度线推进（2026-09-19 第二波）─────────────────────────────
    // 争吵判定 = 他这批触发话 + 她自己的近期话里带攻击词（两侧任一句都算——
    // 吵架是两个人的事）。他回得快（< fastGapMs）→ spunk 涨得更猛。
    // typing-rhythm 的 spunkFactor 在发送侧读结果（气头上回得飞快，地板 2s）。
    // 与 arousal 零共享：刚吵完架去色色，arousal 从 0 起算（Nono 警告过的误触发）。
    try {
      const hisTexts = (proactive ? [] : triggerEntries).map((e) => String(e?.text || ''));
      const myTexts = (this.store.recent(chatKey, { limit: 6 }) || [])
        .filter((m) => m && m.self).map((m) => String(m.text || ''));
      const fighting = spunkFightHit([...hisTexts, ...myTexts], cfgNow);
      const tail = (this.store.recent(chatKey, { limit: 8 }) || []).filter((m) => m && m.ts);
      let hisGapMs = 0;
      if (tail.length >= 2) {
        const gaps = [];
        for (let i = 1; i < tail.length; i += 1) gaps.push(Number(tail[i].ts) - Number(tail[i - 1].ts));
        hisGapMs = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      }
      const sp = stepSpunk({ fighting, hisGapMs, cfg: cfgNow });
      if (fighting && sp.fast) {
        try { this.log?.(`[spunk] ${chatKey}：吵起来了（速度线 ${sp.value}）`); } catch { /* 日志可选 */ }
      }
    } catch { /* 速度线失败不影响正常回复 */ }

    // ── SCHEDULE：作息表驱动（2026-09-19 第二波，Nono："作息表作参考，
    //    玩腻了可能突然去洗个澡或睡一小会"）──────────────────────────────────
    // 闲着 → 按时段权重自主找事做（写 busy，ACTIVITY-CLOCK 接管演化）；
    // 忙够了 → 小概率"玩腻了换事"（what 换成当前时段的另一件候选）。
    // 与恢复池共用冷却字段（刚选过一件事，两边都不再选）。失败静默。
    try {
      const stSched = readSelfState();
      // SCENE-FREEZE（2026-09-29，Nono："色色正做到一半她突然说去给二姐留蜡烛"——
      // 09-28 21:35:57 实锤）：R18 场景激活时冻结作息表（换事/入睡）和恢复池——
      // 场景里的"她在忙什么"由演出接管，日程不许插手。场景 TTL 到点自动解冻。
      let __sceneFrozen = false;
      if (String(chatKey).startsWith('private:')) {
        try {
          const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 60000));
          __sceneFrozen = !!readImmersion(chatKey);
        } catch { /* 判不了就不冻结（原行为） */ }
      }
      // SCHED-RACE-GUARD（2026-09-25，Nono："上一秒群里躺腿上，下一秒私聊说睡了，再下一秒说刚醒"）：
      // 作息表"睡觉"槽不能把**刚发过言**的她判睡——22:32 实锤：群里膝枕进行中、私聊正回着
      // "醒了"，22-24h 睡觉槽到点直接写 sleeping，秒级自相矛盾。真人在说话 = 不该被作息判睡。
      // 2026-10-04 上提到 awake/busy 两分支共用的位置（busy 分支深夜换睡同样要让路）。
      let __recentlyActive = false;
      try {
        const __selfRecent = (this.store.recent(chatKey, { limit: 20 }) || [])
          .filter((m) => m && m.self && m.ts).map((m) => Number(m.ts));
        const __guardMs = Math.max(0, Number(getConfig().selfState?.schedule?.activeGuardMs ?? 15 * 60 * 1000));
        __recentlyActive = __selfRecent.some((ts) => Date.now() - ts < __guardMs);
      } catch { /* 判不了就当不活跃（保持原行为） */ }
      if (__sceneFrozen) {
        // 场景中：只推进疲劳/结算，不碰 what（跳过整段作息分岔）
      } else if (stSched.status === 'awake') {
        // NIGHT-SLEEP-PUSH：把当前疲劳值传进作息表——深夜 + 疲劳 ≥85 时强制去睡
        //（桐子 00:46「困倒是困，就是不想躺」实锤：光靠权重骰她永远赢不了熬夜档）。
        let __fatigueForSched = 0;
        try { __fatigueForSched = Number((await import('./mood-chain.js')).readFatigueView(Date.now())?.value) || 0; } catch { /* 0 = 不强推 */ }
        const pick = pickScheduled(getConfig(), Date.now(), Math.random, __fatigueForSched);
        if (pick) {
          // FORCED-SLEEP（NIGHT-SLEEP-PUSH / NIGHT-AWAKE-DEADLINE）：深夜强推**不受刚说话
          // 让路**——困成这样还硬聊正是要修的病（桐子 00:46「困倒是困，就是不想躺」）。
          // 普通到点睡（没到强制线）照旧让路给刚说过话的她。
          if (pick.sleep && pick.forced) {
            const __why = pick.reason === 'awake-deadline' ? '熬到深夜就寝线还没真睡' : '疲劳 ≥85 + 深夜';
            console.log(`[night-sleep-push] ${chatKey}：${__why} → 强制去睡（不看概率骰${__recentlyActive ? '，也不给她刚说过话让路' : ''}）`);
          }
          if (pick.sleep && __recentlyActive && !pick.forced) {
            // 她刚在说话：这次睡觉判定让路（下个检查点她若安静了再睡）
            console.log(`[schedule] ${chatKey}：作息表到点想判睡 → 她最近 15 分钟内还说过话，跳过（SCHED-RACE-GUARD）`);
          } else if (pick.sleep) {
            writeSelfState({ status: 'sleeping', what: pick.forced ? '实在撑不住了，放下手机去睡' : '自己到点去睡了', at: Date.now(), wakeAt: 0, chatKeyOf: chatKey });
            // FATIGUE-SCHEDULE-FIX（2026-09-24 黏滞排查）：作息表入睡必须记 fatigue.sleptAt——
            // 恢复只认 sleptAt，这里漏记 = 睡了也不恢复，疲劳只涨不落（typing 被拖到 5~7s/条）。
            try { (await import('./mood-chain.js')).markFatigueSleep(true, Date.now()); } catch { /* 记账失败不影响入睡 */ }
            try { startSleepTick(Date.now()); } catch { /* 睡眠记账失败不影响入睡 */ }
            this.#sleepTickLoop(chatKey);   // SLEEP-TICK：睡眠动静心跳链上线
            console.log(`[schedule] ${chatKey}：作息表到点 → 她自己去睡了`);
          } else {
            writeSelfState({ status: 'busy', what: pick.pick + '（' + pick.note + '）', at: Date.now(), chatKeyOf: chatKey });
            console.log(`[schedule] ${chatKey}：作息表 → 她去「${pick.pick}」了`);
          }
        }
      } else if (stSched.status === 'busy') {        const sw = pickBoredSwitch(getConfig());
        if (sw && sw.sleep) {
          // NIGHT-SLEEP-FROM-BUSY（2026-10-04）：玩腻换事深夜也能换去睡觉——旧版把
          // 「睡觉」从换事候选里剔除，busy 状态又跳过正门骰子 = 看风景能卡一整夜。
          // 入睡写法照正门同款：写 sleeping + 记入睡账 + 起心跳。刚说过话先让路。
          // NIGHT-CAP（2026-10-18）：forced 的强制睡**不让路**（1-3 点是熬夜上限，
          // 3 点后硬性必须睡）——否则"刚说过话"能把她一直挡在清醒里。
          if (__recentlyActive && !sw.forced) {
            console.log(`[schedule] ${chatKey}：玩腻想换去睡 → 她最近 15 分钟内还说过话，跳过（SCHED-RACE-GUARD）`);
          } else {
            writeSelfState({ status: 'sleeping', what: sw.forced ? String(sw.note || '熬过头了，去睡了') : '玩够了，困意上来了，去睡', at: Date.now(), wakeAt: 0, chatKeyOf: chatKey });
            try { (await import('./mood-chain.js')).markFatigueSleep(true, Date.now()); } catch { /* 记账失败不影响入睡 */ }
            try { startSleepTick(Date.now()); } catch { /* 睡眠记账失败不影响入睡 */ }
            this.#sleepTickLoop(chatKey);
            console.log(`[schedule] ${chatKey}：${sw.forced ? '深夜就寝线' : '玩腻了'} → ${sw.forced ? '强制去睡（不让路）' : '困意上头，去睡了'}`);
          }
        } else if (sw) {
          writeSelfState({ status: 'busy', what: sw.pick + '（' + sw.note + '）', at: Date.now(), chatKeyOf: chatKey });
          console.log(`[schedule] ${chatKey}：玩腻了 → 换「${sw.pick}」`);
        }
      }
    } catch { /* 作息表失败不影响正常回复 */ }

    // ── OUTDOOR-AUTO-HOME（2026-09-18 三调，Nono："一直没回来很可能是用户
    //    忘记了——很久没提逛街相关 → 他应该是忘了，我自己先回去吧，然后私聊
    //    单独和他说一声，不用回复"）──
    // 判定挂每个触发轮（含 proactive）：出门 ≥3h 且近 1h 他的消息不再提出门
    // 话题 → 判「他忘了」：收出门状态 + 私聊发一条单向回家通知（SLEEP-NOTICE
    // 同款通道——不需要他回）。失败静默。
    try {
      const stNow = readSelfState();
      if (stNow.status === 'busy') {
        const ownerRecent = (this.store.recent(chatKey, { limit: 20 }) || [])
          .filter((m) => m && !m.self && m.ts)
          .map((m) => ({ text: String(m.text || ''), ts: Number(m.ts) }));
        if (shouldAutoReturnHome(stNow, ownerRecent, getConfig())) {
          const saidWhat = String(stNow.what || '');
          // 收状态：回家（保留 what 痕迹，走 awake 的"言犹在耳"窗）
          writeSelfState({ status: 'awake', what: saidWhat, at: Date.now(), wakeAt: 0, chatKeyOf: chatKey });
          console.log(`[self-state] ${chatKey}：出门 ${Math.round((Date.now() - Number(stNow.at)) / 3600000)}h 没人提逛街相关 → 她自己先回去了`);
          // 单向私聊通知（不需要回复）
          const owner = String(cfgNow.persona?.ownerQq || cfgNow.persona?.adminQq || '').trim();
          if (/^\d+$/.test(owner)) {
            const target = `private:${owner}`;
            if (String(chatKey) !== target) {
              this.sender?.sendTextBatch?.(target, [outdoorHomeNoticeText(saidWhat, getConfig())], {})
                .catch(() => { /* 通知失败不影响本轮 */ });
            } else if (this.sender) {
              // 本来就在和他的私聊里：直接说（不用另发一条私聊）
              this.log?.(`[outdoor-home] ${chatKey}：他忘了逛街——这轮她会顺口说自己先回去了`);
            }
          }
        }
      }
    } catch { /* 自主回家判定失败不影响正常回复 */ }

    // ── SELF-STATE：睡眠闸（2026-09-16 需求）───────────────────────────────
    // 她"在另一个会话里说睡了"是全局状态：睡着时群里/别处的普通消息一律不响应
    // （像真人睡着了听不到，也省 token——连模型都不用调）；
    // 只有被 @/点名 + 喊醒词（别睡了快起床）才放行，且这轮带着"被喊醒"标记。
    // 主动找聊（proactive）在睡着时也直接静默 —— 睡着的人不会自己开话题。
    try {
      const ssCfg = getConfig();
      const __nick = cfgNow.persona?.selfNickname || this.onebot.selfNickname || cfgNow.persona?.botName || '';
      const __bot = cfgNow.persona?.botName || '';
      // FAM-SLEEP-BYPASS（2026-10-02 凌晨，Nono："家庭群里喊她们和她们聊天结果会话
      // 闪一下就消失了完全没有回应，她们完全不在家庭群里聊天了"）：三机位日志实锤——
      // 小柚 23:19 被作息表判睡后，哥哥在家庭群（873450564）说的每一条都被
      // sleepGate 拦死（sleeping（未被喊醒）→ 静默跳过），WAKE_RE 只认"别睡/快起"
      // 这类喊醒词，日常聊天永远叫不醒。家里就这么几个人：哥哥在客厅说话，
      // 她就算"睡着"也该被吵醒搭话——真人被家里人在旁边说话不会装死。
      // 修：家庭群里哥哥发的、明显在跟家里说话的消息 → 直接放行并标记"被喊醒"
      //（带着迷糊状态回应，行为一致性不破）；非家庭群一个字不改。
      // ⚠ FAM-WAKE-ONLY-WHEN-ASLEEP（2026-10-29）：原来只要哥哥在家庭群说话就无条件
      //   置 woken:true + markWoken()，**且下面 gate.woken 分支又 markWoken() 一次**。
      //   她本来是醒着的时候也被反复写 wakeAt → selfStateBlock 一直走"刚被叫醒（之前：…）"
      //   分支，8 分钟窗口被每条消息续上，等于永久迷糊腔。实测 10-29 19:16-19:24 椿花
      //   每轮提示词都带"刚被叫醒（之前：洗澡（到点了还没洗…））"，人设的短句／不用语气词
      //   被"呀/啦/哦～"盖掉。修：只有**真的睡着**才走家庭群放行；已醒就正常走 sleepGate，
      //   不写状态、不叫醒。FAM-ANSWER-ANY 的"哥哥说话必应"不受影响（那是响应决策，不是睡眠状态）。
      let __famWakeBypass = false;
      if (!proactive && __isFamily) {
        try {
          if (readSelfState()?.status === 'sleeping') {
            const { familyOwnerCall } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
            __famWakeBypass = familyOwnerCall(chatKey, triggerEntries, cfgNow);
          }
        } catch { /* 判定失败按原闸走 */ }
      }
      const gate = __famWakeBypass
        ? { block: false, woken: true, reason: 'sleeping→哥哥在家里说话（FAM-SLEEP-BYPASS）' }
        : sleepGate({
        entries: proactive ? [] : triggerEntries,
        selfNickname: __nick, botName: __bot, selfId: this.onebot.selfId,
        cfg: ssCfg,
        // 私聊里"她本来就是被单独找的"：不要求 @/喊名字，接触词就能叫醒（2026-09-17）
        isPrivate: String(chatKey).startsWith('private:')
      });
      if (__famWakeBypass) {
        // 这里只记一行来源；真正的 markWoken() 统一由下面的 gate.woken 分支做一次
        //（原来这里和 gate.woken 各调一次 → 同一条消息两次重写 wakeAt）。
        console.log(`[self-state] ${chatKey}：睡着但哥哥在家庭群说话 → 放行并叫醒（FAM-SLEEP-BYPASS）`);
      }
      if (gate.block) {
        // URGE-WAKE（2026-09-16）：被"吃醋插一脚 / 点名召唤"叫起来的**不算普通主动机会** ——
        // 那是对端那边已经热闹起来、或哥哥点名要两个人（她都该像被人喊一声那样醒过来）。
        // 桐子 case：10:19 她一句吐槽被误判 sleeping，此后连插一脚都被这里静默吞掉，
        // 整个上午一次都没露面（日志只有一行"主动机会跳过"）。
        if (proactive && wakeReason === 'urge') {
          markWoken();
          console.log(`[self-state] ${chatKey}：睡着但被「插一脚」叫醒 → 放行（${gate.reason}）`);
        } else {
          const marked = proactive ? 0 : triggerEntries.length;
          if (waitingSessionId) this.#discardWaiting(waitingSessionId);
          this.emit('chat-update', chatKey);
          if (!proactive) {
            console.log(`[self-state] ${chatKey}：她在睡觉（${gate.reason}），${marked} 条消息静默跳过`);
          } else {
            console.log(`[self-state] ${chatKey}：她在睡觉，主动机会跳过`);
          }
          __releaseFamClaim();
          return;
        }
      }
      if (gate.woken) {
        // 标记"刚被喊醒"：状态转 awake + wakeAt，提示词里让她演迷糊
        markWoken();
        console.log(`[self-state] ${chatKey}：她在睡觉但被喊醒了 → 带着迷糊状态回应`);
      }
    } catch (e) {
      // SLEEP-GATE-ROOT-FIX（2026-10-04，Nono"全修了"①）：原先这里静默吞掉一切异常
      // ——异常=整段闸被跳过=睡着的她照聊（椿花 10-04 凌晨实锤：sleeping 整晚，
      // 消息轮全放行、主动轮反被拦）。现在至少喊出来；sender 出口另有硬闸兜底。
      console.log(`[self-state] ⚠ 睡眠闸异常（本轮放行，出口闸兜底）：${chatKey} ${e?.message || e}`);
    }

    // ── 档位：响应时带多少条已读历史 ──
    // 在唤醒时算一次并固定下来（尤其是随机档的骰子结果），
    // 否则后续每次渲染提示词都会重新掷，会话记录与提示词会对不上。
    //
    // ⚠️ 已有门禁那次判定就直接复用：`#predictTier` 与这里各掷一次骰子的话，
    //    第一次中了、第二次没中 → tier=0/count=0 却照跑，
    //    提示词里【过去状态】**一条历史都没有**（模型以为自己是第一次来这个会话），
    //    会话记录还会写成"未触发"（实测 18:48:30 那条就是这样：tier=0 却发了言）。
    //    两次判定用的是同一批未读（中间没有 await），复用不会跑偏。
    const tierResult = gateTier || resolveContextTier({
      triggerEntries,
      selfNickname: cfgNow.persona?.selfNickname || this.onebot.selfNickname || '',
      botName: cfgNow.persona?.botName || '',
      selfId: cfgNow.onebot?.selfId || this.onebot.selfId || '',
      cfg: storeConfigForChat(chatKey),   // 与 #predictTier 同一来源，保证预判/实跑一致
      inConversation: this.#inActiveConversation(chatKey, triggerEntries),
      chatKey   // CTX-BREATH：与预判同参，防两处判定不一致
    });

    this.runningChats.add(chatKey);
    // PEOPLE-AWARE: 引用目标判定要用到"我叫什么""谁是我哥哥"
    try {
      const __c = getConfig();
      session.selfNickname = selfNickname || __c.persona?.selfNickname || __c.persona?.botName || '';
      session.botName = __c.persona?.botName || '';
      session.ownerId = String(__c.persona?.ownerQq || __c.persona?.adminQq || '').trim()
        || (String(__c.persona?.roleText || '').match(/QQ\\s*[:：]?\\s*(\\d{5,12})/) || [])[1] || '';
    } catch { /* ignore */ }
    // 顺手把"群名片 + QQ 昵称"同步成别名存进记忆（后台跑，不 await —— 不拖慢这一轮）。
    // 群里大量用外号喊人（有人名片是 20 字菜名串，大家喊他"酥炸鱼片"），不记下来模型对不上人。
    this.#syncMemberAliases(chatKey).catch(() => {});
    const seq = (this.runSeq.get(chatKey) || 0) + 1;
    this.runSeq.set(chatKey, seq);
    const [kind, chatId] = String(chatKey).split(':');

    // 触发摘要
    const first = triggerEntries[0];
    const triggerSummary = proactive
      ? '主动机会（冷场开话题）'
      : (first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '');

    // 把“等待中”会话原地转成运行中；没有等待会话（主动/手动唤醒）才新建
    let session = waitingSessionId ? this.sessions.get(waitingSessionId) : null;
    if (session && session.status === 'waiting') {
      this.sessions.current.get(waitingSessionId).status = 'running';
      this.sessions.current.get(waitingSessionId).waitUntil = null;
      this.sessions.current.get(waitingSessionId).trigger = triggerEntries;
      this.sessions.current.get(waitingSessionId).triggerSummary = triggerSummary;
      this.sessions.current.get(waitingSessionId).triggerText = triggerEntries.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
      this.sessions.update(waitingSessionId);
      this.emit('session-update', waitingSessionId);
      session = this.sessions.current.get(waitingSessionId);
    } else {
      session = this.sessions.create({ chatKey, trigger: triggerEntries, triggerSummary });
      this.emit('session-start', { sessionId: session.id, chatKey, triggerSummary });
    }
    // PROACTIVE-FRAME：把"这轮是不是主动找聊发起的"记进会话对象。
    // send_message 工具要读它给存档打 origin 标记；#runAgent 里也用它。
    // ⚠️ 直接改 current 里的活对象：get() 返回的是克隆，改克隆不落盘。
    {
      const live = this.sessions.current.get(session.id);
      if (live) { live.proactive = proactive === true; this.sessions.update(session.id); }
    }
    this.activeRuns.set(chatKey, session.id);
    this.emit('chat-update', chatKey);

    // ── 会话级重试 ──
    // 单次 API 请求内部已经会重试（见 chatCompletionWithRetry），
    // 这里处理的是"整轮都救不回来"的情况：清干净上下文从头再来一次。
    //
    // ⚠️ 只在**一次都没发出过消息**时才重试 —— 否则重试会导致重复发言。
    // 已经说过话的会话宁可记为 error，也不能让群里看到两遍同样的话。
    const MAX_SESSION_ATTEMPTS = 3;   // 用户要求：自行重试两次，两次都失败才停
    let lastError = null;
    try {
      for (let attempt = 1; attempt <= MAX_SESSION_ATTEMPTS; attempt++) {
        try {
          await this.#runAgent(session, { kind, chatId, chatKey, triggerEntries, proactive, seq, contextLimit: tierResult.count, tierInfo: tierResult });
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          const sentCount = (session.sent || []).length;
          const canRetry = attempt < MAX_SESSION_ATTEMPTS
            && isRetryableError(error)
            && sentCount === 0
            && !this.aborted;
          if (!canRetry) break;

          // 为重试准备干净的上下文：清掉本轮残留，避免脏状态影响下一次
          const wait = 1000 * Math.pow(2, attempt - 1);   // 1s, 2s
          console.warn(`[orchestrator] 会话 ${session.id} 第 ${attempt} 次失败（未发出任何消息），${wait}ms 后重试：${error?.message ?? error}`);
          this.#resetSessionForRetry(session);
          session.activity = `出错重试 ${attempt}/${MAX_SESSION_ATTEMPTS - 1}…`;
          this.sessions.update(session.id);
          this.emit('session-update', session.id);
          await new Promise((r) => setTimeout(r, wait));
        }
      }

      // AI-FOCUS（2026-09-27，交接文档 §3.2）：群聊 @ 轮（tier-1）回复发出后开聚焦窗。
      // 目标 = 触发批里 @/引用她的那个人；她的最新回复从 session.sent 取。
      try {
        if (!proactive
          && String(chatKey || '').startsWith('group:')
          && Number(tierResult?.tier) === 1
          && (session.sent || []).length) {
          const trigger = (Array.isArray(triggerEntries) ? triggerEntries : [])
            .filter((e) => e && !e.self && (e?.isAtMe === true || String(e?.text || '').includes('@你')))
            .pop();
          const targetId = trigger ? String(trigger.senderId || '') : '';
          const myReply = String((session.sent || []).slice(-1)[0]?.text || '');
          // FOCUS-SCOPE（2026-09-27，Nono："装聚焦后群里乱回群友消息很吵"）：
          // 非家庭群里聚焦只盯**哥哥**——群友 @ 她一句她回一句就够了，不跟进
          // 他们的后续（跟进=对群友的话持续响应=吵）。家庭群例外（只有家里人）。
          if (targetId && myReply) {
            let inFamily = false;
            try {
              const { isFamilyGroup } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
              inFamily = isFamilyGroup(chatKey);
            } catch { /* 按普通群 */ }
            const ownerQqNow = String(getConfig().persona?.ownerQq || '').trim();
            if (inFamily || String(targetId) === ownerQqNow) {
              this.#startFocusWindow(chatKey, targetId, myReply);
            } else {
              console.log(`[ai-focus] ${chatKey}：@来自群友（${targetId}）非哥哥 → 不开聚焦窗（回完即止）`);
            }
          }
        }
      } catch { /* 开窗失败不影响本轮 */ }

      if (lastError) {
        session.error = String(lastError?.message ?? lastError);
        // CONTENT-POLICY: 审核拦下的单独标一个状态，界面上能一眼看出"是被拦了"而不是"程序坏了"。
        const blocked = isContentInspectionError(lastError?.status || 400, session.error) || lastError?.code === 'DATA_INSPECTION';
        if (blocked) session.contentBlocked = true;
        this.sessions.finish(session.id, 'error');
        this.emit('session-end', { sessionId: session.id, chatKey, status: 'error', error: session.error });
        console.error(`[orchestrator] 运行 ${session.id} 出错:`, lastError);
      }
    } finally {
      // FAM-CLAIM-RELEASE（2026-10-20 20:05 复查修正）：交还抢答锁**必须放在这个 finally 里**。
      //   上一版把收尾那句写在 #runAgent 尾部（原 3089 行），但 __releaseFamClaim 是
      //   #wakeInner 里的 const —— 跨作用域 → 每轮跑完必抛
      //   `ReferenceError: __releaseFamClaim is not defined`（今天实测 42 次）。
      //   后果有两层：① 成功的回复也被下面 2581 那个 catch 记成 status=error；
      //   ② 锁压根没还，另外两台继续让路 90 秒 —— 等于这条修复从没生效过。
      //   放进 finally 覆盖"发过话/没话可说/抛异常/被中止"全部出口，且函数内部幂等
      //   （__famClaim 已置空就直接 return），重复调用无副作用。
      __releaseFamClaim();
      this.activeRuns.delete(chatKey);
      this.runningChats.delete(chatKey);
      this.emit('chat-update', chatKey);
    }

    // drain：运行期间来的新消息 → 再次新开会话处理（这是"确保看到所有发言"的关键）
    if (!this.aborted && !this.paused) {
      const unread = this.store.unreadCount(chatKey);
      if (unread > 0) {
        const drainDelay = Math.max(200, Number(getConfig().drainDelayMs) || 1200);
        this.scheduleWake(chatKey, drainDelay);
      }
    }

    // 记忆自动整理（后台静默，绝不阻塞/影响聊天主流程）
    this.#maybeConsolidateMemory(chatKey);
  }

  /**
   * 为会话重试清理累积状态。
   *
   * 调用前必须确保 session.sent 为空（没发出过任何消息），否则重试会重复发言。
   * #runAgent 本身会重建 messages / 提示词，所以这里只需清掉上一轮留下的痕迹，
   * 避免脏状态（半截的 messages、重复累加的 usage/error）带进下一次尝试。
   */
  #resetSessionForRetry(session) {
    const live = this.sessions.current.get(session.id) || session;
    live.messages = [];
    live.sent = [];
    live.feedbacks = [];
    live.rounds = 0;
    live.error = null;
    live.finishReason = null;
    live.activity = '';
    live.inputMessages = [];
    live.usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 };
    this.sessions.update(session.id);
    this.emit('session-update', session.id);
  }

  async #runAgent(session, { kind, chatId, chatKey, triggerEntries, proactive, seq, contextLimit = null, tierInfo = null }) {
    // ── API-SWITCH:resolve ─────────────────────────────────────────────
    // 本会话有备份覆盖（插件 api-switch 写的 <DATA_DIR>/api-switch.json）时，
    // 这一轮的 api 就换成覆盖后的：模型/端点/密钥 + 该模型的调参（maxRounds、
    // timeoutMs、localReplyTrial…）全都跟着走 —— 因为下面所有分支读的都是 cfg.api。
    // 读不到 / 已过期 / 文件坏了都返回 null，等于没切过，绝不影响正常回复。
    const apiSwitchOv = resolveChatApiOverride(chatKey);
    let cfg = getConfig();
    if (apiSwitchOv) {
      cfg = { ...cfg, api: Object.assign({}, cfg.api, apiSwitchOv) };
      try { session.apiSwitch = String(apiSwitchOv.__preset || 'override'); } catch { /* ignore */ }
    }
    const chatName = kind === 'group' ? await this.#chatName(chatId) : '';
    const selfNickname = kind === 'group' ? (cfg.persona.selfNickname || this.onebot.selfNickname || cfg.persona.botName) : cfg.persona.botName;

    // CROSS-CHAT-MEMORY：把群名缓存喂给跨会话记忆模块（摘要里要渲染真实群名，
    // 裸群号模型分不清两个群）。当前群的顺带预热；其它活跃群用 getChatName 批量拉。
    // 异步、静默：拿不到就退回群号，绝不拖慢这一轮。
    try {
      const setNames = (await import('./cross-chat-memory.js')).setGroupNames;
      if (kind === 'group' && chatName) setNames({ [chatId]: chatName });
      const otherGroups = this.#activeGroupIds(chatKey);
      Promise.allSettled(otherGroups.map(async (g) => {
        const n = await this.getChatName(g);
        if (n) setNames({ [g]: n });
      })).catch(() => {});
    } catch { /* 群名预热失败不影响主流程 */ }

    // 上下文统计
    const tenMinAgo = Date.now() - 600000;
    const recentCount = this.store.recent(chatKey, { limit: 200 }).filter((m) => m.ts >= tenMinAgo).length;
    const myMessages = this.store.recent(chatKey, { limit: 100 }).filter((m) => m.self);
    const selfLastMessageAt = myMessages.length ? myMessages[myMessages.length - 1].ts : 0;
    const lastMessageAt = (() => {
      const all = this.store.recent(chatKey, { limit: 10 });
      return all.length ? all[all.length - 1].ts : Date.now();
    })();

    // 表情库快照（提示词用）
    let stickerEntries = [];
    if (cfg.sticker?.enabled !== false) {
      try { stickerEntries = (await this.stickers.sync(false)).entries ?? []; } catch { stickerEntries = []; }
    }

    // 组装提示词（无 LLM 历史）
    // REGISTER：把会话类型传进去 —— 群聊/私聊各一套规则与语气语料（2026-09-15）
    // SCENE-HINT（2026-10-21）：buildUserPrompt 是同步函数，模型调不了。所以在它之前
    // **先 await 预热**——把"他这句是不是把主导权交出去了""她刚才那句是不是在发起"
    // 两个判断问掉，结论写进 scene-state 的文本级 memo，同步层只查表。
    // 只在私聊 + 戏活着时才真的发请求（内部判活），日常聊天这条是空转。
    try { await warmSceneHint(cfg, chatKey, this.store.recent(chatKey, { limit: 40 })); } catch { /* 预热失败不影响回复 */ }
    // COMPUTER-LOOKUP（2026-10-25）：他要看电脑上的东西 → **生成前把真东西取好**。
    // 为什么放在这里而不是"让模型自己调工具"：见 src/computer-lookup.js 顶部那段实测
    // （9B 面对"看看你房间有啥"会直接编一段目录树，30+ 次里自主调用率为 0~1/3）。
    let computerLookup = '';
    try {
      const trigText = (triggerEntries || []).map((e) => String(e?.text || '')).filter(Boolean).join(' ');
      if (trigText) computerLookup = await computerLookupBlock(trigText, cfg.persona.botName);
    } catch { /* 预取失败不影响正常回复（她还有工具可以自己调） */ }
    const systemPrompt = buildSystemPrompt({ chatKey, kind });
    let webChatContext = null;
    try { webChatContext = this.webChatContextFor?.(chatKey) || null; } catch { /* 认人失败不影响回复 */ }
    const userPrompt = buildUserPrompt({
      chatKey, kind, chatId, chatName,
      triggerEntries,
      store: this.store,
      memory: this.memory,
      computerLookup,
      stickerEntries,
      selfNickname,
      selfLastMessageAt,
      lastMessageAt,
      recentCount,
      runSeq: seq,
      moreUnreadDuringRun: this.store.unreadCount(chatKey) > 0,
      proactive,
      contextLimit,
      tierInfo,
      webChatContext
    });

    session.systemPrompt = systemPrompt;
    session.userPrompt = userPrompt;
    session.promptChars = systemPrompt.length + userPrompt.length;
    session.model = cfg.api.model;
    // 记录本次调用走的是哪个渠道（A6API / openrouter / 本地中转…）。
    // 同名模型在不同渠道是不同商品，用量与价格要分开统计。
    session.vendor = vendorOfConfig(cfg);
    session.chatName = chatName;
    // 记录本次读了多长的上下文（排查提示词长度时很有用）
    if (tierInfo) {
      session.contextTier = tierInfo.tier;
      session.contextLimit = tierInfo.count;
      session.contextReason = tierInfo.reason || '';
    }
    this.sessions.update(session.id);
    this.emit('session-update', session.id);

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: proactive
        // PROACTIVE-MUST-SAY: 主动机会从「可以不说」改成「必须开口」。
        // 实测 proactive 58 次里 noreply 30 次（52%）—— 4B 顺着"安静型"人设躺平，
        // 原话「我是安静型，没人找也没特别想说的，就不搅这摊水」。
        // ⚠️ 标记必须放在模板字符串**外面**，否则会当成提示词正文发给模型（踩过一次）。
        // PROACTIVE-FRESH（2026-09-15 19:50 实锤）：主动开口必须**新鲜**——
        //   会话冷了很久（本会话最后一条距今很久 + 她自己也很久没说话）时，
        //   跨会话记忆里的旧话题（1 小时 50 分钟前的私聊"遛狗/柠檬水"）会被当成
        //   "刚发生的事"重提。明确告知距上次聊天多久 + 禁止翻旧料。
        ? `${userPrompt}

${this.#proactiveKickText(chatKey)}`
        : userPrompt }
    ];
    // JSON 模式需要看到输入给模型的完整 messages（去工具之前）
    session.inputMessages = structuredClone(messages.map((m) => ({ role: m.role, content: m.content })));
    this.sessions.update(session.id);

    // PROMPT-CACHE-ADAPTER（2026-09-15，移植自朋友的 v0.31 包）：
    // 发给 LLM 前的缓存友好变换 —— ①角色设定前移进系统消息开头（跨对话命中
    // 这约 5k 字符的前缀）②人设卡 JSON 无损压缩 ③消息首尾空白规范化（一个
    // 字节的尾随换行差异就能让整段前缀缓存 0 命中）。确定性变换、可整体关闭
    // （config.promptCache.enabled=false），任何一步失败跳过不影响发送。
    // 注意放在 inputMessages 快照**之后**：快照是"逻辑视图"（会话页显示），
    // 这里优化的是"线上字节"（缓存计价），两者各司其职。
    let __pcReport = null;
    try {
      __pcReport = applyPromptCacheOptimizations(messages, cfg);
      if (__pcReport.movedChars > 0 || __pcReport.edges > 0) {
        console.log(`[prompt-cache] ${chatKey}：角色设定前移 ${__pcReport.movedChars} 字（进系统消息）｜边界规范化 ${__pcReport.edges} 条`);
      }
    } catch { /* 缓存优化失败不影响正常发送 */ }

    // 工具集按配置过滤：无视觉模型 → 移除看图工具；搜索关闭 → 移除联网工具
    // 视觉判定 = 全局开关 && 选中模型未被探测为"明确不支持图片"（未探测/unknown 时保持开关行为）
    const visionEnabled = cfg.api.vision !== false
      && modelImageVerdict(cfg.api.provider, cfg.api.model) !== 'no-vision';
    const searchEnabled = cfg.webSearch?.enabled !== false;
    // TOOLS-WHITELIST: api.tools 非空 = 只发这几个工具给模型（空 = 全开，默认）。
    // ⚠️ 必须在这里过滤，不能只在 buildToolDefs 里 —— executeTool 用的是同一份 toolDefs，
    //    被关掉的工具连执行入口都没有，模型就算硬编调用名也会拿到"未知工具"。
    const toolsWhitelist = Array.isArray(cfg.api?.tools) ? cfg.api.tools.map(String) : [];
    const toolAllowed = (name) => toolsWhitelist.length === 0 || toolsWhitelist.includes(name);
    const toolDefs = this.toolDefs.filter((d) => {
      if (!toolAllowed(d.name)) return false;
      if (!visionEnabled && (d.name === 'get_message_images' || d.name === 'get_sticker_image')) return false;
      if (!searchEnabled && (d.name === 'web_search' || d.name === 'web_fetch')) return false;
      return true;
    });
    const openAiTools = toOpenAiTools(toolDefs);

    const ctx = {
      chatKey, kind, chatId,
      selfId: this.onebot.selfId,
      selfNickname,
      botName: cfg.persona.botName,
      onebot: this.onebot,
      store: this.store,
      memory: this.memory,
      stickers: this.stickers,
      sender: this.sender,
      session,
      emit: (type, payload) => this.emit(type, payload)
    };

    // 02-reply-safety: 本地 4B 的分档预算（只在 baseUrl 本机 + model=qwen3.5-4b + 显式开启时生效）
    const replyPolicy = localReplyPolicy(cfg.api, triggerEntries);
    // ── LLM-GATE（2026-10-21，Nono："先做生成前排队 + 回哥哥抢占"）──────────
    // 判"这一轮是不是哥哥在等"：他发的消息触发了这轮，或者私聊对象就是他。
    // owner 级请求可以①排到队首、②抢占姊妹互聊（chat）。
    // 依据（线上同形态硬测量：总上下文 19519、新增 5272）：
    //   独占 4490 / 4656 ms；两个并发 5920 / 10121 ms —— 单请求被拖 **1.75x**，
    //   而且两个并发总墙钟 10122ms 比串行 9146ms 还差 10%。
    //   所以串行对单请求和总吞吐都更好，值得在生成前排队。
    const __gateWho = String(cfg.persona?.botName || '');
    const __ownerQq = String(cfg.persona?.ownerQq || cfg.persona?.adminQq || '').trim();
    // PLATFORM-OWNER（2026-10-30）：**平台私聊也是"人在等"**。
    // 原来只认 QQ 号 3292181367，于是 private:web_* 全部判成 'chat'（最低优先级）
    // —— Nono 在 Agent Chat 里跟自己的 bot 说话时，只要 QQ 那边有个群在聊，
    // 他的请求就会被**抢占/排到后面**，体感就是"平台里回得特别慢"。
    // 平台私聊永远是一对一的人在等，按 owner 处理；平台群聊仍按 chat（同 QQ 群）。
    const __platformPrivate = String(chatKey || '').startsWith('private:web_');
    const __ownerTriggered = (!!__ownerQq && (
      (triggerEntries || []).some((e) => String(e?.senderId || '') === __ownerQq)
      || String(chatKey || '') === `private:${__ownerQq}`
    )) || __platformPrivate;
    // OWNER-POINTED（2026-10-24，Nono："我喊的那个人优先回复，其他人排队；
    // 没点名就是随机排队一个个来"）
    // 判"他这句到底叫的是谁"：@我 / 引用我 / 叫我名字+召唤词 → 'me'；叫别的姊妹 → 'peer'。
    //   'me'   → 闸位升成 owner-pointed，排最前
    //   'peer' → 先让 2.5 秒再进队（她错峰本来就要 0.8~5.9 秒，让出这个窗口刚好够她拿闸）
    //   'all'  → 现状：三台都算 owner，按到达先后排
    let __pointedTag = 'all';
    try {
      if (__ownerTriggered && __gateWho) {
        const { ownerAddressee } = await import('./address-guard.js');
        const __ownMsgs = (triggerEntries || []).filter((e) => String(e?.senderId || '') === __ownerQq);
        const __lastOwner = __ownMsgs[__ownMsgs.length - 1];
        if (__lastOwner) {
          __pointedTag = ownerAddressee(String(__lastOwner.text || ''), {
            myNames: [__gateWho, String(cfg.persona?.selfNickname || '')],
            peerNames: [
              ...(Array.isArray(cfg.store?.peerBots) ? cfg.store.peerBots : []),
              ...(Array.isArray(cfg.peerBots) ? cfg.peerBots : [])
            ]
          });
        }
      }
    } catch { __pointedTag = 'all'; }
    if (__pointedTag === 'peer') await new Promise((r) => setTimeout(r, 2500));
    const __gateKind = __pointedTag === 'me'
      ? 'owner-pointed'
      : (__ownerTriggered ? 'owner' : 'chat');
    const __gateOv = __gateWho
      ? { gate: { who: __gateWho, kind: __gateKind } }
      : {};
    // RUN-WATCHDOG：整轮硬上限。单次请求有 timeoutMs 兜底，但
    // chatCompletionWithRetry(最多 3 次) × undici 内部 backoff(最多 4 次) 叠起来
    // 能拖十几分钟 —— 实测有会话 calls=0 却卡在 running 15~16 分钟不下来。
    const runDeadline = Date.now() + Math.max(20000, Number(cfg.api.runTimeoutMs) || 150000);
    const maxRounds = Math.max(1, Number(cfg.api.maxRounds) || 12);
    // ── 4B-CIRCUIT：三道闸，专治"小模型在工具循环里打满 maxRounds" ──────────
    // 实测一轮 calls=12 / in=97900 / 60.4s / status=noreply（群里零产出）。
    const failSeen = new Map();     // `${tool}|${args}` -> 该调用连续失败次数
    let emptyStreak = 0;            // 连续"空产出"轮数（send_message 发 0 条）
    let regenTried = false;         // REGEN-ON-REJECT：被出站闸全拦后只重写一次
    let circuitBreak = '';          // 熔断原因（写进 session，方便复盘）
    let deliverBatches = 0;         // SELF-REPLY-LOOP：本轮"只做投递"的批数
    let finish = false;
    let webSearchCount = 0;
    session.activity = '';
    session.webSearchCount = 0;
    // LLM-GATE：被抢占的标记每轮清零。session 本身是每轮新建的，这里只是防御性重置 ——
    // 万一以后 session 改成复用，残留的 true 会让"正文抢救"永久失效（比崩溃难查十倍）。
    session.gateYield = false;
    const markActivity = (activity) => {
      session.activity = String(activity ?? '');
      this.sessions.update(session.id);
      this.emit('session-update', session.id);
    };
    let sentPrevCount = session.sent.length;   // 4B-CIRCUIT：用来算"这一轮新发了什么"
    for (let round = 0; round < maxRounds && !finish; round++) {
      if (Date.now() > runDeadline) {   // RUN-WATCHDOG
        circuitBreak = '整轮超时（runTimeoutMs）';
        session.error = session.error || `整轮超过 ${Math.round((Number(cfg.api.runTimeoutMs) || 150000) / 1000)}s，已中止`;
        break;
      }
      if (this.aborted) { this.sessions.finish(session.id, 'aborted'); return; }
      markActivity('正在思考…');
      // 网络抖动/5xx/429 会自动重试（同一轮请求，messages 不变，幂等不重复发言）
      // BUDGET-TIMEOUT：把"整轮剩余预算"作为这次请求的 timeoutMs 下发。
      // 否则 watchdog 只在轮与轮之间检查，而一次 chatCompletionWithRetry 内部
      // 是 3 次尝试 × timeoutMs(90s) ≈ 4.5 分钟，期间完全管不到。
      const remainMs = Math.max(15000, runDeadline - Date.now());
      const reqTimeoutMs = Math.min(Math.max(15000, Number(cfg.api.timeoutMs) || 90000), remainMs);
      let response;
      try {
      response = await chatCompletionWithRetry({
      messages,
      tools: openAiTools,
      overrides: {
        ...__gateOv,
        // OVERRIDES-CONTRACT: 这里只需要列**要改的字段**。
        // llm.js 会把 overrides 合并到当前 api 之上（不再整份替代），
        // 所以千万别为了"保险"把 ...cfg.api 展开进来 —— cfg.api.apiKey 可能是
        // UI 打码的 '******'，展开会盖掉 resolveApiKey() 解析好的真 key。
        timeoutMs: reqTimeoutMs,
        ...(replyPolicy.budget ? { maxTokens: replyPolicy.budget } : {}),
        // ── SLOT-SPLIT（2026-10-15，23:15 缓存追凶实锤）──────────────────
        // 同一台机位的私聊轮和家群轮**共用一个槽**交替跑——llama.cpp 前缀缓存
        // 按槽存，两种 prompt 前缀 A/B 交替 → 缓存永远清零（实测 cached 恒 5730
        // = 只剩角色卡+闸门+词典三块公共前缀，主调用 12-30s 全量 prefill 19K）。
        //
        // ── SLOT-HOT-COLD（2026-10-29 00:0x，真实 prompt 回放实测）─────────
        // 上面那条只把「私聊 / 群聊」分开，**所有群仍然共用一个 +4 槽**。
        // 小柚在 5 个群、桐子 3 个、椿花 2 个 —— 每来一条冷群消息就把家群
        // 22K token 的缓存整个顶掉，下一句家群话又要 30 秒全量 prefill。
        // 实测（真实 prompt，非构造文本）：
        //   冷 32.6s cached=0 → 同一句放在自己的槽里再来 **198ms**（cached 22051/22055）
        //   A槽/B槽交替 4 轮：198 / 204 / 204 / 215 / 195 / 206 / 182 / 180 ms —— 互不干扰
        //   并发 A+B+A2：331 / 483 / 530 ms，总墙钟 532ms —— 同时跑也不打架
        //
        // 容量上限（2026-10-29 00:0x 用 12.8K 真实中文块重测，纠正旧结论）：
        //   `-c 185000` 是**所有槽共享**的一个 KV 池（kv_unified='true'），
        //   q8_0 下每 token 约 22~27KB。依次往 40/41/42… 里灌 14 个 12,812 token
        //   的块（合计 **179,368 token**），最早那块（slot 40）回访仍是 12808/12808
        //   全命中、耗时 110ms —— 池子实际到 ~179K 才逼近上限，不是旧记录说的 114K。
        //   旧结论「8 个 21K 槽就 LRU 驱逐」是测的时候正好撞上线上真实请求，被污染了。
        //   → 真实预算：3 私聊(~63K) + 3 家群(~66K) + 裁判(~15K) = 144K，余 ~35K 给冷槽。
        //
        // 所以策略是「热群固定槽，冷群各自独立槽」：
        //   槽 0/1/2  = 各机位私聊（base，原样不动）
        //   槽 3      = 裁判 / 记忆整理（原样不动）
        //   槽 4/5/6  = **只给 `group:873450564`（家群）**（小柚/桐子/椿花，原样）
        //   槽 7/8/9  = 各机位**其它群**共用的冷槽（小柚/桐子/椿花）
        // 24 小时真实流量：家群 26+23+23 = 72 轮，其余所有群合计约 13 轮 ——
        // 把 6 个热槽里的 3 个留给家群，就把 83% 的群聊流量护住了。
        // 冷群之间互相顶掉无所谓，它们本来就一天来两三条。
        ...(() => {
          const ck = String(chatKey || '');
          if (!ck.startsWith('group:')) return {};   // 私聊走 base，原样
          const base = Number(cfg.api?.slotId) || 0; // 小柚 0 / 桐子 1 / 椿花 2
          // 家群 → 4/5/6；其它群 → 7/8/9（每个机位一个，互不干扰）。
          // 实测 KV 池到 179K token 才开始驱逐（池 185088），
          // 而真实稳态占用 = 3 私聊(≈63K) + 3 家群(≈66K) + 裁判(≈15K) = 144K，
          // 冷槽本来就一天两三条，靠 LRU 自己让位 —— 不会挤掉每天 70+ 轮的家群槽。
          if (ck === 'group:873450564') return { slotId: base + 4 };
          // SLOT-AUTO（2026-10-30）：冷群**不再钉 base+7**。
          // 原来 base+7 在 total_slots=7 的服务器上会被取模绕回 base 本身
          // （小柚 0+7≡0、桐子 1+7≡1、椿花 2+7≡2）——等于每条冷群消息都去撞
          // 各机位的**私聊槽**，把私聊 21K 前缀整个顶掉。
          // 实测（7 条链交错，含 1 条冷链插入）：llama.cpp 在不给 id_slot 时
          // 会自己挑"前缀最匹配的那个槽"，回访 cached 3520/3524 ≈ 90-105ms，
          // 冷链插入也没有驱逐任何热链。所以这里直接**不传 slotId**，交给它选。
          return {};
        })(),
        // ── API-SWITCH:overrides ──────────────────────────────────────
        // 只列"这次要改的字段"，llm.js 会合并到 effectiveApi() 之上（OVERRIDES-MERGE）。
        // 注意 apiKey 可能是空串（本机 4B 不需要密钥）—— 空串是**有效值**，
        // 表示"这次请求不带 Authorization"，所以不能写成 truthy 判断。
        ...(apiSwitchOv ? Object.fromEntries(['baseUrl', 'apiKey', 'model']
          .filter((k) => apiSwitchOv[k] !== undefined && apiSwitchOv[k] !== null)
          .map((k) => [k, apiSwitchOv[k]])) : {}),
        // CONTENT-POLICY: R18 会话**直接**走备用通道 —— 比事后降级更省事，
        // 从源头就不会去撞百炼的输入审核（实测 private:3292181367 撞过 400）。
        // SCENE-GUARD：trigger 文本传进去——本轮无强意图词就不挂 __r18（防自续循环）。
        ...this.#contentPolicyChannel(cfg, chatKey, cfg.api,
          (triggerEntries || []).map((e) => String(e?.text || '')).join(' '))
      }
    });
      } catch (__err) {
        // ── LLM-GATE-PREEMPT：被哥哥抢占了 → 安静让路 ────────────────
        // 三条都必须是"让路"而不是"失败"：
        //   ① 不写 session.error（否则界面显示一条错误，且违反 FAIL-VOICE：
        //      给用户看的失败话术不许拼原始错误串）；
        //   ② 不进正文抢救（抢救会再抢一次闸，刚让完路又去抢，等于没让）；
        //   ③ 不重试（llm.js 里错误串带 "aborted"，isRetryableError 已判成不可重试）。
        // 她这轮就是"被叫到之前先让哥哥说"，下一轮唤醒还会再来。
        if (/gate-preempted/i.test(String(__err?.message || ''))) {
          session.gateYield = true;
          circuitBreak = '';
          console.log(`[llm-gate] ${__gateWho} 让路给哥哥（被抢占，本轮不开口）`);
          break;
        }
        throw __err;
      }
      session.model = response.model || session.model;
      addUsage(session.usage, response.usage);
      session.usage.calls += 1;

      const msg = response.message;
      const finalContent = typeof msg.content === 'string' ? msg.content : (msg.content ?? null);
      const finalToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined;
      const assistantEntry = {
        role: 'assistant',
        content: finalContent,
        tool_calls: finalToolCalls,
        raw: response.raw ?? null
      };
      messages.push(assistantEntry);
      // 02-reply-safety: 把这一轮的正文记进"回复草稿"。它不是要直接发的内容，
      // 而是模型"想说的话"的证据池 —— 后面抢救时只允许从这里挑原句，不许裁判自己编。
      try {
        if (!session.replyDrafts) session.replyDrafts = [];
        rememberReplyDraft(session.replyDrafts, finalContent || '');
      } catch { /* ignore */ }
      session.messages.push(structuredClone(assistantEntry));
      session.rounds = round + 1;
      markActivity('');

      let toolCalls = msg.tool_calls ?? [];
      // 兼容：少数模型把工具调用写成文本而不是原生 tool_calls。解析成功后需要把
      // 该 assistant 消息改成 tool_calls 形态回填 messages，并追加真正的 tool 结果。
      const rawContent = typeof msg.content === 'string' ? msg.content : '';
      let inlineCalls = [];
      if (!toolCalls.length && rawContent) {
        inlineCalls = parseInlineToolCalls(rawContent);
        // INLINE-LOOSE（2026-10-29，实测 3/361 轮）：本地 9B 常把调用写成**正文**，
        // 而且不是 <tool_call> 包裹的规范形态，是这三种：
        //   [send_message({"messages": "…唔？是谁…"})]
        //   [send_message(messages="刚把最后一只碗擦干…"]      ← 方括号配圆括号、kwargs 不带引号
        //   {"replyToMessageId": "#104", "messages": ["有点困了…"]}}   ← 裸 JSON、多余右括号
        // 原来这里只跑 parseInlineToolCalls（只认 <tool_call> 块）→ 三种全漏，
        // 整段被当成"正文"记进 replyDrafts，再被裁判判掉 → 她写好的话一个字都没发。
        // parseInlineLooseCalls 本来就有（tools.js 里解析参数时在用），这里补上兜底。
        if (!inlineCalls.length) {
          // ⚠ 收窄：只在这段正文**明确长得像一次调用**时才兜底。
          //    parseInlineLooseCalls 的"纯数组"分支会把 `【笑】` 也解析成一条消息，
          //    那是它给工具参数用的宽松口径；放到正文上会把她随手写的括号词变成发言。
          //    只认「函数名 + 括号」或「JSON 里有 messages 键」这两种铁证。
          const looksLikeCall = /(?:^|[\[【\s])(?:send_message|send_sticker|send_image|search_images|finish)\s*[\(\{]/i.test(rawContent)
            || /["']?messages["']?\s*:/.test(rawContent);
          if (looksLikeCall) {
            try { inlineCalls = parseInlineLooseCalls(rawContent) || []; } catch { inlineCalls = []; }
          }
        }
      }
      if (inlineCalls.length) {
        toolCalls = inlineCalls.map((c, i) => ({
          id: `inline_${round}_${i}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) }
        }));
        // 替换最后一条 assistant 消息：文本清空、附加 tool_calls，避免后续请求报错
        const last = messages[messages.length - 1];
        if (last?.role === 'assistant') {
          last.content = null;
          last.tool_calls = toolCalls;
        }
        const live2 = this.sessions.current.get(session.id);
        const uiLast = live2?.messages?.[live2.messages.length - 1];
        if (uiLast?.role === 'assistant') {
          uiLast.content = null;
          uiLast.tool_calls = structuredClone(toolCalls);
          uiLast.inlineParsed = true;
        }
        this.sessions.update(session.id);
        this.emit('session-update', session.id);
      }
      if (!toolCalls.length) {
        // 没有工具调用 = 模型结束思考（文本不会发给 QQ）
        break;
      }

      const toolResults = [];
      const imageUserMessages = [];
      // 流式响应结束后，把 assistant 条目的 tool_calls 也同步到会话消息流（一次）
      const liveTool = this.sessions.current.get(session.id);
      const lastAssistantUi = liveTool?.messages?.[liveTool.messages.length - 1];
      if (lastAssistantUi?.role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length) {
        if (!lastAssistantUi.tool_calls) lastAssistantUi.tool_calls = structuredClone(toolCalls);
      }
      for (const call of toolCalls) {
        const name = call?.function?.name ?? '';
        const argsRaw = call?.function?.arguments ?? '{}';
        if (name === 'web_search' || name === 'web_fetch') webSearchCount += 1;
        session.webSearchCount = webSearchCount;
        markActivity(`正在调用 ${name}…`);
        const result = await executeTool(toolDefs, ctx, name, argsRaw);
        // 工具结果：文本走 tool 消息；图片（parts 数组）不能塞进 tool 消息——
        // 很多 OpenAI 兼容端点不接受。做法：tool 消息只带文本，图片随后以 user 消息补发
        // （[{type:'text'},{type:'image_url'}]），这是兼容面最广的视觉输入方式。
        let contentStr = '';
        let images = [];
        if (Array.isArray(result.content)) {
          contentStr = result.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
          images = result.content.filter((p) => p.type === 'image_url');
        } else {
          contentStr = String(result.content);
        }
        toolResults.push({ role: 'tool', tool_call_id: call.id, name, content: contentStr, isError: !!result.isError });
        // 4B-CIRCUIT:count —— 同一条调用（工具名 + 参数原文）失败就累加；成功清零。
        {
          const ck = `${name}|${String(argsRaw).slice(0, 200)}`;
          if (result.isError) failSeen.set(ck, (failSeen.get(ck) || 0) + 1);
          else failSeen.set(ck, 0);
        }
        session.messages.push({ toolCall: { name, args: safeParse(argsRaw), result: contentStr.slice(0, 2000), isError: !!result.isError } });
        if (images.length) {
          imageUserMessages.push({
            role: 'user',
            content: [
              { type: 'text', text: `[系统：以下是工具 ${name} 返回的 ${images.length} 张图片，请直接"看图"回应]` },
              ...images
            ]
          });
          session.messages.push({ toolImages: { tool: name, count: images.length } });
        }
        this.sessions.update(session.id);
        this.emit('session-update', session.id);
      }
      messages.push(...toolResults.map(({ role, tool_call_id, name, content }) => ({ role, tool_call_id, content, name })));
      // 图片消息跟随在全部 tool 结果之后（OpenAI 校验要求每个 tool_call 都有对应 tool 消息）
      messages.push(...imageUserMessages);
      // ── 4B-CIRCUIT:gate ────────────────────────────────────────────────
      // 闸①：同一条调用连续失败 ≥2 次 → 它只是在原地打转，立刻收手。
      //       （实测 fetch failed 被原样重发 3~4 次，每次重发 = 一次完整上下文）
      // 闸②：连续 2 轮"投递了 0 条"（{"messages":""} / "[]" 这种空调用）→ 收手。
      // 闸③：这一轮只做投递、且确实发出去了 → 直接收尾，别再来一轮。
      //       4B 会把"一次回复"理解成"每轮发一句"，不给这道闸它能连发 12 轮。
      // ── EARLY-STOP（2026-09-16 修）─────────────────────────────────────
      // 原来闸③ 挂着 `replyPolicy.autoFinish === true`，而 autoFinish 只在**本地 4B**
      //（localReplyTrial.enabled）时才是 true —— 云模型（本机 qwen3.8-flash）上这道闸
      // **从来没生效过**。后果实测（scripts/token-audit.mjs）：「最后一轮没有任何工具调用」
      // 的轮次 291 个、占当日 13.8%（¥0.53/天），其中绝大多数就是"发完第一批 → 再问一次
      // → 模型说没什么要补的"这种纯浪费的收尾轮。
      // 现在：投递成功即可收尾（autoFinish 或 api.earlyStopAfterDeliver !== false）；
      // 同时把"投递"的判定从 send_message/send_sticker 扩到图片与拍一拍
      //（它们同样是**动作已完成**——本轮做过就不需要再来一轮确认）。
      // 想退回旧行为：config.api.earlyStopAfterDeliver = false。
      {
        const TERMINAL_DELIVER_TOOLS = ['send_message', 'send_sticker', 'send_image', 'send_poke'];
        // 可能"还有下文"的工具：搜索/取图/看图之后，模型往往会**下一轮**才把图发出来
        //（本工程的规矩就是"图必须独立气泡"，见 #查询 规则）。这类轮次绝不提前收尾，
        // 否则 #查询 的配图、识别图的后续全被掐掉。
        const FOLLOWUP_TOOLS = ['web_search', 'web_fetch', 'hd2_wiki', 'identify_image', 'search_images',
          'get_message_images', 'get_sticker_image', 'read_forward', 'get_recent_messages'];
        const needFollowup = toolCalls.some((c) => FOLLOWUP_TOOLS.includes(c?.function?.name ?? ''))
          || (triggerEntries || []).some((m) => String(m?.text || '').includes('#查询'));
        const earlyStop = replyPolicy.autoFinish === true || cfg.api?.earlyStopAfterDeliver !== false;
        const worstFail = Math.max(0, ...[...failSeen.values()]);
        const sentNow = session.sent.length;
        const newSent = session.sent.slice(sentPrevCount);
        const deliveredOnly = toolCalls.length > 0
          && toolCalls.every((c) => TERMINAL_DELIVER_TOOLS.includes(c?.function?.name ?? ''));
        const anyErr = toolResults.some((r) => r.isError);
        if (deliveredOnly && newSent.length > 0 && !anyErr) emptyStreak = 0;
        else if (deliveredOnly && !newSent.length) emptyStreak += 1;
        else emptyStreak = 0;

        // ── REGEN-ON-REJECT（2026-10-18，Nono："说的话有问题判负了但一句话不回也太奇怪了，
        //    让她们如果说话被判话有问题就重新生成一次"）───────────────────────
        // 病灶：出站闸（复读/贬词/旁白/虚空动作/名字前缀…）把整批气泡全丢时，
        // send_message 返回 isError，模型要么换个说法（好），要么**这轮直接静默**（坏）。
        // 实测 21:42 小柚那轮就是"被判负 → 一句话不回"，用户视角 = 她突然不理人。
        // 治法：检测"这一轮调用过 send_message 但一条都没发出去"→ 注入一次明确指令，
        // 让它**重写一句全新的**（不是原样重试，原样重试会被同一道闸再拦一次）；
        // 只给一次机会（regenTried），第二次还发不出去就正常收尾，不无限循环。
        if (!regenTried && deliveredOnly && !newSent.length && anyErr) {
          regenTried = true;
          const why = toolResults.filter((r) => r.isError).map((r) => String(r.content || '')).join(' ').slice(0, 120);
          console.log(`[regen] ${chatKey}：这批被出站闸全拦（${why.slice(0, 60)}）→ 让她重写一次`);
          try {
            messages.push({
              role: 'user',
              content: `[系统] 你刚才那条**没发出去**（被出站检查拦下了：${why}）。`
                + '这不是"这轮不说了"——他在等你回话。现在**重新写一句全新的话**（不要原样重发被拦的那句，换个说法、换个切入点），'
                + '然后立刻调用 send_message。只说这一句，别解释。'
            });
          } catch { /* ignore */ }
          markActivity('重新组织语言…');
          sentPrevCount = session.sent.length;
          continue;   // 不 break：给模型一次重写机会
        }

        if (worstFail >= 2) {
          circuitBreak = '同一条调用连续失败两次';
          try { messages.push({ role: 'user', content: '[系统] 你刚才那条工具调用**连续失败**了，别再用一模一样的参数重试。要么换个做法，要么直接停下。' }); } catch { /* ignore */ }
          markActivity('');
          break;
        }
        if (emptyStreak >= 2) {
          circuitBreak = '连续两轮空投递';
          markActivity('');
          break;
        }
        if (deliveredOnly && newSent.length > 0 && !anyErr && earlyStop && !needFollowup) {
          circuitBreak = '本轮只投递且已送达';
          markActivity('');
          if (!replyPolicy.autoFinish) console.log(`[early-stop] ${chatKey} 第 ${round + 1} 轮投递完成即收尾（省掉一次收尾调用）`);
          break;
        }
        // ── SELF-REPLY-LOOP（2026-09-16 00:45 实锤，群 1073975400）────────────
        // 桐子一轮连发 6 批 10 条，每批都在**接自己上一批的话**：
        //   「谁拽挡箭牌了」→「我哪敢拽挡箭牌啊」→「行行行 是我先开的口」→ …
        // autoFinish 只在本地 4B（localReplyTrial.enabled）生效；云模型靠它拦不住。
        // 根因：闸③放行了第一批之后循环继续，而模型**看不到自己刚发了什么**
        //（工具结果只有"已发送"），就把自己的话当成别人在跟它吵。
        // 闸④（本闸）：本轮已经发过 ≥1 批、这轮又只做投递 → 注入"发言已完整"
        // 的系统提示；累计 3 个投递批还没停 → 硬熔断。多批本就该在**一次**
        // send_message 里用数组完成 —— 连续多批只有极少数是正当场景（补发图）。
        if (deliveredOnly && session.sent.length > 0 && !anyErr) {
          deliverBatches += 1;
          if (deliverBatches >= 3) {
            circuitBreak = `连发 ${deliverBatches} 批（疑似在接自己的话）`;
            try {
              messages.push({ role: 'user', content: '[系统] 你这一轮已经连发了好几批，而且看起来是在**回应你自己刚才发的话** —— 群里没有任何人跟你说过那些。立即停止，本轮发言已完整。' });
            } catch { /* ignore */ }
            markActivity('');
            break;
          }
          if (deliverBatches === 2) {
            try {
              messages.push({ role: 'user', content: '[系统] 提醒：你本轮已经发过一批了。如果还想补充，把内容并进**下一次调用**一次发完；不要再针对自己刚发的话做回应或反驳。' });
            } catch { /* ignore */ }
          }
        }
      }
      sentPrevCount = session.sent.length;
      // 给 UI 的简化消息流（跳过纯 tool 结果的重复展示）
    }

    // ── 02-reply-safety：正文成稿抢救 ─────────────────────────────────
    // 实测约 22% 的运行整轮不调工具，把"想说的话"写进正文；正文按设计不会发到 QQ，
    // 于是群里什么都收不到（用户视角＝"机器人不理我了"）。这里在收尾前判一次。
    if (!session.sent.length && !this.aborted && !session.gateYield) {
      try {
        await this.#salvageTextOnly({ session, chatKey, trigger: (triggerEntries || []).map((m) => String(m?.text ?? '')).filter(Boolean).join(' | ').slice(0, 400), ctx, cfg });
      } catch (error) {
        console.error('[orchestrator] 正文抢救失败（不影响主流程）:', error?.message ?? error);
      }
    }

    // 收尾：发过话 = done；没发 = noreply（这是正常选项）
    // finish 工具已去掉（白花一次调用），收尾理由改从模型自己最后写的文本里截取，诊断信息不丢。
    if (!session.finishReason) {
      const texts = [];
      for (let i = messages.length - 1; i >= 0 && texts.length < 2; i -= 1) {
        const m = messages[i];
        if (m?.role !== 'assistant') continue;
        const c = typeof m.content === 'string' ? m.content.trim() : '';
        if (c && !/^\s*\{/.test(c)) texts.push(c);
      }
      session.finishReason = texts.join(' ').replace(/\s+/g, ' ').slice(0, 200) || '(没说理由就停下了)';
    }
    session.circuitBreak = circuitBreak;   // 4B-CIRCUIT：为空 = 正常跑完
    // FAM-CLAIM-RELEASE：交还抢答锁的地方**不在这里**。
    //   __releaseFamClaim 是 #wakeInner 的局部 const，本函数（#runAgent）取不到 ——
    //   原先在这里调了一句，每轮跑完都抛 ReferenceError（2026-10-20 20:05 修正）。
    //   现在统一由 #wakeInner 的 finally 交还，覆盖全部出口。
    const status = session.error ? 'error' : (session.sent.length > 0 ? 'done' : 'noreply');
    this.sessions.finish(session.id, status);
    this.emit('session-end', {
      sessionId: session.id,
      chatKey,
      status,
      sent: session.sent.length,
      finishReason: session.finishReason,
      usage: session.usage
    });
  }

  /**
   * 02-reply-safety: 整轮没调工具、正文里写了话 → 判一次"这是成品还是内心话"。
   * 保守优先：拿不准就不发（把内心话发进群，比这轮不说话严重得多）。
   */
  async #salvageTextOnly({ session, chatKey, trigger = '', ctx, cfg }) {
    if (cfg.api?.textOnlyJudge === false) return;
    // ── API-SWITCH:judge ────────────────────────────────────────────────
    // 裁判也是模型调用。本会话切到本机 4B 时，裁判必须跟着走 —— 不然
    // "省token"之后每次 noreply 抢救都会偷偷调一次付费 API。
    // 本地端点会被 salvage.js 自动跳过（本地小模型当裁判不可靠），所以这里
    // 传本机地址 = 0 次付费调用，正好是省token想要的结果。
    const apiSwitchOvJudge = resolveChatApiOverride(chatKey);
    const judgeOv = (apiSwitchOvJudge && apiSwitchOvJudge.model) ? {
      ...(apiSwitchOvJudge.baseUrl !== undefined ? { baseUrl: apiSwitchOvJudge.baseUrl } : {}),
      ...(apiSwitchOvJudge.apiKey !== undefined ? { apiKey: apiSwitchOvJudge.apiKey } : {}),
      model: apiSwitchOvJudge.model
    } : null;
    const drafts = Array.isArray(session.replyDrafts) ? session.replyDrafts.filter(Boolean) : [];
    if (!drafts.length) return;

    // 优先「选行」裁判：只挑待选文本里的原句，不让裁判自己写回复。
    let judged = { say: false, messages: [] };
    try {
      judged = await judgeUnsentLines({ text: drafts.join('\n'), trigger, alreadySent: session.sent, apiSwitchOverrides: judgeOv });
    } catch { /* 失败就退回下一个 */ }
    if (!judged.say || !judged.messages?.length) {
      // DETERMINISTIC-SALVAGE（2026-10-11，两阶段模型裁判失灵的备胎）：
      // 本地端点 + 选行裁判没选出话 → 不再交给「本地跳过」的死墙，
      // 草稿行直接走下游确定性护栏（原句护栏/计划腔正则/废话闸/LEAK-GUARD/发送闸八轮）。
      // 两阶段模型正文是干净口吻成品，全静默的代价比误发高；云端裁判不受影响。
      // cfg.api.salvageDeterministic=false 可关。
      let detOk = false;
      if (cfg.api?.salvageDeterministic !== false && drafts.length) {
        try {
          detOk = isLocalEndpoint({ ...(apiWith() || {}), ...(judgeOv || {}) }.baseUrl);
        } catch { detOk = false; }
      }
      if (detOk) {
        const lines = draftReplyLines(drafts.join('\n'));
        judged = { say: lines.length > 0, messages: lines, deterministic: true };
      } else {
        try {
          judged = await judgeTextOnly({ text: drafts[drafts.length - 1], trigger, overrides: judgeOv });
        } catch { /* 保守：不发 */ }
      }
    }
    if (!judged.say || !judged.messages?.length) {
      session.salvage = { say: false, error: judged.error || '', drafts: drafts.length };
      return;
    }

    // 护栏：裁判选出来的必须是草稿里真实出现过的原句，且没发过。
    const picked = selectGroundedReplies(judged.messages, drafts, session.sent);
    if (!picked.length) {
      session.salvage = { say: false, error: '未通过原文护栏', drafts: drafts.length };
      return;
    }
    const maxBubbles = Math.max(1, Number(cfg.send?.reply?.maxBubbles) || 2);
    // SELF-TALK-GUARD: 抢救出来的同样要过废话闸（没人指名时「诶？」不该发出去）
    let __rescue = picked;
    try {
      const __ids = this.#selfTalkIds();
      const __entries = Array.isArray(session.trigger) ? session.trigger : [];
      const __addressed = isAddressedTo(__entries, __ids)
        || conversationIsWithMe(this.store.recent(chatKey, { limit: 12 }) || [], __ids);
      __rescue = filterFillerBatch(picked, { addressed: __addressed });
      // LEAK-GUARD: 抢救出来的也要过防泄漏（原来只在 selectGroundedReplies 里
      // 手写了半份正则，漏了【记忆】【对群友的印象】这些段标题）
      {
        const __lg = sanitizeBatch(__rescue);
        __rescue = __lg.kept;
        if (__lg.leaks.length) console.log(`[salvage] LEAK-GUARD 拦下 ${__lg.leaks.map((x) => x.name).join('、')}`);
      }
      if (!__rescue.length) {
        session.salvage = { say: false, error: '自言自语闸：全是语气词且没人点名', drafts: drafts.length };
        return;
      }
    } catch { __rescue = picked; }
    const bubbles = fitReplyBubbles(__rescue, maxBubbles);
    // 传 session 进去：sender 的 ADDRESSED-PAD 要靠 options.session.trigger 判断
    // "这轮她是不是被点名的"（群聊里没叫到她时，全灭沉默是对的，不该垫）。
    const result = await ctx.sender.sendTextBatch(chatKey, bubbles, { session });
    session.sent.push(...result.sent.map((s) => ({ type: 'text', text: s.text, at: s.at })));
    // SALVAGE-ACCOUNTING（2026-10-29）：原来无论发出去几条都记 say:true。
    // 实测 69 轮（占全部含草稿轮次的 9.9%）账面上"说了"，QQ 里一个字没有 ——
    // 后面排查全靠猜。现在把"闸门丢掉的"如实记下来，并把原因带出去。
    if (result.sent.length > 0) {
      session.salvage = { say: true, sent: result.sent.length, drafts: drafts.length, ...(judged.deterministic ? { mode: 'deterministic-local' } : {}) };
      session.finishReason = '正文抢救（模型没调工具，裁判判定为成品消息）';
    } else {
      const why = result.addresseeDrop ? 'ADDRESS-GUARD：他这句是冲姊妹去的，让一让'
        : result.hushed ? 'GROUP-HUSH：60s 内本群已发满 3 批'
        : '发送闸全灭';
      console.log(`[salvage] 判定为成品但发不出去（${why}）：${bubbles.map((b) => String(b).slice(0, 24)).join(' / ')}`);
      session.salvage = { say: false, sent: 0, dropped: why, drafts: drafts.length, wouldSay: bubbles };
      session.finishReason = `正文抢救未发出（${why}）`;
    }
    ctx.emit?.('session-update', session.id);
  }

  /**
   * 取群名（公开版）。复用 #chatName 的缓存，供 HTTP 接口给 UI 显示用。
   * 与私有版的区别：这个不会因异常抛错，拿不到就返回空串（UI 自行退回显示群号）。
   */
  async getChatName(groupId) {
    try {
      return (await this.#chatName(groupId)) || '';
    } catch {
      return '';
    }
  }

  async #chatName(groupId) {
    // 平台群：key 里的群号是 web_<群>，真实群名由平台随消息发进来。
    // 别拿 web_xxx 去问 OneBot 要群名 —— 它只认 QQ 群号。
    const raw = String(groupId || '');
    if (raw.startsWith('web_')) {
      const id = raw.slice(4);
      if (this.chatNameCache.has(id)) return this.chatNameCache.get(id);
      try {
        const ctx = this.webChatContextFor?.(`group:${raw}`) || null;
        if (ctx?.groupName) { this.chatNameCache.set(id, String(ctx.groupName)); return String(ctx.groupName); }
      } catch { /* 拿不到就用空 */ }
      return '';
    }
    if (this.chatNameCache.has(groupId)) return this.chatNameCache.get(groupId);
    try {
      const info = await this.onebot.getGroupInfo(groupId);
      if (info?.group_name) {
        this.chatNameCache.set(groupId, String(info.group_name));
        return String(info.group_name);
      }
    } catch { /* 拿不到就用群号 */ }
    return '';
  }

  /**
   * 除当前会话外、最近活跃的群号清单（CROSS-CHAT-MEMORY 群名预热用）。
   * 从 store 的会话清单里按"最近一条消息时间"取窗口内活跃的群，最多 8 个。
   * 全部同步 + try/catch：拿不到就返回空数组。
   */
  #activeGroupIds(excludeChatKey = '', windowMs = 2 * 60 * 60 * 1000) {
    try {
      const now = Date.now();
      return (this.listChatKeys ? this.listChatKeys() : this.store.listChats())
        .filter((k) => k.startsWith('group:') && k !== String(excludeChatKey))
        .map((k) => {
          const meta = this.store.getChatMeta(k);
          // 平台群按频道分会话，群 id 是 web_<群>（去掉 :_<频道> 尾巴）。
          const id = k.split(':')[1] || '';
          return { id: id.startsWith('web_') ? id.split(':_')[0] : id, lastTs: Number(meta?.lastTs) || 0 };
        })
        .filter((x) => x.id && x.lastTs && now - x.lastTs < windowMs)
        .sort((a, b) => b.lastTs - a.lastTs)
        .slice(0, 8)
        .map((x) => x.id);
    } catch { return []; }
  }

  // ── 主动开话题 ─────────────────────────────────────────────────────────

  startProactiveLoop() {
    this.stopProactiveLoop();
    const tick = async () => {
      const cfg = getConfig();
      const next = randInt(
        Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000),
        Math.max(120000, Number(cfg.proactive?.checkIntervalMaxMs) || 5400000)
      );
      this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, next);
      if (this.aborted || this.paused || cfg.proactive?.enabled !== true) return;
      if (this.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2)) return;
      // FAM-QUIET-HOURS（2026-10-15，Nono："检查家庭群聊天记录查毛病"——凌晨自言自语实锤：
      // 小柚 02:33~07:08 对着睡着的哥哥每 30-60 分钟一条，共 7 条）。病根：proactiveChat
      // 插件有 0-9 禁言，但 orchestrator 自己的主动循环（FAM-LIVELY 自发开口/概率轮）
      // **从来没有安静时段判定**。补上：安静时段整拍直接返回——早安轮也压到 quietEnd
      // 之后（凌晨 6 点的"哥哥还在睡嘛"正是投诉源，早安挪到 9 点后不再是打扰）。
      try {
        const __h = new Date().getHours();
        const __qs = Number(cfg.proactive?.quietStart ?? 0);
        const __qe = Number(cfg.proactive?.quietEnd ?? 9);
        const __inQuiet = __qs <= __qe ? (__h >= __qs && __h < __qe) : (__h >= __qs || __h < __qe);
        if (__inQuiet) return;
      } catch { /* 安静时段判不了就不拦，走原逻辑 */ }
      // MORNING-GREET（2026-09-29，Nono："睡醒会在家庭群报早安然后顺着话题聊"）：
      // 自我状态里记了"今天自然醒"（self-state.readSelfState 落 morningWake）→
      // 这拍直接给她在家庭群排一次早安主动轮（绕过概率骰——报早安不是随机事件，
      // 是睡醒就该做的事）。greeted 落盘后一天只发一次；失败下次再试。
      try {
        const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'self-state.json'), 'utf8').replace(/^\uFEFF/, ''));
        const mwState = j?.morningWake || {};
        const hour = new Date().getHours();
        if (mwState.dayKey === socialDayKey() && mwState.greeted !== true
          && hour >= 5 && hour < 11 && !this.runningChats.size) {
          const fam = this.#proactiveCandidates({ allow: { groups: [] }, allowAllWhenEmpty: false })
            .filter((k) => isFamilyGroup(k));
          if (fam.length) {
            markWoken();
            try {
              const sj = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'self-state.json'), 'utf8').replace(/^\uFEFF/, ''));
              if (sj.morningWake) sj.morningWake.greeted = true;
              fs.writeFileSync(path.join(DATA_DIR, 'self-state.json.tmp'), JSON.stringify(sj, null, 2), 'utf8');
              fs.renameSync(path.join(DATA_DIR, 'self-state.json.tmp'), path.join(DATA_DIR, 'self-state.json'));
            } catch { /* 记账失败顶多明天再报一次 */ }
            console.log(`[morning-greet] ${fam[0]}：睡醒报早安主动轮（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）`);
            this.wake(fam[0], { proactive: true, wakeReason: 'morning-greet' }).catch(() => {});
            return;
          }
        }
      } catch { /* 早安判定失败按普通主动轮 */ }
      // ── FAM-LIVELY（2026-09-30，Nono："家庭群太清冷了…也不会主动聊天"）──────
      // 家里安静（近 20 分钟没人说话 / 只有哥哥在说）时，把自发的概率抬到
      // familyGroupBoost.idleTalkChance（默认 55%），且**优先挑家庭群**——
      // 客厅冷场时她们该自己开口（说手上在做的事/想起了什么），而不是等群里刷屏。
      // 只影响家庭群：普通群照旧走 cfg.proactive.probability。
      let famQuiet = false;
      try {
        const famKeys = this.#proactiveCandidates(cfg).filter((k) => isFamilyGroup(k));
        if (famKeys.length) {
          const { familyQuiet, FAMILY_BOOST_DEFAULTS } = await import('./family-group.js?v=' + Math.floor(Date.now() / 60000));
          const boostCfg = { ...FAMILY_BOOST_DEFAULTS, ...(cfg.familyGroupBoost || {}) };
          if (boostCfg.enabled !== false && familyQuiet(famKeys[0], this.store, Date.now(), cfg)) {
            famQuiet = true;
            if (sceneCooldownActive(famKeys[0], Date.now(), cfg)) return;   // SCENE-COOLDOWN（10-04 午后）：刚被叫停的会话不出手
            if (Math.random() > Math.max(0, Math.min(1, Number(boostCfg.idleTalkChance) || 0.55))) return;
            if (!this.runningChats.size) {
              console.log(`[fam-lively] ${famKeys[0]}：家里安静 → 自发开口轮`);
              this.wake(famKeys[0], { proactive: true, wakeReason: 'fam-lively' }).catch(() => {});
              return;
            }
          }
        }
      } catch { /* 家群活跃度提升失败 = 按普通主动轮 */ }
      if (!famQuiet && Math.random() > (Number(cfg.proactive?.probability) || 0.25)) return;
      // 挑一个"安静且允许"的群
      // SCENE-COOLDOWN（10-04 午后"全修了"④）：刚被叫停的会话先跳过，不自发打扰
      const candidates = this.#proactiveCandidates(cfg)
        .filter((k) => { try { return !sceneCooldownActive(k, Date.now(), cfg); } catch { return true; } });
      if (!candidates.length) return;
      const chatKey = candidates[Math.floor(Math.random() * candidates.length)];
      this.wake(chatKey, { proactive: true }).catch((error) => console.error('[orchestrator] proactive 出错:', error));
    };
    this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, 15000);
  }

  /**
   * FAM-PROACTIVE-KICK（2026-09-26，Nono："让她们适配家庭群有更多话题"）：
   * 主动开口的【本次唤醒】文本，按会话类型分两版——
   * 家庭群版给**具体话题素材**（手上在做的事/家的连续性/姊妹动态/天气），
   * 让主动开口有东西可说；普通群维持原版（PROACTIVE-MUST-SAY +
   * PROACTIVE-FRESH 的全部约束保留）。
   */
  #proactiveKickText(chatKey) {
    // ── LIFE-THREAD：她今天**真想说的那件事** ────────────────────────────────
    // 门卫已经替她筛过一遍（没由头就不会走到这儿），这里把由头原话交给她，
    // 让她"顺着自己刚做完的事说一句"，而不是从人设和记忆里硬凑话题。
    // 拿不到由头（force 命令 / 门卫关闭 / 读盘失败）就退回旧文案。
    const urge = this.#lifeUrgeFor(chatKey);
    // ⚠️ 由头正文只写一次：它已经在【你主动开口】的「这次开口的由头」里给过了
    //    （prompt.js → proactiveOpenBlock）。这里再抄一遍会让提示词里出现两份
    //    「绣手帕今天做完了」，模型容易当成两件事分别汇报。所以 kick 只负责
    //    "把它说出口、留个话头"这件事，不再复述内容。
    const base = urge
      ? '【本次唤醒】（主动机会）你手上正有件想跟他说的事——就是上面【你主动开口】里写的**那件事**，不用另找话题。调用 send_message 把它说出口：像随口提一句（"哎我今天……"），不要像汇报进度，也不要一句话讲完就没了——留一句能让他接的话。**禁止把想说的话写进正文**（群里看不到正文，只写正文等于没说）。'
      : '【本次唤醒】（主动机会）你要做的是：调用 send_message 抛一句自然的话（像随口说的，不要像播报）。**禁止把想说的话写进正文**（群里看不到正文，只写正文等于没说）。';
    const fresh = '\n⚠️ 开口必须用**当下新鲜的话头**（现在的时间、眼前的事、问候近况）。【其它会话近况】里标着"较早前"的内容是过去的事——超过半小时就别主动翻出来当新鲜事说；人家没先提，你就当它没发生过。';
    let fam = false;
    let morning = false;
    try { fam = isFamilyGroup(chatKey); } catch { /* 按普通群 */ }
    if (fam) {
      // MORNING-GREET（2026-09-29）：醒后 40 分钟内的家庭群主动轮 = 早安轮——
      // kick 明确要求先报早安，再顺着家里的早间话题往下聊（昨晚的事/今天的打算/早饭）。
      try {
        const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'self-state.json'), 'utf8').replace(/^\uFEFF/, ''));
        const mw = j?.morningWake || {};
        if (mw.dayKey === socialDayKey() && mw.at && Date.now() - mw.at < 40 * 60000) morning = true;
      } catch { /* 读不到就当普通主动轮 */ }
    }
    if (!fam) {
      // KICK-SUBSTANCE（2026-10-15，Nono："检查刚刚椿花找我的私聊，也有问题"——实锤：
      // 椿花主动开场"哥…你在忙什么？"，他答了，她只会"嗯…那就好""哥…怎么了？"——
      // 为了开而开、开口没有内容。私聊主动轮允许"这轮不开"：必须有具体的货才开口。
      //
      // LIFE-THREAD（2026-10-19 晚，Nono："她们想单独找我聊什么的时候再单独聊，
      // 而不是被插件控制住"）：旧文案写着"不是可选项""不要用'没特别想说的'推掉"，
      // 等于把"她不想说"判成错误 → 她只能硬凑一句 → 于是 3 天 17 次全在报物件。
      // 现在反过来：**沉默是允许的**，因为门外那件事本来就不该每天都有。
      if (urge) {
        return `${base}
这件事就是你今天的由头——你已经开口了，就顺着往下说，别一句话把话头堵死。
**禁止**为了"接上"而说"嗯…那就好""哥…怎么了？"这类空话；他答了，你要么接自己的事，要么问他一件你真好奇的。${fresh}`;
      }
      return `${base}但这一轮**没有由头**：门卫本该拦下你，走到这儿是他在叫你说话。
那就说一件**当下真实**的东西——一个问题（真想问的）、一件刚刚看到/正在做的事、一个突然冒出来的念头。
想不出来就**这轮不开**：什么都不调、直接停下，这不算失误——空应答（"在吗""你在干嘛""嗯那就好"）比不开口更伤感情。开了口就要有下一句可以接（他答了你得有的说）。${fresh}`;
    }
    if (morning) {
      return `${base}
这是**家庭群**，你**刚睡醒**——这一轮主动开口就是来报早安的：先自然地说声早安（刚醒的状态照演——伸懒腰、声音带鼻音都行），然后**顺着往下聊一句**：昨晚睡得怎么样/做了什么梦（【睡醒缓存】里有素材）、今天打算干什么、早饭想吃什么、或者接昨晚/早上家里聊着的话题。主要说给哥哥和姐姐们听（send_message 带 atUserId @ 哥哥）。像刚醒的人揉着眼睛在群里冒泡，不是播报。
一条到两条就够，说完就正常挂着等回。${fresh}`;
    }
    // 家庭群版：这里没有外人——开口就是家人分享日常，给素材方向不指定台词
    return `${base}
这是**家庭群**——家里就你和姐姐们、哥哥。主动开口 = 像家人一样随口说点什么，**主要找哥哥说话**（send_message 带 atUserId @ 他——家里说话不用害羞；除非是色色/很私密的话题才留到私聊，那些别在群里提）。从这些里面挑一个**当下真实**的：
· **今天在网上刷到/查到的**（【你最近记的笔记】里就是你真看过的那个视频/那篇文章——挑一个具体点说：弹幕里哪句好笑、视频里哪个画面、查到的说法跟你原来想的不一样在哪。这是你自己的生活，别当资料念）
· 手上正在做的事（模型拼到哪步、在整理什么——【此刻状态】里有。**不提做饭/汤/围裙/点心**，那些不在你们的日子里）
· 姐姐们之前聊的什么，自然接一句自己的（别复读，加自己的料）
· 窗外/天气/今天身体的感觉
· 直接找哥哥或姐姐说话（撒个娇、问个事、递个东西）
一条就够，像真的顺嘴说的。${fresh}`;
  }

  /**
   * 读她此刻的"开口由头"（LIFE-THREAD 门卫）。
   *
   * ⚠️ 只读不记账：readUrge 是幂等的，同一个由头反复问结果一样；
   *    真正"说出口了"由 proactive-chat 在唤醒成功后调 markUrgeUsed 记账。
   *    这样这条链路（门卫 → kick 文案 → 记账）三段各管一件事，互不耦合。
   */
  #lifeUrgeFor(chatKey) {
    try {
      const name = String(getConfig()?.persona?.botName || '').trim();
      if (!name) return null;
      const u = readLifeUrge(name);
      return u && u.hint ? u : null;
    } catch {
      return null;   // 读盘失败就当没由头，退回旧文案，不影响开口
    }
  }

  #proactiveCandidates(cfg) {
    const idleMs = Math.max(300000, Number(cfg.proactive?.idleThresholdMs) || 1800000);
    const allowGroups = (cfg.allow?.groups ?? []).map(String);
    const out = [];
    for (const chatKey of this.store.listChats()) {
      const [kind, id] = chatKey.split(':');
      if (kind !== 'group') continue;
      // 平台群按频道分会话，key 是 group:web_<群>:_<频道>。主动开口的候选只按
      // "群"算一次（频道是同一个群的不同区），白名单拿群 id 去比。
      const groupId = id.startsWith('web_') ? id.split(':_')[0] : id;
      if (allowGroups.length > 0 ? !allowGroups.includes(groupId) : !cfg.allowAllWhenEmpty) continue;
      const meta = this.store.getChatMeta(chatKey);
      if (meta.unread > 0) continue;
      if (Date.now() - meta.lastTs < idleMs) continue;
      if (this.runningChats.has(chatKey)) continue;
      out.push(chatKey);
    }
    // FAM-PROACTIVE（2026-09-26，Nono："家庭群作为以后的主要监测群聊，里面的数据是最重要的"）：
    // 家庭群优先——候选里既有家庭群又有普通群时，从家庭群里挑（家庭群的数据
    // 是生活系统/世界地图/姊妹互动的主产地，主动开口的额度优先留给它）。
    try {
      const fam = out.filter((k) => isFamilyGroup(k));
      if (fam.length) return fam;
    } catch { /* 判定失败按原样 */ }
    // 同一平台群有多个频道都有空闲候选时，只留最新说话的那个频道 ——
    // 不然一个群会在几个区同时开口，看起来像自言自语。
    const seenGroups = new Map();
    for (const key of out) {
      const [kind, id] = key.split(':');
      if (kind !== 'group' || !id.startsWith('web_')) continue;
      const gid = id.split(':_')[0];
      const lastTs = Number(this.store.getChatMeta(key)?.lastTs) || 0;
      const prev = seenGroups.get(gid);
      if (!prev || lastTs > prev.lastTs) seenGroups.set(gid, { key, lastTs });
    }
    return out.filter((key) => {
      const [kind, id] = key.split(':');
      if (kind !== 'group' || !id.startsWith('web_')) return true;
      return seenGroups.get(id.split(':_')[0])?.key === key;
    });
  }

  // ── 群友印象自动整理 ──
  // 触发条件（二者同时满足）：印象条数超过阈值，且距上次整理超过冷却时间。
  //
  // 阈值原为硬编码 8，实测用户群里 5 位成员各 1 条印象（合计 5），5 > 8 恒 false
  // → 自动整理永远不触发。改为可配置（config.memory.consolidateMinImpressions），
  // 且默认值下调，避免在"人不多、印象还没攒起来"的群里彻底失灵。
  static MEMORY_THRESHOLDS = { memberImpression: 4 };
  static MEMBER_MIN_MESSAGES = 3;         // 整理条件：该群友在聊天记录里至少出现 3 条
  static MEMBER_MIN_IMPRESSIONS = 1;      // 整理条件：至少有 1 条印象（旧数据也可整理）
  // "发现新人"：批量整理时，聊天记录里发言够多但完全没有印象的人，也纳入整理（新建印象）。
  // 否则记忆为空的群点整理会得到"没有可整理的群友"，功能对新群完全无效。
  static DISCOVER_MIN_MESSAGES = 20;      // 至少发过这么多条才值得分析
  static DISCOVER_MAX_MEMBERS = 3;        // 单次最多发现几个人（控制成本）

  #maybeConsolidateMemory(chatKey) {
    try {
      const cfg = getConfig();
      if (cfg.memory?.consolidateEnabled === false) return;
      if (this.paused || this.aborted) return;
      if (!cfg.api?.model || !cfg.api?.baseUrl) return;   // 没选模型就不整理
      if (this.consolidating.has(chatKey)) return;
      const st = this.memory.consolidationState(chatKey);
      // 阈值可配置：config.memory.consolidateMinImpressions（默认取类常量）
      // 注意：这里原先误写成裸标识符 T，运行时会抛 ReferenceError 导致自动整理彻底失效。
      const minImpressions = Math.max(1,
        Number(cfg.memory?.consolidateMinImpressions) || Orchestrator.MEMORY_THRESHOLDS.memberImpression);
      // 触发条件二选一：
      //   A. 全群印象总数超过阈值
      //   B. 任一成员的印象条数超过上限
      // 只看总数会在"人少"的群里彻底失灵 —— 比如 3 位成员各 1 条，
      // 总数 3 永远够不到阈值，自动整理形同虚设。
      const maxPerMember = Math.max(2, Number(cfg.memory?.maxImpressionsPerMember) || 5);
      const anyMemberOverloaded = st.members.some((m) => m.count > maxPerMember);
      if (!(st.counts.memberImpression > minImpressions) && !anyMemberOverloaded) return;
      const minInterval = Math.max(30 * 60 * 1000, Number(cfg.memory?.consolidateMinIntervalMs) || 6 * 60 * 60 * 1000);
      if (Date.now() - (st.lastConsolidatedAt || 0) < minInterval) return;
      this.consolidating.add(chatKey);
      this.consolidateMemoryForChat(chatKey)
        .catch((error) => console.error(`[memory] 整理 ${chatKey} 失败:`, error?.message ?? error))
        .finally(() => this.consolidating.delete(chatKey));
    } catch { /* 整理是锦上添花，绝不影响聊天主流程 */ }
  }

  /**
   * 整理群友印象 —— 唯一入口。
   * 手动按钮、自动整理、针对特定群友，三种用法都走这里，避免逻辑分叉走样。
   *
   * @param {string} chatKey  会话 key
   * @param {object} [opts]
   * @param {string[]} [opts.userIds]  只整理这些人（指定群友时用）；不传 = 按规则筛选全部
   * @param {boolean} [opts.force]     跳过冷却/门槛检查（手动触发时用）
   * @returns {Promise<{ok, note, changed, results, skipped, failed}>}
   *
   * 身份识别（"同一个人"的判定）：
   *   1) 优先用记忆里的 userId（QQ 号）匹配聊天记录 senderId；
   *   2) 匹配不到时，用备注名/记忆名反查 senderName，命中后把 QQ 号回写进记忆；
   *   3) 仍匹配不到但有名字 → 允许整理（历史遗留的"按名字存"条目不能永远排队）；
   *   4) 既无名也无号 → 跳过。
   */
  async consolidateMemoryForChat(chatKey, { userIds = null, force = false } = {}) {
    const cfg = getConfig();
    if (!cfg.api?.model || !cfg.api?.baseUrl) throw new Error('模型未配置，无法整理记忆');
    const notes = cfg.memberNotes || {};
    const only = Array.isArray(userIds) && userIds.length
      ? new Set(userIds.map((u) => String(u ?? '').trim()).filter(Boolean))
      : null;

    const stats = this.#scanChatActivity(chatKey);
    const existing = this.memory.members(chatKey);

    // 顺手刷新每个人的"现用名 + 曾用名"。群名片一改，旧名字就断了线，
    // 只有把用过的名字都留着，模型才能把换了名的人和记忆里的印象对上。
    // names 里最后一个才是最新用过的名字。
    try {
      this.memory.syncNames(chatKey, [...stats.uidToNames.entries()].map(([uid, names]) => ({
        userId: uid,
        names: [...names].reverse()
      })));
    } catch { /* 改名同步失败不影响整理 */ }

    // ── 选出要整理的人 ──
    const targets = [];
    const skipped = [];

    // 指定群友但记忆里还没有 → 也要能"新建"印象（这是本功能的关键价值：
    // 聊了 200 条却零印象的人，可以手动让他被分析一次）
    if (only) {
      for (const uid of only) {
        const found = existing.find((m) => String(m.userId || '') === uid);
        if (found) {
          const resolved = this.#resolveIdentity(chatKey, found, stats, notes);
          targets.push({ ...resolved, isNew: false });
          continue;
        }
        // 记忆里没有这个人：用聊天记录里的名字兜底，允许新建
        const name = stats.uidToName.get(uid) || notes[uid] || '';
        if (!name && !stats.memberMsgCount.get(uid)) {
          skipped.push({ userId: uid, name: '', reason: '聊天记录里没有此人发言' });
          continue;
        }
        targets.push({
          userId: uid,
          name: name || `QQ ${uid}`,
          impressions: [],
          isNew: true
        });
      }
    } else {
      // 先整理记忆里已有的人
      const knownUserIds = new Set();
      for (const mem of existing) {
        const resolved = this.#resolveIdentity(chatKey, mem, stats, notes);
        if (String(resolved.userId || '')) knownUserIds.add(String(resolved.userId));
        if (this.#shouldSkip(resolved, force)) {
          skipped.push({
            userId: resolved.userId,
            name: resolved.name,
            reason: this.#skipReason(resolved)
          });
          continue;
        }
        targets.push({ ...resolved, isNew: false });
      }

      // 再"发现"聊天记录里的活跃群友：他们发言很多却没有任何印象。
      // 没有这一步，记忆为空的群（如刚启用记忆的群）点整理只会得到
      // "没有可整理的群友"，功能形同虚设。
      const discoverMin = Math.max(1,
        Number(cfg.memory?.discoverMinMessages) || Orchestrator.DISCOVER_MIN_MESSAGES);
      const discoverMax = Math.max(1,
        Number(cfg.memory?.discoverMaxMembers) || Orchestrator.DISCOVER_MAX_MEMBERS);
      const discovered = [...stats.memberMsgCount.entries()]
        .filter(([uid, n]) => n >= discoverMin && !knownUserIds.has(uid))
        .sort((a, b) => b[1] - a[1])
        .slice(0, discoverMax);
      for (const [uid, n] of discovered) {
        targets.push({
          userId: uid,
          name: stats.uidToName.get(uid) || notes[uid] || `QQ ${uid}`,
          impressions: [],
          isNew: true,
          discoveredFrom: n
        });
      }
    }

    const skippedNote = skipped.length
      ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
      : '';

    if (!targets.length) {
      return {
        ok: true,
        note: `没有可整理的群友${skippedNote || (only ? '（未指定有效群友）' : '（该群还没有任何群友印象，且聊天记录里没有发言足够多的活跃成员）')}`,
        changed: 0,
        results: [],
        skipped,
        failed: []
      };
    }

    // ── 逐个整理 ──
    const results = [];
    const failed = [];
    let changed = 0;

    for (const mem of targets) {
      if (this.aborted) break;
      const before = mem.impressions.map((e) => e.content);
      try {
        const next = await this.#consolidateOneMember(chatKey, mem, { force, stats });
        if (!next) { failed.push({ userId: mem.userId, name: mem.name, reason: '模型返回无法解析' }); continue; }
        const after = next.impressions.map((e) => e.content);
        const isChanged = after.length !== before.length || after.some((c, i) => c !== before[i]);
        if (isChanged) changed += 1;
        results.push({
          userId: mem.userId,
          name: mem.name,
          before: before.length,
          after: after.length,
          changed: isChanged,
          isNew: !!mem.isNew
        });
      } catch (error) {
        failed.push({ userId: mem.userId, name: mem.name, reason: String(error?.message ?? error) });
      }
    }

    const discoveredCount = targets.filter((t) => t.isNew).length;
    const note = this.#buildConsolidateNote({
      total: targets.length, changed, failed, skipped, only, discoveredCount
    });
    this.#markConsolidated(chatKey, targets.map((t) => t.userId).filter(Boolean));
    return { ok: true, note, changed, results, skipped, failed };
  }

  /** 统计会话里各成员的出现次数与名字（用于身份识别与"新建印象"）。 */
  #scanChatActivity(chatKey) {
    const memberMsgCount = new Map();
    const nameMsgCount = new Map();
    // 名字 → Set(QQ)：一个名字**可能对应多个人**（群里同名/共号很常见），
    // 旧代码只存"第一个"用它的 QQ，导致按名字反查时把印象写到别人头上。
    const nameToUserIds = new Map();
    // QQ → [用过的名字...]（第一个 = 最早，最后一个 = 最新）
    const uidToNames = new Map();
    for (const m of this.store.recent(chatKey, { limit: 2000 })) {
      if (m.self || !m.senderId) continue;
      const uid = String(m.senderId);
      memberMsgCount.set(uid, (memberMsgCount.get(uid) || 0) + 1);
      const nm = normalizeDisplayName(m.senderName);
      // 跳过占位名（历史脏数据：拍一拍事件曾把 senderName 写成"（拍一拍事件）"）
      if (nm && !PLACEHOLDER_NAMES.has(nm)) {
        nameMsgCount.set(nm, (nameMsgCount.get(nm) || 0) + 1);
        if (!nameToUserIds.has(nm)) nameToUserIds.set(nm, new Set());
        nameToUserIds.get(nm).add(uid);
        if (!uidToNames.has(uid)) uidToNames.set(uid, []);
        const list = uidToNames.get(uid);
        if (!list.includes(nm)) list.push(nm);
      }
    }
    // 兼容旧字段：只在"这个名字唯一对应一个人"时才给映射，避免张冠李戴
    const nameToUserId = new Map();
    for (const [nm, ids] of nameToUserIds) if (ids.size === 1) nameToUserId.set(nm, [...ids][0]);
    const uidToName = new Map();
    for (const [uid, names] of uidToNames) if (names.length) uidToName.set(uid, names[names.length - 1]);
    return { memberMsgCount, nameMsgCount, nameToUserIds, uidToNames, nameToUserId, uidToName };
  }

  /** 名字能唯一确定一个人吗？能才返回 QQ 号，同名（≥2 人）一律不认。 */
  #uniqueUserIdByName(stats, name) {
    const nm = normalizeDisplayName(name);
    if (!nm) return '';
    const ids = stats.nameToUserIds?.get(nm);
    if (ids) return ids.size === 1 ? [...ids][0] : '';
    return stats.nameToUserId?.get(nm) || '';
  }

  /** 确定一个记忆条目的 QQ 号（必要时反查名字并回写记忆文件）。 */
  #resolveIdentity(chatKey, mem, stats, notes) {
    let userId = String(mem.userId || '').trim();
    let msgCount = userId ? (stats.memberMsgCount.get(userId) || 0) : 0;

    if (msgCount < Orchestrator.MEMBER_MIN_MESSAGES) {
      // 候选里带上**曾用名**：改过名的人只有这样才找得回来
      const candidates = [notes[userId], mem.name, ...(mem.aliases || []), userId].filter(Boolean);
      for (const name of candidates) {
        const nm = normalizeDisplayName(name);
        const byName = stats.nameMsgCount.get(nm) || 0;
        if (byName < Orchestrator.MEMBER_MIN_MESSAGES) continue;
        const matched = this.#uniqueUserIdByName(stats, nm);
        // 名字对应多个人 → 认不出是谁，跳过（宁可不动，也别把印象写到别人头上）
        if (!matched) continue;
        userId = matched;
        msgCount = byName;
        try {
          this.memory.replaceMember(chatKey, userId, mem.name, mem.impressions.map((e) => e.content));
        } catch { /* 回写失败不阻塞整理 */ }
        break;
      }
    }
    return { ...mem, userId, name: mem.name || stats.uidToName.get(userId) || '', msgCount };
  }

  /** 批量整理时是否跳过某人（指定群友 / 强制模式不跳过）。 */
  #shouldSkip(resolved, force) {
    if (force) return false;
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES && !String(resolved.name || '').trim()) return true;
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES && !resolved.impressions.length) return true;
    if (resolved.impressions.length < Orchestrator.MEMBER_MIN_IMPRESSIONS) return true;
    return false;
  }

  #skipReason(resolved) {
    if (resolved.impressions.length < Orchestrator.MEMBER_MIN_IMPRESSIONS) return '没有印象';
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES) return '聊天记录出现不足 3 条';
    return '无法确认身份';
  }

  /** 生成人话总结：区分"整理过但没变化"与"真的失败了"。 */
  #buildConsolidateNote({ total, changed, failed, skipped, only, discoveredCount = 0 }) {
    const skippedNote = skipped.length
      ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
      : '';
    const head = only ? '已整理指定群友' : '已整理';
    const discoverNote = discoveredCount > 0 ? `（其中 ${discoveredCount} 位是新建印象）` : '';
    const body = changed > 0
      ? `${head} ${total} 位${discoverNote}，其中 ${changed} 位印象有更新`
      : `${head} ${total} 位${discoverNote}，内容无需改动（印象已足够精简）`;
    const failNote = failed.length
      ? `；${failed.length} 位失败（已保留原印象）`
      : '';
    return body + failNote + skippedNote;
  }

  /** 记录整理时间，供冷却判断使用。 */
  #markConsolidated(chatKey, userIds) {
    const now = Date.now();
    try {
      this.memory.markConsolidated(chatKey, now, userIds);
    } catch (error) {
      console.warn('[memory] 记录整理时间失败:', error?.message ?? error);
    }
  }

  /**
   * 整理单个群友的印象。
   *
   * 两种模式：
   *   - 整理模式（已有印象）：合并重复、删过时，只减不增，绝不发明新事实
   *   - 新建模式（isNew，针对零印象的活跃群友）：读他最近的发言，提炼长期印象
   *
   * 新建模式是本功能的关键补充：实测有群友聊了 200+ 条却零印象，
   * 而模型日常几乎不主动调 memory_append —— 没有这个入口就永远补不上。
   */
  async #consolidateOneMember(chatKey, mem, { force = false, stats = null } = {}) {
    const existing = mem.impressions || [];
    const isNew = !!mem.isNew || (!existing.length && !!force);

    const { system, user } = isNew
      ? this.#buildNewImpressionPrompt(chatKey, mem, stats)
      : this.#buildConsolidatePrompt(mem);

    const res = await this.#memoryChat([
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]);

    const parsed = extractJsonObject(String(res?.message?.content ?? ''));
    if (!parsed) {
      console.warn(`[memory] ${isNew ? '新建' : '整理'} ${chatKey}/${mem.userId || mem.name} 结果无法解析为 JSON，本轮放弃`);
      if (process.env.QQ_AGENT_DEBUG_MEMORY) {
        console.warn('[memory][debug] 原始返回 =', JSON.stringify(String(res?.message?.content ?? '')).slice(0, 1500));
      }
      return null;
    }

    const raw = Array.isArray(parsed.impressions) ? parsed.impressions : [];
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;

    // 整理模式：条数变多 = 疑似幻觉，放弃（保留原印象）
    if (!isNew && raw.length > existing.length) {
      console.warn(`[memory] 整理 ${chatKey}/${mem.userId} 结果条数变多（${existing.length}→${raw.length}），疑似幻觉，放弃`);
      return null;
    }

    const clean = raw
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, maxKeep)
      .map((content) => content.slice(0, 120));

    return this.memory.replaceMember(chatKey, mem.userId, mem.name, clean);
  }

  /** 整理模式：合并/删减已有印象。 */
  #buildConsolidatePrompt(mem) {
    const fmtTs = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
    const lines = [`群友 QQ：${mem.userId}`, `当前名字：${mem.name}`];
    for (const e of mem.impressions) lines.push(`- ${e.content} (${fmtTs(e.createdAt)})`);
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;
    return {
      system: '你是聊天机器人的记忆整理模块，负责整理对某一位群友的长期印象。你只做合并、改写与删除，绝不发明任何新事实。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
      user: [
        '下面是机器人对一位群友的全部印象，请整理：',
        '1. 把同义/重复的印象合并成一条，以最新的观感为准。',
        '2. 明显过时、矛盾、或一次性事件（不会再次影响相处）的印象删除。',
        `3. 最多保留 ${maxKeep} 条，每条不超过 120 字。`,
        '原则：所有信息只能来自原文，语义不变，宁少勿错；没有可保留的时输出空数组。',
        '',
        ...lines
      ].join('\n')
    };
  }

  /** 新建模式：从聊天记录里提炼对某人的长期印象。 */
  #buildNewImpressionPrompt(chatKey, mem, stats) {
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;
    const uid = String(mem.userId || '');
    const sample = (this.store.recent(chatKey, { limit: 2000 }) || [])
      .filter((m) => !m.self && String(m.senderId) === uid)
      .slice(-40)
      .map((m) => String(m.text || '').slice(0, 200))
      .filter(Boolean);

    return {
      system: '你是聊天机器人的记忆模块，负责从聊天记录里提炼对某一位群友的长期印象。只提炼"以后跟这个人打交道用得上"的稳定特征，严格依据给定的发言，不要编造。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
      user: [
        `下面是群友（QQ ${uid}${(mem.name && `，名字 ${mem.name}`) || ''}）最近的部分发言，请提炼对他的长期印象：`,
        '1. 只保留稳定特征：说话风格、爱玩的梗、常聊话题、雷点、身份关系。',
        '2. 不要记一次性事件、临时话题，也不要记录流水账。',
        `3. 最多 ${maxKeep} 条，每条不超过 120 字，用第一人称视角（"他/她…"）。`,
        '4. 宁少勿错：信息不足就少写，不要脑补。',
        '5. 若实在提炼不出任何稳定特征，输出空数组。',
        '',
        sample.length ? sample.join('\n') : '（没有抓到该群友的发言）'
      ].join('\n')
    };
  }

  /**
   * 记忆整理专用模型调用。
   * useChatModel=true 时跟随聊天模型（cfg.api.*）；
   * false 时使用 cfg.memory.provider/model 指向的目录模型（端点/密钥取自 providers）。
   */
  async #memoryChat(messages) {
    const cfg = getConfig();
    const mem = cfg.memory || {};
    if (mem.useChatModel !== false) {
      return chatCompletion({ messages, temperature: 0.2, overrides: { slotId: 3, maxTokens: 1024 } });
    }    const providers = currentProviders();
    const p = providers.find((x) => x.id === mem.provider);
    if (!p?.baseURL || !p?.apiKey || !mem.model) {
      throw new Error('记忆整理专用模型未配置：请在设置 → 记忆里选择提供商与模型');
    }
    return chatCompletion({
      messages,
      temperature: 0.2,
      overrides: { baseUrl: p.baseURL, apiKey: p.apiKey, model: mem.model, timeoutMs: 180000, maxTokens: 1024 }
    });
  }

  stopProactiveLoop() {
    clearTimeout(this.proactiveTimer);
    this.proactiveTimer = null;
    this.#sleepTickLoopStop();   // SLEEP-TICK：退出时一并收掉睡眠心跳链
  }

  // ── 控制接口 ───────────────────────────────────────────────────────────

  setPaused(paused, reason = 'manual') {
    this.paused = !!paused;
    this.pauseReason = this.paused ? reason : null;
    this.emit('status', { paused: this.paused, pauseReason: this.pauseReason });
  }

  async abortAll() {
    this.aborted = true;
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    this.pendingWake.clear();
    for (const sessionId of this.pendingSessions.values()) this.#finishWaiting(sessionId, 'aborted');
    this.pendingSessions.clear();
    this.stopProactiveLoop();
  }

  statusSummary() {
    const cfg = getConfig();
    return {
      paused: this.paused,
      pauseReason: this.pauseReason ?? null,
      running: [...this.runningChats],
      activeSessions: [...this.activeRuns.entries()].map(([chatKey, sessionId]) => ({ chatKey, sessionId })),
      consolidating: [...this.consolidating],
      onebotConnected: this.onebot.connected,
      model: cfg.api.model,
      maxConcurrentRuns: cfg.maxConcurrentRuns
    };
  }
}

function safeParse(text) {
  try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return { raw: String(text).slice(0, 500) }; }
}

// parseInlineToolCalls / parseInlineLooseCalls 见 ./inline-calls.js（上方 import 再导出）

/**
 * 聊天记录里可能出现的占位名（非真实昵称）。
 * 来源：历史版本的拍一拍事件把 senderName 硬编码成"（拍一拍事件）"。
 * 取名字时必须跳过，否则记忆里会出现"某人的名字叫（拍一拍事件）"。
 */
const PLACEHOLDER_NAMES = new Set([
  '（拍一拍事件）',
  '(拍一拍事件)',
  '未知',
  '某人'
]);

/**
 * 从模型输出里稳健提取 JSON 对象。
 *
 * 模型并不总会乖乖只吐 JSON，常见变体：
 *   1) ```json\n{...}\n```            —— Markdown 代码块
 *   2) "好的，这是整理结果：\n{...}"   —— 前后带解释文字
 *   3) '{"impressions":[...]}'        —— 用了单引号
 *   4) 结尾多了个逗号                  —— 尾随逗号
 * 原实现只会剥掉"整段被 ``` 包裹"这一种，其余全部解析失败 → 整理静默放弃。
 */
function extractJsonObject(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  // 1) 先尝试直接解析
  try { return JSON.parse(text); } catch { /* 继续尝试 */ }

  // 2) 剥掉 ``` 代码块（可能在中间任意位置）
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fence) candidates.push(fence[1].trim());

  // 3) 取第一个 { 到最后一个 } 之间的内容
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));

  for (const cand of candidates) {
    try { return JSON.parse(cand); } catch { /* 继续 */ }
    // 修正常见瑕疵后重试：尾随逗号、单引号
    try {
      const fixed = cand
        .replace(/,\s*([}\]])/g, '$1')          // 尾随逗号
        .replace(/'/g, '"');                     // 单引号 → 双引号
      const parsed = JSON.parse(fixed);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* 继续 */ }
    // 兜底：只抽 impressions 数组
    const arrMatch = cand.match(/"impressions"\s*:\s*\[([\s\S]*?)\]\s*[,}]?/);
    if (arrMatch) {
      try {
        const items = JSON.parse('[' + arrMatch[1].replace(/,\s*$/, '') + ']');
        return { impressions: items };
      } catch { /* 继续 */ }
    }
  }
  return null;
}
