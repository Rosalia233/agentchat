import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createComfyStudioManager } from './studio-manager.js';
import { compileWorkflowGraph } from './workflow-engine.js';
import { createComfyClient, validateComfyUrl } from './comfy-client.js';
import { createComputeHub, computeVramBreakdown, scanGgufModels } from './compute-hub.js';
import { probePlatform } from '../platform-service-probe.js';
import { AccountStore } from '../platform-auth.js';
import { createCollabRoutes, isDirectInquiry, directFailureReason, parseReviewVerdict, evaluateCollabTests } from '../platform-collab.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), '本地 AC 核心-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function raw(text = 'native') {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sample.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'blur', clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    5: { class_type: 'KSampler', inputs: {
      seed: 15, steps: 6, cfg: 3, sampler_name: 'euler', scheduler: 'normal',
      model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
    } },
    6: { class_type: 'VAEDecode', inputs: { vae: ['1', 2], samples: ['5', 0] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'demo' } },
  };
}

test('raw 参数只覆盖连接的文本、采样器和尺寸，不修改输入对象', () => {
  const g = raw();
  g[8] = { class_type: 'ConditioningSetArea', inputs: { conditioning: ['2', 0] } };
  g[5].inputs.positive = ['8', 0];
  g[9] = structuredClone(g[4]);
  g[10] = { class_type: 'KSamplerAdvanced', inputs: { noise_seed: 1, steps: 6 } };
  const before = structuredClone(g);
  const params = { positive: 'day', negative: 'fog', width: 896, height: 640, steps: 14, cfg: 0, seed: 42, sampler: 'heun', scheduler: 'simple' };
  const { graph } = compileWorkflowGraph({ mode: 'raw', rawGraph: g, params });
  assert.deepEqual(g, before);
  assert.deepEqual(graph[4].inputs, { width: 896, height: 640, batch_size: 1 });
  assert.deepEqual(graph[9], g[9]);
  assert.equal(graph[2].inputs.text, 'day');
  assert.equal(graph[3].inputs.text, 'fog');
  assert.equal(graph[10].inputs.noise_seed, 43);
  assert.deepEqual(graph[5].inputs, { ...g[5].inputs, steps: 14, seed: 42, cfg: 0, sampler_name: 'heun', scheduler: 'simple' });
});

test('raw 自定义采样链、空值及循环引用', () => {
  const g = raw();
  g[5] = { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['8', 0], noise: ['10', 0], latent_image: ['4', 0] } };
  g[8] = { class_type: 'BasicGuider', inputs: { conditioning: ['2', 0] } };
  g[9] = { class_type: 'BasicGuider', inputs: { conditioning: ['9', 0] } };
  g[10] = { class_type: 'RandomNoise', inputs: { noise_seed: 33 } };
  g[11] = { class_type: 'CFGGuider', inputs: { cfg: 5, negative: ['3', 0] } };
  const { graph } = compileWorkflowGraph({ mode: 'raw', rawGraph: g, params: { positive: 'sky', seed: null, cfg: null, negative: null } });
  assert.equal(graph[2].inputs.text, 'sky');
  assert.equal(graph[3].inputs.text, 'blur');
  assert.equal(graph[10].inputs.noise_seed, 33);
  assert.equal(graph[11].inputs.cfg, 5);
});

