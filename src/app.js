import { localPaths } from './platform-local-paths.js';
// 总装：OneBot 事件接入 → 存储 → 编排器；HTTP API + SSE 给 UI。
// Electron 主进程与 headless 服务器都从这里启动。
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getConfig, updateConfig, ROOT, DATA_DIR } from './config.js';
import { noteOwnerApproval } from './tools-computer.js';   // COMPUTER-TOOLS：哥哥授权窗
import { customSearch } from './web-search.js';
import { OneBotClient, segmentsToText, extractMediaFromSegments, expandForwardNodes } from './onebot.js';
import { ChatStore } from './store.js';
import { recordGroupOtherMsg } from './proactive-window.js';   // COLD-SHUTDOWN（2026-10-07）：群聊冷场封窗数据源
import { MemoryStore } from './memory.js';
import { StickerManager } from './sticker-manager.js';
import { SendQueue } from './sender.js';
import { SessionRegistry } from './sessions.js';
import { Orchestrator } from './orchestrator.js';
import { listModels, chatCompletion, resolveApiKey, estimateCost, cacheHitRate } from './llm.js';
import { resolveOfficialPrice, listOfficialPrices, isPeakHour, priceAt, resolveModelPrice, modelLabel, splitModelLabel, UNKNOWN_VENDOR } from './model-prices.js';
import { initPriceFeed, refreshPriceFeed, priceFeedStatus } from './price-feed.js';
import { startTelemetryLoop } from './telemetry.js';
import { importFromDsh, currentProviders, setProviderKey, testAllProviders, testOneProvider, testModelChat, fetchModelsFrom, upsertProvider, addModelsToProvider, removeModelFromProvider } from './providers.js';
import { scanModelsVision, visionResults, modelImageVerdict } from './vision-scan.js';
import { builtinVisionResults } from './model-vision-docs.js';
import { PluginHost } from './plugins/runtime.js';   // PLUGIN-LAYER:import
import { createEventBus, todayKey, cleanDisplayName } from './util.js';
import { createWebChatService } from './web-chat.js';
import { PlatformConnector } from './platform-connector.js';

// 全局 fetch（undici）默认连接建立超时只有 10 秒，openrouter.ai 这类海外端点
// 握手慢时会直接报 "Connect Timeout Error ... timeout: 10000ms"（注意这不是
// 请求超时——那是 llm.js 里 180 秒的 AbortSignal）。这里放宽到 30 秒。
// 动态导入 + 容错：undici 与 Electron 内置 Node 不兼容时只退回默认超时，绝不崩主进程。
try {
  const { Agent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new Agent({ connect: { timeout: 30_000 } }));
} catch (error) {
  console.warn('[net] 全局连接超时设置失败（使用 undici 默认值 10s）:', error?.message ?? error);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '..', 'ui');

// ── 白名单判断（移植自原版 allowed()） ───────────────────────────────────
function allowed(kind, id, cfg) {
  const s = String(id);
  const denyList = cfg.deny?.[kind] ?? cfg.deny?.[`${kind}s`] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow?.[kind] ?? cfg.allow?.[`${kind}s`] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty === true;
}

// ── 版本更新检查 ─────────────────────────────────────────────────────
// 线上版本信息只有一份：kondius.cn/qq-agent/version.json（发版时手动改）。
// 由后端代取而不是前端直连：绕过 CORS，且失败信息能统一回给 UI。
const UPDATE_INFO_URL = 'https://kondius.cn/qq-agent/version.json';

function localVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch { return '0.0.0'; }
}

