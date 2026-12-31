import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const runFile=promisify(execFile);
import fs from 'node:fs';
import path from 'node:path';
const fail=(status,message)=>{throw Object.assign(Error(message),{status,public:true})};
const now=Date.now;
const active=j=>['queued','running','starting','pending'].includes(j.status);
const validMedia=/^[a-zA-Z0-9._-]{4,120}\.(png|jpe?g|webp|gif|mp4|webm)$/i;
const types={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp',mp4:'video/mp4',webm:'video/webm'};
async function read(req,max=16384){
 const ct=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
 if(ct!=='application/json')fail(415,'请求格式错误');
 let s=''; req.setEncoding('utf8');
 for await(const part of req){s+=part;if(s.length>max)fail(413,'内容过长')}
 try{const o=JSON.parse(s);if(o&&typeof o==='object'&&!Array.isArray(o))return o}catch{}
 fail(400,'参数无效');
}
export function cleanTask(input,w){
 const o={};
 for(const [k,min,max,step] of [['width',256,1536,8],['height',256,1536,8],['steps',1,50,1],['cfg',0,15,0],['seed',-1,4294967295,1]]){
  const v=input[k];if(!Number.isFinite(v)||v<min||v>max||(step&&v%step))fail(400,'请检查尺寸、步数、引导系数或种子');o[k]=v;
 }
 if(o.width*o.height>(w.kind==='video'?921600:2097152))fail(400,'分辨率过高，请降低尺寸');
 for(const k of ['positive','negative']){
  if(typeof input[k]!=='string'||input[k].length>4000)fail(400,'提示词最多 4000 字');o[k]=input[k].trim();
 }
 if(!o.positive)fail(400,'请填写画面描述');
 if(!/^[a-zA-Z0-9_-]{12,64}$/.test(input.id||''))fail(400,'任务编号无效');
 return o;
}
async function mediaInfo(dir,file){
 const [st,parent]=await Promise.all([file,dir].map(p=>fs.promises.lstat(p).catch(()=>null)));
 if(!st?.isFile()||!parent?.isDirectory()||parent.isSymbolicLink())fail(404,'成品不存在');
 return st;
}
async function media(req,res,dir,name,download,allowed){
 if(!validMedia.test(name))fail(404,'成品不存在');
 const file=path.join(dir,name);
 const st=await mediaInfo(dir,file);
 if(!allowed())fail(403,'连接已关闭');
 const headers={'Content-Type':types[name.split('.').pop().toLowerCase()],'Content-Disposition':(download?'attachment':'inline')+'; filename="'+name+'"','Accept-Ranges':'bytes'};
 let start=0,end=st.size-1;
 if(req.headers.range){
  const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if(!m||(!m[1]&&!m[2]))fail(416,'范围无效');
  start=m[1]?Number(m[1]):Math.max(0,st.size-Number(m[2]));
  if(m[1]&&m[2])end=Math.min(end,Number(m[2]));
  if(start>end)fail(416,'范围无效');
  headers['Content-Range']='bytes '+start+'-'+end+'/'+st.size;
 }
 res.writeHead(req.headers.range?206:200,{...headers,'Content-Length':end-start+1});
 if(req.method==='HEAD')return res.end();
 const stream=fs.createReadStream(file,{start,end});res.on('close',()=>stream.destroy());stream.on('error',()=>res.destroy());stream.pipe(res);
}
export function createDeviceHub(ctx){
 let binary,workers=0;
 // A busy ComfyUI can spend seconds answering /system_stats. Do not hold
 // the phone's workflows, drafts and gallery behind that optional check.
 let probe=null,checkedAt=0,lastOnline=false;
 async function readiness(){
  if(Date.now()-checkedAt<1500)return lastOnline;
  if(!probe){
   probe=Promise.resolve().then(()=>ctx.online()).then(Boolean,()=>false).then(value=>{
    lastOnline=value;checkedAt=Date.now();probe=null;return value;
   });
  }
  let timeout;
  try{
   return await Promise.race([probe,new Promise(resolve=>{timeout=setTimeout(()=>resolve(lastOnline),160)})]);
  }finally{clearTimeout(timeout)}
 }
 const waiting=[],thumbs=new Map();
 async function thumbnail(res,dir,name,hd,allowed){
  const file=path.join(dir,name),st=await mediaInfo(dir,file);
  if(!allowed())fail(403,'连接已关闭');
  const k=(hd?"hd:":"sm:")+file+':'+st.mtimeMs+':'+st.size+':'+st.ino;
  if(!thumbs.has(k)){
   if(waiting.length>=32)fail(429,'稍后重试');
   const task=(async()=>{
    if(workers>=2)await new Promise(r=>waiting.push(r));else workers++;
    try{
     binary??=Promise.resolve().then(()=>ctx.ffmpeg()).catch(()=>null);
     const bin=await binary;
     if(!bin){binary=null;throw Error('ffmpeg')}
     const {stdout}=await runFile(bin,['-v','error','-nostdin','-threads','1','-protocol_whitelist','file','-i',file,'-vf',hd?'scale=1440:1440:force_original_aspect_ratio=decrease':'scale=360:360:force_original_aspect_ratio=decrease','-frames:v','1','-threads','1','-f','image2pipe','-vcodec','mjpeg','-q:v',hd?'3':'6','pipe:1'],{encoding:'buffer',windowsHide:true,timeout:15000,maxBuffer:hd?4194304:1048576});
     if(!stdout.length)throw Error('thumbnail');return stdout;
    }finally{if(waiting.length)waiting.shift()();else workers--}
   })();
   thumbs.set(k,task);if(thumbs.size>96)thumbs.delete(thumbs.keys().next().value);
  }
  const task=thumbs.get(k);
  let img;
  try{img=await task}catch{if(thumbs.get(k)===task)thumbs.delete(k);fail(503,'缩略图暂不可用')}
  if(!allowed())fail(403,'连接已关闭');
  res.setHeader('Content-Type','image/jpeg');res.end(img);
 }
 const {owner,origin}=ctx;
 const prefix='/studio/';
 const clients=new Map();
 let enabled=ctx.load()?.accountAccess!==false;
 let generation=0,busy=false,polishing=false;
 const loraList=w=>(w.loras||[]).map((l,i)=>({i,name:path.basename(String(l.name||'')),enabled:l.enabled!==false,strength:Number(l.strengthModel??1),auto:l.activationMode==='on_mention'}));
 function adjusted(w,d){
   const copy={...w,params:{...w.params},loras:(w.loras||[]).map(l=>({...l}))};
   if(d.adjust!=null){
     if(!Array.isArray(d.adjust)||d.adjust.length>64)fail(400,'LoRA 设置有误');
     const list=loraList(w);
     for(const x of d.adjust){
       if(!Number.isInteger(x?.i)||!list[x.i]||x.name!==list[x.i].name||typeof x.enabled!=='boolean'||!Number.isFinite(x.strength)||x.strength<0||x.strength>2)fail(400,'请刷新 LoRA 列表');
       const l=copy.loras[x.i];l.enabled=x.enabled;
       if(x.strength!==list[x.i].strength){l.strengthModel=x.strength;l.strengthClip=x.strength}
     }
   }
   return copy;
 }
 function check(id){if(!owner||String(id)!==owner)fail(403,'仅限当前电脑的 AC 机主账号')}
 async function admin(id,action,data={}){
  check(id);
  if(action==='start'||action==='stop'){
    enabled=action==='start'; generation++;clients.clear();
    ctx.save({accountAccess:enabled});
  }else if(action!=='status')fail(400,'操作无效');
  return {enabled,accountOnly:true};
 }
 async function handle(req,res,auth={}){
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
  function send(o){res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(o))}
  try{
   const route=req.url.split('?')[0].slice(prefix.length-1),post=req.method==='POST';
   if(!req.url.startsWith(prefix)||!auth.origin||req.headers.host!==new URL(auth.origin).host)fail(403,'连接无效');
   if((post||req.headers.origin)&&req.headers.origin!==auth.origin)fail(403,'来源无效');
   if(!post&&!['GET','HEAD'].includes(req.method))fail(405,'请求无效');
   if(!post&&['/','/mobile.js','/mobile.css'].includes(route)){
    const name=route==='/'?'mobile.html':route.slice(1);
    res.setHeader('Content-Type',({'mobile.html':'text/html','mobile.js':'text/javascript','mobile.css':'text/css'})[name]+'; charset=utf-8');
    return res.end(fs.readFileSync(new URL('./'+name,import.meta.url)));
   }
   if(!auth.current?.())fail(401,'请先登录 AC');
   check(auth.current());
   if(!enabled)fail(403,'电脑已关闭同账号访问');
   if(!post&&route==='/available')return send({ok:true,accountOnly:true});
   const version=generation;
   const allowed=()=>enabled&&generation===version&&auth.current()===owner;
   const id=auth.sessionId;
   if(!id)fail(401,'登录已过期');
   if(!clients.has(id)){
    if(clients.size>=32)clients.delete(clients.keys().next().value);
    clients.set(id,{id,last:0});
   }
   const device=clients.get(id);
   const mine=()=>ctx.jobs().filter(j=>String(j.ownerId)===owner), presets=()=>ctx.workflows().filter(w=>String(w.ownerId)===owner&&w.mode==='preset'&&['image','video'].includes(w.kind));

   if(route.startsWith('/characters/')){
    const action=route.slice('/characters/'.length);
    if(!['overview','avatar','detail','model','import','chat','translate','memory','community','saves','presets'].includes(action))fail(404,'角色操作不可用');
    if(req.method!==(action==='overview'?'GET':'POST'))fail(405,'角色请求方式错误');
    const limit=action==='import'?48*1024*1024:(action==='chat'||action==='presets'?2*1024*1024:(action==='saves'?1024*1024:(action==='translate'?65536:16384)));
    const input=post?await read(req,limit):{};
    if(!allowed())fail(403,'授权已失效');
    if(!ctx.character)fail(404,'请更新电脑端的酒馆角色功能');
    const result=await ctx.character(owner,action,input,allowed);
    if(!allowed())fail(403,'授权已失效');
    return send(result);
   }
   if(route==='/polish'){
    if(!post)return send(device.result||{status:'idle'});
    const d=await read(req),w=presets().find(x=>x.id===d.workflow);
    if(['rooms','thread','say'].includes(d.action)&&ctx.mobileSync){
     if(!allowed())fail(403,'授权失效');
     const result=await ctx.mobileSync(owner,d,allowed);
     if(!allowed()||!result)fail(403,'房间不可用');
     if(result.busy)fail(409,'助手正在回复，请稍后再发');
     return send(result);
    }
    if(!w||!allowed()||!ctx.polish)fail(403,'请重新选择工作流');
    if(d.action==='history'){if(!ctx.room?.(w))fail(403,'未绑定创作室');return send({messages:ctx.conversation(w)})}
    if(d.chat&&d.cloud!==true)fail(400,'请选择创作室');
    if(polishing||ctx.training()||mine().some(active))fail(409,'电脑正在创作或训练，请稍后再润色');
    if(typeof d.prompt!=='string'||!d.prompt.trim()||d.prompt.length>4000||typeof d.positive!=='string'||d.positive.length>4000||typeof d.negative!=='string'||d.negative.length>4000)fail(400,'请检查提示词长度');
    if(d.cloud===true&&(d.model||!ctx.room?.(w)))fail(403,'工作流未绑定可用的协作室');
    if(d.model && !ctx.models().models.includes(d.model))fail(400,'请选择电脑上的模型');
    const wf=adjusted(w,d);wf.params.positive=d.positive;wf.params.negative=d.negative;
    const history=d.continue && device.previous?.workflow===w.id&&device.previous.cloud===(d.cloud===true)?device.previous.turns:[];
    const turn={chat:d.chat===true,cloud:d.cloud===true,prompt:d.prompt.trim(),model:d.model||'',useCurrentPositive:!!d.continue,history};
    const job={status:'running',workflow:w.id,id:crypto.randomUUID()};
    device.result=job;polishing=true;
    Promise.resolve().then(()=>{if(!allowed())throw Error();return ctx.polish(wf,turn)}).then(r=>{
      if(!allowed()||device.result!==job)return;
      if(r.chat===true&&turn.chat){Object.assign(job,{chat:true,status:"done"});return}
      if(!r.positive||r.positive.length>4000||r.negative?.length>4000)throw Error('提示词过长或为空，请精简描述');
      device.previous={cloud:turn.cloud,workflow:w.id,turns:[...history,{user:turn.prompt,positive:r.positive,negative:r.negative}].slice(-6)};
      Object.assign(job,r,{status:'done'});
    }).catch(e=>{job.status='failed';job.error=ctx.redact(String(e.message||'润色失败')).slice(0,140)})
      .finally(()=>{polishing=false});
    return send(job);
   }
   if(!post&&route==='/state'){
    const online=await readiness();
    if(!allowed())fail(403,'连接已关闭');
    const all=mine().reverse();
    const tasks=all.filter((j,i)=>i<40||active(j)).map(j=>({id:j.id,name:ctx.redact(j.workflowName||'创作任务'),status:j.status,percent:Number(j.progress?.percent)||0,time:j.createdAt,own:j.clientRequestId?.startsWith('mobile-'+device.id+'-')||false}));
    const outputs=[];
    recent:for(const j of all)for(const o of j.outputs||[]){
     if(!validMedia.test(o.filename))continue;
     outputs.push({file:o.filename,kind:o.kind,workflow:j.workflowId,seed:o.seed??j.currentSeed,size:o.sizeBytes,time:j.finishedAt});
     if(outputs.length===200)break recent;
    }
    const workflows=presets().map(w=>{const {width,height,cfg,steps,seed,positive,negative}=w.params||{};return {id:w.id,name:ctx.redact(w.name),kind:w.kind,room:ctx.room?.(w),loras:loraList(w),length:w.params?.length,fps:w.params?.fps,width,height,cfg,steps,seed,positive:ctx.redact(positive||''),negative:ctx.redact(negative||'')}});
    return send({online,checking:!!probe,tasks,outputs,workflows,polisher:ctx.models?.(),polishing,training:ctx.training(),accountOnly:true});
   }
   if(!post&&/^\/(file|save|thumb)\/[^/]+$/.test(route)){
    let name=route.split('/')[2];
    const hd=route.startsWith('/thumb/..hd..');
    if(hd)name=name.slice(6);
    if(!validMedia.test(name)||!mine().some(j=>j.outputs?.some(o=>o.filename===name)))fail(404,'成品不存在');
    if(route.startsWith('/thumb/'))return await thumbnail(res,ctx.dir(owner),name,hd,allowed);
    return await media(req,res,ctx.dir(owner),name,route.startsWith('/save/'),allowed);
   }
   if(post&&route==='/cancel'){
    const {id}=await read(req);
    if(!allowed()||!mine().some(j=>j.id===id&&active(j)&&j.clientRequestId?.startsWith('mobile-'+device.id+'-')))fail(403,'仅可停止这台设备提交的活动任务');
    if(!allowed())fail(403,'授权已失效');await ctx.cancel(owner,id);return send({ok:true});
   }
   if(post&&route==='/run'){
    const data=await read(req),w=presets().find(x=>x.id===data.workflow);
    if(!allowed()||!w)fail(403,'请重新连接或选择电脑上的预设');
    const mobileWorkflow=data.adjust?.length?adjusted(w,data):null;
    if(polishing)fail(409,'正在润色，请等待润色完成');
    const count=data.count??1;
    if(!Number.isInteger(count)||count<1||count>(w.kind==='video'?1:4))fail(400,'请检查生成数量');
    const overrides=cleanTask(data,w);
    if(w.kind==='video'&&data.length!=null){
      if(![17,33,49,65,81].includes(data.length)||![8,12,16,24,30].includes(data.fps))fail(400,'请检查视频帧数和帧率');
      overrides.length=data.length;overrides.fps=data.fps;
    }
    const clientRequestId='mobile-'+device.id+'-'+data.id;
    const dup=mine().find(j=>j.clientRequestId===clientRequestId);
    if(dup)return send({id:dup.id});
    if(busy||now()-device.last<3000||mine().filter(active).length>=3)fail(429,'任务队列繁忙，请稍后再试');
    busy=true;device.last=now();
    try{
     const job=await ctx.run(owner,w.id,{overrides,mobileWorkflow,batchCount:count,videoSegments:1,clientRequestId,allowAutoStart:true,confirmStartComfy:true,preRunAuthCheck:()=>({ok:allowed(),error:'移动设备已断开授权'})});
     return send({id:job.id});
    }catch(e){fail(409,ctx.redact(e.message||'请在电脑检查工作流').slice(0,160))}
    finally{busy=false}
   }
   fail(404,'不可用的操作');
  }catch(e){if(res.headersSent)return res.destroy();res.statusCode=e.public?e.status:500;send({error:e.public?e.message:'电脑处理失败，请重试'})}
 }
 return {admin,handle};
}
