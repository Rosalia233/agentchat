import {createHash} from 'node:crypto';

// 2026-11-22：yauzl 同样改成**懒加载**。
//   病根：顶层 import 一个未安装的依赖会让整个 qqc-sticker-market 模块加载失败，
//   进而 platform-server 的 /api/market/stickers 变成 404「未知接口」。
//   改成动态加载后：没装 yauzl 也不会影响浏览/下载/审核/删除，只有解压投稿 ZIP 时会明确报错。
let yauzlModule = null;
let yauzlTried = false;
async function getYauzl() {
  if (yauzlTried) return yauzlModule;
  yauzlTried = true;
  try {
    const mod = await import('yauzl');
    yauzlModule = mod.default || mod;
  } catch {
    yauzlModule = null;
  }
  return yauzlModule;
}
export async function hasYauzl() { return Boolean(await getYauzl()); }

// 2026-11-13 致命修复：sharp 是原生模块（按平台编译）。
//   Windows 客户端里没有 linux-x64 的 .node，顶层 import 会让
//   platform-server.js 整个崩掉 —— 客户端直接打不开。
//   改成动态加载：只有真正要处理投稿图片时才加载。
//   没有 sharp 时，投稿上传会返回明确提示，其余功能（浏览/下载/审核/删除）全部正常。
let sharpModule = null;
let sharpTried = false;
async function getSharp() {
  if (sharpTried) return sharpModule;
  sharpTried = true;
  try {
    const mod = await import('sharp');
    sharpModule = mod.default || mod;
  } catch {
    sharpModule = null;
  }
  return sharpModule;
}
export async function hasSharp() {
  return Boolean(await getSharp());
}

