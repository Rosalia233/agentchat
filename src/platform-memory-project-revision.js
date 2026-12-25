const namedWork = /(?:那个|那部|那篇|那份|那项|咱们的|我们写的|我们做的)([\p{L}\d·]{1,18}?)(?:的)?(?:故事|剧本|小说|方案|草稿|项目|清单)/u;
const quotedTitle = /《([^《》\s]{1,24})》/gu;
const introducedTitle = /(?:说到|说起|关于|提到)([\p{L}\d·]{2,16})(?=[，。！？；\n])/u;
const revisionWords = /(?:纠正|更正|重来|作废|不算|旧版不用|改成|改为|改用|改回|换成)/u;
const settledRevision = /(?:我得纠正|我纠正|我更正|现(?:在|版本).{0,8}(?:是|用|改)|这(?:段|版|个设定).{0,12}(?:重来|作废|不算)|旧版.{0,8}(?:不用|作废|不算)|已经.{0,8}(?:改成|改为|改用|改回)|确定.{0,8}(?:改成|改为|改用))/u;
const tentative = /(?:想|可能|考虑|或许|也许|要不要|还没(?:定|想好)).{0,10}(?:纠正|更正|重来|改成|改为|改用|换成)/u;
const repeatingSchedule = /(?:每(?:个)?周|每(?:个)?星期|每月|每天).{0,18}(?:更|写|排练|更新|提交|开会|检查|公布)/u;
const settledSchedule = /(?:约定|说好|定了|定下|固定|恢复|改为|改成)/u;
const stoppedSchedule = /(?:已经停更|暂时停更|暂停更新|停止更新|取消.{0,24}(?:更新|排练|提交|开会|检查|公布)|(?:更新|排练|提交|开会|检查|公布).{0,18}(?:已取消|暂停了|取消了|先暂停)|不再.{0,24}(?:更新|排练|提交|开会|检查|公布))/u;
const uncertainSchedule = /(?:建议|提议|可能|要不要|考虑|打算|计划要|如果|要是|尚未|还没|先别|并未|没有|并非|是不是|是否)/u;
const projectedNotes = new WeakSet();
const currentProjectState = /(?:现在|当前|现行|现用|最近一次更正|最新)(?:的)?(?:设定|版本)/u;
const projectScheduleQuery = /(?:更新安排|更新频率|更新周期|还更不更|还(?:会|按|是).{0,12}更新)/u;
const otherProjectWork = /(?:上次|上回|前面|旧版|先前|之前|原文|逐字|对比|角色名单|情节|结局|来源|为什么|怎么|另外|顺便|还有|以及|接着写|续写|改写)/u;
const scheduleWords = new Intl.Segmenter('zh-CN',{granularity:'word'});
const generalProjectWords = new Set(['说到','上次','之前','上礼拜','礼拜','最近','昨天','当时','开始','这次','原来','设定','更正','纠正','确认','这个','那个','版本','旧版','这版','改成','一段','故事','计划','重来','作废','取消','更新','写作','哪里','事情','稿子','后来']);
const recurringSlot=/(?:每(?:个)?(?:周|星期)[一二三四五六日天](?:早上|上午|下午|晚上|夜里)?)/u;
const acknowledgesSchedule=/(?:^(?:行|好|嗯|对|可以)[，,。\s]|那就|就这么定|说定了|我们定|咱(?:俩|们)定)/u;
const changedTopic = /^(?:另外|换个话题|再说|对了[，,]?(?:另外|还有))|(?:另一(?:篇|部|个|项|件)|换个(?:项目|故事))/u;
const settingsRecap = /(?:梳理|回顾|整理|顺一遍|捋一遍|复述|理一下|对一下).{0,16}(?:设定|版本)|(?:设定|版本).{0,10}(?:梳理|顺一遍|捋一遍|复述)/u;
const requiresFullHistory = /(?:所有|完整|从头到尾|全文|逐段|逐字|原话|截图|链接|出处|情节|对白|结局|人物关系|角色名单|哪一章|具体做了什么|写一段|写一章|直接写|(?:然后|再接着).{0,6}写|发给|发送|另外|顺便|还有|以及|不(?:用|必|要).{0,8}(?:梳理|总结|回顾|整理|理一下))/u;

export function isProjectRevisionNote(message) {
  return projectedNotes.has(message);
}

