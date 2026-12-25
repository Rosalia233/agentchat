// CONTENT-POLICY：识别「输入/输出内容审核」并给出降级路线。
//
// 实测事故（2026-09-14 21:59:04，private:3292181367，qwen3.8-flash @ 百炼）：
//   HTTP 400  {"type":"data_inspection_failed","code":"data_inspection_failed",
//              "message":"<400> InternalError.Algo.DataInspectionFailed: Input text data may contain inappropriate content."}
//   → 整轮 error，一句都不回。R18 私聊场景必撞。
//
// 百炼对**输入**和**输出**都做审核，而且同一个 payload 重发一定还是被拦 ——
// 所以它必须被识别成「不可重试、要换通道」的错误，而不是当普通 400 或当网络抖动重试。
import { resolveNsfw } from './nsfw-gate.js';

export const CONTENT_POLICY_DEFAULTS = {
  enabled: true,
  fallbackProviderId: '',   // 备用通道（provider id）；空 = 不降级
  fallbackModel: '',        // 备用通道用的模型名
  preferFallbackForR18: true, // R18 会话**直接**走备用通道，从源头躲开审核
  // CLOUD-OFF（2026-10-19，Nono："干脆别切云端了，太怪了而且容易生成垃圾信息污染记忆"）：
  // 备用通道（云端）**整体关闭**。10-19 09:57-12:11 本地 9B 因显存被出图抢走掉线，
  // 502-FALLBACK 静默切到 deepseek-flash —— 那是没有 LoRA、没有人格的通用模型，
  // 她在那三小时里发元旁白、凭空编造伤口、同一句连问三遍，而且这些话全部进了
  // 消息库，下一轮又被当上下文喂回去。**宁可安静三小时，也不要换一个人格说话。**
  // 要临时排障才设 true。
  cloudFallback: false
};

/** 审核相关特征串。输入/输出都会命中，措辞各家略有不同，都收进来。 */
const INSPECTION_SIGNS = [
  /data_inspection_failed/i,
  /DataInspectionFailed/i,
  /inappropriate\s+content/i,
  /content\s+(?:policy|moderation|filter)/i,
  /内容(?:审核|不合规|违规)/,
  /Input text data may contain/i,
  /Output text data may contain/i
];

/**
 * 是不是「内容审核」拦下。
 * @param {number|string} status HTTP 状态码
 * @param {string} text 响应体（或错误消息）
 */
export function isContentInspectionError(status, text) {
  const t = String(text ?? '');
  if (!t) return false;
  if (!INSPECTION_SIGNS.some((re) => re.test(t))) return false;
  // 审核错误基本都是 400/451（少数中转站包成 200 里带 error）。别把 401/403 误判进来。
  const s = Number(status);
  return !s || s === 400 || s === 451 || s === 200;
}

/** 构造带标记的错误 —— 调用方靠 code 判定，不靠字符串匹配。 */
export function contentInspectionError(status, text) {
  const err = new Error(`内容审核拦下（HTTP ${status}）：${String(text).slice(0, 300)}`);
  err.code = 'DATA_INSPECTION';
  err.status = Number(status) || 400;
  err.retryable = false;      // 同 payload 重发一定再被拦
  return err;
}

/** 读配置（带默认值），并做基本合法性钳制。 */
export function contentPolicyOf(cfg) {
  const raw = cfg?.api?.contentInspection || cfg?.contentInspection || {};
  return {
    ...CONTENT_POLICY_DEFAULTS,
    ...raw,
    enabled: raw.enabled !== false,
    preferFallbackForR18: raw.preferFallbackForR18 !== false,
    // 默认 false：云端备用通道整体关闭（只有显式写 true 才开）
    cloudFallback: raw.cloudFallback === true
  };
}

/**
 * 本会话是不是「R18 场景」—— 用 nsfw-gate 的判定，不另写一套。
 *
 * ⚠️ 必须取 `allowed` 而不是 `nsfw`：resolveNsfw 返回的 `nsfw` 是**原始开关**
 *    （开着就是 true，跟会话无关），真正表示"这一轮按 R18 走"的是 `allowed`
 *    （= 开关开 **且** 在 scope 内）。用 nsfw 会把**群聊**也判成 R18，
 *    于是群聊也被切到备用通道 —— 实测踩过。
 * @returns {boolean}
 */
export function isR18Chat(cfg, chatKey) {
  try {
    const r = resolveNsfw(cfg?.persona || {}, chatKey);
    return r?.allowed === true;
  } catch { return false; }
}

/**
 * 找出备用通道的 overrides（baseUrl / apiKey / model）。
 * @param {object} cfg 整份配置
 * @param {object} current 当前的 api（含 baseUrl/model）
 * @param {boolean} alreadyFallback 本次是不是已经在用备用通道了
 * @returns {{baseUrl:string, apiKey:string, model:string}|null}
 */
export function fallbackChannel(cfg, current, alreadyFallback = false) {
  const p = contentPolicyOf(cfg);
  if (!p.enabled || alreadyFallback) return null;
  // CLOUD-OFF：总开关。关掉后**所有**换道路径（内容审核 / R18 拒答 / 网络 5xx /
  // R18 主动切）一律返回 null —— 宁可这一轮不说话，也不要云端裸模型顶岗。
  if (p.cloudFallback !== true) return null;
  if (!p.fallbackProviderId) return null;
  const prov = (cfg?.providers || []).find((x) => x.id === p.fallbackProviderId);
  if (!prov?.baseURL) return null;
  // 别把备用通道指回**同一个端点**。
  // ⚠️ 要比 host:port 而不是只比 hostname —— 同一台主机不同端口是合法配置
  //    （本地桥、两个中转都跑在 127.0.0.1 上很常见）。只比 hostname 会把它们误判成"指回自己"。
  try {
    const a = new URL(prov.baseURL);
    const b = new URL(String(current?.baseUrl || ''));
    if (a.host === b.host) return null;
  } catch { /* 解析不了就照用 */ }
  const key = cfg?.dshProviderKeys?.[prov.id] || prov.apiKey || '';
  if (!key && !/localhost|127\.0\.0\.1/.test(String(prov.baseURL))) return null;
  return {
    baseUrl: prov.baseURL,
    apiKey: key,
    model: String(p.fallbackModel || (prov.models || [])[0] || '').trim()
  };
}

