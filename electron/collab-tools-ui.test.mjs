import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './edge-workspace-fixture.mjs';

test('API member tool controls save protocol in Edge',async t=>{
  const {js}=await openWorkspace(t,1280,'dark');
  const view=await js(`
    const base=window.fetch;
    const room={id:'r',name:'研发协作室',workspaceDir:'C:/demo',messages:[],tasks:[],sandboxEvents:[
      {id:'read',outputPreview:'test',tool:'read_file',actorName:'模型',status:'done',durationMs:12},
      {id:'test',tool:'run_tests',actorName:'审查',status:'timeout',durationMs:80}
    ],members:[
      {id:'m',kind:'apibot',name:'模型',botId:'x',enabled:true,role:'worker',apiType:'anthropic',toolProtocol:'inline'}
    ]};
    window.fetch=async(input,opts={})=>{
      const url=new URL(input.url||input,location.href);
      if(url.pathname.endsWith('/rooms/r/test-member')) {
        window.didTest=true;
        return Response.json({ok:true,toolProbe:{tested:true,ok:true,mode:'native',roundTrip:true}});
      }
      if(url.pathname.endsWith('/rooms/r')||url.pathname.endsWith('/rooms')){
        if(opts.body && JSON.parse(opts.body).members) {
          room.members=JSON.parse(opts.body).members;
          window.saved=room.members[0].toolProtocol;
          window.permissions=['allowBrowser','allowResearch','allowKnowledge','allowLocalMcp'].map(k=>room.members[0][k]);
        }
        return Response.json({ok:true,room,rooms:[room]});
      }
      return base(input,opts);
    };
    await window.AgentChatCollab.open();
    const q=s=>document.querySelector(s);
    const wait=()=>new Promise(r=>setTimeout(r,100));
    await wait();
    q('#collab-ins-tabs [data-tab=roster]')?.click();
    for(let i=0;i<25&&!q('.cm-tool-protocol');i++)await wait();
    const sel=q('.cm-tool-protocol');
    if(!sel)return {found:false,room:!!q('.collab-room-item'),members:document.querySelectorAll('.collab-member-card').length};
    const start=sel.value;
    const controls=['.cm-browser','.cm-research','.cm-knowledge','.cm-local-mcp'].map(q);
    const off=controls.every(el=>el && !el.checked);
    controls[0].click();
    controls[2].click();
    sel.value='native';
    sel.dispatchEvent(new Event('change',{bubbles:true}));
    q('.cm-test').click();
    for(let i=0;i<25&&!window.didTest;i++)await wait();
    q('.cm-tool-log')?.click();
    await wait();
    q('#cs-sb-filters [data-actor="all"]').click();
    await wait();
    const stats=q('#cs-sb-stats');
    stats.querySelector('summary').click();
    await wait();
    const totals=stats.textContent.includes('成功 1 · 失败 1')&&stats.textContent.includes('平均 12 ms');
    q('#cs-sb-filters [data-actor="模型"]').click();
    await wait();
    const filtered=q('#cs-sb-stats').textContent.includes('最近 1 条 · 成功 1 · 失败 0');
    const details=q('#cs-sb-term details');
    details.open=true;
    const preview=q('#cs-sb-url-input');
    preview.value='http://127.0.0.1:45000/';
    const refresh=()=>q('#collab-ins-tabs [data-tab=sandbox]').click();
    const mutations=[];
    const obs=new MutationObserver(records=>mutations.push(...records));
    obs.observe(q('#cs-sb-term'),{subtree:true,childList:true});
    for(let n=0;n<30;n++)refresh();
    await wait();
    obs.disconnect();
    const stable=mutations.length===0 && details.isConnected && details.open && stats.open &&
      q('#cs-sb-url-input')===preview && preview.value.endsWith('45000/');
    q('#cs-sb-filters [data-actor="all"]').click();
    const retained=details.isConnected && details.open && q('#cs-sb-term').children.length===2;
    q('#cs-sb-clear').click();
    const cleared=!q('#cs-sb-term details') && q('#cs-sb-stats').hidden;
    return {totals,filtered,stable,retained,cleared,start,saved:window.saved,test:window.didTest,off,permissions:window.permissions,log:!!q('#cs-sb-filters')};
  `);
  assert.deepEqual(view,{totals:true,filtered:true,stable:true,retained:true,cleared:true,start:'inline',saved:'native',test:true,off:true,permissions:[true,false,true,false],log:true});
});
