const ACTION_ASIDE = /[（(](?:(?:轻轻|慢慢|悄悄|小声|顺手|伸手|噗地)?(?:把|蹲|低头|抬头|歪头|眨|点头|摇头|脸红|拍|递|笑出声|耳朵抖|凑过去|推了推|走过去))[^（）()\r\n]{0,32}[）)]/gu;
const PERSONAL_JAB = /^(?:(?:哥哥|哥)[，,\s]*)?(?:你(?:好|真|也太|怎么这么)?(?:笨|蠢)(?:啊|呀|了|得可以)?|你这种人就是.{1,16}|(?:哥哥|哥|你)(?:就)?是这(?:副)?德[性行]|自己(?:找不着|弄错了|搞错了)还(?:在这儿|在这|来)?现眼|(?:笨|蠢)(?:得可以|死了)?|活该)[啊呀啦呗～~…!！。，,；;\s]*$/u;
const STOCK_ACKNOWLEDGEMENT = /^(?:我(?:懂|明白)(?:那种|这种)感觉|我(?:能|可以)?理解你的感受|这(?:句|句话|话)我(?:接住|收下)了)[啊呀啦呢～~…!！。，,；;\s]*$/u;
const STOCK_RECEIPT = /^(?:哥哥|哥)?[，,、 ～~]*(?:你(?:说的|的)?)?这(?:句|句话|话)(?:我)?(?:得|要|会|想)?(?:好好|认真|稳稳)?(?:接住|收下)[了啊呀呢啦 ～~]*[。！!，,；;\r\n]+/u;
const NARRATED_MIRROR = /^(?:这也是我(?:呀|啊|啦)?|我也(?:是|这样)|(?:小柚|桐子|椿花)也这样)[，,！!。\s]+/u;
const SELF_REPORT = /^(?:我|小柚|桐子|椿花)(?:(?:刚刚|刚才|刚|也|今天|这(?:一整)?天|上次|以前|之前|才|一直|把)*)/u;
const SHARED_PAST_EVENT = /((?:上次|那天|那次|当时|以前|去年|前天|昨天))(?:我们|咱们|我俩|我跟你|你和我)?(?:一起|一块儿?)([拍照看去玩吃聊逛做听])/gu;
const CHAT_HTML_TAG = /<\/?(?:tr|td|th|tbody|thead|table|div|p|span|br)(?:\s[^<>]{0,100})?\s*\/?>/giu;
const CHAT_STAGE_MARKER = /\[\s*(?:wink|smile|laugh|sigh|shrug|giggle|blush|nod)\s*\]/giu;
const GOOD_NEWS = /(?:好消息|喜报|生日快乐|恭喜|拿奖了|获奖了|考过了|通过考试|被录取了|升职了|赢了)/u;
const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const COMMON_REVIEW_WORDS = new Set(['小柚', '桐子', '椿花', '刚刚', '刚才', '上次', '以前', '当时', '现在', '之前', '那次', '已经', '终于', '总算', '找到', '其实', '这样', '还是', '我们', '自己', '就是', '没有', '而已', '罢了']);
const TOPIC_FILLER = new Set(['原来', '终于', '总算', '结果', '找到', '弄好', '修好', '整理', '发现', '这次', '今天', '上次', '刚才', '刚刚', '自己', '怎么', '什么', '做完', '好了', '之前', '之后', '另外', '我把', '你把', '就在', '我们', '那张']);

function letters(text) {
  return text.normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '');
}

function sharedPastEvents(text) {
  return [...text.matchAll(SHARED_PAST_EVENT)].map(([, when, verb]) => when + (/[拍照]/u.test(verb) ? '拍照' : verb));
}

function compactWording(text) {
  return letters(text).replace(/^(?:哥哥|哥)(?=.{4,})/u, '').replace(/到了(?=就)/u, '到').replace(/[呢呀啊啦]$/u, '');
}

function topicTerms(text) {
  const compact = letters(text).replace(/^(?:我|你)(?:刚才|今天|终于|刚刚|把)*/u, '');
  return new Set(Array.from({ length: Math.max(0, compact.length - 1) }, (_, index) => compact.slice(index, index + 2)));
}

