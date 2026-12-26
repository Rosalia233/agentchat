// 发送队列：所有对 QQ 的出站消息都经过这里。
// - 每会话串行（sendChain），真人化间隔（随机区间 + 按字数附加）
// - 分钟/小时限频（超限直接拒绝，工具会把错误告诉模型）
// - Markdown → 纯文本、QQ 硬长度切分、CQ 转义
// - 发出的每一条记进 ChatStore（self=true，供下一次运行当"自己的发言"）
// GATE-DEBUG（2026-10-10）：所有闸的拦截写文件，排查 noreply 用
import fs from 'node:fs';
function gateDebugLog(tag, chatKey, text) {
  try {
    const line = `${new Date().toISOString()} [${tag}] ${chatKey} ${String(text || '').slice(0, 120)}\n`;
    if (process.env.QQA_GATE_DEBUG_LOG) fs.appendFileSync(process.env.QQA_GATE_DEBUG_LOG, line, 'utf8');
  } catch { /* 调试日志失败不影响发送 */ }
}
// FMT-QUOTE（2026-10-15，Nono 家群巡检）：模型把舞台指示包上半角引号再发出来
//（实测 `姐姐～"（把半盒蜡光粉往一边推了）"还管我穿什么呀`、`"(把拼图塞回她手里)"`）——
// 台词引号 + 动作括号嵌套错乱。这里把「"（…）"」「"(…)"」两种包法都还原成纯全角括号。
// 只处理引号**紧贴**括号的情况（台词里"我想想（翻本子）"的引号不贴括号，不受影响）。
// ENTITY-QUOTE：只解码引号实体，不做全量 HTML 解码，避免改变其它标记。
import { fixQuotedDirections } from './format-guards.js';
import { getConfig, DEFAULT_CONFIG } from './config.js';

// R18-SELFIE：阶段自拍的冷却账（chatKey → 上次自拍时刻）
const r18SelfieAtMap = new Map();
// TOOLJSON-GUARD：工具参数被当成人话发出去时，把真正要说的那句抽回来
import { salvageToolJson, TOOLJSON_DEFAULTS } from './tooljson-guard.js';
import { sanitizeOutgoing } from './leak-guard.js';   // LEAK-GUARD
import { sleep, randInt, createSendChain, escapeCqText, formatClockTime, timeClaimOffsetMinutes, timePeriodIssue } from './util.js';
// GROUP-HUSH：跨机位群聊节流（2026-10-15，Nono："短而密，吵人"）
import { groupHushGate, groupHushRefund } from './group-hush.js';
import { mdToPlain, splitForQQ } from './md-to-plain.js';
// REPEAT-GUARD：出站防复读（同一句话别再说第二遍）
import { findRepeat, findPhraseLoop, findRephrasedEcho, findPropLoop, stripPropClauses, findShortReplay, stripRepeatClauses, SHORT_REPLAY_DEFAULTS, DEDUPE_DEFAULTS, PHRASE_LOOP_DEFAULTS, REPHRASE_DEFAULTS, PROP_LOOP_DEFAULTS, normalizeForRepeat } from './repeat-guard.js';
// VOCAB-GUARD：贬词只能朝哥哥，不许贴到自己身上
import { findVocabIssue, VOCAB_DEFAULTS } from './vocab-guard.js';
// NAG-GUARD：别把小事翻来覆去（攀比/讨说法/记账）
import { findNag, NAG_DEFAULTS } from './nag-guard.js';
// OUTSIDER-GUARD：别用职场顾问的嘴跟她哥说话（2026-10-25 Nono 截图②④）
import { findOutsider, OUTSIDER_DEFAULTS } from './outsider-guard.js';
// ENDING-GUARD：哥哥说过晚安/结束了之后，别再往下演
import { isExplicitAfterEnding, findActiveEnding, ENDING_DEFAULTS, hotWordHit } from './ending-guard.js';
// ECHO-GUARD：别把对方的话原样复述回来
import { findEcho, ECHO_DEFAULTS } from './echo-guard.js';
// PERSONA-VIEW（2026-10-16，Nono："这种语病经常有"）：视角/称谓兜底——
// 人称漂移改写（"你摸得她好舒服"→"摸得我"）、固化表演模板丢弃（"绑起来当人偶"）、
// 称谓矩阵（大姐说"椿花姐姐"）。纯函数模块见 persona-view.js。
import { fixPersonaView, isTemplateLine, isDepthMisfit } from './persona-view.js';
import { ADULT_INTENT_RE, resolveNsfw } from './nsfw-gate.js';
// KINSHIP-GUARD：亲属归属（小柚是哥哥的妹妹，不是"哥哥的姐姐"）
import { fixKinshipAttribution, KINSHIP_DEFAULTS } from './kinship-guard.js';
import { fixGrammar, GRAMMAR_DEFAULTS } from './grammar-guard.js';   // GRAMMAR-GUARD
import { checkContext, CONTEXT_GATE_DEFAULTS, bumpShortStreak, getShortStreak, shouldWriteCorrection } from './context-gate.js';   // CONTEXT-GATE（发言前联系上下文）
import { readCorrections } from './continuity.js';
import { writeCorrection } from './continuity.js';
import { thirdPersonSelf } from './continuity.js';
import { shapeReply } from './reply-shape.js';   // REPLY-SHAPE
import { repairBatch, BUBBLE_GUARD_DEFAULTS } from './bubble-guard.js';   // BUBBLE-GUARD
// DEGENERATE-GUARD（2026-10-29）：模型坏掉时整段退化成同一个符号（'??????'）。
// 抢救链路会把它当成品消息发出去 —— 这是出站最后一道，任何上游路径都绕不过。
import { isDegenerateOutput } from './reply-recovery.js';
// VOICE-GUARD（2026-10-20 凌晨，Nono："发了很多字但完全不想一一看完，信息量很少，
// 也不像真人会说出来的方式口吻"）：剪掉"（声音软下来）""（耳根发烫）"这类
// 写给演员看、读者看不见的舞台指示。真人括号里 0% 是这种东西。
import { stripStageDirections, stripBranchScript, VOICE_GUARD_DEFAULTS } from './voice-guard.js';
// SELF-STATE：观察她自己的发言，写全局自身状态（睡觉/在忙）
import { stateFromSelfText, writeSelfState, readSelfState, shouldNotifySleepNotice, outdoorReturnHit, bathStartFromSelfText, bathDoneFromSelfText, bathWithSisterFromSelfText, writeBathState, readBathState, settleBath, markBathDone, startSleepTick, goodnightCurfewBlock, sleepNagBrakeBlock, nightChatterBrake, recordStateBeat, waitNagHit, waitNagBrakeBlock, echoBrakeBlock, sceneCooldownActive } from './self-state.js';
import { readImmersion as readImmersionLive } from './immersion.js';   // AROUSAL-GUARD：场景激活时禁睡意判定
import { readProgress, sceneJump } from './scene-state.js';   // SCENE-STATE：场面进度锚点（越档闸）
import { shouldFollowUp } from './proactive-window.js';   // PROACTIVE-WINDOW：窗口内自发下一轮
// INTIMACY-GATE（2026-10-19，Nono："不再靠关键词来，关键词只能色色和不色色，不能卡中间来暧昧"）：
// 三档语义判定（日常/暧昧/开始），替代原来"一条正则定生死"的 soloVoiceStartSignal。
import { judgeIntimacy, writeIntimacyTier } from './intimacy-gate.js';
import { selfMoodDelta, stepMood, markFatigueSleep, soloSignalFromSelfText, soloResolve, sisterFightDelta, sisterMicroGain, sisterHelpGain, stepSatisfaction, stepDepress, DEPRESS_FAIL_HIT, stepWant, soloVoiceStart, soloVoiceStartSignal, soloVoiceAssistedSignal, soloVoiceStopSignal, soloVoiceStop, soloVoiceTick, readSoloVoice, applyRecoveryEffect } from './mood-chain.js';   // SELF-MEMORY：她自己的事件 → 心情；FATIGUE：入睡/睡醒结算；SOLO：自慰结算；SISTER：姊妹亲密值；SOLO-VOICE：自慰心声直发；RECOVERY-SETTLE：洗澡等恢复结算（BATH-UPGRADE）
// TYPING-RHYTHM：首条气泡前的"思考+打字"延迟（真人不是瞬发的）
import { thinkingDelayMs } from './typing-rhythm.js';
// FAM-PACE2（2026-09-25，Nono："家庭群互聊消息刷得太快"）：家群专用的慢节奏判定
import { isFamilyGroup } from './family-group.js';
import { shouldDropForAddressee } from './address-guard.js';   // ADDRESS-GUARD（他说给谁听）
import { isAddressedTo } from './self-talk-guard.js';          // ADDRESS-GUARD 的豁免：这轮到底有没有人叫我
// MEMORY-EXTRACT（Phase 1）：bot 发消息后丢 judge 提取人格属性记忆，只存不取
import { memoryHook } from './memory-extract.js';

// 限频回退值统一取自 DEFAULT_CONFIG，杜绝"代码默认 80 / 回退值 8 / UI 回退 8"三处打架。
const DEFAULT_MAX_PER_MINUTE = DEFAULT_CONFIG.send.maxPerMinute;
const DEFAULT_MAX_PER_HOUR = DEFAULT_CONFIG.send.maxPerHour;
// QQ 侧对机器人号的硬限流是「每分钟 5 条」（**账号级**）。被拒后等一个窗口再试一次。
const RATE_LIMIT_RETRY_MS_DEFAULT = 13000;

/**
 * STALE-GUARD（2026-09-16，主人原话："进行色色的时候也不会立马识别到我发了什么…
 * 应该要识别我发了什么后再回复，不然前言不搭后语"）
 *
 * 病灶：一批气泡在真正出门之前有一大段"思考+打字"延迟（typing-rhythm）。
 * 旧实现是 `await sleep(lead)` **一次性睡完**，期间没有任何人看新消息 ——
 * 实测最长的一次是 64.7s（3 条气泡）。他在这 60 秒里说的"慢一点""停停停"
 * 不在这一批里，话一发出来就成了自说自话。存档实证（2026-09-16 10:2x 私聊）：
 *   10:23:19 他「慢一点慢一点」 → 10:24:44 她才「（听见「慢一点」真的停住了…）」
 *   中间 10:23:12~10:23:16 她已经自己把一条线演完了。
 *
 * 治法：延迟切成小片，每片醒来查一次"这个会话有没有比他触发这批更晚的入站消息"。
 * 有 → **整批作废**（还没发的全部跳过），并通知上层立刻按新消息重排一轮
 *（重排那轮读得到最新消息，所以他看到的是"她读了我的话再回"）。
 * 已经发出去的那部分照常返回 —— 不能假装没发过。
 *
 * 默认只对私聊生效：群里人多话密，条条都打断会导致她永远开不了口。
 */
export const STALE_DEFAULTS = {
  enabled: true,
  scope: 'private',     // 'private' = 只管私聊｜'all' = 所有会话都管
  sliceMs: 1200,        // 检查分片（ms）：越小越灵敏，越大越省
  graceMs: 0,           // 宽限：新消息要比基线晚这么多毫秒才算"他刚说了新话"
  notifyCooldownMs: 8000  // 同一会话两次"作废重排"的最小间隔，防抖成死循环
};

/**
 * 去掉句首的标点前缀 —— 真人不会把「？」「……」当句子前缀用。
 *
 * 模型有很强的「用问号起手」习惯（实测 332 条里 106 条 = 32% 以标点开头：
 * 83 条「？」+ 23 条「……」），角色卡里写规则压不住，所以在发送这一层再兜一道。
 *
 * 只削「标点 + 后面还有正文」的情况：
 *   「？这牌子举给谁看的」→「这牌子举给谁看的」
 *   「……还拍」        →「还拍」
 *   「？」「……」「？！！」→ 原样保留（整条就是一声无语，这是真人的说法，不是前缀）
 *   「唔…才没有」      → 原样保留（标点不在句首，只削开头）
 */
// THINK-STRIP（2026-10-09，桐子 fork v4 实锤）：本地模型在 content 里吐空 think 壳
//（think ... /think 后面跟正文）。空壳剥掉、正文保留；后面没正文就原样返回不误删。
// 2026-10-10 修复：RegExp 构造函数里 "\s" 被解析成 "s"（非转义字符），
// 改用正则字面量避免字符串转义坑。
export function stripThinkTag(text) {
  const s = String(text ?? '');
  const m = /^\s*<think>[\s\S]*?<\/think>\s*([\s\S]*)$/.exec(s);
  if (!m) return s;
  const rest = m[1].replace(/^\s+/, '');
  return rest ? rest : s;
}

// REASONING-LEAK（2026-10-10）：MiMo v4/v2 有时在 think 壳之后吐出
// 结构化规划文本而非对话，如「内容：说xxx」「时间：12:07」「简单一句：xxx」
// 「然后接一句：」「太长了。砍半：」「我可以提议」
// 2026-10-10 二轮：v2 实弹又漏出自我评估/规划（「嗯，这符合…的规矩」「发一条就好」）。
// 2026-10-10 三轮（v4 回滚后）：椿花漏出「我可以说：…或者更软一点：…」选项展示、
//   「（一句）」括号元指令——规划不一定在开头，改全文扫描 + 开头 pattern 双检。
// 这些是模型内部规划/评估，不是角色台词。检测到就丢弃整条（不截断——截断后的残片更怪）。
export function isReasoningLeak(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  // 开头 pattern（规划文本常在最前面）
  const head = s.slice(0, 60);
  const headPatterns = [
    /^内容[：:]/,
    /^时间[：:]/,
    /^简单[一]?句/,
    /^然后接/,
    /^太长了/,
    /^砍半[：:]/,
    /^我可以提议/,
    /^说我在/,
    /^带点新内容/,
    // 二轮新增：自我评估/多条规划
    /^发[一]?条(就好|就够)/,
    /^嗯，?这(符合|是)/,
    /^这(符合|是)/,
    /^Draft[:：]/,
    /^Note[:：]/,
    /^Maybe /,
    /^Keep (it|short)/,
    /^I'll /,
  ];
  if (headPatterns.some(re => re.test(head))) return true;
  // 三轮新增：全文扫描（规划可能混在引号/对话后面）
  const anyPatterns = [
    /我可以说[：:]/,       // 选项展示「我可以说：A 或者 B」
    /或者更(软|硬|短|长)一点[：:]?/,  // 语气调节规划
    /或者更(软|硬|短|长)一点[，,]/,
    /（一句）/,             // 括号元指令
    /（两条）/,
    /然后接[一]?句[：:]/,
  ];
  if (anyPatterns.some(re => re.test(s))) return true;
  // 四轮新增（2026-10-10 椿花实弹）：整条 = 多个「」引号行 → 选项陈列不是对话
  // 「……还没醒透。」\n「……还困着呢。」 = 两个候选答案，模型在让哥哥挑
  const quoteLines = s.split('\n').map(l => l.trim()).filter(l => /^「[^」]+」$/.test(l));
  if (quoteLines.length >= 2) return true;
  // 五轮新增（2026-10-10 gate-debug 实锤）：MiMo v4/v2 的 think 剥壳后正文里
  // 混着英文规划（"Actually the character card's own tone..."）。
  // 她**永远不该说英文**——英文字符占比 > 25% = 规划泄漏，整条丢弃。
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  const cjk = (s.match(/[一-龥]/g) || []).length;
  if (letters >= 8 && letters > cjk * 0.35) return true;
  // 六轮新增（2026-10-10 15:30 实弹）：中文元推理也在泄漏——
  // "她刚才这条是在跟她自己说话"、"我要保持低能量"、"那语气还是桐子的"
  const metaPatterns = [
    /^她刚才这条/,          // 元评论其他消息
    /^我要保持(低|高)/,      // 能量规划
    /^那语气还是/,           // 语气分析
    /带点(自嘲|撒娇|犹豫)[，,]但/,  // 风格方向
    /^翻译自己的/,           // 翻译元操作
    /^\• /,                  // bullet point（规划格式）
    // 七轮新增（2026-10-10 gate-debug 实锤）：决策推理/例句展示
    /^那我不发/,             // 决策推理「那我不发。安静一轮」
    /^但等等/,               // 推理转折
    /^所以现在是/,           // 时间线推理
    /^例如[：:]/,            // 例句展示「例如：xxx」
    /^这轮还没翻篇/,         // 话题状态推理
    /都不指向我/,            // 指向性推理
    /^不过……/,              // 推理转折
    // 八轮新增（2026-10-10 16:48 实锤）：中英混合的 judge 式分析
    /^Better[:：]/,          // 英文规划「Better: xxx」
    /^这是她自己说的话/,      // judge 式分析「这不是跟风复读」
    /^这是一个人在描述/,      // judge 式分析
    /^这看起来像是/,          // judge 式分析
    /^但要注意[：:]/,         // 推理提示
    /^所以这不是/,            // judge 结论
  ];
  return metaPatterns.some(re => re.test(s));
}

// SELF-NAME-CONFUSION（2026-10-10，Nono："桐子自己说：桐子呢 很奇怪"）：
// 统一模型 + prompt 区分角色时，模型偶尔把姐妹名字搞混——
// 桐子问「桐子呢？在柜子里没找到人？」= 自己找自己。
// 修法：自己的名字出现在「X 呢？」找人文案里 → 把名字换成正确的姐妹名，
// 或者改成「她们呢？」泛指。这里用检测+丢弃（改写风险大，丢弃最稳）。
// botName 由调用方传入（sender 运行时才知道自己是哪个角色）。
export function isSelfNameConfusion(text, botName) {
  const name = String(botName || '').trim();
  if (!name || name.length < 2) return false;
  const s = String(text ?? '');
  if (!s.includes(name)) return false;
  // 自己的名字 + 找人文案（呢？/去哪/在哪/没找到/找到人）→ 身份裂开
  const patterns = [
    new RegExp(name + '\\s*[呢么吗]\\s*[？?～]'),
    new RegExp(name + '\\s*(去哪|在哪|没找到|找到人|找不到)'),
  ];
  return patterns.some(re => re.test(s));
}

// SELF-NAME-POSSESSIVE（2026-10-10，Nono："桐子这肚子上还有空着的碗"很怪）：
// 名字当物主代词用（「名字这 + 身体/物品」「名字的 + 名词」）→ 改写成"我"。
// 「桐子这肚子」→「我这肚子」；「桐子的碗」→「我的碗」。
// 保留「名字在呢」「名字去」（点名式自称是自然口语）。
export function fixNameSelfRef(text, botName) {
  const name = String(botName || '').trim();
  if (!name || name.length < 2) return text;
  let s = String(text ?? '');
  // 名字 + 这 + (名词语境)：桐子这肚子 → 我这肚子
  s = s.replace(new RegExp(name + '这(?=[一-龥])', 'g'), '我这');
  // 名字 + 的：桐子的碗 → 我的碗（仅当后面不是名字本身的一部分，如"桐子的姐姐"这种也对）
  s = s.replace(new RegExp(name + '的(?=[一-龥])', 'g'), '我的');
  return s;
}

export function stripLeadingPunct(text) {
  const s = String(text ?? '');
  const m = /^[\s？?。，,、…！!；;：:~～\-—]+([\s\S]*)$/.exec(s);
  if (!m) return s;
  const rest = m[1].replace(/^[\s]+/, '');
  return rest ? rest : s;   // 只剩标点 → 保留原样
}

// ── AT-MENTION（2026-10-26，Nono："她们@ 我的时候我这边都没有提示"）──────────────
// 病灶：模型在正文里手打「@琴音汉莎 哥，你刚才不在…」，那条只是**纯文本**。
//   onebot.sendText 只有拿到 atUserId 才会拼 {type:'at'} 段；纯文本的「@名字」
//   在 QQ 里既不高亮、也不触发任何提醒（看着像 @ 了，其实没 @）。
// 实证（家庭群 873450564 存档）：三台自发言共 2799 条，带 @ 的只有 21 条，
//   其中 @ 哥哥群昵称「琴音汉莎」的 13 条、@ 姊妹的 8 条 —— **21 条全无 at 段**。
//   调用侧也从不传 atUserId（三个 peer-core.log 里 grep atUserId 命中 0 次）。
// 修法：出站前把**句首的 @名字** 翻成真正的 at 段，并把「@名字 」从正文剥掉
//   （不剥的话 QQ 会显示成「@琴音汉莎 @琴音汉莎 哥…」）。
// 只认句首：正文中间的 @ 多半是复述/说别人，硬翻容易误伤。
// 名字→QQ 从本地存档的 senderName/senderId 取，不依赖任何静态名单。
// 抽成模块级函数（不在 sendTextBatch 里内联）是为了能被 verify-at-mention.mjs
// 直接断言：走发送咽喉会把 GROUP-HUSH / ADDRESS-GUARD / 打字延迟一起拉进来。
export function applyAtMention(chatKey, parts, { store = null, ownerQq = '' } = {}) {
  const perBubbleAt = new Array(Array.isArray(parts) ? parts.length : 0).fill(null);
  try {
    if (!Array.isArray(parts) || !String(chatKey).startsWith('group:')) return perBubbleAt;
    const atMap = new Map();
    const oq = String(ownerQq || '').trim();
    if (/^\d+$/.test(oq)) {
      // 她对哥哥的称呼：正文里常写「@哥哥」「@哥」，这两种直接指他本人
      for (const alias of ['哥哥', '哥']) atMap.set(alias, oq);
    }
    try {
      for (const mm of (store?.recent?.(chatKey, { limit: 120 }) || [])) {
        if (!mm || mm.self) continue;
        const nm = String(mm.senderName || '').trim();
        const sid = String(mm.senderId || '').trim();
        if (nm && /^\d+$/.test(sid) && !atMap.has(nm)) atMap.set(nm, sid);
      }
    } catch { /* 取不到昵称就只翻「哥哥/哥」 */ }
    if (!atMap.size) return perBubbleAt;
    // 长名字优先，否则「琴音」会先命中「琴音汉莎」的前缀
    const names = [...atMap.keys()].sort((a, b) => b.length - a.length);
    for (let i = 0; i < parts.length; i++) {
      const s = String(parts[i] || '');
      if (!s.startsWith('@')) continue;
      for (const nm of names) {
        if (!s.startsWith('@' + nm)) continue;
        const rest = s.slice(1 + nm.length).replace(/^[\s\u3000，,、:：]+/, '');
        if (!rest.trim()) break;          // 剥完是空的 → 不剥，宁可留纯文本
        perBubbleAt[i] = atMap.get(nm);
        parts[i] = rest;
        console.log(`[sender] AT-MENTION ${chatKey}：句首「@${nm}」→ 真 at 段（${perBubbleAt[i]}）`);
        break;
      }
    }
  } catch (e) { console.log('[sender] AT-MENTION 异常（按纯文本发）：' + (e?.message || e)); }
  return perBubbleAt;
}

export class SendQueue {
  constructor({ onebot, store, onSent = null, onStale = null, webSend = null }) {
    this.onebot = onebot;
    this.store = store;
    // 自有 Web 载体：仍走同一 SendQueue/留档，只替换最终传输出口。
    this.webSend = webSend;
    this.onSent = onSent;
    // STALE-GUARD：一批话因为"他刚说了新话"作废时通知上层（重排一轮）
    this.onStale = onStale;
    this.chains = new Map();      // chatKey -> enqueue fn
    this.minuteTimes = new Map(); // chatKey -> [ts]
    this.hourTimes = new Map();   // chatKey -> [ts]
    this.staleNotifiedAt = new Map();  // chatKey -> ts（作废通知冷却）
    this.recentSent = new Map();  // "chatKey::text" -> ts（内容指纹去重，0.4 并入）
  }

