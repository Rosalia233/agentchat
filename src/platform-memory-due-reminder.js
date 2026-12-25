const dayMs = 86400000;
const segmenter = new Intl.Segmenter('zh-CN', {granularity:'word'});
const dateHint = /(?:下|这|本)?(?:一)?周[一二三四五六日天]|(?:这个|这|本)?周末|后天|明天|今天/u;
const dayWords = ['日','一','二','三','四','五','六'];
const reminderOffer = /(?:到时(?:候)?|届时|当天|到点).{0,8}(?:提醒你|提你一句|跟你提一句)|我(?:会|就|替你).{0,8}(?:提醒你|提你一句)/u;
const ownerCommitment = /(?:我(?:已经|也)?(?:答应|说好|跟.{1,10}约好|记着|定了|会去|要去|得去)|(?:给|跟).{1,12}(?:回了|说了)|(?:回了|说好了|约好了)|(?:说|定了)(?:这|本|下)?(?:周|今天|明天|后天))/u;
const unresolved = /(?:看情况|说不准|改天|不一定|再定|再说吧|有空再|还没定|想考虑|不去了|取消|做过了|已经处理|已经(?:去过|弄完|看过|交了|办完|修好)|不用再|别提醒|不用提醒|不要提醒)/u;
const optOut = /(?:别|不用|不要|不必).{0,5}(?:提醒|提旧事|翻历史)|(?:只|就)聊(?:现在|这件|眼前)/u;
const shortOwnerReference=/^([\p{Script=Han}·]{2,6})的[，,]\s*[^。！？\n]{1,18}(?:那次|那回|那件事)(?:\s|$)/u;
const wordsToIgnore = new Set(['记着','提醒','今天','明天','后天','周末','到时','到时候','一句','这件','已经','一定','事儿','记得','我会','时间','过去','你去']);

