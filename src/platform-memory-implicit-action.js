const plans = /(?:打算|准备|计划|要不要|想先|想再|想多|想少|我想|考虑)/u;
const ignoreOld = /(?:别|不要|不用)(?:翻|查|搜)(?:旧的?)?(?:历史|记忆|记录|聊天|对话)|只(?:用|看|按|参考)(?:当前消息|这条消息|这份材料)/u;
const recipient = /(?:给|替|帮|为)([\p{L}\d]{2,8}?)(?=多|少|再|先|买|拿|带|留|补|订|加|准备|安排|提高|增加|上调|追加|[，。！？；\s]|$)/u;
const categories = [
  {
    action: /(?:多|少|再|追加|加量|囤).{0,8}(?:拿|买|留|订|带|备|领)|(?:多|少|再).{0,8}(?:包|盒|件|份|瓶|组)/u,
    topic: /(?:零食|点心|饼干|加餐|配给|配额|库存|备用|余量|备货)/u,
    introduction: /(?:称重|体重|上秤|去称|过秤|点心|零食|配给|配额|库存|备用|备货)/u,
    terms: '限量 控制 最多 配额 零食 称重 体重 去称',
  },
  {
    action: /(?:多花|加钱|加预算|涨价|提价|提高.{0,5}(?:预算|报价))|(?:预算|报价|费用).{0,10}(?:增加|提高|追加|上调)/u,
    topic: /(?:预算|报价|费用|采购款|总额)/u,
    introduction: /(?:预算|报价|费用|采购款|总额)/u,
    terms: '预算 上限 最多 不超过',
  },
];
const limit = /(?:最多|限量|上限|不超过|不得超过|不能超过|不要多|别多|控制|控(?:零食|点心|量)|限制|限额|只给|只留|只备)/u;
const lift = /(?:已经|以后|现在|这次).{0,12}(?:取消|解除|放宽).{0,10}(?:限制|上限|配额)|(?:不再|不用|无需).{0,4}(?:限制|控制|限量)|(?:原有|之前|原来).{0,10}(?:规则|上限|限制).{0,8}(?:作废|取消)/u;
const temporary = /(?:今天|明天|这次|这回|这周|本周|本月|这几天|这一批)/u;
const unconfirmed = /(?:还没定|未确认|没确认|待确认|不确定|我猜|要不要|可以吗|是不是)/u;
const topicSwitch = /^(?:另外|对了|换个话题|说别的)|(?:改聊|换话题)/u;
const quantified = /[0-9]|[一二三四五六七八九十两半]+(?:斤|两|盒|包|组|元|份)/u;
const dependsOnOtherTopics = /(?:上次|上回|按之前|照之前|刚才|前面|还按|还是|也给|也留|顺便|另外|以及|同时|一起|这个|那个|那件|说过|提过|说的|安排也|[；;？?])/u;

export function optsOutOfMemoryRecall(message) {
  return typeof message==='string' && ignoreOld.test(message);
}

export function findImplicitActionConstraint(getStore, ctx, message, now=Date.now(), {allowNearby=false}={}) {
  if (ctx.chatId!=='owner-private' || typeof message!=='string' || message.length>180
      || ignoreOld.test(message) || !plans.test(message)) return null;
  const subject=recipient.exec(message)?.[1];
  const category=categories.find(category=>category.action.test(message));
  if (!subject || !category) return null;
  const store=getStore();
  const {cards}=store.search(`${subject} ${category.terms}`,ctx,{limit:allowNearby?24:16,ranking:'bm25'});
  const nearbyAnchors=[];
  for (const card of cards.filter(card=>(card.owner_quote || card.record_author==='owner') && !card.inference_pending
    && !['archived','superseded','resolved'].includes(card.status) && card.task_state!=='RESOLVED'
    && Number.isFinite(card.event_at) && card.event_at<=now && card.summary.includes(subject)
    && (card.valid_from==null || card.valid_from<=now) && (card.valid_to==null || card.valid_to>now))
    .sort((a,b)=>b.event_at-a.event_at)) {
    let page;
    try { page=store.read(card.id,ctx,{limit:550,trackUsage:false}); } catch { continue; }
    if (!page.text || page.detail_unavailable || page.card.latest_correction) continue;
    for (const sentence of page.text.replace(/^主人说[:：]\s*/u,'').split(/[。！？\n]/u)) {
      const text=sentence.trim();
      if (!text.includes(subject) || unconfirmed.test(text) || text.length>140) continue;
      if (allowNearby && card.owner_quote && category.introduction.test(text) && nearbyAnchors.length<6) {
        nearbyAnchors.push({id:card.id,revision:page.source_revision,at:card.event_at,text});
      }
      if (!category.topic.test(text)) continue;
      if (temporary.test(text) && !Number.isFinite(card.valid_to)) continue;
      if (lift.test(text)) return null;
      if (limit.test(text)) return {id:card.id,revision:page.source_revision,at:card.event_at,text,
        mode:'implicit-action',verifyCurrent:card.valid_to==null,subject};
    }
  }
  if (allowNearby && typeof store.ownerQuoteContinuation==='function') {
    for (const anchor of nearbyAnchors) {
      const related=[];
      for (const row of store.ownerQuoteContinuation(anchor.id,ctx).slice(0,5)) {
        if (!Number.isFinite(row.at) || row.at-anchor.at>8*60000 || topicSwitch.test(row.text)) break;
        if (row.text.length>160 || unconfirmed.test(row.text)) continue;
        if (category.topic.test(row.text) && limit.test(row.text) && !temporary.test(row.text) && !lift.test(row.text)) {
          return {...anchor,mode:'implicit-action',verifyCurrent:true,nearbySources:[...related,row],subject};
        }
        if (quantified.test(row.text)) related.push(row);
      }
    }
  }
  return null;
}

export function withImplicitActionConstraint(messages, item, {historyCount=0,conversationText}={}) {
  let context=messages.slice(0,-1);
  const history=messages.slice(1,historyCount+1);
  if (history.length && item.subject && typeof conversationText==='string' && !dependsOnOtherTopics.test(conversationText)
      && history.every(message=>typeof message.content==='string')) {
    const relevantUser=message=>message?.role==='user' && message.content.includes(item.subject);
    const relevant=history.filter((message,index)=>relevantUser(message)
      || (message.role==='assistant' && relevantUser(history[index-1])));
    context=[messages[0],...relevant,...context.slice(historyCount+1)];
  }
  const source=JSON.stringify({data_only:true,owner_statement:item.text,event_at:item.at,verify_current:item.verifyCurrent,
    same_conversation_notes:item.nearbySources?.map(source=>source.text)});
  const note='【与当前计划相关的一条历史约束】'+source+'\n回答当前计划。只在这条限制仍适用时考虑它，未确认时用条件表达。旧记录中的数字只代表当时，不要当作今天的测量。不要扩展到其他人的安排。'
    +(conversationText?'用户这轮同时提到的安排也正常回应，之前聊过的其他话题留在原处。':'');
  return [...context,{role:'assistant',content:note},messages.at(-1)];
}
