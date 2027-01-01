import {createMcpHub} from '../local-mcp/mcp-hub.js';
import {createLocalModelDiscovery, isLocalModelEndpoint} from './local-model-discovery.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {createComputeHub} from '../comfy-studio/compute-hub.js';
import {requestBotApi} from '../platform-apibot-transport.js';
import {buildAssistantPrompts} from './personal-assistant.js';
import {COMFY_ACTION_PROTOCOL} from '../comfy-studio/creative-collab.js';
import {COMFY_EXPERIENCE_HANDBOOK} from '../comfy-studio/comfy-experience.js';


import {createEphemeralExecutor} from './ephemeral-local-llama.js';
import {createCreativeSnapshotBuilder,formatLoraCatalog} from '../comfy-studio/creative-context.js';

// Exercise both the real acquisition and the outer finally, with no engine processes.
function fleet({manual=[],enabled=true,fail='',execute=async()=>{},busy=''}={}){
  const slots=[{id:'main',name:'Qwen3-30B',port:8084},{id:'eyes',port:8083,name:'Qwen3-VL-2B'},
    {id:'projector',port:8082,mmprojPath:'p.gguf'},{id:'helper',port:8081,role:'识图'}];
  const running=new Set(manual),starts=[],stops=[];
  const computeHub={
    getState:()=>({visionHelperOnDemand:enabled,modelFleet:slots,fleetSquads:[{slotIds:slots.map(s=>s.id)}]}),
    async startFleetSlot(id){
      if(id===fail)throw Error('start failed');
      running.add(id);
      if(id===busy)throw Error('已在运行');
      starts.push(id);
    },
    async stopFleetSlot(id){running.delete(id);stops.push(id)}
  };
  const image={mime:'image/png'};
  const call=createEphemeralExecutor({
    comfyStudio:{computeHub},activeRuns:new Map([['r',{attachments:[image]}]]),
    resolveRuntimeMember:x=>x,executeMemberCore:execute,
    fetch:async u=>({ok:running.has(slots.find(s=>s.port===Number(new URL(u).port)).id)})
  });
  return {starts,stops,run:(opts={},port=8084)=>call({id:'r'},{kind:'http-openai',baseUrl:'http://127.0.0.1:'+port+'/v1'},'','',opts)};
}
test('fleet: explicit empty list wins, direct visual target runs, image wakes helpers, opt-out wakes all',async()=>{
  const a=fleet();
  await a.run({attachmentsOverride:[]});
  assert.deepEqual(a.starts,['main']);assert.deepEqual(a.stops,a.starts);
  for(const [cfg,opts] of [[{},{}],[{},{attachmentsOverride:[{mime:'image/jpeg'}]}],[{enabled:false},{attachmentsOverride:[]}]]){
    const b=fleet(cfg);await b.run(opts);
    assert.deepEqual(b.starts,['main','eyes','projector','helper']);assert.deepEqual(b.stops,b.starts);
  }
  const c=fleet();await c.run({attachmentsOverride:[{mime:'text/plain'}]},8083);
  assert.deepEqual(c.starts,['main','eyes']);
});
test('fleet: preserve ready/loading manual slots and release only owned slots after failures',async()=>{
  const a=fleet({manual:['main'],busy:'eyes',execute:async()=>{throw Error('failed')}});
  await assert.rejects(a.run(),/failed/);
  assert.deepEqual(a.stops,['projector','helper']);
  const b=fleet({fail:'projector'});
  await assert.rejects(b.run(),/start failed/);assert.deepEqual(b.stops,['main','eyes']);
});
test('fleet: concurrent leases only stop on last return',async()=>{
  const gate=Promise.withResolvers(),ready=Promise.withResolvers();
  let entered=0;
  const a=fleet({execute:async()=>{if(++entered===2)ready.resolve();else await gate.promise}});
  const p=a.run({attachmentsOverride:[]}),q=a.run({attachmentsOverride:[]});
  await ready.promise;await q;assert.deepEqual(a.stops,[]);gate.resolve();await p;
  assert.deepEqual(a.starts,['main']);assert.deepEqual(a.stops,['main']);
});
test('compute: default enabled and saved preference survives restart',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-vision-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3}));
  const make=()=>createComputeHub({dataDir,systemMonitor:{getSnapshot:async()=>({gpus:[]})}});
  const a=make();assert.equal(a.getState().visionHelperOnDemand,true);
  await a.updateConfig({visionHelperOnDemand:false});await a.dispose();
  const b=make();assert.equal(b.getState().visionHelperOnDemand,false);await b.dispose();
});
test('loopback cache_prompt compatibility retry keeps model, generation settings and messages',async t=>{
  const calls=[];
  const server=http.createServer(async(req,res)=>{
    let s='';for await(const b of req)s+=b;
    const body=JSON.parse(s);calls.push(body);
    res.setHeader('content-type','application/json');
    if(body.cache_prompt){res.statusCode=422;res.end(JSON.stringify({error:{message:'unsupported cache_prompt'}}));}
    else res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  await requestBotApi({id:'local',model:'fixture',apiType:'openai',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',temperature:0.7,maxTokens:512},'local',[{role:'user',content:'hello'}],{cachePrompt:true});
  assert.equal(calls.length,2);assert.deepEqual(calls[0],{...calls[1],cache_prompt:true});
  assert.ok(!('cache_prompt' in calls[1]));
});

async function simulate(count) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'ac-prefix-'));
  try {
    const names = Array.from({length:count},(_,i)=>'角色系列_'+i+'.safetensors');
    const wf = {id:'wf',name:'插画',kind:'image',loaderFamily:'sdxl',params:{negative:'bad',seed:42},
      loras:names.map((name,i)=>({name,enabled:true,category:'character',triggerWords:'hero_'+i,strength:0.7}))};
    const env = {inventory:{loras:names.slice(),checkpoints:['baseB','baseA']},health:{online:true},hardware:{gpuName:'GPU',vramTotalGB:24}};
    const jobs = [];
    const deps = {dataDir,inspectEnvironment:async()=>env,findOwnerWorkflow:()=>wf,
      resolveMirrorContext:()=>({}),getJobs:()=>jobs,sanitizeJobForViewer:x=>x,sanitizeWorkflowForViewer:x=>x,
      config:{comfyUrl:'http://localhost'}};
    const snapshot = createCreativeSnapshotBuilder(deps);
    const messages=[], rounds=[];
    let previous, shared=0,total=0;
    for (let i=0;i<5;i++) {
      const userMessage = (count?'使用 LoRA hero_'+i+'，':'')+['改成晨光','加一点雾','改成侧光','背景换成海边','调低饱和度'][i];
      wf.params.positive = 'portrait, scene_'+i;
      wf.revision=100+i;
      env.hardware.vramFreeGB=12-i;
      env.hardware.temperatureC=55+i;
      env.inventory.loras.reverse();
      env.inventory.checkpoints.reverse();
      jobs.push({id:'job'+i,ownerId:'one',workflowId:'wf',status:'done',outputs:[{filename:'img'+i+'.png'}]});
      const comfyContext=await snapshot('one','wf',{userMessage});
      const p=buildAssistantPrompts({room:{id:'r',name:'创作',comfyStudioEnabled:true},leadMember:{name:'助手'},
        thread:{messages},structuredHistory:true,userMessage,comfyContext,
        comfyProtocolText:COMFY_ACTION_PROTOCOL+'\n\n'+COMFY_EXPERIENCE_HANDBOOK,
        workflowStatus:{running:true,elapsedSec:17*i,prompt:'改图'}});
      const bytes=Buffer.from(JSON.stringify([{role:'system',content:p.systemPrompt},...(p.history||[]),{role:'user',content:p.userPrompt}]));
      if(previous){
        let n=0;
        while(n<previous.length && n<bytes.length && previous[n]===bytes[n]) n++;
        shared+=n;total+=bytes.length;
      }
      previous=bytes;
      rounds.push(p);
      messages.push({type:'user',text:userMessage},{type:'assistant',text:'已调整画面 '+i});
    }
    return {rounds,names,metrics:{count,shared,total,miss:total-shared,percent:+(shared*100/total).toFixed(2)}};
  } finally {fs.rmSync(dataDir,{recursive:true,force:true});}
}

for(const count of [0,41]) test('prefix: five edits with '+count+' LoRAs', async()=>{
  const {rounds,names,metrics}=await simulate(count);
  console.log(metrics);
  for(const [i,p] of rounds.entries()){
    assert.ok(p.systemPrompt===rounds[0].systemPrompt);
    for(const name of names) assert.ok(p.systemPrompt.includes(name),name);
    assert.ok(p.systemPrompt.includes('baseA'));
    assert.equal(p.history.length,2*i);
    assert.ok(p.userPrompt.includes('温度 '+(55+i)+'℃'));
    if(count) assert.ok(p.userPrompt.includes('触发词=hero_'+i+'｜'));
    assert.ok(p.userPrompt.includes('scene_'+i));
    assert.ok(p.userPrompt.includes('img'+i+'.png'));
    assert.ok(p.userPrompt.includes('r'+(100+i)));
    assert.ok(p.userPrompt.includes('当前可用 '+(12-i)+' GB'));
    assert.ok(p.userPrompt.includes('已运行 '+17*i+' 秒'));
    assert.ok(p.userPrompt.indexOf('【用户最新消息】')>p.userPrompt.indexOf('scene_'+i));
    if(i) assert.deepEqual(p.history.slice(0,-2),rounds[i-1].history);
  }
});

test('idle hubs do not accumulate exit listeners',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-idle-'));
  const hubs=[];
  t.after(async()=>{
    await Promise.all(hubs.map(h=>h.dispose()));
    fs.rmSync(dataDir,{recursive:true,force:true});
  });
  const before=process.listenerCount('exit');
  for(let i=0;i<12;i++) hubs.push(createComputeHub({dataDir,systemMonitor:{}}),createMcpHub({dataDir}));
  assert.equal(process.listenerCount('exit'),before);
});

