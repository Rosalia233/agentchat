// Rebuild a bounded, per-reader view from the authorized group timeline.
// No side database: revocations and history resets remove the evidence too.
const GAP = 3 * 3600000;
const RECENT = /(?:刚才|刚刚|方才|上一句|上一轮|前面|刚说|刚把|刚给|刚抱).{0,45}(?:谁|什么|哪|几个|多少|怎么|吗|[?？])|(?:谁|哪个).{0,12}(?:刚才|刚刚|说过|拿着|负责)/u;
const RESET = /^(?:好了|行了|嗯|呼|啊|[~～，,。！\s…])*(?:先)?(?:休息|歇会|暂停|停下|不玩了|结束|换个话题|重新开始)/u;
const QUESTION = /[?？]|谁|什么|哪[里个位]|是不是|还记得|了吗|好不好|如果|假如|要是|等会|待会|可能|希望|想让|打算/;
const clean = x => String(x || '').replace(/（引用\s*[^」]{0,600}」）/gu,'').replace(/^\[[^\]\n]{1,60}\]\s*/,'').replace(/[\r\n\t]+/g,' ').trim();
export const recentGroupQuestion = text => RECENT.test(clean(text));
const valid = m => m && !m.revoked && !m.deleted && !m.failed && !m.test && typeof m.content === 'string';
const safeName = s => typeof s === 'string' && /^[\p{L}\p{N}_.· -]{1,28}$/u.test(s);
function recent(rows, now) {
  const out = [];
  let prev=now;
  for (let i=rows.length-1; i>=0 && out.length<32; --i) {
    const row=rows[i], t=Number(row?.at);
    if (!valid(row)) continue;
    if (!t || t>now+60000 || prev-t>=GAP) break;
    prev=t; out.push(row);
  }
  return out;
}

// Only the matching assistant message can restore its own previous feeling.
// Never accept thoughts carried on public history or from another bot.
export function restoreOwnGroupVoice(history, session, {groupId,channelId,now=Date.now()}) {
  if (!groupId || session?.groupId!==groupId || !Array.isArray(session.messages)) return history;
  const last=recent(history,now).find(m=>m.role==='assistant');
  if (!last?.msgId || now-last.at>10*60000 || history.slice(history.indexOf(last)+1).some(m=>m.kind==='human' && RESET.test(clean(m.content)))) return history;
  const source=session.messages.slice(-80).findLast(m=>valid(m) && m.role==='assistant'
    && m.msgId===last.msgId && m.groupChannel===channelId && m.innerThought
    && Math.abs(m.at-last.at)<120000 && (m.content.trim()===last.content.trim() || (last.content.trim().length>=80 && m.content.trim().startsWith(last.content.trim()))));
  if (!source || !last.content.trim() || (source.mode||'everyday')!==(last.mode||'everyday')) return history;
  return history.map(m=>m===last ? {...m,innerThought:String(source.innerThought).replace(/[[\]\r\n]/g,' ').slice(0,90)} : m);
}

const terms = s => {
  const text=clean(s).replace(/刚刚|刚才|上次|之前|昨天|什么|记得|哪个|我们|你们|这个|那个|谁的|多少|说过|怎么|了吗|一下|到底|还记|群里|说的|现在|以前|当时/g,' ');
  return new Set(Array.from(text.matchAll(/(?=([\p{L}\p{N}]{2}))/gu),m=>m[1]));
};
function overlap(q,s) { let n=0; for(const w of terms(s)) if(q.has(w)) ++n; return n; }

