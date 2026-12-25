import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';

export function createCloudBotBridge({ dataDir, apiBots, ownerId, botIds = [], cloudBase = 'https://agent-chat.top', autoStart = true }) {
  const base = new URL(cloudBase), wsOrigin = new URL(base.origin);
  wsOrigin.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const file = path.join(dataDir, 'cloud-group-connections.json');
  const links = new Map(), states = new Map(), queues = new Map(), seen = new Map();
  let saved = {}, stopped = false, timer, syncing = false;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const status = (id, patch) => states.set(id, { ...states.get(id), ...patch, at: Date.now() });
  const write = () => { fs.mkdirSync(dataDir,{recursive:true}); const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(saved,null,2),{mode:0o600});fs.renameSync(temp,file); };
  function checkedUrl(raw) {
    const url=new URL(String(raw));
    if(url.origin!==wsOrigin.origin||url.pathname!=='/connect'||url.username||url.password||url.hash||url.searchParams.get('role')!=='agent'
      || !/^[\w.-]{1,120}$/.test(url.searchParams.get('agentId')||'') || !/^[a-f0-9]{64}$/.test(url.searchParams.get('secret')||'')) throw new Error('请使用 agent-chat.top 生成的 Bot 连接地址');
    return url;
  }
  const owned=id=>apiBots.bots.get(id)?.ownerId===ownerId;
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  function queue(id, socket, message) {
    const pending=states.get(id)?.pending||0;
    if(pending>=64){status(id,{error:'消息队列已满'});return;}
    status(id,{pending:pending+1});
    const work=(queues.get(id)||Promise.resolve()).then(async()=>{
      const deadline=Date.now()+120000;
      while(apiBots.busy.has(id)){if(Date.now()>deadline)throw Error('等待本机 Bot 超时');await sleep(100);}
      if(stopped||links.get(id)!==socket||socket.readyState!==WebSocket.OPEN||!owned(id))return;
      if(!/^[\w.-]{1,100}$/.test(String(message.groupId||'')))return;
      const groupId='cloud_'+crypto.createHash('sha256').update(base.origin).digest('hex').slice(0,10)+'_'+message.groupId;
      const text=`【官网群聊】${message.groupName||message.groupId}\n说话人：${message.senderName||message.userId}\n内容：${String(message.text||'').slice(0,16000)}`;
      if(message.replayed||message.muted||message.paceLimited||!(message.mayRespond??message.mentioned)){apiBots.recordGroupMessage(ownerId,id,groupId,text);return;}
      const result=await apiBots.chat(ownerId,id,'',text,{groupId,groupBotNames:(message.groupBots||[]).map(bot=>bot.name).filter(Boolean)});
      if(links.get(id)!==socket||socket.readyState!==WebSocket.OPEN)return;
      socket.send(JSON.stringify({type:'group-reply',groupId:message.groupId,channelId:message.channelId||'',text:result.text,id:crypto.randomUUID(),at:Date.now()}));
      status(id,{lastReplyAt:Date.now(),error:''});
    }).catch(()=>status(id,{error:'本机回复失败，请查看模型状态或本机诊断日志'})).finally(()=>status(id,{pending:Math.max(0,(states.get(id)?.pending||1)-1)}));
    queues.set(id,work);
  }
  function connect(id) {
    if(stopped||!owned(id)||links.has(id)||!saved[id])return;
    let url;try{url=checkedUrl(saved[id].url);}catch{status(id,{state:'invalid-connection'});return;}
    const ws=new WebSocket(url,{family:4,handshakeTimeout:10000});links.set(id,ws);status(id,{state:'connecting',cloudAgentId:url.searchParams.get('agentId')});
    let ready=false;
    ws.on('message',raw=>{
      let message;try{message=JSON.parse(String(raw));}catch{return;}
      if(message.type==='ready'){
        if(String(message.userId)!==ownerId){status(id,{state:'wrong-owner'});ws.close();return;}
        ready=true;status(id,{state:'online',error:''});return;
      }
      if(message.type==='ping'){ws.send(JSON.stringify({type:'pong',at:Date.now()}));return;}
      if(!ready||message.type!=='group-message'||message.fromAgent===true)return;
      let ids=seen.get(id);if(!ids){ids=new Set();seen.set(id,ids);}if(message.id&&ids.has(message.id))return;
      if(message.id){ids.add(message.id);if(ids.size>1000)ids.delete(ids.values().next().value);}
      ws.send(JSON.stringify({type:'ack',id:message.id||'',at:Date.now()}));queue(id,ws,message);
    });
    ws.on('unexpected-response',(_,response)=>{response.resume();status(id,{state:response.statusCode===401?'connection-rejected':'offline',error:'官网拒绝连接，请重新生成该 Bot 的连接地址'});ws.terminate();});
    ws.on('error',()=>status(id,{state:'offline',error:'无法连接官网'}));
    ws.on('close',()=>{if(links.get(id)===ws)links.delete(id);if(states.get(id)?.state==='online')status(id,{state:'offline'});});
  }
  async function bind(id, raw) {
    if(!owned(id))throw Error('Bot 不存在或不属于当前主人');
    const url=checkedUrl(raw);
    // Verify identity before persisting a credential supplied by the user.
    await new Promise((resolve,reject)=>{
      const ws=new WebSocket(url,{family:4,handshakeTimeout:10000});let settled=false;
      const timeout=setTimeout(()=>finish(Error('验证官网连接超时')),12000);
      const finish=error=>{if(settled)return;settled=true;clearTimeout(timeout);ws.close();error?reject(error):resolve();};
      ws.on('message',raw=>{try{const m=JSON.parse(String(raw));if(m.type==='ready')finish(String(m.userId)===ownerId?null:Error('连接地址属于其他账号'));}catch{}});
      ws.on('unexpected-response',(_,r)=>{r.resume();finish(Error('官网拒绝连接地址'));});ws.on('error',()=>finish(Error('官网连接验证失败')));
    });
    links.get(id)?.terminate();links.delete(id);saved[id]={url:url.href,cloudAgentId:url.searchParams.get('agentId'),boundAt:Date.now()};write();connect(id);
    return {botId:id,cloudAgentId:saved[id].cloudAgentId};
  }
  async function sync() {
    if(stopped||syncing)return;syncing=true;
    try {
      for(const id of Object.keys(saved))connect(id);
      const missing=botIds.filter(id=>owned(id)&&!saved[id]);if(!missing.length)return;
      let token='';try{token=JSON.parse(fs.readFileSync(path.join(dataDir,'platform-session.json'),'utf8').replace(/^\uFEFF/,'')).token||'';}catch{}
      if(!token){for(const id of missing)status(id,{state:'login-required'});return;}
      const auth={authorization:'Bearer '+token,'content-type':'application/json'};
      const meResponse=await fetch(base.origin+'/api/me',{headers:auth,signal:AbortSignal.timeout(10000)});
      if(!meResponse.ok){for(const id of missing)status(id,{state:'login-required'});return;}
      const me=await meResponse.json();if(String(me.user?.id)!==ownerId){for(const id of missing)status(id,{state:'wrong-owner'});return;}
      for(const id of missing){
        const response=await fetch(base.origin+'/api/agents',{method:'POST',headers:auth,body:JSON.stringify({name:apiBots.bots.get(id).name+' · 本机'}),signal:AbortSignal.timeout(15000)});
        if(!response.ok){status(id,{state:'registration-failed'});continue;}
        const result=await response.json();const url=new URL('/connect',wsOrigin);url.search=new URLSearchParams({role:'agent',agentId:result.agent.id,secret:result.agent.secret});
        saved[id]={url:url.href,cloudAgentId:result.agent.id,boundAt:Date.now()};write();connect(id);
      }
    }catch{for(const id of botIds)if(!saved[id])status(id,{state:'offline',error:'官网注册暂不可用'});}finally{syncing=false;}
  }
  const publicStatus=()=>[...new Set([...botIds,...Object.keys(saved)])].filter(owned).map(id=>({botId:id,name:apiBots.bots.get(id).name,...states.get(id),cloudAgentId:saved[id]?.cloudAgentId||states.get(id)?.cloudAgentId||''}));
  if(autoStart){void sync();timer=setInterval(()=>void sync(),30000);timer.unref();}
  return {bind,sync,status:publicStatus,drain:()=>Promise.all([...queues.values()]),stop(){stopped=true;clearInterval(timer);for(const ws of links.values())ws.terminate();links.clear();}};
}
