// SELF-TALK-GUARD：治「自问自答 / 抢话 / 废话回复」。
//
// 实测到的成因链（group:1073975400，2026-09-14 19:01~19:02）：
//   ① 她随机命中插了一句「诶？」（tier 3，骰子 4.3%）
//   ② 她这句进了对话尾部 → #inActiveConversation 为真
//   ③ 概率从 4.3% 抬到 inConversationPercent=80%
//   ④ 下一条**任何人的任何话**都极可能再触发她 → 「诶～」
//   ⑤ 回到 ② —— 自我维持，再也停不下来
// 因为触发批里根本没人在跟她说话，旁观者看到的就是「她先问、她又答」。
//
// 设计原则：**不持有可变状态**。所有判据都从 store 的对话尾部现算，
// 于是防抖窗口里反复预判也不会重复计数（这正是上一版想做但会踩的坑）。
import { isAtMe, splitQuotePrefix } from './prompt.js';

export const SELFTALK_DEFAULTS = {
  interjectCooldownMs: 180000,   // 没人搭理时，自言自语之间至少隔 3 分钟
  maxSelfStreak: 2               // 尾部她连发到这么多条 → 必须有人搭话才准再开口
};

// 实义字符：剥掉空白、标点（\p{P}）、符号与 emoji（\p{S}）
export function coreOf(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

// 语气词/叹词单字表：这些字组成的短回复不含信息量
const FILLER_CHARS = new Set([
  '诶', '欸', '啊', '阿', '哦', '噢', '喔', '嗯', '唔', '呃', '咦', '唉', '哎', '呀', '吧',
  '嘛', '呢', '么', '啦', '咯', '喽', '嘞', '哈', '嘻', '嘿', '喂', '哟', '嗷', '草', '靠',
  '切', '啧', '嘶', '呵', '额', '唔'
]);

// 成句的客套/敷衍短句：本身是两个实义字，但不含信息量
const STOCK_FILLER = new Set([
  '在吗', '有吗', '真的', '好的', '好吧', '哈哈', '呵呵', '嘿嘿', '嗯嗯', '哦哦',
  '诶诶', '是哦', '是吧', '对啊', '行吧', '随便', '没说', '什么', '啥啊'
]);

/**
 * 是否「废话回复」：没有信息量的纯语气词/极短句。
 * 注意：**只在没人指名她的时候**才该拿它拦人 ——
 * 有人问她话时，「有吗？」「嗯」都是正常回答。
 *
 * 判据（三条任一）：
 *   ① 剥完标点后没字了（「？」「……」）
 *   ② 只剩 1 个字（「诶」「草」「6」）
 *   ③ 每个字都是语气词（「诶诶」「嗯嗯嗯」），或整体命中客套短句表（「在吗」「有吗」）
 *
 * ⚠️ 不能简单用 `length <= 2` —— 「在的」也是 2 个字，但它是有效回答
 *    （实测踩过：把「在的」误判成废话，整批被吞）。
 */
export function isFillerOnly(text) {
  const core = coreOf(text);
  if (!core.length) return true;                        // ①「？」「……」
  if (core.length <= 1) return true;                    // ②「诶」「草」「6」
  for (const ch of core) if (!FILLER_CHARS.has(ch)) {   // ③ 还有实义字 → 看客套表
    return STOCK_FILLER.has(core);
  }
  return true;                                          // 全是语气词
}

/** 单条消息是不是在叫机器人（@ / 叫名字 / 引用它 / 拍一拍它） */
export function addressesMe(entry, { selfNickname = '', botName = '', selfId = '' } = {}) {
  const text = String(entry?.text ?? '');
  try {
    if (isAtMe(text, { selfNickname, botName, selfId })) return true;
  } catch { /* 工具函数异常不影响判定 */ }
  try {
    const q = splitQuotePrefix(text);
    if (q.quotedMe) return true;
    // QUOTE-BY-NAME（2026-10-29）：splitQuotePrefix 的 quotedMe 只认字面「[引用 你：」，
    // 而群里真实引用带的是名字（「[引用 小柚：早] 嗯」），于是"她被人引用"判不出来 →
    // 被当成没人叫她。这里按自己的名字/昵称补一刀。
    const qn = String(q.quote || '').replace(/^\[引用\s*/, '').replace(/[：:].*$/s, '').trim();
    if (qn) {
      const names = [selfNickname, botName].map((x) => String(x || '').trim()).filter(Boolean);
      if (names.includes(qn)) return true;
      if (selfId && qn === String(selfId)) return true;
    }
  } catch { /* 同上 */ }
  // POKE-ADDRESSED（2026-10-29，实测 mvsa73is 那轮「…唔？是谁…」被自言自语闸吞掉）：
  // 拍一拍是**明确冲她去的**（QQ 只在被拍的人那里显示「拍了拍你」），
  // 可原来只认 @/引用/名字，于是「[拍一拍] xxx 拍了拍你」被判成没人叫她，
  // 她那句「唔？是谁…」当废话丢掉 —— 拍她一下反而没反应，最伤人的一种 bug。
  // 只认「拍了拍你」；「拍了拍自己」是自拍，不算。
  if (/拍了拍你|戳了戳你/.test(text)) return true;
  // 结构化引用：OneBot 的 reply 段
  const r = entry?.reply;
  if (r && selfId !== '' && selfId !== undefined && selfId !== null) {
    const rid = String(r.senderId ?? r.user_id ?? r.userId ?? '');
    if (rid && rid === String(selfId)) return true;
  }
  return false;
}

/** 这一批未读里，有没有人在叫机器人 */
export function isAddressedTo(entries, opts = {}) {
  const list = Array.isArray(entries) ? entries : [];
  return list.some((e) => addressesMe(e, opts));
}

/**
 * 对话是不是「冲着她来的」。
 *
 * 旧判据只看「尾部 4 条里有她自己发的」——她自己插一句就永久为真，
 * 于是把随机概率抬到 80%，形成自我维持。
 * 新判据要求：她最后一条之后，**得有人点名/引用她**，才算真在跟她聊。
 */
export function conversationIsWithMe(tail, opts = {}) {
  const list = Array.isArray(tail) ? tail : [];
  let lastSelf = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i] && list[i].self) { lastSelf = i; break; }
  }
  if (lastSelf < 0) return false;                       // 她还没在这个群说过话
  const after = list.slice(lastSelf + 1).filter((m) => m && !m.self);
  if (!after.length) return false;                      // 她说完没人接话
  return after.some((m) => addressesMe(m, opts));
}

