// scene-state —— 场面进度锚点（SCENE-STATE）
// ─────────────────────────────────────────────────────────────────────────────
// 病灶（Nono 2026-10-21，看完椿花 10:04~11:04 私聊）：
//   "感觉色色的时候有点不看上下文，不会按着上下文来进度，而是全看用户怎么做"
//
// 实锤（同一场戏里）：
//   · 10:20:54 他只「（摸摸大腿）」→ 10:21:30 她「这里…也被填满了。」（越了 3 档）
//   · 10:25:08 他「双手从衣领伸进去抓出两坨巨乳揉玩」→ 10:25:42 她「全都…都进来了…」
//   · 11:02:00 他「哎哎，这次就别了，下次我再来找你，好不好？」→ 11:04:10 她
//     「别在里面转了…子宫口都被挤得发烫…」（而且这句是 10:41 那句的照抄）
//   · 同一场 55 条里「里面」11 次、「顶到」5 次、「漏出来」5 次、「子宫」4 次
//
// 根因不是"提示词写得不够狠"——r18-immersion 的 6834 字规范里"别自己换阶段""感受要推进"
// 都在，照样越档。根因是**没有"现在到哪一步"的事实来源**：
//   · continuity.json 的位置台账只认"X在上面/把X压在下面"这种句式，这场戏一条都没记上
//     （chats 是空的 {}），所以 ledgerBlock 每轮都退化成"用模糊说法"；
//   · 演出规范里"别换阶段"只是禁令，**没给锚点**。禁令没有锚点，模型就自己编锚点，
//     而她上一条编出来的"里面好满"会变成下一条的"事实"——自我强化，越滚越远。
//
// 这个模块补的就是那根锚点：**只从他的消息里读进度**（她的不算，否则幻觉自证），
// 读成 0~5 档，每轮在提示词最末尾钉一行"现在只能演这一档"，出站再兜一道越档闸。
//
// 为什么放 src 而不是插件：要在 prompt.js 拼词时同步用，插件那条路要多一次文件读写 + 时序。
// 全部纯函数 + 容错，任何异常返回 null，绝不影响正常回复。

import { readImmersion, clearScene } from './immersion.js';

/** 进度档位（数字越大越深）。只描述**已经发生的事实**，不含预期。 */
export const LEVELS = {
  NONE: 0,     // 只是说话
  HOLD: 1,     // 抱、搂、靠、摸头、牵手
  TOUCH: 2,    // 揉捏抚摸、亲、脱衣服（手在身体上，但没到私处）
  FORE: 3,     // 前戏：口、手指、摸私处
  PEN: 4,      // 插入 / 抽插 / 换姿势
  FIN: 5       // 射精 / 事后
};

const LEVEL_NAME = {
  0: '只是说话（还没碰）',
  1: '只是抱着/靠着',
  2: '手在身体上（揉、摸、亲、脱）',
  3: '前戏（口、手指、私处）',
  4: '已经进去了（插着/在动）',
  5: '已经射了（事后）'
};

/** 事后可以说的感受（不会越档）。 */
const AFTER_NAMES = { 4: '已经进去了', 5: '已经射了' };

// ── 他的消息 → 进度 ─────────────────────────────────────────────────────────
// 顺序敏感：先判深的，深的命中就停（"插进去"里也有"进"，不能被浅档抢走）。
const HIS_CUES = [
  { lv: 5, re: /(射了|射精|射进|射在|射里|内射|灌满|受精|全都给你|射一次|射外面)/ },
  // 「顶到」必须**带深度宾语**才算插入（"顶到最里面/子宫口"）。裸的「顶到」不能算：
  // 他说「不是哦，是肉棒顶到你了」这种"顶到你身上"的说法，会把进度直接抬到第 4 档，
  // 于是 10:21:30「这里…也被填满了」就不算越档了 —— 那正是 Nono 抱怨的那一条。
  { lv: 4, re: /(插(入|进|去|上)|塞进|顶进|顶到(最里面|里面|子宫|底|深处|花心)|后入|传教士|女上位|骑乘|抽插|操你|干你|顶撞|撇开内裤|抽送|拔出|抽出|挺腰|插到底|猛顶|狠顶|冲刺|最深处)/ },
  { lv: 3, re: /(口交|含住|舔|吮|吸住|手指|摸(穴|小穴|下面|腿间|私处)|小穴|穴口|私处|腿间|钻(进|入)内裤|伸进(去)?内裤)/ },
  { lv: 2, re: /(揉|捏|摸|亲|吻|咬|脱|解(开|扣)|掀|抚|蹭|压(住|在)|揽)/ },
  { lv: 1, re: /(抱|搂|靠着|贴(着)?|牵手|蹭蹭)/ },
];
/** 摸头是安慰不是性接触 —— 必须抢在 L2 的"摸"前面判。 */
const HEAD_PAT = /(摸(摸)?(你的|你)?(头|脑袋|脑壳)|揉(揉)?(你的|你)?(头|脑袋|脑壳)|拍(拍)?头)/;

// ── CUE-FIX-V3（2026-10-28，Nono："分不清我在干什么色色"）─────────────────────
// 病根：HIS_CUES 是**裸关键词**，不看宾语也不看时态——
//   ① 「（轻轻顶腰缓慢**抽插**着小嘴）」命中 L4 的「抽插」→ 口交被判成"已经进去了"，
//      她下一句「肉棒顶得里面好满」就"合规"了（椿花 10-28 11:31 实锤）；
//   ② 「**想**操你」→ 桐子 10-27 20:20 一开口进度就是第 4 档，
//      她第一句就"腰却跟着你撞进去更深"，整场零前戏；
//   ③ 「（扇屁股）你是以为我光说不会做吗」「你这骚母狗（边打屁股边爆插）」
//      「（精液狠狠射出）」全部判不出档 → 进度块时有时无。
// 修法（只看形状，不改原有档位表）：
//   · 动作的宾语是嘴/喉咙 → 最高只到 L3（口交）；
//   · 「想/要 + 操你」是**意图**，不算已经发生（压回 L2：手在身体上）；
//   · 补一批实锤漏词（爆插/暴插/射出/蹭嘴唇…）。
const ORAL_OBJ_RE = /(抽插|顶腰|顶弄|抽送|插|顶)[^，。！？]{0,8}(小嘴|嘴里|口腔|喉咙|含着|唇)/;
const INTENT_ONLY_RE = /^(我?想|我?要|让我|那就|来)\s*(操|干|上|要)你/;
const EXTRA_CUES = [
  { lv: 5, re: /(射精|射出|射了|灌满|内射)/ },
  { lv: 4, re: /(爆插|爆干|猛操|狠操|暴插|狂插|猛插|狠插|猛抽|狂操|猛干|狠干)/ },
  { lv: 3, re: /(放嘴唇|蹭嘴唇|舔一舔|舔舔|舌头|喉腔|喉咙)/ },
  { lv: 2, re: /(奶子|胸罩|乳首|屁股|臀|大腿)/ },
];
/** 把上面三条修法应用到一次档位判定上。 */
function adjustCue(t, lv) {
  let out = lv || 0;
  for (const c of EXTRA_CUES) if (c.re.test(t) && c.lv > out) out = c.lv;
  if (out >= 4 && ORAL_OBJ_RE.test(t)) out = 3;
  if (out >= 4 && INTENT_ONLY_RE.test(t)) out = 2;
  return out;
}