test('创作台深目录扫描不占用主线程，并发刷新合并、切换目录时丢弃旧快照',async t=>{
  const root=temp(t);
  const makeDir=(name,model)=>{
    const dir=path.join(root,name), folder=path.join(dir,'models','checkpoints');
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,model+'.safetensors'),'fixture');
    fs.writeFileSync(path.join(folder,model+'.agentchat.part'),'part');
    return dir;
  };
  const first=makeDir('创作 1','a'),second=makeDir('创作 2','b');
  let count=0,gate=null;
  const manager=createComfyStudioManager({dataDir:path.join(root,'data'),detectComfyDirFn:()=>'',
    comfyClientFactory:()=>({
      async health(){count++;await gate;return {online:false};},
      async getObjectInfo(){throw Error('offline');},
    }),hardwareProfiler:async()=>({vramTier:'cpu_or_unknown',warnings:[]})});
  t.after(()=>manager.dispose());
  async function api(comfyDir){
    let result;
    const url=new URL('http://127.0.0.1/api/collab/comfy/'+(comfyDir?'config':'bootstrap?refresh=1'));
    await manager.handleRoute({method:comfyDir?'PUT':'GET',headers:{}},{},url,'one',{
      isLocal:true,body:async()=>({comfyDir}),json:(_,code,body)=>{result={code,body}},
    });
    assert.equal(result.code,200);
    const checkpoints=result.body.inventory?.checkpoints;
    if(checkpoints){
      assert.equal(result.body.downloads.partCaches.length,1);
      assert.equal(result.body.downloads.partCaches[0].name,checkpoints[0].replace('.safetensors','.agentchat.part'));
    }
    return checkpoints;
  }
  await api(first);
  let onMain=0;
  const orig=fs.readdirSync;
  t.mock.method(fs,'readdirSync',function(dir,...rest){
    if(String(dir).includes('checkpoints'))onMain++;
    return orig.call(this,dir,...rest);
  });
  const before=count;
  assert.deepEqual(await Promise.all([api(),api(),api()]),[['a.safetensors'],['a.safetensors'],['a.safetensors']]);
  assert.equal(count-before,1);
  assert.equal(onMain,0);
  let release;
  gate=new Promise(r=>{release=r});
  const stale=api();
  await tick();
  await api(second);
  release();
  assert.deepEqual(await stale,['b.safetensors']);
});

function studio(t) {
  const dir = temp(t);
  const writes = [];
  let history = async () => Response.json({ newest: { prompt: [4, 'client', raw('new')] }, old: { prompt: [1, 'client', raw('old')] } });
  const client = createComfyClient({ fetchImpl: async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    const p = new URL(url).pathname;
    if (p === '/system_stats') return Response.json({ system: {}, devices: [] });
    if (p === '/object_info') return Response.json({});
    if (p === '/history') return history();
    if (p.startsWith('/api/userdata/')) {
      writes.push({ name: decodeURIComponent(p.split('/').at(-1)), payload: JSON.parse(opts.body) });
      return Response.json({});
    }
    throw new Error('Unexpected fixture call');
  } });
  const manager = createComfyStudioManager({
    dataDir: dir, detectComfyDirFn: () => '', comfyClientFactory: () => client,
    hardwareProfiler: async () => ({ vramTier: 'cpu_or_unknown', warnings: [] }),
  });
  t.after(() => manager.dispose());
  async function call(part, body = {}, { local = true, method = 'POST', owner = 'one' } = {}) {
    let reply;
    await manager.handleRoute({ method, headers: {} }, {}, new URL('http://127.0.0.1/api/collab/comfy/workflows/' + part), owner, {
      isLocal: local, body: async () => body, json: (_, status, data) => { reply = { status, data }; },
    });
    return reply;
  }
  return { call, manager, writes, setHistory(fn) { history = fn; } };
}

test('原生 push/pull 副本、覆盖前快照、精确回滚和所属账号', async t => {
  const { manager, call, writes } = studio(t);
  const { workflow: w } = await manager.importRawWorkflowJson('one', { rawGraph: raw(), name: '本地 / 示例', autoAdapt: false });
  await manager.updateWorkflow('one', w.id, { params: { positive: 'previous', steps: 12 } });
  assert.equal((await call(w.id + '/push-native', {}, { local: false })).status, 403);
  assert.equal((await call(w.id + '/push-native', {}, { owner: 'two' })).status, 404);
  assert.equal(writes.length, 0);
  const pushed = await call(w.id + '/push-native');
  assert.equal(pushed.status, 200, pushed.data.error);
  assert.match(writes[0].name, /^workflows\/AgentChat_[^\\/]+\.json$/);
  assert.equal(writes[0].payload.nodes.length, 7);
  assert.ok(writes[0].payload.nodes.some(n => n.widgets_values.includes('previous')));
  const copy = await call(w.id + '/pull-native');
  assert.equal(copy.status, 201, copy.data.error);
  assert.notEqual(copy.data.workflow.id, w.id);
  assert.equal(w.params.positive, 'previous');
  const pulled = await call(w.id + '/pull-native', { asCopy: false });
  assert.equal(pulled.status, 200, pulled.data.error);
  assert.equal(pulled.data.promptId, 'newest');
  assert.equal(w.graph[2].inputs.text, 'new');
  assert.equal(w.graph[5].inputs.steps, 6);
  const listed = await call(w.id + '/snapshots', {}, { method: 'GET' });
  assert.equal(listed.data.snapshots.length, 1);
  const snapshotId = listed.data.snapshots[0].id;
  await manager.updateWorkflow('one', w.id, { params: { cfg: 7 } });
  const restored = await call(w.id + '/snapshots/restore', { snapshotId });
  assert.equal(restored.status, 200, restored.data.error);
  assert.deepEqual(w.params, { positive: 'previous', steps: 12 });
  assert.deepEqual(w.rawGraph, raw());
  assert.equal(w.graph[2].inputs.text, 'previous');
  assert.equal(w.allowUntrustedNodes, false);
  await call(w.id + '/snapshots/delete', { snapshotId });
  assert.equal((await call(w.id + '/snapshots/restore', { snapshotId })).status, 404);
});

