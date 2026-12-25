const historyCue = /先前|过去|之前|以前|前阵子|前些天|那(?:次|天|晚|回|个|部|篇|段|件|笔|批)|上(?:次|回|一版)|当时|原来|最后|后来|记不记得|还记得|回想/u;
const factQuestion = /[?？]|来着\s*$|(?:有没有|是不是|是不是已|到底|究竟|记不记得|还记得|多少|谁|怎样|怎么|哪[个天里次件])|(?:了吗|了没|没有|过吗)[。！!]?\s*$/u;
const pastResult = /(?:最后|最终|后来|到底|究竟).{0,28}(?:已经|确认|定了|定下|了没|过吗|没有|还没|没|了吗|是否)|(?:上次|之前|当时|以前|那回|那天).{0,30}(?:选|答应|约|说|决定|定|改|完成|办|处理|发生|收到)/u;
const uncertainty = /没(?:定下来|说死|确认|弄清|问清|定好|有下文|个准)|还不(?:知道|确定|清楚)|记不清|想不起来|说法(?:不一致|对不上)|两种说法|拿不准|犹豫|只是.{0,8}(?:打算|考虑|提议|随口)/u;
const creator = /(?:^|[，。；\s])(?:请|帮我|给我|咱们|我们|你)(?:再|也|现在|从头)?(?:续写|续编|编个|编一(?:个|段)|写个|写一(?:个|段)|起个头|开个头|重写|另编)|(?:接着|继续|续上).{0,12}(?:写|编|讲|聊|演)/u;
const wantsNew = /新(?:故事|设定|版本|话题|章节|方案)|从头|完全重来|换个(?:故事|话题|版本)|另(?:起|写|编)/u;
const anchoredWork = /(?:咱(?:们)?|我们|之前|上次|原来|旧(?:的)?|那(?:个|部|篇|段|版)).{0,22}(?:故事|设定|剧本|草稿|小说|计划|清单|方案|分工)|(?:上次|之前|先前|以前).{0,22}(?:没写完|没编完|继续|续上)/u;
const dormantStory = /(?:故事|剧本|小说|剧情).{0,20}(?:没(?:续|接|写|编|讲)|搁了|停在)/u;
const roleDeclaration = /(?:主角|配角|角色)\s*(?:就)?\s*(?:写|定成|设成|选|用|是|叫)\s*[“「"]?([\p{Script=Han}a-zA-Z0-9·]{2,8})(?=[”」"\s，。？！、；：,!?]|$)/u;
const revision = /(?:上(?:次|回)|以前|之前|原来|原先|旧版).{0,32}(?:不算|作废|弄错了|改成|更正|重新定)|(?:这个|那个|这版|那版|旧版|原设定).{0,16}(?:不算|作废|改成|更正)/u;
const ownerPrefix = /^(?:主人说|与你的对话)[：:]\s*/u;
const refusal = /(?:不用|无需|不必|不要|别)(?:再|去|回头)?(?:查|翻|用|回忆|提)[^。！？；]{0,10}(?:记忆|旧事|记录|过去|以前|上次|历史)|只(?:看|用|按|依据).{0,6}(?:当前|这条|本条)/u;
const routineSubject = /(?:我|自己)(?:的)?(?:平时|平常|一贯|日常)(?:的)?[^，,。！？\n]{1,28}/u;
const summarizeRoutine = /(?:想|先|帮我|准备|需要).{0,12}(?:说说|讲讲|说明|梳理|整理|告诉).{0,20}(?:我|自己)(?:的)?(?:平时|平常|一贯|日常)|把(?:我|自己)(?:的)?(?:平时|平常|一贯|日常)[^，,。！？\n]{1,32}(?:说说|讲讲|说清楚|写出来|告诉|说明|整理出来)/u;
const routineDetail = /(?:多少|几点|几次|几回|多久|多长|哪些|哪几|什么样|怎么安排)/u;

export function classifyMemoryTurn(text, history = [], {allowRoutineRecall=false} = {}) {
  const value=String(text||'').trim();
  if (!value || value.length>650 || refusal.test(value)) return null;
  const projectRecap = (anchoredWork.test(value) || /《[^》]{1,24}》/u.test(value))
    && /设定|版本|草稿|前面|原先|接着/u.test(value)
    && /(?:接着|继续)(?:更|更新|写)|(?:整理|梳理|核对|复盘|总结|回顾|顺一遍|捋一遍)/u.test(value);
  if (projectRecap && !wantsNew.test(value)) return { mode:'continue', query:value };
  if (creator.test(value)) {
    if (wantsNew.test(value)) return null;
    if (anchoredWork.test(value)) return { mode:'continue', query:value };
    const previous=history.findLast(message=>message.role==='user');
    const prior=typeof previous?.content==='string'?previous.content.trim():'';
    if (value.length<=100 && prior.length<=240 && !wantsNew.test(prior) && !refusal.test(prior) && anchoredWork.test(prior)) {
      return { mode:'continue', query:prior };
    }
    return null;
  }
  if (!wantsNew.test(value) && anchoredWork.test(value) && dormantStory.test(value)) return { mode:'continue', query:value };
  if (allowRoutineRecall) {
    const routineClause=routineSubject.exec(value)?.[0];
    if (routineClause && (summarizeRoutine.test(value) || factQuestion.test(value)&&routineDetail.test(routineClause))) {
      return {mode:'routine',query:value};
    }
  }
  const promiseQuestion = /(?:^|[，,\s])我(?:们)?(?:答应|承诺|保证|说)(?:了|过).{0,32}(?:啥|什么|哪件)/su.test(value);
  if (!promiseQuestion && !factQuestion.test(value)) return null;
  if (uncertainty.test(value) && (historyCue.test(value) || /说过|提过|听说|说法|消息|承诺|答应/u.test(value))) {
    return { mode:'uncertain', query:value };
  }
  if (promiseQuestion) {
    return { mode:'verify', query:value };
  }
  if (historyCue.test(value) && (pastResult.test(value)
      || /来着\s*[?!？！。]?$|(?:记得|回忆|查|核对).{0,18}(?:谁|哪|什么|说过|答应|约)|(?:谁|哪).{0,12}(?:负责|答应|约好|做过)/u.test(value))) {
    return { mode:'verify', query:value };
  }
  return null;
}

