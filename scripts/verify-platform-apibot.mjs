import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ApiBotStore } from '../src/platform-apibot.js';
import { closeApiBotTransport, validateApiUrl, apiEndpoint, requestBotApi } from '../src/platform-apibot-transport.js';

process.env.QQA_APIBOT_ALLOW_LOCAL='1';
const requests=[];
const provider=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const input=JSON.parse(raw);requests.push({url:req.url,input,headers:req.headers});
  if(input.model==='no-usage'&&input.stream_options){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'unsupported parameter: stream_options'}}));return;}
  if(input.model==='html'){res.writeHead(200,{'content-type':'text/html'});res.end('<html>gateway login</html>');return;}
  if(input.model==='invalid'){res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'key rejected'}}));return;}
  if(input.model==='leak'){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'reflected '+req.headers.authorization}}));return;}
  if(input.model==='slow')await new Promise(r=>setTimeout(r,120));
  const anthropic=req.url.includes('/messages');
  if(!input.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(anthropic?{content:[{type:'text',text:'你好🌊'}],usage:{input_tokens:10,output_tokens:5}}:{choices:[{message:{content:'你好🌊'}}],usage:{prompt_tokens:10,completion_tokens:5}}));return;}
  res.writeHead(200,{'content-type':'text/event-stream'});
  const events=anthropic?[{type:'message_start',message:{usage:{input_tokens:10}}},{type:'content_block_delta',delta:{type:'text_delta',text:'你好🌊'}},{type:'message_delta',usage:{output_tokens:5}},{type:'message_stop'}]:[{choices:[{delta:{content:'你好'}}]},{choices:[{delta:{content:'🌊'}}]},{choices:[{finish_reason:'stop',delta:{}}]},{choices:[],usage:{prompt_tokens:10,completion_tokens:5}}];
  const bytes=Buffer.from(events.map(d=>'data: '+JSON.stringify(d)+'\r\n\r\n').join('')+(anthropic?'':'data: [DONE]\r\n\r\n'));
  for(let i=0;i<bytes.length;i+=7)res.write(bytes.subarray(i,i+7));res.end();
});
await new Promise(r=>provider.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+provider.address().port,dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-chat-apibot-')),store=new ApiBotStore(dir);
const checks=[];
try{
  for(const [apiType,suffix,want] of [['openai','','/v1/chat/completions'],['openai','/v1/','/v1/chat/completions'],['openai','/chat/completions/','/chat/completions'],['openai','/proxy/v1','/proxy/v1/chat/completions'],['anthropic','/v1/','/v1/messages'],['anthropic','/v1/messages/','/v1/messages'],['custom','/generate','/generate']])assert.equal(apiEndpoint({apiType,baseUrl:base+suffix}),base+want);
  const compatibility={apiType:'openai',baseUrl:base,model:'no-usage',maxTokens:100,temperature:0.8};
  let compatibilityText='';const requestCount=requests.length;
  await requestBotApi(compatibility,'test-secret',[{role:'user',content:'你好'}],{onDelta:t=>compatibilityText+=t});
  assert.equal(compatibilityText,'你好🌊');assert.equal(requests.length-requestCount,2);assert.equal(requests.at(-1).url,'/v1/chat/completions');assert.equal(requests.at(-1).input.stream_options,undefined);
  await assert.rejects(()=>requestBotApi({...compatibility,model:'html'},'test-secret',[]),/非 JSON/);
  const failedServer=http.createServer();await new Promise(r=>failedServer.listen(0,'127.0.0.1',r));const failedPort=failedServer.address().port;await new Promise(r=>failedServer.close(r));
  await assert.rejects(()=>requestBotApi({...compatibility,baseUrl:'http://127.0.0.1:'+failedPort},'test-secret',[]),/拒绝连接/);
  checks.push('根地址与完整端点规范化、兼容网关拒绝 stream_options 后重试、HTML 错误与网络故障提示');
  const key='sk-test-private-4321',bot=store.create('alice',{name:'测试',baseUrl:base+'/v1',apiKey:key,model:'mock'});
  assert.ok(!JSON.stringify(bot).includes(key));assert.equal(bot.keyMask,'sk-****4321');assert.equal(store.get('bob',bot.id),null);
  const configPath=path.join(dir,'apibots',bot.id,'config.json');assert.ok(!fs.readFileSync(configPath,'utf8').includes(key));assert.ok(JSON.parse(fs.readFileSync(configPath)).apiKeyEnc.startsWith('v2.'));checks.push('密钥不返回前端、随机机器密钥加密、账号隔离');
  const memory=store.addMemory('alice',bot.id,{text:'喜欢鲸鱼',tags:['海洋','偏好'],source:'room'});assert.deepEqual(memory.tags,['海洋','偏好']);assert.equal(memory.source,'room');
  const skill=store.addSkill('alice',bot.id,{name:'问候',prompt:'使用温暖的问候'});const events=[];
  const reply=await store.chat('alice',bot.id,'','你好',{onDelta:text=>events.push(text),skillId:skill.id,context:'生活在房间'});
  assert.equal(events.join(''),'你好🌊');assert.equal(reply.text,'你好🌊');assert.ok(requests.at(-1).input.messages[0].content.includes('喜欢鲸鱼'));assert.ok(requests.at(-1).input.messages[0].content.includes('温暖的问候'));assert.equal(store.skills('alice',bot.id)[0].uses,1);
  await store.chat('alice',bot.id,reply.sessionId,'继续');assert.equal(requests.at(-1).input.messages.length,4);assert.equal(store.session('alice',bot.id,reply.sessionId).messages.length,4);checks.push('SSE 中文跨分片、CRLF、上下文、技能注入及计数、房间状态注入');
  const latencyFile=path.join(dir,'apibots',bot.id,'latency.jsonl');const turns=fs.readFileSync(latencyFile,'utf8').trim().split(/\r?\n/).map(JSON.parse).filter(x=>x.kind==='turn');const turn=turns.at(-1);assert.equal(turn.status,'ok');for(const name of ['recall','prompt','model-request'])assert.ok(turn.phases.some(p=>p.name===name&&p.ms>=0));const streamedTurn=turns.find(x=>x.phases.some(p=>p.name==='model-request'&&Number.isFinite(p.firstTokenMs)));assert.ok(streamedTurn);assert.ok(streamedTurn.phases.find(p=>p.name==='model-request').firstTokenMs>=0);assert.ok(!JSON.stringify(turn).includes('继续'));checks.push('turn phases cover recall, prompt, model and first token without chat text');
  const anth=store.create('alice',{name:'Anthropic',apiType:'anthropic',baseUrl:base+'/v1',apiKey:'anth-test',model:'mock'});store.addMemory('alice',anth.id,{text:'记得海洋'});let anthText='';await store.chat('alice',anth.id,'','你好',{onDelta:s=>anthText+=s});assert.equal(anthText,'你好🌊');assert.equal(requests.at(-1).url,'/v1/messages');assert.match(requests.at(-1).input.system,/记得海洋/);assert.equal(store.stats('alice',anth.id).today.promptTokens,10);checks.push('Anthropic /v1 路径、记忆注入、流式用量');
  store.update('alice',bot.id,{model:'slow'});const pending=store.chat('alice',bot.id,reply.sessionId,'第一个');await assert.rejects(()=>store.chat('alice',bot.id,reply.sessionId,'第二个'),/正在回复/);assert.throws(()=>store.remove('alice',bot.id),/等待/);await pending;checks.push('并发发送与删除保护');
  store.update('alice',bot.id,{model:'invalid'});await assert.rejects(()=>store.chat('alice',bot.id,reply.sessionId,'失败'),/Key 无效/);assert.equal(store.stats('alice',bot.id).status,'error');assert.equal(store.busy.size,0);
  let failedTurn=fs.readFileSync(latencyFile,'utf8').trim().split(/\r?\n/).map(JSON.parse).filter(x=>x.kind==='turn').at(-1);assert.equal(failedTurn.status,'failed');assert.equal(failedTurn.phases.find(p=>p.name==='model-request').status,'failed');assert.ok(!JSON.stringify(failedTurn).includes('失败'));checks.push('failed turn stage captured without request text');store.update('alice',bot.id,{model:'leak'});await assert.rejects(()=>store.chat('alice',bot.id,reply.sessionId,'反射'),e=>!e.message.includes(key));checks.push('错误状态、失败解锁、上游错误密钥脱敏');
  const config=JSON.parse(fs.readFileSync(configPath,'utf8')),legacyKey=crypto.createHash('sha256').update('agent-chat-apibot::'+path.join(dir,'apibots')).digest(),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',legacyKey,iv),encrypted=Buffer.concat([cipher.update(key),cipher.final()]);config.apiKeyEnc=[iv.toString('base64'),cipher.getAuthTag().toString('base64'),encrypted.toString('base64')].join('.');fs.writeFileSync(configPath,JSON.stringify(config));const migrated=new ApiBotStore(dir);assert.ok(JSON.parse(fs.readFileSync(configPath)).apiKeyEnc.startsWith('v2.'));migrated.update('alice',bot.id,{model:'mock'});await migrated.chat('alice',bot.id,'','迁移后');assert.equal(requests.at(-1).headers.authorization,'Bearer '+key);checks.push('旧密钥兼容迁移并成功调用');
  for(let i=0;i<125;i++)store.addMemory('alice',anth.id,{text:'测试 '+i,tags:['海洋']});assert.equal(store.brain('alice',anth.id).nodes.length,120);assert.equal(store.brain('alice',anth.id).truncated,true);checks.push('关联网络规模限制');
  assert.ok(store.stats('alice',bot.id).lastError);assert.ok(!store.stats('alice',bot.id).lastError.includes(key));
  store.update('alice',bot.id,{model:'mock'});await store.chat('alice',bot.id,'','恢复连接');assert.equal(store.stats('alice',bot.id).lastError,'');checks.push('保存脱敏失败原因、成功恢复后清除旧错误');
  delete process.env.QQA_APIBOT_ALLOW_LOCAL;
  for(const url of ['https://8.8.8.8/v1','https://1.1.1.1/v1','https://117.163.57.167/v1','https://[2606:4700:4700::1111]/v1'])assert.equal(validateApiUrl(url).protocol,'https:');
  for(const url of ['http://localhost/v1','http://127.0.0.1/v1','http://example.com','https://10.1.2.3','https://172.16.1.2','https://192.168.1.2','https://169.254.1.1','https://198.18.1.1','https://[fc00::1]','https://[fe80::1]','https://[::ffff:8.8.8.8]'])assert.ok(validateApiUrl(url));checks.push('默认允许公网、HTTP、本机、局域网与 IPv6 反代地址');
  const localReply=await requestBotApi({...compatibility,model:'mock'},'test-secret',[]);assert.equal(localReply.text,'你好🌊');checks.push('未设置本地放行环境变量时仍可实际请求本机反代');
  for(const url of ['file:///etc/passwd','ftp://example.com','not a url','https://user:pass@example.com','https://example.com?key=secret'])assert.throws(()=>validateApiUrl(url));checks.push('内部地址及 URL 凭据限制');
  console.log(JSON.stringify({passed:true,checks},null,2));
} finally { await closeApiBotTransport();await new Promise(r=>provider.close(r)); }
