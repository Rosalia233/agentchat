// API Bot 是联系人，由 API 驱动，不等待外部 Agent 的 WebSocket 在线状态。
(() => {
  let contacts=[],ownerId='',source='',task=null,revision=0;
  const cacheKey='agent-chat-api-bot-contacts-v1';
  const bootCacheKey='agent-chat-apibot-boot-v1';
  const bootMem=new Map();
  const currentSource=()=>window.AgentChatLocalBots?.enabled()?'local':'cloud';
  const valid=()=>ownerId===state.myId&&source===currentSource();
  window.getApiBotContacts=()=>valid()?contacts:[];
  function persist(){let cache={};try{cache=JSON.parse(localStorage.getItem(cacheKey)||'{}');}catch{}cache[ownerId+':'+source]=contacts;localStorage.setItem(cacheKey,JSON.stringify(cache));}
  function bootEntryKey(id){return (state.myId||'')+':'+currentSource()+':'+id;}
  function trimBootSession(session){
    if(!session||!session.id)return null;
    const msgs=Array.isArray(session.messages)?session.messages.slice(-25).map(m=>({
      role:m.role,
      content:typeof m.content==='string'?m.content.slice(0,4000):'',
      at:Number(m.at||m.ts||0)||undefined,
      attachments:Array.isArray(m.attachments)?m.attachments.slice(0,30):undefined,
      images:Array.isArray(m.images)?m.images.slice(0,30):undefined,
      failed:m.failed===true||undefined,
    })):[];
    return {id:session.id,title:session.title||'',updatedAt:session.updatedAt||0,test:session.test===true,paging:session.paging||null,messages:msgs};
  }
  function readBootCache(id){
    const key=bootEntryKey(id);
    if(bootMem.has(key))return bootMem.get(key);
    try{
      const all=JSON.parse(localStorage.getItem(bootCacheKey)||'{}');
      const entry=all&&typeof all==='object'?all[key]:null;
      if(entry&&entry.bot){bootMem.set(key,entry);return entry;}
    }catch{}
    return null;
  }
  function writeBootCache(id,payload){
    if(!id||!payload)return;
    const key=bootEntryKey(id),prev=readBootCache(id)||{};
    const next={
      bot:payload.bot||prev.bot||null,
      sessions:Array.isArray(payload.sessions)?payload.sessions.slice(0,30):(prev.sessions||[]),
      session:payload.session!==undefined?trimBootSession(payload.session):(prev.session||null),
      activeSkills:Array.isArray(payload.activeSkills)?payload.activeSkills.slice(0,30):(prev.activeSkills||[]),
      savedAt:Date.now(),
    };
    if(!next.bot)return;
    bootMem.set(key,next);
    try{
      const raw=JSON.parse(localStorage.getItem(bootCacheKey)||'{}');
      const all=raw&&typeof raw==='object'?raw:{};
      all[key]=next;
      const entries=Object.entries(all).sort((a,b)=>(Number(b[1]?.savedAt)||0)-(Number(a[1]?.savedAt)||0)).slice(0,12);
      localStorage.setItem(bootCacheKey,JSON.stringify(Object.fromEntries(entries)));
    }catch{}
  }
  window._saveApiBotBootCache=(id,partial)=>writeBootCache(id,partial);
  function sameBootSession(a,b){
    if(!a||!b)return !a&&!b;
    if(a.id!==b.id)return false;
    const ma=a.messages||[],mb=b.messages||[];
    if(ma.length!==mb.length)return false;
    const fa=ma[0],fb=mb[0];
    const la=ma[ma.length-1],lb=mb[mb.length-1];
    return (!la&&!lb)||(
      la?.role===lb?.role
      &&la?.content===lb?.content
      &&Boolean(la?.failed)===Boolean(lb?.failed)
      &&(Number(la?.at||la?.ts||0)===Number(lb?.at||lb?.ts||0))
      &&(Number(fa?.at||fa?.ts||0)===Number(fb?.at||fb?.ts||0))
    );
  }
  window.syncApiBotContacts=bots=>{
    ownerId=state.myId;source=currentSource();contacts=bots.map(b=>({id:b.id,name:b.name,avatar:b.avatar||'',model:b.model,status:b.status||'unverified',localNative:!!b.localNative,lastUsedAt:b.lastUsedAt||0}));persist();renderConversations();
  };
  // 缓存（2026-11-05）：手机走隧道每次 3 秒，进会话、换头像都拉一遍太慢。
  // 30 秒内复用上一次结果，除非强制刷新。
  let lastFetchAt = 0, lastFetchKey = '';
  window.refreshApiBotContacts=async(force)=>{
    if(!state.myId)return;
    const who=state.myId,where=currentSource(),key=who+':'+where;
    // 30 秒内复用缓存，force=true 时强制刷新
    if(!force && contacts.length && lastFetchKey===key && Date.now()-lastFetchAt<30000) return;
    if(task?.key===key)return task.promise;
    if(!valid()){ownerId=who;source=where;try{contacts=JSON.parse(localStorage.getItem(cacheKey)||'{}')[key]||[];}catch{contacts=[];}}
    const promise=(async()=>{try{const data=await api('/api/apibots');if(state.myId===who&&currentSource()===where)window.syncApiBotContacts(data.bots||[]);lastFetchAt=Date.now();lastFetchKey=key;}catch(e){if(state.myId===who&&currentSource()===where){contacts=contacts.map(b=>({...b,status:'unavailable'}));renderConversations();}}finally{if(task?.key===key)task=null;}})();task={key,promise};return promise;
  };
  const statusText=b=>({ready:'API 可用',busy:'正在回复',error:'API 连接失败',unverified:'API 待验证',unavailable:'本机服务未连接'}[b.status]||'API 待验证');
  window.apiBotContactStatus=statusText;
  let savedSettings;
  window.leaveApiBotConversation=()=>{
    revision++;
    const chat=$('chat');
    const wasApi=state.target.kind==='apiBot'||Boolean(chat?.classList.contains('api-contact-chat'));
    if(!wasApi)return;
    if(state.target.kind==='apiBot')chat?.replaceChildren();
    chat?.classList.remove('api-contact-chat');
    document.querySelector('.composer-area')?.classList.remove('hidden');
    for(const id of ['chat-history','chat-media'])$(id)?.classList.remove('hidden');
    if(savedSettings)$('bot-settings').onclick=savedSettings;
  };
  window.openApiBotConversation=async id=>{
    let bot=getApiBotContacts().find(b=>b.id===id);if(!bot){await refreshApiBotContacts();bot=getApiBotContacts().find(b=>b.id===id);}if(!bot)return show('status','未找到这个 API Bot，请刷新联系人列表');
    // 切换联系人不打断后台回复；activeRuns 按 Bot 保存，返回时继续显示。
    const run=++revision;
    if(['apibots','market','memory'].includes(state.view))state.view='friends';
    state.target={kind:'apiBot',id};state.unread.delete('apiBot:'+id);window.refreshUnreadBadge&&window.refreshUnreadBadge();
    syncWorkspace();renderCategoryPicker();renderMembers();
    $('apibot-panel').replaceChildren();
    $('conversation-title').innerHTML=botBadge()+esc(bot.name);
    show('conversation-subtitle',statusText(bot)+' · '+(bot.localNative?'本机数据':'API Bot'),
      bot.status==='ready'||bot.status==='busy'?'on':'offline');
    $('member-count').textContent='';
    for(const control of ['group-settings','chat-files','chat-history','chat-media','channel-toggle'])$(control)?.classList.add('hidden');
    $('members-panel').classList.add('hidden');
    const settings=$('bot-settings');if(!savedSettings)savedSettings=settings.onclick;
    settings.classList.remove('hidden');settings.onclick=()=>openBotDataPanel('api',id,bot.name);
    document.querySelector('.composer-area')?.classList.add('hidden');
    $('bot-clear-context')?.classList.remove('hidden');
    const chat=$('chat');chat.classList.add('api-contact-chat');
     const activeRun=apiBotState.activeRuns.get(id);
     const hasActiveRun=Boolean(activeRun?.userRow||activeRun?.reply?.closest('.message'));
     const cached=!hasActiveRun?readBootCache(id):null;
     if(hasActiveRun){
       chat.replaceChildren();
       if(activeRun.userRow)chat.append(activeRun.userRow);
       if(activeRun.reply?.closest('.message'))chat.append(activeRun.reply.closest('.message'));
       activeRun.log=chat;
     }else if(!cached?.bot){chat.textContent='正在读取会话…';}
    apiBotState.currentId=id;
     apiBotState.sessionId=apiBotState.sessionByBot.get(id)||activeRun?.sessionId||cached?.session?.id||'';
     if(apiBotState.sessionId)apiBotState.sessionByBot.set(id,apiBotState.sessionId);
     apiBotState.current=null;
    renderConversations();
    if(innerWidth<760){
      document.body.classList.add('chat-open');
      if(!history.state?.chatOpen)history.pushState({chatOpen:true},'');
    }
    // SWR 秒开（2026-12-03）：有本地缓存先 0ms 渲染，同时后台静默走 /bootstrap 单往返刷新
    if(cached?.bot){
      apiBotState.current=cached.bot;
      apiBotState._prefetchedSessions=cached.sessions||[];
      apiBotState._prefetchedSession=cached.session||null;
      apiBotState._prefetchedSkills=cached.activeSkills||[];
      await renderApiBotChat(chat,cached.bot);
      if(run!==revision||state.target.id!==id)return;
    }
    try{
      // 单往返 bootstrap：一次取回 Bot 详情 + 会话列表 + 首屏消息 + 主动技能
      let bootPayload=null;
      try{
        bootPayload=await api('/api/apibots/'+encodeURIComponent(id)+'/bootstrap?limit=30',{signal:AbortSignal.timeout(15000)});
      }catch(bootErr){
        if(bootErr?.status===404||bootErr?.status===405||/不存在|Not Found/i.test(String(bootErr?.message||''))){
          const [data,sessData]=await Promise.all([
            api('/api/apibots/'+encodeURIComponent(id),{signal:AbortSignal.timeout(15000)}),
            api('/api/apibots/'+encodeURIComponent(id)+'/sessions',{signal:AbortSignal.timeout(15000)}).catch(()=>({sessions:[]})),
          ]);
          bootPayload={bot:data.bot,sessions:sessData.sessions||[],session:null,activeSkills:null};
        }else{throw bootErr;}
      }
      if(run!==revision||state.target.id!==id)return;
      writeBootCache(id,bootPayload);
      apiBotState.current=bootPayload.bot;
      apiBotState._prefetchedSessions=bootPayload.sessions||[];
      apiBotState._prefetchedSession=bootPayload.session||null;
      if(Array.isArray(bootPayload.activeSkills))apiBotState._prefetchedSkills=bootPayload.activeSkills;
      show('conversation-subtitle',statusText(bootPayload.bot)+' · '+(bootPayload.bot.localNative?'本机数据':'API Bot'),
        bootPayload.bot.status==='ready'||bootPayload.bot.status==='busy'?'on':'offline');
      if(cached?.bot&&$('apibot-chat-log')){
        const targetSid=apiBotState.sessionId||bootPayload.session?.id||'';
        if(!apiBotState.sessionId&&bootPayload.session?.id){
          apiBotState.sessionId=bootPayload.session.id;
          apiBotState.sessionByBot.set(id,bootPayload.session.id);
        }
        const needLogRefresh=!(cached.session&&bootPayload.session&&targetSid===bootPayload.session.id&&sameBootSession(cached.session,bootPayload.session));
        if(needLogRefresh)await paintApiBotChat(bootPayload.bot);
      }else{
        await renderApiBotChat(chat,bootPayload.bot);
      }
    }catch(e){
      if(run===revision){
        if(cached?.bot)show('status','刷新 Bot 会话失败：'+e.message);
        else chat.textContent=e.message;
      }
    }
  };
  window.noteApiBotConversation=(bot,user,reply)=>{
    const at=Date.now();state.latest.set('apiBot:'+bot.id,{text:reply,at});const b=contacts.find(b=>b.id===bot.id);if(b){b.status='ready';b.lastUsedAt=at;persist();}
    // 2026-11-29：后台回复时若该 Bot 会话当前不可见，累加未读红点。
    if(typeof window.isConversationCurrentlyVisible==='function'&&!window.isConversationCurrentlyVisible('apiBot:'+bot.id)){state.unread.set('apiBot:'+bot.id,(state.unread.get('apiBot:'+bot.id)||0)+1);window.refreshUnreadBadge&&window.refreshUnreadBadge();}
    renderConversations();
    if(state.target.kind==='apiBot'&&state.target.id===bot.id)show('conversation-subtitle','API 可用 · '+(bot.localNative?'本机数据':'API Bot'),'on');
  };
  window.deleteApiBotContact=async id=>{
    try{
      const data=await api('/api/apibots/'+encodeURIComponent(id)),bot=data.bot;
      const yes=await confirmAction({title:'删除 Bot',message:`确定删除「${bot.name}」？她会从联系人和 API Bot 列表移除，配置、会话和记忆移入该平台的本地回收目录。`,okText:'删除'});if(!yes)return;
      await api('/api/apibots/'+encodeURIComponent(id),{method:'DELETE'});
      if(state.target.kind==='apiBot'&&state.target.id===id){leaveApiBotConversation();state.target={kind:'none',id:''};show('conversation-title','Agent Chat');show('conversation-subtitle','选择一个 Bot 开始聊天');drawConversation();}
      apiBotState.current=null;apiBotState.currentId='';await loadApiBots();renderApiBotPanel();await loadSocial();show('status','已删除 Bot，数据保留在回收目录');
    }catch(e){show('status','删除失败：'+e.message);}
  };
  window.addEventListener('agentchat-bot-source-changed',()=>{leaveApiBotConversation();if(state.target.kind==='apiBot')state.target={kind:'none',id:''};contacts=[];ownerId='';renderConversations();refreshApiBotContacts();});
  if(state.myId)refreshApiBotContacts();
})();
