import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

function temporary(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-continuity-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  return dir;
}

test('a desktop fallback losing its port cannot mark another engine’s running room interrupted',async t=>{
  const dir=temporary(t);
  const portOwner=net.createServer(socket=>socket.destroy());
  portOwner.listen(0,'127.0.0.1');
  await once(portOwner,'listening');
  t.after(()=>portOwner.close());
  const port=String(portOwner.address().port);
  const file=path.join(dir,'collab','rooms.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const fixture=[{id:'room-test',ownerId:'fixture',tasks:[{id:'task1',status:'running'}],messages:[{id:'1',status:'streaming'}],supervisorState:{running:true}}];
  fs.writeFileSync(file,JSON.stringify(fixture));
  const child=spawn(process.execPath,['--import','./scripts/core-local-only.mjs','--input-type=module','-e',`
    const { startPlatformServer }=await import('./src/platform-server.js');
    try { await startPlatformServer(); process.exit(2); }
    catch (e) {
      if(e.code!=='EADDRINUSE')process.exit(3);
      console.error('EADDRINUSE');
      await new Promise(r=>setTimeout(r,750));
      process.exit(1);
    }
  `],{
    windowsHide:true,stdio:['ignore','ignore','pipe'],timeout:18000,
    env:{...process.env,QQA_DAEMON_CHILD:'1',QQA_PLATFORM_HOST:'127.0.0.1',QQA_PLATFORM_DATA_DIR:dir,QQA_PLATFORM_AUTO_TUNNEL:'0',QQA_DAEMON_PORT:port,QQA_PLATFORM_PORT:port,QQA_DAEMON_PIDFILE:path.join(dir,'test.pid'),QQA_AUTO_TUNNEL:'0',QQA_CLOUD_GROUP_BRIDGE:'0',QQA_PUBLIC_URL:'',QQA_PLATFORM_ORIGIN:''}
  });
  let occupied=false;
  child.stderr.on('data',chunk=>{if(String(chunk).includes('EADDRINUSE'))occupied=true;});
  const [code]=await once(child,'close');
  assert.ok(occupied&&code!==0,'mock port must be owned by the first server');
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),fixture);
});


import { platformStatus, shareServiceStart } from './platform-service-probe.js';

