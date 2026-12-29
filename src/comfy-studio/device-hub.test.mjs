import {cardPng} from '../../scripts/fixtures/character-png.mjs';
import {createCharacterHub} from '../local-characters/character-hub.js';
import {studioAccount} from './studio-account.js';
import {testRelay} from './studio-test-relay.js';
import {AccountStore} from '../platform-auth.js';
import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createDeviceHub,cleanTask} from './device-hub.js';
const args={id:'abcdefgh12345',workflow:'w',width:512,height:512,steps:8,cfg:4,seed:-1,positive:'robot',negative:''};
test('mobile overrides are bounded and ignore other options',()=>{
 for(const [k,v] of Object.entries({width:517,height:9999,steps:900,cfg:Infinity,seed:-5,positive:'',negative:42,id:'bad'}))assert.throws(()=>cleanTask({...args,[k]:v},{}));
 assert.equal(cleanTask({...args,rawGraph:{},inputImage:'x',confirmTrust:true},{}).inputImage,undefined);
});
test('AC gateway device lifecycle',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-mobile-'));let hub,store,guard;
 const accounts=new AccountStore(path.join(dir,'accounts.json'));
 const digest=s=>createHash('sha256').update(s).digest('hex');
 accounts.accounts=[{id:'me',sessions:[digest('loginA'),digest('loginB')]},{id:'other',sessions:[digest('other')]}];
 const server=http.createServer((req,res)=>hub.handle(req,res,studioAccount(req,accounts,origin)));await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dir,{recursive:true,force:true})});
 const origin='http://127.0.0.1:'+server.address().port;
 const url=origin+'/studio/',owner='me',jobs=[{id:'pc',ownerId:owner,status:'completed',outputs:[{filename:'hello.png'}]},{id:'secret',ownerId:'other',outputs:[{filename:'private.png'}]}];
 fs.writeFileSync(path.join(dir,'hello.png'),'abcde');fs.writeFileSync(path.join(dir,'private.png'),'XYZ');
 const ctx={origin,owner,dir:()=>dir,save:o=>store=o,load:()=>store,online:async()=>true,training:()=>'',jobs:()=>jobs,redact:s=>s,workflows:()=>[{id:'w',ownerId:owner,mode:'preset',kind:'image',params:{}},{id:'raw',ownerId:owner,mode:'raw',kind:'image'},{id:'other',ownerId:'other',mode:'preset',kind:'image'}],run:async(id,w,opts)=>{guard=opts.preRunAuthCheck;const j={id:'mine',status:'queued',ownerId:id,clientRequestId:opts.clientRequestId};jobs.push(j);return j},cancel:async(id,j)=>jobs.find(x=>x.id===j).status='cancelled'};
 const roles=createCharacterHub({dataDir:dir,getKb:()=>null,getCompute:()=>null,getMcp:()=>null});
 ctx.character=(id,action,d,check)=>action==='import'?roles.importPng(id,d,check):action==='overview'?roles.overview(id):roles.detail(id,d.id);
 hub=createDeviceHub(ctx);let token='loginA';
 const get=(p,headers={})=>fetch(url+p,{headers:{authorization:'Bearer '+token,...headers}});
 const post=(p,o,src=origin)=>fetch(url+p,{method:'POST',headers:{authorization:'Bearer '+token,origin:src,'content-type':'application/json'},body:JSON.stringify(o)});
 await t.test('existing login, no QR, no cookie fallback',async()=>{
  assert.equal((await get('available')).status,200);
  assert.equal((await get('state',{authorization:'',cookie:'__Secure-acStudio=old'})).status,401);
  assert.equal((await post('pair',{})).status,404);
  assert.equal((await post('run',args,'https://example.org')).status,403);
  await assert.rejects(hub.admin('other','start'));
 });
 await t.test('second login on same account, wrong owner cannot read, run or download',async()=>{
  token='loginB';assert.equal((await get('state')).status,200);
  token='other';for(const p of ['state','available','file/hello.png','save/hello.png','thumb/hello.png'])assert.equal((await get(p)).status,403);
  assert.equal((await post('run',args)).status,403);token='loginA';
 });
 await t.test('restart keeps owner isolation and excludes raw graphs',async()=>{
  hub=createDeviceHub(ctx);const s=await(await get('state')).json();assert.deepEqual(s.workflows.map(w=>w.id),['w']);assert.equal(s.tasks.length,1);assert.equal(s.outputs.length,1);
  assert.equal((await post('run',{...args,workflow:'raw'})).status,403);assert.equal((await post('run',{...args,workflow:'other'})).status,403);
 });
 await t.test('download, byte ranges and owner isolation',async()=>{
  assert.equal((await get('file/private.png')).status,404);assert.equal((await get('file/hello.png',{range:'bytes=10-'})).status,416);
  const r=await get('save/hello.png',{range:'bytes=1-3'});assert.equal(r.status,206);assert.equal(await r.text(),'bcd');assert.match(r.headers.get('content-disposition'),/^attachment/);
 });
 await t.test('idempotent generation and cancel only own task',async()=>{
  for(let i=0;i<2;i++)assert.equal((await post('run',args)).status,200);assert.equal(jobs.length,3);
  assert.equal((await post('cancel',{id:'pc'})).status,403);assert.equal((await post('cancel',{id:'mine'})).status,200);assert.equal(jobs.at(-1).status,'cancelled');
 });
 await t.test('account logout removes access, other authorized sessions remain',async()=>{
  assert.equal(guard().ok,true);accounts.accounts[0].sessions.shift();assert.equal(guard().ok,false);
  assert.equal((await get('state')).status,401);assert.equal((await get('save/hello.png')).status,401);
  token='loginB';assert.equal((await get('state')).status,200);
  await hub.admin(owner,'stop');hub=createDeviceHub(ctx);assert.equal((await get('state')).status,403);
  await hub.admin(owner,'start');assert.equal((await get('state')).status,200);
 });
 await t.test('AC test relay uses current gateway only, rejects stale registration and unsigned requests',async()=>{
  const pc='https://pc.test',secret='s'.repeat(48),botKey='a'.repeat(64);
  const gw=accounts.accounts[0].gateway={url:pc,token:botKey,at:Date.now()};
  const host=testRelay({origin:pc,secret,botKey,handle:hub.handle});
  const start=async fn=>{const h=http.createServer(fn);await new Promise(r=>h.listen(0,'127.0.0.1',r));t.after(()=>{h.closeAllConnections();h.close()});return 'http://127.0.0.1:'+h.address().port};
  const dest=await start((req,res)=>{req.headers.host='pc.test';return host(req,res)});
  const browser=await start((req,res)=>{const src='http://'+req.headers.host;return testRelay({accounts,origin:src,pc,secret,fetchFn:(u,o)=>{assert.ok(!o.headers.authorization);return fetch(dest+new URL(u).pathname,o)}})(req,res,studioAccount(req,accounts,src))});
  const request=(p,token='loginB',extra={})=>fetch(browser+'/studio/'+p,{headers:{authorization:'Bearer '+token,origin:browser,...extra},...(p==='run'?{method:'POST',body:JSON.stringify({...args,id:'abc123456789xyz'})}:{})});
  assert.equal((await fetch(dest+'/studio/state')).status,403);
  assert.equal((await request('state')).status,200);
  assert.equal((await request('run')).status,200);
  const png=cardPng({extra:[['padding','x'.repeat(1100000)]]}).toString('base64');
  const sendCard=(action,payload,login='loginB')=>fetch(browser+'/studio/characters/'+action,{method:'POST',
    headers:{authorization:'Bearer '+login,origin:browser,'content-type':'application/json'},body:JSON.stringify(payload)});
  const saved=await sendCard('import',{png,importLore:false});
  assert.equal(saved.status,200);
  const {bot}=await saved.json();
  assert.ok(bot.avatar && bot.name==='星河');
  assert.equal((await (await request('characters/overview')).json()).bots[0].id,bot.id);
  assert.equal((await sendCard('detail',{id:bot.id},'other')).status,403);
  assert.equal((await sendCard('detail',{id:bot.id},'loginA')).status,401);
  assert.equal((await sendCard('delete',{id:bot.id})).status,403);
  assert.equal((await sendCard('detail',{id:bot.id})).status,200);
  await hub.admin(owner,'stop');
  assert.equal((await request('characters/overview')).status,403);
  await hub.admin(owner,'start');
  assert.equal(await (await request('save/hello.png','loginB',{range:'bytes=1-3'})).text(),'bcd');
  assert.equal((await request('state','other')).status,403);
  assert.equal((await request('state','loginA')).status,401);
  gw.at=Date.now()-660000;assert.equal((await request('state')).status,503);
  assert.equal((await request('available')).status,503);
  gw.at=Date.now();assert.equal((await request('state')).status,200);
  gw.at=Date.now();gw.url='https://another.test';assert.equal((await request('state')).status,403);
 });
});
test('desktop heartbeat retries transient outages only, stops cleanly and deduplicates concurrent reads', async t=>{
 const {startGatewayHeartbeat}=await import('../platform-gateway.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-hb-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.writeFileSync(path.join(dir,'platform-session.json'),JSON.stringify({token:'fixture'}));
 t.mock.timers.enable({apis:['setTimeout','setInterval']});
 let calls=0,source;
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  if(String(url).endsWith('/api/account/gateway'))source=JSON.parse(options.body).source;
  calls++;
  if(calls===1)throw Error('offline');
  return new Response(null,{status:({2:503,3:200,4:401})[calls]||502});
 });
 const flush=()=>new Promise(resolve=>setImmediate(resolve));
 const service=startGatewayHeartbeat({dataDir:dir,relay:true,publicUrl:'https://pc.test',botToken:'a'.repeat(64),log(){}});
 t.after(()=>service.stop());
 await service.beat();await flush();assert.equal(calls,1);assert.equal(source,'local-web-bridge');
 t.mock.timers.tick(5000);await flush();assert.equal(calls,2);
 t.mock.timers.tick(15000);await flush();assert.equal(calls,3);
 await service.beat();t.mock.timers.tick(60000);await flush();assert.equal(calls,4);
 await service.beat();service.stop();t.mock.timers.tick(120000);await flush();assert.equal(calls,5);
});
