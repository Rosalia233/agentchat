import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {read,write} from './agentchat-local-migrate.mjs';

export function importCapabilities(source,target,appDir,voiceFile) {
  const cfg=read(path.join(source,'config.json')),report=read(path.join(target,'migration.json'));
  const installed=[];
  for(const e of fs.readdirSync(path.join(appDir,'plugins'),{withFileTypes:true})) {
    const pkg=path.join(appDir,'plugins',e.name,'package.json');
    if(!e.isDirectory()||!fs.existsSync(pkg))continue;
    const p=read(pkg);if(!p.qqAgentPlugin)continue;
    const selected=cfg.plugins?.enable!==false&&!(cfg.plugins?.disabled||[]).includes(e.name)&&(!cfg.plugins?.only?.length||cfg.plugins.only.includes(e.name));
    const adapted=['voice-tts','image-draw'].includes(e.name);
    installed.push({id:e.name,name:p.name,version:p.version,description:p.description,previouslyEnabled:selected,adapter:adapted?'native':'archive-only',enabled:adapted&&selected});
    function copy(dir,rel='') {for(const f of fs.readdirSync(dir,{withFileTypes:true})){if(f.isSymbolicLink()||/node_modules|^\./.test(f.name))continue;const r=path.join(rel,f.name),from=path.join(dir,f.name);if(f.isDirectory()){copy(from,r);continue;}if(!/\.(js|mjs|cjs|json|html|css|md)$/.test(f.name))continue;const to=path.join(target,'plugins-archive',e.name,r);fs.mkdirSync(path.dirname(to),{recursive:true});if(!fs.existsSync(to))fs.copyFileSync(from,to);}}
    copy(path.dirname(pkg));
  }
  const voiceConfig=read(voiceFile),key={'小柚':'xiaoyou','桐子':'kotone','椿花':'chunhua'}[report.name],voice=voiceConfig.characters?.[key];
  let tts=null;
  if(voice){const from=path.resolve(path.dirname(voiceFile),voice.ref.replace(/^voice-assets[\\/]/,'')),to=path.join(target,'assets','voice'+path.extname(from));fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(from,to);tts={server:cfg.plugins?.voiceTts?.server||voiceConfig.server,reference:to,prompt:voice.prompt,promptLang:voice.promptLang,params:voice.params};}
  const draw=cfg.plugins?.imageDraw;
  const file=path.join(target,'capabilities.json');
  if(!fs.existsSync(file))write(file,{version:1,voice:tts,drawing:draw?{baseUrl:draw.baseUrl,model:draw.model,apiKey:draw.apiKey||'',size:draw.size||'1024x1536'}:null,plugins:installed});
  return {name:report.name,plugins:installed.length,adapted:installed.filter(p=>p.adapter==='native').length,voice:!!tts,drawing:!!draw};
}
function localUrl(value) {const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('能力适配器仅连接本机服务');return u;}
const tails=new Map();
export async function runCapability(bot,kind,text) {
  const c=read(path.join(bot.dir,'capabilities.json'));
  const id=kind==='voice'?'voice-tts':'image-draw';
  if(!c.plugins.find(p=>p.id===id)?.enabled)throw Error('此插件未启用');
  text=String(text||'').trim();if(!text||text.length>(kind==='voice'?400:4000))throw Error('内容为空或过长');
  const v=kind==='voice'?c.voice:c.drawing;if(!v)throw Error('没有迁移此能力配置');
  const base=localUrl(kind==='voice'?v.server:v.baseUrl).href.replace(/\/$/,'');
  const work=async()=>{
    let bytes,ext,mime;
    if(kind==='voice'){
      if(!fs.existsSync(v.reference))throw Error('参考音频不存在');
      const r=await fetch(base+'/tts',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({text,text_lang:'zh',ref_audio_path:v.reference,prompt_text:v.prompt,prompt_lang:v.promptLang||'zh',text_split_method:'cut5',...v.params,seed:42,repetition_penalty:1.35}),signal:AbortSignal.timeout(150000)});
      if(!r.ok)throw Error('语音服务返回 HTTP '+r.status);bytes=Buffer.from(await r.arrayBuffer());
      if(bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WAVE')throw Error('语音服务未返回 WAV');ext='wav';mime='audio/wav';
    }else{
      const r=await fetch(base+'/images/generations',{method:'POST',redirect:'error',headers:{'content-type':'application/json',...(v.apiKey?{authorization:'Bearer '+v.apiKey}:{})},body:JSON.stringify({model:v.model,prompt:text,size:v.size,n:1,response_format:'b64_json'}),signal:AbortSignal.timeout(300000)});
      if(!r.ok)throw Error('绘图服务返回 HTTP '+r.status);const data=await r.json();if(!data.data?.[0]?.b64_json)throw Error('绘图服务没有返回 base64 图片');bytes=Buffer.from(data.data[0].b64_json,'base64');
      if(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))){ext='png';mime='image/png';}else if(bytes[0]===255&&bytes[1]===216){ext='jpg';mime='image/jpeg';}else throw Error('绘图服务返回了不支持的图片格式');
    }
    if(bytes.length>40*1024*1024)throw Error('生成文件过大');
    const file=crypto.randomUUID()+'.'+ext;fs.mkdirSync(path.join(bot.dir,'media'),{recursive:true});fs.writeFileSync(path.join(bot.dir,'media',file),bytes);
    return {file,mime};
  };
  // 三姐妹共用语音服务，合成串行执行，避免角色资源竞争。
  const p=(tails.get(base)||Promise.resolve()).catch(()=>{}).then(work);tails.set(base,p);return p;
}
export async function capabilityInfo(bot) {
  const file=path.join(bot.dir,'capabilities.json');if(!fs.existsSync(file))return {capabilities:[],plugins:[]};
  const c=read(file),capabilities=[];
  for(const [id,label,v]of [['voice','语音',c.voice],['drawing','绘图',c.drawing]]){
    let reachable=false;if(v)try{const u=localUrl(id==='voice'?v.server:v.baseUrl);u.pathname=id==='voice'?'/docs':u.pathname.replace(/\/$/,'')+'/models';const r=await fetch(u,{redirect:'error',signal:AbortSignal.timeout(1500)});reachable=r.ok;}catch{}
    const enabled=!!c.plugins.find(p=>p.id===(id==='voice'?'voice-tts':'image-draw'))?.enabled;
    capabilities.push({id,label,configured:!!v,enabled,status:!v?'未配置':!enabled?'已停用':reachable?'服务可连接，待生成验证':'服务未就绪',referenceAvailable:id==='voice'?!!v&&fs.existsSync(v.reference):undefined});
  }
  return {capabilities,plugins:c.plugins};
}
