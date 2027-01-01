import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { runOpenAiToolLoop, executeCollabTool } from '../platform-collab-tools.js';
import { createRoomEventSequencer } from '../platform-collab-security.js';
import { startRecovery, recordStep, recoverInterrupted, resumeNote, createRecoveryGuards } from './run-recovery.js';
import { recoverAttempts } from './attempt-leases.js';
import { createRoomScheduler } from './room-scheduler.js';
import { createCollabRoutes } from '../platform-collab.js';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-long-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
  return dir;
}
function call(name, obj, id) {
  return { text: '', toolCalls: [{ type: 'function', id: 'op' + id, function: { name, arguments: JSON.stringify(obj) } }] };
}
test('150 steps retain the request and evidence across context rejection, 429/502 and a stored restart', async t => {
  const dir = tmp(t);
  const room = { workspaceDir: dir, tasks: [{ id: 'one', status: 'done' }, { id: 'two', status: 'running' }] };
  const run = { runId: 'fixture', controller: new AbortController() };
  const prompt = '完成所有模块，禁止对外发布';
  const checkpoint = path.join(dir, 'state.json');
  const errors = new Set();
  const start = process.memoryUsage().heapUsed;
  let heapPeak = 0, peakBytes = 0, peakMessages = 0, n = 0, compressed = false;
  const seen = new Set();
  async function stage(room, end) {
    startRecovery(room, run, prompt);
    room.runRecovery.hasCurrentTasks = true;
    const response = await runOpenAiToolLoop({
      workspaceDir: dir, systemPrompt: 'Local fixture only', userPrompt: prompt + resumeNote(run.resumeFrom),
      contextWindow: 32768, compactSoftCapTokens: 8500, signal: run.controller.signal,
      onToolEvent: e => recordStep(room, run, e),
      invokeModel: async messages => {
        const str = JSON.stringify(messages);
        const bytes = Buffer.byteLength(str);
        heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed - start);
        peakBytes = Math.max(peakBytes, bytes);
        peakMessages = Math.max(peakMessages, messages.length);
        assert.ok(messages[1].content.includes(prompt));
        assert.ok(bytes < 24576, 'estimated context budget exceeded ' + bytes);
        const ids = new Set();
        for (const m of messages) {
          if (m.role === 'tool') assert.ok(ids.delete(m.tool_call_id));
          else { assert.equal(ids.size, 0); for (const tc of m.tool_calls || []) ids.add(tc.id); }
        }
        assert.equal(ids.size, 0);
        if (str.includes('历史工具证据')) compressed = true;
        if (n === 90 && !run.resumeFrom) {
          fs.writeFileSync(checkpoint, JSON.stringify(room));
          throw new Error('fixture interruption');
        }
        if ([8, 27, 46].includes(n) && !errors.has(n)) {
          errors.add(n);
          throw n === 8 ? Object.assign(new Error('context_length_exceeded'), { code: 'context_length_exceeded' })
            : Object.assign(new Error('busy'), { status: n === 27 ? 429 : 502 });
        }
        if (n >= end) return { text: '所有模块已检查，验证完成。' };
        const id = n++;
        const file = 'unit-' + Math.floor(id / 2) + '.js';
        if (id % 2) return call('read_file', { path: file }, id);
        assert.ok(!seen.has(file));
        seen.add(file);
        return call('write_file', { path: file, content: 'export function symbol' + id + '(){}\n' + '// 中文内容\n'.repeat(1200) }, id);
      },
    });
    return response;
  }
  await assert.rejects(stage(room, 150), /fixture interruption/);
  const restored = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  assert.ok(recoverInterrupted(restored));
  assert.equal(restored.pausedRun.toolsCompleted, 90);
  assert.equal(restored.pausedRun.recentFiles.at(-1), 'unit-44.js');
  assert.equal(restored.pausedRun.tasks[0].status, 'done');
  assert.equal(restored.pausedRun.tasks[1].status, 'pending');
  assert.equal(restored.pausedRun.recoveryPending, false);
  run.resumeFrom = restored.pausedRun;
  n = run.resumeFrom.toolsCompleted;
  delete restored.pausedRun;
  const result = await stage(restored, 150);
  assert.equal(result.toolSteps, 60);
  assert.equal(seen.size, 75);
  assert.equal(errors.size, 3);
  assert.ok(compressed);
  assert.ok(peakMessages < 45);
  assert.ok(heapPeak < 96 * 1024 * 1024);
  for (const f of seen) assert.match(fs.readFileSync(path.join(dir, f), 'utf8'), /export function symbol/);
  t.diagnostic(JSON.stringify({ peakBytes, heapPeak, peakMessages }));
});

