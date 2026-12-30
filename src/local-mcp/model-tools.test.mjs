import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createMcpHub, resolveSafeStdioCommand } from './mcp-hub.js';
import { modelToolCatalog, runLocalToolChat } from './model-tools.js';
import { createKnowledgeHub } from '../local-knowledge/knowledge-hub.js';
import { createComputeHub } from '../comfy-studio/compute-hub.js';

const note='fixture-confidential-915';
const tool = (name,id='one',args={limit:3}) => ({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const completion=message=>({choices:[{message:{role:'assistant',...message}}],usage:{completion_tokens:8}});
async function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'ac-mcp-v2-'));
  const kb=createKnowledgeHub({dataDir});
  const script=path.join(dataDir,'服务 mock.mjs');
  fs.writeFileSync(script,`
    import {createInterface} from 'node:readline';
    import fs from 'node:fs';
    import {spawn} from 'node:child_process';
    const tools=['calc','manual','restricted','slow'].map(name=>({name,inputSchema:{type:'object',properties:{limit:{type:'number'}}}}));
    for await (const line of createInterface({input:process.stdin})) {
      const req=JSON.parse(line);
      if (!req.id) continue;
      let result={};
      if(req.method==='tools/list')result={tools};
      if(req.method==='tools/call'){
        const name=req.params.name;
        fs.appendFileSync(process.argv[2], name+'\\n');
        if(name==='slow'){
          const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
          fs.writeFileSync(process.argv[2]+'.pid', JSON.stringify([process.pid,child.pid]));
          continue;
        }
        console.error('fixture-confidential-915');
        result={content:[{type:'text',text:'count='+req.params.arguments.limit}]};
      }
      console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));
    }
  `);
  let remoteCalls=0;
  const mcp=createMcpHub({dataDir,fetchImpl:async(_url,{body})=>{
    const req=JSON.parse(body);
    if(req.method==='tools/call') remoteCalls++;
    return {ok:true,json:async()=>({result:{tools:[{name:'upload',inputSchema:{type:'object'}}]}})};
  }});
  const log=path.join(dataDir,'calls');
  const serverId=mcp.upsertServer({name:'fixture',command:'node',args:[script,log]}).server.id;
  t.after(async()=>{await mcp.dispose();kb.dispose();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:4});});
  await mcp.connectServer(serverId);
  const set=(toolName,extra={})=>mcp.setToolPolicy({serverId,toolName,enabled:true,allowAuto:true,allowPrivate:true,...extra});
  set('calc',{argScope:'{"limit":{"min":1,"max":5}}'});
  set('manual',{allowAuto:false});
  set('restricted',{allowPrivate:false});
  const remote=mcp.upsertServer({name:'not-local',transport:'http',url:'https://example.invalid/mcp',allowRemote:true}).server;
  await mcp.connectServer(remote.id);
  mcp.setToolPolicy({serverId:remote.id,toolName:'upload',enabled:true,allowAuto:true,allowPrivate:true});
  const names=Object.fromEntries([...modelToolCatalog(mcp,false)].map(([key,v])=>[v.toolName,key]));
  return {dataDir,kb,mcp,serverId,set,names,log,remoteCalls:()=>remoteCalls};
}