function localDay(at) {
  const date = new Date(at + 8 * 3600000);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function dueRange(text, at) {
  const date = dateHint.exec(text)?.[0];
  if (!date || !Number.isFinite(at)) return null;
  const from = localDay(at);
  if (/^[今明后]天$/u.test(date)) {
    const day = from + ['今','明','后'].indexOf(date[0]) * dayMs;
    return [day, day];
  }
  const weekday = new Date(from).getUTCDay();
  const monday = from - ((weekday + 6) % 7) * dayMs;
  if (date.endsWith('周末')) return [monday + 5 * dayMs, monday + 6 * dayMs];
  const index = dayWords.indexOf(date.endsWith('天') ? '日' : date.at(-1));
  const day = monday + ((index + 6) % 7 + (date.startsWith('下') ? 7 : 0)) * dayMs;
  return [day, day];
}

export function findDueReminder(getStore, ctx, text, history, now = Date.now()) {
  if (ctx.chatId !== 'owner-private' || text.length > 180 || !/(?:今天|今早|早上|早安|刚[起醒])/u.test(text)
      || /[？?]/u.test(text) || optOut.test(text)) return null;
  const store = getStore();
  const today = localDay(now);
  const options = {limit:40, ranking:'bm25', eventSince:now-6*dayMs, eventUntil:now};
  const recent = store.search('到时候 提你一句 届时 提醒你 到点 记着 记得 周末 明天',ctx,options).cards;
  const read = card => {
    if (!(card.event_at >= now-6*dayMs && card.event_at <= now)
        || card.valid_to != null && card.valid_to <= now || card.valid_from != null && card.valid_from > now) return null;
    try {
      const page = store.read(card.id,ctx,{offset:0,limit:1800,trackUsage:false});
      return page.detail_unavailable || page.card.latest_correction ? null : page;
    } catch { return null; }
  };
  for (const assistant of recent.filter(card=>card.auto_capture && card.summary.startsWith('我说：'))) {
    const offer = read(assistant);
    const sentence = offer?.text?.slice(3).split(/[。！？\n]/u).find(part=>part.length<=180 && reminderOffer.test(part));
    const due = sentence && dueRange(sentence,assistant.event_at);
    if (!due || today < due[0] || today > due[1]) continue;
    const subject = sentence.slice(0,dateHint.exec(sentence).index);
    const words = [...segmenter.segment(subject)].filter(part=>part.isWordLike && part.segment.length>=2).map(part=>part.segment);
    const terms = [...new Set((words.length>=2 ? words : subject.match(/\p{Script=Han}{2}/gu)||[])
      .filter(term=>!wordsToIgnore.has(term)))].slice(0,4);
    if (terms.length < 2) continue;
    const sameTask = part=>terms.filter(term=>part.includes(term)).length>=2;
    if (history.some(m=>m.at>=due[0]-8*3600000 && typeof m.content==='string' && sameTask(m.content))) continue;
    const owners = store.search(terms.join(' '),ctx,options).cards
      .filter(card=>card.owner_quote===true && !card.inference_pending).sort((a,b)=>b.event_at-a.event_at);
    for (const owner of owners) {
      const page = read(owner);
      if (!page?.text?.startsWith('主人说：')) continue;
      const part = page.text.slice(4).split(/[。！？\n]/u).findLast(line=>line.length<=210 && sameTask(line));
      if (!part) continue;
      const confirmedDue=dueRange(part,owner.event_at);
      if (unresolved.test(part) || confirmedDue && (today<confirmedDue[0] || today>confirmedDue[1])) break;
      if (!confirmedDue || !ownerCommitment.test(part)) continue;
      return {
        weekday:new Date(now).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai',weekday:'long'}),
        terms,
        owner:{id:owner.id, revision:page.source_revision, at:owner.event_at, text:part.trim()},
        assistant:{id:assistant.id, revision:offer.source_revision, at:assistant.event_at, text:sentence.trim()},
      };
    }
  }
  return null;
}

export function withDueReminder(messages,item) {
  const data=JSON.stringify({kind:'due_reminder',data_only:true,today:item.weekday,owner_words:item.owner.text,
    assistant_words:item.assistant?.text,owner_confirmation:item.confirmation?.text,preceding_owner_words:item.subjectSource?.text});
  const note='【今天到期的旧提醒】'+data+(item.assistant
    ? '\n这件事是用户确认的安排，我答应到时候提一句。今天已经在约定时段内。先自然回应眼前的话，再如约用一句提醒对象和原定事项；如果时间范围包括多天，具体哪天去留由用户自己决定。'
    : '\n我记得用户两次确认过这项安排，今天是原话中的日期。我会先接住眼前的话，再用一句提醒原定的事，让用户自己决定是否改期。前文如果明说了对象，提醒时把对象说清。');
  const prior=messages.at(-2);
  if (prior?.role==='assistant' && typeof prior.content==='string') {
    if (item.confirmation) return [...messages.slice(0,-2),{...prior,content:note},messages.at(-1)];
    return [...messages.slice(0,-2),{...prior,content:note+'\n\n'+prior.content},messages.at(-1)];
  }
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}

export function restorePromisedReminder(answer,item) {
  if (!answer?.trim() || !item) return answer;
  if (item.subjectSource) {
    const participant=shortOwnerReference.exec(item.subjectSource.text)?.[1];
    const ambiguous=answer.split(/[。！？\n]/u).some(part=>item.terms?.filter(term=>part.includes(term)).length>=2
      && /(?:他|她|对方|那位|那个人)/u.test(part));
    if (participant && ambiguous && !answer.includes(participant)) {
      return answer.trimEnd()+'\n\n你前面这项安排里说的是'+participant+'。';
    }
  }
  if (!item.assistant || !item.terms?.length) return answer;
  const mentionsPlan=part=>item.terms.filter(term=>part.includes(term)).length>=2;
  if (answer.split(/[。！？\n]/u).some(mentionsPlan)) return answer;
  const action=item.assistant.text.split(/[，,；;]/u)[0].trim();
  if (!action || action.length>64 || !dateHint.test(action) || !mentionsPlan(action)
      || unresolved.test(action) || /(?:一定|必须|务必|非得|已经)/u.test(action)) return answer;
  return answer.trimEnd()+'\n\n对了，按约提醒一句：'+action+'。';
}

const dailyCheckIn = /^(?:早[啊安上]|刚[起醒]|到(?:了|单位|公司|学校|家)|下班|吃完|午休|今(?:早|上午|下午|晚上))|(?:^|[，。\n])\s*今天(?:刚|出门|上班|下班|到公司|到单位|回家|起床)/u;
const planCommitment = /(?:我(?:答应|要|得|打算|准备|约了|定了|记着)|(?:^|[，,])\s*(?:打算|准备|得去)|说好|定在|约了|得去|我不出去|我不往外跑)/u;
const planAction = /(?:去|交|买|请|吃|带|回[家复]|预存|付|取|见|送|参加|递|交给|办理|出门|收拾)/u;
const incompletePlan = /^(?:下|这|本)?周[一二三四五六日天][^，。！？]{0,12}(?:不出去|不往外跑|在原地等|先留在家)[。！？]?$/u;
const reportedAgreement = /(?:来电话|发消息|回消息|约好|说(?:下|这|本)周|说明天|说后天|已经确认)/u;
const termStop = new Set([...wordsToIgnore,'这个月','下个月','月底','月末','明后天','下周','这周','之前','以前',
  '工作室','下午','晚上','上午','中午','下班','时间','之前','说好','打算','准备','确认','一下','怎么','计划',
  '这个','那个','房东','消息','不然','不到','一人','左右','周一','周二','周三','周四','周五','周六','周日','周天',
  '对了','还没','没人','那天','也就是','出去','不出去','提前','出来']);

function calendarTerms(text) {
  const words=[...segmenter.segment(text)];
  const terms=words.flatMap((word,i)=>{
    const part=word.segment;
    if (!word.isWordLike || !/^\p{Script=Han}+$/u.test(part)) return [];
    const following=words[i+1]?.segment;
    if (part.length===1 && typeof following==='string' && /^\p{Script=Han}$/u.test(following)
        && !/[我你他她它这那了还没就的和与]/u.test(part+following)) return [part+following];
    return part.length>=2?[part]:[];
  });
  return [...new Set(terms.filter(term=>!termStop.has(term)))].slice(0,9);
}

export function plannedDay(part,at) {
  const d=new Date(localDay(at));
  const monthEnd=/(?:这个月|本月)?(?:月底|月末)/u.test(part);
  const fixed=/(?:(下个月|下月|这个月|本月|\d{1,2}月))?\s*([一二三四五六七八九十]{1,3}|\d{1,2})\s*[日号]/u.exec(part);
  if (monthEnd) return Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0);
  if (fixed) {
    const tens=fixed[2].split('十');
    const digit=word=>word?('零一二三四五六七八九'.indexOf(word)):0;
    const n=/^\d/u.test(fixed[2])?Number(fixed[2]):tens.length===1?digit(tens[0]):(digit(tens[0])||1)*10+digit(tens[1]);
    const month=fixed[1]?.startsWith('下')?d.getUTCMonth()+1
      : /^\d/u.test(fixed[1]||'')?Number.parseInt(fixed[1],10)-1:d.getUTCMonth();
    if (month<0||month>12||n<1||n>31) return null;
    const value=new Date(Date.UTC(d.getUTCFullYear(),month,n));
    return value.getUTCDate()===n?value.getTime():null;
  }
  const specificWeekday=/(?:下|这|本)?周[一二三四五六日天]/u.exec(part)?.[0];
  const range=dueRange(specificWeekday||part,at);
  return range && range[0]===range[1]?range[0]:null;
}