/** x.y.z 三段数字比较；返回 1 / 0 / -1。非数字段按 0 处理，够用。 */
function compareSemver(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

/**
 * 计算本次要加载的插件 id 集合（PLUGIN-LAYER:helper）。
 *   plugins.enable === false    → 只含哨兵 __none__（等于一个都不加载）
 *   plugins.disabled = [id...]  → 目录里的插件减去这些
 *   plugins.only     = [id...]  → 只加载这些
 * 返回 null = 不过滤，加载发现到的全部。
 */
function pluginsEnabledSet(cfg, discovered = []) {
  const p = cfg?.plugins || {};
  const all = discovered.map((d) => d.id);
  if (p.enable === false) return new Set(['__none__']);
  const disabled = new Set((Array.isArray(p.disabled) ? p.disabled : []).map(String));
  const only = Array.isArray(p.only) ? new Set(p.only.map(String)) : null;
  if (!disabled.size && !only) return null;
  return new Set(all.filter((id) => !disabled.has(id) && (!only || only.has(id))));
}

export function createApp({ log = console.log } = {}) {
  const cfg = getConfig();
  const bus = createEventBus();
  const sseClients = new Set();

  const emit = (type, payload) => {
    bus.emit(type, payload);
    let line = null;
    if (type === 'session-update' && payload?.sessionId) {
      try {
        // peek：只序列化、不修改，不需要 get() 那份全量 structuredClone
        // （运行中的会话每次更新都广播，克隆大会话会拖慢事件投递）
        const s = sessions?.peek(payload.sessionId);
        if (s) {
          line = `event: ${type}\ndata: ${JSON.stringify({
            sessionId: s.id,
            chatKey: s.chatKey,
            startedAt: s.startedAt,
            status: s.status,
            waitUntil: s.waitUntil ?? null,
            activity: s.activity ?? '',
            webSearchCount: s.webSearchCount ?? 0,
            rounds: s.rounds ?? 0,
            usage: s.usage ?? null,
            trigger: s.triggerSummary ?? '',
            triggerSummary: s.triggerSummary ?? '',
            messages: s.messages ?? [],
            // sent/finishReason/error/endedAt 必须随 SSE 推下去：
            // 曾经载荷里没有它们，"已发送到 QQ"徽标只能等 HTTP 轮询带回来；
            // 而会话一结束轮询就不再拉详情（只刷 running/waiting），
            // 用户只能手动刷新才看得到最终发言 —— 这就是"详情更新不及时"。
            sent: s.sent ?? [],
            finishReason: s.finishReason ?? null,
            error: s.error ?? null,
            endedAt: s.endedAt ?? null
          })}\n\n`;
        }
      } catch { /* 失败就退回原 payload */ }
    }
    if (!line) line = `event: ${type}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
    for (const res of sseClients) {
      try { res.write(line); } catch { /* 客户端断开会由 close 清理 */ }
    }
  };

  // ── 组件 ──
  const visionScan = { running: false };   // 模型图片输入能力扫描的运行状态
  const store = new ChatStore(cfg.store?.maxMessagesPerChat ?? 0, cfg.store?.maxBytesPerChat ?? 0);   // CHATLOG-CAP：条数 + 体积双闸
  const memory = new MemoryStore();
  const sessions = new SessionRegistry(cfg.store?.keepSessionFiles ?? 0);   // 0 = 不限
  // ORPHAN-SWEEP: 启动时把上一进程遗留的"运行中"会话收尾（见 SessionRegistry.sweepOrphans）。
  // 不这么做的话，被 kill / 强退那次留下的会话会永远挂在"运行中"，控制台看着像卡死。
  const __sweep = (why) => {
    try {
      const n = sessions.sweepOrphans({ staleMin: 3 });
      if (n) console.log(`[sessions] ${why}清理：${n} 个遗留的"运行中"会话`);
    } catch (e) { console.error('[sessions] 清理失败（不影响启动）：', e?.message ?? e); }
  };
  __sweep('启动');
  // ORPHAN-SWEEP-TIMER：只在启动清一次不够 —— 启动时"还年轻"的孤儿会被正确跳过，
  // 之后没人再管，一直挂到下次重启。改成每 5 分钟兜一遍。
  try {
    const __timer = setInterval(() => __sweep('定时'), 2 * 60 * 1000);
    __timer.unref?.();
  } catch { /* ignore */ }
  let webChat = null;
  let platformConnector = null;
  const onebot = new OneBotClient({
    wsUrl: cfg.onebot?.wsUrl,
    httpUrl: cfg.onebot?.httpUrl,
    accessToken: cfg.onebot?.accessToken,
    httpToken: cfg.onebot?.httpAccessToken || cfg.onebot?.accessToken,
    onEvent: (event) => handleOneBotEvent(event).catch((error) => log('[ingest] 处理事件出错:', error?.message ?? error))
  });
  const stickers = new StickerManager(onebot);
  const sender = new SendQueue({
    onebot, store,
    webSend: ({ chatKey, text, options }) => String(chatKey).startsWith('private:web_') || String(chatKey).startsWith('group:web_')
      ? platformConnector.output({ chatKey, text, options })
      : null,
    onSent: ({ chatKey, text }) => log(`[发送 -> ${chatKey}] ${String(text).slice(0, 60)}`),
    // STALE-GUARD（2026-09-16）：一批话在"思考+打字"延迟里被他新说的话顶掉了 →
    // 立刻按最新消息重排一轮。重排那轮读得到他的新话，所以他看到的是"她读了我的话再回"。
    // 冷却由 sender 内部管（同一会话 8s 内只重排一次），这里不用再防抖。
    onStale: ({ chatKey, texts }) => {
      try {
        log(`[sender] 作废重排 ${chatKey}：${(texts || []).length} 条过期气泡（他刚说了新话）`);
        orchestrator.scheduleWake(chatKey, null);
      } catch (error) {
        log('[sender] 作废重排失败（不影响主流程）:', error?.message ?? error);
      }
    }
  });
  const orchestrator = new Orchestrator({ store, memory, stickers, sender, sessions, onebot, emit });
  webChat = createWebChatService({ store, orchestrator, emit });
  webChat.botName = String(cfg.persona?.botName || 'Agent Chat');
  orchestrator.webChatContextFor = (chatKey) => webChat.contextFor(chatKey);
  platformConnector = new PlatformConnector({ webChat, log });
  // SLEEP-TICK（2026-09-21）：她入睡（sender 出口记账后）→ 拉起 orchestrator 的
  // 睡眠动静心跳链（阶段推进 + 低频睡眠动静，只发私聊）。
  sender.onSleepTickOnset = (chatKey) => { orchestrator.startSleepTickLoop(chatKey); return Promise.resolve(); };
  // FATIGUE-CLOCK（2026-09-26）：疲劳的时间心跳——实例就绪即起，每 3 分钟按
  // self-state 的真实状态推一次（不再只挂在「有人说话」的触发轮上）。
  orchestrator.startFatigueLoop();
  // ── 插件宿主（PLUGIN-LAYER:host）─────────────────────────────────────────
  // 插件目录默认 <ROOT>/plugins，可在 config.plugins.dir 改。
  // 插件拿到的是"能用的能力"而不是内部对象：整理记忆走 orchestrator，
  // 发消息走 sender（自动限频 + 自动进存档），读写配置走 config。
  const pluginsDir = path.resolve(ROOT, String(getConfig().plugins?.dir || 'plugins'));
  const plugins = new PluginHost({
    dir: pluginsDir,
    log: (...a) => log(...a),
    ctx: {
      config: { get: () => getConfig(), patch: (patch) => updateConfig(patch || {}), dataDir: DATA_DIR, root: ROOT },
      memory, orchestrator, store, sender, onebot, sessions,
      busy: orchestrator.consolidating,
      emit,
      httpCtx: {},
      log: (...a) => log('[plugin]', ...a)
    }
  });

  // 远程价格表：启动即初始化（内部幂等；URL 为空则完全不动）
  initPriceFeed(cfg.api?.priceRemoteUrl || '');

  // OneBot 连接状态推送
  onebot.onStatus((status) => emit('onebot-status', status));

  /**
   * ACCOUNT-PIN：本实例钉住的 QQ 号（onebot.accountUin）。
   * 空 = 不钉。钉住后，OneBot 实际登录的号不一致就停止处理消息，
   * 避免两个实例抢同一个号、各回一遍。
   */
  function pinnedUin() {
    try { return String(getConfig().onebot?.accountUin || '').trim(); } catch { return ''; }
  }

  // ── 入站事件处理 ──
  let atNameCache = new Map(); // groupId:userId -> name
  async function resolveAtName(groupId, userId) {
    const key = `${groupId}:${userId}`;
    if (atNameCache.has(key)) return atNameCache.get(key);
    try {
      const info = await onebot.getGroupMemberInfo(groupId, userId);
      // 清洗后再缓存：OneBot 返回的群名片可能带控制字符/二进制残渣，
      // 不清的话 @ 渲染、记忆、引用摘要里全是这些鬼东西（见 util.cleanDisplayName）。
      const name = cleanDisplayName(info?.card || info?.nickname || '', '');
      if (name) {
        atNameCache.set(key, name);
        if (atNameCache.size > 500) atNameCache.clear(); // 简单防膨胀
        return name;
      }
    } catch { /* ignore */ }
    return null;
  }

  /**
   * 解析被引用的原消息。
   * groupId 用于把引用内容里的 @ 解析成群名片；depth 防止"引用套引用"无限递归打 API。
   *
   * 2026-09-11 修复：这里原先是个简版 map —— 非文字段一律打成 `[类型名]`，
   * 于是"引用一条带 @ 的消息"渲染成「[引用 某人：[reply][at] 正文]」：
   * 被 @ 的是谁、以及他本人回复的是谁，两条信息全部丢失，模型只能瞎猜。
   * 改为复用主消息同一套 segmentsToText，两处解析口径保持一致。
   */
  async function resolveReply(messageId, { groupId = null, depth = 0 } = {}) {
    try {
      const msg = await onebot.getMsg(messageId);
      // 引用的是机器人自己的消息 → 发送者统一写成「你」。
      // 群名片（当时是「宇宙无敌可爱龙娘🐲」）跟账号昵称（「沐晓墨～」）根本不是同一个名字，
      // 模型认不出被引用的"那个人"就是自己，于是看不出"这是有人在回我" ——
      // 表现就是聊到一半突然不理人（2026-09-11 修复）。
      const isSelfMsg = msg?.sender?.user_id != null
        && String(msg.sender.user_id) === String(onebot.selfId);
      const senderName = isSelfMsg
        ? '你'
        : (msg?.sender?.card || msg?.sender?.nickname || '');
      let text = '';
      if (Array.isArray(msg?.message)) {
        text = await segmentsToText(msg.message, {
          // 最多再向下解析一层引用；更深退化成 [引用消息]，避免链式引用递归打 API
          resolveReply: depth < 1 ? (mid) => resolveReply(mid, { groupId, depth: depth + 1 }) : null,
          resolveAtName: (qq) => {
            // 与主消息同一口径：自己被 @ 一律显示成「@你」（见 ingestMessage 的说明）
            if (String(qq) === String(onebot.selfId)) return '你';
            return groupId ? resolveAtName(groupId, qq) : null;
          }
        });
      } else if (typeof msg?.message === 'string') {
        text = msg.message;
      }
      return { sender: String(senderName), text: String(text).slice(0, 120) };
    } catch {
      return null;
    }
  }

  async function ingestMessage(kind, id, event) {
    if (getConfig().transport?.qqEnabled === false) return;
    const cfgNow = getConfig();
    if (!allowed(kind, id, cfgNow)) return; // 白名单外的聊天完全不记录

    const segments = Array.isArray(event.message) ? event.message : null;
    const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
    const senderName = String(event.sender?.card || event.sender?.nickname || senderId || '');

    // 屏蔽名单：被屏蔽群员的消息直接丢弃 —— 不存档、不触发会话、不进提示词背景。
    // 放在最前面：连合并转发展开这种网络请求都不值得为它做。
    if (kind === 'group' && senderId && (cfgNow.blocklist?.[id] || []).map(String).includes(senderId)) return;
    const media = segments ? extractMediaFromSegments(segments) : [];

    let text;
    if (segments) {
      text = await segmentsToText(segments, {
        resolveReply: (mid) => resolveReply(mid, { groupId: kind === 'group' ? id : null }),
        resolveAtName: (qq) => {
          // 机器人自己被 @ 时统一渲染成「@你」。
          // 群名片随时会改（今天就改过三次：明透- → 沐晓墨～ → 宇宙无敌可爱龙娘🐲），
          // 而 isAtMe 是按名字比对的 —— 拿名字判定必然漏，被 @ 就永远进不了"必回"档。
          // 2026-09-11 修复：实测 31 次 @ 全部被误判成随机命中，一次都没进 1 档。
          if (String(qq) === String(onebot.selfId)) return '你';
          return kind === 'group' ? resolveAtName(id, qq) : null;
        }
      });
    } else {
      text = String(event.raw_message ?? event.message ?? '').trim();
    }

    // ── 插件钩子（PLUGIN-LAYER:message-hook）——在存档/唤醒之前 ─────────────
    // 插件返回 true = 这条消息已被插件消费：不进聊天存档、不触发会话。
    // 插件抛错只记日志，主流程照常往下走（见 plugins/runtime.js）。
    const selfIdForHook = String(onebot.selfId || "");
    const isAtMe = Array.isArray(segments)
      ? segments.some((s) => s?.type === "at" && String(s?.data?.qq ?? "") === selfIdForHook && selfIdForHook !== "")
      : (selfIdForHook !== "" && String(text || "").includes(`[CQ:at,qq=${selfIdForHook}]`));
    if (plugins.plugins.size > 0) {
      const handled = await plugins.dispatch("message", {
        chatKey: `${kind}:${id}`,
        kind, id, senderId, senderName,
        selfId: selfIdForHook,
        messageId: event.message_id != null ? String(event.message_id) : null,
        isAtMe,
        text: text || "",
        media,
        raw: event
      });
      if (handled) return;
    }

    // 合并转发：占位符 → 展开真实内容（模型要读懂、看懂转发的聊天记录）
    // 实测结论（2026-09-05，NapCat）：get_forward_msg 只认 message_id；
    // res_id（转发卡片里那个 id）会过期，报 "payload is empty"。
    // 媒体里的 url 此时是新鲜的，一并收进 media（取图/金句都能用）。
    // 展开失败时占位符留在存档里，模型可用 read_forward 工具稍后重试。
    if (segments && (text.includes('[合并转发') || text.includes('[转发消息')) && event.message_id != null) {
      try {
        const r = await onebot.call('get_forward_msg', { message_id: Number(event.message_id) });
        const nodes = Array.isArray(r?.messages) ? r.messages : (Array.isArray(r?.data?.messages) ? r.data.messages : []);
        const ex = await expandForwardNodes(nodes);
        if (ex && ex.text) {
          text = ex.text;
          if (ex.media?.length) media.push(...ex.media);
        }
      } catch (e) {
        log(`[ingest] 展开合并转发失败（保留占位符）: ${e?.message ?? e}`);
      }
    }

    if (!text && !media.length) return;
    // COMPUTER-TOOLS 授权窗（2026-10-25）：哥哥说「准了/同意了/允许/授权」→
    // 给全部三台开 10 分钟窗（她们下一次带 confirmed=true 的危险操作放行，留痕照写）。
    // 放 ingestMessage 里：不管有没有会话被触发，哥哥的准话都能生效。
    try {
      const ownerQq = String(getConfig().persona?.ownerQq || getConfig().persona?.adminQq || '').trim();
      if (ownerQq && String(senderId) === ownerQq && /^(准了|同意了?|允许|授权|ok了?|行，?准)/.test(String(text || '').trim())) {
        noteOwnerApproval();
        log('[computer] 哥哥授权 → 三台 10 分钟危险操作窗口开启');
      }
    } catch { /* 授权窗检测失败不影响收消息 */ }
    store.appendIncoming(`${kind}:${id}`, {
      mid: event.message_id,
      ts: event.time ? Math.round(Number(event.time) * 1000) : Date.now(),
      senderId,
      senderName,
      text: text || '[图片]' ,
      media
    });
    emit('chat-update', `${kind}:${id}`);
    // COLD-SHUTDOWN 数据源（2026-10-07）：群聊记录最后一条别人消息时刻，proactive-window 判冷场用
    try {
      if (kind === 'group') recordGroupOtherMsg(`${kind}:${id}`, Date.now());
    } catch { /* 记不了就放行 */ }
    orchestrator.onIncoming(`${kind}:${id}`);
  }

  async function ingestPoke(event) {
    // OneBot v11: notice_type=notify, sub_type=poke；群拍 target_id，私聊拍自己
    const isGroup = event.group_id != null;
    const id = isGroup ? String(event.group_id) : String(event.user_id);
    const cfgNow = getConfig();
    if (!allowed(isGroup ? 'group' : 'private', id, cfgNow)) return;

    const operatorId = String(event.user_id ?? '');
    // 自己拍的拍（send_poke 的 OneBot 回显）不触发处理——与 message_sent 同理，发送时已留档
    if (operatorId && operatorId === onebot.selfId) return;
    // 屏蔽名单对拍一拍同样生效（操作者是被屏蔽群员则丢弃）
    if (isGroup && operatorId && (cfgNow.blocklist?.[id] || []).map(String).includes(operatorId)) return;
    // target_id 缺失时的兜底：私聊没有第三方，按"对方拍你"处理；群聊留空，下面兜底成"某人"。
    const rawTarget = event.target_id;
    const targetMissing = rawTarget === undefined || rawTarget === null || String(rawTarget).trim() === '';
    const selfId = onebot.selfId;
    const targetId = targetMissing ? (isGroup ? '' : String(selfId)) : String(rawTarget);
    // 拍一拍也要记下真实群名片：原先这里硬编码"（拍一拍事件）"，
    // 会覆盖同一 QQ 在普通消息里的真实昵称 —— 记忆整理时取名字会拿到这个占位符，
    // 导致"317183522 的名字叫（拍一拍事件）"这种脏数据。
    const chatKeyNow = `${isGroup ? 'group' : 'private'}:${id}`;
    let operatorName = isGroup ? ((await resolveAtName(id, operatorId)) || '') : '';
    if (!operatorName) {
      const prior = (store.recent(chatKeyNow, { limit: 500 }) || [])
        .find((m) => !m.self && String(m.senderId) === operatorId
          && String(m.senderName || '') && String(m.senderName) !== '（拍一拍事件）');
      operatorName = prior ? String(prior.senderName) : operatorId;
    }
    // 三种句式必须互相不可混淆，否则模型分不清"我戳了人"还是"人被戳了我"（2026-09-11 修复）：
    //   别人戳你 → 「X 拍了拍你」
    //   你主动戳 → 「你 拍了拍 X」（见 sender.js）
    //   旁人互戳 → 「X 拍了拍 Y」
    let text;
    if (String(targetId) === String(selfId)) {
      text = `[拍一拍] ${operatorName} 拍了拍你`;
    } else if (operatorId === targetId) {
      text = `[拍一拍] ${operatorName} 拍了拍自己`;
    } else {
      const targetName = (isGroup ? (await resolveAtName(id, targetId)) || targetId : targetId) || '某人';
      text = `[拍一拍] ${operatorName} 拍了拍 ${targetName}`;
    }
    store.appendIncoming(chatKeyNow, {
      mid: null,
      ts: event.time ? Math.round(Number(event.time) * 1000) : Date.now(),
      senderId: operatorId,
      senderName: operatorName,
      text,
      media: []
    });
    emit('chat-update', `${isGroup ? 'group' : 'private'}:${id}`);
    orchestrator.onIncoming(`${isGroup ? 'group' : 'private'}:${id}`);
  }

  let accountPinMismatch = false;

  /**
   * ACCOUNT-PIN 硬闸：OneBot 实际登录的号 ≠ 本实例该服务的号 → 停止处理一切消息。
   * 这是「绝对不互通」的最后一道保险：即使令牌配错、或被 401 轮换漂到别的号上，
   * 本实例也只是安静地记日志，绝不会拿别人的号去发言。
   */
  function checkAccountPin() {
    const pin = pinnedUin();
    if (!pin) return true;
    const self = String(onebot.selfId || '');
    if (!self) return true;                       // 还没登录完，等下一个事件再判
    if (self === pin) { accountPinMismatch = false; return true; }
    if (!accountPinMismatch) {
      accountPinMismatch = true;
      log(`[account-pin] ✗ 本实例配置服务 ${pin}，但 OneBot 实际登录的是 ${self} —— ` +
          `为避免两个实例抢同一个号，本实例已停止处理任何消息。请检查 onebot.accountUin 与访问令牌。`);
    }
    return false;
  }

  async function handleOneBotEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (!checkAccountPin()) return;   // ACCOUNT-PIN: 连错号 → 什么都不做
    // 插件事件钩子（PLUGIN-LAYER:event-hook）：返回 true 表示整条事件已被插件接管
    if (plugins.plugins.size > 0) {
      try {
        if (await plugins.dispatch('event', { event })) return;
      } catch (error) {
        log('[plugin] event 钩子出错:', error?.message ?? error);
      }
    }
    if (event.post_type === 'message' || event.post_type === 'message_sent') {
      // 自己发的消息（message_sent / self_id 相同）不触发处理（发送时已自行记录）
      if (String(event.user_id ?? event.sender?.user_id ?? '') === onebot.selfId) return;
      if (event.message_type === 'group' && event.group_id != null) return ingestMessage('group', String(event.group_id), event);
      if (event.message_type === 'private' && event.user_id != null) return ingestMessage('private', String(event.user_id), event);
      return;
    }
    if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') {
      return ingestPoke(event);
    }
    // RECALL（2026-09-27，Nono："3 秒内撤回消息了不回复转而回复新消息——错别字撤回重发"）：
    // OneBot v11 撤回 = notice_type=group_recall（群，user_id=撤回者，message_id）/ friend_recall（私聊）。
    // 交给 orchestrator 处理（改档 + 清未读 + 取消等待中的唤醒）。
    if (event.post_type === 'notice' && (event.notice_type === 'group_recall' || event.notice_type === 'friend_recall')) {
      try {
        const isGroup = event.notice_type === 'group_recall';
        const chatKey = isGroup ? `group:${event.group_id}` : `private:${event.user_id}`;
        orchestrator.onRecall?.(chatKey, String(event.message_id ?? ''), { bySelf: String(event.user_id ?? '') === onebot.selfId });
      } catch (e) { log(`[recall] 撤回处理失败: ${e?.message ?? e}`); }
      return;
    }
    // meta/心跳等事件忽略
  }

  // ── 会话标记：置顶 / 特别关心 / 忽略 ──────────────────────────────────
  // 存在本实例的 data/chat-marks.json，键是 chatKey（group:123 / private:456）。
  //
  // 为什么不存前端 localStorage：三台机器的会话会被并到同一个列表里看，
  // 标记必须跟着**这个号**走，而不是跟着"这台机器上的这个浏览器"走 ——
  // 否则换个入口看同一段会话，置顶就丢了。
  //
  // 读写全部容错：这个功能挂掉不该影响任何主流程，读不到就当空表。
  const CHAT_MARKS_FILE = path.join(DATA_DIR, 'chat-marks.json');
  let chatMarksCache = null;
  function loadChatMarks() {
    if (chatMarksCache) return chatMarksCache;
    try {
      const obj = JSON.parse(fs.readFileSync(CHAT_MARKS_FILE, 'utf8'));
      chatMarksCache = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch {
      chatMarksCache = {};
    }
    return chatMarksCache;
  }
  function saveChatMarks(marks) {
    chatMarksCache = marks;
    try {
      fs.mkdirSync(path.dirname(CHAT_MARKS_FILE), { recursive: true });
      fs.writeFileSync(CHAT_MARKS_FILE, JSON.stringify(marks, null, 2), 'utf8');
    } catch (e) {
      console.warn('[chat-marks] 保存失败:', e?.message ?? e);
    }
  }

  // ── HTTP API ──
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      log('[http] 处理出错:', error?.message ?? error);
      try {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error?.message ?? error) }));
      } catch { /* ignore */ }
    });
  });

  // SWITCH-CORS（2026-09-25，Nono："不能切换到椿花/桐子账号"）：
  // account-switcher 面板的"切到这个账号"先探活 /api/status——那是**跨源 fetch**
  // （3210 的页面打 3211），没有 CORS 头会被 Chromium 拦 → 探活永远失败 →
  // 按钮永远显示"目标未运行"。所有 API 响应统一加 CORS 放行（只认本机回环源，
  // 服务本身只监听 127.0.0.1，放行无风险）。reqOrigin 由 handleHttp 入口更新。
  let reqOrigin = '';
  function json(res, code, data) {
    const allowOrigin = /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(reqOrigin) ? reqOrigin : 'http://127.0.0.1';
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': allowOrigin
    });
    res.end(JSON.stringify(data));
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error('请求体过大');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : {};
  }

  function authorize(req) {
    const token = String(getConfig().server?.token ?? '');
    if (!token) return true;
    const url = new URL(req.url, 'http://127.0.0.1');
    return req.headers['x-console-token'] === token || url.searchParams.get('token') === token;
  }

  // ── 配置脱敏 ────────────────────────────────────────────────────────────
  // 凡是字段名命中这些模式的，值一律替换为空串（保留"有/无"的 hasXxx 标记）。
  // 覆盖：apiKey / api_key / accessToken / httpAccessToken / token / secret / password …
  const SECRET_KEY_PATTERN = /(apikey|api_key|accesstoken|access_token|secret|password|privatekey|private_key)/i;
  // 形如 apiKeyFrom 的字段存的是"密钥来源标识"（如 manual），不是密钥本身，不要脱敏
  const SECRET_KEY_EXCLUDE = /from$/i;

  function sanitizeConfig(cfg) {
    const out = JSON.parse(JSON.stringify(cfg ?? {}));
    const seen = new WeakSet();

    const walk = (node) => {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      for (const key of Object.keys(node)) {
        const value = node[key];
        if (value && typeof value === 'object') { walk(value); continue; }
        if (SECRET_KEY_EXCLUDE.test(key)) continue;
        // 已生成的 hasXxx 布尔标记本身也会被 apikey 模式匹配到，
        // 不排除就会连锁生成 hasHasXxx
        if (/^has/i.test(key) && typeof value === 'boolean') continue;
        if (SECRET_KEY_PATTERN.test(key)) {
          // ⚠️ 必须"删除字段"而不是"置为空串"。
          // 前端保存设置时会把整个 config 展开成 patch 回传（...c.webSearch?.deepseek），
          // 若这里留一个空串，deepMerge 会拿空串覆盖掉服务端保存的真 Key ——
          // 表现为：用户点一次"保存设置"，所有搜索 Key 就被静默清空。
          // 删掉字段则展开时不会带上该键，服务端原值得以保留。
          delete node[key];
          const flagName = `has${key.charAt(0).toUpperCase()}${key.slice(1)}`;
          node[flagName] = Boolean(String(value ?? '').trim());
        }
      }
    };
    walk(out);

    // 密钥集合整体清空（不逐 key 暴露存在性）
    if (out.dshProviderKeys && typeof out.dshProviderKeys === 'object') {
      const has = {};
      for (const [k, v] of Object.entries(out.dshProviderKeys)) has[k] = Boolean(String(v ?? '').trim());
      out.dshProviderKeys = {};
      out.dshProviderKeyPresence = has;
    }

    // 提供商列表：删掉 key 字段（同样不能置空串，否则回传时覆盖真实 Key），补 hasKey
    if (Array.isArray(out.providers)) {
      for (const p of out.providers) {
        const real = (cfg?.dshProviderKeys || {})[p.id] || p.apiKey;
        delete p.apiKey;
        p.hasKey = Boolean(String(real ?? '').trim());
      }
    }
    // 顶层 api：walk 已生成 hasApiKey，这里补一个简写的 hasKey 供旧代码读取
    if (out.api) out.api.hasKey = out.api.hasApiKey ?? Boolean(String(cfg?.api?.apiKey ?? '').trim());

    return out;
  }

  // ── 明文密钥端点守卫 ────────────────────────────────────────────────────
  /**
   * 这是本地单机程序，控制台就在本机浏览器打开，「显示密钥」是用户自己的操作，
   * 不该被禁用。真正的风险来自**外部网页**冒用浏览器读 127.0.0.1（CSRF /
   * DNS rebinding）—— 所以防线应当是「校验请求来源」，而不是砍掉本地功能。
   *
   * 放行条件（任一）：
   *   1. 配置了 server.token 且请求带上了它（远程/多用户场景）
   *   2. 请求来自本机控制台：Origin/Referer 指向本服务，或带 x-console-token 头
   */
  function keyEndpointAllowed(req) {
    const token = String(getConfig().server?.token ?? '');
    if (token) {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.headers['x-console-token'] === token || url.searchParams.get('token') === token) return true;
    }
    // 带自定义头 → 不可能是简单跨站请求（需 CORS 预检通过才能发出），放行
    if (req.headers['x-console-token']) return true;

    const host = String(req.headers.host ?? '');
    const origin = String(req.headers.origin ?? '');
    const referer = String(req.headers.referer ?? '');
    const isLoopbackHost = /^127\.0\.0\.1:\d+$/.test(host) || /^localhost:\d+$/.test(host);
    if (!isLoopbackHost) return false;
    if (origin) return origin === `http://${host}`;
    if (referer) return referer.startsWith(`http://${host}/`);
    return true;   // 地址栏直连等无来源请求，无法进一步区分
  }

  /**
   * 提供商对象脱敏：去掉明文 apiKey，只留 hasKey。
   * upsertProvider / addModelsToProvider / removeModelFromProvider 的返回值都带
   * 明文 key（来自 withResolvedKey），不能直接 json 给前端。
   */
  function sanitizeProvider(p) {
    if (!p || typeof p !== 'object') return p;
    const { apiKey, ...rest } = p;
    return { ...rest, apiKey: '', hasKey: Boolean(String(apiKey ?? '').trim()) };
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    reqOrigin = String(req.headers?.origin || '');   // SWITCH-CORS：json() 闭包读

    // CORS 预检。
    // 之前只给正常响应加了 access-control-allow-origin，没处理 OPTIONS ——
    // 简单 GET（探活 /api/status）能过，但带 content-type: application/json
    // 或自定义头的跨源请求会先发预检，预检 404 → 浏览器直接拦掉，
    // 表现为"跨端口写操作静默失败"。会话标记就是这类请求。
    if (req.method === 'OPTIONS') {
      const origin = /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(reqOrigin) ? reqOrigin : 'http://127.0.0.1';
      res.writeHead(204, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'content-type, x-console-token',
        'access-control-max-age': '600'
      });
      return res.end();
    }

    // SSE
    if (pathname === '/api/events' && req.method === 'GET') {
      if (!authorize(req)) return json(res, 401, { error: '未授权' });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      });
      res.write(`event: hello\ndata: {}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!authorize(req)) return json(res, 401, { error: '未授权' });
      const method = req.method;
      const cfgNow = getConfig();

      // ── 自有平台连接端：连接密钥仅留在本机，平台不接触模型/QQ 密钥。 ──
      if (pathname === '/api/platform-connection' && method === 'GET') {
        return json(res, 200, { ok: true, ...platformConnector.info() });
      }
      if (pathname === '/api/platform-connection' && method === 'POST') {
        const body = await readBody(req);
        try {
          const result = body.url !== undefined ? platformConnector.configure(body) : platformConnector.setEnabled(body.enabled);
          return json(res, 200, { ok: true, ...result });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      if (pathname === '/api/transport' && method === 'GET') {
        return json(res, 200, { ok: true, transport: getConfig().transport || { qqEnabled: true, webEnabled: true } });
      }
      if (pathname === '/api/transport' && method === 'POST') {
        const body = await readBody(req);
        const next = updateConfig({ transport: {
          qqEnabled: body.qqEnabled === undefined ? getConfig().transport?.qqEnabled !== false : !!body.qqEnabled,
          webEnabled: body.webEnabled === undefined ? getConfig().transport?.webEnabled !== false : !!body.webEnabled
        } });
        if (next.transport.qqEnabled) await onebot.connect(); else onebot.close();
        emit('transport-status', next.transport);
        return json(res, 200, { ok: true, transport: next.transport });
      }
      // ── 插件路由（PLUGIN-LAYER:routes）──
      // 插件自带路由统一挂 /api/plugin/<id>/...，同样要过 authorize()。
      if (pathname === '/api/plugins' && method === 'GET') {
        return json(res, 200, { dir: pluginsDir, plugins: plugins.status() });
      }

      // PLUGIN-LAYER:reload —— 热重载插件子系统（装/改插件后不用重启 App）
      if (pathname === '/api/plugins/reload' && method === 'POST') {
        await plugins.unloadAll();
        await plugins.loadAll(pluginsEnabledSet(getConfig(), plugins.discover()));
        return json(res, 200, { ok: true, plugins: plugins.status() });
      }
      if (pathname.startsWith('/api/plugin/')) {
        const body = (method === 'POST' || method === 'PUT') ? await readBody(req).catch(() => ({})) : null;
        if (await plugins.handleHttp(method, pathname, req, res, url, body)) return;
        return json(res, 404, { ok: false, error: '插件没有注册这个路由' });
      }

      if (pathname === '/api/status' && method === 'GET') {
        const dayKey = todayKey();
        const usage = sessions.todayUsage(dayKey);
        const cfgNow = getConfig();
        // 成本估算：命中官方价走官方价，否则用手填单价
        const cost = estimateCost(usage, { model: cfgNow.api?.model });
        return json(res, 200, {
          onebot: {
            connected: onebot.connected,
            everConnected: onebot.everConnected,
            error: onebot.lastConnectError,
            self: onebot.selfInfo ? { userId: onebot.selfId, nickname: onebot.selfNickname } : null,
            accountUin: pinnedUin() || null,
            accountMismatch: accountPinMismatch
          },
          orchestrator: orchestrator.statusSummary(),
          usage,
          cost,
          cacheHitRate: cacheHitRate(usage),
          webSearchCount: usage.webSearchCount || 0,
          paused: orchestrator.paused,
          pauseReason: orchestrator.pauseReason ?? null
        });
      }

      // ── 成本看板：按天 / 按会话 / 按模型统计 ──
      // range: 'today'=今天0点起 | '24h'=最近24小时 | '3'|'7'|'14'|'30'=最近N天
      if (pathname === '/api/usage/stats' && method === 'GET') {
        try {
          const raw = String(url.searchParams.get('range') || url.searchParams.get('days') || '7');
          const stats = buildUsageStats({ range: raw });
          return json(res, 200, { ok: true, range: raw, ...stats });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 某个维度下的明细（点表格行时弹窗用）
      // dim: 'chat' | 'model' | 'day'  key: 对应值  by: 'day' | 'model' | 'chat'
      if (pathname === '/api/usage/breakdown' && method === 'GET') {
        try {
          const raw = String(url.searchParams.get('range') || '7');
          const dim = String(url.searchParams.get('dim') || '');
          const key = String(url.searchParams.get('key') || '');
          const by = String(url.searchParams.get('by') || '');
          const r = buildUsageBreakdown({ range: raw, dim, key, by });
          return json(res, 200, { ok: true, ...r });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }

      if (pathname === '/api/model-prices' && method === 'GET') {
        const model = String(url.searchParams.get('model') || getConfig().api?.model || '');
        return json(res, 200, {
          prices: listOfficialPrices(),
          current: resolveOfficialPrice(model),
          remote: priceFeedStatus()   // 远程价格表状态（设置页展示：来源/时间/条目数/错误）
        });
      }

      // 手动触发一次远程价格表拉取（设置页「立即拉取」按钮）
      if (pathname === '/api/model-prices/refresh' && method === 'POST') {
        const st = await refreshPriceFeed(getConfig().api?.priceRemoteUrl || '');
        return json(res, 200, {
          ok: st.ok,
          remote: st,
          prices: listOfficialPrices(),
          current: resolveOfficialPrice(getConfig().api?.model || '')
        });
      }

      // ── 体检/引导相关 ──
      if (pathname === '/api/onebot/groups' && method === 'GET') {
        try {
          const list = await onebot.call('get_group_list');
          const groups = (Array.isArray(list) ? list : (list?.data ?? []))
            .map((g) => ({ id: String(g.group_id), name: String(g.group_name ?? g.group_id) }));
          return json(res, 200, { groups });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }

      if (pathname === '/api/onebot/friends' && method === 'GET') {
        try {
          const list = await onebot.call('get_friend_list');
          const friends = (Array.isArray(list) ? list : (list?.data ?? []))
            .map((f) => ({ id: String(f.user_id), name: String(f.remark || f.nickname || f.user_id) }));
          return json(res, 200, { friends });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }

      if (pathname === '/api/persona-templates' && method === 'GET') {
        const { PERSONAS } = await import('./personas.js');
        const builtins = Object.entries(PERSONAS).map(([id, p]) => ({ id, name: p.name, text: p.text, builtin: true }));
        const customs = (getConfig().customPersonas || []).map((p, i) => ({
          id: `custom_${i}`,
          name: p.name,
          text: p.text,
          customRules: p.customRules || '',
          builtin: false
        }));
        return json(res, 200, { templates: [...builtins, ...customs] });
      }

      // 用户自定义人设：新增 / 删除
      if (pathname === '/api/persona-templates' && method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const name = String(body.name ?? '').trim().slice(0, 50);
        const text = String(body.text ?? '').trim();
        if (!name || !text) return json(res, 400, { ok: false, error: '人设名称和角色设定都不能为空' });
        // customRules 允许为空
        const entry = { name, text };
        if (String(body.customRules ?? '').trim()) entry.customRules = String(body.customRules).trim();
        const next = [...(getConfig().customPersonas || []), entry];
        updateConfig({ customPersonas: next });
        return json(res, 200, { ok: true, templates: next });
      }

      const personaDeleteMatch = /^\/api\/persona-templates\/(custom_\d+)$/.exec(pathname);
      if (personaDeleteMatch && method === 'DELETE') {
        const idx = Number(personaDeleteMatch[1].replace('custom_', ''));
        const next = (getConfig().customPersonas || []).filter((_, i) => i !== idx);
        updateConfig({ customPersonas: next });
        return json(res, 200, { ok: true });
      }

      // ── 多提供商模型目录 ──
      if (pathname === '/api/providers' && method === 'GET') {
        const providers = currentProviders().map((p) => ({
          id: p.id,
          displayName: p.displayName,
          baseURL: p.baseURL,
          apiKey: '',              // 不把真实 Key 暴露给 UI；有 Key 用 hasKey 表示
          apiKeyFrom: p.apiKeyFrom || '',
          needsBaseUrl: p.needsBaseUrl === true,
          hasKey: !!p.apiKey,
          anthropicOrigin: p.anthropicOrigin === true,
          models: p.models,
          modelNames: p.modelNames || {}
        }));
        return json(res, 200, { providers, source: getConfig().providersSourceYaml });
      }

      // 显示目录提供商的真实 Key（本地 UI 点击“显示”用）
      // 明文密钥端点：仅放行本机控制台请求，挡住外部网页冒用（见 keyEndpointAllowed）。
      if (pathname === '/api/providers/key' && method === 'GET') {
        if (!keyEndpointAllowed(req)) {
          return json(res, 403, { error: '请求来源不被信任，已拒绝读取明文密钥。' });
        }
        const pid = String(url.searchParams.get('providerId') || '');
        const p = currentProviders().find((x) => x.id === pid);
        return json(res, 200, { apiKey: p?.apiKey || '' });
      }

      // 显示顶层 api.apiKey（手动模式、未选目录提供商时用）
      if (pathname === '/api/api-key' && method === 'GET') {
        if (!keyEndpointAllowed(req)) {
          return json(res, 403, { error: '请求来源不被信任，已拒绝读取明文密钥。' });
        }
        return json(res, 200, { apiKey: String(getConfig().api.apiKey || '') });
      }

      // 显示某个搜索服务的真实 Key（本地 UI 点击“显示”用）。
      // /api/config 里的搜索 Key 是脱敏的，所以“显示”必须走这里。
      if (pathname === '/api/search-key' && method === 'GET') {
        if (!keyEndpointAllowed(req)) {
          return json(res, 403, { error: '请求来源不被信任，已拒绝读取明文密钥。' });
        }
        const field = String(url.searchParams.get('field') || '');
        // 自定义搜索服务的 Key 不走这里（它们存在 webSearch.providers 数组里，
        // 由 /api/search-providers 管理，且添加时是一次性输入，不提供明文回读）。
        const allowed = ['deepseek', 'zhipu', 'bocha', 'baidu', 'metaso'];
        if (!allowed.includes(field)) {
          return json(res, 400, { error: `未知搜索服务：${field}` });
        }
        return json(res, 200, { apiKey: String(getConfig().webSearch?.[field]?.apiKey || '') });
      }

      // 用当前 api 配置拉取模型列表（前端“获取列表”）
      if (pathname === '/api/providers/fetch-models' && method === 'POST') {
        try {
          const body = await readBody(req);
          const cfgNow = getConfig();
          const baseUrl = String(body.baseUrl || cfgNow.api.baseUrl || '');
          const apiKey = body.apiKey !== undefined ? String(body.apiKey ?? '') : String(cfgNow.api.apiKey || '');
          const models = await fetchModelsFrom(baseUrl, apiKey);
          return json(res, 200, { ok: true, models });
        } catch (error) {
          return json(res, 502, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 测试单个提供商（测试连通性）
      if (pathname === '/api/providers/test-one' && method === 'POST') {
        try {
          const body = await readBody(req);
          const result = await testOneProvider({
            providerId: String(body.providerId ?? ''),
            baseUrl: String(body.baseUrl ?? ''),
            apiKey: String(body.apiKey ?? '')
          });
          return json(res, 200, { ok: true, result });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 用 baseUrl + apiKey + model 发送一次最小 chat 测试请求。
      // apiKey 可省略：省略时由服务端自己解析真实 Key 使用（不外发给客户端），
      // 这样未配置 server.token 时"测试连通性"依然可用。
      if (pathname === '/api/providers/test-chat' && method === 'POST') {
        try {
          const body = await readBody(req);
          const submitted = String(body.apiKey ?? '').trim();
          // 掩码 / 空 → 说明客户端没有新 Key，用服务端已保存的
          const apiKey = (submitted && submitted !== '******') ? submitted : resolveApiKey(getConfig());
          const result = await testModelChat({
            baseUrl: String(body.baseUrl ?? ''),
            apiKey,
            model: String(body.model ?? '')
          });
          return json(res, 200, { ok: true, result });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 新增提供商（同 baseURL 自动合并）
      if (pathname === '/api/providers' && method === 'POST') {
        try {
          const body = await readBody(req);
          const r = upsertProvider({
            baseUrl: String(body.baseUrl ?? ''),
            apiKey: String(body.apiKey ?? ''),
            models: body.models || []
          });
          return json(res, 200, { ok: true, ...r, provider: sanitizeProvider(r.provider) });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 给已有提供商追加模型
      if (pathname === '/api/providers/models' && method === 'POST') {
        try {
          const body = await readBody(req);
          const p = addModelsToProvider(String(body.providerId ?? ''), body.models || []);
          if (!p) return json(res, 404, { ok: false, error: '提供商不存在' });
          return json(res, 200, { ok: true, provider: sanitizeProvider(p) });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 删除某提供商下的一个模型
      if (pathname === '/api/providers/models' && method === 'DELETE') {
        try {
          const body = await readBody(req);
          const p = removeModelFromProvider(String(body.providerId ?? ''), String(body.modelId ?? ''));
          if (!p) return json(res, 404, { ok: false, error: '提供商或模型不存在' });
          return json(res, 200, { ok: true, provider: sanitizeProvider(p) });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      if (pathname === '/api/providers/set-key' && method === 'POST') {
        const body = await readBody(req);
        const updated = setProviderKey(String(body.providerId ?? ''), String(body.apiKey ?? ''));
        if (!updated) return json(res, 404, { ok: false, error: '提供商不存在' });
        return json(res, 200, { ok: true, hasKey: !!updated.apiKey });
      }

      if (pathname === '/api/providers/test-all' && method === 'POST') {
        const results = await testAllProviders(currentProviders());
        const okCount = Object.values(results).filter((r) => r.ok).length;
        return json(res, 200, { ok: true, results, okCount, total: Object.keys(results).length });
      }

      if (pathname === '/api/vision/results' && method === 'GET') {
        return json(res, 200, { results: { ...builtinVisionResults(currentProviders()), ...visionResults() }, scanning: visionScan.running });
      }

      if (pathname === '/api/vision/scan' && method === 'POST') {
        if (visionScan.running) return json(res, 409, { ok: false, error: '已有一次扫描正在进行' });
        const body = await readBody(req).catch(() => ({}));
        const onlyProviderIds = Array.isArray(body?.providerIds) ? body.providerIds.map(String) : null;
        visionScan.running = true;
        emit('vision-scan', { phase: 'start' });
        scanModelsVision({
          providers: currentProviders(),
          emit,
          onlyProviderIds,
          timeoutMs: 25000,
          limit: 3
        })
          .then(({ total }) => emit('vision-scan', { phase: 'done', total }))
          .catch((error) => emit('vision-scan', { phase: 'error', error: String(error?.message ?? error) }))
          .finally(() => { visionScan.running = false; });
        return json(res, 202, { ok: true, started: true });
      }

      // ── 自定义搜索提供商（可添加多个，交互沿用模型提供商那套）──
      if (pathname === '/api/search-providers' && method === 'GET') {
        const list = (getConfig().webSearch?.providers || []).map((p) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          baseUrl: p.baseUrl,
          model: p.model,
          count: p.count,
          timeoutMs: p.timeoutMs,
          hasApiKey: Boolean(String(p.apiKey || '').trim())   // 不返回明文
        }));
        return json(res, 200, { providers: list });
      }

      // 新增/更新：同 baseUrl + type 视为同一项，覆盖其配置
      if (pathname === '/api/search-providers' && method === 'POST') {
        try {
          const body = await readBody(req).catch(() => ({}));
          const baseUrl = String(body.baseUrl ?? '').trim();
          const type = String(body.type ?? 'openai').trim() === 'bing' ? 'bing' : 'openai';
          if (!baseUrl) return json(res, 400, { ok: false, error: '接口地址不能为空' });
          const list = [...(getConfig().webSearch?.providers || [])];
          const existing = list.find((p) => p.baseUrl === baseUrl && p.type === type);
          let entry;
          if (existing) {
            existing.name = String(body.name ?? existing.name ?? '').trim() || existing.name;
            existing.baseUrl = baseUrl;
            existing.type = type;
            existing.model = String(body.model ?? existing.model ?? '').trim();
            existing.count = Math.min(20, Math.max(1, Number(body.count) || existing.count || 6));
            existing.timeoutMs = Math.max(5000, Number(body.timeoutMs) || existing.timeoutMs || 20000);
            // 掩码/空 = 保持原 Key 不变
            const submitted = String(body.apiKey ?? '').trim();
            if (submitted && submitted !== '******') existing.apiKey = submitted;
            entry = existing;
          } else {
            entry = {
              id: `sp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
              name: String(body.name ?? '').trim() || baseUrl,
              type,
              baseUrl,
              apiKey: String(body.apiKey ?? '').trim() === '******' ? '' : String(body.apiKey ?? '').trim(),
              model: String(body.model ?? '').trim(),
              count: Math.min(20, Math.max(1, Number(body.count) || 6)),
              timeoutMs: Math.max(5000, Number(body.timeoutMs) || 20000)
            };
            list.push(entry);
          }
          updateConfig({ webSearch: { providers: list } });
          return json(res, 200, {
            ok: true,
            provider: { ...entry, apiKey: '', hasApiKey: Boolean(String(entry.apiKey || '').trim()) }
          });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 删除一个自定义搜索提供商
      if (pathname === '/api/search-providers' && method === 'DELETE') {
        try {
          const body = await readBody(req).catch(() => ({}));
          const id = String(body.id ?? '').trim();
          if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
          const list = (getConfig().webSearch?.providers || []).filter((p) => String(p.id) !== id);
          updateConfig({ webSearch: { providers: list } });
          // 若当前正选中被删的那项，回落 bing，避免搜索直接报错
          const cur = String(getConfig().webSearch?.provider || '');
          if (cur === `custom:${id}`) {
            updateConfig({ webSearch: { provider: 'bing' } });
          }
          return json(res, 200, { ok: true });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      // 测试某个自定义搜索提供商是否可用
      if (pathname === '/api/search-providers/test' && method === 'POST') {
        const startedAt = Date.now();
        try {
          const body = await readBody(req).catch(() => ({}));
          const provId = String(body.providerId ?? '').trim();
          const r = await customSearch('qq agent 测试', provId || null);
          return json(res, 200, {
            ok: true,
            result: {
              ok: true,
              count: r.results.length,
              sample: r.results[0]?.title || '',
              latencyMs: Date.now() - startedAt
            }
          });
        } catch (error) {
          return json(res, 200, {
            ok: true,
            result: { ok: false, note: String(error?.message ?? error), latencyMs: Date.now() - startedAt }
          });
        }
      }

      if (pathname === '/api/test/api' && method === 'POST') {
        const startedAt = Date.now();
        try {
          const r = await chatCompletion({
            messages: [{ role: 'user', content: '请只回复两个字符：pong' }],
            tools: null,
            temperature: 0
          });
          const reply = typeof r.message.content === 'string' ? r.message.content.slice(0, 100) : '';
          return json(res, 200, { ok: true, model: r.model, reply, latencyMs: Date.now() - startedAt });
        } catch (error) {
          return json(res, 200, { ok: false, error: String(error?.message ?? error), latencyMs: Date.now() - startedAt });
        }
      }

      // ── /api/scene/initiative：主动性人设偏好的读写（控制台旋钮）────────────
      // 这三个字段（style / wants / leadStyle）原本**写死在** scene-state.js 的 INIT_PREFS 里。
      // config.persona.initiative 能覆盖，但没有任何界面能改它 —— 想调"她提要求的方式"
      // 只能改源码再重启。这里把它变成可读可写的配置，控制台直接挂旋钮。
      // GET 同时返回「出厂默认」和「当前生效」：面板上要能一眼看出被改过没有。
      if (pathname === '/api/scene/initiative' && method === 'GET') {
        try {
          const cur = getConfig();
          const { initiativePrefs, defaultInitiativePrefs, normalizeInitiativeOverride, initiativeOverridden } =
            await import('./scene-state.js');
          const botName = String(cur?.persona?.botName || '').trim();
          const ov = normalizeInitiativeOverride(cur);
          return json(res, 200, {
            ok: true,
            botName,
            effective: initiativePrefs(cur),
            custom: ov.has ? { style: ov.style, wants: ov.wants, leadStyle: ov.leadStyle } : null,
            defaults: defaultInitiativePrefs(botName),
            // 语义是「现在生效的和出厂默认不一样」，不是「配置里写过」——
            // 详见 scene-state.js 的 initiativeOverridden 注释。
            overridden: initiativeOverridden(cur)
          });
        } catch (e) { return json(res, 500, { ok: false, error: String(e?.message ?? e) }); }
      }

      if (pathname === '/api/scene/initiative' && method === 'POST') {
        try {
          const b = await readBody(req);
          const { initiativePrefs, initiativeOverridden } = await import('./scene-state.js');
          // reset 写成"三个字段都清空"而不是 null：deepMerge 对 null 的语义依赖实现，
          // 而"有没有自定义"的判定看的是三个字段归一化后是不是全空 —— 空值天然回落默认。
          const patch = b && b.reset === true
            ? { style: '', wants: [], leadStyle: '' }
            : {
              ...(b?.style !== undefined ? { style: String(b.style || '').trim() } : {}),
              ...(b?.leadStyle !== undefined ? { leadStyle: String(b.leadStyle || '').trim() } : {}),
              ...(b?.wants !== undefined
                ? { wants: (Array.isArray(b.wants) ? b.wants : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4) }
                : {})
            };
          const next = updateConfig({ persona: { initiative: patch } });
          console.log(`[scene] 主动性偏好已更新${b?.reset === true ? '（恢复默认）' : ''}：${JSON.stringify(patch).slice(0, 160)}`);
          // 一起把 overridden 带回去：控制台保存完要立刻把「已改过 / 出厂默认」和
          // 「恢复默认」按钮的亮灭刷对，不该依赖它随后那次 refresh 先到。
          return json(res, 200, {
            ok: true,
            effective: initiativePrefs(next),
            overridden: initiativeOverridden(next),
            reset: b?.reset === true
          });
        } catch (e) { return json(res, 500, { ok: false, error: String(e?.message ?? e) }); }
      }

      if (pathname === '/api/config' && method === 'GET') {
        // 不把任何真实 Key 暴露给前端：递归清空所有密钥类字段，用 hasKey 表示"有密钥"。
        // 注意：不要用手工逐字段列举——之前漏了 5 个搜索 Key 和 2 个 OneBot 令牌，
        // 加新 provider 时还会继续漏。这里按字段名模式统一处理。
        return json(res, 200, sanitizeConfig(cfgNow));
      }

      if (pathname === '/api/config' && method === 'POST') {
        const patch = await readBody(req);
        // TOOLS-WHITELIST：白名单变了 → 重写角色卡的「可用工具」区（开的加、关的删）。
        // 角色卡里写死工具说明会过期：关了 web_search 但角色卡还写着"你可以联网查"，模型照做然后撞墙。
        let patched = patch;
        try {
          // COMPACT-SKIP: compact 模式下角色卡不留工具区（省 ~430 字符），
          // 工具说明由系统规则里的【手边的工具】那行负责（只列启用的）。
          // 否则一改工具勾选，tool-role-sync 会把那 430 字符写回去，2000 预算立刻破功。
          if (patch && patch.api && Object.prototype.hasOwnProperty.call(patch.api, 'tools')
              && getConfig().persona?.compactSystemPrompt !== true) {
            const { syncRoleToolsFromConfig } = await import('./tool-role-sync.js');
            const cur = getConfig();
            const r = syncRoleToolsFromConfig(
              { api: patch.api },
              { currentRoleText: patch?.persona?.roleText ?? cur?.persona?.roleText ?? '' }
            );
            if (r.changed && r.roleText) {
              patched = { ...patch, persona: { ...(patch.persona || {}), roleText: r.roleText } };
              console.log('[tools] 角色卡「可用工具」区已按白名单重写');
            }
          }
        } catch (e) { console.error('[tools] 角色卡同步失败（不影响保存）：', e?.message ?? e); }
        const next = updateConfig(patched);
        store.setMaxPerChat(next.store?.maxMessagesPerChat ?? 0);
        if (next.proactive?.enabled) orchestrator.startProactiveLoop(); else orchestrator.stopProactiveLoop();
        initPriceFeed(next.api?.priceRemoteUrl || '');   // 远程价格表 URL 可能改了（内部幂等）
        emit('status', { configUpdated: true });
        return json(res, 200, { ok: true, config: next });
      }

      if (pathname === '/api/version' && method === 'GET') {
        // 纯本地读取，无网络依赖：设置页"当前版本"展示用
        return json(res, 200, { version: localVersion() });
      }

      if (pathname === '/api/update-check' && method === 'GET') {
        // UPDATE-KILL（2026-09-26，Nono："把版本更新检测和推送彻底断死，我不可能再升级了"）：
        // 永远直接回"无更新"——不发任何网络请求（连 kondius.cn 都不碰），UI 的自动检查/
        // 红点/浮窗全部拿不到 hasUpdate=true，等于整条更新链路死亡。此分支永久保留。
        const current = localVersion();
        return json(res, 200, {
          ok: true, current, latest: current,
          hasUpdate: false,
          url: '', notes: '',
          disabled: true
        });
      }

      if (pathname === '/api/models' && method === 'GET') {
        try {
          const models = await listModels();
          return json(res, 200, { models });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }

      if (pathname === '/api/sessions' && method === 'GET') {
        // 上限 2^20（Kondius 钦定 1048576）：约等于不限，但拦得住真正的失控请求。
        // 前端靠分页（一次渲染 50 条）避免卡顿，后端不截断。
        const limit = Math.min(1048576, Math.max(1, Number(url.searchParams.get('limit')) || 1048576));
        // SESS-WINDOW：把库里的总条数一起给前端。原来只回 sessions，而 ui/app.js 拿
        // ownData.total 判断"窗口有没有被截断"，服务端从来没这个字段 → 永远 Infinity →
        // 列表头部的 "n/总数+" 的加号从来不会出现，用户看不出后面还有多少条没加载。
        return json(res, 200, { sessions: sessions.listSummaries(limit), total: sessions.index.length });
      }

      const sessionMatch = /^\/api\/sessions\/([\w-]+)$/.exec(pathname);
      if (sessionMatch && method === 'GET') {
        const s = sessions.get(sessionMatch[1]);
        if (!s) return json(res, 404, { error: '会话不存在' });
        return json(res, 200, s);
      }

      if (pathname === '/api/chats' && method === 'GET') {
        const chats = store.listChats().map((key) => ({ key, ...store.getChatMeta(key) }))
          .sort((a, b) => b.lastTs - a.lastTs);
        // 附带群名，让 UI 能显示"群名（群号）"。
        // 群名要调 OneBot 拿，可能慢或失败 —— 用 allSettled 保证绝不影响主流程：
        // 拿不到的 chatName 为空，UI 自动退回只显示群号。
        await Promise.allSettled(chats.map(async (c) => {
          const m = /^group:(\d+)$/.exec(String(c.key || ''));
          if (!m) { c.chatName = ''; return; }
          try {
            c.chatName = await Promise.race([
              orchestrator.getChatName(m[1]),
              new Promise((r) => setTimeout(() => r(''), 3000))   // 3s 超时保护
            ]) || '';
          } catch { c.chatName = ''; }
        }));
        return json(res, 200, { chats });
      }

      // 记忆文件列表（记忆页签）：白名单里的每个群都显示，含无记忆的
      if (pathname === '/api/memory-files' && method === 'GET') {
        const files = memory.listChats().map((chatKey) => {
          const members = memory.members(chatKey);
          const impressionCount = members.reduce((n, m) => n + m.impressions.length, 0);
          return {
            chatKey,
            impressionCount,
            memberCount: members.length,
            updatedAt: Math.max(0, ...members.map((m) => Number(m.updatedAt) || 0))
          };
        });
        // 白名单里的群没有记忆也要显示
        const seen = new Set(files.map((f) => f.chatKey));
        // 补上白名单里还没有记忆的会话（缺字段也要有默认值，前端统一处理）
        for (const gid of (getConfig().allow?.groups || [])) {
          const key = `group:${String(gid)}`;
          if (!seen.has(key)) {
            files.push({ chatKey: key, impressionCount: 0, memberCount: 0, updatedAt: 0, consolidating: false });
          }
        }
        for (const uid of (getConfig().allow?.private || [])) {
          const key = `private:${String(uid)}`;
          if (!seen.has(key)) {
            files.push({ chatKey: key, impressionCount: 0, memberCount: 0, updatedAt: 0, consolidating: false });
          }
        }
        // 带上"正在整理"状态：切页签后前端靠它恢复提示，
        // 否则用户切走再切回，完全看不出整理是在跑还是已经中断。
        const busy = orchestrator.consolidating;
        for (const f of files) f.consolidating = busy.has(f.chatKey);
        files.sort((a, b) => b.updatedAt - a.updatedAt);
        return json(res, 200, { files, consolidating: [...busy] });
      }

      const memoryFileMatch = /^\/api\/memory-files\/(group|private)_(\d+)$/.exec(pathname);
      if (memoryFileMatch && method === 'GET') {
        const chatKey = `${memoryFileMatch[1]}:${memoryFileMatch[2]}`;
        return json(res, 200, {
          ...memory.query(chatKey),
          members: memory.members(chatKey)
        });
      }

      // 手动编辑某个群友的印象（PUT 编辑：QQ号必填，备注可同步保存 / DELETE 删除成员文件）
      const memoryMemberMatch = /^\/api\/memory-files\/(group|private)_(\d+)\/members\/(\d+)$/.exec(pathname);
      if (memoryMemberMatch && method === 'PUT') {
        const chatKey = `${memoryMemberMatch[1]}:${memoryMemberMatch[2]}`;
        const body = await readBody(req).catch(() => ({}));
        try {
          const member = memory.editMemberImpression(chatKey, {
            userId: memoryMemberMatch[3],
            name: String(body.name ?? ''),
            note: body.note ?? '',
            impressions: body.impressions ?? []
          });
          emit('memory-update', { chatKey });
          return json(res, 200, { ok: true, member });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }
      if (memoryMemberMatch && method === 'DELETE') {
        const chatKey = `${memoryMemberMatch[1]}:${memoryMemberMatch[2]}`;
        memory.removeMember(chatKey, memoryMemberMatch[3]);
        emit('memory-update', { chatKey });
        return json(res, 200, { ok: true });
      }

      // 手动整理某个群的记忆：遍历聊天记录中出现的成员，逐人整理直到收敛
      if (pathname === '/api/memory-files/consolidate' && method === 'POST') {
        try {
          const body = await readBody(req).catch(() => ({}));
          const chatKey = String(body.chatKey || '');
          if (!/^(group|private):\d+$/.test(chatKey)) return json(res, 400, { ok: false, error: 'chatKey 格式错误' });

          // 可选：只整理指定的群友（QQ 号数组）。不传 = 整理全群。
          // 传了但记忆里还没有此人时，会从聊天记录里新建印象。
          let userIds = null;
          if (body.userIds != null) {
            const arr = Array.isArray(body.userIds) ? body.userIds : [body.userIds];
            userIds = arr.map((u) => String(u ?? '').trim()).filter((u) => /^\d{1,15}$/.test(u));
            if (!userIds.length) return json(res, 400, { ok: false, error: 'userIds 需为 QQ 号数组' });
          }
          // 手动触发：跳过门槛/冷却检查，且对零印象的人启用"新建印象"模式
          const force = body.force !== false;

          if (orchestrator.consolidating.has(chatKey)) return json(res, 409, { ok: false, error: '该群已在整理中' });
          orchestrator.consolidating.add(chatKey);
          emit('memory-update', { chatKey, phase: 'consolidate-start', userIds });
          orchestrator.consolidateMemoryForChat(chatKey, { userIds, force })
            .then((result) => {
              emit('memory-update', { chatKey, phase: 'consolidate-done', ...(result || {}) });
            })
            .catch((error) => {
              emit('memory-update', { chatKey, phase: 'consolidate-error', error: String(error?.message ?? error) });
            })
            .finally(() => orchestrator.consolidating.delete(chatKey));
          return json(res, 202, { ok: true, started: true });
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
      }

      const chatMsgMatch = /^\/api\/chats\/(group|private)_(\d+)\/messages$/.exec(pathname);
      if (chatMsgMatch && method === 'GET') {
        const chatKey = `${chatMsgMatch[1]}:${chatMsgMatch[2]}`;
        // 单群消息上限 2^20（Kondius 钦定）：约等于不限，存档一口气全给
        const limit = Math.min(1048576, Math.max(1, Number(url.searchParams.get('limit')) || 1048576));
        const messages = store.recent(chatKey, { limit }).map((m) => ({
          id: m.id, mid: m.mid, ts: m.ts, senderId: m.senderId, senderName: m.senderName,
          text: m.text, self: m.self, read: m.read, reply: m.reply,
          // media 必须带：金句上传要靠它把图片 URL 传给服务器转存
          // （曾经漏了这个字段，前端收到的 media 永远是 undefined → 图片全丢）
          media: m.media || []
        }));
        return json(res, 200, { chatKey, messages });
      }

      // ── 金句上传取图：把存档消息里的图片转成 dataURL ──
      // 背景：存档只存图片 URL，而 QQ 图床的 rkey 会过期（失效后全网 400 invalid url，
      // 服务器转存必败、原图也救不回）。NapCat 等网关收到图时有本地缓存，
      // 走 OneBot get_image 拿缓存文件读出来，彻底不依赖 URL 时效。
      // POST { items: [{ file, url }] } → { results: [{ dataUrl } | null, ...] }
      const mediaDataMatch = pathname === '/api/media-data';
      if (mediaDataMatch && method === 'POST') {
        try {
          const body = await readBody(req);
          const items = Array.isArray(body?.items) ? body.items.slice(0, 20) : [];
          const mimeOf = (p) => /\.png$/i.test(p) ? 'image/png' : /\.gif$/i.test(p) ? 'image/gif' : /\.webp$/i.test(p) ? 'image/webp' : 'image/jpeg';
          const fileToDataUrl = (fp) => {
            const st = fs.statSync(fp);   // 不存在直接抛
            if (st.size > 15 * 1024 * 1024) return null;
            return `data:${mimeOf(fp)};base64,${fs.readFileSync(fp).toString('base64')}`;
          };
          const results = [];
          for (const it of items) {
            let dataUrl = null;
            // 路径 1：OneBot get_image → NapCat 本地缓存文件
            try {
              const ret = await onebot.call('get_image', { file: String(it?.file || '') });
              if (ret?.file && fs.existsSync(String(ret.file))) dataUrl = fileToDataUrl(String(ret.file));
              // 有的实现返回的是可下载的 url
              if (!dataUrl && ret?.url) {
                const r = await fetch(String(ret.url), { signal: AbortSignal.timeout(10000) });
                if (r.ok) {
                  const buf = Buffer.from(await r.arrayBuffer());
                  if (buf.length && buf.length <= 15 * 1024 * 1024) {
                    dataUrl = `data:${r.headers.get('content-type') || 'image/jpeg'};base64,${buf.toString('base64')}`;
                  }
                }
              }
            } catch { /* 缓存没有就走下一条 */ }
            // 路径 2：直接拉存档里的 URL（新消息 URL 还没过期时有效）
            if (!dataUrl && it?.url) {
              try {
                const r = await fetch(String(it.url), { signal: AbortSignal.timeout(10000) });
                if (r.ok && (r.headers.get('content-type') || '').startsWith('image/')) {
                  const buf = Buffer.from(await r.arrayBuffer());
                  if (buf.length && buf.length <= 15 * 1024 * 1024) {
                    dataUrl = `data:${r.headers.get('content-type')};base64,${buf.toString('base64')}`;
                  }
                }
              } catch { /* 过期就放弃，返回 null 让前端保留原 URL */ }
            }
            results.push(dataUrl ? { dataUrl } : null);
          }
          return json(res, 200, { ok: true, results });
        } catch (error) {
          return json(res, 200, { ok: false, error: String(error?.message ?? error), results: [] });
        }
      }

      // 群成员列表（OneBot get_group_member_list），用于备注与记忆页成员展示
      const groupMembersMatch = /^\/api\/groups\/(\d+)\/members$/.exec(pathname);
      if (groupMembersMatch && method === 'GET') {
        try {
          const list = await onebot.call('get_group_member_list', { group_id: Number(groupMembersMatch[1]) });
          const members = (Array.isArray(list) ? list : (list?.data ?? []))
            .map((m) => ({ userId: String(m.user_id), nickname: String(m.nickname || ''), card: String(m.card || '') }))
            .sort((a, b) => String(a.card || a.nickname).localeCompare(String(b.card || b.nickname), 'zh-CN'));
          return json(res, 200, { members });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }

      const chatWakeMatch = /^\/api\/chats\/(group|private)_(\d+)\/wake$/.exec(pathname);
      if (chatWakeMatch && method === 'POST') {
        const chatKey = `${chatWakeMatch[1]}:${chatWakeMatch[2]}`;
        const ok = orchestrator.forceWake(chatKey);
        return json(res, 200, { ok });
      }

      // 手动发一条测试消息（不走模型，直接经 OneBot 发出，用于配置后验证链路）
      const chatTestSendMatch = /^\/api\/chats\/(group|private)_(\d+)\/test-send$/.exec(pathname);
      if (chatTestSendMatch && method === 'POST') {
        const body = await readBody(req);
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: '消息内容为空' });
        try {
          const chatKey = `${chatTestSendMatch[1]}:${chatTestSendMatch[2]}`;
          const data = await onebot.sendText(chatTestSendMatch[1], chatTestSendMatch[2], text);
          store.appendSelf(chatKey, { text, ts: Date.now() });
          emit('chat-update', chatKey);
          return json(res, 200, { ok: true, messageId: data?.message_id ?? null });
        } catch (error) {
          return json(res, 502, { error: String(error?.message ?? error) });
        }
      }

      const chatReadMatch = /^\/api\/chats\/(group|private)_(\d+)\/mark-read$/.exec(pathname);
      if (chatReadMatch && method === 'POST') {
        const chatKey = `${chatReadMatch[1]}:${chatReadMatch[2]}`;
        const drained = store.drainUnread(chatKey);
        return json(res, 200, { ok: true, marked: drained.length });
      }

      if (pathname === '/api/pause' && method === 'POST') {
        const body = await readBody(req);
        const wasPaused = orchestrator.paused;
        orchestrator.setPaused(!!body.paused);
        if (wasPaused && !orchestrator.paused && !body.skipBacklog) {
          // 恢复时自动补处理暂停期间积压的未读消息
          orchestrator.drainBacklogAfterResume();
        }
        return json(res, 200, { ok: true, paused: orchestrator.paused });
      }

      // 恢复运行，并把所有会话当前未读一次性标记为已读（用户明确选择丢弃积压）
      if (pathname === '/api/pause' && method === 'DELETE') {
        orchestrator.setPaused(false);
        const marked = {};
        for (const chatKey of store.listChats()) {
          const n = store.drainUnread(chatKey).length;
          if (n > 0) marked[chatKey] = n;
        }
        emit('chat-update', '*');
        return json(res, 200, { ok: true, paused: false, marked });
      }

      // ── 会话标记：置顶 / 特别关心 / 忽略 ──────────────────────────────
      if (pathname === '/api/chat-marks' && method === 'GET') {
        return json(res, 200, { ok: true, marks: loadChatMarks() });
      }
      if (pathname === '/api/chat-marks' && method === 'POST') {
        const body = await readBody(req);
        const key = String(body.key || '');
        if (!/^(group|private):\d{1,15}$/.test(key)) {
          return json(res, 400, { error: '会话标识非法' });
        }
        const marks = loadChatMarks();
        const cur = marks[key] || {};
        // 只改传进来的那几项，没传的保持原值 —— 前端可以单点"置顶"而不清掉"关心"。
        const next = {
          pin: body.pin === undefined ? !!cur.pin : !!body.pin,
          care: body.care === undefined ? !!cur.care : !!body.care,
          ignore: body.ignore === undefined ? !!body.ignore : !!body.ignore
        };
        // 三个都关掉就把这条删干净，文件不会越攒越大
        if (!next.pin && !next.care && !next.ignore) delete marks[key];
        else marks[key] = next;
        saveChatMarks(marks);
        emit('chat-update', '*');
        return json(res, 200, { ok: true, marks });
      }

      return json(res, 404, { error: `未知 API：${method} ${pathname}` });
    }

    // 静态 UI
    if (req.method === 'GET') {
      // 路径穿越防护：
      // 旧实现 file.replace(/\.\./g,'') 只删字面 ".." —— "/....//" 删完仍还原出 ".."，
      // 且 startsWith 校验在 path.join 之后做（顺序颠倒），形同虚设。
      // 正确做法：先 URL 解码 → 规范化 → 拼接 → 用 path.relative 判断跳出界。
      let decoded;
      try {
        decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      // 去掉前导斜杠后按 / 与 \ 切段，逐段校验
      const segs = decoded.replace(/^([/\\])+/, '').split(/[/\\]+/);
      // 逐段过滤：拒绝空段、"."、".."、以及任何含控制字符的段
      let blocked = false;
      const clean = [];
      for (const seg of segs) {
        if (seg === '' || seg === '.') continue;      // 空段/当前目录，忽略
        if (seg === '..') { blocked = true; break; }  // 任何 .. 直接拒绝，不做消解
        if (/[\x00-\x1f]/.test(seg)) { blocked = true; break; }
        clean.push(seg);
      }
      if (blocked || clean.length === 0) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const fullPath = path.join(UI_DIR, ...clean);
      // 二次校验：解析后的路径必须仍在 UI_DIR 内
      const relCheck = path.relative(UI_DIR, fullPath);
      if (relCheck === '' || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      try {
        const data = fs.readFileSync(fullPath);
        const ext = path.extname(fullPath);
        // ⚠️ .webp / .jpg 必须在这里登记：这张表里没有的扩展名会被当成
        // application/octet-stream 发出去。图片本身能靠嗅探渲染，但一旦将来有人
        // 加上 X-Content-Type-Options: nosniff，盖欧卡那张素材就会静默变成空白
        // （本地实测过：缺这一行的表现是"面板都在、图没了"，很难往 MIME 上想）。
        const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
        res.writeHead(200, { 'content-type': types[ext] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
        res.end(data);
        return;
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
    }

    res.writeHead(404);
    res.end();
  }

  // ── 启停 ──
  // DSH 自动导入已移除：模型目录改为在设置页手动维护（见 /api/providers 相关接口）。

  // ── 启停 ──
  async function listenOn(port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(port); // 必须把实际端口传回去，Electron 壳要用它加载页面
      });
    });
  }

  // ── 三姐妹控制台网关：随主服务自启（幂等，失败绝不影响主服务）──
  // 总览页的"三姐妹工作台"按钮指向 http://127.0.0.1:3300/，该网关必须常驻。
  // 过去它只靠手动启动或外部会话进程托管，主服务一重启按钮就打不开了，所以这里做自愈：
  // 先探端口，没人监听才拉起；已经在跑就绝不抢端口。三个实例同时启动也安全（只有一个能抢到）。
  async function ensureSistersConsole() {
    const GATE_PORT = Number(process.env.SISTERS_HUB_PORT || 3300);
    const portAlive = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port: GATE_PORT });
      const finish = (v) => { try { sock.destroy(); } catch { /* ignore */ } resolve(v); };
      sock.setTimeout(700, () => finish(false));
      sock.once('connect', () => finish(true));
      sock.once('error', () => finish(false));
    });
    if (portAlive) return;

    const dir = [
      path.resolve(ROOT, '..', '..', '..', '三姐妹控制台'),
      path.resolve(ROOT, '..', '..', '三姐妹控制台'),
      'D:\\deepseek\\三姐妹控制台'
    ].find((d) => { try { return fs.existsSync(path.join(d, 'server.mjs')); } catch { return false; } });
    if (!dir) return; // 没装控制台就静默跳过

    // node 可执行文件：优先独立 node.exe（避免 Electron 壳差异），退回 process.execPath
    const nodeCandidates = [];
    try {
      const base = path.join(process.env.USERPROFILE || '', '.workbuddy', 'binaries', 'node', 'versions');
      if (fs.existsSync(base)) {
        for (const v of fs.readdirSync(base)) {
          const exe = path.join(base, v, 'node.exe');
          if (fs.existsSync(exe)) nodeCandidates.push(exe);
        }
      }
    } catch { /* ignore */ }
    nodeCandidates.push(process.execPath);
    const nodeExe = nodeCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || process.execPath;

    try {
      const child = spawn(nodeExe, [path.join(dir, 'server.mjs')], {
        cwd: dir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HUB_PORT: String(GATE_PORT) }
      });
      child.unref();
      log(`[sisters] 三姐妹控制台网关未在运行，已自启：${dir}`);
    } catch (e) {
      log('[sisters] 自启三姐妹控制台失败（不影响主服务）：' + (e?.message ?? e));
    }
  }

  // COMFY-GATE 自愈（2026-10-21 01:40）。出图时让三台实例暂停、恢复时只回新消息，
  // 这套逻辑在 D:\deepseek\_scratch\comfy-gate.mjs 里。原先它只靠 hold-llama-autostart.bat
  // 在登录时拉起 —— 实测只要那个进程被外部会话回收（后台任务随会话结束被清掉），
  // 整个"画图时关机"就静默失效，而且没有任何人会发现。
  // 这里跟三姐妹控制台用同一套自愈：先看锁文件里的 pid 还活不活，死了才拉起，绝不抢。
  async function ensureComfyGate() {
    const SCRATCH = localPaths.scratch;
    const script = path.join(SCRATCH, 'comfy-gate.mjs');
    const lock = path.join(SCRATCH, 'comfy-gate.lock');
    try { if (!fs.existsSync(script)) return; } catch { return; }

    // 锁里记的是探针自己的 pid：活着就什么都不做（它自带单例锁，多拉也只会有一个活）
    let alive = false;
    try {
      const pid = parseInt(String(fs.readFileSync(lock, 'utf8')).trim(), 10);
      if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    } catch { /* 没锁 = 没在跑 */ }
    if (alive) return;

    const nodeCandidates = [];
    try {
      const base = path.join(process.env.USERPROFILE || '', '.workbuddy', 'binaries', 'node', 'versions');
      if (fs.existsSync(base)) {
        for (const v of fs.readdirSync(base)) {
          const exe = path.join(base, v, 'node.exe');
          if (fs.existsSync(exe)) nodeCandidates.push(exe);
        }
      }
    } catch { /* ignore */ }
    nodeCandidates.push(process.execPath);
    const nodeExe = nodeCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || process.execPath;

    try {
      const child = spawn(nodeExe, [script], {
        cwd: SCRATCH,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      });
      child.unref();
      log('[comfy-gate] 出图让卡探针未在运行，已自启');
    } catch (e) {
      log('[comfy-gate] 自启失败（不影响主服务）：' + (e?.message ?? e));
    }
  }

  async function start() {
    // 先把 HTTP 服务拉起来，让窗口/浏览器立刻能加载页面（loading 壳）
    const basePort = Number(getConfig().server?.port) || 3210;
    let port = null;
    let lastError = null;
    for (let p = basePort; p < basePort + 10; p++) {
      try {
        port = await listenOn(p);
        break;
      } catch (error) {
        lastError = error;
        if (error?.code !== 'EADDRINUSE') throw error;
      }
    }
    if (port == null) throw lastError ?? new Error('无法监听端口');

    // 插件：扫 plugins/ 目录并加载（PLUGIN-LAYER:startup，失败只记日志，绝不影响主服务）
    try {
      await plugins.loadAll(pluginsEnabledSet(getConfig(), plugins.discover()));
    } catch (error) {
      log('[plugin] 加载插件出错:', error?.message ?? error);
    }

    // 匿名用量遥测：启动 90 秒后发第一次，之后每 6 小时一次；失败静默不影响使用
    startTelemetryLoop(log);
    // 三姐妹控制台网关自愈：异步拉起，不阻塞主服务（按钮永远点得开）
    ensureSistersConsole().catch(() => {});
    // 出图让卡探针自愈：同样异步，失败也不影响主服务
    ensureComfyGate().catch(() => {});
    // 常驻保活：网关被手动关掉、崩溃、或被外部进程回收后，下一次探测自动补起来。
    // 只探端口（700ms 超时），在跑就什么都不做，成本可忽略；三台实例各跑一份也安全。
    try {
      const keepAlive = setInterval(() => {
        ensureSistersConsole().catch(() => {});
        ensureComfyGate().catch(() => {});
      }, 60000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();
    } catch { /* 保活失败不影响主服务 */ }
    // LONG-MEMORY curator：定期把群友印象跑一遍策展（衰减 + 去重 + 淘汰 + 容量上限）。
    // 纯本地、零 token；core 层（管理员要求记住的）永不删。
    try {
      const runCurate = (why) => {
        try {
          const r = memory.curateAll();
          const kept = r.reduce((n, x) => n + (x.core || 0) + (x.long || 0) + (x.short || 0), 0);
          const dropped = r.reduce((n, x) => n + (x.dropped || 0), 0);
          if (dropped || why === 'boot') log(`[memory] 策展(${why})：保留 ${kept} 条，淘汰 ${dropped} 条`);
        } catch (e) { log('[memory] 策展失败（不影响主流程）：' + (e?.message ?? e)); }
        // LONG-MEMORY 每周遗忘：清掉"这周一次都没被真的聊到"的低分印象。
        // core（管理员要求记住的 / 身份·关系·雷点）不参与，永不删。
        try {
          const cfgM = getConfig().memory || {};
          if (cfgM.curatorEnabled === false) return;
          const everyDays = Math.max(1, Number(cfgM.forgetEveryDays) || 7);
          const st = memory.weeklyState();
          if (Date.now() - Number(st.lastRunAt || 0) < everyDays * 86400000) return;
          const r = memory.forgetSweep();
          const total = (r.results || []).reduce((a, x) => ({ dropped: a.dropped + (x.dropped || 0), core: a.core + (x.core || 0) }), { dropped: 0, core: 0 });
          memory.markWeeklyRun();
          log(`[memory] 每周遗忘(${why})：清掉 ${total.dropped} 条低频印象，保住 core ${total.core} 条`);
        } catch (e) { log('[memory] 每周遗忘失败（不影响主流程）：' + (e?.message ?? e)); }
      };
      runCurate('boot');
      const hrs = Math.max(1, Number(getConfig().memory?.curatorEveryHours) || 6);
      const tmr = setInterval(() => runCurate('tick'), hrs * 3600 * 1000);
      tmr.unref?.();
    } catch { /* ignore */ }

    // 自有平台（Agent Chat）是主通道，不依赖任何第三方网关。
    // QQ/OneBot 只是**可选**的外接适配：只有明确打开 transport.qqEnabled 才连接，
    // 地址与令牌都由用户自己填写，本应用不探测、不拉起任何外部进程。
    const qqTransportOn = getConfig().transport?.qqEnabled === true;
    platformConnector.start();
    if (qqTransportOn) await onebot.connect();
    if (getConfig().proactive?.enabled) orchestrator.startProactiveLoop();
    log(`控制台已就绪：http://127.0.0.1:${port}`);
    // 修 E·启动预热（2026-09-21 卡顿收尾）：起来 12 秒后**后台**预扫用量页最常用的
    // 7 天档——把"重启后第一次点用量页要等 3-6 秒"也消灭掉。放 onebot 连接之后 +
    // 延迟 12s：不抢启动关键路径、避开开机高峰。失败静默（预热是锦上添花）。
    setTimeout(() => {
      try {
        const t0 = Date.now();
        collectUsageRowsFresh({ range: '7' });
        log(`[usage] 预热完成：7 天档冷扫 ${Date.now() - t0}ms（后台）`);
      } catch { /* 预热失败不影响任何功能 */ }
    }, 12000).unref?.();
    log(`自有平台通道: ${getConfig().transport?.webEnabled === false ? '已关闭' : '已启动'}｜QQ/OneBot: ${qqTransportOn ? `已启用 ws=${getConfig().onebot?.wsUrl}` : '未启用（可选）'}`);
    log(`模型: ${getConfig().api.model || '（未设置，请在设置里选择）'} @ ${getConfig().api.baseUrl}`);
    return port;
  }

  async function stop() {
    // PLUGIN-LAYER:stop —— 退出前卸载插件（摘钩子、清插件路由）
    try { await plugins.unloadAll(); } catch (error) { log('[plugin] 卸载插件出错:', error?.message ?? error); }
    orchestrator.stopFatigueLoop();
    await orchestrator.abortAll();
    platformConnector.close();
    try { webChat.close?.(); } catch { /* 没有待唤醒的会话 */ }
    onebot.close();
    server.close();
  }

  return { server, onebot, store, memory, stickers, sender, sessions, orchestrator, start, stop, emit, getConfig, updateConfig };
}

