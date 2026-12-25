import { plannedDay } from './platform-memory-due-reminder.js';

const dateQuestion = /(?:哪(?:一)?天|几号|几月几[日号]|什么时候|日期|哪天来着)/u;
const appointments = /复查|复诊|回诊|体检|面试|面签|排练|彩排|验收|交接|培训|演出|值班|见面|出发/u;
const planned = /(?:约了|约在|预约|定在|定了|安排|要去|要在|改到|改成|不是要去|哪天去)/u;
const corrected = /(?:记错了|记岔了|看错了|弄错了|更正|改到|改期|作废|才是)/u;
const tentative = /(?:估计|大概|可能|或许|没确认|未定|还没定|我猜|要不要|是不是)/u;
const dateExpression = /(?:(?:下个月|这个月|本月|下月|当月|次月|\d{1,2}月)\s*)?(?:\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]|(?:本|这|下)周[一二三四五六日天]/gu;
const onset = /(?:开始|第一次|头一回)(?:\s*)(喝|用|戴|吃|骑|开|去|听|学|写|练|玩)([^，。！？?\n]{2,16}?)(?=的吗|的呢|的[？?。\s]|的$|[？?。！\n]|$)/u;
const started = /(?:第一次|头一回|刚开始|装好|安装好|启用|开通|正式开始|头一次|刚买来)/u;
const observed = /(?:今天|刚才|刚刚|今早|昨晚|昨天|亲眼|这就|终于).{0,36}|(?:居然|真的).{0,14}(?:了|起来)/u;
const clinic = /复查|复诊|回诊|体检/u;
const clinicDocument = /(?:病历|就诊|门诊|医生|医院|挂号|检查单|预约单)/u;
const additionalDetails = /(?:同时|另外|顺便|以及|地址|地点|哪里|哪儿|找谁|联系人|怎么|如何|为什么|几点|要不要|需要|带什么|带哪些|原文|逐字)/u;
const futurePlanning = /(?:提前|预留|空出来|空出那天|留出|安排下|别撞|别赶)/u;
const nextAppointment = /(?:下(?:一)?次|什么时候再)/u;
const pastQuestion = /(?:上次|上回|之前约的|以前|原来约的|那次叫什么)/u;
const canceled = /(?:已经取消|取消了|已取消|取消掉了|不去了|不用去了|不办了|不举行了|作废了)/u;
const cancellationUncertain = /(?:如果|要是|打算|决定要|想要|还没|尚未|并未|没有|不能|不会|没取消|不取消|不是|并非|是否|吗|呢|推迟|改到|改成|另外一场|另一场)/u;
const rebooked = /(?:重新约了|重新预约了|又约了|重新定在|重新定了)/u;
const priorHabits = {
  喝:{terms:'喝 流动 流水 碗 水',preference:/(?:只|光|就|非得|偏|才肯).{0,10}(?:认|喝|低头)|(?:只|光|就)认.{0,8}(?:水|流动)/u,
    counterpart:/(?:碗|静水|杯|水).{0,12}(?:不喝|不碰|没动)|(?:不喝|不碰).{0,8}(?:碗|静水|杯|水)/u},
  吃:{terms:'吃 食物 口味 不肯 碰',preference:/(?:只|光|就|非得|偏|才肯).{0,10}(?:认|吃)/u,
    counterpart:/(?:不肯吃|不吃|不碰|吃不下)/u},
  戴:{terms:'戴 习惯 只戴 眼镜 耳机',preference:/(?:只|光|就|非得|偏|才肯).{0,10}(?:认|戴)/u,
    counterpart:/(?:不肯戴|不戴|不碰|戴不了)/u},
};
const habitScopeBreak=/(?:另一只|别的(?:猫|狗|人)|另外一[只位个]|我自己|换个话题|不是它|已经不再|现在改成)/u;
const dayMs = 24*60*60*1000;
const chinaOffset = 8*60*60*1000;

function evidenceTime(card) {
  return card.capture_at ?? (card.event_time_status==='known'?card.event_at:null);
}

