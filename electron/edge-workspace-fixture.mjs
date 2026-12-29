import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
const ui=path.resolve('platform-ui');
const edge=['ProgramFiles(x86)','ProgramFiles'].map(k=>path.join(process.env[k]||'','Microsoft','Edge','Application','msedge.exe')).find(fs.existsSync);
const fixture=fs.readFileSync('electron/site-ui.test.mjs','utf8').split('function setup()')[1].split('async function exercise')[0].trim().replace(/    if \(url\.origin===location\.origin.+?return nativeFetch\(input, options\);/,'').replace("groups: [], friends", "kbs:[], bindings:{groupIds:{},roomIds:{}}, groups: [], friends");
const html=fs.readFileSync(path.join(ui,'index.html'),'utf8').replace(/<head[^>]*>/i,tag=>tag+'<script>localStorage.setItem("collab-guide-seen-v2","1");localStorage.setItem("agent-chat-onboarding-v2",JSON.stringify({status:"skipped",version:"2.5.31-20261129-v2"}));(function()'+fixture+')()</script>');
export async function openWorkspace(t,width,theme,height=800,{studioHandler,phoneUA}={}) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-ux-edge-'));
 const server=http.createServer((req,res)=>{
  const p=new URL(req.url,'http://localhost').pathname;
  res.setHeader('Content-Security-Policy',"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; form-action 'none'");
  if(p==='/app'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(phoneUA?html.replace("window.AgentChatDesktop = { collabBridge: async () => null };","window.AgentChatBridge={};"):html);}
  if(studioHandler && p.startsWith('/studio/'))return studioHandler(req,res,p);
  const file=path.resolve(ui,'.'+p);
  if(file.startsWith(ui+path.sep)&&/\.(js|css|svg|webp|png|woff2?)$/.test(file)&&fs.existsSync(file)){
   res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');
   return fs.createReadStream(file).pipe(res);
  }
  res.writeHead(404);res.end();
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const child=spawn(edge,['--headless=new','--no-first-run','--no-default-browser-check','--disable-sync','--disable-component-update','--disable-features=msEdgeComponentUpdater,msEdgeShoppingAssistant,msEdgeNewTabPagePrerender','--disable-extensions','--disable-gpu','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+dir,'--remote-debugging-port=0','about:blank'],{windowsHide:true,stdio:'ignore'});
 const quit=once(child,'exit');
 let ws,send;
 t.after(async()=>{
   if(ws?.readyState===1)ws.send(JSON.stringify({id:9000,method:'Browser.close'}));
   await Promise.race([quit,delay(2400,undefined,{ref:false})]);ws?.close();
   if(child.exitCode===null){child.kill();await quit;}
   server.closeAllConnections();server.close();
   fs.rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:200});
 });
 const f=path.join(dir,'DevToolsActivePort');
 for(let i=0;i<150&&!fs.existsSync(f);i++)await delay(60);
 const port=Number(fs.readFileSync(f,'utf8').split('\n')[0]);
 const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 ws=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
 await new Promise(r=>ws.addEventListener('open',r,{once:true}));
 let seq=0;const pending=new Map();
 ws.onmessage=e=>{const v=JSON.parse(e.data);if(v.id)pending.get(v.id)?.(v);};
 send=(method,params={})=>new Promise((resolve,reject)=>{
  const id=++seq;
  const timer=setTimeout(()=>reject(Error(method)),10000);
  pending.set(id,v=>{clearTimeout(timer);pending.delete(id);if(v.error)reject(Error(method));else resolve(v.result);});
  ws.send(JSON.stringify({id,method,params}));
 });
 const js=async expression=>{
   const v=await send('Runtime.evaluate',{expression:'(async()=>{'+expression+'})()',awaitPromise:true,returnByValue:true});
   if(v.exceptionDetails)throw Error(v.exceptionDetails.exception?.className || 'eval');
   return v.result?.value;
 };
 await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
 if(phoneUA)await send('Network.setUserAgentOverride',{userAgent:phoneUA});
 await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/app'});
 await delay(350);
 for(let i=0;i<50 && !await js("return document.readyState==='complete' && typeof state==='object'");i++)await delay(100);
 await js(`saveTheme({mode:'${theme}'});document.body.dataset.theme='${theme}';
 document.querySelector('#auth')?.classList.add('hidden');document.querySelector('#home').classList.remove('hidden');document.querySelector('#app-boot-splash')?.remove();
 Object.assign(state,{myId:'one',myName:'体验',view:'recent',groups:[{id:'g',name:'工作群',members:[],channels:[]}],target:{kind:'group',id:'g',channelId:''}});
 document.body.classList.add('chat-open');window.AiryUI?.setCompactHome?.(false);drawConversation();`);
 return {js,send};
}
