import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
    const sample = el && [...el.querySelectorAll('h1,h2,h3,b,strong,.mh-name,.cbm-badge.ok,.cbm-tab,.msg-text,.message-text,.bubble,.text')].filter(n => visible(n) && n.innerText.trim()).slice(0,10);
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
  t.after(() => fs.rmSync(dir, {recursive:true,force:true,maxRetries:8,retryDelay:250}));
  const server = http.createServer((req,res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Content-Security-Policy',"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; form-action 'none'");
    if (p === '/' || p === '/app') {
      res.setHeader('Content-Type','text/html;charset=utf-8');
      if (p === '/') return res.end('<!doctype html><style>body{margin:0;overflow:hidden}iframe{border:0}</style><script>addEventListener("message",e=>{if(e.data?.kind==="complete")document.body.dataset.result=encodeURIComponent(JSON.stringify(e.data.report))})</script><body><iframe src="/app" width="'+width+'" height="800"></iframe>');
      const html = fs.readFileSync(path.join(ui,'index.html'),'utf8')
        .replace(/<head[^>]*>/i, tag => tag+'<script>('+setup.toString()+')()</script>')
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
  t.after(() => { server.closeAllConnections();server.close(); });
  const { stdout } = await promisify(execFile)(edge,['--headless=new','--no-first-run','--no-default-browser-check','--disable-sync','--disable-extensions','--disable-gpu','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+dir,'--window-size=1380,880','--virtual-time-budget=9000','--dump-dom','http://127.0.0.1:'+server.address().port+'/'], { timeout:30000,windowsHide:true,maxBuffer:4*1024*1024 });
  const result = JSON.parse(decodeURIComponent(stdout.match(/data-result="([^"]+)"/)?.[1] || '{}'));
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.width,width);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.fatal,undefined);
  assert.equal(Object.keys(result.pages).length,7);
  for (const [name,view] of Object.entries(result.pages)) {
    assert.ok(view.visible && view.width>150 && view.text>0,name+' content');
    assert.ok(view.colors?.length && view.colors.every(sample => sample[1] >= 4.5),name+' text contrast');
    assert.ok(view.overflow<=2 && view.body<=2 && !view.outside.length,name+' overflow');
  }
  assert.ok(Object.values(result.checks).every(Boolean));
});
