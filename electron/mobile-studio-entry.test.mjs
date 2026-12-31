import test from 'node:test';
import assert from 'node:assert/strict';
import {createDeviceHub} from '../src/comfy-studio/device-hub.js';
import { openWorkspace } from './edge-workspace-fixture.mjs';

async function phone(t, width=360) {
  const requests=[], policy={authorized:true};
  const hub=createDeviceHub({
    owner:'one',load:()=>({accountAccess:true}),online:async()=>true,redact:value=>value,
    jobs:()=>[],training:()=>false,workflows:()=>[
      {id:'one',ownerId:'one',mode:'preset',name:'第一个',kind:'image',params:{width:512,height:512}},
      {id:'linked',ownerId:'one',mode:'preset',name:'协作室工作流',kind:'image',params:{width:768,height:768,positive:'blue sky'}},
      {id:'other',ownerId:'other',mode:'preset',name:'其他用户',kind:'image',params:{}},
    ]
  });
  const {js,send}=await openWorkspace(t,width,width===360?'light':'dark',780,{
    studioHandler(req,res,pathname) {
      if(pathname==='/studio/state')requests.push([req.url,!!req.headers.authorization]);
      return hub.handle(req,res,{origin:'http://'+req.headers.host,sessionId:'fixture',
        current:()=>policy.authorized && req.headers.authorization ? 'one' : ''});
    }
  });
  await send('Network.setUserAgentOverride',{userAgent:'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/129.0 Mobile Safari/537.36'});
  await js(`
    delete window.AgentChatDesktop;
    window.AgentChatBridge={};
    window.probes=0;window.bootstraps=0;window.answer=200;
    window.waitForStudio=async fn=>{
      for(let i=0;i<80;i++){if(fn())return true;await new Promise(r=>setTimeout(r,30))}return false;
    };
    window.getFrame=()=>document.querySelector('iframe[title="随身创作台"]');
    window.mobileDoc=()=>getFrame()?.contentDocument;
    window.loaded=()=>mobileDoc()?.querySelector('#status')?.textContent.includes('电脑在线');
    window.stage=()=>document.getElementById('ac-studio-host');
    const prior=window.fetch;
    window.fetch=async(input,options={})=>{
      const path=new URL(input.url||input,location.href).pathname;
      if(path==='/studio/available'){
        probes++;
        if(window.delayCheck)await new Promise(resolve=>window.finishCheck=resolve);
        if(answer===0)throw new TypeError('offline');
        return Response.json({ok:answer===200,accountOnly:answer===200},{status:answer});
      }
      if(path.endsWith('/comfy/bootstrap')){bootstraps++;return Response.json({error:'offline'},{status:503});}
      return prior(input,options);
    };
    state.token=crypto.randomUUID();state.myId='one';localStorage.setItem('agent-chat-token',state.token);
  `);
  return {js,requests,policy};
}

test('Android cold entry joins pending login check, loads real mobile editor, then returns to chat',async t=>{
  const {js,requests}=await phone(t);
  const cold=await js(`
    window.delayCheck=true;window.dispatchEvent(new Event('agent-chat-login'));
    void AgentChatComfyStudio.open();void AgentChatComfyStudio.open();
    await waitForStudio(()=>bootstraps||!!window.finishCheck);
    return [bootstraps,probes,AgentChatComfyStudio.isOpen(),!!stage()];
  `);
  assert.deepEqual(cold,[0,1,false,true]);
  const opened=await js(`
    window.delayCheck=false;finishCheck();
    return [await waitForStudio(loaded),document.querySelectorAll('iframe[title="随身创作台"]').length,bootstraps,
      getFrame()?.getAttribute('src'),document.documentElement.scrollWidth-innerWidth];
  `);
  assert.deepEqual(opened,[true,1,0,'/studio/',0]);
  assert.deepEqual(requests,[['/studio/state',true]]);
  assert.equal(await js(`history.back();return await waitForStudio(()=>!stage()&&!getFrame()) && !AgentChatComfyStudio.isOpen() && !document.getElementById('home').classList.contains('hidden');`),true);
});