function eligible(cards,now) {
  return cards.filter(card=>(card.owner_quote || card.record_author==='owner') && !card.inference_pending
    && !['archived','superseded'].includes(card.status) && Number.isFinite(evidenceTime(card)) && evidenceTime(card)<=now
    && (card.valid_from==null || card.valid_from<=now) && (card.valid_to==null || card.valid_to>now));
}

function readOwner(store,ctx,card) {
  try {
    const source=store.read(card.id,ctx,{limit:760,trackUsage:false});
    if (!source.text || source.detail_unavailable || source.card.latest_correction) return null;
    return {id:card.id,revision:source.source_revision,at:evidenceTime(card),text:source.text.replace(/^主人说[：:]\s*/u,'')};
  } catch { return null; }
}

function dates(text,at,{allowPastBare=false}={}) {
  const localDay=Math.floor((at+chinaOffset)/dayMs)*dayMs;
  return [...text.matchAll(dateExpression)].flatMap(match=>{
    const raw=match[0];
    const day=plannedDay(raw,at);
    if (!Number.isFinite(day) || (!allowPastBare && /^(?:\d|[一二三四五六七八九十])+\s*[日号]$/u.test(raw) && day<localDay)) return [];
    return [{raw,day}];
  });
}

function describeDay(day) {
  const date=new Date(day);
  return `${date.toISOString().slice(0,10)} 周${'日一二三四五六'[date.getUTCDay()]}`;
}

function earlierOwnerHabit(store,ctx,named,action,event) {
  if (!named || !priorHabits[action]) return null;
  const {terms,preference,counterpart}=priorHabits[action];
  const {cards}=store.search(`${named} ${terms}`,ctx,{limit:32,ranking:'bm25'});
  for (const card of eligible(cards,event.at).sort((left,right)=>evidenceTime(right)-evidenceTime(left))) {
    if (card.id===event.id || evidenceTime(card)>=event.at) continue;
    const record=readOwner(store,ctx,card);
    const quote=record?.text.split(/[。！？\n]/u).find(line=>line.length<=160 && preference.test(line)
      && counterpart.test(line) && !tentative.test(line) && !habitScopeBreak.test(line));
    if (!quote) continue;
    if (quote.includes(named)) return {...record,text:quote.trim()};
    if (habitScopeBreak.test(record.text) || typeof store.ownerQuoteContinuation!=='function') continue;
    const [previous]=store.ownerQuoteContinuation(record.id,ctx,'before',{maxTextChars:620});
    if (previous?.text.includes(named) && record.at-previous.at<=8*60000 && !habitScopeBreak.test(previous.text)) {
      return {...record,text:quote.trim(),binding:previous};
    }
  }
  return null;
}

function eventStart(store,ctx,query,now,match,{linkedHabit=false}={}) {
  const [,action,object]=match;
  const named=/^([\p{Script=Han}]{2,8}?)的/u.exec(query)?.[1];
  const {cards}=store.search(`${object} ${action} 首次 第一次 开始 装好`,ctx,{limit:20,ranking:'bm25'});
  for (const card of eligible(cards,now).filter(card=>card.summary.includes(object)).sort((a,b)=>evidenceTime(a)-evidenceTime(b))) {
    const source=readOwner(store,ctx,card);
    if (!source || !source.text.includes(object) || (named && !source.text.includes(named))) continue;
    const clauses=source.text.split(/[。！？\n]/u);
    const setup=clauses.findIndex(clause=>clause.includes(object) && started.test(clause) && !tentative.test(clause));
    if (setup<0) continue;
    const evidence=clauses.slice(Math.max(0,setup-1),setup+4).join('。').trim();
    const completion=new RegExp(`${action}.{0,8}(?:了|起来)|(?:第一次|头一回|居然|真的).{0,18}${action}`,'u');
    if (!completion.test(evidence) || !observed.test(evidence) || evidence.length>280 || /明天|下周|等它|以后再/u.test(evidence)) continue;
    const occurred=/昨天|昨晚/u.test(evidence) && !/今天|今早/u.test(evidence)?source.at-dayMs:source.at;
    const day=Math.floor((occurred+chinaOffset)/dayMs)*dayMs;
    const event={...source,text:evidence,subject:object,whenMode:'observed-start',date:describeDay(day)};
    const habit=linkedHabit?earlierOwnerHabit(store,ctx,named,action,event):null;
    return habit?{...event,habit,corroborating:[habit,...(habit.binding?[habit.binding]:[])]}:event;
  }
  return null;
}

