function createRoomLife({girl,objects,ctx,say,setDialogue}) {
  const initialToken=localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token')||'';
  let storageKey=initialToken?null:'whale-room-life-v2:guest';
  const defaults=()=>({energy:80,hunger:25,joy:70,diary:[],fish:{color:'#5a7ed8',body:'round',tail:'fan',pattern:'spots',eye:'round',name:'小浪花'},binding:null,outfit:'maid',location:'room',embodied:true,garden:GardenModel.fresh()});
  function stored(key){try{const value=JSON.parse(localStorage.getItem(key)||'{}');return value&&typeof value==='object'?value:{};}catch{return {};}}
  const state={...defaults(),...(storageKey?stored(storageKey):{})};
  const sprite=new Image();sprite.src='sprite-life.png';
  const sitSprite=new Image();sitSprite.src='sprite-sit-directions-fixed.png';
  const liftSprite=new Image();liftSprite.src='sprite-lift-new.png';
  const bedFront=new Image();bedFront.src='furniture-bed-front-new.png';
  const poses={happy:0,surprised:1,shy:2,pout:3,wave:4,read:5,tea:6,water:7,sit:8,'sit-right':9,sleep:10,'sleep-right':11,'sit-front':12,'sit-back':13,lift:14,drop:15,snack:16,rice:17,pet:18};
  const frames=[[44,4,308,379],[389,4,307,379],[759,4,298,379],[1107,4,302,379],[38,388,313,373],[394,388,300,373],[752,388,306,373],[1110,388,305,373],[38,765,316,306],[373,765,350,306],[724,837,358,236],[1091,826,352,247]];
  let pose=null,poseUntil=0,elapsed=0,fishTime=0,saveAt=0,activeBot=null,busy=false,socket=null,bedRest=false;
  const $=id=>document.getElementById(id);
  const token=()=>localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token')||'';
  const headers=()=>({authorization:'Bearer '+token(),'content-type':'application/json'});
  async function api(path,options={}){const r=await fetch(path,{...options,headers:{...headers(),...options.headers}});const d=await r.json();if(!r.ok)throw new Error(d.error||'请求失败');return d;}
  let revision=0,worldKey='',worldReady=false,worldTimer=null,worldConflict=false,worldSaving=null,paused=false;
  const snapshot=()=>({energy:state.energy,hunger:state.hunger,joy:state.joy,diary:state.diary.slice(-60),outfit:state.outfit,location:state.location,embodied:state.embodied!==false,currentActivity:state.currentActivity,lastThoughtAt:state.lastThoughtAt||0,autoThoughts:state.autoThoughts!==false,lastSeen:Date.now()});
  const bindingKey=()=>state.binding?state.binding.type+':'+state.binding.id:'';
  const worldPath=()=>'/api/fish-world?type='+encodeURIComponent(state.binding.type)+'&id='+encodeURIComponent(state.binding.id);
  function save(){if(storageKey)localStorage.setItem(storageKey,JSON.stringify(state));if(worldReady&&!worldConflict){clearTimeout(worldTimer);worldTimer=setTimeout(()=>flushWorld().catch(e=>{$('room-bot-status').textContent=e.message;}),1500);}}
  async function flushWorld(){clearTimeout(worldTimer);if(worldSaving){await worldSaving;return flushWorld();}if(!worldReady||worldConflict||worldKey!==bindingKey())return;
    const path=worldPath(),key=worldKey;worldSaving=api(path,{method:'PUT',body:JSON.stringify({revision,state:snapshot()})}).then(d=>{if(key===worldKey)revision=d.revision;}).catch(e=>{worldConflict=true;throw e;}).finally(()=>{worldSaving=null;});await worldSaving;
  }
  async function loadWorld(){
    worldReady=false;worldConflict=false;
    const d=await api(worldPath());revision=d.revision;worldKey=bindingKey();
    // 存档版本检查（2026-11-05）：作物改成按游戏天生长，旧存档的时间口径不对。
    // 版本不匹配就整份重置，所有人从第 1 天重新开始。
    const oldGarden=d.state?.garden;
    const stale=oldGarden&&oldGarden.saveVersion!==GardenModel.SAVE_VERSION;
    if(stale){
      console.log('[fish] 存档版本过旧，重置进度');
      d.state=null;
    }
    if(d.state)Object.assign(state,d.state);
    else {const fresh=defaults();Object.assign(state,{energy:fresh.energy,hunger:fresh.hunger,joy:fresh.joy,diary:[],outfit:'maid',location:'room',embodied:true,garden:fresh.garden});}
    // 确保 garden 有版本和 epoch
    if(!state.garden)state.garden=GardenModel.fresh();
    if(state.garden.saveVersion!==GardenModel.SAVE_VERSION)state.garden=GardenModel.fresh();
    state.embodied=true;state.location='room';state.currentActivity={text:'回到自己的房间',at:Date.now()};
    worldReady=true;$('room-auto-thought').checked=state.autoThoughts!==false;
    renderDiary();status();save();
    await flushWorld();
  }
  async function presence(active=true){if(!state.binding||!worldReady)return;await api('/api/fish-presence',{method:'POST',body:JSON.stringify({...state.binding,active,clientId})});}
  const clientId=crypto.randomUUID();
  async function economyAction(input){if(token()){const d=await api('/api/fish-economy',{method:'POST',body:JSON.stringify({...input,requestId:crypto.randomUUID()})});state.garden=d.garden;if(d.effects)for(const [key,value]of Object.entries(d.effects))if(['energy','hunger','joy'].includes(key))state[key]=Math.max(0,Math.min(100,state[key]+value));if(d.pose)action(d.pose,4);status();save();return d.message;}if(['ranch','mine','upgrade','smelt','sell-material'].includes(input.tool)){const text=({ranch:FarmWorld.ranch,mine:FarmWorld.mine,smelt:FarmWorld.smelt,upgrade:FarmWorld.upgrade,'sell-material':FarmWorld.sellMaterial})[input.tool](state.garden,input);save();return text;}if(input.tool==='farm'){const text=FarmWorld.act(state.garden,input,GardenModel);save();return text;}if(['buy','use','equip','service'].includes(input.tool)){const d=StreetEconomy.act(state.garden,input);if(d.effects)for(const [key,value]of Object.entries(d.effects))state[key]=Math.max(0,Math.min(100,state[key]+value));if(d.pose)action(d.pose,4);save();status();return d.message;}if(input.tool==='sell'){const amount=GardenModel.sell(state.garden,input.kind||null,input.quantity??Infinity);save();return '出售获得 '+amount+' token币。';}const text=GardenModel.act(state.garden,input.area,input.index,input.tool,input.kind);save();return text;}

  function status(){ if($('token-balance'))$('token-balance').textContent=state.garden?.coins??120;$('life-status').textContent=`精力 ${Math.round(state.energy)} · 饥饿 ${Math.round(state.hunger)} · 心情 ${Math.round(state.joy)}`; }
  function action(name,duration=6){if(!(name in poses)||(girl.lifted&&name!=='lift'))return;if(lifeControl.bedRoutine?.active)lifeControl.bedRoutine.cancel();if(girl.outfit==='pajamas'&&!['happy','pout','lift','drop','sleep'].includes(name))girl.outfit='day';bedRest=false;girl.target=null;girl.route=[];girl.pending=null;girl.autoPlan=null;girl.walk=0;girl.idleTime=0;pose=name;if(['pet','wave'].includes(name))lifeControl.animations?.warm('gesture').catch(()=>{});if(['tea','snack','rice'].includes(name))lifeControl.animations?.warm('daily').catch(()=>{});girl.poseStarted=performance.now();poseUntil=performance.now()+duration*1000;girl.dir='down';}
  function context(){return `你生活在蓝白鲸鱼主题的像素世界里，现在位于${state.location==='garden'?'后院':state.location==='street'?'小镇':state.location==='quarry'?'采石场':state.location==='park'?'公园':'房间'}。当前${state.currentActivity?.text||lifeControl.bedRoutine?.description||pose||'自由活动'}，精力${Math.round(state.energy)}，饥饿${Math.round(state.hunger)}，心情${Math.round(state.joy)}。你就是像素小人大肥鱼，保持所绑定 Bot 的人格和记忆。最近生活：${state.diary.slice(-5).map(x=>x.text).join('；')}`;}
  async function syncEntry(entry){
    if(!state.binding||entry.bindingKey!==bindingKey())return;const {type,id}=state.binding;
    await api(type==='api'?`/api/apibots/${id}/memory`:`/api/memory/${encodeURIComponent(id)}`,{method:'POST',body:JSON.stringify({text:entry.text,tags:['房间生活'],source:'room',applyToBot:true})});entry.synced=true;save();
  }
  function record(text,{sync=true}={}){const bindingKey=state.binding?state.binding.type+':'+state.binding.id:'unbound';if(state.diary.some(e=>e.text===text&&e.bindingKey===bindingKey&&Date.now()-e.at<600000))return;const entry={at:Date.now(),text,synced:!sync,bindingKey};state.diary.push(entry);state.diary=state.diary.slice(-100);save();renderDiary();if(state.binding&&sync)syncEntry(entry).catch(e=>{$('room-bot-status').textContent='记忆待同步：'+e.message;});}
  function renderDiary(){const list=$('room-diary');list.replaceChildren();for(const entry of [...state.diary].reverse().slice(0,30)){const p=document.createElement('p');p.textContent=new Date(entry.at).toLocaleString()+' · '+entry.text;list.append(p);}}
  function makeButton(text,fn){const b=document.createElement('button');b.type='button';b.textContent=text;b.onclick=()=>Promise.resolve(fn()).catch(e=>{$('room-bot-status').textContent=e.message;});return b;}
  const panel=document.createElement('section');panel.className='room-life-panel';
  panel.innerHTML='<div id="life-status"></div><div id="life-actions"></div><details><summary>表情与动作</summary><div id="pose-actions"></div></details><details id="embodied-panel"><summary>大肥鱼与 Bot · 共通记忆</summary><p>绑定后，Bot 通过大肥鱼在这里生活。陪伴期间外部入口暂停回复，记忆仍与外部聊天共用。</p><div id="bot-binding"></div><p id="room-bot-status"></p><label><input id="room-auto-thought" type="checkbox" checked>偶尔冒出心声（约5—9分钟，会调用绑定Bot）</label><button id="room-end-presence" type="button">结束陪伴，恢复外部聊天</button><div id="room-memory-preview" class="memory-preview"></div><form id="room-chat"><input name="text" required maxlength="4000" placeholder="对绑定的 Bot 说…"><button>发送</button></form><p id="room-bot-reply"></p></details><details><summary>生活日记</summary><div id="room-diary"></div></details>';
  document.querySelector('.shell').append(panel);
  for(const [label,name]of [['开心','happy'],['惊讶','surprised'],['害羞','shy'],['鼓腮','pout'],['挥手','wave'],['阅读','read'],['喝茶','tea'],['浇花','water'],['坐下（左）','sit'],['坐下（右）','sit-right'],['坐下（正面）','sit-front'],['坐下（背面）','sit-back'],['休息','sleep'],['休息（右）','sleep-right']])$('pose-actions').append(makeButton(label,()=>action(name)));
  for(const [label,name,line,fn]of [['喝茶','tea','捧着鲸鱼茶杯，慢慢喝了一口温茶。',()=>{state.hunger=Math.max(0,state.hunger-25);state.joy=Math.min(100,state.joy+5);}],['吃零食','snack','拿起一块海盐饼干，咔嚓咔嚓吃掉了。',()=>{state.hunger=Math.max(0,state.hunger-15);state.joy=Math.min(100,state.joy+4);}],['吃饭','rice','抱着一铁盆大白饭，认认真真大口吃饭。',()=>{state.hunger=Math.max(0,state.hunger-45);state.energy=Math.min(100,state.energy+5);}],['读书','read','读了一篇关于深海鲸群的故事。',()=>{state.joy=Math.min(100,state.joy+8);}],['午睡','sleep','在柔软的鲸鱼地毯上小睡了一会儿。',()=>{state.energy=Math.min(100,state.energy+20);}],['照料绿植','water','给窗边的绿植浇了水。',()=>{state.joy=Math.min(100,state.joy+5);}],['向你招手','wave','向你挥手，邀请你一起喝茶。',()=>{state.joy=Math.min(100,state.joy+3);}]])$('life-actions').append(makeButton(label,()=>{if(name==='sleep'&&lifeControl.requestBed){lifeControl.requestBed();return;}action(name,name==='sleep'?15:8);fn();say(line);setDialogue(line);record(line);status();}));
  async function loadBinding(){
    const box=$('bot-binding');box.replaceChildren();if(!token()){box.textContent='从 Agent Chat 登录后可以绑定 Bot。';return;}
    const profile=await api('/api/me');if(!profile.user?.id)throw new Error('登录状态无法确认');
    const accountKey='whale-room-life-v2:'+profile.user.id;
    if(storageKey!==accountKey){
      const cached=stored(accountKey),fresh=defaults();
      Object.assign(state,fresh,cached);state.fish={...fresh.fish,...cached.fish};if(!Array.isArray(state.diary))state.diary=[];
      storageKey=accountKey;status();renderDiary();
    }
    const [legacy,apis]=await Promise.all([api('/api/agents'),api('/api/apibots')]);
    if(!Object.keys(stored(accountKey)).length){
      const previous=stored('whale-room-life-v1'),binding=previous.binding;
      const owned=binding&&(binding.type==='api'?(apis.bots||[]):(legacy.agents||[])).some(bot=>bot.id===binding.id);
      if(owned){const fresh=defaults();Object.assign(state,fresh,previous);state.fish={...fresh.fish,...previous.fish};if(!Array.isArray(state.diary))state.diary=[];save();status();renderDiary();}
    }
    const select=document.createElement('select');select.append(new Option('选择自己的 Bot',''));
    for(const [type,list]of [['local',legacy.agents],['api',apis.bots]])for(const b of list||[])select.append(new Option(`${b.name} · ${type==='api'?'API':'本地'}`,type+':'+b.id));
    const selected=state.binding?state.binding.type+':'+state.binding.id:'';
    if(selected&&![...select.options].some(option=>option.value===selected)){state.binding=null;save();}
    select.value=state.binding?state.binding.type+':'+state.binding.id:'';
    box.append(select,makeButton('绑定',async()=>{if(!select.value)return;await flushWorld();await presence(false);worldReady=false;const [type,id]=select.value.split(':');state.binding={type,id};paused=false;save();await loadWorld();await presence();await pullMemory();}),makeButton('刷新 / 同步记忆',async()=>{await pullMemory();for(const e of state.diary.filter(e=>!e.synced))await syncEntry(e);}),makeButton('解除绑定',async()=>{state.embodied=false;await flushWorld();await presence(false);worldReady=false;state.binding=null;activeBot=null;socket?.close();save();$('room-bot-status').textContent='已解除绑定';}));
    const wallet=await api('/api/fish-economy');state.garden=wallet.garden;
    if(state.binding){await loadWorld();await presence();await pullMemory();}
  }
  async function pullMemory(){
    if(!state.binding)return;const {type,id}=state.binding;
    const data=await api(type==='api'?`/api/apibots/${id}/memory`:`/api/memory/${encodeURIComponent(id)}`);activeBot={memory:(type==='api'?(data.items||data.entries):data.entries)||[]};
    $('room-bot-status').textContent=`已绑定 · 读取 ${activeBot.memory.length} 条记忆`;$('room-memory-preview').replaceChildren();for(const m of activeBot.memory.slice(0,5)){const p=document.createElement('p');p.textContent=m.text;$('room-memory-preview').append(p);}const latest=activeBot.memory[0];if(latest)setDialogue('她翻了翻记忆：'+latest.text.slice(0,120));
  }
  $('room-chat').onsubmit=async e=>{
    e.preventDefault();if(busy)return;if(!state.binding){$('room-bot-status').textContent='先绑定一个 Bot。';return;}const input=e.target.elements.text,text=input.value.trim();if(!text)return;input.value='';busy=true;const send=e.target.querySelector('button');send.disabled=true;$('room-bot-reply').textContent='正在回应…';
    try{
      paused=false;await presence();await flushWorld();const {type,id}=state.binding;
      if(type==='api'){
        const r=await fetch(`/api/apibots/${id}/chat`,{method:'POST',headers:headers(),body:JSON.stringify({text,source:'fish',clientId,context:context(),sessionId:state.binding.sessionId||''})});if(!r.ok)throw new Error((await r.json()).error);if(!r.headers.get('content-type')?.includes('text/event-stream')) { const d=await r.json();if(d.error)throw new Error(d.error);state.binding.sessionId=d.sessionId;save();$('room-bot-reply').textContent=d.text;setDialogue(d.text);say(d.text||'',15);action('happy',4);return; }let pending='',reply='',done=false;const dec=new TextDecoder();for await(const chunk of r.body){pending+=dec.decode(chunk,{stream:true});let i;while((i=pending.indexOf('\n\n'))>=0){const raw=pending.slice(0,i);pending=pending.slice(i+2);const line=raw.split('\n').find(l=>l.startsWith('data:'));if(!line)continue;const d=JSON.parse(line.slice(5));if(d.type==='error')throw new Error(d.error);if(d.type==='session'){state.binding.sessionId=d.sessionId;save();}if(d.type==='delta'){reply+=d.text;$('room-bot-reply').textContent=reply;}if(d.type==='done')done=true;}}if(!done)throw new Error('回复连接已中断');say(reply,15);setDialogue(reply);action('happy',4);
      }else{
        socket?.close();socket=new WebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}/connect?role=user&token=${encodeURIComponent(token())}`);
        await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{socket.close();reject(new Error('本地 Bot 回复超时'));},90000);socket.onopen=()=>socket.send(JSON.stringify({type:'message',id:crypto.randomUUID(),kind:'private',agentId:id,source:'fish',clientId,text:`[房间生活状态：${context()}]\n${text}`}));socket.onerror=()=>{clearTimeout(timer);reject(new Error('连接失败'));};socket.onmessage=e=>{const d=JSON.parse(e.data);if(d.type==='error'){clearTimeout(timer);reject(new Error(d.error));return;}if(d.agentId===id&&d.fromAgent&&d.text){$('room-bot-reply').textContent=d.text;setDialogue(d.text);say(d.text,15);clearTimeout(timer);resolve();}};});
      }
    }catch(e){$('room-bot-reply').textContent=e.message;}finally{busy=false;send.disabled=false;}
  };
  let thoughtTimer=null;
  function scheduleThought(delay=300000+Math.random()*240000){clearTimeout(thoughtTimer);thoughtTimer=setTimeout(async()=>{await spontaneousThought();scheduleThought();},delay);}
  async function spontaneousThought(){if(busy||paused||!state.binding||!worldReady||state.autoThoughts===false||document.visibilityState!=='visible'||/INPUT|TEXTAREA/.test(document.activeElement?.tagName)||Date.now()-(state.lastThoughtAt||0)<180000)return '';busy=true;const binding={...state.binding},key=bindingKey(),send=$('room-chat').querySelector('button');send.disabled=true;let thoughtSocket;
    try{await presence();await flushWorld();state.lastThoughtAt=Date.now();save();let reply='';if(binding.type==='api'){const d=await api('/api/fish-thought',{method:'POST',body:JSON.stringify({id:binding.id,clientId,sessionId:binding.thoughtSessionId||'',context:context()})});reply=d.text;if(bindingKey()===key)state.binding.thoughtSessionId=d.sessionId;}else{thoughtSocket=new WebSocket(location.origin.replace(/^http/,'ws')+'/connect?role=user&token='+encodeURIComponent(token()));reply=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{thoughtSocket.close();reject(Error('心声暂未回应'));},90000);thoughtSocket.onopen=()=>thoughtSocket.send(JSON.stringify({type:'message',id:crypto.randomUUID(),kind:'private',agentId:binding.id,source:'fish',clientId,thought:true,text:context()}));thoughtSocket.onerror=()=>{clearTimeout(timer);reject(Error('本地Bot暂未连接'));};thoughtSocket.onmessage=e=>{const d=JSON.parse(e.data);if(d.type==='error'){clearTimeout(timer);reject(Error(d.error));}else if(d.fromAgent&&d.agentId===binding.id){clearTimeout(timer);resolve(d.text);}};});}if(bindingKey()!==key||paused||state.autoThoughts===false)return '';reply=String(reply||'').trim();if(!reply||reply==='[沉默]')return '';reply=reply.slice(0,240);say(reply,15);setDialogue(reply);record('自发心声：'+reply,{sync:binding.type==='local'});save();return reply;
    }catch(e){$('room-bot-status').textContent='心声暂缓：'+e.message;return '';}finally{thoughtSocket?.close();busy=false;send.disabled=false;}}
  $('room-auto-thought').onchange=e=>{state.autoThoughts=e.target.checked;save();};scheduleThought();
  window.addEventListener('storage',event=>{if(['agent-chat-token','qqa-platform-token'].includes(event.key)&&event.oldValue!==event.newValue){socket?.close();location.reload();}});
  $('room-end-presence').onclick=async()=>{paused=true;await presence(false);$('room-bot-status').textContent='外部聊天已恢复；在鱼缸发消息会重新进入陪伴。';};
  setInterval(()=>{if(state.binding&&worldReady&&!paused)presence().catch(()=>{});},30000);
  setInterval(()=>{if(state.binding&&worldReady&&!busy)pullMemory().catch(()=>{});},60000);
  window.addEventListener('pagehide',()=>{if(state.binding)fetch('/api/fish-presence',{method:'POST',headers:headers(),keepalive:true,body:JSON.stringify({...state.binding,active:false,clientId})}).catch(()=>{});});
  status();renderDiary();$('room-auto-thought').checked=state.autoThoughts!==false;loadBinding().catch(e=>{$('room-bot-status').textContent=e.message;});
  const lifeControl = {
    state,action,save,record,flushWorld,economyAction,spontaneousThought,observeActivity(text){if(state.currentActivity?.text!==text){state.currentActivity={text,at:Date.now()};save();}},async refreshEconomy(){if(token())state.garden=(await api('/api/fish-economy')).garden;else FarmWorld.settleForge(state.garden);status();save();},
    openChat(){lifeControl.ui?.open();const panel=$('embodied-panel');panel.open=true;$('room-chat').elements.text.focus();panel.scrollIntoView({block:'nearest',behavior:'smooth'});},
    preference(){const text=(activeBot?.memory||[]).slice(0,12).map(m=>m.text).join(' ');return /种|花|浇水|后院/.test(text)?'plant-l':/书|阅读/.test(text)?'desk':/茶|饼干|吃/.test(text)?'tea':null;},
    bedEvent: record,
    // 睡觉跳过游戏天（2026-11-05）：每睡一次 = 过去一个游戏整天，作物按天推进。
    bedSleep(){
      // 睡觉跳天（2026-11-05）：调服务端 sleep —— 服务端用 WorldRules 推进游戏时间，
      // 并把所有作物按游戏天结算。睡一觉 = 过去一整天，不用挂机。
      if(typeof token!=='function'||!token())return;
      economyAction({tool:'sleep'}).then(text=>{
        record(text||'睡了一觉，新的一天开始了。');
        status();
      }).catch(e=>console.warn('[fish] sleep:',e.message));
    },
    bedWake(){life.record?.('新的一天开始了。');},
    carried(){record('被轻轻拎起来，放到了房间的新位置。');},
    interact(obj,line){if(obj.id==='bed'&&lifeControl.bedRoutine){lifeControl.bedRoutine.start();return;}const name=({desk:'read',shelf:'read',tea:'tea','plant-l':'water','plant-r':'water',rug:'sit',bed:'sleep',wardrobe:'shy',window:'surprised'})[obj.id];if(name)action(name,obj.id==='bed'?12:7);bedRest=obj.id==='bed';if(obj.id==='tea')state.hunger=Math.max(0,state.hunger-5);record(`在${obj.name}旁活动：${line||obj.lines[0]}`);},
    update(dt){lifeControl.ui?.update(state);elapsed+=dt;if(pose&&(girl.target||girl.walk>0||performance.now()>poseUntil))pose=null;if(pose)girl.idleTime=0;if(elapsed>10){const n=elapsed;elapsed=0;state.energy=Math.max(0,Math.min(100,state.energy+((pose==='sleep'||lifeControl.bedRoutine?.sleeping)?n*.15:-n*.015)));state.hunger=Math.min(100,state.hunger+n*.012);state.joy=Math.max(0,state.joy-n*.006);status();}saveAt+=dt;if(saveAt>30){save();saveAt=0;}},
    drawPose(){
      if(lifeControl.bedRoutine?.draw(ctx))return true;
      if(lifeControl.bedRoutine?.drawPajamas(ctx,pose))return true;
      if(lifeControl.animations?.drawGesture(pose))return true;
      if(lifeControl.animations?.drawDaily(pose))return true;
      if(lifeControl.wardrobe?.draw(ctx,girl,pose))return true;
      if(!pose||!sprite.complete||!sprite.naturalWidth||girl.target)return false;
      if((pose==='lift'||pose==='drop')&&liftSprite.complete&&liftSprite.naturalWidth){
        const moving=performance.now()<(girl.liftMovingUntil||0)||performance.now()-(girl.liftStarted||0)<1500;
        const frame=pose==='drop'?3:moving?Math.floor(performance.now()/180)%2:2;
        const bounds=[[118,35,476,553],[690,35,449,564],[122,635,468,573],[718,635,432,586]][frame];
        const [x,y,w,h]=bounds,scale=155/586;
        ctx.drawImage(liftSprite,x,y,w,h,Math.round(girl.x-w*scale/2),Math.round(girl.y-155),Math.round(w*scale),Math.round(h*scale));return true;
      }
      const seated={sit:4,'sit-right':6,'sit-front':0,'sit-back':2}[pose];
      if(seated!=null&&sitSprite.complete&&sitSprite.naturalWidth===1536){const frame=seated+Math.floor(performance.now()/800)%2;ctx.drawImage(sitSprite,(frame%4)*384,frame<4?94:556,384,400,Math.round(girl.x-60),Math.round(girl.y-125),120,125);return true;}
      const index=poses[pose],frame=frames[index];if(!frame)return false;
      const [x,y,w,h]=frame,scale=index>=10?160/w:index>=8?125/h:155/h;
      const bed=objects.find(o=>o.id==='bed'),anchor=bedRest?{x:bed.rect[0]+bed.rect[2]/2,y:bed.rect[1]+130}:girl;
      ctx.drawImage(sprite,x,y,w,h,Math.round(anchor.x-w*scale/2),Math.round(anchor.y-h*scale),Math.round(w*scale),Math.round(h*scale));return true;
    },
    drawFront(){if(!bedRest||!pose||girl.target||!bedFront.complete||!bedFront.naturalWidth)return;const bed=objects.find(o=>o.id==='bed');ctx.drawImage(bedFront,45,247,1148,510,bed.rect[0]-2,217,200,89);},
    get inBed(){return lifeControl.bedRoutine?.inBed||(bedRest&&!!pose&&!girl.target);},
    get anchor(){if(lifeControl.bedRoutine?.inBed)return lifeControl.bedRoutine.anchor;const bed=objects.find(o=>o.id==='bed');return bedRest&&pose&&!girl.target?{x:bed.rect[0]+bed.rect[2]/2,y:bed.rect[1]+130}:girl;},
    get pose(){return pose;}
  };
  lifeControl.ui=createLifeGameHUD({panel});
    return lifeControl;
}