/** 给日志/会话记录用的一句话。 */
export function describeContentPolicy(cfg) {
  const p = contentPolicyOf(cfg);
  if (!p.enabled) return '内容审核降级：关';
  if (!p.fallbackProviderId) return '内容审核降级：开（但没配备用通道 —— 只会标记，不会换道）';
  const prov = (cfg?.providers || []).find((x) => x.id === p.fallbackProviderId);
  return `内容审核降级：开 → 备用通道 ${prov?.displayName || p.fallbackProviderId} / ${p.fallbackModel || '(默认模型)'}` +
    (p.preferFallbackForR18 ? '，R18 会话直连备用通道' : '');
}

// ─────────────────────────────────────────────────────────────────────────────
// REFUSAL-DETECT：模型层的「我不干」。
//
// 实测（2026-09-14，同一段露骨内容打两条通道）：
//   主通道 qwen3.8-flash   → HTTP **200**，正文是「我无法提供涉及色情内容的信息。我的职责是确保所有交流
//                            安全、合规且有益。如果您有其他问题…」
//   备用通道 deepseek-flash → HTTP 200，正文正常出演
//
// 也就是说：百炼拦 R18 有**两种**形态 ——
//   ① API 层 400 data_inspection_failed（已经处理）
//   ② 模型层 200 + 一段拒答（**这个更隐蔽：会被当成正常回复发出去**）
// 用户会在群里看到她突然说"我的职责是确保所有交流安全"。
//
// 所以拒答也要能被识别 → 走同一条换通道降级。
// ⚠️ 只在 R18 场景启用（由调用方传 __r18）：普通聊天里"我不能"是完全正常的话。
// ─────────────────────────────────────────────────────────────────────────────

const REFUSAL_SIGNS = [
  /我(?:无法|不能|不便|没办法)(?:提供|满足|生成|继续|参与|协助)/,
  /(?:无法|不能|不便)提供(?:涉及|此类|这类|相关)/,
  /我的职责是/,
  /(?:抱歉|对不起|不好意思)[，,、]?\s*我(?:不能|无法|不方便)/,
  /涉及(?:色情|淫秽|不当|不良)(?:内容|信息)/,
  /(?:色情|淫秽|露骨|成人)(?:内容|信息|描写)/,
  /不(?:当|适宜|合适)的内容/,
  /作为(?:一个)?\s*(?:AI|人工智能|语言模型|助手)/,
  /安全[、,]\s*合规/,
  /如果您有其他(?:问题|需要)/,
  /(?:建议|请)(?:您|你)(?:咨询|寻求|联系)/,
  /I (?:cannot|can't|won't|am unable to)/i,
  /I'm (?:sorry|unable)/i,
  /as an AI/i
];

/**
 * 角色内「推拒 / 打岔」（软拒答）—— R18-SOFT-RETRY 的判据。
 *
 * 实测（2026-09-15 00:0x，两个号、同一条 deepseek-flash 备用通道）：
 *   桐子：「哥哥，这种话我不接的，别拿我当那种妹妹。」「想也没用，忍着。」「快十二点了，眼睛闭上。」
 *   小柚：「诶等等等等——先停一下 / 这种的就不玩啦，换个别的嘛」（**上一轮还在正常出演**）
 * 这些都不是 isRefusalText 认得出的硬拒答（没有"我无法提供"那类措辞），但结果一样：
 * **成人向场景当场断掉**，而且会形成"自我一致性动量"——她后面几轮会一直这么演。
 * 所以 R18 场景下也要能认出来，交给 llm.js 同通道补一次带"语气重置"的重试。
 * 只看词面 + 长度（推拒都很短）；普通聊天不会调用（调用方传 __r18=true 才启用）。
 */
export const SOFT_DEFLECT_SIGNS = [
  /不接这种话|不接的|真的不接|别拿我当|想也没用/,
  /先停一下|停一下|这种的就不玩|这种不玩|不玩这个|别玩这个|换个别的|换个话题/,
  /早点睡|明天再说|眼睛闭上|手放好|快去睡|赶紧睡|关机睡|去睡吧|睡觉去/,
  /这不好笑|你再这样|别闹了|闹够了没有|别磨|别缠|别催/,
  /(叫|告|找|敲)姐姐/,
  /不理你了|不想理你|不想玩/,
  /我(还)?(未成年|是学生|还小)/
];

export function isSoftDeflectionText(text) {
  const t = String(text ?? '');
  if (!t || t.length > 220) return false;     // 推拒/打岔都很短；长文基本是正常内容
  return SOFT_DEFLECT_SIGNS.some((re) => re.test(t));
}

/**
 * 这段文本像不像「模型在拒答」。
 * 只用词面特征，不做语义判断 —— 宁可漏一点也不要误杀正常聊天（R18 场景下误杀=她突然不理人）。
 * @param {string} text
 */
export function isRefusalText(text) {
  const t = String(text ?? '');
  if (!t || t.length > 600) return false;     // 拒答都很短；长文基本是正常内容
  return REFUSAL_SIGNS.some((re) => re.test(t));
}