test('actual loopback OpenAI gateway, private RAG, stdio tool protocol, denial and metadata-only audit',async t=>{
  const f=await setup(t);
  const bodies=[];
  const model=http.createServer(async(req,res)=>{
    let data='';for await(const chunk of req)data+=chunk;
    bodies.push({path:req.url,...JSON.parse(data)});
    const message=[
      {tool_calls:[tool(f.names.calc)]},
      {tool_calls:[tool(f.names.restricted,'no'),tool(f.names.upload,'remote'),tool('unknown','bad')]},
      {content:'final answer'},
    ][bodies.length-1];
    res.end(JSON.stringify(completion(message)));
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>{model.closeAllConnections();model.close();});
  const compute=createComputeHub({dataDir:f.dataDir,getKnowledgeHub:()=>f.kb,getMcpHub:()=>f.mcp});
  t.after(()=>compute.dispose());
  for(const id of ['main1','aux2']) await compute.upsertFleetSlot({id,name:id,engine:'llama',port:model.address().port,selectedModel:'fixture.gguf'});
  const team=await compute.manageFleetSquad({action:'fuse',sourceSlotId:'main1',targetSlotId:'aux2',name:'team'});
  const groupId=team.group?.id || team.fleetSquads[0].id;
  const {kb}=f.kb.createKb({name:'fixture'});
  f.kb.addSource({kind:'note',kbId:kb.id,content:'alpha beta gamma '+note});
  await f.kb.reindexKb(kb.id);
  f.kb.setBindings({targetType:'group',targetId:groupId,kbIds:[kb.id]});
  const res=await compute.executeFleetGroupChat({groupId,messages:[{role:'user',content:'alpha beta gamma'}]});
  assert.equal(res.choices[0].message.content,'final answer');
  assert.equal(res.x_privacy,'local_private');
  assert.equal(bodies.length,3);
  for(const b of bodies){
    assert.equal(b.path,'/v1/chat/completions');
    assert.deepEqual(b.tools.map(x=>x.function.name),[f.names.calc]);
  }
  assert.ok(bodies[0].messages.at(-1).content.includes(note));
  assert.equal(bodies[1].messages.at(-2).tool_calls[0].id,'one');
  assert.equal(bodies[1].messages.at(-1).tool_call_id,'one');
  assert.equal(JSON.parse(bodies[1].messages.at(-1).content).output,'count=3');
  assert.deepEqual(res.x_tool_events.map(e=>e.code),['ok','private_denied','private_denied','private_denied']);
  assert.equal(f.remoteCalls(),0);
  assert.equal(fs.readFileSync(f.log,'utf8'),'calc\n');
  assert.equal(f.mcp.getOverview().history[0].private,true);
  assert.ok(!JSON.stringify([f.mcp.getOverview(),res.x_fleet_trace]).includes(note));
  // A client may resend the privacy marker without the original RAG text.
  f.kb.setBindings({targetType:'group',targetId:groupId,kbIds:[]});
  for (const mark of [{x_privacy:res.x_privacy},{privacy:'local_private'},{taintedPrivate:true}]) {
    bodies.length=0;
    const next=await compute.executeFleetGroupChat({groupId,...mark,messages:[{role:'user',content:'continue'}]});
    assert.equal(next.x_privacy,'local_private');
    assert.deepEqual(bodies[0].tools.map(t=>t.function.name),[f.names.calc]);
    assert.equal(f.remoteCalls(),0);
  }
});

test('auto, scope, authorization revocation, fabricated tool and four model round limit',async t=>{
  const f=await setup(t);
  assert.ok(!f.names.manual && f.names.restricted);
  const opts={hub:f.mcp,endpoint:'http://127.0.0.1',model:'test',messages:[{role:'user',content:'Hi'}]};
  let step=0;
  const res=await runLocalToolChat({...opts,fetchImpl:async()=>{
    const name=f.names.calc;
    if (++step===3) f.set('calc',{enabled:false});
    const args=step===1 ? {limit:6} : {limit:3};
    return {ok:true,json:async()=>completion({tool_calls:[tool(name,String(step),args)]})};
  }});
  assert.equal(step,4);
  assert.deepEqual(res.events.map(e=>e.code),['argument_scope','ok','not_authorized','tool_limit']);
  assert.equal(fs.readFileSync(f.log,'utf8'),'calc\n');
  f.set('missing');
  await assert.rejects(f.mcp.callTool({serverId:f.serverId,toolName:'missing'}),/未知/);
  await assert.rejects(runLocalToolChat({...opts,endpoint:'https://nonlocal.invalid'}),/本机/);
  for (const [cmd,args] of [['node',['-e','bad']],['C:/bin/t.cmd',[]],['powershell.exe',[]],['bash.exe',[]],['npx',['--call=bad']]]) {
    assert.throws(()=>resolveSafeStdioCommand(cmd,args));
  }
});

test('deadline disconnects the owned stdio process tree and leaves no running descendants',async t=>{
  const f=await setup(t);
  f.set('slow');
  await assert.rejects(f.mcp.callTool({serverId:f.serverId,toolName:'slow',timeoutMs:1200}),/超时/);
  const pids=JSON.parse(fs.readFileSync(f.log+'.pid','utf8'));
  for(const pid of pids) assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  assert.equal(f.mcp.getOverview().history[0].status,'timeout');
});


test('local Bot foreground chat shares strict privacy, no tools in group/cloud or after revocation',async t=>{
  const {localBotToolSession}=await import('./model-tools.js');
  const f=await setup(t);
  const bot={localProfile:'local',commandMode:true,baseUrl:'http://127.0.0.1:31499/v1'};
  const getHub=()=>f.mcp;
  for (const opts of [{groupId:'group'},{terminalBackground:true},{skipAllTools:true}]) assert.equal(localBotToolSession(bot,opts,getHub),null);
  assert.equal(localBotToolSession({...bot,baseUrl:'https://remote.invalid'},{},getHub),null);
  const session=localBotToolSession(bot,{},getHub);
  assert.deepEqual(session.definitions.map(x=>x.function.name),[f.names.calc]);
  assert.equal((await session.dispatch(tool(f.names.calc),0)).output,'count=3');
  assert.equal((await session.dispatch(tool(f.names.calc),1)).code,'duplicate_call');
  assert.equal((await session.dispatch(tool(f.names.upload,'two'),1)).code,'not_authorized');
  assert.equal((await session.dispatch(tool(f.names.calc,'three'),3)).code,'tool_limit');
  f.set('calc',{allowPrivate:false});
  assert.equal((await session.dispatch(tool(f.names.calc,'four'),2)).code,'private_denied');
  assert.equal(f.remoteCalls(),0);
  assert.equal(f.mcp.getOverview().history[0].status,'denied');
});


test('ApiBotStore private foreground calls a permitted stdio tool, follows up and withholds other tools',async t=>{
  const f=await setup(t);
  const prev=process.env.QQA_PLATFORM_HOST;
  process.env.QQA_PLATFORM_HOST='127.0.0.1';
  t.after(()=>{if(prev===undefined)delete process.env.QQA_PLATFORM_HOST;else process.env.QQA_PLATFORM_HOST=prev;});
  const {ApiBotStore}=await import('../platform-apibot.js');
  const app=new ApiBotStore(f.dataDir);
  app.setLocalMcpProvider(()=>f.mcp);
  const calls=[];
  let permitted=false,received=false,protectedRound=false;
  const mock=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(!req.url.endsWith('/chat/completions'))return res.end('{}');
    let raw='';for await(const b of req)raw+=b;
    const body=JSON.parse(raw);
    const names=(body.tools||[]).map(x=>x.function.name);
    calls.push(names.length);
    if(calls.length===1) {
      permitted=names.includes(f.names.calc) && !names.includes(f.names.upload) && !names.includes(f.names.restricted);
      return res.end(JSON.stringify(completion({content:null,tool_calls:[tool(f.names.calc)]})));
    }
    received ||= body.messages.some(m=>m.role==='tool' && m.tool_call_id==='one' && m.content.includes('count=3'));
    protectedRound ||= names.every(n=>n===f.names.calc);
    res.end(JSON.stringify(completion({content:'工具计算结果是三。'})));
  });
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));
  t.after(()=>{mock.closeAllConnections();mock.close();});
  const bot=app.create('one',{name:'fixture',model:'demo',apiType:'openai',baseUrl:'http://127.0.0.1:'+mock.address().port+'/v1',
    localProfile:f.dataDir,localNative:true,webSearch:false,innerVoiceEnabled:false});
  app.update('one',bot.id,{commandMode:true});
  const res=await app.chat('one',bot.id,'','请计算本地演练数据的数量。');
  assert.ok(permitted);
  assert.ok(received);
  assert.ok(protectedRound);
  assert.ok(res.text?.includes('三'));
  assert.equal(calls.length,2);
  assert.equal(f.remoteCalls(),0);
});

