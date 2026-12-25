// ending-guard —— 哥哥说过晚安/结束了之后，别再往下演
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-09-15 01:54~01:56 截图，小柚私聊）：
//   哥哥：「好啦好啦 已经色色结束了现在应该乖乖睡觉」→ 她：「先让桐子含着，人家从底下那道缠上去，一滴都不给你剩」
//   哥哥：「晚安哦」→ 她：「来了来了…人家早就爬过去了嘛，就等哥哥开口」（**复读**）
//                     → 「嗯…舌头上绕一圈，桐子那边你让她慢点，别都让她抢了」
//                     → 「呼…腥味还糊在嘴里呢，哥哥晚安，人家含着睡」（**"晚安"和色色混在一句**）
//
// 两个缺口：
//   ① ending 纠正原来只由**心跳**（≤60s）写，她下一轮（几秒后）根本看不到 → 在 message 钩子里**当场写**；
//   ② "她回过收尾话了吗"的判据只看有没有「晚安/睡/乖」——"哥哥晚安，人家含着睡"也算过 → 收紧成
//      **有收尾词且没有露骨内容**才算收尾。
//
// 这里再兜一层**出站硬闸**：ending 还有效时，露骨的那种气泡直接不发（全被拦 → 这条消息等于没发，
// 正好是"乖乖睡觉"）。纯收尾短句（晚安/睡吧/乖）照常放行。
export const ENDING_DEFAULTS = {
  enabled: true,
  ttlMs: 10 * 60 * 1000,   // ending 记多久算"还在收尾期"（比纠正条目短一点，避免夜里一直卡着）
  closingMaxLen: 30        // 纯收尾短句的长度上限
};

/** 露骨词：收尾期里出现这些 = 还在往下演。
 *  ⚠ 词表分两档（2026-09-22 nsfw-半开，Nono："私聊可以更开放但群聊坚决不能"）：
 *    · EXPLICIT_WORDS：**普通档**——身体/动作词。收尾期用（她说晚安了还在往下演=拦）。
 *      私聊 R18 场景里这些词**放行**（描写分寸由 nsfw-gate 的 depth 管，不由词表管）。
 *    · HOT_WORDS：**平台高危档**——最容易触发 QQ 风控的直白器官/性行为词。
 *      任何场景（含私聊 R18）都建议避开——半开的底线：账号生死线。
 *      触发时不算"拦消息"（不吞她的台词），只做**换词提示**（correction 层
 *      下一轮提示词提醒她"那个词太直白，换个说法"）——不打断场景。
 */
export const EXPLICIT_WORDS = [
  '含', '舔', '舌', '射', '穴', '腥', '精', '汁', '胸', '乳', '奶', '顶', '插', '夹', '吸', '操', '骑',
  '腰', '腿', '屁股', '屁股蛋', '里面', '底下', '下面', '床上', '脱', '湿', '硬', '胀', '高潮', '榨'
];

/** 平台高危词（任何通道都换说法）：命中 → 不拦消息，只写一条"换词"纠正。 */
export const HOT_WORDS = [
  '操你', '肏', '内射', '中出', '精液', '阴dao', '阴道', 'yin道', '肉穴', '骚穴', '淫荡', '浪货', '发情期'
];

/** 收尾词：有这些且没有露骨词 = 正常的收尾 */
export const CLOSING_WORDS = ['晚安', '睡了', '睡吧', '睡觉', '好梦', '梦里', '乖乖睡', '乖', '明天见'];

export function hasExplicit(text) {
  const t = String(text ?? '');
  return EXPLICIT_WORDS.some((w) => t.includes(w));
}

/** 平台高危词命中（nsfw-半开 2026-09-22）：不拦消息，只给"换词"信号。 */
export function hotWordHit(text) {
  const t = String(text ?? '');
  const w = HOT_WORDS.find((x) => t.includes(x));
  return w || null;
}

/** 这句是不是"干净的收尾短句"（有收尾词、没有露骨内容） */
export function isClosingLine(text, { closingMaxLen = ENDING_DEFAULTS.closingMaxLen } = {}) {
  const t = String(text ?? '').trim();
  if (!t || t.length > closingMaxLen) return false;
  if (!CLOSING_WORDS.some((w) => t.includes(w))) return false;
  return !hasExplicit(t);
}

/**
 * 收尾期里，这条要发的话该不该拦。
 * @param {string} text
 * @param {{endingActive?:boolean, closingMaxLen?:number, enabled?:boolean}} [opts]
 * @returns {{drop:boolean, why:string}}
 */
export function isExplicitAfterEnding(text, opts = {}) {
  const cfg = { ...ENDING_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false || !opts.endingActive) return { drop: false, why: '' };
  if (isClosingLine(text, cfg)) return { drop: false, why: '' };            // 干净的收尾 → 放行
  if (!hasExplicit(text)) return { drop: false, why: '' };                  // 不露骨 → 放行（闲聊也该允许）
  return { drop: true, why: '哥哥已经说结束/晚安了，这句还在往下演' };
}

/** 从纠正文件里读"这个会话是不是还在收尾期"。 */
export function findActiveEnding(chatKey, { readCorrections, ttlMs = ENDING_DEFAULTS.ttlMs, now = Date.now() } = {}) {
  try {
    const c = typeof readCorrections === 'function' ? readCorrections(chatKey, now) : null;
    const it = (c?.items || []).filter((x) => x && x.kind === 'ending').slice(-1)[0];
    if (!it) return null;
    const at = Number(it.at) || 0;
    if (at && now - at > ttlMs) return null;
    return it;
  } catch { return null; }
}