test('原生 pull 不覆盖并发编辑，校验失败不留下半份工作流', async t => {
  const { call, manager, setHistory } = studio(t);
  const { workflow: w } = await manager.importRawWorkflowJson('one', { rawGraph: raw(), autoAdapt: false });
  const before = structuredClone(w);
  await assert.rejects(manager.updateWorkflow('one', w.id, { name: 'invalid', rawGraph: { nodes: [] } }));
  assert.deepEqual(w, before);
  setHistory(async () => {
    await manager.updateWorkflow('one', w.id, { name: '新名称' });
    return Response.json({ x: { prompt: [7, '', raw('external')] } });
  });
  const r = await call(w.id + '/pull-native', { asCopy: false });
  assert.equal(r.status, 409);
  assert.equal(w.name, '新名称');
  assert.deepEqual(w.rawGraph, raw());
});

test('多用户推送禁止跨账号写入，鉴权拒绝不能自动换用户', async () => {
  for (const [status, users, saves] of [[500, { a: '甲' }, 2], [500, { a: '甲', b: '乙' }, 1], [403, { a: '甲' }, 1], [401, {}, 1]]) {
    const writes = [];
    const client = createComfyClient({ fetchImpl: async (url, opts) => {
      if (url.endsWith('/users')) return Response.json({ users });
      writes.push(opts.headers['Comfy-User']);
      return new Response('', { status: writes.length === 1 ? status : 200 });
    } });
    const result = client.saveUserWorkflow('sample.json', {});
    if (saves === 2) assert.equal((await result).multiUserCount, 1);
    else await assert.rejects(result);
    assert.equal(writes.length, saves);
  }
});

test('连接取消关闭 WebSocket 和 HTTP 请求，不响应迟到的回调', async () => {
  let ws, pending, queued = 0;
  class Socket extends EventEmitter {
    constructor() { super(); ws = this; this.readyState = 0; }
    close() { this.readyState = 3; queueMicrotask(() => this.emit('error', Error('closed'))); }
  }
  const client = createComfyClient({ WebSocketImpl: Socket, fetchImpl: async (_, opts) => {
    pending = opts.signal;
    await new Promise(resolve => pending.addEventListener('abort', resolve, { once: true }));
    return Response.json({ prompt_id: 'late' });
  } });
  for (const open of [false, true]) {
    const c = new AbortController();
    const result = client.executePromptWithWatch(raw(), 'client', { signal: c.signal, onQueued: () => queued++ });
    if (open) ws.emit('open');
    c.abort();
    await assert.rejects(result, /取消/);
    await tick();
    assert.equal(ws.readyState, 3);
    assert.equal(ws.listenerCount('message'), 0);
    if (open) assert.equal(pending.aborted, true);
    assert.equal(queued, 0);
  }
});

test('队列缺失、读取超时、存在待执行任务均禁止自动释放显存', async () => {
  for (const queue of [undefined, {}, { queue_running: [], queue_pending: [1] }]) {
    let writes = 0;
    const c = createComfyClient({ fetchImpl: async (_, opts) => {
      if (opts.method === 'POST') writes++;
      if (!queue) throw Error('offline');
      return Response.json(queue);
    } });
    assert.equal((await c.freeMemory()).skipped, true);
    assert.equal(writes, 0);
  }
});

