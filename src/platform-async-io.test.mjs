import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolveApiTargetAndProxy} from './platform-http-proxy.js';
import {PlatformTunnel} from './platform-tunnel.js';
import {createCheckpointManager} from './platform-collab-hermes.js';
import {createGitHttpRoutes} from './platform-git-http.js';
import {readWorkspaceRevisionSnapshot} from './collab/personal-assistant.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {gunzipSync,brotliDecompressSync} from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';
import {volumeStats,windowsDrives} from './platform-async-io.js';
import {getCompressedStaticBody} from './platform-static-cache.js';
import {executeCollabTool} from './platform-collab-tools.js';
import {listLocalDrives} from './comfy-studio/studio-manager.js';

async function workspace(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'异步 读写-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}

test('disk probes time out without multiplying native work, preserve drive recommendation',async t=>{
  let releases,started=0;
  t.mock.method(fs,'statfs',async file=>{
    if(file==='slow'){
      started++;
      return new Promise(done=>{releases=done;});
    }
    if(file.startsWith('X:'))throw new Error('offline');
    return {blocks:500,bsize:2**30,bavail:file.startsWith('D:')?50:30};
  });
  assert.deepEqual(await Promise.all([volumeStats('slow',15),volumeStats('slow',20)]),[null,null]);
  assert.equal(await volumeStats('slow',10),null);
  assert.equal(started,1);
  const end=volumeStats('slow');
  releases({blocks:10});assert.equal((await end).blocks,10);
  const disks=await windowsDrives();
  assert.equal(disks.length,23);
  assert.ok(!disks.some(d=>d.root.startsWith('X:')));
  const recommended=await listLocalDrives();
  assert.ok(recommended[0].recommended);
  if(process.platform==='win32')assert.equal(recommended[0].letter,'D');
});

test('static compression shares concurrent work, refreshes changed content and coexists with timers',async t=>{
  const dir=await workspace(t), file=path.join(dir,'app.js');
  const raw=Buffer.from('演练内容'.repeat(240000));
  await fs.writeFile(file,raw);
  const st=await fs.stat(file);
  let ticks=0;
  const timer=setInterval(()=>ticks++,2);
  try {
    const [a,b,c]=await Promise.all(['br','br','gzip'].map(enc=>getCompressedStaticBody(file,st,enc)));
    assert.ok(ticks>0);assert.strictEqual(a,b);
    assert.deepEqual(brotliDecompressSync(a),raw);
    assert.deepEqual(gunzipSync(c),raw);
    await fs.appendFile(file,'new');
    const changed=await getCompressedStaticBody(file,await fs.stat(file),'br');
    assert.ok(brotliDecompressSync(changed).subarray(-3).equals(Buffer.from('new')));
    t.diagnostic(JSON.stringify({workload:'static',ticks,bytes:raw.length,br:a.length,gzip:c.length}));
  } finally {clearInterval(timer);}
});

test('collab directory listing and recursive search yield during reads and do not follow directory links',async t=>{
  const dir=await workspace(t), sub=path.join(dir,'项目 示例');
  await fs.mkdir(sub);
  await fs.writeFile(path.join(dir,'outside.txt'),'PRIVATE_OUTSIDE');
  await fs.symlink(dir,path.join(sub,'junction'),'junction');
  for(let i=0;i<55;i++)await fs.writeFile(path.join(sub,i+'.txt'),'样例行\nhello '+i);
  const opts={workspaceDir:sub};
  const tree=await executeCollabTool('list_dir',{},opts);
  assert.match(tree,/32\.txt/);
  assert.doesNotMatch(tree,/outside/);
  const read=fs.readFile;
  let reads=0;
  t.mock.method(fs,'readFile',async(...args)=>{reads++;await delay(1);return read(...args);});
  const search=await executeCollabTool('search_text',{query:'hello 32'},opts);
  assert.match(search,/32\.txt:2/);
  assert.ok(reads>=55);
  assert.doesNotMatch(await executeCollabTool('search_text',{query:'PRIVATE_OUTSIDE'},opts),/outside\.txt/);
});

test('parallel repo creation serializes group allocation without blocking the event loop',async t=>{
  const dir=await workspace(t);
  const route=createGitHttpRoutes({
    dataDir:dir,collabRelay:{isUserGroupOwner:()=>true},
    body:async()=>({groupId:'local-test'}),json:(res,status,data)=>Object.assign(res,{status,data}),
  });
  const create=async()=>{
    const res={};
    await route({method:'POST',headers:{host:'localhost'}},res,{pathname:'/api/git/repos'},{id:'owner'});
    return res;
  };
  let ticked=false;
  const tick=setImmediate(()=>{ticked=true;});
  t.after(()=>clearImmediate(tick));
  const replies=await Promise.all([create(),create()]);
  assert.ok(ticked);
  assert.deepEqual(replies.map(x=>x.status).sort(),[200,201]);
  assert.equal(replies[0].data.slug,replies[1].data.slug);
  assert.equal((await fs.readdir(path.join(dir,'git-repos'))).length,1);
});

test('workspace Git revision reflects changes in a temporary non-ASCII directory',async t=>{
  const cwd=await workspace(t);
  const git=(...args)=>promisify(execFile)('git',args,{cwd,timeout:8000,windowsHide:true});
  assert.equal(await readWorkspaceRevisionSnapshot(cwd),'');
  await git('init','-q');
  await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-q','--allow-empty','-m','fixture');
  const clean=await readWorkspaceRevisionSnapshot(cwd);
  assert.match(clean,/^[a-f0-9]{7,}/);
  await fs.writeFile(path.join(cwd,'测试.txt'),'changed');
  const dirty=await readWorkspaceRevisionSnapshot(cwd);
  assert.notEqual(dirty,clean);
  assert.equal(dirty,clean.replace('(clean)','(+1 dirty)'));
});

test('async proxy lookup handles system rules and avoids registry calls for local targets',async()=>{
  let calls=0;
  const options={platform:'win32',env:{},regQuery:async key=>{
    calls++;
    await delay(1);
    return ({ProxyEnable:'0x1',ProxyServer:'127.0.0.1:8888',ProxyOverride:'*.example.invalid'})[key];
  }};
  assert.equal((await resolveApiTargetAndProxy('http://localhost',options)).proxySource,'direct-local');
  assert.equal(calls,0);
  const upstream=await resolveApiTargetAndProxy('https://upstream.invalid',options);
  assert.equal(upstream.proxySource,'system-proxy');
  assert.equal(new URL(upstream.proxyUrl).port,'8888');
  assert.equal((await resolveApiTargetAndProxy('https://dev.example.invalid',options)).proxyUrl,'');
  assert.equal(calls,6);
});

test('tunnel heartbeat merges overlapping lookups and discards late answers after state changes',async t=>{
  const dir=await workspace(t);
  const tunnel=new PlatformTunnel({dataDir:dir,port:49156});
  t.after(()=>tunnel.close());
  tunnel.fixed={tunnel:'test-tunnel',origin:'https://example.invalid'};
  const record={CommandLine:'cloudflared.exe tunnel --url http://127.0.0.1:49156 run test-tunnel'};
  assert.equal(tunnel.matchesProcess(record),true);
  assert.equal(tunnel.matchesProcess({CommandLine:record.CommandLine+'-2'}),false);
  assert.equal(tunnel.matchesProcess({CommandLine:record.CommandLine.replace('49156','4915')}),false);
  assert.equal(tunnel.matchesProcess(record,null),false);
  tunnel.set({status:'running'});
  let finish,lookups=0;
  tunnel.listProcesses=async()=>{lookups++;return new Promise(done=>{finish=done;});};
  if(process.platform==='win32'){
    const checks=[tunnel.verifyAlive(),tunnel.verifyAlive()];
    assert.equal(lookups,1);
    tunnel.stop();
    tunnel.set({status:'running'});
    finish([]);
    await Promise.all(checks);
    assert.equal(tunnel.state.status,'running');
  }
  tunnel.stop();
  let starts=0;
  tunnel.reuseExisting=async()=>{starts++;await delay(5);return false;};
  tunnel.ensureBinary=async()=>{throw Error('unexpected launch');};
  const calls=[tunnel.start(),tunnel.start()];
  tunnel.stop();
  await Promise.all(calls);
  assert.equal(starts,1);
  assert.equal(tunnel.state.status,'idle');
});

test('parallel worktrees merge into one checkpoint and remove temporary baselines',async t=>{
  const root=await workspace(t);
  const cp=createCheckpointManager(path.join(root,'state'));
  const room={id:'fixture',checkpoints:[]};
  const run='local-test';
  const items=await Promise.all(['one','two'].map(async name=>{
    const dir=path.join(root,name);
    await fs.mkdir(dir);
    const file=path.join(dir,name+'.js');
    await fs.writeFile(file,'before');
    const baseline=await cp.captureWorkspaceBaselineAsync(room,run,dir);
    assert.equal(baseline.backups.size,1);
    await fs.writeFile(file,'after change');
    return {dir,baseline};
  }));
  const diffs=await Promise.all(items.map(({dir,baseline})=>
    cp.commitWorkspaceDiffToCheckpoint(room,run,dir,baseline)));
  assert.deepEqual(diffs.map(item=>item.recorded),[1,1]);
  assert.equal(room.checkpoints.length,1);
  assert.deepEqual(room.checkpoints[0].files.map(f=>f.relPath).sort(),['one.js','two.js']);
  for(const item of items) await assert.rejects(fs.access(item.baseline.baselineDir),{code:'ENOENT'});
});
