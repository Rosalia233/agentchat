import {groupResponseDecision} from './platform-bot-group-policy.js';
import {
  isOwnerPrivateCloudGroup,
  extractBotAliases,
  createPrivateGroupCoordinator,
  formatQuotePrefix,
  describeNonTextAttachments,
} from './platform-private-group-coordinator.js';
import {
  parseGroupDpoCommand,
  resolveGroupDpoTarget,
  buildGroupDpoSampleContext,
} from './platform-dpo-feedback.js';
import { GroupTimelineLedger } from './platform-group-timeline.js';
import { isLocalModelUp, wakeLocalModel } from './local-model-wake.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import WebSocket from 'ws';

function extractAttachments(msg) {
  return Array.isArray(msg?.attachments) ? msg.attachments : (msg?.attachment ? [msg.attachment] : []);
}

export function isFreshRelayMessage(msg, { allowFreshReplay = false, maxLiveAgeMs = 120000, maxReplayAgeMs = 90000 } = {}) {
  const at = Number(msg?.at || 0);
  if (msg?.replayed) {
    return Boolean(allowFreshReplay && at > 0 && (Date.now() - at) <= maxReplayAgeMs);
  }
  if (at > 0 && (Date.now() - at) > maxLiveAgeMs) return false;
  return true;
}

async function hydrateRemoteImages(attachments, cloudBase) {
  const images = (Array.isArray(attachments) ? attachments : [])
    .filter(a => a && a.url && (!a.kind || a.kind === 'image' || a.kind === 'sticker'))
    .slice(0, 4);
  const map = new Map();
  for (const a of images) {
    const raw = String(a.url || '').trim();
    if (!raw) continue;
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(raw)) {
      if (raw.length <= 12 * 1024 * 1024) map.set(raw, raw);
      continue;
    }
    let pathname = raw;
    if (/^https?:\/\//i.test(raw)) {
      try { pathname = new URL(raw).pathname; } catch { continue; }
    } else {
      pathname = raw.split('?')[0];
    }
    if (!pathname.startsWith('/media/') && !pathname.startsWith('/stickers/') && !pathname.startsWith('/builtin-stickers/')) continue;
    try {
      const targetUrl = /^https?:\/\//i.test(raw) ? raw : new URL(raw, cloudBase).href;
      const r = await fetch(targetUrl, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const mime = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!mime.startsWith('image/')) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length || buf.length > 8 * 1024 * 1024) continue;
      map.set(raw, `data:${mime};base64,${buf.toString('base64')}`);
    } catch { /* 单张拉取失败不阻塞对话 */ }
  }
  return { images, map };
}

