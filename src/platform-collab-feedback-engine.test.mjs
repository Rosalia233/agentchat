import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { routePlannedTasks, groupPlannedTasksForExecution, resolveHostNodeTestArgs, evaluateCollabTests } from './platform-collab.js';
import { runHostRepoTestAsync } from './collab/host-test-runner.js';
import { runOpenAiToolLoop } from './platform-collab-tools.js';

test('different numbered feedback remains separate and ordered despite overlapping files',()=>{
 const members=[{id:'w',role:'worker',kind:'custom-cli',name:'dev'}];
 const plan=[82,81,80,79].map((x,i)=>({title:'#'+x+' repair',id:'t'+i,files:['src/app.js'],instruction:'test instruction',dependsOn:i?[i-1]:[],requiredTests:['test'+x]}));
 const tasks=routePlannedTasks(plan,members,Date.now(),{coupled:true,coalesceSameCliWrites:true});
 assert.deepEqual(tasks.map(t=>t.requiredTests),plan.map(t=>t.requiredTests));
 assert.deepEqual(tasks[1].dependsOn,['t0']);
 const groups=groupPlannedTasksForExecution(tasks,members);
 assert.equal(groups.length,1);
 assert.deepEqual(groups[0].map(x=>x.task.id),['t0','t1','t2','t3']);
});
test('host verifies src tests, rejects non-tests and traversal, and preserves failures',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-gate-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'src'));fs.writeFileSync(path.join(dir,'package.json'),'{}');
 const file='src/demo.test.mjs', command='node --test '+file;
 const run=()=>runHostRepoTestAsync(dir,[],{changedFiles:[file],resolveNodeArgs:resolveHostNodeTestArgs});
 fs.writeFileSync(path.join(dir,file),"import test from 'node:test';test('ok',()=>{})");
 const result=await run();assert.equal(result.command,command);assert.equal(result.countsAsStandardPass,true);
 for(const bad of ['../src/demo.test.mjs','src/../src/demo.test.mjs','src/demo.test.mjs;echo','--help','src/other.js'])assert.equal(resolveHostNodeTestArgs(dir,'node --test '+bad),null);
 fs.writeFileSync(path.join(dir,file),"throw Error('broken')");
 assert.notEqual((await run()).exitCode,0);
 const record={changedFiles:[file],testResults:{[command]:{exitCode:0,stale:true}}};
 assert.notEqual(evaluateCollabTests([record],[command]).status,'passed');
});
test('read-only spin can hand off, uncertain command must not be replayed',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-spin-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(const risky of [false,true]){
  let i=0;
  await assert.rejects(runOpenAiToolLoop({systemPrompt:'s',userPrompt:'u',workspaceDir:dir,maxZeroWriteSteps:3,hardMaxSteps:9,permissionMode:'full',
   invokeModel:async()=>({toolCalls:[{id:'x'+(++i),type:'function',function:risky&&i===1?{name:'run_command',arguments:JSON.stringify({command:'node -e "console.log(1)"'})}:{name:'list_dir',arguments:JSON.stringify({path:'.',i})}}]})}),
   e=>e.isZeroWriteSpin===true&&e.collabSideEffectsPossible===risky);
 }
});