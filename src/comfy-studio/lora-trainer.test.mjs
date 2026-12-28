import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {localPaths} from '../platform-local-paths.js';
import {LoraTrainer,progress} from './lora-trainer.js';
import {execFileSync} from 'node:child_process';
const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-lora-test-'));
const t=new LoraTrainer({rootDir});
test.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}));
test('任务持久化和路径限制',()=>{
 const j=t.createJob({kind:'style',name:'one'});
 assert.equal(new LoraTrainer({rootDir}).listJobs()[0].id,j.id);
 assert.throws(()=>t.getJob('../oops'));assert.throws(()=>t.createJob({kind:'style',name:'../../'}));
});
test('解码和验证尺寸、标注与删除',async()=>{
 const img=size=>({dataBase64:execFileSync(localPaths.python,['-c','import sys;from PIL import Image;Image.new("RGB",('+size+',400)).save(sys.stdout.buffer,"PNG")']).toString('base64')});
 const {id}=t.createJob({kind:'character',name:'two'});
 await assert.rejects(t.addImages(id,[img(767)]),/768/);
 await assert.rejects(t.addImages(id,[{dataBase64:'aGVsbG8='}]));
 const j=await t.addImages(id,[img(768)]);assert.equal(j.train.totalSteps,8);assert.equal(j.images[0].w,768);
 assert.throws(()=>t.image(id,'../job.json','delete'));
 assert.equal(t.image(id,'001.png','save','foo, green').stage,'ready');
 assert.equal(t.image(id,'001.png','read').text,'foo, green');
 assert.equal(t.image(id,'001.png','delete').images.length,0);
});
test('解析训练器真实进度',()=>{const x={totalEpochs:3};assert.ok(progress('steps: 50%|###| 288/576 [00:30, avr_loss=0.104]',x));assert.equal(x.epoch,2);assert.equal(x.loss,.104)});

import {createComfyStudioManager} from './studio-manager.js';
test('未授权远端不能读取或修改训练任务',async()=>{
 const m=createComfyStudioManager({dataDir:fs.mkdtempSync(path.join(rootDir,'manager-'))});
 try{
   for(const method of ['GET','POST','DELETE','PATCH']){
     let status;
     await m.handleRoute({method},{},new URL('http://localhost/api/collab/comfy/train/jobs'),'local',{isLocal:false,json:(_,code)=>status=code,body:()=>assert.fail('must not read')});
     assert.equal(status,403);
   }
 }finally{m.dispose()}
});
test('抢占和错误阶段被拒绝，重启后恢复中断任务',()=>{
 const j=t.createJob({kind:'style',name:'broken'});
 assert.throws(()=>t.startTrain(j.id),/打标/);assert.throws(()=>t.startCaption(j.id),/添加/);
 j.stage='training';j.pid=2000000001;t.save(j);assert.equal(t.getJob(j.id).stage,'failed');
 const active=new LoraTrainer({rootDir,busy:()=>true});const tmp=active.getJob(j.id);
 tmp.images=[{file:'001.png',captioned:true}];tmp.stage='ready';active.save(tmp);
 assert.throws(()=>active.startTrain(tmp.id),/正在执行/);
 assert.throws(()=>active.startCaption(tmp.id),/正忙/);
});
test('已完成版本支持预览，预览文件清理并保留原件，安装透传固定形象',async()=>{
 const temp=path.join(rootDir,'comfy');
 fs.mkdirSync(path.join(temp,'models'),{recursive:true});
 let payload;
 const x=new LoraTrainer({rootDir,comfyDir:()=>temp,preview:async({name,strength})=>{
   assert.equal(strength,.8);assert.ok(fs.existsSync(path.join(temp,'models','loras',name)));
   const out=path.join(temp,'fixture.png');fs.writeFileSync(out,'fixture');return out;
 },install:p=>{payload=p;return {relativePath:'sample.safetensors'}}});
 const j=x.createJob({kind:'character',name:'sample',trigger:'mint'});
 const file=x.dir(j.id,'out','sample.safetensors');
 const header=Buffer.from(JSON.stringify({'lora_unet_test.lora_down.weight':{dtype:'F32',shape:[1],data_offsets:[0,4]}}));
 const h=Buffer.alloc(8);h.writeBigUInt64LE(BigInt(header.length));fs.writeFileSync(file,Buffer.concat([h,header,Buffer.alloc(4)]));
 x.scan(j);assert.equal(j.train.checkpoints.length,1);j.stage='done';x.save(j);
 await x.preview(j.id,{epoch:8,strength:.8},'owner');
 assert.deepEqual(fs.readdirSync(path.join(temp,'models/loras/agentchat-external/_train_preview')),[]);
 assert.ok(fs.existsSync(file));assert.throws(()=>x.install(j.id,8,{aliases:'测试'}),/固定形象/);
 x.install(j.id,8,{aliases:'薄荷',look:'blue robot'});
 assert.equal(payload.meta.appearance,'blue robot');assert.equal(payload.meta.triggerWords,'mint');assert.equal(payload.meta.recommendedStrength,.8);
 await assert.rejects(x.preview(j.id,{epoch:99},'owner'));
});
test('损坏或未写完的权重不可安装',()=>{
 const j=t.createJob({kind:'style',name:'partial'});
 fs.writeFileSync(t.dir(j.id,'out','partial-000001.safetensors'),'incomplete');
 t.scan(j);assert.deepEqual(j.train.checkpoints,[]);assert.throws(()=>t.install(j.id,1,{}));
});

test('只取消本任务的进程树，拒绝其他任务编号',async()=>{
 const {spawn}=await import('node:child_process');
 const {once}=await import('node:events');
 const j=t.createJob({kind:'style',name:'cancel'});
 const p=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{windowsHide:true,stdio:'ignore'});
 const ended=once(p,'close');await once(p,'spawn');const r=t.active={id:j.id,p};
 try{
   await assert.rejects(t.cancel('unrelated'));
   await t.cancel(j.id);await ended;
   assert.ok(r.cancelled);assert.notEqual(p.exitCode,null);
 }finally{if(p.exitCode===null)p.kill();t.active=null}
});
