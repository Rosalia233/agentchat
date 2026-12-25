import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {decodePack,field,maxZip} from './archive.mjs';

const staticFile=new URL('./browser.js',import.meta.url);
const templateFile=new URL('./template.zip',import.meta.url);
const keyRx=/^sp-[a-f0-9]{32}$/;
const quota=2*1024*1024*1024;
let uploadActive=false;
// 2026-11-13：表情包投稿限制（原来写死 4 次/天 或 4 个待审核）
//   星晨反馈「投稿数量或待审核次数上限」—— 4 太少了，改成 50，可用环境变量覆盖。
const STICKER_UPLOAD_PER_DAY = Number(process.env.QQA_STICKER_UPLOAD_PER_DAY) > 0
  ? Number(process.env.QQA_STICKER_UPLOAD_PER_DAY)
  : 50;
const today=()=>new Date().toISOString().slice(0,10);
const storage=dir=>path.join(dir,'sticker-market-v2');
const packDir=(root,key)=>path.join(root,'packs',key);
const userKey=id=>createHash('sha256').update(String(id)).digest('hex');
const imageUrl=(key,index)=>`/stickers/market/${key}/${index}.webp`;
const marker=(root,key,id)=>path.join(root,'installed',userKey(id),key);
const hiddenPack=(root,key,id)=>path.join(root,'hidden-market',userKey(id),key);
const hiddenNative=(root,id)=>path.join(root,'hidden-native',userKey(id));
const expected=e=>e?.code==='ENOENT';
async function readJSON(file){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(e){if(expected(e))return null;throw e;}}
async function dirs(dir){try{return await fs.readdir(dir);}catch(e){if(expected(e))return [];throw e;}}
async function exists(file){try{await fs.access(file);return true;}catch(e){if(expected(e))return false;throw e;}}
async function all(root){const keys=(await dirs(path.join(root,'packs'))).filter(k=>keyRx.test(k));return (await Promise.all(keys.map(k=>readJSON(path.join(packDir(root,k),'record.json'))))).filter(Boolean);}
const record=(root,key)=>readJSON(path.join(packDir(root,key),'record.json'));
const canReview=me=>me?.admin===true;
function row(p,installed=false,privateView=false){
  return {key:p.key,title:p.title,note:p.note,author:p.author,count:p.count,installed,createdAt:p.createdAt,
    reviewStatus:p.status,reason:privateView?(p.reason||''):undefined,
    preview:p.status==='approved'?p.groups.slice(0,4).map(g=>({name:g.name,url:imageUrl(p.key,g.items[0].index)})):[],
    ...(privateView?{groups:p.groups.map(g=>({name:g.name,items:g.items.map(i=>({action:i.action,index:i.index}))}))}:{})};
}
async function atomic(file,value){
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{await fs.writeFile(tmp,JSON.stringify(value),{flag:'wx',mode:0o600});await fs.rename(tmp,file);}
  finally{await fs.unlink(tmp).catch(()=>{});}
}
async function mark(file,value=''){
  await fs.mkdir(path.dirname(file),{recursive:true});
  try{await fs.writeFile(file,value,{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}
}
async function unmark(file){try{await fs.unlink(file);}catch(e){if(!expected(e))throw e;}}
async function readHiddenNative(root,id){
  const folder=hiddenNative(root,id);
  const files=(await dirs(folder)).filter(x=>/^[a-f0-9]{64}$/.test(x));
  return (await Promise.all(files.map(x=>fs.readFile(path.join(folder,x),'utf8').catch(e=>{if(!expected(e))throw e;})))).filter(Boolean);
}
async function store(root,p,images){
  const folder=packDir(root,p.key),stage=folder+'.pending';
  await fs.mkdir(path.dirname(folder),{recursive:true});
  await fs.mkdir(stage);
  try{
    for(let i=0;i<images.length;i++)await fs.writeFile(path.join(stage,`${i}.webp`),images[i],{flag:'wx',mode:0o600});
    await atomic(path.join(stage,'record.json'),p);
    await fs.rename(stage,folder);
  }catch(e){await fs.rm(stage,{recursive:true,force:true});throw e;}
}
async function serve(res,req,file,type,cache){
  let data;try{data=await fs.readFile(file);}catch(e){if(expected(e)){res.writeHead(404,{'Cache-Control':'no-store'});res.end();return;}throw e;}
  res.writeHead(200,{'Content-Type':type,'Content-Length':data.length,'Cache-Control':cache,'X-Content-Type-Options':'nosniff'});
  res.end(req.method==='HEAD'?undefined:data);
}
function modeFor(me){
  const mode=process.env.QQA_STICKER_MARKET_MODE||'public';
  return mode==='public'||mode==='preview'&&(canReview(me)||String(process.env.QQA_STICKER_MARKET_TESTERS||'').split(',').map(s=>s.trim()).includes(String(me.id)));
}

export async function handleStickerMarket({req,res,route,url,user,json,rawBody,body,dataDir,builtinDir}){
  const method=req.method;
  const market='/api/market/stickers';
  const installedRoute='/api/stickers/installed-market-packs';
  if(![installedRoute,'/qqa-sticker-market.js','/qqa-sticker-template.zip'].includes(route)&&!route.startsWith(installedRoute+'/')&&route!==market&&!route.startsWith(market+'/')&&!route.startsWith('/stickers/market/'))return false;
  const reply=(status,body)=>{json(res,status,body);return true;};
  const error=(status,msg)=>reply(status,{ok:false,error:msg});
  const root=storage(dataDir);
  if(route==='/qqa-sticker-market.js'&&method==='GET'){
    await serve(res,req,staticFile,'text/javascript; charset=utf-8','no-cache');return true;
  }
  if(route==='/qqa-sticker-template.zip'&&method==='GET'){
    res.setHeader('Content-Disposition','attachment; filename="qqc-sticker-template.zip"');
    await serve(res,req,templateFile,'application/zip','no-cache');return true;
  }
  const image=/^\/stickers\/market\/(sp-[a-f0-9]{32})\/(\d{1,3})\.webp$/.exec(route);
  if(image&&['GET','HEAD'].includes(method)){
    const p=await record(root,image[1]);
    // Previously sent images remain readable after a moderator delists the pack.
    if(!p?.publishedAt||Number(image[2])>=p.count)return error(404,'图片不存在');
    await serve(res,req,path.join(packDir(root,p.key),`${Number(image[2])}.webp`),'image/webp','public, max-age=31536000, immutable');return true;
  }
  const me=user();
  if(!me?.id)return error(401,'请先登录');
  if(!modeFor(me))return route===market&&method==='GET'?reply(200,{ok:true,items:[],enabled:false,canReview:false}):error(404,'表情市场尚未开放');
  if(route===installedRoute&&method==='GET'){
    const manage=url.searchParams.get('manage')==='1';
    const keys=(await dirs(path.dirname(marker(root,'unused',me.id)))).filter(k=>keyRx.test(k));
    const records=(await Promise.all(keys.map(key=>record(root,key)))).filter(p=>p?.status==='approved');
    const packs=await Promise.all(records.map(async p=>{
      const hidden=new Set(await dirs(hiddenPack(root,p.key,me.id)));
      return p.groups.map((g,i)=>({id:p.key+'-'+i,key:p.key,name:g.name,title:p.title,
        items:g.items.filter(x=>manage||!hidden.has(String(x.index))).map(x=>({number:x.number,index:x.index,action:x.action,url:imageUrl(p.key,x.index),hidden:hidden.has(String(x.index))}))})).filter(g=>g.items.length);
    }));
    return reply(200,{ok:true,packs:packs.flat(),hiddenNative:await readHiddenNative(root,me.id)});
  }
  if(route===installedRoute+'/manage'&&method==='POST'){
    const input=await body(req);
    const op=input?.op;
    if(input?.source==='builtin'){
      if(!['hide','restore'].includes(op)||typeof input.url!=='string'||!input.url.startsWith('/stickers/builtin/'))return error(400,'无效的原装表情');
      let name;try{name=decodeURIComponent(input.url.slice('/stickers/builtin/'.length));}catch{return error(400,'无效的原装表情');}
      if(/[\\/\x00-\x1f]/.test(name)||!name.toLowerCase().endsWith('.png')||'/stickers/builtin/'+encodeURIComponent(name)!==input.url)return error(400,'无效的原装表情');
      if(!(await fs.stat(path.join(builtinDir,name)).catch(e=>{if(!expected(e))throw e;}))?.isFile())return error(404,'原装表情不存在');
      const dest=path.join(hiddenNative(root,me.id),userKey(input.url));
      if(op==='hide')await mark(dest,input.url);else await unmark(dest);
      return reply(200,{ok:true});
    }
    if(input?.source!=='market'||typeof input.key!=='string'||!keyRx.test(input.key)||!['hide','restore','remove-pack'].includes(op))return error(400,'无效的已下载表情');
    const p=await record(root,input.key);
    const install=marker(root,input.key,me.id), hidden=hiddenPack(root,input.key,me.id);
    if(!p||!(await exists(install)))return error(404,'未下载该表情包');
    if(op==='remove-pack'){
      await unmark(install);
      await fs.rm(hidden,{recursive:true,force:true});
    }else{
      if(!Number.isInteger(input.index)||input.index<0||input.index>=p.count)return error(400,'无效的图片');
      const dest=path.join(hidden,String(input.index));
      if(op==='hide')await mark(dest);else await unmark(dest);
    }
    return reply(200,{ok:true});
  }
  if(route===market&&method==='GET'){
    const mine=url.searchParams.get('mine')==='1';
    const q=String(url.searchParams.get('q')||'').slice(0,100).trim().toLowerCase();
    const packs=(await all(root)).filter(p=>mine?p.owner===String(me.id):p.status==='approved')
      .filter(p=>!q||[p.title,p.note,p.author].some(s=>s.toLowerCase().includes(q))).sort((a,b)=>b.createdAt-a.createdAt);
    const page=Math.max(0,Math.min(40,Number.parseInt(url.searchParams.get('page')||'0',10)||0));
    return reply(200,{ok:true,enabled:true,canReview:canReview(me),hasMore:packs.length>(page+1)*48,
      items:await Promise.all(packs.slice(page*48,(page+1)*48).map(async p=>row(p,await exists(marker(root,p.key,me.id)),mine)))});
  }
  if(route===market&&method==='POST'){
    if(uploadActive)return error(429,'有一个表情包正在校验，请稍后重试');
    if(!/^application\/(octet-stream|zip)(?:;|$)/i.test(String(req.headers['content-type']||'')))return error(415,'请上传 ZIP 文件');
    if(Number(req.headers['content-length'])>maxZip)return error(413,'ZIP 不能超过 30 MB');
    uploadActive=true;
    try{
      const records=await all(root), owner=String(me.id);
      if(records.length>=2000||records.reduce((n,p)=>n+p.bytes,0)>=quota)return error(507,'表情市场空间已满');
      // 2026-11-13：4 → 50（可用 QQA_STICKER_UPLOAD_PER_DAY 覆盖）
      const mineCount=records.filter(p=>p.owner===owner&&(p.day===today()||p.status==='pending')).length;
      if(mineCount>=STICKER_UPLOAD_PER_DAY)return error(429,`今天的投稿次数或待审核数量已达上限（每天最多 ${STICKER_UPLOAD_PER_DAY} 个）`);
      let zip;try{zip=await rawBody(req,maxZip);}catch{return error(413,'ZIP 无法读取或超过 30 MB');}
      let result;try{result=await decodePack(zip,{title:url.searchParams.get('title'),note:url.searchParams.get('note')});}
      catch(e){return error(400,e instanceof Error?e.message.slice(0,220):'ZIP 无效');}
      if(records.reduce((n,p)=>n+p.bytes,0)+result.bytes>quota)return error(507,'表情市场空间已满');
      const p={key:'sp-'+randomUUID().replaceAll('-',''),title:result.title,note:result.note,groups:result.groups,bytes:result.bytes,
        count:result.images.length,status:'pending',owner,author:String(me.displayName||me.name||'创作者').slice(0,40),createdAt:Date.now(),day:today()};
      await store(root,p,result.images);
      return reply(201,{ok:true,item:row(p,false,true)});
    }finally{uploadActive=false;}
  }
  if(route===market+'/review'&&method==='GET'){
    if(!canReview(me))return error(403,'仅平台管理员可审核');
    // 2026-11-13：加 ?all=1 看全部（含已上架/已下架/未通过），
    // 否则管理员在界面上根本看不到已上架的包，无从下架。
    const showAll=url.searchParams.get('all')==='1';
    const packs=(await all(root))
      .filter(p=>showAll?true:p.status==='pending')
      .sort((a,b)=>b.createdAt-a.createdAt);
    return reply(200,{ok:true,all:showAll,items:packs.slice(0,showAll?200:30).map(p=>row(p,false,true))});
  }
  const preview=/^\/api\/market\/stickers\/(sp-[a-f0-9]{32})\/preview\/(\d{1,3})$/.exec(route);
  if(preview&&method==='GET'){
    const p=await record(root,preview[1]);
    if(!p||(!canReview(me)&&p.owner!==String(me.id))||Number(preview[2])>=p.count)return error(404,'预览不存在');
    await serve(res,req,path.join(packDir(root,p.key),`${Number(preview[2])}.webp`),'image/webp','private, no-store');return true;
  }
  // 2026-11-13：新增 owner 动作（作者自己下架/重新上架）
  const action=/^\/api\/market\/stickers\/(sp-[a-f0-9]{32})\/(install|review|owner)$/.exec(route);
  if(action&&method==='POST'){
    const [,key,verb]=action;
    if(verb==='review'&&!canReview(me))return error(403,'仅平台管理员可审核');
    const p=await record(root,key);
    if(!p)return error(404,'表情包不存在');
    // 2026-11-13：作者自己下架 / 重新上架
    if(verb==='owner'){
      if(String(p.owner)!==String(me.id))return error(403,'只能管理自己的表情包');
      const input=await body(req);
      const status=String(input?.status||'');
      if(!['delisted','approved'].includes(status))return error(400,'状态只能是 delisted 或 approved');
      if(status==='delisted'&&p.status!=='approved')return error(409,'只有已上架的表情包才能下架');
      if(status==='approved'&&p.status!=='delisted')return error(409,'只有已下架的表情包才能重新上架');
      const value={...p,status,reason:String(input?.reason||'作者操作').slice(0,200),reviewedBy:String(me.id),reviewedAt:Date.now(),publishedAt:status==='approved'?Date.now():p.publishedAt};
      await atomic(path.join(packDir(root,key),'record.json'),value);
      return reply(200,{ok:true,item:row(value,false,true)});
    }
    if(verb==='install'){
      if(p.status!=='approved')return error(404,'表情包尚未上架');
      const dest=marker(root,key,me.id);
      await mark(dest);
      return reply(200,{ok:true,item:row(p,true)});
    }
    const lock=path.join(packDir(root,key),'review.lock');
    let handle;try{handle=await fs.open(lock,'wx');}catch(e){if(e.code==='EEXIST')return error(409,'此表情包正在审核');throw e;}
    try{
      const input=await body(req);
      const current=await record(root,key);
      const status=input?.status;
      // 2026-11-13：管理员可以自由切换状态。
      //   原来只允许 pending→approved/rejected 和 approved→delisted，
      //   已下架的包没法恢复、误驳回的没法救回来。
      const allowed=['approved','rejected','delisted'];
      if(!allowed.includes(status))return error(400,'状态只能是 approved / rejected / delisted');
      if(status===current.status)return error(409,'表情包已经是这个状态了');
      let reason;try{reason=field(input.reason,'审核说明',200,status!=='approved');}catch(e){return error(400,e.message);}
      const value={...current,status,reason,reviewedBy:String(me.id),reviewedAt:Date.now(),publishedAt:status==='approved'?Date.now():current.publishedAt};
      await atomic(path.join(packDir(root,key),'record.json'),value);
      return reply(200,{ok:true,item:row(value,false,true)});
    }finally{await handle.close();await fs.unlink(lock);}
  }
  return error(404,'表情市场路径不存在');
}
