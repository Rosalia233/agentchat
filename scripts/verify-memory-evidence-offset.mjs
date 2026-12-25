import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {LayeredMemoryStore} from '../src/platform-layered-memory.js';import {executeMemoryTool} from '../src/platform-memory-tools.js';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'memory-evidence-offset-'));
const ctx={botId:'fixture',ownerId:'fixture',chatId:'owner-private'};const store=new LayeredMemoryStore(root);
try{
 store.reconcile([{id:'late',text:'资料目录已经整理。'.repeat(2000)+'蓝鲸档案备用钥匙放在橡木柜第三层。',createdAt:1000},{id:'old',text:'项目开放时间是午夜十二点。',valid_to:1000},{id:'new',text:'项目开放时间目前是周四。',valid_from:1000}],ctx);
 const access={store,ctx,calls:0,chars:0,trace:{expanded:[]}};
 const search=JSON.parse(executeMemoryTool(access,'search_memory',{query:'蓝鲸档案备用钥匙'}));const card=search.cards.find(c=>c.id===store.search('蓝鲸档案备用钥匙',ctx).cards[0].id);
 assert.ok(card.suggested_read_offset>10000);
 const page=JSON.parse(executeMemoryTool(access,'read_memory',{id:card.id}));assert.ok(page.text.includes('橡木柜第三层'));assert.equal(page.offset,card.suggested_read_offset);
 const head=JSON.parse(executeMemoryTool(access,'read_memory',{id:card.id,offset:0}));assert.equal(head.offset,0);assert.ok(!head.text.includes('橡木柜第三层'));
 for(const q of ['项目目前有效的开放时间是什么？','项目当前生效的时间是什么？','项目现在开放时间是什么？']){const r=store.recall(q,ctx);assert.ok(!r.memories.some(m=>m.id==='old'));assert.ok(r.memories.some(m=>m.id==='new'));}
 assert.ok(store.recall('过去的开放时间是什么？',ctx).memories.some(m=>m.id==='old'));
 console.log('PASS quality boundaries: late search offset, omitted/explicit read offsets, current validity and explicit historical read');
}finally{await store.flushUsage();fs.rmSync(root,{recursive:true,force:true});}
