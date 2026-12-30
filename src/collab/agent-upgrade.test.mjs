import test from 'node:test';
import { specificRework, balanceIndependent, lessonDraft } from './agent-coordination.js';
import { memberExtensions } from './member-extensions.js';
import { runOpenAiToolLoop } from '../platform-collab-tools.js';
import { sharesQuotaPool,getMemberQuotaPoolKey } from '../platform-collab.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {executeCollabTool} from '../platform-collab-tools.js';
import {browserCheck} from './browser-check.js';

async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'ac agent-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
 return root;
}
test('atomic validation and scoped Git diff',async t=>{
 const workspaceDir=await fixture(t);
 const git=(...args)=>execFileSync('git',args,{cwd:workspaceDir,windowsHide:true});
 git('init','-q');
 const src='function foo() {}\r\nconst b=1;\r\n';
 const file=path.join(workspaceDir,'a.js');
 await fs.writeFile(file,src);
 git('add','a.js');git('-c','user.name=fixture','-c','user.email=a@example.invalid','commit','-qm','base');
 const tool=(name,args)=>executeCollabTool(name,{path:'a.js',...args},{workspaceDir});
 assert.equal(JSON.parse(await tool('goto_definition',{symbol:'foo'})).matches[0].column,10);
 const edit={target:'foo',replacement:'bar',additional_edits:[{target:'absent',replacement:'2'}]};
 assert.match(await tool('edit_file',edit),/未唯一/);
 assert.equal(await fs.readFile(file,'utf8'),src);
 edit.additional_edits[0].target='1';
 assert.match(await tool('edit_file',edit),/已更新/);
 assert.match(await tool('git_diff',{}),/bar/);
 assert.equal(await fs.readFile(file,'utf8'),src.replace('foo','bar').replace('1','2'));
});
test('Edge input, click, console, assertions, screenshot',async t=>{
 const root=await fixture(t),file=path.join(root,'demo.html');
 await fs.writeFile(file,'<input id="name"><button onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value;console.error(\'fixture-error\')">go</button><p></p>');
 const res=JSON.parse(await browserCheck(file,path.join(root,'.collab-scratch'),{width:360,actions:[
  {action:'fill',selector:'#name',value:'你好'},{action:'click',selector:'button'},{action:'assertText',selector:'p',value:'你好'}]}));
 assert.deepEqual(res.steps.map(s=>s.ok),[true,true,true]);
 assert.ok(res.errors.includes('fixture-error'));
 assert.equal(res.passed,false);
 assert.ok((await fs.stat(path.join(root,res.screenshot))).size>500);
});