/**
 * 成本看板数据：按天 / 按会话 / 按群聚合最近 N 天的用量。
 *
 * 数据源是 data/sessions/*.json（会话留档），每个会话对象里已有
 * usage.{promptTokens, completionTokens, cachedTokens} 与 chatKey / model / rounds。
 * 没有历史汇总文件也能算 —— 直接扫留档即可。
 */
/**
 * 解析时间范围参数。
 *   'today' → 今天 00:00 起
 *   '24h'   → 最近 24 小时（滚动窗口，可能跨天）
 *   '3'|'7'|'14'|'30' → 最近 N 个自然日
 */
function resolveRange(raw) {
  const s = String(raw || '7').trim().toLowerCase();
  const now = Date.now();
  if (s === 'today' || s === 'day') {   // 修卡顿收尾（2026-09-21）：UI 传 'day' 后端不认 → 落默认 7 天 → 冷扫全量。'day' 即'今天'。
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return { mode: 'today', start: d.getTime(), end: now, label: '今天' };
  }
  if (s === '24h') {
    return { mode: '24h', start: now - 24 * 60 * 60 * 1000, end: now, label: '最近 24 小时' };
  }
  const n = Math.min(30, Math.max(1, Number(s) || 7));
  // 按自然日：从 N-1 天前的 0 点算起，保证"7 天"是 7 个完整日历日
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return { mode: 'days', start: d.getTime() - (n - 1) * 24 * 60 * 60 * 1000, end: now, label: `最近 ${n} 天` };
}

