// quiet-prescreen —— 群聊廉价静默预筛（token 优化波，2026-09-22）
// ═════════════════════════════════════════════════════════════════════════════
// 病灶（实测账本）：最近 300 个会话里 **199 个群聊 noreply**——模型跑了完整一轮
// （prompt ~13k token，缓存命中约一半）最后选择不说话。这 199 轮烧掉 **66% 的
// prompt token**（约 261 万）。"决定不说"这件事本身是贵动作。
//
// 解法：在档位判定（predictTier）说"要响应"之后、调模型**之前**，加一道零 token
// 的廉价预筛——触发批长什么样就注定她不会说话的，直接静默（和预判未命中同路：
// 标记已读、不建会话、不调模型）。
//
// 规则（从 199 个 noreply 样本归纳；每条都是"模型看到也是不说"的特征）：
//   ① 纯杂淡批：触发批全部 ≤2 个有效字（"有吗"/"送花"/"那还行"）且没有一条
//     @她/叫她名字/引用她——插一句杂淡的搭话，模型 92% 的决定都是不说；
//   ② 纯媒体/符号批：全部消息都是 [图片]/[表情]/[红包]/纯符号串（无实质文字）
//     且没点名——看图说话都轮不到她（真被 @ 时 isAtMe 早就该拦下来了）。
//
// 保守护栏（宁可漏筛不误杀——漏筛只是多花一轮 token，误杀是"该回没回"）：
//   · 只对**群聊**生效（私聊必回是家规）；
//   · 批里**有任何一条** @/叫名/引用她 → 不筛（isAtMe 已兜，但双保险）；
//   · 档位判定的 reason 带 topicContinuation（同话题救回）→ 不筛（那是明确的接话）；
//   · R18 场景（immersion 激活）不筛（色色链路不走这里省）；
//   · 总开关 quietPrescreen.enabled（默认 true，false = 回旧行为）。
import { isAtMe } from './prompt.js';
import { readImmersion } from './immersion.js';

export const QUIET_PRESCREEN_DEFAULTS = {
  enabled: true,
  maxFadHit: 3,        // 规则①：单条有效字数上限（≤此值算杂淡；3 = "那还行"档，5 字起交给模型）
  prescreenLog: true   // 命中时打日志（看省了多少轮）
};

/** 有效文本：去掉 [图片]/[表情] 等媒体占位、@、空白后的实质内容。 */
function effectiveText(raw) {
  return String(raw ?? '')
    .replace(/\[图片\]|\[表情\]|\[动画表情\]|\[视频\]|\[语音\]|\[文件\]|\[红包\]|\[引用[^\]]*\]/g, '')
    .replace(/@[^@\s，,]+\s?/g, '')
    .replace(/\s+/g, '')
    .trim();
}

/** 一批消息里有没有"明确冲着她来"的（@/名字/引用回复她）。 */
function batchPointedAtMe(entries, selfNames, selfId) {
  return (entries || []).some((e) => {
    if (!e || e.self) return false;
    const t = String(e?.text ?? '');
    if (isAtMe(t, { selfNickname: (selfNames || []).join('|'), botName: '', selfId })) return true;
    // 引用她的消息（reply 指向她的消息 id 无法本地判，退而求其次：文本里带她的名字）
    return (selfNames || []).some((n) => n && t.includes(n));
  });
}

/**
 * 廉价静默预筛：该不该直接静默（不调模型）。
 * @returns {quiet:boolean, rule:string} quiet=true → 调用方走"标记已读不响应"路径
 */
export function quietPrescreenHit(entries, { chatKey = '', selfNames = [], selfId = '', tierReason = '', cfg = null } = {}) {
  const c = { ...QUIET_PRESCREEN_DEFAULTS, ...((cfg?.orchestrator?.quietPrescreen) || {}) };
  if (c.enabled === false) return { quiet: false, rule: '' };
  // 只筛群聊
  if (!String(chatKey || '').startsWith('group:')) return { quiet: false, rule: '' };
  // 同话题救回的批不筛（那是明确该接的话）
  if (String(tierReason || '').includes('topicContinuation') || String(tierReason || '').includes('同话题')) return { quiet: false, rule: '' };
  const list = (entries || []).filter((e) => e && !e.self);
  if (!list.length) return { quiet: false, rule: '' };
  // 批里有指向她的 → 不筛（双保险，isAtMe 档位层已兜过）
  if (batchPointedAtMe(list, selfNames, selfId)) return { quiet: false, rule: '' };
  // R18 场景不筛（色色链路不该被杂淡预筛误伤）
  try {
    if (readImmersion(String(chatKey))) return { quiet: false, rule: '' };
  } catch { /* 读不到场景标记就继续筛 */ }

  // ① 纯杂淡批：全部 ≤ N 个有效字（媒体占位清空后长度 0 的条目也算"短"——
  //    纯图片+两字杂淡的组合和纯杂淡一样无话可说）
  const maxFad = Math.max(1, Number(c.maxFadHit) || 2);
  const texts = list.map((e) => effectiveText(e?.text));
  if (texts.every((t) => t.length <= maxFad)) {
    return { quiet: true, rule: `fad-batch(${texts.join('/')})` };
  }
  // ② 纯媒体/符号批：全部消息有效文本为空（纯图/纯表情/纯符号）或纯符号
  if (texts.every((t) => {
    if (!t) return true;
    // 纯符号/颜文字/unicode 装饰（无 CJK/字母数字）
    return !/[\u4e00-\u9fff a-zA-Z0-9]/.test(t);
  })) {
    return { quiet: true, rule: 'media-batch' };
  }
  return { quiet: false, rule: '' };
}