export function canAnswerCurrentProjectState(revision, query, {linkedRecap=false}={}) {
  if (revision.schedule?.state==='paused' && query.length<=85 && currentProjectState.test(query)
      && projectScheduleQuery.test(query) && !otherProjectWork.test(query)) return true;
  return linkedRecap && query.length<=105 && Boolean(revision.schedule?.linkedFrom)
    && settingsRecap.test(query) && !requiresFullHistory.test(query);
}

function visibleOwnerCard(card, now) {
  return (card.owner_quote || card.record_author==='owner') && !card.inference_pending
    && !['archived','superseded'].includes(card.status) && Number.isFinite(card.event_at) && card.event_at<=now
    && (card.valid_from==null || card.valid_from<=now) && (card.valid_to==null || card.valid_to>now);
}

function original(store,ctx,card) {
  try {
    const page=store.read(card.id,ctx,{limit:620,trackUsage:false});
    if (!page.text || page.detail_unavailable || page.card.latest_correction) return null;
    return {id:card.id,revision:page.source_revision,text:page.text.replace(/^主人说[：:]\s*/u,'')};
  } catch { return null; }
}

function titles(text) {
  return [...new Set([...text.matchAll(quotedTitle)].map(match=>match[1])
    .concat(namedWork.exec(text)?.[1] || [], introducedTitle.exec(text)?.[1] || []))];
}

function findLinkedSchedule(store,ctx,selected,anchor,now) {
  if (typeof store.ownerQuoteContinuation!=='function') return null;
  const segments=[...scheduleWords.segment(selected.evidence.text)].map(word=>word.segment);
  const adjacent=segments.flatMap((word,index)=>word.length===1 && segments[index+1]?.length===1
    ? [word+segments[index+1]] : []);
  const tokens=[...new Set([...segments,...adjacent].filter(word=>/^[\p{Script=Han}]{2,8}$/u.test(word)
    && word!==selected.alias && word!==anchor && !generalProjectWords.has(word)))].slice(0,28);
  if (tokens.length<2) return null;
  const {cards}=store.search(`${anchor} ${tokens.join(' ')} 每周 晚上 更新 一段`,ctx,{limit:30,ranking:'bm25'});
  const established=new Map();
  for (const card of cards) {
    if (!card.owner_quote || !visibleOwnerCard(card,now)) continue;
    const proposal=original(store,ctx,card);
    if (!proposal?.text.includes(anchor) || tokens.filter(token=>proposal.text.includes(token)).length<2) continue;
    const slot=recurringSlot.exec(proposal.text)?.[0];
    if (!slot || !repeatingSchedule.test(proposal.text) || !/(?:想|考虑|提议|约定|写|编)/u.test(proposal.text)) continue;
    const [next]=store.ownerQuoteContinuation(card.id,ctx,'after',{maxTextChars:620});
    if (!next) continue;
    const line=next.text.split(/[。！？\n]/u).find(part=>part.includes(slot) && repeatingSchedule.test(part)
      && settledSchedule.test(part) && acknowledgesSchedule.test(part.trim()) && !uncertainSchedule.test(part)
      && !changedTopic.test(part.trim()) && part.length<=150);
    if (!line) continue;
    established.set(slot,{id:next.id,revision:next.revision,text:line,state:'active',linkedFrom:proposal});
    if (established.size>1) return null;
  }
  return established.values().next().value ?? null;
}