function gpuFixture(t, custom = {}) {
  const dir = temp(t);
  const writes = [], requests = [], children = [];
  const modelsDir = path.join(dir, '模型 库');
  fs.mkdirSync(modelsDir);
  const selectedModel = '本地 模型.gguf';
  fs.writeFileSync(path.join(modelsDir, selectedModel), 'test');
  const config = { binPath: process.execPath, modelsDir, selectedModel, port: 19426 };
  const mock = { queue: { queue_pending: [], queue_running: [] }, loaded: true };
  const hub = createComputeHub({
    dataDir: dir,
    systemMonitor: { getSnapshot: async () => ({ gpus: [
      { index: 0, memTotalMB: 24000, memUsedMB: 1000 },
      { index: 1, memTotalMB: 8192, memUsedMB: 8000 },
    ] }) },
    spawnImpl(binary, args, opts) {
      assert.equal(opts.windowsHide, true);
      assert.equal(binary, process.execPath);
      assert.equal(fs.realpathSync.native(args[1]), fs.realpathSync.native(path.join(modelsDir, selectedModel)));
      const child = Object.assign(new EventEmitter(), { pid: 100 + children.length, exitCode: null });
      child.kill = () => {
        child.killed = true;
        queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0); });
        return true;
      };
      children.push(child);
      return child;
    },
    execFileFn: async (_, args) => {
      if (args.includes('-pl')) writes.push(args);
      return { stdout: args[0].startsWith('--query-gpu') ? '0, 150, N/A, N/A, 150\n1, 120, 75, 190, 140' : '' };
    },
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      const p = new URL(url).pathname;
      requests.push(p);
      if (p === '/system_stats') return Response.json({ devices: [{ type: 'cuda', index: 1, torch_vram_total: 800 * 1048576 }] });
      if (p === '/queue') return Response.json(mock.queue);
      if (p === '/api/ps') return Response.json({ models: mock.loaded ? [{ name: 'local' }] : [] });
      if (p === '/api/generate') mock.loaded = JSON.parse(opts.body).keep_alive !== 0;
      return Response.json({ models: [] });
    },
    ...custom,
  });
  t.after(() => hub.dispose());
  return { hub, config, mock, dir, writes, requests, children };
}

test('多卡显存分摊守恒，空卡或空数组降级', () => {
  assert.deepEqual(computeVramBreakdown(null), []);
  const list = computeVramBreakdown([null, { index: 0, memTotalMB: 100, memUsedMB: 80 }, { index: 1, memTotalMB: 100, memUsedMB: 70 }],
    { comfyVramMB: 95, ollamaVramMB: 20, llamaVramMB: 10 });
  assert.deepEqual(list.map(g => g.freeMB), [20, 30]);
  assert.deepEqual(list[1].segments.map(x => x.mb), [15, 20, 10, 25]);
  for (const g of list) assert.equal(g.segments.reduce((n, s) => n + s.mb, 0), g.usedMB);
});

test('无独显且没有本地引擎，禁用误卸载和功耗写入', async t => {
  const { hub, writes } = gpuFixture(t, {
    systemMonitor: { getSnapshot: async () => ({ gpus: [] }) },
    fetchImpl: async () => { throw Error('offline'); },
    execFileFn: async () => { throw Error('not installed'); },
  });
  assert.equal((await hub.prepareVramForComfy()).yielded, false);
  assert.equal((await hub.onComfyIdle()).acted, false);
  await assert.rejects(hub.setGpuPowerLimit({ gpuIndex: 0, watts: 100, confirmed: true }), /无法确认/);
  assert.equal(writes.length, 0);
});

test('功耗墙必须明确确认、指定现存卡且在硬件范围内，只调用注入的模拟命令', async t => {
  const { hub, writes } = gpuFixture(t);
  const good = { gpuIndex: 1, watts: 130, confirmed: true };
  for (const bad of [{ confirmed: false }, { confirmed: 'true' }, { gpuIndex: undefined }, { gpuIndex: 0 }, { gpuIndex: -1 },
    { gpuIndex: 2 }, { gpuIndex: 1.2 }, { watts: 60 }, { watts: 200 }, { watts: '130' }, { watts: NaN }]) {
    await assert.rejects(hub.setGpuPowerLimit({ ...good, ...bad }));
  }
  await hub.updateConfig({ gpuIndex: 1, watts: 130 });
  await hub.setGpuPowerLimit({ ...good, watts: 120 });
  assert.equal(writes.length, 0);
  await hub.setGpuPowerLimit(good);
  assert.deepEqual(writes, [['-i', '1', '-pl', '130']]);
});

