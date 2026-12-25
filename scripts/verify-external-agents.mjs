import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
async function listen(s){
  s.listen(0,'127.0.0.1');await once(s,'listening');
  return 'http://127.0.0.1:'+s.address().port;
}
export async function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent79-'));
  const probe=http.createServer(),base=await listen(probe);
  await new Promise(r=>probe.close(r));
  const ui=path.join(dir,'ui-override');
  fs.mkdirSync(ui);
  const env={...process.env,QQA_PLATFORM_DATA_DIR:dir,QQA_UI_OVERRIDE_DIR:ui,QQA_PLATFORM_HOST:'127.0.0.1',QQA_PLATFORM_PORT:new URL(base).port,QQA_LOCAL_WEB_BRIDGE:'0'};
  for(const k of ['QQA_LOCAL_WEB_OWNER','QQA_PLATFORM_AUTO_TUNNEL','QQA_PLATFORM_ADMIN_TOKEN'])delete env[k];
  const child=spawn(process.execPath,['src/platform-server.js'],{cwd:root,env,stdio:'ignore',windowsHide:true});
  async function close(){
    if(child.exitCode===null){child.kill();await once(child,'exit')}
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  }
  async function call(token,route,method='GET',data,code=200){
    const r=await fetch(base+'/api/'+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)});
    assert.equal(r.status,code,method+' '+route+' HTTP '+r.status);
    return r.json();
  }
  const register=async id=>(await call('','register','POST',{id,displayName:id,password:crypto.randomUUID()+'Aa2!'},201)).account.token;
  try{
    for(let i=0;i<100;i++){
      if(child.exitCode!==null)throw Error('server exit');
      if(await fetch(base+'/app/').then(r=>r.ok,()=>false))break;
      await wait(150);
    }
    return {dir,ui,base,call,close,register};
  }catch(e){await close();throw e}
}

async function browserRun(report) {
  const q=s=>document.querySelector(s);
  let step='login';
  async function until(fn){
    for(let n=0;n<100;n++){
      if(fn())return;
      await new Promise(r=>setTimeout(r,50));
    }
    throw Error();
  }
  const click=s=>q(s).click();
  const row='#external-list details';
  const has=s=>q(row+' summary')?.textContent.includes(s);
  try{
    if(!localStorage.getItem('agent-chat-token')){
      const r=await fetch('/api/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'edge_agent',displayName:'Edge',password:crypto.randomUUID()+'Aa1!'})});
      localStorage.setItem('agent-chat-token',(await r.json()).account.token);
      location.reload();return;
    }
    step='open AI';
    state.view='apibots';syncWorkspace();
    await until(()=>q('#external-agents-open')?.getClientRects().length);
    click('#external-agents-open');
    step='load';
    await until(()=>q('#external-add')?.disabled===false);
    if(!sessionStorage.getItem('created')){
      step='create';
      click('#external-add');q('#ask-input').value='Edge Agent';click('#ask-ok');
      await until(()=>q('dialog[open] textarea[readonly]')?.value.includes('secret='));
      const field=q('dialog[open] textarea[readonly]');
      const url=new URL(field.value);
      url.host=location.host;url.protocol='ws:';
      field.parentElement.lastElementChild.click();
      step='details';
      await until(()=>has('离线')&&!field.isConnected);
      click(row+' summary');
      if(!q(row+' p').textContent.includes(url.searchParams.get('agentId')))throw Error();
      step='online';
      const ws=new WebSocket(url);
      await until(()=>ws.readyState===1);
      click('#external-refresh');await until(()=>has('在线'));
      step='offline';
      ws.close();await until(()=>ws.readyState===3);
      click('#external-refresh');await until(()=>has('离线'));
      step='edit';
      click(row+' button');q('#ask-input').value='Edited';click('#ask-ok');
      await until(()=>has('Edited'));
      sessionStorage.setItem('created','1');location.reload();return;
    }
    step='persistence';
    await until(()=>has('Edited'));
    click(row+' summary');
    step='cancel delete';
    click(row+' .danger');click('#confirm-cancel');
    await new Promise(r=>setTimeout(r,100));
    if(!has('Edited'))throw Error();
    step='delete';
    click(row+' .danger');click('#confirm-ok');
    await until(()=>!q(row));
    if((await api('/api/agents?external=1')).agents.length)throw Error();
    step='PASS';
  }catch{}
  await fetch(report+'/result?step='+encodeURIComponent(step),{mode:'no-cors'});
}
async function verify(){
  const {dir,base,ui,close}=await fixture();
  let finish,edge;
  const result=new Promise(r=>finish=r);
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,base);
    if(url.pathname==='/hold')await result;
    if(url.pathname==='/result')finish(url.searchParams.get('step'));
    res.end();
  });
  try{
    const report=await listen(server);
    const html=fs.readFileSync(path.join(root,'platform-ui/index.html'),'utf8');
    const hook='<img hidden src="'+report+'/hold"><script>document.addEventListener("DOMContentLoaded",()=>('+browserRun.toString()+')("'+report+'"))</script>';
    fs.writeFileSync(path.join(ui,'index.html'),html.replace('</body>',()=>hook+'</body>'));
    edge=spawn(process.env.EDGE_BIN||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      ['--headless','--no-first-run','--disable-background-networking','--user-data-dir='+path.join(dir,'edge'),'--dump-dom',base+'/app/'],{stdio:'ignore',windowsHide:true});
    const stage=await Promise.race([result,once(edge,'exit').then(()=> 'browser exited'),wait(30000,'timeout',{ref:false})]);
    console.log('Edge AI lifecycle:',stage);
    assert.equal(stage,'PASS');
  }finally{
    finish('closed');server.close();if(edge?.exitCode===null)edge.kill();
    await close();
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await verify();
