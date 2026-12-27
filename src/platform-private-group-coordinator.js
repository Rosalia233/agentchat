// Orchestrates speaking order, relevance gating, pacing, multi-bubble replies,
// and bounded bot-to-bot follow-ups inside single-owner private multi-bot groups.

import { splitPrivateGroupBubbles } from './platform-reply-shape.js';

export const SILENT_REPLY_RE = /^[\[【\(（]?\s*(?:沉默|不回复|跳过|pass|silent)\s*[\]】\)）]?[。.!！~～]*$/i;

/**
 * Format a compact quote context prefix from a message quote object without altering mention detection.
 */
export function formatQuotePrefix(quote) {
  if (!quote || typeof quote !== 'object') return '';
  const qText = String(quote.text || '').trim();
  if (!qText) return '';
  const qSender = String(quote.senderName || '某条消息').trim().slice(0, 40) || '某条消息';
  return `（引用 ${qSender}：「${qText.slice(0, 120)}」）`;
}

/**
 * Return a short neutral placeholder tag when a message carries non-text attachments.
 */
export function describeNonTextAttachments(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return '';
  if (list.some((a) => a && (a.kind === 'sticker' || /\/(?:builtin-stickers|stickers)\//i.test(String(a.url || ''))))) return '[表情包]';
  if (list.some((a) => a && (!a.kind || a.kind === 'image'))) return '[图片]';
  if (list.some((a) => a && (a.kind === 'audio' || a.kind === 'voice'))) return '[语音]';
  return '[附件]';
}

const INTIMATE_SCENE_RE = /(?:欧派|奶子|乳交|口交|足交|腿交|抽插|顶进|插进|捅进|撞进|撞击|猛撞|狠撞|肥臀|最?想(?:被|挨)(?:插|操|干|顶|捅)|(?<!电|插|接)(?:被|挨)(?:插|操|干|顶|捅)(?![座头上电线])|操你|操我|(?<!不许|不准|不要|不能|不让|别再|先别|别|禁止|停止|结束|满脑子|满脑子都是|就知道|光想着|净想着|老想着|整天想|整天就知道|脑子里全是|满脑子想)(?:色色|涩涩|做爱|啪啪)|扣爽|抠爽|抠弄|扣弄|指交|弄爽|抠(?:下面|小穴|穴|阴蒂)|扣(?:下面|小穴|穴|阴蒂)|多[pP]|乱交|肉棒|小穴|骚穴|骚逼|嫩穴|操进|高潮|射精|射进|内射|龟头|阴蒂|白虎|舔|含着(?!糖)|含住(?!糖)|骑上来|坐上来|跨坐|夹紧|打屁股|踩蹭|用脚(?!踢椅子|蹬)|揉(?:胸|屁股|臀|大腿)|摸(?:胸|屁股|下面|那里)|脱(?:掉|下|光)?(?:衣服|裙子|裤子|内衣|内裤|丝袜)(?!去?洗澡)|掀(?:开|起)(?:裙子|衣摆|衣服)|后庭|自慰|伺候|裤裆|硬邦邦(?!的?(?:面包|馒头|石头|床))|勃起|(?<![太好])硬了(?!点)|唧唧|鸡鸡|鸡巴|(?<![a-zA-Z0-9])(?:j8|jb|JB)(?![a-zA-Z0-9]|接口|端口|服务|报错|函数)|大腿根)/;
const SEQUENTIAL_CUE_RE = /(?:先.{0,14}(?:再|然后|接着|后面)|按顺序|依次|轮流|一个一个|先来|下一个|接着来)/;
const GROUP_ALL_RE = /(?:你们(?![俩两])|大家|全都|全部|全员|所有人|(?<![贴抱挤揉粘混缠压挨凑在人])一起|一块儿?|都来|各位|三姐妹|姐妹们|每个人|[三四五六七八九十3-9]个?(?:人|姐妹|宝贝|丫头|妹妹|脑袋|小嘴|脸上)|左右两边|两边(?:的)?(?:脑袋|头|人)|(?:搂着|抱着|按着|摁着|揉着|摸着)两边(?=$|[，,。！？!?\s）)])|同时(?:亲|吻|舔|吃|含|吮|夹|蹭|伺候|来|上)|轮流|多[pP]|乱交)/;
const PAIR_SCOPED_RE = /(?:你们[俩两]|[两俩]个(?:宝贝|姐妹|人)|她们[俩两])/;
const THIRD_PERSON_ABOUT_RE = /(?:被.{1,10}(?:占有|按住|压住|抱住|缠住|欺负|抢走|摆布|锁住|摁住|咬住|吃掉)|(?:她|他)(?:可是|刚|刚才|还|居然|竟然|一直|老是|说|叫|不让|不准|要|把|都))/;
const COLLECTIVE_PROVOKE_RE = /(?:她们|你们[俩两]|姐姐们|妹妹们|别人|其他人|谁也别想|只能看着|别管她们|别理她们|抢食|乱叫的|独吞)/;
const DEFERRED_FUTURE_RE = /(?:别急|先别急|等会|等会儿|待会|待会儿|一会|一会儿|等下|稍后|马上就|操完|干完|弄完|吃完|射完|做完|完你了?就|我就去|等.{0,6}再去|(?:才|再|就|会|马上|快)轮到|下一个|换下一个|下次|晚点|回头|保证.{0,6}(?:操|干|弄|插|满足)|我要(?:一个一个|逐个|挨个)|排队)/;
const PARALLEL_CLAUSE_SPLIT_RE = /(?=(?:(?<![另两双])一边|(?<![旁这那身里外上下前后左右另一双两])边|同时|左手|右手|另一只手|顺便|然后|接着|再(?:用|把|去|狠狠|猛|对)))/;
const ROLE_ALIAS_RE = /家里的?(大姐|二姐|三姐|三妹|小妹|大哥|二哥|三弟|小弟)/g;
const PENETRATION_ACTION_RE = /(?:塞入|塞进|塞.{0,4}(?:屁眼|后庭|肛门)|插入|插进|插满|捅开|进到.{0,4}(?:里面|深处|子宫|屁眼|后庭)|抽插|抽动|顶进|顶去|撞去|顶撞|撞击|猛撞|狠撞|一下下.{0,4}(?:撞|顶|插)|顶到.{0,4}(?:里面|深处|子宫|屁眼|后庭)|猛插|猛顶|猛操|爆插|爆操|冲刺.{0,6}(?:顶|插|操|撞)|用力.{0,4}(?:顶|撞|插|操)|操你|操我|干死|后入|骑上来|坐上来|坐下去|跨坐|内射|射进去|灌满.{0,4}(?:屁眼|后庭)|加速抽插|进进出出|强奸)/;
const PENETRATION_EXIT_RE = /(?:(?<![别莫不]|不要|不许|不准)(?:抽出|拔出|拔出来|抽出来|抽离)|离开(?:小穴|下面|身体)|换(?:一个人|下一个|人))/;
const INTIMATE_EXIT_SCENE_RE = /(?:好了不闹了|不闹了|行了行了|停一下|先停|停下|算了不|换个话题|说正事|聊点别的|睡觉了|晚安|满脑子(?:都是)?(?:色色|涩涩|黄色|开车)|(?:整天|老是|每天|光|净)(?:就)?(?:知道|想着)(?:色色|涩涩|开车)|不行不行|(?:^|[，,。！!~\s])(?:真)?不行了(?:[，,。！!~\s]|$)|体力透支|累垮了?|累死(?:我|人)?了?|累坏了|今晚的量全出来|喘气休息|该休息了|休息了|(?:好好)?休息(?:休息|一下|会儿?)|歇一歇|先歇会|歇会儿|彻底空了|真的空了|已经空了|彻底榨干|被榨干|榨干了|今天就这样|今天就到这|到这吧|到此为止|一滴都没有|不来了|射完了|没精液了|刚射完|刚做完(?=[，,。！!~\s]|$)|刚弄完|刚结束|脱衣服去?洗澡|下次吧|明天再|改天再|缓一缓|缓一会儿|缓口气|不许(?:色色|涩涩|开车|做爱|爱爱|闹|乱来)|不准(?:色色|涩涩|开车|做爱|爱爱|闹|乱来)|不要(?:色色|涩涩|开车|做爱|爱爱|闹|乱来)|别(?:再)?(?:色色|涩涩|闹了|闹|开车|做爱|爱爱)|先别(?:色色|涩涩|做|弄|闹)|禁止(?:色色|涩涩|开车)|停止(?:色色|涩涩)|结束(?:色色|涩涩)|出门了|出去办|在外面|回不去|暂时回不去|一时半会回不去|不在家|不在身边|和爸妈|晚上才行|只能自己解决|自己解决|先冷静|在家等我)/;

const INTIMATE_WINDOW_MS = 15 * 60 * 1000;
const SITUATION_BOT_ACT_WINDOW_MS = 5 * 60 * 1000;
const CASUAL_FOLLOWUP_WINDOW_MS = 90 * 1000;
const CASUAL_FOLLOWUP_STOPWORDS = new Set([
  '哥哥', '你们', '我们', '她们', '他们', '大家', '什么', '怎么', '怎样',
  '这个', '那个', '这里', '那里', '可以', '不是', '就是', '一下', '一个',
  '真的', '好像', '感觉', '时候', '现在', '今天', '刚才', '刚刚',
]);
const IMAGE_FOLLOWUP_RE = /(?:看到|看见|看清|能看|看得见|图片|发的图|这图|这张|图里|图上|画面|照片|截图|曲绘|封面|上面发|刚发|啥图|什么图|表情包|像不像|像吗|不像|大胸|身高|胸围|比例|画风|工作流|这其实|那是)/;
const IMAGE_FOLLOWUP_WINDOW_MS = 5 * 60 * 1000;

const SITUATION_ACT_RULES = [
  { act: 'penetration', re: /(?:抽插|顶进|插进|操你|操我|干死|后入|骑上来|坐上来|坐下去|跨坐|顶到.{0,4}(?:里面|深处|屁眼|后庭)|猛插|猛顶|爆操|塞入|塞进|塞.{0,4}(?:屁眼|后庭|肛门)|插入|插满|捅开|撞击|进出|太深了|内壁|玩死|强奸)/ },
  { act: 'oral', re: /(?:口交|口一?下|帮我口|用嘴(?:帮|给|吃|含|舔)?|深喉|吞吐|深含|喉咙|吞进|含住.{0,6}(?:肉棒|顶端|柱身)|(?:肉棒|顶端|柱身)[^，。！？\n]{0,8}(?:含|舔|吸|吞)|(?<!小穴|骚穴|骚逼|阴道|子宫)含(?:着|住|进)(?![^，。！？\n]{0,4}(?:唇|嘴角|耳)))/ },
  { act: 'paizuri', re: /(?:乳交|奶子?夹|大奶夹|夹住.{0,6}(?:肉棒|硬物|那根)|用(?:奶子?|胸)(?:夹|蹭).{0,6}(?:肉棒|下面))/ },
  { act: 'foot', re: /(?:足交|用脚|脚交|脚踩|脚底|脚心|脚趾|踩蹭|拿脚)/ },
  { act: 'kiss', re: /(?:舌吻|深吻|亲吻|接吻|亲亲|吸溜.{0,4}舌|吻住|亲嘴|咬.{0,4}耳垂)/ },
  { act: 'breast', re: /(?:揉.{0,4}(?:胸|奶|乳|欧派)|摸.{0,4}(?:胸|奶|乳|欧派)|巨乳|乳头|吃(?:奶|欧派))/ },
  { act: 'butt', re: /(?:揉.{0,4}(?:屁股|臀)|摸.{0,4}(?:屁股|臀)|拍.{0,4}(?:屁股|臀)|打屁股|肥臀|翘臀)/ },
];

function matchSituationAct(text = '') {
  const clean = String(text || '')
    .replace(/(?:刚|已经)?(?:爆?操|抽?插|干|弄|吃|射|做)完(?:她|他|你|了)?/g, '')
    .trim();
  if (!clean) return '';
  return SITUATION_ACT_RULES.find((r) => r.re.test(clean))?.act || '';
}

/**
 * Return true when a local group has only 1 human member and >=2 bots all owned by that member.
 * Public or multi-human groups always return false.
 */
export function isOwnerPrivateGroup(group, apiBots) {
  if (!group || !apiBots?.bots) return false;
  const members = Array.isArray(group.members) ? [...new Set(group.members.map(String).filter(Boolean))] : [];
  if (members.length !== 1) return false;
  const ownerId = members[0];
  if (group.ownerId && String(group.ownerId) !== ownerId) return false;
  const agentIds = Array.isArray(group.agentIds) ? [...new Set(group.agentIds.map(String).filter(Boolean))] : [];
  if (agentIds.length < 2) return false;
  return agentIds.every((id) => {
    const bot = apiBots.bots.get(id);
    return bot && String(bot.ownerId || '') === ownerId;
  });
}

/**
 * Return true when a cloud relay group event comes from a 1-owner multi-bot private group.
 */
export function isOwnerPrivateCloudGroup(msg, ownerId, apiBots) {
  if (!msg || !ownerId || !apiBots?.bots) return false;
  const roster = Array.isArray(msg.groupRoster) ? msg.groupRoster : [];
  if (roster.length !== 1) return false;
  if (msg.senderIsOwner !== true && msg.fromAgent !== true) return false;
  const bots = Array.isArray(msg.groupBots) ? msg.groupBots : [];
  if (bots.length < 2) return false;
  return bots.every((entry) => {
    const bot = apiBots.bots.get(String(entry?.id || ''));
    return bot && String(bot.ownerId || '') === String(ownerId);
  });
}

/**
 * Extract unique short aliases (>=2 chars) a bot responds to in group chat.
 */
export function extractBotAliases(bot, extraPromptText = '') {
  const aliases = new Set();
  const push = (val) => {
    const s = String(val || '').replace(/\s*[·•]\s*本机$/, '').trim();
    if (s.length >= 2) aliases.add(s);
  };
  push(bot?.name);
  if (Array.isArray(bot?.groupAliases)) {
    for (const a of bot.groupAliases) push(a);
  }
  const source = [bot?.systemPrompt, extraPromptText].filter(Boolean).join('\n');
  if (source) {
    ROLE_ALIAS_RE.lastIndex = 0;
    let m;
    while ((m = ROLE_ALIAS_RE.exec(source)) !== null) {
      push(m[1]);
    }
    ROLE_ALIAS_RE.lastIndex = 0;
  }
  return [...aliases];
}

/**
 * Inspect current text and recent 15-minute timeline for intimate or explicit-sequence context.
 */
export function detectContextSignals(text = '', recentEntries = [], nowMs = Date.now()) {
  const cleanText = String(text || '');
  const hasSequentialCue = SEQUENTIAL_CUE_RE.test(cleanText);
  const addressesAll = GROUP_ALL_RE.test(cleanText) && !PAIR_SCOPED_RE.test(cleanText);
  if (INTIMATE_SCENE_RE.test(cleanText)) {
    return { isIntimateScene: true, hasSequentialCue, addressesAll };
  }
  if (INTIMATE_EXIT_SCENE_RE.test(cleanText)) {
    return { isIntimateScene: false, hasSequentialCue, addressesAll };
  }
  const tail = Array.isArray(recentEntries) ? recentEntries.slice(-6) : [];
  let recentIntimate = false;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const entry = tail[i];
    if (!entry) continue;
    const at = Number(entry.at || entry.ts || 0);
    if (at > 0 && (nowMs - at) > INTIMATE_WINDOW_MS) break;
    const eText = String(entry.text || '');
    if (entry.role === 'human' && INTIMATE_EXIT_SCENE_RE.test(eText) && !INTIMATE_SCENE_RE.test(eText)) {
      break;
    }
    if (entry.mode === 'intimate' || INTIMATE_SCENE_RE.test(eText)) {
      recentIntimate = true;
      break;
    }
  }
  return { isIntimateScene: recentIntimate, hasSequentialCue, addressesAll };
}

/**
 * Resolve a quoted message's sender to a known candidate bot ID (handles senderAgentId, agentId, senderId, and senderName).
 */
export function resolveQuotedBotId(quote, candidates = [], aliasMap = new Map()) {
  if (!quote || typeof quote !== 'object') return '';
  const candList = Array.isArray(candidates) ? candidates : [];
  const candIds = new Set(candList.map((c) => String(c?.id || '')).filter(Boolean));
  for (const rawId of [quote.senderAgentId, quote.agentId, quote.senderId]) {
    const id = String(rawId || '').trim();
    if (id && candIds.has(id)) return id;
  }
  const qName = String(quote.senderName || '').replace(/\s*[·•]\s*本机$/, '').trim();
  if (!qName) return '';
  const matches = candList.filter((cand) => {
    const id = String(cand?.id || '');
    if (!id) return false;
    const name = String(cand?.name || '').replace(/\s*[·•]\s*本机$/, '').trim();
    if (name && name === qName) return true;
    const aliases = aliasMap.get(id);
    return Array.isArray(aliases) && aliases.some((a) => String(a || '').trim() === qName);
  });
  return matches.length === 1 ? String(matches[0].id) : '';
}

/**
 * Find explicitly mentioned or quoted candidate bot IDs ordered by earliest appearance in text.
 */
export function findOrderedMentions({ text = '', mentions = [], quote = null, candidates = [], aliasMap = new Map() } = {}) {
  const raw = String(text || '');
  const mentionIds = new Set(Array.isArray(mentions) ? mentions.map(String) : []);
  const quotedAgentId = resolveQuotedBotId(quote, candidates, aliasMap);
  const hits = [];

  for (const cand of candidates) {
    const id = String(cand?.id || '');
    if (!id) continue;
    const name = String(cand?.name || '').replace(/\s*[·•]\s*本机$/, '').trim();
    const aliases = aliasMap.get(id) || (name.length >= 2 ? [name] : []);

    let earliest = Infinity;
    if (quotedAgentId && quotedAgentId === id) {
      earliest = -2;
    }
    if (mentionIds.has(id)) {
      let idx = -1;
      if (name.length >= 2) {
        const atIdx = raw.indexOf(`@${name}`);
        idx = atIdx >= 0 ? atIdx : raw.indexOf(name);
      }
      earliest = Math.min(earliest, idx >= 0 ? idx : -1);
    }
    for (const alias of aliases) {
      if (!alias || alias.length < 2) continue;
      const idx = raw.indexOf(alias);
      if (idx >= 0 && idx < earliest) earliest = idx;
    }
    if (Number.isFinite(earliest)) {
      hits.push({ id, pos: earliest });
    }
  }

  hits.sort((a, b) => a.pos - b.pos);
  const orderedMentionedIds = hits.map((h) => h.id);
  return { orderedMentionedIds, mentionedSet: new Set(orderedMentionedIds) };
}

function shuffle(items, rng = Math.random) {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function findLastHumanTurnBotIds(recentEntries = [], candidateSet = new Set(), nowMs = Date.now()) {
  if (!Array.isArray(recentEntries) || !recentEntries.length) return [];
  let lastHumanIdx = -1;
  for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
    if (recentEntries[i]?.role === 'human') {
      lastHumanIdx = i;
      break;
    }
  }
  const slice = lastHumanIdx >= 0 ? recentEntries.slice(lastHumanIdx + 1) : recentEntries;
  const out = [];
  for (const entry of slice) {
    if (!entry || entry.role !== 'bot' || !entry.agentId) continue;
    const at = Number(entry.at || entry.ts || 0);
    if (at > 0 && (nowMs - at) > INTIMATE_WINDOW_MS) continue;
    const aid = String(entry.agentId);
    if (candidateSet.has(aid) && !out.includes(aid)) out.push(aid);
  }
  return out;
}

/**
 * Identify the sole bot from the previous human turn when the new message clearly follows up on what she just said.
 */
function findCasualFollowUpBotId(text = '', recentEntries = [], candidateSet = new Set(), nowMs = Date.now()) {
  if (!Array.isArray(recentEntries) || !recentEntries.length) return '';
  let lastHumanIdx = -1;
  for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
    if (recentEntries[i]?.role === 'human') {
      lastHumanIdx = i;
      break;
    }
  }
  const slice = lastHumanIdx >= 0 ? recentEntries.slice(lastHumanIdx + 1) : recentEntries;
  const botEntries = slice.filter((e) => e && e.role === 'bot' && e.agentId && candidateSet.has(String(e.agentId)));
  if (!botEntries.length) return '';
  const uniqueIds = [...new Set(botEntries.map((e) => String(e.agentId)))];
  if (uniqueIds.length !== 1) return '';
  const onlyBotId = uniqueIds[0];
  const lastBotEntry = botEntries[botEntries.length - 1];
  const botAt = Number(lastBotEntry.at || lastBotEntry.ts || 0);
  if (botAt > 0 && nowMs > 0 && (nowMs - botAt) > CASUAL_FOLLOWUP_WINDOW_MS) return '';
  const botText = String(lastBotEntry.text || '').trim();
  const userText = String(text || '').trim();
  if (!botText || !userText) return '';
  if (botAt > 0 && nowMs > 0 && (nowMs - botAt) <= 60 * 1000) {
    const opensFreshTopic = /^(?:对了|话说|顺便(?:问)?|突然想到|换个话题|说到这个)/.test(userText);
    const prevHuman = lastHumanIdx >= 0 ? recentEntries[lastHumanIdx] : null;
    const prevWasQuoted = Boolean(prevHuman && (prevHuman.quotePrefix || prevHuman.quote));
    const hasParenAction = /[（(][^）)]{2,}[）)]/.test(userText);
    if (!opensFreshTopic && (hasParenAction || prevWasQuoted)) {
      return onlyBotId;
    }
  }
  if (userText.length <= 32 && /[？?]$|^(?:什么|啥|怎么|为啥|为什么|真有用|真的吗|真有那么|那怎么|那你|你刚|啊[，,]|嗯[？?])/.test(userText)) {
    return onlyBotId;
  }
  const botNorm = botText.normalize('NFKC').toLowerCase();
  const userTerms = userText.normalize('NFKC').toLowerCase().match(/[\u4e00-\u9fff]{2,}|[a-z0-9_]{2,}/g) || [];
  for (const term of userTerms) {
    if (CASUAL_FOLLOWUP_STOPWORDS.has(term)) continue;
    if (botNorm.includes(term)) return onlyBotId;
    if (/^[\u4e00-\u9fff]+$/.test(term) && term.length >= 3) {
      for (let i = 0; i <= term.length - 2; i += 1) {
        const bg = term.slice(i, i + 2);
        if (!CASUAL_FOLLOWUP_STOPWORDS.has(bg) && botNorm.includes(bg)) return onlyBotId;
      }
    }
  }
  return '';
}

