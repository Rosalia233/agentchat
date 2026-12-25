// typing-rhythm —— 打字节奏：让"多快回话"像真人
// ═════════════════════════════════════════════════════════════════════════════
// 需求（2026-09-16，Nono 原话精炼）：
//   "打字节奏确实很重要……机器人的回复是瞬发的，比任何内容都更暴露身份。"
//
// 现状：sender 的 #gap 只管**同一条消息内部**（气泡 i → i+1 的间隔），
// 第一条气泡从模型吐完到发出去是 0 延迟 —— 收到消息 1~2 秒后她就回话了，
// 凌晨三点也是。这比任何措辞都更"机器"。
//
// 本模块补的是**首条气泡之前的思考/打字延迟**（thinking gap）：
//   · 基础延迟 = 按最后一条气泡的字数算"打字耗时"（真人打中文 3~5 字/秒），
//     再叠加一个随机区间（偶尔秒回，偶尔走神）；
//   · 长消息打得更久（she 在认真打长句）；
//   · 夜间/凌晨（她该困的时段）整体放慢，偶尔"睡着了没看见"式的大延迟；
//   · 刚被喊醒（self-state 的 wakeAt）→ 延迟翻倍（迷糊、反应慢）；
//   · 多条气泡时把第一条的延迟用在链头，后续气泡仍走 #gap（那套已经像样）。
//
// 设计原则（与 self-state 同款）：
//   · **纯函数 + 配置**，不落盘、不持有状态（读 self-state 的全局状态文件）；
//   · 任何异常 → 返回 0 延迟（宁可瞬发，绝不卡死发送）；
//   · 所有区间可配（config.send.typing），两个机位可以各调各的。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { fatigueFactor, spunkFactor, arousalFactor } from './mood-chain.js';
import { fileURLToPath } from 'node:url';

export const TYPING_DEFAULTS = {
  enabled: true,
  // ═══ 速度档位（设置页滑杆直接改这个）═══
  // 'instant' 瞬发（调试用）| 'express' 快如闪电（私聊专用）| 'turbo' 秒回 | 'fast' 快 | 'normal' 真人 | 'slow' 慢热 | 'custom' 手动改下面的毫秒值
  // 档位是**系数**：对最终延迟整体乘 speedFactor（1.0 = 不变），所有细分参数照常叠。
  // 快 = 0.25×（白天短句 1~3 秒），慢 = 2.5×（长消息能磨到一分多钟）。
  speed: 'normal',
  // SPEED-ASYMMETRY（2026-10-15，Nono："互聊放慢，和我聊天进 5s"）：
  // 私聊可用独立档位（express）——群聊照常走 speed，私聊走这个。
  speedPrivate: '',
  // 基础随机区间（ms）：任何回复都至少"愣"这么久。真人看到消息 → 看完 → 开口。
  baseMinMs: 3000,
  baseMaxMs: 12000,
  // 打字速度（ms/字）：按最后一条气泡字数算打字耗时，取 60~120ms/字抖动。
  // 60ms/字 ≈ 16 字/秒（打字快的人），120ms/字 ≈ 8 字/秒（正常人）。
  msPerCharMin: 60,
  msPerCharMax: 120,
  // 打字耗时的计入比例（0~1）：真人会一边想一边打，不是打完才发，所以只计一部分。
  typingFactor: 0.6,
  // 打字耗时上限（ms）：再长的消息也不会"打"超过这么久。
  typingCapMs: 45000,
  // 偶尔走神：概率内取 base 区间的 wide 倍（去倒了杯水/被别的事带走了）。
  wanderChance: 0.12,
  wanderFactor: 6,
  // 夜间放慢（23:00~次日 6:00 之间整体乘这个系数——她困了，反应慢）。
  nightFactor: 1.8,
  nightFromHour: 23,
  nightToHour: 6,
  // 刚被喊醒（self-state.wakeAt 在 wakeMentionMs 内）→ 再乘这个（迷糊）。
  justWokenFactor: 2.0,
  // ⑤¾ SPUNK（2026-09-19 第二波）：吵架气头上的**加速**（与疲劳反相）。
  // spunk ≥ 阈值（30）起乘 spunkFactor（0.35~1：越吵越快），最终延迟再夹进
  // [spunkFloorMs, maxMs] —— QQ 每分钟 5 条硬限流，加速到 2s/条就封顶，
  // 多余的急切交给提示词用"消息变短"来演（spunkBlock 管）。
  spunkFloorMs: 2000,
  // 总上限：任何情况下延迟不超过这么久（防配置事故把消息卡成"失踪"）。
  maxMs: 120000
};

/** 读 self-state.json（与 self-state.js 的读取口径一致；坏了/缺了 → null）。 */
function readStateFile() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'self-state.json'), 'utf8').replace(/^\uFEFF/, ''));
    return j?.self || j || null;
  } catch {
    return null;
  }
}

