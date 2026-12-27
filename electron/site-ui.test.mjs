import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createComfyStudioManager } from '../src/comfy-studio/studio-manager.js';
import { cardPng } from '../scripts/fixtures/character-png.mjs';
const edge = ['ProgramFiles(x86)', 'ProgramFiles'].map(k =>
  path.join(process.env[k] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(p => fs.existsSync(p));
const ui = path.resolve(import.meta.dirname, '../platform-ui');

function setup() {
  const errors = window.fixtureErrors = [];
  window.addEventListener('error', e => {
    if (e.error) errors.push([e.error.name, (e.filename || '').split('/').pop().split('?')[0], e.lineno]);
  });
  window.addEventListener('unhandledrejection', e => errors.push(['promise', e.reason?.name, e.reason?.stack?.split('\n')[1]?.match(/[\w-]+\.js[^:]*:\d+/)?.[0]]));
  const requests = window.fixtureRequests = {};
  window.open = () => null;
  window.confirm = () => false;
  window.alert = () => {};
  window.WebSocket = class extends EventTarget { static OPEN = 1; readyState = 0; close() {} send() {} };
  window.EventSource = class extends EventTarget { close() {} };
  window.AgentChatDesktop = { collabBridge: async () => null };
  const nativeFetch = window.fetch;
  window.fetch = async (input, options) => {
    const url = new URL(input.url || input, location.href);
    const p = url.pathname;
    if (url.origin === location.origin && /\.(js|css|svg)$/.test(p)) return nativeFetch(input, options);
    requests[p] = 1 + (requests[p] || 0);
    if (url.origin===location.origin && /^\/api\/collab\/comfy\/(kb|characters|mcp|automation)\//.test(p)) return nativeFetch(input, options);
    const data = { ok: true, list: [], groups: [], friends: [], users: [], rooms: [], bots: [], workflows: [],
      adapters: [], items: [], agents: [], messages: [], members: [], cliTools: [], models: [],
      settings: {}, enabled: true, config: { enabled: true }, hardware: { gpus: [] },
      overview: { profile: 'balanced', hardware: { gpus: [] }, engines: {}, profiles: [], logs: [] },
      catalog: [], inventory: {}, jobs: [], presets: [], status: {}, outputs: [], skills: [], remoteDevices: [] };
    if (p === '/api/apibots') data.bots = [{ id: 'demo-bot', name: '本地演练助手', enabled: true, kind:'api', model: 'test' }];
    if (p.endsWith('/cli-bots')) data.bots = [{ id:'cmd', name:'模拟本地助手', status:'offline', enabled:true }];
    if (p.endsWith('/rooms')) data.rooms = [{ id:'r', name:'研发协作室', messages: [], members: [], tasks: [] }];
    if (p.endsWith('/rooms/r')) data.room = {id:'r', name:'研发协作室', messages: [], members: [], tasks: []};
    return Response.json(data);
  };
}

async function exercise(theme) {
  const report = { width: innerWidth, pages: {}, errors: window.fixtureErrors, checks: {} };
  const wait = (ms = 220) => new Promise(r => setTimeout(r, ms));
  const q = selector => document.querySelector(selector);
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const contrast = el => {
    const rgb = css => css.match(/[\d.]+/g)?.map(Number);
    const mix = (fg,bg) => bg.map((v,i) => Math.round(v + (fg[i] - v)*(fg[3] ?? 1)));
    const lum = col => col.reduce((sum,c,i) => sum + [0.2126,0.7152,0.0722][i] * ((c/255<=0.04045)?c/3294.6:((c/255+0.055)/1.055)**2.4),0);
    let chain = [], bg = [255,255,255];
    for (let node = el; node; node = node.parentElement) chain.push(getComputedStyle(node));
    for(const css of [...chain].reverse()) bg=mix(rgb(css.backgroundColor),bg);
    const fg = rgb(chain[0].color);
    fg[3] = (fg[3]??1)*Number(chain[0].opacity);
    const a=lum(bg),b=lum(mix(fg,bg));
    return +((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)).toFixed(2);
  };
  const measure = async (name, selector) => {
    await wait();
    const el = q(selector);
    const rect = el?.getBoundingClientRect();
    const outside = el ? [...el.querySelectorAll('button')].filter(b => {
      if (!visible(b)) return false;
      const r = b.getBoundingClientRect();
      if (r.right <= innerWidth + 2 && r.left >= -2) return false;
      for (let p = b.parentElement; p && p !== el; p = p.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(p).overflowX)) return false;
      }
      return true;
    }).map(b => b.id || b.classList[0] || 'button').slice(0, 5) : [];
    const sample = el && [...el.querySelectorAll('h1,h2,h3,h4,b,strong,.lkb-badge,.mh-name,.cbm-badge.ok,.cbm-tab,.msg-text,.message-text,.bubble,.text')].filter(n => visible(n) && n.innerText.trim()).slice(0,10);
    const colors = sample?.map(n => [n.classList[0]||n.tagName,contrast(n),...(contrast(n)<4.5?[n.parentElement.classList[0],getComputedStyle(n).color,getComputedStyle(el).backgroundColor]:[])]);
    report.pages[name] = { colors, visible: visible(el), width: Math.round(rect?.width || 0),
      overflow: Math.max(0,(el?.scrollWidth||0)-(el?.clientWidth||0),Math.round((rect?.right||0)-innerWidth),Math.round(-(rect?.left||0))),
      body: Math.max(0, document.documentElement.scrollWidth - innerWidth), text: (el?.innerText || '').trim().length, outside };
  };
  try {
    await wait(450);
    saveTheme({ mode:theme });
    document.body.dataset.theme = theme;
    q('#auth')?.classList.add('hidden');
    q('#home').classList.remove('hidden');
    q('#app-boot-splash')?.remove();
    Object.assign(state, { myId:'one', myName:'本地测试', view:'recent',
      groups: [{id:'g',name:'工作群',members:[], channels:[]}], target:{kind:'group',id:'g',channelId:''} });
    state.messages.set('group:g', Array.from({length:24}, (_,i) => ({id:'m'+i, kind:'group', from:'two', senderName:'同事', text:'群聊回归测试第'+i+'条', ts:Date.now()+i})));
    document.body.classList.add('chat-open');
    window.AiryUI?.setCompactHome?.(false);
    drawConversation();
    await measure('chat','#chat');
    state.view='apibots'; syncWorkspace();
    await measure('ai','#workspace-apibots');
    state.view='recent'; syncWorkspace();
    await window.AgentChatCollab.open();
    await measure('collab','#workspace-collab');
    window.AgentChatCollab.close({immediate:true,fromPopstate:true});
    if (!window.AgentChatComfyStudio) await new Promise((resolve,reject)=>{
      const s=document.createElement('script');s.src='/comfy-studio.min.js';s.onload=resolve;s.onerror=reject;document.head.append(s);
    });
    await AgentChatComfyStudio.open();
    await measure('comfy','#workspace-comfy');
    AgentChatComfyStudio.close();
    AgentChatComputeHub.open();
    await measure('compute','#workspace-compute');
    const body = q('#workspace-compute .ch-shell');
    const before = fixtureRequests['/api/collab/comfy/compute/overview'];
    await AgentChatComputeHub.refresh();
    report.checks.stableOverview = !!body && body.isConnected;
    AgentChatComputeHub.close();
    await AgentChatComputeHub.refresh();
    report.checks.hiddenOverview = fixtureRequests['/api/collab/comfy/compute/overview'] === before+1;
    state.view='memory';syncWorkspace();
    await measure('memory','#workspace-memory');
    state.view='recent';syncWorkspace();
    report.checks.memorySuspended = !q('#workspace-memory').dataset.loaded;
    state.view='memory';syncWorkspace();
    await wait();
    report.checks.memoryReturned = visible(q('#workspace-memory .mh-stage'));
    const until=async(label,fn)=>{
      report.stage=label;
      for(let i=0;i<80;i++){if(fn()){delete report.stage;return;}await wait(40);}
      throw new Error('Timed out');
    };
    const change=(sel,value)=>{
      const n=q(sel);n.value=value;n.dispatchEvent(new Event('input',{bubbles:true}));
    };
    const panel='#workspace-plugins .workspace-body:not([hidden]) .lkb-root';
    const root='/api/collab/comfy/';
    await AgentChatCollabBridge.privateLocalApi(root+'kb/create',{method:'POST',body:JSON.stringify({name:'UI fixture'})});
    q('[data-mh=kb]').click();
    await until('kb-load',()=>q('[data-lkb-bind-room]'));
    q('[data-lkb-addtab=note]').click();
    change('#lkb-note-title','fixture');
    change('#lkb-note-content','forest meadow aurora');
    q('#lkb-add-note').click();
    await until('index-note',()=>q('[data-lkb-rm-src]:not(:disabled)'));
    await measure('knowledge','#workspace-memory .mh-kb .lkb-root');
    q('[data-lkb-bind-room]').click();
    await until('kb-binding',()=>q('[data-lkb-bind-room]:checked:not(:disabled)'));
    const libs=await AgentChatCollabBridge.privateLocalApi(root+'kb/overview');
    report.checks.binding=!!libs.bindings.roomIds.r?.length && !!q('#lkb-progress') && !!q('#lkb-provider') && !!q('#lkb-pdf');
    q('[data-mh=kb]').click();
    await AgentChatLocalKB.openRoom('r');
    change('#lkb-room-dialog input','forest meadow');
    q('#lkb-room-dialog form button').click();
    await until('room-hit',()=>q('#lkb-room-dialog output').textContent.includes('aurora'));
    q('#lkb-room-dialog button').click();
    report.checks.roomClosed=!q('#lkb-room-dialog');
    const png=new File([Uint8Array.from(atob(window.fixturePng),c=>c.charCodeAt(0))],'fixture.png',{type:'image/png'});
    const transfer=new DataTransfer();transfer.items.add(png);
    const memoryCard=q('#workspace-memory [data-open-characters]');
    report.checks.memoryEntry=visible(memoryCard);
    memoryCard.click();
    await until('picker',()=>q('#ac-characters input[type=file]:not(:disabled)'));
    const picker=q('#ac-characters input[type=file]');
    picker.files=transfer.files;picker.dispatchEvent(new Event('change',{bubbles:true}));
    await until('import',()=>q('#ac-characters [data-book]')?.textContent.includes('世界书 1'));
    q('#ac-characters details').open=true;
    await measure('characters','#ac-characters');
    change('#ac-characters [data-endpoint]',location.origin+'/v1');
    change('#ac-characters [data-text]','lighthouse signal');
    q('#ac-characters [type=submit]').click();
    await until('reply',()=>q('#ac-characters [data-messages]')?.children.length===3);
    report.checks.worldbook=q('#ac-characters output').textContent.includes('已引用') && q('#ac-characters img').naturalWidth===1;
    q('#ac-characters [data-close]').click();
    await until('close',()=>!q('#ac-characters'));
    state.view='apibots';syncWorkspace();await wait();
    const aiCard=q('#workspace-apibots [data-open-characters]');
    report.checks.aiEntry=visible(aiCard);
    aiCard.click();
    await until('history',()=>q('#ac-characters [data-messages]')?.children.length===3);
    const drop=new DataTransfer();drop.items.add(png);
    report.checks.dropHandled=!q('#ac-characters').dispatchEvent(new DragEvent('drop',{dataTransfer:drop,bubbles:true,cancelable:true}));
    await until('drop',()=>q('#ac-characters output')?.textContent.includes('已有角色'));
    report.checks.singleBot=q('#ac-characters [data-bots]').options.length===1;
    q('#ac-characters [data-close]').click();
    await until('close-again',()=>!q('#ac-characters'));
    state.view='plugins';syncWorkspace();await wait();
    q('[data-plug-tab=mcp]').click();
    await until('stdio-tools',()=>q('[data-mcp-private]'));
    q('[data-mcp-tool-row] details').open=true;
    change('[data-mcp-scope]','{"limit":{"min":1,"max":3}}');
    q('[data-mcp-private]').click();
    await until('permission',()=>q('[data-mcp-private]:checked:not(:disabled)'));
    q('[data-mcp-tool-row] details').open=true;
    q('#mcp-history').open=true;
    report.checks.permissions=!!q('#mcp-history time') && q('[data-mcp-scope]').value.includes('limit');
    await measure('mcp',panel);
    q('[data-plug-tab=auto]').click();await wait();
    q('#auto-new').click();
    await until('editor',()=>q('#ac-auto-editor[open]'));
    change('[data-k=name]','自主测试');
    change('[data-trigger] [data-k=type]','folder_watch');
    change('[data-k=watchDir]','C:/mock');
    change('[data-step="0"] [data-k=type]','write_file');
    change('[data-k=outputDir]','C:/mock/out');
    report.checks.noLoop=q('#auto-save').disabled && q('#ac-auto-editor output').textContent.includes('防死循环');
    await measure('automation','#ac-auto-editor');
    change('[data-trigger] [data-k=type]','interval');
    change('[data-k=intervalMin]',1);
    report.checks.interval=q('#auto-save').disabled;
    change('[data-trigger] [data-k=type]','cron');
    change('[data-k=cron]','10 8 * * *');
    const step='[data-step="0"] [data-k=type]';
    change(step,'rss_fetch');
    report.checks.rss=!!q('[data-step] [data-k=url]');
    change(step,'kb_search');
    report.checks.kbOption=!!q('[data-step] [data-k=kbIds]');
    change(step,'local_llm');
    report.checks.prompt=!!q('[data-k=prompt]') && !!q('[data-k=endpointUrl]');
    change(step,'kb_search');
    q('[data-k=kbIds]').click();
    change('[data-k=query]','forest meadow');
    q('[data-act=add]').click();
    change('[data-k=message]','{{prev}}');
    q('#auto-save').click();
    await until('workflow',()=>q('[data-auto-edit]')&&!q('#ac-auto-editor[open]'));
    q('[data-auto-edit]').click();
    await until('workflow-edit',()=>q('#ac-auto-editor[open]'));
    report.checks.persisted=q('[data-k=cron]')?.value==='10 8 * * *' && q('[data-k=message]')?.value==='{{prev}}' && q('[data-k=kbIds]').checked;
    q('#ac-auto-editor [data-act=close]').click();
    await until('editor-close',()=>!q('#ac-auto-editor[open]'));
    // No network socket exists in this profile. Exercise the actual notice
    // claim and serializer with a group the simulated account belongs to.
    const prevSocket=state.ws;
    const packets=[];
    state.ws={readyState:1,send:raw=>{const msg=JSON.parse(raw);if(msg.type==='message')packets.push(msg);}};
    q('[data-auto-run]').click();
    await until('local-notification',()=>[...document.querySelectorAll('.toast-text')].some(n=>n.textContent.includes('aurora')));
    report.checks.privateNoSocket=packets.length===0;
    q('[data-auto-edit]').click();
    await until('group-editor',()=>q('#ac-auto-editor[open]'));
    change('[data-step="1"] [data-k=type]','notify_group');
    report.checks.privateGroupBlocked=q('#auto-save').disabled && q('#ac-auto-editor output').textContent.includes('私密');
    q('[data-step="0"] [data-act=remove]').click();
    change('[data-k=groupId]','g');
    change('[data-k=message]','group-fixture');
    report.checks.optInRequired=q('#auto-save').disabled;
    q('[data-k=confirmGroupPush]').click();
    q('#auto-save').click();
    await until('save-public',()=>!q('#ac-auto-editor'));
    q('[data-auto-run]').click();
    await until('public-notification',()=>packets.length===1);
    report.checks.mockGroup=packets[0].kind==='group' && packets[0].text==='group-fixture' && packets[0].groupId==='g';
    const notices=await AgentChatCollabBridge.privateLocalApi(root+'automation/notices',{method:'POST',body:JSON.stringify({groups:['g']})});
    report.checks.noRepeat=notices.notices.length===0;
    state.ws=prevSocket;
    q('[data-plug-tab=plugins]').click();
    state.view='recent';syncWorkspace();
    await window.openCliBotModal('mounted');
    await measure('cli','#cli-bot-dialog');
    await window.openCliBotModal('mounted');
    const close = q('#cbm-close'), r=close.getBoundingClientRect();
    report.checks.closeClickable = close.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    close.click();
    const calls = fixtureRequests['/api/collab/cli-bots'];
    await wait(2900);
    report.checks.cliPollStopped = fixtureRequests['/api/collab/cli-bots'] === calls;
    report.checks.dialogClosed = !q('#cli-bot-dialog');
    report.checks.computeClosed = !visible(q('#workspace-compute'));
    report.checks.studioClosed = !AgentChatComfyStudio.isOpen() && !AgentChatCollab.isOpen();
    report.checks.theme = document.documentElement.dataset.theme === theme;
  } catch(e) { report.fatal = [e.name, e.stack?.split('\n').slice(1,3).map(l => l.match(/(?:[\w-]+\.js|app)[^:]*:\d+:\d+/)?.[0])]; }
  parent.postMessage({kind:'complete',report}, location.origin);
}

for (const [width,theme] of [[360,'light'],[1280,'dark']]) test('Edge site '+width+' '+theme, async t => {
  assert.ok(edge);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-site-'));
  const manager=createComfyStudioManager({dataDir:path.join(dir,'data'),listKnowledgeRooms:()=>[{id:'r',name:'研发协作室'}]});
  const mcp=manager.getLocalMcpHub();
  let server, hit=false;
  t.after(async()=>{
    server?.closeAllConnections();server?.close();
    await mcp.dispose();manager.dispose();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:250});
  });
  const script=path.join(dir,'mock.mjs');
  fs.writeFileSync(script,`import {createInterface} from 'node:readline';
    for await(const line of createInterface({input:process.stdin})){
      const {id,method}=JSON.parse(line);
      if(!id)continue;
      const result=method==='tools/list'?{tools:[{name:'demo',inputSchema:{type:'object'}}]}:{content:[]};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    }`);
  const serverId=mcp.upsertServer({name:'本机演练',command:'node',args:[script]}).server.id;
  await mcp.connectServer(serverId);
  mcp.setToolPolicy({serverId,toolName:'demo',enabled:true,allowAuto:true});
  await mcp.callTool({serverId,toolName:'demo',args:{}});
  server = http.createServer(async(req,res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Content-Security-Policy',"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; form-action 'none'");
    if (p === '/v1/chat/completions') {
      let raw=''; for await(const buf of req) raw+=buf;
      hit=raw.includes('sapphire') && !raw.includes('discarded');
      return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'mock'}}]}));
    }
    if (/^\/api\/collab\/comfy\/(?:kb|characters|mcp|automation)\//.test(p)){
      res.setHeader('Content-Type','application/json');
      try {
        const handled=await manager.handleRoute(req,res,new URL(req.url,'http://localhost'),'one',{
          isLocal:true,body:async(_req,limit)=>{
            let raw='';for await(const b of req){raw+=b;if(raw.length>limit)throw Error();}
            return JSON.parse(raw||'{}');
          },json:(r,code,body)=>{r.statusCode=code;r.end(JSON.stringify(body));},
        });
        if(!handled && !res.writableEnded){res.statusCode=404;res.end('{}');}
      } catch {res.statusCode=500;res.end('{}');}
      return;
    }
    if (p === '/' || p === '/app') {
      res.setHeader('Content-Type','text/html;charset=utf-8');
      if (p === '/') return res.end('<!doctype html><style>body{margin:0;overflow:hidden}iframe{border:0}</style><script>addEventListener("message",e=>{if(e.data?.kind==="complete")document.body.dataset.result=encodeURIComponent(JSON.stringify(e.data.report))})</script><body><iframe src="/app" width="'+width+'" height="800"></iframe>');
      const html = fs.readFileSync(path.join(ui,'index.html'),'utf8')
        .replace(/<head[^>]*>/i, tag => tag+'<script>window.fixturePng="'+cardPng().toString('base64')+'";('+setup.toString()+')()</script>')
        .replace(/<\/body>/i, () => '<script>window.addEventListener("load",()=>('+exercise.toString()+')("'+theme+'"))</script></body>');
      return res.end(html);
    }
    const file = path.resolve(ui, '.'+p);
    if (file.startsWith(ui+path.sep) && /\.(js|css|svg|webp|png|woff2?)$/.test(file) && fs.existsSync(file)) {
      res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)] || 'application/octet-stream');
      return fs.createReadStream(file).pipe(res);
    }
    res.writeHead(404);res.end();
  });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  const { stdout } = await promisify(execFile)(edge,['--headless=new','--no-first-run','--no-default-browser-check','--disable-sync','--disable-extensions','--disable-gpu','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+path.join(dir,'edge'),'--window-size=1380,880','--virtual-time-budget=30000','--dump-dom','http://127.0.0.1:'+server.address().port+'/'], { timeout:30000,windowsHide:true,maxBuffer:4*1024*1024 });
  const result = JSON.parse(decodeURIComponent(stdout.match(/data-result="([^"]+)"/)?.[1] || '{}'));
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.width,width);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.fatal,undefined);
  assert.equal(hit,true);
  assert.equal(Object.keys(result.pages).length,11);
  for (const [name,view] of Object.entries(result.pages)) {
    assert.ok(view.visible && view.width>150 && view.text>0,name+' content');
    assert.ok(view.colors?.length && view.colors.every(sample => sample[1] >= 4.5),name+' text contrast');
    assert.ok(view.overflow<=2 && view.body<=2 && !view.outside.length,name+' overflow');
  }
  assert.ok(Object.values(result.checks).every(Boolean));
});