/** 他的"收着点/到此为止"信号（这一条命中 → 这场戏算结束，不是继续）。 */
export const DECLINE_RE = /(就别了|别了吧|先不要|不要了|不用了|下次(再|我)|改天(再|我)|算了(吧)?|扛不住|受不了了|没力气|没体力|体力没那么|精疲力尽|休息吧|休息会|休息一会|休息一下|歇会儿|歇一会|好好休息|不做了|到这儿|先停)/;
/** 反悔豁免：这些是场景内的台词，不是收尾（"不行了我要射了"）。 */
const DECLINE_EXEMPT = /(要射了|快到了|要去了|别停|继续|还要|再来一次)/;

/**
 * 他这一条说的是"收着点"吗？
 * @param {string} text
 */
export function isDecline(text) {
  const t = String(text ?? '');
  if (!t) return false;
  if (DECLINE_EXEMPT.test(t)) return false;
  return DECLINE_RE.test(t);
}

/**
 * 他这一条把进度推到哪一档（没有明确动作 → null）。
 * @param {string} text
 * @returns {{level:number, quote:string}|null}
 */
export function parseHisCue(text) {
  const t = String(text ?? '');
  if (!t || t.length > 300) return null;
  // "我可还没射精呢"不是已经射了 —— 否定式先摘掉，再判档（否则进度直接跳到事后）
  const negated = /(还没射|没射|不要射|别射)/.test(t);
  // "想让我射里面还是外面？" 是在**问**，不是已经射了。这类疑问句命中「射里」会让进度
  // 提前跳到第 5 档，她下一轮就直接写事后了（11:04 那种"还没完就播报结束"）。
  const askAbout = /[？?]\s*$/.test(t) || /还是/.test(t);
  // ── CUE-INTENT（2026-10-29，小柚 12:22→12:35 整场实锤）──────────────────
  // 他把"要射"说成**未来意图**，却被判成"已经射了（事后）" —— 于是她整场都在演事后：
  //   12:22 他说「帮我撸好不好，我要吃着小柚的奶子被撸射出来」→「射出」命中 L5；
  //   进度钉死第 5 档（窗口 90 分钟），12:27 她就说「都射完了啦」；
  //   他接着真动手（12:28/12:30「加速抽插对着穴深处猛顶」），她反而回
  //   「明明、明明才刚射完…怎么还能再这样欺负人」——**她在跟他的真实动作吵架**。
  // 这就是 Nono 报的"听不懂我的行为"。口径：
  //   有意图词（要/想/帮我/让我/给你）+「射」，且**没有完成词**（射了/射完/射过/射进去）
  //   → 这一句不是"已经射了"，不许抬到第 5 档。
  const l5Intent = /(我要|我想|想让我|帮我|让我|给你|要射|想射|快要射|准备射|要不要射)/.test(t)
    && !/(射了|射完|射过|已经射|射进(去了|来了)|射在.{0,6}(里面|脸|嘴|身上).{0,2}(了|了哦|了吧)|灌满了|内射了|交了)/.test(t);
  // ── CUE-NEGATE（2026-10-27，待办清单 B 的实锤缺口）────────────────────
  // 原来只有 L5 有否定豁免（还没射/别射）。L1–L4 **一个都没有**，于是：
  //   他说「好啦好啦，休息吧」→ decline 命中、这场戏结束；
  //   紧接着补一句「别摸了」「不要揉」→ 命中 L2 的「摸/揉」→ readProgress 里
  //   `cueAt > declineAt && cueLv >= 2` 把收尾**作废**，场景复活，进度块重新注入，
  //   她又接着往下演。Nono 报的"说了休息还在演"有这一条通路。
  // 做法：把「否定词 + 动作词」紧邻的组合先抹成占位符（等长，不影响其余匹配位置），
  // 让它们不产生 cue；其余真动作照旧。**只抹紧邻组合**，不做整句否定，
  // 否则「别停，继续摸」这种前半否定后半肯定的句子会被整句废掉。
  const NEG_ACT = /(别|不要|不许|不能|不准|先别|别再|不用|不需要)\s*(再)?\s*(摸|揉|捏|亲|吻|咬|脱|解|掀|抚|蹭|压|揽|抱|搂|贴|牵手|碰|动|弄|舔|含|吸|吮|插|顶|抽|操|干)/g;
  const t2 = t.replace(NEG_ACT, (m) => '　'.repeat(m.length));
  if (HEAD_PAT.test(t2) && !HIS_CUES.slice(0, 3).some((c) => c.re.test(t2))) {
    return { level: 1, quote: t.slice(0, 30) };
  }
  // CUE-INTENT 兜底：EXTRA_CUES 里的「射出」也会把档位抬到 5，所以意图句统一封顶第 4 档
  const clampL5 = (lv) => (l5Intent ? Math.min(lv, 4) : lv);
  for (const c of HIS_CUES) {
    if (negated && c.lv === 5) continue;
    if (askAbout && c.lv === 5) continue;
    if (l5Intent && c.lv === 5) continue;
    const m = t2.match(c.re);
    // CUE-FIX-V3：裸词命中的档位再过一遍宾语/意图修正（口交不上 4、意图不算发生）
    if (m) return { level: clampL5(adjustCue(t2, c.lv)), quote: t.slice(0, 30) };
  }
  // 只有补词命中（原有档位表一条都没中）
  const adj = adjustCue(t2, 0);
  if (adj > 0) return { level: clampL5(adj), quote: t.slice(0, 30) };
  return null;
}

/**
 * 从最近消息里读"现在到哪一档"。
 * **只看他的消息**（`!m.self`）——她的台词是她自己的幻觉，拿它当事实就是自证循环。
 *
 * 两条口径（都踩过）：
 *   ① **进度取窗口内最高档，不是"他最后一句"**。他"（摸摸肚皮）被填满的感觉怎么样"
 *      是在插入过程中问的，按最后一句读会从 4 掉回 2，于是她下一条"顶到最里面"
 *      被判越档 —— 误伤比漏判更难查。场景内进度单调不回头。
 *   ② **收尾优先，但只认"比他最后一次明确动作更新"的收尾**。他说"好好休息吧"之后
 *      又聊了两句日常（"不讨厌哦"），收尾仍然算数；但他重新动手了，收尾就作废。
 * @param {Array} recent 按时间正序的消息
 * @param {{maxAgeMs?:number, now?:number}} [opts]
 * @returns {{level:number, quote:string, ts:number, lastCueAt:number, lastCueLevel:number, lastCueQuote:string, lastCueTs:number, ended:boolean, why:string}}
 */
