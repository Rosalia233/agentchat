// echo-guard —— 别把他的话原样复述回来（那不是回答）
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-09-15 09:30~09:31，群 1073975400，小柚）：
//   哥哥：「@小柚 在给你和妹妹加点新插件」
//   小柚：「在给你和妹妹加点新插件」          ← 一字不差复述他的话
//   小柚：「加完插件记得先让我试试呀，我替妹妹把把关～」  ← 这句才是真的在说话
// 分条时"第一条把触发消息抄一遍"是模型的常见退化：看着像回复，其实一个字的新信息都没有。
//
// repeat-guard 比的是**她自己说过的话**（防复读）；这里补的是另一半：**别复述对方**。
// 触发消息从对她的刺激里取（同一会话最近 N 分钟的非 self 消息）。
import { normalizeForRepeat, similarity } from './repeat-guard.js';

export const ECHO_DEFAULTS = {
  enabled: true,
  threshold: 0.9,              // 抄得很像才算：留出"我重复一遍确认"的余地（那种会带前后缀）
  windowMs: 3 * 60 * 1000,     // 只看这么久的来话（他刚说的那句）
  minLen: 4,                   // 太短的不比（"嗯""好"）
  maxCheck: 6                  // 最多比最近 6 条来话
};

/**
 * 这句是不是在复述对方刚说的话。
 * @param {string} text 待发文本
 * @param {string[]} incomingTexts 最近的**别人**发的话（旧→新）
 * @param {object} [opts]
 * @returns {{hit:boolean, score:number, quote:string}|null}
 */
export function findEcho(text, incomingTexts = [], opts = {}) {
  const cfg = { ...ECHO_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const norm = normalizeForRepeat(text);
  if (norm.length < cfg.minLen) return null;
  // ③ 称呼/语气词剥离视图（2026-10-15，Nono 私聊实锤：他问「怎么了吗」→
  //    椿花回「哥…怎么了？」——加个称呼换个语气就绕过 ①②。双方剥掉称呼词与
  //    语气词后再比，相等且 ≥3 字 = 复述。剥后的比对**不受 minLen 门槛约束**
  //    （"那就好" 3 字的空应答复述也要拦——10:53 实锤样本）。
  const stripEcho = (t) => t
    .replace(/^(?:哥哥|姐姐|弟弟|妹妹|老爷|大人|老公|老婆|哥|姐)+/, '')
    .replace(/(?:哥哥|姐姐|弟弟|妹妹|老爷|大人|老公|老婆)+$/, '')
    .replace(/[的呢吧啊呀嘛哦哟嗯哼哎唉吗]/g, '');
  const a2 = stripEcho(norm);
  const list = (incomingTexts || []).filter(Boolean).slice(-Math.max(1, cfg.maxCheck));
  let best = null;
  for (const inc of list) {
    const n = normalizeForRepeat(inc);
    if (n.length < cfg.minLen) {
      // 短来话只走 ③（整句剥后相同），不走相似度（免得"嗯"误伤）
      const b2 = stripEcho(n);
      if (a2.length >= 3 && a2 === b2) best = { hit: true, score: 1, quote: String(inc).slice(0, 40) };
      continue;
    }
    // ① 整句被他那句**包住**（"@小柚 在给你和妹妹加点新插件" ⊃ "在给你和妹妹加点新插件"）；
    //    要求占他原话的一半以上，免得"好的"这种短词一碰就中。
    if (n.includes(norm) && norm.length >= Math.max(cfg.minLen, Math.round(n.length * 0.5))) {
      best = { hit: true, score: 1, quote: String(inc).slice(0, 40) };
      continue;
    }
    // ② 逐字相似（换了几个字的复述）
    const j = n === norm ? 1 : similarity(text, inc);
    if (j >= cfg.threshold && (!best || j > best.score)) best = { hit: true, score: Math.round(j * 100) / 100, quote: String(inc).slice(0, 40) };
    // ③ 剥后整句相同（长来话也补这一条）
    if (!best) {
      const b2 = stripEcho(n);
      if (a2.length >= 3 && a2 === b2) best = { hit: true, score: 1, quote: String(inc).slice(0, 40) };
    }
  }
  return best;
}
