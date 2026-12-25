import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';

const root=fileURLToPath(new URL('../',import.meta.url));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'voice80-'));
const listen=async server=>{
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  return 'http://127.0.0.1:'+server.address().port;
};
const probe=http.createServer(),base=await listen(probe);
await new Promise(resolve=>probe.close(resolve));
const env={...process.env,QQA_PLATFORM_DATA_DIR:tmp,QQA_PLATFORM_HOST:'127.0.0.1',
  QQA_PLATFORM_PORT:new URL(base).port,QQA_LOCAL_WEB_BRIDGE:'0',QQA_PLATFORM_UI_OVERRIDE_DIR:path.join(tmp,'ui')};
for(const key of ['QQA_PLATFORM_ADMIN_TOKEN','QQA_PLATFORM_AUTO_TUNNEL','QQA_LOCAL_WEB_OWNER'])delete env[key];
const child=spawn(process.execPath,['src/platform-server.js'],{cwd:root,env,stdio:'ignore',windowsHide:true});
const sockets=[];
async function api(route,account,data,type){
  const headers={'Content-Type':type||'application/json'};
  if(account)headers.Authorization='Bearer '+account.token;
  const r=await fetch(base+'/api/'+route,{headers,method:data?'POST':'GET',body:type?data:JSON.stringify(data)});
  if(type) assert.equal(r.status,201);
  assert.ok(r.ok,route+' HTTP '+r.status);
  return r.json();
}
async function register(id){
  const {account}=await api('register',null,{id,password:crypto.randomUUID()+'aA1!',displayName:id});
  const ws=new WebSocket(base.replace('http:','ws:')+'/connect?role=user&token='+encodeURIComponent(account.token));
  sockets.push(ws);await once(ws,'open',{signal:AbortSignal.timeout(5000)});
  return {...account,ws};
}
const cases=[
  ['opus.webm','audio/webm','libopus'],['native.m4a','audio/mp4','aac'],
  ['voice.ogg','audio/ogg','libopus'],['clip.webm','video/webm','libopus','libvpx'],
  ['clip.mp4','video/mp4','aac','libx264'],['audio.mp4','audio/mp4','aac']
];
async function playback(items){
  const app=fs.readFileSync(path.join(root,'platform-ui/app.js'),'utf8').replaceAll('\r','');
  const fn=name=>app.slice(app.indexOf('function '+name+'('),app.indexOf('\n}',app.indexOf('function '+name+'('))+2);
  const page='<!doctype html><body><img src="/wait"><script>let playingVoice;'+fn('voiceElement')+'\n'+fn('mediaElement')+'\nconst items='+JSON.stringify(items)+';\n'+`
    const NativeAudio=Audio;
    let current;
    window.Audio=function(url){return current=new NativeAudio(url)};
    async function check(item){
      const el=mediaElement(item);
      document.body.append(el);
      const video=item.kind==='video';
      if(el.className!==(video?'video-thumb':'voice-bubble')) return 'wrong element';
      const media=video?document.createElement('video'):current;
      if(video){media.muted=true;media.src=item.url}
      return new Promise(resolve=>{
        media.onerror=()=>resolve('decode error '+media.error.code);
        media.ontimeupdate=()=>{
          if(media.currentTime<0.05)return;
          if(video) resolve(media.videoWidth?'video decoded':'no video track');
          else resolve('voice '+el.querySelector('.voice-duration').textContent+' '+(el.classList.contains('playing')?'playing':'paused'));
          media.pause();
        };
        if(video)media.play().catch(()=>resolve('video failed'));else el.click();
        setTimeout(()=>resolve('timeout'),6000);
      });
    }
    (async()=>{
      const results=[];
      for(const item of items)results.push(await check(item));
      await fetch('/result',{method:'POST',body:JSON.stringify(results)});
    })();
    </script>`;
  let finish;
  const done=new Promise(r=>finish=r);
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/wait'){await done;res.end();return;}
    if(req.url==='/result'){
      let s='';for await(const chunk of req)s+=chunk;
      res.end();finish(JSON.parse(s));return;
    }
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(page);
  });
  const url=await listen(server);
  const edge=spawn(process.env.EDGE_BIN||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    ['--headless','--no-first-run','--disable-background-networking','--autoplay-policy=no-user-gesture-required',
      '--user-data-dir='+path.join(tmp,'edge'),'--dump-dom',url],{stdio:'ignore',windowsHide:true});
  try{
    const result=await Promise.race([done,once(edge,'exit').then(()=>null),wait(18000,null,{ref:false})]);
    console.log('Edge',result);assert.equal(result?.length,items.length);
    result.forEach((x,i)=>assert.equal(x,items[i].kind==='video'?'video decoded':'voice 0:01 playing'));
  }finally{finish([]);server.close();if(edge.exitCode===null)edge.kill();}
}
try{
  for(let i=0;i<120;i++){
    if(child.exitCode!==null)throw Error('isolated server stopped');
    if(await fetch(base+'/app/').then(r=>r.ok,()=>false))break;
    await wait(150);
  }
  const a=await register('voice_sender'),b=await register('voice_receiver');
  await api('friends/request',a,{id:b.publicId||b.id});
  await api('friends/accept',b,{id:a.id});
  const ordinary=await api('files',a,Buffer.from('ordinary attachment'),'application/octet-stream');
  assert.equal(ordinary.kind,'file');assert.match(ordinary.url,/^\/files\//);
  console.log('ordinary file 201 OK');
  const inbox=new Map();
  b.ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.type==='private-message')inbox.set(m.id,m)};
  const items=[];
  for(const [name,mime,codec,video] of cases){
    const out=path.join(tmp,name);
    execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=440:duration=1',
      ...(video?['-f','lavfi','-i','color=blue:s=96x64:d=1','-c:v',video]:[]),'-c:a',codec,out],{windowsHide:true});
    const uploaded=await api('media',a,fs.readFileSync(out),name==='clip.webm'?'audio/webm':name==='opus.webm'?'video/webm':mime);
    const kind=video?'video':'audio';
    assert.equal(uploaded.kind,kind,name);assert.equal(uploaded.contentType,mime);
    const r=await fetch(base+uploaded.url,{headers:{Range:'bytes=0-10'}});
    assert.equal(r.status,206);assert.equal(r.headers.get('content-type'),mime);await r.arrayBuffer();
    const send=async kind=>{
      const id=crypto.randomUUID(),attachment={kind,url:uploaded.url,duration:1};
      a.ws.send(JSON.stringify({type:'message',id,kind:'private',peerId:b.id,text:'',attachment,attachments:[attachment]}));
      for(let i=0;i<100&&!inbox.has(id);i++)await wait(40);
      assert.equal(inbox.get(id)?.attachment?.kind,kind,'receive '+name);
      return id;
    };
    const id=await send(kind);
    const legacy=!video&&name!=='voice.ogg'?await send('video'):null;
    const {messages}=await api('history?chat=friend:'+a.id,b);
    for(const key of [id,legacy].filter(Boolean)){
      const m=messages.find(x=>x.id===key);
      assert.equal(m?.attachment?.kind,kind,'history '+name);assert.equal(m.attachment.duration,1);
      if(m.attachments?.length)assert.equal(m.attachments[0].kind,kind);
    }
    const entry=messages.find(x=>x.id===(legacy||id)).attachment;
    items.push({...entry,url:base+entry.url});
    console.log(name,mime,'201 upload / 206 range / WS / history OK',legacy?'legacy OK':'');
  }
  await playback(items);
}finally{
  for(const ws of sockets)ws.close();
  if(child.exitCode===null){child.kill();await once(child,'exit');}
  fs.rmSync(tmp,{force:true,recursive:true,maxRetries:8,retryDelay:200});
}
