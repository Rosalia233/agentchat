'use strict';
const $=id=>document.getElementById(id),fields=['positive','negative','width','height','steps','cfg','seed'];
let data,tab='compose',limit=12,timer,toastTimer,busy=false,loading=null,failures=0,requestId='',signature='',connected=false,refreshPending=false;
function session(){const t=localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token')||'';return parent!==window&&parent.ACStudioAccount?.matches(t)?t:''}
const initial=session(),urls=new Set();
let ended=false,accessVersion=0;
function finish(reason){
 if(ended)return;
 ended=true;cancelMedia();loading?.abort();stopReads();clearInterval(chatTimer);lazy.disconnect();queue.clear();mediaCache.clear();clearTimeout(timer);clearInterval(watch);
 for(const u of urls)URL.revokeObjectURL(u);
 if(reason==='expired')document.documentElement.dataset.acStudioExpired='1';
 if(parent!==window)parent.postMessage(reason==='expired'?'ac-studio-expired':'ac-studio-close',location.origin);
 document.body.replaceChildren(el('p','请在 AC 中登录机主账号，再打开创作台。'));
}
const watch=setInterval(()=>{if(session()!==initial)finish()},500);
window.addEventListener('storage',()=>{if(session()!==initial)finish()});
window.addEventListener('pagehide',finish);
async function acFetch(path,options={}){
 const url=new URL(path,location.href);
 if(ended||!initial||initial!==session()||url.origin!==location.origin||!url.pathname.startsWith('/studio/')){finish();throw Error('账号已变更')}
 const r=await fetch(url,{...options,credentials:'omit',redirect:'error',cache:'no-store',headers:{...options.headers,Authorization:'Bearer '+initial}});
 if(options.signal?.aborted)throw Error('请求已取消');
 if(session()!==initial)finish();
 else if(r.status===401)finish('expired');
 return r;
}
const mediaCache=new Map(),requests=new Map(),mediaControllers=new Set();
function cancelMedia(){
 for(const ctrl of mediaControllers)ctrl.abort();
 mediaControllers.clear();requests.clear();
}
// Same filename can be overwritten on the PC. Keep preview and download
// deduplication on the same generation without changing the file path.
function mediaPath(prefix,o){
 return prefix+encodeURIComponent(o.file)+'#v='+encodeURIComponent(JSON.stringify([o.time,o.size,o.kind]));
}
let cachedBytes=0;
function remember(key,b){
 if(b.size>24*1048576||ended)return b;
 if(mediaCache.has(key))cachedBytes-=mediaCache.get(key).size;
 mediaCache.set(key,b);cachedBytes+=b.size;
 while(cachedBytes>32*1048576||mediaCache.size>56){
  const first=mediaCache.keys().next().value;
  cachedBytes-=mediaCache.get(first).size;mediaCache.delete(first)
 }
 return b;
}
function shared(key,load){
 if(mediaCache.has(key)){
  const value=mediaCache.get(key);mediaCache.delete(key);mediaCache.set(key,value);return Promise.resolve(value)
 }
 if(!requests.has(key)){
  const version=accessVersion;
  const job=load().then(b=>{
   if(version!==accessVersion||ended)throw Error('访问已结束');
   return remember(key,b);
  }).finally(()=>{if(requests.get(key)===job)requests.delete(key)});
  requests.set(key,job);
 }
 return requests.get(key);
}
async function previewBlob(url,priority){
 const ctrl=new AbortController(),timeout=setTimeout(()=>ctrl.abort(),url.startsWith('./file/')?120000:15000);
 mediaControllers.add(ctrl);
 try{
  const response=await acFetch(url.split('#')[0],{priority,signal:ctrl.signal});
  if(!response.ok)throw Error();
  return await response.blob();
 }finally{clearTimeout(timeout);mediaControllers.delete(ctrl)}
}
async function displayMedia(m,url){
 try{
 const blob=await shared(url,()=>previewBlob(url,url.startsWith('./thumb/')?'low':'high'));
 if(ended||!m.isConnected)return;
 const u=URL.createObjectURL(blob);urls.add(u);m.src=u;
 }catch{m.onerror?.()}
}
function original(o,progress){
 const version=accessVersion;
 return shared(mediaPath('./file/',o),async()=>{
  const parts=[];let offset=0,failures=0,type='';
  const size=Number(o.size);
  if(!size)throw Error('无法获取文件大小');
  while(offset<size&&!ended&&version===accessVersion){
   const ac=new AbortController();mediaControllers.add(ac);
   let timer;
   const reset=()=>{clearTimeout(timer);timer=setTimeout(()=>ac.abort(),30000)};
   try{
    reset();
    const end=Math.min(size-1,offset+8388607);
    const r=await acFetch('./save/'+encodeURIComponent(o.file),{headers:{Range:'bytes='+offset+'-'+end},signal:ac.signal,priority:'high'});
    if([401,403,404].includes(r.status))throw Object.assign(Error('请确认登录及原件状态'),{stop:true});
    if(r.status!==206||r.headers.get('content-range')!=='bytes '+offset+'-'+end+'/'+size)throw Error('文件范围异常');
    type=r.headers.get('content-type');
    const reader=r.body.getReader();
    for(;;){
     const {done,value}=await reader.read();
     if(done)break;
     reset();
     if(ended||offset+value.length>end+1)throw Object.assign(Error('文件大小异常'),{stop:true});
     parts.push(value);offset+=value.length;
     progress(Math.floor(100*offset/size));
    }
    if(offset!==end+1)throw Error('传输中断');
    failures=0;
   }catch(e){
    ac.abort();
    if(e.stop||++failures>3||ended||version!==accessVersion)throw e;
    await new Promise(r=>setTimeout(r,500*failures))
   }finally{clearTimeout(timer);mediaControllers.delete(ac)}
  }
  if(ended||version!==accessVersion||offset!==size)throw Error();
  return new Blob(parts,{type})
 })
}
function albumBridge(){
 for(const b of [window.AgentChatBridge,parent.AgentChatBridge])if(typeof b?.saveStudioImage==='function')return b;
}
function exportImage(blob,name){
 const dialog=el('dialog'),img=el('img'),note=el('p','原图已加载。可长按图片保存，或尝试下载到文件。');
 dialog.id='exportImage';dialog.setAttribute('aria-label','导出原图');
 img.alt=name;img.src=URL.createObjectURL(blob);urls.add(img.src);
 const valid=()=>!ended&&session()===initial&&dialog.open&&!!data;
 const action=(label,fn)=>{
  const b=el('button',label);b.type='button';b.onclick=()=>{if(valid())fn()};dialog.append(b);
 };
 dialog.append(img,note);
 const file=new File([blob],name,{type:blob.type});
 try{
  if(navigator.share&&navigator.canShare?.({files:[file]}))action('分享原图',async()=>{
   try{await navigator.share({files:[file]})}catch(e){if(e.name!=='AbortError')note.textContent='系统分享不可用，请尝试下载到文件。'}
  });
 }catch{}
 if(blob.type==='image/png'&&navigator.clipboard?.write&&window.ClipboardItem)action('复制图片',async()=>{
  try{await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);note.textContent='图片已复制，可粘贴到聊天中再保存。'}
  catch{note.textContent='无法复制，请尝试下载到文件。'}
 });
 const a=el('a','下载到文件');a.href=img.src;a.download=name;
 a.onclick=e=>{if(!valid())e.preventDefault();else note.textContent='请查看系统下载目录。若没有文件，请用手机浏览器登录同一账号，在创作台的成品页下载。'};
 dialog.append(a);
 const browser=[window.AgentChatBridge,parent.AgentChatBridge].find(b=>typeof b?.openUrl==='function');
 if(browser&&location.protocol==='https:')action('浏览器打开 AC',()=>{
  note.textContent='请登录同一账号，打开创作台 → 成品 → 下载原件。';
  browser.openUrl(location.origin+'/app');
 });
 action('关闭',()=>dialog.close());
 dialog.onclose=()=>{release(dialog);dialog.remove()};
 document.body.append(dialog);dialog.showModal();
}
async function download(e,o,link){
 e.preventDefault();if(link.dataset.busy||!data)return;
 const access=accessVersion;
 link.dataset.busy='1';const label=link.textContent;link.textContent='下载中…';
 try{
  const blob=await original(o,n=>link.textContent=n+'%');
  if(ended||session()!==initial||access!==accessVersion)return;
  if(o.kind!=='video'&&/Android/i.test(navigator.userAgent)){
   const bridge=albumBridge();
   if(bridge&&blob.size<=24*1048576){
    const encoded=await new Promise((ok,no)=>{const reader=new FileReader();reader.onload=()=>ok(reader.result.split(',')[1]);reader.onerror=no;reader.readAsDataURL(blob)});
    if(session()!==initial||ended||access!==accessVersion)return;
    try{if(bridge.saveStudioImage(encoded))return}catch{}
   }
   if(window.AgentChatBridge||parent.AgentChatBridge||/; wv\)/i.test(navigator.userAgent)){
    if(link.isConnected&&!$('exportImage'))exportImage(blob,o.file);
    return;
   }
  }
  const a=el('a');a.download=o.file;a.href=URL.createObjectURL(blob);document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),60000);
 }catch(err){if(!ended)link.textContent='重试下载';tell(err.stop?err.message:'下载中断，请重试')}
 finally{link.textContent=label;delete link.dataset.busy}
}
function zoomImage(m){
 const area=$('preview'),pointers=new Map();let scale=1,x=0,y=0,lastTap=0,start=null;
 const distance=()=>{const [a,b]=[...pointers.values()];return Math.hypot(a.x-b.x,a.y-b.y)};
 const center=()=>{
  const [a,b=a]=[...pointers.values()],rect=area.getBoundingClientRect();
  return {x:(a.x+b.x)/2-rect.left-rect.width/2,y:(a.y+b.y)/2-rect.top-rect.height/2}
 };
 function draw(){
  const dx=(scale-1)*area.clientWidth/2,dy=(scale-1)*area.clientHeight/2;
  x=Math.min(dx,Math.max(-dx,x));y=Math.min(dy,Math.max(-dy,y));
  m.style.transform='translate('+x+'px,'+y+'px) scale('+scale+')';
  $('zoom').textContent=Math.round(scale*100)+'%';
 }
 function set(z,c={x:0,y:0}){
  z=Math.max(1,Math.min(8,z));x=c.x-(c.x-x)*z/scale;y=c.y-(c.y-y)*z/scale;scale=z;draw();
 }
 $('zoom').onclick=()=>set(1);$('plus').onclick=()=>set(scale*1.5);$('minus').onclick=()=>set(scale/1.5);
 area.onpointerdown=e=>{
  area.setPointerCapture(e.pointerId);pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  start=pointers.size===1?{x:e.clientX,y:e.clientY,t:Date.now()}:null;
 };
 area.onpointermove=e=>{
  if(!pointers.has(e.pointerId))return;
  const old=center(),gap=pointers.size===2?distance():0;
  pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  const c=center();x+=c.x-old.x;y+=c.y-old.y;
  set(gap?scale*distance()/gap:scale,c);
 };
 area.onpointerup=e=>{
  if(start&&pointers.has(e.pointerId)&&Date.now()-start.t<300&&Math.hypot(e.clientX-start.x,e.clientY-start.y)<9){
   if(Date.now()-lastTap<330){set(scale>1?1:2.5,center());lastTap=0}else lastTap=Date.now();
  }
  pointers.delete(e.pointerId);start=null
 };
 area.onpointercancel=()=>{pointers.clear();start=null};draw();
}
function openMedia(o,img,dl){
 const old=$('save'),fresh=old.cloneNode(false);delete fresh.dataset.busy;old.replaceWith(fresh);
 const video=o.kind==='video',m=el(video?'video':'img'),box=$('preview'),url=mediaPath('./file/',o);
 box.replaceChildren(m);box.classList.toggle('photo',!video);
 $('zoomTools').hidden=video;$('quality').hidden=video;
 $('save').textContent=!video&&albumBridge()?'保存到相册':'下载原件';$('save').href=dl.href;$('save').download=o.file;$('save').onclick=e=>download(e,o,$('save'));
 $('viewer').showModal();
 if(video){m.controls=true;m.playsInline=true;displayMedia(m,url);return}
 m.draggable=false;m.alt='加载预览中';const thumb=mediaCache.get(img.dataset.src);if(thumb){m.src=URL.createObjectURL(thumb);urls.add(m.src)}
 zoomImage(m);
 let full=false;
 const show=(b,label)=>{
  if(!m.isConnected||ended)return;
  if(urls.delete(m.src))URL.revokeObjectURL(m.src);
  m.src=URL.createObjectURL(b);urls.add(m.src);$('quality').textContent=label;
 };
 const q=$('quality');q.disabled=false;q.textContent='加载高清…';
 q.onclick=async()=>{
  full=true;q.disabled=true;q.textContent='加载原图…';
  try{show(await original(o,n=>{if(m.isConnected)q.textContent=n+'%'}),'原图')}
  catch{if(m.isConnected){q.disabled=false;q.textContent='重试原图'}}
 };
 if(mediaCache.has(url)){q.disabled=true;show(mediaCache.get(url),'原图');return}
 const key=mediaPath('./thumb/..hd..',o);
 shared(key,()=>previewBlob(key,'high'))
  .then(b=>{if(!full)show(b,'查看原图')}).catch(()=>{if(!full&&m.isConnected)q.textContent='查看原图'});
}