export function readProgress(recent, opts = {}) {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 90 * 60 * 1000;          // 一场戏可以很长，进度别太早过期
  const declineAge = opts.declineAgeMs ?? 20 * 60 * 1000;   // 收尾只认 20 分钟内的（再久就该重新开口了）
  const out = { level: 0, quote: '', ts: 0, lastCueAt: 0, lastCueLevel: 0, lastCueQuote: '', lastCueTs: 0, ended: false, why: 'no-cue' };
  const list = Array.isArray(recent) ? recent : [];

  let declineAt = 0;
  let declineQuote = '';
  let cueLv = 0;
  let cueAt = 0;
  let cueQuote = '';
  // 他**最后一次动手**的时刻（任何档都算）。判"这场戏还活着吗"要用这个，
  // 不能用 cueAt —— cueAt 是"最高档那一次"，他在第 4 档之后只摸头二十分钟，
  // cueAt 就永远停在二十分钟前，会被时间闸误判成日常。
  let lastCueAt = 0;

  const includeSelf = opts.includeSelf === true;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m) continue;
    if (m.self && !includeSelf) continue;         // 她的台词默认不算（幻觉自证）
    const ts = Number(m.ts) || 0;
    if (!ts || now - ts > maxAge) break;          // 倒序遍历，超时就停
    const text = String(m.text || '');
    if (!text) continue;
    if (!m.self && !declineAt && now - ts <= declineAge && isDecline(text)) { declineAt = ts; declineQuote = text.slice(0, 30); }
    const cue = parseHisCue(text);
    // 他自己射的才算射了；她再怎么演"被灌满"也不能替他射
    if (m.self && cue && cue.level === 5) continue;
    if (cue && !m.self && !lastCueAt) {
      lastCueAt = ts;   // 倒序遍历，第一次命中就是最近那次
      out.lastCueLevel = cue.level;
      out.lastCueQuote = text.slice(0, 30);
      out.lastCueTs = ts;
    }
    if (cue && cue.level > cueLv) { cueLv = cue.level; cueAt = ts; cueQuote = text.slice(0, 30); }
  }

  // 他重新动手（比他最后一次收尾更新、且已经到"手在身体上"）→ 收尾作废
  if (declineAt && cueAt > declineAt && cueLv >= 2) declineAt = 0;

  out.level = cueLv;
  out.quote = cueQuote;
  out.ts = cueAt;
  out.lastCueAt = lastCueAt;
  out.why = cueLv ? 'cue' : 'no-cue';
  if (declineAt && declineAt >= cueAt) {
    out.ended = true;
    out.why = 'decline';
    out.quote = declineQuote;
    out.ts = declineAt;
  }
  return out;
}

// ── 她的消息 → 这一句需要多深的进度才成立 ────────────────────────────────────
// 只收**结果词**（已经进去/已经射），不收感受词（好烫/腿软）——感受哪一档都能说。
const HER_NEEDS = [
  { lv: 5, re: /(射进(去|来)|射在|射了|内射|灌满|受精|怀上.{0,4}孩子)/ },
  // NEED-FIX（2026-10-28，Nono："分不清我在干什么色色"）：原来只认"子宫/最里面/
  // 插进来/被填满/整根"。她实说的「里面好满」「塞得太紧」「里面空掉」「下面还空着」
  // 一条都不命中 —— 椿花 10-28 那一场 7 句越档全部漏过去（整场 sceneJump 命中 0 次）。
  // 补法**带性语境锚**（里面/下面/穴/肉棒 + 满/空/紧），不裸收"空掉"——
  // 「心里空落落」「碗里空着」「肚子有点胀」这类日常句实测零误伤。
  { lv: 4, re: /((里面|下面|穴|体内)[^。！？]{0,6}(好满|满了|被填满|塞满|撑开|空掉|空着|太紧|好胀|要漏|漏了)|(顶|插|塞|填)[^。！？]{0,4}(里面|下面)[^。！？]{0,4}(好满|满了|空掉|要漏)|肉棒[^。！？]{0,6}(塞得太紧|好满)|要溢出来|要漏出来)/ },
  { lv: 4, re: /(子宫|最里面|最深处|插进(来|去)|进来了|塞进来|全都进来|都进来了|在里面转|顶到|插成|被填满|夹不住|整根)/ },
  { lv: 3, re: /(里面好湿|穴口|湿透|手指在|含住|舔到)/ },
  { lv: 2, re: /(奶子|乳头|胸口被|被揉)/ }
];

/**
 * 这句话要几档才成立。
 * @param {string} text
 * @returns {{level:number, word:string}|null}
 */
export function needLevelOf(text) {
  const t = String(text ?? '');
  if (!t) return null;
  for (const c of HER_NEEDS) {
    const m = t.match(c.re);
    if (m) return { level: c.lv, word: m[0] };
  }
  return null;
}

// ── 语义复读（WORD-LOOP）───────────────────────────────────────────────────
// 实测（同一场 55 条）：她 55 条全是新句子，字符级复读闸一条都没拦到，但
// 「里面」11 次、「顶到」5 次、「漏出来」5 次、「子宫」4 次 —— **换词不换意思**。
// 出站闸只管字面相似度（0.78 二元组），这种"语义原地转"它看不见，只能靠计数。
const LOOP_WORDS = ['里面', '顶到', '漏出来', '子宫', '塞进来', '满了', '好烫', '全部', '全都',
  // LOOP-FIX（2026-10-28）：椿花 10-28 一场 55 条里「好深」4 次、「好累」5 次、
  // 「动不了」5 次、「空掉」4 次，旧表一个都不认 → "不许原地换词"这条基本没工作。
  '好深', '太深', '好累', '好困', '空掉', '好空', '动不了', '腰断', '手好重'];

/**
 * 这场戏里她哪些词用滥了。
 * @param {Array} recent
 * @param {{windowMs?:number, max?:number, now?:number}} [opts]
 * @returns {Array<{word:string, n:number}>} 按次数降序
 */
export function wordLoop(recent, opts = {}) {
  const now = opts.now ?? Date.now();
  const win = opts.windowMs ?? 30 * 60 * 1000;
  const max = opts.max ?? 3;
  const list = Array.isArray(recent) ? recent : [];
  const cnt = new Map();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || !m.self) continue;
    const ts = Number(m.ts) || 0;
    if (!ts || now - ts > win) break;
    const t = String(m.text || '');
    for (const w of LOOP_WORDS) if (t.includes(w)) cnt.set(w, (cnt.get(w) || 0) + 1);
  }
  return [...cnt.entries()]
    .filter(([, n]) => n > max)
    .map(([word, n]) => ({ word, n }))
    .sort((a, b) => b.n - a.n);
}

