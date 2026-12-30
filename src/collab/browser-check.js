import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { redactSecrets } from '../platform-collab-security.js';

let busy = false;
export const browserDefinition = {type:'function',function:{
  name:'browser_check',description:'用隔离 Edge 测试工作区自包含 HTML。actions 为 click、fill、select、check（value 为 true/false）、assertVisible、assertText 步骤数组，每步含 CSS selector，可带 value。脚本可运行，网络与下载关闭。截图只保存到本机临时验证目录。',
  parameters:{type:'object',required:['path','actions'],properties:{path:{type:'string'},width:{type:'integer'},
    actions:{type:'array',items:{type:'object',properties:{action:{type:'string',enum:['click','fill','select','check','assertVisible','assertText']},selector:{type:'string'},value:{type:'string'}},required:['action','selector']}}}}
}};

// One disposable profile per test. No connections to a running browser or application server.
export async function browserCheck(file, scratch, {width,actions}, parent) {
  if (busy) throw Error('已有页面在验收，请稍后重试。');
  if (!Array.isArray(actions) || actions.length>15 || actions.some(a=>!['click','fill','select','check','assertVisible','assertText'].includes(a?.action) ||
      !a.selector || typeof a.selector!=='string' || a.selector.length>240 ||
      (!['click','assertVisible'].includes(a.action) && (typeof a.value!=='string' || a.value.length>1000 || (a.action==='assertText' && !a.value)))))
    throw Error('请提供最多 15 个点击、填写或文字验证步骤。');
  if (!/\.html?$/i.test(file)) throw Error('只支持工作区中的 HTML 文件。');
  const timeout=AbortSignal.timeout(35000);
  const signal=parent?AbortSignal.any([parent,timeout]):timeout;
  busy=true;
  let dir,child,ws,closed;
  const pending=new Map();
  const stop=()=>{for(const reject of pending.values())reject(Error('Edge 检查已取消'));ws?.close();};
  try {
    const st=await fs.stat(file);
    if(!st.isFile() || st.size>512*1024)throw Error('请使用 512 KB 内的独立页面。');
    const html=await fs.readFile(file,{encoding:'utf8',signal});
    let edge;
    for(const key of ['ProgramFiles(x86)','ProgramFiles']){
      if(!process.env[key] || !path.isAbsolute(process.env[key]))continue;
      const exe=path.join(process.env[key],'Microsoft','Edge','Application','msedge.exe');
      if((await fs.stat(exe).catch(()=>null))?.isFile()){edge=exe;break;}
    }
    if(!edge || typeof WebSocket==='undefined')throw Error('请安装 Edge 并使用支持 WebSocket 的客户端。');
    dir=await fs.mkdtemp(path.join(os.tmpdir(),'ac-verify-'));
    child=spawn(edge,['--headless=new','--no-first-run','--no-default-browser-check','--disable-sync',
      '--disable-background-networking','--disable-features=msEdgeComponentUpdater,msEdgeShoppingAssistant,msEdgeNewTabPagePrerender','--disable-component-update','--disable-extensions','--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=127.0.0.1:1','--proxy-bypass-list=<-loopback>',
      '--remote-debugging-port=0','--user-data-dir='+dir,'about:blank'],{windowsHide:true,stdio:'ignore'});
    closed=once(child,'exit').catch(()=>{});
    let page;
    while(!page && child.exitCode===null && child.pid){
      await delay(80,null,{signal});
      try {
        const port=Number((await fs.readFile(path.join(dir,'DevToolsActivePort'),'utf8')).split('\n')[0]);
        if(!Number.isInteger(port)||port<1024)continue;
        const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal,redirect:'error'})).json();
        const id=targets.find(t=>t.type==='page'&&t.url==='about:blank')?.id;
        if(/^[a-f0-9]+$/i.test(id))page='ws://127.0.0.1:'+port+'/devtools/page/'+id;
      }catch{}
    }
    if(!page)throw Error('Edge 启动失败。');
    ws=new WebSocket(page);
    await new Promise((resolve,reject)=>{
      ws.onopen=resolve;ws.onerror=()=>reject(Error('无法连接隔离 Edge'));
      signal.addEventListener('abort',()=>reject(Error('Edge 启动超时')),{once:true});
    });
    signal.addEventListener('abort',stop,{once:true});
    let seq=0, iframeSession;
    const callbacks=new Map(),errors=[],network=[];
    ws.onclose=()=>{for(const reject of pending.values())reject(Error('Edge 已关闭'));};
    ws.onmessage=e=>{
      const {id,result,error,method,params}=JSON.parse(e.data);
      if (method==='Target.attachedToTarget' && params.targetInfo.type==='iframe' && !iframeSession) {
        iframeSession=params.sessionId;
        void (async()=>{
          await send('Runtime.enable',{},iframeSession);
          await send('Network.enable',{},iframeSession);
          await send('Network.setBlockedURLs',{urls:['http://*','https://*','file://*','ws://*','wss://*']},iframeSession);
          await send('Runtime.runIfWaitingForDebugger',{},iframeSession);
        })().catch(()=>{});
      }
      if(id)return callbacks.get(id)?.(result,error);
      if(errors.length<10 && method==='Runtime.exceptionThrown')errors.push(params.exceptionDetails.text);
      if(errors.length<10 && method==='Runtime.consoleAPICalled' && params.type==='error')
        errors.push(String(params.args?.[0]?.value||'console.error').slice(0,180));
      if(network.length<10 && method==='Network.loadingFailed')network.push(params.blockedReason||params.errorText);
    };
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
      signal.throwIfAborted();
      const id=++seq;
      const finish=(r,err)=>{callbacks.delete(id);pending.delete(id);if(err)reject(Error(method+' 失败'));else resolve(r);};
      callbacks.set(id,finish);pending.set(id,()=>finish(null,true));
      ws.send(JSON.stringify({id,method,params,sessionId}));
    });
    for(const name of ['Page','Runtime','Network'])await send(name+'.enable');
    await send('Browser.setDownloadBehavior',{behavior:'deny'});
    await send('Network.setBlockedURLs',{urls:['http://*','https://*','file://*','ws://*','wss://*']});
    await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    width=width===360?360:1280;
    await send('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});
    const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-src about:";
    const host='<!doctype html><meta http-equiv="Content-Security-Policy" content="'+policy+'"><body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh;display:block"></iframe>';
    await send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true});
    const markup=host.replace('<iframe ', '<iframe srcdoc="'+html.replaceAll('&','&amp;').replaceAll('"','&quot;')+'" ');
    await send('Page.navigate',{url:'data:text/html;charset=utf-8;base64,'+Buffer.from(markup).toString('base64')});
    // A sandboxed frame can switch to its own CDP session after navigation.
    // Wait for the final document, never retry a user action on a different page.
    let contextId, frameSession;
    const readyUntil=performance.now()+8000;
    while(performance.now()<readyUntil){
      signal.throwIfAborted();
      frameSession=iframeSession;
      try{
        const {frameTree}=await send('Page.getFrameTree',{},frameSession);
        const frame=frameSession?frameTree.frame:frameTree.childFrames?.[0]?.frame;
        if(frame?.url==='about:srcdoc'){
          const ctx=await send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'ac-test'},frameSession);
          const state=await send('Runtime.evaluate',{expression:"location.href==='about:srcdoc' && document.readyState==='complete'",contextId:ctx.executionContextId,returnByValue:true},frameSession);
          if(state.result?.value===true && frameSession===iframeSession){contextId=ctx.executionContextId;break;}
        }
      }catch(e){if(signal.aborted||ws.readyState!==1)throw e;}
      await delay(80,null,{signal});
    }
    if(!contextId)throw Error('测试页在 8 秒内未就绪，请检查页面脚本或稍后重试。');
    const evaluate=async expression=>{
      const res=await send('Runtime.evaluate',{expression,contextId,returnByValue:true},frameSession);
      if(res.exceptionDetails)throw Error('选择器错误或页面已离开。');
      return res.result.value;
    };
    const steps=[];
    for(const {selector,value,action} of actions) {
      const script='('+function(selector,value,action){
        const el=document.querySelector(selector);
        if(!el?.getClientRects().length || el.disabled || getComputedStyle(el).visibility==='hidden')return false;
        el.scrollIntoView({block:'center'});
        const r=el.getBoundingClientRect();
        for(let p=el;p;p=p.parentElement)if(Number(getComputedStyle(p).opacity)===0)return false;
        const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;
        const y=(Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2;
        if(!el.contains(document.elementFromPoint(x,y)))return false;
        if(action==='assertText')return el.innerText?.includes(value)===true;
        if(action==='select'){
          if(!el.matches('select')||![...el.options].some(o=>o.value===value&&!o.matches(':disabled')))return false;
          el.value=value;
          for(const type of ['input','change'])el.dispatchEvent(new Event(type,{bubbles:true}));
          return el.value===value;
        }
        if(action==='check'){
          if(!el.matches('input[type=checkbox]')||!['true','false'].includes(value))return false;
          if(String(el.checked)!==value)el.click();
          return String(el.checked)===value;
        }
        if(action==='click')el.click();
        if(action==='fill'){
          if(!el.matches('textarea,input:not([type=file]):not([type=password])'))return false;
          el.value=value;
          for(const type of ['input','change'])el.dispatchEvent(new Event(type,{bubbles:true}));
        }
        return true;
      }.toString()+')(...'+JSON.stringify([selector,value,action])+')';
      let ok=false;
      for(let retry=0;retry<12 && !(ok=await evaluate(script));retry++)await delay(100,null,{signal});
      steps.push({action,ok});
      if(!ok)break;
      await delay(80,null,{signal});
    }
    const overflow=await evaluate('Math.max(0,document.documentElement.scrollWidth-innerWidth)');
    const {data}=await send('Page.captureScreenshot',{format:'png'});
    // Inspect our own screenshot in the trusted outer page, never in the supplied frame.
    const sample=async src=>{
      const img=new Image(); img.src=src; await img.decode();
      const canvas=document.createElement('canvas');
      canvas.width=img.width; canvas.height=img.height;
      const ctx=canvas.getContext('2d'); ctx.drawImage(img,0,0);
      const rgba=ctx.getImageData(0,0,img.width,img.height).data;
      let changed=0;
      for(let i=4;i<rgba.length;i+=4)
        if(rgba[i]!==rgba[0]||rgba[i+1]!==rgba[1]||rgba[i+2]!==rgba[2])changed++;
      return {width:img.width,height:img.height,uniform:changed===0};
    };
    const visual=(await send('Runtime.evaluate',{expression:'('+sample.toString()+')('+JSON.stringify('data:image/png;base64,'+data)+')',awaitPromise:true,returnByValue:true})).result?.value;
    if(!visual?.width)throw Error('截图无法解码，未通过视觉检查。');
    await fs.mkdir(scratch,{recursive:true});
    if((await fs.lstat(scratch)).isSymbolicLink() || path.relative(await fs.realpath(path.dirname(scratch)),await fs.realpath(scratch))!==path.basename(scratch))throw Error('截图目录不能是链接。');
    const name='edge-'+randomUUID()+'.png';
    await fs.writeFile(path.join(scratch,name),Buffer.from(data,'base64'),{flag:'wx',signal});
    return redactSecrets(JSON.stringify({width,steps,overflow,errors,network,screenshot:'.collab-scratch/'+name,
      visual,passed:!visual.uniform&&steps.every(s=>s.ok)&&!errors.length&&!network.length&&!overflow}));
  } finally {
    signal.removeEventListener('abort',stop);
    if(ws?.readyState===1)ws.send(JSON.stringify({id:9999,method:'Browser.close'}));
    ws?.close();
    if(closed){
      await Promise.race([closed,delay(1500,null,{ref:false})]);
      if(child.exitCode===null && child.pid){child.kill();await closed;}
    }
    if(dir)await fs.rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:200}).catch(()=>{});
    busy=false;
  }
}