test('出图使用 1 号卡，串行让位并丢弃过期空闲通知，恢复之前的托管模型', async t => {
  const { hub, config, children, requests } = gpuFixture(t);
  await hub.startLlamaServer(config);
  const [a, b] = await Promise.all([hub.prepareVramForComfy(), hub.prepareVramForComfy()]);
  assert.equal(a.freeMB, 192);
  assert.deepEqual(a.unloadedOllama, ['local']);
  assert.equal(a.stoppedLlama, true);
  assert.equal(b.yielded, false);
  assert.equal(requests.filter(p => p === '/api/generate').length, 1);
  assert.equal(children[0].exitCode, 0);
  await assert.rejects(hub.loadOllamaModel('local'), /正在使用/);
  await assert.rejects(hub.startLlamaServer(config), /正在使用/);
  const [idle] = await Promise.all([hub.onComfyIdle(), hub.prepareVramForComfy()]);
  assert.equal(idle.reason, 'new_render');
  assert.equal(children.length, 1);
  assert.equal((await hub.onComfyIdle()).restoredLlama, true);
  await hub.onComfyIdle();
  assert.equal(children.length, 2);
  await hub.dispose();
  assert.equal(children[1].exitCode, 0);
});

test('队列忙或状态不明时不释放 ComfyUI，手工停止后不再自动重启', async t => {
  const { hub, mock, requests, config, children } = gpuFixture(t);
  await hub.startLlamaServer(config);
  await hub.prepareVramForComfy();
  for (const q of [{ queue_pending: [1], queue_running: [] }, {}]) {
    mock.queue = q;
    assert.equal((await hub.onComfyIdle()).acted, false);
    assert.equal((await hub.releaseVram({ target: 'comfy' })).comfy.ok, false);
  }
  await hub.stopLlamaServer();
  mock.queue = { queue_running: [], queue_pending: [] };
  assert.equal((await hub.onComfyIdle()).restoredLlama, false);
  assert.equal(children.length, 1);
  assert.ok(!requests.includes('/free'));
  await assert.rejects(hub.releaseVram({ target: 'invalid' }));
});

test('显存策略关闭与聊天优先均不自动让位，释放监听器可重复执行', async t => {
  const before = process.listenerCount('exit');
  const { hub, requests } = gpuFixture(t);
  await hub.updateConfig({ vramPolicy: { autoYieldOnComfyRun: false } });
  assert.equal((await hub.prepareVramForComfy()).reason, 'policy_disabled');
  await hub.setProfile('chat');
  assert.equal((await hub.prepareVramForComfy()).reason, 'chat_priority');
  assert.equal(requests.length, 0);
  await hub.dispose();
  await hub.dispose();
  assert.equal(process.listenerCount('exit'), before);
});

test('本地引擎限回环，中文空格路径可扫描，越界路径不启动', async t => {
  const { hub, config, dir, children } = gpuFixture(t);
  for (const value of ['https://invalid.example', 'file:///invalid', 'http://192.0.2.1']) {
    assert.throws(() => validateComfyUrl(value));
    await assert.rejects(hub.updateConfig({ ollamaUrl: value }));
    await assert.rejects(hub.updateConfig({ extraEngines: { ttsUrl: value } }));
  }
  assert.equal(validateComfyUrl('http://[::1]:8188/'), 'http://[::1]:8188');
  assert.equal((await scanGgufModels(config.modelsDir))[0].name, config.selectedModel);
  fs.writeFileSync(path.join(dir, 'outside.gguf'), 'fixture');
  await assert.rejects(hub.startLlamaServer({ ...config, selectedModel: '../outside.gguf' }));
  assert.equal(children.length, 0);
});

