import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { openWorkspace } from './edge-workspace-fixture.mjs';

async function start(t,width,theme) {
  const {js}=await openWorkspace(t,width,theme,width===360?780:800);
  await js(`
    await AgentChatCollab.openRoom('r');
    AgentChatCollab.close({immediate:true,fromPopstate:true});
    const original=window.fetch;
    window.repairCalls=[];
    window.streams=[];
    window.gpuItems=[];
    window.getOne=s=>document.querySelector(s);
    window.nap=ms=>new Promise(r=>setTimeout(r,ms));
    window.fakeWf={id:'example',name:'测试工作流',revision:1,mode:'raw',kind:'image',
      params:{width:512,height:512,steps:20},loras:[],graph:{},
      lastValidation:{executable:false,errors:['本机缺少工作流引用的模型文件：test'],missingModels:[
        {file:'qwen-image-Q6_K.gguf',slot:'unets',targetDir:'models/unet',download:{presetId:'qwen-image',slot:'unet',tier:'high_vram',expectedBytes:1048576}},
        {file:'qwen-image-Q6_K.gguf',slot:'unets',targetDir:'models/unet',download:{presetId:'qwen-image',slot:'unet',tier:'high_vram',expectedBytes:1048576}},
        {file:'unknown_'+'x'.repeat(120)+'.safetensors',slot:'loras',targetDir:'models/loras'}
      ]}};
    window.bootSample={ok:true,localExecution:true,config:{comfyModelsDir:'D:/测试 模型',workspaceConfirmed:true,downloadMirror:'hf-mirror'},
      health:{online:true},workflows:[fakeWf,{...fakeWf,id:'other',name:'另一个工作流'}],
      downloads:{tasks:[]},hardware:{gpus:[],vramTier:'mid_vram'},catalog:{items:[],effectiveTier:'mid_vram'},jobs:[],inventory:{source:'disk'}};
    window.fetch=async(input,init={})=>{
      const p=new URL(input.url||input,location.href).pathname;
      if(p.endsWith('/comfy/bootstrap')){
        if(window.delayBoot) return new Promise(done=>{window.releaseBoot=()=>done(Response.json(delayBoot));});
        return Response.json(bootSample);
      }
      if(p.endsWith('/comfy/config')){
        repairCalls.push({method:init.method,part:'config',mirror:JSON.parse(init.body).downloadMirror});
        return Response.json({ok:init.method==='PUT'},{status:init.method==='PUT'?200:404});
      }
      if(p.endsWith('/comfy/downloads')){
        if(init.method==='POST'){
          const item=JSON.parse(init.body);
          repairCalls.push(item);
          bootSample.downloads.tasks=[{...item,id:'one-file',slot:'unet',filename:'test.gguf',status:'downloading'}];
        }
        return Response.json({ok:true,...bootSample.downloads});
      }
      if(p.includes('/downloads/') && p.endsWith('/cancel')){
        if(window.rejectCancel)return Response.json({ok:false,error:'busy'},{status:409});
        const task=bootSample.downloads.tasks[0];
        task.status='cancelled';
        return Response.json({ok:true,task,...bootSample.downloads});
      }
      if(p.includes('/jobs/') && p.endsWith('/events')){
        const entry={id:p.split('/').at(-2),aborted:false};
        streams.push(entry);
        return new Response(new ReadableStream({start(c){
          init.signal?.addEventListener('abort',()=>{entry.aborted=true;c.close();},{once:true});
        }}));
      }
      if(p.endsWith('/compute/overview'))return Response.json({ok:true,overview:{
        profile:'balanced',hardware:{gpus:[]},engines:{},logs:[],profiles:[],ggufModels:gpuItems,
        curatedOllamaModels:[{id:'hf.co/test/repo',name:'test',label:'test',sizeGB:1,cat:'general'}],modelFleet:[]}});
      if(p.endsWith('/compute/models/files'))return new Promise(done=>{window.finishPick=()=>done(Response.json({ok:true,repo:'test/repo',files:[]}));});
      return original(input,init);
    };
  `);
  return js;
}