function reportedTopicWords(text) {
  const utterance = text.replace(/^【群聊】[^\n]*\r?\n说话人：[^\n]*\r?\n内容：/u, '').replace(/^\[[^\]\r\n]{1,64}\]\s*/u, '');
  const words = [...WORD_SEGMENTER.segment(utterance.normalize('NFKC'))]
    .filter(({ segment, isWordLike }) => isWordLike && segment.length >= 2 && !TOPIC_FILLER.has(segment))
    .map(({ segment }) => segment.toLowerCase());
  for (const [term, cues] of [
    ['照片', /照片|合照|相片|相册|拍照/u],
    ['视频', /视频|录像|影像/u],
    ['耳机', /耳机|耳麦/u],
    ['音频', /音频|录音/u]
  ]) {
    if (cues.test(utterance)) words.push(term);
  }
  return [...new Set(words)];
}

export function switchesSisterTopic(current, history) {
  const earlier = history.findLast(message => message.role === 'user' && typeof message.content === 'string');
  if (!earlier || !current || /(?:^|把|将|关于)(?:那|这)(?:个|件|条|批|样|台|张|只|段|份)|^(?:它|刚才)|上一轮|前一句|接着|继续|你刚才说|你刚刚说|刚(?:刚)?发(?:过)?给你的/u.test(current)) return false;
  if (/^(?:先)?换(?:个|一个)话题[，,：:。]|^(?:题外话|另一件事|另一个问题)[，,：:。]/u.test(current)) return true;
  // Infer only a completed, standalone report with a distinct named subject.
  if (!isShortSisterChat(current) || !/(?:修好|换好|找[到着]|翻到|弄好|整理好|分好|装好|抄好|贴好|买到|拿到|收好|搬到|弄明白|拍完|写完|做完)了|(?:刚|已经|终于|总算)(?:把|修|换|找|翻|整理|抄).{1,32}了/u.test(current)) return false;
  const currentWords = reportedTopicWords(current);
  const earlierWords = reportedTopicWords(earlier.content);
  if (currentWords.length < 2 || earlierWords.length < 2) return false;
  return !currentWords.some(word => earlierWords.some(earlierWord => word.includes(earlierWord) || earlierWord.includes(word)));
}

function repeatedShortReply(userText, reply, recent) {
  const key = compactWording(reply);
  if (key.length < 4 || key.length > 16 || /^(?:对|好|行)[的呀啊啦]?$/u.test(key)) return '';
  const terms = topicTerms(userText);
  for (let index = recent.length - 1; index > 0; index--) {
    const earlier = recent[index];
    const earlierUser = recent[index - 1];
    if (earlier.role !== 'assistant' || earlierUser.role !== 'user' || compactWording(earlier.content) !== key) continue;
    if (![...topicTerms(earlierUser.content)].some(term => terms.has(term))) return earlier.content;
  }
  return '';
}

function takesOverReport(userText, reply) {
  const source = letters(userText.trim().replace(SELF_REPORT, ''));
  const end = userText.trim().match(/([\p{Script=Han}]{2})(?:的)?[。！!]?$/u)?.[1];
  if (source.length < 8) return false;
  return reply.split(/[，,。！？!?；;～~…\n]/u).some(segment => {
    const spoken = segment.trim();
    const actor = spoken.match(SELF_REPORT);
    if (!actor) return false;
    const report = letters(spoken.slice(actor[0].length)).replace(/[的呀啊啦呢呐]{1,3}$/u, '');
    if (report.length < 3 || /^(?:想|觉得|猜你|听你|看你|知道|去|帮)/u.test(report)) return false;
    return source.startsWith(report.slice(0, 4))
      || (actor[0].length > 2 && end && report.endsWith(end));
  });
}

export function isShortSisterChat(text) {
  return text.length >= 8 && text.length <= 100
    && !/[\r\n？?]|吗[。！!]?$|(?:帮我|帮忙|替我|麻烦|请你|请问|能不能|可不可以|记不记得|告诉我|复述|重复|模仿|照着说|原样|我想(?:问|知道|确认))/.test(text);
}

export function isSisterAgencyRemark(text) {
  return /活生生的人|当(?:成|作)?(?:个)?活人|当(?:成|作)?(?:个)?人来?看/u.test(text)
    && /不(?:用|必|需要).{0,8}(?:顺着|迎合|讨好|服)|态度.{0,8}(?:恶劣|差|凶)|有意见.{0,8}(?:说|讲)|不同意.{0,8}(?:说|讲)/u.test(text);
}

