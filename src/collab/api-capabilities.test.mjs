import test from 'node:test';
import http from 'node:http';
import { requestBotApi } from '../platform-apibot-transport.js';
import { privateExtensions } from './private-extensions.js';
import { startRecovery, recordStep, recoverInterrupted } from './run-recovery.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { probeMemberTools, rejectsTools } from './api-capabilities.js';
import { parseInlineToolCalls, executeCollabTool, runOpenAiToolLoop } from '../platform-collab-tools.js';

test('isolated Edge measures overflow without executing project scripts',async t=>{
  const cfg=await setup(t);
  await fs.writeFile(path.join(cfg.workspaceDir,'index.html'),'<style>body{margin:0}#wide{width:600px}</style><div id="wide">demo</div><script>document.body.innerHTML=""</script>');
  const out=await executeCollabTool('check_layout',{path:'index.html'},cfg);
  assert.match(out,/"width":360,"overflow":240/);
  assert.match(out,/"width":1280,"overflow":0/);
  assert.match(out,/div#wide/);
});
test('MCP restricted to the owner and reauthorized before each call',async()=>{
  let enabled=true, calls=0;
  const member={id:'m',kind:'apibot',botId:'a',allowLocalMcp:true};
  const cfg={member,local:true,permissionMode:'full',room:{members:[member]},apiBots:{collabLocalSession:()=>({
    definitions:[{function:{name:'lookup'}}],authorized:()=>enabled,dispatch:async()=>{calls++;return {ok:true,output:'ok'};}
  })}};
  for(const other of [{local:false},{restricted:true},{permissionMode:'workspace'},{room:{members:[member],groupId:'g'}},
    {room:{members:[member,{kind:'http-openai'}]}}]) assert.equal(privateExtensions({...cfg,...other}),null);
  const ext=privateExtensions(cfg);
  assert.match(await ext.execute('lookup',{}),/ok/);
  enabled=false;
  assert.match(await ext.execute('lookup',{}),/失效/);
  assert.equal(calls,1);
});
test('peer scope, skill discovery and crash recovery retain only test metadata',async t=>{
  const cfg=await setup(t);
  const opts={...cfg,taskAllowedFiles:['a.js'],blockedWritePaths:['other.js'],skillRegistry:{listSkills:()=>[{name:'fix',description:'修复页面',filePath:'hidden'}]}};
  assert.match(await executeCollabTool('work_scope',{},opts),/other.js/);
  assert.doesNotMatch(await executeCollabTool('find_skills',{query:'页面'},opts),/hidden/);
  const room={},run={runId:'r',controller:new AbortController()};
  startRecovery(room,run,'test');
  recordStep(room,run,{id:'one',tool:'run_tests',status:'running'});
  recordStep(room,run,{id:'one',tool:'run_tests',path:'a.test.js',status:'error',exitCode:1,outputPreview:'hidden'});
  recordStep(room,run,{id:'two',tool:'code_outline',status:'running'});
  assert.equal(room.runRecovery.pending.length,0);
  recoverInterrupted(room);
  assert.equal(room.pausedRun.lastTest.exitCode,1);
  assert.doesNotMatch(JSON.stringify(room.pausedRun),/hidden/);
});
for(const apiType of ['openai','anthropic','reject']) test('HTTP transport '+apiType, async t=>{
  const bodies=[];
  const server=http.createServer(async(req,res)=>{
    let body='';
    for await(const buf of req)body+=buf;
    const data=JSON.parse(body);
    bodies.push(data);
    res.setHeader('content-type','application/json');
    if(apiType==='reject' && data.tools){
      res.writeHead(400);
      return res.end(JSON.stringify({error:{message:'tools not supported'}}));
    }
    const last=JSON.stringify(data.messages.at(-1));
    const id=last.match(/[0-9a-f]{12}/)?.[0];
    const receipt=last.match(/[0-9a-f]{16}/)?.[0];
    if(apiType==='anthropic')return res.end(JSON.stringify({content:receipt?[{type:'text',text:receipt}]:
      [{type:'tool_use',id:'a',name:'ac_probe',input:{id}}]}));
    const message=receipt?{content:receipt}:data.tools?{tool_calls:call('ac_probe',{id}).toolCalls}:
      {content:inline('ac_probe',{id}).text};
    res.end(JSON.stringify({choices:[{message}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const bot={apiType:apiType==='reject'?'openai':apiType,model:'fixture',maxTokens:500,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'};
  const result=await probeMemberTools((messages,tools)=>requestBotApi(bot,'fixture',messages,{
    tools,strictToolProtocol:true,toolChoice:'required',signal:AbortSignal.timeout(5000)
  }),parseInlineToolCalls);
  assert.equal(result.roundTrip,true,JSON.stringify(result));
  if(apiType==='anthropic'){
    assert.equal(bodies[0].tool_choice.type,'any');
    assert.equal(bodies[1].messages.at(-1).content[0].type,'tool_result');
  }else if(apiType==='reject'){
    assert.equal(result.mode,'inline');
    assert.match(bodies[1].messages[0].content,/工具兼容模式/);
    assert.equal(bodies.length,3);
  }else assert.equal(bodies[1].messages.at(-1).role,'tool');
});

const call = (name,args) => ({toolCalls:[{id:'a', type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const inline = (name,args) => ({text:'<tool_call>'+JSON.stringify({name,arguments:args})+'</tool_call>'});
async function setup(t) {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(),'协作 测试-'));
  t.after(()=>fs.rm(workspaceDir,{recursive:true,force:true}));
  await fs.writeFile(path.join(workspaceDir,'a.js'),'function hello() {}\nhello();\nhelloWorld();');
  return {workspaceDir,systemPrompt:'test',userPrompt:'test',hardMaxSteps:10};
}
for (const format of ['native','inline']) test('round trip '+format, async()=>{
  const res=await probeMemberTools(async(messages,tools)=>{
    if (format==='inline' && tools) throw Object.assign(Error('tools not supported'),{status:400});
    const content=messages.at(-1).content;
    if(messages.length===2) return (tools?call:inline)('ac_probe',{id:content.match(/[a-f0-9]{12}/)[0]});
    return {text:content.match(/[a-f0-9]{16}/)[0]};
  },parseInlineToolCalls);
  assert.equal(res.mode,format);
  assert.equal(res.roundTrip,true);
});
test('plain text, missing receipt and rejected credentials never verify',async()=>{
  for(const text of ['TOOL_OK','ok',''])assert.equal((await probeMemberTools(async()=>({text}),parseInlineToolCalls)).ok,false);
  assert.equal((await probeMemberTools(async m=>m.length===2?call('ac_probe',{id:m[1].content.match(/[a-f0-9]{12}/)[0]}):{text:'TOOL_OK'},parseInlineToolCalls)).ok,false);
  for(const status of [401,403,429,502]) assert.equal(rejectsTools({status,message:'tools not supported'}),false);
});
test('auto falls back once and carries real result',async t=>{
  const cfg=await setup(t);
  let n=0;
  await runOpenAiToolLoop({...cfg,invokeModel:async(m,o)=>{
    if(++n===1){assert.ok(o.tools.length);throw Object.assign(Error('unknown field tools'),{status:400});}
    assert.equal(o.tools,null);
    assert.match(m[0].content,/code_outline/);
    if(n===2)return inline('code_outline',{path:'a.js'});
    assert.match(m.at(-1).content,/1: function hello/);
    return {text:'检查完毕，已找到函数。'};
  }});
  assert.equal(n,3);
});
test('native, inline and malformed argument boundaries',async t=>{
  const cfg=await setup(t);
  for(const toolProtocol of ['inline','native']) {
    let sent=false;
    await runOpenAiToolLoop({...cfg,toolProtocol,invokeModel:async()=>sent?{text:'未执行。'}:(sent=true,{text:'代码示例 '+inline('write_file',{path:'oops',content:'bad'}).text})});
  }
  for (const args of ['{',null,'[]','null']) assert.match(await executeCollabTool('write_file',args,cfg),/^错误/);
  for (const permissionMode of ['readonly','plan']) {
    for(const name of ['save_skill','restart_service'])assert.match(await executeCollabTool(name,{},{
      ...cfg,permissionMode,requestRestart:()=>assert.fail(),skillRegistry:{saveSkill:()=>assert.fail()}}),/^错误：当前权限/);
  }
  assert.match(await executeCollabTool('write_file',{path:'a.js'},cfg),/^错误/);
  assert.match(await executeCollabTool('edit_file',{path:'a.js',target:'hello'},cfg),/^错误/);
  assert.deepEqual(await fs.readdir(cfg.workspaceDir),['a.js']);
});
test('search, strict paths, single test, receipts and real exit codes',async t=>{
  const cfg=await setup(t);
  const out=await executeCollabTool('find_references',{symbol:'hello'},cfg);
  assert.match(out,/a\.js:2/);
  assert.doesNotMatch(out,/helloWorld/);
  for(const file of ['../outside.test.js','./a.test.js" & echo bad','-x.test.js;','a.js'])assert.match(await executeCollabTool('run_tests',{path:file},cfg),/失败|错误/);
  for(const file of ['../outside.js','.env'])assert.match(await executeCollabTool('code_outline',{path:file},cfg),/失败|错误/);
  const events=[];
  let n=0;
  await runOpenAiToolLoop({...cfg,onCommandResult:e=>events.push(e),invokeModel:async m=>{
    if(++n===1)return call('write_file',{path:'文件 a.test.mjs',content:'import test from "node:test";test("ok",()=>{});'});
    if(n===2)return call('edit_file',{path:'a.js',target:'helloWorld();',replacement:'hello(); // updated'});
    if(n===3)return call('run_tests',{path:'文件 a.test.mjs'});
    if(n===4)return call('work_receipts',{});
    assert.match(m.at(-1).content,/updated/);
    assert.match(m.at(-1).content,/退出码 0/);
    return {text:'已完成修改，测试通过。'};
  }});
  assert.equal(events.length,1);
  assert.equal(events[0].exitCode,0);
});
test('protocol errors after writes never restart the tool conversation',async t=>{
  const cfg=await setup(t);
  let n=0;
  await assert.rejects(runOpenAiToolLoop({...cfg,invokeModel:async()=>{
    if(++n===1)return call('write_file',{path:'out',content:'ok'});
    throw Object.assign(Error('tools not supported'),{status:400});
  }}),e=>e.collabSideEffectsPossible===true);
  assert.equal(n,2);
});