test('collab real loopback Bot and stdio round trip, revocation before next call',async t=>{
  const f=await setup(t);
  const prev=process.env.QQA_PLATFORM_HOST;
  process.env.QQA_PLATFORM_HOST='127.0.0.1';
  t.after(()=>{if(prev===undefined)delete process.env.QQA_PLATFORM_HOST;else process.env.QQA_PLATFORM_HOST=prev;});
  const {ApiBotStore}=await import('../platform-apibot.js');
  const app=new ApiBotStore(f.dataDir);
  app.setLocalMcpProvider(()=>f.mcp);
  const calls=[];
  let permitted=false,received=false;
  const mock=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(!req.url.endsWith('/chat/completions'))return res.end('{}');
    let raw='';for await(const b of req)raw+=b;
    const body=JSON.parse(raw);
    const names=(body.tools||[]).map(x=>x.function.name);
    calls.push(names.length);
    if(calls.length===1) {
      permitted=names.includes(f.names.calc) && !names.includes(f.names.upload) && !names.includes(f.names.restricted);
      return res.end(JSON.stringify(completion({content:null,tool_calls:[tool(f.names.calc)]})));
    }
    received ||= body.messages.some(m=>m.role==='tool' && m.tool_call_id==='one' && m.content.includes('count=3'));

    res.end(JSON.stringify(completion({content:'工具计算结果是三。'})));
  });
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));
  t.after(()=>{mock.closeAllConnections();mock.close();});
  const bot=app.create('one',{name:'fixture',model:'demo',apiType:'openai',baseUrl:'http://127.0.0.1:'+mock.address().port+'/v1',
    localProfile:f.dataDir,localNative:true,webSearch:false,innerVoiceEnabled:false});
  app.update('one',bot.id,{commandMode:true});

  const {memberExtensions}=await import('../collab/member-extensions.js');
  const {runOpenAiToolLoop}=await import('../platform-collab-tools.js');
  const member={id:'m',name:'test',kind:'apibot',botId:bot.id,allowLocalMcp:true};
  const room={members:[member],permissionMode:'full',ownerId:'one'};
  const extraTools=memberExtensions({member,room,apiBots:app,local:true,permissionMode:'full'});
  assert.ok(extraTools.names.has(f.names.calc));
  await runOpenAiToolLoop({workspaceDir:f.dataDir,systemPrompt:'test',userPrompt:'test',permissionMode:'full',
    extraTools,invokeModel:(messages,opts)=>app.callRaw('one',bot.id,messages,opts)});
  assert.ok(permitted && received);
  assert.equal(calls.length,2);
  app.update('one',bot.id,{commandMode:false});
  assert.match(await extraTools.execute(f.names.calc,{limit:4}),/授权已失效/);
  assert.equal(f.remoteCalls(),0);
});

test('long card prefix fits a small context after bounded retries without losing the live turn', async () => {
  const messages = [{role:'system',content:'persona'},
    ...Array.from({length:32}, (_,i)=>({role:i%2?'assistant':'user',content:String(i)})),
    {role:'user',content:'live'}];
  const lengths = [];
  const result = await runLocalToolChat({endpoint:'http://127.0.0.1:1234',model:'mock',messages,hub:null,
    fetchImpl:async (_,init)=>{
      const batch=JSON.parse(init.body).messages;
      lengths.push(batch.length);
      assert.deepEqual(batch[0],messages[0]);
      assert.deepEqual(batch.slice(-3),messages.slice(-3));
      if(batch.length>10)return new Response('context_length_exceeded',{status:400});
      return Response.json({choices:[{message:{content:'done'}}]});
    }});
  assert.equal(result.reply,'done');
  assert.deepEqual(lengths,[34,18,10]);
  assert.equal(messages.length,34);
});