test('Android room deep link keeps requested workflow and return button restores previous page',async t=>{
  const {js}=await phone(t,412);
  const result=await js(`
    window.dispatchEvent(new Event('agent-chat-login'));
    await waitForStudio(()=>ACStudioAccount.ready());
    await AgentChatComfyStudio.openWorkflow('linked');
    const here=await waitForStudio(loaded);
    const out=[bootstraps,here,mobileDoc()?.querySelector('#workflow')?.value,mobileDoc()?.querySelector('#positive')?.value];
    mobileDoc()?.querySelector('#leave')?.click();
    out.push(await waitForStudio(()=>!stage()&&!getFrame()));
    return out;
  `);
  assert.deepEqual(result,[0,true,'linked','blue sky',true]);
});

test('Android retry checks the account again without opening desktop UI or reviving a stale request',async t=>{
  const {js,requests}=await phone(t);
  const states=await js(`
    const results=[];
    for(const [code,word] of [[403,'同一账号'],[401,'登录'],[404,'入口'],[503,'电脑'],[0,'网络']]){
      window.answer=code;
      if(!stage())void AgentChatComfyStudio.open();
      else stage().querySelector('[data-studio-retry]').click();
      results.push(await waitForStudio(()=>stage()?.innerText.includes(word)&&!stage().querySelector('[data-studio-retry]').hidden));
    }
    window.answer=200;
    stage()?.querySelector('[data-studio-retry]')?.click();
    results.push(await waitForStudio(loaded),bootstraps);
    return results;
  `);
  assert.deepEqual(states,[true,true,true,true,true,true,0]);
  assert.deepEqual(requests,[['/studio/state',true]]);
  const after=await js(`
    state.token=crypto.randomUUID();localStorage.setItem('agent-chat-token',state.token);
    window.delayCheck=true;window.dispatchEvent(new Event('agent-chat-login'));
    await waitForStudio(()=>!getFrame());void AgentChatComfyStudio.open();
    const pending=await waitForStudio(()=>!!window.finishCheck&&!!stage());
    stage()?.querySelector('[data-studio-close]')?.click();
    window.finishCheck?.();await new Promise(r=>setTimeout(r,150));
    return [pending,!!getFrame(),!!stage(),bootstraps];
  `);
  assert.deepEqual(after,[true,false,false,0]);
});

test('Android shortcut handles expired device session, missing workflow and explicit selection',async t=>{
  const {js,policy}=await phone(t);
  policy.authorized=false;
  const expired=await js(`
    window.dispatchEvent(new Event('agent-chat-login'));
    await waitForStudio(()=>!!document.querySelector('#ac-mobile-studio:not([hidden])'));
    document.getElementById('ac-mobile-studio')?.click();
    return await waitForStudio(()=>stage()?.innerText.includes('登录已失效')&&!getFrame());
  `);
  assert.equal(expired,true);
  policy.authorized=true;
  assert.equal(await js(`
    stage().querySelector('[data-studio-retry]').click();
    return await waitForStudio(loaded);
  `),true);
  const result=await js(`
    await AgentChatComfyStudio.openWorkflow('missing');
    await waitForStudio(loaded);
    const doc=mobileDoc(), pick=doc.getElementById('workflow'), run=doc.getElementById('run');
    const info=[pick.value,run.disabled,!!pick.querySelector('[value=other]'),bootstraps];
    pick.value='linked';pick.dispatchEvent(new Event('change'));
    info.push(run.disabled,doc.getElementById('positive').value);
    return info;
  `);
  assert.deepEqual(result,['',true,false,0,false,'blue sky']);
});

test('Android studio recovers from a lost heartbeat and a stalled read without losing drafts or replaying writes',async t=>{
 const {js}=await phone(t);
 const result=await js(`
  await AgentChatComfyStudio.open();await waitForStudio(loaded);
  const w=getFrame().contentWindow,doc=mobileDoc(),orig=w.fetch.bind(w);
  const input=doc.querySelector('#positive');input.value='我的草稿';
  let reads=0,writes=0,late;
  w.fetch=async(u,o)=>{
   if(o.method==='POST')writes++;
   if(u.pathname==='/studio/state'){
    reads++;
    if(reads===1)return new Response('',{status:503});
    if(reads===3)return new Promise(resolve=>late=resolve);
    if(reads===5)return new Response('',{status:403});
   }
   return orig(u,o);
  };
  const before=probes;
  window.answer=403;window.dispatchEvent(new Event('online'));
  doc.querySelector('#refresh').click();
  const reconnecting=await waitForStudio(()=>doc.querySelector('#status').textContent.includes('重连'));
  const recovered=await waitForStudio(loaded);
  doc.querySelector('#refresh').click();await waitForStudio(()=>late);
  w.dispatchEvent(new w.Event('online'));
  await waitForStudio(()=>reads===4);
  late(new Response('',{status:401}));
  await new Promise(r=>setTimeout(r,150));
  const retained=loaded()&&doc===mobileDoc()&&input.value==='我的草稿';
  doc.querySelector('#refresh').click();
  const denied=await waitForStudio(()=>doc.querySelector('#app').hidden);
  return [reconnecting,recovered,retained,denied,reads,writes,probes-before];
 `);
 assert.deepEqual(result,[true,true,true,true,5,0,0]);
});