for (const [w,theme] of [[360,'light'],[1280,'dark']]) {
  test('Edge '+w+' missing files, directory-only setup, source selection, pause and retry',async t=>{
    const js=await start(t,w,theme);
    await js("await AgentChatComfyStudio.openWorkflow('example');await nap(200)");
    assert.equal(await js("return !!getOne('#cs-wb-dl-missing-btn')"),true,'workbench action');
    const modal=await js(`
      getOne('#cs-wb-dl-missing-btn').click();
      const el=getOne('.cs-repair');
      return {files:el.querySelectorAll('.cs-repair-file').length,
        guide:el.innerText.includes('models/loras') && !!el.querySelector('[data-repair-lora]'),
        before:repairCalls.length,overflow:Math.max(0,el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth)};
    `);
    assert.deepEqual(modal,{files:2,guide:true,before:0,overflow:0},'model guide');
    const submitted=await js(`
      getOne('#cs-repair-source').value='huggingface';
      getOne('[data-repair-start]').click();await nap(120);
      return repairCalls;
    `);
    assert.deepEqual(submitted,[{presetId:'qwen-image',tier:'high_vram',slots:['unet'],mirror:'huggingface'}]);
    await js(`
      if(!getOne('#cs-dl-switch-mirror-btn'))getOne('#cs-dl-dock-toggle')?.click();
      getOne('#cs-dl-switch-mirror-btn')?.click();
      await nap(150);
    `);
    assert.equal(await js("return repairCalls.some(i=>i.part==='config' && i.method==='PUT')"),true,'mirror button method');
    assert.equal(await js("return repairCalls.find(i=>i.part==='config')?.mirror"),'hf-mirror','must switch away from the actual task source');
    assert.equal(await js("return repairCalls.at(-1)?.mirror"),'hf-mirror','requeued task uses chosen mirror');
    const result=await js(`
      bootSample.downloads.tasks[0].status='failed';
      await nap(1700);
      const toast=getOne('#cs-toast');
      return {failed:toast.classList.contains('danger'),success:toast.textContent.includes('下载已完成')};
    `);
    assert.deepEqual(result,{failed:true,success:false},'failed download must not report successful completion');
    await js(`
      getOne('[data-dl-resume-preset]').click();await nap(100);
      bootSample.downloads.tasks[0].status='cancelled';
      await nap(1700);
    `);
    assert.equal(await js("return getOne('#cs-toast').textContent.includes('暂停') && !!getOne('[data-dl-resume-preset]')"),true,'paused tasks may resume');
    await js(`
      getOne('[data-dl-resume-preset]').click();await nap(100);
      bootSample.downloads.tasks[0].status='completed';
      fakeWf.lastValidation={executable:true,errors:[],missingModels:[]};
      await nap(1650);
    `);
    assert.equal(await js("return !getOne('#cs-wb-dl-missing-btn') && getOne('#cs-toast').classList.contains('ok')"),true,'clears after successful rescan');
    await js("AgentChatComfyStudio.close()");
    assert.equal(await js('return fixtureErrors.length'),0);
  });
}

test('Edge mobile opens the account studio with a single current script and stylesheet',async t=>{
  const js=await start(t,360,'light');
  const result=await js(`
    let opened=0,desktopRequests=0;
    const previous=window.fetch;
    window.fetch=(...args)=>{if(String(args[0]).includes('/comfy/bootstrap'))desktopRequests++;return previous(...args);};
    window.ACStudioAccount={ready:()=>true,open:()=>{opened++}};
    await AgentChatComfyStudio.open();
    return {opened,desktopRequests,assets:[...document.querySelectorAll('link[href*="/comfy-studio.css"],script[src*="/comfy-studio.min.js"]')].map(e=>e.getAttribute('href')||e.getAttribute('src'))};
  `);
  assert.equal(result.opened,1);
  assert.equal(result.desktopRequests,0);
  assert.equal(result.assets.length,2);
  for(const name of ['comfy-studio.min.js','comfy-studio.css']){
    const hash=createHash('sha256').update(readFileSync('platform-ui/'+name)).digest('hex');
    const tag=result.assets.find(v=>v.startsWith('/'+name+'?v=h'))?.split('?v=h')[1];
    assert.ok(tag && tag.length>=8 && hash.startsWith(tag),name+' stale version');
  }
  assert.equal(await js('return fixtureErrors.length'),0);
});