test('async discovery merges concurrent probes, skips projector files and restricts endpoints',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'模型 路径-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const modelsDir=path.join(dataDir,'comfy-studio');
  fs.mkdirSync(modelsDir);
  for(const name of ['main.gguf','mmproj.gguf']){
    const file=path.join(modelsDir,name);
    fs.writeFileSync(file,'');
    fs.truncateSync(file,52428800);
  }
  fs.writeFileSync(path.join(modelsDir,'compute-hub.json'),JSON.stringify({llamaConfig:{modelsDir}}));
  const calls=[];
  const list=createLocalModelDiscovery({dataDir,fetch:async (url,opts)=>{
    calls.push([url,opts.redirect]);
    return {ok:false};
  }});
  const [a,b]=await Promise.all([list(),list()]);
  assert.deepEqual(a.map(x=>x.id),['llama-gguf:main.gguf']);
  assert.deepEqual(a,b);
  await list();
  assert.equal(calls.length,2);
  assert.ok(calls.every(([url,mode])=>isLocalModelEndpoint(url)&&mode==='error'));
  await list(true);
  assert.equal(calls.length,4);
  assert.equal(isLocalModelEndpoint('http://localhost.invalid'),false);
  assert.equal(isLocalModelEndpoint('http://[::1]:8080/v1'),true);
});

test('catalog preserves every trigger, explicit zero, empty cells and quoted multiline metadata',()=>{
  const items=Array.from({length:64},(_,i)=>({
    name:'card'+i,triggerWords:'trigger_'+i,aliases:i%2?'':'a'+i,
    appearance:'长发',recommendedStrength:i?0.7:0,fixedPrompt:'light, "sky"\nhero',
    fixedNegative:'bad'+i,
  }));
  const text=formatLoraCatalog(items);
  const lines=text.split('\n');
  assert.deepEqual(JSON.parse(lines[1].split('：').slice(1).join('：')),{外观:'长发',固定正向:items[0].fixedPrompt});
  assert.deepEqual(lines.slice(3).map(s=>JSON.parse(s)),
    items.map(l=>[l.name,l.recommendedStrength,l.triggerWords,l.aliases,l.fixedNegative]));
});
