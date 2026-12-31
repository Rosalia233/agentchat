import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {openWorkspace} from './edge-workspace-fixture.mjs';

const source=fs.readFileSync('platform-ui/local-characters.js','utf8');
const section=source.slice(source.indexOf('function escapeCardRegex'),source.indexOf('function createFrontendSandbox'));
const {applyCardDisplayRegex:apply,splitFrontendHtmlSegments:split,buildSandboxSrcdoc:build}=
  Function('document','const statusHtmlCache=new Map();'+section+';return {applyCardDisplayRegex,splitFrontendHtmlSegments,buildSandboxSrcdoc}')(
    {documentElement:{dataset:{}},body:{classList:{contains:()=>false}}});
const fence=String.fromCharCode(96).repeat(3);
test('display keeps large pages and fences inside scripts, bounds repeated expansion',()=>{
  const body='<html><head></head><body>'+ 'x'.repeat(370000)+'<script>const x="'+fence+'";</script></body></html>';
  const rules=[{findRegex:'DEMO',replaceString:fence+'text\n'+body+'\n'+fence}];
  const result=split(apply('DEMO',rules,{}));
  assert.deepEqual(result,[{type:'html',content:body}]);
  assert.equal(apply('DEMO'.repeat(50),rules,{}),'DEMO'.repeat(50));
  assert.ok(!build("<script>$('body').load('https://example.org/a')</script>",'token',{}).includes('fetch('));
});

async function mount(js,doc,width){
  doc=doc.replace('</script>',m=>m+'<script>{window.errs=[];const capture=e=>errs.push(String(e.message||e.reason).slice(0,82));function bind(){addEventListener("error",capture);addEventListener("unhandledrejection",capture);addEventListener("message",check)}const check=e=>{if(e.source===parent&&e.data.check){try{parent.postMessage({probe:true,value:eval(e.data.check)},"*")}catch(err){parent.postMessage({probe:true,value:err.name},"*")}}};bind();const open=document.open.bind(document);document.open=(...args)=>{const result=open(...args);bind();return result}}</script>');
  await js(`document.querySelector('#card-test')?.remove();
    window.received=[];
    if(!window.cardTestListener){
      window.cardTestListener=true;
      window.addEventListener('message',e=>{
        if(e.source!==document.querySelector('#card-test')?.contentWindow)return;
        const d=e.data;
        if(d.type==='generateRaw')return e.source.postMessage({__acCardResp:1,reqId:d.reqId,ok:true,text:'ok'},'*');
        if(d.type&&d.type!=='resize')window.received.push([d.type,d.swipeId??d.text??d.value]);
      });
    }
    const f=document.createElement('iframe');
    f.id='card-test';f.style.cssText='position:fixed;inset:0;z-index:2147483647;border:0';f.sandbox='allow-scripts';f.width=${width};f.height=760;
    f.srcdoc=${JSON.stringify(doc)};document.body.append(f);`);
}
async function probe(js,expression){
  return js(`return await new Promise(resolve=>{
    const target=document.querySelector('#card-test').contentWindow;
    function receive(e){
      if(e.source!==target||!e.data?.probe)return;
      window.removeEventListener('message',receive);
      resolve(e.data.value);
    }
    window.addEventListener('message',receive);
    target.postMessage({check:${JSON.stringify(expression)}},'*');
    setTimeout(()=>resolve(null),1500);
  })`);
}
test('自动存档可识别等长的数值、预设和会话变化',()=>{
  const sig=Function('bot','readCardStorage','sessionOf',
    source.slice(source.indexOf('function buildSaveSig()'),source.indexOf('let lastAutoSaveSig'))+';return buildSaveSig();');
  const bot={id:'test',activeSessionId:'one',messages:[{content:'开场'}],variables:{hp:95}};
  const preset={level:'1'};
  const get=()=>sig(bot,()=>preset,b=>b.activeSessionId);
  const seen=new Set([get()]);
  bot.variables.hp=94;seen.add(get());
  preset.level='2';seen.add(get());
  bot.activeSessionId='two';seen.add(get());
  assert.equal(seen.size,4);
});

