import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {openWorkspace} from './edge-workspace-fixture.mjs';

for (const [width,height] of [[1920,1080],[1280,800],[360,780]]) for (const theme of ['light','dark']) {
  test('Edge wheel '+width+'x'+height+' '+theme,async t=>{
    const {js,send}=await openWorkspace(t,width,theme,height);
    const rows={};
    async function check(name,root,scroller,action='',inner='',compare='') {
      await js(action);
      await delay(155);
      const fixture={root,scroller,inner,compare};
      const info=await js(`
        const {root,scroller,inner,compare}=${JSON.stringify(fixture)};
        const view=document.querySelector(root);
        const scroll=document.querySelector(scroller);
        const wrap=inner?document.querySelector(inner):scroll;
        if(!scroll?.clientHeight || !wrap?.clientWidth) return {missing:true};
        const outside=Math.max(0,document.documentElement.scrollWidth-innerWidth,view.scrollWidth-view.clientWidth,
          scroll.scrollWidth-scroll.clientWidth,wrap.scrollWidth-wrap.clientWidth);
        const box=scroll.getBoundingClientRect(),frame=(compare?document.querySelector(compare):view).getBoundingClientRect();
        const controlOverflow=[...view.querySelectorAll('input:not([type=hidden]),select,textarea,button')].filter(e=>{
          const r=e.getBoundingClientRect();
          if(!r.width||!r.height||getComputedStyle(e).visibility==='hidden')return false;
          if(r.right<=innerWidth+1 && r.left>=-1)return false;
          return !e.closest('[hidden],.cs-tools-list,.collab-topbar-metrics');
        }).map(e=>e.id||e.classList[0]||e.tagName).slice(0,6);
        // Empty accounts often have too little content for a real wheel gesture.
        // Add height only. Never set overflow or change any production layout rule.
        const filler=document.createElement('div');
        filler.style.cssText='height:1900px;min-height:1900px;flex:none;width:1px;pointer-events:none';
        wrap.append(filler);
        window.wheelTest={scroll,filler};
        scroll.scrollTop=0;
        const y=Math.round(box.top+Math.min(box.height,innerHeight-box.top)*.56);
        return {outside,controlOverflow,theme:document.documentElement.dataset.theme,
          width:wrap.clientWidth,frame:Math.round(frame.width),host:scroll.clientWidth,
          left:Math.round(box.left-frame.left),right:Math.round(frame.right-box.right),
          y,x:[Math.ceil(box.left)+4,Math.floor(box.left+scroll.clientWidth)-5],
          range:scroll.scrollHeight-scroll.clientHeight};
      `);
      rows[name]=info;
      if(info.missing)return;
      info.delta=[];
      for (const x of info.x) {
        await js('wheelTest.scroll.scrollTop=0');
        await delay(30);
        await send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y:info.y,deltaX:0,deltaY:220});
        let offset=0;
        for(let i=0;i<12 && !offset;i++){
          await delay(35);
          offset=await js('return wheelTest.scroll.scrollTop');
        }
        info.delta.push(offset);
      }
      await js('wheelTest.filler.remove();wheelTest.scroll.scrollTop=0;delete window.wheelTest');
    }
    await check('chat','#chat','#chat');
    await check('ai','#workspace-apibots','#workspace-apibots',"state.view='apibots';syncWorkspace()");
    await js("state.view='memory';syncWorkspace()");
    await delay(175);
    await check('memory','#workspace-memory','.mh-kb .lkb-root',"document.querySelector('[data-mh=kb]').click()");
    await check('assistant','#workspace-collab','#collab-assistant-stream',"state.view='recent';syncWorkspace();await AgentChatCollab.openRoom('r')",'','#collab-assistant-stream');
    await check('workflow','#workspace-collab','#collab-stream',"document.querySelector('[data-room-channel=workflow]').click()",'','#collab-stream');
    await check('catalog','#workspace-comfy','#cs-body',"AgentChatCollab.close({immediate:true,fromPopstate:true});window.fixtureWorkflow=true;await AgentChatComfyStudio.open();document.querySelector('#cs-tab-catalog').click()",'.cs-catalog-wrap');
    await check('loras','#workspace-comfy','#cs-body',"document.querySelector('#cs-tab-loras').click()",'.cs-lora-lib-page');
    await js('AgentChatComfyStudio.close();AgentChatComputeHub.open()');
    await delay(150);
    for(const tab of ['overview','settings','engines','fleet','ledger']) {
      await check(tab,'#workspace-compute','#workspace-compute','document.querySelector("[data-ch-tab='+tab+']").click()','.ch-shell');
    }
    const failures=[];
    for(const [name,m] of Object.entries(rows)){
      if(m.missing || m.theme!==theme || m.outside>0 || m.controlOverflow.length || m.range<1 ||
         Math.max(m.left,m.right)>1 || m.delta.some(d=>d<=0)) failures.push(name);
    }
    for(const name of ['settings','engines','fleet','ledger']) if(rows[name].width!==rows.overview.width) failures.push('width-'+name);
    if(rows.catalog.width!==rows.loras.width)failures.push('catalog-width');
    if(rows.assistant.width!==rows.workflow.width)failures.push('collab-width');
    if(width===1920 && rows.overview.width!==1480)failures.push('max-width');
    const errors=await js('return fixtureErrors.length');
    t.diagnostic(JSON.stringify({workload:width+theme,rows,failures,errors}));
    assert.equal(errors,0);
    assert.deepEqual(failures,[]);
  });
}
