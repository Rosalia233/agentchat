import test from 'node:test';
import assert from 'node:assert/strict';
import {createDeviceHub} from '../src/comfy-studio/device-hub.js';
import { openWorkspace } from './edge-workspace-fixture.mjs';

async function phone(t, width=360) {
  const requests=[], policy={authorized:true};
  const hub=createDeviceHub({
    owner:'one',load:()=>({accountAccess:true}),online:async()=>true,redact:value=>value,
    jobs:()=>[],training:()=>false,workflows:()=>[
      {id:'one',ownerId:'one',mode:'preset',name:'第一个',kind:'image',params:{width:512,height:512}},
      {id:'linked',ownerId:'one',mode:'preset',name:'协作室工作流',kind:'image',params:{width:768,height:768,positive:'blue sky'}},
      {id:'other',ownerId:'other',mode:'preset',name:'其他用户',kind:'image',params:{}},
    ]
  });
  const {js,send}=await openWorkspace(t,width,width===360?'light':'dark',780,{
    studioHandler(req,res,pathname) {
      if(pathname==='/studio/state')requests.push([req.url,!!req.headers.authorization]);
      return hub.handle(req,res,{origin:'http://'+req.headers.host,sessionId:'fixture',
        current:()=>policy.authorized && req.headers.authorization ? 'one' : ''});
    }
  });
  await send('Network.setUserAgentOverride',{userAgent:'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/129.0 Mobile Safari/537.36'});
  await js(`
    delete window.AgentChatDesktop;
    window.AgentChatBridge={};
    window.probes=0;window.bootstraps=0;window.answer=200;
    window.waitForStudio=async fn=>{
      for(let i=0;i<80;i++){if(fn())return true;await new Promise(r=>setTimeout(r,30))}return false;
    };
    window.getFrame=()=>document.querySelector('iframe[title="随身创作台"]');
    window.mobileDoc=()=>getFrame()?.contentDocument;
    window.loaded=()=>mobileDoc()?.querySelector('#status')?.textContent.includes('电脑在线');
    window.stage=()=>document.getElementById('ac-studio-host');
    const prior=window.fetch;
    window.fetch=async(input,options={})=>{
      const path=new URL(input.url||input,location.href).pathname;
      if(path==='/studio/available'){
        probes++;
        if(window.delayCheck)await new Promise(resolve=>window.finishCheck=resolve);
        if(answer===0)throw new TypeError('offline');
        return Response.json({ok:answer===200,accountOnly:answer===200},{status:answer});
      }
      if(path.endsWith('/comfy/bootstrap')){bootstraps++;return Response.json({error:'offline'},{status:503});}
      return prior(input,options);
    };
    state.token=crypto.randomUUID();state.myId='one';localStorage.setItem('agent-chat-token',state.token);
  `);
  return {js,requests,policy};
}

test('Android cold entry joins pending login check, loads real mobile editor, then returns to chat',async t=>{
  const {js,requests}=await phone(t);
  const cold=await js(`
    window.delayCheck=true;window.dispatchEvent(new Event('agent-chat-login'));
    void AgentChatComfyStudio.open();void AgentChatComfyStudio.open();
    await waitForStudio(()=>bootstraps||!!window.finishCheck);
    return [bootstraps,probes,AgentChatComfyStudio.isOpen(),!!stage()];
  `);
  assert.deepEqual(cold,[0,1,false,true]);
  const opened=await js(`
    window.delayCheck=false;finishCheck();
    return [await waitForStudio(loaded),document.querySelectorAll('iframe[title="随身创作台"]').length,bootstraps,
      getFrame()?.getAttribute('src'),document.documentElement.scrollWidth-innerWidth];
  `);
  assert.deepEqual(opened,[true,1,0,'/studio/',0]);
  assert.deepEqual(requests,[['/studio/state',true]]);
  assert.equal(await js(`history.back();return await waitForStudio(()=>!stage()&&!getFrame()) && !AgentChatComfyStudio.isOpen() && !document.getElementById('home').classList.contains('hidden');`),true);
});

test('Android room deep link keeps requested workflow and return button restores previous page',async t=>{
  const {js}=await phone(t,412);
  const result=await js(`
    window.dispatchEvent(new Event('agent-chat-login'));
    await waitForStudio(()=>ACStudioAccount.ready());
    await AgentChatComfyStudio.openWorkflow('linked');
    const here=await waitForStudio(loaded);
    const out=[bootstraps,here,mobileDoc()?.querySelector('#workflow')?.value,mobileDoc()?.querySelector('#positive')?.value];
    mobileDoc()?.querySelector('#leave')?.click();
    out.push(await waitForStudio(()=>!stage()&&!getFrame()));
    return out;
  `);
  assert.deepEqual(result,[0,true,'linked','blue sky',true]);
});

test('Android retry checks the account again without opening desktop UI or reviving a stale request',async t=>{
  const {js,requests}=await phone(t);
  const states=await js(`
    const results=[];
    for(const [code,word] of [[403,'同一账号'],[401,'登录'],[404,'入口'],[503,'电脑'],[0,'网络']]){
      window.answer=code;
      if(!stage())void AgentChatComfyStudio.open();
      else stage().querySelector('[data-studio-retry]').click();
      results.push(await waitForStudio(()=>stage()?.innerText.includes(word)&&!stage().querySelector('[data-studio-retry]').hidden));
    }
    window.answer=200;
    stage()?.querySelector('[data-studio-retry]')?.click();
    results.push(await waitForStudio(loaded),bootstraps);
    return results;
  `);
  assert.deepEqual(states,[true,true,true,true,true,true,0]);
  assert.deepEqual(requests,[['/studio/state',true]]);
  const after=await js(`
    state.token=crypto.randomUUID();localStorage.setItem('agent-chat-token',state.token);
    window.delayCheck=true;window.dispatchEvent(new Event('agent-chat-login'));
    await waitForStudio(()=>!getFrame());void AgentChatComfyStudio.open();
    const pending=await waitForStudio(()=>!!window.finishCheck&&!!stage());
    stage()?.querySelector('[data-studio-close]')?.click();
    window.finishCheck?.();await new Promise(r=>setTimeout(r,150));
    return [pending,!!getFrame(),!!stage(),bootstraps];
  `);
  assert.deepEqual(after,[true,false,false,0]);
});

test('Android shortcut handles expired device session, missing workflow and explicit selection',async t=>{
  const {js,policy}=await phone(t);
  policy.authorized=false;
  const expired=await js(`
    window.dispatchEvent(new Event('agent-chat-login'));
    await waitForStudio(()=>!!document.querySelector('#ac-mobile-studio:not([hidden])'));
    document.getElementById('ac-mobile-studio')?.click();
    return await waitForStudio(()=>stage()?.innerText.includes('登录已失效')&&!getFrame());
  `);
  assert.equal(expired,true);
  policy.authorized=true;
  assert.equal(await js(`
    stage().querySelector('[data-studio-retry]').click();
    return await waitForStudio(loaded);
  `),true);
  const result=await js(`
    await AgentChatComfyStudio.openWorkflow('missing');
    await waitForStudio(loaded);
    const doc=mobileDoc(), pick=doc.getElementById('workflow'), run=doc.getElementById('run');
    const info=[pick.value,run.disabled,!!pick.querySelector('[value=other]'),bootstraps];
    pick.value='linked';pick.dispatchEvent(new Event('change'));
    info.push(run.disabled,doc.getElementById('positive').value);
    return info;
  `);
  assert.deepEqual(result,['',true,false,0,false,'blue sky']);
});