const localDir=process.env.AC_TEST_CARD_FIXTURES;
for(const width of [360,1280])test('Edge card sandbox '+width,async t=>{
  const {js}=await openWorkspace(t,width,width===360?'light':'dark');
  const doc=build('<script>setTimeout(()=>{document.open();document.write("<body><p>ready</p><script>const win = window.parent || window; if (typeof win.Mvu === \\"object\\") window.bound=true;<\\/script></body>");document.close();localStorage.setItem("saved","yes");generateRaw("check").then(text=>toastr.success(text))},10)</script>','token',{});
  await mount(js,doc,width);
  for(let n=0;n<40&&!await js("return received.some(x=>x[0]==='echo')");n++)await wait(100);
  await probe(js,`document.getElementById('send_textarea').value='start'; document.getElementById('send_but').click()`);
  await wait(100);
  const events=await js('return received');
  assert.equal(await probe(js,'!!window.bound'),true);
  assert.equal(await probe(js,"(()=>{try{return !!parent.document}catch{return false}})()"),false);
  assert.deepEqual(events,[['cardStorage','yes'],['echo','ok'],['send','start']]);
  await mount(js,build('<script>toastr.success(localStorage.getItem("saved"))</script>','token',{cardStorage:{saved:'yes'}}),width);
  await wait(200);
  assert.deepEqual(await js('return received'),[['echo','yes']]);
  await js("document.querySelector('#card-test').contentWindow.postMessage({__acVars:1,data:{hp:75}},'*')");
  assert.equal(await probe(js,"Mvu.getMvuData().stat_data.hp"),75);
  await probe(js,"void Promise.all(Array.from({length:20},()=>generateRaw('mock'))).then(values=>toastr.success('ok:'+values.filter(v=>v==='ok').length))");
  for(let n=0;n<30&&!await js("return received.length>1");n++)await wait(100);
  assert.equal(await js("return received.at(-1)[1]"),'ok:20');
  const preset=await probe(js,`(()=>{
    const opts={type:'character'};
    TavernHelper.insertOrAssignVariables({presets:{map:'lake'}},opts);
    TavernHelper.updateVariablesWith(v=>{v.presets.name='晨风'},opts);
    return [getVariables(opts).presets, getVariables().stat_data, Mvu.getMvuData().stat_data];
  })()`);
  assert.deepEqual(preset,[{map:'lake',name:'晨风'},{hp:75},{hp:75}]);
  assert.equal(await js("return received.filter(([type])=>type==='setVars').length"),0);
  const retryDoc=build("<script>$('body').load('https://cdn.jsdelivr.net/status.html')</script>",'token',{})
    .replace('</script>',m=>m+'<script>let fails=true;window.fetch=async()=>{if(fails){fails=false;throw Error()}return new Response("<body><p id=loaded>done</p></body>")}</script>');
  await mount(js,retryDoc,width);
  await wait(350);
  await probe(js,"document.querySelector('[role=status] button').click()");
  await wait(200);
  assert.equal(await probe(js,"document.querySelector('#loaded')?.innerText"),'done');
  if(!localDir)return;
  const read=f=>fs.readFileSync(localDir+'/'+f,'utf8');
  const scripts=JSON.parse(read('rules.json'));
  const wrap=(text)=>split(apply(text,scripts,{role:'assistant'})).filter(x=>x.type==='html')[0]?.content;
  const ctx={variables:{主角:{姓名:'测试玩家',等级:1},系统配置:{},世界:{},start_presets:{}},rawText:'【封面】',swipes:['【封面】','【开局】']};
  await mount(js,build(wrap(ctx.rawText),'token',ctx),width);
  await wait(350);
  await probe(js,"document.getElementById('agreeCheck').click();document.getElementById('enterBtn').click()");
  await wait(100);
  assert.ok(await js("return received.some(x=>x[0]==='swipe'&&x[1]===1)"));
  for(const [name,text] of [['build','【开局】'],['bottom-status-bar','<StatusPlaceHolderImpl/>'],['story','<now_plot>AC_TEST_CONTENT</now_plot>']]){
    const html=wrap(text);
    assert.ok(html,name);
    const content=name==='story'?'':read(name);
    const mock='<script>window.fetch=async()=>new Response('+JSON.stringify(content).replaceAll('<','\\u003c')+');</script>'+
      (name==='build'?'<script>(0,eval)('+JSON.stringify(read('vue')).replaceAll('<','\\u003c')+');{const append=document.head.appendChild.bind(document.head);document.head.appendChild=s=>{if(s.src?.includes("vue.global")){queueMicrotask(()=>s.onload());return s}return append(s)}}</script>':'');
    const page=build(html,'token',ctx).replace('</script>',m=>m+mock);
    await mount(js,page,width);
    await wait(1100);
    const info=await probe(js,`({errors:window.errs.length,size:document.body.innerText.trim().length,buttons:document.querySelectorAll('button').length,
      bridge:!!document.getElementById('send_but'),story:document.body.innerText.includes('AC_TEST_CONTENT'),vue:!!document.querySelector('[data-v-app]'),
      overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth})`);
    t.diagnostic(name+' '+JSON.stringify(info));
    assert.ok(info.bridge);
    assert.equal(info.errors,0);
    assert.equal(info.overflow,0);
    if(name==='bottom-status-bar')assert.ok(info.buttons>1);
    if(name==='build'){
      assert.ok(info.vue);
      assert.equal(await probe(js,`!!document.querySelector('.card-custom')`),true);
      await probe(js,`document.querySelector('.card-custom').click()`);
      for(let n=0;n<24&&!await probe(js,"!!document.querySelector('.worldview-card')");n++)await wait(150);
      assert.equal(await probe(js,`!!document.querySelector('.worldview-card') && window.errs.length===0`),true);
      await probe(js,`document.querySelector('.worldview-card').click()`);
      await wait(200);
      await probe(js,`[...document.querySelectorAll('button')].find(el=>el.innerText.trim()==='下一步').click()`);
      const nameInput="document.querySelector('input[placeholder*=姓名]')";
      for(let n=0;n<24&&!await probe(js,'!!'+nameInput);n++)await wait(150);
      assert.equal(await probe(js,'!!'+nameInput+' && window.errs.length===0'),true);
      const writes=await js("return received.filter(x=>x[0]==='setVars').length");
      assert.ok(writes>0);
      t.diagnostic('character setup: basic info, writes='+writes);
      assert.equal(await probe(js,"document.documentElement.scrollWidth-document.documentElement.clientWidth"),0);
    }
    if(name==='story')assert.ok(info.story);
  }
});
