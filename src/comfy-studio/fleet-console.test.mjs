import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createComputeHub } from './compute-hub.js';
import { createScanCache, dirSizeBytes, probeDrives, scanGgufModels } from './compute-inventory.js';

const drive = {blocks:100, bavail:40, bsize:1073741824};
async function fixture(t) {
  // Windows TEMP 可能是 8.3 短路径，扫描器使用规范路径。统一后再限定 mock 的范围。
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), '算力 测试-')));
  const dir = path.join(tmp, '本地 模型');
  await fs.mkdir(dir);
  let time = Date.now(), reads = 0, drives = 0, block;
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async file => {
    if (!String(file).startsWith(tmp)) throw new Error('outside fixture');
    if (file === dir) { reads++; if (block) await block; }
    return lstat(file);
  });
  t.mock.method(fs,'statfs',async () => { drives++; return drive; });
  const hub = createComputeHub({
    dataDir:tmp, nowFn:()=>time, systemMonitor:{getSnapshot:async()=>({gpus:[]})},
    fetchImpl:async()=>Response.json({models:[]}), execFileFn:async()=>({stdout:''}),
  });
  t.after(async()=>{
    await hub.dispose();
    await fs.rm(tmp,{recursive:true,force:true,maxRetries:5});
  });
  await hub.updateConfig({llamaConfig:{modelsDir:dir}});
  async function ready() {
    for (let i=0;i<50;i++) {
      const snap = await hub.getOverview();
      if (!snap.scanning) return snap;
      await delay(10);
    }
    assert.fail('扫描未收敛');
  }
  return {tmp,dir,hub,ready,advance:ms=>time+=ms,stats:()=>({reads,drives}),stall:()=>new Promise(resolve=>{
    let unblock;
    block=new Promise(r=>{unblock=r;});
    resolve(()=>{block=undefined;unblock();});
  })};
}

test('冷启动慢盘先返回，后台分批扫描，轮询合并且不阻塞事件循环',async t=>{
  const {hub,dir,ready,stats,stall} = await fixture(t);
  for(let i=0;i<32;i++) await Promise.all(Array.from({length:32},(_,k)=>
    fs.writeFile(path.join(dir,(i*32+k)+(i<4?'.gguf':'.data')),'abc')));
  const release=await stall();
  const start=performance.now();
  let prev=start, lag=0, ticks=0;
  const pulse=()=>{const now=performance.now();lag=Math.max(lag,now-prev-5);prev=now;ticks++;};
  const handle=setInterval(pulse,5);
  try {
    const snaps=await Promise.all(Array.from({length:5},()=>hub.getOverview()));
    const cold=performance.now()-start;
    release();
    assert.ok(snaps.every(x=>x.scanning && x.modelsScanning && x.storage.scanning));
    assert.ok(cold<180,'cold ms '+cold);
    const warm=await ready();
    pulse();
    assert.equal(warm.ggufModels.length,128);
    assert.equal(warm.storage.categories.find(x=>x.files===1024)?.files,1024);
    assert.equal(stats().reads,3);
    assert.ok(lag<80 && ticks>10,'lag ms '+lag);
    t.diagnostic(JSON.stringify({workload:'cold',ms:+cold.toFixed(2),maxLagMs:+lag.toFixed(2),ticks,files:1024,...stats()}));
  } finally { clearInterval(handle); release(); }
});

test('模型 60 秒、磁盘 120 秒，过期读旧值，刷新与目录变更失效',async t=>{
  const {hub,tmp,dir,ready,stats,advance,stall}=await fixture(t);
  await fs.writeFile(path.join(dir,'一.gguf'),'1');
  assert.equal((await ready()).ggufModels.length,1);
  const first=stats();
  await fs.writeFile(path.join(dir,'二.gguf'),'2');
  advance(59000);
  assert.equal((await ready()).ggufModels.length,1);
  assert.deepEqual(stats(),first);
  advance(2000);
  const release=await stall();
  const old=await hub.getOverview();
  release();
  assert.ok(old.modelsScanning && !old.storage.scanning);
  assert.equal(old.ggufModels.length,1);
  assert.equal((await ready()).ggufModels.length,2);
  assert.equal(stats().drives,first.drives);
  advance(60000);
  await ready();
  assert.equal(stats().drives,first.drives*2);
  await fs.writeFile(path.join(dir,'三.gguf'),'3');
  await hub.scanAiStorage({force:true});
  assert.equal((await ready()).ggufModels.length,3);
  const extra=path.join(tmp,'extra');
  await fs.mkdir(extra);
  await fs.writeFile(path.join(extra,'四.gguf'),'4');
  const {customModelDirs:[added]}=await hub.manageCustomModelDir({dirPath:extra});
  assert.equal((await ready()).ggufModels.length,4);
  await hub.manageCustomModelDir({action:'remove',id:added.id});
  assert.equal((await ready()).ggufModels.length,3);
});

test('盘符并行超时隔离，失效目录与目录联接不会逃逸',async t=>{
  const {dir,tmp}=await fixture(t);
  const seen=[];
  const result=probeDrives(['X','Y','Z'],async d=>{
    seen.push(d);
    if(d==='X')return new Promise(()=>{});
    if(d==='Y')throw new Error('offline');
    return drive;
  },30);
  assert.equal(seen.length,3);
  assert.deepEqual((await result).map(d=>d.usedPct),[60]);
  await fs.writeFile(path.join(tmp,'outside.gguf'),'bad');
  await fs.symlink(tmp,path.join(dir,'link'),'junction');
  assert.deepEqual(await scanGgufModels(dir),[]);
  assert.deepEqual(await dirSizeBytes(dir),{bytes:0,files:0});
});

test('目录切换后旧扫描不可覆盖新快照',async()=>{
  const life=new AbortController();
  let finish,count=0;
  const cache=createScanCache(async()=>++count===1?new Promise(r=>{finish=r;}):['new'],60000,Date.now,life.signal);
  const a=cache.start('old');
  await delay(1);
  const b=cache.start('new');
  await b.pending;
  finish(['old']);await a.pending;
  assert.equal(a.value,undefined);
  assert.deepEqual(cache.start('new').value,['new']);
  life.abort();
});