// ── 主导权（LEAD）与主动性（INIT）────────────────────────────────────────────
// 病灶（Nono 2026-10-21）：「能不能让她们也有主动性，比如主动要求什么姿势、玩法，
// 或者逆推，或者完全她们主导」。
//
// 为什么原来一定是 0 次：演出规范里"零、他没开口你就别往下推"和"九、换阶段仍等他
// 发令"是**无条件**的。九·七 那句"一场戏至少主动推进一次"是软要求、且只有一次配额，
// 被前两条压死。实测 10:04~11:04 那一场：她 56 条，主动提议 **0 次**，换姿势/换节奏/
// 射哪里全部由他发起。
//
// 现在拆成两层：
//   · LEAD —— 他可以把主导权**交出去**（"你来""随你""我躺着""逆推我"）。交出去之后
//     "等他发令"整条作废，她可以下指令、换姿势、决定节奏。他一句"我来/躺好"收回去。
//   · INIT —— 没交出去的时候，数她**连续几轮只是在跟**。欠够了就在提示词里点名要她
//     发起一次，并且给具体选项（不是空喊"想要更多"）。
//
// 为什么不每 N 轮硬催：前戏（第 1~2 档）被动一点是正常的，事后（第 5 档）提新玩法很怪。
// 只在"已经上手、还没到临界"这一段催。

/** 他把主导权交出去（或明确让她来）。 */
const LEAD_HER_RE = /(你来|你主导|你说了算|随你|自己来|想要什么(就)?自己|逆推|我躺(着|下|平)|今天你(说|做)了算|你上来|你想怎么(弄|来|办)|交给你|听你的|你来安排|你带着我|你想怎样就怎样|我不动)/;
/** 他把主导权收回去。 */
const LEAD_HIM_RE = /(我来|躺好|别动|我来动|跟着我|听我的|我主导|趴好|手举起来|不许动)/;
/** 模糊松口：她可以提议，但要等他点头。 */
const LEAD_SOFT_RE = /(看你|都行|你说呢|你想的话|可以啊|试试看|想试就试)/;

// ── 0.8B 补判的两张文本级台账（2026-10-21）───────────────────────────────────
// 为什么用"文本级 memo"而不是"每轮一次结论"：
//   readLead / readInitiative 是**同步**函数（prompt.js 的 buildUserPrompt 也是同步的），
//   不能在里面 await 模型。所以改成「异步预热 + 同步查表」：wake 里先
//   await warmSceneHint() 把该问的问完写进 memo，同步函数只做 Map 查表。
// 为什么按**文本**做键而不是按会话：同一句话在不同轮次结论一样，而且她爱复读
//   ——"哥…换我来。"这种句子会反复出现，按文本缓存命中率很高。
// 只存"模型有明确结论"的条目；弃权/超时一律不入表 → 同步层自动回退正则。
const LEAD_MEMO = new Map();   // text → { at, mode:'her'|'follow' }
const INIT_MEMO = new Map();   // text → { at, strong:boolean }
const MEMO_TTL = 30 * 60 * 1000;
const MEMO_MAX = 400;
// 导入 local-jev 失败只报一次（ESM 严格模式下给未声明的变量赋值会抛 ReferenceError，
// 所以这个标志必须显式声明 —— 否则"报个日志"这一步自己就把预热搞挂了）。
let __jevImportWarned = false;

function memoGet(map, key) {
  const v = map.get(key);
  if (!v) return null;
  if (Date.now() - v.at > MEMO_TTL) { map.delete(key); return null; }
  return v;
}
// 台账的键必须**两处完全同源**，否则查不到（踩过：预热时用 base.quote 的 30 字切片
// 写表、读取时用完整原文查表 → 长句永远命中不了）。
// 现在统一用「归一化后的完整原文」：读、写两侧都走这个函数，既不会错位，也不会让
// 前 30 字相同的两句话互相串结论（曾经切片就是为了"短键好查"，但代价是碰撞）。
function memoText(s) { return String(s ?? '').replace(/\s+/g, ' ').trim(); }
function memoSet(map, key, val) {
  if (map.size >= MEMO_MAX) { const k = map.keys().next().value; if (k !== undefined) map.delete(k); }
  map.set(key, { at: Date.now(), ...val });
}
/** 清空台账（自检/换人设时用）。 */
export function clearSceneMemos() { LEAD_MEMO.clear(); INIT_MEMO.clear(); }

/**
 * 预热：把该问 0.8B 的两个判断问掉，结果写进 memo。**必须在 buildUserPrompt 之前 await**。
 *
 * 只在"戏还活着"时问（场景标记在 / 他已经上手），日常聊天零调用。
 * 问什么、不问什么（都有实测依据，见 local-jev.js 的 SCENE-LEAD 注释）：
 *   · 主导权：只问**正则判成 her/soft 的那一句**。正则 80%、模型 95%，差的全是
 *     「你来洗碗吧」「这个你来弄一下」「都行/看你」这类日常歧义。问别的句没用——
 *     他"（继续顶）"这种没交权信号的话，模型也会答"没交"，反而会把已经交出去的权收回来。
 *   · 主动性：只问**她最近几轮里正则没判成强发起的话**，且只在"欠账快到期"时问
 *     （debt>=2 才会真的催，不值得为不催的轮次烧 token）。最多问 3 句。
 *
 * @param {object} cfg
 * @param {string} chatKey
 * @param {Array} recent 时间正序
 * @returns {Promise<{lead?:string, init?:number}|null>} 诊断用摘要
 */
