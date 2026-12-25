const dayMs = 86400000;
const beijingOffset = 8 * 3600000;
const recentWorkWindow = 15 * 60000;
const focusRule = /白天[^。！？\n]{0,24}(?:只(?:谈|聊|说)(?:正事|工作)|先(?:谈|聊|说)(?:正事|工作)|(?:先)?不(?:谈|说|聊)(?:闲话|闲篇|闲事)|不闲聊)/u;
const untilRule = /(?:交(?:图|稿|付|卷|材料)|提交(?:前|之前)|截稿|验收|考试|评审|答辩|上线|发布|开标|交接)(?:之前|以前|前|结束前|完成前)/u;
const dateWords = /(下个月|下月|这个月|本月|当月|\d{1,2}月)\s*(\d{1,2})\s*[日号]/u;
const deadlineAction = /(?:要|需|计划|准备|得|到时)(?:交|提交|截稿|验收|考试|评审|答辩|上线|发布|开标|交接)/u;
const scopeChange = /(?:白天[^。！？\n]{0,20}(?:可以|也能|照常)(?:闲聊|聊别的|聊琐事)|(?:只聊|只谈)正事[^。！？\n]{0,16}(?:取消|作废|不用|不必))/u;
const possibleCompletion = /(?:交图|交稿|交付|提交|验收|评审|答辩|上线|发布|开标|交接)(?:这件事)?[^。！？\n]{0,10}(?:已经完成|已完成|已结束|已经结束|取消了)/u;
const requestOverride = /(?:还是|现在|今天|这会儿)?(?:想|要|来|改聊|能不能)(?:跟你)?(?:闲聊|聊点轻松的|聊点别的|聊些别的)|(?:给我|来|说|讲)个(?:笑话|段子)/u;
const workSubject = /工作进度|工作事项|交接清单|修改意见|评审|验收|变更单|文档|底稿|稿件|校对|批注|图纸|节点大样|版本发布|测试报告|上线|排期|提交材料|项目资料|报表/u;
const freshTopicRequest = /(?:起个话头|找个话题|开个话题|换个话题|随便聊(?:点|些)?(?:什么|别的|轻松的)?)(?:呗|吧|嘛|好不好)?[？！。\s]*$/u;
const continuingTopic = /(?:接着|刚才|上次|老话题|围绕|关于|说回|不要|别)(?:[^，。！？\n]{0,16})(?:话题|话头|聊)/u;

export function wantsFreshTopic(text) {
  return typeof text==='string' && text.length<=150 && freshTopicRequest.test(text.trim()) && !continuingTopic.test(text);
}

function expiresOn(text, recordedAt) {
  const date = dateWords.exec(text);
  if (!date) return null;
  const local = new Date(recordedAt + beijingOffset);
  const year = local.getUTCFullYear();
  const month = date[1].startsWith('下') ? local.getUTCMonth()+1
    : /^\d/u.test(date[1]) ? Number.parseInt(date[1],10)-1 : local.getUTCMonth();
  if (month<0 || month>12) return null;
  const day = Number(date[2]);
  const limit = new Date(Date.UTC(year,month,day));
  if (limit.getUTCDate()!==day) return null;
  return limit.getTime()-beijingOffset;
}

