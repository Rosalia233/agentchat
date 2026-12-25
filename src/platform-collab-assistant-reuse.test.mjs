import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assistantFeedbackItems, confirmedDispatch, reuseFeedbackPlan, restoreExecutionTasks,
  groupPlannedTasksForExecution, incompleteExecution, resolveEffectiveReviewReworkRounds,
  priorFeedbackFindings, rankFeedbackRework, routeStalledFeedback, createCollabRoutes } from './platform-collab.js';
import { runOpenAiToolLoop } from './platform-collab-tools.js';

const ids=['#83','#82','#81','#80','#79'];
const proposal={title:'修复反馈 #83～#79（共5项）',goal:'核验编号反馈',acceptance:ids.map(i=>i+'：修复并单测').join('。'),dispatchedRunId:'r1'};
const previous=[{id:'old',status:'done',output:'## 最终判定：本轮未完成，仍为半成品'},
  {isReviewTask:true,status:'error',output:'缺少测试，请补齐'},
  {isRework:true,reworkOf:'old',status:'running'}];
const members=[{id:'w',role:'worker-strong',name:'Worker',kind:'apibot'}];

test('legacy paused dispatch resolves by exact run, retains review evidence and runs serially',()=>{
  const room={ownerId:'owner',assistantThreads:{owner:{proposals:{p:proposal}}}};
  assert.equal(confirmedDispatch(room,null,{originalRunId:'r1'}),proposal);
  assert.equal(confirmedDispatch(room,null,{originalRunId:'r2'}),undefined);
  for(const snapshot of [[],previous]){
    const tasks=reuseFeedbackPlan({proposal,members,previous:snapshot});
    assert.deepEqual(tasks.map(t=>t.assistantItem),ids);
    assert.ok(tasks.every(t=>t.status==='pending' && t.assigneeId==='w'));
    assert.deepEqual(groupPlannedTasksForExecution(tasks,members).map(g=>g.map(o=>o.task.assistantItem)),[ids]);
    if(snapshot.length) assert.ok(tasks[0].resumeEvidence.includes(previous[1].output));
    assert.deepEqual(reuseFeedbackPlan({proposal,members,previous:tasks}),[]);
  }
});
test('ambiguous, incomplete or duplicated numbering falls back to planning',()=>{
  for(const acceptance of ['#83：修复。#79：修复','#83：修复。#83：修复',proposal.acceptance+'。#79：重复','无编号','']) {
    assert.deepEqual(assistantFeedbackItems({...proposal,acceptance}),[]);
  }
  assert.deepEqual(reuseFeedbackPlan({proposal,members,previous:[{...previous[0],replayUnsafe:true}]}),[]);
});
test('resume preserves completed work and latest repairs only, no review tasks replayed',()=>{
  const restored=restoreExecutionTasks([...previous,{id:'done',status:'done',output:'通过'},
    {id:'new',status:'done',hitReadLoopBreaker:true,output:'partial'},
    {id:'fixed',status:'error'},{isRework:true,reworkOf:'fixed',status:'done',output:'修复通过'}]);
  assert.deepEqual(restored.map(t=>t.status),['pending','done','pending','done']);
  assert.equal(restored[3].output,'修复通过');
  assert.equal(restored[2].hitReadLoopBreaker,false);
  assert.equal(incompleteExecution({output:'本轮未完成'}),true);
  assert.equal(incompleteExecution({output:'已通过，没有未完成项'}),false);
  assert.equal(incompleteExecution({isReviewTask:true,output:'VERDICT: REWORK'}),false);
});
test('numbered rework retains configured rounds, excludes locked results',()=>{
  for(const n of [0,1,2,4]) assert.equal(resolveEffectiveReviewReworkRounds({
    room:{maxReviewReworkRounds:n},initialReviewDecision:{mode:'diff-only'},numberedCount:5}),n);
  const rows=ids.map((id,i)=>({locked:!i,task:{},original:{task:{id}}}));
  assert.deepEqual(rankFeedbackRework(rows,3).map(t=>t.task.id),ids.slice(1,4));
});
async function reads(t,starts) {
  const workspaceDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-read-'));
  t.after(()=>fs.rmSync(workspaceDir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(workspaceDir,'a.txt'),'line\n'.repeat(1200));
  let i=0;
  return runOpenAiToolLoop({systemPrompt:'sys',userPrompt:'test',workspaceDir,maxSameFileReads:1,
    hardMaxSteps:22,finalizeOnStepCap:true,invokeModel:async (msgs,opts)=>{
      if(opts?.tools===null || i>=starts.length) return {text:'finished test'};
      const startLine=starts[i++];
      return {toolCalls:[{id:'read'+i,type:'function',function:{name:'read_file',
        arguments:JSON.stringify({path:'a.txt',startLine,endLine:startLine+12})}}]};
    }});
}
test('different ranges and real progress do not accumulate four strikes',async t=>{
  const result=await reads(t,[1,1,1,101,201,301,301,301,401,501,601]);
  assert.equal(Boolean(result.hitReadLoopBreaker),false);
  assert.equal(result.toolCalls,11);
});
test('same range still terminates and passes the hard cap signal',async t=>{
  const result=await reads(t,[1,1,1,1,1,1,1,1]);
  assert.equal(result.hitReadLoopBreaker,true);
  assert.equal(result.hitCap,true);
});
for (const scenario of ['handoff','resume','dispatch']) test(scenario==='dispatch'?'confirmed replacement dispatch carries only findings and avoids stalled worker':scenario==='handoff' ? 'resume API hands inspection-only stall to second worker once' :
  'resume API uses worker directly, counts partial work as failed, continues remaining feedback',async t=>{
  const handoff=scenario==="handoff", dispatch=scenario==="dispatch";
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-reuse-'));
  const workspaceDir=path.join(temp,'ws');
  fs.mkdirSync(workspaceDir);
  fs.mkdirSync(path.join(temp,'collab'));
  const owner={id:'fixture-owner',displayName:'Owner'};
  const bots=['lead','worker','reviewer',...(handoff||dispatch?['worker-light']:[])].map(role=>({id:role,name:role,model:'fixture',apiType:'openai',enabled:true}));
  const room={id:'fixture',ownerId:owner.id,name:'Fixture',workspaceDir,permissionMode:'workspace',
    mode:'orchestrated',enableReview:true,useWorktree:false,maxReviewReworkRounds:0,taskRouting:'single-exec',
    members:bots.map(b=>({id:b.id,kind:'apibot',role:b.name,botId:b.id,name:b.name,enabled:true,enableTools:true})),
    tasks:previous,messages:[],assistantThreads:{[owner.id]:{proposals:{p:proposal},messages:[]}},
    pausedRun:{originalRunId:'r1',mode:'orchestrated',prompt:'修复五项反馈并验证',tasks:previous,pausedAt:Date.now()}};
  if(dispatch){
    room.assistantThreads[owner.id].proposals.p={...proposal,id:'p',status:'pending',dispatchedRunId:'',constraints:[],filesHint:[],forceFullWorkflow:true};
    room.pausedRun.tasks=ids.map(assistantItem=>({workspaceDir,assistantItem,assigneeId:'worker',output:'prior-observation',
      status:assistantItem==='#83'?'error':'pending',replayUnsafe:assistantItem==='#83'}));
  }
  fs.writeFileSync(path.join(temp,'collab','rooms.json'),JSON.stringify([room]));
  const calls=[];
  const apiBots={list:()=>bots,get:(...args)=>bots.find(b=>args.includes(b.id))||bots[1],
    callRaw:async (_owner,bot,messages)=>{
      const item=JSON.stringify(messages).match(/仅处理 (#\d+)/)?.[1];
      calls.push([bot?.id||bot,item,JSON.stringify(messages).includes('prior-observation')]);
      if(handoff && item==='#83' && (bot?.id||bot)==='worker') {
        if(messages.some(m=>m.role==='tool')) return {text:'本轮未完成，已核对文件列表，缺少入口。'};
        return {toolCalls:[{type:'function',id:'read-dir',function:{name:'list_dir',arguments:'{"path":"."}'}}]};
      }
      if(item && !messages.some(m=>m.role==='tool')) return {toolCalls:[{type:'function',id:'write'+calls.length,
        function:{name:'write_file',arguments:JSON.stringify({path:'item'+item.slice(1)+'.js',content:'export const item = '+item.slice(1)+';\n'})}}]};
      return {text:item ? (!handoff && item==='#83'?'本轮未完成，仍需修复':'已写入并核对本项修改。') : 'VERDICT: REWORK\n缺少验证，请补充测试。'};
    }};
  const route=createCollabRoutes({dataDir:temp,apiBots,isLocal:true,body:async req=>req.input,
    json:(res,status,payload)=>Object.assign(res,{status,payload})});
  async function request(action=''){
    const req={method:action?'POST':'GET',headers:{},socket:{remoteAddress:'127.0.0.1'},input:dispatch?{proposalId:'p',forceFullWorkflow:true}:{}};
    const res={writeHead(code){this.status=code},end(text){this.payload=JSON.parse(text)}};
    await route(req,res,new URL('http://127.0.0.1/api/collab/rooms/fixture'+action),owner);
    assert.ok(res.status<400,JSON.stringify(res.payload).slice(0,300));
    return res.payload;
  }
  await request(dispatch?'/assistant-dispatch':'/resume');
  let state;
  for(let i=0;i<600;i++){
    state=(await request()).room;
    if(state.supervisorState?.percent===100 && !state.supervisorState.running) break;
    await new Promise(resolve=>setTimeout(resolve,75));
  }
  const tasks=state.tasks.filter(t=>t.assistantItem);
  assert.deepEqual(calls[0],[dispatch?'worker-light':'worker','#83',dispatch]);
  assert.ok(calls.findIndex(c=>c[0]==='reviewer') > calls.findIndex(c=>c[1]==='#79'));
  assert.ok(calls.findIndex(c=>c[0]==='lead') > calls.findIndex(c=>c[0]==='reviewer'));
  if(handoff) {
    assert.equal(tasks[0].assigneeId,'worker-light',JSON.stringify([calls,tasks[0].output?.slice(0,300),tasks[0].replayUnsafe]));
    assert.ok(!tasks[0].replayUnsafe);
    assert.ok(fs.existsSync(path.join(workspaceDir,'item83.js')));
    assert.equal(tasks[0].testResults && tasks[0].incompleteExecution,false);
  }
  assert.deepEqual(tasks.map(t=>t.status),[handoff?'done':'error','done','done','done','done']);
  assert.deepEqual(tasks.map(t=>t.assistantItem),ids);
  assert.equal(state.supervisorState?.percent,100);
  fs.rmSync(temp,{recursive:true,force:true});
});
test('interrupted strong worker passes only the affected item to an independent executor',()=>{
  const member={id:'w',role:'worker-strong',kind:'http-openai',model:'fixture'};
  const lead={id:'l',role:'lead',kind:'codex-cli'};
  const target={member,task:{assistantItem:'#83',status:'error',hitReadLoopBreaker:true,changedFiles:['a.js']}};
  assert.equal(routeStalledFeedback(target,[lead],{}).member,lead);
  assert.equal(routeStalledFeedback(target,[lead],{},true).member,member);
  target.task.replayUnsafe=true;
  assert.equal(routeStalledFeedback(target,[lead],{}),null);
});

test('new dispatch uses prior hints only in the same workspace, without replaying unsafe tasks',()=>{
  const workspaceDir=process.cwd();
  const snapshot={tasks:ids.map(assistantItem=>({assistantItem,workspaceDir:process.platform==='win32'?workspaceDir.toLowerCase():workspaceDir,
    status:assistantItem==='#83'?'error':'pending',assigneeId:'w',output:'缺口',replayUnsafe:true}))};
  const findings=priorFeedbackFindings(snapshot,proposal,workspaceDir);
  assert.equal(findings.length,1);
  assert.deepEqual(priorFeedbackFindings(snapshot,proposal,path.dirname(workspaceDir)),[]);
  const pool=[...members,{id:'b',role:'worker-light',name:'B'}];
  const tasks=reuseFeedbackPlan({proposal,findings,members:pool});
  assert.equal(tasks[0].assigneeId,'b');
  assert.match(tasks[0].resumeEvidence,/缺口/);
  assert.ok(!tasks[1].resumeEvidence && tasks.some(t=>t.assigneeId==='w'));
  assert.equal(groupPlannedTasksForExecution(tasks,pool).length,1);
  assert.ok(tasks.every(t=>t.status==='pending' && !t.replayUnsafe));
});
test('feedback focus nudges without interrupting and never marks a command as inspection only',async t=>{
  const workspaceDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-focus-'));
  t.after(()=>fs.rmSync(workspaceDir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(workspaceDir,'fixture.txt'),'a line\n'.repeat(12));
  let turn=0,nudged=false;
  const result=await runOpenAiToolLoop({systemPrompt:'sys',userPrompt:'test',workspaceDir,feedbackFocus:true,
    invokeModel:async messages=>{
      if(messages.some(m=>m.role==='tool' && String(m.content).includes('[本项进度]'))) nudged=true;
      if(++turn>7) return {text:'end'};
      return {toolCalls:[{type:'function',id:'call'+turn,function:turn===7
        ?{name:'run_command',arguments:JSON.stringify({command:'node --version'})}
        :{name:'read_file',arguments:JSON.stringify({path:'fixture.txt',startLine:turn})}}]};
    }});
  assert.equal(nudged,true);
  assert.equal(result.inspectedOnly,false);
});
