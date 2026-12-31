import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {openWorkspace} from './edge-workspace-fixture.mjs';

const collab=fs.readFileSync('platform-ui/collab-studio.js','utf8');
function part(a,b){
 const from=collab.indexOf(a),to=collab.indexOf(b,from);
 assert.ok(from>=0&&to>from);
 return collab.slice(from,to);
}
const read=Function(part('async function readRoomEvents','async function startEventStream')+';return readRoomEvents')();
test('SSE accepts split UTF-8 and mixed CRLF/LF, releases the reader on room switch',async()=>{
 const enc=new TextEncoder();
 const packets=['event: update\r\ndata: {"text":"继续"}','data: 2','data: 3'];
 const bytes=enc.encode(packets[0]+'\r\n\r\n'+packets[1]+'\n\n'+packets[2]+'\r\n\n');
 for(const step of [1,2,17,4096]){
   const stream=new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=step)c.enqueue(bytes.slice(i,i+step));c.close()}});
   const got=[];
   await read(stream,new AbortController().signal,x=>got.push(x));
   assert.deepEqual(got,packets);assert.equal(stream.locked,false);
 }
 const ctrl=new AbortController();
 let cancelled=0;
 const stalled=new ReadableStream({cancel(){cancelled++}});
 const result=read(stalled,ctrl.signal,()=>assert.fail('unexpected event'));
 ctrl.abort();await result;
 assert.equal(cancelled,1);assert.equal(stalled.locked,false);
});
test('remote snapshots are scoped to the signed-in viewer and bounded',()=>{
 const state={myId:'a'},studio={roomCache:new Map([['local',{name:'local'}]])};
 const {key,save}=Function('state','studio','window',part('function remoteCacheKey','async function selectRemoteRelayRoom')+';return {key:remoteCacheKey,save:rememberRemoteRoom}')(state,studio,{});
 save('shared',{name:'first'});state.myId='b';
 assert.equal(studio.roomCache.has(key('shared')),false);
 for(let i=0;i<30;i++)save('room-'+i,{});
 assert.equal(studio.roomCache.size,13);assert.ok(studio.roomCache.has('local'));
});
for(const width of [360,1280])test('Edge '+width+' chat refresh and repeated scroll requests share only the same cursor',async t=>{
 const {js}=await openWorkspace(t,width,width===360?'light':'dark');
 const data=await js(`
   const original=window.fetch, calls=[],key='friend:queue-test';
   const msg=(id,ts)=>({id,ts,text:id,type:'text',chat:key,from:'queue-test'});
   let unlock;
   window.fetch=async (url,opts)=>{
     const u=new URL(url.url||url,location.href);
     if(u.pathname!=='/api/history'||u.searchParams.get('chat')!==key)return original(url,opts);
     const before=u.searchParams.get('beforeId')||'';
     calls.push(before);
     if(!before)await new Promise(resolve=>unlock=resolve);
     return Response.json({messages:before?[msg('old',10),msg('old',10)]:[msg('new',20)],hasMore:!before});
   };
   const first=loadHistory(key);
   const page=loadHistory(key,{before:20,beforeId:'new'});
   const repeat=loadHistory(key,{before:20,beforeId:'new'});
   unlock();
   await Promise.all([first,page,repeat]);
   window.fetch=original;
   return {calls,ids:state.messages.get(key).map(m=>m.id),empty:!state.historyTasks.has(key)&&!state.historyLoading.has(key)};
 `);
 assert.deepEqual(data,{calls:['','new'],ids:['old','new'],empty:true});
});

test('comic refresh is single-flight and preserves a focused editor until blur',async()=>{
 const code=fs.readFileSync('platform-ui/comfy-studio.js','utf8');
 const section=code.slice(code.indexOf('let comicRead='),code.indexOf('async function loadComicState'));
 const comic=status=>({projects:[{id:'p',panels:[{id:'a',status}]}]});
 const state={open:true,studioMode:'comic',comicState:comic('running')};
 let tick,resolve,editing=true,reads=0,paints=0;
 const doc={hidden:false,activeElement:{matches:()=>editing},getElementById:()=>({contains:()=>true})};
 const start=Function('state','document','setInterval','clearInterval','comfyApi','renderBody',
   section+';return syncComicPolling')(state,doc,fn=>{tick=fn;return 1},()=>{},
   ()=>{reads++;return new Promise(r=>resolve=r)},()=>paints++);
 start();doc.hidden=true;await tick();assert.equal(reads,0);
 doc.hidden=false;const first=tick();await tick();assert.equal(reads,1);
 resolve(comic('done'));await first;await tick();
 assert.equal(paints,0);assert.equal(reads,1);
 editing=false;await tick();assert.equal(paints,1);assert.equal(state.comicPollTimer,0);
 state.comicState=comic('running');start();const next=tick();
 state.open=false;await tick();resolve(comic('done'));await next;
 assert.equal(paints,1);assert.equal(state.comicState.projects[0].panels[0].status,'running');
});