test('same bot quota, independent assignment, path-specific rework',()=>{
 const workers=['a','b'].map(id=>({kind:'apibot',role:'worker',botId:id,id,name:id}));
 const alias={...workers[0],id:'alias'};
 assert.equal(sharesQuotaPool(workers[0],alias),true);
 assert.equal(getMemberQuotaPoolKey(workers[0]),getMemberQuotaPoolKey(alias));
 const tasks=['a','b'].map(id=>({id,assigneeId:'a',files:['src/'+id+'.js'],status:'pending'}));
 const plan=balanceIndependent(tasks,workers,()=>true,sharesQuotaPool);
 assert.equal(new Set(plan.map(t=>t.assigneeId)).size,2);
 const same=tasks.map(t=>({...t,files:['a.js']}));
 assert.deepEqual(balanceIndependent(same,workers,()=>true,sharesQuotaPool),same);
 const outputs=tasks.map(task=>({member:workers[0],task}));
 assert.deepEqual(specificRework('src/a.js 已通过\nsrc/b.js:8 缺失测试',outputs),[outputs[1]]);
});
test('only approved and verified jobs draft a lesson',()=>{
 const run={reviewPassed:true,runId:'r'};
 const tasks=[{status:'done',title:'验证界面',changedFiles:['ui/main.js'],testResults:{'node --test ui.test.js':{runId:'r',exitCode:0}}}];
 assert.match(lessonDraft(run,tasks),/ui\.test\.js/);
 assert.equal(lessonDraft({...run,failed:true},tasks),'');
 assert.equal(lessonDraft({...run,runId:'other'},tasks),'');
 assert.equal(lessonDraft({...run,reviewPassed:false},tasks),'');
});
test('research gated by specific consent and knowledge scoped to local room',async()=>{
 const member={kind:'apibot',id:'a',botId:'a',allowResearch:true,allowBrowser:true,allowKnowledge:true};
 const room={id:'r',permissionMode:'workspace',members:[member]};
 let allow=false,sent=0;
 const cfg={room,member,apiBots:{isLocalCollabModel:()=>true},permissionMode:'workspace',local:true,
  getKnowledge:()=>({search:opts=>{assert.equal(opts.targetType,'room');assert.equal(opts.targetId,'r');return {hits:[{text:'local record'}]};}}),
  approve:()=>allow?'approve':'reject',web:{webSearch:async()=>{sent++;return {results:[{title:'demo'}]};}}};
 const ext=memberExtensions(cfg);
 assert.ok(ext.names.has('browser_check'));
 assert.match(await ext.execute('room_knowledge',{query:'abc'}),/local record/);
 assert.match(await ext.execute('web_search',{query:'abc'}),/未授权/);
 assert.equal(sent,0);
 allow=true;
 assert.match(await ext.execute('web_search',{query:'abc'}),/demo/);
 assert.equal(sent,1);
 assert.equal(memberExtensions({...cfg,restricted:true}),null);
 assert.equal(memberExtensions({...cfg,local:false}),null);
 room.collaborators=[{}];
 assert.match(await ext.execute('room_knowledge',{query:'abc'}),/授权/);
 assert.equal(memberExtensions(cfg),null);
});
test('long loop recovers from two 502 responses without replaying writes',async t=>{
 const workspaceDir=await fixture(t);
 let n=0,writes=0;
 await runOpenAiToolLoop({workspaceDir,systemPrompt:'test',userPrompt:'test',onBeforeWrite:()=>writes++,
  invokeModel:async()=>{
   n++;
   if(n<=8)return {toolCalls:[{id:'a'+n,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:n+'.txt',content:'test'})}}]};
   if(n<=10)throw Object.assign(Error('busy'),{status:502});
   return {text:'已完成修改。'};
  }});
 assert.equal(n,11);
 assert.equal(writes,8);
});
test('duplicate call ids in one batch cannot double-write',async t=>{
 const workspaceDir=await fixture(t);
 const call={id:'same',type:'function',function:{name:'write_file',arguments:'{"path":"x","content":"bad"}'}};
 await assert.rejects(runOpenAiToolLoop({workspaceDir,systemPrompt:'test',userPrompt:'test',invokeModel:async()=>({toolCalls:[call,call]})}),/重复调用/);
 assert.deepEqual(await fs.readdir(workspaceDir),[]);
});

test('tool loop exposes only opted-in extensions, handles HTTP consent before sending data',async t=>{
 const workspaceDir=await fixture(t);
 const member={id:'p',kind:'http-openai',name:'测试员',allowResearch:true};
 const room={id:'r',members:[member],permissionMode:'workspace'};
 let n=0, approvals=0, executed=0;
 const extraTools=memberExtensions({member,room,local:true,permissionMode:'workspace',
   approve:info=>{assert.equal(info.kind,'web-once');approvals++;return approvals===1?'reject':'approve';},
   web:{webFetch:async()=>{executed++;return {body:'test receipt'};}}});
 await runOpenAiToolLoop({workspaceDir,systemPrompt:'test',userPrompt:'test',extraTools,
  invokeModel:async (m,o)=>{
   const names=o.tools.map(t=>t.function.name);
   assert.ok(names.includes('web_read')&&!names.includes('room_knowledge')&&!names.includes('browser_check'));
   if (++n<=2)return {toolCalls:[{id:'read'+n,type:'function',function:{name:'web_read',arguments:JSON.stringify({url:'https://example.invalid/test'})}}]};
   assert.match(m.at(-1).content,/test receipt/);
   return {text:'已完成测试。'};
  }});
 assert.equal(executed,1);
 assert.equal(approvals,2);
});