test('Edge missing directory and remote host give installation instructions without starting downloads',async t=>{
  const js=await start(t,360,'light');
  for (const local of [true,false]) {
    const state=await js(`
      bootSample.localExecution=${local};
      bootSample.config.comfyModelsDir='';
      await AgentChatComfyStudio.openWorkflow('example');await nap(160);
      getOne('#cs-wb-dl-missing-btn')?.click();
      const el=getOne('.cs-repair');
      const result={guide:!!el,config:!!getOne('[data-repair-config]'),submit:!!getOne('[data-repair-start]'),calls:repairCalls.length};
      getOne('#cs-modal-x')?.click();
      AgentChatComfyStudio.close();await nap(100);
      return result;
    `);
    assert.deepEqual(state,{guide:true,config:local,submit:false,calls:0});
  }
  assert.equal(await js('return fixtureErrors.length'),0);
});

test('Edge failed cancellation never duplicates the old download or reports success',async t=>{
  const js=await start(t,1280,'dark');
  const result=await js(`
    window.rejectCancel=true;
    bootSample.downloads.tasks=[{id:'active',status:'downloading',presetId:'qwen-image',slot:'unet',mirror:'hf-mirror',filename:'test.gguf'}];
    await AgentChatComfyStudio.openWorkflow('example');await nap(160);
    if(!getOne('#cs-dl-switch-mirror-btn'))getOne('#cs-dl-dock-toggle')?.click();
    getOne('#cs-dl-switch-mirror-btn').click();await nap(150);
    const info={calls:repairCalls.length,warning:getOne('#cs-toast').innerText.includes('未能切换')};
    AgentChatComfyStudio.close();
    return info;
  `);
  assert.deepEqual(result,{calls:1,warning:true});
  assert.equal(await js('return fixtureErrors.length'),0);
});

test('Edge collaboration panel follows bound job, ignores delayed rooms and detaches streams',async t=>{
  const js=await start(t,1280,'dark');
  const ids=await js(`
    const el=document.createElement('div');
    document.body.append(el);
    window.panel=el;
    window.mountTest=(id,wf)=>AgentChatComfyStudio.mountCollabPanel(el,{
      room:{id,name:id,comfyStudioEnabled:true,comfyWorkflowId:wf,comfyWorkflowIds:[wf]},
      onOpenStudio:id=>{window.openedWf=id;}
    });
    bootSample.jobs=[{id:'elsewhere',workflowId:'other',status:'running'},{id:'mine',workflowId:'example',status:'queued'}];
    mountTest('A','example');await nap(120);
    getOne('#cs-cp-repair')?.click();
    return {subscribed:streams.map(x=>x.id),repair:window.openedWf};
  `);
  assert.deepEqual(ids,{subscribed:['mine'],repair:'example'});
  const switched=await js(`
    mountTest('B','other');await nap(100);
    return streams;
  `);
  assert.deepEqual(switched,[{id:'mine',aborted:true},{id:'elsewhere',aborted:false}]);
  const result=await js(`
    window.delayBoot=structuredClone(bootSample);
    mountTest('C','example');await nap(50);
    AgentChatComfyStudio.unmountCollabPanel();panel.textContent='普通协作室';
    releaseBoot();await nap(100);
    return [panel.textContent,streams.length,streams.every(x=>x.aborted),fixtureErrors.length];
  `);
  assert.deepEqual(result,['普通协作室',2,true,0]);
});

test('Edge compute store stays closed after stale results and reveals models beyond the first 24',async t=>{
  const js=await start(t,1280,'dark');
  await js(`AgentChatComputeHub.open();await nap(300);getOne('[data-ch-tab=engines]').click();await nap(80);`);
  assert.equal(await js('return !!getOne("#ch-open-store")'),true);
  await js("getOne('#ch-open-store').click();await nap(80)");
  assert.equal(await js("return !!getOne('[data-ch-gguf-pick]')"),true,'download picker');
  const closed=await js(`
    getOne('[data-ch-gguf-pick]').click();await nap(80);
    getOne('#ch-gguf-picker-close').click();finishPick();await nap(80);
    return !getOne('#ch-gguf-picker-close');
  `);
  assert.ok(closed);
  const pool=await js(`
    window.gpuItems=Array.from({length:27},(_,i)=>({relPath:'m'+i+'.gguf',sizeMB:20}));
    await AgentChatComputeHub.refresh();await nap(80);
    const box=getOne('.ch-fleet-pool');box.scrollTop=75;
    const top=box.scrollTop;getOne('#ch-more-models').click();
    return {wasScrolled:top>0,kept:top===getOne('.ch-fleet-pool').scrollTop,
      rows:document.querySelectorAll('[data-ch-fl-quick-add]').length,errors:fixtureErrors.length};
  `);
  assert.deepEqual(pool,{wasScrolled:true,kept:true,rows:27,errors:0});
});

