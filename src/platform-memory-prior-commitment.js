const wordSegmenter = new Intl.Segmenter('zh-CN',{granularity:'word'});
const explicitCommitment = /你(?:之前|以前|上次|当时)?(?:答应|承诺|约好)(?:过|了)?(?:我|的)|你(?:答应|承诺)过/u;
const occasion = /(?:等|到|要是到了?)[^。！？\n]{0,22}?([\p{Script=Han}]{2,8})(?:那天|的时候)[，,]?\s*你.{0,12}(?:说什么|怎么说|跟我说哪句)/u;
const agreement = /(?:咱们?|我们).{0,12}(?:按|约好|说定|定个规矩)|(?:我答应|我承诺|说好了|说定了)|(?:到了?|等到).{0,35}(?:我就|我会|我一定).{0,12}(?:说|提醒)|(?:以后|之后|下回|下次).{0,32}(?:我就|我会|我一定).{0,12}(?:提醒|告诉|跟你说|记住|念|说)/u;
const cancelled = /(?:取消|作废|不算|不用再|改主意|约定改了|不用按).{0,12}(?:约定|规矩|答应|承诺)|(?:约定|规矩|承诺).{0,15}(?:取消|作废|不算)/u;
const requestedWording = /(?:到时候|当天|那天|届时)[^。！？\n]{0,16}?(?:就|只|请|要|记得)[^。！？\n]{0,8}?(?:说|念)(?:一句|这句话)?\s*[：:]?\s*[“「"]([^”」"\n]{2,80})[”」"]/u;
const promisedWording = /(?:到时候|当天|那天|届时)[^。！？\n]{0,20}?(?:我(?:就|会|要)|我自个儿会)\s*(?:说|念)(?:一句)?\s*[：:]?\s*(?:[“「"]([^”」"\n]{2,80})[”」"]|([^。！？\n]{2,80}))/u;
const wordingBoundaries = /(?:别|不要|不许|不用)提前[^，。！？\n]{1,24}|(?:别的|其他).{0,8}(?:不用|不说)|(?:只说|就说)一句/u;
const describedTrigger = /(?:你这种|你提到的|你当时说的|你说的)([^，。！？\n]{2,22})(?=[，。！？]|$)/u;
const stopwords = new Set(['之前','以前','当时','上次','答应','承诺','约好','规矩','约定','我的','我想','我们','帮我','问问','说过','完整','手机','便签','记得','那天','今天','适合','想到','告诉','知道','想想','打算','什么','的时候']);

function commitmentSubject(text) {
  const explicit=explicitCommitment.exec(text);
  const date=occasion.exec(text);
  if (!explicit && !date) return [];
  const anchor = explicit
    ? text.slice(explicit.index+explicit[0].length).split(/[，。？！\n]|那(?:个|件|次|条)|(?:记|写|说)(?:清楚|完整|出来|到)/u)[0]
    : date[1];
  return [...wordSegmenter.segment(anchor)].filter(part=>part.isWordLike&&part.segment.length>=2&&!stopwords.has(part.segment)).map(part=>part.segment).slice(0,3);
}

export function findPriorCommitment(getStore,ctx,text,now = Date.now()) {
  if (ctx.chatId!=='owner-private' || typeof text!=='string' || text.length>220
      || /(?:别|不必|不用|不要).{0,4}(?:查|提|翻)旧/u.test(text)) return null;
  const subjects=commitmentSubject(text);
  if (!subjects.length) return null;
  const exactWording=occasion.test(text)&&!explicitCommitment.test(text);
  const store=getStore();
  const search=exactWording?'当天 说一句 原话 提前 交代':'说好 规矩 我就 我会';
  const {cards}=store.search(`${subjects.join(' ')} ${search}`,ctx,{limit:28,ranking:'bm25'});
  const eligible=cards.filter(card=>card.auto_capture&&!['archived','superseded'].includes(card.status)
    && !(card.valid_to!==null&&card.valid_to<=now) && subjects.some(word=>card.summary.includes(word)));
  let assistantWording=null;
  for (const card of eligible.sort((a,b)=>(b.event_at||0)-(a.event_at||0))) {
    const owner = card.owner_quote === true;
    const assistant = card.summary.startsWith('我说：');
    if (!owner && !assistant) continue;
    let page;
    try { page=store.read(card.id,ctx,{offset:0,limit:1500,trackUsage:false}); } catch { continue; }
    if (!page.text || page.detail_unavailable || page.card.latest_correction) continue;
    if (owner) {
      if (cancelled.test(page.text)) return null;
      if (exactWording) {
        const phrase=requestedWording.exec(page.text)?.[1];
        if (phrase) {
          const boundaries=[...new Set([...page.text.matchAll(new RegExp(wordingBoundaries.source,'gu'))].map(match=>match[0]))];
          return {id:card.id,revision:page.source_revision,at:card.event_at,text:phrase,kind:'owner_requested_wording',boundaries};
        }
      }
      continue;
    }
    if (!page.text.startsWith('我说：')) continue;
    if (exactWording) {
      const match=promisedWording.exec(page.text);
      if (match && !assistantWording) assistantWording={id:card.id,revision:page.source_revision,at:card.event_at,text:(match[1]||match[2]).trim(),kind:'assistant_promised_wording'};
      continue;
    }
    const section=page.text.slice(3).split(/\n\s*\n/u).find(part=>part.length<=440&&agreement.test(part)
      && subjects.some(word=>part.includes(word)) && !cancelled.test(part));
    if (section) {
      const end=page.text.indexOf(section)+section.length;
      const context=describedTrigger.exec(page.text.slice(Math.max(0,end-160),end+100))?.[0];
      return {id:card.id,revision:page.source_revision,at:card.event_at,text:section.trim(),context};
    }
  }
  return assistantWording;
}

export function withPriorCommitment(messages,item) {
  const body=JSON.stringify({type:item.kind??'historical_assistant_words',data_only:true,at:item.at,text:item.text,boundaries:item.boundaries,nearby_description:item.context});
  const instruction=item.kind?'用户只问届时说哪句。简短说明到时会说这句原话，并交代对应的时间或措辞限制。把它当作引用来回答，略去未问到的日期、安排、额外祝福和旧事。':
    '引用它只说明助手当时说过什么。按当前用户要求复述承诺，保留对象、触发场景和例外。相邻描述若指向同一触发场景，明确把描述和触发条件一起说完整。历史描述只用于复述旧约定。';
  const note='【本轮可核对的历史措辞】'+body+'\n'+instruction;
  const prev=messages.at(-2);
  if (prev?.role==='assistant'&&typeof prev.content==='string') {
    return [...messages.slice(0,-2),{...prev,content:prev.content+'\n\n'+note},messages.at(-1)];
  }
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}

export function preserveCommitmentContext(reply,item) {
  if (!reply?.trim() || !item?.context) return reply;
  const phrase=describedTrigger.exec(item.context)?.[1]?.replace(/的$/u,'');
  if (!phrase || reply.includes(phrase)) return reply;
  return reply.trimEnd()+'\n\n当时说这条约定时，描述的是「'+item.context+'」这个场景。';
}
