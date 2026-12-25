// voice-rhythm —— 语音消息的"打字延迟"模型（VOICE-RHYTHM，2026-09-25）
// ═══════════════════════════════════════════════════════════════════════
// 需求（Nono）："正常人说话也要根据语音长度来计算时间，这样才是合理的"。
// 旧 typing-rhythm 按字数算打字时间（60-120ms/字），对语音消息完全不对：
// 真人发 10 秒语音 = 按住说话 10 秒，2 秒内"打完"是不可能的。
// 本模块给未来的 voice-tts 插件用，输出"发这条语音前的真实耗时"。
//
// 模型（真人行为）：
//   ① 语音时长：中文闲聊语速 ~4 字/秒 → N 字 = ceil(N/4) 秒，夹 [1.5, 60]s
//   ② 前摇：决定发语音的犹豫（打字快的人短内容会改打字；语音场景有犹豫）
//   ③ 录制：语音时长本身（说话期间不能干别的）
//   ④ 收尾：听一遍要不要重录、松手发送 +1~3s
//   总延迟 = 前摇 + 录制时长 + 收尾；再与"原打字延迟"取 max（不比打字更快）
//   冷启动补偿：TTS 工人模式 15~30s 加载——语音生成本身占的时间也算进去
//
// 连发限制：单轮语音 ≤2 条（第 3 条起建议改文字或截断）；间隔 2~5s。

export const VOICE_DEFAULTS = {
  enabled: true,
  charsPerSec: 4,             // 中文闲聊语速
  minDurationMs: 1500,        // 最短语音（再短就是"嗯"一声）
  maxDurationMs: 60 * 1000,   // QQ 单条语音上限
  hesitateMinMs: 3000,        // 发语音前的犹豫下限（比打字多想一下）
  hesitateMaxMs: 10000,
  tailMinMs: 1000,            // 录完的收尾（检查/松手）
  tailMaxMs: 3000,
  coldStartMs: 0,             // TTS 工人冷启动补偿（由调用方按实测填，默认 0=常驻模式）
  maxPerRound: 2,             // 单轮最多连发几条语音
  gapMinMs: 2000,             // 连发语音之间的间隔
  gapMaxMs: 5000
};

/** 文本 → 语音时长（ms）。4 字/秒，夹 [1.5s, 60s]。 */
export function voiceDurationMs(text, cfg = {}) {
  const c = { ...VOICE_DEFAULTS, ...cfg };
  const n = String(text ?? '').replace(/\s+/g, '').length;
  if (!n) return c.minDurationMs;
  const raw = (n / (Number(c.charsPerSec) || 4)) * 1000;
  return Math.max(Number(c.minDurationMs) || 1500, Math.min(Number(c.maxDurationMs) || 60000, Math.round(raw)));
}

/**
 * 发一条语音的真实总耗时（ms）。
 * @param {string} text 语音文本
 * @param {object} opts { cfg, textDelayMs（原打字延迟，取 max）, rnd }
 */
export function voiceDelayMs(text, { cfg = {}, textDelayMs = 0, rnd = Math.random } = {}) {
  const c = { ...VOICE_DEFAULTS, ...cfg };
  if (c.enabled === false) return Math.max(0, Number(textDelayMs) || 0);
  const r = typeof rnd === 'function' ? rnd : Math.random;
  const rand = (min, max) => min + r() * Math.max(0, max - min);
  const hesitate = rand(Number(c.hesitateMinMs), Number(c.hesitateMaxMs));
  const record = voiceDurationMs(text, c);
  const tail = rand(Number(c.tailMinMs), Number(c.tailMaxMs));
  const total = hesitate + record + tail + (Number(c.coldStartMs) || 0);
  // 不比打字快：真人打字快的场合改打字了，肯发语音说明内容值得说久一点
  return Math.round(Math.max(total, Number(textDelayMs) || 0));
}

/**
 * 本轮还能不能继续发语音（防连发轰炸）。
 * @returns {boolean} 已发 >= maxPerRound 条 → false（建议改文字）
 */
export function canSendMoreVoice(sentThisRound, cfg = {}) {
  const c = { ...VOICE_DEFAULTS, ...cfg };
  return Number(sentThisRound || 0) < (Number(c.maxPerRound) || 2);
}

/** 连发语音之间的间隔（ms）。 */
export function voiceGapMs(cfg = {}, rnd = Math.random) {
  const c = { ...VOICE_DEFAULTS, ...cfg };
  const r = typeof rnd === 'function' ? rnd : Math.random;
  return Math.round((Number(c.gapMinMs) || 2000) + r() * Math.max(0, (Number(c.gapMaxMs) || 5000) - (Number(c.gapMinMs) || 2000)));
}