for (const [width,theme] of [[1280,'dark'],[360,'light']]) {
  test('Edge '+width+' role card pin, edit draft, persist, retry, clear',async t=>{
    const js=await start(t,width,theme);
    const entry=await js(`
      const original=window.fetch;
      const cards=['小雨','星光'].map((aliases,i)=>({name:'card'+i+'.safetensors',aliases,category:'character',triggerWords:'hero'+i,enabled:true}));
      fakeWf.loras=cards; fakeWf.params.positive='long hair, sunset';
      window.writes=[];
      window.fetch=async(input,init={})=>{
        const p=new URL(input.url||input,location.href).pathname;
        if(p.endsWith('/comfy/loras')) return Response.json({ok:true,items:cards});
        if(p.endsWith('/comfy/loras/meta')){
          const b=JSON.parse(init.body);
          if(window.rejectFixed)return Response.json({ok:false,error:'retry'},{status:500});
          writes.push([init.method,b.loraName,b.fixedPrompt,Object.keys(b).length]);
          const meta=cards.find(c=>c.name===b.loraName);
          meta.fixedPrompt=b.fixedPrompt;
          return Response.json({ok:true,meta});
        }
        return original(input,init);
      };
      await AgentChatComfyStudio.openWorkflow('example');await nap(240);
      getOne('[data-prompt-mode="collab_ai"]')?.click();await nap(100);
      return !!getOne('#cs-ai-char-bar [data-cs-fixed]');
    `);
    assert.equal(entry,true,'assistant entry');
    const result=await js(`
      getOne('[data-pol-char-insert="星光"]').click();
      getOne('#cs-ai-char-bar [data-cs-fixed]').click();await nap(80);
      getOne('#cs-fixed-take').click();
      const field=getOne('#cs-fixed-text'), modal=getOne('.cs-fixed-editor');
      const out=[field.value,getOne('#cs-fixed-card').value,modal.scrollWidth-modal.clientWidth];
      field.value='(long hair:1.2)';field.dispatchEvent(new Event('input'));
      window.rejectFixed=true;getOne('#cs-fixed-save').click();await nap(90);
      out.push(field.isConnected,!getOne('#cs-fixed-save').disabled);
      window.rejectFixed=false;getOne('#cs-fixed-save').click();await nap(90);
      out.push(!field.isConnected,getOne('#cs-ai-prompt').value.includes('星光'));
      return out;
    `);
    assert.deepEqual(result,['long hair, sunset','card1.safetensors',0,true,true,true,true]);
    const saved=await js(`
      getOne('[data-prompt-mode="direct"]').click();await nap(100);
      getOne('#cs-direct-char-bar [data-cs-fixed]').click();await nap(50);
      const el=getOne('#cs-fixed-card');
      el.value='card1.safetensors';el.dispatchEvent(new Event('change'));await nap(60);
      const value=getOne('#cs-fixed-text').value;
      getOne('#cs-fixed-clear').click();getOne('#cs-fixed-save').click();await nap(90);
      return [value,...writes];
    `);
    assert.deepEqual(saved,['(long hair:1.2)',['PATCH','card1.safetensors','(long hair:1.2)',2],['PATCH','card1.safetensors','',2]]);
  });
}