export async function warmSceneHint(cfg, chatKey, recent) {
  try {
    if (!String(chatKey || '').startsWith('private:')) return null;
    const list = Array.isArray(recent) ? recent : [];
    if (!list.length) return null;
    const scene = readImmersion(chatKey);
    const st = readProgress(list);
    if (!scene && st.level < 2) return null;          // 日常：一句都不问

    let { jevSceneLead, jevSceneInit } = {};
    // 导入失败原来被 catch 吞掉 → 0.8B 一个字都没问也看不出来（静默退化）。
    // 这里只报一次，避免刷屏。
    try {
      const jv = await import('./local-jev.js');
      jevSceneLead = jv.jevSceneLead; jevSceneInit = jv.jevSceneInit;
    } catch (e) {
      if (!__jevImportWarned) {
        __jevImportWarned = true;
        console.warn('[scene-state] local-jev 导入失败，主导权/主动性退回纯正则：', e && e.message ? e.message : e);
      }
      return null;
    }
    if (typeof jevSceneLead !== 'function' || typeof jevSceneInit !== 'function') return null;

    const out = { lead: '', init: 0 };
    const jobs = [];

    // ① 主导权：正则命中的那一句（最近的一条），且判成 her/soft 才需要复核
    const base = readLead(list);
    // 台账键用 30 字切片（两处同源），**送进模型的必须是完整原文**。
    const leadText = String(base.text || base.quote || '');
    const leadKey = memoText(leadText);
    if ((base.mode === 'her' || base.mode === 'soft') && leadKey && !memoGet(LEAD_MEMO, leadKey)) {
      jobs.push(jevSceneLead({ text: leadText }).then((r) => {
        if (!r || r.hit === null || r.hit === undefined) return;
        memoSet(LEAD_MEMO, leadKey, { mode: r.hit ? 'her' : 'follow' });
        out.lead = r.hit ? 'her' : 'follow';
      }));
    }

    // ② 主动性：欠账 >= 2（马上要催了）才复核她最近几轮"没判成强发起"的话。
    //    最多 2 句：0.8B 是单并发（maxInflight=1），排 3 句就要串 3 次 ~300ms，
    //    而第 3 句往前已经不影响"这一轮要不要催"了。
    const init = readInitiative(list);
    if (init.debt >= 2) {
      const hers = [];
      for (let i = list.length - 1; i >= 0 && hers.length < 2; i -= 1) {
        const m = list[i];
        if (!m || !m.self) continue;
        const t = String(m.text || '').trim();
        if (!t) continue;
        if (initKind(t) === 'strong') break;            // 她已经强发起过，后面的不用问了
        if (memoGet(INIT_MEMO, memoText(t))) continue;
        hers.push(t);
      }
      for (const t of hers) {
        const key = memoText(t);
        jobs.push(jevSceneInit({ text: t }).then((r) => {
          if (!r || r.hit === null || r.hit === undefined) return;
          memoSet(INIT_MEMO, key, { strong: !!r.hit });
          if (r.hit) out.init += 1;
        }));
      }
    }

    if (!jobs.length) return out;
    // **总预算**：0.8B 是单并发（maxInflight=1），3 个 job 会串成 3 次往返。
    // 远端那台要是睡着/掉线，单次 timeoutMs(1500) × 3 ≈ 4.5s —— 直接把这轮回复
    // 拖慢 4 秒，比"少一个判断"贵得多。超预算就先返回（同步层回退正则），
    // 剩下的 job 继续在后台跑，跑完照样写台账，下一轮就能用上。
    const budget = Number(cfg?.localJev?.sceneHintBudgetMs ?? 1500);
    let timer = null;
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise((res) => { timer = setTimeout(res, budget); if (timer.unref) timer.unref(); }),
    ]);
    if (timer) clearTimeout(timer);
    // 只在"模型真的改了结论"时打一行 —— 用来确认 0.8B 这条链是活的
    // （静默退化最难受的地方就是"看起来没报错，其实一次都没问"）。
    if (out.lead || out.init) {
      console.log(`[scene-state] SCENE-HINT ${chatKey} lead=${out.lead || '-'} init=${out.init}`);
    }
    return out;
  } catch {
    return null;   // 预热失败绝不影响正常回复
  }
}

/**
 * 越档闸把整批气泡都拦掉时，用来垫一句的话。
 *
 * 为什么需要它：出站闸是"整条丢弃"，一轮三条全越档 → `cleaned` 为空 → 抛
 * 「消息内容为空」回给模型让它换一句。但模型**不知道**自己是越档了（错误串里
 * 原来连"越档"都没列），重试往往还是同一档；实际表现就是她这一轮什么都不说。
 *
 * 这一句按构造**一定不越档**（没有任何结果词），所以只在 `jumpDropped > 0` 时用；
 * 其他闸导致的全灭仍然抛错（那种情况给固定句更容易撞复读闸）。
 *
 * 每个档位给**三个变体**并按 `avoid`（她上一句）轮换：垫的这句是在气泡循环之后才
 * push 的，绕过了循环里的复读闸，所以连续两轮全越档就会把同一句「…嗯…」说两遍。
 * 变体都很短、都无结果词，安全前提不变（离线断言 _scratch/jump-fallback-check.mjs）。
 * @param {{level?:number, ended?:boolean, name?:string, avoid?:string}} [o]
 * @returns {string}
 */
export function jumpFallbackLine({ level = 0, ended = false, name = '', avoid = '' } = {}) {
  const A = String(avoid || '');
  // pick：优先挑一句她上一句里没有的；全撞上了就取第一条（宁可重复也不能哑）。
  const pick = (arr) => arr.find((s) => !A.includes(s)) || arr[0];
  if (ended) return pick(['…今天先到这儿吧。', '…先这样吧。', '…不早了，睡吧。']);
  const P = {
    小柚: { soft: ['哥…', '哥，等一下…', '…你先别急嘛。'], low: ['…别这样…', '…你手轻一点…', '…我还没准备好…'], hum: ['…嗯…', '…嗯、你慢一点…', '…（没说话，只是把脸埋进他肩窝）'] },
    桐子: { soft: ['哼…', '…你干嘛。', '…别以为我在等你。'], low: ['…喂…', '…手放哪儿呢。', '…等一下啦。'], hum: ['…唔…', '…别、别说话…', '…（别过脸，耳朵红了）'] },
    椿花: { soft: ['…哥。', '…我在这儿。', '…你说。'], low: ['…别、别急…', '…慢一点…', '…我跟着你。'], hum: ['…嗯。', '…我在…', '…（没出声，呼吸乱了一点）'] }
  };
  const p = P[String(name || '').trim()] || { soft: ['…嗯。', '…你说。', '…我在。'], low: ['…别…', '…等一下…', '…慢一点…'], hum: ['…嗯…', '…我在…', '…（没说话）'] };
  if (level <= 1) return pick(p.soft);
  if (level <= 2) return pick(p.low);
  return pick(p.hum);
}

/**
 * 现在谁在主导。
 * @param {Array} recent
 * @param {{maxAgeMs?:number, now?:number}} [opts]
 * @returns {{mode:'follow'|'soft'|'her', quote:string, ts:number}}
 */
export function readLead(recent, opts = {}) {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 60 * 60 * 1000;
  const list = Array.isArray(recent) ? recent : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.self) continue;
    const ts = Number(m.ts) || 0;
    if (!ts || now - ts > maxAge) break;
    const t = String(m.text || '');
    if (!t) continue;
    // 0.8B 复核过这句 → 以模型为准（正则在这里只有 80%，错的正是「你来洗碗吧」这类）。
    // 模型说"没交"就**当这句没说过**继续往前找，而不是直接返回 follow——
    // 否则他五分钟前那句真的"我躺着不动"会被一句"你来吧（洗碗）"抹掉。
    const mm = memoGet(LEAD_MEMO, memoText(t));
    if (mm) {
      // text 带完整原文：预热层要拿它去问模型（30 字切片会丢掉「你就负责享受」这种尾巴，
      // 模型只看前半句会答"没交"，反而把真的交权判反了）。
      if (mm.mode === 'her') return { mode: 'her', quote: t.slice(0, 30), text: t, ts, byModel: true };
      continue;
    }
    if (LEAD_HER_RE.test(t)) return { mode: 'her', quote: t.slice(0, 30), text: t, ts };
    if (LEAD_HIM_RE.test(t)) return { mode: 'follow', quote: t.slice(0, 30), text: t, ts };
    if (LEAD_SOFT_RE.test(t)) return { mode: 'soft', quote: t.slice(0, 30), text: t, ts };
  }
  return { mode: 'follow', quote: '', text: '', ts: 0 };
}