function release(root){for(const m of root.querySelectorAll('img,video'))if(urls.delete(m.src))URL.revokeObjectURL(m.src)}
const queue=new Set();
let loadingImages=0;
function loadVisible(){
 if(ended||document.hidden||tab!=='gallery'||$('viewer').open)return;
 for(const img of queue){
  if(loadingImages>=3)break;
  queue.delete(img);if(!img.isConnected)continue;
  lazy.unobserve(img);loadingImages++;
  displayMedia(img,img.dataset.src).finally(()=>{loadingImages--;loadVisible()});
 }
}
const lazy=new IntersectionObserver(es=>{for(const e of es)e.isIntersecting?queue.add(e.target):queue.delete(e.target);loadVisible()},{rootMargin:'20px'});

function tell(s){$('message').textContent=s;$('message').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('message').hidden=true,4500)}
function el(tag,label,cls){const e=document.createElement(tag);if(label!=null)e.textContent=label;if(cls)e.className=cls;return e}
async function api(route,input,controller=new AbortController()){
 const readOnly=route==='state'||(route==='polish'&&['thread','rooms','history'].includes(input?.action));
 const t=setTimeout(()=>controller.abort(),readOnly?12000:input?60000:25000);
 try{
  const r=await acFetch('./'+route,{signal:controller.signal,cache:'no-store',redirect:'error',...(input?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)}:{})});
  const j=await r.json().catch(()=>null);
  if(!r.ok||!j)throw Object.assign(Error(j?.error||'暂时连不上电脑，请检查电脑网络和 AC 服务'),{status:r.status});return j;
 }finally{clearTimeout(t)}
}
function stopReads(){
 roomSeq++;clearTimeout(roomTimer);roomController?.abort();roomController=null;roomLoading=false;
 roomQueued=null;reading?.abort();reading=null;readAgain=false;
}
function switchTab(next){
 if(next!==tab)stopReads();
 tab=next;for(const b of document.querySelectorAll('[data-tab]')){b.classList.toggle('on',b.dataset.tab===tab);$(b.dataset.tab).hidden=b.dataset.tab!==tab}
 if(tab==="rooms")syncRoom({list:true});else clearTimeout(roomTimer);
 if(tab==='compose'&&chatBox.open)readRoom();if(data&&tab==='queue')renderQueue();if(data&&tab==='gallery'){gallery();loadVisible()}window.scrollTo(0,0);
}
let pending=false,previous=null,liveWf='';
const drafts=new Map();
function workflow(){return data?.workflows.find(w=>w.id===$('workflow').value)}
function adjustments(){
 return [...$('adapters').children].filter(row=>row.changed).map(row=>({i:row.l.i,name:row.l.name,enabled:row.querySelector('input').checked,strength:Number(row.querySelector('input[type=number]').value)}));
}
$('fps').onchange=()=>{
 if(!$('length').value){
  const n=Number(workflow()?.length);
  if([17,33,49,65,81].includes(n))$('length').value=String(n);
  else{$('fps').value=String(workflow()?.fps||16);tell('请先选择视频帧数，再调整帧率');$('length').focus()}
 }
};
$('length').onchange=()=>{if(!$('length').value)$('fps').value=String(workflow()?.fps||16)};
function extra(){
 return {adjust:adjustments(),...($('video').hidden?{count:Number($('count').value)}:$('length').value?{length:Number($('length').value),fps:Number($('fps').value)}:{})};
}
function markSize(){
 for(const b of document.querySelectorAll('[data-size]')){
  const [x,y]=sizeFor(b);
  b.classList.toggle('selected',Math.abs(x/y-Number($('width').value)/Number($('height').value))<0.015);
 }
}
function dirty(){requestId=''}
function saveDraft(){
 if(!liveWf)return;
 drafts.set(liveWf,{values:Object.fromEntries([...fields,'count','length','fps','direction'].map(k=>[k,$(k).value])),adjust:adjustments(),previous,chatDraft:input.value,
  preview:$('result').hidden?null:[$('used').textContent,$('candidate').value,$('candidateNeg').value]});
}
function tools(w,reset=false){
 const draft=reset?null:drafts.get(w.id);
 liveWf=w.id;input.value=draft?.chatDraft||'';previous=draft?.previous||null;$('undo').disabled=!previous;$('result').hidden=true;
 if(draft?.preview){
  [$('used').textContent,$('candidate').value,$('candidateNeg').value]=draft.preview;$('result').hidden=false
 }
 $('video').hidden=w.kind!=='video';$('batch').hidden=!$('video').hidden;
 $('length').value='';$('fps').value=String(w.fps||16);if(!$('fps').value)$('fps').value='16';
 $('count').value='1';$('direction').value='';
 if(draft)for(const [k,v] of Object.entries(draft.values))$(k).value=v;
 $('lora').hidden=!w.loras?.length;$('searchLora').value='';$('adapters').replaceChildren();
 for(const l of w.loras||[]){
  const item=el('div',null,'adapter'),check=el('input'),weight=el('input'),label=el('span',(l.auto?'点名 · ':'')+l.name.replace(/\.safetensors$/i,''));
  const a=draft?.adjust.find(x=>x.i===l.i&&x.name===l.name);
  item.l=l;item.changed=!!a;check.type='checkbox';check.checked=a?.enabled??l.enabled;
  check.setAttribute('aria-label',l.name);weight.type='number';weight.step='0.01';weight.min='0';weight.max='2';weight.value=a?.strength??l.strength;weight.setAttribute('aria-label','强度 '+l.name);
  item.oninput=()=>{item.changed=true;updateCount()};item.append(check,label,weight);$('adapters').append(item);
 }
 updateCount();dirty()
}
function updateCount(){$('loraTitle').textContent='LoRA · '+$('adapters').querySelectorAll(':checked').length+' / '+$('adapters').children.length}
$('searchLora').oninput=()=>{for(const r of $('adapters').children)r.hidden=!r.l.name.toLowerCase().includes($('searchLora').value.toLowerCase())};
let cloud=false,reading=null,readAgain=false,lastThread='';
const chatBox=el('details'),chatTitle=el('summary','创作室对话'),log=el('div'),input=el('textarea'),sendMsg=el('button','发送'),reload=el('button','同步');
chatBox.id='studioChat';input.placeholder='接着电脑上的对话聊…';input.rows=2;input.maxLength=4000;
sendMsg.type=reload.type='button';sendMsg.className='primary';chatBox.append(chatTitle,log,input,reload,sendMsg);$('models').before(chatBox);
async function readRoom(){
 const wid=liveWf;
 if(document.hidden||tab!=="compose"||!connected||!cloud||!chatBox.open||!wid||ended)return;
 if(reading){readAgain=true;return}
 const current=reading=new AbortController();
 try{
  const {messages}=await api('polish',{action:'history',workflow:wid},current);
  if(reading!==current||wid!==liveWf||!cloud||ended||!chatBox.open)return;
  chatTitle.textContent='创作室对话';const key=JSON.stringify(messages);if(key===lastThread)return;
  const pinned=!lastThread||log.scrollHeight-log.scrollTop-log.clientHeight<48,top=log.scrollTop;
  lastThread=key;log.replaceChildren();
  for(const m of messages){
   const row=el('p',m.text,m.type);row.prepend(el('b',m.type==='user'?'我':'创作助手'));log.append(row)
  }
  if(!messages.length)log.append(el('p','还没有对话'));
  if(messages.length>=30){const more=el('button','查看更早的对话');more.type='button';more.onclick=async()=>{try{
   const {rooms}=await syncApi('rooms');
   const r=rooms.find(r=>r.creative&&r.name===workflow()?.room?.name);
   if(!r)return tell('请到协作室选择电脑上的房间');
   selectRoom(r.id);switchTab('rooms')
  }catch{tell('连接失败，请稍后重试')}};log.prepend(more)}
  log.scrollTop=pinned?log.scrollHeight:top;
 }catch{if(!ended&&current===reading)chatTitle.textContent='创作室对话 · 同步失败，点同步重试'}
 finally{if(current===reading){reading=null;if(readAgain){readAgain=false;readRoom()}}}
}
chatBox.ontoggle=()=>{if(chatBox.open)readRoom();else{reading?.abort();reading=null;readAgain=false}};reload.onclick=()=>{chatTitle.textContent='创作室对话';readRoom()};
sendMsg.onclick=()=>{if(input.value.trim())polish(false,null,true)};
const chatTimer=setInterval(()=>{if(!document.hidden&&chatBox.open&&cloud&&!pending)readRoom()},8000);