test('平台服务识别会拒绝其他 HTTP 服务、重定向和无响应端口', async t => {
  let mode = 'other';
  const srv = http.createServer((req, res) => {
    if (mode === 'timeout') return;
    if (mode === 'redirect') { res.writeHead(302, { location: '/never' }); return res.end(); }
    res.end(JSON.stringify(mode === 'other' ? { ok: true } : { ok: true, version: 'test', service: 'agentchat' }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const { port } = srv.address();
  for (mode of ['other', 'redirect', 'timeout', 'real']) {
    assert.equal(await probePlatform(port, mode === 'timeout' ? 60 : 1000), mode === 'real');
  }
});

test('账号库兼容 Windows BOM，损坏内容禁止重建空库', t => {
  const file = path.join(temp(t), '账号.json');
  fs.writeFileSync(file, '\ufeff' + JSON.stringify({ accounts: [{ id: 'fixture', publicId: '12345', sessions: {} }] }));
  assert.equal(new AccountStore(file).user(''), null);
  fs.writeFileSync(file, '{');
  assert.throws(() => new AccountStore(file), /保护原数据/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('执行师返工、复审和主机验收相互独立，未执行测试不能交卷', () => {
  const worker = { assigneeName: 'A', status: 'done', changedFiles: ['demo.js'], output: '完成', testResults: {} };
  const check = 'node --test demo.test.mjs';
  assert.match(directFailureReason([worker], parseReviewVerdict('VERDICT: REWORK').passed, false), /审查未通过/);
  assert.equal(directFailureReason([worker], parseReviewVerdict('VERDICT: PASS').passed, false), '');
  assert.equal(evaluateCollabTests([worker], [check]).status, 'not-run');
  worker.testResults[check] = { command: check, exitCode: 0, blocked: false };
  assert.equal(evaluateCollabTests([worker], [check]).status, 'passed');
  assert.match(directFailureReason([{ ...worker, status: 'error' }], true, false), /未完成/);
});

test('隔离房间端到端执行 A → 审查退回 → A 修改 → 复审通过，存档对应本轮', async t => {
  let route;
  t.after(() => {
    if (!route) return;
    route.stopSchedules();
    route._testHooks.comfyStudio.dispose();
    route.closeCliBots();
  });
  const dataDir = temp(t);
  const workspaceDir = temp(t);
  const bots = ['worker', 'reviewer'].map(id => ({ id, name: id, apiType: 'openai', model: 'fixture', enabled: true }));
  const file = path.join(workspaceDir, 'demo.js');
  const command = (process.platform === 'win32' ? '& ' : '') + '"' + process.execPath + '" --test review.test.mjs';
  fs.writeFileSync(path.join(workspaceDir, 'review.test.mjs'), "import {value} from './demo.js';import assert from 'node:assert/strict';assert.equal(value,2);");
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
  let reviews = 0, edits = 0, verified = false;
  const apiBots = {
    list: () => bots,
    get: (_, id) => bots.find(b => b.id === id) || bots[0],
    callRaw: async (_, bot) => {
      if (bot === 'reviewer') {
        if (edits === 2 && !verified) {
          verified = true;
          return { text: '', toolCalls: [{ id: 'review-check', type: 'function', function: {
            name: 'run_command', arguments: JSON.stringify({ command }),
          } }] };
        }
        reviews++;
        const passed = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('= 2');
        return { text: passed ? 'VERDICT: PASS\n已经核实 demo.js 的值是 2。' : 'VERDICT: REWORK\ndemo.js 中的值必须为 2，请修复再交付。' };
      }
      if (edits <= reviews && edits < 2) {
        edits++;
        return { text: '', toolCalls: [{ id: 'edit-' + edits, type: 'function', function: {
          name: 'write_file', arguments: JSON.stringify({ path: 'demo.js', content: 'export const value = ' + edits + ';\n' }),
        } }] };
      }
      return { text: '已完成 demo.js 修改，提交审查。' };
    },
  };
  route = createCollabRoutes({ dataDir, apiBots, isLocal: true, body: async req => req.data,
    json: (res, status, payload) => { res.status = status; res.payload = payload; } });
  async function request(method, url, data) {
    const res = { writeHead(status) { this.status = status; }, end(body) { this.payload = JSON.parse(body); } };
    const req = { method, data, headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    await route(req, res, new URL(url, 'http://127.0.0.1'), { id: 'one', displayName: '本地演练' });
    assert.ok(res.status < 400, 'fixture route ' + res.status);
    return res.payload;
  }
  const { room } = await request('POST', '/api/collab/rooms', {
    name: '本地闭环', workspaceDir, enableReview: true, useWorktree: false, autoSyncSharedRepo: false, permissionMode: 'workspace',
    members: [{ kind: 'apibot', botId: 'worker', role: 'worker', name: '执行师A' },
      { kind: 'apibot', botId: 'reviewer', role: 'reviewer', name: '审查官' }],
  });
  const base = '/api/collab/rooms/' + room.id;
  await request('POST', base + '/run', { prompt: '@执行师A 请写入 demo.js，完成后交给 @审查官 审查。使用 ' + String.fromCharCode(96) + command + String.fromCharCode(96) });
  let result;
  for (let i = 0; i < 200; i++) {
    await new Promise(r => setTimeout(r, 75));
    result = (await request('GET', base)).room;
    if (!route.getRunningCount() && !result.running) break;
  }
  assert.equal(route.getRunningCount(), 0);
  assert.deepEqual([edits, reviews], [2, 2]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'export const value = 2;\n');
  assert.equal(Boolean(result.pausedRun), false);
  assert.equal(result.lastRunDiagnostics?.route, 'direct');
  assert.deepEqual(result.lastRunDiagnostics.reviewAttempts.map(x => x.passed), [false, true]);
  assert.equal(result.lastRunDiagnostics.finalVerdict.passed, true);
  assert.ok(result.lastRunDiagnostics.testEntries.some(entry =>
    entry.command.includes('review.test.mjs') && entry.exitCode === 0 && !entry.stale));
  assert.equal(result.tasks[0].status, 'done');
  route.stopSchedules();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'collab', 'rooms.json'), 'utf8'));
  assert.equal(saved.find(r => r.id === result.id)?.lastRunDiagnostics?.finalVerdict?.passed, true);
});
test('定向只读边界不受审查转交语句影响', () => {
  assert.equal(isDirectInquiry('请写入 demo.js，完成后交给审查官审查'), false);
  assert.equal(isDirectInquiry('请只审查代码，禁止写入 demo.js'), true);
  assert.equal(isDirectInquiry('仅审查修复方案，先别修改文件'), true);
  assert.equal(isDirectInquiry('写入权限是否正确？帮忙审查'), true);
});

async function waitForDownload(hub) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const job = (await hub.getOverview()).ggufDownloadJob;
    if (!job.active) return job;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail('下载未结束');
}

test('模型镜像拒绝未知来源、Windows 特殊文件名和越界目录，不覆盖已有文件', async t => {
  let fetches = 0;
  const { hub, config } = gpuFixture(t, { fetchImpl: async () => { fetches++; return Response.json({}); } });
  const opts = { repo: 'local/demo', targetDir: config.modelsDir, filename: 'ok.gguf' };
  await assert.rejects(hub.updateConfig({ hfMirrorUrl: 'https://example.invalid' }), /镜像/);
  await assert.rejects(hub.downloadGgufFile({ ...opts, repo: '../demo' }), /仓库/);
  await assert.rejects(hub.downloadGgufFile({ ...opts, targetDir: '../temp' }), /目录/);
  for (const filename of ['bad:stream.gguf', 'sub/../file.gguf', 'NUL.gguf', '/outside.gguf', 'aux.strata']) {
    await assert.rejects(hub.downloadGgufFile({ ...opts, filename }), /文件名/);
  }
  await assert.rejects(hub.downloadGgufFile({ ...opts, filename: config.selectedModel }), /存在/);
  assert.equal(fs.readFileSync(path.join(config.modelsDir, config.selectedModel), 'utf8'), 'test');
  assert.equal(fetches, 0);
});

test('模型下载只跟随允许的 CDN，截断和意外跳转不产生模型或残留临时文件', async t => {
  const requests = [];
  const { hub, config } = gpuFixture(t, { fetchImpl: async (url, opts) => {
    if (opts.redirect !== 'manual') return Response.json({});
    const u = new URL(url);
    requests.push(u.hostname);
    if (u.pathname.endsWith('bad.gguf')) return Response.redirect('http://127.0.0.1:3323/');
    if (u.pathname.endsWith('short.gguf')) return new Response('tiny', { headers: { 'content-length': '30' } });
    if (u.hostname === 'huggingface.co') return Response.redirect('https://cdn-lfs.hf.co/model');
    return new Response('fixture model');
  } });
  const download = async filename => {
    await hub.downloadGgufFile({ repo: 'local/demo', targetDir: config.modelsDir, filename });
    return waitForDownload(hub);
  };
  assert.match((await download('bad.gguf')).error, /跳转/);
  assert.match((await download('short.gguf')).error, /不完整/);
  assert.equal((await download('sub/good.gguf')).pct, 100);
  await hub.dispose();
  assert.deepEqual(requests, ['huggingface.co', 'huggingface.co', 'huggingface.co', 'cdn-lfs.hf.co']);
  assert.equal(fs.readFileSync(path.join(config.modelsDir, 'good.gguf'), 'utf8'), 'fixture model');
  assert.deepEqual(fs.readdirSync(config.modelsDir).sort(), ['good.gguf', config.selectedModel].sort());
});

test('取消模型下载等待关闭文件，保留并发写入的其他文件', async t => {
  const { hub, config } = gpuFixture(t, { fetchImpl: async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2048));
      signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
    },
  })) });
  await hub.downloadGgufFile({ repo: 'local/demo', targetDir: config.modelsDir, filename: 'download.strata' });
  const deadline = Date.now() + 3000;
  while (!fs.readdirSync(config.modelsDir).some(p => p.endsWith('.part')) && Date.now() < deadline) await tick();
  assert.ok(fs.readdirSync(config.modelsDir).some(p => p.endsWith('.part')));
  const final = path.join(config.modelsDir, 'download.strata');
  fs.writeFileSync(final, 'other');
  await hub.cancelGgufDownload();
  await hub.dispose();
  assert.equal(fs.readFileSync(final, 'utf8'), 'other');
  assert.equal(fs.readdirSync(config.modelsDir).some(p => p.endsWith('.part')), false);
});