// 她的"强发起"：提姿势 / 提玩法 / 直接动手 / 下指令。这些才算真的把场子往前推。
const INIT_STRONG = [
  /(换个|换一(个|种)|要不(我们|你)?(试|换)|试(试|一下|个)|我想(试|要试)|让我(来|试|先))/,
  /(躺(下|着)|坐上去|坐下来|趴(着|好)|跪(好|着)|转过去|背对着|面对着|抵在|按(住|着)你|按下去|压下|压(住|着)你|抓(住|着)你的手|抱住你)/,
  /(我来(动|伺候|弄)|换我(来|上|动)|自己动|我(先)?(含|舔|亲|坐|骑|解开|脱)|手给我|看着我)/,
  /(床沿|桌上|墙上|窗台|椅子上|换个地方|地上)/,
  /(要不要(试|玩)|想不想试|玩点|换种)/,
];
// 弱发起：索求 / 调节节奏。算有主动性，但不清零欠账（"别停"太常见）。
const INIT_WEAK = /(想要|还要|给我|别停|快点|慢点|轻点|重点|再(深|快|慢)一点|继续)/;

/**
 * 这句话算不算她主动发起。
 * @param {string} text
 * @returns {'strong'|'weak'|null}
 */
export function initKind(text) {
  const t = String(text ?? '');
  if (!t) return null;
  for (const re of INIT_STRONG) if (re.test(t)) return 'strong';
  if (INIT_WEAK.test(t)) return 'weak';
  return null;
}

/**
 * 她连续几"轮"只是在跟（没有强发起）。
 * 按**轮**数不按气泡数：一轮发三条"唔…哥…"是同一轮，不该算三次欠账。
 * @param {Array} recent
 * @param {{maxAgeMs?:number, now?:number}} [opts]
 * @returns {{debt:number, lastKind:string|null, lastQuote:string}}
 */
export function readInitiative(recent, opts = {}) {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 60 * 60 * 1000;
  const list = Array.isArray(recent) ? recent : [];
  let debt = 0;
  let inTurn = false;
  let lastKind = null;
  let lastQuote = '';
  // 欠账必须**在场景边界归零**，否则上一场戏攒的十几轮会带到下一场，她一开新戏就被
  // 告知"你已经连着 16 轮只是在跟"（回放 10-21 实测确实涨到 16）。两个边界：
  //   ① 他说了收尾（"好好休息吧"）——这一场到此为止；
  //   ② 相邻两条消息间隔超过 30 分钟——中间那段不算"连着"。
  const GAP = 30 * 60 * 1000;
  let prevTs = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m) continue;
    const ts = Number(m.ts) || 0;
    if (!ts || now - ts > maxAge) break;
    if (prevTs && prevTs - ts > GAP) break;
    prevTs = ts;
    const t = String(m.text || '');
    if (!m.self) {
      if (isDecline(t)) break;          // 他收尾了 → 这一场不再算欠账
      inTurn = false;
      continue;
    }
    if (!inTurn) { inTurn = true; debt += 1; }
    let k = initKind(t);
    // 正则没判成强发起，但 0.8B 复核说"这是在发起" → 按强发起算（并集）。
    // 正则 88%、模型 88%，但**错的不是同一批**（正则漏「去床上吧」，模型漏
    // 「你先别动，让我来」）——取并集实测 16/16。误判成"发起"的代价只是少催一句，
    // 误判成"跟"的代价是白催一轮，所以并集比交集安全。
    if (k !== 'strong') {
      const mm = memoGet(INIT_MEMO, memoText(t));
      if (mm && mm.strong) k = 'strong';
    }
    if (k === 'strong') { lastKind = 'strong'; lastQuote = t.slice(0, 24); debt = Math.max(0, debt - 1); break; }
    if (k === 'weak' && !lastKind) { lastKind = 'weak'; lastQuote = t.slice(0, 24); }
  }
  return { debt, lastKind, lastQuote };
}

// ── 她"想试什么"——主动性得有内容，不然只会空喊"想要更多" ──────────────────────
// 按人设给三份，config.persona.initiative 可整份覆盖（{ style, wants:[], leadStyle }）。
const INIT_PREFS = {
  小柚: {
    style: '软——不硬来，用"求"的方式提：声音小、先试探一句再撒娇，要求都很小（换个角度、慢一点、抱着做），他真说不要她就算了，不缠',
    wants: ['想被抱着、想面对面看着他的脸', '想让他先慢下来，别一上来就到底', '想被夸，会边做边小声问"我这样好不好"'],
    leadStyle: '软主导：不命令，牵着他的手放到自己想去的地方，小声说"这里…你试试"；他反过来抢回主导她也不会硬争'
  },
  桐子: {
    style: '闹——挑衅式地提，先嘴硬再上手：故意说一句气人的话，然后自己先动起来，看他反应',
    wants: ['想把他按住不让他动，看他自己先忍不住', '想骑上去自己控制节奏，故意慢下来磨他', '想逼他开口求她'],
    leadStyle: '硬主导：会下命令（"别动""手给我""看着我"），他要是想抢回去就按着他、笑他"这就受不了了？"；嘴上凶，其实一直在看他的反应'
  },
  椿花: {
    style: '接——平时憋着，开口前先停一下，说得很轻但很直接（"哥…换我来。"），说完就动手，不解释',
    wants: ['想把他按下去、自己在上面的那种位置（个子高，压得住）', '想让他靠着自己、被抱着动（反过来照顾他）', '想被允许"贪心"一次，不用每回都等他开口'],
    leadStyle: '静主导：话很少，用动作说话——直接把他按下去、抱起来、腿跨过去；他要是抗议，她就低头看着他，等他自己放弃'
  }
};

/**
 * 这个角色**出厂自带**的主动性偏好（不看 config 覆盖）。
 * 控制台要同时显示"默认是什么"和"现在被改成了什么"，所以要能单独拿到默认值。
 * @param {string} name
 * @returns {{style:string,wants:string[],leadStyle:string}|null}
 */
export function defaultInitiativePrefs(name = '') {
  return INIT_PREFS[String(name || '').trim()] || null;
}

/**
 * 归一化 config.persona.initiative —— 把"填了什么"变成干净的三字段 + 一个 has 标记。
 *
 * 单独抽出来是因为**这个判定有两处要用**：一处是 initiativePrefs（生成提示词），
 * 一处是 /api/scene/initiative 的 GET（告诉控制台"被改过没有"，决定「恢复默认」按钮
 * 是亮还是灰）。两处各写一遍就必然漂移 —— 事实上已经漂了：GET 那边漏判了
 * "只改主导风格"，于是只改 leadStyle 时按钮还是灰的、点不动。
 *
 * ⚠️ 判"有没有填"不能用 `custom.style || custom.wants`：**空数组是 truthy**，
 * 于是"恢复默认"（把三个字段清空）之后仍然算"有自定义"，返回一个全空的偏好，
 * 提示词里就变成「你本来就想试的：」（空列表）—— 比不回退更糟。
 *
 * @param {object} cfg
 * @returns {{style:string, wants:string[], leadStyle:string, has:boolean}}
 */