import {createWorkspaceWriteGuard} from '../platform-collab-tools.js';
test('batch edits protect permissions, preflight every file and preserve external changes',async t=>{
 const root=await fixture(t), names=['a.js','b.js'], paths=names.map(n=>path.join(root,n));
 for(const file of paths)await fs.writeFile(file,'one');
 const files=names.map(path=>({path,edits:[{target:'one',replacement:'two'}]}));
 const guard=createWorkspaceWriteGuard(), writes=[];
 const run=(extra={},options={})=>executeCollabTool('edit_files',{files,dryRun:false,...options},
  {workspaceDir:root,writeGuard:guard,actorName:'A',receipts:{write:(...args)=>writes.push(args)},...extra});
 const texts=()=>Promise.all(paths.map(p=>fs.readFile(p,'utf8')));
 for(const opts of [{permissionMode:'plan'},{permissionMode:'readonly'},{scratchWriteOnly:true},{planScopeGuard:{}},{taskAllowedFiles:['a.js']}])
   assert.match(await run(opts),/分工限制/);
 assert.match(await run({blockedWritePaths:['b.js']}),/并行队友/);
 assert.match(await run({},{dryRun:true}),/预检通过/);
 await fs.writeFile(paths[1],'wrong');
 assert.match(await run(),/工具执行失败/);
 assert.deepEqual(await texts(),['one','wrong']);
 await fs.writeFile(paths[1],'one');
 assert.match(await run({onBeforeWrite:async file=>{if(file===paths[1])await fs.writeFile(file,'external');}}),/已撤回/);
 assert.deepEqual(await texts(),['one','external']);
 assert.equal(writes.length,0);
 assert.deepEqual((await fs.readdir(root)).sort(),names);
 await fs.writeFile(paths[1],'one');
 assert.match(await run({actorName:'B'}),/已更新/);
 assert.deepEqual(await texts(),['two','two']);
 assert.equal(writes.length,2);
 assert.match(await run({},{files:names.map(path=>({path,edits:[{target:'two',replacement:'three'}]}))}),/冲突/);
 assert.deepEqual(await texts(),['two','two']);
});

test('Edge verifies form changes and rejects covered controls and blank output',async t=>{
 const root=await fixture(t),file=path.join(root,'ui.html');
 const inspect=async(html,actions)=>{
   await fs.writeFile(file,html);
   return JSON.parse(await browserCheck(file,path.join(root,'.collab-scratch'),{width:360,actions}));
 };
 const ok=await inspect('<select><option>A</option><option>B</option></select><input type=checkbox onchange="document.querySelector(\'p\').textContent=document.querySelector(\'select\').value"><p></p>',[
  {action:'select',selector:'select',value:'B'},{action:'check',selector:'input',value:'true'},{action:'assertVisible',selector:'p'},{action:'assertText',selector:'p',value:'B'}]);
 assert.equal(ok.passed,true);
 assert.equal(ok.visual.width,360);
 const hidden=await inspect('<button>go</button><div style="position:fixed;inset:0"></div>',[{action:'click',selector:'button'}]);
 assert.equal(hidden.steps[0].ok,false);
 const blank=await inspect('<body></body>',[]);
 assert.equal(blank.visual.uniform,true);
 assert.equal(blank.passed,false);
});