test('创作优先下无独显或目标卡缺失时，保留 Ollama 和托管模型', async t => {
  for (const gpus of [[], [{ index: 0, memTotalMB: 8192, memUsedMB: 8191 }]]) {
    const { hub, config, requests, children } = gpuFixture(t, { systemMonitor: { getSnapshot: async () => ({ gpus }) } });
    await hub.setProfile('creative');
    await hub.startLlamaServer(config);
    const result = await hub.prepareVramForComfy();
    assert.deepEqual(result, { yielded: false, reason: 'gpu_unknown' });
    assert.equal(children[0].exitCode, null);
    assert.equal(requests.includes('/api/generate'), false);
  }
});

test('launcher distinguishes real child state, loading 503, ready, exit and intentional stop during delayed telemetry',async t=>{
  let ready=false, release;
  const blocked=new Promise(resolve=>{release=resolve;});
  t.after(()=>release());
  const model='C:/Glimmer Coder 393/模型.gguf';
  const {hub,config,children}=gpuFixture(t,{
    systemMonitor:{getSnapshot:async()=>{await blocked;return {gpus:[]};}},
    fetchImpl:async url=>{
      const p=new URL(url);
      if(p.port!=='19426')return Response.json({});
      if(p.pathname==='/health')return Response.json({status:ready?'ok':'loading'},{status:ready?200:503});
      return Response.json({data:[{id:model}]});
    },
  });
  const sample=async()=> (await hub.getOverview({force:true,rescan:false})).engines.llama;
  await hub.startLlamaServer({...config,ctxSize:262144});
  const first=await sample();
  assert.equal(first.online,false);
  assert.equal(first.managedRunning,true);
  assert.equal(first.status,'starting');
  assert.equal(first.openaiUrl,'http://127.0.0.1:19426/v1');
  release();ready=true;
  for(let i=0;i<8&&!((await sample()).online);i++)await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal((await sample()).activeModel,model);
  ready=false;
  children[0].exitCode=1;
  children[0].emit('exit',1);
  const failed=await sample();
  assert.equal(failed.managedRunning,false);
  assert.equal(failed.online,false);
  assert.match(failed.failure,/已退出/);
  assert.equal(failed.status,'offline');
  await hub.startLlamaServer(config);
  await hub.stopLlamaServer();
  const stopped=await sample();
  assert.equal(stopped.failure,'');
  assert.equal(stopped.managedRunning,false);
});

test('an occupied local model port is reported without spawning a second engine',async t=>{
  const listener=http.createServer();
  await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  t.after(()=>listener.close());
  const dir=temp(t);
  const file='模型.gguf';
  fs.writeFileSync(path.join(dir,file),'fake model');
  const binPath=path.join(dir,'empty.exe');
  fs.writeFileSync(binPath,'');
  const hub=createComputeHub({dataDir:dir,systemMonitor:{getSnapshot:async()=>({gpus:[]})},
    fetchImpl:async()=>Response.json({}),execFileFn:async()=>({stdout:''})});
  t.after(()=>hub.dispose());
  await assert.rejects(hub.startLlamaServer({binPath,modelsDir:dir,selectedModel:file,port:listener.address().port}),/端口.*占用/);
  assert.equal(listener.listening,true);
});