test('mobile state returns workflows without waiting for a busy GPU, shares probes and caps outputs',async t=>{
 const {createDeviceHub}=await import('../src/comfy-studio/device-hub.js');
 let resolve,checks=0,enumerated=0;
 const jobs=Array.from({length:1000},(_,id)=>({ownerId:'one',id,status:'completed',
   get outputs(){enumerated++;return [{filename:'photo'+id+'.png'}]}}));
 const hub=createDeviceHub({owner:'one',load:()=>({accountAccess:true}),jobs:()=>jobs,
   online:()=>{checks++;return new Promise(r=>resolve=r)},training:()=>false,redact:x=>x,
   workflows:()=>[{id:'w',mode:'preset',ownerId:'one',kind:'image'}]});
 const get=()=>new Promise((ok,no)=>{
   const req={method:'GET',url:'/studio/state',headers:{host:'localhost'}};
   const res={setHeader(){},end(data){ok(JSON.parse(data))}};
   hub.handle(req,res,{origin:'http://localhost',sessionId:'demo',current:()=>'one'}).catch(no);
 });
 const started=performance.now();
 const pair=await Promise.all([get(),get()]);
 const ms=Math.round(performance.now()-started);
 assert.ok(ms<1000);assert.equal(checks,1);assert.equal(enumerated,400);
 assert.ok(pair.every(x=>x.checking&&x.outputs.length===200&&x.workflows.length===1));
 resolve(true);await new Promise(r=>setImmediate(r));
 const data=await get();assert.ok(data.online&&!data.checking);assert.equal(checks,1);
 t.diagnostic('two simultaneous state requests: '+ms+' ms, one health probe');
});

test('cached login releases immediately and warms only an idle, unchanged desktop session',async()=>{
 const app=fs.readFileSync('platform-ui/app.js','utf8');
 const source=app.slice(app.indexOf('async function bootSplashHold'),app.indexOf('// 有 token 时拉'));
 let idle=null,warmed=0;
 const state={token:'a'},doc={documentElement:{classList:{contains:()=>false}}};
 const win={innerWidth:1280,requestIdleCallback:f=>{idle=f},AgentChatCollab:{prewarm:()=>warmed++}};
 const {hold,schedule}=Function('window','document','state',source+';return {hold:bootSplashHold,schedule:scheduleCollabWarmup}')(win,doc,state);
 const start=performance.now();
 await hold(Promise.resolve());
 assert.ok(performance.now()-start<120);
 schedule();assert.equal(warmed,0);
 state.token='b';await idle();assert.equal(warmed,0);
 schedule();await idle();assert.equal(warmed,1);
 idle=null;win.innerWidth=360;schedule();assert.equal(idle,null);
});

test('room switch bypasses stalled snapshot and coalesces forced refreshes in order',async()=>{
 const studio={switchSeq:1,currentRoom:{id:'a'},open:true};
 const calls=[],release=[];
 const poll=Function('studio','remoteCacheKey','pollRelayOnce',part('let relayPending;', 'async function pollRelayOnce')+';return pollRelayProgressNow')(
   studio,id=>'viewer:'+id,opts=>new Promise(ok=>{calls.push([studio.currentRoom.id,!!opts.forceFull,!!opts.forceMeta]);release.push(ok)}));
 const first=poll();await Promise.resolve();
 studio.currentRoom.id='b';studio.switchSeq++;
 const second=poll();await Promise.resolve();
 assert.equal(poll(),second);
 poll({forceFull:true});poll({forceMeta:true});
 assert.equal(calls.length,2);
 release[0]();await first;
 assert.equal(poll(),second);
 release[1]();await Promise.resolve();
 assert.deepEqual(calls,[['a',false,false],['b',false,false],['b',true,true]]);
 release[2]();await second;
});
test('old cancelled card turn cannot release replacement or claim another session reply',()=>{
 const src=fs.readFileSync('platform-ui/local-characters.js','utf8');
 const {releaseTurn,recoveredReply,inFlightChats}=Function(src.slice(src.indexOf('const inFlightChats='),src.indexOf('const chubZhCache='))+';return {releaseTurn,recoveredReply,inFlightChats}')();
 const replacement={};
 inFlightChats.set('c',replacement);
 assert.equal(releaseTurn('c',{}),false);
 assert.equal(inFlightChats.get('c'),replacement);
 assert.equal(releaseTurn('c',replacement),true);
 const rows=[{role:'user',content:'test'},{role:'assistant',content:'ok'}];
 const snapshot={activeSessionId:'a',messages:rows};
 assert.equal(recoveredReply(snapshot,[],'test','a'),true);
 assert.equal(recoveredReply(snapshot,[],'test','b'),false);
 assert.equal(recoveredReply(snapshot,[],'other','a'),false);
 assert.equal(recoveredReply(snapshot,rows,'test','a'),false);
 assert.equal(recoveredReply({...snapshot,pending:{}},[],'test','a'),false);
});
test('studio dropped job stream reconciles status and reconnects once, without replaying a job',async()=>{
 const src=fs.readFileSync('platform-ui/comfy-studio.js','utf8');
 const slice=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
 const job={id:'j',status:'running'},state={open:true,bootstrap:{jobs:[job]},activeJob:job,viewTab:'workbench'};
 let timer,streams=0,paint=0,finish=false;
 const subscribe=Function('state','setInterval','clearInterval','studioFetch','syncStudioBootstrapQuiet','refreshLiveView',
   'const studioHost=true,document={hidden:false},bootstrapEpoch=1,syncGraphExecutionState=()=>{};'+
   slice('function closeJobStream()', 'function closeAiStream()')+
   slice('function pickActiveLiveJob(', 'async function enhanceVideoOutput')+
   slice('async function subscribeJobEvents(', 'async function handleFreeVram(')+
   slice('function stopDirectorPolling()', 'function closeStudio(')+';return subscribeJobEvents')(
   state,fn=>timer=fn,()=>{timer=null},async url=>{assert.match(url,/jobs\/j\/events$/);streams++;return new Response('')},
   async()=>{if(finish)state.bootstrap.jobs=[{...job,status:'completed'}];return true},()=>paint++);
 await subscribe('j');
 assert.equal(typeof timer,'function');
 await timer();await new Promise(ok=>setImmediate(ok));
 assert.equal(streams,2);
 finish=true;
 await timer();
 assert.equal(state.activeJob.status,'completed');
 assert.equal(timer,null);assert.equal(paint,1);
});
