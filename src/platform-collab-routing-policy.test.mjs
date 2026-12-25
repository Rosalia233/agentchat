import test from 'node:test';
import assert from 'node:assert/strict';
import { requestsDirectLead, pinLeadTasks, feedbackReviewRows, rankFeedbackRework, routeStalledFeedback, resolveReviewReworkTargets } from './platform-collab.js';
const lead={role:'lead',name:'主控',id:'l',kind:'codex-cli'};
const member={role:'worker',name:'Codex',id:'w',kind:'http-openai',model:'flash'};
const reviewer={role:'reviewer',name:'Codex',id:'r'};
const batch=()=>[82,81,80,79].map(n=>({member,task:{title:'#'+n+' 修复',id:'t'+n,runId:'run',files:['app.js'],status:'error',hitCap:true,changedFiles:[]}}));
const pass={status:'done',hitCap:false,testResults:{'node --test x.test.js':{exitCode:0,runId:'run',workspaceFingerprint:'fp'}}};
test('direct lead instruction respects negatives and ignores quoted history',()=>{
 assert.ok(requestsDirectLead('派发\n目标：接续某任务。由主控直接承担核心代码实施，按顺序收尾。'));
 assert.ok(requestsDirectLead('主控亲自执行四项反馈'));
 assert.ok(!requestsDirectLead('不要让主控直接执行'));
 assert.ok(!requestsDirectLead('接力\n历史记录：主控直接执行'));
});
test('no silent reroute if lead unavailable, preserve completed tasks',()=>{
 assert.throws(()=>pinLeadTasks([],lead,false),/未转派/);
 const tasks=batch().map(o=>o.task); tasks[2].status='done';
 const pinned=pinLeadTasks(tasks,lead,true);
 assert.equal(pinned[2],tasks[2]);
 assert.ok(pinned.filter(t=>t.status!=='done').every(t=>t.pinnedLead && t.assigneeId==='l'));
});
test('rotate unresolved feedback even with duplicate member names and same files',()=>{
 const rows=feedbackReviewRows(batch(),'@Codex #82 可交付；#81/#80/#79 未实施',[{isRework:true,reworkOf:'t81'}],'fp');
 assert.equal(rows[0].status,'待核验');
 assert.ok(rows.slice(1).every(r=>r.defect));
 const rawTargets=rankFeedbackRework(rows);
 const result=resolveReviewReworkTargets({rawTargets,usedParallelWorkers:true,leadCanExecute:true,lead,roundReviewer:reviewer});
 assert.deepEqual(result.map(o=>o.task.id),['t80','t79']);
});
test('only passed, independently accepted current tests lock an item',()=>{
 const outputs=batch(); Object.assign(outputs[0].task,pass);
 const review='#82 已通过\n#81 需返工';
 const row=(fp='fp',txt=review)=>feedbackReviewRows(outputs,txt,[],fp)[0];
 assert.ok(row().locked); assert.ok(!row('new').locked);
 assert.ok(!row('fp','#82 不可交付').locked);
 outputs[0].task.requiredTests=['node --test missing.js'];assert.ok(!row().locked);
 outputs[0].task.requiredTests=[];outputs[0].task.runId='other';assert.ok(!row().locked);
});
test('latest rework evidence replaces the original failure only for its own item',()=>{
 const outputs=batch();
 const history=[{...outputs[2].task,...pass,id:'rw',isRework:true,reworkOf:'t80'}];
 const rows=feedbackReviewRows(outputs,'#80 已通过',history,'fp');
 assert.deepEqual(rows.filter(r=>r.locked).map(r=>r.id),['#80']);
 assert.ok(!rankFeedbackRework(rows).some(o=>o.task.id==='t80'));
});
test('do not reinterpret single or ambiguous tasks',()=>{
 const outputs=batch();assert.deepEqual(feedbackReviewRows(outputs.slice(0,1),''),[]);
 outputs[0].task.title='#82 #81';assert.deepEqual(feedbackReviewRows(outputs,''),[]);
});
test('stalls use a distinct enabled executor, never replay uncertain writes',()=>{
 const t=batch()[0];
 assert.equal(routeStalledFeedback(t,[reviewer,lead],reviewer).member,lead);
 assert.equal(routeStalledFeedback(t,[lead],reviewer,true).member,member);
 assert.equal(routeStalledFeedback(t,[],reviewer),null);
 t.task.pinnedLead=true;t.member=lead;assert.equal(routeStalledFeedback(t,[member],reviewer).member,lead);
 t.task.replayUnsafe=true;assert.equal(routeStalledFeedback(t,[lead],reviewer),null);
});