test('Android original uses parent gallery bridge, then provides a usable export when absent or rejected',async t=>{
 const {js}=await phone(t);
 const result=await js(`
  await AgentChatComfyStudio.open();await waitForStudio(loaded);
  const w=getFrame().contentWindow,doc=mobileDoc(),orig=w.fetch.bind(w);
  let encoded='',count=0;
  const png=doc.createElement('canvas').toDataURL().split(',')[1];
  const bytes=Uint8Array.from(atob(png),c=>c.charCodeAt(0));
  w.AgentChatBridge={};window.AgentChatBridge.saveStudioImage=x=>{encoded=x;return true};
  w.fetch=async(u,o)=>{
   if(!u.pathname.endsWith('/save/photo.png'))return orig(u,o);
   count++;
   return new Response(bytes,{status:206,headers:{'content-type':'image/png','content-range':'bytes 0-'+(bytes.length-1)+'/'+bytes.length}});
  };
  const save=()=>w.download(new w.Event('click'),{kind:'image',size:bytes.length,file:'photo.png'},doc.querySelector('#save'));
  await save();
  const native=encoded===png&&!doc.querySelector('#exportImage');
  delete window.AgentChatBridge.saveStudioImage;
  await save();
  const dialog=doc.querySelector('#exportImage'),link=dialog?.querySelector('a');
  const img=dialog?.querySelector('img');
  await img?.decode();
  const file=link?.download==='photo.png'&&link.href.startsWith('blob:')&&link.href===img.src&&img.naturalWidth===300;
  const fits=dialog?.open&&dialog.scrollWidth<=dialog.clientWidth;
  dialog?.close();await waitForStudio(()=>!doc.querySelector('#exportImage'));
  window.AgentChatBridge.saveStudioImage=()=>false;
  await save();
  return [native,file,fits,!!doc.querySelector('#exportImage')?.open,count];
 `);
 assert.deepEqual(result,[true,true,true,true,1]);
});

test('Android cold entry retries a temporary outage on network return', async t=>{
 const {js}=await phone(t);
 assert.deepEqual(await js(`
  window.answer=503;void AgentChatComfyStudio.open();
  const retry=await waitForStudio(()=>stage()?.innerText.includes('自动重连'));
  window.answer=200;window.dispatchEvent(new Event('online'));
  return [retry,await waitForStudio(loaded),bootstraps];
 `),[true,true,0]);
});

test('temporary gateway denial reconnects without repeating any task',async t=>{
 const {js}=await phone(t);
 const res=await js(`
  window.answer=403;
  await AgentChatComfyStudio.open();
  const blocked=!getFrame()&&stage().innerText.includes('同一账号');
  window.answer=200;
  const resumed=await waitForStudio(loaded);
  if(!resumed)return [blocked,false];
  const frame=getFrame().contentWindow, original=frame.fetch.bind(frame);
  let gets=0,writes=0;
  frame.fetch=async(u,o)=>{
    if(o.method==='POST')writes++;
    if(u.pathname==='/studio/state' && ++gets===1)return new Response('',{status:403});
    return original(u,o);
  };
  mobileDoc().getElementById('refresh').click();
  const hidden=await waitForStudio(()=>mobileDoc().getElementById('app').hidden);
  return [blocked,resumed,hidden,await waitForStudio(loaded),gets,writes];
 `);
 assert.deepEqual(res,[true,true,true,true,2,0]);
});