$('cloud').onclick=()=>{if(!pending){cloud=true;modelOptions();if(chatBox.open)readRoom()}};
$('local').onclick=()=>{if(!pending){cloud=false;modelOptions()}};
function modelOptions(){
 const room=workflow()?.room;
 if(!room)cloud=false;
 $('cloud').disabled=!room||pending;$('local').disabled=pending;
 $('cloud').setAttribute('aria-pressed',String(cloud));$('local').setAttribute('aria-pressed',String(!cloud));
 chatBox.hidden=!cloud;input.disabled=pending;
 sendMsg.disabled=!connected||pending||!!data.polishing||!!data.training;
 reload.disabled=!connected;
 if(!connected)$('run').disabled=true;
 if(chatBox.dataset.wid!==liveWf){reading?.abort();reading=null;readAgain=false;lastThread='';chatBox.dataset.wid=liveWf;log.replaceChildren();if(chatBox.open)readRoom()}
 $('model').parentElement.hidden=cloud;
 $('cloud').textContent=room?'协作室 · '+room.model:'未绑定协作室';
 $('positive').placeholder=cloud?'描述你想要的画面，交给协作室润色…':'写下画面、光线和风格…';

 const m=data.polisher||{},sig=JSON.stringify(m);
 if($('model').dataset.sig!==sig){
  $('model').dataset.sig=sig;
  $('model').replaceChildren(new Option('跟随电脑 · '+(m.model||'默认'),''),...(m.models||[]).map(n=>new Option(n,n)));
 }
 $('modelTitle').textContent=cloud?room.name+' · 继续润色':'润色设置 · '+(m.device||'电脑').toUpperCase()+' · '+($('model').value||m.model||'默认').replace(/\.gguf$/i,'');
 $('polish').disabled=$('refine').disabled=!connected||pending||(!cloud&&!m.ready)||!!data.training||!!data.polishing;
 if(!pending)$('polish').textContent=!cloud&&!m.ready?'电脑未配置润色模型':data.polishing?'电脑润色中…':cloud?'✦ 协作室润色':'✦ 本机润色';
 $('run').disabled ||= pending||!!data.polishing;
}
$('model').onchange=modelOptions;
$('reset').onclick=()=>{if(confirm('恢复当前工作流的电脑预设？')){drafts.delete(liveWf);loadPreset()}};
$('random').onclick=()=>{$('seed').value='-1';dirty()};
function sizeFor(b){
 let [w,h]=b.dataset.size.split(',').map(Number);
 if(workflow()?.kind==='video'&&w*h>921600){w=w===h?768:w>h?960:640;h=b.textContent==='方图'?768:w===960?640:960}
 return [w,h]
}
for(const b of document.querySelectorAll('[data-size]'))b.onclick=()=>{
 const [w,h]=sizeFor(b);
 $('width').value=w;$('height').value=h;dirty();markSize()
};
function setText(pos,neg){$('positive').value=pos;$('negative').value=neg;dirty()}
$('accept').onclick=()=>{
 if(!$('candidate').value.trim())return tell('润色结果不能为空');
 previous=[$('positive').value,$('negative').value];$('undo').disabled=false;
 setText($('candidate').value,$('candidateNeg').value);$('direction').value='';$('result').hidden=true;tell('已采用，可撤回');
};
$('discard').onclick=()=>{$('result').hidden=true};
$('undo').onclick=()=>{if(previous)setText(...previous);previous=null;$('undo').disabled=true};
function followTheme(){
 const root=parent.document.documentElement, panel=parent.document.getElementById('ac-phone-studio');
 const sync=()=>{
  const style=parent.getComputedStyle(root),target=document.documentElement;
  target.dataset.theme=root.dataset.theme||'dark';
  for(const key of ['accent','airy-app-bg','airy-surface-solid','airy-surface-subtle','airy-ink','airy-ink-secondary','airy-hairline','airy-hairline-strong','airy-bubble-out-ink']){
   const value=style.getPropertyValue('--'+key).trim();
   if(value&&CSS.supports('color',value))target.style.setProperty('--'+key,value);
   else target.style.removeProperty('--'+key);
  }
  if(panel){
   const skin=getComputedStyle(target);
   panel.style.background=skin.backgroundColor;panel.style.color=skin.color;
   panel.style.fontFamily=style.fontFamily;
   const bar=panel.querySelector('header');
   if(bar){
    bar.style.borderBottom='1px solid '+getComputedStyle($('positive').closest('.composer')).borderColor;
    bar.style.background=getComputedStyle($('editor')).backgroundColor;
    
    bar.querySelector('button').style.background=getComputedStyle($('refresh')).backgroundColor;
   }
  }
 };
 sync();
 const observer=new MutationObserver(sync);
 observer.observe(root,{attributes:true,attributeFilter:['data-theme','class','style','data-accent']});
 window.addEventListener('pagehide',()=>observer.disconnect(),{once:true});
}
if(parent!==window)followTheme();
if(!parent.document.getElementById('ac-phone-studio'))$('leave').style.display='inline-block';
const resumeButton=el('button','取回上次润色');
resumeButton.id='resume';resumeButton.type='button';
$('models').append(resumeButton);
resumeButton.onclick=async()=>{
 if(pending)return;
 resumeButton.disabled=true;
 try{
  const job=await api('polish');
  if(job.status==='idle')return tell('当前登录还没有润色记录');
  if(job.status==='failed')return tell(job.error||'上次润色未完成');
  if(job.workflow!==liveWf){
   const w=data.workflows.find(v=>v.id===job.workflow);
   if(!w)return tell('上次使用的工作流已不可用');
   if(!confirm('切回上次润色的工作流？当前草稿会保留。'))return;
   saveDraft();$('workflow').value=w.id;loadPreset();
  }
  await polish(false,job);
 }catch(e){tell(e.message)}finally{resumeButton.disabled=false}
};
async function polish(follow,resume=null,chat=false){
 if(!connected)return tell('连接中断，请先重新连接电脑');if(pending||!workflow())return;
 const positive=$('positive').value.trim(),prompt=chat?input.value.trim():follow?$('direction').value.trim():positive;
 if(!resume&&!prompt)return tell(follow?'请先填写修改要求':'请先填写画面描述');
 const wid=liveWf;
 pending=true;modelOptions();$('workflow').disabled=true;$('reset').disabled=true;$('run').disabled=true;$('polish').disabled=$('refine').disabled=true;
 const since=Date.now(), tick=()=>{if(chat){sendMsg.textContent='回复中 '+Math.floor((Date.now()-since)/1000)+' 秒';return}$('polish').textContent='润色中 · '+Math.floor((Date.now()-since)/1000)+' 秒'};
 tick();const clock=setInterval(tick,1000);
 let retries=0;resumeButton.disabled=true;
 try{
  const start=resume||await api('polish',{workflow:wid,cloud,chat,model:cloud?'':$('model').value,positive,negative:$('negative').value,prompt,continue:follow,adjust:adjustments()});
  let res=start;
  const until=Date.now()+190000;
  while(res.status==='running'&&!ended){
   await new Promise(r=>setTimeout(r,1800));
   if(Date.now()>until)throw Error('请稍后从润色设置取回结果');
   try{res=await api('polish');retries=0}
   catch(e){
    if(ended||e.status===401||e.status===403)throw e;
    if(++retries>2)throw Error('连接中断，请在润色设置中取回结果');
    continue;
   }
   if(res.id!==start.id)throw Error('润色任务已变化，请重试');
  }
  if(ended||wid!==liveWf)return;
  if(res.status!=='done')throw Error(res.error||'请检查电脑上的润色服务');
  if(res.chat){if(chat)input.value='';if(workflow()?.room)cloud=true;chatBox.open=true;await readRoom();return}
  if(cloud&&chatBox.open)readRoom();
  $('used').textContent='润色预览 · '+String(res.model||'电脑').replace(/\.gguf$/i,'');
  $('candidate').value=res.positive;$('candidateNeg').value=res.negative||'';$('result').hidden=false;
  $('result').scrollIntoView({block:'center',behavior:'smooth'});
 }catch(e){tell(e.message||'润色连接失败')}
 finally{sendMsg.textContent="发送";clearInterval(clock);resumeButton.disabled=false;pending=false;$('workflow').disabled=false;$('reset').disabled=false;if(data){data.polishing=false;render()}}
}
$('polish').onclick=()=>polish(false);$('refine').onclick=()=>polish(true);