test('slow desktop service is distinguished from a closed port and concurrent bridge launches coalesce',async t=>{
  let mode='slow';
  const server=http.createServer((req,res)=>{
    if(mode!=='slow')res.end(JSON.stringify({ok:true,service:'agentchat',version:'test',busy:mode==='busy'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const {port}=server.address();
  assert.deepEqual(await platformStatus(port,160),{ready:false,pending:true});
  mode='busy';
  assert.deepEqual(await platformStatus(port),{ready:true,busy:true});
  mode='idle';
  assert.deepEqual(await platformStatus(port),{ready:true,busy:false});
  let launches=0;
  const launch=shareServiceStart(async()=>{launches++;await delay(10);return launches;});
  const results=await Promise.all(Array.from({length:20},()=>launch()));
  assert.ok(results.every(n=>n===1));
  assert.equal(await launch(),2);
  const desktop=fs.readFileSync('electron/platform-main.js','utf8');
  const body=desktop.slice(desktop.indexOf('const startDaemon ='),desktop.indexOf('async function restoreLocalBotServicesOnBoot'));
  assert.match(body,/shareServiceStart/);
  assert.match(body,/detached: true, stdio: 'ignore'/);
  assert.doesNotMatch(body,/child\.(?:stdout|stderr)/);
  assert.match(desktop,/await ensureServiceIdleForUpdate\(\);\s*stopDesktopDaemon\(\);/);
});


test('device assistant uses the running loopback model and explains loading and connection refusal',async t=>{
  const {ApiBotStore}=await import('./platform-apibot.js');
  const dir=temporary(t);
  const store=new ApiBotStore(dir);
  let busy=false, pathSeen='';
  const server=http.createServer((req,res)=>{
    req.resume();
    pathSeen=req.url;
    res.writeHead(busy?503:200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(busy?{error:'loading'}:{choices:[{message:{role:'assistant',content:'hello'},finish_reason:'stop'}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  const model='C:/模型 库/Local Test.gguf';
  const bot=store.create('owner',{deviceModel:true,name:'本地助手',model,baseUrl});
  assert.match(bot.id,/^ab_pc[a-f0-9]{16}$/);
  assert.ok(bot.localNative && bot.deviceModel && bot.localModel);
  const run=()=>store.callRaw('owner',bot.id,[{role:'user',content:'hi'}]);
  assert.equal((await run()).text,'hello');
  assert.equal(pathSeen,'/v1/chat/completions');
  await assert.rejects(store.callRaw('guest',bot.id,[]),/不存在/);
  busy=true;
  await assert.rejects(run(),/加载|繁忙/);
  server.close();server.closeAllConnections();await once(server,'close');
  await assert.rejects(run(),/框架设置/);
});

test('remote desktop routes local model creation, model list, SSE, cancellation and deletion only to the bound service',async()=>{
  const {runInNewContext}=await import('node:vm');
  const {DesktopBotProxy}=await import('./platform-desktop-bot-proxy.js');
  const id='ab_pc0123456789abcdef',baseUrl='http://127.0.0.1:8090/v1';
  const local=[],cloud=[],starts=[];
  let listener;
  const proxy=new DesktopBotProxy({
    services:{async requestBinding(_,options){
      starts.push(options.create);
      return {base:'http://127.0.0.1:10001',direct:true,token:'test'};
    }},
    fetcher:async(url,options)=>{
      local.push(url.pathname);
      if(url.pathname.endsWith('/chat'))return new Response('data: hello\n\n',{headers:{'Content-Type':'text/event-stream'}});
      if(url.pathname.endsWith('/wait'))return new Response(new ReadableStream({
        start(c){options.signal.addEventListener('abort',()=>c.close(),{once:true});}
      }),{headers:{'content-type':'text/event-stream'}});
      if(options.method==='POST')return Response.json({bot:{...JSON.parse(options.body),id}});
      return Response.json({bots:[{id,deviceModel:true}]});
    },
  });
  const client={id:21,send:msg=>listener?.(msg)};
  const desktop={
    localBotRequest:input=>proxy.request(client,input),
    onLocalBotStream:handler=>{listener=handler;return ()=>{listener=null;};},
    localBotStreamStart:value=>proxy.start(client,value),
    localBotCancel:value=>proxy.cancel(client,value),
  };
  const noop=()=>0;
  const window={AgentChatDesktop:desktop,addEventListener:noop,fetch:async input=>{
    cloud.push(input);return Response.json({bots:[{id:'ab_cloud'}]});
  }};
  const location=new URL('https://desktop.invalid/app');
  const getItem=key=>key==='agent-chat-token'?'test':null;
  runInNewContext(fs.readFileSync(new URL('../platform-ui/local-bots-web.js',import.meta.url),'utf8'),{
    window,location,document:{readyState:'loading',cookie:'',addEventListener:noop},
    navigator:{userAgent:'test'},localStorage:{getItem},sessionStorage:{getItem},
    setTimeout:noop,setInterval:noop,addEventListener:noop,clearInterval:noop,
    URL,URLSearchParams,Headers,Response,Request,ReadableStream,DOMException,TextEncoder,TextDecoder,btoa,atob,crypto,
  });
  const creation={method:'POST',body:JSON.stringify({name:'星光',baseUrl,model:'a'})};
  const saved=await window.AgentChatLocalBots.createLocalModel(creation);
  assert.equal(saved.status,200);
  assert.equal((await saved.json()).bot.deviceModel,true);
  await window.fetch('/api/api-profiles/models',creation);
  assert.deepEqual(starts,[true,true]);
  const list=await window.fetch('/api/apibots');
  assert.deepEqual((await list.json()).bots.map(b=>b.id),[id,'ab_cloud']);
  const path='/api/apibots/'+id;
  assert.equal(await (await window.fetch(path+'/chat',{method:'POST'})).text(),'data: hello\n\n');
  const ctrl=new AbortController();
  const pending=await window.fetch(path+'/wait',{signal:ctrl.signal});
  ctrl.abort();
  await assert.rejects(pending.text(),{name:'AbortError'});
  assert.equal(listener,null);
  await window.fetch(path,{method:'DELETE'});
  assert.deepEqual(cloud,['/api/apibots']);
  assert.deepEqual(local,['/api/apibots','/api/apibots/local-models','/api/apibots',path+'/chat',path+'/wait',path]);
  assert.equal(proxy.requests.size+proxy.streams.size,0);
  await assert.rejects(proxy.request(client,{requestId:'test',deviceModel:true,path:'/api/apibots',method:'POST',
    bodyBase64:Buffer.from(JSON.stringify({baseUrl:'https://external.invalid/v1'})).toString('base64')}),/本机/);
  delete window.AgentChatDesktop;
  assert.equal((await window.fetch('/api/apibots',creation)).status,409);
  assert.deepEqual(cloud,['/api/apibots']);
});

test('boot and bridge share the entire fallback including occupied-port retry and late requests',async()=>{
  const main=fs.readFileSync('electron/platform-main.js','utf8');
  assert.equal(main.match(/await ensureDesktopPlatform\(\)/g)?.length,2);
  assert.equal(main.match(/await startPlatformServer\(/g)?.length,1);
  const source=main.slice(main.indexOf('const ensureDesktopPlatform ='),main.indexOf('async function restoreLocalBotServicesOnBoot'))
    .replace("await import('../src/platform-server.js')","await loadServer()");
  let starts=0,imports=0,release;
  const bound=[],env={};
  const ensure=Function('shareServiceStart','startDaemon','probePort','loadServer','delay','process','console',
    'let PORT=45678,platformServer=null,quitting=false;'+source+';return ensureDesktopPlatform;')(
    shareServiceStart,async()=>{starts++;return {ok:false}},async()=>false,async()=>{
      imports++;
      return {startPlatformServer:async({port})=>{
        bound.push(port);
        if(bound.length===1)throw Object.assign(Error('occupied'),{code:'EADDRINUSE'});
        await new Promise(ok=>{release=ok});
        return {listening:true};
      }};
    },async()=>{},{env},{warn(){}});
  const running=ensure();
  await new Promise(ok=>setImmediate(ok));
  assert.equal(typeof release,'function');
  const late=Array.from({length:40},()=>ensure());
  assert.ok(late.every(p=>p===running));
  release();
  assert.ok((await Promise.all([running,...late])).every(r=>r.ok));
  assert.ok((await ensure()).existing);
  assert.equal(starts,1);assert.equal(imports,1);
  assert.deepEqual(bound,[45678,45679]);
  assert.equal(env.QQA_PLATFORM_PORT,'45679');
});

test('actual platform server coalesces startup, survives failed bind and reuses one listener',async t=>{
  const dir=temporary(t);
  const child=spawn(process.execPath,['--import','./scripts/core-local-only.mjs','--input-type=module','-e',`
    import net from 'node:net';
    import {once} from 'node:events';
    import assert from 'node:assert/strict';
    const owner=net.createServer();
    owner.listen(0,'127.0.0.1');await once(owner,'listening');
    const port=owner.address().port;
    assert.ok(port>10240&&port!==18088);
    process.env.QQA_PLATFORM_PORT=String(port);
    const {startPlatformServer:start}=await import('./src/platform-server.js');
    const attempt=start({port});
    assert.equal(start({port}),attempt);
    await assert.rejects(attempt,{code:'EADDRINUSE'});
    await new Promise(ok=>owner.close(ok));
    const pending=start({port});
    const all=await Promise.all([pending,...Array.from({length:40},()=>start({port}))]);
    const server=all[0];
    assert.ok(all.every(s=>s===server));
    const count=server.listenerCount('close');
    assert.equal(await start({port}),server);
    assert.equal(server.listenerCount('close'),count);
    await assert.rejects(start({port:port-1}),{code:'ERR_SERVER_ALREADY_LISTEN'});
    assert.equal(server.address().port,port);
    const status=await fetch('http://127.0.0.1:'+port+'/api/ui/version');
    assert.equal((await status.json()).ok,true);
    await new Promise(ok=>server.close(ok));
    process.exit(0);
  `],{windowsHide:true,timeout:30000,stdio:['ignore','ignore','pipe'],env:{...process.env,
    QQA_PLATFORM_HOST:'127.0.0.1',QQA_PLATFORM_DATA_DIR:dir,QQA_LOCAL_WEB_OWNER:'fixture',
    QQA_AUTO_TUNNEL:'0',QQA_PLATFORM_AUTO_TUNNEL:'0',QQA_CLOUD_GROUP_BRIDGE:'0',QQA_PUBLIC_URL:'',QQA_PLATFORM_ORIGIN:''}});
  let codes=[];
  child.stderr.on('data',b=>{codes.push(...(String(b).match(/ERR_[A-Z_]+|EADDRINUSE|\[eval1\]:\d+|TypeError|ReferenceError/g)||[]))});
  const [code]=await once(child,'close');
  assert.equal(code,0,codes.join(' '));
});

test('startup does not traverse or reset saved creative workspace ACLs',()=>{
  const source=fs.readFileSync('src/platform-collab.js','utf8');
  const i=source.indexOf('const migratedLegacySecrets = loadStore()');
  const j=source.indexOf('if (migratedLegacySecrets)',i);
  assert.ok(i>=0&&j>i);
  let resets=0;
  Function('rooms','loadStore','recoverAttempts','collabDir','winRoomSandbox',source.slice(i,j))(
    [{id:'stored',comfyStudioEnabled:true,workspaceDir:'fixture-only'}],
    ()=>false,async()=>[],null,{lockCreativeRoomWorkspace(){resets++}});
  assert.equal(resets,0);
  assert.doesNotMatch(fs.readFileSync('src/collab/win-room-sandbox.cs','utf8'),/WalkResetInheritance|ClearExplicitChildAces/);
});

test('Windows sandbox refuses populated folders, reuses existing guard and only checks peers',async t=>{
  const dir=temporary(t);
  const {createWinRoomSandbox}=await import('./collab/win-room-sandbox.js');
  const sandbox=createWinRoomSandbox({dataDir:dir});
  assert.throws(()=>sandbox.lockCreativeRoomWorkspace('a',path.parse(dir).root));
  if(process.platform!=='win32')return;
  const assigned=path.join(dir,'创作 工作区'),existing=path.join(dir,'library');
  fs.mkdirSync(assigned);
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing,'model.txt'),'untouched');
  sandbox.ensureHelperExe();
  assert.throws(()=>sandbox.lockCreativeRoomWorkspace('b',existing),/已有文件/);
  assert.deepEqual(fs.readdirSync(existing),['model.txt']);
  assert.throws(()=>sandbox.lockCreativeRoomWorkspace('b',assigned,{checkOnly:true}),/隔离/);
  assert.deepEqual(fs.readdirSync(assigned),[]);
  const first=sandbox.lockCreativeRoomWorkspace('a',assigned);
  assert.ok(first.ok&&!first.degraded);
  fs.writeFileSync(path.join(assigned,'result.txt'),'saved');
  const restarted=createWinRoomSandbox({dataDir:dir});
  const check=restarted.lockCreativeRoomWorkspace('a',assigned,{checkOnly:true});
  assert.equal(check.sid,first.sid);
  assert.equal(check.tmpDir,null);
  assert.equal(restarted.lockCreativeRoomWorkspace('a',assigned,{force:true}).sid,first.sid);
  assert.throws(()=>restarted.lockCreativeRoomWorkspace('b',assigned,{force:true}),/已有文件/);
  assert.equal(fs.readFileSync(path.join(assigned,'result.txt'),'utf8'),'saved');
});

test('slow daemon gets past the old 12s boundary once, with no GUI fallback or duplicate child',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const main=fs.readFileSync('electron/platform-main.js','utf8');
  const source=main.slice(main.indexOf('const startDaemon ='),main.indexOf('async function restoreLocalBotServicesOnBoot'))
    .replace("await import('../src/platform-server.js')","await loadServer()");
  let ready=false,children=0,killed=0,fallback=0;
  const ensure=Function('shareServiceStart','platformStatus','probePort','loadServer','spawn','path','fs','process',
    'let PORT=45678,platformServer=null,quitting=false,root="fixture",dataDir="fixture";'+source+';return ensureDesktopPlatform;')(
    shareServiceStart,async()=>null,async()=>ready,async()=>{fallback++;throw Error('unexpected fallback')},
    ()=>{children++;return {once(){},unref(){},kill(){killed++},pid:123}},path,{existsSync:()=>true},{env:{}});
  const first=ensure();
  await new Promise(ok=>setImmediate(ok));
  t.mock.timers.tick(12500);
  await new Promise(ok=>setImmediate(ok));
  assert.equal(ensure(),first);
  assert.equal(children,1);
  ready=true;t.mock.timers.tick(200);
  assert.equal((await first).ok,true);
  assert.equal(killed,0);assert.equal(fallback,0);
});