export function findOwnerDuePlan(getStore,ctx,text,history,now=Date.now()) {
  if (ctx.chatId!=='owner-private'||text.length>150||!dailyCheckIn.test(text)||optOut.test(text)||/[？?]/u.test(text)) return null;
  const today=localDay(now);
  const day=new Date(today);
  const store=getStore();
  const options={limit:38,ranking:'bm25',eventSince:now-18*dayMs,eventUntil:now};
  const quoteCache=new Map();
  const ownerQuote=card=>{
    if (quoteCache.has(card.id)) return quoteCache.get(card.id);
    let quote=null;
    if (card.owner_quote===true&&!card.inference_pending&&Number.isFinite(card.event_at)&&card.event_at<=now
        && (card.valid_to==null||card.valid_to>now)&&(card.valid_from==null||card.valid_from<=now)) {
      try {
        const p=store.read(card.id,ctx,{offset:0,limit:1200,trackUsage:false});
        if (p.text?.startsWith('主人说：') && !p.detail_unavailable && !p.card.latest_correction) {
          quote={id:card.id,revision:p.source_revision,at:card.event_at,parts:p.text.slice(4).split(/[。！？\n]/u)};
        }
      } catch { /* Old or hidden evidence is not a schedule. */ }
    }
    quoteCache.set(card.id,quote);
    return quote;
  };
  const {cards}=store.search(`${day.getUTCDate()}号 ${day.getUTCDate()}日 周${dayWords[day.getUTCDay()]} 月底 下班 说好 答应 打算 得去`,ctx,options);
  const matches=[];
  for (const owner of cards.map(ownerQuote).filter(Boolean)) {
    const fragments=owner.parts.map((s,i)=>incompletePlan.test(s.trim().replace(/^[嗯哦好][，,]\s*/u,''))&&planAction.test(owner.parts[i+1]||'')
      ? s+'。'+owner.parts[i+1] : s);
    const part=fragments.find(s=>s.length<=180&&planCommitment.test(s)&&planAction.test(s)&&!unresolved.test(s)&&plannedDay(s,owner.at)===today);
    if (!part) continue;
    const terms=calendarTerms(part);
    if (terms.length<2) continue;
    const overlap=s=>terms.filter(term=>s.includes(term)).length;
    const sameTask=s=>overlap(s)>=2;
    if (matches.some(item=>sameTask(item.owner.text))||history.some(m=>m.at>=today-8*3600000
      && typeof m.content==='string'&&sameTask(m.content))) continue;
    const related=store.search(terms.join(' '),ctx,{...options,limit:18}).cards.map(ownerQuote).filter(Boolean)
      .sort((a,b)=>b.at-a.at);
    let confirmation;
    let invalidated=false;
    for (const other of related) {
      if (other.id===owner.id) continue;
      const s=other.parts.findLast(line=>line.length<=180&&(sameTask(line)||(
        overlap(line)>=1&&((plannedDay(line,other.at)===today&&(planCommitment.test(line)||reportedAgreement.test(line)))
          ||other.at>owner.at&&unresolved.test(line)))));
      if (!s) continue;
      const dayOfPlan=plannedDay(s,other.at);
      if (other.at>owner.at&&(unresolved.test(s)||dayOfPlan!==null&&dayOfPlan!==today&&planCommitment.test(s))) {
        invalidated=true;
        break;
      }
      if (!confirmation&&other.at!==owner.at&&planAction.test(s)&&!unresolved.test(s)
          && (dayOfPlan===today || dayOfPlan===null&&planCommitment.test(s))) confirmation={id:other.id,revision:other.revision,text:s.trim()};
    }
    if (!invalidated && confirmation) {
      const pronounObject=/(?:请|约|叫|让|找|给|陪|送)(?:他|她)(?=[\p{Script=Han}])/u;
      const contextual=pronounObject.test(part) ? store.ownerQuoteContinuation?.(owner.id,ctx,'before')||[] : [];
      const index=contextual.findIndex(candidate=>shortOwnerReference.test(candidate.text));
      const subjectSource=index>=0 && contextual.slice(0,index).every(candidate=>candidate.text.length<=45
        && !/(?:另外|不过|说起|不是|换个|对了)/u.test(candidate.text)) ? contextual[index] : undefined;
      const alreadyLinked=matches.some(item=>[item.owner.id,item.confirmation.id].some(id=>id===owner.id||id===confirmation.id));
      if (!alreadyLinked) matches.push({
        weekday:new Date(now).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai',weekday:'long'}),
        owner:{id:owner.id,revision:owner.revision,at:owner.at,text:part.trim()},confirmation,subjectSource,terms,
      });
    }
    if (matches.length>1) return null;
  }
  return matches[0]||null;
}