export function findEventDateEvidence(getStore,ctx,query,now=Date.now(),{terminalDates=false,appointmentStatus=false,protectObservedState=false,linkedHabit=false}={}) {
  if (ctx.chatId!=='owner-private' || typeof query!=='string' || query.length>210 || !dateQuestion.test(query)) return null;
  const starts=onset.exec(query);
  const subject=appointments.exec(query)?.[0];
  if (!starts && !subject) return null;
  const store=getStore();
  if (starts) {
    const event=eventStart(store,ctx,query,now,starts,{linkedHabit});
    return event && protectObservedState?{...event,preserveCurrentUncertainty:true}:event;
  }
  const {cards}=store.search(`${subject} 约了 预约 日期 改期`,ctx,{limit:22,ranking:'bm25'});
  const named=[];
  for (const card of eligible(cards,now).filter(card=>card.summary.includes(subject)).sort((a,b)=>evidenceTime(b)-evidenceTime(a))) {
    const source=readOwner(store,ctx,card);
    const quote=source?.text.split(/[。！？\n]/u).find(line=>line.includes(subject) && planned.test(line)
      && line.length<=180 && !tentative.test(line) && !/(?:取消|不用去|不再去|推迟到时候)/u.test(line));
    const value=quote?dates(quote,source.at):[];
    if (value.length===1) named.push({...source,text:quote,day:value[0].day});
  }
  if (!named.length) return null;
  const latest=named[0];
  const distinct=[...new Set(named.map(source=>source.day))];
  const wrap=(source,day)=>{
    const dateInPast=day<Math.floor((now+chinaOffset)/dayMs)*dayMs;
    const planningNext=appointmentStatus && nextAppointment.test(query);
    const needsCurrentCheck=terminalDates && dateInPast && (planningNext || (futurePlanning.test(query) && !pastQuestion.test(query)));
    return {...source,subject,whenMode:'scheduled-event',date:describeDay(day),needsCurrentCheck,
      historicalOnly:appointmentStatus && needsCurrentCheck,
      terminal:terminalDates && !needsCurrentCheck && !additionalDetails.test(query)};
  };
  if (appointmentStatus) {
    const canLinkRebooking=distinct.length===2 && rebooked.test(latest.text);
    const {cards:statusCards}=store.search(`${subject} 取消 作废 不去了`,ctx,{limit:22,ranking:'bm25'});
    for (const card of eligible(statusCards,now).sort((a,b)=>evidenceTime(b)-evidenceTime(a))) {
      if (!canLinkRebooking && evidenceTime(card)<=latest.at) break;
      const source=readOwner(store,ctx,card);
      if (!source) continue;
      const quote=source.text.split(/[。！\n]/u).find(line=>line.includes(subject) && canceled.test(line)
        && line.length<=160 && !tentative.test(line) && !cancellationUncertain.test(line) && !/[？?]/u.test(line));
      if (!quote) continue;
      const mentionedDates=dates(quote,source.at,{allowPastBare:true});
      const original=mentionedDates.length===1 ? named.find(item=>item.day===mentionedDates[0].day && item.at<source.at)
        : mentionedDates.length===0 && distinct.length===1 ? latest : null;
      if (!original) continue;
      if (source.at<latest.at && canLinkRebooking && original.day!==latest.day) {
        return {...wrap(latest,latest.day),obsoleteDate:describeDay(original.day),corroborating:[original,{...source,text:quote}]};
      }
      // There can be independent appointments with the same activity name.
      // Only an unambiguous schedule can support a terminal cancellation answer.
      if (distinct.length!==1) return null;
      return {...source,text:quote,subject,whenMode:'canceled-event',obsoleteDate:describeDay(original.day),
        corroborating:[original],terminal:!additionalDetails.test(query)};
    }
  }
  const {cards:correctionCards}=store.search(`${subject} ${clinic.test(subject)?'病历 预约单 ':''}记错 看错 更正 改期`,ctx,{limit:22,ranking:'bm25'});
  for (const card of eligible(correctionCards,now).sort((a,b)=>evidenceTime(b)-evidenceTime(a))) {
    if (!corrected.test(card.summary)) continue;
    const correction=readOwner(store,ctx,card);
    if (!correction || correction.text.length>250 || tentative.test(correction.text)) continue;
    const specific=correction.text.includes(subject);
    if (!specific && !(clinic.test(subject) && clinicDocument.test(correction.text) && /我.{0,25}(?:记错|看错|弄错)/u.test(correction.text))) continue;
    const values=dates(correction.text,correction.at);
    if (values.length!==2) continue;
    const oldValues=values.filter(value=>{
      const mention=correction.text.indexOf(value.raw);
      const before=correction.text.slice(Math.max(0,mention-20),mention).split(/[，。！？\n]/u).at(-1);
      const after=correction.text.slice(mention+value.raw.length,mention+value.raw.length+8);
      return /(?:以为|旧日期|原先定的|先前定的|之前定的|不是|不再是|作废的是)/u.test(before) || /^.{0,4}(?:作废|不算|改成|改到)/u.test(after);
    });
    if (oldValues.length!==1) continue;
    const [obsolete]=oldValues;
    const current=values.find(value=>value!==obsolete);
    // The obsolete relative wording belongs to its original record, even if the
    // owner repeats those words in the following month while correcting it.
    const original=named.find(source=>source.at<correction.at && source.day!==current.day
      && plannedDay(obsolete.raw,source.at)===source.day);
    if (!original || (latest.at>correction.at && latest.day!==current.day)) continue;
    const confirming=named.find(source=>source.day===current.day);
    if (!specific && !confirming) continue;
    const primary=confirming || correction;
    return {...wrap(primary,current.day),obsoleteDate:describeDay(original.day),
      corroborating:[original,correction].filter(source=>source.id!==primary.id)};
  }
  return distinct.length===1?wrap(latest,latest.day):null;
}

