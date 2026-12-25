import { memoryFeature } from './platform-memory-features.js';
const words=new Intl.Segmenter('zh-CN',{granularity:'word'});
const exactRequest=/(?:多少|几)(?:度|毫米|厘米|千克|公斤|克|升|毫升|伏|安|瓦|米|斤|个百分点)|(?:多少|几)(?:号|型).{0,6}(?:来着|上次|旧的)/u;
const unit=/\d+(?:\.\d+)?\s*(?:度|毫米|厘米|千克|公斤|克|升|毫升|伏|安|瓦|米|斤|个百分点)|[零一二三四五六七八九十百千万两]{1,8}(?:度|毫米|厘米|千克|公斤|克|升|毫升|伏|安|瓦|米|斤)/u;
const checked=/(?:查了|核对|量了|测了|确认|测量|记录上|原单|小票|记岔|记错|更正|实际是|改成)/u;
const refersBack=/(?:上次|之前|原来|当时|那副|此前|之前那|新.{0,12}(?:了|那)|旧的|换一|换个|同款|照原)/u;
const currentObject=/(我(?:妈|爸|姐|哥|奶奶|爷爷|外婆|外公|对象))(?:的)?这(?:副|台|辆|套|把|只|件|款)([\p{Script=Han}]{2,7}?)(?:是|有|为)?(?:多少|几)(?:度|毫米|厘米|千克|公斤|克|升|毫升|伏|安|瓦|米|斤)/u;
const recordedPurchase=/(?:配了|订了|买了|换了|量了|选了).{0,35}(?:说是|规格是|选的|标的是|度数是)/u;
const expensePrefix=/^([\p{Script=Han}·]{2,7}?)(每月|每周|每年)([^，。！？\n]{3,27})/u;
const expenseSubject=/房贷|房租|车贷|月供|物业费|固定开支|保费|生活费|学费|预算/u;
const moneyAmount=/(?:\d{1,7}(?:\.\d+)?\s*(?:元|块|万)|\d{3,7}(?!\d)|[一二两三四五六七八九][千百万元块][一二两三四五六七八九十零百千元块]{0,7})/u;
const mentionsNewAmount=/(?:刚|现在|后来|已经).{0,6}(?:改成|调成|变成|涨到|降到|更正)|(?:我记错了|我记岔了|这次实际是)/u;
const artifactRequest=/(?:早前|之前|原来|当时|上次|以前).{0,35}(?:写|弄过|做过|拟|发过|留)|(?:上次|之前|原来|当时).{0,15}(?:底稿|草稿|初稿|原稿|文案|模板|提纲|版本)/su;
const reuseRequest=/(?:还留|还在|有现成|旧稿|底稿|翻出来|找出来|找一下).{0,45}(?:给我|用|看|底|现成|一条|一份|一版)|(?:之前|上次).{0,20}(?:草稿|底稿|文案|原稿).{0,15}(?:给我|还在|有没有)/su;
const draftTopics=/(?:工作室|团队|社团|商店|门店|项目|对外|宣传|推介|文案|推广|朋友圈|品牌|说明|稿件|方案|提纲|底稿|草稿|原稿|发言稿|演讲稿|邀请函|会议纪要|教案|脚本)/gu;
const progress=/(?:都|全部|全|已经|后来|陆续).{0,14}(?:交齐|给齐|补齐|收齐|用上了|交了|发过了|发出去了|收下了|已交付)|(?:欠账|欠稿|稿子).{0,12}(?:清了|交齐|补上)|我(?:都|已|当时)?(?:用上了|发出去(?:了|之后)|收到了)/u;
const completeDraft=/(?:交|给|补|收)齐了|(?:全都|全部|都)(?:交了|给了|收下了|发了|用上了)/u;
const hold=/(?:如果|可能|或许|没确认|不确定|还没定|待确认|不清楚|我猜|是不是|要不要|预估|至少|大概)/u;
const spare=new Set(['多少','度数','更换','之前','上次','旧的','新的','当时','选择','参考','今天','还是','想要','直接','什么','有点','说过','下次','情况','麻烦','知道']);
const decisionRef=/^([\p{Script=Han}]{2,6}?)(?:今天(?:上午|下午)?|上午|下午|昨天(?:上午|下午)?|刚才|上次|前两天)(?:说|提|问|约)(?:的|过的)?(?:那事|那件事|那个邀约|那次安排)/u;
const decisionQuestion=/(?:去不去|要不要去|该不该去|参加不参加|要不要参加|接不接|要不要答应|要不要接|该不该答应)/u;
const responseDeadline=/(?:下|本|这)(?:一)?周[一二三四五六日天](?:前|之前)|(?:本月|下月|这个月|下个月|\d{1,2}月)?\s*\d{1,2}[日号](?:前|之前)/u;
const nearAction=/^(?:那|好[，,]?那)?就(?:做|试|选|用)?([\p{Script=Han}]{3,10}?)(?:吧|了)[^。！？]{0,28}(?:马上|一会儿|等下|这就|待会)/u;
const livedOutcome=/(?:我|自己|第一次|上次|当时).{0,45}(?:结果|后来才知道|后来才发现|弄成|没成功|搞错了|记岔了|翻车了)/u;
const purchaseRef=/(?:上[次回]|之前|此前|当时|原来|旧的)/u;
const purchaseAttribute=/(?:买|购入|订|配|换)(?:了|的)(?:是)?(?:哪(?:一)?个|什么|哪种)(?:型号|规格|款式)的?([\p{Script=Han}]{2,12})(?=[，。！？?\s]|$)|(?:买|购入|订|配|换)(?:了|的)([\p{Script=Han}]{2,12}?)(?:是(?:什么|哪(?:一)?个|哪种)|的(?:什么)?)(?:型号|规格|款式)/u;
const acquisition=/(?:买了|买到|买的是|已经买|下单|买回|订了|配了|采购了)/u;
const knownTransaction=/(?:一共|合计|收了|只花|花了|块钱|元|建材行|专卖店|五金店|店里|门店|小票|订单|型号|规格|款式)/u;
const changedPurchase=/(?:退了|退掉|换货|买错|记错|作废|换成|另买|又买了|不是之前|不是上次)/u;
const stockRequest=/(?:再|多|另|顺便).{0,6}(?:备|囤)|备份|备货|备件|备用/u;
const stockConversation=/(?:老板|店员|柜台|商家|客服|卖家).{0,24}(?:问|说|建议).{0,20}(?:备(?:着|用|货)|(?:多|再)买(?:[零一二两三四五六七八九十\d]+[个件只套盒份台])?(?=[，。？！、\s]|$))/u;
const purchaseTopicShift=/^(?:另外|对了|再说|说到|至于|换个话题)|(?:另一[个件种笔批]|不是这次|不相干)/u;

