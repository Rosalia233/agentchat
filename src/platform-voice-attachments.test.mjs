import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {containerMedia} from './platform-voice-attachments.js';

const ebml = hex => containerMedia('.webm', Buffer.from('18538067ff1654ae6b' + hex,'hex'));
test('WebM streaming segment and mixed tracks',()=>{
  assert.equal(ebml('85ae83838102').kind,'audio');
  assert.equal(ebml('8aae83838102ae83838101').kind,'video');
});
test('invalid and ordinary files cannot spoof track metadata',()=>{
  assert.equal(ebml('85ae838381'),null);
  assert.equal(containerMedia('.webm',Buffer.from('A_OPUS')),null);
  assert.equal(containerMedia('.mp4',Buffer.from('000000106d646174736f756e76696465','hex')),null);
  assert.equal(containerMedia('.txt',Buffer.from('audio/webm')),null);
});
const app=fs.readFileSync(new URL('../platform-ui/app.js',import.meta.url),'utf8').replaceAll('\r','');
const fn=name=>app.slice(app.indexOf('function '+name+'('),app.indexOf('\n}',app.indexOf('function '+name+'('))+2);
test('sendVoice overrides legacy upload type for native and web recordings',async()=>{
  for(const type of ['audio/webm','audio/mp4']){
    let result;
    const ctx={voice:{pending:{type},duration:4},$:()=>({classList:{add(){}}}),uploadFile:async()=>({kind:'video',url:'/media/test'}),sendPayload:(_,a)=>result=a};
    vm.runInNewContext('async '+fn('sendVoice'),ctx);
    await ctx.sendVoice();
    assert.equal(result.kind,'audio');assert.equal(result.duration,4);
  }
});
test('nonfinite media duration preserves recording clock',()=>{
  const label={},events={};
  const ctx={document:{createElement:()=>({style:{},querySelector:()=>label})},Audio:class{
    duration=Infinity;
    addEventListener(k,f){events[k]=f}
  }};
  vm.runInNewContext(fn('voiceElement'),ctx);
  ctx.voiceElement({duration:12});
  events.loadedmetadata();events.durationchange();
  assert.equal(label.textContent,'0:12');
});
