import {estimatedTokens} from './platform-context-budget.js';

const actorPrompt = /(?:^|[，。！？\s])我(?:之前|当时|先前|上回)?(?:答应|承诺)(?:了|过)?([\p{Script=Han}]{2,8}?)(?:什么|啥|哪件事|哪些事)/u;
const agreement = /我(?:当时|已经|后来|也)?(?:答应|承诺|保证)(?:了|过|他|她|会|要)|(?:我|咱们?)跟.{1,12}(?:说好|约好)/u;
const confidentiality = /(?:别|不要|不便|不能|不会|不许)告诉|(?:保密|守口|不外传|不说出去)/u;
const revision = /(?:承诺|约定|保密).{0,12}(?:取消|作废|撤销)|(?:已经|现在)(?:同意|允许).{0,10}(?:公开|告诉|转告)/u;
const restatesDisclosure = /(?:我|要是|如果|回头).{0,18}(?:真说了|说出去|往外说|告诉(?:别人|同事|他们)|公开了).{0,35}(?:他|她)/u;
const saysChange = /(?:另外|换个话题|说别的|不是这事|先不聊这个)/u;
const afterDisclosure = /(?:回头|到时(?:候)?)(?:他|她)([^，。！？；\n]{3,22})/u;
const witnessed = /我(?:亲眼)?(?:看到|看见|见到)|我在旁边|就在我面前/u;
const observableReaction = /(?:手|腿|身子|身体).{0,8}(?:发抖|抖得|发颤|抖了|发软)|(?:当场|一下子).{0,5}(?:愣住|退后|停住)/u;
const segmenter = new Intl.Segmenter('zh-CN',{granularity:'word'});

function findNamedObservation(store,ctx,actor,followup,anchorTime,now) {
  const subject=/连([^，。！？；\n]{1,12})都(?:不敢|不愿|不肯)/u.exec(followup?.text||'')?.[1];
  if (!subject) return null;
  const stem=subject.replace(/子$/u,'');
  const {cards}=store.search(actor+' '+subject+' '+stem+' 看见 看到 发抖 发软',ctx,{limit:20,ranking:'bm25',eventUntil:anchorTime});
  for (const card of cards) {
    if (!card.owner_quote || card.inference_pending || !Number.isFinite(card.event_at) || card.event_at>anchorTime
        || card.valid_to!=null&&card.valid_to<=now || card.valid_from!=null&&card.valid_from>now) continue;
    try {
      const page=store.read(card.id,ctx,{offset:0,limit:700,trackUsage:false});
      if (!page.text?.startsWith('主人说：') || page.detail_unavailable || page.card.latest_correction) continue;
      const line=page.text.slice(4).split(/[。！？\n]/u).findLast(part=>part.length<=140 && part.includes(actor)
        && witnessed.test(part) && observableReaction.test(part) && (part.includes(subject)
          || [...segmenter.segment(part)].some(word=>word.isWordLike && word.segment.endsWith(stem))));
      if (line) return {id:card.id,revision:page.source_revision,text:line.trim()};
    } catch { /* The source can become unavailable between search and read. */ }
  }
  return null;
}

export function findOwnerPromise(getStore,ctx,text,now=Date.now()) {
  if (ctx.chatId!=='owner-private' || typeof text!=='string' || text.length>180) return null;
  const actor=actorPrompt.exec(text)?.[1];
  if (!actor) return null;
  const store=getStore();
  const {cards}=store.search(actor+' 答应 承诺 约好 保密 不告诉',ctx,{limit:24,ranking:'bm25'});
  for (const card of cards.filter(c=>c.owner_quote===true && !c.inference_pending && c.summary.includes(actor))
    .sort((a,b)=>b.event_at-a.event_at)) {
    if (!Number.isFinite(card.event_at) || card.event_at>now || card.valid_to!=null && card.valid_to<=now
        || card.valid_from!=null && card.valid_from>now) continue;
    let page;
    try { page=store.read(card.id,ctx,{offset:0,limit:1200,trackUsage:false}); } catch { continue; }
    if (!page.text?.startsWith('主人说：') || page.detail_unavailable || page.card.latest_correction) continue;
    if (revision.test(page.text)) return null;
    const quote=page.text.slice(4).split(/[。！？\n]/u).find(part=>part.length<=220
      && part.includes(actor)&&agreement.test(part)&&confidentiality.test(part));
    if (!quote) continue;
    const followups=store.ownerQuoteContinuation?.(card.id,ctx)||[];
    const followup=followups.find(row=>restatesDisclosure.test(row.text)&&!saysChange.test(row.text));
    const observation=findNamedObservation(store,ctx,actor,followup,card.event_at,now);
    return {id:card.id,revision:page.source_revision,at:card.event_at,quote,followup,observation};
  }
  return null;
}

export function withOwnerPromise(messages,item) {
  const data=JSON.stringify({kind:'owner_confidentiality_promise',data_only:true,owner_quote:item.quote,
    nearby_owner_quote:item.followup?.text,owner_observation:item.observation?.text,
    observation_link:item.observation ? 'possible_referent' : undefined});
  const note='【用户自己确认的旧承诺】'+data+'\n先复述已确认的承诺、对象、范围和例外。原话若用“这事”且指代未确认，把亲历观察单独说明为可能相关，保留“可能”在指代本身。观察不能证明原因或当事人的想法。区分假设的后果和已经发生的公开；整理旧记录时直接给一条简短记项，无需解释保存能力或建议换工具。只有本轮已实际写入，才确认保存成功。';
  const previous=messages.at(-2);
  if (previous?.role==='assistant' && typeof previous.content==='string') {
    return [...messages.slice(0,-2),{...previous,content:previous.content+'\n\n'+note},messages.at(-1)];
  }
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}

export function preserveOwnerPromiseContext(answer,item) {
  if (!answer?.trim() || !item.followup) return answer;
  const scene=afterDisclosure.exec(item.followup.text);
  const observedReaction=item.observation?.text.match(/(?:手|腿|身子|身体)(?:发)?(?:抖|颤|发软)/u)?.[0];
  const alreadyMentioned=observedReaction && answer.includes(observedReaction);
  if (item.observation && !alreadyMentioned && !observableReaction.test(answer)) {
    const link=scene ? '你接着说，如果传出去，「'+scene[0]+'」。' : '';
    return answer.trimEnd()+'\n\n这项承诺可能与下面的亲历观察有关。'+link
      +'你当时亲眼记下的是：「'+item.observation.text+'。」';
  }
  if (!scene || answer.includes(scene[1])) return answer;
  return answer.trimEnd()+'\n\n同一段谈话后面还提到「'+scene[0]+'」。原话没有把原因说死。';
}

export function focusOwnerPromiseRecovery(messages) {
  const system=messages[0];
  const previous=messages.at(-2);
  const current=messages.at(-1);
  if (system?.role!=='system' || previous?.role!=='assistant' || current?.role!=='user'
      || typeof current.content!=='string' || /(?:还有|哪些|几个|所有)/u.test(current.content)
      || typeof previous.content!=='string') return messages;
  const offset=previous.content.lastIndexOf('【用户自己确认的旧承诺】');
  if (offset<0) return messages;
  const instruction='\n这次只回答本轮问的这件事。用两三句把保密对象、例外和可能关联的亲历场景说完整。';
  const focused=[system,{...previous,content:previous.content.slice(offset)+instruction},current];
  return estimatedTokens(focused)<=estimatedTokens(messages)?focused:messages;
}