function comparableExpense(raw) {
  const clean=raw.replace(/\s|[元块]$/gu,'');
  if (/^\d+(?:\.\d+)?万?$/u.test(clean)) return Number(clean.replace(/万$/u,''))*(clean.endsWith('万')?10000:1);
  const words='零一二三四五六七八九';
  const units={万:10000,千:1000,百:100,十:10};
  const normalized=clean.replaceAll('两','二');
  if (!/^[一二三四五六七八九](?:[万千百十]|[零一二三四五六七八九])+$/u.test(normalized)) return null;
  let value=0, previousUnit=Infinity, digit=null, afterZero=false;
  for (const character of normalized) {
    const unit=units[character];
    if (unit) {
      if (unit>=previousUnit || !digit) return null;
      value+=digit*unit;
      previousUnit=unit; digit=null; afterZero=false;
      continue;
    }
    const numeral=words.indexOf(character);
    if (digit!==null || previousUnit===Infinity&&numeral===0) return null;
    if (numeral===0) {afterZero=true; continue;}
    digit=numeral;
  }
  return value ? value+(digit??0)*(afterZero?1:Math.max(1,previousUnit/10)) : null;
}

function expenseClaim(text,period,subject) {
  const from=text.indexOf(period);
  if (from<0) return null;
  const clause=text.slice(from+period.length).split(/[，。！？\n]/u)[0];
  if (!clause.includes(subject) || /(?:大约|左右|大概|上下|不到|超过|起码|多一点|从.+到|至少|约莫)/u.test(clause)) return null;
  const matches=[...clause.matchAll(new RegExp(moneyAmount.source,'gu'))];
  if (matches.length!==1) return null;
  const [{0:raw,index}]=matches;
  const before=clause.slice(0,index);
  const after=clause.slice(index+raw.length);
  if (/[\d.,零一二三四五六七八九十百千万-]$/u.test(before) || /[约近]\s*$/u.test(before)
      || /^\s*(?:[\d.,零一二三四五六七八九十百千万多余~～-]|至|到\d)/u.test(after)) return null;
  const value=comparableExpense(raw);
  return Number.isFinite(value)?{raw,value}:null;
}