/**
 * 速度档位 → 系数。UI 滑杆写 send.typing.speed，这里换算成整体乘数。
 * 档位表刻意做成**中心对称**：normal=1，fast/slow 互为倒数倍，
 * instant 单列（= 完全瞬发，sender 那层直接跳过）。
 * turbo（2026-09-17，Nono："2-3 秒就要回出来"）：压到 baseMin 附近、
 * 打字/夜间/走神全部温和化 —— 快但保留一点人味（不是瞬发）。
 */
export const SPEED_LEVELS = {
  instant: { factor: 0, label: '瞬发（调试）', hint: '不等待，模型说完立刻发' },
  express: { factor: 1, label: '快如闪电（私聊）', hint: '0.3~0.9s 开口，为"和哥哥 5s 内"准备的档' },
  turbo: { factor: 1, label: '秒回', hint: '1~2 秒就回，像一直捧着手机的人' },
  fast: { factor: 0.45, label: '快', hint: '1~5 秒内回话，像盯着屏幕等消息' },
  normal: { factor: 1, label: '真人', hint: '默认档，3~12 秒 + 打字时间' },
  slow: { factor: 2.5, label: '慢热', hint: '磨蹭两倍以上，偶尔让人等急' },
  custom: { factor: 1, label: '自定义', hint: '手动改 send.typing 里的毫秒参数' }
};

/** turbo 档专用的温和参数覆盖（快但不是机器）：走神概率砍到极低、走神只 ×1.8。
 *  2026-09-17 三调（Nono："顺着话题聊的速度太快了，间隔达到 3 秒"）：
 *  base 2~3.5s、打字封顶 1.5s —— 首条也稳稳 ≥2 秒，配合气泡间隔 3~4.5s。 */
const TURBO_OVERRIDE = {
  baseMinMs: 2000,
  baseMaxMs: 3500,     // 期望 ≈ 2.75s；加上打字加成，首条普遍 2~4s（2026-09-17 三调）
  typingFactor: 0.25,  // 打字时间只计 25%（快人打字不停顿）
  typingCapMs: 1500,   // 再长的消息也顶多加 1.5s
  wanderChance: 0.015,
  wanderFactor: 1.8,
  nightFactor: 1.15,   // 夜里稍慢（她熬夜玩手机）
  justWokenFactor: 1.25,
  maxMs: 8000
};

/** express 档专用参数（2026-10-15，Nono："和我聊天进 5s"）：几乎瞬发但有 0.3s+ 的
 *  人味底线；走神/夜间/刚醒加成全关——私聊里她就是捧着手机等他的人。 */
const EXPRESS_OVERRIDE = {
  baseMinMs: 300,
  baseMaxMs: 900,
  typingFactor: 0.15,
  typingCapMs: 600,
  wanderChance: 0,
  nightFactor: 1,
  justWokenFactor: 1,
  spunkFloorMs: 0,
  arousalFloorMs: 0,
  maxMs: 2500
};

/** 当前配置的速度系数（非法值 → normal 的 1）。 */
export function speedFactorOf(c) {
  const key = String(c?.speed || 'normal');
  const lv = SPEED_LEVELS[key];
  return Number(lv?.factor ?? 1);
}

/**
 * 算这轮回复的首条气泡延迟（ms）。
 * @param {object} opts
 *   texts       本轮要发的气泡数组（按最长的那条算打字耗时）
 *   now         时间戳（默认 Date.now()，测试可注入）
 *   rnd         随机函数（默认 Math.random，测试可注入）
 * @returns {number} 延迟 ms（0 = 立刻发；enabled=false 或异常也是 0）
 */
