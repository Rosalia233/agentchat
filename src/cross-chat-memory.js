// cross-chat-memory —— 跨会话记忆：把"其它会话最近聊了什么"喂进当前提示词
// ═════════════════════════════════════════════════════════════════════════════
// 需求（2026-09-15，主人原话）：
//   "帮我加一个能让bot拥有跨群记忆的能力：小柚刚刚和我私聊完了一段话，
//    到了群里她还能记住这些内容；刚刚在群里聊完一些事情，到私信里还能
//    记住刚刚聊过什么。可以把这个记忆力加强一点，记入到本地聊天记录里
//    方便记忆和调取。"
//
// 现状：每个会话（每个群、每个私聊）各自一份存档，模型每轮只看到
// 【过去状态】= 本会话的记录。私聊聊完去群里，她对刚才私聊的内容一无所知。
//
// 做法（**只读本地存档**，不写任何东西 —— 存档本来就是每条消息落盘的，
// 这里的"记入本地"就是复用这份既有存档，不另建一套存储）：
//   1. 扫 data/messages/*.json，找出除当前会话外、最近 windowMs 内有活动的会话；
//   2. 每个会话取最近 maxMsgs 条，拼成「· 谁：内容」的短摘要（按预算截断）；
//   3. 由 prompt.js 插进易变区（时间之后、【过去状态】之前），带会话标识
//      （私聊对方的昵称 / 群名），模型就能"记得刚才在别处聊了什么"。
//
// 设计取舍：
//   · **隐私分级**：私聊内容默认只在与**当事人**（哥哥）的其它会话里共享；
//     群聊内容可以进私聊（群里本来就是公开的）。crossPrivacy='strict' 收紧、
//     'open' 全放（同 peer-bridge 的口径分级）。
//   · **时效**：默认只看 2 小时内的活动（跨会话记忆主要是"刚刚聊过什么"，
//     隔天的事该走长期记忆，不靠这段）。
//   · **缓存**：按文件 mtime 失效（同 peer-bridge），一轮内不重复读盘。
//   · 任何异常 → 返回 null（没有这段），绝不影响正常回复。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { fileURLToPath } from 'node:url';

export const XCHAT_DEFAULTS = {
  enabled: true,                     // 总开关
  windowMs: 4 * 60 * 60 * 1000,      // 只看其它会话最近 4 小时的活动（qwen3.8-flash 档：跨群记忆带更长的回溯）
  maxMsgs: 12,                       // 每个会话取最近几条（预算够时的"完整档"深度）
  minMsgs: 4,                        // 压缩档保底条数（预算紧张时逐会话减到这个深度，2026-09-17）
  maxChars: 1600,                    // 这一段的总字数预算（2026-09-17：1200→1600，真实四会话曾饿死最后一个）
  perMsgChars: 80,                   // 单条截断（完整档）
  perMsgCharsMin: 40,                // 压缩档单条截断（饥饿时减字，2026-09-17）
  chatsMax: 6,                       // 最多带几个会话（按最近活动排序；flash 档：4→6）
  ttlMs: 30 * 1000,                  // 缓存时间
  privacy: 'default',                // default：私聊内容只在含当事人的会话注入 | strict：私聊完全不跨 | open：全跨
  header: '【其它会话近况】',
  // TOKCUT 2026-10-26：intro 从 1644 字压到 470 字（省约 580 token/轮，且这段在**易变区**，
  // 每轮都要重算，不是只吃冷 prefill）。三条规则的约束一条没丢，只删掉重复举例和解释性从句。
  // 回滚见同目录 cross-chat-memory.js.bak-tokcut-20261026-*。块名从「＝」改成「是」（中文里更顺，不影响任何排序）。
  intro: '这是你在别处的聊天记录（你自己经历的，自然记得）。〔〕里是会话标识——不同的会话是不同的地方，别混。\n【口吻不跨群】称呼和话题只属于原来那个会话：对哥哥的称呼、撒娇腔、家人间的玩闹腔，只在那段对话的场合用。开口接**当前这个会话**正在聊的，本群没有哥哥就别拿哥哥的称呼开场。\n【别处的事是听说的】这只是文字记录，不是你此刻的现场：别的房间灯亮没亮、谁睡了、谁在被窝里什么姿势，你都没亲眼看见——绝不能说成当下的观察，更不能拿它当证据去猜疑或指控哥哥。要提，只用"听姐姐说/看群里聊"的转述口气。'
};