test('streamed read bounds giant single lines and cancels; event replay stays byte bounded', async t => {
  const dir = tmp(t);
  const f = path.join(dir, 'giant.txt');
  fs.writeFileSync(f, 'a'.repeat(8 * 1024 * 1024) + '\nTAIL');
  const read = startLine => executeCollabTool('read_file', { path: 'giant.txt', startLine }, { workspaceDir: dir });
  const out = await read(1);
  assert.ok(out.length < 14500 && out.includes('截断'));
  assert.match(await read(2), /TAIL/);
  const q = createRoomEventSequencer();
  for (let i = 0; i < 350; i++) q.next('one', 'message-delta', { text: 'x'.repeat(60000) });
  assert.ok(q.since('one').length < 36);
  assert.equal(q.since('one', 349)[0].seq, 350);
  q.clear('one');
  assert.equal(q.since('one').length, 0);
});

test('boot loads an interrupted room, never silently retries uncertain operations', async t => {
  const handlers = [];
  t.after(() => {
    for (const handler of handlers) {
      handler.stopSchedules();
      handler._testHooks.comfyStudio.dispose();
      handler.closeCliBots();
    }
  });
  const dataDir = tmp(t), workspaceDir = tmp(t);
  const room = { id: 'fixture', ownerId: 'one', hostUserId: 'one', name: '断点', workspaceDir,
    messages: [], members: [], tasks: [{ id: 'a', status: 'done' }, { id: 'b', status: 'running' }], supervisorState: { running: true } };
  startRecovery(room, { runId: 'abc' }, 'fixture');
  room.runRecovery.hasCurrentTasks = true;
  assert.deepEqual(room.runRecovery.pending, []);
  fs.mkdirSync(path.join(dataDir, 'collab'));
  fs.writeFileSync(path.join(dataDir, 'collab', 'rooms.json'), JSON.stringify([room]));
  // Child exits between starting the write and the debounced room save.
  const moduleUrl = new URL('./run-recovery.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import {createRecoveryGuards} from '+JSON.stringify(moduleUrl)+';createRecoveryGuards(process.argv[1]).arm({id:"fixture",runRecovery:{originalRunId:"abc"}});process.exit(0)',
    path.join(dataDir, 'collab')], {windowsHide:true, timeout:5000});
  assert.equal(child.status,0);
  const route = createCollabRoutes({ dataDir, isLocal: true, body: async () => ({}),
    json: (res, status, payload) => { res.status = status; res.payload = payload; } });
  handlers.push(route);
  async function request(action) {
    const res = {};
    await route({ method: action ? 'POST' : 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res,
      new URL('http://127.0.0.1/api/collab/rooms/fixture' + action), {id:'one'});
    return res;
  }
  const res = await request('');
  assert.equal(res.status, 200);
  assert.equal(res.payload.room.pausedRun.doneCount, 1);
  assert.equal(res.payload.room.pausedRun.totalCount, 2);
  assert.equal(res.payload.room.runRecovery, undefined);
  assert.equal((await request('/resume')).status, 409);
  assert.equal(route.getRunningCount(), 0);
  await delay(300);
});

