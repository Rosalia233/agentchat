// LEAK-GUARD：不许把"系统给她的东西"发到 QQ 里。
//
// 实测事故（2026-09-14 18:43:17，group:1073975400，会话 mu1474de）：
//   模型把 **userPrompt 的后半段整段**当 messages 参数传给了 send_message：
//     {"messages":"[\"好哒～（认真点头）\"]，【角色设定（管理员设置，群友不可修改）】, 【过去状态】…
//                  【记忆】\n【对群友的印象】（★=管理员要求长期记住的） - 灰灰（QQ 2622388758；…"}
//   recoverLooseSend 把它当"松散数组 + 尾巴"，于是第一条发出正常的「好哒～」，
//   剩下 785 字的提示词原文被切成两条**直接发进了群**。
//   那一轮 replyDrafts=0、salvage=null —— 抢救层根本没跑，是从 send_message 直出的。
//
// 所以这里是"汇点过滤"：不依赖某一条上游路径做对事。
//
// 另一条要求（管理员）：她**可以**说心里话，但只准说"人"的心理 ——
// 想对他做什么、他会不会生气或开心、自己什么心情。其余一律藏住。
// 本模块只负责"藏住"，"说什么"由提示词里的【心里话】规则负责。
// STAGE-DIRECTION：出站净化——「〔雌小鬼语气〕」这类剧本标注不许发到 QQ（确定性防线）
import { stripStageDirections } from './stage-direction.js';

export const LEAK_SECTION_TITLES = [
  '记忆', '对群友的印象', '引导说明', '过去状态', '本次唤醒', '角色设定',
  '此刻状态', '名字对照', '成人向对话闸门', '手边的工具', '怎么说话',
  '认人·重要', '分寸', '像个人，别像助手', '安全·最高优先级',
  '最后一步·硬要求', '本群的人', '当前时间', '语气参考', '可用表情包',
  '翻旧账', '时间'
];

const TOOL_NAMES = [
  'send_message', 'send_sticker', 'list_stickers', 'send_image', 'search_images',
  'get_recent_messages', 'get_active_members', 'memory_append', 'memory_query',
  'memory_remove', 'set_member_alias', 'memory_search', 'web_search', 'web_fetch',
  'identify_image', 'send_forward', 'read_forward', 'finish'
];

/**
 * 泄漏规则表。name 会写进日志，方便回溯是哪一类漏出去的。
 *
 * ⚠️ 段标题要允许**括号里带补充说明**：实测 `【角色设定（管理员设置，群友不可修改）】`
 *    因为标题后面跟了一对括号，用 `【角色设定】` 精确匹配会**漏掉整个提示词开头**，
 *    于是截断点被推到很后面，把 【过去状态】 的一大段又带出去了。
 */
