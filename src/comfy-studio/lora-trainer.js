import zlib from 'node:zlib';
import { localPaths } from '../platform-local-paths.js';
import {validateSafetensorsFile} from './lora-manager.js';
import {resolvePrimaryModelsRoot} from './comfy-client.js';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
const exec=promisify(execFile);
const py = localPaths.python, scripts = localPaths.training;
const flag = path.join(localPaths.scratch, 'chat-off-train.flag');
const validId=/^t_\d{13}_[a-f0-9]{12}$/;
const validTrigger=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,60}$/.test(s);
function requireOk(value,msg){if(!value) throw Error(msg)}
function atomic(file,data){
  const tmp=file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,data);
  try{fs.renameSync(tmp,file)}finally{fs.rmSync(tmp,{force:true})}
}
export function progress(line,train){
  const m=line.match(/steps:.*?\|\s*(\d+)\/(\d+).*?(?:avr_)?loss[=:]\s*([\d.e+-]+)/i);
  if(!m||!Number.isFinite(Number(m[3])))return false;
  train.step=+m[1];train.totalSteps=+m[2];train.loss=+m[3];
  train.epoch=Math.ceil(train.step*train.totalEpochs/train.totalSteps);
  return true;
}
// The renderer exports an opaque canvas PNG. Verify pixels independently,
// keeping only image chunks and inflating in bounded blocks off the main thread.
export async function validateTrainingPng(bytes){
  const invalid='图片数据不完整，请重新导出图片后再试';
  requireOk(bytes.length>=57&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),invalid);
  const w=bytes.readUInt32BE(16),h=bytes.readUInt32BE(20);
  requireOk(w&&h&&w*h<=36000000,'图片尺寸无效或超过 3600 万像素');
  requireOk(Math.max(w,h)>=768,'长边不足 768 像素');
  const channels=bytes[25]===2?3:bytes[25]===6?4:0;
  requireOk(bytes[24]===8&&channels&&bytes[26]===0&&bytes[27]===0&&bytes[28]===0,invalid);
  const chunks=[bytes.subarray(0,8)],encoded=[];
  let ended=false;
  for(let offset=8;offset<bytes.length;){
    requireOk(offset+12<=bytes.length,invalid);
    const size=bytes.readUInt32BE(offset),end=offset+12+size;
    requireOk(end<=bytes.length&&chunks.length<8192,invalid);
    const type=bytes.toString('latin1',offset+4,offset+8);
    if(offset===8)requireOk(type==='IHDR'&&size===13,invalid);
    else if(type==='IDAT')encoded.push(bytes.subarray(offset+8,end-4));
    else if(type==='IEND'){requireOk(!size&&end===bytes.length,invalid);ended=true;}
    else {requireOk(['sRGB','gAMA','pHYs','cHRM','iCCP'].includes(type),invalid);offset=end;continue;}
    if(zlib.crc32)requireOk(zlib.crc32(bytes.subarray(offset+4,end-4))===bytes.readUInt32BE(end-4),invalid);
    chunks.push(bytes.subarray(offset,end));
    offset=end;
  }
  requireOk(ended&&encoded.length,invalid);
  const stride=w*channels+1;
  let count=0;
  const stream=zlib.createInflate({chunkSize:65536});
  try{
    stream.end(Buffer.concat(encoded));
    for await(const block of stream){
      requireOk(count+block.length<=stride*h,invalid);
      for(let i=(stride-count%stride)%stride;i<block.length;i+=stride)requireOk(block[i]<=4,invalid);
      count+=block.length;
    }
    requireOk(count===stride*h,invalid);
  }catch{throw Error(invalid)}finally{stream.destroy()}
  return {w,h,png:Buffer.concat(chunks)};
}