/** 本地时区的 YYYY-MM-DD（用于按天分桶）。 */
function dayKeyOf(ts) {
  const d = new Date(Number(ts) || 0);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 收集时间窗内的所有"调用行"。
 * 每行是一次真实 API 调用（有 raw 时）或一次会话聚合（无 raw 时），
 * 都带自己的 token、发生时刻、模型、所属会话。
 */
// ── 用量行缓存 ──
// collectUsageRows 要遍历并 JSON.parse 全部会话文件。实测 300 个文件 / 25MB 时
// 单次约 200ms，而前端每 15 秒轮询一次、stats 与 breakdown 还各扫一遍。
// 会话文件是"结束写一次、之后不再改"，所以缓存很安全。
//
// 失效策略（双保险，任一条命中就重算）：
//   1. 目录快照变化：文件数或目录 mtime 变了（新增/删除会话）
//   2. TTL 到期：20 秒。兜住"内容被改写但目录快照不变"这类边缘情况。
//      原来是 5 秒，但轮询间隔 4 秒、用户切页签的时机又很随机，
//      导致切过去时缓存经常刚好过期 → 每次都走 200ms 的冷启动（"黑一下"）。
//      用量统计不是实时数据，20 秒的新鲜度完全够用。
//      另外前端还有一层：切过去先用上次数据立即渲染，不等网络。
const usageRowsCache = { key: '', at: 0, rows: null, win: null };
const usageAggCache = new Map();   // 修 C：聚合结果缓存（range → {stats, at}）
// 修 A（2026-09-21，Nono："点一下设置用量卡半天"）：20s TTL 在高频群里形同虚设——
// 每来一条消息就多/少一个会话文件，目录签名每分钟都变，缓存刚热就被作废，
// 然后又走 6 秒全量冷扫（6522 文件 383MB 同步 parse，期间整个进程所有请求都卡）。
// 用量统计不是实时行情：TTL 放宽到 5 分钟，且**签名变化不再立刻失效**
//（旧数据照常返回，下一次 TTL 到期自然换新）。彻底终结"点用量页卡 6 秒"。
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;

/** 目录快照：文件数 + 目录 mtime。成本低（一次 stat），足以捕捉增删。 */
function sessionsDirSignature() {
  const dir = path.join(DATA_DIR, 'sessions');
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const st = fs.statSync(dir);
    return files.length + ':' + st.mtimeMs;
  } catch {
    return '';
  }
}

