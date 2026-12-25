import test from 'node:test';
import assert from 'node:assert/strict';
import {assistantFeedbackItems,reuseFeedbackPlan,groupPlannedTasksForExecution} from './platform-collab.js';
const ids=['#83','#82','#81','#80','#79'];
const base=ids.map(id=>id+'：逐项验证').join('。');
const make=s=>({title:'线上反馈 #83～#79',goal:'逐项交付',acceptance:base+s});
test('delivery list does not collapse independent feedback tasks',()=>{
 const proposal=make('。最终交付：严格按 '+ids.join('、')+' 分别列出验证记录。');
 const items=assistantFeedbackItems(proposal);
 assert.deepEqual(items.map(x=>x.id),ids);
 assert.equal(items.at(-1).acceptance,'逐项验证');
 const members=[{id:'a',role:'worker-strong'},{id:'b',role:'worker-light'}];
 const plan=reuseFeedbackPlan({proposal,members});
 assert.equal(plan.length,5);
 assert.equal(new Set(plan.map(t=>t.assigneeId)).size,2);
 assert.equal(groupPlannedTasksForExecution(plan,members).length,1);
});
test('unknown, duplicate and cross-item requirements still require planning',()=>{
 for(const extra of ['。最终交付：#83、#82、#81、#80、#79、#78','。#83：重复','需要 #82 支持。最终交付：'+ids.join('、'),'。最终交付：只修 #82'])assert.deepEqual(assistantFeedbackItems(make(extra)),[]);
});
import {directFailureReason} from './platform-collab.js';
test('direct execution cannot claim completion after an empty delivery or failed review',()=>{
 const ok={status:'done'};
 assert.equal(directFailureReason([ok],true,false),'');
 assert.ok(directFailureReason([{status:'error'}],null,false));
 assert.ok(directFailureReason([ok],false,false));
 assert.ok(directFailureReason([ok,{status:'cancelled'}],null,false));
 assert.ok(directFailureReason([ok],true,true));
});