test('goto_definition follows one named alias but not outside workspace',async t=>{
 const root=await fixture(t),workspaceDir=path.join(root,'project');
 await fs.mkdir(workspaceDir);
 await fs.writeFile(path.join(root,'other.js'),'export const value=1;');
 await fs.writeFile(path.join(workspaceDir,'local.js'),'export const value=2;');
 const lookup=async spec=>{
   await fs.writeFile(path.join(workspaceDir,'a.js'),"import { value as alias } from '"+spec+"';");
   return JSON.parse(await executeCollabTool('goto_definition',{symbol:'alias',path:'a.js'},{workspaceDir})).matches;
 };
 assert.equal((await lookup('./local'))[0].path,'local.js');
 assert.deepEqual(await lookup('../other.js'),[]);
});

test('1000 tool operations with bounded context and a transient failure', {timeout:120000},async t=>{
 const workspaceDir=await fixture(t);
 let turn=0,written=0,peak=0,fault=false;
 const before=process.memoryUsage().heapUsed;
 let heap=before;
 const result=await runOpenAiToolLoop({workspaceDir,contextWindow:32000,systemPrompt:'test',userPrompt:'test',
   onBeforeWrite:()=>written++,
   invokeModel:async messages=>{
     peak=Math.max(peak,Buffer.byteLength(JSON.stringify(messages)));
     heap=Math.max(heap,process.memoryUsage().heapUsed);
     if(turn===125&&!fault){fault=true;throw Object.assign(Error('temporary'),{status:502});}
     if(turn===250)return {text:'完成。'};
     const n=turn++;
     return {toolCalls:Array.from({length:4},(_,i)=>{
       const file=n+'-'+(i%2)+'.txt';
       return {id:'call-'+n+'-'+i,type:'function',function:{name:i<2?'write_file':'read_file',
        arguments:JSON.stringify(i<2?{path:file,content:'file '+file+'\n'+'a'.repeat(1024)}:{path:file})}};
     })};
   }});
 t.diagnostic(JSON.stringify({peak,heapGrowth:heap-before,written,turn,fault}));
 assert.equal(result.toolCalls,1000);
 assert.equal(turn,250);
 assert.equal(written,500);
 assert.equal((await fs.readdir(workspaceDir)).filter(f=>f.endsWith('.txt')).length,500);
 assert.equal(peak<160000,true);
 assert.ok(heap-before<128*1024*1024);
});

import {preferIdle} from './agent-coordination.js';
test('prefer idle relays only within the same role and account pool constraints',()=>{
 const a={id:'a',pool:'p',role:'strong'},b={id:'b',pool:'q',role:'strong'},c={id:'c',pool:'s',role:'backup'};
 const busy=new Map([['x',{relayMember:{pool:'p'}}]]);
 assert.deepEqual(preferIdle([a,c,b],busy,null,m=>m.pool),[b,c,a]);
 assert.deepEqual(preferIdle([a,c],busy,null,m=>m.pool),[a,c]);
});
test('lesson facts require fresh proof on the specific task and omit sensitive lines',()=>{
 const run={reviewPassed:true,runId:'r'};
 const t={status:'done',title:'界面',changedFiles:['ui.js'],output:'根因：刷新覆盖了输入框\n修复方式：密码字段不得输出',testResults:{test:{runId:'r',exitCode:0}}};
 const draft=lessonDraft(run,[t,{...t,title:'无验收',testResults:{}}]);
 assert.match(draft,/刷新覆盖/);
 assert.doesNotMatch(draft,/密码|无验收/);
});

import {createPlanScopeGuard} from '../platform-collab-tools.js';
test('batch writes allowed only in intersection of plan and task',async t=>{
 const workspaceDir=await fixture(t),names=['a','b','c'];
 for(const file of names)await fs.writeFile(path.join(workspaceDir,file),'x');
 const run=(taskAllowedFiles,approvedFiles)=>executeCollabTool('edit_files',{dryRun:false,
  files:['a','b'].map(path=>({path,edits:[{target:'x',replacement:'y'}]}))},
  {workspaceDir,taskAllowedFiles,planScopeGuard:createPlanScopeGuard({workspaceDir,approvedFiles})});
 assert.match(await run(['a','c'],names),/批准范围/);
 assert.match(await run(names,['a','c']),/批准范围/);
 assert.match(await run(['a','b'],['a','b']),/已更新/);
 assert.equal(await fs.readFile(path.join(workspaceDir,'c'),'utf8'),'x');
});