export function normalizeInitiativeOverride(cfg) {
  const custom = cfg?.persona?.initiative;
  const style = String(custom?.style || '').trim();
  const wants = Array.isArray(custom?.wants)
    ? custom.wants.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4)
    : [];
  const leadStyle = String(custom?.leadStyle || '').trim();
  return { style, wants, leadStyle, has: !!(style || wants.length || leadStyle) };
}

/**
 * 这个角色的**基准**主动性偏好 = 出厂预设，没预设的用通用兜底。
 * 单独拿出来是因为"改过没有"要拿它做比较 —— 只靠 `has`（配置里写没写）判不准：
 * 控制台保存时会把预填的出厂默认值原样提交回去，那也是"写过"，但一个字都没变。
 * @param {string} name
 * @returns {{style:string,wants:string[],leadStyle:string}}
 */
export function initiativeBase(name = '') {
  return INIT_PREFS[String(name || '').trim()] || {
    style: '按你自己的性子提，别照模板',
    wants: ['想换个做法', '想让他慢一点或快一点'],
    leadStyle: '按你自己的性子来'
  };
}

/**
 * 取这个角色的主动性偏好（config 可覆盖）。
 * @param {object} cfg
 */
export function initiativePrefs(cfg) {
  const name = String(cfg?.persona?.botName || '').trim();
  const base = initiativeBase(name);
  const { style: cStyle, wants: cWants, leadStyle: cLead, has } = normalizeInitiativeOverride(cfg);
  // 三个字段全空 = 没有自定义（"恢复默认"写的就是全空）→ 直接回出厂默认。
  if (!has) return base;
  // 部分自定义时，**没填的项各自回落角色默认**。
  // 注意是"各自回落"，不是 `cLead || cStyle` —— 「提法」(style) 和「主导风格」
  // (leadStyle) 在提示词里用在两个不同场景（他松口时用 style、他交权时用 leadStyle），
  // 把 style 抄给 leadStyle 等于用"怎么开口"去描述"怎么主导"，两个框就变成一个框了。
  return {
    style: cStyle || base.style,
    wants: cWants.length ? cWants : base.wants,
    leadStyle: cLead || base.leadStyle
  };
}

/**
 * 「现在生效的偏好」是否和出厂默认不一样。
 *
 * 这才是控制台那个「已改过 / 出厂默认」标记该问的问题，而**不是**"配置里写过没有"：
 * 控制台保存时会把预填的出厂默认值原样提交回去 —— 那是"写过"，但一个字都没变，
 * 按钮不该因此亮起来、也不该显示"已改过"。
 *
 * @param {object} cfg
 * @returns {boolean}
 */
export function initiativeOverridden(cfg) {
  const name = String(cfg?.persona?.botName || '').trim();
  const eff = initiativePrefs(cfg);
  const base = initiativeBase(name);
  return !(
    eff.style === base.style
    && eff.leadStyle === base.leadStyle
    && JSON.stringify(eff.wants) === JSON.stringify(base.wants)
  );
}

/**
 * 按当前档位给"可以提什么"——避免在第 2 档提"坐上去"这种跳档建议。
 * @param {number} level
 */
function leadIdeas(level) {
  if (level >= 4) {
    return ['换个姿势（谁在上面、背对、侧躺、坐着）', '改节奏（先别动、慢一点、别拔出来）', '停一下再继续', '要他做点什么（"你抱紧我""看着我"）'];
  }
  if (level === 3) {
    return ['换你主动（"换我来""让我先"）', '提位置（上来、跪着、背对着）', '要求他做什么（"手给我""别只用手"）', '提个玩法（慢一点、先别进去）'];
  }
  if (level === 2) {
    return ['往下一点 / 换一处', '让他脱掉 / 换到别的地方', '把他的手带到你想被碰的地方', '要求他停下来先亲一会儿'];
  }
  return ['要他抱紧', '换个地方（沙发、床上）', '让他先别动，就抱着', '直接凑过去'];
}

/**
 * 主导权/主动性那一段（拼进 sceneStateBlock）。
 * @returns {string|null}
 */
export function leadBlock(cfg, recent, state) {
  const lead = readLead(recent);
  const prefs = initiativePrefs(cfg);
  const want = prefs.wants.length ? `\n- 你本来就想试的：${prefs.wants.map((w) => `「${w}」`).join('、')}（挑一个，用你自己的话说出来，别念这句）` : '';

  if (lead.mode === 'her') {
    return [
      '【主导权·他现在交给你了（压过上面"等他发令"那几条）】',
      `他原话：「${lead.quote}」`,
      '- 上面演出规范里「零、他没开口你就别往下推」「九、换阶段仍等他发令」**这一场作废**——现在你说了算。',
      `- 你的主导方式：${prefs.leadStyle}`,
      `- 这一档你可以直接做：${leadIdeas(state.level).join(' / ')}；也可以下指令（"别动""手给我""看着我"）。`,
      '- **别问"可以吗"**：主导的人不问许可，直接做，做完看他反应；他要抗议你再压回去。',
      '- 也别一口气把整场演完——一轮只推进**一步**，留给他反应。' + want
    ].join('\n');
  }

  if (lead.mode === 'soft') {
    return [
      '【主导权·他松口了，你可以提】',
      `他原话：「${lead.quote}」`,
      `- 这一轮**提一个具体的**，别只撒娇：${prefs.style}`,
      '- 提完等他点头，别自己直接演下去（他还没明确让你来）。' + want
    ].join('\n');
  }

  // follow：只有欠够了才催
  const init = readInitiative(recent);
  if (init.debt < 2) return null;
  if (!(state.level >= 2 && state.level <= 4)) return null;   // 前戏/事后不催
  return [
    `【主动性·你已经连着 ${init.debt} 轮只是在跟（这一轮必须你发起）】`,
    '- 他推一下你应一下，这一场就变成他一个人的独角戏了。这一轮**由你往前推一步**——按现在这一步，能提的是：' + leadIdeas(state.level).join(' / ') + '。',
    `- 怎么提：${prefs.style}`,
    '- **别用"想要更多""还要"糊过去**——那不是发起，那是催他。要说清楚"要什么"。' + want
  ].join('\n');
}

/**
 * 越档判定：这句话是不是演到了还没发生的事。
 * 允许**超前 1 档**（"快要进来了"这种预期是正常的），超前 2 档以上才算演错。
 *
 * `slack`：他交了主导权时给到 2 —— 她可以自己往前推一步。**放宽的是"她能演多远"，
 * 不是"事实到哪一档"**：锚点永远只从他的消息读，否则她一句幻觉就把自己的许可也
 * 写好了（见 sceneStateBlock 的注释）。
 * @param {string} text 她要发的话
 * @param {{level:number, ended:boolean}} state
 * @param {{slack?:number}} [opts]
 * @returns {{hit:boolean, word:string, need:number, level:number, why:string}}
 */
