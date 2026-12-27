import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createKnowledgeHub } from './knowledge-hub.js';
import { extractPdf } from './pdf-text.js';
import { createComputeHub } from '../comfy-studio/compute-hub.js';
import { createComfyStudioManager } from '../comfy-studio/studio-manager.js';

function fixture(t, opts = {}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-rag-'));
  const hub=createKnowledgeHub({dataDir,usePdfConverter:false,...opts});
  t.after(()=>{ hub.dispose(); fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:5}); });
  return {dataDir,hub};
}
const pdf = (s, compressed=false, flags='') => {
  const blob=compressed?deflateSync(s):Buffer.from(s);
  return Buffer.concat([Buffer.from('%PDF-1.5\n%\x00\n1 0 obj\n<< /Length '+blob.length+(compressed?' /Filter /FlateDecode':'')+' '+flags+' >>\nstream\n'),blob,Buffer.from('\nendstream\nendobj\n%%EOF')]);
};

test('PDF literal escapes, UTF16, arrays, Flate, encrypted, scanned and invalid files', async t=>{
  const {dataDir,hub}=fixture(t);
  const {kb}=hub.createKb({name:'library'});
  const dir=path.join(dataDir,'文档 空格');
  fs.mkdirSync(dir);
  const docs = {
    'raw.pdf':pdf('BT /F1 12 Tf (moonlight \\(lake\\) \\101) Tj ET (not indexed)'),
    'zip.pdf':pdf('BT [(alpha) 15 (beta)] TJ <FEFF4E16754C> Tj ET',true),
    'locked.pdf':pdf('BT (sensitive) Tj ET',false,'/Encrypt 2 0 R'),
    'scan.pdf':pdf('BT (falsepositive) Tj ET',false,'/Subtype /Image'),
    'bad.pdf':Buffer.from('bad'),
  };
  for(const [file,bytes] of Object.entries(docs)) fs.writeFileSync(path.join(dir,file),bytes);
  assert.match((await extractPdf(docs['raw.pdf'],{useConverter:false})).text,/moonlight \(lake\) A/);
  hub.addSource({kbId:kb.id,targetPath:dir});
  const {stats}=await hub.reindexKb(kb.id);
  assert.equal(stats.fileCount,2);
  assert.equal(stats.skippedCount,3);
  for (const word of ['加密','扫描','无效']) assert.ok(stats.skippedReasons.some(s=>s.includes(word)));
  assert.match(hub.search({query:'alphabeta',minScore:0}).hits[0].text,/世界/);
  assert.equal(hub.search({query:'falsepositive sensitive indexed',minScore:0}).hits.length,0);
  assert.ok(!JSON.stringify(hub.getOverview().logs).includes('moonlight'));
  hub.updateKb({id:kb.id,includePdf:false});
  assert.equal((await hub.reindexKb(kb.id)).stats.fileCount,0);
});

test('single-note room matches exact short queries, respects explicit threshold and excludes unrelated terms',async t=>{
  const {hub}=fixture(t);
  const {kb}=hub.createKb({name:'fixture'});
  hub.addSource({kbId:kb.id,kind:'note',content:'forest meadow aurora'});
  await hub.reindexKb(kb.id);
  const scope={targetType:'room',targetId:'a'};
  hub.setBindings({...scope,kbIds:[kb.id]});
  for (const query of ['forest','forest meadow']) assert.equal((await hub.searchHybrid({...scope,query})).hits.length,1);
  assert.equal(hub.search({...scope,query:'forest',minScore:0.65}).hits.length,0);
  assert.equal(hub.search({...scope,query:'mountain'}).hits.length,0);
});