export function findProjectRevision(store,ctx,query,now=Date.now(),{strictScheduleStatus=false,linkedSchedule=false}={}) {
  if (ctx.chatId!=='owner-private' || typeof query!=='string') return null;
  const quoted=[...new Set([...query.matchAll(quotedTitle)].map(match=>match[1]))];
  if (quoted.length>1) return null;
  const anchor=quoted[0] || namedWork.exec(query)?.[1];
  if (!anchor) return null;
  const {cards}=store.search(`${anchor} 设定 纠正 更正 重来 作废 改成 改回`,ctx,{limit:24,ranking:'bm25'});
  const candidates=[];
  for (const card of cards) {
    if (!visibleOwnerCard(card,now) || !card.summary.includes(anchor) || !revisionWords.test(card.summary)) continue;
    const fallback=original(store,ctx,card);
    if (!fallback) continue;
    const sentences=fallback.text.split(/(?<=[。！？])|\n/u).map(line=>line.trim()).filter(Boolean);
    const confirmed=sentences.findIndex(line=>settledRevision.test(line) && !tentative.test(line));
    if (confirmed<0) continue;
    const nearby=sentences.slice(Math.max(0,confirmed-1),confirmed+3).join('');
    const names=titles(nearby).filter(name=>name===anchor || (anchor.length===1 ? name.endsWith(anchor) : name.endsWith(anchor)||name.startsWith(anchor)));
    if (names.length!==1) continue;
    candidates.push({alias:names[0],evidence:{...fallback,text:nearby.slice(0,480)},at:card.event_at});
  }
  const exact=candidates.filter(item=>item.alias===anchor);
  const eligible=exact.length?exact:candidates;
  if (new Set(eligible.map(item=>item.alias)).size!==1) return null;
  const selected=eligible.sort((a,b)=>b.at-a.at)[0];
  const {cards:related}=store.search(`${selected.alias} 每周 每月 更新 约定${strictScheduleStatus?' 暂停 停更 取消 恢复':''}`,ctx,{limit:strictScheduleStatus?18:12,ranking:'bm25'});
  for (const card of related.filter(card=>visibleOwnerCard(card,now) && card.id!==selected.evidence.id && card.summary.includes(selected.alias))
    .sort((a,b)=>b.event_at-a.event_at)) {
    const other=original(store,ctx,card);
    if (strictScheduleStatus) {
      const lines=other?.text.split(/[。！？\n]/u).filter(line=>line.includes(selected.alias)
        && line.length<=160 && !uncertainSchedule.test(line)) ?? [];
      const status = lines.map(line=>{
        const newInterval=/(?:改为|改成|恢复)(.{1,40})/u.exec(line)?.[1];
        if (newInterval && repeatingSchedule.test(newInterval) && !/取消|暂停|不再|停更/u.test(newInterval)) {
          return {...other,text:line,state:'active'};
        }
        if (stoppedSchedule.test(line) && !/(?:只停一次|仅这次|仅限这周|这周跳过|这周停一次|没有取消|不暂停)/u.test(line)) {
          return {...other,text:line,state:'paused'};
        }
        if (repeatingSchedule.test(line) && settledSchedule.test(line) && !/取消|暂停|不再|停更/u.test(line)) {
          return {...other,text:line,state:'active'};
        }
        return null;
      }).filter(Boolean).at(-1);
      if (status) {
        selected.schedule=status;
        break;
      }
      continue;
    }
    const line=other?.text.split(/[。！？\n]/u).find(sentence=>sentence.includes(selected.alias) && repeatingSchedule.test(sentence)
      && /(?:约定|说好|定了|定下|固定)/u.test(sentence) && !/(?:建议|提议|可能|要不要|取消|暂停|不再)/u.test(sentence));
    if (line && line.length<=160) {
      selected.schedule={...other,text:line};
      break;
    }
  }
  if (linkedSchedule && !selected.schedule) selected.schedule=findLinkedSchedule(store,ctx,selected,anchor,now);
  return selected;
}

export function withProjectRevision(messages, revision, {recap=false,concise=false,excludeAbandonedProposal=false}={}) {
  const data=JSON.stringify({data_only:true,project_title:revision.alias,owner_revision:revision.evidence.text,
    owner_schedule:revision.schedule?.state==='paused'?undefined:revision.schedule?.text,
    ...(revision.schedule?.state==='paused'?{owner_schedule_paused:revision.schedule.text}:{}),
    ...(recap && revision.schedule?.linkedFrom && !excludeAbandonedProposal
      ? {earlier_project_excerpt:revision.schedule.linkedFrom.text.slice(0,concise?160:280)}:{})});
  const note='【已核对的项目版本】'+data+'\n只为当前提到的项目使用。按原话区分被替换的设定和现用设定。递推或梳理时，先交代现用设定；资料里缺少的安排保持未知。'
    +(revision.schedule?.state==='paused'?'原来的周期安排已暂停，不能继续按旧频率承诺。':'')
    +(recap?'概括已核实的现用设定、作废的旧设定和已确认的更新时间。只整理当前要求的设定，不代写新章节。':'')
    +(recap && !excludeAbandonedProposal?'earlier_project_excerpt 只说明当时的构思，不能把它当成已写成的情节。':'')
    +(recap && excludeAbandonedProposal?'按更正原话列出仍然成立的设定。更正中被否定的角色、身份和地点只作为作废项，不和新设定合在一起。独立确认的排期仍可说明。':'')
    +(recap && concise?'先用一两句写完现用设定、哪个旧设定已作废、何时更新。总共最多四句。只有用户提到的旧构思需要补充时再简短说明，避免复述整个摘录。':'');
  const projected={role:'assistant',content:note};
  projectedNotes.add(projected);
  return [...messages.slice(0,-1),projected,messages.at(-1)];
}
