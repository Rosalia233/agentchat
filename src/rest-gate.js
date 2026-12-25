// REST-GATE —— 主动轮之前先看他最后一句是不是让休息/喊停
// ─────────────────────────────────────────────────────────────────────────────
// 病灶（2026-10-27 00:46 实锤）：
//   哥哥 00:33:56「好啦好啦，休息吧」→ 00:38:15「快休息吧」→ 00:41「快休息吧」，
//   lead-mode 仍在 00:46:13 发了一次「【这一轮你主导·别等他说话】（他刚说：「快休息吧」）」，
//   随后连续触发多轮 proactive wake，她在"他说休息"之后继续自己往下演。
//
// 根因不是某一个插件文案——是**所有主动唤醒都没有统一的"他刚喊停"闸**：
//   lead-mode / sister-reply / jealousy-join / proactive-chat / orchestrator 自己的
//   fam-lively 五条路各自定期望，谁漏一个词就漏一条。这个模块提供唯一判据，
//   在 orchestrator.wake() 的入口统一拦（proactive === true 才判）。
//
// 判据只认**他（owner）最后一条消息**，且只在 windowMs 内生效：
//   · 时间久了自动失效（昨晚说过晚安，今早的早安轮不该被拦）
//   · "别停/不要停/继续/再来"这类**反向指令**优先豁免（否则会把"继续"当成"停"）
//   · 群聊里别人刷屏不覆盖他的最后一条（按 senderId 找他，不是"最后一条非 self"）
//
// 纯函数 + 容错：读不到任何东西 → 不拦（宁可多主动一次，也不要整条主动线哑掉）。

export const REST_DEFAULTS = {
  enabled: true,
  windowMs: 30 * 60 * 1000,     // 只认最近 30 分钟内的最后一条 owner 消息
  // 显式休息/收尾词。故意只收"明确让他停"的说法；模糊词（如"行吧"）不收。
  patterns: [
    '休息', '歇一会', '歇会儿', '歇一歇', '歇一下',
    '睡吧', '睡觉', '去睡', '让我睡', '先睡了', '晚安',
    '停吧', '停下', '别动', '够了', '不要了', '不来了',
    '结束', '算了', '先这样', '明天再说', '改天再说'
  ]
};

/** "别停/不要停"是继续，不是停 —— 出现在同一条里就不算喊停。 */
const CONTINUE_EXEMPT = /(别\s*停|不要\s*停|不许\s*停|不能\s*停|别\s*睡|不要\s*睡|再\s*来|继续|还没完|不困|不累)/;

/**
 * 这句话是不是"让我休息/别继续"。
 * @param {string} text
 * @returns {boolean}
 */
export function restIntentHit(text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (CONTINUE_EXEMPT.test(t)) return false;
  return REST_DEFAULTS.patterns.some((w) => w && t.includes(w));
}

/**
 * 主动轮入口闸。
 * @param {Array} recent 时间正序的消息（含 self）
 * @param {{now?:number, windowMs?:number, ownerQq?:string, cfg?:object}} [opts]
 * @returns {{block:boolean, reason:string, quote?:string, at?:number}}
 *   reason: 'rest' | 'stale' | 'last-owner-not-rest' | 'no-owner-msg' | 'disabled'
 */
export function restGate(recent, opts = {}) {
  const cfg = { ...REST_DEFAULTS, ...(opts.cfg || {}) };
  if (cfg.enabled === false) return { block: false, reason: 'disabled' };
  const now = Number(opts.now) || Date.now();
  const windowMs = Number(cfg.windowMs) || REST_DEFAULTS.windowMs;
  const ownerQq = String(opts.ownerQq || '').trim();
  const list = Array.isArray(recent) ? recent : [];
  // 认不出谁是 owner 就别判：群友说「休息」不该拦住她主动找哥哥。
  if (!ownerQq) return { block: false, reason: 'no-owner-msg' };
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.self) continue;
    if (ownerQq && String(m.senderId || '') !== ownerQq) continue;
    const ts = Number(m.ts) || 0;
    if (!ts || now - ts > windowMs) return { block: false, reason: 'stale' };
    const text = String(m.text || '');
    if (!text) continue;
    if (restIntentHit(text)) return { block: true, reason: 'rest', quote: text.slice(0, 30), at: ts };
    return { block: false, reason: 'last-owner-not-rest' };
  }
  return { block: false, reason: 'no-owner-msg' };
}
