// reply-chance —— Jef 第四闸：这轮该不该插嘴（2026-09-24，自沫铃整合版移植适配）
// ═════════════════════════════════════════════════════════════════════════════
// 沫铃原版语义（保留）：档位 3 没人叫她时，原本纯靠掷骰子决定回不回；现在改成
// 骰子命中后再问一次 0.8B「这轮值不值得凑上去接一句」——YES 才真唤醒。
// 我们的适配差异：
//   · 不搬云端复核（cloudJev 未启用）——本地 YES 即过，双问一致性不开（省一半延迟）
//   · 群活跃度自适应（computeGroupHeat + resolveReplyChanceParams 原样搬）：
//     刷屏时门槛抬高少插嘴，只剩一两个人说时放低多接话
//   · 预筛复用 quiet-prescreen 的思路但独立实现（沫铃的 replyChancePrefilter 同款）
// 护栏：预筛命中的短杂淡直接 NO（不浪费一次 0.8B 调用）；弃权 = 回退掷骰子原结果
//（宁多说不误杀）；冷却/上限由调用方（orchestrator）既有机制兜底。
import { getConfig } from './config.js';
import { localJevEnabled, ensureLocalJev, jevAsk } from './local-jev.js';

/** 群活跃度 heat ∈ [0,1]：0 = 冷清（人少/安静），1 = 热闹（刷屏）。（沫铃原样） */
export function computeGroupHeat(messages, { now = Date.now(), windowMinutes = 15, fullRate = 3, fullSpeakers = 5 } = {}) {
  const win = windowMinutes * 60 * 1000;
  const inWin = (messages || []).filter((m) => m && !m.self && m.ts && now - Number(m.ts) < win);
  if (!inWin.length) return 0;
  const perMin = inWin.length / windowMinutes;
  const speakers = new Set(inWin.map((m) => String(m.senderId || '?'))).size;
  // 两指标各占一半：消息密度 + 发言人多样性（平方压缩）
  const rateScore = Math.min(1, perMin / Math.max(0.1, fullRate));
  const speakerScore = Math.min(1, (speakers / Math.max(1, fullSpeakers)) ** 2);
  return Math.min(1, (rateScore + speakerScore) / 2);
}

/**
 * 活跃度 → 闸门参数（沫铃 resolveReplyChanceParams 原样搬）：
 * heat 高（刷屏）→ minConfidence 抬高、冷却加长、每小时上限减少。
 */
export function resolveReplyChanceParams(rc = {}, heat = null) {
  const base = {
    minConfidence: 0.6,
    minMargin: 1.0,
    cooldownMs: 3 * 60 * 1000,
    maxPerHour: 12
  };
  const out = { ...base, ...Object.fromEntries(Object.entries(rc).filter(([k, v]) => v !== undefined && v !== null && Number.isFinite(Number(v)))) };
  if (heat === null) return out;
  const h = Math.max(0, Math.min(1, Number(heat)));
  const lerp = (lo, hi) => lo + (hi - lo) * h;
  out.minConfidence = Math.max(0.3, Math.min(0.95, lerp(out.minConfidence, 0.8)));
  out.cooldownMs = Math.round(lerp(out.cooldownMs, out.cooldownMs * 3));
  out.maxPerHour = Math.max(1, Math.round(lerp(out.maxPerHour, out.maxPerHour / 3)));
  return out;
}

/** 规则预筛（0.8B 之前先跑，机器能判的不浪费推理）。（沫铃同款三则） */
export function replyChancePrefilter(text) {
  const s = String(text || '').trim();
  if (!s) return 'empty';
  // 纯杂淡/贴图/红包占位 → 永不插嘴
  if (/^\[(图片|表情|动画表情|红包|视频|语音|文件)\]$/.test(s)) return 'media';
  if (/^(嗯+|哦+|哈+|好+|行+|草|？+|!+|。+)$/.test(s)) return 'filler';
  // 别人之间的引用对话 → 不抢话
  if (/^\[引用/.test(s) && !/@/.test(s)) return 'quote-bystander';
  return null;
}

/**
 * 问一次 0.8B「这轮值不值得接一句」。
 * @returns {{speak:boolean, label:string|null, p:number, margin:number, abstain:boolean, reason:string, heat?:number}}
 */
export async function jevReplyChance({ text, recent = '', limits = null } = {}) {
  const body = String(text ?? '').trim();
  if (!body) return { speak: false, p: 0, margin: 0, abstain: true, reason: 'empty' };
  const rc = getConfig().localJev?.replyChance || {};
  if (rc.enabled === false) return { speak: false, p: 0, margin: 0, abstain: true, reason: 'off' };
  // 预筛在 jevEnabled 之前（机器能判的不浪费一次 0.8B 判定，llama 没起也能筛）
  const blocked = replyChancePrefilter(body);
  if (blocked) return { speak: false, p: 0, margin: 0, abstain: true, reason: blocked };
  if (!localJevEnabled()) return { speak: false, p: 0, margin: 0, abstain: true, reason: 'jev-off' };
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { speak: false, p: 0, margin: 0, abstain: true, reason: ready.reason || 'not-ready' };
  const probe = recent
    ? `${body.slice(0, 160)}\n（刚聊的：${String(recent).slice(0, 120)}）`
    : body.slice(0, 200);
  const g = await jevAsk({
    role: 'replyChanceGate',
    instruction: '群里没人在跟机器人说话。判断现在值不值得主动插一句（顺着话题聊、接个梗、捧个场、补充一句）。别人的私事、情绪宣泄、告别收尾、纯语气词都不该插。',
    labels: ['YES', 'NO'],
    examples: [
      ['今天食堂的鱼香肉丝居然不甜', 'YES'],
      ['这天气说降就降 冻手', 'YES'],
      ['新出的那个手柄手感还行', 'YES'],
      ['家里有点事 先不聊了', 'NO'],
      ['嗯', 'NO'],
      ['下周的报表记得交', 'NO']
    ],
    input: probe,
    timeoutMs: Number(rc.timeoutMs) || 3000,
    minConfidence: limits?.minConfidence ?? rc.minConfidence,
    minMargin: limits?.minMargin ?? rc.minMargin
  });
  const heat = limits?.heat ?? null;
  if (g.error) return { speak: false, p: g.p || 0, margin: g.margin || 0, abstain: true, reason: g.error, heat };
  if (g.abstain || !g.label) {
    return { speak: false, label: g.label || null, p: g.p || 0, margin: g.margin || 0, abstain: true, heat, reason: 'abstain' };
  }
  // SOFT-NO（2026-09-27，重构方案 P2）：区分「明确 NO」和「低置信 NO」——
  // 低置信（p 或 margin 压线）的 NO 是"小模型拿不准"，吞掉这轮就是误杀。
  // 对外字段保持 speak:false 语义（不插），但 soft:true 让调用方（orchestrator
  // 的 RCG 消费端）可以选择维持掷骰结果（≈给这轮留机会），而不是硬吞。
  const yes = g.label === 'YES';
  const soft = !yes && (Number(g.p || 0) >= (limits?.minConfidence ?? rc.minConfidence ?? 0.6) * 0.8);
  return { speak: yes, label: g.label, p: g.p, margin: g.margin, abstain: false, heat, raw: g.raw, soft };
}