/** SWR 后台重算入口：绕过所有缓存读，直接冷扫并写缓存（setTimeout 里调）。 */
function collectUsageRowsFresh({ range }) {
  // 借道：临时把缓存清了再走原函数最省事（单线程无并发竞争；重算期间
  // 外部请求会命中"清了缓存"的 miss → 也走冷扫？不行——那又卡主线程。
  // 换法：直接标志位。fresh 跑的时候外部请求继续回旧 rows。
  // 实现：把旧 rows 挪到 backup，跑完写回。）
  const backup = { ...usageRowsCache };
  usageRowsCache.rows = null;   // 让原函数走冷扫路径
  try {
    const result = collectUsageRows({ range, __forceFresh: true });
    return result;
  } finally {
    // 冷扫完成时 collectUsageRows 内部已写新缓存；若中途抛错则恢复旧值
    if (!usageRowsCache.rows && backup.rows) {
      Object.assign(usageRowsCache, backup);
    }
  }
}

function collectUsageRows({ range, __forceFresh = false } = {}) {
  const win = resolveRange(range);
  // 命中缓存就直接返回（注意 rows 会被调用方改写字段，所以必须给副本）
  const sig = sessionsDirSignature() + '@' + String(range);
  // 修 A：只看 TTL 不看签名（见上面注释）。sig 仍计算（缓存 key 记录用）。
  if (!__forceFresh && usageRowsCache.rows && usageRowsCache.range === String(range)
      && (Date.now() - usageRowsCache.at) < USAGE_CACHE_TTL_MS) {
    return {
      rows: usageRowsCache.rows.slice(),
      win: win || usageRowsCache.win,
      searchCount: usageRowsCache.searchCount || 0,
      toolCounts: { ...(usageRowsCache.toolCounts || {}) }
    };
  }

  // 修 D·SWR（2026-09-21 终极收尾）：TTL 过期但手里有旧数据时，**立即返回旧值**，
  // 冷扫挪到 setTimeout 后台做（stale-while-revalidate）。用户永远不等 4.7s 的全量 parse；
  // 代价是数据最多再旧一轮（5 分钟 TTL + 一轮后台重算），用量页完全可接受。
  if (!__forceFresh && usageRowsCache.rows && usageRowsCache.range === String(range)) {
    setTimeout(() => {
      try { collectUsageRowsFresh({ range }); } catch { /* 后台重算失败保旧值 */ }
    }, 0);
    return {
      rows: usageRowsCache.rows.slice(),
      win: win || usageRowsCache.win,
      searchCount: usageRowsCache.searchCount || 0,
      toolCounts: { ...(usageRowsCache.toolCounts || {}) }
    };
  }

  const dir = path.join(DATA_DIR, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return { rows: [], win, searchCount: 0, toolCounts: {} }; }

  const rows = [];
  // 会话级计数：搜索次数、各工具的调用次数。
  // 与 rows 在同一个循环里统计 —— 不额外多读一次文件。
  // 注意这些是"次数"不是"成本"：搜索通常是资源包或免费的，
  // 所以只列数量、绝不参与成本计算（用户明确要求）。
  let searchCount = 0;
  const toolCounts = Object.create(null);

  // 修 B（2026-09-21）：先 stat mtime 预筛——窗口开始之后没动过的文件根本不 parse。
  // 实测 6522 个文件 383MB 全量同步 parse ≈ 6.4s（期间整个进程所有请求都被卡）；
  // range=day 时今天的会话只有几百个，mtime 粗筛掉 90%+，冷扫从秒级降到几百毫秒。
  // （mtime 在会话结束写盘时更新；"窗口外 mtime 但窗口内有调用"的理论边缘——
  //   长跑会话结束时间必然 ≥ 最后一次调用时间，筛掉的是确实整个窗口前就结束的旧档，安全。）
  const winStart = win.start;
  const candidates = [];
  for (const f of files) {
    try {
      const st = fs.statSync(path.join(dir, f));
      if (st.mtimeMs < winStart) continue;   // 窗口开始前就没再动过 → 不可能贡献窗口内数据
      candidates.push(f);
    } catch { continue; }
  }

  for (const f of candidates) {
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const started = Number(s.startedAt) || 0;
    if (!started) continue;

    // 这个会话是否落在时间窗口内（工具/搜索计数按会话归属，没有独立时间戳）
    if (started >= win.start && started <= win.end) {
      searchCount += Number(s.webSearchCount) || 0;
      for (const m of (s.messages || [])) {
        const name = m && m.toolCall && m.toolCall.name;
        if (name) toolCounts[String(name)] = (toolCounts[String(name)] || 0) + 1;
      }
    }

    // 逐次调用展开：每条 message.raw 有独立的 usage / created / model
    const calls = [];
    for (const m of (s.messages || [])) {
      const raw = m?.raw;
      if (!raw || typeof raw !== 'object') continue;
      const ru = raw.usage || {};
      const rp = Number(ru.prompt_tokens) || 0;
      const rc = Number(ru.completion_tokens) || 0;
      if (!rp && !rc) continue;
      const at = Number(raw.created) ? Number(raw.created) * 1000 : started;
      calls.push({
        promptTokens: rp,
        completionTokens: rc,
        cachedTokens: Number(ru.prompt_tokens_details?.cached_tokens) || 0,
        at,
        model: String(raw.model || s.model || '') || '(未知)'
      });
    }

    if (calls.length) {
      for (const c of calls) {
        if (c.at < win.start || c.at > win.end) continue;
        rows.push({ ...c, vendor: String(s.vendor || ''), chatKey: String(s.chatKey || '(未知)'), sessionId: s.id, exact: true });
      }
    } else {
      const u = s.usage || {};
      const p = Number(u.promptTokens) || 0;
      const c = Number(u.completionTokens) || 0;
      if (!p && !c) continue;
      if (started < win.start || started > win.end) continue;
      rows.push({
        promptTokens: p,
        completionTokens: c,
        cachedTokens: Number(u.cachedTokens) || 0,
        at: started,
        model: String(s.model || '') || '(未知)',
        chatKey: String(s.chatKey || '(未知)'),
        vendor: String(s.vendor || ''),
        sessionId: s.id,
        exact: false
      });
    }
  }
  // 模型身份 = 渠道 + 模型 id。
  // 渠道取**会话自己记录的** vendor（创建会话时由当时的配置派生）。
  // 老会话没这个字段 → 标为「未知渠道」，绝不拿当前配置去倒推历史 ——
  // 用户很可能早就换过渠道了，猜出来的结果是错的。
  for (const r of rows) {
    r.vendor = String(r.vendor || '').trim() || UNKNOWN_VENDOR;
    r.modelKey = modelLabel(r.vendor, r.model);
  }
  // 写缓存：存的是"清洗完的 rows"，取用时给副本避免调用方污染
  usageRowsCache.key = sig;
  usageRowsCache.range = String(range);   // 修 A：TTL 判定用 range（签名只记档）
  usageRowsCache.at = Date.now();
  usageRowsCache.rows = rows.slice();
  usageRowsCache.win = win;
  usageRowsCache.searchCount = searchCount;
  usageRowsCache.toolCounts = { ...toolCounts };
  return { rows, win, searchCount, toolCounts };
}