test('mobile room handover aborts a hung read and ignores a late reply without losing drafts',async t=>{
 const {js}=await phone(t);
 const result=await js(`
  await AgentChatComfyStudio.open();await waitForStudio(loaded);
  const w=getFrame().contentWindow,doc=mobileDoc(),orig=w.fetch.bind(w);
  let late,aborted=false,thread=0,writes=0;
  w.fetch=async(u,o)=>{
    if(u.pathname!=='/studio/polish')return orig(u,o);
    const body=JSON.parse(o.body);
    if(body.action==='rooms')return Response.json({rooms:[{id:'one',name:'测试'}]});
    if(body.action!=='thread'){writes++;return Response.json({})}
    thread++;
    if(thread===1)return new Promise(resolve=>{late=resolve;o.signal?.addEventListener('abort',()=>aborted=true)});
    return Response.json({messages:[{id:'m',type:'user',text:'最新结果'}],rev:'v2'});
  };
  w.switchTab('rooms');await waitForStudio(()=>late);
  const draft=doc.querySelector('#roomText'),timeline=doc.querySelector('#timeline');
  draft.value='还没有发出去';
  w.dispatchEvent(new w.Event('online'));
  const current=await waitForStudio(()=>timeline.textContent.includes('最新结果'));
  late(Response.json({messages:[{id:'old',text:'旧结果'}]}));
  await new Promise(r=>setTimeout(r,120));
  return [current,aborted,thread,writes,draft.value,!timeline.textContent.includes('旧结果')];
 `);
 assert.deepEqual(result,[true,true,2,0,'还没有发出去',true]);
});
test('mobile gallery keeps decoded cards on pagination, identical task refresh keeps controls',async t=>{
 const {js}=await phone(t);
 const result=await js(`
  await AgentChatComfyStudio.open();await waitForStudio(loaded);
  const w=getFrame().contentWindow,doc=mobileDoc(),orig=w.fetch.bind(w);
  const png=await new Promise(resolve=>doc.createElement('canvas').toBlob(resolve));
  let n=13,calls=0;
  w.fetch=async(u,o)=>{
    if(u.pathname.includes('/thumb/')){calls++;return new Response(png)}
    const response=await orig(u,o);
    if(u.pathname!=='/studio/state')return response;
    const model=await response.json();
    model.outputs=Array.from({length:n},(_,i)=>({file:'photo'+i+'.png',kind:'image',size:600,time:1000}));
    model.tasks=[{id:'task',status:'running',percent:50,name:'任务',own:true,time:1000}];
    return Response.json(model);
  };
  await w.refresh();w.switchTab('gallery');
  const first=doc.querySelector('#files figure'),img=first.querySelector('img');
  await waitForStudio(()=>img.naturalWidth>0);
  const src=img.src;
  doc.querySelector('#more').click();
  const retained=first.isConnected && img.src===src && img.naturalWidth>0 && doc.querySelectorAll('#files figure').length===13;
  n=25;await w.refresh();
  const hasMore=!doc.querySelector('#more').hidden;
  w.switchTab('queue');const btn=doc.querySelector('#tasks button');await w.refresh();
  return [retained,hasMore,btn===doc.querySelector('#tasks button'),calls>0,doc.documentElement.scrollWidth<=w.innerWidth];
 `);
 assert.deepEqual(result,[true,true,true,true,true]);
});

test('mobile long thread keeps old rows, scroll offset and latest streamed text',async t=>{
 const {js}=await phone(t);
 const result=await js(`
  await AgentChatComfyStudio.open();await waitForStudio(loaded);
  const w=getFrame().contentWindow,doc=mobileDoc(),timeline=doc.querySelector('#timeline');
  doc.querySelector('#rooms').hidden=false;
  const msgs=Array.from({length:90},(_,i)=>({id:'m'+i,text:'历史消息'+i}));
  w.paintRoom(msgs,false);
  timeline.scrollTop=120;
  const head=timeline.firstElementChild,top=timeline.scrollTop;
  const changes=[];
  const obs=new MutationObserver(rows=>changes.push(...rows));
  obs.observe(timeline,{childList:true,subtree:true});
  for(let i=0;i<10;i++)w.paintRoom([...msgs,{id:'last',text:'片段'+i}],false);
  await Promise.resolve();obs.disconnect();
  const pinned=head===timeline.firstElementChild&&top>0&&timeline.scrollTop===top;
  const old=head.getBoundingClientRect().top;
  w.paintRoom([{id:'before',text:'更早的消息'},msgs[0]],true);
  return [pinned,changes.length<=11,timeline.childElementCount,timeline.lastElementChild.textContent.includes('片段9'),Math.abs(head.getBoundingClientRect().top-old)<2];
 `);
 assert.deepEqual(result,[true,true,92,true,true]);
});

