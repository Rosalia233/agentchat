export function makeOwnerSourceTurn(card, text, offset = 0, totalChars = text?.length) {
  if (card.record_author !== 'owner' || card.provenance !== 'user-confirmed'
      || offset !== 0 || typeof text !== 'string' || !text.trim() || text.length !== totalChars || text.length > 320) return undefined;
  return {
    card_id: card.id,
    source_revision: card.source_revision ?? 1,
    speaker: 'bot-owner-record',
    span: { start: 0, end: text.length },
    verbatim: text,
    ...describeQuotedSpans(text),
  };
}

function describeQuotedSpans(text) {
  const quotes = [...text.matchAll(/“[^“”]+”|「[^「」]+」|"[^"\r\n]+"/gu)];
  const spans = [];
  let start = 0;
  const addNarration = end => {
    const parts = text.slice(start,end).match(/[^。！？；\n]*[。！？；\n]|[^。！？；\n]+$/gu) || [];
    for (const narration of parts) {
      // Expose unambiguous clause-initial first person as a reading aid. The original stays verbatim.
      // Unmatched quote marks or a speech introducer can change the speaker, so leave those alone.
      const identified = /[“”「」"]/u.test(narration) ? narration : narration.replace(/(^|[。！？；，,]\s*)我(?!们)(?=\p{Script=Han})/gu,
        (firstPerson, boundary, offset) => /[说问答:：]\s*$/u.test(narration.slice(0,offset)) ? firstPerson : boundary+'提交记录的用户');
      const report = /逢人就说|转述[了的是：:]|声称|据[^，。：:]{1,16}所说|^[^，。：:]{0,20}听说/u.test(narration);
      spans.push({voice:report?'记录作者转述他人说法':'记录作者叙述',text:narration,
        ...(identified!==narration?{actor_hint:identified}:{})});
    }
  };
  for (const quote of quotes) {
    addNarration(quote.index);
    spans.push({voice:'记录中引用的原话',text:quote[0]});
    start = quote.index+quote[0].length;
  }
  addNarration(text.length);
  return quotes.length || spans.some(span=>span.actor_hint || span.voice==='记录作者转述他人说法') ? {voiced_spans: spans} : {};
}

function singleOwnerSourceTurn(projected) {
  // A second candidate can carry a correction or another event. Leave disambiguation to the scoped reader.
  if (projected.length !== 1) return null;
  const {memory, view} = projected[0];
  const turn = view.source_turn;
  if (view.provenance !== 'user-confirmed' || view.correction_version !== undefined
      || view.status === 'superseded' || view.task_state === 'SUPERSEDED'
      || !turn?.verbatim || turn.card_id !== memory.cardId) return null;
  return turn;
}

export function selectOwnerTimeoutSource(projected, request) {
  if (/起草|拟写|帮我写|发给|发送|执行|操作|建议/u.test(request)) return null;
  const turn = singleOwnerSourceTurn(projected);
  return turn ? {...turn, mode:'owner-source-timeout-quote', answer:'本地模型等待超时。你留的相关记录是：“'+turn.verbatim+'”'} : null;
}

export function selectOwnerSourceAnswer(projected, request) {
  if (/read_memory|调用|逐字|原话/u.test(request)) return null;
  const turn = singleOwnerSourceTurn(projected);
  if (!turn) return null;
  const { view } = projected[0];
  const identifier = selectIdentifierAnswer(turn.verbatim, request);
  if (identifier) return { ...turn, answer:identifier, mode:'owner-source-identifier' };

  // This path is for a single retrospective question about the disposition of an identified item.
  // Mixed requests still use the model and the existing scoped tools.
  if (!/(?:上次|之前|当时|以前|那次|那回|此前|记录)/u.test(request)
      || !/(?:(?:怎么|如何)(?:处理|收尾|结案|了结|善后)(?:的)?(?:吗|来着)?|处理结果(?:是什么|如何)?)[？?。]?\s*$/u.test(request)
      || /为什么|原因|多少|金额|几点|哪天|地点|还是|要不要|建议|该怎么|帮我|起草|拟|写|发给|发送|现在|以后|同时|顺便|另外|以及|[；;]|[？?].+\S/u.test(request)) return null;
  const normalized = request.normalize('NFKC').toLowerCase();
  if (view.task_state !== 'RESOLVED' || !Array.isArray(view.task_subjects)
      || !view.task_subjects.some(subject => typeof subject === 'string' && subject.trim() && normalized.includes(subject))) return null;
  return { ...turn, answer:'你留的记录写的是：“'+turn.verbatim+'”', mode:'owner-source-quote' };
}

export function selectVerifiedOwnerSource(projected, request, access) {
  if (projected.length !== 1 || /read_memory|调用|逐字|原话/u.test(request)) return null;
  const lookupShape = /(?:怎么|如何)(?:处理|收尾|结案|了结|善后)|处理结果|的(?:校验代号|批号|工单号|货号|编号|代号)/u;
  if (!lookupShape.test(request)) return null;
  const {memory,view}=projected[0];
  if (view.provenance!=='user-confirmed' || view.correction_version!==undefined || view.status==='superseded') return null;
  try {
    const page=access.store.read(memory.cardId,access.ctx,{limit:321,trackUsage:false});
    if (page.hasMore || page.detail_unavailable || page.card.latest_correction || page.card.detail_ref?.checksum!==view.source.checksum) return null;
    return selectOwnerSourceAnswer([{memory,view:{...view,task_subjects:page.card.task_subjects,
      source_turn:makeOwnerSourceTurn(page.card,page.text,page.offset,page.totalChars)}}],request);
  } catch { return null; }
}

function selectIdentifierAnswer(text, request) {
  // An identifier is evidence only when its own clause names both the requested entity and field.
  // Keep compound questions, partial matches, corrections and ambiguous clauses on the model route.
  const parts = request.split(/[，,：:。]/u);
  const singleQuestion = parts.pop()?.trim();
  const preface = parts.join('，').trim();
  if (preface && (!/^(?:请)?(?:回忆|记得|按|根据|查|核对|翻看)/u.test(preface) || /怎么|如何|多少|为什么|另有|顺便|分别|并且/u.test(preface))) return null;
  const match = singleQuestion?.match(/^([^\s的]{2,30})的(校验代号|批号|工单号|货号|编号|代号)(?:是)?(?:什么|哪个|多少|啥)[？?]?$/u);
  if (!match || /另一个|还是|同时|顺便|以及|和.*的/u.test(match[1]) || /[？?].+\S|还要|顺便|分别/u.test(request)) return null;
  const [,entity,field] = match;
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&');
  const namedField = new RegExp('^'+escape(entity)+'的?'+escape(field)+'(?:是|为|[：:])\\s*([A-Za-z0-9][A-Za-z0-9._-]{1,39})$','iu');
  const scoped = text.split(/[。！？\n；;]+/u).map(part=>part.trim()).filter(part=>part.startsWith(entity));
  if (scoped.length !== 1) return null;
  const exact = scoped[0].match(namedField)?.[1];
  if (exact && /[0-9]/u.test(exact)) return `记录写的是：${entity}的${field}是 ${exact}。`;

  const alias = field === '校验代号' ? '(?:校验代号|代号)' : escape(field);
  const noValue = new RegExp('^'+escape(entity)+'(?:的?'+alias+'(?:未记录|未写|没有记录)|只有[^，,]{1,30}[，,](?:记录)?(?:未写|没写|未记录|没有记录)(?:它的|该)?'+alias+')$','u');
  return noValue.test(scoped[0]) ? `这条记录没写${entity}的${field}。` : null;
}