// The local service connects outward. Model keys and QQA files never go to the relay.
export function startNativeGroupRelays({dataDir,apiBots,safetyGuard=null,cloudBase='https://agent-chat.top',isEmbodied=()=>false,log=console.log,intervalMs=20000,heartbeatMs=25000,reconnectMs=2500}) {
  const connections=new Map(),seen=new Set(),contexts=new Map(),handledDpoCmdIds=new Set(),handledRevokeIds=new Set(),recentPrivateScopes=new Map();let stopped=false,syncing=false,catchupTimer=null,proactiveTickRunning=false;
  const privateCoordinator=createPrivateGroupCoordinator({idleFollowMs:12000});
  const timelineLedger=new GroupTimelineLedger({dataDir});
  const remoteOriginHash=crypto.createHash('sha256').update(cloudBase).digest('hex').slice(0,10);
  const secretsFile=path.join(dataDir,'native-group-relays.json');let secrets={};try{secrets=JSON.parse(fs.readFileSync(secretsFile,'utf8').replace(/^\uFEFF/,''));}catch{}
  const scopesFile=path.join(dataDir,'private-group-scopes.json');
  function loadSavedScopes(){
    try{
      const saved=JSON.parse(fs.readFileSync(scopesFile,'utf8').replace(/^\uFEFF/,''));
      if(saved&&typeof saved==='object'){
        for(const [k,s] of Object.entries(saved)){
          if(s&&s.groupId&&s.ownerId&&Array.isArray(s.groupBots))recentPrivateScopes.set(k,{...s});
        }
      }
    }catch{}
  }
  function saveScopes(){
    try{
      const out={};
      for(const [k,s] of recentPrivateScopes.entries()){
        out[k]={groupId:s.groupId,channelId:s.channelId||'',groupName:s.groupName||'',ownerId:s.ownerId,ownerName:s.ownerName||'主人',ownerPublicId:s.ownerPublicId||'',groupBots:s.groupBots||[]};
      }
      fs.writeFileSync(scopesFile,JSON.stringify(out,null,2),'utf8');
    }catch{}
  }
  loadSavedScopes();
  function readCloudToken(){
    try{return String(JSON.parse(fs.readFileSync(path.join(dataDir,'platform-session.json'),'utf8').replace(/^\uFEFF/,'')).token||'').trim();}catch{return '';}
  }
  async function readRemoteGroupInitialHistory(groupId,channelId,ownerId,candidates=[],opts={}){
    const limit=Math.max(10,Math.min(60,Number(opts?.limit)||28));
    try{
      const token=readCloudToken();
      if(token){
        const chatKey=`group:${groupId}${channelId?':'+channelId:''}`;
        const url=new URL('/api/history?'+new URLSearchParams({chat:chatKey,limit:String(limit)}),cloudBase);
        const res=await fetch(url,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(4000)});
        if(res.ok){
          const payload=await res.json();
          const list=Array.isArray(payload?.messages)?payload.messages:(Array.isArray(payload?.items)?payload.items:[]);
          const mapped=[];
          for(const m of list){
            if(!m||m.revoked===true)continue;
            const attachList=extractAttachments(m);
            const txt=String(m.text||m.content||'').trim()||describeNonTextAttachments(attachList);
            if(!txt)continue;
            const aid=String(m.agentId||(m.fromAgent?m.senderId:'')||'').trim();
            mapped.push({
              id:String(m.id||''),
              role:aid?'bot':'human',
              senderId:String(m.senderId||m.userId||''),
              agentId:aid,
              senderName:String(m.senderName||(aid?'成员':'主人')).trim()||(aid?'成员':'主人'),
              text:txt,
              quotePrefix:formatQuotePrefix(m.quote),
              quote:m.quote||null,
              attachments:attachList,
              at:Number(m.ts||m.at||0)||0,
            });
          }
          if(mapped.length)return mapped;
        }
      }
    }catch{}
    const remoteGroupId=`remote_${remoteOriginHash}_${groupId}`;
    const candByName=new Map(candidates.map(c=>[c.name,c.id]));
    const merged=[];
    const dedup=new Set();
    for(const cand of candidates){
      const targetOwner=apiBots.bots.get(cand.id)?.ownerId||ownerId;
      let groupSess=null;
      try{groupSess=apiBots.sessions?.(targetOwner,cand.id,{scope:'group'})?.find(s=>String(s.groupId||'')===remoteGroupId)||null;}catch{}
      const msgs=Array.isArray(groupSess?.messages)?groupSess.messages.filter(m=>m?.groupChannel===String(channelId||'')).slice(-28):[];
      for(const m of msgs){
        if(!m||m.failed||m.test)continue;
        const raw=String(m.content||m.text||'').trim();
        if(!raw)continue;
        const at=Number(m.at||m.ts||0)||0;
        let role='human',agentId='',senderName='主人',text=raw;
        if(m.role==='assistant'){
          role='bot';agentId=cand.id;senderName=cand.name;
        }else{
          const match=/^\[([^\]]+)\]\s*([\s\S]*)$/.exec(raw);
          if(match){
            senderName=match[1].trim()||'主人';
            text=match[2].trim();
            const matchedId=candByName.get(senderName)||'';
            if(matchedId){role='bot';agentId=matchedId;}
          }
        }
        if(!text)continue;
        const normText=text.replace(/\s+/g,' ').trim().slice(0,96);
        const key=m.msgId?`id:${m.msgId}`:`${Math.floor(at/15000)}|${senderName}|${normText.slice(0,64)}`;
        const hasSemanticDup=merged.some(e=>e.senderName===senderName&&e.text.replace(/\s+/g,' ').trim().slice(0,96)===normText&&(!e.at||!at||Math.abs(e.at-at)<30000));
        if(dedup.has(key)||hasSemanticDup)continue;
        dedup.add(key);
        merged.push({id:String(m.msgId||''),role,senderId:m.groupActor||'',agentId,senderName,text,quotePrefix:'',at});
      }
    }
    merged.sort((a,b)=>(a.at||0)-(b.at||0));
    return merged.slice(-24);
  }
  async function revokeCloudChatMessage(chatKey,msgId){
    if(!chatKey||!msgId)return;
    const token=readCloudToken();
    if(!token)return;
    try{
      await fetch(new URL('/api/history/revoke',cloudBase),{
        method:'POST',
        headers:{'content-type':'application/json',authorization:'Bearer '+token},
        body:JSON.stringify({chat:chatKey,id:String(msgId)}),
        signal:AbortSignal.timeout(5000),
      });
    }catch{/* best-effort */}
  }
  async function readRemotePrivateHistory(bot,conn){
    const token=readCloudToken();
    if(token){
      try{
        const chatKey=`bot:${bot.id}`;
        const url=new URL('/api/history?'+new URLSearchParams({chat:chatKey,limit:'25'}),cloudBase);
        const res=await fetch(url,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(4000)});
        if(res.ok){
          const payload=await res.json();
          const list=Array.isArray(payload?.messages)?payload.messages:(Array.isArray(payload?.items)?payload.items:[]);
          const mapped=[];
          for(const m of list){
            if(!m||m.revoked===true)continue;
            const attachList=extractAttachments(m);
            const txt=String(m.text||m.content||'').trim()||describeNonTextAttachments(attachList);
            if(!txt)continue;
            const isBotMsg=m.fromMe!==true&&(m.fromAgent===true||Boolean(m.agentId)||String(m.senderId||'')!==String(bot.ownerId));
            mapped.push({
              id:String(m.id||''),
              role:isBotMsg?'bot':'human',
              agentId:isBotMsg?bot.id:'',
              senderName:isBotMsg?String(m.senderName||bot.name):'主人',
              text:txt,
              at:Number(m.ts||m.at||0)||0,
            });
          }
          if(mapped.length){
            mapped.sort((a,b)=>(a.at||0)-(b.at||0));
            return mapped;
          }
        }
      }catch{}
    }
    try{
      const privList=(apiBots.sessions?.(bot.ownerId,bot.id)||[])
        .filter(s=>!s.test&&!String(s.title||'').startsWith('【测试】')&&Array.isArray(s.messages)&&s.messages.length>0);
      let sess=conn?.privateSession?privList.find(s=>s.id===conn.privateSession):null;
      if(!sess){
        privList.sort((a,b)=>(Number(b.updatedAt||0)-Number(a.updatedAt||0)));
        sess=privList[0]||null;
      }
      if(!sess)return [];
      return sess.messages
        .filter(m=>m&&!m.failed&&!m.test&&typeof m.content==='string'&&m.content.trim())
        .slice(-25)
        .map((m,i)=>({
          id:String(m.msgId||m.id||`ls_${sess.id}_${i}_${m.at||0}`),
          role:m.role==='assistant'?'bot':'human',
          agentId:m.role==='assistant'?bot.id:'',
          senderName:m.role==='assistant'?bot.name:'主人',
          text:m.content.trim(),
          at:Number(m.at||m.ts||0)||0,
        }));
    }catch{return [];}
  }
  function buildPrivateDpoContext(messages,targetIndex){
    const rawPrev=messages.slice(Math.max(0,targetIndex-12),targetIndex).filter(m=>m&&m.text);
    while(rawPrev.length>0&&rawPrev[rawPrev.length-1].role==='bot')rawPrev.pop();
    const turns=[];let seenUser=false;
    for(const m of rawPrev){
      if(m.role==='bot'){
        if(!seenUser)continue;
        const last=turns[turns.length-1];
        if(last&&last.role==='assistant')last.content=`${last.content}\n${m.text}`;
        else turns.push({role:'assistant',content:m.text});
      }else{
        seenUser=true;
        const last=turns[turns.length-1];
        if(last&&last.role==='user')last.content=`${last.content}\n${m.text}`;
        else turns.push({role:'user',content:m.text});
      }
    }
    const userText=(turns.length&&turns[turns.length-1].role==='user')?turns.pop().content:'';
    return {userText,history:turns.slice(-10)};
  }
  async function handleCloudPrivateDpoCommand(bot,msg,dpoCmd,conn){
    if(!apiBots.dpo)return;
    const rawHistory=await readRemotePrivateHistory(bot,conn);
    const dmList=rawHistory.filter(m=>!(m.id&&msg.id&&String(m.id)===String(msg.id)));
    const entry={id:bot.id,name:String(bot.name||bot.id).trim(),aliases:[]};
    const resolved=resolveGroupDpoTarget({...dpoCmd,quote:msg.quote||null},dmList,[entry]);
    if(!resolved.ok){
      log('[dpo-private] 标注未匹配:',resolved.error,String(msg.text||'').slice(0,60));
      return;
    }
    const {userText,history}=buildPrivateDpoContext(dmList,resolved.targetIndex);
    const mode=typeof apiBots.resolveDpoMode==='function'
      ?apiBots.resolveDpoMode(bot.ownerId,bot.id,{userText,assistantText:resolved.targetMessage.text,history,sessionId:conn?.privateSession||''})
      :'everyday';
    const sessionId=conn?.privateSession||`bot:${bot.id}`;
    const out=apiBots.dpo.recordFeedback(bot.id,bot.name,{
      rating:dpoCmd.rating,
      reason:resolved.reason,
      preferredText:resolved.preferredText,
      userText,
      assistantText:resolved.targetMessage.text,
      history,
      mode,
      scope:'private',
      messageId:String(resolved.targetMessage.id||''),
      sessionId,
    });
    log(`[dpo-private] 已记录 ${bot.name} ${dpoCmd.rating} (private/${mode}${out.record?.paired?'/paired':''}) msg=${resolved.targetMessage.id||'-'}`);
    await revokeCloudChatMessage(`bot:${bot.id}`,msg.id);
  }
  async function handleCloudGroupDpoCommand(msg,dpoCmd,ownerId){
    if(!apiBots.dpo)return;
    const ownerBots=[];
    for(const b of apiBots.bots.values()){
      if(String(b.ownerId||'')!==String(ownerId))continue;
      const cleanName=String(b.name||b.id).trim();
      ownerBots.push({
        id:b.id,
        name:cleanName,
        aliases:extractBotAliases({...b,name:cleanName},apiBots.sisterPromptsFor?.(b.id)?.everydayPrompt||''),
      });
    }
    if(!ownerBots.length)return;
    const rawHistory=await readRemoteGroupInitialHistory(msg.groupId,msg.channelId||'',ownerId,ownerBots,{limit:40});
    const historyList=rawHistory.filter(m=>!(m.id&&msg.id&&String(m.id)===String(msg.id)));
    const resolved=resolveGroupDpoTarget({...dpoCmd,quote:msg.quote||null},historyList,ownerBots);
    if(!resolved.ok){
      log('[dpo-group] 标注未匹配:',resolved.error,String(msg.text||'').slice(0,60));
      return;
    }
    const {userText,history}=buildGroupDpoSampleContext(historyList,resolved.targetIndex,resolved.botId);
    const scope=isOwnerPrivateCloudGroup(msg,ownerId,apiBots)?'private-group':'public-group';
    const mode=typeof apiBots.resolveDpoMode==='function'
      ?apiBots.resolveDpoMode(ownerId,resolved.botId,{userText,assistantText:resolved.targetMessage.text,history})
      :'everyday';
    const chatKey=`group:${msg.groupId}${msg.channelId?':'+msg.channelId:''}`;
    const out=apiBots.dpo.recordFeedback(resolved.botId,resolved.botName,{
      rating:dpoCmd.rating,
      reason:resolved.reason,
      preferredText:resolved.preferredText,
      userText,
      assistantText:resolved.targetMessage.text,
      history,
      mode,
      scope,
      groupId:String(msg.groupId||''),
      groupName:String(msg.groupName||''),
      channelId:String(msg.channelId||''),
      messageId:String(resolved.targetMessage.id||''),
      sessionId:chatKey,
    });
    log(`[dpo-group] 已记录 ${resolved.botName} ${dpoCmd.rating} (${scope}/${mode}${out.record?.paired?'/paired':''}) msg=${resolved.targetMessage.id||'-'}`);
    await revokeCloudChatMessage(chatKey,msg.id);
  }
  function close(id){const c=connections.get(id);connections.delete(id);if(c){clearTimeout(c.retry);clearInterval(c.heartbeat);c.heartbeat=null;c.socket?.close();}}
  function scheduleCatchup(){
    if(stopped||!recentPrivateScopes.size||catchupTimer)return;
    catchupTimer=setTimeout(async()=>{
      catchupTimer=null;
      if(stopped||apiBots.groupInferencePaused())return;
      const token=readCloudToken();
      if(!token)return;
      for(const scope of recentPrivateScopes.values()){
        try{
          const candidates=[];const aliasMap=new Map();
          for(const gb of scope.groupBots){
            const bid=String(gb?.id||'');const b=apiBots.bots.get(bid);const conn=connections.get(bid);
            if(!bid||!b||!conn?.verified||isEmbodied(b))continue;
            const cleanName=String(b.name||gb.name||bid).trim();
            candidates.push({id:bid,name:cleanName});
            aliasMap.set(bid,extractBotAliases({...b,name:cleanName},apiBots.sisterPromptsFor?.(bid)?.everydayPrompt||''));
          }
          if(candidates.length<2)continue;
          const chatKey=`group:${scope.groupId}${scope.channelId?':'+scope.channelId:''}`;
          const url=new URL('/api/history?'+new URLSearchParams({chat:chatKey,limit:'8'}),cloudBase);
          const res=await fetch(url,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(4000)});
          if(!res.ok)continue;
          const payload=await res.json();
          const list=Array.isArray(payload?.messages)?payload.messages:(Array.isArray(payload?.items)?payload.items:[]);
          const active=list.filter(m=>m&&m.revoked!==true);
          if(!active.length)continue;
          const now=Date.now();
          let targetIdx=-1;
          for(let i=active.length-1;i>=0;i-=1){
            const m=active[i];
            const isBot=Boolean(m.fromAgent||m.agentId);
            if(isBot)break;
            const sender=String(m.senderId||m.userId||'');
            const mAt=Number(m.ts||m.at||0)||0;
            if(!mAt||(now-mAt)>90000)break;
            if(m.senderIsOwner===true||sender===scope.ownerId||(scope.ownerPublicId&&sender===scope.ownerPublicId)){
              targetIdx=i;
              break;
            }
          }
          if(targetIdx<0)continue;
          const missed=active[targetIdx];
          const missedId=String(missed.id||'').trim();
          const cloudGroupKey=`cloud|${scope.groupId}|${scope.channelId||''}`;
          if(missedId&&privateCoordinator.getState(cloudGroupKey)?.seenHumanIds?.has(missedId))continue;
          const replayKey=`catchup|${cloudGroupKey}|${missedId||missed.at}`;
          if(seen.has(replayKey))continue;
          seen.add(replayKey);if(seen.size>1000)seen.delete(seen.values().next().value);
          const baseAttachments=extractAttachments(missed);
          const rawPrivateText=typeof missed.text==='string'?missed.text:(typeof missed.content==='string'?missed.content:'');
          const privateAttachTag=describeNonTextAttachments(baseAttachments);
          if(!rawPrivateText.trim()&&!baseAttachments.length)continue;
          log('[native-groups] 重连补拉漏接群消息:',rawPrivateText.slice(0,30)||privateAttachTag);
          const fakeMsg={...missed,groupId:scope.groupId,channelId:scope.channelId||'',groupName:scope.groupName||'',ownerName:scope.ownerName||missed.senderName||'主人',groupBots:scope.groupBots,attachments:baseAttachments,text:rawPrivateText};
          dispatchOwnerPrivateGroup(scope,fakeMsg,missedId,rawPrivateText,privateAttachTag,baseAttachments,candidates,aliasMap,cloudGroupKey);
        }catch{}
      }
    },900);
    catchupTimer.unref?.();
  }
  function resolveScopeCandidates(groupBotsList, { requireVerified = false } = {}) {
    const candidates=[];const aliasMap=new Map();
    for(const gb of (Array.isArray(groupBotsList)?groupBotsList:[])){
      const bid=String(gb?.id||'');const b=apiBots.bots.get(bid);const conn=connections.get(bid);
      if(!bid||!b||!conn||(requireVerified&&!conn.verified)||isEmbodied(b))continue;
      const cleanName=String(b.name||gb.name||bid).trim();
      candidates.push({id:bid,name:cleanName});
      aliasMap.set(bid,extractBotAliases({...b,name:cleanName},apiBots.sisterPromptsFor?.(bid)?.everydayPrompt||''));
    }
    return {candidates,aliasMap};
  }
  function makeScopeCallbacks({groupId,channelId,groupName,ownerId,ownerName,ownerPublicId,cands,gKey,mObj=null,mText='',mAtts=[]}){
    const replyOwnerId=String(ownerId||'');
    const resolvePublicId=()=>ownerPublicId||connections.get(cands[0]?.id)?.ownerPublicId||'';
    return {
      readInitialHistory:async()=>{
        const rows=(await readRemoteGroupInitialHistory(groupId,channelId||'',replyOwnerId,cands))
          .map(row=>row.role==='human'&&resolvePublicId()&&row.senderId===resolvePublicId()
            ? {...row,senderId:replyOwnerId} : row);
        timelineLedger.seedTimeline(gKey,rows);
        return rows;
      },
      onTimelineEntry:(entry)=>{
        timelineLedger.observeMessage(gKey,entry);
        const remoteGroupId=`remote_${remoteOriginHash}_${groupId}`;
        const body=entry.quotePrefix?`${entry.quotePrefix} ${entry.text}`:entry.text;
        const line=`[${entry.senderName}] ${body}`;
        const attachments=entry.role==='human'&&Array.isArray(entry.attachments)&&entry.attachments.length
          ?entry.attachments.filter(a=>a&&a.url&&(!a.kind||a.kind==='image'||a.kind==='sticker')).slice(0,4).map(({url,kind,name})=>({url,kind,name}))
          :undefined;
        const targets=entry.role==='human'?cands:cands.filter(x=>x.id!==entry.agentId);
        for(const target of targets){
          const targetOwner=apiBots.bots.get(target.id)?.ownerId||replyOwnerId;
          try{apiBots.recordGroupMessage(targetOwner,target.id,remoteGroupId,line,{at:entry.at,msgId:entry.id,...(attachments?.length?{attachments}:{})});}catch{}
        }
      },
      invokeBot:async(step,ctx)=>{
        const latest=apiBots.bots.get(step.id),conn=connections.get(step.id);
        if(stopped||!conn||!latest||isEmbodied(latest)||apiBots.groupInferencePaused())return null;
        const deadline=Date.now()+45000;
        while(apiBots.busy.has(step.id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,200));
        if(stopped||apiBots.busy.has(step.id)||apiBots.groupInferencePaused())return null;
        const effectiveAttachments=!step.isFollowUp&&Array.isArray(ctx.turnAttachments)?ctx.turnAttachments:[];
        const canSee=effectiveAttachments.length>0?((await apiBots.botSupportsVision?.(step.id))??true):false;
        const {images:grpAttachments,map:imageDataByUrl}=canSee&&effectiveAttachments.length>0?await hydrateRemoteImages(effectiveAttachments,cloudBase):{images:[],map:undefined};
        if(ctx.currentSenderIsOwner&&!mText.trim()&&mAtts.length>0&&!canSee){
          return {silent:true,text:''};
        }
        const imageFetchMissed=ctx.currentSenderIsOwner&&!mText.trim()&&mAtts.length>0&&canSee&&(!imageDataByUrl||!imageDataByUrl.size);
        const promptBody=imageFetchMissed
          ? `[${ctx.currentSenderName}] （主人刚发了图片，但图片暂时没拉取成功；直接自然说一句图没加载出来让他重发一下，别猜测图片内容）`
          : `[${ctx.currentSenderName}] ${ctx.currentPromptText}`;
        const input=[...(ctx.groupHistory||[]),{role:'user',content:promptBody}];
        const timelineHint=timelineLedger.formatPromptNote(gKey,Date.now());
        return apiBots.chatGroup(latest.ownerId,step.id,input,{
          groupId,channelId:channelId||'',groupName:groupName||'',ownerName:ownerName||(mObj?.senderName||''),
          senderIsOwner:ctx.currentSenderIsOwner,fromBot:ctx.fromBot===true,
          rootOwnerText:ctx.rootOwnerText||'',scopedOwnerText:ctx.scopedOwnerText,
          isDirectlyTouchedNow:ctx.isDirectlyTouchedNow,ownerPrivateGroup:true,
          allowSilent:step.allowSilent===true,groupTurnHint:ctx.groupTurnHint||'',
          groupTimelineHint:timelineHint,proactiveGroupTurn:ctx.proactiveGroupTurn===true,
          skipUserRecord:ctx.skipUserRecord===true,groupOrigin:cloudBase,
          groupBotNames:cands.map(x=>x.name),sharedMemories:mObj?.sharedMemories||[],
          attachments:grpAttachments,imageDataByUrl,
          messageId:ctx.currentSenderIsOwner?(mObj?.id||''):(ctx.currentMessageId||`gf_${Date.now()}_${step.id}`),
          senderId:ctx.currentSenderIsOwner?(mObj?.userId||replyOwnerId):step.triggerSenderName,
          senderName:ctx.currentSenderName,moodText:ctx.currentPromptText,
          addressed:!step.allowSilent,signal:ctx.signal,canCommit:ctx.canCommit,
        });
      },
      onBotReply:async(step,result)=>{
        let latest=apiBots.bots.get(step.id),conn=connections.get(step.id);
        if(!latest||!conn||apiBots.groupInferencePaused()||isEmbodied(latest))return null;
        if(conn.socket?.readyState!==WebSocket.OPEN){
          const waitEnd=Date.now()+4000;
          while(!stopped&&Date.now()<waitEnd){
            conn=connections.get(step.id);
            if(!conn||conn.socket?.readyState===WebSocket.OPEN)break;
            await new Promise(r=>setTimeout(r,200));
          }
        }
        latest=apiBots.bots.get(step.id);conn=connections.get(step.id);
        if(!latest||!conn||apiBots.groupInferencePaused()||isEmbodied(latest)||conn.socket?.readyState!==WebSocket.OPEN)return null;
        if(stopped||!conn.verified||step.turnValid?.()===false)return null;
        const replyAt=Date.now(),replyText=String(result?.text||'').trim();
        if(!replyText)return null;
        const innerThought=typeof result?.innerThought==='string'?result.innerThought.trim().slice(0,220):'';
        const replyMsgId=result?.msgId||('ng_'+crypto.randomUUID());
        conn.socket.send(JSON.stringify({
          type:'group-reply',
          ...(mObj?.id?{replyToId:mObj.id}:{}),
          groupId,channelId:channelId||'',text:replyText,
          ...(innerThought?{innerThought}:{}),id:replyMsgId,at:replyAt,
        }));
        const senderName=cands.find(x=>x.id===step.id)?.name||latest.name;
        return {id:replyMsgId,at:replyAt,text:replyText,senderName,mode:result.mode||'everyday'};
      },
    };
  }
  function dispatchOwnerPrivateGroup(scope,mObj,mId,mText,mTag,mAtts,cands,aMap,gKey){
    const ownerId=String(scope.ownerId||'');
    const cbs=makeScopeCallbacks({
      groupId:mObj.groupId,channelId:mObj.channelId||'',groupName:mObj.groupName||scope.groupName||'',
      ownerId,ownerName:mObj.ownerName||scope.ownerName||mObj.senderName||'主人',
      ownerPublicId:scope.ownerPublicId||'',cands,gKey,mObj,mText,mAtts,
    });
    privateCoordinator.handleHumanMessage({
      groupKey:gKey,
      message:{id:mId||`cg_${mObj.groupId}_${mObj.at||Date.now()}`,userId:ownerId,senderName:mObj.senderName||'主人',text:mText,quotePrefix:formatQuotePrefix(mObj.quote),attachmentTag:mTag,attachments:mAtts,mentions:mObj.mentions||[],quote:mObj.quote||null,at:Number(mObj.at||mObj.ts||0)||Date.now()},
      ownerId,
      candidates:cands,
      aliasMap:aMap,
      readInitialHistory:cbs.readInitialHistory,
      beforeTurn:async(coordState)=>{
        if(mAtts.length>0)return;
        const recentAttEntries=(coordState?.timeline||[]).filter(e=>e&&e.role==='human'&&Array.isArray(e.attachments)&&e.attachments.length>0&&(Date.now()-(Number(e.at)||0))<=5*60*1000);
        if(!recentAttEntries.length)return;
        const token=readCloudToken();
        if(!token)return;
        try{
          const chatKey=`group:${mObj.groupId}${mObj.channelId?':'+mObj.channelId:''}`;
          const url=new URL('/api/history?'+new URLSearchParams({chat:chatKey,limit:'24'}),cloudBase);
          const res=await fetch(url,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(1500)});
          if(!res.ok)return;
          const payload=await res.json();
          const list=Array.isArray(payload?.messages)?payload.messages:(Array.isArray(payload?.items)?payload.items:[]);
          const revokedSet=new Set(list.filter(m=>m&&m.revoked===true&&m.id).map(m=>String(m.id)));
          if(!revokedSet.size)return;
          const remoteGroupId=`remote_${remoteOriginHash}_${mObj.groupId}`;
          for(const item of recentAttEntries){
            if(!revokedSet.has(String(item.id)))continue;
            coordState.timeline=coordState.timeline.filter(e=>!e||String(e.id||'')!==String(item.id));
            for(const cand of cands){
              const targetOwner=apiBots.bots.get(cand.id)?.ownerId||ownerId;
              try{apiBots.removeGroupMessageById?.(targetOwner,cand.id,remoteGroupId,item.id);}catch{}
            }
          }
        }catch{}
      },
      onTimelineEntry:cbs.onTimelineEntry,
      invokeBot:cbs.invokeBot,
      onBotReply:cbs.onBotReply,
      onError:(...args)=>log('[native-groups]',...args),
    });
  }
  async function runProactiveGroupTick(){
    if(stopped||proactiveTickRunning||apiBots.groupInferencePaused()||!recentPrivateScopes.size)return;
    proactiveTickRunning=true;
    try{
      for(const [gKey,scope] of recentPrivateScopes.entries()){
        if(stopped||apiBots.groupInferencePaused())break;
        const {candidates}=resolveScopeCandidates(scope.groupBots,{requireVerified:true});
        if(candidates.length<2)continue;
        const st=privateCoordinator.getState(gKey);
        if(st?.activeAbort)continue;
        const cbs=makeScopeCallbacks({
          groupId:scope.groupId,channelId:scope.channelId||'',groupName:scope.groupName||'',
          ownerId:scope.ownerId,ownerName:scope.ownerName||'主人',ownerPublicId:scope.ownerPublicId||'',
          cands:candidates,gKey,
        });
        if(!st?.hydrated){
          try{
            const seed=await cbs.readInitialHistory();
            if(st&&Array.isArray(seed)){
              st.hydrated=true;
              for(const raw of seed.slice(-24)){
                if(!raw||!raw.text)continue;
                if(!st.timeline.some(e=>raw.id&&e.id===raw.id))st.timeline.push(raw);
              }
              if(st.timeline.length>40)st.timeline=st.timeline.slice(-40);
            }
          }catch{}
        }
        const trigger=timelineLedger.evaluateProactiveTrigger(gKey,Date.now());
        if(!trigger)continue;
        const needsLocalModel=candidates.some(c=>{
          const b=apiBots.bots.get(c.id);
          return b?.localProfile&&/:18088\b/.test(String(b.baseUrl||''));
        });
        if(needsLocalModel&&!(await isLocalModelUp())){
          const woke=await wakeLocalModel({timeoutMs:90000});
          if(!woke||stopped)continue;
        }
        log(`[native-groups] 触发群主动推进(${trigger.reason}) group=${scope.groupName||scope.groupId}`);
        await privateCoordinator.runProactiveGroupBurst({
          groupKey:gKey,
          ownerId:scope.ownerId,
          candidates,
          reason:trigger.reason,
          isReturnPhase:trigger.isReturnPhase===true,
          elapsedMs:trigger.elapsedMs,
          lastStarterId:trigger.lastStarterId||'',
          readInitialHistory:cbs.readInitialHistory,
          onVerifyReady:(coordState)=>{
            timelineLedger.seedTimeline(gKey,coordState.timeline);
            return Boolean(timelineLedger.evaluateProactiveTrigger(gKey,Date.now()));
          },
          onTimelineEntry:cbs.onTimelineEntry,
          onPublished:(entry,{isStarterHop})=>{
            timelineLedger.recordProactiveMessage(gKey,entry,{reason:trigger.reason,isMilestonePrimary:Boolean(isStarterHop)});
          },
          onBurstComplete:({aborted,starterId})=>{
            timelineLedger.markBurstCompleted(gKey,{reason:trigger.reason,starterId,at:Date.now(),aborted});
          },
          invokeBot:cbs.invokeBot,
          onBotReply:cbs.onBotReply,
          onError:(...args)=>log('[native-groups]',...args),
        });
        break;
      }
    }catch(err){
      log('[native-groups] 群主动时间线检查异常:',err?.message||err);
    }finally{
      proactiveTickRunning=false;
    }
  }
  function connect(bot,secret){
    const c={secret,tail:Promise.resolve(),pending:0,socket:null,retry:null,heartbeat:null,missedPongs:0,wasReady:false};connections.set(bot.id,c);
    const open=()=>{
      if(stopped||connections.get(bot.id)!==c)return;
      const url=new URL('/connect',cloudBase);url.protocol=url.protocol==='https:'?'wss:':'ws:';url.search=new URLSearchParams({role:'agent',agentId:bot.id,secret});
      const ws=new WebSocket(url,{family:4,handshakeTimeout:15000});c.socket=ws;c.verified=false;c.missedPongs=0;
      ws.on('open',()=>{
        if(stopped||connections.get(bot.id)!==c||c.socket!==ws)return;
        c.missedPongs=0;
        clearInterval(c.heartbeat);
        c.heartbeat=setInterval(()=>{
          if(stopped||connections.get(bot.id)!==c||c.socket!==ws){clearInterval(c.heartbeat);return;}
          if(ws.readyState!==WebSocket.OPEN)return;
          if(c.missedPongs>=2){
            log('[native-groups] '+bot.name+' 心跳超时，主动重连');
            clearInterval(c.heartbeat);c.heartbeat=null;
            try{ws.terminate();}catch{}
            return;
          }
          c.missedPongs+=1;
          try{ws.send(JSON.stringify({type:'ping',at:Date.now()}));}catch{}
        },heartbeatMs);
        c.heartbeat.unref?.();
        log('[native-groups] '+bot.name+' 已连接群聊');
      });
      ws.on('pong',()=>{if(c.socket===ws)c.missedPongs=0;});
      ws.on('error',()=>{});
      ws.on('close',()=>{
        if(c.socket===ws){clearInterval(c.heartbeat);c.heartbeat=null;}
        if(!stopped&&connections.get(bot.id)===c&&c.socket===ws)c.retry=setTimeout(open,reconnectMs);
      });
      ws.on('message',raw=>{
        let msg;try{msg=JSON.parse(raw);}catch{return;}
        if(c.socket===ws)c.missedPongs=0;
        if(msg.type==='pong')return;
        if(msg.type==='ready'){c.verified=String(msg.userId)===String(bot.ownerId);if(!c.verified)ws.close();else{c.ownerPublicId=String(msg.publicId||'');sendConfig(bot.id);if(c.wasReady)scheduleCatchup();c.wasReady=true;}return;}
        if(!c.verified)return;
        if(msg.id&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'ack',id:msg.id}));
        if(msg.type==='clear-context'){c.privateSession=null;return;}
        if(msg.type==='message-revoked'){
          const revId=String(msg.id||msg.messageId||'').trim();
          if(!revId)return;
          const rKey=msg.groupId?`grp|${bot.ownerId}|${msg.groupId}|${msg.channelId||''}|${revId}`:`pm|${bot.id}|${revId}`;
          if(handledRevokeIds.has(rKey))return;
          handledRevokeIds.add(rKey);
          if(handledRevokeIds.size>500)handledRevokeIds.delete(handledRevokeIds.values().next().value);
          if(msg.groupId){
            privateCoordinator.handleRevokeMessage(`cloud|${msg.groupId}|${msg.channelId||''}`,revId);
            const remoteGroupId=`remote_${remoteOriginHash}_${msg.groupId}`;
            const scopeSuffix=`|${msg.groupId}|${msg.channelId||''}`;
            for(const [cKey,cList] of contexts.entries()){
              if(!cKey.endsWith(scopeSuffix)||!Array.isArray(cList))continue;
              const filtered=cList.filter(item=>String(item?.msgId||'')!==revId);
              if(filtered.length!==cList.length)contexts.set(cKey,filtered);
            }
            for(const b of apiBots.bots.values()){
              if(String(b.ownerId||'')!==String(bot.ownerId||''))continue;
              try{apiBots.removeGroupMessageById?.(b.ownerId,b.id,remoteGroupId,revId,msg.channelId || '');}catch{}
              try{apiBots.retractOwnerGroupStatement?.(b.ownerId,b.id,remoteGroupId,revId);}catch{}
              try{apiBots.retractOwnerGroupStatement?.(b.ownerId,b.id,msg.groupId,revId);}catch{}
            }
          }else{
            try{apiBots.removeSessionMessageById?.(bot.ownerId,bot.id,c.privateSession||'',revId);}catch{}
          }
          return;
        }
        if(msg.type==='private-message'&&!msg.fromAgent&&((typeof msg.text==='string'&&msg.text.trim())||extractAttachments(msg).length)){
          const senderId=String(msg.userId||'');
          if(senderId!==String(bot.ownerId)&&(!c.ownerPublicId||senderId!==c.ownerPublicId)&&msg.senderIsOwner!==true)return;
          if(!isFreshRelayMessage(msg,{allowFreshReplay:true}))return;
          const pmKey=msg.id?('pm|'+bot.id+'|'+String(msg.id)):'';
          if(pmKey){if(seen.has(pmKey))return;seen.add(pmKey);if(seen.size>1000)seen.delete(seen.values().next().value);}
          const dpoCmd=typeof msg.text==='string'?parseGroupDpoCommand(msg.text):null;
          if(dpoCmd&&apiBots.dpo){
            const cmdKey='priv:'+String(msg.id||`${bot.id}|${msg.at||''}|${msg.text}`);
            if(!handledDpoCmdIds.has(cmdKey)){
              handledDpoCmdIds.add(cmdKey);
              if(handledDpoCmdIds.size>500)handledDpoCmdIds.delete(handledDpoCmdIds.values().next().value);
              handleCloudPrivateDpoCommand(bot,msg,dpoCmd,c).catch(err=>log('[dpo-private] 记录失败:',err?.message||err));
            }
            return;
          }
          const current=apiBots.bots.get(bot.id);if(!current||isEmbodied(current)||c.pending>=4)return;c.pending++;
          c.tail=c.tail.catch(()=>{}).then(async()=>{if(stopped||isEmbodied(current)||connections.get(bot.id)!==c)return;const deadline=Date.now()+30000;while(apiBots.busy.has(bot.id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,400));if(stopped||apiBots.busy.has(bot.id))return;if(!c.privateSession)c.privateSession=apiBots.createSession(bot.ownerId,bot.id,'平台私聊').id;const {images:privAttachments,map:imageDataByUrl}=await hydrateRemoteImages(extractAttachments(msg),cloudBase);const privReplyId='np_'+crypto.randomUUID();const result=await apiBots.chat(bot.ownerId,bot.id,c.privateSession,typeof msg.text==='string'&&msg.text.trim()?msg.text:'请看看这张图片。',{attachments:privAttachments,imageDataByUrl,messageId:msg.id||'',botReplyMsgId:privReplyId});const rawPrivList=(Array.isArray(result.bubbles)&&result.bubbles.length>1)?result.bubbles:[{text:result.text,delayMs:0}];const privThought=typeof result?.innerThought==='string'?result.innerThought.trim().slice(0,220):'';let sentPriv=0;for(const b of rawPrivList){if(stopped||isEmbodied(current)||connections.get(bot.id)!==c||c.socket?.readyState!==WebSocket.OPEN)break;const bText=String(b?.text||'').replace(/\s*\|\|\s*/g,'\n').trim();if(!bText)continue;if(sentPriv>0){const gap=Math.max(450,Math.min(950,Number(b?.delayMs)||600));await new Promise(r=>setTimeout(r,gap));if(stopped||isEmbodied(current)||connections.get(bot.id)!==c||c.socket?.readyState!==WebSocket.OPEN)break;}c.socket.send(JSON.stringify({type:'private-reply',peerId:c.ownerPublicId||bot.ownerId,text:bText,...(sentPriv===0&&privThought?{innerThought:privThought}:{}),id:privReplyId,at:Date.now()}));sentPriv+=1;}}).catch(()=>log('[native-groups] '+bot.name+' 私聊请求失败，请检查模型连接')).finally(()=>c.pending--);return;
        }
        if(msg.type==='group-message'&&!msg.fromAgent&&typeof msg.text==='string'){
          const dpoCmd=parseGroupDpoCommand(msg.text);
          if(dpoCmd){
            const senderId=String(msg.userId||'');
            const isOwnerSender=msg.senderIsOwner===true||senderId===String(bot.ownerId)||Boolean(c.ownerPublicId&&senderId===c.ownerPublicId);
            if(isOwnerSender){
              if(!isFreshRelayMessage(msg,{allowFreshReplay:true}))return;
              const cmdKey=String(msg.id||`${msg.groupId}|${msg.channelId||''}|${msg.at||''}|${msg.text}`);
              if(!handledDpoCmdIds.has(cmdKey)){
                handledDpoCmdIds.add(cmdKey);
                if(handledDpoCmdIds.size>500)handledDpoCmdIds.delete(handledDpoCmdIds.values().next().value);
                handleCloudGroupDpoCommand(msg,dpoCmd,bot.ownerId).catch(err=>log('[dpo-group] 记录失败:',err?.message||err));
              }
              return;
            }
          }
        }
        if(msg.type!=='group-message'||msg.fromAgent||(typeof msg.text!=='string'&&!extractAttachments(msg).length)||apiBots.groupInferencePaused())return;
        const current=apiBots.bots.get(bot.id);if(!current||isEmbodied(current))return;
        if(!msg.muted&&isFreshRelayMessage(msg,{allowFreshReplay:true})&&isOwnerPrivateCloudGroup(msg,bot.ownerId,apiBots)){
          const groupBotsList=Array.isArray(msg.groupBots)?msg.groupBots:[];
          const {candidates,aliasMap}=resolveScopeCandidates(groupBotsList);
          if(candidates.length>=2){
            const baseAttachments=extractAttachments(msg);
            const rawPrivateText=typeof msg.text==='string'?msg.text:'';
            const privateAttachTag=describeNonTextAttachments(baseAttachments);
            const cloudGroupKey=`cloud|${msg.groupId}|${msg.channelId||''}`;
            const scopeObj={
              groupId:msg.groupId,channelId:msg.channelId||'',groupName:msg.groupName||'',ownerId:bot.ownerId,ownerName:msg.ownerName||msg.senderName||'主人',ownerPublicId:c.ownerPublicId||'',groupBots:groupBotsList,
            };
            recentPrivateScopes.set(cloudGroupKey,scopeObj);
            saveScopes();
            dispatchOwnerPrivateGroup(scopeObj,msg,msg.id,rawPrivateText,privateAttachTag,baseAttachments,candidates,aliasMap,cloudGroupKey);
            return;
          }
        }
        if(current.allowedGroups?.length&&!current.allowedGroups.includes(String(msg.groupId)))return;
        const eventKey=bot.id+'|'+String(msg.id||'');if(msg.id&&seen.has(eventKey))return;if(msg.id){seen.add(eventKey);if(seen.size>1000)seen.delete(seen.values().next().value);}
        const key=bot.id+'|'+msg.groupId+'|'+(msg.channelId||''),history=contexts.get(key)||[];
        const rawText=typeof msg.text==='string'?msg.text:'';
        const cleanRaw=rawText.trim();
        const isOwnerSender=msg.senderIsOwner===true;
        const rolePrefix=isOwnerSender?'主人':'群友';
        const senderLabel=`${rolePrefix}·${String(msg.senderName||(isOwnerSender?'主人':'群成员')).trim()}`;
        const quotePrefix=formatQuotePrefix(msg.quote);
        const publicAttachments=extractAttachments(msg);
        const attachTag=describeNonTextAttachments(publicAttachments);
        const bodyText=[quotePrefix,rawText.slice(0,4000),(!cleanRaw?attachTag:'')].filter(Boolean).join(' ').trim();
        history.push({role:'user',kind:msg.fromAgent?'bot':'human',senderName:msg.senderName,senderId:msg.userId,at:Number(msg.at||msg.ts)||Date.now(),msgId:String(msg.id||''),content:`[${senderLabel}] ${bodyText||'[消息]'}`});contexts.set(key,history.slice(-30));if(contexts.size>200)contexts.delete(contexts.keys().next().value);
        const decision=groupResponseDecision(current,msg);
        const localGroupPace=String(current.groupPace?.[String(msg.groupId)]||'').toLowerCase();
        const requireAddressed=localGroupPace==='silent'||current.groupResponse?.mode==='addressed';
        const mentioned=requireAddressed?decision.addressed:(msg.mayRespond===undefined?decision.reply:msg.mayRespond===true);
        if(!mentioned||!isFreshRelayMessage(msg,{allowFreshReplay:false})||msg.muted||c.pending>=4)return;
        const input=(contexts.get(key)||[]).map(m=>({...m}));c.pending++;
        c.tail=c.tail.catch(()=>{}).then(async()=>{
          const latest=apiBots.bots.get(bot.id);if(stopped||connections.get(bot.id)!==c||!latest||isEmbodied(latest)||latest.allowedGroups?.length&&!latest.allowedGroups.includes(String(msg.groupId)))return;
          const deadline=Date.now()+30000;while(apiBots.busy.has(bot.id)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,400));
          if(stopped||apiBots.busy.has(bot.id)||apiBots.groupInferencePaused())return;
          const canSee=(await apiBots.botSupportsVision?.(bot.id))??true;
          const {images:grpAttachments,map:imageDataByUrl}=canSee?await hydrateRemoteImages(publicAttachments,cloudBase):{images:[],map:undefined};
          const hasReadableText=cleanRaw.length>0;
          if(!hasReadableText&&(!canSee||!imageDataByUrl||imageDataByUrl.size===0)){
            log('[native-groups] '+bot.name+' 跳过无文字且不可见附件消息');
            return;
          }
          const ownerNameArg=msg.ownerName||(isOwnerSender?msg.senderName:'')||'';
          const result=await apiBots.chatGroup(latest.ownerId,bot.id,input,{groupId:msg.groupId,channelId:msg.channelId,groupName:msg.groupName,ownerName:ownerNameArg,senderIsOwner:isOwnerSender,groupOrigin:cloudBase,groupBotNames:(msg.groupBots||[]).map(b=>b.name),sharedMemories:msg.sharedMemories||[],attachments:grpAttachments,imageDataByUrl,messageId:msg.id||'',senderId:msg.userId||'',senderName:msg.senderName||'',moodText:cleanRaw||attachTag,addressed:mentioned});
          if(apiBots.groupInferencePaused()||isEmbodied(latest)||c.socket?.readyState!==WebSocket.OPEN)return;
          let outText=String(result?.text||'').trim();
          if(!outText)return;
          if(safetyGuard?.guardBotGroupMessage){
            const verdict=safetyGuard.guardBotGroupMessage({botId:bot.id,ownerId:latest.ownerId,groupId:msg.groupId,text:outText,ownerOnlyPrivate:false,senderIsOwner:isOwnerSender,ownerTitle:apiBots.ownerExclusiveTitleFor?.(bot.id)||''});
            if(!verdict?.ok){log('[native-groups] '+bot.name+' 公开群回复已拦截: '+(verdict?.reason||'safety'));return;}
            outText=verdict.text;
          }
          const pubThought=typeof result?.innerThought==='string'?result.innerThought.trim().slice(0,220):'';
          const pubReplyId=result?.msgId||('ng_'+crypto.randomUUID());
          c.socket.send(JSON.stringify({type:'group-reply',replyToId:msg.id,groupId:msg.groupId,channelId:msg.channelId||'',text:outText,...(pubThought?{innerThought:pubThought}:{}),id:pubReplyId,at:Date.now()}));
          const list=contexts.get(key)||[];list.push({role:'assistant',msgId:pubReplyId,at:Date.now(),content:outText});contexts.set(key,list.slice(-30));
        }).catch(()=>log('[native-groups] '+bot.name+' 群聊请求失败，请检查模型连接')).finally(()=>c.pending--);
      });
    };open();
  }
  function sendConfig(id){
    const c=connections.get(id),bot=apiBots.bots.get(id);
    if(c?.verified&&bot&&c.socket?.readyState===WebSocket.OPEN)c.socket.send(JSON.stringify({type:'native-config',groupResponse:bot.groupResponse,allowedGroups:bot.allowedGroups||[],groupPace:bot.groupPace,categoryPace:bot.categoryPace,defaultPace:bot.defaultPace}));
  }
  async function sync(){
    if(stopped||syncing)return;syncing=true;
    try{
      for(const[id,c]of connections)if(!apiBots.bots.has(id)){if(c.verified&&c.socket?.readyState===WebSocket.OPEN)c.socket.send(JSON.stringify({type:'native-remove'}));close(id);}
      let token='';try{token=JSON.parse(fs.readFileSync(path.join(dataDir,'platform-session.json'),'utf8')).token||'';}catch{}
      for(const bot of apiBots.bots.values()){if(secrets[bot.id]&&!connections.has(bot.id))connect(bot,secrets[bot.id]);else sendConfig(bot.id);}
      if(!token)return;
      const who=await fetch(new URL('/api/me',cloudBase),{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(15000)});if(!who.ok)return;const me=await who.json(),ownerId=String(me.user?.id||me.account?.id||'');if(!ownerId)return;
      for(const[id]of connections)if(apiBots.bots.get(id)?.ownerId!==ownerId)close(id);
      for(const bot of apiBots.bots.values()){
        if(bot.ownerId!==ownerId)continue;
        const response=await fetch(new URL('/api/apibots/'+encodeURIComponent(bot.id)+'/native',cloudBase),{method:'POST',redirect:'error',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({botId:bot.id,name:bot.name,avatar:bot.avatar||'',relay:true,relaySecret:secrets[bot.id]||'',allowedGroups:bot.allowedGroups||[],groupResponse:bot.groupResponse,groupPace:bot.groupPace,categoryPace:bot.categoryPace,defaultPace:bot.defaultPace}),signal:AbortSignal.timeout(15000)});
        if(!response.ok){if([401,403].includes(response.status))close(bot.id);continue;}
        const body=await response.json(),secret=body.agent?.relaySecret;if(!secret)continue;
        if(secrets[bot.id]!==secret){secrets[bot.id]=secret;fs.writeFileSync(secretsFile,JSON.stringify(secrets),{mode:0o600});}
        if(connections.get(bot.id)?.secret!==secret){close(bot.id);connect(bot,secret);}
      }
    }catch{log('[native-groups] 群聊连接暂不可用，将自动重试');}finally{syncing=false;}
  }
  const timer=setInterval(sync,intervalMs);timer.unref?.();const first=setTimeout(sync,500);first.unref?.();
  const proactiveTimer=setInterval(runProactiveGroupTick,60000);proactiveTimer.unref?.();
  const proactiveFirst=setTimeout(runProactiveGroupTick,15000);proactiveFirst.unref?.();
  return{sync,runProactiveGroupTick,clearPrivateSession(id){const c=connections.get(id);if(c)c.privateSession=null;},stop(){stopped=true;clearInterval(timer);clearTimeout(first);clearInterval(proactiveTimer);clearTimeout(proactiveFirst);for(const id of connections.keys())close(id);}};
}
