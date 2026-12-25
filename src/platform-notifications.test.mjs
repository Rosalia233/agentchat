import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const app=fs.readFileSync(new URL('../platform-ui/app.js',import.meta.url),'utf8').replaceAll('\r','');
const fn=name=>app.slice(app.indexOf('function '+name+'('),app.indexOf('\n}',app.indexOf('function '+name+'('))+2);
test('browser permission, system sound, dedupe and Android visibility',()=>{
 let asked=0,visible=true;
 const notices=[],bridge=[],prefs={};
 class Notification {
   static permission='default';
   static async requestPermission(){asked++}
   constructor(_,options){notices.push(options)}
 }
 const ctx={state:{notifyPrefs:prefs,mutedChats:new Set(['friend:a'])},window:{},document:{hidden:true},Notification,setTimeout(){}};
 vm.runInNewContext('let notifyPermissionAsked=false;'+['requestNotifyPermission','notifyVolume','isTargetKeyMuted','dispatchPlatformNotification'].map(fn).join('\n'),ctx);
 const send=(eventId,opts={})=>ctx.dispatchPlatformNotification({eventId,...opts});
 assert.equal(send('ask'),false);assert.equal(send('ask2'),false);assert.equal(asked,1);
 Notification.permission='denied';assert.equal(send('deny'),false);
 Notification.permission='granted';assert.equal(send('muted',{targetKey:'friend:a'}),false);
 assert.equal(send('ok',{appSound:true}),true);assert.equal(send('ok'),false);
 prefs.volume=0;assert.equal(send('zero'),true);
 prefs.volume=50;prefs.sound=false;assert.equal(send('off'),true);
 prefs.sound=true;assert.equal(send('other'),true);
 assert.deepEqual(notices.map(x=>x.silent),[true,true,true,false]);
 ctx.window.AgentChatBridge={isVisible:()=>visible,notifyWithId:id=>bridge.push(id)};
 assert.equal(send('front'),false);visible=false;
 assert.equal(send('back'),true);assert.equal(send('back'),false);
 prefs.dnd=true;assert.equal(send('quiet'),false);
 assert.deepEqual(bridge,['back']);
});
test('volume, preview, reload, mobile vibration and DND',()=>{
 const nodes={'notify-volume':{},'notify-preview':{}},prefs={},levels=[],buzz=[];
 const param={setValueAtTime(){},exponentialRampToValueAtTime(v){levels.push(v)}};
 const ctx={state:{notifyPrefs:prefs},$:id=>nodes[id],syncAndroidPushAuth(){},localStorage:{setItem(k,v){this[k]=v},getItem(k){return this[k]}},navigator:{vibrate:v=>buzz.push(v)},window:{AudioContext:class{
 createOscillator(){return {frequency:{...param,exponentialRampToValueAtTime(){}},connect:x=>x,start(){},stop(){}}}
 createGain(){return {gain:param,connect(){}}}
 }}};
 vm.runInNewContext('let notifyAudioCtx;'+['notifyVolume','playNotifySound','notifyPrefsSave','syncNotifyInputs','shakeDevice'].map(fn).join('\n')+fn('bindNotifySettings').split('const vibrateRow')[0]+'}\nbindNotifySettings()',ctx);
 assert.equal(nodes['notify-volume'].value,50);
 for(const [v,w] of [[-1,0],[120,100],[25,25]]){nodes['notify-volume'].valueAsNumber=v;nodes['notify-volume'].oninput();assert.equal(ctx.notifyVolume(),w)}
 assert.equal(vm.runInNewContext(app.split('notifyPrefs: ')[1].split('})(),')[0]+'})()',ctx).volume,25);
 const preview=nodes['notify-preview'];preview.onclick();assert.equal(levels[0],.045);
 for(const p of [{dnd:true},{dnd:false,sound:false},{sound:true,volume:0}]){Object.assign(prefs,p);ctx.syncNotifyInputs();preview.onclick();assert.equal(preview.disabled,!!prefs.dnd||!prefs.sound)}
 assert.equal(levels.length,2);
 ctx.shakeDevice(50);prefs.dnd=true;ctx.shakeDevice(50);assert.equal(buzz.length,1);
});
test('muted chat, duplicate and DND suppress alerts',()=>{
 let count=0,change=true;
 const noop=()=>{},state={mutedChats:new Set(['friend:a']),notifyPrefs:{}};
 const ctx={state,$:noop,conversationKey:()=>1,targetKey:()=>2,isMine:()=>false,isSenderBlocked:()=>false,storeMessage:()=>change,isConversationCurrentlyVisible:()=>true,notifyMentioned:noop,document:{hidden:true},window:{},nativeNotify:noop,showMessageBanner:noop,playNotifySound:()=>count++,scheduleChatLists:noop};
 vm.runInNewContext(fn('receiveMessage'),ctx);
 const send=()=>ctx.receiveMessage({userId:'a'});
 send();state.mutedChats.clear();send();change=false;send();change=true;state.notifyPrefs.dnd=true;send();assert.equal(count,1);
});
test('desktop foreground, minimized, unfocused, stop',()=>{
 const main=fs.readFileSync(new URL('../electron/platform-main.js',import.meta.url),'utf8');
 let handler,focused=true,min=false;const flashes=[];
 vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('agentchat:attention'")).split('\n});')[0]+'\n});',{ipcMain:{handle:(_,h)=>handler=h},window:{isDestroyed:()=>false,isFocused:()=>focused,isMinimized:()=>min,flashFrame:v=>flashes.push(v)}});
 handler(null,true);min=true;handler(null,true);min=focused=false;handler(null,true);handler(null,false);assert.deepEqual(flashes,[true,true,false]);
});
