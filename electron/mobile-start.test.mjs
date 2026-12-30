import { test } from 'node:test';
import assert from 'node:assert/strict';
import {openWorkspace} from './edge-workspace-fixture.mjs';
test('Android cold chat skips desktop workspaces and deduplicates first open', async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Mozilla/5.0 (Linux; Android 14; wv) Chrome/130 Mobile Safari/537.36'});
 const list=()=>js("return performance.getEntriesByType('resource').map(r=>new URL(r.name).pathname).filter(p=>/comfy-studio|collab-studio|compute-hub/.test(p)&&p.endsWith('.js'))");
 assert.deepEqual(await list(),[]);
 assert.equal(await js("return !!window.ACStudioAccount && !!window.AgentChatCollab?.lazy && !!window.AgentChatComputeHub?.lazy"),true);
 assert.equal(await js("await Promise.all([AiryShell.open('compute'),AiryShell.open('compute')]);return AiryShell.current()"),'compute');
 assert.deepEqual(await list(),['/compute-hub.min.js']);
 assert.equal(await js("AiryShell.close();await AgentChatCollab.open();return AgentChatCollab.isOpen()"),true);
 assert.deepEqual(await list(),['/compute-hub.min.js','/collab-studio.min.js']);
});
test('Phone shell retries failed downloads and ignores abandoned navigation', async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const value=await js(`
  let attempts=0,errors=0;
  window.alert=()=>errors++;
  const append=document.head.append.bind(document.head);
  document.head.append=node=>{
    if(node.src?.includes('compute-hub') && ++attempts===1){queueMicrotask(()=>node.onerror());return}
    append(node);
  };
  await AgentChatComputeHub.open();
  const opening=AgentChatComputeHub.open();
  window.acWorkspaceSeq++;
  await opening;
  const stale=AiryShell.current()==='compute';
  await AgentChatComputeHub.open();
  return [attempts,errors,stale,AiryShell.current()];
 `);
 assert.deepEqual(value,[2,1,false,'compute']);
});

test('role portraits fetch three at a time and reuse the session cache',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const stats=await js(`
   let inflight=0,peak=0,requests=0;
   const fallback=window.fetch;
   const c=document.createElement('canvas'); c.width=c.height=16;
   const avatar=c.toDataURL().split(',')[1];
   window.fetch=async(path,opts)=>{
     if(path==='/studio/characters/overview')return Response.json({ok:true,bots:Array.from({length:9},(_,i)=>({id:String(i+1),name:'role'+i}))});
     if(path==='/studio/characters/avatar'){
       requests++;peak=Math.max(peak,++inflight);await new Promise(r=>setTimeout(r,35));inflight--;
       return Response.json({ok:true,avatar});
     }
     return fallback(path,opts);
   };
   state.token='fixture';state.myId='second';state.view='recent';
   ACCharacterFriends.contacts();
   for(let i=0;i<60&&ACCharacterFriends.contacts().filter(b=>b.avatar).length!==9;i++)await new Promise(r=>setTimeout(r,40));
   window.dispatchEvent(new Event('online'));
   await new Promise(r=>setTimeout(r,120));
   return [peak,requests,ACCharacterFriends.contacts().filter(b=>b.avatar).length];
 `);
 assert.deepEqual(stats,[3,9,9]);
});

test('mobile chat shows role card button, recovers an offline portrait and restores only own sticker index',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const result=await js(`
   document.body.classList.remove('chat-open');
   state.token='sample';state.myId='A';state.view='recent';
   const btn=document.querySelector('#ac-role-entry'),rect=btn.getBoundingClientRect();
   const visible=rect.width>30&&rect.right<=360&&btn.innerText==='角色卡';
   btn.click();
   const dialog=!!document.querySelector('#ac-characters[open]');
   document.querySelector('#ac-characters [data-close]')?.click();
   const node=document.createElement('span');node.className='avatar';
   const img=document.createElement('img');node.append(img);document.body.append(node);
   img.src='/media/test.png';img.dataset.name='测';
   window.__acAvatarFail(img,false);
   const placeholder=img.hidden;
   window.dispatchEvent(new Event('online'));
   img.src=document.createElement('canvas').toDataURL();
   await img.decode();await new Promise(r=>setTimeout(r,40));
   setPersonalStickers([{id:'a',url:'/media/a.png'}]);state.stickers=[];personalStickersToken='';
   restoreStickerIndex();
   const own=state.stickers.length;
   state.token='second';state.myId='B';restoreStickerIndex();
   return [visible,dialog,placeholder,!img.hidden,own,state.stickers.length];
 `);
 assert.deepEqual(result,[true,true,true,true,1,0]);
});

