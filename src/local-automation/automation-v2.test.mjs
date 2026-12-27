import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {createMcpHub} from '../local-mcp/mcp-hub.js';
import {createAutomationHub,validCron} from './automation-hub.js';

const uid='owner', privateText='fixture-private-97';
const group={type:'notify_group',groupId:'g1',message:'{{prev}}',confirmGroupPush:true};
const local={type:'notify_local',message:'{{prev}}'};
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-auto-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}
function create(t,dataDir,more={}) {
  const service=createAutomationHub({dataDir,enableScheduler:false,...more});
  t.after(()=>service.dispose());
  return service;
}
test('real process exits mid-delivery, cron and interval claimed before effects, no replay after restart',async t=>{
  const dataDir=temp(t);
  const source=`
    import {createAutomationHub} from ${JSON.stringify(new URL('./automation-hub.js',import.meta.url).href)};
    import fs from 'node:fs';
    const hub=createAutomationHub({dataDir:process.argv[1],enableScheduler:false,fetchImpl:async()=>{
      fs.appendFileSync(process.argv[1]+'/effect','1'); return new Promise(()=>{});
    }});
    for (const type of ['cron','interval']) hub.upsertWorkflow({name:type,enabled:true,trigger:{type,cron:'* * * * *',intervalMin:30},
      steps:[{type:'local_llm',endpointUrl:'http://127.0.0.1:39271/v1',prompt:'test'}]});
    hub.tickScheduler(new Date(2026,11,26,10,1,0));process.exit(0);`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',source,dataDir],{windowsHide:true,timeout:5000});
  assert.equal(result.status,0);
  assert.equal(fs.readFileSync(path.join(dataDir,'effect'),'utf8'),'11');
  const next=create(t,dataDir,{fetchImpl:async()=>{throw Error('mock');}});
  assert.deepEqual(next.tickScheduler(new Date(2026,11,26,10,1,55)),[]);
  assert.equal(next.tickScheduler(new Date(2026,11,26,10,2,0)).length,1);
  assert.equal(next.getOverview().workflows.filter(w=>w.running).length,1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(next.getOverview().workflows.every(w=>!w.running));
  assert.equal(next.tickScheduler(new Date(2026,11,26,10,31,0)).length,2);
});

test('selected owner and static group only, public RSS => model => queued delivery once across restart',async t=>{
  const dataDir=temp(t);
  const a=create(t,dataDir,{lookupFn:async()=>[{address:'93.184.216.34',family:4}],fetchImpl:async(url,opt)=>{
    assert.equal(opt.redirect,'error');
    if(url.includes('example.invalid')) return {ok:true,text:async()=>'<rss><item><title>Weekly</title><link>https://example.invalid</link></item></rss>'};
    assert.match(JSON.parse(opt.body).messages[1].content,/Weekly/);
    return {ok:true,json:async()=>({choices:[{message:{content:'Public bulletin'}}]})};
  }});
  assert.throws(()=>a.upsertWorkflow({name:'unapproved',steps:[{...group,confirmGroupPush:false}]},uid),/显式授权/);
  const wf=a.upsertWorkflow({name:'digest',steps:[
    {type:'rss_fetch',url:'https://example.invalid/news'}, {type:'local_llm',endpointUrl:'http://localhost:32341/v1',prompt:'{{prev}}'}, group,
  ]},uid).workflow;
  assert.throws(()=>a.assertOwner(wf.id,'other'),e=>e.status===403);
  assert.equal((await a.runWorkflow(wf.id)).ok,true);
  await a.dispose();
  const b=create(t,dataDir);
  assert.deepEqual(b.takeNotices('other',['g1']),[]);
  assert.deepEqual(b.takeNotices(uid,['g2']),[]);
  const [n]=b.takeNotices(uid,['g1']);
  assert.equal(n.groupId,'g1');assert.equal(n.text,'Public bulletin');assert.equal(n.private,false);
  assert.deepEqual(create(t,dataDir).takeNotices(uid,['g1']),[]);
});

test('private sources cannot push in any order and private local body is absent from logs and disk',async t=>{
  const dir=temp(t);
  const kb={search:async()=>({hits:[{text:privateText}]}),formatRagInjectionBlock:()=>privateText};
  const h=create(t,dir,{getKnowledgeHub:()=>kb});
  const source={type:'kb_search',query:'word',kbIds:['fixture']};
  for(const steps of [[source,local,group],[{...group,message:'before'},source]]) {
    const {workflow}=h.upsertWorkflow({name:'denied',steps},uid);
    const res=await h.runWorkflow(workflow.id);
    assert.equal(res.ok,false);assert.match(res.run.error,/隐私隔离/);
    assert.deepEqual(h.takeNotices(uid,['g1']),[]);
  }
  const wf=h.upsertWorkflow({name:'local',steps:[source,local]},uid).workflow;
  assert.ok((await h.runWorkflow(wf.id)).ok);
  assert.ok(!JSON.stringify(h.getOverview(uid)).includes(privateText));
  assert.ok(!fs.readFileSync(path.join(dir,'local-automation','automation-hub.json'),'utf8').includes(privateText));
  const [n]=h.takeNotices(uid,[]);
  assert.equal(n.type,'notify_local');assert.equal(n.private,true);assert.ok(n.text===privateText);
  const file=h.upsertWorkflow({name:'folder',steps:[{type:'read_folder',dir},group]},uid).workflow;
  assert.equal((await h.runWorkflow(file.id)).ok,false);
  const payload=h.upsertWorkflow({name:'tainted',steps:[{...group,message:'{{trigger.file}}'}]},uid).workflow;
  assert.equal((await h.runWorkflow(payload.id,{triggerPayload:{file:privateText}})).ok,false);
  assert.deepEqual(h.takeNotices(uid,['g1']),[]);
});

test('cron validation, interval and recursive watch checks, atomic output cannot overwrite link target',async t=>{
  const dir=temp(t), input=path.join(dir,'input'), nested=path.join(input,'nested'), out=path.join(dir,'out');
  fs.mkdirSync(nested,{recursive:true});fs.mkdirSync(out);
  const h=create(t,dir);
  assert.ok(validCron('*/5 8-22 * * 1,3,5'));
  for(const expr of ['66 * * * *','bad','*/0 2 1 1 1','1 1 1 1 9','5-2 * * * *']) assert.ok(!validCron(expr));
  assert.throws(()=>h.upsertWorkflow({name:'a',trigger:{type:'interval',intervalMin:2},steps:[local]}),/间隔/);
  const trigger={type:'folder_watch',watchDir:input};
  assert.throws(()=>h.upsertWorkflow({name:'a',enabled:true,trigger,steps:[{type:'write_file',outputDir:nested}]}),/死循环/);
  const target=path.join(dir,'original.txt');
  fs.writeFileSync(target,'intact');
  fs.linkSync(target,path.join(out,'digest.md'));
  const wf=h.upsertWorkflow({name:'b',trigger,steps:[{...local,message:'ok'},{type:'write_file',outputDir:out,fileNameTemplate:'digest.md'}]},uid).workflow;
  assert.ok((await h.runWorkflow(wf.id)).ok);
  assert.equal(fs.readFileSync(target,'utf8'),'intact');
  assert.equal(fs.readFileSync(path.join(out,'digest.md'),'utf8'),'ok');
});

for (const cancel of [false,true]) test((cancel?'manual abort':'workflow timeout')+' kills actual stdio descendants, releases lock and blocks further outputs',async t=>{
  const dir=temp(t), script=path.join(dir,'mcp.mjs'), pids=path.join(dir,'children.json');
  fs.writeFileSync(script,`
    import {createInterface} from 'node:readline';
    import fs from 'node:fs';
    import {spawn} from 'node:child_process';
    for await (const s of createInterface({input:process.stdin})){
      const r=JSON.parse(s);
      if(!r.id)continue;
      if(r.method==='tools/call'){
        const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
        fs.writeFileSync(process.argv[2],JSON.stringify([process.pid,c.pid]));continue;
      }
      console.log(JSON.stringify({id:r.id,result:{tools:[{name:'slow'}]}}));
    }`);
  const mcp=createMcpHub({dataDir:dir});t.after(()=>mcp.dispose());
  const id=mcp.upsertServer({name:'fixture',command:'node',args:[script,pids]}).server.id;
  await mcp.connectServer(id);
  mcp.setToolPolicy({serverId:id,toolName:'slow',enabled:true,allowAuto:true});
  const hub=create(t,dir,{getMcpHub:()=>mcp,runTimeoutMs:cancel?6000:1300});
  const wf=hub.upsertWorkflow({name:'slow',steps:[{type:'mcp_tool',serverId:id,toolName:'slow'},local]},uid).workflow;
  const result=hub.runWorkflow(wf.id);
  for(let i=0;i<70 && !fs.existsSync(pids);i++)await sleep(25);
  if(cancel)assert.ok(hub.cancelWorkflow(wf.id).cancelled);
  await assert.rejects(hub.runWorkflow(wf.id),/重复触发/);
  const done=await result;
  assert.equal(done.ok,false);assert.match(done.run.error,/超时或被取消/);
  assert.equal(hub.getOverview(uid).workflows[0].running,false);
  assert.deepEqual(hub.takeNotices(uid,[]),[]);
  for(const pid of JSON.parse(fs.readFileSync(pids,'utf8'))) assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