function loadPreset(){
 const w=data.workflows.find(v=>v.id===$('workflow').value);
 requestId='';if(!w)return;
 for(const f of fields)$(f).value=w[f]??(f==='seed'?-1:'');
 tools(w);markSize();modelOptions();
 $('hint').textContent=(w.kind==='video'?'生成一段视频，沿用电脑已设置的参考图。':'')+'仅用于本次任务，不改电脑预设。';
}
const stamp=t=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const names={queued:'排队中',running:'生成中',starting:'启动中',pending:'等待中',completed:'已完成',failed:'失败，请在电脑检查',cancelled:'已停止'};
let requestedWorkflow=window.frameElement?.dataset.workflowId||'';
function render(){
 const workflows=data.workflows,ids=JSON.stringify(workflows.map(x=>[x.id,x.name,x.kind]));
 if($('workflow').dataset.ids!==ids){
  const requested=requestedWorkflow;
  requestedWorkflow='';
  const prev=$('workflow').value;
  if(liveWf&&!workflows.some(w=>w.id===liveWf))saveDraft();
  $('workflow').replaceChildren(...workflows.map(w=>new Option((w.kind==='video'?'视频 · ':'生图 · ')+w.name,w.id)));
  $('workflow').dataset.ids=ids;
  if(requested&&workflows.some(w=>w.id===requested)){
   $('workflow').value=requested;loadPreset();
  }else if(requested&&workflows.length){
   const blank=new Option('请选择工作流','');blank.disabled=true;$('workflow').add(blank,0);$('workflow').value='';
   $('hint').textContent='当前电脑找不到这个工作流，请重新选择。';
  }else if(workflows.some(w=>w.id===prev))$('workflow').value=prev;
  else{$('workflow').value=(workflows.find(w=>w.id===liveWf)||workflows.find(w=>w.kind==='image')||workflows[0])?.id||'';loadPreset()}
 }
 if(!workflows.length)$('hint').textContent='请先在电脑创作台添加生图或视频预设。';
 if(tab==='rooms'&&!rid&&!roomLoading)syncRoom({list:true});
 $('run').disabled=!connected||busy||pending||!workflow()||!!data.training||!!data.polishing;
 modelOptions();
 $('status').className='ok';
 const jobs=data.tasks.filter(j=>['running','queued','starting','pending'].includes(j.status));
 $('status').textContent='电脑在线 · '+(data.training?'正在训练或打标':data.checking?'正在检查生成服务':data.online?'就绪':'提交时启动生成服务')+(jobs.length?' · '+jobs.length+' 项处理中':'');
 $('device').textContent='已连接同账号电脑';
 if(tab==='queue')renderQueue();
 if(tab==='gallery')gallery();
}
let queueKey='';
function renderQueue(){
 const key=JSON.stringify([data.training,data.tasks]);
 if(key===queueKey)return;
 queueKey=key;
 const jobs=data.tasks.filter(j=>['running','queued','starting','pending'].includes(j.status));
 $('train').replaceChildren();if(data.training)$('train').append(el('article',data.training));
 $('tasks').replaceChildren();
 if(!data.tasks.length)$('tasks').append(el('p','还没有任务。'));
 for(const j of [...jobs,...data.tasks.filter(x=>!jobs.includes(x))]){
  const a=el('article'),line=el('div',null,'line');line.append(el('b',j.name),el('span',names[j.status]||j.status));a.append(line);
  if(jobs.includes(j)){
   const p=el('progress');p.max=100;if(j.percent>0)p.value=j.percent;a.append(p);
   if(j.own){const b=el('button','停止任务');b.onclick=async()=>{if(!confirm('停止这项任务？'))return;b.disabled=true;try{await api('cancel',{id:j.id});refresh()}catch(e){tell(e.message);b.disabled=false}};a.append(b)}
  }
  a.append(el('time',(j.own?'本设备 · ':'')+stamp(j.time)+(jobs.includes(j)?' · '+Math.round(j.percent)+'%':'')));$('tasks').append(a);
 }
}
function gallery(){
 const list=data.outputs.slice(0,limit),workflows=new Set(data.workflows.map(w=>w.id));
 const keys=list.map(o=>JSON.stringify([o.file,o.time,o.size,o.kind,o.seed,o.workflow,workflows.has(o.workflow)]));
 const sig=JSON.stringify(keys),root=$('files');
 $('more').hidden=limit>=data.outputs.length;
 if(signature===sig)return;
 signature=sig;
 const existing=new Map([...root.children].map(n=>[n._mediaKey,n]));
 const retained=new Set(keys);
 for(const node of root.querySelectorAll(':scope > *')){
  if(retained.has(node._mediaKey))continue;
  const img=node.querySelector('img');
  if(img){lazy.unobserve(img);queue.delete(img)}
  release(node);node.remove()
 }
 if(!list.length)root.append(el('p','还没有成品。'));
 for(const [index,o] of list.entries()){
  const key=keys[index],old=existing.get(key);
  if(old){
   if(root.children[index]!==old)root.insertBefore(old,root.children[index]||null);
   continue
  }
  const card=el('figure'),btn=el('button'),url='./file/'+encodeURIComponent(o.file),dl=el('a','下载 · '+(o.size?(o.size/1048576).toFixed(1)+' MB':'原件'));
  dl.href='./save/'+encodeURIComponent(o.file);dl.download=o.file;dl.onclick=e=>download(e,o,dl);
  const img=el('img');img.alt=o.kind==='video'?'播放视频':'查看成品';img.loading='lazy';img.decoding='async';img.onerror=()=>{
   img.onerror=null;
   if(urls.delete(img.src))URL.revokeObjectURL(img.src);
   const cached=mediaCache.get(img.dataset.src);
   if(cached){cachedBytes-=cached.size;mediaCache.delete(img.dataset.src)}
   card._mediaKey=null;signature='';
   btn.textContent=o.kind==='video'?'▶ 播放视频':'查看原图'
  };img.dataset.src=mediaPath('./thumb/',o);lazy.observe(img);btn.append(img);if(o.kind==='video')dl.textContent='视频 · '+dl.textContent;
  else if(albumBridge())dl.textContent=dl.textContent.replace('下载','保存到相册');
  btn.onclick=()=>openMedia(o,img,dl);
  card.append(btn,el('time',stamp(o.time)),dl);
  if(Number.isInteger(o.seed)&&o.seed>=0&&o.seed<=4294967295&&data.workflows.some(w=>w.id===o.workflow)){
   const reuse=el('button','复用种子','reuse');reuse.type='button';
   reuse.onclick=()=>{if(pending)return tell('请等待润色完成');saveDraft();$('workflow').value=o.workflow;loadPreset();$('seed').value=o.seed;dirty();switchTab('compose');tell('已选原工作流和种子，提示词沿用当前草稿')};
   card.append(reuse);
  }
  card._mediaKey=key;root.insertBefore(card,root.children[index]||null);
 }
}
async function refresh(){
 if(ended)return;
 if(loading){refreshPending=true;return}
 clearTimeout(timer);
 const current=loading=new AbortController();
 let retry=true;
 try{
  const result=await api('state',undefined,current);
  if(ended||current!==loading)return;
  if(![result.workflows,result.outputs,result.tasks].every(Array.isArray))throw Error('创作台数据未就绪');
  const restored=!connected&&!!data;
  data=result;connected=true;$('app').hidden=false;$('refresh').textContent='刷新';render();failures=0;
  if(tab==='rooms'&&rid&&!roomController&&(restored||!roomPick.options.length))syncRoom({list:true});
  if(chatBox.open&&!reading&&(restored||!lastThread))readRoom();
 }catch(e){
  if(ended||current!==loading)return;
  connected=false;$('status').className='';$('run').disabled=true;$('refresh').textContent='重新连接';
  if([401,403].includes(e.status)){
   // Clear private state immediately on denial. Re-check only an unchanged login's state.
   retry=e.status===403 && session()===initial && failures<10;
   failures++;accessVersion++;stopReads();cancelMedia();queue.clear();lazy.disconnect();queueKey='';$('tasks').replaceChildren();
   revision='';roomItems=[];timeline.replaceChildren();roomPick.replaceChildren();roomPick._listKey='';
   log.replaceChildren();lastThread='';
   $('status').textContent='请确认手机和电脑登录同一账号，且电脑已开启同账号访问。';
   if(retry)$('status').textContent+=' 正在重新检查连接…';
   release($('files'));mediaCache.clear();cachedBytes=0;$('app').hidden=true;$('viewer').close();
   document.getElementById('exportImage')?.close();data=null;$('files').replaceChildren();signature='';return
  }
  failures++;
  $('status').textContent=e.status===404?'暂时找不到创作台，正在重试，请检查电脑版本。':
   failures<3?'连接波动，正在自动重连…':'正在重连 · 请确认电脑已联网、未休眠且 AC 正在运行';
 }finally{
  if(current===loading){
   loading=null;
   const delay=failures?[1000,2000,4000,8000,12000][Math.min(4,failures-1)]:
    data?.tasks.some(j=>['running','queued','starting','pending'].includes(j.status))||data?.training||data?.polishing||data?.checking?3000:10000;
   if(retry&&!ended&&!document.hidden)timer=setTimeout(refresh,refreshPending?50:delay);
   refreshPending=false;
  }
 }
}
// Supersede a stalled read after a network change. Never replay a submission.
function reconnect(){
 if(ended)return;
 stopReads();
 loading?.abort();loading=null;refreshPending=false;clearTimeout(timer);
 if(!document.hidden){
  refresh();
  if(tab==='rooms'&&connected)syncRoom({list:true});
  else if(tab==='compose'&&chatBox.open)readRoom();
  loadVisible();
 }
}
$('editor').oninput=e=>{
 if(!e.target.closest('#studioChat,#result,#models')&&e.target.id!=='searchLora')requestId='';
 markSize()
};
$('editor').addEventListener('invalid',e=>{
 const d=e.target.closest('details');if(d)d.open=true;
 if(e.target.closest('.adapter')){$('searchLora').value='';$('searchLora').oninput()}
},true);
$('editor').onsubmit=async e=>{
 e.preventDefault();if(busy||pending||!connected||!workflow()||data?.polishing||data?.training)return;
 const values=Object.fromEntries(fields.map(f=>[f,['positive','negative'].includes(f)?$(f).value:Number($(f).value)]));
 requestId||=crypto.randomUUID();busy=true;$('run').disabled=true;$('run').textContent='正在提交…';
 try{await api('run',{id:requestId,workflow:$('workflow').value,...values,...extra()});requestId='';tell('已提交给电脑');switchTab('queue');await refresh()}
 catch(e){tell(e.status?e.message:'尚未确认提交结果，原参数重试不会重复创建任务')}
 finally{busy=false;$('run').disabled=!connected||pending||!!data?.polishing||!!data?.training||!workflow();$('run').textContent='提交给电脑'}
};
$('workflow').onchange=()=>{saveDraft();loadPreset();$('run').disabled=!connected||!workflow()||busy||pending||!!data.training||!!data.polishing};$('swap').onclick=()=>{[$('width').value,$('height').value]=[$('height').value,$('width').value];requestId='';markSize()};
$('more').onclick=()=>{limit+=12;gallery()};$('close').onclick=()=>$('viewer').close();$('viewer').onclose=()=>{loadVisible();for(const k of ['onpointerup','onpointerdown','onpointermove','onpointercancel'])$('preview')[k]=null;release($('preview'));$('preview').replaceChildren()};
$('refresh').onclick=reconnect;$('leave').onclick=()=>{if(parent===window)location.replace('/');else finish()};
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=()=>switchTab(b.dataset.tab);
document.addEventListener('visibilitychange',reconnect);
window.addEventListener('online',reconnect);

