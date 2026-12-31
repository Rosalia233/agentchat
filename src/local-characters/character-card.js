// SillyTavern PNG cards. Only inert text fields cross this boundary. Never
// execute extensions, load external assets or copy the metadata into avatars.
import { inflateSync } from 'node:zlib';
const signature=Buffer.from([137,80,78,71,13,10,26,10]);
const MAX_PNG=32*1024*1024;
const MAX_JSON=24*1024*1024;
const table=Array.from({length:256},(_,i)=>{
  for(let j=0;j<8;j++) i=i&1 ? (i>>>1)^0xedb88320 : i>>>1;
  return i>>>0;
});
function checksum(bytes) {
  let crc=0xffffffff;
  for(const v of bytes)crc=table[(crc^v)&255]^(crc>>>8);
  return (crc^0xffffffff)>>>0;
}
export class CharacterError extends Error {}
function invalid(message='PNG 角色卡损坏或不支持') {
  throw Object.assign(new CharacterError(message),{status:400});
}
function base64(input,max) {
  if(typeof input!=='string'||input.length>Math.ceil(max/3)*4+2048) invalid('角色卡数据过大或无效');
  const b=input.replace(/\s/g,'');
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(b)||b.length%4===1)invalid();
  const buf=Buffer.from(b,'base64');
  if(buf.length>max || buf.toString('base64').replace(/=+$/,'')!==b.replace(/=+$/,''))invalid();
  return buf;
}
function field(value,limit=32000) {
  if(typeof value!=='string') return '';
  const s=value.replace(/\0/g,'').trim();
  if(s.length>limit)invalid('角色卡字段过长，请精简后重试');
  return s;
}
// Only embedded raster bytes are eligible. Never resolve file paths, scripts or network URLs.
function cardGallery(data,records){
  const images=[],seen=new Set(),resolved=new Set();
  let total=0;
  function add(name,uri){
    if(typeof uri!=='string'||images.length>=32)return;
    const legacy=/^__asset:(.+)$/i.exec(uri);
    const embedded=legacy||/^embed{1,2}ed:\/\/([a-z0-9._/-]{1,79})$/i.exec(uri);
    if(embedded){
      const key=embedded[1].toLowerCase();
      if(resolved.has(key)||key==='chara'||key==='ccv3')return;
      resolved.add(key);
      uri=records.get('chara-ext-asset_:'+key)||records.get(key)||'';
    }
    const match=/^data:image\/(?:png|jpe?g|webp|gif);base64,([a-z0-9+/=\s]+)$/i.exec(uri);
    if(!match&&!embedded)return;
    let b;
    try{b=base64(match?.[1]||uri,4*1024*1024)}catch{return}
    const mime=b.subarray(0,8).equals(signature)?'png':b[0]===255&&b[1]===216&&b[2]===255?'jpeg':
      /^GIF8[79]a/.test(b.toString('latin1',0,6))?'gif':
      b.toString('latin1',0,4)==='RIFF'&&b.toString('latin1',8,12)==='WEBP'?'webp':'';
    if(!mime||total+b.length>6*1024*1024)return;
    const src='data:image/'+mime+';base64,'+b.toString('base64');
    if(seen.has(src))return;
    total+=b.length;seen.add(src);
    images.push({name:String(name||'图片 '+(images.length+1)).replace(/[\r\n<>[\]]/g,' ').slice(0,48),src});
  }
  for(const group of [data.assets,data.gallery,data.extensions?.gallery,data.extensions?.images]){
    if(!Array.isArray(group))continue;
    for(const x of group.slice(0,128))add(x?.name||x?.title,typeof x==='string'?x:x?.uri||x?.src||x?.url);
  }
  return images;
}
export function singleIllustration(name,src){
  const [image]=cardGallery({gallery:[{name,src}]},new Map());
  if(!image)invalid('请选择 4 MB 以内的 PNG、JPG、GIF 或 WebP 配图');
  return {...image,name};
}
function normalizeDepthPrompt(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = field(raw.prompt, 16000);
  if (!prompt) return null;
  const depthRaw = Number(raw.depth);
  const depth = Number.isFinite(depthRaw) ? Math.max(0, Math.min(20, Math.floor(depthRaw))) : 4;
  const role = ['system', 'user', 'assistant'].includes(raw.role) ? raw.role : 'system';
  return { prompt, depth, role };
}
function normalizeRegexScripts(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out = [];
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== 'object') continue;
    const findRegex = typeof item.findRegex === 'string' ? item.findRegex.replace(/\0/g, '').trim() : '';
    if (!findRegex || findRegex.length > 4000) continue;
    const replaceString = typeof item.replaceString === 'string' ? item.replaceString.replace(/\0/g, '').slice(0, 512000) : '';
    const trimStrings = Array.isArray(item.trimStrings)
      ? item.trimStrings.slice(0, 32).map(s => (typeof s === 'string' ? s.replace(/\0/g, '').slice(0, 200) : '')).filter(Boolean)
      : [];
    const placement = Array.isArray(item.placement)
      ? [...new Set(item.placement.map(n => Number(n)).filter(n => Number.isInteger(n) && n >= 1 && n <= 6))]
      : [2];
    const minDepth = item.minDepth != null && item.minDepth !== '' && Number.isFinite(Number(item.minDepth))
      ? Math.max(0, Math.floor(Number(item.minDepth)))
      : null;
    const maxDepth = item.maxDepth != null && item.maxDepth !== '' && Number.isFinite(Number(item.maxDepth))
      ? Math.max(0, Math.floor(Number(item.maxDepth)))
      : null;
    const subMode = Number(item.substituteRegex);
    out.push({
      id: typeof item.id === 'string' ? item.id.replace(/\0/g, '').slice(0, 80) : '',
      scriptName: typeof item.scriptName === 'string' ? item.scriptName.replace(/\0/g, '').trim().slice(0, 120) : '',
      findRegex,
      replaceString,
      trimStrings,
      placement: placement.length ? placement : [2],
      disabled: Boolean(item.disabled),
      markdownOnly: Boolean(item.markdownOnly),
      promptOnly: Boolean(item.promptOnly),
      substituteRegex: subMode === 1 || subMode === 2 ? subMode : 0,
      minDepth,
      maxDepth,
    });
  }
  return out;
}
function escapeRegexText(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function compileCardRegex(rawPattern, substituteMode, userName, charName) {
  let src = String(rawPattern || '').trim();
  if (!src || src.length > 4000) return null;
  if (substituteMode === 1 || substituteMode === 2) {
    const u = substituteMode === 2 ? escapeRegexText(userName) : userName;
    const c = substituteMode === 2 ? escapeRegexText(charName) : charName;
    src = src.replace(/\{\{user\}\}/gi, () => u).replace(/\{\{char\}\}/gi, () => c);
  }
  let body = src;
  let flags = 'g';
  const slashMatch = /^\/([\s\S]+)\/([a-z]*)$/i.exec(src);
  if (slashMatch) {
    body = slashMatch[1];
    flags = [...new Set(slashMatch[2].replace(/[^gimsuy]/g, '').split(''))].join('') || '';
  }
  if (!body || body.length > 4000) return null;
  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}
export function applyRegexScripts(text, scripts, opts = {}) {
  let out = String(text ?? '');
  if (!out || !Array.isArray(scripts) || !scripts.length) return out;
  if (out.length > 200000) out = out.slice(0, 200000);
  const placement = Number.isInteger(opts.placement) ? opts.placement : 2;
  const mode = opts.mode === 'prompt' ? 'prompt' : 'display';
  const depth = Number.isFinite(opts.depth) ? Math.max(0, Math.floor(opts.depth)) : 0;
  const userName = String(opts.userName || '').trim() || '你';
  const charName = String(opts.charName || '').trim();
  for (const script of scripts.slice(0, 64)) {
    if (!script || script.disabled) continue;
    if (Array.isArray(script.placement) && script.placement.length && !script.placement.includes(placement)) continue;
    if (mode === 'display' && script.promptOnly) continue;
    if (mode === 'prompt' && script.markdownOnly) continue;
    if (script.minDepth != null && depth < script.minDepth) continue;
    if (script.maxDepth != null && depth > script.maxDepth) continue;
    const re = compileCardRegex(script.findRegex, script.substituteRegex, userName, charName);
    if (!re) continue;
    const trims = Array.isArray(script.trimStrings) ? script.trimStrings : [];
    const tpl = String(script.replaceString ?? '');
    let hits = 0;
    try {
      const next = out.replace(re, (...args) => {
        if (++hits > 500) return args[0];
        let matched = String(args[0] ?? '');
        for (const t of trims) {
          if (t) matched = matched.split(t).join('');
        }
        const groups = args.slice(1, -2);
        return tpl
          .replace(/\{\{match\}\}/gi, () => matched)
          .replace(/\{\{user\}\}/gi, () => userName)
          .replace(/\{\{char\}\}/gi, () => charName)
          .replace(/\$(?:\$|(\d{1,2}))/g, (tok, idx) => {
            if (tok === '$$') return '$';
            const n = Number(idx) - 1;
            return n >= 0 && n < groups.length ? String(groups[n] ?? '') : '';
          });
      });
      if (next.length <= 260000) out = next;
    } catch {}
  }
  return out;
}
function normalize(json) {
  const data=json?.data;
  if(!['chara_card_v2','chara_card_v3'].includes(json?.spec) || !data || !field(data.name,96))invalid('请使用带名称的 V2 或 V3 角色卡');
  const raw=data.character_book?.entries;
  if(raw!=null && (!Array.isArray(raw)||raw.length>3000))invalid('世界书条目格式或数量无效');
  const entries=[];
  for(const e of raw||[]) {
    if(!e || e.enabled===false || !field(e.content,512000))continue;
    const keys=['keys','secondary_keys'].flatMap(k=>Array.isArray(e[k])?e[k]:[]).map(k=>field(k,180)).filter(Boolean);
    entries.push({name:field(e.name || e.comment,300),keys,content:field(e.content,512000),constant:e.constant===true});
  }
  const greetings=Array.isArray(data.alternate_greetings)?data.alternate_greetings:[];
  if(greetings.length>256)invalid('备用开场白超过 256 条，请精简后重试');
  const alternate_greetings=[...new Set(greetings.map(v=>field(v,512000)).filter(Boolean))];
  const tags=Array.isArray(data.tags)?data.tags.slice(0,32).map(t=>field(typeof t==='string'?t:'',48)).filter(Boolean):[];
  const rawNotes=typeof data.creator_notes==='string'?data.creator_notes.replace(/\0/g,'').trim().slice(0,12000):'';
  return {alternate_greetings,spec:json.spec,name:field(data.name,96),description:field(data.description,512000),personality:field(data.personality,128000),
    scenario:field(data.scenario,128000),first_mes:field(data.first_mes,512000),mes_example:field(data.mes_example,256000),
    system_prompt:field(data.system_prompt,128000),post_history_instructions:field(data.post_history_instructions,128000),
    depth_prompt:normalizeDepthPrompt(data.extensions?.depth_prompt),
    regex_scripts:normalizeRegexScripts(data.extensions?.regex_scripts),
    tags,creator:field(data.creator,96),creator_notes:rawNotes,
    character_book:{name:field(data.character_book?.name,180),entries}};
}

function decodePngTextChunk(type,payload){
  const sep=payload.indexOf(0);
  if(sep<=0||sep>=80)return null;
  const key=payload.subarray(0,sep).toString('latin1').toLowerCase();
  const isCardKey=key==='chara'||key==='ccv3';
  const maxOut=MAX_JSON+2*1024*1024;
  if(type==='tEXt'){
    return{key,text:payload.subarray(sep+1).toString('latin1')};
  }
  if(type==='zTXt'){
    if(sep+2>payload.length||payload[sep+1]!==0){
      if(isCardKey)invalid('角色卡压缩格式不支持');
      return null;
    }
    try{
      const out=inflateSync(payload.subarray(sep+2),{maxOutputLength:maxOut});
      return{key,text:out.toString('latin1')};
    }catch{
      if(isCardKey)invalid('角色卡压缩数据损坏或过大');
      return null;
    }
  }
  if(type==='iTXt'){
    if(sep+3>payload.length)return null;
    const compFlag=payload[sep+1];
    const compMethod=payload[sep+2];
    const nul2=payload.indexOf(0,sep+3);
    if(nul2<0)return null;
    const nul3=payload.indexOf(0,nul2+1);
    if(nul3<0)return null;
    const raw=payload.subarray(nul3+1);
    if(compFlag===1){
      if(compMethod!==0){
        if(isCardKey)invalid('角色卡压缩格式不支持');
        return null;
      }
      try{
        return{key,text:inflateSync(raw,{maxOutputLength:maxOut}).toString('utf8')};
      }catch{
        if(isCardKey)invalid('角色卡压缩数据损坏或过大');
        return null;
      }
    }
    return{key,text:raw.toString('utf8')};
  }
  return null;
}

function decodeCardMetadata(raw){
  if(typeof raw!=='string')return null;
  const trimmed=raw.replace(/\0/g,'').trim();
  if(!trimmed)return null;
  // 1) Raw JSON (some editors store plain JSON directly in tEXt/iTXt)
  if(trimmed.startsWith('{')&&trimmed.length<=MAX_JSON){
    try{return JSON.parse(trimmed.replace(/^\uFEFF/,''));}catch{}
  }
  // 2) Standard or URL-safe Base64 (tolerate missing trailing '=' padding & whitespace)
  const b=trimmed.replace(/\s+/g,'').replace(/-/g,'+').replace(/_/g,'/');
  if(!b||b.length>Math.ceil(MAX_JSON/3)*4+4096||!/^[A-Za-z0-9+/]+=*$/.test(b)||b.length%4===1)return null;
  const padded=b.length%4?b+'='.repeat(4-(b.length%4)):b;
  const buf=Buffer.from(padded,'base64');
  if(!buf.length||buf.length>MAX_JSON)return null;
  let text='';
  try{text=new TextDecoder('utf8',{fatal:true}).decode(buf);}
  catch{text=new TextDecoder('utf8',{fatal:false}).decode(buf);}
  try{return JSON.parse(text.replace(/^\uFEFF/,''));}catch{return null;}
}
export function parseCharacterPng(input) {
  const png=Buffer.isBuffer(input)?input:base64(input,MAX_PNG);
  if(png.length>MAX_PNG||!png.subarray(0,8).equals(signature))invalid('请选择 32 MB 内的 PNG 角色卡');
  const avatar=[signature], records=new Map();
  let pos=8, count=0, ended=false, image=false;
  while(pos+12<=png.length && ++count<=4096) {
    const len=png.readUInt32BE(pos);
    const end=pos+8+len;
    if(end+4>png.length || checksum(png.subarray(pos+4,end))!==png.readUInt32BE(end))invalid();
    const type=png.toString('latin1',pos+4,pos+8), payload=png.subarray(pos+8,end);
    if(count===1 && type!=='IHDR') invalid();
    if(type==='IHDR') {
      if(count!==1 || len!==13)invalid();
      const w=payload.readUInt32BE(0),h=payload.readUInt32BE(4);
      if(!w||!h||w>8192||h>8192||w*h>20000000)invalid('角色头像尺寸超出限制');
    }
    if(type==='IDAT' && len)image=true;
    if(type==='tEXt'||type==='zTXt'||type==='iTXt'){
      const decoded=decodePngTextChunk(type,payload);
      if(decoded){
        const {key,text}=decoded;
        if(key==='chara'||key==='ccv3'){
          if(records.has(key))invalid('角色卡包含重复字段');
          records.set(key,text);
        }else if(key&&!records.has(key))records.set(key,text);
      }
    }
    if(['IHDR','PLTE','tRNS','IDAT','IEND'].includes(type))avatar.push(png.subarray(pos,end+4));
    pos=end+4;
    if(type==='IEND'){if(len)invalid();ended=true;break;}
  }
  if(!ended || !image || pos!==png.length)invalid();
  if(!records.has("chara")&&!records.has("ccv3"))invalid('这张 PNG 不含酒馆角色卡');
  const candidates=[records.get('ccv3'),records.get('chara')].filter(Boolean);
  let invalidCard;
  for(const cand of candidates){
    const json=decodeCardMetadata(cand);
    if(!json||typeof json!=='object')continue;
    try{return {card:normalize(json),gallery:cardGallery(json.data,records),avatar:Buffer.concat(avatar)};}
    catch(err){
      if(!(err instanceof CharacterError))throw err;
      invalidCard??=err;
    }
  }
  if(invalidCard)throw invalidCard;
  invalid('角色卡元数据无法解析（可能是非标准编码、损坏或元数据超过 24 MB）');

}

export function loreText(entries) {
  return entries.map((e,i)=>'## '+(e.name||'条目 '+(i+1)).replace(/[\r\n]/g,' ')+
    '\n'+e.keys.join(' ')+'\n'+e.content.replace(/^#/gm,'＃')).join('\n\n');
}