export function needsSisterGroundingReview(reply) {
  const claim = String(reply || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  return /(?:我|小柚|桐子|椿花|我们|咱们|我俩)(?:们|俩)?(?:当时|刚才|刚刚|之前|上次|这次|那次|那天|去年|以前|也有|也曾|已经|刚)[^。！？!?\r\n]{0,24}(?:了|过|下来|到|看见|见过|拍|照|跑|存|翻|做|拿|给|记|玩|去|抄)/u.test(claim)
    || /(?:^|[，,。！？；;「『\n])\s*(?:我|小柚|桐子|椿花)(?:也)?(?:已经|才|刚)?(?:帮你|替你|给你)?(?:看|拍|照|收|理|找|搬|推|递|放|拿|存|抄)[^，,。！？!?\r\n]{0,14}(?:了|好了|完了|着呢)/u.test(claim)
    || /(?:我们俩|咱俩|你跟我|我跟你)[^，,。！？!?\r\n]{0,12}(?:拍|照|去|看|玩|吃|做)(?:过|的那(?:个|件|张|天)|了)/u.test(claim)
    || /(?:镜头(?:跟得|跟着|全程|一直|对着|拍到)|(?:视频里|照片里|画面里)(?:能看见|拍到|看得出))/u.test(claim);
}

export function confirmsSisterRecentAction(reply, sources) {
  const completed = '(?:刚才|刚刚)(?:已经)?把(?:那段|这段|那个|这个|那份|这份|我发的|你发的|刚发的)?(视频|音频|文件|文档|照片|消息)(看完|读完|听完|收好)';
  const own = new RegExp('^我' + completed + '了?[。！!]?$', 'u').exec(reply.trim());
  if (!own) return false;
  const confirmation = new RegExp('^你' + completed + '了?[。！!]?$', 'u');
  if (sources.some(source => /(?:没|未|还没|不是|并非|没有).{0,10}(?:看|读|听|收)/u.test(source))) return false;
  return sources.some(source => {
    const proof = confirmation.exec(source.trim());
    return proof?.[1] === own[1] && proof[2] === own[2];
  });
}

export function parseSisterGroundingReview(text) {
  const result = String(text || '').trim();
  const edit = /^EDIT[ \t]*\r?\n([\s\S]{1,160})$/u.exec(result)?.[1]?.trim();
  return edit && !/<[a-z]|^\s*(?:(?:KEEP|EDIT)\b|(?:分析|理由)[：:])/i.test(edit) ? edit : '';
}

export function keepGroundedReviewText(edit, rejectedDraft, sources) {
  const rejected = letters(rejectedDraft);
  const supported = sources.map(letters);
  const unsupportedTerms = [...WORD_SEGMENTER.segment(rejectedDraft.normalize('NFKC'))]
    .filter(({ segment, isWordLike }) => isWordLike && /\p{Script=Han}{2}/u.test(segment)
      && !COMMON_REVIEW_WORDS.has(segment) && !supported.some(source => source.includes(segment)))
    .map(({ segment }) => segment);
  const grounded = edit.split(/(?<=[。！？!?；;\n])/u).filter(sentence => {
    const normalized = letters(sentence);
    if (!normalized) return false;
    if (/(?:没有依据|不能承接|无法核对|原消息|对话依据|草稿)/u.test(sentence)) return false;
    const hasPersonalAssertion = /(?:^|[，,。！？；;～~「『“\n])[ \t]*(?:(?:那段时间|那天|当时|上次|刚才)[ \t]*)?(?:我|小柚|桐子|椿花)(?!(?:觉得|想|喜欢|爱|听着|也觉得|还以为|没想到))[^，,。！？!?；;\n]{2,26}/u.test(sentence);
    if (hasPersonalAssertion && !supported.some(source => source.includes(normalized))) return false;
    if (/^[「『“"]?(?:我)?(?:还没|没|没有|从没)(?:碰|看|翻|找|拍|拿)/u.test(sentence.trim())
        && !supported.some(source => source.includes(normalized))) return false;
    if (needsSisterGroundingReview(sentence) && !supported.some(source => source.includes(normalized))) return false;
    if (unsupportedTerms.some(term => normalized.includes(term))) return false;
    // A review may copy the unsupported clause and then add a replacement.
    for (let index = 0; index + 4 <= normalized.length; index += 1) {
      const phrase = normalized.slice(index, index + 4);
      if (rejected.includes(phrase) && !supported.some(source => source.includes(phrase))) return false;
    }
    return true;
  }).join('').trim();
  return grounded.replace(/^[「『“]|[」』”]$/gu, '').trim();
}

export function sisterReplyFallback(userText, botName) {
  if (isSisterAgencyRemark(userText)) {
    return botName === '小柚' ? '那我有不同意见也会直说呀。' : '行，有不同意见我就直说。';
  }
  if (/抄成(?:了)?一页(?:了)?(?:[。！!，,]|$)/u.test(userText)) {
    return botName === '小柚' ? '一页翻起来就方便啦。' : '一页，翻起来省事。';
  }
  if (/(?:终于|总算)(?:找|翻)到(?:了)?(?:[。！!，,]|$)/u.test(userText)) {
    if (botName === '小柚') return '总算找着啦。';
    return botName === '桐子' ? '总算找着了啊。' : '找到了。';
  }
  if (/整理好了(?:[。！!，,]|$)/u.test(userText)) {
    return botName === '小柚' ? '整理好啦，回头找起来方便。' : '理好了，回头好找。';
  }
  return botName === '小柚' ? '这样啊' : '嗯';
}

export function calibrateSisterMood(reply, userText, mood, botName) {
  if (!reply || mood?.emotion !== 'sad' || mood.band < 3) return reply;
  const news = GOOD_NEWS.exec(userText);
  if (news && !/(?:不是|没有|差点|以为|希望|要是|可能)[^，。！？]{0,8}$/u.test(userText.slice(0, news.index))) return reply;
  const softened = reply.replace(/^([「『“"]?)[ \t]*(?:哇[塞哦噢]?|好耶|太棒啦|太棒了|太好啦|好开心|哈哈哈+)[ ～~，,、！!。…]*/u, '$1');
  if (softened === reply) return reply;
  if (!letters(softened)) return sisterReplyFallback(userText, botName).replace(/啦[。！!]$/u, '。');
  return softened.replace(/[!！]+(?=[」』”"]?$)/u, '。');
}

export function reportedCorrectionLocation(text) {
  const match = /^(?:(?:我|你|刚才|是我)?(?:说错了|讲错了|更正一下|纠正一下|改口一下))[，,。 ：:]+(?:它)?(?:是)?(?:已经)?(?:挪到|移到|放到|放在|在)([\p{Script=Han}\p{N}]{2,20})[。；;，, ]+(?:那|它)?现在(?:在|放在)(?:哪儿|哪里|哪)[？?]?$/u.exec(text.trim());
  if (!match || /(?:左右|或者|可能|大概|好像|还是|不是|了)$/u.test(match[1])) return '';
  return match[1];
}

export function sisterHasPendingShortcut(text) {
  if (!/快捷键/u.test(text)) return false;
  if (/(?:原本|本来|早就|已经|刚刚|刚)(?:就)?(?:有|绑|设|配)|(?:绑|设|配)(?:好了|上了)(?:快捷键)?/u.test(text)) return false;
  return /(?:另一个|另一种|还有个|另一个可选的)(?:备选|选项|办法|方案)(?:是|：|:)[^。！？；\n]{0,18}快捷键|快捷键[^，。！？；\n]{0,12}(?:还没|还未|尚未)(?:绑|设|配)|(?:还没|还未|尚未)(?:绑|设|配)[^，。！？；\n]{0,10}快捷键/u.test(text);
}

export function keepSisterShortcutPending(draft, userText) {
  const claimsCompletion = draft.split(/[，,。！？；;\n]/u).some(clause =>
    !/(?:还没|没|未|如果|要是|一旦|假如|等你|以后|下次|可以|考虑|建议|准备|打算|就能)/u.test(clause)
    && /(?:绑|设|配)(?:置)?(?:了|上了|好了|好)(?:一个|个|了)?(?:键盘)?快捷键|快捷键[^，。！？；\n]{0,10}(?:已经|刚|也)?(?:绑|设|配|生效)(?:好了|上了|了)/u.test(clause));
  if (!claimsCompletion) return draft;
  return /菜单[^。！？；\n]{0,12}(?:两|2)下|点(?:两|2)下/u.test(userText)
    ? '菜单要点两下。要是经常用，可以再试试绑个快捷键。'
    : '快捷键可以作为备选，经常用的话再试试。';
}

export function refineSisterReply(userText, draft, { addressingGroupGuest = false, isGroupChat = false, switchedTopic = false, recent = [] } = {}) {
  const source = letters(userText);
  const reply = String(draft || '').trim();
  const stockReceipt = STOCK_RECEIPT.test(reply);
  const paragraphs = reply.split(/\r?\n\s*\r?\n/u).length;
  if ((stockReceipt && (paragraphs > 1 || reply.length > 85))
      || (isSisterAgencyRemark(userText) && (paragraphs > 2 || reply.length > 110
        || (/这话说得我心里.{0,12}(?:紧|暖|软)/u.test(reply))
        || (/(?:把我当(?:成|作)?|当我是)(?:个)?(?:活人|活生生的人|真人|人(?:来)?看)/u.test(reply) && (paragraphs > 1 || reply.length > 60))))) {
    return { text: '', reason: '把一句平常接话写成了确认收到、复述和表态。直接说这件事让你想说什么，一两句就停' };
  }
  const bareReply = letters(reply);
  const onlyChangesPronoun = /^我/u.test(source) && /^你/u.test(bareReply) && source.slice(1) === bareReply.slice(1);
  // Do not treat ordinary acknowledgement, quoting, or shared terms as an echo.
  if (source.length >= 8 && (bareReply === source || onlyChangesPronoun
      || (/^我/u.test(source) && !/[「」『』“”"]|你(?:刚才|刚刚|刚)?说/u.test(reply) && bareReply.includes(source)))) {
    return { text: '', reason: '整句复述，或把对方说的经历安到自己身上' };
  }
  if (/你有手就[^，,、。！？!?；;\n]{1,8}[，,、][ \t]*(?:你)?有脑就/u.test(reply)) {
    return { text: '', reason: '把调侃落到了对方本人，重新接这件事' };
  }

  let clean = reply.replace(STOCK_RECEIPT, '').replace(ACTION_ASIDE, '').trim();
  if (!userText.match(CHAT_HTML_TAG)) clean = clean.replace(CHAT_HTML_TAG, '').trim();
  if (!userText.match(CHAT_STAGE_MARKER)) clean = clean.replace(CHAT_STAGE_MARKER, '').trim();
  if (addressingGroupGuest) {
    clean = clean.replace(/^([「『“"]?)(?:(哈哈|唔|哼|啧)[，,～~\s]*)?(?:哥哥|哥)(?:[，,～~！!\s]+|也(?=[来玩做想去能把可]))/u,
      (_, quote, reaction) => quote + (reaction ? reaction + '，' : ''));
    if (!/哥哥|琴音/u.test(userText) && /(?:^|[，,。！？；;「『\n])\s*(?:那)?哥哥(?=\p{Script=Han})/u.test(clean)) {
      return { text: '', reason: '回复串进了这位群友没有提到的人' };
    }
  }
  // Dialogue markup sometimes carries stage directions outside the closing quote.
  clean = clean.replace(/^(「[^」\r\n]+」)[，,。 \t]*(?:笑着(?:把|伸手|推|递|拿|摘)|我笑(?:了|出声)?[，,][ \t]*(?:伸手|低头|抬头)|低头|抬头|蹲下)[^「」\r\n]{1,40}(?=\r?$)/gmu, '$1');
  const segments = clean.split(/(?<=[，,。！？!?；;～~\n])/u);
  clean = segments.filter(part => {
    const clause = part.trim();
    return !STOCK_ACKNOWLEDGEMENT.test(clause) && !PERSONAL_JAB.test(clause);
  }).join('').trim();
  clean = clean
    .replace(/^[，,。！!；;\s]+/u, '')
    .replace(/[，,；;\s]+$/u, '');
  if (!clean || (clean !== reply && /^(?:嗯|唔|哼|啧|哈{1,2}|啊)[。！!～~…]*$/u.test(clean))) {
    return { text: '', reason: '只有动作旁白、套话、叫错人或对人的挖苦' };
  }

  // A mirrored ungrounded story is not made true by cutting its opening.
  const afterAddress = clean.replace(/^(?:哥哥|哥)[～~，,！!\s]+/u, '');
  const tail = afterAddress.replace(NARRATED_MIRROR, '');
  if (takesOverReport(userText, clean) || (tail !== afterAddress && letters(tail).length >= 7
      && source.length >= 10 && source.includes(letters(tail).slice(0, 6)))) {
    return { text: '', reason: '把对方刚说的事改成了自己的经历' };
  }
  const claims = sharedPastEvents(clean);
  if (claims.length) {
    const evidence = isGroupChat || switchedTopic ? [userText] : [
      userText, ...recent.filter(message => message.role === 'user').map(message => message.content)
    ];
    const events = new Set(evidence.flatMap(sharedPastEvents));
    if (claims.some(claim => !events.has(claim))) {
      return { text: '', reason: '把这件事接成了对话中没有提到的共同经历' };
    }
  }
  const priorWording = repeatedShortReply(userText, clean, recent);
  if (priorWording) {
    return { text: '', reason: '换了话题还在用同一句收尾', priorWording };
  }
  return { text: clean, reason: '' };
}