test('favorite GIFs keep their original URL and a failed tile retries instead of sending',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const value=await js(`
   state.myId='A';state.token='sample';state.stickerTab='mine';
   setPersonalStickers([{id:'foo',url:'/media/missing.gif'}]);
   document.querySelector('#emoji-panel').classList.remove('hidden');
   renderStickers();
   const tile=document.querySelector('#emoji-grid .emoji-tile'),pic=tile.querySelector('img');
   const original=pic.getAttribute('src');
   let sent=0;tile.onclick=()=>sent++;
   pic.dispatchEvent(new Event('error'));pic.dispatchEvent(new Event('error'));
   const retry=!!tile.querySelector('.sticker-broken-tag');
   tile.click();
   return [original,retry,sent,pic.src.includes('_r=')];
 `);
 assert.deepEqual(value,['/media/missing.gif',true,0,true]);
});
test('a second opening displays recent role dialogue before the detail request returns',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const result=await js(`
   state.token='fixture';state.myId='recent';state.view='recent';
   const fallback=window.fetch;
   let detail=0,finish;
   window.fetch=async(path,opts)=>{
     if(path==='/studio/characters/overview')return Response.json({ok:true,bots:[{name:'云朵',id:'cloud'}]});
     if(path==='/studio/characters/avatar')return Response.json({ok:false},{status:404});
     if(path==='/studio/characters/detail'){
       if(++detail===2)await new Promise(resolve=>finish=resolve);
       return Response.json({ok:true,models:[],bot:{id:'cloud',name:'云朵',compact:true,model:'local',messages:[{role:'assistant',content:'夏日来信'}]}});
     }
     return fallback(path,opts);
   };
   const wait=async f=>{for(let i=0;i<30&&!f();i++)await new Promise(r=>setTimeout(r,20))};
   ACCharacterFriends.contacts();await wait(()=>ACCharacterFriends.contacts().length);
   ACCharacterFriends.open('cloud');await wait(()=>document.querySelector('#ac-characters [data-messages]')?.textContent.includes('夏日来信'));
   ACCharacterFriends.close();await wait(()=>!document.querySelector('#ac-characters'));
   ACCharacterFriends.open('cloud');
   const warm=document.querySelector('#ac-characters [data-messages]')?.textContent.includes('夏日来信');
   finish?.();
   return [warm,detail];
 `);
 assert.deepEqual(result,[true,2]);
});

test('late sticker response cannot restore deleted tiles or rebuild an unchanged grid',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const result=await js(`
   state.myId='A';state.token='sample';state.stickerTab='mine';
   const panel=document.getElementById('emoji-panel');
   const base=window.fetch;
   let finish,requestCount=0;
   window.fetch=async(path,opts)=>{
     if(!String(path).endsWith('/api/stickers'))return base(path,opts);
     const id=++requestCount;
     if(id===1)await new Promise(resolve=>finish=resolve);
     return Response.json({ok:true,stickers:[{id:id===1?'removed':'kept',url:'/media/keep.gif'}]});
   };
   const old=loadPersonalStickers({force:true});
   await loadPersonalStickers({force:true});
   panel.classList.remove('hidden');renderStickers();
   const first=document.querySelector('#emoji-grid .emoji-tile');
   await loadPersonalStickers({force:true});
   finish();await old;
   return [state.stickers[0]?.id,!!first&&first===document.querySelector('#emoji-grid .emoji-tile')];
 `);
 assert.deepEqual(result,['kept',true]);
});
test('empty collection failure offers immediate retry',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const ok=await js(`
  state.token='fault';state.myId='fault';state.stickerTab='mine';
  state.stickers=[];personalStickersLoaded=false;
  const original=window.fetch;
  window.fetch=(p,o)=>String(p).endsWith('/api/stickers')?Promise.reject(Error('连接中断')):original(p,o);
  document.getElementById('emoji-panel').classList.remove('hidden');
  await loadPersonalStickers({force:true});
  return document.getElementById('emoji-grid').textContent.includes('重新加载');
 `);
 assert.equal(ok,true);
});

test('mobile chat coalesces history snapshots and recovers an avatar after two failed attempts',async t=>{
 const {js}=await openWorkspace(t,360,'light',780,{phoneUA:'Android Mobile'});
 const result=await js(`
   let writes=0;
   const put=Storage.prototype.setItem;
   Storage.prototype.setItem=function(k,v){if(k==='agent-chat-hist-cache-v1')writes++;return put.call(this,k,v)};
   const keys=Array.from({length:12},(_,i)=>'dm-'+i);
   for(const key of keys){state.messages.set(key,[{text:'测试'+key}]);scheduleSaveCachedHistory(key)}
   await new Promise(r=>setTimeout(r,450));
   Storage.prototype.setItem=put;
   const own=keys.every(key=>readCachedHistory(key)[0]?.text==='测试'+key);
   const node=document.createElement('span');node.className='avatar';
   const img=document.createElement('img');node.append(img);document.body.append(node);
   img.src='/media/recover.png';img.dataset.name='测';
   window.__acAvatarFail(img,false);
   window.dispatchEvent(new Event('online'));
   window.__acAvatarFail(img,false);
   const retained=img.isConnected&&img.hidden;
   window.dispatchEvent(new Event('online'));
   img.src=document.createElement('canvas').toDataURL();await img.decode();
   await new Promise(r=>setTimeout(r,60));
   return [writes,own,retained,img.isConnected&&!img.hidden];
 `);
 assert.deepEqual(result,[1,true,true,true]);
});