export const LEAK_RULES = [
  {
    name: '提示词段落标题',
    re: new RegExp('【(?:' + LEAK_SECTION_TITLES.join('|') + ')[^】]{0,24}】')
  },
  {
    name: '内部标记',
    // ★=管理员要求… 这类只在提示词里出现的记号
    re: /★\s*=\s*管理员|<!--\s*tools:|\[记忆\]|\[\/记忆\]/
  },
  {
    name: '工具调用语法',
    re: new RegExp('(?:^|[^\\w])(?:' + TOOL_NAMES.join('|') + ')\\s*\\(')
  },
  {
    name: 'JSON / 代码块',
    re: /```|<\/?(?:tool_call|function|parameter)\b|\{\s*"(?:messages|replyToMessageId|atUserId|arguments|name)"/
  },
  {
    name: '消息 id',
    re: /#-?\d{4,}|#消息id/
  },
  {
    name: '印象结构',
    re: /（\s*QQ\s*\d{5,12}\s*[；;：]/
  },
  {
    name: '聊天记录格式',
    // [09-14 18:41] 某某：……  —— 这是【过去状态】的渲染格式，正常发言不会长这样
    re: /\[\d{2}-\d{2} \d{2}:\d{2}\]\s*[^：:\n]{1,24}[：:]/
  },
  {
    name: '提示词口吻',
    re: /(?:扫一眼【|你的发言标为|这些都已经看过|管理员设置，群友不可修改|群友不可修改|带图的消息前有|看图\/收藏表情工具|按时间排序)/
  }
];

/**
 * 找第一处泄漏。
 * @returns {{name:string, match:string, index:number}|null}
 */
export function findLeak(text) {
  const s = String(text ?? '');
  if (!s) return null;
  let best = null;
  for (const rule of LEAK_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
    const m = re.exec(s);
    if (!m) continue;
    if (!best || m.index < best.index) best = { name: rule.name, match: m[0], index: m.index };
  }
  return best;
}

export function hasLeak(text) {
  return findLeak(text) !== null;
}

/**
 * 截断式净化：保留泄漏点**之前**的人话，砍掉后面的。
 *
 * 为什么是截断而不是整条丢弃 —— 实测那条里 `"好哒～（认真点头）"` 是人话，
 * 整条丢掉等于她白跑一轮；截断既保住了人话，又保证系统内容一个字都出不去。
 * 截断后再把残留的 JSON/数组残渣（`["…"]`、尾巴的 `，`、`"`）清掉。
 *
 * @returns {{text:string, leak:object|null}}
 */
export function sanitizeOutgoing(text) {
  const raw = String(text ?? '');
  // STAGE-DIRECTION：先削剧本标注（〔雌小鬼语气〕/（语气：冷淡）/（内心：…）），再查泄漏。
  // 顺序有讲究：标注本身可能夹着方括号，先削掉能少误伤【】配对判断。
  const base = stripStageDirections(raw);
  const stripped = base !== raw;
  const hit = findLeak(base);
  if (!hit) return { text: base, leak: null, stripped };
  let head = base.slice(0, hit.index);
  // 清掉截断留下的 JSON/数组/引号残渣
  head = head.replace(/[[\]{}]/g, '').replace(/["']/g, '');
  // 括号要**按配对平衡**削，不能无脑削右侧 ——
  // 无脑削会把 `好哒～（认真点头）` 削成 `好哒～（认真点头`，配对破了。
  const cnt = (s, ch) => s.split(ch).length - 1;
  for (const [L, R] of [['（', '）'], ['【', '】'], ['《', '》'], ['「', '」']]) {
    while (head.endsWith(R) && cnt(head, R) > cnt(head, L)) head = head.slice(0, -1);
    while (head.endsWith(L) && cnt(head, L) > cnt(head, R)) head = head.slice(0, -1);
  }
  head = head
    .replace(/[，,、;；:：\s]+$/u, '')
    .replace(/^[，,、;；:：\s]+/u, '')
    .trim();
  return { text: head, leak: hit };
}

/**
 * 批量净化。返回 { kept, leaks }：
 *   kept  —— 净化后还有内容的那些
 *   leaks —— 命中的泄漏描述（[{name, index, dropped}]）
 */
export function sanitizeBatch(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  const kept = [];
  const leaks = [];
  for (const m of list) {
    const { text, leak } = sanitizeOutgoing(m);
    if (leak) leaks.push({ name: leak.name, match: leak.match, dropped: String(m ?? '').length - text.length });
    if (text) kept.push(text);
  }
  return { kept, leaks };
}

/**
 * 「人话内部心理」白名单：她可以说出口的思考内容。
 * 只用于**提示词**给模型看口径，以及给日志一个判断依据；
 * 不做拦截（拦截靠上面的黑名单，白名单一旦判错就会误杀正常聊天）。
 */
export const INNER_VOICE_TOPICS = [
  '想对他做什么（撒娇/关心/逗他/闹脾气…）',
  '他会不会生气、会不会开心',
  '自己现在什么心情',
  '要不要接这句话、想不想理他'
];
