import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { ApiBotStore } from '../src/platform-apibot.js';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'memory-live-smoke-'));
try {
 const initial=new ApiBotStore(root);
 const bot=initial.create('smoke',{name:'synthetic',baseUrl:'http://127.0.0.1:18085/v1',model:'qwen3.8-9b',localProfile:'synthetic',maxTokens:64,systemPrompt:'根据提供的历史证据回答，只回答问题需要的编号。'});
 const store=new ApiBotStore(root,{layeredMemoryBotIds:[bot.id],layeredMemoryRecallBotIds:[bot.id],memoryCacheBotIds:[bot.id]});
 store.addMemory('smoke',bot.id,{text:'项目ORION的编号是 ZEBRA-729。',tags:['项目']});
 let firstTokenMs=null;const started=performance.now();
 const response=await store.chat('smoke',bot.id,'','查一下记忆，项目ORION的编号是什么？只回答编号。',{test:true,signal:AbortSignal.timeout(90000),onDelta:()=>{firstTokenMs??=performance.now()-started;}});
 assert.match(response.text,/ZEBRA-729/);
 const report={synthetic:true,endpoint:'127.0.0.1:18085',firstTokenMs:Math.round(firstTokenMs),totalMs:Math.round(performance.now()-started),answerCorrect:true};
 fs.writeFileSync(new URL('./phase1-live-smoke.json',import.meta.url),JSON.stringify(report,null,2));
 console.log(JSON.stringify(report));
} finally {fs.rmSync(root,{recursive:true,force:true});}
