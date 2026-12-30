// Optional isolated AC test platform -> registered test PC. No forwarding of AC login credentials.
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
const mac=(secret,fields)=>createHmac('sha256',secret).update(JSON.stringify(fields)).digest('hex');
const equal=(x,y)=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)&&timingSafeEqual(Buffer.from(x),Buffer.from(y));
const allowed=/^\/studio\/(?:available|state|polish|run|cancel|characters\/(?:overview|avatar|detail|model|import|chat|translate|memory|community|saves|presets)|(?:thumb|file|save)\/[\w.-]+)$/;
const reject=(res,status,msg)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({error:msg||(status===401?'请先登录 AC':(status===413?'请求内容过大，超出限制':'当前账号未连接到已授权的电脑'))}))};
async function read(req){
 const limit=req.url==='/studio/characters/import'?48*1024*1024
  :(req.url==='/studio/characters/chat'||req.url==='/studio/characters/presets'?2*1024*1024
  :(req.url==='/studio/characters/saves'?1536*1024
  :(req.url==='/studio/characters/translate'?128*1024:32768)));
 let b='';req.setEncoding('utf8');for await(const c of req){b+=c;if(b.length>limit)throw Object.assign(Error('limit'),{status:413})}return b;
}
export function testRelay({accounts,origin,pc,secret,botKey,handle,fetchFn=fetch,onOfflineCharacter=null}){
 const used=new Map();
 return async(req,res,auth)=>{
  if(!allowed.test(req.url)||!secret||secret.length<32)return reject(res,403);
  const method=req.method,range=req.headers.range||'';
  if(!['GET','HEAD','POST'].includes(method)||method==='POST'&&req.headers.origin!==origin)return reject(res,403);
  const isCharRoute=req.url.startsWith('/studio/characters/');
  let id=null,raw='';
  try{
   if(!botKey&&!auth.current())return reject(res,401);
   raw=method==='POST'?await read(req):'';
   const fields=[method,req.url,range,raw];
   if(botKey){
    const { 'x-studio-time':time,'x-studio-request':nonce,'x-studio-owner':ownerId,'x-studio-session':sid,'x-studio-signature':sig}=req.headers;
    if(!/^\d{13}$/.test(time)||Math.abs(Date.now()-Number(time))>60000||!nonce||!sid||!ownerId||used.has(nonce)||!equal(sig,mac(secret,[...fields,time,nonce,ownerId,sid,botKey])))return reject(res,403);
    for(const [n,t] of used)if(t<Date.now())used.delete(n);
    used.set(nonce,Date.now()+125000);
    const proxy=Object.assign(Readable.from(raw?[Buffer.from(raw)]:[]),{method,url:req.url,headers:req.headers});
    return await handle(proxy,res,{origin,sessionId:sid,current:()=>ownerId});
   }
   id=auth.current();if(!id)return reject(res,401);
   const gw=accounts.gatewayOf(id);
   // 电脑关机/未绑定时，角色卡路由自动无缝降级到云端托管角色库（关电脑也能在手机用云端 API 玩）
   if(!gw){
    if(isCharRoute&&typeof onOfflineCharacter==='function'){
     return await onOfflineCharacter(req,res,id,raw);
    }
    return reject(res,accounts.hasGatewayBinding?.(id,pc)?503:403);
   }
   if(gw.url!==pc||!/^https:\/\//.test(pc)||new URL(pc).origin!==pc||!gw.token){
    if(isCharRoute&&typeof onOfflineCharacter==='function'){
     return await onOfflineCharacter(req,res,id,raw);
    }
    return reject(res,403);
   }
   const sid=auth.sessionId,time=String(Date.now()),nonce=randomBytes(16).toString('hex');
   const headers={'x-studio-time':time,'x-studio-request':nonce,'x-studio-owner':id,'x-studio-session':sid,'x-studio-signature':mac(secret,[...fields,time,nonce,id,sid,gw.token]),'content-type':'application/json',origin:pc};
   if(range)headers.range=range;
   const clientAbort=new AbortController();
   res.once('close',()=>{if(!res.writableEnded)clientAbort.abort();});
   const timeoutMs=req.url==='/studio/characters/chat'?310000:(req.url==='/studio/characters/import'?90000:(isCharRoute?15000:120000));
   const upstream=await fetchFn(pc+req.url,{method,headers,body:method==='POST'?raw:undefined,redirect:'error',signal:AbortSignal.any([clientAbort.signal,AbortSignal.timeout(timeoutMs)])});
   if(auth.current()!==id){await upstream.body?.cancel();return reject(res,401)}
   if(isCharRoute&&typeof onOfflineCharacter==='function'&&[502,503,504].includes(upstream.status)){
    try{await upstream.body?.cancel();}catch{}
    return await onOfflineCharacter(req,res,id,raw);
   }
   res.setHeader('Cache-Control','private, no-store');
   for(const k of ['content-type','content-disposition','content-range','accept-ranges'])if(upstream.headers.has(k))res.setHeader(k,upstream.headers.get(k));
   res.statusCode=upstream.status;if(!upstream.body)return res.end();
   await pipeline(Readable.fromWeb(upstream.body),res);
  }catch(err){
   if(!res.headersSent&&isCharRoute&&id&&err?.status!==413&&typeof onOfflineCharacter==='function'){
    try{return await onOfflineCharacter(req,res,id,raw);}catch{}
   }
   if(res.headersSent)res.destroy();else reject(res,err?.status===413?413:503);
  }
 };
}