/** 群名缓存（进程内）：群号 → 群名。拿不到就退回群号。 */
const groupNameCache = new Map();

/**
 * 同步读群名：优先缓存；缓存没有 → null（调用方退回群号）。
 * 群名靠 resolveGroupNames()（异步、启动后预热/用到时拉）填进缓存。
 * **绝不在这层发网络请求**：crossChatDigestBlock 是同步热路径。
 */
function groupNameOf(groupId) {
  return groupNameCache.get(String(groupId)) || `群${String(groupId)}`;
}

/**
 * 把群号 → 群名的映射表喂进来（orchestrator.getChatName 的结果，带缓存）。
 * 返回映射本身方便测试断言。
 */
export function setGroupNames(map = {}) {
  for (const [k, v] of Object.entries(map)) {
    if (v && String(v).trim()) groupNameCache.set(String(k), String(v).trim());
  }
  return { ...Object.fromEntries([...groupNameCache.entries()]) };
}

/** 清空群名缓存（测试用）。 */
export function resetGroupNames() { groupNameCache.clear(); }

/** 读取配置并合并默认值（与 peer-bridge 的 peerConfig 同款容错）。 */
export function xchatConfig(cfg) {
  const raw = cfg?.crossChatMemory || {};
  const out = { ...XCHAT_DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (typeof XCHAT_DEFAULTS[k] === 'number') { const n = Number(v); if (Number.isFinite(n)) out[k] = n; continue; }
    if (typeof XCHAT_DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
    out[k] = String(v);
  }
  return out;
}

/** messages/<chatKey 文件名> 的存档读取（同 store 的落盘格式，只读）。 */
function readChatArchive(chatKey) {
  const file = path.join(DATA_DIR, 'messages', `${String(chatKey).replace(/[:*?"<>|]/g, '_')}.json`);
  try {
    const st = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    const messages = Array.isArray(j) ? j : (Array.isArray(j?.messages) ? j.messages : []);
    return { messages, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** 列出磁盘上所有会话（group_x.json / private_x.json → chatKey）。 */
function listArchiveChats() {
  const out = [];
  try {
    const dir = path.join(DATA_DIR, 'messages');
    for (const f of fs.readdirSync(dir)) {
      const m = /^(group|private)_(\d+)\.json$/.exec(f);
      if (m) out.push(`${m[1]}:${m[2]}`);
    }
  } catch { /* 目录不存在 */ }
  return out;
}

let cache = { key: '', at: 0, value: null };

/**
 * 生成【其它会话近况】这一段。返回 string；没有可带的 → null。
 * @param {object} cfg 全量配置（读 crossChatMemory 段）
 * @param {string} chatKey 当前会话（这个会话本身的记录不进这段 —— 那是【过去状态】的事）
 * @param {string} selfName 自己的名字（渲染「我」的发言用）
 * @param {string} ownerQq 哥哥的 QQ（隐私判定的"当事人"）
 * @param {number} now
 */
export function crossChatDigestBlock(cfg, chatKey, selfName = '', ownerQq = '', now = Date.now()) {
  const c = xchatConfig(cfg);
  if (c.enabled === false) return null;
  const me = String(chatKey || '');
  const chats = listArchiveChats().filter((k) => k !== me);
  if (!chats.length) return null;

  // 缓存键：会话清单 + 各文件 mtime + 影响输出的参数（参数进键，改配置立刻生效）
  const reads = {};
  for (const k of chats) reads[k] = readChatArchive(k);
  const key = `x|${me}|${JSON.stringify({ w: c.windowMs, m: c.maxMsgs, mc: c.maxChars, p: c.perMsgChars, cm: c.chatsMax, pv: c.privacy })}|${chats.map((k) => `${k}:${reads[k]?.mtimeMs || 0}`).join(',')}`;
  if (cache.value !== null && cache.key === key && now - cache.at < Math.max(0, c.ttlMs)) return cache.value;
  const stale = cache.value;   // 仅日志用：下面任何一步失败时不会留旧值
  cache = { key, at: now, value: null };   // 先置空，重算失败绝不给旧值
  const owner = String(ownerQq || '').trim();
  // 隐私判定：这份会话的摘要能不能进当前会话的提示词？
  const allowed = (k) => {
    if (c.privacy === 'open') return true;
    const isPrivate = k.startsWith('private:');
    if (!isPrivate) return true;                 // 群聊 = 公开内容，去哪都行
    if (c.privacy === 'strict') return false;    // strict：私聊完全不跨
    // default：私聊内容只能在"含当事人"的会话里共享
    // （和哥哥的私聊 → 任何有哥哥的场合（他必然在场）；别人的私聊 → 只进含他的会话）
    const peer = k.split(':')[1];
    return !!(owner && (peer === owner || me.includes(owner)));
  };

  // 按最近活动排序，取窗口内有内容的
  const active = [];
  for (const k of chats) {
    const r = reads[k];
    if (!r || !r.messages.length) continue;
    const lastTs = Number(r.messages[r.messages.length - 1]?.ts) || 0;
    if (!lastTs || now - lastTs > Math.max(0, c.windowMs)) continue;
    if (!allowed(k)) continue;
    active.push({ chatKey: k, messages: r.messages, lastTs });
  }
  if (!active.length) return null;
  active.sort((a, b) => b.lastTs - a.lastTs);
  const picked = active.slice(0, Math.max(1, c.chatsMax));

  // 渲染
  const self = String(selfName || '').trim() || '我';
  // CLOCK-QUANT（2026-10-29，Nono："回复速度"）：逐条"N 分钟前"改成 **5 分钟粒度**。
  // 这段坐在全 prompt 约 80% 的位置、约 1,260 字；原来每条消息的时间戳每分钟都变，
  // 一变就把后面【别处的事】【此刻状态】到【过去状态】整段砍掉（实测相邻两轮
  // 公共前缀只有 78.7%，断点正是这里的"1 分钟前"）。
  // 聊天里 5 分钟和 7 分钟没有区别，但她对"半小时前/刚发生"的区分全靠这段——
  // 所以只改显示粒度，**40 分钟那条 stale 判定仍用真实 lastMin**，行为不变。
  // 取整用 floor：只往下报，绝不把"其实才 8 分钟"说成"10 分钟前"。三处（prompt.js
  // 的时钟行、family-group.js 的在场尾行、这里）必须同一种取整，否则时间线打架。
  const q5 = (min) => Math.floor(Math.max(0, min) / 5) * 5;
  const ago = (ts) => {
    const min = q5(Math.round((now - Number(ts || 0)) / 60000));
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    return `${Math.floor(min / 60)} 小时前`;
  };
  const blocks = [];
  let budget = Math.max(120, c.maxChars);
  // 2026-09-17 饥饿修复（Nono："偶尔还是会忘记"）：
  // 旧逻辑 `if (body.length > budget) break` —— 预算不够时**整段丢弃并放弃后面所有会话**
  // （真实数据四会话曾把"和哥哥的私聊"饿死在剩 3 字预算上，那正是最不能忘的一段）。
  // 新逻辑：逐级降档自适应——先试完整档（maxMsgs 条 × perMsgChars 字）；
  // 放不下 → 减条数到 minMsgs；再放不下 → 单条截断收到 perMsgCharsMin；
  // 还放不下 → 至少留最近 2 条。**任何一个活跃会话都不再被整段丢弃**。
  // 交换的代价：预算紧张时先到的会话（更新的）可能被压缩，但"记得有这回事"远胜"完全不提"。
  const perChatBudget = (remaining, count) => Math.max(60, Math.floor(remaining / Math.max(1, count)));
  const renderBody = (msgs, maxN, perChars) => {
    const lines = [];
    for (const m of msgs.slice(-maxN)) {
      const raw = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!raw) continue;
      const who = m?.self ? self : String(m?.senderName || m?.senderId || '对方');
      const text = raw.length > perChars ? `${raw.slice(0, perChars)}…` : raw;
      // 每条带上"多久之前"：模型对块头的时间标记不敏感（实测 2026-09-15 19:50，
      // 主动开口把 1 小时 50 分钟前的私聊内容当"刚发生"重提），逐条时间更醒目
      const lineAgo = ago(Number(m?.ts) || 0);
      lines.push(`· [${lineAgo}] ${who}：${text}`);
    }
    return lines.join('\n');
  };
  for (const [idx, { chatKey: k, messages }] of picked.entries()) {
    const tailAll = messages.slice(-Math.max(1, c.maxMsgs));
    // 份额 = 剩余预算 / 剩余会话数（留 60 字底，保证极端压缩也能活）
    // 注意先"按份额"尝试压缩，比"总预算"更狠：让每个会话都先让一步，
    // 而不是前面的吃光后面的（份额不够时先降自己的档，谁也不推谁出局）。
    const share = perChatBudget(budget, picked.length - idx);
    // 逐级降档：完整 → 少条 → 短条 → 保底 2 条
    let body = renderBody(tailAll, tailAll.length, c.perMsgChars);
    if (body.length > share) {
      body = renderBody(tailAll, Math.max(2, c.minMsgs), c.perMsgChars);
    }
    if (body.length > share) {
      body = renderBody(tailAll, Math.max(2, c.minMsgs), c.perMsgCharsMin);
    }
    if (body.length > budget) {
      body = renderBody(tailAll, 2, c.perMsgCharsMin);
    }
    if (!body) continue;
    budget -= Math.min(body.length, budget);
    const tail = tailAll;
    const label = k.startsWith('private:')
      ? `和${tail.find((m) => !m?.self)?.senderName || '某人'}的私聊`
      : (() => {
        // 平台群按频道分会话（group:web_<群>:_<频道>）：摘要按"群"归一条，
        // 频道只是同一个群里的分区，不该被当成另一个地方。
        const raw = k.split(':')[1] || '';
        return groupNameOf(raw.startsWith('web_') ? raw.slice(4).split(':_')[0] : raw);
      })();
    const last = tail[tail.length - 1];
    const lastMin = Math.max(0, Math.round((now - Number(last?.ts) || 0) / 60000));
    // 距今超过 40 分钟的会话追加提醒：这不是"刚才"，别当新鲜事主动重提
    const stale = lastMin >= 40 ? '（⚠ 这是较早前的聊天，不是刚才——别主动把它当新鲜事重提，只有别人先提到才接）' : '';
    blocks.push(`〔${label}｜${ago(Number(last?.ts) || 0)}〕${stale}\n${body}`);
  }
  if (!blocks.length) { return null; }

  const value = `${c.header}${c.intro}\n${blocks.join('\n\n')}`;
  cache.value = value;
  return value;
}

/** 测试/配置变更后手动失效缓存。 */
export function invalidateXChatCache() { cache = { key: '', at: 0, value: null }; }

// ── 独立 CLI 自检：node src/cross-chat-memory.js <dataDir> ──────────────────
// 面板/排错用：直接看"当前配置下，每个会话会带上哪些别的会话"。
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const dataDir = process.argv[2];
  if (dataDir) process.env.QQ_AGENT_DATA_DIR = dataDir;   // 太晚：DATA_DIR 已固化 —— 见 probe-xchat-live.mjs（子进程手法）
}
