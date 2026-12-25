import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createCollabRoutes} from './platform-collab.js';

test('isolated external HTTP -> room -> directed CLI -> status', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'cx-room-'));
  const marker = path.join(dir,'work.cjs');
  fs.writeFileSync(marker,"process.stdin.resume();process.stdin.on('end',()=>{require('fs').writeFileSync('ran.txt','yes');console.log('OK')})");
  const json=(res,status,x)=>{res.writeHead(status);res.end(JSON.stringify(x))};
  const routes=createCollabRoutes({dataDir:dir,isLocal:true,autoStartCliBots:false,json,
    body:async req=>{let s='';for await(const c of req)s+=c;return JSON.parse(s||'{}')}});
  const dispatchCodes=[];
  const server=http.createServer(async(req,res)=>{
    if(req.url.endsWith('/dispatch')) res.on('finish',()=>dispatchCodes.push(res.statusCode));
    try {if(!await routes(req,res,new URL(req.url,'http://localhost'),req.headers.authorization==='Bearer fixture'?{id:'test-owner'}:null))json(res,404,{})}
    catch(e){console.error(e.message);json(res,500,{})}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})});
  async function call(route,token,data,status=200){
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/collab/'+route,{method:data?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data)});
    const x=await res.json();assert.equal(res.status,status,route+' '+res.status+' '+(x.error||''));return x
  }
  const room=(await call('rooms','fixture',{name:'fixture',workspaceDir:dir,enableReview:false,useWorktree:false,members:[{id:'w1',name:'Tester',role:'lead',kind:'custom-cli',command:process.execPath,argsTemplate:'"'+marker+'"',promptMode:'stdin'}]},201)).room;
  const grant=data=>call('rooms/'+room.id+'/external-grant','fixture',data);
  const base='external/'+room.id+'/';
  async function client(token,...args) {
    const script=fileURLToPath(new URL('../scripts/codex-room-client.mjs',import.meta.url));
    const {stdout,stderr}=await promisify(execFile)(process.execPath,[script,...args],{
      cwd:dir,env:{...process.env,CODEX_ROOM_URL:'http://127.0.0.1:'+server.address().port,
        CODEX_ROOM_ID:room.id,CODEX_ROOM_TOKEN:token}
    });
    assert.ok(!stdout.includes(token) && !stderr.includes(token));
    return JSON.parse(stdout);
  }
  const limited=await grant({});
  assert.deepEqual((await client(limited.token,'status')).runs,[]);
  for(let i=1;i<60;i++) await call(base+'status',limited.token);
  await call(base+'status',limited.token,undefined,429);
  t.diagnostic('client status 200, request 61 -> 429');
  const read=await grant({ttlMs:1000});
  await call(base+'status',read.token);
  await call(base+'dispatch',read.token,{},403);
  await call('external/other/status',read.token,undefined,403);
  await call('rooms/'+room.id,read.token,{},401);
  await new Promise(r=>setTimeout(r,1050));
  await call(base+'status',read.token,undefined,401);
  t.diagnostic('read dispatch / cross-room 403, session route / expired 401');
  const g=await grant({dispatch:true});
  const job={instruction:'return OK',requestId:'one',targetAgentId:room.members[0].id};
  await call(base+'dispatch',g.token,{...job,permissions:'all'},400);
  const run=await client(g.token,'dispatch','--target',job.targetAgentId,'--request',job.requestId,'--instruction',job.instruction);
  assert.ok(run.runId);
  const duplicate=await call(base+'dispatch',g.token,job);
  assert.equal(duplicate.runId,run.runId);
  assert.equal(duplicate.duplicate,true);
  assert.deepEqual(dispatchCodes,[403,400,202,200]);
  t.diagnostic('dispatch HTTP '+dispatchCodes.join('/'));
  let result;
  for(let i=0;i<100;i++){
    result=await call(base+'status',g.token);
    if(!result.running)break;
    await new Promise(r=>setTimeout(r,200));
  }
  assert.equal(result.runs[0].status,'done');
  assert.deepEqual(await client(g.token,'status','--run',run.runId),{runId:run.runId,status:'done'});
  assert.deepEqual((await client((await grant({})).token,'status')).runs,[]);
  assert.equal(fs.readFileSync(path.join(dir,'ran.txt'),'utf8'),'yes');
  assert.ok(!JSON.stringify(result).includes(g.token));
  await grant({revoke:g.grant.id});
  await call(base+'status',g.token,undefined,401);
  t.diagnostic('permissions 400, duplicate 200 same run, CLI done, other grant empty, revoked 401');
});