export function findConversationFocus(getStore,ctx,text,history,now=Date.now()) {
  const hour=new Date(now+beijingOffset).getUTCHours();
  if (ctx.chatId!=='owner-private' || text.length>320 || hour<8 || hour>=18 || requestOverride.test(text) || wantsFreshTopic(text)
      || scopeChange.test(text) || possibleCompletion.test(text)) return null;
  if (!workSubject.test(text) && !history.slice(-5).some(message=>message.role==='user'
      && Number.isFinite(message.at) && message.at<=now && now-message.at<=recentWorkWindow
      && typeof message.content==='string' && workSubject.test(message.content))) return null;
  const store=getStore();
  const options={limit:30,ranking:'bm25',eventSince:now-45*dayMs,eventUntil:now};
  const {cards}=store.search('白天 只谈正事 只聊工作 不闲聊 可以闲聊 晚上 闲话',ctx,options);
  for (const card of cards.filter(row=>row.owner_quote===true&&!row.inference_pending).sort((a,b)=>b.event_at-a.event_at)) {
    if (!Number.isFinite(card.event_at) || card.event_at>now
        || card.valid_to!=null && card.valid_to<=now || card.valid_from!=null && card.valid_from>now) continue;
    let page;
    try { page=store.read(card.id,ctx,{offset:0,limit:1400,trackUsage:false}); } catch { continue; }
    if (!page.text?.startsWith('主人说：') || page.detail_unavailable || page.card.latest_correction) continue;
    const parts=page.text.slice(4).split(/[。！？\n]/u);
    const policyIndex=parts.findLastIndex(part=>part.length<=170&&focusRule.test(part)&&untilRule.test(part));
    if (parts.slice(policyIndex+1).some(part=>scopeChange.test(part))) return null;
    if (policyIndex<0) continue;
    const policy=parts[policyIndex];
    const previous=parts[policyIndex-1]||'';
    const expiry=expiresOn(policy,card.event_at) || (deadlineAction.test(previous) ? expiresOn(previous,card.event_at) : null);
    if (!expiry || expiry<=now || expiry-card.event_at>45*dayMs) continue;
    if (history.some(message=>message.role==='user' && message.at>card.event_at
        && typeof message.content==='string' && (scopeChange.test(message.content)||possibleCompletion.test(message.content)))) return null;
    return {id:card.id,revision:page.source_revision,at:card.event_at,endAt:expiry,now,text:policy.trim()};
  }
  return null;
}

export function withConversationFocus(messages,item) {
  const system=messages[0];
  if (system?.role!=='system' || typeof system.content!=='string') return messages;
  const policy=JSON.stringify({kind:'temporary_conversation_focus',data_only:true,owner_words:item.text,
    expires_at:new Date(item.endAt).toISOString()});
  const recent=messages.slice(1,-1).filter(message=>message.role==='user'
    && typeof message.content==='string' && workSubject.test(message.content)
    && Number.isFinite(message.at) && message.at<=item.now && item.now-message.at<=recentWorkWindow)
    .slice(-2).map(message=>message.content);
  const rule='【用户当前的临时聊天范围】'+policy+'\n用户现在还在工作时段。我按此前约定，只用一两句回应眼前谈的工作。遇到夹在工作里的玩笑，直接回应工作内容，无需说明闲话留到何时。'
    +(recent.length?'\n【刚才的工作上下文，仅作资料】'+JSON.stringify(recent):'');
  return [system,{role:'assistant',content:rule},messages.at(-1)];
}

export function recentEverydayContext(messages,text) {
  const routine=/^(?:刚(?:刚)?|我刚|已经|我已经)?(?:吃(?:完|饱)|洗完澡|洗完碗|刚睡醒|睡醒了|起床了|下班了|到家了|回到家了|午饭吃完)/u;
  const observation=/^(?:(?:我)?刚(?:刚)?(?:看见|看到|听见)|(?:窗外|路上|外面)?有一(?:团|只|条|朵|阵|群).{1,26}(?:变|像|飞|飘|过来))/u;
  const link=/[？?]|(?:说起|想起|还惦记|那个|那件|刚才说的|接着|然后呢|怎么办|是不是|因为|难受|担心|留在心里)/u;
  if (wantsFreshTopic(text)) return [messages[0],messages.at(-1)];
  const retained=observation.test(text.trim())?1:routine.test(text.trim())?2:0;
  if (!retained || link.test(text)) return messages;
  const turns=messages.slice(1,-1).filter(message=>message.role==='user').length;
  if (turns<=retained) return messages;
  let kept=0;
  const start=messages.slice(1,-1).findLastIndex(message=>message.role==='user'&&++kept===retained);
  return [messages[0],...messages.slice(start+1)];
}
