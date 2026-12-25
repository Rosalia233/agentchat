import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { LayeredMemoryStore } from '../src/platform-layered-memory.js';
import { fitMemoryContext, checkRequestBudget } from '../src/platform-context-budget.js';
const { LayeredMemoryStore: Before } = await import(pathToFileURL('C:/Users/Administrator/Desktop/记忆星网/phase1-backup/platform-layered-memory.js'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-phase1-'));
const ctx = { botId: 'fixture', ownerId: 'owner', chatId: 'owner-private' };
const entries = Array.from({ length: 3500 }, (_, i) => ({ id: `e${i}`, text: `项目${i}的独有编号是K${i}。` + '背景资料，保留原始证据。'.repeat(230), pinned: i < 30, createdAt: i + 1000 }));
const report = {};
let index, card;
try {
  for (const [name, Store] of [['before', Before], ['after', LayeredMemoryStore]]) {
    const dir = path.join(root, name), store = new Store(dir);
    let t = performance.now(); store.reconcile(entries, ctx);
    const reconcileMs = performance.now() - t;
    const file = path.join(dir, 'memory-index.json');
    const original = fs.readFileSync(file, 'utf8');
    card = store.search('项目3499', ctx).cards.find(c => c.detail_ref.source_id === 'e3499');
    const samples = [];
    for (let i = 0; i < 9; i++) {
      t = performance.now();
      for (let j = 0; j < 3; j++) store.read(card.id, ctx);
      samples.push(performance.now() - t);
    }
    samples.sort((a,b) => a-b);
    report[name] = { cards: entries.length, sourceBytes: Buffer.byteLength(JSON.stringify(entries)), reconcileMs: Math.round(reconcileMs), threeReadsP50Ms: +samples[4].toFixed(2), threeReadsP95Ms: +samples[8].toFixed(2), indexChangedByReads: fs.readFileSync(file, 'utf8') !== original };
    if (name === 'after') {
      assert.equal(fs.readFileSync(file, 'utf8'), original, 'reads must not rewrite evidence index');
      assert.equal(store.manageRead(card.id, ctx).card.effective_use_count, 27);
      await store.flushUsage();
      const reopened = new Store(dir); reopened.reconcile(entries, ctx);
      assert.equal(reopened.manageRead(card.id, ctx).card.effective_use_count, 27);
      const recall = store.recall('独有编号是什么？', ctx, { budgetChars: 1200, limit: 2 });
      assert.ok(recall.trace.budget.used <= 1200, 'protected cards obey hard character budget');
      assert.ok(recall.memories.length <= 2);
      assert.throws(() => store.read(card.id, { ...ctx, ownerId: 'other' }));
      store.managePatch(card.id, ctx, { correction: '编号已修改为NEW' });
      const current = store.search('编号NEW', ctx);
      assert.ok(current.cards.some(m => m.summary === '编号已修改为NEW'));
      await reopened.flushUsage();
      index = store;
    }
  }
  const bot = { maxTokens: 128, contextWindowTokens: 12000 };
  const memories = Array.from({length:10},(_,i)=>({text:`证据${i}:`+'记忆'.repeat(500)}));
  const history = Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',content:'旧话题'.repeat(150)}));
  const parts = ['', '固定规则', '', '资料\n'+memories.map(m=>m.text).join('\n')];
  const fitted = fitMemoryContext(bot, parts, memories, history, '当前问题');
  parts[3]=fitted.memoryPart;
  checkRequestBudget(bot,[{role:'system',content:parts.filter(Boolean).join('\n\n')},...fitted.history,{role:'user',content:'当前问题'}]);
  assert.ok(fitted.history.length < history.length);
  assert.ok(!fitted.history.length || fitted.history[0].role==='user');
  assert.throws(()=>checkRequestBudget(bot,[{role:'tool',content:'x'.repeat(20000)}]));
  assert.throws(()=>fitMemoryContext(bot,['','x'.repeat(20000),'',''],[],[],'hi'));
  report.contextBudget = fitted.trace;
  fs.writeFileSync(new URL('./phase1-benchmark.json', import.meta.url),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
  console.log('PASS phase1: durable batched usage, no index rewrite, protection budgets, owner isolation, corrections, complete history turns and oversized tool rejection');
} finally { if(index) await index.flushUsage(); fs.rmSync(root,{recursive:true,force:true}); }
