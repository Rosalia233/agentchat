import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createCollabRoutes,evaluateCollabTests} from './platform-collab.js';

const ids=['#83','#82','#81','#80','#79'];
const proposal={title:'修复反馈 #83～#79（共5项）',goal:'核验编号反馈',acceptance:ids.map(i=>i+'：修复并单测').join('。'),dispatchedRunId:'r1'};
for(const red of [false,true]) test(red?'real failed item overrides verbal PASS':'full review covers five serial item tests',async t=>{
  const context=process.env.NODE_TEST_CONTEXT;
  t.after(()=>{if(context!==undefined) process.env.NODE_TEST_CONTEXT=context;});
  delete process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;

  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-reuse-'));
  const workspaceDir=path.join(temp,'ws');
  fs.mkdirSync(workspaceDir);

  fs.writeFileSync(path.join(workspaceDir,'package.json'),'{"type":"module"}');
  for(const n of ids.map(id=>id.slice(1))) fs.writeFileSync(path.join(workspaceDir,'item'+n+'.test.mjs'),
    "import assert from 'node:assert/strict'; import { item } from './item"+n+".js'; assert.equal(item,"+(red && n==='81'?'0':n)+");\n");
  fs.mkdirSync(path.join(temp,'collab'));
  const owner={id:'fixture-owner',displayName:'Owner'};
  const bots=['lead','worker','reviewer','worker-light'].map(role=>({id:role,name:role,model:'fixture',apiType:'openai',enabled:true}));
  const room={id:'fixture',ownerId:owner.id,name:'Fixture',workspaceDir,permissionMode:'workspace',
    mode:'orchestrated',enableReview:true,useWorktree:false,maxReviewReworkRounds:0,taskRouting:'single-exec',
    members:bots.map(b=>({id:b.id,kind:'apibot',role:b.name,botId:b.id,name:b.name,enabled:true,enableTools:true})),
    tasks:[],messages:[],assistantThreads:{[owner.id]:{proposals:{p:proposal},messages:[]}},
    pausedRun:{originalRunId:'r1',mode:'orchestrated',prompt:'修复五项反馈并验证',tasks:[],pausedAt:Date.now()}};
  {
    room.assistantThreads[owner.id].proposals.p={...proposal,id:'p',status:'pending',dispatchedRunId:'',constraints:[],filesHint:[],forceFullWorkflow:false};
    room.pausedRun.tasks=ids.map(assistantItem=>({workspaceDir,assistantItem,assigneeId:'worker',output:'prior-observation',
      status:assistantItem==='#83'?'error':'pending',replayUnsafe:assistantItem==='#83'}));
  }
  fs.writeFileSync(path.join(temp,'collab','rooms.json'),JSON.stringify([room]));
  const calls=[];
  const apiBots={list:()=>bots,get:(...args)=>bots.find(b=>args.includes(b.id))||bots[1],
    callRaw:async (_owner,bot,messages)=>{
      const item=JSON.stringify(messages).match(/仅处理 (#\d+)/)?.[1];
      calls.push([bot?.id||bot,item,JSON.stringify(messages).includes('prior-observation')]);
      if(item && !messages.some(m=>m.role==='tool')) return {toolCalls:[{type:'function',id:'write'+calls.length,
        function:{name:'write_file',arguments:JSON.stringify({path:'item'+item.slice(1)+'.js',content:'export const item = '+item.slice(1)+';\n'})}}]};
      const who=bot?.id||bot;
      if((item && messages.filter(m=>m.role==='tool').length===1) || (who==='reviewer' && !messages.some(m=>m.role==='tool'))){
        const command='node --test'+(item?' item'+item.slice(1)+'.test.mjs':'');
        return {toolCalls:[{type:'function',id:'test'+calls.length,function:{name:'run_command',arguments:JSON.stringify({command})}}]};
      }
      return {text:item ? '已完成实现，已运行 node --test item'+item.slice(1)+'.test.mjs，测试通过。' : 'VERDICT: PASS\n'+ids.map(id=>id+' 已通过').join('\n')};
    }};
  const route=createCollabRoutes({dataDir:temp,apiBots,isLocal:true,body:async req=>req.input,
    json:(res,status,payload)=>Object.assign(res,{status,payload})});
  async function request(action=''){
    const req={method:action?'POST':'GET',headers:{},socket:{remoteAddress:'127.0.0.1'},input:{proposalId:'p',forceFullWorkflow:false}};
    const res={writeHead(code){this.status=code},end(text){this.payload=JSON.parse(text)}};
    await route(req,res,new URL('http://127.0.0.1/api/collab/rooms/fixture'+action),owner);
    assert.ok(res.status<400,JSON.stringify(res.payload).slice(0,300));
    return res.payload;
  }
  await request('/assistant-dispatch');
  let state;
  for(let i=0;i<1500;i++){
    state=(await request()).room;
    if(state.supervisorState?.percent===100 && !state.supervisorState.running) break;
    await new Promise(resolve=>setTimeout(resolve,75));
  }
  const tasks=state.tasks.filter(t=>t.assistantItem);
  assert.deepEqual(calls[0],['worker-light','#83',true]);
  assert.equal(state.supervisorState.percent,100);
  const rows=state.lastRunDiagnostics?.feedbackResults;
  assert.equal(rows?.length,5);
  assert.equal(tasks.length,5);
  assert.equal(tasks[0].assigneeId,'worker-light');
  assert.equal(rows.every(r=>r.locked),!red);
  assert.equal(state.supervisorState.stage.includes('未通过'),red);
  assert.equal(state.messages.some(m=>m.text.includes('VERDICT: BLOCKED')),red);
  assert.equal(tasks[2].testResults['node --test item81.test.mjs'].exitCode,red?1:0);
  if(red) assert.ok(!rows.find(r=>r.id==='#81').locked);
  fs.rmSync(temp,{recursive:true,force:true});
});

test('only current, same-run review with matching test coverage replaces earlier successes',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-item-coverage-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'a.test.mjs');
  fs.writeFileSync(file,'export {};');
  const context={runId:'r',workspaceDir:dir,execCwd:dir,currentWorkspaceFingerprint:'new'};
  const check=(cmd,patch={},required=[])=>evaluateCollabTests([
    {...context,assistantItem:'#1',changedFiles:['a.js'],testResults:{'node --test a.test.mjs':{at:1,exitCode:0,workspaceFingerprint:'old'}}},
    {...context,isReviewTask:true,testResults:{[cmd]:{at:2,exitCode:0,workspaceFingerprint:'new',...patch}}}
  ],required,context).status;
  assert.equal(check('node --test'),'passed');
  assert.equal(check('node --test a.test.mjs b.test.mjs'),'passed');
  assert.equal(check('node --test b.test.mjs'),'not-run');
  assert.equal(check('node --test --test-only'),'not-run');
  assert.equal(check('node --test',{runId:'another'}),'not-run');
  assert.equal(check('node --test',{workspaceFingerprint:'old'}),'not-run');
  assert.equal(check('node --test',{},['node --test a.test.mjs']),'not-run');
  fs.unlinkSync(file);
  assert.equal(check('node --test'),'not-run');
});
