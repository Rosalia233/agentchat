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
  const rows=Array.from({length:451},(_,i)=>({id:'hist'+i,ts:1700000000000+i,text:'中文搜索 '+i+(i===2?' [*?]':''),senderId:'tester',senderName:'Tester'}));
  fs.writeFileSync(path.join(dir,'history.json'),JSON.stringify({version:1,chats:{
    ['edge_agent\0friend:tester']:rows,
    ['edge_agent\0friend:second']:[{...rows[0],id:'other',text:'中文搜索 跨会话',senderId:'second'}],
    ['other_user\0friend:tester']:[{...rows[0],id:'private',text:'中文搜索 隔离'}]
  }}));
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



  try{
    if(!localStorage.getItem('agent-chat-token')){
      const r=await fetch('/api/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'edge_agent',displayName:'Edge',password:crypto.randomUUID()+'Aa1!'})});
      localStorage.setItem('agent-chat-token',(await r.json()).account.token);
      location.reload();return;
    }
    step='auth';
    const lookup=async args=>api('/api/history/search?'+new URLSearchParams(args));
    await until(()=>state.token);
    step='first page';
    const first=await lookup({chat:'friend:tester',q:'中文搜索',limit:200});
    if(first.total!==451 || first.messages.length!==200)throw Error('got '+first.total);
    step='next page';
    const next=await lookup({chat:'friend:tester',q:'中文搜索',offset:200,limit:200});
    if(next.messages.some(x=>first.messages.some(y=>y.id===x.id)))throw Error('overlap');
    step='global isolation';
    const global=await lookup({global:1,q:'中文搜索',limit:500});
    if(global.total!==452||global.messages.some(m=>m.id==='private'))throw Error('got '+global.total);
    if((await lookup({global:1,q:'[*?]'})).total!==1 || (await lookup({global:1,q:'无结果'})).total!==0) throw Error('keyword');
    step='open';
    state.friends.push({id:'tester',displayName:'Tester'},{id:'second',displayName:'Second'});
    await select('friend','second','Second');
    await openChatHistory();
    q('#history-global').checked=true;
    historyState.keyword='中文搜索';
    await loadChatHistory();
    step='pager';
    if(!q('#history-results').textContent.includes('下一页'))throw Error('pager');
    historyState.keyword='[*?]';
    await loadChatHistory();
    step='jump';
    q('#history-results').firstElementChild.click();
    await until(()=>q('#chat [data-id="hist2"]'));
    if(!q('#chat [data-id="hist3"]'))throw Error('missing context');
    step='PASS';
  }catch(err){step+=' '+String(err.message).slice(0,80)}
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
      ['--headless','--window-size='+(process.env.AC_SIZE||'390,844'),'--no-first-run','--disable-background-networking','--user-data-dir='+path.join(dir,'edge'),'--dump-dom',base+'/app/'],{stdio:'ignore',windowsHide:true});
    const stage=await Promise.race([result,once(edge,'exit').then(()=> 'browser exited'),wait(60000,'timeout',{ref:false})]);
    console.log('Edge history:',stage);
    assert.equal(stage,'PASS');
  }finally{
    finish('closed');server.close();if(edge?.exitCode===null)edge.kill();
    await close();
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await verify();