async function vectorServer(t) {
  const routes=[];
  const server=http.createServer(async(req,res)=>{
    let raw=''; for await(const part of req) raw+=part;
    const body=JSON.parse(raw);
    const text=body.prompt||body.content;
    routes.push(req.url);
    if(text==='redirect') {res.writeHead(302,{location:'/outside'});res.end();return;}
    const embedding = /ocean|reef/.test(text)?[1,0]:[0,1];
    res.end(JSON.stringify(req.url==='/embedding'?[{embedding:[embedding]}]:{embedding}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const close=async()=>{ if(server.listening) {server.closeAllConnections();await new Promise(r=>server.close(r));} };
  t.after(close);
  return {endpoint:'http://127.0.0.1:'+server.address().port,routes,close};
}
for(const provider of ['ollama','llama']) test(provider+' RRF, semantic retrieval on restart, redirect blocked and offline BM25',async t=>{
  const {hub,dataDir}=fixture(t);
  const {endpoint,routes,close}=await vectorServer(t);
  const {kb}=hub.createKb({name:'x',embedding:{provider,endpoint,model:'test'}});
  for(const content of ['island coral reef','island mountains']) hub.addSource({kbId:kb.id,kind:'note',content});
  assert.equal((await hub.reindexKb(kb.id)).stats.matchMode,'rrf');
  const second=createKnowledgeHub({dataDir});
  t.after(()=>second.dispose());
  const result=await second.searchHybrid({query:'ocean',kbIds:[kb.id]});
  assert.equal(result.matchMode,'rrf');
  assert.equal(result.hits.length,1);
  assert.match(result.hits[0].text,/reef/);
  const both=await second.searchHybrid({query:'ocean island',minScore:0});
  assert.equal(both.hits.length,2);
  assert.ok(both.hits[0].score>both.hits[1].score && both.hits[0].text.includes('reef'));
  assert.equal((await second.searchHybrid({query:'redirect'})).matchMode,'bm25');
  assert.ok(routes.length>=5 && routes.every(s=>s===(provider==='ollama'?'/api/embeddings':'/embedding')));
  await close();
  const opts={query:'reef',minScore:0};
  assert.deepEqual(await second.searchHybrid(opts),second.search(opts));
  assert.equal((await second.reindexKb(kb.id)).stats.matchMode,'bm25');
  assert.deepEqual(await second.searchHybrid(opts),second.search(opts));
});

test('loopback only, disabled mode never calls a model, malformed vectors fall back', async t=>{
  let count=0;
  const {hub}=fixture(t,{fetchImpl:async()=>{count++;return {ok:true,json:async()=>({embedding:[0,0]})};}});
  const {kb}=hub.createKb({name:'kb'});
  for (const endpoint of ['https://untrusted.invalid','http://127.0.0.1@invalid.example','http://127.0.0.1/foo','http://u@localhost/embedding','file:///etc'])
    assert.throws(()=>hub.updateKb({id:kb.id,embedding:{provider:'llama',endpoint}}));
  hub.addSource({kbId:kb.id,kind:'note',content:'word word word'});
  await hub.reindexKb(kb.id);
  await hub.searchHybrid({query:'test'});
  assert.equal(count,0);
  hub.updateKb({id:kb.id,embedding:{provider:'llama',endpoint:'http://[::1]'}});
  assert.equal((await hub.reindexKb(kb.id)).stats.matchMode,'bm25');
  assert.equal(count,1);
});

test('room retrieval intersects grants, blocks incomplete scope, fleet keeps room and group isolated',async t=>{
  const {hub,dataDir}=fixture(t);
  const captures=[];
  const compute=createComputeHub({dataDir,getKnowledgeHub:()=>hub,fetchImpl:async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    captures.push(JSON.parse(opts.body).messages.at(-1).content);
    return {ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})};
  }});
  try {
    for(const [id,port] of [['a',31001],['b',31002]]) await compute.upsertFleetSlot({id,name:id,engine:'llama',port,selectedModel:'x.gguf'});
    const sq=await compute.manageFleetSquad({action:'fuse',name:'local',sourceSlotId:'a',targetSlotId:'b'});
    const groupId=sq.group?.id || sq.fleetSquads[0].id;
    const ids=[];
    for(const key of ['roomA','roomB','group']){
      const {kb}=hub.createKb({name:key});ids.push(kb.id);
      hub.addSource({kbId:kb.id,kind:'note',content:'common lighthouse signal '+key});
      await hub.reindexKb(kb.id);
      hub.setBindings({targetType:key==='group'?'group':'room',targetId:key==='group'?groupId:key,kbIds:[kb.id]});
    }
    const query='common lighthouse signal';
    assert.throws(()=>hub.setBindings({targetType:'bad',targetId:'wrong',kbIds:ids}));
    for(const targetId of ['', 'unknown','roomA','__proto__']) assert.equal((await hub.searchHybrid({query,targetType:'room',targetId,kbIds:[ids[1]]})).hits.length,0);
    for(const roomId of ['roomA','roomB','','absent']){
      const res=await compute.executeFleetGroupChat({groupId,messages:[{role:'user',content:query}],roomId:'roomB'}, {roomId});
      assert.deepEqual((res.x_kb_sources||[]).map(x=>x.kbName),roomId==='absent'?[]:[roomId||'group']);
      assert.ok(captures.at(-1)?.includes('roomB')===(roomId==='roomB'));
    }
  } finally {await compute.dispose();}
});

test('extension routes check local owner on listing, binding, search and inference',async t=>{
  const {dataDir}=fixture(t);
  const app=createComfyStudioManager({dataDir,listKnowledgeRooms:uid=>[{id:'room-'+uid,name:'room'}]});
  try {
    const request=async (uid,action,input,headers={})=>{
      const res={setHeader(){}};
      const url=new URL('http://localhost/api/collab/comfy/'+action);
      await app.handleRoute({method:input?'POST':'GET',headers},res,url,uid,{
        isLocal:true,body:async()=>input,json:(r,status,payload)=>Object.assign(r,{status,payload})});
      return res;
    };
    const created=await request('a','kb/create',{name:'fixture'});
    assert.equal(created.status,200);
    const arg={targetType:'room',targetId:'room-a',kbIds:[created.payload.kb.id]};
    assert.equal((await request('a','kb/bindings',arg)).status,200);
    for (const action of ['kb/bindings','kb/search']) assert.equal((await request('b',action,arg)).status,403);
    assert.equal((await request('a','kb/search',arg,{'x-forwarded-for':'127.0.0.1'})).status,403);
    assert.equal((await request('b','compute/fleet/v1/chat/completions',{roomId:'room-a'})).status,403);
    const other=await request('b','kb/overview');
    assert.deepEqual(Object.keys(other.payload.bindings.roomIds),[]);
  } finally {app.dispose();}
});