test('reclaim dead attempt scratch and clean Git worktree, retain dirty and unrelated directories', async t => {
  const dir = tmp(t), data = tmp(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'ignore' });
  git('init'); git('config','user.email','test@local'); git('config','user.name','Fixture');
  fs.writeFileSync(path.join(dir, 'a'), 'file'); git('add','a'); git('commit','-m','base');
  const src = "import {createTempWorktree,createAttemptScratch} from " + JSON.stringify(new URL('./worktree.js', import.meta.url).href) +
    ";import fs from 'node:fs';const [d,store]=process.argv.slice(1);createAttemptScratch(d,store);" +
    "await createTempWorktree(d,'run','clean',store); const w=await createTempWorktree(d,'run','dirty',store);fs.writeFileSync(w+'/b','unsaved');";
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', src, dir, data], { windowsHide: true, timeout: 30000 });
  assert.equal(child.status, 0);
  const other = path.join(dir, '.collab-scratch', 'attempt-ABC123');
  fs.mkdirSync(other);
  const result = await recoverAttempts(data, [dir]);
  assert.equal(result.filter(r => !r.preserved).length, 2);
  assert.equal(result.filter(r => r.preserved).length, 1);
  assert.equal(fs.readFileSync(path.join(dir,'.collab-worktrees','run-dirty','b'),'utf8'), 'unsaved');
  assert.deepEqual(fs.readdirSync(path.dirname(other)), ['attempt-ABC123']);
});


test('5 MiB noisy command drains to a bounded head, code evidence and test verdict', async t => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir,'noise.cjs'), 'console.log("start");for(let i=0;i<1024;i++) console.log("a".repeat(5120));console.log("# pass 127");');
  let result;
  const out = await executeCollabTool('run_command', { command:'node noise.cjs', timeoutSec:25 }, {
    workspaceDir:dir, onCommandResult:e=>result=e,
  });
  assert.equal(result.exitCode,0);
  assert.match(out,/start/);
  assert.match(out,/# pass 127/);
  assert.ok(out.length<=8000);
});

test('packaged paths keep writes outside app.asar and honor alternate profile and volume', async t => {
  const dir = tmp(t);
  const { resolvePlatformPaths } = await import('../platform-local-paths.js');
  const { createCollabUpdateManager } = await import('../platform-collab-update.js');
  const app = path.join(dir,'中文 程序','resources','app.asar');
  const env = { APPDATA: path.join(dir,'测试 用户'), AGENTCHAT_TRAIN_DIR:path.join(dir,'训练 库') };
  const cfg = resolvePlatformPaths(app,env,()=>false);
  assert.ok(cfg.packed);
  assert.ok(cfg.data.startsWith(env.APPDATA));
  assert.ok(!cfg.scratch.includes('app.asar'));
  assert.equal(cfg.training,env.AGENTCHAT_TRAIN_DIR);
  assert.equal(cfg.python,'');
  assert.equal(cfg.node,process.execPath);
  const dev = resolvePlatformPaths(path.join(dir,'app'),{ QQA_PLATFORM_DATA_DIR:dir },()=>true);
  assert.equal(dev.data,dir);
  assert.equal(dev.node,path.join(dir,'runtime','node.exe'));
  const updater = createCollabUpdateManager({ appRoot: app, dataRoot: cfg.data, uiTargets: [] });
  assert.equal((await updater.applyLocalUi({room:{autoApplyLocalUi:true},reviewPassed:true})).reason,'PACKAGED_READ_ONLY');
  assert.ok(!fs.existsSync(app));
});