function countConsecutiveSoloTurns(recentEntries = [], botId = '', nowMs = Date.now()) {
  const targetId = String(botId || '');
  if (!targetId || !Array.isArray(recentEntries) || !recentEntries.length) return 0;
  let soloCount = 0;
  let cursor = recentEntries.length;
  for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
    if (recentEntries[i]?.role !== 'human') continue;
    const hAt = Number(recentEntries[i].at || recentEntries[i].ts || 0);
    if (hAt > 0 && (nowMs - hAt) > INTIMATE_WINDOW_MS) break;
    const turnBots = new Set();
    let expired = false;
    for (let j = i + 1; j < cursor; j += 1) {
      const b = recentEntries[j];
      if (!b || b.role !== 'bot' || !b.agentId) continue;
      const bAt = Number(b.at || b.ts || 0);
      if (bAt > 0 && (nowMs - bAt) > INTIMATE_WINDOW_MS) {
        expired = true;
        break;
      }
      turnBots.add(String(b.agentId));
    }
    if (expired) break;
    if (turnBots.size === 1 && turnBots.has(targetId)) {
      soloCount += 1;
      cursor = i;
    } else {
      break;
    }
  }
  return soloCount;
}

function countConsecutiveSilentTurns(recentEntries = [], botId = '', nowMs = Date.now()) {
  const targetId = String(botId || '');
  if (!targetId || !Array.isArray(recentEntries) || !recentEntries.length) return 0;
  let silentTurns = 0;
  let cursor = recentEntries.length;
  for (let i = recentEntries.length - 1; i >= 0; i -= 1) {
    if (recentEntries[i]?.role !== 'human') continue;
    const hAt = Number(recentEntries[i].at || recentEntries[i].ts || 0);
    if (hAt > 0 && (nowMs - hAt) > INTIMATE_WINDOW_MS) break;
    let spoke = false;
    let expired = false;
    for (let j = i + 1; j < cursor; j += 1) {
      const b = recentEntries[j];
      if (!b || b.role !== 'bot' || !b.agentId) continue;
      const bAt = Number(b.at || b.ts || 0);
      if (bAt > 0 && (nowMs - bAt) > INTIMATE_WINDOW_MS) {
        expired = true;
        break;
      }
      if (String(b.agentId) === targetId) spoke = true;
    }
    if (expired || spoke) break;
    silentTurns += 1;
    cursor = i;
  }
  return silentTurns;
}

function pickDynamicObservers(
  rest = [],
  {
    recentEntries = [],
    nowMs = Date.now(),
    rng = Math.random,
    emptyProb = 0.35,
    oneProb = 0.80,
    forceRejoinOnSoloTarget = '',
    observeReason = 'group-observe',
    allowFirstSilent = true,
    silentRejoinThreshold = 3,
  } = {},
) {
  if (!Array.isArray(rest) || !rest.length) return [];
  const shuffled = shuffle(rest, rng);
  const silentCounts = new Map(shuffled.map((id) => [id, countConsecutiveSilentTurns(recentEntries, id, nowMs)]));
  const pool = shuffled.slice().sort((a, b) => (silentCounts.get(b) || 0) - (silentCounts.get(a) || 0));

  const soloBreak = Boolean(
    forceRejoinOnSoloTarget
    && countConsecutiveSoloTurns(recentEntries, forceRejoinOnSoloTarget, nowMs) >= 2,
  );
  const hasSilentRejoin = (silentCounts.get(pool[0]) || 0) >= silentRejoinThreshold;
  if (soloBreak || hasSilentRejoin) {
    const out = [{ id: pool[0], reason: 'scene-rejoin', allowSilent: false }];
    if (pool.length > 1 && rng() >= oneProb) {
      for (const id of pool.slice(1)) {
        out.push({ id, reason: observeReason, allowSilent: true });
      }
    }
    return out;
  }

  // Give a quiet participant a chance without forcing a response or overriding a quote.
  const roll = rng();
  if (emptyProb<=0.35 && pool.length && silentCounts.get(pool[0])>=1) {
    emptyProb *= 0.55;
    oneProb *= 0.78;
  }
  if (roll < emptyProb) return [];
  if (roll < oneProb) {
    return [{ id: pool[0], reason: observeReason, allowSilent: allowFirstSilent }];
  }
  return pool.map((id) => ({ id, reason: observeReason, allowSilent: true }));
}

/**
 * Identify the active primary bot subset matching the ongoing situation via:
 * 1) current action match against recent bot outputs, 2) stored group state,
 * or 3) backward scan over recent human turns for cold-start recovery.
 */
export function findSituationalPrimaryBotIds({
  text = '',
  candidates = [],
  aliasMap = new Map(),
  recentEntries = [],
  storedPrimaryIds = [],
  storedAt = 0,
  nowMs = Date.now(),
} = {}) {
  const candIds = candidates.map((c) => String(c?.id || '')).filter(Boolean);
  if (candIds.length < 2) return [];
  const candSet = new Set(candIds);
  const entries = Array.isArray(recentEntries) ? recentEntries : [];

  const curAct = matchSituationAct(text);
  if (curAct) {
    const matched = [];
    for (const cid of candIds) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const e = entries[i];
        if (!e || e.role !== 'bot' || String(e.agentId || '') !== cid) continue;
        const at = Number(e.at || e.ts || 0);
        if (at > 0 && (nowMs - at) > SITUATION_BOT_ACT_WINDOW_MS) break;
        if (matchSituationAct(e.text) === curAct) matched.push(cid);
        break;
      }
    }
    if (matched.length > 0 && matched.length < candIds.length) {
      return matched;
    }
  }

  if (storedAt > 0 && (nowMs - storedAt) <= INTIMATE_WINDOW_MS) {
    const validStored = (Array.isArray(storedPrimaryIds) ? storedPrimaryIds : [])
      .map(String)
      .filter((id) => candSet.has(id));
    if (validStored.length > 0 && validStored.length < candIds.length) {
      return [...new Set(validStored)];
    }
  }

  let scannedHumans = 0;
  for (let i = entries.length - 1; i >= 0 && scannedHumans < 3; i -= 1) {
    const h = entries[i];
    if (!h || h.role !== 'human') continue;
    const hAt = Number(h.at || h.ts || 0);
    if (hAt > 0 && (nowMs - hAt) > INTIMATE_WINDOW_MS) break;
    scannedHumans += 1;
    const hText = String(h.text || '');
    const allCue = GROUP_ALL_RE.test(hText) && !PAIR_SCOPED_RE.test(hText);
    if (allCue) return [];
    const activeIds = [];
    for (const cid of candIds) {
      const sc = analyzeOwnerTargetScope({
        text: hText,
        botId: cid,
        candidates,
        aliasMap,
        activeTurnBotIds: [],
      });
      if (sc.activeClauses.length > 0 && sc.isDirectlyTouchedNow) activeIds.push(cid);
    }
    if (activeIds.length > 0 && activeIds.length < candIds.length) {
      return activeIds;
    }
    if (activeIds.length === candIds.length) return [];
  }

  return [];
}

function escapeCoordRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolve the single bot currently being penetrated so other participants stay in helper/observer roles.
 */
export function findQueuedPenetrationBotId({
  text = '',
  candidates = [],
  aliasMap = new Map(),
} = {}) {
  const src = String(text || '');
  const candIds = candidates.map((c) => String(c?.id || '')).filter(Boolean);
  if (!src || !candIds.length) return '';
  const getAliases = (cid) => {
    const cand = candidates.find((c) => String(c?.id || '') === cid);
    const name = String(cand?.name || '').replace(/\s*[·•]\s*本机$/, '').trim();
    const list = aliasMap.get(cid) || (name.length >= 2 ? [name] : []);
    return list.map((a) => String(a || '').trim()).filter((a) => a.length >= 2);
  };
  const hits = [];
  for (const cid of candIds) {
    const aliases = getAliases(cid);
    const matched = aliases.some((alias) => {
      const esc = escapeCoordRegex(alias);
      const queueRe = new RegExp(`(?<![别不没莫休])(?:现在|接下来|下面|马上|等会?儿?|待会?儿?)?(?:该)?(?:轮到|换成?|换作|交给|找|到)\\s*${esc}(?:了|吧|呀|啦)?|(?<![别不没莫休])${esc}[^，。！？\\n]{0,4}(?:过来|趴好|撅好|躺好|张开|接棒|准备好?)`);
      const blockedRe = new RegExp(`(?:别|先别|不要|轮不到)\\s*${esc}`);
      return queueRe.test(src) && !blockedRe.test(src);
    });
    if (matched) hits.push(cid);
  }
  return hits.length === 1 ? hits[0] : '';
}

export function findPenetrationTargetId({
  text = '',
  candidates = [],
  aliasMap = new Map(),
  recentEntries = [],
  storedPenetrationId = '',
  storedAt = 0,
  queuedPenetrationId = '',
  queuedAt = 0,
  nowMs = Date.now(),
} = {}) {
  const candIds = candidates.map((c) => String(c?.id || '')).filter(Boolean);
  if (!candIds.length) return '';
  const candSet = new Set(candIds);
  const cleanText = String(text || '');
  const entries = Array.isArray(recentEntries) ? recentEntries : [];

  const getAliases = (cid) => {
    const cand = candidates.find((c) => String(c?.id || '') === cid);
    const name = String(cand?.name || '').replace(/\s*[·•]\s*本机$/, '').trim();
    const list = aliasMap.get(cid) || (name.length >= 2 ? [name] : []);
    return list.map((a) => String(a || '').trim()).filter((a) => a.length >= 2);
  };

  const findExplicitRecipient = (rawText) => {
    const src = String(rawText || '');
    if (!src) return '';
    const hits = [];
    for (const cid of candIds) {
      const aliases = getAliases(cid);
      const matched = aliases.some((alias) => {
        const esc = escapeCoordRegex(alias);
        const verbObjRe = new RegExp(`(?:把|按住?|压住?|揉|摸|拍|掰|托|抱住|扣住|扶住|对着|朝着|插进?|塞[入进]|塞到|操|干|内射|射进|灌满|玩死|玩到高潮|强奸|顶[进去]|猛[顶插操]|爆插|冲刺)[^，。！？\\n]{0,8}${esc}|${esc}[^，。！？\\n]{0,8}(?:狠狠|猛|使劲|用力|直接|慢慢)?(?:坐进|插进|顶进|撞进|塞进)|(?:让|给)${esc}[^，。！？\\n]{0,6}(?:张开|分开|翘|趴|跪|挨操|被插|被顶)`);
        const possBodyRe = new RegExp(`${esc}[^，。！？\\n]{0,4}(?:的)?(?:小穴|肥穴|白虎|屁股|屁眼|肛门|臀|后庭|下面|里面|嫩穴|骚穴)`);
        return verbObjRe.test(src) || possBodyRe.test(src);
      });
      if (matched) hits.push(cid);
    }
    return hits.length === 1 ? hits[0] : '';
  };

  const hasNegatedReentry = (txt) => /(?:别|不要|不许|不准|不让|休想|停止|停下|免得)(?:再|接着|继续)?[^，。！？\n]{0,4}(?:插|塞|操|干|顶)/.test(txt);
  const hasResumeRe = (txt) => /(?<![别不没莫休])(?:继续|再来|还要|再操|再插)/.test(txt) && !/(?:别|不要|不许|不准)(?:继续|再来)/.test(txt);
  const isExitNow = PENETRATION_EXIT_RE.test(cleanText)
    || (INTIMATE_EXIT_SCENE_RE.test(cleanText) && !hasResumeRe(cleanText));
  const hasReentry = !hasNegatedReentry(cleanText)
    && ((/(?<![别不没莫休])(?:再|接着|转而|改|换成).{0,6}(?:插|塞|操|干|顶)/.test(cleanText))
      || (PENETRATION_ACTION_RE.test(cleanText) && !isExitNow && !/(?:停下|休息|不来了|算了|别再|不要再)/.test(cleanText)));
  if (isExitNow && !hasReentry) {
    return '';
  }

  const directHit = findExplicitRecipient(cleanText);
  if (directHit) return directHit;

  const isEnteringNow = !isExitNow && PENETRATION_ACTION_RE.test(cleanText);
  let recentExited = false;
  let recentPrevHit = '';
  let recentQueuedHit = '';
  let scannedHumans = 0;
  for (let i = entries.length - 1; i >= 0 && scannedHumans < 3; i -= 1) {
    const h = entries[i];
    if (!h || h.role !== 'human') continue;
    const hAt = Number(h.at || h.ts || 0);
    if (hAt > 0 && (nowMs - hAt) > INTIMATE_WINDOW_MS) break;
    scannedHumans += 1;
    const hText = String(h.text || '');
    if (!recentQueuedHit) {
      recentQueuedHit = findQueuedPenetrationBotId({ text: hText, candidates, aliasMap });
    }
    const hExit = PENETRATION_EXIT_RE.test(hText)
      || (INTIMATE_EXIT_SCENE_RE.test(hText) && !hasResumeRe(hText));
    const hReentry = !hasNegatedReentry(hText)
      && /(?<![别不没莫休])(?:再|接着|转而|改|换成).{0,6}(?:插|塞|操|干|顶)/.test(hText);
    if (hExit && !hReentry) {
      recentExited = true;
      break;
    }
    if (!recentPrevHit) recentPrevHit = findExplicitRecipient(hText);
  }

  if (isEnteringNow) {
    const qStored = String(queuedPenetrationId || '');
    if (qStored && candSet.has(qStored) && queuedAt > 0 && (nowMs - queuedAt) <= 5 * 60 * 1000) {
      return qStored;
    }
    if (recentQueuedHit) return recentQueuedHit;
  }

  const stored = String(storedPenetrationId || '');
  if (!recentExited && stored && candSet.has(stored) && storedAt > 0 && (nowMs - storedAt) <= INTIMATE_WINDOW_MS) {
    return stored;
  }
  if (recentPrevHit) return recentPrevHit;

  const botHits = [];
  const recvRe = /(?:(?:被你|随着你).{0,6}(?:撞|顶|插|操|干)|太深了|内壁|塞满|插进我)/;
  const thirdPartyRe = /(?:你在被|她.{0,4}被).{0,6}(?:顶|干|插|操)/;
  for (const cid of candIds) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (!e || e.role !== 'bot' || String(e.agentId || '') !== cid) continue;
      const at = Number(e.at || e.ts || 0);
      if (at > 0 && (nowMs - at) > SITUATION_BOT_ACT_WINDOW_MS) break;
      const eText = String(e.text || '');
      if (recvRe.test(eText) && !thirdPartyRe.test(eText)) {
        botHits.push(cid);
      }
      break;
    }
  }
  return botHits.length === 1 ? botHits[0] : '';
}

function isVerbalSpeculativeClause(rawClause = '') {
  const txt = String(rawClause || '').trim();
  if (!txt) return false;
  const hasConcreteTouchVerb = /(?:插进?|塞[入进]?|捅开?|顶[进去撞]?|撞[进击]?|爆操|猛操|狠操|操[你我她死烂坏]|干[死烂坏]|后入|骑上来|坐上来|坐下去|跨坐|抠|扣[弄穴]?|指交|舔|吮|吸|含住|含着|揉|摸|捏|拍|扇|掰开?|踩|蹬|射[进出]|内射|亲亲|舌吻|吻)/.test(txt);
  if (hasConcreteTouchVerb) return false;
  return /(?:觉得|喜欢|选|好不好|好还是|怎么样|生个|男宝宝|女宝宝|多根肉棒|多了个小穴|长大|培养|小姨|帮忙解决|解决.{0,4}性欲|以后|将来|[？?]$)/.test(txt);
}

function detectPenetrationBodyDetails(rawText = '') {
  const txt = String(rawText || '');
  const hasAnal = /(?:屁眼|后庭|肛门|后穴)/.test(txt);
  const hasVaginal = /(?:小穴|骚穴|骚逼|嫩穴|白虎|子宫|花心|阴道)/.test(txt);
  const hole = hasAnal && !hasVaginal ? 'anal' : (hasVaginal ? 'vaginal' : '');
  const pose = /(?:后入|趴[着在]?|撅起?屁股)/.test(txt) ? 'rear' : '';
  return { hole, pose };
}

function splitOwnerClauses(rawText) {
  const clean = String(rawText || '').trim();
  if (!clean) return [];
  const segs = [];
  let buf = '';
  let depth = 0;
  for (const ch of clean) {
    if (ch === '（' || ch === '(') {
      if (depth === 0 && buf.trim()) {
        segs.push({ text: buf.trim(), inParens: false });
        buf = '';
      }
      depth += 1;
      if (depth > 1) buf += ch;
    } else if (ch === '）' || ch === ')') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0) {
          if (buf.trim()) segs.push({ text: buf.trim(), inParens: true });
          buf = '';
        } else {
          buf += ch;
        }
      }
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) segs.push({ text: buf.trim(), inParens: depth > 0 });

  const clauses = [];
  for (const seg of segs) {
    for (const part of seg.text.split(/[，,。！？!?;；\n]+/)) {
      const p = part.trim();
      if (!p) continue;
      for (const sub of p.split(PARALLEL_CLAUSE_SPLIT_RE)) {
        const s = sub.trim();
        if (s) clauses.push({ text: s, inParens: seg.inParens });
      }
    }
  }
  return clauses;
}