test('phone home always shows both launchers and permits real taps before host discovery',async t=>{
 const {js,send}=await openWorkspace(t,360,'dark',780,{phoneUA:'Android Mobile'});
 await js(`
   document.body.classList.remove('chat-open');
   state.token=crypto.randomUUID();state.myId='one';localStorage.setItem('agent-chat-token',state.token);
   const prior=window.fetch;
   window.fetch=async(u,o)=>new URL(u.url||u,location.href).pathname==='/studio/available'
    ?Response.json({ok:false},{status:503}):prior(u,o);
   window.dispatchEvent(new Event('agent-chat-login'));
   window.until=async fn=>{for(let i=0;i<100;i++){if(fn())return true;await new Promise(r=>setTimeout(r,40))}return false};
   await new Promise(r=>setTimeout(r,150));
 `);
 const tap=async id=>{
  const [x,y,hit]=await js(`const b=document.getElementById('`+id+`'),r=b.getBoundingClientRect();
    const x=r.x+r.width/2,y=r.y+r.height/2;
    return [x,y,r.width>70&&r.height>=36&&r.left>=0&&r.right<=innerWidth&&b.contains(document.elementFromPoint(x,y))]`);
  assert.ok(hit,id);
  for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
 };
 assert.equal(await js("return !!AgentChatCollab.lazy && !!AgentChatComfyStudio.lazy"),true);
 await tap('ac-mobile-studio');
 assert.ok(await js("return until(()=>document.querySelector('#ac-studio-host')?.innerText.includes('电脑暂时没有响应'))"));
 await js("document.querySelector('[data-studio-close]').click(); await until(()=>!document.querySelector('#ac-studio-host')&&!history.state?.studioOpen)");
 await tap('ac-mobile-collab');
 assert.ok(await js("return until(()=>AgentChatCollab.isOpen()&&document.querySelector('#workspace-collab')?.getBoundingClientRect().width>100)"));
 await js("AgentChatCollab.close({immediate:true});");
 assert.ok(await js("return until(()=>document.querySelectorAll('#ac-mobile-workspaces button').length===2&&document.getElementById('ac-mobile-studio').getBoundingClientRect().width>70)"));
});
test('Android same-name replacement reloads thumbnails, empty workflow list preserves draft',async t=>{
 const {js}=await phone(t);
 const result=await js(`
  await AgentChatComfyStudio.open();await waitForStudio(loaded);
  const w=getFrame().contentWindow,d=mobileDoc(),orig=w.fetch.bind(w);
  const preview=await new Promise(resolve=>d.createElement('canvas').toBlob(resolve));
  let version=1,empty=false,calls=0;
  w.fetch=async(u,o)=>{
   if(u.pathname.includes('/thumb/')){
    if(u.search||u.hash)return new Response('',{status:403});
    calls++;return new Response(preview)
   }
   const r=await orig(u,o);if(u.pathname!=='/studio/state')return r;
   const m=await r.json();if(empty)m.workflows=[];
   m.outputs=[{file:'same.png',kind:'image',time:version,size:100}];
   return Response.json(m);
  };
  const wf=d.querySelector('#workflow');
  wf.value='linked';wf.onchange();d.querySelector('#positive').value='未提交的草稿';
  empty=true;await w.refresh();empty=false;await w.refresh();
  const draft=d.querySelector('#positive').value;
  w.switchTab('gallery');await waitForStudio(()=>d.querySelector('#files img')?.naturalWidth);
  const first=d.querySelector('#files img');
  await w.refresh();const stable=first===d.querySelector('#files img');
  version++;await w.refresh();
  const changed=await waitForStudio(()=>!first.isConnected&&d.querySelector('#files img')?.naturalWidth);
  return [wf.value,draft,stable,changed,calls];
 `);
 assert.deepEqual(result,['linked','未提交的草稿',true,true,2]);
});