const instructions = {
  verify:'回答历史问题只说已经有原话支持的内容。先交代用户问的具体对象和结果。若没有查到结果，先说与所问结果直接相关的最后已知进展，再说明后来哪些事实无法确认。只有原文支持才提更新时间，当前轮不要假设或补出结局。',
  uncertain:'保留当前用户描述的未定状态。只有原文明确记载最终选项才确认。带日期、数字或时长的方案也可能只是设想。搜索摘要只用于定位记录。先区分用户确认过的事实与尚未确认的结果。记录冲突时分别说明来源和说法。不把助手的话当作用户的原话，也不从未定结果推断他人的原因或感受。随后回应当下的咨询。',
  continue:'以用户后来明确更正的角色和设定接续旧内容。若资料没有确认结局，可以写新情节，旧提议、被放弃的版本和之前助手临时编的情节都不能当作已定设定。',
  routine:'用户要用自己的日常情况回答本轮问题。搜索时把笼统的话题转换成用户自述里可能用到的具体量纲或计数单位，例如阅读可查页数和时长，通勤可查用时和里程。优先查同一主题的近期自述与更正，区分稳定习惯、单次经历与未来打算。用原记录支持的细节，不足时只问缺少的部分。若要转述给他人，只保留本轮想分享的主题。',
};

export function memoryTurnGuidance(intent) {
  return intent && instructions[intent.mode];
}

export function withCurrentMemoryGuidance(messages,intent) {
  if (!['uncertain','routine'].includes(intent?.mode) || messages.at(-1)?.role!=='user') return messages;
  const label=intent.mode==='uncertain'?'本轮需要核实的状态':'本轮需要核实的日常情况';
  const note='【'+label+'】'+memoryTurnGuidance(intent);
  const previous=messages.at(-2);
  if (previous?.role==='assistant' && typeof previous.content==='string') {
    return [...messages.slice(0,-2),{...previous,content:previous.content+'\n\n'+note},messages.at(-1)];
  }
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}

export function addMemoryTurnGuidance(content, intent) {
  const guidance=memoryTurnGuidance(intent);
  if (!guidance) return content;
  try {
    const result=JSON.parse(content);
    return JSON.stringify({ answer_scope:guidance, ...result });
  } catch { return content; }
}

export function storyRevisionCandidate(memories, store, context) {
  let subject;
  let seedAt;
  for (const memory of memories.slice(0, 4)) {
    const view = JSON.parse(memory.text);
    if (!view.auto_capture || view.inference_pending || !ownerPrefix.test(view.summary)) continue;
    const match = view.summary.match(roleDeclaration);
    if (!match || !Number.isFinite(view.event_at)) continue;
    subject = match[1];
    seedAt = view.event_at;
    break;
  }
  if (!subject) return null;
  const query = `${subject} 角色 设定 上次 上回 不算 改成 更正 重新定`;
  const {cards} = store.search(query, context, {limit:24, ranking:'bm25'});
  return cards.filter(card => card.auto_capture && !card.inference_pending && card.event_at > seedAt
    && ownerPrefix.test(card.summary) && card.summary.includes(subject) && revision.test(card.summary)
    && /(?:编|剧本|故事|小说|剧情|角色|设定|主角|配角)/u.test(card.summary)
    && !['archived','superseded'].includes(card.status))
    .sort((a,b) => b.event_at - a.event_at)[0] ?? null;
}

export function historicalAlternativeCandidates(query, store, context) {
  const subject=query.match(/(?:那个|那件|那项|那款)\s*([\p{Script=Han}a-zA-Z0-9·]{2,8})(?=[，。！？、；：,\s])/u)?.[1];
  const choices=query.match(/(?:到底|究竟)?(?:选的是|定的是|是)\s*([\p{Script=Han}a-zA-Z0-9·]{1,8}?)\s*还是\s*([\p{Script=Han}a-zA-Z0-9·]{1,8}?)(?=来着|[呢吗啊吧？?，。,\s]|$)/u)?.slice(1);
  if (!subject || !choices || choices[0] === choices[1]) return [];
  const found=choices.map((choice,index)=>store.search(`${subject} ${choice}`,context,{limit:12,ranking:'bm25'}).cards.find(card=>
    card.auto_capture && !card.inference_pending && ownerPrefix.test(card.summary)
    && card.summary.includes(subject) && card.summary.includes(choice) && !card.summary.includes(choices[1-index])
    && !['archived','superseded'].includes(card.status)));
  return found.every(Boolean) ? found : [];
}
