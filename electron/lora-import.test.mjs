import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {openWorkspace} from './edge-workspace-fixture.mjs';

test('Edge training: picker, drop and folder import without Python or scripts',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'训练 test '));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  process.env.AGENTCHAT_TRAIN_DIR=path.join(dir,'训练 文件');
  process.env.AGENTCHAT_PYTHON=path.join(dir,'missing.exe');
  const {createComfyStudioManager}=await import('../src/comfy-studio/studio-manager.js');
  const {localPaths}=await import('../src/platform-local-paths.js');
  assert.equal(localPaths.training,process.env.AGENTCHAT_TRAIN_DIR);
  const manager=createComfyStudioManager({dataDir:dir});
  t.after(()=>manager.dispose());
  const studioHandler=async(req,res,p)=>{
    const json=(_,status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data))};
    const body=async()=>{let data='';for await(const buf of req)data+=buf;return JSON.parse(data)};
    try{
      if(!await manager.handleRoute(req,res,new URL(p.slice(7),'http://localhost'),'fixture',{json,body,isLocal:true}))json(null,404,{});
    }catch{json(null,500,{ok:false})}
  };
  const {js}=await openWorkspace(t,1280,'dark',800,{studioHandler});
  const code=fs.readFileSync('platform-ui/comfy-studio.js','utf8');
  const section=code.slice(code.indexOf("  const trainBase="),code.indexOf('  const readingState='));
  const boot=await js(`{
    const state={open:true,viewTab:'train'},esc=s=>String(s??''),$=(s,r)=>r.querySelector(s);
    // The workspace fixture mocks fetch. Use XHR to reach the real local handler.
    const comfyApi=(p,o)=>new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest();
      xhr.open(o?.method||'GET','/studio'+p);xhr.responseType='json';
      xhr.onload=()=>xhr.status===200?resolve(xhr.response):reject(Error(xhr.response?.error||String(xhr.status)));
      xhr.onerror=()=>reject(Error('fixture request failed'));xhr.send(o?.body);
    });
    window.errors=[];
    const showToast=m=>errors.push(m),showModal=(title,msg)=>errors.push(msg);
    ${section}
    const body=document.createElement('div');document.body.append(body);
    await trainRequest('',{name:'sample',kind:'character'});
    await renderTrainView(body);
    window.feed=async(type,mode,width=900)=>{
      const transfer=new DataTransfer();
      const c=document.createElement('canvas');c.width=width;c.height=410;
      const image=type==='bad'?new Blob(['bad']):await new Promise(r=>c.toBlob(r,'image/'+type));
      transfer.items.add(new File([image],'样图 测试.'+(type==='bad'?'jpg':type),{type:image.type}));
      const drop=body.querySelector('[data-drop]');
      if(mode==='drop')drop.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,cancelable:true}));
      else{
        const el=drop.querySelectorAll('input')[mode==='folder'?1:0];
        el.files=transfer.files;el.dispatchEvent(new Event('change'));
      }
      for(let i=0;i<200&&(trainUi.busy||!body.querySelector('[data-drop]'));i++)await new Promise(r=>setTimeout(r,20));
      return {count:body.querySelectorAll('[data-img]').length,errors:errors.splice(0)};
    };
    return [body.textContent.includes('训练环境未配置'),errors,body.querySelector('[data-drop]')?'':body.textContent.slice(-75)];
  }`);
  assert.deepEqual(boot,[true,[],'']);
  for(const [i,type,method] of [[1,'png','picker'],[2,'jpeg','drop'],[3,'webp','folder']]){
    const data=await js(`return feed("${type}","${method}")`);
    assert.deepEqual(data,{count:i,errors:[]});
  }
  for(const [type,width,pattern] of [['png',767,/768/],['bad',900,/重新导出/]]){
    const data=await js(`return feed("${type}","picker",${width})`);
    assert.equal(data.count,3);assert.match(data.errors.join(''),pattern);
  }
  const studio=path.join(localPaths.training,'studio');
  const jobDir=path.join(studio,fs.readdirSync(studio)[0]);
  const job=JSON.parse(fs.readFileSync(path.join(jobDir,'job.json')));
  assert.equal(job.images.length,3);
  const {LoraTrainer}=await import('../src/comfy-studio/lora-trainer.js');
  const trainer=new LoraTrainer({rootDir:studio});
  const png=fs.readFileSync(path.join(jobDir,'img','001.png'));
  const normal={canvasPng:true,dataBase64:png.toString('base64'),thumb:trainer.image(job.id,'001.png','read').thumb};
  await assert.rejects(trainer.addImages(job.id,[{dataBase64:normal.dataBase64}]),/预处理环境/);
  await assert.rejects(trainer.addImages(job.id,[{...normal,thumb:'bad'}]),/缩略图/);
  const invalid=async data=>trainer.addImages(job.id,[{...normal,dataBase64:data.toString('base64')}]);
  await assert.rejects(invalid(png.subarray(0,png.length-1)),/不完整/);
  const large=Buffer.from(png);large.writeUInt32BE(90000,16);
  await assert.rejects(invalid(large),/3600/);
  const broken=Buffer.from(png);broken[broken.indexOf('IDAT')+4]^=1;
  await assert.rejects(invalid(broken),/不完整/);
  assert.equal(fs.readdirSync(path.join(jobDir,'img')).length,3);
  assert.equal(fs.readdirSync(path.join(jobDir,'thumb')).length,3);
  assert.equal(trainer.getJob(job.id).images.length,3);
  assert.equal(trainer.image(job.id,'001.png','save','manual').caption.done,1);
  assert.throws(()=>trainer.startCaption(job.id),/训练环境/);
  for(const {file,w,h} of job.images){
    assert.equal(w,900);assert.equal(h,410);
    assert.equal(fs.readFileSync(path.join(jobDir,'img',file)).readUInt32BE(0),0x89504e47);
    assert.equal(fs.readFileSync(path.join(jobDir,'thumb',file+'.jpg')).readUInt16BE(0),0xffd8);
  }
});