test('Edge compute opens settings from assistant and updates launch state even with an unsaved form',async t=>{
  const js=await start(t,1280,'dark');
  const initial=await js(`
    const original=window.fetch;
    window.llama={online:false,status:'starting',managedRunning:true,openaiUrl:'http://127.0.0.1:8090/v1'};
    window.fetch=async(input,init={})=>{
      const response=await original(input,init);
      if(!new URL(input.url||input,location.href).pathname.endsWith('/compute/overview'))return response;
      const data=await response.json();
      data.overview.engines={llama};
      data.overview.llamaConfig={ctxSize:262144,port:8090};
      data.overview.llamaLogs=['loading',llama.status];
      return Response.json(data);
    };
    await AgentChatComputeHub.openSettings();await nap(300);
    return [getOne('#ch-lc-state')?.textContent,getOne('#ch-lc-stop')?.disabled,getOne('#ch-lc-bot')?.hidden];
  `);
  assert.deepEqual(initial,['加载中…',false,true]);
  const live=await js(`
    const input=getOne('#ch-lc-dir');input.value='My Files';input.focus();
    Object.assign(llama,{online:true,activeModel:'C:/My Files/测试.gguf',status:'ok'});
    await AgentChatComputeHub.refresh();
    const out=[document.activeElement===input,input.value,getOne('#ch-lc-bot').hidden,
      getOne('#ch-lc-bot').dataset.chInjectBot,getOne('#ch-lc-state').textContent];
    Object.assign(llama,{online:false,managedRunning:false,status:'offline',failure:'模型进程已退出'});
    await AgentChatComputeHub.refresh();
    out.push(getOne('#ch-lc-hint').textContent,getOne('#ch-lc-bot').hidden,getOne('#ch-lc-log').textContent);
    getOne('#ch-lc-smaller').click();out.push(getOne('#ch-lc-ctx').value,input.isConnected);
    return out;
  `);
  assert.deepEqual(live,[true,'My Files',false,'http://127.0.0.1:8090/v1','在线 · 测试.gguf','模型进程已退出',true,'loading\noffline','8192',true]);
});