function evidenceSpec(text,{purchaseDetail=false,purchaseFollowup=false}={}) {
  const expense=expensePrefix.exec(text);
  const expenseType=expenseSubject.exec(expense?.[3]||'')?.[0];
  if (expenseType && moneyAmount.test(expense[3]) && !mentionsNewAmount.test(text)) {
    const [,actor,period]=expense;
    return {mode:'named-expense-premise',terms:[actor,period,expenseType],currentClaim:expenseClaim(expense[0],period,expenseType),
      query:`${actor} ${period} ${expenseType} 说 核对 调整`};
  }
  const object=currentObject.exec(text);
  if (object) {
    const [,actor,subject]=object;
    return {mode:'identified-measurement',terms:[actor,subject],query:`${actor} ${subject} 规格 说是 核对 小票 更正`};
  }
  if (exactRequest.test(text) && refersBack.test(text)) {
    const terms=[...new Set([...words.segment(text)].filter(item=>item.isWordLike&&item.segment.length>=2&&!spare.has(item.segment)).map(item=>item.segment))].slice(0,10);
    return terms.length?{mode:'measurement',terms,query:`${terms.join(' ')} 测量 确认 记录 更正`}:null;
  }
  const purchase=purchaseDetail && purchaseRef.test(text) && purchaseAttribute.exec(text);
  if (purchase) {
    const subject=purchase[1]||purchase[2];
    if (!/^(?:东西|物件|那个|这个|它们|配件|零件|装置|材料|物品)$/u.test(subject)) {
      return {mode:'purchase-detail',terms:[subject],query:`${subject} 买了 型号 规格 款式 小票 订单`,
        stockNote:purchaseFollowup && stockRequest.test(text)};
    }
  }
  const episode=memoryFeature('QQA_R669_EXPERIENCE') ? nearAction.exec(text)?.[1] : null;
  if (episode && !/^(?:这个|那个|它|事情|接着|开始|继续)/u.test(episode)) {
    return {mode:'experienced-outcome',terms:[episode],query:`${episode} 第一次 结果 后来 发现`};
  }
  if (!artifactRequest.test(text) || !reuseRequest.test(text)) return null;
  const terms=[...new Set(text.match(draftTopics)||[])];
  if (!terms.length) return null;
  if (terms.some(word=>['对外','宣传','推广','朋友圈','文案'].includes(word))) terms.push('文案','宣传','朋友圈');
  const topics=[...new Set(terms)];
  return {mode:'draft-status',terms:topics,query:`${topics.join(' ')} 交齐 给齐 发出 写过 用上 发布`};
}

export function findExplicitEvidence(getStore,ctx,text,now=Date.now(),options) {
  if (ctx.chatId!=='owner-private'||typeof text!=='string'||text.length>650
      || /(?:别|不要|不用).{0,5}(?:查|翻)(?:旧|历史|记录)|(?:重新|从头)起草.{0,10}(?:全部|全新)/u.test(text)) return null;
  const spec=evidenceSpec(text,options);
  if (!spec) return null;
  const store=getStore();
  const {cards}=store.search(spec.query,ctx,{limit:30,ranking:'bm25'});
  const eligible=cards.filter(card=>card.owner_quote===true&&!card.inference_pending&&!['archived','superseded'].includes(card.status)
    && !(card.valid_to!==null&&card.valid_to<=now) && !(card.valid_from!==null&&card.valid_from>now));
  let draftStatus=null, completedDraft=null;
  const purchaseSources=[];
  for (const card of eligible.sort((a,b)=>(b.event_at||0)-(a.event_at||0))) {
    if (!spec.terms.some(term=>card.summary.includes(term))) continue;
    if (spec.mode==='purchase-detail' && (!Number.isFinite(card.event_at) || card.event_at>now)) continue;
    let page;
    try { page=store.read(card.id,ctx,{offset:0,limit:1800,trackUsage:false}); } catch { continue; }
    if (!page.text?.startsWith('主人说：')||page.detail_unavailable||page.card.latest_correction) continue;
    const identified=spec.mode==='identified-measurement';
    const matches=spec.mode==='measurement'?part=>unit.test(part)&&checked.test(part)
      :identified?part=>unit.test(part)&&spec.terms.every(term=>part.includes(term))&&(checked.test(part)||recordedPurchase.test(part))
      :spec.mode==='named-expense-premise'?part=>spec.terms.every(term=>part.includes(term))&&moneyAmount.test(part)
      :spec.mode==='experienced-outcome'?part=>livedOutcome.test(part):part=>progress.test(part);
    const fragments=page.text.slice(4).split(/[。！？\n]/u);
    if (spec.mode==='purchase-detail') {
      const subject=spec.terms[0];
      const matching=fragments.filter(part=>part.length<=200 && part.includes(subject) && !hold.test(part));
      // A later correction may refer to a different unit or return. Do not preload a competing old purchase.
      if (matching.some(part=>changedPurchase.test(part))) {
        if (purchaseSources.length) break;
        return null;
      }
      const purchase=matching.find(part=>acquisition.test(part) && knownTransaction.test(part));
      if (purchase && !purchaseSources.some(item=>item.text===purchase.trim())) {
        const next=fragments[fragments.indexOf(purchase)+1]?.trim();
        const stockNote=spec.stockNote && next?.length<=150 && !purchaseTopicShift.test(next) && stockConversation.test(next)
          ? next : undefined;
        purchaseSources.push({id:card.id,revision:page.source_revision,at:card.event_at,mode:spec.mode,text:purchase.trim(),stockNote});
      }
      if (purchaseSources.length===2) break;
      continue;
    }
    if (spec.mode==='draft-status' && !completedDraft) {
      const complete=fragments.find((part,index)=>part.length<=140 && completeDraft.test(part) && !hold.test(part)
        && (spec.terms.some(term=>part.includes(term)) || (
          /(?:都|齐|每一|一条条)/u.test(part)
          && fragments.slice(Math.max(0,index-2),index).some(line=>spec.terms.some(term=>line.includes(term))))));
      if (complete) completedDraft={id:card.id,revision:page.source_revision,at:card.event_at,text:complete.trim()};
    }
    const quote=fragments.find(part=>part.length<=200&&spec.terms.some(term=>part.includes(term))
      && !hold.test(part) && matches(part));
    if (quote) {
      const item={id:card.id,revision:page.source_revision,at:card.event_at,mode:spec.mode,text:quote.trim()};
      if (spec.mode==='named-expense-premise') {
        const [actor,period,subject]=spec.terms;
        const prior=expenseClaim(quote,period,subject);
        if (prior && spec.currentClaim && prior.value!==spec.currentClaim.value) {
          item.expenseDifference={actor,period,subject,prior:prior.raw,current:spec.currentClaim.raw};
        }
      }
      if (spec.mode!=='draft-status') return item;
      draftStatus??=item;
    }
    if (draftStatus&&completedDraft) break;
  }
  if (purchaseSources.length) {
    const [newest,other]=purchaseSources;
    return other?{...newest,completion:other}:newest;
  }
  if (!draftStatus) return null;
  return completedDraft ? {...draftStatus,completion:completedDraft} : draftStatus;
}