export class LoraTrainer {
  constructor({rootDir=path.join(scripts,'studio'),onEvent=()=>{},busy=()=>false,preview,install,comfyDir,comfyModelsDir}={}){
    Object.assign(this,{rootDir,onEvent,busy,previewFn:preview,installFn:install,comfyDir,comfyModelsDir});
    this.edits=new Set();
  }
  environment(){
    const python=Boolean(py&&fs.existsSync(py));
    return {canvasImport:true,python,caption:python&&fs.existsSync(path.join(scripts,'caption-studio.py')),
      train:python&&fs.existsSync(path.join(scripts,'train-studio.py'))};
  }
  getLorasDir(){
    const r=resolvePrimaryModelsRoot({comfyDir:this.comfyDir?.()||'',comfyModelsDir:this.comfyModelsDir?.()||''});
    return r.ok&&r.modelsDir?path.join(r.modelsDir,'loras'):'';
  }
  dir(id,...parts){requireOk(validId.test(id),'无效任务');return path.join(this.rootDir,id,...parts)}
  save(j){atomic(this.dir(j.id,'job.json'),JSON.stringify(j,null,2));this.onEvent(j);return j}
  getJob(id){
    const file=this.dir(id,'job.json');requireOk(fs.existsSync(file),'任务不存在');
    const j=JSON.parse(fs.readFileSync(file,'utf8'));requireOk(j.id===id,'任务编号不一致');
    if(['captioning','training'].includes(j.stage)&&this.active?.id!==id){
      let alive=false;
      try{if(j.pid>0){process.kill(j.pid,0);alive=true}}catch{}
      if(!alive){
        for(const f of [flag,path.join(localPaths.scratch, 'llama-pause-studio.flag')]){
          if(fs.existsSync(f)&&fs.readFileSync(f,'utf8')==='studio-'+j.pid)fs.rmSync(f,{force:true});
        }
        if(j.stage==='training')this.scan(j);
        j.stage='failed';delete j.pid;j.error='上次任务意外中断，已保留完成的版本与标注';
        this.save(j);
      }
    }
    return j;
  }
  listJobs(){return fs.existsSync(this.rootDir)?fs.readdirSync(this.rootDir).filter(id=>validId.test(id)&&fs.existsSync(this.dir(id,'job.json'))).sort().reverse().map(id=>this.getJob(id)):[]}
  createJob({kind,name,trigger=name}){
    requireOk(['style','character'].includes(kind)&&typeof name==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,47}$/.test(name)&&! /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)&&validTrigger(trigger),'名称限英文、数字和连字符，触发词可另含下划线');
    const createdAt=Date.now(),id='t_'+createdAt+'_'+randomUUID().slice(-12);
    for(const d of ['img','out','preview','thumb'])fs.mkdirSync(this.dir(id,d),{recursive:true});
    return this.save({id,name,kind,trigger,createdAt,stage:'images',images:[],caption:{done:0,total:0},train:{totalEpochs:kind==='style'?3:8,repeats:kind==='style'?6:1,step:0,checkpoints:[]},error:''});
  }
  editable(id){
    const j=this.getJob(id);
    requireOk(!this.edits.has(id)&&!['captioning','training','done'].includes(j.stage)&&!j.train.checkpoints.length,'当前阶段不可修改图片');
    return j;
  }
  recount(j){
    j.caption={done:j.images.filter(i=>i.captioned).length,total:j.images.length,current:''};
    j.train.totalSteps=j.images.length*j.train.repeats*j.train.totalEpochs;
    j.stage=j.images.length&&j.caption.done===j.caption.total?'ready':'images';j.error='';
    return this.save(j);
  }
  async addImages(id,files){
    const j=this.editable(id);requireOk(Array.isArray(files)&&files.length&&files.length<=100,'请选择图片');
    this.edits.add(id);
    try{
      for(const f of files){
        requireOk(typeof f?.dataBase64==='string'&&f.dataBase64.length<=32*1024*1024,'图片数据无效或超过 24 MB');
        const bytes=Buffer.from(f.dataBase64,'base64');
        requireOk(bytes.length&&bytes.length<=24*1024*1024,'图片不能为空或超过 24 MB');
        const file=String(1+Math.max(0,...j.images.map(i=>parseInt(i.file)))).padStart(3,'0')+'.png';
        const tmp=this.dir(id,randomUUID()+'.upload'),out=this.dir(id,'img',file);
        const preview=this.dir(id,'thumb',file+'.jpg');
        try{
          let w,h,thumb;
          if(f.canvasPng===true){
            const decoded=await validateTrainingPng(bytes);
            ({w,h}=decoded);
            thumb=f.thumb;
            await fs.promises.writeFile(out,decoded.png);
          }else{
            requireOk(py&&fs.existsSync(py)&&fs.existsSync(path.join(scripts,'studio-image.py')),
              '缺少图片预处理环境，请更新并重启桌面端，再从训练页选择图片');
            await fs.promises.writeFile(tmp,bytes);
            try{
              const {stdout}=await exec(py,[path.join(scripts,'studio-image.py'),tmp,out],{windowsHide:true,timeout:45000,env:{...process.env,PYTHONUTF8:'1'}});
              ({w,h,thumb}=JSON.parse(stdout));
            }catch(e){
              if(e.killed)throw Error('处理图片超时，请缩小图片后重试');
              if(e.stderr?.includes('768'))throw Error('长边不足 768 像素');
              if(e.stderr?.includes('PIL')&&e.stderr.includes('ModuleNotFoundError'))throw Error('训练 Python 缺少 Pillow，请安装 Pillow 后再试');
              if(e.stderr?.includes('3600'))throw Error('图片超过 3600 万像素');
              throw Error('图片处理失败，请检查图片是否损坏及训练 Python 环境');
            }
          }
          requireOk(typeof thumb==='string'&&thumb.length<=350000,'缩略图数据异常，请重新选择图片');
          const jpeg=Buffer.from(thumb,'base64');
          requireOk(jpeg.length>=12&&jpeg.length<=256*1024&&jpeg.readUInt16BE(0)===0xffd8&&jpeg.readUInt16BE(jpeg.length-2)===0xffd9,'缩略图生成失败，请重新选择图片');
          await fs.promises.writeFile(preview,jpeg);
          j.images.push({file,w,h,captioned:false});this.recount(j);
        }catch(e){
          await Promise.all([out,preview].map(p=>fs.promises.rm(p,{force:true})));
          if(['ENOSPC','EACCES','EPERM'].includes(e.code))throw Error('无法保存训练图片，请检查磁盘空间和目录写入权限');
          throw e;
        }finally{if(!f.canvasPng)await fs.promises.rm(tmp,{force:true})}
      }
      return j;
    }finally{this.edits.delete(id)}
  }
  image(id,file,action,text){
    const j=action==='read'?this.getJob(id):this.editable(id);
    const i=j.images.find(x=>x.file===file);requireOk(i,'图片不存在');
    const txt=this.dir(id,'img',file.replace('.png','.txt'));
    if(action==='read')return {thumb:fs.readFileSync(this.dir(id,'thumb',file+'.jpg'),'base64'),text:i.captioned?fs.readFileSync(txt,'utf8'):''};
    if(action==='delete'){
      for(const f of [txt,this.dir(id,'img',file),this.dir(id,'thumb',file+'.jpg')])fs.rmSync(f,{force:true});
      j.images=j.images.filter(x=>x!==i);
    }else{
      requireOk(typeof text==='string'&&text.trim()&&text.length<8000,'标注不能为空或过长');
      atomic(txt,text.trim());i.captioned=true;
    }
    return this.recount(j);
  }
  startCaption(id,{trigger}={}){
    const j=this.editable(id);requireOk(j.images.length,'请先添加图片');
    requireOk(!this.active&&!this.busy(),'本机正忙，请稍后重试');
    if(trigger!==undefined&&trigger!==j.trigger){
      requireOk(validTrigger(trigger),'触发词限英文、数字、连字符和下划线');
      for(const i of j.images.filter(i=>i.captioned)){
        const f=this.dir(id,'img',i.file.replace('.png','.txt'));
        const old=fs.readFileSync(f,'utf8');
        atomic(f,trigger+', '+(old.startsWith(j.trigger+',')?old.slice(j.trigger.length+1).trim():old));
      }
      j.trigger=trigger;
    }
    return this.launch(j,'captioning',['--img-dir',this.dir(id,'img'),'--trigger',j.trigger]);
  }
  startTrain(id){
    const j=this.editable(id);
    requireOk(j.stage==='ready'&&j.images.length&&j.images.every(i=>i.captioned),'请先完成打标');
    return this.launch(j,'training',['--data-dir',this.dir(id),'--out-dir',this.dir(id,'out'),'--name',j.name]);
  }
  scan(j){
    const out=this.dir(j.id,'out');
    for(let epoch=1;epoch<=j.train.totalEpochs;epoch++){
      const file=j.name+(epoch===j.train.totalEpochs?'':'-'+String(epoch).padStart(6,'0'))+'.safetensors';
      if(j.train.checkpoints.some(c=>c.epoch===epoch)||!fs.existsSync(path.join(out,file)))continue;
      try{validateSafetensorsFile(path.join(out,file));j.train.checkpoints.push({file,epoch})}catch{}
    }
  }
  launch(j,stage,args){
    requireOk(!this.active&&!this.busy(),'有训练或出图任务正在执行');
    const cap=stage==='captioning',key=cap?'caption':'train',start=Date.now();
    requireOk(py && fs.existsSync(py) && fs.existsSync(path.join(scripts,key+'-studio.py')), '未检测到训练环境，请配置 AGENTCHAT_PYTHON 和 AGENTCHAT_TRAIN_DIR');
    if(!cap)Object.assign(j.train,{step:0,epoch:0,loss:null,elapsedSec:0});
    const log=this.dir(j.id,key+'.log');
    fs.writeFileSync(log,'');
    const p=spawn(py,['-u',path.join(scripts,key+'-studio.py'),...args,'--kind',j.kind],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PYTHONUTF8:'1',PYTHONUNBUFFERED:'1',STUDIO_PARENT_PID:String(process.pid)}});
    const run=this.active={id:j.id,p};
    j.stage=stage;j.error='';j.pid=p.pid;j.startedAt=start;
    let last='',failure='';
    for(const stream of [p.stdout,p.stderr]){
      let pending='';
      stream.setEncoding('utf8');
      stream.on('data',chunk=>{
        fs.appendFileSync(log,chunk);
        const lines=(pending+chunk).split(/[\r\n]+/);pending=lines.pop().slice(-8000);
        for(const line of lines){
          if(line.trim())last=line.trim().slice(-350);
          const m=line.match(/^(CAPTIONED|CAPTIONING) (\d+\.png)$/);
          if(m){
            const i=j.images.find(x=>x.file===m[2]);
            if(i&&m[1]==='CAPTIONED')i.captioned=true;
            j.caption={current:m[2],done:j.images.filter(i=>i.captioned).length,total:j.images.length};
            this.save(j);
          }else if(!cap&&progress(line,j.train))this.save(j);
        }
      });
    }
    const timer=setInterval(()=>{
      if(!cap){j.train.elapsedSec=Math.floor((Date.now()-start)/1000);this.scan(j);this.save(j)}
    },2500);
    p.once('error',e=>{failure=e.message});
    p.once('close',code=>{
      clearInterval(timer);
      try{
        for(const f of [flag,path.join(localPaths.scratch, 'llama-pause-studio.flag')]){
          if(fs.existsSync(f)&&fs.readFileSync(f,'utf8')==='studio-'+p.pid)fs.rmSync(f,{force:true});
        }
        delete j.pid;
        if(!cap){this.scan(j);j.train.elapsedSec=Math.round((Date.now()-start)/1000)}
        const complete=cap?j.images.every(i=>i.captioned):j.train.checkpoints.length===j.train.totalEpochs;
        if(run.cancelled||code!==0||!complete){
          j.stage='failed';j.error=run.cancelled?'已取消，已完成的版本仍可使用':failure||last||'未生成完整结果，请查看日志';
        }else{
          j.stage=cap?'ready':'done';j.caption.current='';
          if(!cap){j.train.step=j.train.totalSteps;j.train.epoch=j.train.totalEpochs}
        }
        this.save(j);
      }finally{this.active=null}
    });
    return this.save(j);
  }
  async cancel(id){
    const r=this.active;requireOk(r&&r.id===id&&r.p?.pid,'当前任务没有可取消的进程');
    r.cancelled=true;
    await exec('taskkill.exe',['/PID',String(r.p.pid),'/T','/F'],{windowsHide:true}).catch(e=>{if(r.p.exitCode==null)throw e});
    return this.getJob(id);
  }
  checkpoint(id,epoch){
    const j=this.getJob(id),c=j.train.checkpoints.find(x=>x.epoch===Number(epoch));
    requireOk(!this.active&&c,'版本不存在或显卡正在使用');
    const src=this.dir(id,'out',c.file);
    validateSafetensorsFile(src);
    return {j,c,src};
  }
  async preview(id,input,owner){
    const {j,c,src}=this.checkpoint(id,input.epoch);
    requireOk(!this.busy(),'出图队列繁忙，请稍后重试');
    const strength=Number(input.strength??.75);
    requireOk(strength>=.5&&strength<=1&&this.previewFn,'无效的预览参数');
    const lorasDir=this.getLorasDir();
    requireOk(lorasDir,'未配置 ComfyUI 或独立模型目录');
    this.active={id,preview:true};
    const installed=c.installed&&fs.existsSync(path.join(lorasDir,c.installed));
    const name=installed?c.installed:'agentchat-external/_train_preview/'+id+'-'+c.epoch+'-'+randomUUID().slice(-8)+'.safetensors';
    const dest=path.join(lorasDir,name);
    try{
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      if(!installed)fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
      const image=await this.previewFn({owner,j,name,strength,input});
      const filename='epoch-'+c.epoch+path.extname(image);
      fs.copyFileSync(image,this.dir(id,'preview',filename));
      c.preview=filename;c.strength=strength;
      return this.save(j);
    }finally{this.active=null;if(!installed)fs.rmSync(dest,{force:true})}
  }
  install(id,epoch,meta){
    const {j,c,src}=this.checkpoint(id,epoch);
    const aliases=String(meta.aliases||'').trim().slice(0,150);
    const look=String(meta.look||'').trim().slice(0,800);
    requireOk(aliases&&(j.kind==='style'||look),'请填写别名和角色固定形象');
    const lorasDir=this.getLorasDir();
    requireOk(!c.installed||!lorasDir||!fs.existsSync(path.join(lorasDir,c.installed)),'此版本已安装');
    const imported=this.installFn({sourcePath:src,meta:{aliases,triggerWords:j.trigger,category:j.kind,family:j.kind==='style'?'自训画风':'自训角色',recommendedStrength:Math.min(1,Math.max(.5,Number(meta.strength)||c.strength||.75)),appearance:look}});
    c.installed=imported.relativePath;this.save(j);return imported;
  }
}