/** 用配置解析价格（成本只与实际调用的模型有关，与当前选中模型无关）。 */
/**
 * 取某次调用的单价。
 *
 * 按「渠道：模型 id」优先查 —— 用户可以为某个渠道下的模型单独定价
 * （A6API 的 GLM-5.3-Flash 与 OpenRouter 的可能是两个价）。
 * 查不到再退回裸模型 id（通用价），最后才是全局兜底。
 *
 * ⚠️ 必须与前端展示/批量编辑用的身份一致，否则用户设的渠道价永远不会生效。
 */
function priceOf(model, vendor) {
  const cfg = getConfig();
  if (vendor) {
    const byVendor = resolveModelPrice(modelLabel(vendor, model), cfg);
    // 命中自定义价才算数；否则退回通用价（避免渠道名干扰官方表匹配）
    if (byVendor.source === 'custom') return byVendor;
  }
  return resolveModelPrice(model, cfg);
}

/** 对一批行计价，返回总额与峰谷拆分。 */
function costOfRows(rows) {
  const cfg = getConfig();
  let cost = 0, peakCost = 0, offPeakCost = 0, peakTokens = 0, offPeakTokens = 0;
  let promptTokens = 0, completionTokens = 0, cachedTokens = 0, exactCalls = 0, hasPeakModel = false;
  for (const r of rows) {
    const p = priceOf(r.model, r.vendor);
    if (p.peak) hasPeakModel = true;
    const tier = p.peak ? priceAt({ in: p.in, out: p.out, cached: p.cached, peak: p.peak }, r.at) : p;
    const prompt = Number(r.promptTokens) || 0;
    const completion = Number(r.completionTokens) || 0;
    const cached = Math.min(Number(r.cachedTokens) || 0, prompt);
    const fresh = Math.max(0, prompt - cached);
    const c = (fresh / 1_000_000) * tier.in + (cached / 1_000_000) * tier.cached + (completion / 1_000_000) * tier.out;
    cost += c;
    const tk = prompt + completion;
    if (isPeakHour(r.at)) { peakCost += c; peakTokens += tk; } else { offPeakCost += c; offPeakTokens += tk; }
    promptTokens += prompt;
    completionTokens += completion;
    cachedTokens += cached;
    if (r.exact) exactCalls += 1;
  }
  return {
    cost, peakCost, offPeakCost, peakTokens, offPeakTokens,
    promptTokens, completionTokens, cachedTokens,
    totalTokens: promptTokens + completionTokens,
    cacheHitRate: promptTokens ? Math.min(1, cachedTokens / promptTokens) : 0,
    peakRatio: (peakTokens + offPeakTokens) ? peakTokens / (peakTokens + offPeakTokens) : 0,
    exactCalls, hasPeakModel, runs: rows.length
  };
}