  /** 这个会话里"别人说的"最新一条的时间戳（没有 = 0）。 */
  #lastInboundTs(chatKey) {
    try {
      const recent = this.store?.recent?.(chatKey, { limit: 20 }) || [];
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        const m = recent[i];
        if (m && !m.self) return Number(m.ts) || 0;
      }
    } catch { /* 读不到就当没有新消息：宁可发，别卡死 */ }
    return 0;
  }

  /**
   * 可打断的等待：分片睡，每片醒来查一次新入站。
   * @returns {Promise<boolean>} true = 被打断（他刚说了新话）
   */
  async #sleepGuarded(chatKey, ms, baselineTs) {
    if (!(ms > 0)) return false;
    const cfg = { ...STALE_DEFAULTS, ...((getConfig().send && getConfig().send.staleGuard) || {}) };
    if (cfg.enabled === false) { await sleep(ms); return false; }
    if (cfg.scope === 'private' && !String(chatKey).startsWith('private:')) { await sleep(ms); return false; }
    const slice = Math.max(200, Number(cfg.sliceMs) || STALE_DEFAULTS.sliceMs);
    const grace = Math.max(0, Number(cfg.graceMs) || 0);
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(slice, left));
      if (this.#lastInboundTs(chatKey) > baselineTs + grace) return true;
    }
  }

  /** 作废通知（带冷却，避免"作废→重排→又作废"刷成死循环）。 */
  #notifyStale(chatKey, texts) {
    const cfg = { ...STALE_DEFAULTS, ...((getConfig().send && getConfig().send.staleGuard) || {}) };
    const cd = Math.max(0, Number(cfg.notifyCooldownMs) || 0);
    const last = Number(this.staleNotifiedAt.get(chatKey)) || 0;
    const now = Date.now();
    if (cd && now - last < cd) return false;
    this.staleNotifiedAt.set(chatKey, now);
    try { this.onStale?.({ chatKey, texts, at: now }); } catch { /* 通知失败不影响主流程 */ }
    return true;
  }

  #chain(chatKey) {
    if (!this.chains.has(chatKey)) this.chains.set(chatKey, createSendChain());
    return this.chains.get(chatKey);
  }

  /**
   * ACCOUNT-WIDE 限流（2026-09-15 重构）：
   *   ① 窗口按**账号**算 —— QQ 的"每分钟 5 条"是账号级，按会话计数会让 A群+B群各自"没超"、合起来被拒。
   *   ② **排队等额度，不抛错** —— 旧实现超限直接 throw，调用方把这条气泡当失败**丢掉**（静默丢消息）。
   */
  #windowMs() {
    const cfg = getConfig().send;
    return Math.max(1000, Number(cfg.rateWindowMs) || 60000);
  }

  /** 还要等多久才有额度（ms）；0 = 现在就能发。 */
  #slotWaitMs() {
    const cfg = getConfig().send;
    const now = Date.now();
    const win = this.#windowMs();
    const max = Math.max(1, Number(cfg.maxPerMinute) || DEFAULT_MAX_PER_MINUTE);
    const bucket = '__account__';
    const minute = (this.minuteTimes.get(bucket) || []).filter((t) => now - t < win);
    this.minuteTimes.set(bucket, minute);
    if (minute.length < max) return 0;
    return Math.max(50, minute[0] + win - now + 50);   // 最老那条滑出窗口就有位置（+50ms 边界余量）
  }

  async #acquireSlot(chatKey) {
    const cfg = getConfig().send;
    const now = Date.now();
    const hour = (this.hourTimes.get('__account__') || []).filter((t) => now - t < 3600000);
    if (hour.length >= Math.max(1, Number(cfg.maxPerHour) || DEFAULT_MAX_PER_HOUR)) {
      throw new Error(`发送频率超限（每小时最多 ${cfg.maxPerHour || DEFAULT_MAX_PER_HOUR} 条）`);
    }
    const maxWaitMs = 3 * this.#windowMs();
    for (let waited = 0; ;) {
      const wait = this.#slotWaitMs();
      if (wait <= 0) break;
      if (waited + wait > maxWaitMs) {
        throw new Error(`发送频率超限（每分钟最多 ${cfg.maxPerMinute || DEFAULT_MAX_PER_MINUTE} 条），等太久放弃`);
      }
      console.log(`[sender] 限流排队：等 ${Math.round(wait / 1000)}s（1 分钟额度已满，不丢这条）`);
      await sleep(wait);
      waited += wait;
    }
    const t = Date.now();
    this.minuteTimes.set('__account__', [...(this.minuteTimes.get('__account__') || []), t]);
    this.hourTimes.set('__account__', [...hour, t]);
    void chatKey;   // 保留参数：日志/诊断里可能要用是哪个会话触发的
  }

  #gap(text, isLast, chatKey = '') {
    const cfg = getConfig().send;
    const min = Math.max(200, Number(cfg.minGapMs) || 1000);
    const max = Math.max(min, Number(cfg.maxGapMs) || 3000);
    if (isLast) return 0;
    // ── GAP-FIRST-BUBBLE（2026-10-27 14:0x，实锤）────────────────────────────
    // 病灶：这段"气泡间隔"原来被算在**第一条气泡之前**（调用方 i=0 传 isLast=false，
    // 而 i=1 last 反而 return 0）——整段间隔错位到了开头。家群 15~28s 叠在首条上 →
    // 模型 18.6s 就算完了，她还要再等 25.8s 才发出第一条：
    //   13:26:20 模型返回 → 13:26:46 才出现「喏，刚出锅的」（实测这条 45.7s 的会话）。
    // 现场账本：家群 p50 47s / p90 67s，其中 prefill ~18s + decode ~2s 是真在算，
    // **20~28s 是纯人工等待**，用户完全看不见（她"想"多久没人在意）。
    // 修法：调用方 i=0 时直接跳过（见 sendTextBatch），这里只负责**气泡之间**的间隔。
    // 气泡之间的 15~28s"有一搭没一搭"手感保持不变。
    // FAM-PACE2（2026-09-25，Nono："家庭群互聊消息刷得太快"）：家群气泡间隔
    // 不走 turbo/fast 紧凑档——家人在客厅里搭话，连着说也是慢悠悠的。
    // 12~22s + 字数加成，配合 FAM-PACE2 的首条延迟，把家群节奏从秒级降到十秒级。
    const fam = (() => { try { return isFamilyGroup(chatKey); } catch { return false; } })();
    if (fam) {
      const byLen = Math.min(3000, String(text || '').length * 30);
      // FAM-PACE11（2026-10-30，Nono："回复速度有点太慢了"）：条间间隔**分人**。
      // 15~28s 是给"姊妹之间有一搭没一搭"定的（FAM-PACE6），但同一条规则也
      // 砸在**回哥哥**的连发上——他刚说完话，第一句 0.4s 就出来了，第二句
      // 却要再等 15~28s，体感就是"说到一半人没了"。实测 afterModel：
      // 私聊 p50 3.0s，家群 p50 10.0s / p90 39.0s —— 差额几乎全在这里。
      // 回哥哥 → 2.5~5s + 字数加成（≤9s），仍然是一句一句打出来，但不晾人。
      const ownerQq = String(getConfig().persona?.ownerQq || getConfig().persona?.adminQq || '').trim();
      let replyingToOwner = false;
      try {
        replyingToOwner = !!(ownerQq && (this.store?.recent?.(chatKey, { limit: 14 }) || [])
          .some((m) => m && !m.self && String(m.senderId || '') === ownerQq
            && (Date.now() - (Number(m.ts) || 0)) < 180_000));
      } catch { /* 读不到就按姊妹互聊走 */ }
      if (replyingToOwner) return Math.min(9000, randInt(2500, 5000) + byLen);
      // FAM-PACE6（2026-09-29）：姊妹互聊条间 15~28s（原 12~22s），原样保留。
      return Math.min(36000, randInt(15000, 28000) + byLen);
    }
    // TURBO-GAP（2026-09-17 三调，Nono："消息间隔达到 3 秒"）：
    // typing 档位选了 turbo/秒回时，气泡间隔用紧凑区间 3~4.5s（字数加成保留但压半），
    // 快节奏的人连着发也不再"抢话感"。
    const speed = String(cfg?.typing?.speed || '');
    if (speed === 'turbo' || speed === 'fast') {
      const tMin = 3000;
      const tMax = 4500;
      const byLen = Math.min(1500, String(text || '').length * 10);   // 长句微加，最多 +1.5s
      return Math.min(6000, Math.max(tMin, randInt(tMin, tMax) * 0.7 + byLen * 0.3));
    }
    const byLength = Math.min(8000, (String(text || '').length) * (Number(cfg.byLengthMs) || 20));
    return Math.min(15000, Math.max(min, randInt(min, max) * 0.5 + byLength * 0.5));
  }

  /**
   * 发送一批文本消息（一条或多条）。
   * options: { replyToMessageId, atUserId }
   * 返回 { sent: [{text, messageId}], failed: [{text, error}] }；全部失败时抛错。
   */
  /**
   * 入睡通知（SLEEP-NOTICE，2026-09-17）：她在群里说了要睡 → 私聊告诉他一声。
   *
   * 单向：只发这一条，不等回复，也不会因此产生任何主动行为。
   * 睡眠状态照旧生效 —— 他回普通内容她仍然不理，只有喊醒词 / 接触词才会醒
   *（所以"又继续聊起来"不会发生）。
   * 文案可覆盖：config.selfState.sleepNoticeText（支持 {said} / {group}）。
   */
  async #notifyOwnerSleep(groupChatKey, saidText) {
    const cfg = getConfig();
    const c = { sleepNoticeText: '', ...((cfg && cfg.selfState) || {}) };
    const owner = String(cfg?.persona?.ownerQq || cfg?.persona?.adminQq || '').trim();
    if (!/^\d+$/.test(owner)) return;
    const target = `private:${owner}`;
    if (String(groupChatKey) === target) return;
    // SLEEP-NOTICE-VARIANTS（2026-10-02，实锤：同一句晚安 9-27~10-02 一字不差
    // 重复 5 次，模板感重）：默认改轮换池（按天轮换，当天稳定不破缓存）。
    //
    // SLEEP-NOTICE-BRIEF（2026-10-17，Nono 定调：**入睡通知就该只是一句晚安**）：
    //   旧 5 条撤回的原因是它们都把"晚安"讲成了一段交代——说明自己要去群里眯着、
    //   嘱咐他有事喊一声、顺带提醒他早点歇（"找我的话直接喊。""你要找我记得喊我。"
    //   "别忘了也早点歇。"）。真人临睡前私聊往往就两个字，说多了反而像客服下班播报；
    //   而且这类长句实锤撞过 REPLAY-GUARD（peer-core.log 10-16 17:33：同一句 24h 内
    //   逐字重复被拦下）。轮换池保留不是为了花哨，就是为了不被自己的复读闸咬到：
    //   措辞极简、不带动作描写、不交代后续安排、也不反过来叮嘱他。
    const SLEEP_NOTICES = [
      '哥，晚安～',
      '哥哥，晚安。',
      '哥，我先睡啦，晚安。',
      '晚安，哥。明天见～',
      '困了，哥晚安。'
    ];
    const dayIdx = Math.floor(Date.now() / 86400000);
    // SLEEP-NOTICE-ARRAY（2026-10-17）：sleepNoticeText 原本只吃单条字符串，
    //   一旦在配置里覆盖就退化成"每天同一句"，反而会撞上自己的 REPLAY-GUARD。
    //   这里允许配成数组，复用同一套按天轮换；单串行为完全不变（向后兼容）。
    const custom = c.sleepNoticeText;
    const tpl = Array.isArray(custom) && custom.length
      ? String(custom[dayIdx % custom.length])
      : String(custom || SLEEP_NOTICES[dayIdx % SLEEP_NOTICES.length]);
    const text = tpl
      .replace(/\{said\}/g, String(saidText || '').slice(0, 30))
      .replace(/\{group\}/g, String(groupChatKey).split(':')[1] || '');
    // allowDuringSleep：入睡通知是"她刚睡着"那一刻发的（状态已是 sleeping），
    // 不带这个标记会被 SLEEP-OUTBOUND-GATE 拦下（通知就永远到不了他手上）。
    await this.sendTextBatch(target, [text], { allowDuringSleep: true });
  }

  // ── SOLO-VOICE 被动心跳链（2026-09-19）────────────────────────────────────
  // 她开始自慰后即使模型沉默（他也不说话），心声也要按时间轴推进。
  // setTimeout 链自续：每次醒来 tick 一次，有 lines 就发；状态 off/高潮收尾/30min
  // 过期 → 链自然终止。进程重启后链断（状态还在但无人推）——readSoloVoice 的
  // 30 分钟上限保证不会留下"永不结束"的僵尸状态。
  #soloVoiceTimer = null;

  #soloVoiceLoopStop() {
    if (this.#soloVoiceTimer) { clearTimeout(this.#soloVoiceTimer); this.#soloVoiceTimer = null; }
  }

  #soloVoiceLoop(chatKey) {
    this.#soloVoiceLoopStop();
    const step = () => {
      this.#soloVoiceTimer = null;
      try {
        const tick = soloVoiceTick({ cfg: getConfig(), now: Date.now() });
        if (!tick.lines || !tick.lines.length) {
          if (tick.off || tick.finished) return;   // 状态没了/收尾了：链终止
          this.#soloVoiceTimer = setTimeout(step, 100 * 1000);   // 没到点：100s 后再看
          return;
        }
        (async () => {
          await sleep(randInt(3000, 8000));
          await this.sendTextBatch(chatKey, tick.lines, { voice: true });
          console.log(`[solo-voice] ${chatKey}：${tick.stage} 阶段心声（被动心跳）${tick.lines.length} 条已发${tick.finished ? '（收尾）' : ''}`);
        })().catch(() => { /* 静默 */ }).finally(() => {
          if (tick.finished) { this.#soloVoiceLoopStop(); return; }
          this.#soloVoiceTimer = setTimeout(step, 100 * 1000);
        });
      } catch { this.#soloVoiceTimer = setTimeout(step, 100 * 1000); }
    };
    this.#soloVoiceTimer = setTimeout(step, 100 * 1000);   // 首个被动 tick 在开始 100s 后
  }

  async sendTextBatch(chatKey, messages, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' && kind !== 'private' && kind !== 'web') throw new Error(`非法会话 key：${chatKey}`);
    // HUSH-REFUND（2026-10-29）：这批占的节流名额。链上任何一闸把整批清空就还回去
    // （见 group-hush.js 的 groupHushRefund 注释：实测 69 轮"写好却没发出去"，
    //  名额却已经用掉，把真正要说话的那台也一起扣下了）。
    let __hushClaim = 0;
    let __hushGateRef = null;
    // GROUP-HUSH（2026-10-15）：群聊跨机位节流——60s 内已有 3 批 → 这批不发；
    // 已有 1-2 批 → 推迟几秒错开（她"听着姊妹说话，慢半拍再开口"）。
    // OWNER-HUSH-EXEMPT（2026-10-18，Nono："我说的话优先级回复最高"）：哥哥最近
    // 3 分钟内说过话、而**这台机位还没接过他那句**（他最后一条比他之后自己的发言新）
    // 时，跳过整批扣下——否则姊妹刷满 3 批就把"回哥哥"这条挤掉，他等半天没人答。
    try {
      let __ownerWaiting = false;
      try {
        if (String(chatKey || '').startsWith('group:')) {
          const ownerQq = String(getConfig()?.persona?.ownerQq || '').trim();
          const rec = (this.store?.recent?.(chatKey, { limit: 40 }) || []);
          const lastOwner = ownerQq ? rec.filter((m) => m && !m.self && String(m.senderId) === ownerQq).at(-1) : null;
          // OWNER-HUSH-WIDEN（2026-10-20 凌晨巡检）：家庭群把 3 分钟放宽到 10 分钟。
          // 实测 10-19 10:35 他发「早」，这条回复 326 秒后才有人接 —— 日志里那批
          // 被 GROUP-HUSH 整批扣下（"60s 内已发 3 批"）。家群里三姐妹刷得快，
          // 从"他说话"到"本台生成完准备发"常常已经过去 3~5 分钟，原来 3 分钟的
          // 豁免窗口在生成完成时早就过期了，等于白设。家群是"他喊一声必须有人应"，
          // 窗口给到 10 分钟才够覆盖一次完整生成 + 排队。
          const __win = isFamilyGroup(chatKey) ? 10 * 60 * 1000 : 3 * 60 * 1000;
          if (lastOwner && Date.now() - (Number(lastOwner.ts) || 0) < __win) {
            const lastSelf = rec.filter((m) => m && m.self).at(-1);
            __ownerWaiting = !lastSelf || Number(lastSelf.ts) < Number(lastOwner.ts);
          }
        }
      } catch { __ownerWaiting = false; }
      const __hush = groupHushGate(chatKey, { bypass: __ownerWaiting });
      if (__hush.ok) { __hushClaim = __hush.claim; __hushGateRef = groupHushRefund; }
      if (!__hush.ok) {
        console.log(`[sender] GROUP-HUSH ${chatKey}：60s 内已发 ${__hush.recent} 批 → 这批整批扣下（太吵）`);
        // HUSH-RETRY（2026-10-20 凌晨巡检）：原来这里直接丢掉整批。可如果是
        // "他刚说完话、这台正要回"被扣下，等于他那句话没人接 —— 生成都做完了，
        // 白花一次模型调用，人还被晾着。家群里改成延后重发一次：
        // 等过 60s 窗口（最多 75s）再发，别再参与一次节流判定。
        if (isFamilyGroup(chatKey) && __ownerWaiting) {
          const waitMs = 62_000 + Math.floor(Math.random() * 13_000);
          console.log(`[sender] HUSH-RETRY ${chatKey}：这句是回哥哥的，延后 ${Math.round(waitMs / 1000)}s 再发（不丢）`);
          try {
            await sleep(waitMs);
          } catch { /* ignore */ }
          // 重试时不再受节流限制（已经等过窗口了，再扣就真没人答了）
        } else {
          return { sent: [], failed: [], skipped: [], hushed: true };
        }
      } else if (__hush.stagger) {
        await sleep(__hush.stagger);
      }
    } catch { /* 节流失败不影响正常发送 */ }
    const list = Array.isArray(messages) ? messages : [messages];
    if (!list.length) throw new Error('消息列表为空');
    const hardSplitAt = Number(getConfig().send?.hardSplitAt) || 0;
    // REPLY-SHAPE：先把模型给的消息收敛成"配置允许的条数/字数"，再走 QQ 硬切
    const cleaned = [];
    // NAME-PREFIX-GUARD（2026-09-25，家庭群实测实锤：椿花发出了「桐子：知道啦，半盘归我」
    // ——把姊妹的台词连冒号前缀一起当自己的话发出）。模型从聊天记录的「名字：正文」
    // 格式里抄了一整行。这里剥掉句首的说话人前缀：只认「已知人名 + 冒号」开头。
    const cfgNow = getConfig();
    // OWNER-NICK-PREFIX（2026-10-18 10:0x 实锤）：椿花在家庭群发出
    // 「琴音汉莎：（伸手捏住你的脸颊）小椿，今天也要当哥哥的妹妹哦…」——她照抄了
    // 聊天记录里**哥哥的群昵称 + 冒号**当自己的话。原名单只有 bot 名和称呼，哥哥的
    // 群昵称（会变：琴音汉莎 / 藤田琴音…）不在里面，于是漏网。这里把他近期用过的
    // 昵称一并收进名单（只收 owner 本人的 senderName，不会误伤群友）。
    const __ownerNick = [];
    try {
      const __oq = String(cfgNow.persona?.ownerQq || '').trim();
      if (__oq && this.store?.recent) {
        for (const mm of (this.store.recent(chatKey, { limit: 120 }) || [])) {
          if (mm && !mm.self && String(mm.senderId || '') === __oq && mm.senderName) __ownerNick.push(String(mm.senderName));
        }
      }
    } catch { /* 取不到昵称就用静态名单 */ }
    const knownNames = [
      String(cfgNow.persona?.botName || ''),
      String(cfgNow.persona?.selfNickname || ''),
      ...(Array.isArray(cfgNow.store?.peerBots) ? cfgNow.store.peerBots : []),
      ...__ownerNick,
      '小柚', '桐子', '椿花', '姐姐', '大姐', '二姐', '哥哥', '哥', '我'
    ].map((x) => String(x || '').trim()).filter((x) => x.length >= 2 || x === '哥' || x === '我');
    const stripNamePrefix = (t) => {
      let s = String(t || '').trim();
      // TRANSCRIPT-PREFIX（2026-10-29，实测 5/361 轮）：她直接抄了聊天记录整行——
      //   「#-1245506478 琴音汉莎：来睡觉吧你们三 / 我：（打了个哈欠）…」
      //   「[10-28 10:55] 小柚：柚子__，手好重哦～」
      // 原来只剥「名字：」，于是 `#-1245506478 ` 和 `[10-28 10:55] ` 整段发进群里。
      // 这两种都是**记录的样子**，不是说话的样子，一律剥掉（可能叠两层，循环剥）。
      for (let guard = 0; guard < 4; guard += 1) {
        const before = s;
        s = s.replace(/^#-?\d{4,}\s+/, '')                       // #-1245506478 前缀
             .replace(/^\[\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '')  // [10-28 10:55]
             .replace(/^\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '')      // [10:55]
             .trim();
        if (s === before) break;
      }
      const mm = /^([\u4e00-\u9fa5A-Za-z0-9]{1,6})\s*[：:]\s*(.+)$/s.exec(s);
      if (!mm) return s === String(t || '').trim() ? t : s;
      const name = mm[1];
      // 自己的名字开头也剥（「椿花：xxx」发出去同样是格式错误）
      if (knownNames.includes(name)) {
        console.log(`[sender] NAME-PREFIX-GUARD ${chatKey}：剥掉说话人前缀「${name}：」`);
        return mm[2].trim();
      }
      return s;
    };
    // ── 出口四闸的预计算（2026-10-04，Nono"全修了"）────────────────────────────
    // ① SLEEP-OUTBOUND-GATE 的兜底对象；② OWNER-GOODNIGHT-CURFEW 需要"哥哥在这个
    // 会话最新的一条话"；③ SLEEP-NAG-BRAKE 需要她自己最近的发言；④ NIGHT-CHATTER-BRAKE
    // 需要最后一条别人发言/她自己最新发言。每批取一次。
    let __ownerLast = null;
    let __recentSelf = [];
    let __ownerQq = '';
    let __lastOtherTs = 0;
    let __lastSelfTs = 0;
    try {
      const __rec = (this.store?.recent?.(chatKey, { limit: 30 }) || []);
      __ownerQq = String(getConfig()?.persona?.ownerQq || '').trim();
      for (let i = __rec.length - 1; i >= 0; i--) {
        const __m = __rec[i];
        if (!__m || __m.self) continue;
        if (__ownerQq && String(__m.senderId || '') === __ownerQq) { __ownerLast = { ts: Number(__m.ts) || 0, text: String(__m.text || '') }; break; }
      }
      __recentSelf = __rec.filter((m) => m && m.self).map((m) => ({ ts: Number(m.ts) || 0, text: String(m.text || '') }));
      __lastSelfTs = __recentSelf.length ? Number(__recentSelf[__recentSelf.length - 1]?.ts) || 0 : 0;
      __lastOtherTs = __rec.reduce((mx, __m) => (__m && !__m.self && Number(__m.ts) > mx ? Number(__m.ts) : mx), 0);
    } catch { /* 取不到就当没有——各闸自己兜底 */ }
    // ── ADDRESS-GUARD（2026-10-21 01:1x，Nono："识别我在和谁说话，另外的人就不要抢话"）──
    // 实测时间线见 src/address-guard.js 头部。要害是**时机**：
    //   prompt.js 的 PEER-AT 只在**唤醒时**判一次，可三台是错峰生成 10~100 秒的 ——
    //   它们是被「你们都睡了吗」一起唤醒的，等草稿出来，他早就换成 @小柚 了。
    //   判决用的是旧批，草稿却是现在才发 —— 观感就是"抢话"。
    //   所以出站前拿「他最新那条」重判一次收件人；指向别的姊妹 → 让一让再决定
    //   （让多久、让到什么程度见下面的执行段，不是一刀切丢掉）。
    // 只对家庭群生效（三台共享一个主人的场景才需要让路）。
    let __addrDrop = { drop: false, why: '', addressee: 'all' };
    let __addrNames = null;
    try {
      if (String(chatKey || '').startsWith('group:') && isFamilyGroup(chatKey)) {
        __addrNames = {
          myNames: [
            String(cfgNow.persona?.botName || ''),
            String(cfgNow.persona?.selfNickname || ''),
            String(this.onebot?.selfNickname || '')
          ],
          peerNames: [
            ...(Array.isArray(cfgNow.store?.peerBots) ? cfgNow.store.peerBots : []),
            ...(Array.isArray(getConfig()?.peerBridge?.peers) ? getConfig().peerBridge.peers : [])
          ]
        };
        __addrDrop = shouldDropForAddressee(__ownerLast, __addrNames);
        // 但「他最新那句冲别人去的」≠「我不该说话」：我的草稿可能是**在回更早那条**。
        // 实测 01:00:18 他@小柚「吵醒你啦？」，小柚 63 秒后才答 —— 那时他已经转去
        // @椿花 了。她那句不是抢话，只是慢。所以再看一眼**这轮的触发批**：
        // 里面有 @/引用到我，就说明我确实是被叫的那个，放行。
        if (__addrDrop.drop) {
          const __trig = Array.isArray(options?.session?.trigger) ? options.session.trigger : [];
          if (__trig.length) {
            const __amMe = isAddressedTo(__trig, {
              selfNickname: options?.selfNickname || cfgNow.persona?.selfNickname || '',
              botName: options?.botName || cfgNow.persona?.botName || '',
              selfId: String(this.onebot?.selfId || this.onebot?.uin || '')
            });
            if (__amMe) __addrDrop = { drop: false, why: 'trigger-addressed-me', addressee: 'me' };
          }
        }
      }
    } catch { /* 判定失败照常发送 */ }
    // ── ADDRESS-GUARD 执行：不是硬丢，是"让一让"──────────────────────────────
    // 为什么不硬丢：他那句真没人接的时候（姊妹那批被 GROUP-HUSH 扣着、被判
    // REASONING-LEAK、或者正卡在生成里），三台一起闭嘴 = 「他说话没人理」，
    // 比抢一句难看得多（10-19 已经为此专门修过 FAM-OWNER-WAKES）。
    // 为什么要**轮询**而不是等一个固定短窗：实测她接一句要 55~90 秒
    // （01:00:18 他@小柚 → 01:01:21 她才出声；01:04:29 他@椿花 → 01:05:58 她才出声）。
    // 原来那版只让 18~25 秒，等不到人 → 照发，等于没装。所以改成每 8 秒回看一眼、
    // 最多 90 秒，三种结局：
    //   ① 她接上了          → 整批丢掉（不抢话）
    //   ② 他改口叫我了      → 立刻发（"他一个个答话"时这步最常见）
    //   ③ 90 秒真没人接      → 只发**第一句**（"简单顺着话题"，不刷屏也不晾着他）
    let __addrOnly1 = false;
    try {
    if (__addrDrop.drop) {
      const __ADDR_MAX = 90000;
      const __ADDR_STEP = 8000;
      const __deadline = Date.now() + __ADDR_MAX;
      let __verdict = 'timeout';
      let __addrOwner = { ts: Number(__ownerLast?.ts) || 0, text: String(__ownerLast?.text || '') };
      console.log(`[sender] ADDRESS-GUARD ${chatKey}：他那句「${__addrOwner.text.slice(0, 26)}」是冲姊妹去的 → 先让一让（最多 ${__ADDR_MAX / 1000}s）`);
      while (Date.now() < __deadline) {
        try { await sleep(__ADDR_STEP); } catch { break; }
        let __rec2 = null;
        try { __rec2 = this.store?.recent?.(chatKey, { limit: 20 }) || []; } catch { __rec2 = null; }
        if (!__rec2) continue;
        // ① 他又说话了 → 拿最新那条重判（可能已经改成叫我了）
        let __fresh = null;
        for (let i = __rec2.length - 1; i >= 0; i--) {
          const __m = __rec2[i];
          if (!__m || __m.self) continue;
          if (__ownerQq && String(__m.senderId || '') === __ownerQq) { __fresh = __m; break; }
        }
        if (__fresh && (Number(__fresh.ts) || 0) > __addrOwner.ts) {
          const __nt = { ts: Number(__fresh.ts) || 0, text: String(__fresh.text || '') };
          const __again = shouldDropForAddressee(__nt, __addrNames);
          __addrOwner = __nt;
          if (!__again.drop) { __verdict = 'owner-switched'; break; }
        }
        // ② 有人接上了（他之后有别人的发言；她自己的不算）
        const __spoke = __addrOwner.ts > 0 && __rec2.some((__m) => __m && !__m.self
          && String(__m.senderId || '') !== __ownerQq
          && Number(__m.ts) > __addrOwner.ts);
        if (__spoke) { __verdict = 'peer-spoke'; break; }
      }
      if (__verdict === 'peer-spoke') {
        console.log(`[sender] ADDRESS-GUARD ${chatKey}：姊妹接上了 → 本批整条丢掉（不抢话）`);
        if (__hushClaim && __hushGateRef) { try { __hushGateRef(chatKey, __hushClaim); } catch { /* ignore */ } }
        return { sent: [], failed: [], skipped: [], addresseeDrop: true };
      }
      if (__verdict === 'timeout') {
        __addrOnly1 = true;
        console.log(`[sender] ADDRESS-GUARD ${chatKey}：${__ADDR_MAX / 1000}s 没人接 → 只留第一句（简单顺着话题，不刷屏）`);
      } else {
        console.log(`[sender] ADDRESS-GUARD ${chatKey}：他改口叫我了 → 本批照发`);
      }
    }
    } catch (e) {
      // 这道闸是"锦上添花"，绝不能因为它自己出岔子把话堵住 —— 出错就照常发。
      console.log(`[sender] ADDRESS-GUARD ${chatKey}：判定异常（${e?.message || e}）→ 照常发送`);
    }
    const __effList = __addrOnly1 && list.length > 1 ? list.slice(0, 1) : list;
    // 这一轮她**是不是被叫到的** —— 决定"全灭时要不要垫一句"（2026-10-21）。
    // 私聊 = 他就是在跟她说话，永远算被叫到；
    // 群聊 = 只有 @/引用/点名到她才算。
    // 为什么需要这个区分：扫 15 次「正文抢救失败」，全部在家庭群、全是重复类闸
    // （REPEAT-GUARD 相似度 0.99 / PROP-LOOP「碗」30 分钟第 8 次）——
    // 那几次她只是自己想接一句又跟前文重了，沉默本来就是对的，垫一句纯属噪音。
    // 真正难看的只有「他被点名了却没人应」。
    let __wasAddressed = String(chatKey || '').startsWith('private:');
    try {
      if (!__wasAddressed && String(chatKey || '').startsWith('group:')) {
        const __trigA = Array.isArray(options?.session?.trigger) ? options.session.trigger : [];
        if (__trigA.length) {
          __wasAddressed = isAddressedTo(__trigA, {
            selfNickname: options?.selfNickname || getConfig()?.persona?.selfNickname || '',
            botName: options?.botName || getConfig()?.persona?.botName || '',
            selfId: String(this.onebot?.selfId || this.onebot?.uin || '')
          });
        }
      }
    } catch { /* 判定失败按"没叫到"处理，宁可不垫 */ }
    // SCENE-JUMP 的记账：整批都被越档闸拦掉时用它决定"垫一句"还是"抛错让模型重说"。
    let __jumpDropped = 0;
    let __jumpLevel = 0;
    let __jumpEnded = false;
    for (const m of __effList) {
      // 去句首标点前缀（"？xxx" / "……xxx" → "xxx"）。放在最外层，
      // 保证记录进 ChatStore 的、以及模型下一轮看到的历史，都是削过的版本，口径一致。
      let raw = String(m ?? '');
      // VOICE-PAREN（2026-10-19）：心声（SOLO-VOICE）走的是零 LLM 模板，原文是
      // `*动作*……台词……`。mdToPlain 会把星号全剥掉 → 落地成裸叙述
      //（"把腿夹紧，手隔着睡裤轻轻按在小腹上…嗯…"），下一轮提示词里就成了
      // **她自己说过的话**，模型顺着它把心声当对话接下去（10-19 椿花"别进来。"
      // "马上就好"就是这么来的）。这里在 mdToPlain 之前把 `*…*` 换成全角括号，
      // 让它在聊天记录里明确是旁白，而不是台词。
      if (options?.voice) raw = raw.replace(/\*([^*\n]+)\*/g, '（$1）');
      let plain = stripNamePrefix(stripLeadingPunct(stripThinkTag(mdToPlain(raw))));
      if (!plain) continue;
      // DEGENERATE-GUARD（2026-10-29）：'??????' / 'GGGGGGGG' —— 模型崩了之后的
      // 纯符号输出。拦在进 ChatStore 之前，否则下一轮她还会把它当自己说过的话。
      if (isDegenerateOutput(plain)) {
        console.log(`[sender] DEGENERATE ${chatKey}：拦下纯符号输出「${plain.slice(0, 40)}」（${plain.length} 字）`);
        gateDebugLog('DEGENERATE', chatKey, plain);
        continue;
      }
      // 最后防线：任何上游畸形路径漏下来的 "[object Object]" 到这儿直接拦掉，
      // 用户永远不该在 QQ 里看到这串字符。全被拦 → 下方抛"消息内容为空"回给模型。
      if (/^\[object Object\]$/.test(plain)) continue;
      // REASONING-LEAK：模型吐出结构化规划文本（「内容：说xxx」「时间：」等）→ 丢弃
      if (isReasoningLeak(plain)) {
        console.log(`[sender] REASONING-LEAK ${chatKey}：拦下规划泄漏「${plain.slice(0, 40)}」`);
        gateDebugLog('REASONING-LEAK', chatKey, plain);
        continue;
      }
      // SELF-NAME-CONFUSION：自己的名字出现在找人文案里（「桐子呢？」= 自己找自己）→ 丢弃
      let __botName2 = '';
      try {
        __botName2 = String(getConfig()?.persona?.botName || '').trim();
        if (isSelfNameConfusion(plain, __botName2)) {
          console.log(`[sender] NAME-CONFUSION ${chatKey}：拦下自称裂开「${plain.slice(0, 40)}」（bot=${__botName2}）`);
          gateDebugLog('NAME-CONFUSION', chatKey, plain);
          continue;
        }
      } catch { /* 判不了就放行 */ }
      // SELF-NAME-POSSESSIVE：「桐子这肚子」→「我这肚子」改写（名字当物主代词）
      try {
        const __fixed = fixNameSelfRef(plain, __botName2);
        if (__fixed !== plain) {
          console.log(`[sender] NAME-POSSESSIVE ${chatKey}：改写自称「${plain.slice(0, 30)}」→「${__fixed.slice(0, 30)}」`);
          plain = __fixed;
        }
      } catch { /* 改写失败用原文 */ }
      // ── SLEEP-OUTBOUND-GATE（"全修了"①）────────────────────────────────────
      // 病灶：睡眠闸只挂在 orchestrator.wake 一处、且整段包在静默 catch 里——
      // 椿花 10-04 凌晨 status=sleeping 整晚，消息触发的轮次全数放行（两群 24 条），
      // 主动轮反而被拦得整整齐齐。修法：发送咽喉（sendTextBatch=所有文字出口的必经
      // 之路）再拦最后一道。睡着时任何路径都不许发字；设计内的睡眠动静（梦话）和
      // 入睡通知用 options.allowDuringSleep 显式放行。被喊醒那轮 markWoken 已把状态
      // 翻成 awake，正常放行——不误伤。
      try {
        if (options.allowDuringSleep !== true) {
          const stNow = readSelfState();
          if (stNow && String(stNow.status) === 'sleeping') {
            console.log(`[sender] SLEEP-OUTBOUND-GATE ${chatKey}：睡着（${String(stNow.what || '').slice(0, 16)}）→ 拦下「${plain.slice(0, 24)}」`);
            gateDebugLog('SLEEP-GATE', chatKey, plain);
            continue;
          }
        }
      } catch (e) { console.log('[sender] SLEEP-OUTBOUND-GATE 异常（放行）：' + (e?.message || e)); }
      // ── OWNER-GOODNIGHT-CURFEW（"全修了"②）──────────────────────────────────
      // 哥哥最新一条话是晚安/就寝宣告 → 宵禁两段式：头 5 分钟收声（非告别不发），
      // 之后只拦追着他说的话（带"哥"/@了他）；他之后又说了话 → 宵禁自动解除。
      // 实锤：Nono 01:32:55「行，我先睡了」→ 桐子 01:32:56 @他问拼装进度。
      // （allowDuringSleep 的睡眠动静豁免——她人已经睡了，梦话不是说给他听的。）
      try {
        if (options.allowDuringSleep !== true) {
          const curf = goodnightCurfewBlock({
            text: plain, ownerLast: __ownerLast, atOwner: __ownerQq && String(options.atUserId || '') === __ownerQq,
            now: Date.now(), cfg: getConfig()
          });
          if (curf.drop) {
            console.log(`[sender] GOODNIGHT-CURFEW ${chatKey}：拦下「${plain.slice(0, 24)}」——${curf.why}`);
            continue;
          }
        }
      } catch { /* 宵禁判定失败不影响正常发送 */ }
      // ── SLEEP-NAG-BRAKE（"全修了"②）─────────────────────────────────────────
      // 劝睡句（不早了/都睡吧/该睡了…）30 分钟内只许说一次——椿花 35 分钟说了 10 遍。
      try {
        if (options.allowDuringSleep !== true) {
          const nagB = sleepNagBrakeBlock({ text: plain, recentSelf: __recentSelf, now: Date.now(), cfg: getConfig() });
          if (nagB.drop) {
            console.log(`[sender] SLEEP-NAG-BRAKE ${chatKey}：拦下劝睡复读「${plain.slice(0, 24)}」——${nagB.why}`);
            continue;
          }
        }
      } catch { /* 劝睡节流失败不影响正常发送 */ }
      // ── NIGHT-CHATTER-BRAKE（2026-10-04"作息表没成功"④）────────────────────
      // 深夜~清早（23:00-09:00）死群限流：冲哥说的（带"哥"/@他）+ 哥 ≥45min 没说话
      // → 拦；她自言自语 30min 内第二条 → 拦。晚安/告别放行，姊妹正常夜聊不受影响。
      // 实锤：哥 01:32 睡下后小柚 02:39~08:46 对他单机连发 9 条。
      try {
        if (options.allowDuringSleep !== true) {
          const ncB = nightChatterBrake({
            text: plain, ownerLast: __ownerLast, lastOtherTs: __lastOtherTs, lastSelfTs: __lastSelfTs,
            atOwner: __ownerQq && String(options.atUserId || '') === __ownerQq,
            now: Date.now(), cfg: getConfig()
          });
          if (ncB.drop) {
            console.log(`[sender] NIGHT-CHATTER-BRAKE ${chatKey}：拦下「${plain.slice(0, 24)}」——${ncB.why}`);
            continue;
          }
        }
      } catch { /* 深夜限流失败不影响正常发送 */ }
      // ── SCENE-COOLDOWN-GATE（"全修了"④⑧，2026-10-04 午后）───────────────────
      // 哥刚说了终止语（停/算了/不做了/别等了…）→ 冷却内等待挽留句不发；非等待类的
      // 正常回话不受影响（他真再开口，正常回复照走）。实锤：13:50:13 一个「停」
      // 被叙事化吸收后还续了 2 条"我在"。
      try {
        if (options.allowDuringSleep !== true && sceneCooldownActive(chatKey, Date.now(), getConfig()) && waitNagHit(plain)) {
          console.log(`[sender] SCENE-COOLDOWN-GATE ${chatKey}：刚被叫停，冷却内不发等待挽留句「${plain.slice(0, 24)}」`);
          continue;
        }
      } catch { /* 冷却闸失败不影响正常发送 */ }
      // ── WAIT-NAG-BRAKE（"全修了"③，2026-10-04 午后）─────────────────────────
      // 等待挽留型复读：她自己 10 分钟内已说过同族话（"碗洗了/坐这儿/忙完没/我不催"）
      // → 拦。实锤：椿花 13:41~13:49 对沉默的哥刷 32 条等待复读（白天版——
      // NIGHT-CHATTER-BRAKE 只管 23:00-09:00；SLEEP-NAG-BRAKE 只管劝睡句）。
      try {
        if (options.allowDuringSleep !== true) {
          const wnB = waitNagBrakeBlock({ text: plain, recentSelf: __recentSelf, ownerLast: __ownerLast, now: Date.now(), cfg: getConfig() });
          if (wnB.drop) {
            console.log(`[sender] WAIT-NAG-BRAKE ${chatKey}：拦下等待复读「${plain.slice(0, 24)}」——${wnB.why}`);
            continue;
          }
        }
      } catch { /* 等待复读闸失败不影响正常发送 */ }
      // ── ECHO-BRAKE（"乱言乱语"①，2026-10-07 晚）────────────────────────────
      // 场景陈述型复读：4-gram 指纹与自己 90 分钟内的话重合 ≥35% → 拦下。
      // 实锤：桐子「喷涂还挂着…渗线液埋了」复读 7 次，椿花「不碰针了手眼都懒」10+ 次。
      try {
        if (options.allowDuringSleep !== true) {
          const ecB = echoBrakeBlock({ text: plain, recentSelf: __recentSelf, now: Date.now(), cfg: getConfig() });
          if (ecB.drop) {
            console.log(`[sender] ECHO-BRAKE ${chatKey}：拦下复读「${plain.slice(0, 24)}」——${ecB.why}`);
            continue;
          }
        }
      } catch { /* 复读闸失败不影响正常发送 */ }
      // ── TIME-GUARD（"全修了"③）──────────────────────────────────────────────
      // "X点了/都X点了/X点半了"与真实时间差 ≥25 分钟 → 时间穿帮，拦下。
      // 实锤：01:06 说"两点了"、01:19 说"2点了"、01:23 说"两点半了"、01:30 说"都两点了"。
      try {
        if (options.allowDuringSleep !== true) {
          const tc = timeClaimOffsetMinutes(plain, Date.now());
          if (tc) {
            console.log(`[sender] TIME-GUARD ${chatKey}：说「${tc.claim}」与现在差 ${tc.offMin} 分钟 → 拦下「${plain.slice(0, 24)}」`);
            continue;
          }
        }
      } catch { /* 时间检查失败不影响正常发送 */ }
      // ── TIME-PERIOD-GUARD（"全修了"⑤，2026-10-04 午后）──────────────────────
      // 时段回指错认：现在已过午，却把刚发生的事说成「早上/上午」。实锤：13:25 的
      // 群事件被说成"你早上说那句话""上午群里那笔"。窄口径（带指示词才拦），
      // 散文式回忆（"上午织了猫垫子"）不误伤。
      try {
        if (options.allowDuringSleep !== true) {
          const tp = timePeriodIssue(plain, Date.now());
          if (tp) {
            console.log(`[sender] TIME-PERIOD-GUARD ${chatKey}：「${tp.claim}」时段不符（已过午）→ 拦下「${plain.slice(0, 24)}」`);
            continue;
          }
        }
      } catch { /* 时段检查失败不影响正常发送 */ }
      // LEAK-GUARD: 汇点过滤。模型偶尔会把**提示词原文**当消息内容传下来
      // （实测 2026-09-14 18:43 把 userPrompt 后半段 785 字发进了群）。
      // 保留泄漏点之前的人话、砍掉后面 —— 系统内容一个字都不许出门。
      // TOOLJSON-GUARD：模型把工具参数写成文本（或截断的尾巴）时，抢救出真正要说的话；
      // 纯元数据（replyToMessageId/atUserId/null…）救不出来就整条丢 —— 放在 LEAK-GUARD 之前。
      try {
        const tjCfg = { ...TOOLJSON_DEFAULTS, ...((getConfig().send && getConfig().send.tooljson) || {}) };
        const tj = salvageToolJson(plain, tjCfg);
        if (tj.salvaged.length) {
          console.log(`[sender] TOOLJSON-GUARD ${chatKey}：从工具参数里救回 ${tj.salvaged.length} 句（${tj.reason}）`);
          plain = tj.text;
        } else if (tj.dropped) {
          console.log(`[sender] TOOLJSON-GUARD ${chatKey}：只剩参数壳、没人话，丢掉这条`);
          continue;
        }
      } catch { /* 抢救失败就原样往下走 */ }
      const lg = sanitizeOutgoing(plain);
      if (lg.leak) {
        console.log(`[sender] LEAK-GUARD ${chatKey}：拦下「${lg.leak.name}」，丢弃 ${plain.length - lg.text.length} 字`);
        if (!lg.text) continue;
      }
      // FMT-QUOTE：舞台指示引号还原（放在 LEAK 之后、一切内容判据之前——
      // 让 REPEAT/LOOP/ECHO 看到的是修好的文本）。
      {
        const __fixed = fixQuotedDirections(lg.text);
        if (__fixed !== lg.text) {
          console.log(`[sender] FMT-QUOTE ${chatKey}：舞台指示引号已还原`);
          lg.text = __fixed;
        }
      }
      // BRANCH-SCRIPT（2026-10-29，Nono："上下文笨蛋"）：模型偶尔把**两条时间线**
      // 写进同一条——「【如果桐子已经睡了】…【如果桐子还没睡】…」。群里只会发生一条，
      // 这种剧本既露馅，又会把下一轮上下文带歪（她以为两种都发生过）。
      // 放在 VOICE-GUARD 之前：先砍掉分支尾巴，剩下的正文再按旁白规则剪。
      // 只有分支标记之前一个字都不剩（整条就是剧本）才丢这条。
      try {
        const __b = stripBranchScript(lg.text);
        if (__b.changed) {
          if (!__b.text) {
            console.log(`[sender] BRANCH-SCRIPT ${chatKey}：整条是分支剧本 → 丢弃：${__b.cut.slice(0, 30)}`);
            try { writeCorrection(chatKey, { kind: 'branch-script', quote: __b.cut.slice(0, 30) }); } catch { /* ignore */ }
            continue;
          }
          console.log(`[sender] BRANCH-SCRIPT ${chatKey}：砍掉分支剧本 ${__b.cut.length} 字`);
          try { writeCorrection(chatKey, { kind: 'branch-script', quote: __b.cut.slice(0, 30) }); } catch { /* ignore */ }
          lg.text = __b.text;
        }
      } catch { /* 分支剧本闸失败不影响正常发送 */ }
      // VOICE-GUARD（2026-10-20 凌晨）：剪掉纯舞台指示的括号块。
      // 放这里的原因同 FMT-QUOTE —— 后面的 REPEAT/PHRASE-LOOP/ECHO 都该看"干净的话"，
      // 否则「（声音软下来）好」和「好」会被判成两句不同的（复读闸失效）。
      // ⚠ 只剪"纯"舞台指示（含声音/神态词且不含可见动作）；混写的不动。
      // 剪完剩不到 minLeftChars 说明这条本来只有旁白 → 整条丢，让她重说一句真的。
      try {
        const __vCfg = { ...VOICE_GUARD_DEFAULTS, ...((getConfig().send && getConfig().send.voiceGuard) || {}) };
        if (__vCfg.enabled !== false) {
          const __scopeOk = __vCfg.scope !== 'family'
            || String(chatKey || '').startsWith('private:')
            || isFamilyGroup(chatKey);
          if (__scopeOk) {
            const __v = stripStageDirections(lg.text);
            if (__v.changed) {
              const __left = __v.text.replace(/\s/g, '').length;
              if (__left < (Number(__vCfg.minLeftChars) || 2)) {
                console.log(`[sender] VOICE-GUARD ${chatKey}：整条只有舞台指示（${__v.cut.join(' / ').slice(0, 30)}）→ 丢掉这条`);
                try { writeCorrection(chatKey, { kind: 'stage-only', quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
                continue;
              }
              console.log(`[sender] VOICE-GUARD ${chatKey}：剪掉舞台指示「${__v.cut.join(' / ').slice(0, 30)}」`);
              try { writeCorrection(chatKey, { kind: 'stage-direction', quote: __v.cut.join(' / ').slice(0, 30) }); } catch { /* ignore */ }
              lg.text = __v.text;
            }
          }
        }
      } catch { /* 剪旁白失败不影响正常发送 */ }
      // REPEAT-GUARD：和她最近说过的话比相似度，太像就拦下（实测她会在"该收尾"时复读上一句）。
      // 放在 LEAK-GUARD 之后：先把系统内容剔干净，再判是不是复读。
      // 被拦下的会往"纠正文件"里记一条，下一轮提示词里会告诉她"你刚复读过了"。
      // SISTER-ECHO（2026-09-29，Nono："三台齐发（不聊了，省点电）"实锤）：姊妹互抄
      // 也算复读——比较池从"她自己最近说的"扩到"她自己 + 另两位姊妹最近说的"
      //（peerBotIds 三台互配）。否则 A 说什么 B/C 照抄，闸看不见（那不是 A 自己的存档）。
      try {
        const dedupeCfg = (getConfig().send && getConfig().send.dedupe) || {};
        const opts = { ...DEDUPE_DEFAULTS, ...dedupeCfg };
        // R18-IMMERSIVE-EXEMPT（2026-10-16 20:2x 实锤，Nono"不回话 修一下"）：
        // 演出中连续哀求句天然高度相似（"别那么深"→"别那么快"相似度 0.83 被拦 = 剧情台词
        // 误杀，10:56 那条 0.99 同款）→ R18 场景标记活着时阈值提到 0.92——只有真复读才拦；
        // 逐字重放仍有 REPLAY-GUARD 兜底，换皮复读由 PHRASE-LOOP 看 0.92 下的漏网。
        try { if (readImmersionLive(chatKey)) opts.threshold = Math.max(Number(opts.threshold) || 0.78, 0.92); } catch { /* 场景读不到就按默认 */ }
        if (opts.enabled !== false) {
          const win = Number(opts.windowMs) || DEDUPE_DEFAULTS.windowMs;
          const peerIds = new Set((getConfig().store?.peerBotIds || []).map(String));
          const recent = (this.store?.recent?.(chatKey, { limit: 24 }) || [])
            .filter((m) => m && (Date.now() - (Number(m.ts) || 0)) < win)
            .filter((m) => m.self || peerIds.has(String(m.senderId || '')))
            .map((m) => String(m.text || ''));
          const r = findRepeat(lg.text, recent, opts);
          if (r?.hit) {
            // REPEAT-SALVAGE（2026-10-26 20:4x，Nono："这个说话有问题"）：
            // 19:47 椿花那句「哥～你刚才那句"笨蛋"……是嫌我笨，还是嫌我自己会疼？（…手酸…」
            // 前半句正好接得住"笨蛋"，只是尾巴又把「手酸」拖出来 → 整条被 0.9 拦掉，
            // 整批全灭后 ADDRESSED-PAD 垫了句「…在。」，用户看到的是"答非所问"。
            // 命中点常常只在一小段，先按整句/整括号块剔掉撞车的段，剩下的能独立成立就照发。
            const __salv = stripRepeatClauses(lg.text, recent, (this.store?.recent?.(chatKey, { limit: 24 }) || []), opts);
            if (__salv) {
              console.log(`[sender] REPEAT-SALVAGE ${chatKey}：${r.why} → 剔句后照发「${String(__salv).slice(0, 40)}」`);
              lg.text = __salv;
            } else {
              console.log(`[sender] REPEAT-GUARD ${chatKey}：拦下复读（相似度 ${r.score}）：${String(lg.text).slice(0, 30)}`);
              try { writeCorrection(chatKey, { kind: 'repeat', quote: r.quote, score: r.score }); } catch { /* ignore */ }
              continue;
            }
          }
        }
      } catch { /* 防复读失败不影响正常发送 */ }
      // REPLAY-GUARD（2026-10-16，Nono："桐子把昨天的话逐字重发了"——15:03 实锤）：
      // REPEAT-GUARD 窗口只有 10 分钟，隔天整句照搬（【过去状态】历史里抄自己的旧台词）
      // 完全在窗外。这里开 24h 窗、只比"自己说过的"≥10 字（规范化后）**全等**句——
      // 逐字重放一律拦；改几个字的"换皮复读"仍归 REPEAT-GUARD/PHRASE-LOOP 管。
      // 池子 600 条按 24h 过滤，等值比较 O(n)，开销可忽略。
      try {
        const __replayWin = 24 * 60 * 60 * 1000;
        const __norm = normalizeForRepeat(lg.text);
        const __poolTexts = (this.store?.recent?.(chatKey, { limit: 600 }) || [])
          .filter((mm) => mm && mm.self && mm.text && (Date.now() - (Number(mm.ts) || 0)) < __replayWin)
          .map((mm) => String(mm.text || ''));
        if (__norm.length >= 10) {
          const __pool = __poolTexts.some((s) => normalizeForRepeat(s) === __norm);
          if (__pool) {
            console.log(`[sender] REPLAY-GUARD ${chatKey}：24h 内已逐字说过这句 → 拦下重放：${String(lg.text).slice(0, 30)}`);
            try { writeCorrection(chatKey, { kind: 'replay', quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
            continue;
          }
        }
        // ── SHORT-REPLAY（2026-10-26 20:3x，Nono："刚刚才说了一次手酸结果又说"）──────
        // 实锤：椿花 19:41「哥…手、好酸。」→ 20:17「哥。手好酸。」，隔 36 分钟当新闻再说一遍。
        // 三道现成闸全漏（REPEAT 窗口 10 分钟、REPLAY/REPHRASE 要求 ≥10 字），
        // 而「手酸/好累/饿了」这类短句恰恰最刺眼。判据与实测见 repeat-guard.js findShortReplay。
        const __shortCfg = { ...SHORT_REPLAY_DEFAULTS, ...(((getConfig().send && getConfig().send.dedupe) || {}).shortReplay || {}) };
        const __sr = findShortReplay(lg.text, __poolTexts, __shortCfg);
        if (__sr?.hit) {
          console.log(`[sender] SHORT-REPLAY ${chatKey}：${__sr.why} → 同一件小事 24h 内已说过（撞「${String(__sr.quote).slice(0, 26)}」）：${String(lg.text).slice(0, 26)}`);
          try { writeCorrection(chatKey, { kind: 'short-replay', quote: __sr.quote }); } catch { /* ignore */ }
          continue;
        }
      } catch { /* 重放闸失败不影响正常发送 */ }
      // REPHRASE-GUARD（2026-10-16 深夜，HANDOFF 待办"salvage 通道口子"）：
      // 24h 内自己说过的**换皮复读**（同事件换词换语序重述）——REPLAY-GUARD 全等
      // 拦不住、REPEAT-GUARD 10 分钟窗外。三元组 Dice ≥0.55 + 双侧 ≥10 字 +
      // 长度比闸；池子同 REPLAY-GUARD（自己 24h、600 取 300）。R18 演出中整体
      // 豁免（连续哀求天然同构，"别那么深→别那么快"教训）；误杀反馈走纠正文件。
      try {
        const __rCfg = { ...REPHRASE_DEFAULTS, ...(((getConfig().send && getConfig().send.dedupe) || {}).rephrase || {}) };
        if (__rCfg.enabled !== false && !readImmersionLive(chatKey)) {
          const __rWin = 24 * 60 * 60 * 1000;
          const __rPool = (this.store?.recent?.(chatKey, { limit: 600 }) || [])
            .filter((mm) => mm && mm.self && mm.text && (Date.now() - (Number(mm.ts) || 0)) < __rWin)
            .map((mm) => String(mm.text || ''));
          const __r = findRephrasedEcho(lg.text, __rPool, __rCfg);
          if (__r?.hit) {
            console.log(`[sender] REPHRASE-GUARD ${chatKey}：24h 内说过同事件换皮版（dice ${__r.score}）→ 拦下：${String(lg.text).slice(0, 30)}`);
            try { writeCorrection(chatKey, { kind: 'rephrase', quote: __r.quote, score: __r.score }); } catch { /* ignore */ }
            continue;
          }
          // CROSS-SISTER-ECHO：群聊里"姐妹刚说过一遍"的重复，自复读闸看不见，这里补。
          if (__rCfg.crossSister !== false && !String(chatKey || '').startsWith('private:')) {
            const __owner = String(getConfig()?.persona?.ownerQq || getConfig()?.persona?.adminQq || '').trim();
            const __crossWin = Number(__rCfg.crossWindowMs) || 30 * 60 * 1000;
            const __cross = (this.store?.recent?.(chatKey, { limit: 600 }) || [])
              .filter((mm) => mm && !mm.self && String(mm.senderId || '') !== __owner
                && mm.text && (Date.now() - (Number(mm.ts) || 0)) < __crossWin)
              .map((mm) => String(mm.text || ''));
            if (__cross.length) {
              // ── SHORT-ECHO（2026-10-21 22:2x，Nono："语病太多了"）──
              // 短句逐字照搬姊妹，**两道闸都不管**：REPLAY-GUARD 只比"自己说过的"
              // （池子 filter 了 mm.self），findRephrasedEcho 又显式跳过全等
              // （`pn === norm → continue`，注释说"全等归 REPLAY 管"）。
              // 于是 5~10 字的照搬两边都漏 —— 实锤 21:56:12 小柚「桐子少说两句吧」，
              // 21:57:19 椿花原样又说一遍，读起来像拿姐姐的话当自己的话。
              // 这里补一条**全等**判据（≥5 字，滤掉"嗯/好"这类天然重复）。
              const __normShort = normalizeForRepeat(lg.text);
              if (__normShort.length >= 5 && __cross.some((s) => normalizeForRepeat(s) === __normShort)) {
                console.log(`[sender] SHORT-ECHO ${chatKey}：逐字复用姊妹刚说的话 → 拦下：${String(lg.text).slice(0, 30)}`);
                try { writeCorrection(chatKey, { kind: 'short-echo', quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
                continue;
              }
              const __c = findRephrasedEcho(lg.text, __cross,
                { ...__rCfg, threshold: Number(__rCfg.crossThreshold) || 0.45 });
              if (__c?.hit) {
                console.log(`[sender] CROSS-SISTER-ECHO ${chatKey}：姐妹刚说过同款（dice ${__c.score}）→ 拦下：${String(lg.text).slice(0, 30)}`);
                try { writeCorrection(chatKey, { kind: 'cross-sister', quote: __c.quote, score: __c.score }); } catch { /* ignore */ }
                continue;
              }
            }
          }
        }
      } catch { /* 换皮闸失败不影响正常发送 */ }
      // PROP-LOOP（2026-10-20 凌晨巡检）：物件复读 —— 三姐妹围着同一件东西演半小时。
      // 实测近 7 天家群「汤」175 次、「围裙」74 次；最狠一段 10-14 20:04 起
      // 30 分钟内提「汤」14 次。提示词里写了「同一件东西全场最多提两次」，
      // 但那是静态规则，模型沉浸话题时敌不过上下文惯性，且三台各判各的。
      // 这里做出站计数闸：拿待发文本里的物件词跟群里最近 30 分钟的提及次数比，
      // 超上限就拦这一条（记纠正，让她下一轮知道换话题）。**只对家庭群生效**。
      try {
        if (String(chatKey || '').startsWith('group:') && isFamilyGroup(chatKey)) {
          const __pCfg = { ...PROP_LOOP_DEFAULTS, ...(((getConfig().send && getConfig().send.dedupe) || {}).propLoop || {}) };
          if (__pCfg.enabled !== false) {
            const __pWin = Number(__pCfg.windowMs) || PROP_LOOP_DEFAULTS.windowMs;
            const __pRecent = (this.store?.recent?.(chatKey, { limit: 200 }) || [])
              .filter((mm) => mm && mm.text && (Date.now() - (Number(mm.ts) || 0)) < __pWin);
            const __p = findPropLoop(lg.text, __pRecent, __pCfg);
            if (__p?.hit) {
              // PROP-SALVAGE（2026-10-21）：先剔掉提到那件东西的分句，剩下的照发。
              // 整条丢会把"起兴的半句 + 真正的回答"一起砍掉，读起来就前后不搭（详见 repeat-guard.js）。
              const __salv = stripPropClauses(lg.text, __p.prop, __pRecent, __pCfg);
              if (__salv) {
                console.log(`[sender] PROP-SALVAGE ${chatKey}：${__p.why} → 剔句后照发「${String(__salv).slice(0, 40)}」`);
                lg.text = __salv;
              } else {
                console.log(`[sender] PROP-LOOP ${chatKey}：${__p.why} → 拦下这条：${String(lg.text).slice(0, 30)}`);
                try { writeCorrection(chatKey, { kind: 'prop-loop', quote: String(lg.text).slice(0, 30), prop: __p.prop, count: __p.count }); } catch { /* ignore */ }
                continue;
              }
            }
          }
        }
      } catch { /* 物件复读闸失败不影响正常发送 */ }
      // MONOLOGUE-GATE（2026-10-15，21:41 实锤）：模型把 THINK-FRAME 的内心戏当正文
      // 发出去了——整段"椿花在接话…哥哥刚问'…'，我刚回了一条…我该接一下汤的事"
      // 旁白出门（a6api 备用通道尤其不听话）。特征=叙述消息机制/复盘对话过程。
      //
      // ——2026-10-17 深夜巡检扩 META-LEAK 分支（原闸漏掉的一整类）——
      //   10-16 09:19-09:27 三姐妹**集体**中招，原正则一条没兜住：
        //     「（安静待着）」「（本轮不发言。）」「（这条是大姐在替我说话，不是我该插的嘴）」
      //     「（没人接话就安静待着）」「…我先给椿花递个话头吧」⏎「发一条，短一点，别太热也别太冷。」
      //   病根：family-group.js 提示词写着"要么就安静待着"，模型照字面把**决定不说话**
      //   这件事写成了一条发言——本该是沉默，结果变成播报自己沉默。
      //   ⚠ 判据必须精确：正常台词本来就带「（）」动作描写（小柚风格：先做动作再说话），
      //   所以"整条被括号包住"**还不够**，得括号里是决策/状态说明才丢；
      //   「（把汤碗搁回去）」这种纯动作描写要保住。
      try {
        const __t = String(lg.text || '').trim();
        const __mono = /我刚回[了复一]|我该接|我该回|该我说了|在接话|这是跟.{0,8}解释|内心戏|复盘一下|我(?:并不|不)在被点名的人里|接上去反而就是替别人说话|安静一轮/.test(__t);
        // 整条只有一个括号块（允许括号内嵌套一层）
        const __parenOnly = /^[（(]\s*[^\n]{0,60}\s*[)）]$/.test(__t) && !/[)）]\s*\S/.test(__t);
        // 括号里是在交代"我这一轮怎么处置"，不是在演动作。
        //   ① 直接认：否定/放弃/沉默声明类词；
        //   ② 组合认：括号里**提到姐妹名 + 处置动词**（"椿花…我先给…递个话头"）——
        //      纯动作描写（"（我先去洗个澡）"）不含姐妹名，靠这条把误杀按住。
        // ③ META-SILENCE-V3（2026-10-19，Nono："小柚的聊天记录很不对劲"）：10-19 09:46
        //   小柚把「（在群里这轮没什么人点我，话题是薄荷和椿花的事，我就不抢话了）」
        //   当消息发了出去——她本该**保持沉默**，结果播报了自己决定沉默。
        //   漏网原因：原判据只认"没点我/没叫我"这种紧邻否定，"没什么人点我""我不抢话"
        //   全不在表里。补三条宽判据（都要求整条是括号块，纯动作描写不受影响）：
        //     · 抢话（"不抢话""不抢了"）—— 真人不会在聊天里宣布自己让麦；
        //     · 否定词 + 点我/叫我/喊我（中间允许几个字："没什么人点我"）；
        //     · 这轮/本轮 + 否定/安静（"这轮先安静""本轮不发"）。
        const __parenDecision = __parenOnly && (
          // ⚠ "先不"不能裸写：「（先不说了，我去睡啦）」是真台词，躺枪过一次。
          //   必须带处置对象（先不接/先不管/先不理）才算决策旁白。
          /(安静|待着|不发言|不接|不插|不是我该|不该我|没点我|没在.{0,4}我|先不(接|管|理|插|掺|劝)|较劲|自己跟自己|不关我|不关她|没叫我|不用我)/.test(__t)
          || /(姐姐|大姐|二姐|三妹|椿花|桐子|小柚).{0,16}(我先|我替|我该|我等着|我接|我帮|我劝|我陪)/.test(__t)
          || /不抢话|抢话了/.test(__t)
          || /(没|不|没人|没什么人).{0,4}(点我|叫我|喊我|提到我)/.test(__t)
          || /(这轮|本轮).{0,8}(不|没|安静|抢|插)/.test(__t)
        );
        const __silence = /(安静待着|先安静|本轮不发言|不接话|不插嘴|我不接|先不接|没在点我|不用回|不回应|不抢话)/.test(__t);
        // SYS-LEAK（2026-10-17 语义层巡检发现）：比"不发言"更离谱的一类——
        //   把**系统级控制指令**发出去了：「（不调工具，直接停下。）」
        //   还有机械复读的下线台词：「（不聊了，省点电）」。这类一看就是机器的。
        const __sysLeak = /(不调|不调用|不用调)(工具|函数|接口)|直接停下|停止生成|省点电|节省(资源|token)|本轮(结束|到此)|不作为|无需(回复|响应)|跳过本轮/.test(__t);
        // NARRATION-LEAK（2026-10-17 10:07 椿花群聊实锤）：整段第三人称小说叙事——
        //   「…她手里还捏着哥哥的领带…她怕烫到手，也怕手抖了…」把自己写成场景旁白。
        //   PERSONA-VIEW 的人称改写管不了这种（它假定是对哥说话时的单点"她"漂移），
        //   这是"她在给正在发生的画面配音"，整条都是叙述。
        //   判据（保守）：①「她怕A，也怕B」心理连用模式；②「她+持物/部位 … 她+心理动词」
        //   连续叙述。转述别人（"小柚说她怕冷"）不命中——"她不怕"中的"不"会隔断"她怕"。
        const __narration = /她怕[^。！？]{0,24}(也|还)怕/.test(__t)
          || /她(手里|指尖|怀里|肩上)[^。！？]{0,30}她(怕|想|犹豫|担心|不敢)/.test(__t)
          // 括号动作描写里出现"她"＝第三人称叙事（自己演自己不会用"她"——
          // 正常的「（揉揉眼睛）」永远没有"她"）。这条判据最硬。
          || (__parenOnly && /她/.test(__t));
        // 给自己下指令（"发一条，短一点""接一句吧"——这种绝不是台词）
        const __selfCmd = /(发一条|回一句|接一句|说一句)[，。、吧]|接一句吧|回一句吧|说一句吧|发一条吧|短一点|别太(热|冷|长|短)|一条就(够|行)|一句话就(够|行)/.test(__t);
        if (__mono || __parenDecision || __silence || __selfCmd || __sysLeak || __narration) {
          const __kind = __mono ? 'monologue'
            : (__sysLeak ? 'sys-leak'
              : (__narration ? 'narration-leak'
                : (__parenDecision || __silence ? 'meta-silence' : 'meta-selfcmd')));
          console.log(`[sender] MONOLOGUE ${chatKey}：${__kind} 内心/决策旁白 → 丢弃：${String(lg.text).slice(0, 30)}`);
          try { writeCorrection(chatKey, { kind: __kind, quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
          continue;
        }
      } catch { /* 刹车失败不影响正常发送 */ }
      // WORN-TEMP（2026-10-15，Nono："老缠着我的手热不热冷不冷，像神经病"）：
      // 手温梗一天说了几十遍已成模板癌（源头=椿花 fewShotGroup#7"哥哥的手更冷"，
      // 已拔）。硬刹车 v3：温度/手感词补全 烫/凉/冰/热/暖/重/痒/软/酸/麻/糙
      // （v2 漏了"热""冰"，17:27 穿过去；v3 再漏"手好重/手好痒"，17:41 穿过去
      // ——"手的评价"整个家族一次盖死）。R18 动作词不受影响（"拉他的手按到"无
      // 手感形容词）。梗冷却后 config send.wornTempBrake=false 可撤。
      try {
        // ⚠ R18 演出豁免（2026-10-17 10:44 NonO 实锤"很多形容词都被正文s判断砍掉了"）：
        //   椿花私聊「你手心太烫了，隔着衣服都觉得烫」是正当身体描写，被这条正则拦下 →
        //   模型重写再拦再写 → 最终退化成「嗯…哥。」这种没有形容词的幸存版。
        //   手温梗刹车只该管**日常聊天**的梗复读，演出里的身体感受词是内容本身。
        // ⚠ WORN-TEMP-V4（2026-10-19，Nono："她也没回复我"）：原来命中就**整条丢**，
        //   16:32 桐子那条「哼…才不是特意在等你呢。（把手机屏幕扣在桌上…）哥，回来啦？
        //   今天外面下雨啊…你手怎么还这么烫。」——整句被砍光 → 她那一轮零气泡 → noreply。
        //   手温梗该管的是"围着手的温度打转"这个套路，不是把顺带提一句的整条消息废掉。
        //   现在改成**只剥掉命中的那一小句**，剩下的照常发；剥完什么都不剩才丢。
        if (getConfig().send?.wornTempBrake !== false && !readImmersionLive(chatKey)) {
          // ⚠ WORN-TEMP-V5（2026-10-21，Nono："看聊天记录去 发的还是有点前言不搭后语"）：
          //   「面坨了就坨了。小柚姐的手艺，凉了也香着。」被剥成「面坨了就坨了。」——
          //   正则的 `手[^。！？]{0,8}[烫凉冰热暖]` 把**「手艺，凉」**读成了"手…凉"。
          //   剥掉的那半句正好是把"面坨了"从"放弃"扭成"夸小柚"的转折，
          //   剩下半句就变成自我否定，读起来前后不搭。
          //   "手"是高频构词字（手艺/手机/手表/手段/手法/手续/手边…），必须排除，
          //   否则每句带"手艺""手机"的正常台词都会被当成手温梗剪一刀。
          //   ⚠ 顺带补「冷」：原表是 烫/凉/冰/热/暖，**没有冷**，而这条刹车的源头
          //   fewShot 原句就是「哥哥的手更冷」—— 源头句自己从来就没被拦过（V5 实测）。
          const __wtRe = /手(?!艺|机|表|段|法|续|边|头|纸|套|势|术|柄|杖|册|稿|记|枪|环|镯|链|把|下|上|里|中|间)[^。！？]{0,8}[烫凉冰热暖冷]|手(?!艺|机|表|段|法|续|边|头|纸|套|势|术)[^。！？]{0,8}(好|太|有点|真)(重|痒|软|酸|麻|糙|粗糙)|今天(也)?好[热冷]/;
          const __src = String(lg.text || '');
          if (__wtRe.test(__src)) {
            const __parts = __src.split(/(?<=[。！？!?…\n])/).map((x) => x.trim()).filter(Boolean);
            const __kept = __parts.filter((x) => !__wtRe.test(x));
            const __rest = __kept.join('');
            if (!__rest) {
              console.log(`[sender] WORN-TEMP ${chatKey}：手温梗整条丢弃：${__src.slice(0, 30)}`);
              try { writeCorrection(chatKey, { kind: 'worn-temp', quote: __src.slice(0, 30) }); } catch { /* ignore */ }
              continue;
            }
            // ⚠ WORN-TEMP-V6（2026-10-21 22:5x，Nono："我指的是现在发的"）：
            // 剥完只剩一个称呼/光秃秃的旁白 = 把完整的话剪成残片。
            // 实锤桐子 22:37 原稿「（指尖点了点屏幕上的照片…停了一瞬）哥…手好凉。」
            // → 先被剥掉「手好凉」，VOICE-GUARD 再把括号剪掉 → 发出「哥…」两个字。
            // 剩余**台词**不足 4 字就不剥，原样发（宁可留一句手凉，也不发半截话）。
            const __restSpeech = __rest.replace(/[（(][^（）()]*[）)]/g, '').replace(/[\p{P}\s]/gu, '');
            if (__restSpeech.length < 4) {
              console.log(`[sender] WORN-TEMP ${chatKey}：剥完只剩「${__rest.slice(0, 12)}」→ 原样保留（不发残片）`);
            } else {
              console.log(`[sender] WORN-TEMP ${chatKey}：剥掉手温句（保留其余）→ "${__rest.slice(0, 30)}"`);
              try { writeCorrection(chatKey, { kind: 'worn-temp', quote: __src.slice(0, 30) }); } catch { /* ignore */ }
              lg.text = __rest;
            }
          }
        }
      } catch { /* 刹车失败不影响正常发送 */ }
      // PERSONA-VIEW（2026-10-16，Nono："这种语病经常有，好好检查排查"）：
      // 视角/称谓兜底闸。病灶 = 三台 48h 全量扫描实锤：
      //   ① 人称漂移：椿花"哥…你摸得她好舒服。"——被摸的是自己却说"她"
      //     （从"演我"跳成"讲述我"的叙事泄漏）→ 改写"她/他"→"我"，消息保留；
      //   ② 固化表演模板：桐子"姐姐们就要把你绑起来当人偶了哦？"×5 复发
      //     （她是二妹，"姐姐们"把她算进姐姐辈，立场错位）→ 整条丢 + 记纠正；
      //   ③ 称谓错乱：小柚（大姐）"椿花姐姐那边你不用担心" → 去"姐姐"二字。
      // 纯函数在 persona-view.js，样本回放见 scripts/verify-persona-view.mjs。
      try {
        // 「姐姐们她们」是模型把称谓和代词重复叠加；压掉重复的代词保留原意。
        const __beforeDuplicateSubject = String(lg.text || '');
        lg.text = __beforeDuplicateSubject.replace(/姐姐们\s*她们/g, '姐姐们');
        if (lg.text !== __beforeDuplicateSubject) {
          console.log(`[sender] SUBJECT-REPAIR ${chatKey}：压掉重复主语`);
          try { writeCorrection(chatKey, { kind: 'grammar', quote: '姐姐们她们→姐姐们' }); } catch { /* ignore */ }
        }
        // 椿花实锤的宾语断裂：「二姐的手，他会不会打？」改为同义通顺句。
        const __brokenHit = /(?:那…)?哥哥要是醒了，二姐的手，他会不会打？/.test(String(lg.text || ''));
        if (__brokenHit) {
          lg.text = String(lg.text).replace(/(?:那…)?哥哥要是醒了，二姐的手，他会不会打？/g, '哥哥要是醒了，会不会打二姐的手？');
          console.log(`[sender] GRAMMAR-GUARD ${chatKey}：修复主宾语序`);
          try { writeCorrection(chatKey, { kind: 'grammar', quote: '二姐的手，他会不会打→会不会打二姐的手' }); } catch { /* ignore */ }
        }
        // SELF-NAME-DRIFT 的"抄袭锚点"：只有被点名那位**自己刚用自己名字这么说过**，
        // 才判身份错位；否则（比如桐子说"椿花才不懂呢"、小柚接着护一句）就是正常第三人称，
        // 一个字都不许改。判据与反例见 persona-view.js#selfClaimAnchor。
        const __pvName = String(getConfig()?.persona?.botName || '').trim();
        const __pvRecent = (() => {
          try {
            return (this.store?.recent?.(chatKey, { limit: 40 }) || []).map((mm) => ({
              text: String(mm?.text || ''),
              speaker: mm?.self ? __pvName : String(mm?.senderName || '')
            }));
          } catch { return []; }
        })();
        const __pv = fixPersonaView(lg.text, __pvName, { recent: __pvRecent });
        if (__pv.driftFixed) {
          console.log(`[sender] PERSONA-VIEW ${chatKey}：视角/称谓改写 → "${__pv.text.slice(0, 30)}"`);
          lg.text = __pv.text;
        }
        // THIRD-PERSON-SELF：复用连续性检测器拦明确的“自己的名字+动作”句式。
        // 只处理窄判据；转述和“名字+刚才”等普通叙述仍放行，避免全局替名误伤。
        // ⚠ SELF-NAME-ALLOW（2026-10-19，Nono："她也没回复我"）：三张角色卡**都**写着
        //   「自称"小柚/桐子/椿花"或"我"，不用第三人称自称」——用名字自称是**卡里允许**
        //   的语癖，不是毛病。可这道闸只认"名字+动词"，把这些正常台词全当裂开拦掉：
        //   13:32 椿花「椿花不讨厌。」被拦 → 那一轮唯一一条气泡没了 → REGEN 也救不回
        //   （模型是写在正文里、走 salvage 的，不是 send_message 路径）→ 直接 noreply，
        //   Nono 那边看到的就是"她不回我"。
        //   10-19 一天三台共误杀 9 条（「椿花…椿花也…也发情了」「桐子才没有羡慕」
        //   「哥要是在忙，椿花不吵你」…）——全是卡里认可的腔调。
        //   现在：角色卡明确允许名字自称时**整条闸跳过**；真正的人称漂移（"你摸得她
        //   好舒服"）由 PERSONA-VIEW 的改写管，那条不受影响。
        const __selfName = String(getConfig()?.persona?.botName || '').trim();
        // ⚠ 卡里的句式不止一种：桐子卡写的是「自称只许"桐子"或"我"」——
        //   `自称[「"“']?名字` 匹配不到中间的「只许」，豁免不生效 → 10-19 那类
        //   正常口癖（「桐子才没有羡慕」）照样被拦。这里允许「自称」与名字之间
        //   最多 10 个非句读字符（不能跨句号，否则会把后文里姐妹的名字读成自述）。
        const __cardAllowsSelfName = (() => {
          try {
            const rt = String(getConfig()?.persona?.roleText || '');
            const esc = __selfName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return !!__selfName && new RegExp(`自称[^。；，,\\n]{0,10}?[「"“']?${esc}`).test(rt);
          } catch { return false; }
        })();
        if (__selfName && !__cardAllowsSelfName && getConfig()?.send?.thirdPersonSelfBrake !== false
          && thirdPersonSelf(lg.text, __selfName)) {
          console.log(`[sender] THIRD-PERSON-SELF ${chatKey}：拦下自称裂开「${String(lg.text).slice(0, 40)}」`);
          try { writeCorrection(chatKey, { kind: 'thirdperson', quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
          continue;
        }
        if (isTemplateLine(lg.text)) {
          console.log(`[sender] PERSONA-VIEW ${chatKey}：固化表演模板 → 丢弃：${String(lg.text).slice(0, 30)}`);
          try { writeCorrection(chatKey, { kind: 'persona-template', quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
          continue;
        }
        // DEPTH-WORD（15:41 小柚实锤，Nono："手贴脸上她说'再深一点'"）：深度句
        // 只在 R18 语境合法——近窗历史无成人意图词时命中 → 丢弃 + 记纠正。
        // R18-SCENE-EXEMPT（16:42 修误杀，16:34 三连哑火实锤）：r18=1 的私聊轮被此闸
        // 丢弃（近窗全是"呻吟/揉/往里"这类擦边词，ADULT_INTENT_RE 窄词表扫不出 →
        // 误判"非 R18"）→ 抢救无备选 → 静默 → 下一轮模型复读 → ECHO-BRAKE 再拦 →
        // 连环哑火。场景判定改用 resolveNsfw（权威）：R18 私聊深度句合法，直接豁免。
        if (String(chatKey).startsWith('private:')) {
          let __r18Scene = false;
          try { __r18Scene = resolveNsfw(getConfig().persona, chatKey).allowed === true; } catch { /* 判定失败维持原逻辑 */ }
          if (!__r18Scene) {
            const depthPool = (this.store?.recent?.(chatKey, { limit: 40 }) || []).map((mm) => String(mm?.text || ''));
            if (isDepthMisfit(lg.text, depthPool, ADULT_INTENT_RE)) {
              console.log(`[sender] PERSONA-VIEW-DEPTH ${chatKey}：非 R18 场景用了深度句 → 丢弃：${String(lg.text).slice(0, 30)}`);
              try { writeCorrection(chatKey, { kind: 'depth-misfit', quote: String(lg.text).slice(0, 30) }); } catch { /* ignore */ }
              continue;
            }
          }
        }
      } catch { /* 视角闸失败不影响正常发送 */ }
      // FAM-GHOST-TOUCH（2026-10-16，Nono："虚空哥哥还是很常见——（往你怀里挤了挤）
      // 这个你指谁得说清楚；而且我那会没在聊天她们不该掺乎我"）：10:10 实锤椿花
      // 给"哥"掖被角（他 1 小时+ 没说话）。prompt 层的在场核对/指代规范到头了，
      // 出站口硬闸兜底：**家群轮 + 哥哥 >5 分钟没说话** 时——
      //   ① 括号动作里带"哥"/"你"的一律剥掉（保留台词；剥完全空 = 整条丢）；
      //   ② 台词层把他当在场身体的（"哥哥的手在我这边""（把脸贴进你手心）"、
      //      "哥来教你"这种替他开口）整条丢。
      // GHOST-V2（2026-10-18，Nono："又是严重的虚空哥哥问题"）：阈值 10→5 分钟
      //   （09:41 他"拉着走进房间"后 20 分钟，三台还在演"哥哥的手在我这边"
      //   "（把脸贴进你手心）""哥来教你嘛"——原闸只看括号带"哥"，"你"和台词层
      //   全漏）。家庭群里"你"按规范只指哥哥（对姊妹必须写名字），所以带"你"的
      //   括号在他离场时同样是虚空接触。
      try {
        const __lgText = String(lg.text || '');
        // 判据（2026-10-18 用 10-16 起 596 条"哥哥离场"消息回放校准）：
        //   · 台词层（括号外）把他当身体（"哥哥的手/掌心/怀里"）或替他开口（"哥来教你"）
        //     → 整条丢；这是最硬的两类，历史样本里没有一条是正当用法。
        //   · 括号里带"哥" → 剥括号。
        //   · 括号里只带"你" → 只有整句台词没有姐妹指称时才认作哥哥（她们常把"你"写成
        //     姊妹，一刀切会误剥），否则放行。
        const __spoken = __lgText.replace(/[（(][^（）()]*[）)]/g, '');
        const __bodyOwner = /(?:哥哥|哥)(?:的)?(?:手(?!艺|机|术|段|法|写|笔|活|办|游|把|速)|掌心|怀里|肩膀|肩头|体温|下巴|颈窝|小腹|袖口|衣角|脸颊|耳边)|(?:哥哥|哥)(?:来|去|帮|教|带|抱|摸|亲|喂|陪)[^，。！？…]{0,3}(?:你|我|人家)/;
        const __parenG = /[（(][^（）()]*哥[^（）()]*[）)]/;
        const __parenY = /[（(][^（）()]*你[^（）()]*[）)]/;
        const __sibRef = /(桐子|椿花|小柚|二姐|大姐|三妹|姐姐|妹妹|她)/;
        const __hitGhost = __bodyOwner.test(__spoken) || __parenG.test(__lgText)
          || (__parenY.test(__lgText) && !__sibRef.test(__spoken));
        if (isFamilyGroup(chatKey) && __hitGhost) {
          // limit 200：三台刷得快时 30 条只覆盖两三分钟，哥哥 6 分钟前说的话会被挤出窗口
          // → 误判"从未在场"把整条剥空。200 条足够覆盖十几分钟。
          const recent = (this.store?.recent?.(chatKey, { limit: 200 }) || []);
          const ownerQq = String(getConfig().persona?.ownerQq || '').trim();
          const lastOwner = recent.filter((mm) => mm && !mm.self && String(mm.senderId) === ownerQq).at(-1);
          const ghost = !lastOwner || (Date.now() - (Number(lastOwner.ts) || 0)) > 5 * 60 * 1000;
          if (ghost) {
            const __gap = lastOwner ? Math.round((Date.now() - lastOwner.ts) / 60000) + ' 分钟没说话' : '从未在场';
            if (__bodyOwner.test(__spoken)) {
              console.log(`[sender] FAM-GHOST-TOUCH ${chatKey}：台词把他当在场身体（哥 ${__gap}）→ 整条丢：${__lgText.slice(0, 30)}`);
              try { writeCorrection(chatKey, { kind: 'ghost-touch', quote: __lgText.slice(0, 30) }); } catch { /* ignore */ }
              continue;
            }
            const stripped = __lgText.replace(/[（(][^（）()]*(?:哥|你)[^（）()]*[）)]/g, '').trim();
            if (!stripped) {
              console.log(`[sender] FAM-GHOST-TOUCH ${chatKey}：虚空动作整条丢（哥 ${__gap}）：${__lgText.slice(0, 30)}`);
              try { writeCorrection(chatKey, { kind: 'ghost-touch', quote: __lgText.slice(0, 30) }); } catch { /* ignore */ }
              continue;
            }
            console.log(`[sender] FAM-GHOST-TOUCH ${chatKey}：剥虚空动作（哥 ${__gap}）→ "${stripped.slice(0, 30)}"`);
            lg.text = stripped;
          }
        }
      } catch { /* 虚空动作闸失败不影响正常发送 */ }
      // FAM-LOOP（2026-10-15，Nono："去检查家庭群聊天记录查毛病"）：短语成环闸——
      // 实测 10-14 家群五小时死锁（"汤要糊了"×8/"五点半"×49/"拼好了"×22），REPEAT-GUARD
      // 的 lcs≥8 / Jaccard 全拦不住 5 字短语换皮复读。这里按零件判：近 30 分钟同一
      // 短语已被 ≥2 条不同消息说过、且新话大半由这些旧零件拼成 → 拦下 + 记纠正。
      // LOOP-PRIVATE（2026-10-15，15:29-15:33 椿花私聊实锤）：**私聊也要**——她在 R18
      // 场景里拿"手好凉/手好热/今天好热"当填充连刷 5 条，同款模板病不挑场合。
      // 池子：家群=姐妹+自己；私聊=自己 + peer-bridge 的姊妹私聊（同模板会跨机位传）。
      try {
        const dedupeCfg2 = (getConfig().send && getConfig().send.dedupe) || {};
        if (dedupeCfg2.enabled !== false && (isFamilyGroup(chatKey) || String(chatKey).startsWith('private:'))) {
          const loopWin = Number(dedupeCfg2.phraseLoopWindowMs) || 30 * 60 * 1000;
          const peerIds2 = new Set((getConfig().store?.peerBotIds || []).map(String));
          const loopPool = (this.store?.recent?.(chatKey, { limit: 40 }) || [])
            .filter((m) => m && (Date.now() - (Number(m.ts) || 0)) < loopWin)
            .filter((m) => m.self || peerIds2.has(String(m.senderId || '')))
            .map((m) => String(m.text || ''));
          const loop = findPhraseLoop(lg.text, loopPool, { ...PHRASE_LOOP_DEFAULTS, ...(dedupeCfg2.phraseLoop || {}) });
          if (loop?.hit) {
            console.log(`[sender] FAM-LOOP ${chatKey}：短语「${loop.phrase}」近窗已被说 ${loop.count} 遍（覆盖 ${loop.coverage}），拦下：${String(lg.text).slice(0, 30)}`);
            try { writeCorrection(chatKey, { kind: 'phrase-loop', quote: loop.phrase, score: loop.count }); } catch { /* ignore */ }
            continue;
          }
        }
      } catch { /* 成环检测失败不影响正常发送 */ }
      // VOCAB-GUARD：贬词方向 —— 「杂鱼/废物」这类是**她骂哥哥**的话，
      // 一旦贴到自己身上（"杂鱼小穴也不是白叫的"）就是拿骂人的词自夸，语义反了 → 直接丢这条。
      try {
        const vocabCfg = { ...VOCAB_DEFAULTS, ...((getConfig().send && getConfig().send.vocab) || {}) };
        const vi = findVocabIssue(lg.text, { ...vocabCfg, botName: getConfig()?.persona?.botName });
        if (vi && vi.hit) {
          console.log(`[sender] VOCAB-GUARD ${chatKey}：拦下「${vi.word}」贴自己（${vi.why}）：${String(lg.text).slice(0, 30)}`);
          try { writeCorrection(chatKey, { kind: 'vocab', quote: vi.quote }); } catch { /* ignore */ }
          continue;
        }
      } catch { /* 词性检查失败不影响正常发送 */ }
      // NAG-GUARD：拿姐姐排行 / 讨说法 / 让人记账 —— 同一类句式在窗口内出现到第二次就丢掉，
      // 并记一条纠正（下一轮提示词里会说"你又在翻旧账了"）。
      try {
        const nagCfg = { ...NAG_DEFAULTS, ...((getConfig().send && getConfig().send.nag) || {}) };
        if (nagCfg.enabled !== false) {
          const win = Number(nagCfg.windowMs) || NAG_DEFAULTS.windowMs;
          const recent = (this.store?.recent?.(chatKey, { limit: 20 }) || [])
            .filter((m) => m && m.self && (Date.now() - (Number(m.ts) || 0)) < win)
            .map((m) => String(m.text || ''));
          const nag = findNag(lg.text, recent, nagCfg);
          if (nag && nag.hit) {
            console.log(`[sender] NAG-GUARD ${chatKey}：拦下翻旧账（${nag.why}）：${String(lg.text).slice(0, 30)}`);
            try { writeCorrection(chatKey, { kind: 'nag', quote: nag.quote, why: nag.why }); } catch { /* ignore */ }
            continue;
          }
        }
      } catch { /* 翻旧账检查失败不影响正常发送 */ }
      // OUTSIDER-GUARD（2026-10-25，Nono 4 张截图里的②④）：她把自己摆到了顾问/局外人的位置。
      //   ②「下次改需求记得发个邮件留痕啊」——公司流程词，家里人不说这个；
      //   ④「方案没做好是你的事，不是我的错」——先把自己摘出去，等于把他推到对面。
      // 直接丢这条气泡（不整条消息：同批其他气泡照发）。
      // 🩸 敢丢的依据：真实语料回归三实例 7254 条 self 消息，**误判 0 条** —— 线上从没出现过这种句子，
      //    所以判到就是真犯病。语料探测脚本 `_scratch/probe-outsider.mjs`，规则改动后必须重跑。
      try {
        const ocCfg = { ...OUTSIDER_DEFAULTS, ...((getConfig().send && getConfig().send.outsider) || {}) };
        const oc = findOutsider(lg.text, ocCfg);
        if (oc.hit) {
          console.log(`[sender] OUTSIDER-GUARD ${chatKey}：拦下外人腔（${oc.why}）：${String(lg.text).slice(0, 40)}`);
          try { writeCorrection(chatKey, { kind: 'outsider', quote: oc.quote, why: oc.why }); } catch { /* ignore */ }
          continue;
        }
      } catch { /* 外人腔检查失败不影响正常发送 */ }
      // ENDING-GUARD：收尾期里露骨的气泡不发（全被拦 = 这条消息等于没发，正好是"乖乖睡觉"）。
      // 纯收尾短句（晚安／睡吧／乖）照常放行 —— 见 src/ending-guard.js。
      // ENDING-GUARD：收尾期里露骨的气泡不发（全被拦 = 这条消息等于没发，正好是"乖乖睡觉"）。
      // 纯收尾短句（晚安／睡吧／乖）照常放行 —— 见 src/ending-guard.js。
      // NSFW-半开（2026-09-22）：收尾期判定只在**非 R18 场景**拦——正在色色时的"晚安"
      // 是场景内的台词（演出来的），不该触发收尾闸（immersion 场景标记在就是还在场）。
      try {
        const egCfg = { ...ENDING_DEFAULTS, ...((getConfig().send && getConfig().send.ending) || {}) };
        if (egCfg.enabled !== false) {
          let endingActive = false;
          // ENDING-BEATS-SCENE（2026-10-21，椿花 11:02~11:04 实锤）：
          // 原来这里写的是 `&& !readImmersion(chatKey)` —— 只要演出规范还活着就把收尾闸关掉。
          // 于是"他明说别了/扛不住了"也拦不住她，因为场景标记还在（ttl 20 分钟）。
          // 改成比时间：**他的收尾话比场景标记更新**，就以收尾为准（场景内的"晚安"仍不拦）。
          try {
            const ending = findActiveEnding(chatKey, { readCorrections, ttlMs: egCfg.ttlMs });
            if (ending) {
              let sceneAt = 0;
              try {
                const { readImmersion } = await import('./immersion.js?v=' + Math.floor(Date.now() / 1000));
                sceneAt = Number(readImmersion(chatKey)?.at) || 0;
              } catch { sceneAt = 0; }
              endingActive = !sceneAt || (Number(ending.at) || 0) >= sceneAt;
            }
          } catch { endingActive = !!findActiveEnding(chatKey, { readCorrections, ttlMs: egCfg.ttlMs }); }
          const r = isExplicitAfterEnding(lg.text, { ...egCfg, endingActive });
          if (r.drop) {
            console.log(`[sender] ENDING-GUARD ${chatKey}：拦下收尾期的露骨句（${r.why}）：${String(lg.text).slice(0, 30)}`);
            continue;
          }
        }
      } catch { /* 收尾闸失败不影响正常发送 */ }
      // SCENE-JUMP（2026-10-21，Nono："色色的时候有点不看上下文，不会按着上下文来进度"）：
      // 她演到了他还没做的那一步（他只"摸摸大腿"，她"全都进来了"）。见 src/scene-state.js。
      // 口径：允许超前 1 档（"快要进来了"这种预期正常），超前 2 档以上才拦。
      try {
        const sjCfg = (getConfig().send && getConfig().send.sceneJump) || {};
        // 只判私聊：群里的"抱着/摸摸头"是日常，不构成场景；家群更不能因为一句
        // 「奶子」被拦（那可能是她自己在开玩笑）。交接文档写的"只在私聊"原来没落到代码。
        if (sjCfg.enabled !== false && String(chatKey || '').startsWith('private:')) {
          const recent = (this.store?.recent?.(chatKey, { limit: 40 }) || []);
          // **锚点（事实到哪一步）只从他的消息读**：以前这里在 lead=her 时开了
          // includeSelf，她一句"都被填满了"就把自己的锚点抬到第 4 档，等于自己发许可。
          const st = readProgress(recent);
          // 只在"这场戏还活着 / 刚收尾 / 已经到抚摸"时判，日常聊天一个字都不管。
          // **加时间闸**：进度窗口 90 分钟、场景标记 20 分钟。一场戏要是自然聊到别的事去了
          // （没人说"到此为止"），进度会卡在第 4 档，不加时间闸就会在纯日常里继续拦话。
          // 和 scene-state.js 的 sceneStateBlock 同口径（15 分钟）。
          // **st.ended 不能单独算数**：日常的「算了」「不要了」也会让 ended 为真，
          // 只有"已经上手（第 2 档以上）之后他说停"才是真的收尾。
          const fresh = !st.lastCueAt || Date.now() - st.lastCueAt <= 15 * 60 * 1000;
          const sceneAlive = !!readImmersionLive(chatKey) || (st.level >= 2 && (fresh || st.ended));
          if (sceneAlive) {
            // **不因为他交权就放宽 slack**：实测放宽到 2 之后，第 2 档（他只"摸摸大腿"
            // 说了句"你来吧"）她就能演"全都进来了"——正是 10:21:30 那个越档。
            // 而"她自己坐上去"这类**动作**本来就不在 needLevelOf 的结果词里，闸不拦，
            // 所以交权根本不需要额外余量：第 3 档以后说"进来了"（need 4）本来就放行。
            const r = sceneJump(lg.text, st);
            if (r.hit) {
              __jumpDropped += 1; __jumpLevel = st.level; __jumpEnded = !!st.ended;
              console.log(`[sender] SCENE-JUMP ${chatKey}：越档「${r.word}」（需 ${r.need} 档 / 实际 ${r.level} 档，${r.why}）：${String(lg.text).slice(0, 30)}`);
              try { writeCorrection(chatKey, { kind: 'jump', quote: String(lg.text).slice(0, 30), why: `他只做到第 ${r.level} 档（${r.why}）` }); } catch { /* ignore */ }
              continue;
            }
          }
        }
      } catch { /* 越档闸失败不影响正常发送 */ }
      // NSFW-半开·HOT-WORD（2026-09-22）：平台高危词（任何场景含私聊 R18）——
      // **不拦消息**（不打断场景），只写一条纠正：下一轮提示词提醒她那个词太直白
      // 要换说法（写法的收敛交给提示词层，比硬拦更不像机器人）。
      try {
        const hot = hotWordHit(lg.text);
        if (hot) {
          console.log(`[sender] HOT-WORD ${chatKey}：高危词「${hot}」→ 照发，写换词纠正`);
          try { writeCorrection(chatKey, { kind: 'hotword', quote: String(lg.text).slice(0, 30), why: `「${hot}」太直白容易触发平台风控` }); } catch { /* ignore */ }
        }
      } catch { /* 高危词检查失败不影响发送 */ }
      // ECHO-GUARD：把**他的话**原样复述回来不算回答（实测："@小柚 在给你和妹妹加点新插件" → "在给你和妹妹加点新插件"）。
      // 只比最近这几条"别人说的"，抄得像（≥0.9）就丢这条；同一批里其他气泡照发。
      try {
        const ecCfg = { ...ECHO_DEFAULTS, ...((getConfig().send && getConfig().send.echo) || {}) };
        if (ecCfg.enabled !== false) {
          const win = Number(ecCfg.windowMs) || ECHO_DEFAULTS.windowMs;
          const incoming = (this.store?.recent?.(chatKey, { limit: 20 }) || [])
            .filter((m) => m && !m.self && (Date.now() - (Number(m.ts) || 0)) < win)
            .map((m) => String(m.text || ''));
          const ec = findEcho(lg.text, incoming, ecCfg);
          if (ec && ec.hit) {
            console.log(`[sender] ECHO-GUARD ${chatKey}：拦下复述（相似度 ${ec.score}）：${String(lg.text).slice(0, 30)}`);
            try { writeCorrection(chatKey, { kind: 'echo', quote: ec.quote, score: ec.score }); } catch { /* ignore */ }
            continue;
          }
        }
      } catch { /* 复述检查失败不影响正常发送 */ }
      // KINSHIP-GUARD：把"你姐姐/他姐姐"改成"你妹妹"（**改字而不是丢句**：话照发、关系对）。
      // 10-04 午后⑥：再加姐妹排行走向（"椿花姐姐"→"椿花"；椿花叫"小柚姐姐"→"大姐"）。
      // 同时写一条纠正，下一轮提示词里把亲属关系讲清楚。
      try {
        const kc = { ...KINSHIP_DEFAULTS, ...((getConfig().send && getConfig().send.kinship) || {}), botName: String(getConfig()?.persona?.botName || '') };
        const kf = fixKinshipAttribution(lg.text, kc);
        if (kf.fixed.length) {
          console.log(`[sender] KINSHIP-GUARD ${chatKey}：改了亲属归属 ${kf.fixed.join('、')}：${String(kf.text).slice(0, 30)}`);
          try { writeCorrection(chatKey, { kind: 'kinship', quote: kf.fixed.join('、'), score: kf.fixed.length }); } catch { /* ignore */ }
          lg.text = kf.text;
        }
      } catch { /* 归属改写失败就原样发 */ }
      // GRAMMAR-GUARD：吞了介词的处所句补通顺（「我进姐姐这儿了」→「我到姐姐这儿了」）。
      // 又一处**改字不丢句**：话是真的、场景也接得上，只是少了一个字；丢掉整句等于她这轮白说。
      // 同时写一条纠正，下一轮提示词里教她"话说完整、发之前默读一遍"。
      try {
        const gc = { ...GRAMMAR_DEFAULTS, ...((getConfig().send && getConfig().send.grammar) || {}) };
        const gf = fixGrammar(lg.text, gc);
        if (gf.fixed.length) {
          console.log(`[sender] GRAMMAR-GUARD ${chatKey}：补通顺 ${gf.fixed.join('、')}`);
          try { writeCorrection(chatKey, { kind: 'grammar', quote: gf.fixed.join('、'), score: gf.fixed.length }); } catch { /* ignore */ }
          lg.text = gf.text;
        }
      } catch { /* 语法改写失败就原样发 */ }
      // DASH-FIX（2026-10-12，Nono："感觉她们现在说话笨笨的"）：破折号在 QQ 打字里
      // 是剧本腔，prompt 层明令禁了但模型仍高频漏出（实测几十条带「——」）。
      // 这里在发送层兜一道：把句中「——」换成逗号或句号（按前后语气选），句尾不碰。
      // 省略号「……」限频：一条消息里超过两组就压成一组（真人偶尔用，连用三组是戏腔）。
      try {
        const __beforeDash = lg.text;
        // 破折号：句中「——」→ 按后面是问句则换「，」否则换「。」；不在句尾替换
        lg.text = lg.text.replace(/——(?=\S)/g, (m, _o, str) => '，');
        // 省略号：连续多组「……」「…」压成一组
        lg.text = lg.text.replace(/(…{1,})\1+/g, '$1').replace(/(…{1,})(?:\s*(…{1,}))/g, '$1');
        if (lg.text !== __beforeDash) {
          console.log(`[sender] DASH-FIX ${chatKey}：破折号/省略号收敛 →「${lg.text.slice(0, 30)}」`);
        }
      } catch { /* 标点收敛失败原样发 */ }
      // AT-DUP-FOLD（"全修了"⑦，2026-10-04 午后）：连续重复 @ 同一个人折叠成一个。
      // 实锤：昨晚桐子、今日椿花各一条「@藤田琴音@藤田琴音」——老 bug 一直没修。
      try {
        const __before = lg.text;
        lg.text = lg.text.replace(/(@[^\s@＠#，。,]{1,16})(?:\s*\1)+/g, '$1');
        if (lg.text !== __before) console.log(`[sender] AT-DUP-FOLD ${chatKey}：折叠重复@ →「${lg.text.slice(0, 30)}」`);
      } catch { /* 折叠失败原样发 */ }
      cleaned.push(lg.text);
    }
    // 全被拦时给模型一句**能行动的**提示（原来只有"消息内容为空"，它只会换个说法接着撞）：
    // 说出可能是哪几道闸，并明确"换一句全新的 / 这轮干脆别说"。
    if (!cleaned.length) {
      // 越档导致的全灭**不抛错**：模型不知道自己是越档（错误串里原来连"越档"都没列），
      // 重试基本还是同一档，实际表现就是她这轮一个字都不说。垫一句按构造不越档的话，
      // 让她"还在"，下一轮锚点还活着再正常接。
      if (__jumpDropped > 0) {
        let fb = '';
        try {
          const { jumpFallbackLine } = await import('./scene-state.js');
          // 垫的这句是在气泡循环**之后**才 push 的，绕过了循环里的复读闸，所以
          // 连续两轮全越档会把同一句说两遍。把她上一句取出来当 avoid，逼它换一个变体。
          let lastSelf = '';
          try {
            const rc = this.store?.recent?.(chatKey, { limit: 8 }) || [];
            for (let i = rc.length - 1; i >= 0; i -= 1) {
              if (rc[i]?.self) { lastSelf = String(rc[i].text || ''); break; }
            }
          } catch { lastSelf = ''; }
          fb = jumpFallbackLine({ level: __jumpLevel, ended: __jumpEnded, name: getConfig()?.persona?.botName, avoid: lastSelf });
        } catch { fb = ''; }
        if (fb) {
          console.log(`[sender] SCENE-JUMP-FALLBACK ${chatKey}：${__jumpDropped} 条全越档（第 ${__jumpLevel} 档）→ 垫一句「${fb}」`);
          cleaned.push(fb);
        }
      }
      // ADDRESSED-PAD（2026-10-21）：被点名了却一个字都没说出来。
      // 只在**被叫到**时垫（见 __wasAddressed 那段注释）；而且垫之前必须过两道状态闸 ——
      // 睡着 / 晚安宵禁时该闭嘴就闭嘴，不能为了"别哑火"硬发。
      if (!cleaned.length && __wasAddressed) {
        let ok = true;
        let fb = '';
        try {
          const { addressedFallbackLine } = await import('./out-fallback.js');
          let lastSelf = '';
          try {
            const rc = this.store?.recent?.(chatKey, { limit: 8 }) || [];
            for (let i = rc.length - 1; i >= 0; i -= 1) {
              if (rc[i]?.self) { lastSelf = String(rc[i].text || ''); break; }
            }
          } catch { lastSelf = ''; }
          // CONTENT-PAD（2026-10-26 23:2x，Nono 截图「这是固定回复吗 跑题了」）：
          // 整批内容被复读/重复闸拦后，如果原话不是问句，固定的「嗯，我在」会答非所问，
          // 而且看起来像固定回复。先不兜底，抛回 send_message 的错误会触发 orchestrator
          // 已有 REGEN-ON-REJECT，让模型针对最新一句重写一次；第二次还失败才保持安静。
          const __ask = /[？?]|怎么|干嘛|什么|为啥|哪|谁|是不是|要不要/.test(String(__ownerLast?.text || ''));
          if (!__ask) {
            console.log(`[sender] CONTENT-PAD ${chatKey}：被点名但整批被内容闸拦，交由 REGEN-ON-REJECT 重写，不垫无关话`);
            throw new Error('被点名，但整批回复都被内容重复检查拦下；请针对对方最新一句重写一条全新的回复，或保持安静。');
          }
          fb = addressedFallbackLine({
            name: getConfig()?.persona?.botName,
            avoid: lastSelf,
            ownerAsk: true
          });
          const stNow2 = readSelfState();
          if (stNow2 && String(stNow2.status) === 'sleeping') ok = false;
          const curf2 = goodnightCurfewBlock({
            text: fb, ownerLast: __ownerLast, atOwner: false, now: Date.now(), cfg: getConfig()
          });
          if (curf2.drop) ok = false;
        } catch { ok = false; }
        if (ok && fb) {
          console.log(`[sender] ADDRESSED-PAD ${chatKey}：被点名但整批被拦（越档 ${__jumpDropped} 条）→ 垫一句「${fb}」`);
          cleaned.push(fb);
        }
      }
      if (!cleaned.length) throw new Error('消息内容为空（可能被出站检查拦下了：越档（演到了他还没做的那一步）／复读／贬词贴自己／翻旧账／收尾期露骨／复述对方／工具参数／时间说错／时段说错／劝睡太频／等待挽留别复读／刚被叫停先收声／晚安宵禁／睡着不该说话／深夜别再追哥／深夜自言自语太频——那就别再用这句，换一句全新的话，或者这轮干脆不说）');
    }
    // CLIMAX-EXEMPT（2026-09-22 发送体验波②）：高潮临界/余韵轮给 reply-shape
    // 临时豁免（上限 3→5、minChars 4→2）——高潮本该话赶话连珠炮，"啊""嗯"
    // 这种短气泡在高潮轮是真实节奏，照旧收敛会把顶点/抽搐/脱力挤成一条。
    // 豁免只在私聊场景（arousalBlock 本来只对私聊生效——群聊 nsfw-gate 不展开）。
    let shapeCfg = getConfig().send?.reply || {};
    try {
      const isPrivateShape = String(chatKey || '').startsWith('private:');
      if (isPrivateShape) {
        const { climaxExempt } = await import('./mood-chain.js?v=' + Math.floor(Date.now() / 60000));
        const ex = climaxExempt(getConfig(), { activeScene: !!readImmersionLive(chatKey) });
        if (ex) {
          shapeCfg = { ...shapeCfg, maxBubbles: Math.max(Number(shapeCfg.maxBubbles) || 3, ex.maxBubbles), minChars: Math.min(Number(shapeCfg.minChars) || 4, ex.minChars) };
          console.log(`[sender] CLIMAX-EXEMPT ${chatKey}：${ex.exempt} 档（条数上限放宽到 ${ex.maxBubbles}、最短 ${ex.minChars} 字）`);
        }
      }
    } catch { /* 豁免失败按原收敛 */ }
    const shaped = shapeReply(cleaned, shapeCfg);
    if (shaped.notes.length) console.log(`[sender] REPLY-SHAPE ${chatKey}：${shaped.notes.join('；')}`);
    // BUBBLE-GUARD（2026-10-21，Nono："去修他们私聊的语病" / "家庭群也一样的，优化她们的说话"）。
    // 上面所有闸都是**单条视野**，跨气泡的断裂没人管。三台 × 私聊 + 家群全量 7128 条扫出
    // 24 条机械缺陷，最刺眼的是桐子 10-18 15:34 那种把一句话劈成两个气泡：
    //   「哼～哥哥手这么烫…（指尖在他掌心转了半圈」/「没抽开）才拼完模型就急着摸头啦？」
    // 这里在**最终气泡列表**上修（放在 REPLY-SHAPE 之后：收敛完才是真正要发的形态，
    // 在它之前修会被它再切一刀）。能改写的一律改写，只有家群「她」指代不清才丢，
    // 且同批还有别的气泡才敢丢 —— 哑火比含混难看。
    // 详见 src/bubble-guard.js 文件头；离线断言 _scratch/verify-bubble-guard.mjs。
    let __bgParts = shaped.parts;
    try {
      const __bgCfg = { ...BUBBLE_GUARD_DEFAULTS, ...((getConfig().send && getConfig().send.bubbleGuard) || {}) };
      if (__bgCfg.enabled !== false) {
        const __isFam = String(chatKey || '').startsWith('group:') && isFamilyGroup(chatKey);
        // 姊妹名字：peerBots 可能是字符串也可能是 {name}，两种都吃
        const __sisNames = [
          ...(Array.isArray(cfgNow?.store?.peerBots) ? cfgNow.store.peerBots : []),
          ...(Array.isArray(getConfig()?.peerBridge?.peers) ? getConfig().peerBridge.peers : [])
        ].map((x) => (x && typeof x === 'object' ? (x.name || x.nickname || x.botName) : x))
          .map((x) => String(x || '').trim())
          .filter(Boolean);
        const __bg = repairBatch(shaped.parts, {
          cfg: __bgCfg, family: __isFam, sisterNames: __sisNames
        });
        if (__bg.notes.length) console.log(`[sender] BUBBLE-GUARD ${chatKey}：${__bg.notes.join('；')}`);
        // 修完不能把整批修空（修空 = 这轮哑火），空就退回原样。
        if (__bg.parts.length) {
          __bgParts = __bg.parts;
          if (__bg.dropped.length) {
            try { writeCorrection(chatKey, { kind: 'bubble', quote: __bg.dropped.join(' / ').slice(0, 40) }); } catch { /* ignore */ }
          }
        } else if (__bg.dropped.length) {
          console.log(`[sender] BUBBLE-GUARD ${chatKey}：修完为空，退回原样（宁可含混也别哑火）`);
        }
      }
    } catch (e) {
      console.log(`[sender] BUBBLE-GUARD ${chatKey}：修复异常（${e?.message || e}）→ 原样发送`);
    }
    const parts = [];
    for (const p of __bgParts) {
      if (hardSplitAt > 0 && p.length > hardSplitAt) parts.push(...splitForQQ(p, hardSplitAt));
      else parts.push(p);
    }
    if (!parts.length) throw new Error('消息内容为空');

    // ── AT-MENTION（2026-10-26，Nono："她们@ 我的时候我这边都没有提示"）──────────
    // 实现在模块级 applyAtMention()（函数头有完整病灶/实证，便于 verify 直接断言）：
    // 把**句首的 @名字** 翻成真正的 at 段，并把「@名字 」从正文剥掉。
    const __perBubbleAt = applyAtMention(chatKey, parts, {
      store: this.store,
      ownerQq: getConfig()?.persona?.ownerQq
    });

    // CONTEXT-GATE：**发言前先联系上下文**（2026-09-15 需求）。
    // 放在"洗完之后、发之前"：这时候已经有最终要发的整批气泡，也拿得到本轮触发批与本地记录。
    // 默认 mode='flag'：只记日志 + 写一条纠正（下一轮提示词里提醒她），**照发**（宁可漏报，不误杀）。
    // mode='hold' 才拦下这轮、让它重说。
    try {
      const gateCfg = { ...CONTEXT_GATE_DEFAULTS, ...((getConfig().send && getConfig().send.contextGate) || {}) };
      const isShort = parts.join(' ').trim().length < Number(gateCfg.minCheckChars || 7);
      const streak = getShortStreak(chatKey);
      const g = checkContext({
        chatKey, texts: parts, store: this.store,
        session: options?.session || this.session || null,
        selfNickname: options?.selfNickname || this.selfNickname || '',
        botName: options?.botName || this.botName || '',
        quoteMid: options?.replyToMessageId ?? null, cfg: getConfig(), shortStreak: streak
      });
      bumpShortStreak(chatKey, isShort && g.ok);
      if (!g.ok) {
        console.log(`[context-gate] ${chatKey}：${g.reason}｜重叠=${g.detail?.overlap ?? '-'} 引用距=${g.detail?.quoteDistance ?? '-'}｜${parts.join(' ').slice(0, 30)}`);
        if (shouldWriteCorrection(chatKey, gateCfg.correctionCooldownMs)) {
          try { writeCorrection(chatKey, { kind: 'context', quote: parts.join(' ').slice(0, 30), why: g.reason }); } catch { /* ignore */ }
        }
        if (gateCfg.mode === 'hold') {
          throw new Error(`发言前没过"接上下文"检查（${g.reason}）。先看【过去状态】/【本次唤醒】：这句在回谁、他刚说了什么，然后换一句真正接得上的话；确实没什么可接就 finish 别说。`);
        }
      }
    } catch (error) {
      // hold 模式的拒绝要往上抛（让模型重说）；其余异常不影响正常发送
      if (String(error?.message || '').includes('接上下文')) throw error;
    }

    // STALE-GUARD：记下"这批话是对着哪条消息说的"。打字延迟期间若来了更新的入站，
    // 这批就成了自说自话 → 整批作废（机制说明见文件头 STALE_DEFAULTS 注释）。
    const stale = { hit: false, at: 0 };
    const baselineTs = this.#lastInboundTs(chatKey);

    const chain = this.#chain(chatKey);
    const promises = [];
    // TYPING-RHYTHM：首条气泡之前的"思考+打字"延迟。随机 + 按字数 + 夜间放慢 +
    // 刚被喊醒更慢（读 self-state）。任何异常 → 0（宁可瞬发不卡消息）。
    // FAM-PACE2（2026-09-25）：家庭群首条延迟×5 —— 三姊妹在客厅里互相搭话，
    // 不是抢答。原来 2~4s 一条（turbo 档）→ 家群 10~20s，一整轮互聊的节奏
    // 从"刷屏"降到"有一搭没一搭地聊"。
    let firstDelay = thinkingDelayMs({ texts: parts, cfg: getConfig(), chatKind: kind });
    {
      // R18-PACE（2026-10-15，Nono："私信色色回复 120s 干等"）：演出场景里
      // 夜间×疲劳×走神连乘能顶到 maxMs=120s 上限（02:00 实锤：私聊首条 120.0s
      // 正好 clamp 值）。身体热着的人不会"走神倒水"——场景激活时首条延迟
      // 硬压到 ≤6s（arousalFactor 已在内部加速过一轮，这里是对夜间/走神的
      // 上限保险，宁可快：色色的急是刻在身体上的）。
      if (firstDelay > 6000 && String(chatKey).startsWith('private:')) {
        try { if (readImmersionLive(chatKey)) firstDelay = Math.min(firstDelay, 6000); } catch { /* 判不了就不压 */ }
      }
      const fam = (() => { try { return isFamilyGroup(chatKey); } catch { return false; } })();
      if (fam && firstDelay > 0) {
        // FAM-PACE3（2026-09-25，Nono："家庭群放缓了很好但回复用户的消息速度也太慢了"）：
        // FAM-PACE2 的 ×5 对**所有**家群发送生效——哥哥说话她也要等 30-100s 才回
        // （实测 26 字消息 34.8s、p50 27s、max 104s）。收紧：×5 只给**姊妹互聊**
        // （上一条非自己消息来自姊妹 bot）；**回哥哥的话**走轻放缓（×1.5，保一点
        // 人味但不让他干等）。判定 = 家群存档尾部最近一条非 self 消息的 senderId
        // 是不是哥哥（ownerQq）；是 → 快速通道。
        // 2026-09-26 修复（Nono："@她们说的话都置之不理得等一段时间才恢复"）：
        // 旧判定只看「最后一条非 self 消息」的 senderId——LLM 跑的十几秒里姊妹
        // 插一句话，lastOther 就变姊妹 → @哥哥的回复也被打进 ×5 慢路（实测 @→回
        // 116s）。改为**近 90 秒窗口**：窗口内哥哥说过话（含 @ 我的那句）= 在回他
        // → 快速通道，姊妹之后插话不算。
        const ownerQq = String(getConfig().persona?.ownerQq || getConfig().persona?.adminQq || '').trim();
        let replyingToOwner = false;
        try {
          const recentOthers = (this.store?.recent?.(chatKey, { limit: 14 }) || [])
            .filter((m) => m && !m.self && (Date.now() - (Number(m.ts) || 0)) < 180_000);   // 180s：兜住 LLM 20s+排队+打字的全程（实测 @→回 116s）
          replyingToOwner = !!(ownerQq && recentOthers.some((m) => String(m.senderId || '') === ownerQq));
        } catch { /* 读不到按姊妹互聊走（维持原节奏） */ }
        if (replyingToOwner) {
          // 2026-09-26（Nono："@她们说的话置之不理要等很久"）：@/刚说话的回复要跟手。
          // 直接取 min(原始延迟, 8s)——不做乘法（夜/疲劳系数在用户回复里不该生效到底）。
          // FAM-PACE8（2026-10-21，Nono："提高回复速度，越低越好"）：8s → 2s。
          // 端到端 36.7s 的时间账本里 prefill 24s 之外，这 8s 是第二大头；
          // 而"回哥哥"这条路上人味延迟没有收益——他刚说完话，等 8 秒只像卡了。
          // FAM-PACE9（2026-10-21 下午，前缀缓存修完后的第二笔）：2s → 0.4s。
          // 实测账本 11.8s 里 prefill 6.5s + decode 1.9s 是模型真在算，这 2s 是纯人工等待。
          // 他刚说完话、模型已经想了 8 秒，再垫 2 秒不产生"她在打字"的观感，只像卡顿。
          // 气泡之间的节奏仍由 #gap 管（那里才是"有一搭没一搭"该出现的地方）。
          firstDelay = Math.min(400, firstDelay);
        } else {
          // FAM-PACE7（2026-10-15，Nono："回复速度变快"）：PACE6 的 ×7+12s 白天也
          // 常顶到 maxMs=120s（10-14 统计：9 次 120.0s 顶格，全在家群姊妹互聊）。
          // 收回 PACE4 档：×5+8s（≈15~28s），慢节奏保留、顶格消失。
          // FAM-PACE8（2026-10-21）：×5+8s → ×2+3s（≈7~10s）。姊妹互聊 89.7s 中位里
          // 这条占 ~26s；保留 7~10s 的"有一搭没一搭"手感，但不再吞掉半分钟。
          // FAM-PACE10（2026-10-26 19:5x，Nono："刚刚在家庭群聊天回复速度还是太慢了"）：
          // ×2+3s、上限 30s → ×1.2+1.5s、上限 8s。
          // 实测病灶（data-3 19:41 那条）：一条 **7 个字**的「我有点不舒服…」首条延迟
          // **14.4s**（base≈5.7s ×2+3s）—— 模型 14s 就算完了，人还得再等 14s 才看到字。
          // 时间账本（家群 p50 43~58s）：prefill ~14s + decode ~2s + **这条 10~14s**
          // + 排队，延迟占了三分之一且零收益 —— 她"想了 14 秒"这件事用户看不见，
          // 看得见的只有"半天不出声"。气泡之间的节奏仍由 #gap 管（那才是"有一搭没一搭"
          // 该出现的地方），首条只保留一点"反应时间"。
          firstDelay = Math.min(8_000, firstDelay * 1.2 + 1500);
        }
      }
    }
    if (firstDelay > 0) console.log(`[typing-rhythm] ${chatKey}：首条延迟 ${(firstDelay / 1000).toFixed(1)}s（${parts.length} 条气泡，最长 ${Math.max(...parts.map((p) => p.length))} 字）`);
    for (let i = 0; i < parts.length; i++) {
      const text = parts[i];
      const isLast = i === parts.length - 1;
      // GAP-FIRST-BUBBLE：第一条不取"气泡间隔"（那是 i-1 → i 之间的等待）。
      // 旧代码在 i=0 时用 isLast=false 取了一次间隔 → 首条前白等 15~28s，
      // 而真正的 0→1 间隔因为 i=1 是 last 被跳过 = 整段间隔全错位到了开头。
      const gap = i === 0 ? 0 : this.#gap(text, false, chatKey);
      // 第一条把 thinkingDelay 用在限流之后（先拿发送额度，再"打字"，
      // 否则大延迟会白白占着每分钟额度窗口的等待位）
      const lead = i === 0 ? firstDelay : 0;
      promises.push(chain(async () => {
        let waited = false;
        let retried = false;
        // QQ 侧限流后的重试间隔（可配：send.rateRetryMs；默认 13s）
        const rateRetryMs = Math.max(0, Number(getConfig().send?.rateRetryMs) || RATE_LIMIT_RETRY_MS_DEFAULT);
        for (;;) {
          // STALE-GUARD：本批已被判作废（前一条气泡在延迟里发现他刚说了新话）→ 剩下的全部跳过
          if (stale.hit) return { skipped: true, stale: true };
          await this.#acquireSlot(chatKey);
          if (stale.hit) return { skipped: true, stale: true };
          if (lead > 0) {
            // TYPING-RHYTHM：首条的思考+打字延迟。STALE-GUARD：分片睡，期间他说话了就作废。
            if (await this.#sleepGuarded(chatKey, lead, baselineTs)) {
              stale.hit = true; stale.at = Date.now();
              console.log(`[sender] STALE-GUARD ${chatKey}：打字延迟里他先说了新话，这批作废（${parts.length} 条没发）`);
              return { skipped: true, stale: true };
            }
          }
          if (gap > 0 && !waited) {
            waited = true;
            if (await this.#sleepGuarded(chatKey, gap, baselineTs)) {
              stale.hit = true; stale.at = Date.now();
              console.log(`[sender] STALE-GUARD ${chatKey}：气泡间隔里他先说了新话，剩下的没发`);
              return { skipped: true, stale: true };
            }
          }
          try {
          const webResult = this.webSend?.({ chatKey, text, options });
          const data = webResult
            ? await webResult
            : await this.onebot.sendText(kind, id, text, {
            replyToMessageId: i === 0 ? options.replyToMessageId : null, // 引用挂在第一条上：回的就是那条
            // AT-MENTION：正文里手打的「@名字」已经翻成 at 段（见上面那段），优先用它；
            // 没写 @ 时才退回调用方显式传的 atUserId（老行为不变）。
            atUserId: __perBubbleAt[i] || (i === 0 ? options.atUserId : null)
          });
          gateDebugLog('SENT', chatKey, text);
          const ts = Date.now();
          // PROACTIVE-FRAME：主动找聊那轮发出的话打上 origin 标记，
          // 下一轮（他回应时）才能从存档里认出"这段话是你先开的口"。
          this.store.appendSelf(chatKey, { text, ts, mid: data?.message_id ?? null, origin: options?.voice ? 'voice' : (options?.origin || null) });
          // MEMORY-EXTRACT：发出去后丢 judge 提取人格属性（fire-and-forget，不阻塞）
          try { memoryHook({ text, chatKey, ts }); } catch { /* 记忆提取绝不影响发送 */ }
          // STATE-BEAT 台账（"全修了"④）：她在叙述哪个生活状态、在哪个会话——
          // selfStateBlock 注入端据此提醒"这段别在别的会话再演一遍"（跨群同分身病）。
          try { recordStateBeat(chatKey, text, ts); } catch { /* 台账失败不影响发送 */ }
          // R18-SELFIE（2026-09-27，Nono："色色每个阶段尤其是高潮也会自拍私发"）：
          // 私聊场景激活时，她的这条消息命中**阶段标志性词**（尤其临界/高潮）→ 自动补一张
          // "此刻场景"自拍私发给他。冷却 3 分钟防刷屏（同一阶段连说好几条只拍一张）。
          try {
            if (String(chatKey).startsWith('private:') && readImmersionLive(chatKey)) {
              const R18_STAGE_SELFIE_RE = /要去了|去了去了|不行了不行了|高潮|去了…|要到了|脑(SERGE|子)要空|射了|里面射|被操|被顶到最深|夹紧你|痉挛|高潮之后|浑身(发抖|在抖)/;
              if (R18_STAGE_SELFIE_RE.test(text)) {
                const now2 = Date.now();
                if (!r18SelfieAtMap.has(chatKey) || now2 - r18SelfieAtMap.get(chatKey) > 8 * 60 * 1000) {
                  r18SelfieAtMap.set(chatKey, now2);
                  console.log(`[sender] R18-SELFIE ${chatKey}：阶段标志性反应 → 私发一张此刻自拍`);
                  // 全局桥：image-draw 插件在 setup 时挂 globalThis.__requestSceneSelfie
                  if (typeof globalThis.__requestSceneSelfie === 'function') {
                    Promise.resolve(globalThis.__requestSceneSelfie(chatKey, { r18: true })).catch(() => {});
                  }
                }
              }
            }
          } catch { /* R18 自拍钩子失败绝不影响发消息 */ }
          // SELF-STATE：观察她自己的发言 —— 说"睡了/困了"→ 全局标记 sleeping；
          // 说"我在干X"→ busy。所有会话共享这一个状态（群里的她、私聊里的她
          // 是同一个人）。失败静默：状态丢了顶多回到旧行为。
          try {
            // AROUSAL-GUARD（2026-09-18 第一波，Nono：「色色做一半居然睡觉」）：
            // immersion 场景激活时**禁用睡意判定**——她说「不行了/要去了/快到了」
            // 这类话在 SLEEP_STRONG_RE 眼里长得很像困倦（不行了=累坏了），但那是
            // 临界快感不是睡意。场景内的困倦只有场景结束（标记过期）才重新生效。
            let inScene = false;
            try {
              const isPrivateChat = String(chatKey).startsWith('private:');
              if (isPrivateChat) inScene = !!readImmersionLive(chatKey);
            } catch { /* 判不了场景就按原逻辑 */ }
            const next = inScene ? null : stateFromSelfText(text, ts, getConfig());
            if (next) {
              const prev = readSelfState();
              writeSelfState({ ...next, chatKeyOf: chatKey });
              // SLEEP-NOTICE（2026-09-17 哥哥要求）：她在**群里**说了要睡 →
              // 私聊跟他说一声，单向通知、不需要他回；睡眠状态照旧生效
              //（他回普通内容她仍然不理，只有喊醒词/接触词才醒）。
              if (shouldNotifySleepNotice({ prevStatus: prev?.status, nextStatus: next.status, chatKey, cfg: getConfig() })) {
                this.#notifyOwnerSleep(chatKey, text).catch(() => { /* 通知失败不影响发送 */ });
              }
              // FATIGUE（2026-09-18）：睡眠状态切换 → 疲劳的入睡/睡醒结算钩子。
              // 说要睡了 → 记 sleptAt（恢复从这一刻起算）；从睡着转醒 → 结算恢复。
              try { markFatigueSleep(next.status === 'sleeping', ts); } catch { /* 疲劳钩子失败不影响发送 */ }
              // SLEEP-TICK（2026-09-21）：她说睡了 → 入睡记账（阶段/翻身/梦）。
              // 记账在这里（入睡发生在发送出口），心跳链由 orchestrator 的
              // onSleepTickOnset 钩子拉起（发消息统一走那边的私聊判定）。
              if (next.status === 'sleeping') {
                try { startSleepTick(ts); } catch { /* 记账失败不影响发送 */ }
                try {
                  if (typeof this.onSleepTickOnset === 'function') this.onSleepTickOnset(chatKey).catch(() => { /* 心跳启动失败不影响发送 */ });
                } catch { /* 钩子异常不影响发送 */ }
              }
            } else {
              // OUTDOOR-CLOSE（2026-09-18 二调）：出门类的 busy 只被「回家的声明」
              // 收掉（回来了/到家/进门…）——早上说逛街、一天没提回家 = 还在外面。
              // 她说了回家的话 → busy 状态收尾（回 awake，保留 what 痕迹给 awakeGrace）。
              try {
                const cur = readSelfState();
                if (cur.status === 'busy' && outdoorReturnHit(text, getConfig())) {
                  writeSelfState({ status: 'awake', what: String(cur.what || ''), at: ts, wakeAt: 0, chatKeyOf: chatKey });
                  console.log(`[self-state] ${chatKey}：出门归来（${String(cur.what).slice(0, 20)}）→ 回到 awake`);
                }
              } catch { /* 回家判定失败不影响发送 */ }
            }
          } catch { /* ignore */ }
          // SELF-MEMORY（2026-09-17，Nono："情绪由自己的记忆决定"）：
          // 她自己的**完成时事件**发言（吃到了/买到了/搞砸了）→ 心情链涨落。
          // 只认陈述、不认感叹（防"演出来的开心"反馈成真开心）；失败静默。
          // SATISFACTION/DEPRESS（2026-09-19 第三波）：好事攒满足、搞砸攒抑郁。
          // WANT（2026-09-19 第三波补装）：她自己的话里命中兴趣词 → 想要账本涨。
          try {
            const selfDelta = selfMoodDelta(text, getConfig());
            if (selfDelta) {
              stepMood(selfDelta.delta, selfDelta.why, getConfig());
              for (const [em, v] of Object.entries(selfDelta.delta)) {
                if (Number(v) > 0 && em === 'happy') stepSatisfaction('goodFood', getConfig(), ts);
                if (Number(v) > 0 && em === 'sad') stepDepress(Number(DEPRESS_FAIL_HIT) || 10, getConfig(), ts);
              }
            }
            stepWant({ selfText: text, cfg: getConfig(), now: ts });
          } catch { /* ignore */ }
          // SELF-CLIMAX（2026-09-26，Nono："明明刚刚和小柚已经色色过她高潮了，情爱/性欲不减"）：
          // 病根——高潮词检测只在 orchestrator 的触发批（他说的话）里跑；**她自己**
          // 说"要去了/去了"发生在发送出口，永远到不了 stepLove → 高潮从不结算，
          // love/lust/arousal 全钉死在 100。修：发送出口观察她的台词，命中高潮词
          // → 走和 orchestrator 同款的 climaxResolve 全结算（love 清空、arousal 归零、
          // 疲劳、贤者、lust 满足）。护栏：仅私聊（群聊不演 R18）；高潮词到她嘴边
          // 才算（他说"你要去了吗"不算她到了——正则只认她的陈述句）。
          try {
            const isPriv = String(chatKey).startsWith('private:');
            if (isPriv) {
              // GHOST-IMPORT 修（2026-10-04）：这里解构的 readLoveEntry 在 mood-chain.js
              // 里根本不存在（readArousal 等三个也没导出）→ 动态 import 直接 reject →
              // 被 catch 静默吞掉 → 本块自 09-26 上线起从未跑过（她自己的高潮词
              // 从不结算，love/lust/arousal 钉 100 的帮凶）。改为真实导出名。
              const { readLove, writeLoveEntry, stepLove, climaxResolve, readArousal, writeArousalEntry } =
                await import('./mood-chain.js?v=' + Math.floor(ts / 60000));
              const cfgSelf = getConfig();
              const sceneSelf = (() => { try { return readImmersionLive(chatKey); } catch { return null; } })();
              // 只有场景内（或值已经很高=明显在色色中）才认——防"聊天里随口说'不行了'"
              const lv = readLove(ts, cfgSelf);
              if ((sceneSelf || (Number(lv?.value) || 0) >= 70)) {
                const r = stepLove({ activeScene: !!sceneSelf, msgGapMs: 0, texts: [text], cfg: cfgSelf, sceneStartAt: Number(sceneSelf?.at) || 0, ownerTexts: [] });
                if (r.climax === true) {
                  const rr = climaxResolve({ cfg: cfgSelf, now: ts, kinkText: text });
                  // CLIMAX-LUST：高潮 = 被满足 → lust 回落（stepLust satisfied 路径）
                  try {
                    const { stepLust } = await import('./mood-chain.js?v=' + Math.floor(ts / 60000));
                    stepLust({ intimateHit: false, lightHit: false, satisfied: true, cfg: cfgSelf });
                  } catch { /* lust 结算失败不影响 */ }
                  console.log(`[self-climax] ${chatKey}：她说出口了（${String(text).slice(0, 18)}…）→ 全结算 love=${rr.love} lust=${rr.lust} fatigue+${rr.fatigue}`);
                }
              }
            }
          } catch { /* 自身高潮观察失败不影响发送 */ }
          // THIRST（2026-09-23 生活系统轻波，行28-33）：她说了喝什么 → 补水结算。
          // 失败静默；数值只影响后续注入，绝不拦消息。
          try {
            const { drinkFromText } = await import('./thirst.js?v=' + Math.floor(ts / 60000));
            const dr = drinkFromText(text, getConfig(), ts);
            if (dr) console.log(`[thirst] ${chatKey}：喝了${dr.drink} → 水感 ${dr.value}${dr.effect ? ' + ' + (dr.effect === 'cool' ? '爽口' : '暖胃') : ''}`);
          } catch { /* 饮水结算失败不影响发送 */ }
          // MORNING-JOY 咀嚼（2026-09-23 波4，行1："开心的事反复回想会加开心值"）：
          // 她主动回味近期好事 → 小幅开心（回忆味，比首得低）。
          try {
            const { chewMemoryGain } = await import('./morning-joy.js?v=' + Math.floor(ts / 60000));
            const chew = chewMemoryGain(text, getConfig());
            if (chew > 0) stepMood({ happy: chew }, { happy: '回味最近的好事' }, getConfig(), ts);
          } catch { /* 咀嚼结算失败不影响发送 */ }
          // HUNGER（2026-09-23 生活系统大版，行19-24）：她说了吃了什么 → 饱腹/肥胖结算
          // + 开心满足落 mood-chain（口味加成在 hunger 里算好倍数）。
          // FAT/CRAVING-TUNE（2026-09-23 一线调参）：真吃了 → 同步解馋
          //（thirst.eatCravingDown，吃饱了馋就散）；"想吃"没吃两边都不结算。
          try {
            const { foodFromText } = await import('./hunger.js?v=' + Math.floor(ts / 60000));
            const fd = foodFromText(text, getConfig(), ts);
            if (fd) {
              console.log(`[hunger] ${chatKey}：吃了${fd.food} → 饱腹 ${fd.satiety} 肥胖 ${fd.fat}${fd.liked ? '（命中口味偏好×加成）' : ''}`);
              if (fd.happy > 0) {
                stepMood({ happy: Math.min(15, fd.happy) }, { happy: '吃了好吃的' }, getConfig());
                stepSatisfaction('goodFood', getConfig(), ts);
              }
              try {
                const { eatCravingDown } = await import('./thirst.js?v=' + Math.floor(ts / 60000));
                eatCravingDown(fd.snack ? 'snack' : 'meal', getConfig(), ts);
              } catch { /* 解馋失败不影响发送 */ }
            }
          } catch { /* 进食结算失败不影响发送 */ }
          // SOLO（2026-09-18 自慰系统）：她私聊里说自己解决了 → 结算（扣 lust +
          // 贤者时间 + 次数台账）。只认私聊（群聊的口嗨不算数）+ 只认完成时表达。
          try {
            const isPrivateChat = String(chatKey).startsWith('private:');
            if (isPrivateChat && soloSignalFromSelfText(text)) {
              const r = soloResolve({ cfg: getConfig(), now: ts });
              if (!r.skipped) {
                console.log(`[solo] ${chatKey}：自己解决了 → lust ${r.value}，贤者 ${Math.round((r.refractoryUntil - ts) / 60000)}min${r.seekHim ? '，解不了渴（想哥哥）' : ''}`);
                soloVoiceStop({ now: ts });   // 完成时表达 = 心声也收尾（climax 档可能已发过，这里兜底清状态）
              }
            }
          } catch { /* 自慰结算失败不影响发送 */ }
          // SOLO-VOICE（2026-09-19，Nono："自慰各阶段心声发到私聊，免得不知道她在自慰"）：
          // ①她私聊里说「开始摸/忍不住了」这类进行时表达 → 标记开始（之后的心跳发心声）；
          // ②心声状态在跑 → 她这句是停止词就收，否则推进阶段（时间轴）；
          // ③心声**直发**（sendTextBatch 零 LLM——心声是旁白不是台词），
          //    只发私聊（给哥哥看的），群聊绝不发（NSFW 红线：群里不展开）。
          try {
            const isPrivateChatSV = String(chatKey).startsWith('private:');
            if (isPrivateChatSV) {
              const svState = readSoloVoice(ts);
              // INTIMACY-GATE（2026-10-19，Nono："能不能智能一点不再靠关键词来，
              // 毕竟靠关键词只能色色和不色色，不能卡中间来暧昧"）：
              // 原来这里直接问 soloVoiceStartSignal(text) —— 一条裸正则定生死，
              // "淋湿了/鞋湿了"被判成自慰开场（10-19 两起实测）。现在改成三档语义判定：
              //   日常 → 什么都不做
              //   暧昧 → 只落一个"暧昧"档位（prompt 注入中间档演出指引，见 intimacyBlock）
              //   开始 → 才起心声链
              // 判定内部：0.8B（grammar + 置信度）为主，弃权/离线时用收紧后的兜底正则。
              if (!svState.on) {
                const ig = await judgeIntimacy(text, { cfg: getConfig(), now: ts });
                writeIntimacyTier(ig.tier, { why: ig.why, p: ig.p, now: ts });
                if (ig.tier === 'solo') {
                  const withSister = /妹妹|姐姐|桐子|小柚|柚子|她帮你|帮你弄|一起/.test(text);
                  const assisted = soloVoiceAssistedSignal(text);   // 快修波④：哥哥用手帮 → 配合档
                  soloVoiceStart({ withSister, assisted, now: ts });
                  console.log(`[intimacy] ${chatKey}：${ig.why} → 开始（${withSister ? '姊妹互助' : '独处'}）→ 心声上线`);
                  // 被动心跳链（SOLO-VOICE）：她开始后就算不再说话（模型沉默），
                  // 每 100s 也会 tick 一次心声直到高潮收尾/停止。setTimeout 链自续，
                  // 状态读不到 on 就自然终止；进程重启状态还在（mood.json）但链断——
                  // 30 分钟 readSoloVoice 上限兜底过期。
                  this.#soloVoiceLoop(chatKey);
                } else if (ig.tier === 'flirt') {
                  console.log(`[intimacy] ${chatKey}：${ig.why} → 暧昧档（黏着，但不下场）`);
                }
              } else {
                if (soloVoiceStopSignal(text)) {
                  soloVoiceStop({ now: ts });
                  console.log(`[solo-voice] ${chatKey}：她说停 → 心声下线`);
                } else {
                  const tick = soloVoiceTick({ cfg: getConfig(), now: ts });
                  if (tick.lines && tick.lines.length) {
                    const target = chatKey;
                    // 延后一点发（跟在她这句后面，别抢节奏）；失败静默
                    const sendVoice = async () => {
                      await sleep(randInt(4000, 9000));
                      try {
                        await this.sendTextBatch(target, tick.lines, { voice: true });
                        console.log(`[solo-voice] ${target}：${tick.stage} 阶段心声 ${tick.lines.length} 条已发${tick.finished ? '（收尾）' : ''}`);
                      } catch { /* 心声发送失败不影响主流程 */ }
                    };
                    sendVoice().catch(() => { /* 静默 */ });
                    if (tick.finished) this.#soloVoiceLoopStop();
                  }
                }
              }
            }
          } catch { /* 心声失败不影响发送 */ }
          // ── BATH-UPGRADE（2026-09-20，Nono："下午累了可以去洗澡；作息表每天下午
          //    必洗；哥哥指定去洗也执行；双人泡澡减更多疲劳+加亲密"）──
          // ①她说「去洗澡/去泡澡」（进行时）→ 记当日澡账（withSister 一并判定）；
          // ②她说「洗完了/擦头发」→ settleBath 结算：独浴疲劳-25；双人 -40 +姊妹亲密+12。
          //    （RECOVERY-SETTLE 暗坑：recovery.effects 此前从未接线——数值层一直没生效）
          //    TIME-SENSE 结算门（2026-09-25 体检）：一天 28 次"洗完了"实锤——姊妹
          //    互相转述"她洗完了"也命中正则。现在结算前必须过 bathSettleAllowed：
          //    自己开洗过 + 泡够 70% 时长，才算真洗完。
          try {
            if (bathStartFromSelfText(text)) {
              const withSister = bathWithSisterFromSelfText(text);
              writeBathState({ withSister, now: ts });
              console.log(`[bath] ${chatKey}：${withSister ? '和姊妹一起泡澡' : '去洗澡'} → 当日澡账已记`);
            } else if (bathDoneFromSelfText(text)) {
              const { bathSettleAllowed } = await import('./self-state.js?v=' + Math.floor(ts / 60000));
              if (bathSettleAllowed({ now: ts, cfg: getConfig() })) {
                // 洗完 → 结算（本句提到姊妹 或 当日澡账标了双人 → 双人档）
                const eff = settleBath({ withSister: bathWithSisterFromSelfText(text) || readBathState(ts).withSister });
                // BATH-DONE-AT：先记"洗完时刻"——bathWashedBlock 靠它说"N 分钟前洗的"；
                // 不记的话只能拿开洗时间冒充，会出现"刚开洗就说已经洗好了"。
                try { markBathDone({ now: ts }); } catch { /* 完成时间记不上不影响结算 */ }
                applyRecoveryEffect({ fatigue: eff.fatigue, happy: eff.happy, sister: eff.sister, cfg: getConfig(), now: ts });
                if (eff.sister > 0) stepSatisfaction('sisterHelp', getConfig(), ts);
                console.log(`[bath] ${chatKey}：洗完了 → 疲劳${eff.fatigue}${eff.sister ? ` 姊妹+${eff.sister}` : ''}（${eff.source}）`);
              } else {
                console.log(`[bath] ${chatKey}：提到"洗完"但未到时长/未开洗（转述或提前说）→ 不结算`);
              }
            }
          } catch { /* 洗澡结算失败不影响发送 */ }
          // 对姊妹的关照（帮你/陪你/一起）→ 微涨。只认提到姊妹的句子（对哥哥的
          // 「笨蛋哥哥」是撒娇，词表必须先过姊妹名判定）。失败静默。
          // SISTER-HELP-VOICE（2026-09-19，Nono："姊妹互相帮助自慰也要发心声"）：
          // 她**在私聊里说帮姊妹**（动手帮/帮她弄/陪她一起解决，且语境带身体信号）
          // → sisterHelpGain 结算 + 她这边的互助心声也上线（sisterHelp 系列文案，
          //   两人各自在自己与哥哥的私聊里发——对面机体由对端 sender 同款逻辑自发）。
          try {
            const f = sisterFightDelta(text, getConfig(), ts);
            if (f.hit) {
              console.log(`[sister] ${chatKey}：对姊妹动了${f.hit === 'mild' ? '拌嘴' : f.hit === 'hard' ? '重话' : '狠话'} → 亲密值 ${f.delta}`);
            } else if (/妹妹|姐姐|桐子|小柚|柚子/.test(text) && /陪你|帮你|姐妹|一起|咱俩|别怕|有我/.test(text)) {
              sisterMicroGain(getConfig(), ts);
            }
            const isPrivateChatSV2 = String(chatKey).startsWith('private:');
            const helpHit = isPrivateChatSV2
              && /妹妹|姐姐|桐子|小柚|柚子|她/.test(text)
              && /帮你弄|帮你摸|帮你解决|替你|手给你|我来帮你|帮你舒服|帮你到|陪你一起|一起解决|帮她|替她|帮她弄|帮她摸|帮她解决/.test(text);
            if (helpHit) {
              try {
                const hg = sisterHelpGain(getConfig(), ts);
                console.log(`[sister] ${chatKey}：互助结算 → 亲密值 ${hg.value}（+${hg.delta}）`);
              } catch { /* 互助结算失败不影响发送 */ }
              // 帮的那一方也开始心声（sister 系列：她的手指视角 + 对方的反应混在一起）
              if (!readSoloVoice(ts).on) {
                soloVoiceStart({ withSister: true, now: ts });
                console.log(`[solo-voice] ${chatKey}：姊妹互助 → 互助心声上线（帮的一方视角）`);
              }
            }
          } catch { /* 姊妹结算失败不影响发送 */ }
          // PROACTIVE-WINDOW（2026-09-18 第一波）：她发完一轮 + 主动窗口开着 →
          // 按概率再自发一轮（「主动点」之后连着说话的人是她自己）。
          // 这里的 shouldFollowUp 只判概率和节奏；真正的再跑一轮由 onProactiveFollowUp
          //（orchestrator 注入）叫 wake(chatKey, { proactive: true })。
          // SCENE-COOLDOWN / WAIT-NAG 预筛（"全修了"③④，2026-10-04 午后）：出手前先看
          // 两眼——场景刚被叫停（冷却内）不出手；她自己最近已在"等待挽留"复读 → 不再
          // 花 token 自发。实锤：proactive 窗口 9 分钟喂出 32 条等待复读——出口闸拦得住
          // 发送，拦不住白烧的生成。
          try {
            const __selfRecent = (this.store?.recent?.(chatKey, { limit: 12 }) || []).filter((m) => m && m.self);
            const __waitRecent = __selfRecent.filter((m) => (ts - (Number(m.ts) || 0)) < 10 * 60 * 1000 && waitNagHit(String(m.text || '')));
            if (sceneCooldownActive(chatKey, ts, getConfig())) {
              console.log(`[sender] SCENE-COOLDOWN ${chatKey}：刚被叫停，跳过这轮自发`);
            } else if (__waitRecent.length >= 1) {
              console.log(`[sender] WAIT-NAG-PRE ${chatKey}：窗口内已有 ${__waitRecent.length} 条等待挽留复读，跳过这轮自发`);
            } else if (shouldFollowUp(chatKey, getConfig(), ts) && typeof this.onProactiveFollowUp === 'function') {
              this.onProactiveFollowUp(chatKey).catch(() => { /* 自发失败就算了 */ });
            }
          } catch { /* 自发钩子失败不影响发送 */ }
          this.onSent?.({ chatKey, text, messageId: data?.message_id ?? null });
          return { text, messageId: data?.message_id ?? null, at: formatClockTime(ts) };
          } catch (error) {
            const msg = String(error?.message ?? error);
            const rateLimited = /频率超限|rate.?limit|too (fast|frequent)|发送过(快|频)/i.test(msg);
            if (rateLimited && !retried) {
              retried = true;
              console.log(`[sender] 被 QQ 限流，等 ${Math.round(rateRetryMs / 1000)}s 重试一次：${String(text).slice(0, 20)}`);
              await sleep(rateRetryMs);
              continue;
            }
            throw error;
          }
        }
      }));
    }

    const settled = await Promise.allSettled(promises);
    const sent = [];
    const failed = [];
    const skipped = [];
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i];
      if (r.status === 'fulfilled') {
        // STALE-GUARD：作废的条目根本没发出去，不能混进 sent ——
        // 上层要拿 sent 判断"这轮到底说没说"，混进去会让它以为发过了。
        if (r.value?.skipped) skipped.push({ index: i, text: parts[i] });
        else sent.push(r.value);
      }
      // 带上 index 和原文：调用方需要知道"哪一条"失败了（才能重发或告知模型）。
      // 原先 failed 里只有 error，没有任何定位信息。
      else failed.push({ index: i, text: parts[i], error: String(r.reason?.message ?? r.reason) });
    }
    if (stale.hit) {
      console.log(`[sender] STALE-GUARD ${chatKey}：本批作废 ${skipped.length} 条（已发 ${sent.length} 条）—— 按他刚说的重排一轮`);
      this.#notifyStale(chatKey, skipped.map((s) => s.text));
    }
    // ── SENDFAIL-FEEDBACK（2026-09-29，Nono："说了这句群里没有"）─────────────
    // OneBot 拒绝（retcode=100 rejected result=120，今天大肥鱼群三台共 39 次）原先只留
    // 一行日志就丢——她不知道自己上一条哑了，下一轮继续按原节奏说话 → 自说自话。
    // 这里把失败写进纠正档案，下一轮提示词告诉她「那条没发出去」，别接着演。
    try {
      for (const f of failed) {
        writeCorrection(chatKey, {
          kind: 'sendfail',
          quote: String(f.text || '').slice(0, 40),
          why: String(f.error || '').includes('rejected') ? 'QQ 拒收' : '发送失败'
        }, { ttlMs: 15 * 60 * 1000 });
      }
      if (failed.length) {
        console.log(`[sender] SENDFAIL-FEEDBACK ${chatKey}：${failed.length} 条失败已记入纠正（下一轮她会知道）`);
      }
    } catch { /* 纠正写入失败不影响发送主流程 */ }
    // ── CROSS-TURN（2026-09-25 接线修复）─────────────────────────────────
    // arch.js 的 saveCrossTurn 此前导出了但无人调用（跨轮工作记忆整层死代码）。
    // 挂在发送结算处：这轮实际发出的话 + 是否有没发完的，写进 cross-turn 档案，
    // 下一轮 buildArchitectureInject 会注入【跨轮】"刚聊到哪了"。失败静默。
    try {
      if (sent.length) {
        const { saveCrossTurn } = await import('./conversation-memory/arch.js?v=' + Math.floor(Date.now() / 60000));
        saveCrossTurn(getConfig(), chatKey, {
          outcome: failed.length ? '部分发送' : '已发送',
          sent: sent.map((s) => ({ type: 'text', text: s.text })),
          unfinished: failed.length > 0 || stale.hit
        });
      }
    } catch { /* 跨轮存档失败不影响发送 */ }
    // 部分成功也要让调用方知道：原先只在"全败"时抛错，部分成功会静默丢消息
    if (failed.length > 0) {
      const detail = failed.map((f) => `第${f.index + 1}条「${String(f.text).slice(0, 20)}」：${f.error}`).join('；');
      if (sent.length === 0) throw new Error(detail);
      console.warn(`[sender] 部分发送失败（${failed.length}/${parts.length}）：${detail}`);
    }
    // 全灭：这一批一个字都没发出去 → 把 GROUP-HUSH 占的名额还回去（HUSH-REFUND）。
    if (!sent.length && __hushClaim && __hushGateRef) {
      try { __hushGateRef(chatKey, __hushClaim); } catch { /* 归还失败不影响发送 */ }
    }
    return { sent, failed, skipped, stale: stale.hit };
  }

  /** 发送一个收藏表情（独立气泡）。 */
  /**
   * 发送一个收藏表情（独立气泡）。
   * source 可选：传入 base64://… 或本地路径/URL 时用它直传（发送前已在别处
   * 下载并校验过字节，OneBot 无需再自行外网下载）；不传则退回 sticker.url
   * （直接 URL 让 OneBot 下载的方式对 QQ 内部图源不可靠，生产走 tool 时会传 source）。
   */
  /**
   * 发送合并转发打包消息。
   * @param {Array<{name?:string,uin?:string,content:string}>} nodes
   */
  sendForward(chatKey, nodes, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const list = Array.isArray(nodes) ? nodes : [];
    if (!list.length) throw new Error('合并转发节点为空');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      await this.#acquireSlot(chatKey);
      await sleep(randInt(800, 1800));
      // 自有平台没有"合并转发"卡片：摊平成一条文本，别整段吞掉。
      if (this.webSend && (String(chatKey).startsWith('private:web_') || String(chatKey).startsWith('group:web_'))) {
        const flat = list
          .map((n) => `${n.name ? `${n.name}：` : ''}${String(n.content || '').trim()}`)
          .filter(Boolean)
          .join('\n');
        const text = `[合并转发 共${list.length}条]\n${flat}`.slice(0, 4000);
        const data = await this.webSend({ chatKey, text, options });
        const ts = Date.now();
        this.store.appendSelf(chatKey, { text, ts, mid: data?.message_id ?? null });
        this.onSent?.({ chatKey, text, messageId: data?.message_id ?? null });
        return { messageId: data?.message_id ?? null, count: list.length };
      }
      const data = await this.onebot.sendForward(kind, id, list, options);
      const preview = list.map((n) => String(n.content || '').slice(0, 40)).join(' | ');
      const text = `[合并转发 共${list.length}条] ${preview}`.slice(0, 200);
      this.store.appendSelf(chatKey, { text, ts: Date.now(), mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text, messageId: data?.message_id ?? null });
      return { messageId: data?.message_id ?? null, count: list.length };
    });
  }

  sendSticker(chatKey, sticker, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      await this.#acquireSlot(chatKey);
      await sleep(randInt(600, 1500)); // 发表情前真人式的短暂停顿
      if (this.webSend && (String(chatKey).startsWith('private:web_') || String(chatKey).startsWith('group:web_'))) {
        const data = await this.webSend({ chatKey, text: '', options: { ...options, attachment: { kind: 'image', url: sticker.url } } });
        const ts = Date.now();
        this.store.appendSelf(chatKey, { text: `[表情包:${sticker.desc || sticker.localNote || sticker.id}]`, ts, mid: data?.message_id ?? null });
        this.onSent?.({ chatKey, text: '[表情包]', messageId: data?.message_id ?? null, sticker: sticker.id });
        return { message_id: data?.message_id ?? null };
      }
      const data = await this.onebot.sendSticker(kind, id, sticker.url, {
        replyToMessageId: options.replyToMessageId ?? null,
        atUserId: options.atUserId ?? null
      });
      const ts = Date.now();
      this.store.appendSelf(chatKey, { text: `[表情包:${sticker.desc || sticker.localNote || sticker.id}]`, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: `[表情包]`, messageId: data?.message_id ?? null, sticker: sticker.id });
      return { message_id: data?.message_id ?? null };
    });
  }

  /**
   * 发一张网图（URL）。走的是和发表情同一条 OneBot image 段通道，
   * 区别只是图片来源不是表情库，而是联网搜到的图。
   */
  sendImage(chatKey, imageUrl, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      await this.#acquireSlot(chatKey);
      await sleep(randInt(600, 1500)); // 发图前真人式的短暂停顿
      const label = String(options.label || imageUrl).slice(0, 80);
      // 自有平台：直接作为图片附件投递，让气泡里显示真图而不是一段 URL。
      if (this.webSend && (String(chatKey).startsWith('private:web_') || String(chatKey).startsWith('group:web_'))) {
        const data = await this.webSend({ chatKey, text: '', options: { ...options, attachment: { kind: 'image', url: imageUrl } } });
        const ts = Date.now();
        this.store.appendSelf(chatKey, { text: `[图片:${label}]`, ts, mid: data?.message_id ?? null, media: [{ kind: 'image', url: imageUrl }] });
        this.onSent?.({ chatKey, text: '[图片]', messageId: data?.message_id ?? null });
        return { message_id: data?.message_id ?? null };
      }
      const data = await this.onebot.sendSticker(kind, id, imageUrl, {
        replyToMessageId: options.replyToMessageId ?? null,
        atUserId: options.atUserId ?? null
      });
      const ts = Date.now();
      this.store.appendSelf(chatKey, { text: `[图片:${label}]`, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: '[图片]', messageId: data?.message_id ?? null });
      return { message_id: data?.message_id ?? null };
    });
  }

  /** 拍一拍。发送成功后留档（self 记录），否则下一次运行不知道自己拍过。 */
  poke(chatKey, targetUserId) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      await sleep(randInt(300, 900));
      const data = await this.onebot.sendPoke(kind, id, targetUserId);
      const ts = Date.now();
      // 留档写成「你 拍了拍 名字」：与「X 拍了拍你」（别人戳你）句式区分开，
      // 否则模型分不清是谁戳了谁（2026-09-11 修复）。名字优先取聊天记录里的真实昵称，
      // 取不到才退回 QQ 号/「对方」。
      let targetName = '对方';
      if (targetUserId != null) {
        targetName = String(targetUserId);
        try {
          const prior = (this.store.recent(chatKey, { limit: 500 }) || [])
            .find((m) => !m.self && String(m.senderId) === String(targetUserId)
              && String(m.senderName || '') && String(m.senderName) !== '（拍一拍事件）');
          if (prior) targetName = String(prior.senderName);
        } catch { /* 取不到名字就退回 QQ 号 */ }
      }
      this.store.appendSelf(chatKey, { text: `[拍一拍] 你 拍了拍 ${targetName}`, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: `[拍一拍] ${targetName}`, messageId: null });
      return data;
    });
  }

  // ═══ 0.3→0.4 合并（2026-09-20）：0.4 的内容指纹去重三件 + recentSent（sendMedia 依赖）═══
  /**
   * 发送去重：同一会话短时间内完全相同的文本只发一次。
   *
   * 背景（重复消息的根因之一）：模型在一次会话里可能重复调用 send_message
   * 传入相同内容（尤其是内联工具调用解析 + 原生 tool_calls 并存时），
   * 或 OneBot 超时看似失败但实际已发出、上层重试再发一遍。
   * 这里在真正发出前做一道内容指纹去重：窗口期内 identical 文本直接跳过。
   */
  #dedupeWindow() {
    const raw = getConfig().send?.dedupeWindowMs;
    // 0 是明确的关闭值，不能用 `|| 8000` 把它误当默认值。
    if (raw === null || raw === undefined || raw === '') return 8000;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, n) : 8000;
  }

  /**
   * 只读判断：窗口期内是否已发出过相同内容。
   * ⚠️ 绝不在发送前记账 —— 发送失败（OneBot 报错/限频）的消息必须允许重试，
   * 提前记账会把合法重试误判为重复、导致消息静默丢失。
   */
  #isDuplicate(chatKey, text) {
    const win = this.#dedupeWindow();
    if (!win) return false;
    const last = this.recentSent.get(`${chatKey}::${String(text)}`);
    return Boolean(last && Date.now() - last < win);
  }

  /** 发送成功后记账（去重指纹）。 */
  #markSent(chatKey, text) {
    const win = this.#dedupeWindow();
    if (!win) return;
    const now = Date.now();
    this.recentSent.set(`${chatKey}::${String(text)}`, now);
    // 顺手清理过期条目，避免 Map 无限增长
    if (this.recentSent.size > 500) {
      for (const [k, t] of this.recentSent) {
        if (now - t > win) this.recentSent.delete(k);
      }
    }
  }

  // ═══ 0.3→0.4 合并（2026-09-20）：0.4 新增的媒体段发送（多图/视频成段出站）═══
  /**
   * 发送一批媒体段（视频 / 一次多图）—— 走完整发送管道：串行 → 限频 → 去重 → 留档。
   *
   * 为什么需要它：`sendImage` 一次只能发一张（一图一气泡），而"抖音图文帖一次 9 张"
   * 或"转发一段视频"没法用单图 API 表达。media-download 这类插件下载完拿到的是
   * 本地路径数组，必须能一次性成段发出去。
   *
   * ⚠️ 插件**不得**绕过本方法直接调 `onebot.sendSegments` —— 那样会跳过限频与留档，
   * 表现为"媒体把文字配额吃光后突然发不出话"和"下一次运行忘了自己发过，重复发"。
   * 所以 provider 拿到的依赖里应该带 `sender`，用 ctx 传进来的这个对象发送。
   *
   * @param {Array} segments OneBot 段数组，如 [{type:'video',data:{file:'/x.mp4'}}]
   * @param {object} options { label, dedupeKey, replyToMessageId, atUserId }
   */
  sendMedia(chatKey, segments, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' && kind !== 'private') return Promise.reject(new Error(`非法会话 key：${chatKey}`));
    const segs = (Array.isArray(segments) ? segments : []).filter((s) => s && s.type);
    if (!segs.length) return Promise.reject(new Error('媒体段为空'));
    const label = String(options.label || '[媒体]');
    // 去重键优先用本地文件路径（同一份文件重复发说明是重试/重复触发）
    const dedupeKey = String(options.dedupeKey
      || segs.map((s) => s?.data?.file).filter(Boolean).join('|')
      || label);
    const chain = this.#chain(chatKey);
    return chain(async () => {
      if (this.#isDuplicate(chatKey, `__media__${dedupeKey}`)) {
        throw new Error('这份媒体刚刚发过，已跳过（避免重复刷屏）');
      }
      this.#acquireSlot(chatKey);
      await sleep(randInt(800, 1800));   // 视频/多图体积大，停顿比文字长一点
      const data = await this.onebot.sendSegments(kind, id, segs);
      this.#markSent(chatKey, `__media__${dedupeKey}`);   // 成功后才记账
      const ts = Date.now();
      this.store.appendSelf(chatKey, { text: label, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: label, messageId: data?.message_id ?? null, kind: 'media' });
      return { message_id: data?.message_id ?? null };
    });
  }

  /** 拍一拍。发送成功后留档（self 记录），否则下一次运行不知道自己拍过。 */  poke(chatKey, targetUserId) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      // 拍一拍同样占发送配额 —— 曾经不调 #checkRate，模型连发 poke
      // 可以绕过 maxPerMinute/maxPerHour 刷屏
      this.#acquireSlot(chatKey);
      await sleep(randInt(300, 900));
      const data = await this.onebot.sendPoke(kind, id, targetUserId);
      const ts = Date.now();
      const target = kind === 'group' && targetUserId != null ? ` ${targetUserId}` : '对方';
      this.store.appendSelf(chatKey, { text: `[拍一拍] 你拍了拍${target}`, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: `[拍一拍]${target}`, messageId: null });
      return data;
    });
  }

}