test('Edge desktop bridge recovers from fallback 3320 to standalone 3323 and clears sticky hostProbe',async t=>{
  const {js}=await openWorkspace(t,1280,'dark',800);
  const result=await js(`
    const nap=ms=>new Promise(r=>setTimeout(r,ms));
    const waitUntil=async(fn,timeout=2500)=>{const t0=Date.now();while(!fn()){if(Date.now()-t0>timeout)break;await nap(30);}};
    const fakeWf={id:'wf_recover',name:'Anima Turbo v1.1',revision:1,mode:'preset',kind:'image',
      params:{width:896,height:1536,steps:18},loras:[],graph:{},lastValidation:{executable:true,errors:[],missingModels:[]}};
    let bridgePhase=1;
    let device3322Online=false;
    let device3322Probes=0;
    const bootCalls=[];
    const cancelCalls=[];
    window.AgentChatDesktop={
      collabBridge:async()=>{
        if(bridgePhase===1)return{ok:true,baseUrl:'http://127.0.0.1:3320',token:'tok_3320',standalone:false};
        return{ok:true,baseUrl:'http://127.0.0.1:3323',token:'tok_3323',standalone:true};
      }
    };
    const dlTask={id:'dl_busy',status:'downloading',presetId:'anima',slot:'unet',mirror:'hf-mirror',filename:'m.gguf'};
    const origFetch=window.fetch;
    window.fetch=async(input,init={})=>{
      const url=String(input.url||input);
      const u=new URL(url,location.href);
      if(u.origin==='http://127.0.0.1:3322'){
        if(u.pathname==='/api/collab/comfy/devices'){
          device3322Probes++;
          if(!device3322Online)return Response.json({ok:false},{status:503});
          return Response.json({ok:true,accountOnly:true,enabled:false});
        }
        if(u.pathname==='/api/collab/comfy/downloads/dl_busy/cancel'){
          cancelCalls.push('3322');
          return Response.json({ok:false,error:'busy'},{status:409});
        }
        if(u.pathname==='/api/collab/comfy/bootstrap'){
          bootCalls.push({origin:u.origin,search:u.search});
          return Response.json({ok:true,localExecution:true,config:{workspaceConfirmed:true,comfyDir:'D:/deepseek/comfyui'},
            health:{online:true},workflows:[fakeWf],downloads:{tasks:[dlTask]},hardware:{gpus:[],vramTier:'mid_vram'},catalog:{items:[],effectiveTier:'mid_vram'},jobs:[]});
        }
        return Response.json({ok:true,items:[]});
      }
      if(u.origin==='http://127.0.0.1:3320'||u.origin==='http://127.0.0.1:3323'){
        const auth=init.headers instanceof Headers?init.headers.get('authorization'):(init.headers?.authorization||'');
        if(u.pathname==='/api/collab/rooms')return Response.json({ok:true,rooms:[{id:'r1',name:'Room'}]});
        if(u.pathname==='/api/collab/comfy/bootstrap'){
          const is3323=u.origin==='http://127.0.0.1:3323';
          bootCalls.push({origin:u.origin,auth,search:u.search});
          return Response.json({ok:true,localExecution:true,config:{workspaceConfirmed:true,comfyDir:'D:/deepseek/comfyui'},
            health:{online:true},workflows:is3323?[fakeWf]:[],downloads:{tasks:is3323?[dlTask]:[]},hardware:{gpus:[],vramTier:'mid_vram'},catalog:{items:[],effectiveTier:'mid_vram'},jobs:[]});
        }
        if(u.pathname==='/api/collab/comfy/loras')return Response.json({ok:true,items:[]});
        if(u.pathname==='/api/collab/comfy/polisher/status')return Response.json({ok:true,status:{models:[]}});
        if(u.pathname==='/api/collab/comfy/comics')return Response.json({ok:true,projects:[]});
        if(u.pathname==='/api/collab/comfy/drives')return Response.json({ok:true,drives:[]});
        if(u.pathname==='/api/collab/comfy/downloads/dl_busy/cancel'){
          cancelCalls.push('3323');
          return Response.json({ok:false,error:'should-not-fallthrough'},{status:500});
        }
        return Response.json({ok:true});
      }
      return origFetch(input,init);
    };

    await AgentChatCollabBridge.apiJson('/api/collab/rooms');
    await AgentChatComfyStudio.open();
    await waitUntil(()=>document.getElementById('cs-tab-catalog')?.classList.contains('active'));
    const phase1={
      catalogActive:document.getElementById('cs-tab-catalog')?.classList.contains('active'),
      workbenchActive:document.getElementById('cs-tab-workbench')?.classList.contains('active'),
      gotoWb:Boolean(document.getElementById('cs-cat-goto-wb')),
    };

    bridgePhase=2;
    document.getElementById('cs-refresh-btn')?.click();
    await waitUntil(()=>document.getElementById('cs-tab-workbench')?.classList.contains('active')&&document.querySelector('[data-wf-select="wf_recover"]'));
    const phase2Refresh={
      catalogActive:document.getElementById('cs-tab-catalog')?.classList.contains('active'),
      workbenchActive:document.getElementById('cs-tab-workbench')?.classList.contains('active'),
      hasWfCard:Boolean(document.querySelector('[data-wf-select="wf_recover"]')),
      lastBoot:bootCalls.at(-1),
    };

    AgentChatComfyStudio.close();
    device3322Online=true;
    const probesBefore=device3322Probes;
    await AgentChatComfyStudio.open();
    await waitUntil(()=>document.getElementById('cs-tab-workbench')?.classList.contains('active')&&!document.getElementById('cs-devices-btn')?.hidden);
    const devicesVisible=!document.getElementById('cs-devices-btn')?.hidden;
    const devicesMoved=device3322Probes>probesBefore;
    const phase3RecoveredWorkbench=document.getElementById('cs-tab-workbench')?.classList.contains('active');

    if(!document.querySelector('[data-dl-cancel="dl_busy"]'))document.getElementById('cs-dl-dock-toggle')?.click();
    document.querySelector('[data-dl-cancel="dl_busy"]')?.click();
    await waitUntil(()=>cancelCalls.length>0);
    await nap(60);

    const bAfter=await AgentChatCollabBridge.ensureDesktopCollabBridge();
    AgentChatComfyStudio.close();
    return{
      phase1,phase2Refresh,devicesVisible,devicesMoved,phase3RecoveredWorkbench,
      cancelCalls,bAfterBase:bAfter?.baseUrl,bAfterStandalone:Boolean(bAfter?.standalone),
      fixtureErrors:[...fixtureErrors],
    };
  `);
  assert.deepEqual(result.phase1,{catalogActive:true,workbenchActive:false,gotoWb:false});
  assert.equal(result.phase2Refresh.workbenchActive,true);
  assert.equal(result.phase2Refresh.hasWfCard,true);
  assert.equal(result.phase2Refresh.lastBoot?.origin,'http://127.0.0.1:3323');
  assert.equal(result.phase2Refresh.lastBoot?.auth,'Bearer tok_3323');
  assert.equal(result.devicesVisible,true);
  assert.equal(result.devicesMoved,true);
  assert.equal(result.phase3RecoveredWorkbench,true);
  assert.deepEqual(result.cancelCalls,['3322']);
  assert.equal(result.bAfterBase,'http://127.0.0.1:3323');
  assert.equal(result.bAfterStandalone,true);
  assert.deepEqual(result.fixtureErrors,[]);
});