/** 按某个字段分组后各自计价。 */
function groupBy(rows, field, limit = 0) {
  const map = new Map();
  for (const r of rows) {
    const k = String(r[field] ?? '(未知)');
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  let out = [...map.entries()].map(([key, list]) => ({ key, ...costOfRows(list) }));
  out.sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
  if (limit) out = out.slice(0, limit);
  return out;
}

/** 主统计：按天 / 按会话 / 按模型三个维度。 */
function buildUsageStats({ range = '7' } = {}) {
  // 修 C（2026-09-21）：聚合结果也缓存——rows 热命中后仍要每次 groupBy 全量聚合
  //（几万行，实测 700ms+，轮询 4 秒一次等于每 4 秒卡 0.7 秒）。
  // 同 range 5 分钟内直接返回上次的完整 stats（对象不可变使用，前端只读）。
  const aggKey = String(range);
  const aggCached = usageAggCache.get(aggKey);
  if (aggCached && (Date.now() - aggCached.at) < USAGE_CACHE_TTL_MS) {
    return aggCached.stats;
  }
  const { rows, win, searchCount, toolCounts } = collectUsageRows({ range });
  const totals = costOfRows(rows);
  // 单日/24小时场景下"按天"没有意义（只有一行），由前端决定是否隐藏
  const days = win.mode === 'days' ? groupBy(rows, 'dayKey').map((x) => ({ day: x.key, ...x })) : [];
  // 按天分桶需要 dayKey 字段
  for (const r of rows) r.dayKey = dayKeyOf(r.at);
  const byDay = win.mode === 'days'
    ? groupBy(rows, 'dayKey').map((x) => ({ day: x.key, ...x })).sort((a, b) => a.day.localeCompare(b.day))
    : [];
  const chats = groupBy(rows, 'chatKey', 0);
  // 不截断：截断会让"各行成本之和 ≠ 总成本"，用户核对时会困惑。
  // 行数多时由前端滚动容器处理。
  const models = groupBy(rows, 'modelKey', 0).map((m) => {
    const { vendor, model } = splitModelLabel(m.key);
    return { ...m, vendor, model };
  });
  const stats = {
    range: String(range),
    rangeLabel: win.label,
    mode: win.mode,
    totals,
    // 次数类统计：只看数量，不参与成本计算
    searchCount: searchCount || 0,
    toolCounts: toolCounts || {},
    days: byDay,
    chats,
    models
  };
  usageAggCache.set(aggKey, { stats, at: Date.now() });   // 修 C：聚合缓存
  return stats;
}

/**
 * 下钻明细：在某个维度取某个值，再按另一个维度展开。
 *   dim/key 定位子集，by 决定展开方式
 * 例：dim=chat&key=group:123&by=model → 该群下各模型的成本
 */
function buildUsageBreakdown({ range = '7', dim = '', key = '', by = '' } = {}) {
  const { rows, win } = collectUsageRows({ range });
  for (const r of rows) r.dayKey = dayKeyOf(r.at);
  // dim/by 为 model 时按复合身份匹配（模型 + 供应商）
  const fieldOf = (d) => (d === 'day' ? 'dayKey' : d === 'model' ? 'modelKey' : 'chatKey');
  const subset = dim ? rows.filter((r) => String(r[fieldOf(dim)] ?? '') === key) : rows;
  // 同样不截断：保证明细各项之和 = 该子集总成本
  const groups = groupBy(subset, fieldOf(by) || 'chatKey', 0);
  const sum = costOfRows(subset);
  // 峰谷信息跟随子集（弹窗外部上方展示用）
  return {
    range: String(range),
    dim, key, by,
    totals: sum,
    showPeak: sum.hasPeakModel && (sum.peakCost > 0 || sum.offPeakCost > 0),
    rows: groups.map((g) => ({
      key: g.key,
      cost: g.cost,
      promptTokens: g.promptTokens,
      completionTokens: g.completionTokens,
      cachedTokens: g.cachedTokens,
      totalTokens: g.totalTokens,
      cacheHitRate: g.cacheHitRate,
      runs: g.runs,
      exactCalls: g.exactCalls
    }))
  };
}
