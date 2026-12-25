import { contextLimits, estimatedTokens } from './platform-context-budget.js';

const omitted = JSON.stringify({ data_only:true, context_limited:true,
  evidence_policy:'Result was omitted to fit the context. It provides no evidence.' });

function shorten(value, length) {
  const characters = Array.from(value);
  return characters.length > length ? characters.slice(0,length).join('') : value;
}

function toolView(content, level) {
  let value;
  try { value = JSON.parse(content); } catch { return omitted; }
  if (typeof value?.text === 'string' && value.text.trim()) {
    const {source_turn, ...page}=value;
    const text=shorten(page.text,level===1?1000:360);
    const truncated=text.length!==page.text.length;
    return JSON.stringify({...page,text,hasMore:page.hasMore||truncated,
      ...(truncated?{context_limited:true}:source_turn&&level===1?{source_turn}:{})});
  }
  const field=Array.isArray(value?.cards)?'cards':Array.isArray(value?.items)?'items':null;
  if (!field) return content.length<=900?content:omitted;
  const rows=value[field].slice(0,level===1?4:2).map(row=>{
    const {evidence_ranges,matched_terms,...details}=row;
    return {...details, ...(typeof row.summary==='string'?{summary:shorten(row.summary,level===1?100:55)}:{})};
  });
  return JSON.stringify({...value,[field]:rows,context_limited:true});
}

export function fitMemoryFollowup(bot, messages, baseLength, tools) {
  const budget=contextLimits(bot).input-256-(tools?.length?estimatedTokens(tools):0);
  const fits=items=>estimatedTokens(items)<=budget;
  if (fits(messages)) return messages;

  const base=messages.slice(0,baseLength);
  const tail=messages.slice(baseLength);
  const compact=level=>tail.map(message=>message.role==='tool'
    ? {...message,content:toolView(message.content,level)} : message);
  const moderate=compact(1);
  if (fits([...base,...moderate])) return [...base,...moderate];
  const small=compact(2);
  if (fits([...base,...small])) return [...base,...small];

  // Preserve system instructions and this turn. Remove complete old turns only.
  const firstUser=base.findIndex(message=>message.role==='user');
  if (firstUser>=0) {
    const prefix=base.slice(0,firstUser);
    for (let start=firstUser+1;start<base.length;start++) {
      if (base[start].role!=='user') continue;
      const recent=[...prefix,...base.slice(start)];
      if (fits([...recent,...small])) return [...recent,...small];
    }
  }

  // Tool-call exchanges are atomic. If an older exchange must go, keep the newest
  // complete one and never leave a tool result without its declaring call.
  const core=firstUser>=0?[...base.slice(0,firstUser),base.at(-1)]:base;
  for (let start=1;start<small.length;start++) {
    if (small[start].role==='assistant' && fits([...core,...small.slice(start)]))
      return [...core,...small.slice(start)];
  }
  return null;
}

export function fitMemoryOutputReserve(bot, messages) {
  const budget = contextLimits(bot).input - 256;
  if (estimatedTokens(messages) <= budget) return messages;

  const compact = messages.map(message => {
    if (message.role !== 'tool') return message;
    let result;
    try { result = JSON.parse(message.content); } catch { return message; }
    if (!Array.isArray(result?.cards) || result.text) return message;

    // The final response cannot call tools. Keep every card and its evidence.
    const cards = result.cards.map(({suggested_read_offset, suggested_chunk_id, offset_unit, ...card}) => card);
    return {...message, content:JSON.stringify({...result,cards})};
  });
  return estimatedTokens(compact) <= budget ? compact : null;
}

export function isMemoryToolMarkup(value) {
  return /^\s*<(?:tool_call(?:s|_begin)?[>\s]|[|｜]{2}DSML[|｜]{2}\s*(?:calls|invoke)[>\s])/iu.test(String(value||''));
}

export function fitMemoryAnswerRetry(bot, base, toolMessages, evidenceScopeId, {preserveResults=false, conciseSearch=false}={}) {
  const budget=contextLimits(bot).input-256;
  const fits=items=>estimatedTokens(items)<=budget;
  const current=base.at(-1);
  if (current?.role!=='user') return null;
  const lead=base.slice(0,-1);
  const rule='以下为已取得的只读记忆资料。原话归属、版本与不确定性仍需区分。请直接用自然语言答复当前用户，没有可核实的细节就说明。'
    +(conciseSearch?' 请求包含草稿时，先简述已核实的状态，再给一段完整简短的草稿。':'');
  const read = message => {
    try {
      const page=JSON.parse(message.content);
      return Boolean(page?.id&&page.text&&!page.error&&!page.detail_unavailable);
    } catch { return false; }
  };
  const source=toolMessages.filter(message=>message.role==='tool')
    .sort((a,b)=>Number(read(b))-Number(read(a)));
  const allowed=[];
  const render=parts=>{
    const data=[rule,...parts].join('\n');
    if (bot.localProfile && lead[0]?.role==='system') {
      return [{...lead[0],content:lead[0].content+'\n\n'+data},...lead.slice(1),current];
    }
    const preceding=lead.at(-1);
    if (preceding?.role==='assistant' && typeof preceding.content==='string') {
      return [...lead.slice(0,-1),{...preceding,content:preceding.content+'\n\n'+data},current];
    }
    return [...lead,{role:'assistant',content:data},current];
  };
  if (!fits(render([]))) return null;
  let hasReadEvidence=false;
  for (const message of source) {
    const original=preserveResults && (!conciseSearch || read(message));
    const result=original ? message.content : toolView(message.content,2);
    if (result===omitted || allowed.includes(result)) continue;
    if (!fits(render([...allowed,result]))) {
      if (original) return null;
      continue;
    }
    allowed.push(result);
    hasReadEvidence ||= read(message) && (!evidenceScopeId || new RegExp('\\b'+evidenceScopeId+'\\b').test(result));
  }
  return {messages:render(allowed),hasReadEvidence};
}