const roomPick=$('roomPick'),timeline=$('timeline'),roomText=$('roomText'),roomDrafts=new Map();
let rid='',flow=false,revision='',roomSeq=0,roomTimer=0,roomLoading=false,roomSent=false,roomItems=[],roomCount=0;
let roomController=null,roomQueued=null;
const syncApi=(action,params={},controller)=>api('polish',{action,...params},controller);
function selectRoom(id,workflow=false){
 stopReads();
 if(rid)roomDrafts.set(rid,roomText.value);
 rid=id;roomPick.value=id;roomText.value=roomDrafts.get(id)||'';flow=workflow;
 revision='';roomItems=[];timeline.replaceChildren();$('older').hidden=true;
 $('roomComposer').hidden=flow;$('talkMode').classList.toggle('selected',!flow);$('flowMode').classList.toggle('selected',flow);
}
function paintRoom(messages,older){
 const pinned=timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight<75,oldH=timeline.scrollHeight,oldTop=timeline.scrollTop;
 const entries=older?[...messages,...roomItems]:messages;
 const ids=new Set();
 const previous=new Map([...timeline.children].map(n=>[n._mid,n]));
 roomItems=entries.filter(m=>{if(!m.id)return true;if(ids.has(m.id))return false;ids.add(m.id);return true});
 let cursor=timeline.firstElementChild;
 for(const m of roomItems){
  const key=m.id||null;
  const entry=(key&&previous.get(key))||el('article');
  const signature=JSON.stringify([m.type,m.name,m.at,m.text,m.status]);
  if(entry._signature!==signature){
   entry._mid=key;entry._signature=signature;
   entry.className=m.type==='user'?'mine':'';
   const meta=el('div',null,'line');meta.append(el('b',m.name||(m.type==='user'?'我':'助手')),el('time',m.at?stamp(m.at):''));
   entry.replaceChildren(meta,el('p',m.text||(m.status==='streaming'?'正在回复…':'请在电脑查看附件或操作卡片')));
  }
  if(cursor!==entry)timeline.insertBefore(entry,cursor);
  cursor=entry.nextElementSibling;
 }
 while(cursor){const next=cursor.nextElementSibling;cursor.remove();cursor=next}
 if(!roomItems.length)timeline.append(el('p',flow?'暂无工作流消息':'暂无对话'));
 timeline.scrollTop=older?oldTop+timeline.scrollHeight-oldH:pinned?timeline.scrollHeight:oldTop;
}
async function syncRoom({list=false,older=false}={}){
 clearTimeout(roomTimer);
 if(ended||tab!=='rooms'||document.hidden)return;
 const seq=roomSeq;
 if(roomLoading===seq){roomQueued={list:list||!!roomQueued?.list,older:older||!!roomQueued?.older};return}
 roomLoading=seq;
 const ctrl=roomController=new AbortController();
 let quick=false;
 try{
  if(!rid||list||++roomCount>=10){
   roomCount=0;
   const res=await syncApi('rooms',{},ctrl);
   if(seq!==roomSeq||ended||tab!=='rooms')return;
   const items=res.rooms||[];
   const roomKey=JSON.stringify(items.map(r=>[r.id,r.name]));
   if(roomPick._listKey!==roomKey){
    roomPick._listKey=roomKey;
    roomPick.replaceChildren(...items.map(r=>new Option(r.name,r.id)));
   }
   if(!items.some(r=>r.id===rid)){
    selectRoom(items[0]?.id||'');
    if(!rid){$('roomStatus').textContent='电脑上没有可同步的协作室';return}
    return syncRoom();
   }
   roomPick.value=rid
  }
  const before=older?roomItems[0]?.id:'';
  const res=await syncApi('thread',{room:rid,flow,before,rev:older?'':revision},ctrl);
  if(seq!==roomSeq||ended||tab!=='rooms')return;
  quick=!!res.running;
  if(res.messages){
   const msgs=res.messages;
   if(older){paintRoom(msgs,true);$('older').hidden=!res.more}
   else{
    const pos=msgs.length?roomItems.findIndex(m=>m.id===msgs[0].id):-1;
    paintRoom(pos>0?[...roomItems.slice(0,pos),...msgs]:msgs,false);
    if(pos<=0)$('older').hidden=!res.more;
    revision=res.rev;
   }
  }
  $('roomStatus').textContent=quick?'助手正在回复…':'已同步 · '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
 }catch(e){if(seq===roomSeq&&!ended)$('roomStatus').textContent='暂时无法同步，正在重连'}
 finally{
  if(roomController===ctrl){
   roomLoading=false;roomController=null;
   const queued=roomQueued;roomQueued=null;
   if(seq===roomSeq&&tab==='rooms'&&!ended&&!document.hidden){
    clearTimeout(roomTimer);roomTimer=setTimeout(()=>syncRoom(queued||{}),queued?0:quick?1800:5000)
   }
  }
 }
}
roomPick.onchange=()=>{selectRoom(roomPick.value);syncRoom()};
$('roomSync').onclick=()=>syncRoom({list:true});
$('older').onclick=()=>syncRoom({older:true});
for(const id of ['talkMode','flowMode'])$(id).onclick=()=>{selectRoom(rid,id==='flowMode');syncRoom()};
$('roomSend').onclick=async()=>{
 const text=roomText.value.trim();
 if(!text||!rid||flow||roomSent)return;
 roomSent=true;roomText.disabled=roomPick.disabled=$('roomSend').disabled=true;
 $('roomSend').textContent='发送中';
 try{
  const result=await syncApi('say',{room:rid,text});
  if(!result.sent)throw Error();
  roomText.value='';roomDrafts.delete(rid);timeline.scrollTop=timeline.scrollHeight;syncRoom();
 }catch(e){tell(e.status?e.message:'发送状态未确认，请同步后查看，避免重复发送')}
 finally{roomSent=false;roomText.disabled=roomPick.disabled=$('roomSend').disabled=false;$('roomSend').textContent='发送'}
};

if(location.hash==='#rooms')switchTab('rooms');

refresh();