import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {fixture} from '../scripts/verify-external-agents.mjs';

test('external scope, ownership, CLI and API separation',async t=>{
  const {call,register,close,dir,base}=await fixture();
  t.after(close);
  const a=await register('agent_owner'),b=await register('agent_other');
  const create=name=>call(a,'agents','POST',{name},201);
  const {agent,platformWs}=await create('external');
  const cli=(await create('cli')).agent;
  const api=(await call(a,'apibots','POST',{name:'api',baseUrl:'https://example.com/v1',apiKey:crypto.randomUUID(),model:'test'},201)).bot;
  const file=path.join(dir,'collab','cli-bots.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify({version:1,bots:[{agentId:cli.id}]}));
  const list=async token=>(await call(token,'agents?external=1')).agents;
  assert.deepEqual((await list(a)).map(x=>x.id),[agent.id]);
  assert.equal((await list(b)).length,0);
  assert.ok(!JSON.stringify(await list(a)).includes(agent.secret));
  for(const [token,id] of [[b,agent.id],[a,cli.id],[a,api.id]]){
    for(const method of ['PATCH','DELETE'])await call(token,'agents/'+id+'?external=1',method,{name:'invalid'},404);
  }
  const route='agents/'+agent.id+'?external=1';
  await call(a,route,'PATCH',{name:'renamed'});
  assert.equal((await list(a))[0].name,'renamed');
  const ws=new WebSocket(platformWs.replace(/^wss?:\/\/[^/]+/,base.replace('http:','ws:')));
  await once(ws,'open',{signal:AbortSignal.timeout(5000)});
  assert.equal((await list(a))[0].online,true);
  const closed=once(ws,'close',{signal:AbortSignal.timeout(5000)});
  await call(a,route,'DELETE');await closed;
  assert.equal((await list(a)).length,0);
  assert.ok((await call(a,'agents')).agents.some(x=>x.id===cli.id&&x.name==='cli'));
  assert.ok((await call(a,'apibots')).bots.some(x=>x.id===api.id&&x.name==='api'));
  fs.writeFileSync(file,'invalid');
  await call(a,'agents?external=1','GET',undefined,503);
  t.diagnostic('cross-account 404 x2, CLI/API 404 x4, other bots intact, corrupt registry 503');
});