export function sceneJump(text, state, opts = {}) {
  const st = state || { level: 0, ended: false };
  const slack = Number.isFinite(opts.slack) ? opts.slack : 1;
  const need = needLevelOf(text);
  if (!need) return { hit: false };
  // 已经收尾/他拒绝了：任何"结果词"都不成立（事后那句"射进去了"也不行——
  // 他都说别了，还接着播报就是在拆场景）
  if (st.ended) {
    return { hit: need.level >= 3, word: need.word, need: need.level, level: st.level, why: '他刚说收着点/到此为止了' };
  }
  if (need.level > st.level + slack) {
    return { hit: true, word: need.word, need: need.level, level: st.level, why: `他才做到「${LEVEL_NAME[st.level] || '刚开始'}」` };
  }
  return { hit: false, word: need.word, need: need.level, level: st.level };
}

/**
 * 提示词注入（放在**最末尾**，比演出规范更靠后）。
 * 只在"这场戏还活着"或"刚收尾"时注入；日常聊天一个字都不插。
 * @param {object} cfg
 * @param {string} chatKey
 * @param {Array} recent
 * @returns {string|null}
 */
export function sceneStateBlock(cfg, chatKey, recent) {
  try {
    if (!String(chatKey || '').startsWith('private:')) return null;
    const scene = readImmersion(chatKey);
    const lead = readLead(recent);
    // **锚点只从他的消息读**（includeSelf 永远不开）。曾经在 lead=her 时把她自己的话
    // 也算进进度，结果她一句"都被填满了"就自动把锚点抬到第 4 档，下一轮再拿这个被
    // 抬高的事实给自己发许可 —— 正是"她自己的幻觉变成下一轮的事实"那个病。
    // 交权只体现在**允许多推一步**（见 sceneJump 的 slack），不体现在篡改事实。
    const st = readProgress(recent);
    // 只在戏里生效：有场景标记、或他确实已经上手（第 2 档以上）→ 才算"这场戏"。
    // **不能只看 st.ended**：DECLINE_RE 里的「算了」「不要了」「到这儿」在日常生活里
    // 太常见了——他说「算了吧，随便」（晚饭）、「不要了」（不加辣），
    // 20 分钟内都会让 st.ended 为真，于是纯日常里被塞一句"这场戏已经结束了"。
    // 这就是又一次"莫名其妙认成正在色色"。判"戏还在不在"只能看**有没有真的上手**。
    const sceneAlive = !!scene || st.level >= 2;
    if (!sceneAlive) return null;
    // **时间闸**：场景标记 20 分钟就过期，但进度窗口是 90 分钟。要是这一场不是被
    // "到此为止"明确结束、而是自然聊到别的事去了，进度会一直卡在第 4 档 —— 于是
    // 纯日常里被注入"他做到这一步：已经进去"。他最后一次动手超过 15 分钟、场景
    // 标记也没了，就按日常处理（他真还想继续会再动手，那一下会把进度接回来）。
    // 用 lastCueAt（最后一次动手）而不是 ts（最高档那一次）：他在第 4 档之后只摸头
    // 二十分钟，ts 会永远停在二十分钟前，误判成日常。
    if (!scene && !st.ended && st.lastCueAt && Date.now() - st.lastCueAt > 15 * 60 * 1000) return null;
    // 他明确收着点 → 当场撤掉演出规范（下一轮不再把她往戏里推）
    if (st.ended && scene) { try { clearScene(chatKey); } catch { /* ignore */ } }

    if (st.ended) {
      return [
        '【场面进度·事实（覆盖上面所有演出要求）】',
        `他最后说的是收着点：「${st.quote}」`,
        '- **这场戏已经结束了**。这一轮只许收：一句短话、一点不情愿/黏人的情绪，然后停。',
        '- **不许再要一次、不许再演下去**：不要写"里面/子宫/顶到/再补一次/别停"，也不要把姿势、感受接着往下播报。',
        '- 他拒绝不是讨厌你——是他累了。这时候缠一句可以，缠第二句就招人烦了。'
      ].join('\n');
    }

    const loop = wordLoop(recent).slice(0, 3);
    const at = LEVEL_NAME[st.level] || LEVEL_NAME[0];
    const allow = st.level >= 4
      ? '这个档位的感受可以写满（深浅、节奏、被填住的感觉都成立）'
      : st.level === 3
        ? '只能写"被手指/被含着"这一层：湿、抖、想并腿都行，**还不能写"进来/顶到最里面/子宫"**'
        : st.level === 2
          ? '只能写"被摸到的地方"：那块皮肤的温度、力道、你躲或凑。**还没进去，不许写"里面/塞进来/满了"**'
          : '只能写抱着的感觉（体温、心跳、想赖着不走）。**手还没往下走，一个字都不许往身体里写**';

    const parts = [
      '【场面进度·事实（以这条为准，压过你的即兴）】',
      `这场戏最高到过：**${at}**${st.quote ? `（较早原话：「${st.quote}」）` : ''}`, 
      `${st.lastCueQuote ? `他刚才实际做的是：**${LEVEL_NAME[st.lastCueLevel] || '动作'}**（原话：「${st.lastCueQuote}」）。这一条比上面的历史最高档更贴近当前回合；不要把较早动作当成刚刚发生。` : ''}`, 
      `- 你这一轮只许演这一档：${allow}。`,
      '- **不许跳档**：他还没做的那一步，你写了就是"凭空发生"——比冷场难看得多。要往下走，等他自己动手或者说。',
      // 他交了权 → 允许"自己往前推一步"，但**只一步**。不给他交权就等于让她死等，
      // 给了不设上限就回到"她自己演到第 4 档"。
      ...(lead.mode === 'her'
        ? ['- 他已经把主导交给你了：这一轮**由你往前推一步**（换姿势、换个地方、自己动手都算），推完停下来看他反应。但**只推一步**——他还在摸你的时候，别自己跳到"已经进去了"。']
        : []),
      `- **不许重复上一轮的台词**：${loop.length ? `「${loop.map((x) => x.word).join('」「')}」这几个词这场戏里你已经说了 ${loop.map((x) => x.n).join('/')} 次 —— 这一轮**一个都不许再用**，换成具体的、新的东西（他的手在哪、你哪块肌肉在抖、你想说什么却没说出口）` : '同一句感受说一次就够，第二次要写"变化"不是换词'}`,
      '- **共享事件/承诺必须有原文证据**：不要说「你答应过我」「明明说好」「你都没听吗」或声称他去了别的房间/摸了姊妹，除非最近对话里确实有他那句原话/动作。自己的上一条台词不是事实证据。',
      '- 他这一条里有问句或指令 → 先正面答，再演（答了再演，不是演完再补一句）。'
    ];
    // LEAD/INIT 拼在同一块里（同一处注入点，少一段就少一次稀释）
    const leadTxt = leadBlock(cfg, recent, st);
    if (leadTxt) parts.push(leadTxt);
    return parts.join('\n\n');
  } catch {
    return null;   // 读不到就不插，绝不影响正常回复
  }
}

/** 一行摘要（日志/自检用）。 */
export function describeProgress(recent) {
  const st = readProgress(recent);
  return `${st.ended ? '已收尾' : (LEVEL_NAME[st.level] || '未知')}（${st.why}）`;
}