function findClauseTargets(clauseText, candidates = [], aliasMap = new Map()) {
  const ids = [];
  for (const cand of candidates) {
    const id = String(cand?.id || '');
    if (!id) continue;
    const name = String(cand?.name || '').replace(/\s*[·•]\s*本机$/, '').trim();
    const aliases = aliasMap.get(id) || (name.length >= 2 ? [name] : []);
    if (aliases.some((alias) => alias && alias.length >= 2 && clauseText.includes(alias))) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Attribute each atomic clause of an owner message to active vs deferred targets.
 */
export function analyzeOwnerTargetScope({
  text = '',
  botId = '',
  candidates = [],
  aliasMap = new Map(),
  activeTurnBotIds = [],
} = {}) {
  const cleanText = String(text || '').trim();
  const targetId = String(botId || '');
  const candIds = candidates.map((c) => String(c?.id || '')).filter(Boolean);
  const candSet = new Set(candIds);
  const priorActive = (Array.isArray(activeTurnBotIds) ? activeTurnBotIds : []).map(String).filter((id) => candSet.has(id));
  // Split adjacent assignments only when both named participants have their own action.
  // Leave shared actions and subject-object pairs together.
  const clauses = splitOwnerClauses(cleanText).flatMap(clause => {
    const parts = clause.text.split(/(?<=足交|口交|手交|乳交|按摩|捏肩|捶背|揉肩|倒水|唱歌|跳舞)(?=.{2,}?(?:足交|口交|手交|乳交|按摩|捏肩|捶背|揉肩|倒水|唱歌|跳舞))/u);
    if (parts.length < 2 || DEFERRED_FUTURE_RE.test(clause.text)) return [clause];
    const targets = parts.map(part => findClauseTargets(part, candidates, aliasMap));
    if (!targets.every(ids => ids.length === 1) || new Set(targets.flat()).size < 2) return [clause];
    return parts.map(text => ({ ...clause, text }));
  });

  const allExplicitIdsInText = findOrderedMentions({ text: cleanText, candidates, aliasMap }).orderedMentionedIds;
  const askedToWait = new Set();
  const activeByBot = new Map(candIds.map((id) => [id, []]));
  const deferredByBot = new Map(candIds.map((id) => [id, []]));
  let lastExplicitActive = [];
  let lastDeferredTargets = [];
  let sawDeferredAll = false;
  let unattributedNonDeferred = 0;

  for (const clause of clauses) {
    const mentionedIds = findClauseTargets(clause.text, candidates, aliasMap);
    const mentionsAll = GROUP_ALL_RE.test(clause.text) && !PAIR_SCOPED_RE.test(clause.text);
    const pairScopedClause = mentionedIds.length === 0 && PAIR_SCOPED_RE.test(clause.text);
    let pairTargets = [];
    if (pairScopedClause && candIds.length >= 3) {
      const excludedSet = allExplicitIdsInText.length > 0
        ? new Set(allExplicitIdsInText)
        : (priorActive.length === 1 ? new Set(priorActive) : null);
      if (excludedSet) {
        const restPair = candIds.filter((id) => !excludedSet.has(id));
        if (restPair.length === 2) pairTargets = restPair;
      }
    }
    // A named request to stand back is not physical contact or a future promise.
    if (mentionedIds.length === 1 && /(?:别吵了?|先别插手|先别动|先让开|先退开|先别过来)[呀啊吧啦~～\s]*$/.test(clause.text)) {
      askedToWait.add(mentionedIds[0]);
      deferredByBot.get(mentionedIds[0])?.push(clause.text);
      lastExplicitActive = [];
      lastDeferredTargets = [];
      continue;
    }
    const isDeferred = DEFERRED_FUTURE_RE.test(clause.text);

    if (isDeferred) {
      if (mentionedIds.length > 0) {
        lastDeferredTargets = mentionedIds;
        sawDeferredAll = false;
        for (const id of mentionedIds) deferredByBot.get(id)?.push(clause.text);
      } else if (mentionsAll || sawDeferredAll) {
        sawDeferredAll = true;
        for (const id of candIds) deferredByBot.get(id)?.push(clause.text);
      } else if (lastDeferredTargets.length > 0) {
        for (const id of lastDeferredTargets) deferredByBot.get(id)?.push(clause.text);
      } else {
        for (const id of candIds) deferredByBot.get(id)?.push(clause.text);
      }
      continue;
    }

    lastDeferredTargets = [];
    sawDeferredAll = false;

    if (mentionedIds.length > 0) {
      lastExplicitActive = mentionedIds;
      for (const id of mentionedIds) activeByBot.get(id)?.push(clause.text);
    } else if (pairTargets.length > 0) {
      lastExplicitActive = pairTargets;
      for (const id of pairTargets) activeByBot.get(id)?.push(clause.text);
    } else if (mentionsAll) {
      lastExplicitActive = candIds.slice();
      for (const id of candIds) activeByBot.get(id)?.push(clause.text);
    } else if (lastExplicitActive.length > 0) {
      for (const id of lastExplicitActive) activeByBot.get(id)?.push(clause.text);
    } else if (priorActive.length > 0) {
      for (const id of priorActive) activeByBot.get(id)?.push(clause.text);
    } else {
      unattributedNonDeferred += 1;
    }
  }

  const activeClauses = activeByBot.get(targetId) || [];
  const deferredClauses = deferredByBot.get(targetId) || [];
  const otherActiveBotIds = candIds.filter((id) => id !== targetId && (activeByBot.get(id)?.length || 0) > 0);
  const nameOf = (id) => String(candidates.find((c) => String(c?.id || '') === id)?.name || id);
  const otherActiveNames = otherActiveBotIds.map(nameOf);
  const myClauseSet = new Set(activeClauses);
  const otherExclusiveNames = otherActiveBotIds
    .filter((id) => (activeByBot.get(id) || []).some((cl) => !myClauseSet.has(cl)))
    .map(nameOf);

  const verbalOnlyActive = activeClauses.length > 0
    && activeClauses.every((cl) => isVerbalSpeculativeClause(cl))
    && isVerbalSpeculativeClause(cleanText);
  let isDirectlyTouchedNow;
  if (activeClauses.length > 0 && !verbalOnlyActive) {
    isDirectlyTouchedNow = true;
  } else if (verbalOnlyActive || deferredClauses.length > 0 || otherActiveBotIds.length > 0) {
    isDirectlyTouchedNow = false;
  } else {
    isDirectlyTouchedNow = (unattributedNonDeferred > 0 || clauses.length === 0) && !isVerbalSpeculativeClause(cleanText);
  }

  const scopedOwnerText = !isDirectlyTouchedNow
    ? ''
    : (activeClauses.length > 0 ? activeClauses.join('，') : cleanText);

  const standBack = askedToWait.has(targetId) && !activeClauses.length;
  let targetStateHint = '';
  if (standBack) {
    targetStateHint = '【本轮让位】对方让你先停下，安静给其他人留位置。可以沉默。';
  } else if (!isDirectlyTouchedNow) {
    if (verbalOnlyActive) {
      targetStateHint = '【纯口头调侃】主人此刻只是在跟你纯口头调侃或假设提问，没有真的碰或插你的身体！自然接住话头拌嘴或撩拨即可，严禁自己凭空写被插、被顶或当场高潮！';
    } else {
      const namesText = otherActiveNames.join('、');
      const contactPart = otherActiveNames.length
        ? `正在和 ${namesText} 身体接触，`
        : '';
      const directedPart = otherActiveNames.length
        ? `主人这句是直接对 ${namesText} 说的（不是在说你/不是在指挥你），不要把主人对 ${namesText} 的吐槽或指令当成在说自己！`
        : '';
      const deferredPart = deferredClauses.length
        ? `；主人对你只是口头安抚/预告「${deferredClauses.join('，').slice(0, 80)}」`
        : '';
      targetStateHint = `【当前物理位置明确】${directedPart}主人此刻${contactPart}没有在碰或插你的身体${deferredPart}。你此刻是在旁边等待/观看/吃醋撒娇或配合，严禁把自己写成正在被插、被顶、被亲嘴或正在高潮！`;
    }
  } else if (activeClauses.length > 0 && otherExclusiveNames.length > 0) {
    targetStateHint = `【当前物理位置明确】主人此刻对你做的具体动作只有：「${scopedOwnerText.slice(0, 100)}」；其余动作是对 ${otherExclusiveNames.join('、')} 做的，只写你自己被触碰部位的真实反应，绝不要把主人对 ${otherExclusiveNames.join('、')} 做的动作写到你身上！`;
  }

  return {
    activeClauses,
    standBack,
    deferredClauses,
    otherActiveBotIds,
    otherActiveNames,
    isDirectlyTouchedNow,
    scopedOwnerText,
    targetStateHint,
  };
}

/**
 * Plan the speaker queue and optional-silence rules for a group turn.
 */
const closeTurn = /晚安|睡了|睡觉了|休息|歇会|暂停|停下|别催|不用回|别回|散了|结束|安静|别插嘴|别说话|别打扰|让我静静|别跟|别抢|先走了|不聊|退下|只说名字|只回|别过来|别乱跑/;
// Apply explicit silence to the entire turn, including the initial queue.
// Only standalone instructions qualify. Reports, questions and "别回家" do not.
function replyLimits(text,candidates,aliasMap){
  const blocked=new Set(), only=new Set();
  // The name after a vocative can be the subject of a question, not a second addressee.
  const question=text.trim().match(/^([^，,]{1,24})[，,]\s*(.{1,42}(?:是两个人|是一个人|是同一个人|是不同的人|说的是谁|指的是谁|叫的是谁|是在叫谁|排第几)(?:吗|么|啊)?[？?。！!\s]*)$/);
  if(question){
    const target=findClauseTargets(question[1],candidates,aliasMap);
    if(target.length===1 && candidates.some(c=>c.id===target[0] && [c.name,...(aliasMap.get(c.id)||[])].includes(question[1].trim())))only.add(target[0]);
  }
  let prefix='';
  for(const raw of text.split(/[，,。；;！!\n]/)){
    const clause=raw.trim();
    if(!clause)continue;
    const direct=findClauseTargets(clause,candidates,aliasMap);
    const names=candidates.flatMap(c=>[c.name,...(aliasMap.get(c.id)||[])]).filter(n=>n&&n.length>=2).sort((a,b)=>b.length-a.length);
    const strip=s=>names.reduce((t,n)=>t.split(n).join(''),s).replace(/[@、和跟与\s]/g,'');
    const bare=strip(clause);
    const ids=direct.length?direct:findClauseTargets(prefix,candidates,aliasMap);
    if(/^(?:大家|你们|所有人|都|全体)?(?:都)?(?:请|先|暂时)?(?:不用回(?:复|答)?|不要回(?:复|答)?|别回(?:复|答)?|别说话|别出声|别插嘴|保持安静|安静一会儿?|不要说话|别发消息)(?:我|消息)?(?:了|啦|吧|哦|啊|呀|哈|~|～)*$/.test(bare)){
      for(const id of ids.length?ids:candidates.map(c=>c.id))blocked.add(id);
    }else if(direct.length && /^(?:只让|就让|只要|只听|只想听|只有)(?:来)?(?:说说?|发言|回答|回我|回复)(?:吧|就好|就行)?$/.test(bare)){
      direct.forEach(id=>only.add(id));
    }
    prefix=direct.length&&!bare?clause:'';
  }
  return id=>blocked.has(id)||(only.size>0&&!only.has(id));
}
function pendingRequest(text, entries, now, validIds) {
  if (closeTurn.test(text) || !/^(?:好[的呀啊啦哦]?|行啊?|可以|嗯+|没问题|等会儿?|待会儿?|马上|那就)[，,。~～！!\s…]*(?:.{0,16}你.{0,12}|[啦吧啊呀哦呢~～。！! ]*)$/.test(text.trim())) return '';
  for(const e of entries.slice(-8).reverse()){
    if(e.role==='human'||!e.at||now-e.at>90000||now<e.at)break;
    const words=String(e.text||'').replace(/[（(][^）)]*[）)]/g,'');
    if(e.role==='bot' && validIds.has(e.agentId) && /我也想|我想要|也.{0,5}给我|让我也|轮到我|我能|可以.{0,6}吗|好不好|帮我|我也要|带上我/.test(words))return e.agentId;
  }
  return '';
}
export function planSpeakers({
  text = '',
  mentions = [],
  quote = null,
  candidates = [],
  aliasMap = new Map(),
  recentEntries = [],
  primaryBotIds = [],
  activePenetrationBotId = '',
  nowMs = Date.now(),
  rng = Math.random,
} = {}) {
  const ids = candidates.map((c) => String(c?.id || '')).filter(Boolean);
  const candidateSet = new Set(ids);
  const { isIntimateScene, hasSequentialCue, addressesAll } = detectContextSignals(text, recentEntries, nowMs);
  const { orderedMentionedIds, mentionedSet } = findOrderedMentions({ text, mentions, quote, candidates, aliasMap });
  const mentionList = Array.isArray(mentions) ? mentions.map(String) : [];
  const lastTurnBots = findLastHumanTurnBotIds(recentEntries, candidateSet, nowMs);

  if (!quote && !mentionList.length && !orderedMentionedIds.length && !addressesAll) {
    const pending=pendingRequest(text,recentEntries,nowMs,candidateSet);
    if(pending && !analyzeOwnerTargetScope({text,botId:pending,candidates,aliasMap,activeTurnBotIds:lastTurnBots}).standBack)return {plan:[{id:pending,reason:'request-answer',allowSilent:false},
      ...pickDynamicObservers(ids.filter(id=>id!==pending),{recentEntries,nowMs,rng,emptyProb:0.48,oneProb:0.92})],
      isIntimateScene,hasSequentialCue,addressesAll};
  }
  if (orderedMentionedIds.length > 0) {
    const rest = ids.filter((id) => !mentionedSet.has(id));
    const quotedBotId = resolveQuotedBotId(quote, candidates, aliasMap);
    const quotedSelf = Boolean(quotedBotId && quotedBotId === orderedMentionedIds[0]);
    const thirdPersonAboutOne = rest.length > 0
      && orderedMentionedIds.length === 1
      && !mentionList.includes(orderedMentionedIds[0])
      && !quotedSelf
      && THIRD_PERSON_ABOUT_RE.test(text)
      && /(?:她|他)/.test(text);

    if (thirdPersonAboutOne) {
      const activeRest = lastTurnBots.filter((id) => !mentionedSet.has(id));
      const passiveRest = shuffle(rest.filter((id) => !activeRest.includes(id)), rng);
      const orderedRest = [...activeRest, ...passiveRest];
      const plan = orderedRest.map((id, idx) => ({
        id,
        reason: idx === 0 ? 'third-person-react' : 'group-observe',
        allowSilent: idx > 0,
      }));
      plan.push({ id: orderedMentionedIds[0], reason: 'addressed-about', allowSilent: false });
      return { plan, isIntimateScene, hasSequentialCue, addressesAll };
    }

    if (isIntimateScene && !addressesAll && !mentionList.includes('@all')) {
      const activeTurnFallback = quotedBotId ? [quotedBotId] : (primaryBotIds?.length ? primaryBotIds : lastTurnBots);
      const scopeMap = new Map(
        ids.map((id) => [
          id,
          analyzeOwnerTargetScope({ text, botId: id, candidates, aliasMap, activeTurnBotIds: activeTurnFallback }),
        ]),
      );
      const activeMentioned = orderedMentionedIds.filter((id) => (scopeMap.get(id)?.activeClauses.length || 0) > 0);
      const activeFromRest = rest.filter((id) => (scopeMap.get(id)?.activeClauses.length || 0) > 0);
      const activeTargetIds = [...activeMentioned, ...activeFromRest];
      const activeSet = new Set(activeTargetIds);
      const deferredOnlyIds = orderedMentionedIds.filter(
        (id) => !activeSet.has(id) && (scopeMap.get(id)?.deferredClauses.length || 0) > 0,
      );
      if (activeTargetIds.length > 0 && deferredOnlyIds.length > 0) {
        const deferredSet = new Set(deferredOnlyIds);
        const tailIds = ids.filter((id) => !activeSet.has(id) && !deferredSet.has(id));
        const plan = [
          ...activeTargetIds.map((id) => ({ id, reason: 'addressed', allowSilent: false })),
          ...deferredOnlyIds.filter(id => !scopeMap.get(id)?.standBack).map((id) => ({ id, reason: 'deferred-mention', allowSilent: false })),
          ...pickDynamicObservers(tailIds, { recentEntries, nowMs, rng, emptyProb: 0.35, oneProb: 0.80, observeReason: 'group-observe' }),
        ];
        return { plan, isIntimateScene, hasSequentialCue, addressesAll };
      }
    }

    const plan = orderedMentionedIds.map((id) => ({ id, reason: 'addressed', allowSilent: false }));
    let remainingRest = rest;
    if (isIntimateScene && !addressesAll && PAIR_SCOPED_RE.test(text) && rest.length >= 2) {
      const pairActiveRest = rest.filter((id) => {
        const sc = analyzeOwnerTargetScope({ text, botId: id, candidates, aliasMap, activeTurnBotIds: primaryBotIds?.length ? primaryBotIds : lastTurnBots });
        return sc.activeClauses.length > 0 && !sc.standBack;
      });
      if (pairActiveRest.length > 0) {
        const pairSet = new Set(pairActiveRest);
        for (const id of pairActiveRest) plan.push({ id, reason: 'addressed', allowSilent: false });
        remainingRest = rest.filter((id) => !pairSet.has(id));
      }
    }
    if (remainingRest.length > 0) {
      if (addressesAll || mentionList.includes('@all')) {
        const shuffledRest = shuffle(remainingRest, rng);
        const reason = (isIntimateScene || hasSequentialCue) ? 'scene-ordered' : 'group-optional';
        const allowSilent = !(addressesAll || mentionList.includes('@all'));
        for (const id of shuffledRest) {
          plan.push({ id, reason, allowSilent });
        }
      } else {
        const hasQuotedSingleTarget = Boolean(quotedBotId) && orderedMentionedIds.length === 1;
        if (hasQuotedSingleTarget) {
          if (
            isIntimateScene &&
            activePenetrationBotId &&
            activePenetrationBotId !== quotedBotId &&
            remainingRest.includes(activePenetrationBotId)
          ) {
            plan.push({
              id: activePenetrationBotId,
              reason: 'active-penetration-follow',
              allowSilent: true,
            });
          } else {
            const observers = pickDynamicObservers(remainingRest, {
              recentEntries,
              nowMs,
              rng,
              emptyProb: 0.72,
              oneProb: 0.96,
              forceRejoinOnSoloTarget: '',
              observeReason: 'group-observe',
            });
            plan.push(...observers);
          }
        } else {
          const twoExplicitActive = orderedMentionedIds.length >= 2;
          const observers = pickDynamicObservers(remainingRest, {
            recentEntries,
            nowMs,
            rng,
            emptyProb: twoExplicitActive ? 0.70 : 0.35,
            oneProb: 0.80,
            forceRejoinOnSoloTarget: isIntimateScene && orderedMentionedIds.length === 1 ? orderedMentionedIds[0] : '',
            observeReason: 'group-observe',
          });
          plan.push(...observers);
        }
      }
    }
    return { plan, isIntimateScene, hasSequentialCue, addressesAll };
  }

  if (isIntimateScene || hasSequentialCue) {
    const resolvedPrimary = (Array.isArray(primaryBotIds) && primaryBotIds.length)
      ? primaryBotIds.filter((id) => candidateSet.has(id))
      : findSituationalPrimaryBotIds({ text, candidates, aliasMap, recentEntries, nowMs });
    const effectivePrimary = !addressesAll
      ? (resolvedPrimary.length > 0 && resolvedPrimary.length < ids.length
          ? resolvedPrimary
          : (lastTurnBots.length > 0 && lastTurnBots.length < ids.length ? lastTurnBots : []))
      : [];

    const pairScoped = PAIR_SCOPED_RE.test(text);
    if (!addressesAll && pairScoped && lastTurnBots.length === 2) {
      return {
        plan: lastTurnBots.map((id, idx) => ({
          id,
          reason: idx === 0 ? 'scene-active' : 'scene-active-pair',
          allowSilent: false,
        })),
        isIntimateScene,
        hasSequentialCue,
        addressesAll,
      };
    }

    if (effectivePrimary.length > 0 && effectivePrimary.length < ids.length) {
      const plan = effectivePrimary.map((id, idx) => ({
        id,
        reason: idx === 0 ? 'scene-active' : 'scene-active-pair',
        allowSilent: false,
      }));
      const primarySet = new Set(effectivePrimary);
      const rest = ids.filter((id) => !primarySet.has(id));
      const observers = pickDynamicObservers(rest, {
        recentEntries,
        nowMs,
        rng,
        emptyProb: 0.35,
        oneProb: 0.80,
        forceRejoinOnSoloTarget: effectivePrimary.length === 1 ? effectivePrimary[0] : '',
        observeReason: 'scene-follow',
      });
      plan.push(...observers);
      return { plan, isIntimateScene, hasSequentialCue, addressesAll };
    }

    const shuffled = shuffle(ids, rng);
    const plan = [{ id: shuffled[0], reason: 'scene-lead', allowSilent: false }];
    if (addressesAll) {
      for (const id of shuffled.slice(1)) {
        plan.push({ id, reason: 'scene-follow', allowSilent: false });
      }
    } else {
      plan.push(...pickDynamicObservers(shuffled.slice(1), {
        recentEntries,
        nowMs,
        rng,
        emptyProb: 0.25,
        oneProb: 0.75,
        observeReason: 'scene-follow',
      }));
    }
    return { plan, isIntimateScene, hasSequentialCue, addressesAll };
  }

  const everydayAll = addressesAll || mentionList.includes('@all') || (PAIR_SCOPED_RE.test(text) && ids.length === 2);
  if (everydayAll) {
    const shuffledAll = shuffle(ids, rng);
    return {
      plan: shuffledAll.map((id, idx) => ({
        id,
        reason: idx === 0 ? 'casual-all-lead' : 'casual-all-follow',
        allowSilent: false,
      })),
      isIntimateScene,
      hasSequentialCue,
      addressesAll: true,
    };
  }

  const followBotId = !addressesAll ? findCasualFollowUpBotId(text, recentEntries, candidateSet, nowMs) : '';
  if (followBotId) {
    const restShuffled = shuffle(ids.filter((id) => id !== followBotId), rng);
    const plan = [
      { id: followBotId, reason: 'casual-continue', allowSilent: false },
      ...pickDynamicObservers(restShuffled, {
        recentEntries,
        nowMs,
        rng,
        emptyProb: 0.15,
        oneProb: 0.55,
        observeReason: 'casual-optional',
        silentRejoinThreshold: 2,
      }),
    ];
    return { plan, isIntimateScene, hasSequentialCue, addressesAll };
  }

  let ordered = shuffle(ids, rng);
  if (lastTurnBots.length > 0 && lastTurnBots.length < ids.length) {
    const lastSet = new Set(lastTurnBots);
    const unspoken = ids.filter((id) => !lastSet.has(id));
    const spoken = ids.filter((id) => lastSet.has(id));
    if (unspoken.length >= 2) {
      ordered = [...shuffle(unspoken, rng), ...shuffle(spoken, rng)];
    } else if (unspoken.length === 1 && spoken.length >= 1) {
      const spokenShuffled = shuffle(spoken, rng);
      ordered = rng() < 0.80
        ? [unspoken[0], ...spokenShuffled]
        : [spokenShuffled[0], unspoken[0], ...spokenShuffled.slice(1)];
    }
  }
  const plan = [
    { id: ordered[0], reason: 'casual-lead', allowSilent: false },
    ...pickDynamicObservers(ordered.slice(1), {
      recentEntries,
      nowMs,
      rng,
      emptyProb: 0.05,
      oneProb: 0.45,
      observeReason: 'casual-optional',
      silentRejoinThreshold: 2,
    }),
  ];
  return { plan, isIntimateScene, hasSequentialCue, addressesAll };
}

/**
 * Find other bots explicitly mentioned or collectively provoked inside a bot's reply.
 */
export function findBotFollowUpDetails(
  replyText = '',
  speakerId = '',
  candidates = [],
  aliasMap = new Map(),
  { unspokenIds = [], rng = Math.random } = {},
) {
  const clean = String(replyText || '');
  if (!clean.trim()) return { explicit: [], collective: [] };
  const selfId = String(speakerId || '');
  const hits = [];
  for (const cand of candidates) {
    const id = String(cand?.id || '');
    if (!id || id === selfId) continue;
    const name = String(cand?.name || '').replace(/\s*[·•]\s*本机$/, '').trim();
    const aliases = aliasMap.get(id) || (name.length >= 2 ? [name] : []);
    let earliest = Infinity;
    for (const alias of aliases) {
      if (!alias || alias.length < 2) continue;
      const idx = clean.indexOf(alias);
      if (idx >= 0 && idx < earliest) earliest = idx;
    }
    if (Number.isFinite(earliest)) hits.push({ id, pos: earliest });
  }
  hits.sort((a, b) => a.pos - b.pos);
  const explicit = hits.map((h) => h.id);
  const pool = (Array.isArray(unspokenIds) ? unspokenIds : []).map(String).filter((id) => id && id !== selfId);
  const collective = !explicit.length && COLLECTIVE_PROVOKE_RE.test(clean) && pool.length
    ? [shuffle(pool, rng)[0]]
    : [];
  return { explicit, collective };
}

/**
 * Find other bots called out inside a bot's reply, sorted by earliest appearance.
 */
export function findBotFollowUpTargets(replyText = '', speakerId = '', candidates = [], aliasMap = new Map()) {
  return findBotFollowUpDetails(replyText, speakerId, candidates, aliasMap).explicit;
}

function normalizeTimelineEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = String(raw.text || raw.content || '').trim();
  if (!text) return null;
  const agentId = String(raw.agentId || (raw.fromAgent ? raw.senderId : '') || '').trim();
  const isBot = Boolean(agentId || raw.fromAgent === true || raw.role === 'bot');
  const at = Number(raw.at || raw.ts || 0) || Date.now();
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.filter((a) => a && a.url).slice(0, 4)
    : (raw.attachment && raw.attachment.url ? [raw.attachment] : []);
  return {
    id: String(raw.id || ''),
    role: isBot ? 'bot' : 'human',
    senderId: String(raw.senderId || raw.userId || ''),
    agentId,
    senderName: String(raw.senderName || (isBot ? '成员' : '主人')).trim() || (isBot ? '成员' : '主人'),
    text,
    quotePrefix: String(raw.quotePrefix || '').trim(),
    attachments,
    at,
    mode: raw.mode === 'intimate' ? 'intimate' : '',
  };
}

