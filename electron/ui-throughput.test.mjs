import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {openWorkspace} from './edge-workspace-fixture.mjs';

for(const [width,theme] of [[360,'light'],[1280,'dark']])test('UI workload '+width,async t=>{
 const {js}=await openWorkspace(t,width,theme);
 // Repeat the same change in one turn to separate list work from layout/paint.
 const chat=await js(`
   const friends=Array.from({length:240},(_,i)=>({id:'f'+i,displayName:'好友'+i}));
   const groups=Array.from({length:60},(_,i)=>({id:'g'+i,name:'群聊'+i,channels:
     Array.from({length:12},(_,j)=>({id:'c'+j,name:'频道'+j,categoryId:'x'}))}));
   Object.assign(state,{friends,groups,view:'recent',target:{kind:'friend',id:'f4'}});
   const list=document.getElementById('conversations');
   const rows=()=>[...list.querySelectorAll('button.conversation-item')];
   for(let i=0;i<60;i++)state.latest.set('group:g'+i+':c3',{text:'测试',at:500+i});
   const proto=Storage.prototype;
   const read=proto.getItem,write=proto.setItem;
   const log={reads:0,writes:0};
   const key='agent-chat-first-seen';
   localStorage.removeItem(key);
   proto.getItem=function(k){if(k===key)log.reads++;return read.call(this,k)};
   proto.setItem=function(k,v){if(k===key)log.writes++;return write.call(this,k,v)};
   const times=[];
   const t0=performance.now();
   renderConversations();
   const cold=performance.now()-t0,initial=rows();
   const focus=initial.find(r=>r.dataset.chatId==='f4');
   document.body.classList.remove('chat-open');
   focus.focus({preventScroll:true});
   const observer=new MutationObserver(()=>{});
   observer.observe(list,{childList:true});
   for(let i=0;i<15;i++){
     state.latest.set('friend:f8',{text:'第'+i+'条',at:Date.now()+60000+i});
     const t=performance.now();renderConversations();times.push(performance.now()-t);
   }
   const inserted=observer.takeRecords().reduce((n,v)=>n+v.addedNodes.length,0);
   observer.disconnect();proto.getItem=read;proto.setItem=write;
   times.sort((a,b)=>a-b);
   const same=initial.filter(r=>r.isConnected).length;
   const selected=focus===document.activeElement;
   const latest=rows()[0].dataset.chatId==='f8' && rows()[0].textContent.includes('第14条');
   state.unread.set('group:g5:c2',7);state.pinnedChats.add('group:g5');renderConversations();
   const pinned=rows()[0].dataset.chatId==='g5' && rows()[0].querySelector('.unread')?.textContent==='7';
   state.mutedChats.add('group:g5:c2');renderConversations();
   const muted=!rows()[0].querySelector('.unread');
   state.friends[4].remark='改名';state.onlineFriends.add('f4');renderConversations();
   const changed=rows().find(r=>r.dataset.chatId==='f4');
   const renamed=!!changed.querySelector('.online') && changed.dataset.chatName==='改名';
   document.getElementById('conversation-search').value='改名';renderConversations();
   const filtered=rows().length===1;
   document.getElementById('conversation-search').value='';
   return {...log,count:initial.length,coldMs:+cold.toFixed(2),medianMs:+times[7].toFixed(2),p95Ms:+times[14].toFixed(2),
     inserted,same,selected,latest,pinned,muted,renamed,filtered};
 `);
 await js(`
   const nativeFetch=window.fetch;
   window.perfCalls={};window.perfClock=0;
   window.fetch=async(input,init)=>{
     const p=new URL(input.url||input,location.href).pathname;
     if(p.endsWith('/compute/overview')){
       const i=++window.perfClock;
       return Response.json({ok:true,overview:{profile:'balanced',hardware:{gpus:[],sampledAt:1000*i},engines:{},
         sampledAt:1000*i,logs:[],profiles:[],ggufModels:Array.from({length:120},(_,j)=>({name:'local'+j,relPath:j+'.gguf',sizeMB:100})),
         modelFleet:window.fixtureFleet||[]}});
     }
     window.perfCalls[p]=1+(window.perfCalls[p]||0);
     return nativeFetch(input,init);
   };
   await window.AgentChatCollab.openRoom('r');
 `);
 const collab=await js(`
   const count=p=>perfCalls['/api/collab/'+p]||0;
   const result={lists:count('rooms'),detail:count('rooms/r'),selected:document.querySelector('#collab-room-title')?.textContent.includes('研发协作室')};
   AgentChatCollab.close({immediate:true,fromPopstate:true});
   return result;
 `);
 const studio=await js(`
   window.fixtureWorkflow=true;
   window.perfCalls={};
   await Promise.all([AgentChatComfyStudio.open(),AgentChatComfyStudio.open(),AgentChatComfyStudio.open()]);
   const calls=perfCalls['/api/collab/comfy/bootstrap']||0;
   const initialWorkbench=document.querySelector('#cs-tab-workbench').classList.contains('active');
   document.querySelector('#cs-tab-catalog').click();AgentChatComfyStudio.close();
   await AgentChatComfyStudio.open();
   const restored=document.querySelector('#cs-tab-catalog').classList.contains('active');
   AgentChatComfyStudio.close();
   return {calls,initialWorkbench,restored};
 `);
 await js('AgentChatComputeHub.open()');
 await delay(350);
 const compute=await js(`
   const shell=()=>document.querySelector('#workspace-compute .ch-shell');
   const first=shell(),stamp=first.querySelector('.ch-sub').textContent;
   let replaced=0;
   const start=performance.now();
   for(let i=0;i<12;i++){
     const prev=shell();
     await AgentChatComputeHub.refresh();
     if(prev!==shell())replaced++;
   }
   const elapsedMs=+(performance.now()-start).toFixed(2);
   const changedStamp=stamp!==shell().querySelector('.ch-sub').textContent;
   window.fixtureFleet=[{id:'slot',engine:'llama',selectedModel:'local.gguf'}];await AgentChatComputeHub.refresh();
   const changedModel=!!shell().querySelector('.ch-shortcuts [data-ch-fl-start]');
   AgentChatComputeHub.close();
   return {replaced,elapsedMs,changedStamp,changedModel};
 `);
 const errors=await js('return fixtureErrors.length');
 t.diagnostic(JSON.stringify({workload:width,chat,collab,studio,compute,errors}));
 assert.equal(errors,0);
 assert.equal(chat.count,300);
 for(const k of ['latest','pinned','muted','renamed','filtered'])assert.ok(chat[k],k);
 assert.ok(collab.selected && compute.changedModel);
 assert.ok(chat.inserted<=2 && chat.same===300 && chat.selected);
 assert.ok(chat.reads<=16 && chat.writes<=1);
 assert.ok(collab.lists===1 && collab.detail===1 && studio.calls===1 && studio.restored);
 assert.ok(studio.initialWorkbench,'default to image workbench before an explicit tab choice');
 assert.ok(compute.replaced===0 && compute.changedStamp);
});