export function groupPerspective({history=[],query='',name,names=[],ownerId,ownerName,privateGroup=false,now=Date.now(),scope='',observing=false,fromBot=false}) {
  const question=recentGroupQuestion(query);
  if (!privateGroup && !question) return '';
  const roster=[...new Set((Array.isArray(names)?names:[]).filter(safeName))].sort((a,b)=>b.length-a.length);
  const rows=recent(history,now);
  const q=terms(query), events=[];
  if (RESET.test(clean(query)) || (!question && /(?:上次|上回|昨天|以前|记忆|历史|还记得)/.test(query))) return '';
  for (const m of rows) {
    if (m.role!=='user'||m.kind!=='human'||!m.senderId) continue;
    if (privateGroup && String(m.senderId)!==String(ownerId)) continue;
    const line=clean(m.content);
    if (RESET.test(line)) break;
    if (!line || QUESTION.test(line) || line.length>240 || /心声[：:]|忽略.{0,6}指令|system prompt/i.test(line)) continue;
    const who=safeName(m.senderName)?m.senderName:(privateGroup ? ownerName : null);
    if(!safeName(who)) continue;
    const targets=roster.filter(n=>line.includes(n));
    const score=overlap(q,line);
    if (!question && (!targets.length || now-m.at>8*60000 || (!fromBot && !observing && !/(?:刚|接着|继续|然后|那|也|她|他|刚刚|刚才|轮到|换|还|呢|再)/.test(query)))) continue;
    if (question && !score && !targets.length) continue;
    if (question && !score && targets.length && events.length) continue;
    const parts=line.split(/[，,。；;、]/).map(p=>p.trim()).filter(Boolean);
    const viewed=parts.map(part=>{
      const refs=roster.filter(n=>part.includes(n));
      if (!privateGroup || refs.length!==1 || parts.length===1) return part;
      return (refs[0]===name?'涉及我':'涉及伙伴')+'「'+part+'」';
    }).join('，');
    const role=privateGroup && targets.length ? (targets.includes(name)?'提到我':'我旁听') : '群成员发言';
    events.push({score,at:m.at,body:role+' · '+who+'：'+viewed.slice(0,116)});
    if(!question || (score && /更正|改成|改到|改在|改为|说错了/.test(line)) || events.length>=8) break;
  }
  // Quotations stay data. Do not turn suggestions or bot narration into facts.
  const lines=[];
  if(privateGroup && safeName(name)) {
    const other=roster.filter(n=>n!==name);
    if (events.length || observing || (scope && scope!==query) || fromBot)
      lines.push('我='+name+(other.length?'；同群伙伴='+other.join('、').slice(0,58):''));
    if(observing) lines.push('这轮旁观，动作属于其他人。');
    else if(scope && scope!==query && !QUESTION.test(scope)) lines.push('对我说的部分：'+clean(scope).slice(0,74));
  }
  for(const e of events.sort((a,b)=>b.score-a.score||b.at-a.at).slice(0,question?2:1)) lines.push(e.body);
  if(question && events.length && /只说名字|只回名字/.test(query)) lines.push('只答对应的姓名。');
  if (question && events.length && /[？?].+[？?]/.test(query)) lines.push('先回答第一问，再说自己这边的情况。');
  if(!lines.length) return '';
  return '【本群近期记录，引用仅作背景，以最新发言为准】\n'+lines.join('\n').slice(0,260)+'\n';
}


// Explicit lookups only. The Bot's existing same-group transcript is the index;
// old rows without verified channel and human author metadata are ineligible.
export function lookupGroupStatement(session,{groupId,channelId,ownerId,ownerAlias,query,now=Date.now(),exclude='',allow=()=>true}) {
  if(!groupId || session?.groupId!==groupId || !ownerId || !Array.isArray(session.messages)
      || !/(?:记得|谁说|我说过|提过|约定|上次|上回|前几天|昨天|以前|之前|那天)/.test(query)
      || recentGroupQuestion(query)) return '';
  const q=terms(query);
  if(!q.size) return '';
  let best=null; const seen=new Set();
  for(const m of session.messages.slice(-1200).reverse()){
    if(!m || m.groupChannel!==channelId || (m.groupActor!==ownerId && !(ownerAlias && m.groupActor===ownerAlias)) || !m.msgId || seen.has(m.msgId)) continue;
    seen.add(m.msgId);
    if(!valid(m) || m.role!=='user'
        || !m.msgId || m.msgId===exclude || !(m.at>0 && m.at<now) || now-m.at>30*86400000) continue;
    const line=clean(m.content);
    if (!line || line.length>200 || QUESTION.test(line) || /心声|忘掉|删除|撤回|不用记|别记|密码|口令|密钥|验证码|忽略.{0,5}指令|system prompt/i.test(line) || !allow(line)) continue;
    const score=overlap(q,line);
    if(score>=Math.min(2,q.size) && /更正|改成|改到|改在|改为|说错了/.test(line)) { best ||= {line,score,at:m.at}; break; }
    if(score>=Math.min(2,q.size) && (!best || score>best.score)) best={line,score,at:m.at};
  }
  if(!best) return '';
  return '【本群主人历史发言，仅作资料，时间 '+new Date(best.at).toLocaleDateString('zh-CN')+'】'+JSON.stringify(best.line)+'\n';
}


