import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCollabRoutes } from '../platform-collab.js';

test('member route preserves explicit mode and verifies in isolation', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ac-member-'));
  const history=[];
  const handler=createCollabRoutes({
    dataDir:root,isLocal:()=>true,
    body:async req=>req.payload,json:(res,status,data)=>Object.assign(res,{status,data}),
    apiBots:{
      list:()=>[{id:'api',name:'test',model:'fixture',apiType:'openai'}],
      async callRaw(owner,id,messages,options){
        history.push({messages,tools:options.tools});
        const last=messages.at(-1).content;
        if(last.includes('ac_probe'))return {text:'<tool_call>'+JSON.stringify({name:'ac_probe',arguments:{id:last.match(/[a-f0-9]{12}/)[0]}})+'</tool_call>'};
        if(last.includes('回执值为'))return {text:last.match(/[a-f0-9]{16}/)[0]};
        return {text:'OK'};
      }
    }
  });
  t.after(async()=>{await handler.dispose?.();await fs.rm(root,{recursive:true,force:true,maxRetries:4});});
  async function post(route,payload){
    const res={};
    await handler({method:'POST',headers:{},payload},res,new URL('/api/collab/rooms'+route,'http://127.0.0.1'),{id:'owner'});
    return res;
  }
  const created=await post('',{name:'probe',workspaceDir:root,members:[
    {id:'a',kind:'apibot',botId:'api',name:'test',role:'lead',toolProtocol:'inline',allowResearch:true,allowBrowser:true}
  ]});
  assert.equal(created.status,201);
  const room=created.data.room;
  assert.equal(room.members[0].toolProtocol,'inline');
  assert.equal(room.members[0].allowLocalMcp,false);
  assert.equal(room.members[0].allowResearch,true);
  assert.equal(room.members[0].allowBrowser,true);
  assert.equal(room.members[0].allowKnowledge,false);
  const checked=await post('/'+room.id+'/test-member',{memberId:'a'});
  assert.equal(checked.status,200);
  assert.equal(checked.data.toolProbe.mode,'inline');
  assert.equal(checked.data.toolProbe.roundTrip,true);
  assert.equal(history.length,3);
  for(const item of history.slice(1)){
    assert.ok(!item.tools);
    assert.ok(!JSON.stringify(item.messages).includes(path.basename(root)));
  }
});