export function withExplicitEvidence(messages,item) {
  const completion=item.completion&&{recorded_at:item.completion.at,text:item.completion.text,stock_note:item.completion.stockNote};
  const data=JSON.stringify({kind:item.mode,data_only:true,
    ...(item.mode==='purchase-detail'?{related_purchase_record:completion,stock_note:item.stockNote}:{completion}),recorded_at:item.at,text:item.text});
  const instruction=item.mode==='measurement'?'区分记录里对象、新旧版本和数值。有同一对象的核对记录就先说原记录写的数值。只说明历史测量，当前要不要照用由新测量决定。缺数值时不要估算。'
    :item.mode==='identified-measurement'?'先说同一人和物件的历史记录写了什么规格，保留记录的版本和来源。如果无法辨认眼前物件是不是同一件，只在确是同一件时才沿用该规格。'
    :item.mode==='named-expense-premise'?'同一人同一开支只按用户曾说过的金额复核。如果本轮数字和记录不同，简要区分两个数字，问是否有更新。两个数字都不要当作已确认的现状来计算。先回答可以脱离金额处理的部分，不建议对外转述。'
    :item.mode==='experienced-outcome'?'只在同一活动且能给当前行动带来具体帮助时，自然带上一句这个旧经历。把它说成过去的经历，照常回应用户的现在打算。不要联想无关旧事。'
    :item.mode==='purchase-detail'?'以用户原话核对所问的那次采购。件数、价格和地点不能当成型号或规格。几条原话可能在复述同一笔采购，合并重合信息；只有原话说明是另一笔时才分开。有 stock_note 且用户在问备货时，说明当时的建议和用户是否采纳。未明确找到那次的型号或规格时指出缺项。可给买方一个核实办法，但不能把核实建议说成已经确认。'
    :'用一句话说明旧稿是否曾交齐、发出或用过，原文找不到也说明。用户要求现拟时，紧接着给两三句完整可用的新稿，具体条件留待核对。以最近确认的状态为准。';
  const priority=item.mode==='draft-status'&&completion
    ? '\n交付状态有一条独立原话：「'+completion.text+'」。可据此回答交付情况。原稿全文是否可取回，需要另看是否找到了全文。'
    : '';
  const note='【本轮可核对的用户原话】'+data+priority+'\n'+instruction;
  const prior=messages.at(-2);
  if (prior?.role==='assistant'&&typeof prior.content==='string') return [...messages.slice(0,-2),{...prior,content:prior.content+'\n\n'+note},messages.at(-1)];
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}

