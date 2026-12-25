import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Only builds output for a newly imported Bot. Source QQA data is read-only.
export function readQqaHistory(dir) {
  const root=path.join(dir,'messages'),sessions=[],warnings=[];let bytes=0,messageCount=0;
  if(!fs.existsSync(root))return{sessions,messageCount,warnings};
  let files;try{files=fs.readdirSync(root,{withFileTypes:true});}catch{return{sessions,messageCount,warnings:['聊天记录目录不可读取，原始文件未改动']};}
  for(const entry of files){
    if(!entry.isFile()||!entry.name.endsWith('.json'))continue;
    const file=path.join(root,entry.name);let size;try{size=fs.statSync(file).size;}catch{warnings.push('会话文件读取失败：'+entry.name);continue;}
    if(size>8*1024*1024||bytes+size>32*1024*1024||sessions.length>=200){warnings.push('未导入超出本次容量的会话：'+entry.name);continue;}
    bytes+=size;
    try{
      const data=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));if(!Array.isArray(data.messages))continue;
      const messages=data.messages.filter(m=>m&&typeof m.text==='string'&&m.text.trim()).map(m=>({role:m.self?'assistant':'user',content:!m.self&&m.senderName?'['+String(m.senderName)+'] '+m.text:m.text,at:Number(m.ts)||0}));
      if(!messages.length)continue;const key=String(data.chatKey||entry.name.replace(/\.json$/,'')),id='qqa_'+crypto.createHash('sha256').update(key).digest('hex').slice(0,20);
      sessions.push({id,title:'QQA · '+key,messages,createdAt:messages[0].at||Date.now(),updatedAt:messages.at(-1).at||Date.now(),origin:'qqa-import'});messageCount+=messages.length;
    }catch{warnings.push('无法读取会话：'+entry.name);}
  }
  sessions.sort((a,b)=>b.updatedAt-a.updatedAt);return{sessions,messageCount,warnings};
}