test('real /resume uses recovered progress without executing a completed write again', async t => {
  const handlers = [];
  t.after(() => {
    for (const handler of handlers) {
      handler.stopSchedules();
      handler._testHooks.comfyStudio.dispose();
      handler.closeCliBots();
    }
  });
  const dataDir = tmp(t), workspaceDir = tmp(t);
  const bot = { id:'worker', name:'执行师A', apiType:'openai', model:'fixture', enabled:true };
  let calls = 0, sawCheckpoint = false;
  const apiBots = { list:()=>[bot], get:()=>bot, callRaw:async (_uid, _id, messages) => {
    calls++;
    sawCheckpoint ||= JSON.stringify(messages).includes('already-verified.js');
    return calls === 1 ? call('read_file',{path:'already-verified.js'},0) : {text:'已核对文件，复查结束。'};
  }};
  const route = () => {
    const handler = createCollabRoutes({dataDir, apiBots, isLocal:true, body:async req=>req.data,
      json:(res,status,payload)=>{res.status=status;res.payload=payload;}});
    handlers.push(handler);
    return async (method,url,data) => {
      const res = {writeHead(status){this.status=status;},end(body){this.payload=JSON.parse(body);}};
      await handler({method,data,headers:{},socket:{remoteAddress:'127.0.0.1'}},res,new URL(url,'http://127.0.0.1'),{id:'one'});
      assert.ok(res.status<400,'local status '+res.status);
      return res.payload;
    };
  };
  const one = route();
  const { room } = await one('POST','/api/collab/rooms',{name:'续跑验收',workspaceDir,autoSyncSharedRepo:false,
    enableReview:false,useWorktree:false,permissionMode:'workspace',members:[{kind:'apibot',botId:'worker',role:'worker',name:'执行师A'}]});
  const base = '/api/collab/rooms/'+room.id;
  await delay(400);
  const file=path.join(dataDir,'collab','rooms.json');
  const saved = JSON.parse(fs.readFileSync(file,'utf8'));
  const stored = saved.find(r=>r.id===room.id);
  fs.writeFileSync(path.join(workspaceDir,'already-verified.js'),'unchanged');
  startRecovery(stored, {runId:'restart-fixture',localExecution:true}, '@执行师A 请只审查上次写入的文件，汇报结果');
  Object.assign(stored.runRecovery, { toolsCompleted:91, recentFiles:['already-verified.js'] });
  fs.writeFileSync(file,JSON.stringify(saved));
  const two = route();
  assert.ok((await two('GET',base)).room.pausedRun);
  const resumed = await two('POST',base+'/resume',{});
  assert.equal(resumed.runId,'restart-fixture');
  let latest;
  for(let i=0;i<240;i++){
    await delay(80);latest=(await two('GET',base)).room;
    if(!latest.running)break;
  }
  assert.ok(sawCheckpoint);
  assert.equal(latest.running,false);
  assert.equal(latest.pausedRun,null);
  assert.equal(latest.lastRunDiagnostics?.finalVerdict?.passed,true);
  assert.equal(fs.readFileSync(path.join(workspaceDir,'already-verified.js'),'utf8'),'unchanged');
  await delay(350);
});



test('300 uninterrupted calls retain the last real test verdict with bounded history and exact counters', async t => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'target.js'),Array.from({length:320},(_,i)=>'export const symbol'+i+' = '+i+';').join('\n'));
  fs.writeFileSync(path.join(dir, 'verdict.cjs'),'console.log("# pass 127")');
  let calls = 0, max = 0;
  const result = await runOpenAiToolLoop({
    workspaceDir:dir, systemPrompt:'fixture', userPrompt:'inspect target.js',
    signal:new AbortController().signal, contextWindow:32768, maxSameFileReads:0,
    invokeModel:async messages=>{
      max = Math.max(max, messages.length);
      if (calls === 300) {
        const transcript = JSON.stringify(messages);
        assert.ok(transcript.includes('# pass 127') && transcript.includes('target.js'));
        assert.ok(transcript.includes('symbol299'));
        return {text:'所有检查已完成。'};
      }
      const i = calls++;
      return i === 0 ? call('run_command',{command:'node verdict.cjs'},i)
        : call('read_file',{path:'target.js', startLine:i+1, endLine:i+1},i);
    },
  });
  assert.equal(result.toolSteps,300);
  assert.equal(result.usage.toolSteps,300);
  assert.ok(result.toolLogs.length<=256 && max<=40);
});

