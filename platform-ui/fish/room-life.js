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
  async function api(path,options={}){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),options.timeoutMs||20000);try{const r=await fetch(path,{...options,signal:controller.signal,cache:'no-store',headers:{...headers(),...options.headers}});const content=r.headers.get('content-type')||'';if(!content.includes('json'))throw Object.assign(Error('服务器暂时不可用'),{retryable:true});const d=await r.json();if(!r.ok)throw Object.assign(Error(d.error||'请求失败'),{retryable:r.status>=500,status:r.status});return d;}catch(e){if(controller.signal.aborted||e instanceof TypeError)throw Object.assign(Error('网络连接暂未完成'),{retryable:true});throw e;}finally{clearTimeout(timer);}}
  const transportOwner=()=>{let n=2166136261;for(const c of token())n=Math.imul(n^c.charCodeAt(0),16777619);return String(n>>>0);};
  const pendingKey='fish-economy-pending-v1';
  const economyTransport=createEconomyTransport({request:api,confirmed(d){state.garden=d.garden;economyVersion++;status();save();window.dispatchEvent(new Event('fish-economy-changed'));window.fishInventoryHUD?.refresh();},storage:{read(){const v=JSON.parse(sessionStorage.getItem(pendingKey)||'null');return v?.owner===transportOwner()?v.pending:null;},write(pending){if(pending)sessionStorage.setItem(pendingKey,JSON.stringify({owner:transportOwner(),pending}));else sessionStorage.removeItem(pendingKey);}}});
  let recoveryAt=0;
  let economyVersion=0,walletRefreshing=false,walletCheck=0;
  let revision=0,worldKey='',worldReady=false,worldTimer=null,worldConflict=false,worldSaving=null,paused=false;
  const snapshot=()=>({energy:state.energy,hunger:state.hunger,joy:state.joy,diary:state.diary.slice(-60),outfit:state.outfit,location:state.location,embodied:state.embodied!==false,currentActivity:state.currentActivity,lastThoughtAt:state.lastThoughtAt||0,autoThoughts:state.autoThoughts!==false,lastSeen:Date.now()});
  const bindingKey=()=>state.binding?state.binding.type+':'+state.binding.id:'';
  const worldPath=()=>'/api/fish-world?type='+encodeURIComponent(state.binding.type)+'&id='+encodeURIComponent(state.binding.id);
  function save(){if(storageKey)localStorage.setItem(storageKey,JSON.stringify(state));if(worldReady&&!worldConflict){clearTimeout(worldTimer);worldTimer=setTimeout(()=>flushWorld().catch(e=>{$('room-bot-status').textContent=e.message;}),1500);}}
  async function flushWorld(){clearTimeout(worldTimer);if(worldSaving){await worldSaving;return flushWorld();}if(!worldReady||worldConflict||worldKey!==bindingKey())return;
    const path=worldPath(),key=worldKey;worldSaving=api(path,{method:'PUT',body:JSON.stringify({revision,state:snapshot()})}).then(d=>{if(key===worldKey)revision=d.revision;}).catch(e=>{worldConflict=true;throw e;}).finally(()=>{worldSaving=null;});await worldSaving;
  }
  async function loadWorld(){worldReady=false;worldConflict=false;const d=await api(worldPath());revision=d.revision;worldKey=bindingKey();if(d.state)Object.assign(state,d.state);else {const fresh=defaults();Object.assign(state,{energy:fresh.energy,hunger:fresh.hunger,joy:fresh.joy,diary:[],outfit:'maid',location:'room',embodied:true});}state.embodied=true;state.location='room';state.currentActivity={text:'回到自己的房间',at:Date.now()};worldReady=true;$('room-auto-thought').checked=state.autoThoughts!==false;renderDiary();status();save();await flushWorld();}
  async function presence(active=true){if(!state.binding||!worldReady)return;await api('/api/fish-presence',{method:'POST',body:JSON.stringify({...state.binding,active,clientId})});}
  const clientId=crypto.randomUUID();
  async function rawEconomyAction(input){if(token()){const d=await economyTransport.send(input);state.garden=d.garden;if(d.effects&&!token())WorldRules.applyEffects(state.garden,d.effects);if(d.pose)action(d.pose,4);status();save();return d.message||'操作已完成，已同步结果。';}if(input.tool==='time'){WorldRules.actionCost(input);return '完成了生活活动';}if(input.tool==='container'){const text=Chests.act(state.garden,input);save();return text;}if(input.tool==='machine'){const text=Furnaces.act(state.garden,input);save();return text;}if(input.tool==='craft'){const text=Crafting.act(state.garden,input);save();return text;}if(input.tool==='shipping'){const text=Shipping.act(state.garden,input);save();return text;}if(input.tool==='sleep'){Shipping.settle(state.garden,WorldRules.time(state.garden).day);const t=WorldRules.sleep(state.garden);FarmWorld.settleForge(state.garden);save();status();return '睡醒了，现在是'+t.season+' '+t.date+'日早晨。';}if(['ranch','mine','upgrade','smelt','sell-material'].includes(input.tool)){const text=({ranch:FarmWorld.ranch,mine:FarmWorld.mine,smelt:FarmWorld.smelt,upgrade:FarmWorld.upgrade,'sell-material':FarmWorld.sellMaterial})[input.tool](state.garden,input);save();return text;}if(input.tool==='farm'){const text=FarmWorld.act(state.garden,input,GardenModel);save();return text;}if(input.tool==='eat'){const d=GardenModel.eat(state.garden,input.kind);WorldRules.applyEffects(state.garden,d.effects);action(d.pose,4);save();status();return d.message;}if(['buy','use','equip','service'].includes(input.tool)){const d=StreetEconomy.act(state.garden,input);if(d.effects)WorldRules.applyEffects(state.garden,d.effects);if(d.pose)action(d.pose,4);save();status();return d.message;}if(input.tool==='sell'){const amount=GardenModel.sell(state.garden,input.kind||null,input.quantity??Infinity);save();return '出售获得 '+amount+' token币。';}const text=GardenModel.act(state.garden,input.area,input.index,input.tool,input.kind);save();return text;}

  async function economyAction(input){if(['eat','use'].includes(input.tool)&&worldScene()?.busy)throw Error('先等这一轮采集或农活完成，再吃东西');economyVersion++;if(input.tool==='equip'&&StreetEconomy.catalog[input.itemId]?.type==='furniture'&&state.location==='room'&&!state.garden.placedFurniture?.includes(input.itemId)){const rect=RoomLayout.decor[input.itemId];if(rect){const[x,y,w,h]=rect;if(girl.x+14>x&&girl.x-14<x+w&&girl.y+14>y&&girl.y-14<y+h)throw Error('先离摆放位置远一点，再放下家具');}}if(!token()){const merchant=ResidentSchedule.merchant(input,StreetEconomy.catalog);if(merchant){const hours=ResidentSchedule.at(merchant,FarmWorld.gameTime(state.garden));if(!hours.open)throw Error('店主休息中，营业时间 '+hours.hours);}}const before=JSON.parse(JSON.stringify(state.garden));try{let result=await rawEconomyAction(input);if(!token()){const minutes=WorldRules.finishAction(state.garden,input,Date.now(),before);if(state.garden.pendingPassout){Shipping.settle(state.garden,state.garden.pendingPassout.day);WorldRules.collapse(state.garden,GameInventory.entries(state.garden));}FarmWorld.settleForge(state.garden);Furnaces.settle(state.garden);for(const p of [...state.garden.plots,...state.garden.trees])if(p)GardenModel.settle(p,Date.now(),state.garden);if(minutes)result+='(耗时'+minutes+'游戏分钟)';status();save();}GameInventory.assertCapacity(before,state.garden);window.dispatchEvent(new Event('fish-economy-changed'));window.fishInventoryHUD?.refresh();return result;}catch(error){if(!token()){state.garden=before;save();status();}throw error;}}

  function syncVitals(){const v=WorldRules.vitals(state.garden);for(const k of ['energy','hunger','joy'])state[k]=v[k];}
  function status(){syncVitals(); if($('token-balance'))$('token-balance').textContent=state.garden?.coins??120;$('life-status').textContent=`精力 ${Math.round(state.energy)} · 饥饿 ${Math.round(state.hunger)} · 心情 ${Math.round(state.joy)}`; }
  function worldScene(){const w=window.__whale;return w&&[w.garden,w.quarry,w.forest,w.street?.interior,w.street].find(s=>s?.active);}
  function action(name,duration=6){const scene=worldScene(),park=window.__whale?.park;if(scene||park?.active){if(['tea','snack','rice','pet','wave'].includes(name)){if(scene?.busy)return;if(park?.active){park.send('gesture',{kind:name});}else{scene.view?.stop();scene.world?.stop();const a={kind:name,started:performance.now()};scene.actor.activity=a;lifeControl.animations?.warm(['pet','wave'].includes(name)?'gesture':'daily').catch(()=>{});setTimeout(()=>{if(scene.actor.activity===a)scene.actor.activity=null;},['pet','wave'].includes(name)?1600:1500);}}return;}if(!(name in poses)||(girl.lifted&&name!=='lift'))return;if(lifeControl.bedRoutine?.active)lifeControl.bedRoutine.cancel();if(girl.outfit==='pajamas'&&!['happy','pout','lift','drop','sleep'].includes(name))girl.outfit='day';bedRest=false;girl.target=null;girl.route=[];girl.pending=null;girl.autoPlan=null;girl.walk=0;girl.idleTime=0;pose=name;if(['pet','wave'].includes(name))lifeControl.animations?.warm('gesture').catch(()=>{});if(['tea','snack','rice'].includes(name))lifeControl.animations?.warm('daily').catch(()=>{});girl.poseStarted=performance.now();poseUntil=performance.now()+duration*1000;girl.dir='down';}
  function context(){return `你生活在蓝白鲸鱼主题的像素世界里，现在位于${({garden:'后院',street:'小镇',quarry:'采石场',park:'公园',forest:'木匠林地',trail:'密林小路',shop:'NPC的店铺住宅'}[state.location]||'房间')}。当前${state.currentActivity?.text||lifeControl.bedRoutine?.description||pose||'自由活动'}，精力${Math.round(state.energy)}，饥饿${Math.round(state.hunger)}，心情${Math.round(state.joy)}。你就是像素小人大肥鱼，保持所绑定 Bot 的人格和记忆。\n${gameGuide()}\n最近生活：${state.diary.slice(-5).map(x=>x.text).join('；')}`;}
  async function syncEntry(entry){
    if(!state.binding||entry.bindingKey!==bindingKey())return;const {type,id}=state.binding;
    await api(type==='api'?`/api/apibots/${id}/memory`:`/api/memory/${encodeURIComponent(id)}`,{method:'POST',body:JSON.stringify({text:entry.text,tags:['房间生活'],source:'room',applyToBot:true})});entry.synced=true;save();
  }
  function record(text,{sync=true}={}){const bindingKey=state.binding?state.binding.type+':'+state.binding.id:'unbound';if(state.diary.some(e=>e.text===text&&e.bindingKey===bindingKey&&Date.now()-e.at<600000))return;const entry={at:Date.now(),text,synced:!sync,bindingKey};state.diary.push(entry);state.diary=state.diary.slice(-100);save();renderDiary();if(state.binding&&sync)syncEntry(entry).catch(e=>{$('room-bot-status').textContent='记忆待同步：'+e.message;});}
  function renderDiary(){const list=$('room-diary');list.replaceChildren();for(const entry of [...state.diary].reverse().slice(0,30)){const p=document.createElement('p');p.textContent=new Date(entry.at).toLocaleString()+' · '+entry.text;list.append(p);}}
  function makeButton(text,fn){const b=document.createElement('button');b.type='button';b.textContent=text;b.onclick=()=>Promise.resolve(fn()).catch(e=>{$('room-bot-status').textContent=e.message;});return b;}
  const panel=document.createElement('section');panel.className='room-life-panel';let gameActionHandler=null;
  const gameGuide=()=>`【像素鱼缸游戏规则】你可以在对话中自然回应，也可以在明确要求亲自行动时执行一个游戏行动。有效JSON字段仅为action（必填，axe/pick/scythe/plant/water/harvest/hoe/feed/collect/mine/floor/move）、target（可选，nearest或{x,y}）、kind（可选，作物/动物/up/down/home/town/carpenter）、index（可选，采石场0-63整数）。只可在用户本轮明确要求执行动作时附一个独立<game-action>{"action":"..."}</game-action>标记。闲聊、普通回复、自发心声禁止输出标记；行动失败不能声称成功。工具等级、成熟度、耕地、饲料、库存和可达性会被验证。`;
  function parseGameAction(text){const source=String(text||''),marker=/<game-action\b[^>]*>[\s\S]*?<\/game-action\s*>/ig,matches=[...source.matchAll(marker)],plain=source.replace(marker,'').trim();if(matches.length!==1)return{text:plain,action:null};try{const raw=matches[0][0].replace(/^<game-action\b[^>]*>/i,'').replace(/<\/game-action\s*>$/i,'').trim(),action=JSON.parse(raw),allowed=new Set(['action','target','kind','index']);if(!action||Array.isArray(action)||typeof action!=='object'||Object.keys(action).some(k=>!allowed.has(k))||!['axe','pick','scythe','plant','water','harvest','hoe','feed','collect','mine','floor','move'].includes(action.action))return{text:plain,action:null};if(action.target!==undefined&&action.target!=='nearest'&&(!action.target||typeof action.target!=='object'||Array.isArray(action.target)||Object.keys(action.target).some(k=>!['x','y'].includes(k))||!Number.isFinite(action.target.x)||!Number.isFinite(action.target.y)))return{text:plain,action:null};if(action.kind!==undefined&&typeof action.kind!=='string')return{text:plain,action:null};if(action.action==='move'&&!['home','town','carpenter'].includes(action.kind))return{text:plain,action:null};if(action.action==='floor'&&!['up','down'].includes(action.kind))return{text:plain,action:null};if(action.index!==undefined&&(!Number.isInteger(action.index)||action.index<0||action.index>63))return{text:plain,action:null};return{text:plain,action};}catch{return{text:plain,action:null};}}
  let actionController=null,requestController=null;
   function visibleReply(raw){return String(raw||'').replace(/<game-action\b[^>]*>[\s\S]*?(?:<\/game-action\s*>|$)/ig,'').replace(/<(?:g(?:a(?:m(?:e(?:-(?:a(?:c(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?)?)?)?)?$/i,'').trim();}
   function requestedGameAction(text){
    const input=String(text).trim().replace(/^(?:大肥鱼|你)[，,、\s]*/,'');
    if(/不要|别|不用|不许|停止|取消|喜欢|觉得|以前|为什么|怎么|如何|听说|比如|假如|如果|介绍|解释|聊聊|谈谈|说说|故事/.test(input))return false;
    const verb=/砍|伐木|挖|采矿|敲矿|割|清草|播种|种|浇|收获|收菜|耕|锄|喂|收蛋|收奶|回|前往|走|去|上.*层|下.*层/;
    if(!verb.test(input))return false;
    if(/^(?:请|帮我|麻烦|能不能|可不可以|可以|给我|给|带我|把)/.test(input))return true;
    return !/吗[？?]?$/.test(input)&&/^(?:(?:现在|先|再|一下)\s*)*(?:砍|伐木|挖|采矿|敲矿|割|播种|种|浇|收获|收菜|耕|锄|喂|收蛋|收奶|回|前往|走|去|上|下)/.test(input);
   }

   function cancelCurrent(){requestController?.abort();actionController?.abort();socket?.close();socket=null;$('room-bot-status').textContent='已请求取消当前回复或行动';}
   async function deliverReply(raw,allowAction=false,signal){const parsed=parseGameAction(raw);if(!allowAction||!parsed.action||!gameActionHandler)return visibleReply(raw);if(signal?.aborted)throw new DOMException('已取消','AbortError');$('room-bot-status').textContent='大肥鱼正在理解游戏行动…';actionController=new AbortController();const cancel=()=>actionController?.abort();signal?.addEventListener('abort',cancel,{once:true});try{const result=await gameActionHandler(parsed.action,{signal:actionController.signal});if(actionController.signal.aborted)throw new DOMException('已取消','AbortError');parsed.text=(parsed.text?parsed.text+'\n':'')+'（'+result+'）';}catch(error){parsed.text='（'+(signal?.aborted?'行动已取消':'暂时没能完成：'+error.message)+'）';}finally{signal?.removeEventListener('abort',cancel);actionController=null;}return parsed.text;}
  panel.innerHTML='<div id="life-status"></div><div id="life-actions"></div><details><summary>表情与动作</summary><div id="pose-actions"></div></details><details id="embodied-panel"><summary>大肥鱼与 Bot · 共通记忆</summary><p>绑定后，Bot 通过大肥鱼在这里生活。陪伴期间外部入口暂停回复，记忆仍与外部聊天共用。</p><div id="bot-binding"></div><p id="room-bot-status"></p><label><input id="room-auto-thought" type="checkbox" checked>偶尔冒出心声（约5—9分钟，会调用绑定Bot）</label><button id="room-end-presence" type="button">结束陪伴，恢复外部聊天</button><div id="room-memory-preview" class="memory-preview"></div><form id="room-chat"><input name="text" required maxlength="4000" placeholder="对绑定的 Bot 说…"><button>发送</button><button type="button" id="room-cancel" hidden>停止 / 取消行动</button></form><p id="room-bot-reply"></p></details><details><summary>生活日记</summary><div id="room-diary"></div></details>';
  document.querySelector('.shell').append(panel);
  for(const [label,name]of [['开心','happy'],['惊讶','surprised'],['害羞','shy'],['鼓腮','pout'],['挥手','wave'],['阅读','read'],['喝茶','tea'],['浇花','water'],['坐下（左）','sit'],['坐下（右）','sit-right'],['坐下（正面）','sit-front'],['坐下（背面）','sit-back'],['休息','sleep'],['休息（右）','sleep-right']])$('pose-actions').append(makeButton(label,async()=>{if(['read','water'].includes(name)){if(worldScene()||window.__whale?.park.active)throw Error('请回房间阅读或照料室内绿植');await economyAction({tool:'time',action:name==='read'?'read':'carePlant'});}action(name);}));
  for(const [label,name,line]of [['读书','read','读了一篇关于深海鲸群的故事。'],['午睡','sleep','在柔软的鲸鱼地毯上小睡了一会儿。'],['照料绿植','water','给窗边的绿植浇了水。'],['向你招手','wave','向你挥手，邀请你一起喝茶。']])$('life-actions').append(makeButton(label,async()=>{if(['read','water'].includes(name)){if(worldScene()||window.__whale?.park.active)throw Error('请回房间阅读或照料室内绿植');await economyAction({tool:'time',action:name==='read'?'read':'carePlant'});}if(name==='sleep'&&lifeControl.requestBed){lifeControl.requestBed();return;}action(name,name==='sleep'?15:8);say(line);setDialogue(line);record(line);status();}));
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
    box.append(select,makeButton('绑定',async()=>{if(!select.value)return;cancelCurrent();await flushWorld();await presence(false);worldReady=false;const [type,id]=select.value.split(':');state.binding={type,id};paused=false;save();await loadWorld();await presence();await pullMemory();}),makeButton('刷新 / 同步记忆',async()=>{await pullMemory();for(const e of state.diary.filter(e=>!e.synced))await syncEntry(e);}),makeButton('解除绑定',async()=>{cancelCurrent();state.embodied=false;await flushWorld();await presence(false);worldReady=false;state.binding=null;activeBot=null;socket?.close();save();$('room-bot-status').textContent='已解除绑定';}));
    const wallet=await api('/api/fish-economy');state.garden=wallet.garden;
    if(state.binding){await loadWorld();await presence();await pullMemory();}
  }
  async function pullMemory(){
    if(!state.binding)return;const {type,id}=state.binding;
    const data=await api(type==='api'?`/api/apibots/${id}/memory`:`/api/memory/${encodeURIComponent(id)}`);activeBot={memory:(type==='api'?(data.items||data.entries):data.entries)||[]};
    $('room-bot-status').textContent=`已绑定 · 读取 ${activeBot.memory.length} 条记忆`;$('room-memory-preview').replaceChildren();for(const m of activeBot.memory.slice(0,5)){const p=document.createElement('p');p.textContent=m.text;$('room-memory-preview').append(p);}const latest=activeBot.memory[0];if(latest)setDialogue('她翻了翻记忆：'+latest.text.slice(0,120));
  }
  $('room-cancel').onclick=cancelCurrent;
   $('room-chat').onsubmit=async e=>{
    e.preventDefault();if(busy)return;if(!state.binding){$('room-bot-status').textContent='先绑定一个 Bot。';return;}const input=e.target.elements.text,text=input.value.trim();if(!text)return;input.value='';busy=true;const send=e.target.querySelector('button[type="submit"]')||e.target.querySelector('button'),cancel=$('room-cancel'),binding={...state.binding};send.disabled=true;cancel.hidden=false;$('room-bot-reply').textContent='正在回应…';requestController=new AbortController();const signal=requestController.signal;
    try{
      paused=false;await presence();await flushWorld();if(signal.aborted)throw new DOMException('已取消','AbortError');const {type,id}=binding;
      if(type==='api'){
        const r=await fetch(`/api/apibots/${id}/chat`,{method:'POST',headers:headers(),signal,body:JSON.stringify({text,source:'fish',clientId,context:context(),sessionId:binding.sessionId||''})});
        if(!r.ok)throw new Error((await r.json()).error);
        let reply='';
        if(!r.headers.get('content-type')?.includes('text/event-stream')){
          const d=await r.json();if(d.error)throw new Error(d.error);state.binding.sessionId=d.sessionId;reply=d.text;save();
        }else{
          let pending='',done=false;const dec=new TextDecoder();
          const event=raw=>{const lines=raw.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart());if(!lines.length)return;
            const d=JSON.parse(lines.join('\n'));if(d.type==='error')throw new Error(d.error);
            if(d.type==='session'){state.binding.sessionId=d.sessionId;save();}
            if(d.type==='delta'){reply+=d.text||'';$('room-bot-reply').textContent=visibleReply(reply);}
            if(d.type==='done')done=true;
          };
          for await(const chunk of r.body){if(signal.aborted)throw new DOMException('已取消','AbortError');pending+=dec.decode(chunk,{stream:true});pending=pending.replace(/\r\n/g,'\n');let i;while((i=pending.indexOf('\n\n'))>=0){event(pending.slice(0,i));pending=pending.slice(i+2);}}
          pending+=dec.decode();if(pending.trim())event(pending);if(!done)throw new Error('回复连接已中断');
        }
        reply=await deliverReply(reply,requestedGameAction(text),signal);if(signal.aborted)throw new DOMException('已取消','AbortError');
        $('room-bot-reply').textContent=reply;setDialogue(reply);say(reply||'',15);action('happy',4);

      }else{
        socket?.close();socket=new WebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}/connect?role=user&token=${encodeURIComponent(token())}`);
        const connection=socket;
        await new Promise((resolve,reject)=>{let settled=false,received=false;
          const abort=()=>finish(reject,new DOMException('已取消','AbortError'));
          const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);connection.close();fn(value);};
          const timer=setTimeout(()=>finish(reject,new Error('本地 Bot 回复超时')),90000);
          signal.addEventListener('abort',abort,{once:true});if(signal.aborted){abort();return;}
          connection.onopen=()=>connection.send(JSON.stringify({type:'message',id:crypto.randomUUID(),kind:'private',agentId:id,source:'fish',clientId,text}));
          connection.onerror=()=>finish(reject,new Error('连接失败'));
          connection.onclose=()=>{if(!received)finish(reject,new Error('回复连接已关闭'));};
          connection.onmessage=async e=>{if(settled||received)return;try{const d=JSON.parse(e.data);if(d.type==='error')throw new Error(d.error);if(d.agentId!==id||!d.fromAgent||!d.text)return;received=true;
            const reply=await deliverReply(d.text,requestedGameAction(text),signal);if(signal.aborted)throw new DOMException('已取消','AbortError');
            $('room-bot-reply').textContent=reply;setDialogue(reply);say(reply,15);finish(resolve);
          }catch(error){finish(reject,error);}};
        });
      }
    }catch(e){$('room-bot-reply').textContent=e.message;}finally{busy=false;send.disabled=false;cancel.hidden=true;requestController=null;socket?.close();socket=null;}
  };
  let thoughtTimer=null;
  function scheduleThought(delay=300000+Math.random()*240000){clearTimeout(thoughtTimer);thoughtTimer=setTimeout(async()=>{await spontaneousThought();scheduleThought();},delay);}
  async function spontaneousThought(){if(busy||paused||!state.binding||!worldReady||state.autoThoughts===false||document.visibilityState!=='visible'||/INPUT|TEXTAREA/.test(document.activeElement?.tagName)||Date.now()-(state.lastThoughtAt||0)<180000)return '';busy=true;const binding={...state.binding},key=bindingKey(),send=$('room-chat').querySelector('button');send.disabled=true;let thoughtSocket;
    try{await presence();await flushWorld();state.lastThoughtAt=Date.now();save();let reply='';if(binding.type==='api'){const d=await api('/api/fish-thought',{method:'POST',body:JSON.stringify({id:binding.id,clientId,sessionId:binding.thoughtSessionId||'',context:context()})});reply=d.text;if(bindingKey()===key)state.binding.thoughtSessionId=d.sessionId;}else{thoughtSocket=new WebSocket(location.origin.replace(/^http/,'ws')+'/connect?role=user&token='+encodeURIComponent(token()));reply=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{thoughtSocket.close();reject(Error('心声暂未回应'));},90000);thoughtSocket.onopen=()=>thoughtSocket.send(JSON.stringify({type:'message',id:crypto.randomUUID(),kind:'private',agentId:binding.id,source:'fish',clientId,thought:true,text:context()}));thoughtSocket.onerror=()=>{clearTimeout(timer);reject(Error('本地Bot暂未连接'));};thoughtSocket.onmessage=e=>{const d=JSON.parse(e.data);if(d.type==='error'){clearTimeout(timer);reject(Error(d.error));}else if(d.fromAgent&&d.agentId===binding.id){clearTimeout(timer);resolve(d.text);}};});}if(bindingKey()!==key||paused||state.autoThoughts===false)return '';reply=visibleReply(reply);if(!reply||reply==='[沉默]')return '';reply=reply.slice(0,240);say(reply,15);setDialogue(reply);record('自发心声：'+reply,{sync:binding.type==='local'});save();return reply;
    }catch(e){$('room-bot-status').textContent='心声暂缓：'+e.message;return '';}finally{thoughtSocket?.close();busy=false;send.disabled=false;}}
  $('room-auto-thought').onchange=e=>{state.autoThoughts=e.target.checked;save();};scheduleThought();
  window.addEventListener('storage',event=>{if(['agent-chat-token','qqa-platform-token'].includes(event.key)&&event.oldValue!==event.newValue){socket?.close();location.reload();}});
  $('room-end-presence').onclick=async()=>{paused=true;await presence(false);$('room-bot-status').textContent='外部聊天已恢复；在鱼缸发消息会重新进入陪伴。';};
  setInterval(()=>{if(state.binding&&worldReady&&!paused)presence().catch(()=>{});},30000);
  setInterval(()=>{if(state.binding&&worldReady&&!busy)pullMemory().catch(()=>{});},60000);
  window.addEventListener('pagehide',()=>{if(state.binding)fetch('/api/fish-presence',{method:'POST',headers:headers(),keepalive:true,body:JSON.stringify({...state.binding,active:false,clientId})}).catch(()=>{});});
  status();renderDiary();$('room-auto-thought').checked=state.autoThoughts!==false;loadBinding().catch(e=>{$('room-bot-status').textContent=e.message;});
  const lifeControl = {
    state,action,save,record,flushWorld,economyAction,spontaneousThought,setGameActionHandler(fn){gameActionHandler=fn;},observeActivity(text){if(state.currentActivity?.text!==text){state.currentActivity={text,at:Date.now()};save();}},async refreshEconomy(){if(walletRefreshing||economyTransport.busy||economyTransport.pending)return;walletRefreshing=true;const version=economyVersion;try{if(token()){const d=await api('/api/fish-economy');if(version===economyVersion)state.garden=d.garden;}else{FarmWorld.settleForge(state.garden);Furnaces.settle(state.garden);}status();save();window.dispatchEvent(new Event('fish-economy-changed'));window.fishInventoryHUD?.refresh();}finally{walletRefreshing=false;}},
    async waitEconomy(){const started=performance.now();while(economyTransport.busy||economyTransport.pending){if(performance.now()-started>35000)throw Error('网络仍未恢复，尚未入睡；请稍后再试。');if(!economyTransport.busy&&economyTransport.pending)await economyTransport.recover();else await new Promise(resolve=>setTimeout(resolve,100));}},
    openChat(){lifeControl.ui?.openChat();},
    preference(){const text=(activeBot?.memory||[]).slice(0,12).map(m=>m.text).join(' ');return /种|花|浇水|后院/.test(text)?'plant-l':/书|阅读/.test(text)?'desk':/茶|饼干|吃/.test(text)?'tea':null;},
    bedEvent: record,
    carried(){record('被轻轻拎起来，放到了房间的新位置。');},
    async interact(obj,line){if(!obj._auto){const a=({desk:'read',shelf:'read','plant-l':'carePlant','plant-r':'carePlant'})[obj.id];if(a)await economyAction({tool:'time',action:a});}if(obj.id==='bed'&&lifeControl.bedRoutine){lifeControl.bedRoutine.start();return;}const name=({desk:'read',shelf:'read',tea:'tea','plant-l':'water','plant-r':'water',rug:'sit',bed:'sleep',wardrobe:'shy',window:'surprised'})[obj.id];if(name)action(name,obj.id==='bed'?12:7);bedRest=obj.id==='bed';record(`在${obj.name}旁活动：${line||obj.lines[0]}`);},
    update(dt){if(token()&&economyTransport.pending&&!economyTransport.busy&&performance.now()-recoveryAt>10000){recoveryAt=performance.now();economyTransport.recover().catch(()=>{});}const rest=state.garden.lastPassout;if(rest&&state.seenPassout!==rest.id&&!worldScene()?.busy){state.seenPassout=rest.id;lifeControl.onPassout?.(rest);save();}syncVitals();lifeControl.ui?.update(state);walletCheck+=dt;if(walletCheck>2){walletCheck=0;const g=state.garden;if([...g.forge?.smelts||[],...g.forge?.upgrades||[],...g.farm?.drying||[],...(g.farm?.furnaces||[]).map(f=>f.job).filter(Boolean)].some(job=>job.readyTick!==undefined?job.readyTick<=WorldRules.ticks(g):job.readyAt<=Date.now()))lifeControl.refreshEconomy().catch(()=>{});}elapsed+=dt;if(pose&&(girl.target||girl.walk>0||performance.now()>poseUntil))pose=null;if(pose)girl.idleTime=0;if(elapsed>1){elapsed=0;status();}saveAt+=dt;if(saveAt>30){save();saveAt=0;}},
    drawPose(){
      if(lifeControl.bedRoutine?.draw(ctx))return true;
      if(lifeControl.bedRoutine?.drawPajamas(ctx,pose))return true;
      if(lifeControl.animations?.drawPose(pose))return true;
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