test('relevant saved skill is discoverable beyond first twenty without reading its body into context',async t=>{
 const {createSkillRegistry}=await import('../platform-collab-hermes.js');
 const root=await fixture(t),registry=createSkillRegistry(root);
 for(let i=0;i<23;i++)registry.saveSkill({name:'misc-'+i,content:'ordinary'});
 registry.saveSkill({name:'z-last',description:'修复滚动回弹',content:'private body'});
 const block=registry.buildSkillIndexBlock(root,'处理滚动回弹');
 assert.match(block.text.split('\n')[0],/z-last/);
 assert.doesNotMatch(block.text,/private body/);
});
test('research consent expires when room drops permission during prompt',async()=>{
 const member={id:'a',kind:'apibot',botId:'a',allowResearch:true};
 const room={permissionMode:'workspace',members:[member]};
 let sent=false;
 const ext=memberExtensions({room,member,local:true,permissionMode:'workspace',
   approve:()=>{room.permissionMode='readonly';return 'approve';},web:{webSearch:()=>{sent=true;}}});
 assert.match(await ext.execute('web_search',{query:'demo'}),/未授权/);
 assert.equal(sent,false);
});

test('single file writes await checkpoint and preserve concurrent edits or cancellations',async t=>{
 const workspaceDir=await fixture(t),file=path.join(workspaceDir,'demo.txt');
 await fs.writeFile(file,'before');
 const edit=extra=>executeCollabTool('edit_file',{path:'demo.txt',target:'before',replacement:'after'},{workspaceDir,...extra});
 const controller=new AbortController();
 await edit({signal:controller.signal,onBeforeWrite:async()=>{await new Promise(r=>setImmediate(r));controller.abort();}});
 assert.equal(await fs.readFile(file,'utf8'),'before');
 assert.match(await edit({onBeforeWrite:async()=>fs.writeFile(file,'external change')}),/重新读取/);
 assert.equal(await fs.readFile(file,'utf8'),'external change');
 await fs.writeFile(file,Buffer.from([255,0,65]));
 assert.match(await edit(),/UTF-8/);
 assert.deepEqual(await fs.readFile(file),Buffer.from([255,0,65]));
 await fs.writeFile(file,'x'.repeat(5000));
 assert.match(await executeCollabTool('edit_file',{path:'demo.txt',target:'x',replacement:'a'.repeat(2000),replace_all:true},{workspaceDir}),/超过 8 MB/);
 assert.deepEqual(await fs.readdir(workspaceDir),['demo.txt']);
});
test('async checkpoint retains original bytes across repeated edits and deduplicates concurrent backups',async t=>{
 const {createCheckpointManager}=await import('../platform-collab-hermes.js');
 const root=await fixture(t),workspaceDir=path.join(root,'项目 space'),room={id:'local',workspaceDir};
 const cp=createCheckpointManager(path.join(root,'data'));
 await fs.mkdir(workspaceDir);
 const file=path.join(workspaceDir,'a.txt');
 await fs.writeFile(file,'original\r\n');
 const save=()=>cp.recordBeforeWrite(room,'r',workspaceDir,file);
 assert.deepEqual(await Promise.all([save(),save()]),[true,true]);
 assert.equal(room.checkpoints[0].files.length,1);
 for(const content of ['first','second'])
   assert.match(await executeCollabTool('write_file',{path:'a.txt',content},{workspaceDir,onBeforeWrite:save}),/已写入/);
 assert.equal(await fs.readFile(file,'utf8'),'second');
 assert.equal(cp.rollbackCheckpoint(room,'r').ok,true);
 assert.equal(await fs.readFile(file,'utf8'),'original\r\n');
});