/**
 * 从对话尾部算「自发言状态」——纯函数，想调几次调几次。
 *
 * @returns {{unpromptedStreak:number, lastUnpromptedAt:number, prompted:boolean}}
 *   unpromptedStreak  尾部她连发了几条
 *   lastUnpromptedAt  她最后一条的 ts（仅当那段是"没人叫她"时才有值）
 *   prompted          她最后一条之后／之前那条有没有人在叫她
 */
export function selfTalkStateFrom(tail, opts = {}) {
  const list = (Array.isArray(tail) ? tail : []).filter(Boolean);
  let streak = 0;
  let lastAt = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m.self) {
      streak += 1;
      if (!lastAt) lastAt = Number(m.ts) || 0;
      continue;
    }
    // 撞到别人的第一条消息：它叫不叫她，决定刚才那段算"回答"还是"插话"
    const prompted = addressesMe(m, opts);
    return { unpromptedStreak: prompted ? 0 : streak, lastUnpromptedAt: prompted ? 0 : lastAt, prompted };
  }
  // 整条尾巴全是她自己发的（极端情况）
  return { unpromptedStreak: streak, lastUnpromptedAt: lastAt, prompted: false };
}

/**
 * 自言自语闸。
 *
 * 只在「没被召唤」的档位（tier 3 = 随机命中）上生效 ——
 * 被 @ / 被引用 / 被戳 / 关键词 / 查询指令一律放行，绝不误伤。
 *
 * @returns {{block:boolean, reason:string}}
 */
export function selfTalkRule({
  tier = 0,
  addressed = false,
  unpromptedStreak = 0,
  lastUnpromptedAt = 0,
  now = Date.now(),
  cooldownMs = SELFTALK_DEFAULTS.interjectCooldownMs,
  maxStreak = SELFTALK_DEFAULTS.maxSelfStreak
} = {}) {
  if (addressed) return { block: false, reason: '有人点名' };
  if (Number(tier) !== 3) return { block: false, reason: '非随机插话' };
  if (maxStreak > 0 && Number(unpromptedStreak) >= maxStreak) {
    return { block: true, reason: `已经连发 ${unpromptedStreak} 条没人接，等有人搭话` };
  }
  const gap = now - Number(lastUnpromptedAt || 0);
  if (lastUnpromptedAt && gap < cooldownMs) {
    const left = Math.max(1, Math.ceil((cooldownMs - gap) / 1000));
    return { block: true, reason: `自言自语冷却中（还要 ${left}s）` };
  }
  return { block: false, reason: '可以插一句' };
}

/**
 * 发送前过滤：没人指名她的时候，把纯语气词气泡砍掉。
 * 全批都是废话 → 返回空数组，调用方应该干脆不说话。
 */
export function filterFillerBatch(messages, { addressed = false } = {}) {
  const list = Array.isArray(messages) ? messages : [messages];
  const texts = list.map((m) => String(m ?? '')).filter((t) => t.trim().length);
  if (!texts.length) return [];
  if (addressed) return texts;                          // 人家在跟她说话，短句也算回答
  const kept = texts.filter((t) => !isFillerOnly(t));
  // 只要其中有一条有实质内容就保留；全废话就整批不发
  return kept.length ? kept : [];
}

/** 给日志/会话记录看的一句话描述 */
export function describeSelfTalk(rule) {
  if (!rule) return '';
  return rule.block ? `自言自语闸拦下：${rule.reason}` : '';
}
