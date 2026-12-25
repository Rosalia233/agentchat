const segmenter=new Intl.Segmenter('zh-CN',{granularity:'word'});
const dateQuestion=/(?:最晚|截止|到期).{0,14}(?:哪(?:一)?[天日]|几[日号月]|什么时候|日期)|(?:哪(?:一)?[天日]|几[日号月]|什么时候).{0,12}(?:截止|到期)|(?:对|核对|确认|查).{0,8}(?:日期|截止时间|到期日)/u;
const dateInRecord=/(?:(?:下个月|这个月|本月|下月|当月|次月|\d{1,2}月|[一二三四五六七八九十腊正]{1,3}月)\s*)?(?:\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]|(?:本|这|下)周[一二三四五六日天]/u;
const binding=/(?:最晚|截止|到期|必须|之前|[日号]前|得交|得办|要交|要办|要提交)/u;
const speculative=/(?:可能|或许|没确认|不确定|还没定|待确认|不清楚|我猜|是不是|要不要|预计|大概)/u;
const ignored=new Set(['工作室','上次','之前','问题','问问','日期','最晚','到期','截止','什么时候','时候','现在','季度','这次','我想','我先','知道','核对','确认','一下','帮忙','可以','最近','安排','请问','时间']);

export function findDeadlineEvidence(getStore,ctx,text,now = Date.now()) {
  if (ctx.chatId!=='owner-private'||typeof text!=='string'||text.length>200||!dateQuestion.test(text)
      || /(?:别|不要|不用).{0,5}(?:查|翻)(?:旧|历史|记录)/u.test(text)) return null;
  const head=text.slice(0,text.search(dateQuestion)).split(/[。！？\n]/u).at(-1);
  const subjects=[...new Set([...segmenter.segment(head)].filter(item=>item.isWordLike&&item.segment.length>=2&&!ignored.has(item.segment)).map(item=>item.segment))].slice(-4);
  if (!subjects.length) return null;
  const store=getStore();
  const {cards}=store.search(`${subjects.join(' ')} 截止 最晚 号前 日期`,ctx,{limit:25,ranking:'bm25'});
  for (const card of cards.filter(item=>item.owner_quote===true&&!item.inference_pending&&!['archived','superseded'].includes(item.status)
    && !(item.valid_to!==null&&item.valid_to<=now) && !(item.valid_from!==null&&item.valid_from>now))
    .sort((a,b)=>(b.event_at||0)-(a.event_at||0))) {
    if (!subjects.some(word=>card.summary.includes(word))) continue;
    let page;
    try { page=store.read(card.id,ctx,{offset:0,limit:1800,trackUsage:false}); } catch { continue; }
    if (!page.text?.startsWith('主人说：')||page.detail_unavailable||page.card.latest_correction) continue;
    const fragments=page.text.slice(4).split(/[。！？\n]/u);
    const evidence=fragments.find(part=>part.length<=240&&subjects.some(word=>part.includes(word))
      && dateInRecord.test(part)&&binding.test(part)&&!speculative.test(part));
    if (evidence) {
      const dateClause=evidence.split(/[，,；;]/u).find(part=>dateInRecord.test(part)&&binding.test(part));
      return {id:card.id,revision:page.source_revision,at:card.event_at,
        subject:subjects.find(word=>evidence.includes(word)),text:(dateClause||evidence).trim()};
    }
  }
  return null;
}

export function withDeadlineEvidence(messages,item) {
  const at=Number.isFinite(item.at)?new Date(item.at).toISOString():null;
  const data=JSON.stringify({type:'historical_owner_deadline',data_only:true,recorded_at:at,subject:item.subject,text:item.text});
  const note='【本轮可核对的期限原话】'+data+'\n核对同一事项、同一期限后，先用一句话给出日期。相对日期按记录时间换算。有证据就直接回答日期，省略未问的账目、手续和长段引用；证据不足时说明哪项还没确认。';
  const prev=messages.at(-2);
  if (prev?.role==='assistant'&&typeof prev.content==='string') {
    return [...messages.slice(0,-2),{...prev,content:prev.content+'\n\n'+note},messages.at(-1)];
  }
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}