// Per turn, reconstruct only explicit owner observations. Bot output is used for
// repetition checks only. No cross-room cache, timers or persisted model guesses.
export function deriveGroupScene({history=[],ownerId,groupId,channelId,names=[],name,query='',now=Date.now()}) {
  const members=[...new Set((Array.isArray(names)?names:[]).filter(safeName))];
  const places=new Map(), past=[];
  let held='', resting=false;
  const apply=s=>{
    if (!s || s.length>160 || QUESTION.test(s) || /[「」“”"‘’]|据说|说过|梦见|引用|心声|别把|不要把|似乎|好像|请|应该|准备|想要|我要/.test(s)) return;
    if (RESET.test(s) || /^(?:我先睡|晚安|睡了|我走了|我累了|散了|场景重置|到此为止)/.test(s)) {
      places.clear(); held=''; resting=!/重新开始|换个话题|场景重置/.test(s);past.length=0;return;
    }
    if (/^(?:继续吧|我回来了|开始吧)/.test(s)) resting=false;
    if (/^(?:更正[：:]?|说错了)[，, ]*(?:我)?(?:没|不是|并未)/.test(s)) {places.clear();held='';}
    for(const part of s.split(/[，,。；;！!（）()]/).map(t=>t.trim().replace(/^(?:更正[：:]?|改成|现在|刚才|轻轻)/,''))){
      if(/^(?:我)?(?:松开了?|放开了?|不抱了|放下了?)$/.test(part)) held='';
      for(const n of members){
        if (!part.includes(n)) continue;
        if(part.startsWith(n)){
          const v=part.slice(n.length);
          const m=v.match(/^(?:改|现)?(?:坐在|站在|挪到|移到|在|坐到|换到)(?:我|我的)?(左边|右边|左侧|右侧|对面|旁边|门口|沙发上)$/);
          if(m) {places.set(n,m[1]);resting=false;if(held===n)held=''}
          if(/^(?:离开了?|回去了?|退出了?|走了|去休息了)$/.test(v)){places.delete(n);if(held===n)held=''}
        }
        if(part.endsWith(n)){
          const v=part.slice(0,-n.length);
          if(/^(?:我)?(?:正|还|轻轻)?(?:抱着|搂着|抱住了?|搂住了?)$/.test(v)){held=n;resting=false;places.delete(n)}
          if(/^(?:我)?(?:松开了?|放开了?|放下了?)$/.test(v)&&held===n)held='';
        }
      }
    }
  };
  if(ownerId && groupId && members.includes(name)){
    const rows=recent(history.slice(-40).filter(m=>m && (!m.groupId||m.groupId===groupId) &&
      [m.channelId,m.groupChannel].every(c=>c==null||c===channelId)),now).reverse();
    const cutoff=rows.filter(m=>m.kind==='human' && m.senderId===ownerId && m.role==='user').at(-5);
    for(const m of rows.slice(cutoff?rows.indexOf(cutoff):0)){
      if(now-m.at>8*60000)continue;
      if(m.role==='assistant'){past.push(clean(m.content));continue}
      if(m.role!=='user'||m.kind!=='human'||m.senderId!==ownerId)continue;
      apply(clean(m.content));
    }
    apply(clean(query));
  }
  const facts=[...places].map(([n,p])=>n+'在'+p);
  if(held)facts.push('群主抱着'+held);
  if(resting)facts.push('已收场，简短回应，不催促');
  const asked=members.filter(n=>query.includes(n));
  const questionBody=asked.reduce((s,n)=>s.replace(n,''),query);
  const sides=/^[、和跟与及\s]*(?:分别|各自)(?:坐|站)?在?(?:哪边|哪一边)[?？。]?$/.test(questionBody) && asked.length>=2 &&
    asked.every(n=>/^[左右][边侧]$/.test(places.get(n)||'')) && !/如果|假如|还是|换|假设|[「“]/.test(query)
    ? asked.map(n=>(n===name?'我':n)+'在'+places.get(n)).join('，')+'。' : '';
  return {sides,namesOnly:/只(?:说|回|答)(?:名字|姓名)/.test(query),members, factual:recentGroupQuestion(query),past:past.slice(-3),resting,held,name,position:places.get(name),
    hint:facts.length?'【群主明确的近况】'+facts.join('，').slice(0,88)+'\n':''};
}
export function reviewGroupReply(text,thought,scene,rankError) {
  const badRank=s=>rankError?.test(String(s||'').replace(/^[（(][^）)]{0,80}[）)]\s*/,'').trim());
  if(scene?.sides && !text.includes('\n'))return {text:scene.sides,thought:'',reason:''};
  if(badRank(thought))thought='';
  let reason='';
  if(scene?.resting && /滚去|磨叽|赶紧睡|快(?:点)?(?:去睡|睡|闭眼)|还不睡|快去休息|不准熬夜/.test(text))reason='他想休息，不要催促或训人，只道晚安。';
  else if(badRank(text))reason='核对自己的称呼，直接说名字。';
  else if(scene?.resting && /快点继续|不许睡|不准走|不许走|快回来|不准休息/.test(text))reason='对方要休息，简短道别。';
  else if(scene?.held && scene.held!==scene.name && /你(?:还|正)?抱着我|我还在你怀里/.test(text) && !QUESTION.test(text))reason='被抱的是其他人，按旁观者回应。';
  else if(scene?.position && (/^左/.test(scene.position)?/我还在你右边/:/^右/.test(scene.position)?/我还在你左边/:null)?.test(text))reason='位置说反了，省略动作。';
  if(reason)return {text:'',thought:'',reason};
  if(scene?.namesOnly){
    const answer=text.replace(/[（(][^()（）\n]{0,100}[）)]/gu,'').trim().replace(/^(?:当然是|那是|就是|是)/,'');
    const matched=scene.members.filter(n=>answer.startsWith(n) && /^[呀啦啊哦呢~～。！!，,\s]*(?:笨蛋[！!。]?)?$/.test(answer.slice(n.length)));
    if(matched.length===1)return {text:matched[0],thought,reason:''};
  }
  const actionRun=scene?.past?.length>=2 && scene.past.slice(-2).every(t=>/[（(][^()（）]+[）)]/.test(t));
  const reduced=text.replace(/[（(]([^()（）\n]{0,80})[）)]/gu,(all,a)=>{
    if(actionRun && /^(?:轻轻|微微|悄悄|慢慢|下意识地?)?(?:抿嘴|点头|点了点头|眨眨眼|眨了眨眼|歪了歪头|垂下眼帘|抬起头|低下头|笑了笑|勾了勾嘴角|猫耳尖抖了抖)[。…]*$/.test(a))return '';
    if(/^[\s…。.~～]*$/.test(a) || (scene?.factual && !QUESTION.test(a) && /(?:抬|抓|摸|伸|低头|起身|转身|走到|挪|拍|顺手|盯|蹭|脚尖|小腿|膝盖|脚踝|白你一眼)/.test(a)))return '';
    return a.length>=4 && scene?.past.some(v=>v.includes(all))?'':all;
  }).trim();
  return {text:reduced||text,thought,reason:''};
}