test('older saves cannot clear a renewed operation guard, missing persistence blocks writes', async t => {
  const dir = tmp(t);
  const room = {id:'guard', runRecovery:{originalRunId:'same'}};
  const guards = createRecoveryGuards(dir);
  guards.arm(room);
  const saved = guards.capture();
  guards.arm(room);
  saved();
  assert.equal(fs.readdirSync(dir).length,1);
  const latest = guards.capture();
  latest();
  assert.equal(fs.readdirSync(dir).length,0);
  let n=0;
  const res=await runOpenAiToolLoop({
    workspaceDir:dir,systemPrompt:'fixture',userPrompt:'write target.js only once',
    signal:new AbortController().signal,
    onToolEvent:e=>({blockDispatch:e.status==='running'}),
    invokeModel:async messages=>{
      if (!n++) return call('write_file',{path:'target.js',content:'should not exist'},0);
      assert.match(JSON.stringify(messages),/操作未执行/);
      return {text:'断点保护阻止了写入。'};
    },
  });
  assert.equal(res.toolSteps,1);
  assert.ok(!fs.existsSync(path.join(dir,'target.js')));
});

test('room scheduler: close, rebind and overlap cannot dispatch a stale discovery result', async () => {
  const timers = new Set();
  const gate = Promise.withResolvers();
  const due = { nextRunAt: 1, intervalMinutes: 8 };
  const room = { members: [{}], schedules: [due] };
  let launches = 0, saves = 0, requests = 0, busy = false, locked = true;
  const scheduler = createRoomScheduler({
    timers: {
      setInterval(fn, ms) { assert.equal(ms, 30000); timers.add(fn); return fn; },
      clearInterval(fn) { timers.delete(fn); },
    },
    getRooms: () => [room], isBusy: () => busy, now: () => 10,
    discover: async () => { if (++requests === 1) await gate.promise; },
    launch: () => { if (locked) return false; launches++; return true; },
    save: () => { saves++; },
  });
  scheduler.start();
  scheduler.start();
  assert.equal(timers.size, 1);
  const [first] = timers;
  const pending = first();
  await first();
  assert.equal(requests, 1);
  scheduler.stop();
  scheduler.stop();
  assert.equal(timers.size, 0);
  scheduler.start();
  const [second] = timers;
  locked = false;
  gate.resolve();
  await pending;
  assert.equal(launches, 0);
  assert.equal(due.nextRunAt, 1);
  const inFlight = second();
  busy = true;
  await inFlight;
  busy = false;
  locked = true;
  await second();
  assert.equal(saves, 0);
  assert.equal(due.nextRunAt, 1);
  locked = false;
  await second();
  await second();
  assert.equal(launches, 1);
  assert.equal(saves, 1);
  assert.equal(due.nextRunAt, 480010);
  scheduler.stop();
  assert.equal(timers.size, 0);
});

test('stopping cancels pending warmup and resume, rebind runs each once', async () => {
  const pending=new Map(), calls=[];
  const scheduler=createRoomScheduler({
    timers:{
      setInterval:()=>({}), clearInterval:()=>{},
      setTimeout(fn,ms){pending.set(fn,ms);return fn;},
      clearTimeout(fn){pending.delete(fn);},
    },
    startup:[400,5000].map(delay=>({delay,run:()=>calls.push(delay)})),
  });
  scheduler.start();
  const [oldWarm,oldResume]=pending.keys();
  scheduler.stop();
  assert.equal(pending.size,0);
  scheduler.start();
  await oldWarm();
  await oldResume();
  assert.deepEqual(calls,[]);
  const [warm]=pending.keys();
  pending.delete(warm);
  await warm();
  scheduler.stop();
  scheduler.start();
  assert.deepEqual([...pending.values()],[5000]);
  await [...pending.keys()][0]();
  pending.clear();
  scheduler.stop();
  scheduler.start();
  assert.deepEqual(calls,[400,5000]);
  assert.equal(pending.size,0);
  scheduler.stop();
});