export const maxZip=30*1024*1024;
const maxFile=2*1024*1024, maxRaw=80*1024*1024;
const fail=msg=>{throw new Error(msg);};
const ext=/\.(png|jpe?g|webp)$/i;
export function field(value,label,max,required=true){
  if(typeof value!=='string'&&value!=null)fail(label+'必须是文字');
  const v=(value||'').trim();
  if((required&&!v)||Array.from(v).length>max||/[\p{Cc}\p{Cf}]/u.test(v))fail(label+`须为${required?' 1–':' 0–'}${max} 字，且不能含控制字符`);
  return v;
}
async function open(data){
  const yauzl=await getYauzl();
  if(!yauzl)fail('这台电脑缺少解压组件（yauzl），暂时不能投稿 ZIP；浏览、下载、审核、删除都正常。');
  return new Promise((ok,err)=>yauzl.fromBuffer(data,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true},(e,z)=>e?err(e):ok(z)));
}
async function next(z){return new Promise((ok,err)=>{const clean=()=>{z.off('entry',entry);z.off('end',end);z.off('error',error);};const entry=e=>{clean();ok(e);},end=()=>{clean();ok(null);},error=e=>{clean();err(e);};z.once('entry',entry);z.once('end',end);z.once('error',error);z.readEntry();});}
async function read(z,e){
  const stream=await new Promise((ok,err)=>z.openReadStream(e,(x,s)=>x?err(x):ok(s)));
  const chunks=[];let bytes=0;
  for await(const chunk of stream){bytes+=chunk.length;if(bytes>e.uncompressedSize||bytes>maxFile)fail('ZIP 文件解压后过大');chunks.push(chunk);}
  if(bytes!==e.uncompressedSize)fail('ZIP 文件长度无效');
  return Buffer.concat(chunks,bytes);
}
export async function decodePack(data,form){
  if(!Buffer.isBuffer(data)||data.length<22||data.length>maxZip)fail('请选择不超过 30 MB 的 ZIP');
  const z=await open(data);
  const files=new Map(),seen=new Set();let raw=0;
  try{
    if(z.entryCount<1||z.entryCount>700)fail('ZIP 最多包含 640 张图片及少量目录');
    for(let e;(e=await next(z));){
      const n=e.fileName.normalize('NFC');
      const directory=n.endsWith('/');
      const pieces=(directory?n.slice(0,-1):n).split('/');
      if(n.length>180||/[\\:\p{Cc}\p{Cf}]/u.test(n)||pieces.some(p=>!p||p==='.'||p==='..'||p.startsWith('.'))||pieces.length>4)fail('ZIP 中有不支持的文件路径');
      const mode=(e.externalFileAttributes>>>16)&0xf000;
      if(mode&&mode!==(directory?0x4000:0x8000))fail('ZIP 不允许链接或特殊文件');
      if(seen.has(n.toLowerCase()))fail('ZIP 存在重复文件名');
      seen.add(n.toLowerCase());
      if(directory){if(e.uncompressedSize)fail('ZIP 目录无效');continue;}
      if(n!=='pack.json'&&!ext.test(n))fail('ZIP 仅允许 PNG、JPG、WebP 和根目录 pack.json');
      raw+=e.uncompressedSize;
      if(!e.uncompressedSize||e.uncompressedSize>(n==='pack.json'?128*1024:maxFile)||raw>maxRaw)fail('图片或 ZIP 解压后过大');
      files.set(n,await read(z,e));
    }
  }finally{z.close();}
  let manifest={};
  if(files.has('pack.json')){
    try{manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(files.get('pack.json')).replace(/^\uFEFF/,''));}catch{fail('pack.json 必须是 UTF-8 JSON');}
    if(!manifest||Array.isArray(manifest)||typeof manifest!=='object')fail('pack.json 格式无效');
    files.delete('pack.json');
  }
  if(files.size<1||files.size>640)fail('每包须包含 1–640 张图片');
  const title=field(form.title||manifest.title,'标题',60);
  const note=field(form.note||manifest.note,'简介',300,false);
  let source=manifest.groups;
  if(source===undefined){
    const by=new Map();
    for(const n of files.keys()){
      const parts=n.split('/'), file=parts.pop();
      const name=parts.length?parts.join(' · '):title.slice(0,30);
      if(!by.has(name))by.set(name,[]);
      by.get(name).push({file:n,action:file.replace(ext,'')});
    }
    source=[...by].map(([name,items])=>({name,items}));
  }
  if(!Array.isArray(source)||source.length<1||source.length>16)fail('每包须有 1–16 个分组');
  const groups=[],used=new Set(),names=new Set(),images=[];let output=0;
  for(const group of source){
    const name=field(group?.name,'分组名',40);
    if(names.has(name))fail('分组名不能重复');names.add(name);
    if(!Array.isArray(group.items)||!group.items.length||group.items.length>640)fail('每组须至少有一张图片');
    const items=[];
    for(const item of group.items){
      const action=field(item?.action,'动作名',32), file=String(item?.file||'').normalize('NFC');
      if(!files.has(file)||used.has(file))fail('图片引用不存在或重复');
      used.add(file);
      let bytes;
      const sharp = await getSharp();
      if(!sharp)fail('这台服务器没有安装图片处理组件（sharp），暂时无法投稿表情包。浏览、下载和审核不受影响。');
      try{
        const image=sharp(files.get(file),{failOn:'warning',limitInputPixels:1024*1024,sequentialRead:true});
        const m=await image.metadata();
        if(!['png','jpeg','webp'].includes(m.format)||m.width>1024||m.height>1024||(m.pages||1)!==1)throw Error();
        bytes=await image.rotate().resize({width:512,height:512,fit:'inside',withoutEnlargement:true}).webp({quality:92,alphaQuality:100}).toBuffer();
      }catch{fail('无法读取静态图片，或超过 1024×1024：'+file);}
      output+=bytes.length;
      if(output>maxZip)fail('转换后的图片总大小超过 30 MB');
      images.push(bytes);
      items.push({number:items.length+1,action,index:images.length-1,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    groups.push({name,items});
  }
  if(used.size!==files.size)fail('pack.json 必须列出 ZIP 内每张图片');
  return {title,note,groups,images,bytes:output};
}