export function withEventDateEvidence(messages,item) {
  const data=JSON.stringify({data_only:true,subject:item.subject,memory_kind:item.whenMode,
    ...(item.historicalOnly?{last_known_past_date:item.date}:{date:item.date}),old_date:item.obsoleteDate,
    owner_note:item.text,related_notes:item.habit?undefined:item.corroborating?.map(source=>source.text),
    earlier_observed_habit:item.habit?.text,
    ...(item.needsCurrentCheck?{past_date_needs_new_confirmation:true}:{})});
  const note='【本轮可核对的日期原话】'+data+'\n'+(item.historicalOnly?'先查是否有已确认的新预约。':'先回答用户问的日期。')
    +'old_date 是已取消或被更正的历史日期，有这一字段时不要把它当成另一个可用日期。observed-start 表示首次有原话支持的发生日期，只说明能核实的那次。其他日期缺记录时不要自行补写。'
    +(item.preserveCurrentUncertainty?'当用户同时问今天的情况，区分旧记录、用户刚说的现象和没有观察到的状态。过去曾做某事不代表今天做了，也不代表现在只会那样做；建议可用条件表达。':'')
    +(item.habit?'分开说原来就观察到的习惯和首次使用这件设备的日期。用户没有确定今后怎么做时，先说明尚未决定，建议用条件表达。':'')
    +(item.whenMode==='canceled-event'?'这次预约已取消，未核实另有新日期。用户问原来约的时间时可给出 old_date，并说明已取消。':'')
    +(item.needsCurrentCheck?'这条旧预约日期已经过去，不能用它安排未来；如果用户在问下次，说明尚未查到新日期。':'');
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}