/**
 * Create a per-group serial coordinator managing order, pacing, and bot-to-bot follow-ups.
 */
export function createPrivateGroupCoordinator({
  idleFollowMs = 0,
  maxBotHops = 2,
  maxTotalRepliesPerTurn = 5,
  minDelayMs = 400,
  maxDelayMs = 900,
  sleep = null,
  rng = Math.random,
} = {}) {
  const effectiveSleep = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const groups = new Map();

  function getState(groupKey) {
    const k = String(groupKey || '');
    let st = groups.get(k);
    if (!st) {
      st = {
        hydrated: false,
        timeline: [],
        tail: Promise.resolve(),
        turnVersion: 0,
        activeAbort: null,
        seenHumanIds: new Set(),
        revokedIds: new Set(),
        pendingVersions: new Map(),
        primaryBotIds: [],
        primaryBotIdsAt: 0,
        penetrationBotId: '',
        penetrationBotIdAt: 0,
        queuedPenetrationBotId: '',
        queuedPenetrationBotIdAt: 0,
      };
      groups.set(k, st);
    }
    return st;
  }

  function pushTimeline(state, entry) {
    const norm = normalizeTimelineEntry(entry);
    if (!norm) return null;
    if (norm.id && state.timeline.some((e) => e.id && e.id === norm.id)) return null;
    state.timeline.push(norm);
    if (state.timeline.length > 40) state.timeline = state.timeline.slice(-40);
    return norm;
  }

  function buildHistoryForBot(entries, botId) {
    const targetId = String(botId || '');
    return entries.slice(-32).map((e) => {
      const body = e.quotePrefix ? `${e.quotePrefix} ${e.text}` : e.text;
      return {
        role: e.role === 'bot' && e.agentId === targetId ? 'assistant' : 'user',
        content: e.role === 'bot' && e.agentId === targetId ? body : `[${e.senderName}] ${body}`,
        at: e.at,
        msgId: e.id, kind: e.role, senderName: e.senderName, senderId: e.senderId,
        ...(e.mode ? { mode: e.mode } : {}),
      };
    });
  }

  function handleHumanMessage({
    groupKey,
    message,
    ownerId = '',
    candidates = [],
    aliasMap = new Map(),
    readInitialHistory = null,
    beforeTurn = null,
    onTimelineEntry = null,
    invokeBot,
    onBotReply,
    onError = console.warn,
  }) {
    const cleanText = String(message?.text || '').trim()
      || String(message?.attachmentTag || '').trim()
      || (Array.isArray(message?.attachments) && message.attachments.length ? '请看看这张图片。' : '');
    if (!cleanText || !Array.isArray(candidates) || candidates.length === 0) return false;

    const state = getState(groupKey);
    const msgId = String(message?.id || '');
    if (msgId) {
      if (state.revokedIds.has(msgId)) return false;
      if (state.seenHumanIds.has(msgId)) return false;
      state.seenHumanIds.add(msgId);
      if (state.seenHumanIds.size > 200) {
        state.seenHumanIds.delete(state.seenHumanIds.values().next().value);
      }
    }

    state.turnVersion += 1;
    const myVersion = state.turnVersion;
    if (msgId) state.pendingVersions.set(msgId, myVersion);
    try { state.activeAbort?.abort(); } catch { /* ignore */ }
    const turnController = new AbortController();
    state.activeAbort = turnController;
    const rawHumanEntry = {
      id: msgId || `h_${Date.now()}_${myVersion}`,
      role: 'human',
      senderId: message?.userId || ownerId || '',
      senderName: message?.senderName || '主人',
      text: cleanText,
      quotePrefix: String(message?.quotePrefix || '').trim(),
      attachments: Array.isArray(message?.attachments)
        ? message.attachments
        : (message?.attachment ? [message.attachment] : []),
      at: Number(message?.at || 0) || Date.now(),
    };

    state.tail = state.tail.catch(() => {}).then(async () => {
      try {
      if (msgId && state.revokedIds.has(msgId)) return;
      if (!state.hydrated) {
        state.hydrated = true;
        try {
          const seed = typeof readInitialHistory === 'function' ? await readInitialHistory() : [];
          if (Array.isArray(seed)) {
            for (const raw of seed) {
              const rawId = String(raw?.id || '');
              if ((msgId && rawId === msgId) || (rawId && state.revokedIds.has(rawId))) continue;
              pushTimeline(state, raw);
            }
          }
        } catch { /* ignore history seed failures */ }
      }
      if (typeof beforeTurn === 'function' && state.turnVersion === myVersion && !(msgId && state.revokedIds.has(msgId))) {
        try { await beforeTurn(state); } catch { /* best-effort pre-turn sync */ }
      }
      if (state.turnVersion !== myVersion || (msgId && state.revokedIds.has(msgId))) return;

      const humanEntry = pushTimeline(state, rawHumanEntry);
      if (!humanEntry) return;
      if (typeof onTimelineEntry === 'function') {
        try { await onTimelineEntry(humanEntry, { candidates }); } catch { /* ignore sync failures */ }
      }
      if (state.turnVersion !== myVersion) return;

      const recentBefore = state.timeline.slice(0, -1);
      const candSet = new Set(candidates.map((c) => String(c?.id || '')).filter(Boolean));
      const lastTurnBots = findLastHumanTurnBotIds(recentBefore, candSet, humanEntry.at);
      const situationalPrimaryIds = findSituationalPrimaryBotIds({
        text: humanEntry.text,
        candidates,
        aliasMap,
        recentEntries: recentBefore,
        storedPrimaryIds: state.primaryBotIds,
        storedAt: state.primaryBotIdsAt,
        nowMs: humanEntry.at,
      });
      const activeTurnBotIds = situationalPrimaryIds.length ? situationalPrimaryIds : lastTurnBots;
      const { isIntimateScene: preliminaryIntimate, addressesAll: preliminaryAll } = detectContextSignals(humanEntry.text, recentBefore, humanEntry.at);
      const hasExplicitPenReentry = !/(?:别|不要|不许|不准|不让|休想|停止|停下|免得)(?:再|接着|继续)?[^，。！？\n]{0,4}(?:插|塞|操|干|顶)/.test(humanEntry.text)
        && /(?<![别不没莫休])(?:再|接着|转而|改|换成).{0,6}(?:插|塞|操|干|顶)/.test(humanEntry.text);
      const hasResumeTurn = /(?<![别不没莫休])(?:继续|再来|还要|再操|再插)/.test(humanEntry.text) && !/(?:别|不要|不许|不准)(?:继续|再来)/.test(humanEntry.text);
      const hasPenExitOnly = (PENETRATION_EXIT_RE.test(humanEntry.text)
        || (INTIMATE_EXIT_SCENE_RE.test(humanEntry.text) && !hasResumeTurn))
        && !hasExplicitPenReentry;
      const isPenetrationTurn = preliminaryIntimate && PENETRATION_ACTION_RE.test(humanEntry.text) && !hasPenExitOnly;
      const queuedNextNow = preliminaryIntimate
        ? findQueuedPenetrationBotId({ text: humanEntry.text, candidates, aliasMap })
        : '';
      const activePenetrationBotId = preliminaryIntimate
        ? findPenetrationTargetId({
            text: humanEntry.text,
            candidates,
            aliasMap,
            recentEntries: recentBefore,
            storedPenetrationId: state.penetrationBotId,
            storedAt: state.penetrationBotIdAt,
            queuedPenetrationId: state.queuedPenetrationBotId,
            queuedAt: state.queuedPenetrationBotIdAt,
            nowMs: humanEntry.at,
          })
        : '';
      const preQuotedBotId = resolveQuotedBotId(message?.quote || null, candidates, aliasMap);
      const activePenScope = (!isPenetrationTurn && activePenetrationBotId)
        ? analyzeOwnerTargetScope({ text: humanEntry.text, botId: activePenetrationBotId, candidates, aliasMap, activeTurnBotIds })
        : null;
      const penDeferredOut = Boolean(
        !isPenetrationTurn &&
        activePenetrationBotId &&
        activePenScope &&
        activePenScope.activeClauses.length === 0 &&
        activePenScope.deferredClauses.length > 0 &&
        preQuotedBotId !== activePenetrationBotId
      );
      if (hasPenExitOnly || !preliminaryIntimate || penDeferredOut) {
        state.penetrationBotId = '';
        state.penetrationBotIdAt = 0;
        state.penetrationHole = '';
        state.penetrationPose = '';
        if (queuedNextNow) {
          state.queuedPenetrationBotId = queuedNextNow;
          state.queuedPenetrationBotIdAt = humanEntry.at;
        } else {
          state.queuedPenetrationBotId = '';
          state.queuedPenetrationBotIdAt = 0;
        }
        if (!preliminaryIntimate) {
          state.primaryBotIds = [];
          state.primaryBotIdsAt = 0;
        }
      } else if (activePenetrationBotId && (isPenetrationTurn || state.penetrationBotId === activePenetrationBotId)) {
        const prevPenBotId = state.penetrationBotId;
        state.penetrationBotId = activePenetrationBotId;
        state.penetrationBotIdAt = humanEntry.at;
        if (isPenetrationTurn || prevPenBotId !== activePenetrationBotId) {
          const penDetails = detectPenetrationBodyDetails(humanEntry.text);
          if (penDetails.hole) state.penetrationHole = penDetails.hole;
          else if (prevPenBotId !== activePenetrationBotId) state.penetrationHole = '';
          if (penDetails.pose) state.penetrationPose = penDetails.pose;
          else if (prevPenBotId !== activePenetrationBotId) state.penetrationPose = '';
        }
        if (isPenetrationTurn && state.queuedPenetrationBotId === activePenetrationBotId) {
          state.queuedPenetrationBotId = '';
          state.queuedPenetrationBotIdAt = 0;
        } else if (queuedNextNow && queuedNextNow !== activePenetrationBotId) {
          state.queuedPenetrationBotId = queuedNextNow;
          state.queuedPenetrationBotIdAt = humanEntry.at;
        }
      } else if (queuedNextNow) {
        state.queuedPenetrationBotId = queuedNextNow;
        state.queuedPenetrationBotIdAt = humanEntry.at;
      }
      const primaryIdsForPlan = (isPenetrationTurn && activePenetrationBotId && !preliminaryAll)
        ? [activePenetrationBotId]
        : (queuedNextNow && !preliminaryAll ? [queuedNextNow] : situationalPrimaryIds);
      const { plan, isIntimateScene, addressesAll } = planSpeakers({
        text: humanEntry.text,
        mentions: message?.mentions || [],
        quote: message?.quote || null,
        candidates,
        aliasMap,
        recentEntries: recentBefore,
        primaryBotIds: primaryIdsForPlan,
        activePenetrationBotId: state.penetrationBotId,
        nowMs: humanEntry.at,
        rng,
      });
      if (addressesAll) {
        state.primaryBotIds = [];
        state.primaryBotIdsAt = 0;
      } else if (isIntimateScene) {
        const directIds = candidates
          .map((c) => String(c?.id || ''))
          .filter((cid) => {
            if (!cid) return false;
            const sc = analyzeOwnerTargetScope({
              text: humanEntry.text,
              botId: cid,
              candidates,
              aliasMap,
              activeTurnBotIds: preQuotedBotId && !addressesAll ? [preQuotedBotId] : activeTurnBotIds,
            });
            return sc.activeClauses.length > 0 && sc.isDirectlyTouchedNow;
          });
        if (directIds.length > 0 && directIds.length < candidates.length) {
          state.primaryBotIds = directIds;
          state.primaryBotIdsAt = humanEntry.at;
        }
      }
      if (!plan.length) return;

      let turnAttachments = Array.isArray(humanEntry.attachments) ? humanEntry.attachments : [];
      if (!turnAttachments.length && IMAGE_FOLLOWUP_RE.test(humanEntry.text)) {
        for (let i = recentBefore.length - 1; i >= 0; i -= 1) {
          const prev = recentBefore[i];
          if (!prev || prev.role !== 'human') continue;
          const prevAt = Number(prev.at || prev.ts || 0);
          if (prevAt > 0 && humanEntry.at > 0 && (humanEntry.at - prevAt) > IMAGE_FOLLOWUP_WINDOW_MS) break;
          if (Array.isArray(prev.attachments) && prev.attachments.length > 0) {
            turnAttachments = prev.attachments;
            break;
          }
        }
      }

      const turnMaxReplies = isIntimateScene ? Math.min(maxTotalRepliesPerTurn, 4) : maxTotalRepliesPerTurn;
      const turnMaxBotHops = maxBotHops;
      const closed=closeTurn.test(humanEntry.text) || /先停|停一停|别吵|不要回|别出声|不要说|先别说|只跟|只和|单独|不想聊|别再|先不聊|先不说|别打岔/.test(humanEntry.text);
      const muted=replyLimits(humanEntry.text,candidates,aliasMap);
      const excluded=id=>muted(id)||analyzeOwnerTargetScope({text:humanEntry.text,botId:id,candidates,aliasMap,activeTurnBotIds}).standBack;
      let idleTried=false;
      const attempted=new Set();
      const quotedBotId = resolveQuotedBotId(message?.quote || null, candidates, aliasMap);
      const quotedBotName = quotedBotId ? (candidates.find((c) => String(c?.id || '') === quotedBotId)?.name || '') : '';
      const ownerDisplayLine = humanEntry.quotePrefix ? `${humanEntry.quotePrefix} ${humanEntry.text}` : humanEntry.text;
      let repliesSent = 0;
      let botHops = 0;
      const occupiedActs = new Map();
      let lastBubbleSentAt = 0;
      let pendingTailSend = Promise.resolve();
      const flushTail = async () => {
        try { await pendingTailSend; } catch { /* ignore tail send errors */ }
      };
      const spokenCounts = new Map();
      const queue = plan.filter(step=>!muted(step.id)).map((step) => ({
        ...step,
        isFollowUp: false,
        triggerSenderName: humanEntry.senderName,
        triggerText: humanEntry.text,
      }));

      while (repliesSent < turnMaxReplies) {
        if (!queue.length) {
          if (!idleFollowMs || turnAttachments?.length || humanEntry.attachments?.length || plan[0]?.reason==='request-answer' || idleTried || !repliesSent || closed || quotedBotId || message?.mentions?.length ||
              botHops>=turnMaxBotHops || state.turnVersion!==myVersion || Date.now()-(state.lastIdle||0)<90000 ||
              /只跟|只和|单独|别吵|别出声|不要回|不许|别来|就你|你俩|你们俩/.test(humanEntry.text)) break;
          const last=state.timeline.at(-1);
          const opts=candidates.filter(c=>c.id!==last?.agentId && !excluded(c.id) && !attempted.has(c.id));
          if (!opts.length || last?.role!=='bot' || closeTurn.test(last.text) || rng()>=0.42) break;
          idleTried=true;
          const next=shuffle(opts,rng)[0];
          await flushTail();
          if(turnController.signal.aborted || closeTurn.test(last.text))break;
          await new Promise(resolve=>{
            const done=()=>{clearTimeout(timer);turnController.signal.removeEventListener('abort',done);resolve()};
            const timer=setTimeout(done,idleFollowMs);
            turnController.signal.addEventListener('abort',done,{once:true});
          });
          if(state.turnVersion!==myVersion || turnController.signal.aborted || state.timeline.at(-1)!==last ||
             Date.now()-last.at>45000 || !state.timeline.includes(humanEntry)) break;
          state.lastIdle=Date.now();
          queue.push({id:next.id,reason:'idle-follow',allowSilent:true,triggerSenderName:last.senderName,triggerText:last.text});
        }
        if (state.turnVersion !== myVersion) break;
        const step = queue.shift();
        attempted.add(step.id);
        step.turnValid=()=>state.turnVersion===myVersion && !turnController.signal.aborted;
        const maxPerBot = step.isFollowUp ? 2 : (isIntimateScene ? 1 : 2);
        if ((spokenCounts.get(step.id) || 0) >= maxPerBot) continue;

        // Split timeline[:-1] into history and timeline[-1] into the live current trigger.
        const currentEntry = repliesSent === 0
          ? humanEntry
          : (state.timeline[state.timeline.length - 1] || humanEntry);
        const priorEntries = state.timeline.slice(0, -1);
        const groupHistory = buildHistoryForBot(priorEntries, step.id);
        const currentSenderIsOwner = currentEntry.role === 'human';
        const isFirstReplyToHuman = currentSenderIsOwner && !step.isFollowUp;
        const targetScope = isIntimateScene
          ? analyzeOwnerTargetScope({
              text: humanEntry.text,
              botId: step.id,
              candidates,
              aliasMap,
              activeTurnBotIds: preQuotedBotId && !addressesAll ? [preQuotedBotId] : activeTurnBotIds,
            })
          : null;
        const keepPenetratedTouch = Boolean(preliminaryIntimate && activePenetrationBotId && step.id === activePenetrationBotId && !hasPenExitOnly);
        if (targetScope && activePenetrationBotId) {
          const penName = candidates.find((c) => String(c?.id || '') === activePenetrationBotId)?.name || activePenetrationBotId;
          const holeLabel = state.penetrationHole === 'anal' ? '后庭（屁眼）' : '小穴/骚穴';
          if (step.id !== activePenetrationBotId && (isPenetrationTurn || isVerbalSpeculativeClause(humanEntry.text) || !targetScope.isDirectlyTouchedNow)) {
            targetScope.isDirectlyTouchedNow = false;
            targetScope.scopedOwnerText = '';
            targetScope.targetStateHint = `【当前物理位置明确】主人此刻下身正在抽插/进入的是 ${penName}，没有在插你！你此刻是在旁边配合/帮手或自己抚慰，严禁把自己写成正在被插、内壁痉挛、喊“太深了/顶穿我”、被顶到底或被操高潮！`;
          } else if (keepPenetratedTouch) {
            targetScope.isDirectlyTouchedNow = true;
            if (isPenetrationTurn) {
              targetScope.scopedOwnerText = humanEntry.text;
            } else if (!/(?:口交|含着|含住|帮我口|用嘴|吹|舔肉棒|舔鸡巴)/.test(humanEntry.text)) {
              const poseNote = state.penetrationPose === 'rear' ? '（保持后入姿势）' : '';
              targetScope.targetStateHint = `【当前体位锁定】主人此刻下身还插在你${holeLabel}里${poseNote}，并没有拔出来也没叫你用嘴口交！顺着身体还在被顶着/插着的感觉接话，严禁自己瞬移成跪在地上含住肉棒口交！`;
            }
          }
        }

        let quoteTargetHint = '';
        if (quotedBotId && quotedBotName && !addressesAll) {
          const stepCand = candidates.find((c) => String(c?.id || '') === step.id);
          const explicitlyNamedSelf = Boolean(stepCand && findClauseTargets(humanEntry.text, [stepCand], aliasMap).length > 0);
          if (step.id === quotedBotId) {
            quoteTargetHint = `【引用对象明确】主人刚引用了你的消息，这句话是在直接对着你（${quotedBotName}）说，自然承接回应。`;
          } else if (keepPenetratedTouch) {
            quoteTargetHint = `【身体位置与引用对象明确】主人此刻下身还在你体内/刚插着你，只是转头引用并回复旁边的 ${quotedBotName}，这句话是对 ${quotedBotName} 说的。绝不要误以为“主人还没找上你”或“你还在干等被插”；如无必要插话保持沉默即可，若说话也只承接你已经在被主人操弄的身体状态。`;
          } else if (!explicitlyNamedSelf) {
            if (targetScope && targetScope.activeClauses.length === 0) {
              targetScope.isDirectlyTouchedNow = false;
              targetScope.scopedOwnerText = '';
            }
            quoteTargetHint = `【引用对象明确】主人刚才引用了 ${quotedBotName} 的消息，这句话是对 ${quotedBotName} 说的（不是在叫你或对你做这个动作）！你是在旁边听着/看热闹/吃醋搭茬的，绝不要当成主人正在叫你、抱你或对你说话。`;
          }
        }

        let groupTurnHint = '';
        if(!recentBefore.length && /有什么想法|有什么主意|怎么看/.test(humanEntry.text)){
          groupTurnHint='从你自己感兴趣的事提个具体建议。这里还没有之前的讨论，别引用不存在的提议。';
        } else if(step.reason==='idle-follow'){
          groupTurnHint='稍停后你想到一个新点子，可以直接接伙伴的话、打趣或谈自己的打算。用纯台词，不编造查过资料或做过的事。没有新内容就输出 [沉默]。';
        } else if(step.reason==='request-answer'){
          groupTurnHint='刚才你向对方提了请求，这句是答复你。分清答应以后做和已经做了。';
        } else if (step.isFollowUp && isIntimateScene) {
          groupTurnHint = `【成员互动】刚才 ${step.triggerSenderName} 提到了你，先接她的话，聊聊你自己的看法或反问她，能用台词就省掉动作。`;
        } else if (step.isFollowUp) {
          groupTurnHint = `【成员接话】刚才 ${step.triggerSenderName} 提到了你，直接跟她聊，可以抛个新想法，别复述。`;
        } else if (step.reason === 'deferred-mention') {
          groupTurnHint = `【等待预告】主人（${humanEntry.senderName}）刚才只是口头安抚或预告后面再来，此刻手和下身不在你身上；顺着在旁边等/看的姿态吃醋撒娇或搭把手一句（35～70 字，绝不写被插/被顶/高潮）。`;
        } else if (step.reason === 'scene-rejoin') {
          groupTurnHint = `【主动切入】前面一直在旁边看，接同伴的话说个自己的想法，别重复她们的动作。`;
        } else if (step.reason === 'third-person-react') {
          groupTurnHint = `【吃醋反应】主人（${humanEntry.senderName}）当面提了另一位成员，顺着当下画面自然表态、吃醋或插手互动（40～75 字）。`;
        } else if (step.allowSilent && isIntimateScene) {
          groupTurnHint = `【亲密接话判断】前面已有成员接话；若主人本轮只跟另几人互动、完全没叫你，优先只输出 [沉默]（不写心声）；真要吃醋小声吐槽也只准口头说话，严禁凭空写有人舔/摸你或再重复自慰抠弄喊失禁喷水。`;
        } else if (step.allowSilent) {
          groupTurnHint = `【群聊插话判断】前面已有成员接话，有顺着主人最新状态想接的话或吐槽就回 1～2 句（15～65 字，不复述解说前面成员的话，不跟着追问或催促，绝不回空泛的“……好/……嗯”）；若刚那句只跟别人互动、你没必要插话，只输出 [沉默]（不写心声）。`;
        } else if (isIntimateScene) {
          groupTurnHint = '【顺序承接】记得自己的位置和刚才答应的事。可以接姐妹的话、谈自己的想法或只说一句台词。';
        } else {
          groupTurnHint = '【群聊短回】按自己的兴趣接话，可以提议、聊新细节或问同伴，别排队重复回答。';
        }
        if(step.isFollowUp && step.triggerText && step.triggerText!==currentEntry.text && state.timeline.some(e=>e.role==='bot' && e.text===step.triggerText)){
          groupTurnHint+='\n刚才点到你的原话（仅作引用）：'+JSON.stringify(step.triggerText.slice(0,90));
        }
        if (targetScope?.targetStateHint) {
          groupTurnHint = `${targetScope.targetStateHint}${groupTurnHint ? '\n' + groupTurnHint : ''}`;
        }
        if (quoteTargetHint) {
          groupTurnHint = `${quoteTargetHint}${groupTurnHint ? '\n' + groupTurnHint : ''}`;
        }
        if (!isFirstReplyToHuman && currentEntry.role === 'bot') {
          const stepSelfName = candidates.find((c) => String(c?.id || '') === step.id)?.name || '本角色';
          const perspGuard = `你自己是 ${stepSelfName}，绝不要代入 ${currentEntry.senderName} 的视角或照搬她说的“她们/别人”（她说的“她们”可能正是指包括你在内的其他成员），站在你自己立场自然接话。`;
          const shortTurnAnchor = ownerDisplayLine.length <= 28
            ? '紧跟前几条正在进行的事和自己刚才的角色分工继续接下去，不要突然跳回旧话题。'
            : '';
          if (isIntimateScene) {
            groupTurnHint += `\n【场景锚点】主人（${humanEntry.senderName}）本轮发起：「${ownerDisplayLine.slice(0, 140)}」，刚才 ${currentEntry.senderName} 已发上句；结合两者自然接下去（可兼顾回应主人与互怼/配合 ${currentEntry.senderName}），不照抄她的台词。`;
            const activeOcc = [];
            for (const [actKey, info] of occupiedActs.entries()) {
              if (!info || info.botId === step.id) continue;
              const actLabel = actKey === 'oral' ? '正在用嘴含住/舔吸肉棒' : (actKey === 'foot' ? '正在用脚踩蹭/足交' : '正在乳交挤蹭');
              activeOcc.push(`${info.name} ${actLabel}`);
            }
            if (activeOcc.length > 0) {
              groupTurnHint += `\n【本轮部位已占用】${activeOcc.join('、')}。主人只有一根肉棒，你绝不要抢去用嘴/同一部位做重复侍奉或照搬对方刚才的动词，改以语言调侃、贴身轻抚别处或从旁配合！`;
            }
          } else if (step.isFollowUp) {
            groupTurnHint += `\n提示：话题由主人「${ownerDisplayLine.slice(0, 130)}」引出，刚才 ${currentEntry.senderName} 提到了你（或提到包括你在内的群体）；${perspGuard}${shortTurnAnchor}`;
          } else {
            groupTurnHint += `\n提示：话题是主人说的「${ownerDisplayLine.slice(0, 130)}」，刚才 ${currentEntry.senderName} 接了上句；${perspGuard}${shortTurnAnchor}`;
          }
        }

        if (isIntimateScene) {
          const recentClimaxEntry = [...state.timeline]
            .reverse()
            .slice(0, 6)
            .find((e) => e && e.role === 'bot' && e.agentId !== step.id && /(?:喷水|潮吹|失禁|高潮|要去了|脑子.*白)/.test(String(e.text || '')));
          if (recentClimaxEntry?.senderName) {
            groupTurnHint += `\n【最近画面归属】刚才高潮或喷水的是 ${recentClimaxEntry.senderName}，别把她的反应张冠李戴说成别的姐妹。`;
          }
        }
        let res = null;
        const promptBody = currentEntry.quotePrefix
          ? `${currentEntry.quotePrefix} ${currentEntry.text}`
          : currentEntry.text;
        try {
          res = await invokeBot(step, {
            groupHistory,
            currentPromptText: promptBody,
            currentSenderName: currentEntry.senderName,
            currentSenderIsOwner,
            fromBot: currentEntry.role === 'bot',
            currentMessageId: currentEntry.id,
            rootOwnerText: humanEntry.text,
            turnAttachments,
            scopedOwnerText: targetScope ? targetScope.scopedOwnerText : undefined,
            isDirectlyTouchedNow: targetScope ? targetScope.isDirectlyTouchedNow : undefined,
            ongoingPenetrationHole: keepPenetratedTouch ? (state.penetrationHole || '') : '',
            ongoingPenetrationPose: keepPenetratedTouch ? (state.penetrationPose || '') : '',
            isIntimateScene,
            groupTurnHint,
            signal: turnController.signal,
            canCommit: () => state.turnVersion === myVersion,
          });
        } catch (error) {
          if (turnController.signal.aborted || state.turnVersion !== myVersion) break;
          onError('[private-group] bot invoke failed:', step.id, error?.message || error);
          continue;
        }

        if (state.turnVersion !== myVersion || res?.superseded) break;

        const replyText = String(res?.text || '').trim();
        if (!res || res.silent || !replyText || SILENT_REPLY_RE.test(replyText)) continue;

        if(step.reason==='idle-follow' && state.timeline.slice(-5).some(e=>e.role==='bot' && e.text.trim()===replyText))continue;
        const sisterName = candidates.find((c) => c.id === step.id)?.name || '';
        const bubbles = splitPrivateGroupBubbles(replyText, {
          sisterName,
          isIntimate: isIntimateScene,
          allowMulti: step.reason!=='idle-follow',
          allowThree: queue.length === 0 || isFirstReplyToHuman,
          rng,
        }).filter((b) => {
          const t = String(b?.text || '').trim();
          return t && !SILENT_REPLY_RE.test(t);
        });
        if (!bubbles.length) continue;

        await flushTail();
        if (state.turnVersion !== myVersion) break;

        if (repliesSent > 0 && lastBubbleSentAt > 0 && maxDelayMs > 0) {
          const targetGap = minDelayMs + rng() * Math.max(0, maxDelayMs - minDelayMs);
          const elapsed = Date.now() - lastBubbleSentAt;
          if (elapsed < targetGap) {
            await effectiveSleep(Math.min(maxDelayMs, Math.round(targetGap - elapsed)));
            if (state.turnVersion !== myVersion) break;
          }
        }

        let published0 = null;
        const b0Text = String(bubbles[0]?.text || '').trim();
        try {
          published0 = await onBotReply(step, { ...res, text: b0Text });
        } catch (error) {
          onError('[private-group] publish failed:', step.id, error?.message || error);
        }
        if (!published0) continue;

        lastBubbleSentAt = Date.now();
        const cur0Text = published0.text || b0Text;
        const entry0 = pushTimeline(state, {
          id: published0.id || `b_${Date.now()}_${step.id}_0`,
          role: 'bot',
          senderId: ownerId,
          agentId: step.id,
          senderName: published0.senderName || step.id,
          text: cur0Text,
          at: Number(published0.at || 0) || Date.now(),
          mode: published0.mode || (isIntimateScene ? 'intimate' : 'everyday'),
        });
        if (entry0 && typeof onTimelineEntry === 'function') {
          try { await onTimelineEntry(entry0, { candidates }); } catch { /* ignore sync failures */ }
        }

        const spokenSenderName = entry0?.senderName || published0.senderName || sisterName || step.id;
        const plannedTail = [];
        for (let bIdx = 1; bIdx < bubbles.length; bIdx += 1) {
          const bText = String(bubbles[bIdx]?.text || '').trim();
          const pendingId = `pending_${myVersion}_${repliesSent}_${step.id}_${bIdx}`;
          const pendingEntry = pushTimeline(state, {
            id: pendingId,
            role: 'bot',
            senderId: ownerId,
            agentId: step.id,
            senderName: spokenSenderName,
            text: bText,
            at: (Number(published0.at || 0) || Date.now()) + bIdx,
            mode: published0.mode || (isIntimateScene ? 'intimate' : 'everyday'),
          });
          plannedTail.push({ bIdx, bText, delayMs: bubbles[bIdx]?.delayMs, pendingId, entry: pendingEntry });
        }

        if (plannedTail.length > 0) {
          const dropPendingIds = (idsToDrop) => {
            if (!idsToDrop.length) return;
            const dropSet = new Set(idsToDrop);
            state.timeline = state.timeline.filter((item) => !dropSet.has(item.id));
          };
          pendingTailSend = flushTail().then(async () => {
            for (let k = 0; k < plannedTail.length; k += 1) {
              const tailItem = plannedTail[k];
              if (state.turnVersion !== myVersion) {
                dropPendingIds(plannedTail.slice(k).map((x) => x.pendingId));
                break;
              }
              const rawDelay = Number(tailItem.delayMs) || 520;
              const bubbleWaitMs = Math.max(320, Math.min(720, rawDelay));
              await effectiveSleep(bubbleWaitMs);
              if (state.turnVersion !== myVersion) {
                dropPendingIds(plannedTail.slice(k).map((x) => x.pendingId));
                break;
              }
              let pub = null;
              try {
                pub = await onBotReply(step, {
                  ...res,
                  msgId: res?.msgId ? `${res.msgId}_${tailItem.bIdx}` : '',
                  text: tailItem.bText,
                  innerThought: '',
                });
              } catch (error) {
                onError('[private-group] publish failed:', step.id, error?.message || error);
                dropPendingIds([tailItem.pendingId]);
                continue;
              }
              if (!pub) {
                dropPendingIds([tailItem.pendingId]);
                continue;
              }
              lastBubbleSentAt = Date.now();
              if (tailItem.entry) {
                tailItem.entry.id = pub.id || `b_${Date.now()}_${step.id}_${tailItem.bIdx}`;
                tailItem.entry.text = pub.text || tailItem.bText;
                tailItem.entry.at = Number(pub.at || 0) || Date.now();
                tailItem.entry.senderName = pub.senderName || tailItem.entry.senderName;
                if (typeof onTimelineEntry === 'function') {
                  try { await onTimelineEntry(tailItem.entry, { candidates }); } catch { /* ignore sync failures */ }
                }
              }
            }
          });
        }

        repliesSent += 1;
        spokenCounts.set(step.id, (spokenCounts.get(step.id) || 0) + 1);

        const combinedReply = bubbles.map((b) => String(b?.text || '').trim()).filter(Boolean).join('\n');
        if (isIntimateScene && combinedReply) {
          if (/(?:张开嘴|含住|含进|用嘴|吞吐|口交|深喉|吸出来)/.test(combinedReply) && !occupiedActs.has('oral')) {
            occupiedActs.set('oral', { botId: step.id, name: spokenSenderName });
          } else if (/(?:用脚|小脚踩|脚尖|踩在|足交)/.test(combinedReply) && !occupiedActs.has('foot')) {
            occupiedActs.set('foot', { botId: step.id, name: spokenSenderName });
          } else if (/(?:乳交|双乳|奶子.{0,6}夹|胸口.{0,6}夹)/.test(combinedReply) && !occupiedActs.has('paizuri')) {
            occupiedActs.set('paizuri', { botId: step.id, name: spokenSenderName });
          }
        }
        if (!closed && !idleTried && botHops < turnMaxBotHops && repliesSent < turnMaxReplies) {
          const unspokenIds = candidates
            .map((c) => String(c?.id || ''))
            .filter((cid) => cid && cid !== step.id && (spokenCounts.get(cid) || 0) === 0);
          const { explicit, collective } = findBotFollowUpDetails(
            combinedReply,
            step.id,
            candidates,
            aliasMap,
            { unspokenIds, rng },
          );
          const scheduleFollowUp = (tid, allowSpoken) => {
            const count = spokenCounts.get(tid) || 0;
            if (isIntimateScene && count > 0 && (!allowSpoken || !/[？?]/.test(combinedReply) || unspokenIds.length === 0)) return;
            if (botHops >= turnMaxBotHops || (count && queue.length>0 && !/[？?]/.test(combinedReply) && !combinedReply.includes('你'))) return;
            if (!allowSpoken && count > 0) return;
            if (count>=2 || closeTurn.test(combinedReply) || excluded(tid)) return;
            if(count && !/[?？]|你呢|你来|怎么看|轮到你|你说|你猜|交给你|帮我|一起吧|别笑|快看|等你/.test(combinedReply)
               && !((combinedReply.includes('姐姐') || /[一二三大小]姐|妹妹/.test(combinedReply)) && /你|咱|我们|别|还|也/.test(combinedReply))
               && !combinedReply.replace(/^[（(][^）)]*[）)]/,'').trim().startsWith(candidates.find(c=>c.id===tid)?.name+'，'))return;
            const queued = queue.find((q) => q.id === tid);
            if (queued) {
              if (queued.isFollowUp || queued.reason==='request-answer')return;
              queued.allowSilent = false;
              queued.isFollowUp = true;
              queued.triggerSenderName = spokenSenderName;
              queued.triggerText = combinedReply;
              botHops += 1;
            } else {
              queue.push({
                id: tid,
                reason: 'bot-followup',
                allowSilent: false,
                isFollowUp: true,
                triggerSenderName: spokenSenderName,
                triggerText: combinedReply,
              });
              botHops += 1;
            }
          };
          for (const tid of explicit) scheduleFollowUp(tid, true);
          for (const tid of collective) scheduleFollowUp(tid, false);
        }
      }
      await flushTail();
      } finally {
        if(msgId && state.pendingVersions.get(msgId)===myVersion)state.pendingVersions.delete(msgId);
        if (state.activeAbort === turnController) state.activeAbort = null;
      }
    });

    return true;
  }

  function handleRevokeMessage(groupKey, messageId) {
    const rid = String(messageId || '').trim();
    if (!rid) return false;
    const state = groups.get(String(groupKey || ''));
    if (!state) return false;
    state.revokedIds.add(rid);
    if (state.revokedIds.size > 200) {
      state.revokedIds.delete(state.revokedIds.values().next().value);
    }
    const idx = state.timeline.findIndex((e) => e && String(e.id || '') === rid);
    let lastHumanIdx = -1;
    for (let i = state.timeline.length - 1; i >= 0; i -= 1) {
      if (state.timeline[i]?.role === 'human') {
        lastHumanIdx = i;
        break;
      }
    }
    const wasLatestHuman = idx >= 0 && idx === lastHumanIdx;
    const pendingVer = state.pendingVersions.get(rid);
    state.pendingVersions.delete(rid);
    const wasPendingLatest = pendingVer != null && pendingVer === state.turnVersion;
    let changed = false;
    if (idx >= 0) {
      state.timeline = state.timeline.filter((e) => !e || String(e.id || '') !== rid);
      changed = true;
    }
    if (state.seenHumanIds.delete(rid) || pendingVer != null) changed = true;
    if (wasLatestHuman || wasPendingLatest || (idx>lastHumanIdx && lastHumanIdx>=0 && state.activeAbort)) {
      state.turnVersion += 1;
      try { state.activeAbort?.abort(); } catch { /* ignore */ }
      state.activeAbort = null;
      state.penetrationBotId = '';
      state.penetrationBotIdAt = 0;
      state.primaryBotIds = [];
      state.primaryBotIdsAt = 0;
    }
    return changed;
  }

  function runProactiveGroupBurst({
    groupKey,
    ownerId = '',
    candidates = [],
    reason = 'chatter',
    isReturnPhase = false,
    elapsedMs = 0,
    lastStarterId = '',
    maxDurationMs = 5 * 60 * 1000,
    wrapThresholdMs = 3.6 * 60 * 1000,
    minHopDelayMs = 35 * 1000,
    maxHopDelayMs = 55 * 1000,
    readInitialHistory = null,
    onVerifyReady = null,
    onTimelineEntry = null,
    onPublished = null,
    onBurstComplete = null,
    invokeBot,
    onBotReply,
    nowFn = Date.now,
    onError = console.warn,
  }) {
    if (!Array.isArray(candidates) || candidates.length < 2) return Promise.resolve(false);
    const state = getState(groupKey);
    if (state.activeAbort) return Promise.resolve(false);
    const entryVersion = state.turnVersion;

    const abortableSleep = (ms, signal) => {
      if (ms <= 0 || signal.aborted) return Promise.resolve();
      if (typeof sleep === 'function') {
        return new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', finish);
            resolve();
          };
          signal.addEventListener('abort', finish, { once: true });
          Promise.resolve(sleep(ms)).then(finish, finish);
        });
      }
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
      });
    };

    const p = state.tail.catch(() => {}).then(async () => {
      if (state.turnVersion !== entryVersion) return false;
      const turnController = new AbortController();
      state.activeAbort = turnController;
      let sentCount = 0;
      let starterId = '';
      let abortedByOwner = false;

      try {
        if (!state.hydrated) {
          state.hydrated = true;
          try {
            const seed = typeof readInitialHistory === 'function' ? await readInitialHistory() : [];
            if (Array.isArray(seed)) {
              for (const raw of seed.slice(-24)) pushTimeline(state, raw);
            }
          } catch { /* ignore seed error */ }
        }
        if (state.turnVersion !== entryVersion || turnController.signal.aborted) {
          abortedByOwner = true;
          return false;
        }
        if (typeof onVerifyReady === 'function' && !onVerifyReady(state)) {
          return false;
        }

        const startedAt = nowFn();
        const deadlineAt = startedAt + Math.max(30 * 1000, maxDurationMs);
        const plannedHops = reason === 'milestone'
          ? (rng() < 0.45 ? 3 : 2)
          : (rng() < 0.45 ? 3 : 2);
        const starterPool = candidates.filter((c) => String(c.id) !== String(lastStarterId || ''));
        const starter = shuffle(starterPool.length ? starterPool : candidates, rng)[0];
        starterId = String(starter?.id || '');
        if (!starterId) return false;

        let lastSpeakerId = '';
        const elapsedMins = Math.max(1, Math.round((Number(elapsedMs) || 0) / 60000));

        for (let hop = 0; hop < plannedHops; hop += 1) {
          if (state.turnVersion !== entryVersion || turnController.signal.aborted) {
            abortedByOwner = true;
            break;
          }
          if (hop > 0) {
            const rawGap = minHopDelayMs + rng() * Math.max(0, maxHopDelayMs - minHopDelayMs);
            const roomLeft = deadlineAt - nowFn() - 20 * 1000;
            if (roomLeft <= 0) break;
            const waitMs = Math.min(Math.round(rawGap), roomLeft);
            await abortableSleep(waitMs, turnController.signal);
            if (state.turnVersion !== entryVersion || turnController.signal.aborted) {
              abortedByOwner = true;
              break;
            }
          }

          const now = nowFn();
          const remaining = deadlineAt - now;
          if (remaining <= 10 * 1000) break;
          const wrapCutoffMs = Math.max(85 * 1000, minHopDelayMs + 55 * 1000);
          const isWrapUp = (hop >= plannedHops - 1)
            || (now - startedAt) >= wrapThresholdMs
            || remaining <= wrapCutoffMs;

          let stepCand = starter;
          if (hop > 0) {
            const followPool = candidates.filter((c) => String(c.id) !== lastSpeakerId);
            stepCand = shuffle(followPool.length ? followPool : candidates, rng)[0];
          }
          const step = {
            id: stepCand.id,
            name: stepCand.name,
            reason: isWrapUp ? 'proactive-wrap' : (reason === 'milestone' ? 'proactive-milestone' : 'proactive-chatter'),
            allowSilent: false,
            isFollowUp: hop > 0,
            turnValid: () => state.turnVersion === entryVersion && !turnController.signal.aborted,
          };

          const isStarterHop = hop === 0;
          const lastEntry = state.timeline[state.timeline.length - 1] || null;
          const priorEntries = isStarterHop
            ? (reason === 'chatter' ? state.timeline.slice(-3) : state.timeline.slice())
            : state.timeline.slice(0, -1);
          const groupHistory = buildHistoryForBot(priorEntries, step.id);

          let currentPromptText = '';
          let currentSenderName = '系统时间线';
          let fromBot = false;
          if (isStarterHop || !lastEntry) {
            currentPromptText = reason === 'milestone'
              ? `（距上次群里说话已过去约 ${elapsedMins} 分钟，群主此刻还没发言。请由 ${step.name} 先在群里自然发一条近况动态：顺着之前约定的去向/事情往下推进进度${isReturnPhase ? '（此刻时间已够久，适合说起买完/忙完正准备回来或刚到家收尾）' : '（说说路上的小事、到了哪儿或刚买到什么）'}；1-2 句短话，口语自然，不要编造没提过的大事）`
              : `（现在群里安静了约 ${elapsedMins} 分钟，群主暂未回消息。请由 ${step.name} 另起一个新鲜、轻松的当下小话头跟姐妹随口聊 1-2 句——只用纯说话提起手边真实的小念头、想吃喝的东西或此刻温度/时间感受；严禁假装发了视频/图片让姐妹“快看”，严禁编造家里养的猫或妈妈爸爸等没出现过的设定，也别把几十分钟前早聊完的旧话当成刚说完来接，更别提前说“先去忙/晚点聊”）`;
          } else {
            currentSenderName = lastEntry.senderName;
            fromBot = lastEntry.role === 'bot';
            currentPromptText = lastEntry.quotePrefix
              ? `${lastEntry.quotePrefix} ${lastEntry.text}`
              : lastEntry.text;
          }

          const groupTurnHint = isWrapUp
            ? '【本轮闲聊收尾一句（群主暂未回复）】先温和顺着刚才那句回应完，再自然带一句“我先去忙点别的/先回屋收拾/晚点再聊”之类的轻松收尾，让这轮对话自然落停；不要仓促硬断，也不要再抛出需要姐妹继续追问的新问题'
            : (reason === 'milestone' && isStarterHop
              ? `【时间线推进（${isReturnPhase ? '回程收尾阶段' : '中途进展阶段'}）】只按真实过去的时间推进进度，1-2 句短白话`
              : '【姐妹轻度互聊】顺着上一句轻松回 1-2 句短话即可，口语自然，别长篇描写，也先别抢着说“先去忙/晚点再聊”提前撤退');

          let res = null;
          try {
            res = await invokeBot(step, {
              groupHistory,
              currentPromptText,
              currentSenderName,
              currentSenderIsOwner: false,
              fromBot,
              proactiveGroupTurn: true,
              skipUserRecord: isStarterHop || !lastEntry,
              currentMessageId: !isStarterHop && lastEntry ? lastEntry.id : `proactive_${startedAt}_${hop}`,
              rootOwnerText: '',
              turnAttachments: [],
              isIntimateScene: false,
              groupTurnHint,
              signal: turnController.signal,
              canCommit: () => state.turnVersion === entryVersion && !turnController.signal.aborted,
            });
          } catch (error) {
            if (turnController.signal.aborted || state.turnVersion !== entryVersion) {
              abortedByOwner = true;
              break;
            }
            onError('[private-group] proactive invoke failed:', step.id, error?.message || error);
            continue;
          }

          if (state.turnVersion !== entryVersion || turnController.signal.aborted || res?.superseded) {
            abortedByOwner = true;
            break;
          }

          const replyText = String(res?.text || '').trim();
          if (!res || res.silent || !replyText || SILENT_REPLY_RE.test(replyText)) continue;

          const sisterName = candidates.find((c) => c.id === step.id)?.name || '';
          const bubbles = splitPrivateGroupBubbles(replyText, {
            sisterName,
            isIntimate: false,
            allowMulti: false,
            allowThree: false,
            rng,
          }).filter((b) => {
            const t = String(b?.text || '').trim();
            return t && !SILENT_REPLY_RE.test(t);
          });
          const b0Text = String(bubbles[0]?.text || replyText).trim();
          if (!b0Text) continue;

          let published = null;
          try {
            published = await onBotReply(step, { ...res, text: b0Text });
          } catch (error) {
            onError('[private-group] proactive publish failed:', step.id, error?.message || error);
          }
          if (!published) continue;

          sentCount += 1;
          lastSpeakerId = String(step.id);
          const entry = pushTimeline(state, {
            id: published.id || `pg_${Date.now()}_${step.id}_${hop}`,
            role: 'bot',
            senderId: ownerId,
            agentId: step.id,
            senderName: published.senderName || step.name || step.id,
            text: published.text || b0Text,
            at: Number(published.at || 0) || nowFn(),
            mode: 'everyday',
          });
          if (entry && typeof onTimelineEntry === 'function') {
            try { await onTimelineEntry(entry, { candidates }); } catch { /* ignore sync */ }
          }
          if (entry && typeof onPublished === 'function') {
            try { await onPublished(entry, { hop, isWrapUp, reason, isStarterHop }); } catch { /* ignore */ }
          }
          if (isWrapUp) break;
        }
        return sentCount > 0;
      } finally {
        if (state.activeAbort === turnController) state.activeAbort = null;
        if (typeof onBurstComplete === 'function') {
          try {
            await onBurstComplete({
              reason,
              aborted: abortedByOwner,
              sentCount,
              starterId,
            });
          } catch { /* ignore */ }
        }
      }
    });
    state.tail = p.catch(() => {});
    return p;
  }

  return {
    handleHumanMessage,
    handleRevokeMessage,
    runProactiveGroupBurst,
    getState,
  };
}
