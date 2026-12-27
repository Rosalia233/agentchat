import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { cardPng } from '../../scripts/fixtures/character-png.mjs';
import { parseCharacterPng, CharacterError } from './character-card.js';
import { createComfyStudioManager } from '../comfy-studio/studio-manager.js';

test('PNG V2 and V3 normalize role fields and strip metadata from avatar',()=>{
  for(const opts of [{version:2},{version:3},{version:3,key:'ccv3',extra:[['chara','{}']]}]){
    const {card,avatar}=parseCharacterPng(cardPng(opts));
    assert.equal(card.spec,'chara_card_v'+opts.version);
    assert.ok(['name','description','personality','mes_example','first_mes'].every(k=>Boolean(card[k])));
    assert.equal(card.character_book.entries.length,1);
    assert.ok(card.character_book.entries[0].keys.includes('signal'));
    assert.ok(!avatar.includes('tEXt') && avatar.includes('IDAT'));
  }
});
test('PNG rejects malformed CRC, base64, oversize, unknown formats and ambiguous metadata',()=>{
  const bad=cardPng();bad[18]^=1;
  for(const input of [bad,cardPng().subarray(0,-1),'invalid...',Buffer.alloc(8388609),
    cardPng({version:1}),cardPng({key:'comment'}),cardPng({extra:[['chara','{}']]}),
    cardPng({raw:'invalid'}),cardPng({data:{name:''}}),cardPng({data:{character_book:{entries:{}}}})]){
    assert.throws(()=>parseCharacterPng(input),CharacterError);
  }
});

function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-characters-'));
  let app=createComfyStudioManager({dataDir});
  const restart=()=>{app.dispose();app=createComfyStudioManager({dataDir});};
  t.after(()=>{app.dispose();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:5});});
  const api=async(action,input,owner='one',headers={})=>{
    const res={setHeader(){}};
    const url=new URL('http://localhost/api/collab/comfy/'+(action.includes('/')?action:'characters/'+action));
    await app.handleRoute({method:input?'POST':'GET',headers},res,url,owner,{
      isLocal:true,body:async()=>input,json:(r,status,payload)=>Object.assign(r,{status,payload})});
    return res;
  };
  return {api,restart};
}
test('local import is idempotent, supports optional lore, blocks other owners and forged scopes',async t=>{
  const {api,restart}=fixture(t);
  const png=cardPng({version:2}).toString('base64');
  assert.equal((await api('import',{png},'one',{'x-forwarded-for':'127.0.0.1'})).status,403);
  const first=await api('import',{png,importLore:false});
  assert.equal(first.status,200);
  const {id,kbId}=first.payload.bot;
  assert.equal(kbId,'');
  const added=await api('import',{png});
  assert.equal(added.status,200);
  const kb=added.payload.bot.kbId;
  assert.ok(kb && added.payload.reused && added.payload.bot.id===id);
  assert.equal((await api('import',{png})).payload.bot.kbId,kb);
  restart();
  assert.equal((await api('overview')).payload.bots.length,1);
  assert.equal((await api('kb/overview')).payload.kbs.length,1);
  assert.equal((await api('kb/overview',null,'two')).payload.kbs.length,0);
  assert.equal((await api('overview',null,'two')).payload.bots.length,0);
  for(const action of ['detail','chat','delete']) assert.equal((await api(action,{id,ownerId:'one'},'two')).status,404);
  assert.equal((await api('detail',{id:'../x'})).status,400);
  assert.equal((await api('kb/delete',{id:kb},'two')).status,403);
  assert.equal((await api('kb/delete',{id:' '+kb+' '},'two')).status,403);
  assert.equal((await api('kb/delete',{id:[kb]},'two')).status,400);
  assert.equal((await api('kb/overview')).payload.kbs.length,1);
  const forged=await api('kb/search',{query:'lighthouse',kbIds:[kb],ownerId:'one'},'two');
  assert.equal(forged.payload.hits.length,0);
  await api('kb/bindings',{targetType:'group',targetId:'g',kbIds:[kb]});
  assert.ok(!(await api('kb/overview')).payload.bindings.groupIds.g?.includes(kb));
  assert.equal((await api('kb/delete',{id:kb})).status,200);
  assert.equal((await api('detail',{id})).payload.bot.kbId,'');
  const rebuilt=(await api('import',{png})).payload.bot;
  assert.ok(rebuilt.id===id && rebuilt.kbId && rebuilt.kbId!==kb);
  assert.equal((await api('delete',{id})).status,200);
  assert.equal((await api('kb/overview')).payload.kbs.length,0);
});
test('private character dialogue uses one real loopback request with matching worldbook and survives restart',async t=>{
  const {api,restart}=fixture(t);
  let valid=false,requests=0;
  const model=http.createServer(async(req,res)=>{
    requests++;
    let body='';for await(const b of req)body+=b;
    valid=req.url==='/v1/chat/completions' && ['sapphire','telescope example','curious','observatory keeper'].every(x=>body.includes(x)) && !body.includes('discarded');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'fixture-reply'}}]}));
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>model.close());
  const {bot}= (await api('import',{png:cardPng({key:'ccv3'}).toString('base64')})).payload;
  assert.ok(bot.messages[0].content==='星河欢迎你');
  const input={id:bot.id,text:'lighthouse signal',model:'mock'};
  for(const url of ['https://example.org/','http://127.0.0.1@invalid/','http://localhost/api']){
    assert.equal((await api('chat',{...input,endpoint:url})).status,400);
  }
  const chat=await api('chat',{...input,endpoint:'http://127.0.0.1:'+model.address().port+'/v1'});
  assert.equal(chat.status,200);assert.equal(requests,1);assert.ok(valid && chat.payload.hitCount>0);
  restart();
  const result=await api('detail',{id:bot.id});
  assert.ok(result.payload.bot.messages.length===3 && result.payload.bot.messages.at(-1).content==='fixture-reply');
});