test('Edge desktop bridge auto-upgrades 3320 to 3323 on studio reopen without manual refresh',async t=>{
  const {js}=await openWorkspace(t,1280,'dark',800);
  const res=await js(`
    const nap=ms=>new Promise(r=>setTimeout(r,ms));
    const waitUntil=async(fn,timeout=2500)=>{const t0=Date.now();while(!fn()){if(Date.now()-t0>timeout)break;await nap(30);}};
    const fakeWf={id:'wf_reopen',name:'Anima Turbo v1.1',revision:1,mode:'preset',kind:'image',
      params:{width:896,height:1536,steps:18},loras:[],graph:{},lastValidation:{executable:true,errors:[],missingModels:[]}};
    let phase=1;
    window.AgentChatDesktop={
      collabBridge:async()=>phase===1
        ? {ok:true,baseUrl:'http://127.0.0.1:3320',token:'tok_3320',standalone:false}
        : {ok:true,baseUrl:'http://127.0.0.1:3323',token:'tok_3323',standalone:true},
    };
    const origFetch=window.fetch;
    window.fetch=async(input,init={})=>{
      const u=new URL(String(input.url||input),location.href);
      if(u.origin==='http://127.0.0.1:3322')return Response.json({ok:false},{status:503});
      if(u.origin==='http://127.0.0.1:3320'||u.origin==='http://127.0.0.1:3323'){
        if(u.pathname==='/api/collab/comfy/bootstrap'){
          return Response.json({ok:true,localExecution:true,config:{workspaceConfirmed:true,comfyDir:'D:/deepseek/comfyui'},
            health:{online:true},workflows:u.origin==='http://127.0.0.1:3323'?[fakeWf]:[],downloads:{tasks:[]},hardware:{gpus:[],vramTier:'mid_vram'},catalog:{items:[],effectiveTier:'mid_vram'},jobs:[]});
        }
        return Response.json({ok:true,items:[],drives:[],projects:[],status:{models:[]}});
      }
      return origFetch(input,init);
    };
    await AgentChatComfyStudio.open();
    await waitUntil(()=>document.getElementById('cs-tab-catalog')?.classList.contains('active'));
    const trapped=document.getElementById('cs-tab-catalog')?.classList.contains('active')&&!document.getElementById('cs-cat-goto-wb');
    AgentChatComfyStudio.close();
    phase=2;
    await AgentChatComfyStudio.open();
    await waitUntil(()=>document.getElementById('cs-tab-workbench')?.classList.contains('active')&&document.querySelector('[data-wf-select="wf_reopen"]'));
    const recovered=document.getElementById('cs-tab-workbench')?.classList.contains('active')&&Boolean(document.querySelector('[data-wf-select="wf_reopen"]'));
    AgentChatComfyStudio.close();
    return{trapped,recovered,errors:[...fixtureErrors]};
  `);
  assert.deepEqual(res,{trapped:true,recovered:true,errors:[]});
});