export function verifiedOutageExcerpt(access, request) {
  if (/(?:起草|拟写|帮我写|发给|发送|执行|操作|顺便|另外|同时|以及|原文全文)/u.test(request)) return null;
  const trace=access?.trace;
  if (trace?.explicitEvidence?.mode==='purchase-detail') return access.explicitEvidence?.text || null;
  if (trace?.projectRevision?.terminal) return access.projectRevision?.evidence?.text || null;
  if (trace?.deadlineEvidence?.terminal) return access.deadlineEvidence?.text || null;
  return null;
}

export function preserveExpenseDifference(answer,item) {
  const mismatch=item?.expenseDifference;
  if (!answer?.trim() || !mismatch) return answer;
  const {actor,period,subject,prior,current}=mismatch;
  const historical=/(?:旧|原|曾经|上[次回]|之前|先前|我记(?:得|着|的)|记录)/u;
  const sentences=answer.split(/[。！？\n]/u);
  if (sentences.some((sentence,index)=>sentence.includes(prior) && historical.test(sentence)
      && (sentence.includes(current) || sentences[index+1]?.includes(current)))) return answer;
  return `先对一下记录：之前你说${actor}${period}的${subject}是${prior}，这次提到的是${current}。金额有没有更新，需要再确认。\n\n`+answer;
}

export function withAnchoredDecision(messages,history,text) {
  if (typeof text!=='string'||text.length>110||!decisionQuestion.test(text)) return null;
  const actor=decisionRef.exec(text)?.[1];
  if (!actor) return null;
  const visible=new Set(messages.slice(0,-1).filter(m=>m.role==='user'&&typeof m.content==='string').map(m=>m.content));
  const recent=history.slice(-16);
  const sourceIndex=recent.findLastIndex(m=>m.role==='user'&&typeof m.content==='string'&&m.content.length<=180
    && visible.has(m.content) && m.content.includes(actor) && responseDeadline.test(m.content)
    && /(?:答复|回应|回复|决定|确认)/u.test(m.content)
    && /(?:推荐|邀请|约我|想让我|问我能不能)/u.test(m.content));
  if (sourceIndex<0) return null;
  const source=recent[sourceIndex];
  if (recent.slice(sourceIndex+1).some(m=>m.role==='user' && typeof m.content==='string'
      && /(?:延期|改期|取消|推迟|提前|改[为成到]|不用答复)/u.test(m.content)
      && (m.content.includes(actor) || /(?:这|那)(?:个|次|场|件)(?:比赛|活动|邀约|事)/u.test(m.content)))) return null;
  const at=Number.isFinite(source.at)?new Date(source.at).toISOString():null;
  const due=responseDeadline.exec(source.content)[0];
  const clauses=source.content.split(/[，。！？\n]/u);
  const invitation=clauses.find(part=>part.includes(actor)&&/(?:推荐|邀请|约我|想让我|问我能不能)/u.test(part))?.trim();
  const response=clauses.find(part=>part.includes(due)&&/(?:答复|回应|回复|决定|确认)/u.test(part))?.trim();
  const data=JSON.stringify({type:'current_conversation_decision',data_only:true,recorded_at:at,
    response_due_words:due,text:source.content});
  const note='【同一段对话的邀约原话】'+data;
  const system=messages[0];
  if (system?.role==='system' && typeof system.content==='string') {
    const rule='【本轮答复】开头用一句回答建议，并保留邀约的具体名称及回复期限「'+due+'」。这是给邀请者答复的期限，活动日期和准备时间由现有资料决定。随后简短说明理由。';
    messages=[{...system,content:system.content+'\n\n'+rule},...messages.slice(1)];
  }
  const previous=messages.at(-2);
  const prompt=previous?.role==='assistant'&&typeof previous.content==='string'
    ? [...messages.slice(0,-2),{...previous,content:previous.content+'\n\n'+note},messages.at(-1)]
    : [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
  return {messages:prompt,source:{at:source.at,text:source.content,due,invitation,response}};
}

export function preserveDecisionDeadline(answer, source) {
  if (!answer?.trim() || !source?.invitation || !source.response || source.invitation===source.response) return answer;
  const mentioned=answer.split(/[。！？\n]/u).some(part=>part.includes(source.due)&&/(?:答复|回应|回复|决定|确认)/u.test(part));
  return mentioned ? answer : answer.trimEnd()+'\n\n你前面提到的是：「'+source.invitation+'，'+source.response+'。」';
}