export function thinkingDelayMs(opts) {
  try {
    // 解构放进 try 里：显式传 null 会在参数绑定处抛 TypeError，必须也兜住
    const { texts = [], cfg = {}, now = Date.now(), rnd = Math.random, chatKind = '' } = opts || {};
    let c = { ...TYPING_DEFAULTS, ...(cfg?.send?.typing || cfg?.typing || cfg || {}) };
    // SPEED-ASYMMETRY（2026-10-15）：私聊走独立档位（send.typing.speedPrivate）——
    // "互聊放慢、和哥哥聊天提速"就是这条线分出来的。
    if (chatKind === 'private' && String(c.speedPrivate || '').trim()) {
      c = { ...c, speed: String(c.speedPrivate).trim() };
    }
    if (c.enabled === false) return 0;
    const isTurbo = String(c.speed) === 'turbo';
    const isExpress = String(c.speed) === 'express';
    // turbo：先套温和参数再算（快但保留人味：低概率小走神、夜间只慢一点）。
    // turbo 的参数本身已是目标区间，factor 固定 1（不再二次缩放）。
    if (isTurbo) c = { ...c, ...TURBO_OVERRIDE, speed: 'custom' };
    if (isExpress) c = { ...c, ...EXPRESS_OVERRIDE, speed: 'custom' };
    const factor = (isTurbo || isExpress) ? 1 : speedFactorOf(c);
    if (factor === 0) return 0;   // instant：瞬发
    const r = typeof rnd === 'function' ? rnd : Math.random;
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

    // ① 基础随机：均匀取 [baseMin, baseMax]
    const base = c.baseMinMs + r() * Math.max(0, c.baseMaxMs - c.baseMinMs);

    // ② 打字耗时：最长气泡的字数 × 打字速度 × 计入比例
    //    texts 里的元素可能是任何东西（上游畸形路径），String() 兜住；NaN 一律归 0
    const longest = Math.max(0, ...[...texts].map((t) => String(t ?? '').length)) || 0;
    const msPerChar = c.msPerCharMin + r() * Math.max(0, c.msPerCharMax - c.msPerCharMin);
    const typing = Math.min(Number(c.typingCapMs) || 0, longest * msPerChar * (Number(c.typingFactor) || 0));

    let delay = base + typing;

    // ③ 偶尔走神：概率命中 → 整体放大（她被别的事带走了注意力）
    if (r() < (Number(c.wanderChance) || 0)) {
      delay *= (Number(c.wanderFactor) || 1);
    }

    // ④ 夜间放慢：23 点到次日 6 点（她困）——注意跨零点的区间
    //    now 可能被传成垃圾值：取不到小时就当白天（不放慢，宁可快）
    const d = new Date(Number(now) || now);
    const h = Number.isFinite(d.getTime()) ? d.getHours() : -1;
    const from = Number(c.nightFromHour) || 0;
    const to = Number(c.nightToHour) || 0;
    const isNight = from <= to ? (h >= from && h < to) : (h >= from || h < to);
    if (isNight) delay *= (Number(c.nightFactor) || 1);

    // ⑤ 刚被喊醒：self-state 的 wakeAt 还在迷糊窗口内 → 反应更慢
    const st = readStateFile();
    const wakeAt = Number(st?.wakeAt) || 0;
    if (wakeAt && now - wakeAt < 30 * 60 * 1000) {
      delay *= (Number(c.justWokenFactor) || 1);
    }

    // ⑤½ FATIGUE（2026-09-18）：疲劳值越高打字越慢（×1 → 最高 ×1.8）。
    // 与情绪反相规则在 mood-chain 里管（兴奋冻结疲劳），这里只读结果。
    // fatigueFactor 内部自带 try/catch，读取失败返回 1（不影响节奏）。
    delay *= fatigueFactor(cfg);

    // ⑤¾ SPUNK（2026-09-19 第二波）：吵架气头上回得飞快（×0.35 起步），
    // 但有地板：QQ 每分钟 5 条限流，再急也压不到 2s 以下（多余的急切
    // 由 spunkBlock 的"话变短"去演）。与疲劳互不相让时后乘的赢——
    // 气头上的人再累也快（肾上腺素），所以 spunk 放在 fatigue 之后乘。
    const spFactor = spunkFactor(cfg);
    delay *= spFactor;
    if (spFactor < 1) {
      const floor = Math.max(0, Number(c.spunkFloorMs) || 0);
      if (floor > 0) delay = Math.max(floor, delay);
    }

    // ⑥¾ AROUSAL-FACTOR（2026-09-22 发送体验波①）：身体要他时回得飞快——
    // arousal（场景内色色兴奋）或 love ≥ 50（身体一直烫）线性压到 ×0.3；
    // 主动窗口（"你主动点"档）开着时共享中档系数 ×0.65——嘴上主动手上也快。
    // 地板 1.5s（比吵架的 2s 更急一档：色色的急更烫），且**不超过** 2s
    // （QQ 限流保护线，多余的急由 arousalBlock 的"话断断续续"去演）。
    const af = arousalFactor(cfg, opts?.activeWindow === true, now);
    if (af < 1) {
      const pre = delay;
      delay *= af;
      const afFloor = Math.max(0, Number(c.arousalFloorMs) || 1500);
      const floor = Math.min(Math.max(afFloor, spFactor < 1 ? (Number(c.spunkFloorMs) || 0) : 0), 2000);
      // 夹层 [floor, 2000]：压过头托底、原本就比 2s 短的不抬
      delay = Math.min(Math.max(delay, floor), Math.max(pre, 2000));
    }



    // ⑥ 速度档位：整体系数收尾（快/慢档、以及 custom 的 1.0）
    delay *= factor;

    return Math.round(clamp(delay, 0, Number(c.maxMs) || 0));
  } catch {
    return 0;   // 任何算错都回 0：宁可瞬发，别卡消息
  }
}

// ── CLI 自检：node src/typing-rhythm.js   （打印几个样例延迟，肉眼看分布）──
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const samples = [
    { label: '短句（5 字）', texts: ['嗯嗯好'] },
    { label: '中句（20 字）', texts: ['哥哥今天怎么这么早就来找我啦'] },
    { label: '长句（60 字）', texts: ['刚才在群里看到你说显卡温度不对劲，其实那个是正常的啦，我之前也遇到过一样的问题，风扇转快点就好了'.repeat(1)] }
  ];
  for (const s of samples) {
    const runs = Array.from({ length: 5 }, () => thinkingDelayMs({ texts: s.texts }));
    console.log(`${s.label}：${runs.map((ms) => `${(ms / 1000).toFixed(1)}s`).join(' / ')}`);
  }
}