for (const [width,theme] of [[360,'light'],[1280,'dark']]) {
  test('Edge '+width+' gallery loads images, retries failures, pages past 120 and compares',async t=>{
  const js=await start(t,width,theme);
  const result=await js(`
    const baseFetch=window.fetch;
    const canvas=document.createElement('canvas');
    canvas.width=13;canvas.height=12;
    const png=await new Promise(resolve=>canvas.toBlob(resolve));
    const outputs=Array.from({length:161},(_,i)=>({filename:'wall-'+i+'.png',kind:'image'}));
    bootSample.jobs=[{id:'gallery-test',workflowId:'example',workflowName:'测试',status:'completed',outputs}];
    let blocked=true;
    window.fetch=async(input,init)=>{
      const p=new URL(input.url||input,location.href).pathname;
      if(p.includes('/comfy/outputs/wall-')){
        if(blocked && p.endsWith('/wall-0.png'))return new Response('',{status:404});
        return new Response(png);
      }
      return baseFetch(input,init);
    };
    await AgentChatComfyStudio.openWorkflow('example');
    await nap(220);
    getOne('#cs-gallery-btn').click();
    const wait=async fn=>{for(let i=0;i<80&&!fn();i++)await nap(35);return !!fn()};
    const first=()=>getOne('[data-gal-preview="wall-0.png"]');
    const retry=await wait(()=>first()?.dataset.galRetry);
    if(!retry)return {retry,wall:getOne('#cs-gal-summary')?.innerText,alt:first()?.alt};
    blocked=false;
    first().click();
    const loaded=await wait(()=>first()?.naturalWidth===13);
    for(let i=0;i<3;i++)getOne('#cs-gal-next').click();
    const last=await wait(()=>getOne('[data-gal-preview="wall-144.png"]')?.naturalWidth===13);
    const count=document.querySelectorAll('[data-gal-preview]').length;
    getOne('[data-gal-cmp]').click();
    const compare=await wait(()=>['l','r'].every(id=>getOne('#cs-cmp-img-'+id)?.naturalWidth===13));
    getOne('#cs-cmp-close').click();
    getOne('#cs-gallery-btn').click();
    getOne('#cs-gal-triage').click();
    const scored=await wait(()=>getOne('#cs-gal-summary')?.textContent.includes('已初筛 80'));
    getOne('#cs-gal-close').click();
    return {retry,loaded,last,count,compare,scored};
  `);
  assert.deepEqual(result,{retry:true,loaded:true,last:true,count:17,compare:true,scored:true});
});
}

for (const [width,theme] of [[360,'light'],[1280,'dark']]) {
  test('Edge '+width+' community model picker and application',async t=>{
    const js=await start(t,width,theme);
    const result=await js(`
      const model='社区/4x-UltraSharp.safetensors';
      Object.assign(fakeWf,{mode:'preset',loaderFamily:'sdxl',validation:{ok:true},baseModels:{}});
      bootSample.inventory.upscalers=[model];
      bootSample.enhancers={items:[{id:'upscale-ultrasharp-4x',name:'UltraSharp',category:'upscale',installed:true,workflowIds:['example']}]};
      const originalFetch=window.fetch;
      const patches=[];
      window.fetch=async(url,init={})=>{
        if(String(url).endsWith('/workflows/example')&&init.method==='PATCH'){
          const patch=JSON.parse(init.body);
          patches.push(patch);
          Object.assign(fakeWf.params,patch.params||{});
          return Response.json({ok:true,workflow:fakeWf});
        }
        return originalFetch(url,init);
      };
      await AgentChatComfyStudio.openWorkflow('example');await nap(200);
      getOne('#cs-rtab-expand-pro')?.click();
      getOne('[data-cs-rtab="params"]').click();
      const sel=getOne('#cs-p-upscale');
      sel.value=model;
      sel.dispatchEvent(new Event('change'));
      const size=getOne('#cs-p-upscale-size');
      const available=!size.hidden;
      size.value='full';
      getOne('#cs-save-params-btn').click();await nap(200);
      getOne('#cs-tab-catalog').click();await nap(100);
      getOne('[data-enh-apply]').click();
      getOne('#cs-enh-confirm').click();await nap(150);
      return [available,patches[0]?.params?.imageUpscaler,patches[0]?.params?.imageUpscalerHalf,patches[1]?.communityEnhancerId];
    `);
    assert.deepEqual(result,[true,'社区/4x-UltraSharp.safetensors',false,'upscale-ultrasharp-4x']);
  });
}
