import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LOCAL_POLISHER_PRESETS,
  buildDirectorStoryboardMessages,
  buildInpaintRepairMessages,
  buildPolisherMessages,
  resolvePolisherTurn,
  createLocalPromptPolisher,
  deleteManagedPolisherModel,
  detectLocalPolisherEnvironment,
  ensureLoraTriggersInPositive,
  parseDirectorStoryboardOutput,
  parseInpaintRepairOutput,
  parsePolisherOutput,
  resolvePolisherDownloadSpec,
  stripForeignCharacterTags,
  validateLlamaServerPath,
  validateLoopbackOllamaUrl,
  validatePolisherModelPath,
} from './prompt-polisher.js';
import {
  doesPromptMatchLora,
  extractSafetensorsTriggers,
  inferLoraCategory,
  listLoras,
  resolveWorkflowLoraContext,
  selectMentionedCharacters,
  selectWorkflowLorasForExecution,
  updateLoraMeta,
} from './lora-manager.js';
import { buildPanelLoras } from './comic-manager.js';
import { createComfyStudioManager } from './studio-manager.js';

function makeTmpDir(prefix = 'agentchat-polisher-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSpawnChild({ onKill } = {}) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = [];
  child.kill = (sig = 'SIGTERM') => {
    child.killCalls.push(sig);
    onKill?.(child, sig);
    setTimeout(() => {
      if (child.exitCode === null) {
        child.signalCode = sig;
        child.exitCode = 0;
        child.emit('exit', 0, sig);
        child.emit('close', 0, sig);
      }
    }, 15);
    return true;
  };
  return child;
}

function createJsonReq(method, urlStr, bodyObj = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlStr;
  req.headers = {};
  req._body = bodyObj;
  return req;
}

function createMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    ended: false,
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      Object.assign(this.headers, hdrs);
    },
    end(chunk = '') {
      this.body += String(chunk || '');
      this.ended = true;
    },
  };
}

const routeHelpers = {
  json: (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  },
  body: async (req) => req._body || {},
};

test('LOCAL_POLISHER_PRESETS have pinned commit hashes, SHA-256 checksums, and resolvePolisherDownloadSpec lookup', () => {
  assert.ok(LOCAL_POLISHER_PRESETS.length >= 10);
  assert.equal(LOCAL_POLISHER_PRESETS[0].id, 'polisher:qwen35-2b-uncensored');
  assert.equal(LOCAL_POLISHER_PRESETS[0].recommended, true);
  for (const expectedId of [
    'polisher:qwen35-2b-uncensored',
    'polisher:qwen35-4b-uncensored',
    'polisher:qwen3-4b-2507-abliterated',
    'polisher:qwen35-0.8b-abliterated',
    'polisher:qwen35-2b',
  ]) {
    assert.ok(LOCAL_POLISHER_PRESETS.some((p) => p.id === expectedId), `Missing preset ${expectedId}`);
  }
  for (const p of LOCAL_POLISHER_PRESETS) {
    assert.ok(p.id.startsWith('polisher:'), `Expected polisher: prefix for ${p.id}`);
    assert.match(p.revision, /^[a-f0-9]{40}$/i, `Expected 40-char commit SHA for ${p.id}`);
    assert.match(p.sha256, /^[a-f0-9]{64}$/i, `Expected 64-char sha256 for ${p.id}`);
    assert.ok(Number.isFinite(p.expectedBytes) && p.expectedBytes > 100_000_000);
    assert.equal(p.targetSubdir, 'polisher');

    const specs = resolvePolisherDownloadSpec(p.id);
    assert.equal(specs.length, 1);
    assert.equal(specs[0].modelKey, p.id);
    assert.equal(specs[0].targetSubdir, 'polisher');
    assert.equal(specs[0].sha256, p.sha256);
  }
  assert.deepEqual(resolvePolisherDownloadSpec('polisher:does-not-exist'), []);
});

test('security validators enforce llama-server binary name, .gguf extension, and loopback Ollama URL', () => {
  const tmp = makeTmpDir();
  try {
    const fakeCmd = path.join(tmp, 'cmd.exe');
    fs.writeFileSync(fakeCmd, 'MZ');
    const badBin = validateLlamaServerPath(fakeCmd);
    assert.equal(badBin.ok, false);

    const missingBin = validateLlamaServerPath(path.join(tmp, 'llama-server.exe'));
    assert.equal(missingBin.ok, false);

    const goodBinPath = path.join(tmp, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    fs.writeFileSync(goodBinPath, 'bin');
    const goodBin = validateLlamaServerPath(goodBinPath);
    assert.equal(goodBin.ok, true);

    const txtModel = path.join(tmp, 'evil.safetensors');
    fs.writeFileSync(txtModel, 'x');
    assert.equal(validatePolisherModelPath(txtModel).ok, false);

    const ggufModel = path.join(tmp, 'Qwen3-0.6B-Q4_K_M.gguf');
    fs.writeFileSync(ggufModel, 'GGUF');
    assert.equal(validatePolisherModelPath(ggufModel).ok, true);

    assert.equal(validateLoopbackOllamaUrl('http://127.0.0.1:11434').ok, true);
    assert.equal(validateLoopbackOllamaUrl('http://localhost:11434/').value, 'http://localhost:11434');
    assert.equal(validateLoopbackOllamaUrl('http://example.com:11434').ok, false);
    assert.equal(validateLoopbackOllamaUrl('https://127.0.0.1:11434').ok, false);
    assert.equal(validateLoopbackOllamaUrl('http://user:pass@127.0.0.1:11434').ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectLocalPolisherEnvironment finds llama-server & small GGUFs while ignoring mmproj and sorting smallest first', () => {
  const tmp = makeTmpDir();
  try {
    const comfyDir = path.join(tmp, 'comfyui');
    const polisherDir = path.join(comfyDir, 'models', 'polisher');
    const binDir = path.join(tmp, '_incoming', 'llama-b11681');
    fs.mkdirSync(polisherDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    fs.writeFileSync(path.join(binDir, binName), 'bin');
    fs.writeFileSync(path.join(polisherDir, 'mmproj-F16.gguf'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(polisherDir, 'judge-adapter.gguf'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(polisherDir, 'Qwen3-1.7B-Q4_K_M.gguf'), Buffer.alloc(8192));
    fs.writeFileSync(path.join(polisherDir, 'Qwen3-0.6B-Q4_K_M.gguf'), Buffer.alloc(2048));

    const env = detectLocalPolisherEnvironment({
      comfyDir,
      includeDefaultRoots: false,
      config: { polisherDevice: 'cpu' },
    });
    assert.equal(env.llamaServerFound, true);
    assert.ok(env.llamaServerPath.endsWith(binName));
    assert.equal(env.models.length, 2);
    assert.equal(env.models[0].filename, 'Qwen3-0.6B-Q4_K_M.gguf');
    assert.equal(env.models[1].filename, 'Qwen3-1.7B-Q4_K_M.gguf');
    assert.equal(env.ready, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildPolisherMessages adapts by workflow family/LoRAs and parsePolisherOutput handles think tags and plain fallback', () => {
  const msgs = buildPolisherMessages({
    userPrompt: '月光下的银发少女',
    workflow: {
      loaderFamily: 'illustrious',
      kind: 'image',
      params: { negative: 'lowres, bad anatomy' },
      loras: [
        { name: 'a.safetensors', enabled: true, triggerWords: 'yuzu_style' },
        { name: 'b.safetensors', enabled: false, triggerWords: 'disabled_tok' },
      ],
    },
  });
  assert.ok(msgs[0].content.includes('Danbooru/Booru comma-separated tags'));
  assert.ok(msgs[0].content.includes('yuzu_style'));
  assert.ok(!msgs[0].content.includes('disabled_tok'));

  const vidMsgs = buildPolisherMessages({
    userPrompt: '海浪拍打沙滩',
    workflow: { loaderFamily: 'wan_video', kind: 'video' },
  });
  assert.ok(vidMsgs[0].content.includes('text-to-video motion prompt'));

  const thinkParsed = parsePolisherOutput(
    '<think>reasoning here</think>\n```json\n{"positive":"silver hair girl under moonlight, yuzu_style","negative":"bad hands"}\n```',
    'fallback_neg',
  );
  assert.equal(thinkParsed.positive, 'silver hair girl under moonlight, yuzu_style');
  assert.equal(thinkParsed.negative, 'bad hands');

  const plainParsed = parsePolisherOutput(
    '<think>hmm\nPositive: soft golden sunlight portrait\nNegative: blurry',
    'fallback_neg',
  );
  assert.equal(plainParsed.positive, 'soft golden sunlight portrait');
  assert.equal(plainParsed.negative, 'blurry');

  const splitParsed = parsePolisherOutput(
    'Positive: anime girl by window\nNegative: watermark, blurry',
    'fallback_neg',
  );
  assert.equal(splitParsed.positive, 'anime girl by window');
  assert.equal(splitParsed.negative, 'watermark, blurry');

  const simplePlain = parsePolisherOutput('masterpiece, 1girl, cherry blossoms', 'default_neg');
  assert.equal(simplePlain.positive, 'masterpiece, 1girl, cherry blossoms');
  assert.equal(simplePlain.negative, 'default_neg');
});

test('createLocalPromptPolisher runs ephemeral llama-server (-ngl 0 / -ngl 99) and kills child BEFORE resolving', async (t) => {
  const tmp = makeTmpDir();
  let mode = 'ok';
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      requestCount += 1;
      if (mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"positive":"vivid sunlit anime girl, detailed eyes","negative":"blurry"}' } }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mockPort = server.address().port;

  t.after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const binPath = path.join(tmp, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const modelPath = path.join(tmp, 'Qwen3-0.6B-Q4_K_M.gguf');
  fs.writeFileSync(binPath, 'bin');
  fs.writeFileSync(modelPath, 'GGUF');

  const spawns = [];
  const polisher = createLocalPromptPolisher({
    allocatePortFn: async () => mockPort,
    gpuSettleMs: 10,
    waitExitGraceMs: 300,
    pollIntervalMs: 10,
    spawnFn: (cmd, args, opts) => {
      const child = makeFakeSpawnChild();
      spawns.push({ cmd, args, opts, child });
      return child;
    },
  });

  // 1) CPU zero-VRAM mode
  const resCpu = await polisher.polishPrompt({
    userPrompt: '阳光下的少女',
    device: 'cpu',
    llamaServerPath: binPath,
    modelPath,
  });
  assert.equal(resCpu.positive, 'vivid sunlit anime girl, detailed eyes');
  assert.equal(resCpu.negative, 'blurry');
  assert.equal(resCpu.device, 'cpu');
  assert.equal(resCpu.closedCleanly, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].opts.shell, false);
  assert.equal(spawns[0].opts.windowsHide, true);
  assert.equal(spawns[0].args[spawns[0].args.indexOf('-ngl') + 1], '0');
  assert.equal(spawns[0].args[spawns[0].args.indexOf('--reasoning-budget') + 1], '0');
  assert.ok(spawns[0].child.killCalls.length >= 1, 'Expected child.kill called BEFORE resolve');
  assert.notEqual(spawns[0].child.exitCode, null, 'Expected child exited BEFORE resolve');

  // 2) GPU instant-kill mode (-ngl 99)
  const resGpu = await polisher.polishPrompt({
    userPrompt: '夜雨霓虹街景',
    device: 'gpu',
    llamaServerPath: binPath,
    modelPath,
  });
  assert.equal(resGpu.device, 'gpu');
  assert.equal(resGpu.closedCleanly, true);
  assert.equal(spawns[1].args[spawns[1].args.indexOf('-ngl') + 1], '99');
  assert.notEqual(spawns[1].child.exitCode, null, 'Expected GPU child exited BEFORE resolve');

  // 3) Failure path STILL kills child BEFORE rejecting
  mode = 'error';
  await assert.rejects(
    () => polisher.polishPrompt({
      userPrompt: '失败也要杀进程',
      device: 'gpu',
      llamaServerPath: binPath,
      modelPath,
    }),
    /boom/,
  );
  assert.ok(spawns[2].child.killCalls.length >= 1);
  assert.notEqual(spawns[2].child.exitCode, null);
  assert.equal(requestCount, 3);
});

test('Ollama loopback mode enforces keep_alive: 0 and explicit unload in finally', async () => {
  const calls = [];
  const polisher = createLocalPromptPolisher({
    fetchFn: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      if (url.endsWith('/api/chat')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ message: { content: '{"positive":"cat on roof","negative":"lowres"}' } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const out = await polisher.polishPrompt({
    userPrompt: '屋顶上的猫',
    device: 'ollama',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen3:0.6b',
  });
  assert.equal(out.positive, 'cat on roof');
  assert.equal(out.device, 'ollama');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.keep_alive, 0);
  assert.equal(calls[1].url, 'http://127.0.0.1:11434/api/generate');
  assert.equal(calls[1].body.keep_alive, 0);
});

test('studio-manager /api/collab/comfy/polisher/* enforces isLocal and updates workflow prompt', async (t) => {
  const tmp = makeTmpDir();
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"positive":"anime girl smiling by sunny window","negative":"bad hands"}' } }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mockPort = server.address().port;

  const dataDir = path.join(tmp, 'data');
  const comfyDir = path.join(tmp, 'comfy');
  const polDir = path.join(comfyDir, 'models', 'polisher');
  fs.mkdirSync(polDir, { recursive: true });
  const binPath = path.join(comfyDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const modelPath = path.join(polDir, 'Qwen3-0.6B-Q4_K_M.gguf');
  fs.writeFileSync(binPath, 'bin');
  fs.writeFileSync(modelPath, 'GGUF');

  const manager = createComfyStudioManager({
    dataDir,
    detectComfyDirFn: () => comfyDir,
    comfyClientFactory: () => ({
      health: async () => ({ online: false, baseUrl: 'http://127.0.0.1:8188', latencyMs: 1 }),
      getObjectInfo: async () => ({}),
    }),
    hardwareProfiler: async () => ({
      gpuName: 'RTX 2080 Ti',
      vramTotalGB: 11,
      vramFreeGB: 10.5,
      ramTotalGB: 32,
      vramTier: 'mid_vram',
      vramTierLabel: '10~12GB 显存',
      warnings: [],
    }),
    polisherOptions: {
      allocatePortFn: async () => mockPort,
      pollIntervalMs: 10,
      waitExitGraceMs: 250,
      gpuSettleMs: 5,
      spawnFn: () => makeFakeSpawnChild(),
    },
  });

  t.after(async () => {
    manager.dispose();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Remote caller blocked on all /polisher/* routes
  for (const [m, p] of [
    ['GET', '/api/collab/comfy/polisher/status'],
    ['POST', '/api/collab/comfy/polisher/polish'],
    ['POST', '/api/collab/comfy/polisher/download'],
  ]) {
    const res = createMockRes();
    await manager.handleRoute(createJsonReq(m, p, {}), res, new URL(`http://127.0.0.1${p}`), 'u1', {
      ...routeHelpers,
      isLocal: false,
    });
    assert.equal(res.statusCode, 403, `Expected 403 on ${m} ${p} for !isLocal`);
  }

  // Config update persists polisher settings & redacts paths for !isLocal
  const cfgPutRes = createMockRes();
  await manager.handleRoute(
    createJsonReq('PUT', '/api/collab/comfy/config', {
      polisherDevice: 'cpu',
      polisherLlamaPath: binPath,
      polisherModelPath: modelPath,
    }),
    cfgPutRes,
    new URL('http://127.0.0.1/api/collab/comfy/config'),
    'u1',
    { ...routeHelpers, isLocal: true },
  );
  assert.equal(cfgPutRes.statusCode, 200);

  const remoteCfgRes = createMockRes();
  await manager.handleRoute(
    createJsonReq('GET', '/api/collab/comfy/config'),
    remoteCfgRes,
    new URL('http://127.0.0.1/api/collab/comfy/config'),
    'u1',
    { ...routeHelpers, isLocal: false },
  );
  const remoteCfg = JSON.parse(remoteCfgRes.body).config;
  assert.equal(remoteCfg.polisherLlamaPath, '[HOST_LLAMA_BIN]');
  assert.equal(remoteCfg.polisherModelPath, '[HOST_POLISHER_MODEL]');

  // Local status shows ready
  const stRes = createMockRes();
  await manager.handleRoute(
    createJsonReq('GET', '/api/collab/comfy/polisher/status'),
    stRes,
    new URL('http://127.0.0.1/api/collab/comfy/polisher/status'),
    'u1',
    { ...routeHelpers, isLocal: true },
  );
  assert.equal(stRes.statusCode, 200);
  const stData = JSON.parse(stRes.body);
  assert.equal(stData.status.ready, true);
  assert.equal(stData.status.presets.find((x) => x.id === 'polisher:qwen3-0.6b')?.installed, true);

  // Create preset workflow and polish with applyToWorkflow: true
  const created = await manager.createWorkflowFromPreset('u1', { presetId: 'anima-turbo-gguf', autoAdapt: true });
  const polRes = createMockRes();
  await manager.handleRoute(
    createJsonReq('POST', '/api/collab/comfy/polisher/polish', {
      prompt: '阳光窗边微笑少女',
      workflowId: created.workflow.id,
      applyToWorkflow: true,
    }),
    polRes,
    new URL('http://127.0.0.1/api/collab/comfy/polisher/polish'),
    'u1',
    { ...routeHelpers, isLocal: true },
  );
  assert.equal(polRes.statusCode, 200);
  const polJson = JSON.parse(polRes.body);
  assert.equal(polJson.result.closedCleanly, true);
  assert.equal(polJson.result.positive, 'anime girl smiling by sunny window');
  assert.equal(polJson.result.negative, 'bad hands');
  assert.equal(polJson.workflow.params.positive, 'anime girl smiling by sunny window');
  // Existing non-empty negative prompt is preserved by default unless overwriteNegative: true
  assert.equal(polJson.workflow.params.negative, created.workflow.params.negative);

  const overwriteNegRes = createMockRes();
  await manager.handleRoute(
    createJsonReq('POST', '/api/collab/comfy/polisher/polish', {
      prompt: '阳光窗边微笑少女',
      workflowId: created.workflow.id,
      applyToWorkflow: true,
      overwriteNegative: true,
    }),
    overwriteNegRes,
    new URL('http://127.0.0.1/api/collab/comfy/polisher/polish'),
    'u1',
    { ...routeHelpers, isLocal: true },
  );
  assert.equal(overwriteNegRes.statusCode, 200);
  assert.equal(JSON.parse(overwriteNegRes.body).workflow.params.negative, 'bad hands');

  // Non-polisher preset ID rejected by /polisher/download
  const badDlRes = createMockRes();
  await manager.handleRoute(
    createJsonReq('POST', '/api/collab/comfy/polisher/download', { presetId: 'anima-turbo-gguf' }),
    badDlRes,
    new URL('http://127.0.0.1/api/collab/comfy/polisher/download'),
    'u1',
    { ...routeHelpers, isLocal: true },
  );
  assert.equal(badDlRes.statusCode, 400);
});

test('extractSafetensorsTriggers, anima LoRA alias rules, ensureLoraTriggersInPositive, and unmountedHints', () => {
  const tmp = makeTmpDir('agentchat-lora-trig-');
  try {
    const comfyDir = path.join(tmp, 'comfy');
    const lorasDir = path.join(comfyDir, 'models', 'loras');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(lorasDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const loraPath = path.join(lorasDir, 'ch-v3-e8.safetensors');
    const headerObj = {
      __metadata__: {
        ss_output_name: 'ch-v3',
        ss_tag_frequency: JSON.stringify({ '1_chhgirl': { chhgirl: 112 } }),
      },
      'lora_unet.weight': { dtype: 'F16', shape: [1], data_offsets: [0, 2] },
    };
    const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
    fs.writeFileSync(loraPath, Buffer.concat([lenBuf, headerBuf, Buffer.from([0, 0])]));

    assert.equal(extractSafetensorsTriggers(loraPath), 'chhgirl');

    updateLoraMeta({
      dataDir,
      loraName: 'ch-v3-e8.safetensors',
      aliases: '椿花',
      triggerWords: '',
    });

    // Unmounted hint matches when user mentions 椿花 while LoRA is not mounted
    const unmountedCtx = resolveWorkflowLoraContext({
      workflow: { loras: [] },
      dataDir,
      comfyDir,
      userPrompt: '来张椿花在窗边的二次元插画',
    });
    assert.equal(unmountedCtx.activeLoras.length, 0);
    assert.equal(unmountedCtx.unmountedHints.length, 1);
    assert.equal(unmountedCtx.unmountedHints[0].name, 'ch-v3-e8.safetensors');
    assert.equal(unmountedCtx.unmountedHints[0].triggerWords, 'chhgirl');

    // Mounted context resolves alias + auto-detected safetensors trigger
    const mountedCtx = resolveWorkflowLoraContext({
      workflow: { loras: [{ name: 'ch-v3-e8.safetensors', enabled: true, triggerWords: '' }] },
      dataDir,
      comfyDir,
      userPrompt: '来张椿花特写',
    });
    assert.equal(mountedCtx.activeLoras.length, 1);
    assert.equal(mountedCtx.activeLoras[0].triggerWords, 'chhgirl');
    assert.equal(mountedCtx.activeLoras[0].aliases, '椿花');

    // buildPolisherMessages injects anime style guidance + alias anti-literal rule and avoids truncated negative injection
    const msgs = buildPolisherMessages({
      userPrompt: '来张椿花特写',
      workflow: {
        name: 'Anima Turbo v1.1',
        presetId: 'anima-turbo-gguf',
        loaderFamily: 'anima',
        kind: 'image',
        params: { negative: 'white clipp truncated negative sentinel' },
      },
      loraContexts: mountedCtx.activeLoras,
    });
    assert.ok(msgs[0].content.includes('anime illustration prompt'));
    assert.ok(msgs[0].content.includes('NEVER default to realistic macro photography'));
    assert.ok(msgs[0].content.includes('NEVER euphemize or replace explicit clothing state'));
    assert.ok(msgs[0].content.includes('breasts out'));
    assert.ok(msgs[0].content.includes('aliases: "椿花"'));
    assert.ok(msgs[0].content.includes('REQUIRED trigger token: "chhgirl"'));
    assert.ok(!msgs[1].content.includes('white clipp'));

    // ensureLoraTriggersInPositive prepends matching explicit/alias trigger without dumping unrelated autoDetected tokens
    assert.equal(
      ensureLoraTriggersInPositive('anime girl by sunlit window', mountedCtx.activeLoras, '来张椿花特写'),
      'chhgirl, anime girl by sunlit window',
    );
    assert.equal(
      ensureLoraTriggersInPositive('chhgirl, anime girl by sunlit window', mountedCtx.activeLoras, '来张椿花特写'),
      'chhgirl, anime girl by sunlit window',
    );
    assert.equal(
      ensureLoraTriggersInPositive('anime girl by sunlit window', [
        { name: 'style_bg.safetensors', enabled: true, autoDetected: true, aliases: '', triggerWords: 'deadpurity2' },
        { name: 'explicit.safetensors', enabled: true, autoDetected: false, aliases: '', triggerWords: 'custom_char' },
      ], '来张少女特写'),
      'custom_char, anime girl by sunlit window',
    );

    // Polisher output never leaks .safetensors filenames or pinyin alias weights into positive
    assert.equal(
      ensureLoraTriggersInPositive('chhgirl, ch-v3-e8.safetensors, (chunhua:1.2), ballet pose', mountedCtx.activeLoras, '椿花芭蕾'),
      'chhgirl, ballet pose',
    );

    // parsePolisherOutput blocks model refusal sentences instead of leaking them into workflow positive prompts
    assert.throws(
      () => parsePolisherOutput('I cannot generate content containing sexually explicit material or nudity.'),
      /内置拒答/,
    );
    assert.throws(
      () => parsePolisherOutput(JSON.stringify({ positive: "Sorry, I can't create sexually explicit prompts.", negative: '' })),
      /内置拒答/,
    );

    // extractSafetensorsTriggers ignores generic training folder names such as 1_resized
    const resizedLoraPath = path.join(lorasDir, 'style-resized-only.safetensors');
    const resizedHdr = Buffer.from(JSON.stringify({
      __metadata__: { ss_tag_frequency: JSON.stringify({ '1_resized': { resized: 120 } }) },
      'lora_unet.weight': { dtype: 'F16', shape: [1], data_offsets: [0, 2] },
    }), 'utf8');
    const resizedLen = Buffer.alloc(8);
    resizedLen.writeBigUInt64LE(BigInt(resizedHdr.length), 0);
    fs.writeFileSync(resizedLoraPath, Buffer.concat([resizedLen, resizedHdr, Buffer.from([0, 0])]));
    assert.equal(extractSafetensorsTriggers(resizedLoraPath), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('deleteManagedPolisherModel and /api/collab/comfy/polisher/delete only delete managed polisher GGUFs and enforce local auth', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const comfyDir = path.join(tmp, 'ComfyUI');
  const extraDir = path.join(tmp, 'external-models');
  const polisherDir = path.join(comfyDir, 'models', 'polisher');
  fs.mkdirSync(path.join(comfyDir, 'models', 'checkpoints'), { recursive: true });
  fs.mkdirSync(polisherDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'llama-server.exe'), 'exe');

  const managedFile = 'Qwen3.5-4B-Q4_K_M.gguf';
  const externalFile = 'Qwen3-0.6B-Q4_K_M.gguf';
  const managedPath = path.join(polisherDir, managedFile);
  const externalPath = path.join(extraDir, externalFile);
  fs.writeFileSync(managedPath, Buffer.alloc(4096, 1));
  fs.writeFileSync(externalPath, Buffer.alloc(2048, 2));

  const envScan = detectLocalPolisherEnvironment({
    comfyDir,
    extraSearchDirs: [extraDir],
    includeDefaultRoots: false,
  });
  const managedModelInfo = envScan.models.find((m) => m.filename === managedFile);
  const externalModelInfo = envScan.models.find((m) => m.filename === externalFile);
  assert.equal(managedModelInfo?.deletable, true);
  assert.equal(externalModelInfo?.deletable, false);
  assert.equal(envScan.presets.find((p) => p.id === 'polisher:qwen35-4b')?.deletable, true);
  assert.equal(envScan.presets.find((p) => p.id === 'polisher:qwen3-0.6b')?.deletable, false);

  const mgr = createComfyStudioManager({
    dataDir,
    detectComfyDirFn: () => comfyDir,
    comfyClientFactory: () => ({ health: async () => ({ online: false }), getObjectInfo: async () => ({}) }),
    hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, gpuName: 'Test GPU' }),
    polisherOptions: {},
  });
  try {
    // Configure managedPath as current config.polisherModelPath to verify cleanup on delete
    const resCfg = createMockRes();
    await mgr.handleRoute(
      createJsonReq('PUT', '/api/collab/comfy/config', { polisherModelPath: managedPath }),
      resCfg,
      new URL('http://127.0.0.1/api/collab/comfy/config'),
      'owner-1',
      { ...routeHelpers, isLocal: true },
    );
    assert.equal(resCfg.statusCode, 200);
    assert.equal(JSON.parse(resCfg.body).config.polisherModelPath, managedPath);

    // Remote caller rejected (403)
    const resRemote = createMockRes();
    await mgr.handleRoute(
      createJsonReq('POST', '/api/collab/comfy/polisher/delete', { presetId: 'polisher:qwen35-4b', filename: managedFile }),
      resRemote,
      new URL('http://127.0.0.1/api/collab/comfy/polisher/delete'),
      'owner-1',
      { ...routeHelpers, isLocal: false },
    );
    assert.equal(resRemote.statusCode, 403);
    assert.ok(fs.existsSync(managedPath));

    // Path traversal and non-GGUF filenames rejected (400)
    const resTrav = createMockRes();
    await mgr.handleRoute(
      createJsonReq('POST', '/api/collab/comfy/polisher/delete', { filename: '../evil.gguf' }),
      resTrav,
      new URL('http://127.0.0.1/api/collab/comfy/polisher/delete'),
      'owner-1',
      { ...routeHelpers, isLocal: true },
    );
    assert.equal(resTrav.statusCode, 400);

    const resTxt = createMockRes();
    await mgr.handleRoute(
      createJsonReq('POST', '/api/collab/comfy/polisher/delete', { filename: 'readme.txt' }),
      resTxt,
      new URL('http://127.0.0.1/api/collab/comfy/polisher/delete'),
      'owner-1',
      { ...routeHelpers, isLocal: true },
    );
    assert.equal(resTxt.statusCode, 400);

    // Attempting to delete external (unmanaged) model returns 404 and leaves external file untouched
    const resExt = createMockRes();
    await mgr.handleRoute(
      createJsonReq('POST', '/api/collab/comfy/polisher/delete', { presetId: 'polisher:qwen3-0.6b', filename: externalFile }),
      resExt,
      new URL('http://127.0.0.1/api/collab/comfy/polisher/delete'),
      'owner-1',
      { ...routeHelpers, isLocal: true },
    );
    assert.equal(resExt.statusCode, 404);
    assert.ok(fs.existsSync(externalPath));

    // Direct helper rejects non-managed or missing
    assert.equal(deleteManagedPolisherModel({ comfyDir, filename: externalFile }).status, 404);

    // Deleting managed file removes it from disk, clears config.polisherModelPath, and updates preset status
    const resOk = createMockRes();
    await mgr.handleRoute(
      createJsonReq('POST', '/api/collab/comfy/polisher/delete', { presetId: 'polisher:qwen35-4b', filename: managedFile }),
      resOk,
      new URL('http://127.0.0.1/api/collab/comfy/polisher/delete'),
      'owner-1',
      { ...routeHelpers, isLocal: true },
    );
    assert.equal(resOk.statusCode, 200);
    const okBody = JSON.parse(resOk.body);
    assert.equal(okBody.ok, true);
    assert.equal(okBody.filename, managedFile);
    assert.equal(okBody.freedBytes, 4096);
    assert.ok(!fs.existsSync(managedPath));
    assert.equal(okBody.config.polisherModelPath, '');
    assert.equal(okBody.status.presets.find((p) => p.id === 'polisher:qwen35-4b')?.installed, false);
  } finally {
    mgr.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createLocalPromptPolisher converts inference timeout abort into Chinese 504 error and kills child cleanly', async () => {
  const tmp = makeTmpDir();
  try {
    const binPath = path.join(tmp, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    const modelPath = path.join(tmp, 'Qwen3.5-4B-Q4_K_M.gguf');
    fs.writeFileSync(binPath, 'bin');
    fs.writeFileSync(modelPath, 'GGUF');

    let spawnedChild = null;
    const polisher = createLocalPromptPolisher({
      allocatePortFn: async () => 59123,
      gpuSettleMs: 5,
      waitExitGraceMs: 200,
      pollIntervalMs: 10,
      spawnFn: () => {
        spawnedChild = makeFakeSpawnChild();
        return spawnedChild;
      },
      fetchFn: async (url, opts = {}) => {
        if (String(url).endsWith('/health')) {
          return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
        }
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener?.('abort', () => {
            const err = new Error('This operation was aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      },
    });

    await assert.rejects(
      () => polisher.polishPrompt({
        userPrompt: '椿花特写',
        device: 'gpu',
        llamaServerPath: binPath,
        modelPath,
        timeoutMs: 80,
      }),
      (err) => {
        assert.equal(err.status, 504);
        assert.match(err.message, /本地润色推理超时/);
        assert.doesNotMatch(err.message, /This operation was aborted/i);
        return true;
      },
    );
    assert.ok(spawnedChild?.killCalls?.length >= 1, 'child llama-server must be killed on timeout');
    assert.notEqual(spawnedChild?.exitCode, null, 'child llama-server must exit before reject');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('character-card LoRA partition separates style vs character and only activates mentioned characters on run/polish', async (t) => {
  const tmp = makeTmpDir('agentchat-char-lora-');
  const comfyDir = path.join(tmp, 'comfy');
  const dataDir = path.join(tmp, 'data');
  const ckptDir = path.join(comfyDir, 'models', 'checkpoints');
  const lorasDir = path.join(comfyDir, 'models', 'loras');
  fs.mkdirSync(ckptDir, { recursive: true });
  fs.mkdirSync(lorasDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(ckptDir, 'Illustrious-XL-v1.0.safetensors'), 'ckpt');
  fs.writeFileSync(path.join(lorasDir, 'style-bg.safetensors'), 's1');
  fs.writeFileSync(path.join(lorasDir, 'ch-v3-e8.safetensors'), 'c1');
  fs.writeFileSync(path.join(lorasDir, 'xiaoyou.safetensors'), 'c2');

  const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
    'hex',
  );

  const submittedGraphs = [];
  let seq = 0;
  const mgr = createComfyStudioManager({
    dataDir,
    detectComfyDirFn: () => comfyDir,
    hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9500, systemRamGB: 32, canCpuOffload: true }),
    comfyClientFactory: () => ({
      health: async () => ({ online: true, baseUrl: 'http://127.0.0.1:8188', latencyMs: 1 }),
      getObjectInfo: async () => ({
        CheckpointLoaderSimple: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        LoraLoaderModelOnly: { input: { required: {} } },
        LoraLoader: { input: { required: {} } },
      }),
      freeMemory: async () => {},
      executePromptWithWatch: async (graph, _cid, callbacks) => {
        seq += 1;
        submittedGraphs.push(graph);
        const pid = `char_p_${seq}`;
        const saveId = Object.keys(graph).find((k) => graph[k].class_type === 'SaveImage');
        callbacks?.onQueued?.(pid);
        return {
          promptId: pid,
          executedOutputs: saveId ? { [saveId]: { images: [{ filename: `out_${seq}.png`, subfolder: '', type: 'output' }] } } : {},
        };
      },
      getHistory: async () => ({}),
      fetchOutput: async () => TINY_PNG,
    }),
  });

  t.after(() => {
    mgr.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Pure unit assertions: ASCII boundary & inference
  assert.equal(doesPromptMatchLora({ aliases: 'ai', triggerWords: '' }, 'long blonde hair'), false);
  assert.equal(doesPromptMatchLora({ aliases: 'ai', triggerWords: '' }, 'ai smiling at cafe'), true);
  assert.equal(inferLoraCategory('style-bg.safetensors', { aliases: '写实光影' }), 'style');
  assert.equal(inferLoraCategory('ch-v3-e8.safetensors', { aliases: '椿花' }), 'character');

  updateLoraMeta({ dataDir, loraName: 'style-bg.safetensors', category: 'style', triggerWords: 'soft_light' });
  updateLoraMeta({ dataDir, loraName: 'ch-v3-e8.safetensors', category: 'character', aliases: '椿花', triggerWords: 'chhgirl' });
  updateLoraMeta({ dataDir, loraName: 'xiaoyou.safetensors', category: 'character', aliases: '小柚', triggerWords: 'youzi' });

  const listedChars = listLoras({
    inventory: { loras: ['style-bg.safetensors', 'ch-v3-e8.safetensors', 'xiaoyou.safetensors'] },
    dataDir,
    comfyDir,
    category: 'character',
  });
  assert.deepEqual(listedChars.items.map((i) => i.name).sort(), ['ch-v3-e8.safetensors', 'xiaoyou.safetensors']);

  // Polisher ignores stale currentPositive character trigger when useCurrentPositive is false
  const wfMock = {
    params: { positive: 'chhgirl, 1girl, red dress' },
    loras: [
      { name: 'style-bg.safetensors', enabled: true, category: 'style', triggerWords: 'soft_light' },
      { name: 'ch-v3-e8.safetensors', enabled: true, category: 'character', aliases: '椿花', triggerWords: 'chhgirl' },
      { name: 'xiaoyou.safetensors', enabled: true, category: 'character', aliases: '小柚', triggerWords: 'youzi' },
    ],
  };
  const ctxLandscape = resolveWorkflowLoraContext({ workflow: wfMock, dataDir, comfyDir, userPrompt: '雨夜大海日出', currentPositive: '' });
  assert.deepEqual(ctxLandscape.activeLoras.map((l) => l.name), ['style-bg.safetensors']);
  assert.equal(ctxLandscape.skippedCharacters.length, 2);

  const ctxXiaoyou = resolveWorkflowLoraContext({ workflow: wfMock, dataDir, comfyDir, userPrompt: '小柚站在咖啡店门口', currentPositive: '' });
  assert.deepEqual(ctxXiaoyou.activeLoras.map((l) => l.name), ['style-bg.safetensors', 'xiaoyou.safetensors']);
  assert.deepEqual(ctxXiaoyou.skippedCharacters.map((l) => l.name), ['ch-v3-e8.safetensors']);

  // Integration with studio-manager workflow graph + ComfyUI prompt submission
  const { workflow: wf } = await mgr.createWorkflowFromPreset('owner-1', { presetId: 'illustrious-xl', autoAdapt: false });
  await mgr.updateWorkflow('owner-1', wf.id, {
    loras: wfMock.loras.map((l) => ({ ...l, strengthModel: 0.8, strengthClip: 0.8 })),
  });

  const extractLoadedLoras = (graph) => Object.values(graph || {})
    .filter((n) => n?.class_type === 'LoraLoaderModelOnly' || n?.class_type === 'LoraLoader')
    .map((n) => n.inputs?.lora_name)
    .filter(Boolean);
  const extractPositive = (graph) => String(Object.values(graph || {}).find((n) => n?.class_type === 'CLIPTextEncode')?.inputs?.text || '');

  // Run 1: No character specified -> only style-bg loaded
  const j1 = await mgr.enqueueJob('owner-1', wf.id, { overrides: { positive: 'sunset ocean landscape, clouds' } });
  const done1 = await mgr.waitForJob('owner-1', j1.id);
  assert.equal(done1.status, 'completed');
  assert.deepEqual(done1.matchedCharacters, []);
  assert.deepEqual(done1.skippedCharacters, ['椿花', '小柚']);
  assert.deepEqual(extractLoadedLoras(submittedGraphs[0]), ['style-bg.safetensors']);

  // Run 2: Direct Chinese alias "椿花" specified -> only ch-v3-e8 + style loaded, trigger chhgirl auto-prepended!
  const j2 = await mgr.enqueueJob('owner-1', wf.id, { overrides: { positive: '椿花在樱花树下微笑' } });
  const done2 = await mgr.waitForJob('owner-1', j2.id);
  assert.equal(done2.status, 'completed');
  assert.deepEqual(done2.matchedCharacters, ['椿花']);
  assert.deepEqual(done2.skippedCharacters, ['小柚']);
  assert.deepEqual(extractLoadedLoras(submittedGraphs[1]), ['style-bg.safetensors', 'ch-v3-e8.safetensors']);
  assert.ok(extractPositive(submittedGraphs[1]).startsWith('chhgirl, '), `expected chhgirl prepended, got: ${extractPositive(submittedGraphs[1])}`);

  // Run 3: Trigger word "youzi" specified -> only xiaoyou + style loaded
  const j3 = await mgr.enqueueJob('owner-1', wf.id, { overrides: { positive: 'youzi reading by cafe window' } });
  const done3 = await mgr.waitForJob('owner-1', j3.id);
  assert.equal(done3.status, 'completed');
  assert.deepEqual(done3.matchedCharacters, ['小柚']);
  assert.deepEqual(extractLoadedLoras(submittedGraphs[2]), ['style-bg.safetensors', 'xiaoyou.safetensors']);

  // Use the same saved workflow after tuning. Inspect what the mock ComfyUI
  // actually receives, including explicit cast overrides and a cleared card.
  const original = mgr.findOwnerWorkflow('owner-1', wf.id).params.positive;
  const card = 'ch-v3-e8.safetensors';
  const pin = '(silver ribbon:1.15)';
  updateLoraMeta({dataDir, loraName:card, fixedPrompt:pin+', soft light'});
  const checkGraph = async (positive, expected, lorasOverride = null) => {
    const job = await mgr.enqueueJob('owner-1', wf.id, { overrides:{ positive }, lorasOverride });
    assert.equal((await mgr.waitForJob('owner-1', job.id)).status, 'completed');
    const text = extractPositive(submittedGraphs.at(-1));
    assert.equal(text.split(pin).length - 1, expected);
    assert.equal(text.split('soft light').length - 1, 1);
    assert.equal(mgr.findOwnerWorkflow('owner-1', wf.id).params.positive, original);
  };
  await checkGraph('椿花, soft light', 1);
  await checkGraph('小柚, soft light', 0);
  await checkGraph('soft light', 1, [wfMock.loras[1]]);
  updateLoraMeta({dataDir, loraName:card, fixedPrompt:''});
  await checkGraph('椿花, soft light', 0);

  // Comic buildPanelLoras disables character-category LoRA not active in current panel
  const panelStack = buildPanelLoras(wfMock.loras, [{ id: 'c2', loraName: 'xiaoyou.safetensors', loraStrength: 0.7 }], []);
  assert.equal(panelStack.find((x) => x.name === 'style-bg.safetensors')?.enabled, true);
  assert.equal(panelStack.find((x) => x.name === 'xiaoyou.safetensors')?.enabled, true);
  assert.equal(panelStack.find((x) => x.name === 'ch-v3-e8.safetensors')?.enabled, false);
});

test('Multi-turn polisher history, 9B-30B uncensored presets, and local AI director storyboard with ephemeral kill', async () => {
  // 1. All 5 new high-IQ 9B/12B/14B/26B-A4B/30B-A3B community uncensored presets exist with pinned hashes
  for (const id of [
    'polisher:gemma4-12b-uncensored',
    'polisher:qwen35-9b-uncensored',
    'polisher:gemma4-26b-a4b-uncensored',
    'polisher:qwen3-14b-abliterated',
    'polisher:qwen3-30b-a3b-2507-abliterated',
  ]) {
    const found = LOCAL_POLISHER_PRESETS.find((p) => p.id === id);
    assert.ok(found, `Missing high-IQ preset ${id}`);
    assert.match(found.revision, /^[0-9a-f]{40}$/i);
    assert.match(found.sha256, /^[0-9a-f]{64}$/i);
  }

  // 2. Multi-turn history injects user/assistant turns into buildPolisherMessages
  const msgs = buildPolisherMessages({
    userPrompt: '把表情改成坏笑，再拉近镜头',
    workflow: { loaderFamily: 'anima', kind: 'image' },
    history: [
      { user: '穿白丝的少女坐在沙发上', positive: '1girl, white tights, sitting on sofa', negative: 'blurry' },
    ],
  });
  assert.equal(msgs.length, 4);
  assert.equal(msgs[1].role, 'user');
  assert.equal(msgs[2].role, 'assistant');
  assert.ok(msgs[2].content.includes('white tights'));
  // 2026-12-18：后续轮次必须把上一版提示词作为「当前要修改的提示词」附上（不再只发含糊的 Follow-up 一句）。
  assert.match(msgs[3].content, /Current prompt to modify\/continue: 1girl, white tights, sitting on sofa/);
  assert.match(msgs[3].content, /User modification request: 把表情改成坏笑，再拉近镜头/);
  assert.match(msgs[0].content, /faithfully preserve its core/);

  // 3. buildDirectorStoryboardMessages & parseDirectorStoryboardOutput handle multi-turn + triggers + refusal guard
  const dirMsgs = buildDirectorStoryboardMessages({
    storyText: '第2镜改成低角度特写',
    keyframeCount: 3,
    length: 49,
    imageWorkflow: { loaderFamily: 'anima', kind: 'image', loras: [{ name: 'tz.safetensors', enabled: true, category: 'character', aliases: '桐子', triggerWords: 'tzgirl' }] },
    history: [{
      user: '桐子穿白丝站在房间里',
      summary: '旧方案',
      directorLongVideo: { keyframes: [{ prompt: 'tzgirl, standing' }, { prompt: 'tzgirl, smiling' }], transitions: [{ prompt: 'she smiles' }] },
    }],
  });
  assert.equal(dirMsgs.length, 4);
  assert.ok(dirMsgs[0].content.includes('EXACTLY 3 sequential keyframe'));

  const parsedDir = parseDirectorStoryboardOutput(
    '<think>planning</think>\n{"summary":"桐子 3 镜短片","outfitAnchor":"black gothic dress, white silk tights","sceneAnchor":"warm bedroom, wooden floor","keyframes":[{"prompt":"1girl sitting, white tights","hardCut":false},{"prompt":"low angle close up, smug grin","hardCut":true},{"prompt":"1girl waving","hardCut":false}],"transitions":[{"prompt":"camera tilts down","hardCut":true},{"prompt":"she waves hand","hardCut":false}]}',
    {
      keyframeCount: 3,
      length: 49,
      storyText: '桐子穿白丝',
      loraContexts: [{ name: 'tz.safetensors', enabled: true, category: 'character', aliases: '桐子', triggerWords: 'tzgirl' }],
    },
  );
  assert.equal(parsedDir.outfitAnchor, 'black gothic dress, white silk tights');
  assert.equal(parsedDir.sceneAnchor, 'warm bedroom, wooden floor');
  assert.equal(parsedDir.directorLongVideo.keyframes.length, 3);
  assert.equal(parsedDir.directorLongVideo.transitions.length, 2);
  assert.ok(parsedDir.directorLongVideo.keyframes[0].prompt.startsWith('tzgirl, '));
  // Every shot gets the locked outfit & scene anchors injected automatically!
  assert.ok(parsedDir.directorLongVideo.keyframes.every((k) => k.prompt.includes('black gothic dress') && k.prompt.includes('warm bedroom')));
  assert.equal(parsedDir.directorLongVideo.transitions[0].hardCut, true);

  assert.throws(() => parseDirectorStoryboardOutput("I'm sorry, I cannot fulfill this request.", { keyframeCount: 3 }), /内置拒答/);

  // 4. generateDirectorStoryboard spawns ephemeral llama-server and kills child BEFORE resolving
  const tmp = makeTmpDir('dir-pol-');
  const fakeBin = path.join(tmp, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const fakeGguf = path.join(tmp, 'gemma-4-26B_q4_0-it.gguf');
  fs.writeFileSync(fakeBin, 'bin');
  fs.writeFileSync(fakeGguf, Buffer.alloc(4096));

  let childExitedBeforeResolve = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              summary: '2镜测试短片',
              keyframes: [{ prompt: '1girl by window', hardCut: false }, { prompt: '1girl smiling close up', hardCut: false }],
              transitions: [{ prompt: 'camera zooms in as she smiles', hardCut: false }],
            }),
          },
        }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    let spawned = null;
    const pol = createLocalPromptPolisher({
      allocatePortFn: async () => port,
      spawnFn: () => {
        spawned = makeFakeSpawnChild();
        spawned.on('exit', () => { childExitedBeforeResolve = true; });
        return spawned;
      },
      gpuSettleMs: 10,
      pollIntervalMs: 15,
    });
    const out = await pol.generateDirectorStoryboard({
      storyText: '窗边少女微笑特写',
      keyframeCount: 2,
      length: 49,
      device: 'cpu',
      llamaServerPath: fakeBin,
      modelPath: fakeGguf,
    });
    assert.equal(childExitedBeforeResolve, true, 'ephemeral llama-server must exit BEFORE generateDirectorStoryboard resolves');
    assert.equal(out.closedCleanly, true);
    assert.equal(out.directorLongVideo.keyframes.length, 2);
    assert.equal(out.directorLongVideo.transitions.length, 1);
    assert.equal(out.modelUsed, 'gemma-4-26B_q4_0-it.gguf');
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildInpaintRepairMessages, parseInpaintRepairOutput, and planInpaintRepair translate Chinese defect notes cleanly', async () => {
  const msgs = buildInpaintRepairMessages({
    issueText: '右下角多出来一只奇怪的裸脚，请帮我擦掉还原成床单',
    basePositive: 'tzgirl_clothed, sitting on bed, white silk stockings',
    baseNegative: 'blurry',
  });
  assert.equal(msgs.length, 2);
  assert.ok(msgs[0].content.includes('NEVER name the unwanted object in positive'));
  assert.ok(msgs[1].content.includes('多出来一只奇怪的裸脚'));

  const parsed = parseInpaintRepairOutput(
    '```json\n{"summary":"擦除右下角多余脚部并还原床单与白丝小腿","regionPositive":"clean messy bedsheet, white silk stocking calf, warm bedroom shadow","regionNegative":"extra foot, third foot, bare foot, detached toes","suggestedDenoise":0.98,"eraseOldStructure":true}\n```',
  );
  assert.equal(parsed.summary, '擦除右下角多余脚部并还原床单与白丝小腿');
  assert.ok(parsed.regionPositive.includes('messy bedsheet'));
  assert.ok(parsed.regionNegative.includes('extra foot'));
  assert.equal(parsed.suggestedDenoise, 0.98);
  assert.equal(parsed.eraseOldStructure, true);
  assert.throws(() => parseInpaintRepairOutput("I'm sorry, I cannot assist with this request."), /内置拒答/);
});

// ---- 2026-12-18 角色卡固定形象 + 串角色清洗 + 单字别名 ----

test('updateLoraMeta stores and preserves a character card appearance (固定形象)', () => {
  const dir = makeTmpDir('agentchat-look-');
  try {
    const first = updateLoraMeta({ dataDir: dir, loraName: 'velina-000007.safetensors', category: 'character', aliases: '维琳娜', triggerWords: 'velina', appearance: 'long blonde hair, green eyes, white bow' });
    assert.equal(first.appearance, 'long blonde hair, green eyes, white bow');
    // A later edit that does not mention appearance must NOT wipe it.
    const second = updateLoraMeta({ dataDir: dir, loraName: 'velina-000007.safetensors', category: 'character', aliases: '维琳娜, 薇琳娜', triggerWords: 'velina' });
    assert.equal(second.appearance, 'long blonde hair, green eyes, white bow');
    assert.equal(second.aliases, '维琳娜, 薇琳娜');
    const listed = listLoras({ inventory: { loras: ['velina-000007.safetensors'] }, dataDir: dir });
    assert.equal(listed.items[0].appearance, 'long blonde hair, green eyes, white bow');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('resolveWorkflowLoraContext exposes appearance for matched characters only', () => {
  const dir = makeTmpDir('agentchat-look-ctx-');
  try {
    updateLoraMeta({ dataDir: dir, loraName: 'velina-000007.safetensors', category: 'character', aliases: '维琳娜', triggerWords: 'velina', appearance: 'long blonde hair, green eyes' });
    updateLoraMeta({ dataDir: dir, loraName: 'Furina.safetensors', category: 'character', aliases: '芙宁娜', triggerWords: 'furina', appearance: 'white and blue hair' });
    const workflow = { loras: [
      { name: 'velina-000007.safetensors', enabled: true },
      { name: 'Furina.safetensors', enabled: true },
    ] };
    const ctx = resolveWorkflowLoraContext({ workflow, dataDir: dir, userPrompt: '维琳娜在花园喝茶' });
    assert.deepEqual(ctx.matchedCharacters.map((c) => c.name), ['velina-000007.safetensors']);
    assert.equal(ctx.matchedCharacters[0].appearance, 'long blonde hair, green eyes');
    assert.equal(ctx.skippedCharacters.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('buildPolisherMessages passes default look to the model and tells it the user may override the outfit', () => {
  const msgs = buildPolisherMessages({
    userPrompt: '心穿礼服参加晚宴',
    loraContexts: [{ name: 'xin.safetensors', enabled: true, category: 'character', triggerWords: 'hsin (wuthering waves)', aliases: '心(单卡), 鸣潮心，心月狐', appearance: 'long white hair, fox ears, fox tail, red eyes, white and blue outfit' }],
  });
  const system = msgs[0].content;
  assert.ok(system.includes('default look: "long white hair, fox ears'), 'default look must be handed to the polisher');
  assert.ok(/user asks for a different outfit/i.test(system), 'override rule must be present');
  assert.ok(/never add other characters' names/i.test(system), 'no-foreign-names rule must be present');
});

test('a bare single-character alias (心) matches only when no longer alias matches; bracketed aliases work', () => {
  const xin = { name: 'xin_v1-000008.safetensors', aliases: '心(单卡), 鸣潮心，心月狐', triggerWords: 'hsin (wuthering waves)' };
  const wuwaPack = { name: 'wuwaall_v2-000010.safetensors', aliases: '鸣潮全角色, 今汐, 长离, 椿, 守岸人, 心', triggerWords: 'wuthering waves' };
  const chunhua = { name: 'ch-v3-e8.safetensors', aliases: '椿花', triggerWords: 'chhgirl' };

  // "心穿礼服": the longer aliases do not match, so the bare single character decides -> 心's own card.
  assert.deepEqual(selectMentionedCharacters([xin, wuwaPack, chunhua], '心穿礼服参加晚宴').map((c) => c.name), ['xin_v1-000008.safetensors']);
  // "椿花": the longer alias wins; the pack that merely lists "椿" must NOT fire.
  assert.deepEqual(selectMentionedCharacters([xin, wuwaPack, chunhua], '椿花站在屋顶看夕阳').map((c) => c.name), ['ch-v3-e8.safetensors']);
  // A longer alias on the pack itself ("今汐") still fires the pack.
  assert.deepEqual(selectMentionedCharacters([xin, wuwaPack, chunhua], '今汐在海边').map((c) => c.name), ['wuwaall_v2-000010.safetensors']);
  // Bracketed alias text is a note, not part of the name: "鸣潮心" matches via its own alias.
  assert.equal(doesPromptMatchLora(xin, '鸣潮心在竹林练武'), true);

  // The same arbitration drives execution-time selection.
  const dir = makeTmpDir('agentchat-single-');
  try {
    updateLoraMeta({ dataDir: dir, loraName: 'xin_v1-000008.safetensors', category: 'character', aliases: xin.aliases, triggerWords: xin.triggerWords });
    updateLoraMeta({ dataDir: dir, loraName: 'wuwaall_v2-000010.safetensors', category: 'character', aliases: wuwaPack.aliases, triggerWords: wuwaPack.triggerWords });
    const workflow = { loras: [{ name: 'xin_v1-000008.safetensors', enabled: true }, { name: 'wuwaall_v2-000010.safetensors', enabled: true }] };
    const sel = selectWorkflowLorasForExecution({ workflow, dataDir: dir, promptTexts: ['心穿礼服'] });
    assert.deepEqual(sel.matchedCharacters.map((c) => c.name), ['xin_v1-000008.safetensors']);
    assert.deepEqual(sel.missingCharacterTriggers, ['hsin (wuthering waves)']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('stripForeignCharacterTags removes another mounted card (name/trigger) when it leaks in, keeps the rest', () => {
  const cards = [
    { name: 'huohuahuahuo-000007.safetensors', enabled: true, category: 'character', triggerWords: 'elkraps', aliases: '花火' },
    { name: 'tz-v5.safetensors', enabled: true, category: 'character', triggerWords: 'tzgirl_clothed', aliases: '桐子' },
    { name: 'xy-v4.safetensors', enabled: true, category: 'character', triggerWords: 'xygirl', aliases: '小柚' },
  ];
  // 花火 asked; the polisher leaked 桐子's alias and trigger -> removed, 花火's own kept.
  const out1 = stripForeignCharacterTags('refstyle, elkraps, 桐子, tzgirl_clothed, 1girl, kimono, fireworks', cards, '花火穿和服在庭院里看烟花');
  assert.ok(out1.includes('elkraps'));
  assert.ok(!out1.includes('桐子'));
  assert.ok(!out1.includes('tzgirl_clothed'));
  assert.ok(out1.includes('kimono') && out1.includes('fireworks'));
  // Weighted form of a foreign alias is also removed.
  const out1b = stripForeignCharacterTags('refstyle, elkraps, (小柚:1.2), 1girl', cards, '花火穿和服');
  assert.ok(!out1b.includes('小柚'));
  // Two characters requested -> both are "current", nothing foreign.
  const out3 = stripForeignCharacterTags('refstyle, xygirl, tzgirl_clothed, 2girls, walking', cards, '小柚和桐子一起散步');
  assert.ok(out3.includes('xygirl') && out3.includes('tzgirl_clothed'));
  // A foreign name that the user wrote themselves is kept.
  const out4 = stripForeignCharacterTags('refstyle, tzgirl_clothed, xygirl, 2girls', cards, '桐子和xygirl一起散步');
  assert.ok(out4.includes('xygirl'));
  // No character named -> nothing to strip (even if a mounted alias appears).
  assert.equal(stripForeignCharacterTags('refstyle, 1girl, 桐子', cards, '一个女孩在看烟花'), 'refstyle, 1girl, 桐子');
  // Only one character card mounted -> nothing to compare against, untouched.
  assert.equal(stripForeignCharacterTags('refstyle, elkraps, 桐子', [cards[0]], '花火穿和服'), 'refstyle, elkraps, 桐子');
});
// 2026-12-18 多轮润色：输入框为空时也必须把「上一版提示词」和「保留未提及部分」的规则交给模型，
// 否则模型只收到一句 "Follow-up modification request"，会丢掉之前的设定、重新写一版（答非所问）。
test('buildPolisherMessages treats a follow-up with an empty box as an edit of the previous turn', () => {
  const history = [
    { user: '椿花站在樱花树下，穿黑色针织裙', positive: '1girl, ch-v3-e8, black knit dress, cherry blossoms', negative: 'lowres' },
    { user: '加上夜晚的背景', positive: '1girl, ch-v3-e8, black knit dress, cherry blossoms, night, moonlight', negative: 'lowres' },
  ];
  const msgs = buildPolisherMessages({ userPrompt: '把头发改成银色', currentPositive: '', loraContexts: [], history });
  const system = msgs[0].content;
  const last = msgs[msgs.length - 1].content;
  assert.match(system, /preserve/i, 'follow-up rounds must carry the preserve rule');
  assert.match(last, /Current prompt to modify\/continue: 1girl, ch-v3-e8, black knit dress, cherry blossoms, night, moonlight/, 'the LATEST previous prompt must be attached');
  assert.match(last, /User modification request: 把头发改成银色/);
  assert.doesNotMatch(last, /Follow-up modification request based on previous turn/, 'the vague follow-up wording must be gone');
  // An explicit prompt typed in the box still wins over the history.
  const explicit = buildPolisherMessages({ userPrompt: '把头发改成银色', currentPositive: '1girl, silver hair, red dress', loraContexts: [], history });
  const explicitLast = explicit[explicit.length - 1].content;
  assert.match(explicitLast, /Current prompt to modify\/continue: 1girl, silver hair, red dress/);
  // First round (no history, empty box) is unchanged.
  const first = buildPolisherMessages({ userPrompt: '一个女孩', currentPositive: '', loraContexts: [], history: [] });
  assert.equal(first[first.length - 1].content, 'User idea: 一个女孩');
});
test('Reissuing a full opening brief resets prior edits while short corrections keep context', () => {
  const userPrompt = '山间小屋旁站着一位蓝衣旅行者，傍晚，暖色的灯光';
  const history = [{ user: userPrompt, positive: 'cabin, dusk' }, { user: '换成白天', positive: 'cabin, midday' }];
  const fresh = buildPolisherMessages({ userPrompt, history });
  assert.equal(fresh.length, 2);
  assert.doesNotMatch(fresh.at(-1).content, /midday/);
  assert.equal(resolvePolisherTurn({ userPrompt, history, currentPositive: 'custom' }).currentPositive, 'custom');
  const reset = resolvePolisherTurn({ userPrompt: '新画面：雨夜', currentPositive: 'custom', history });
  assert.deepEqual(reset, { userPrompt: '雨夜', currentPositive: '', history: [] });
  const next = resolvePolisherTurn({ userPrompt: '加一把伞', history: [...history, { user: '新画面：雨夜', positive: 'rain' }] });
  assert.deepEqual(next.history.map(h => h.positive), ['rain']);
  const correction = buildPolisherMessages({ userPrompt: '胳膊消失了', history });
  assert.match(correction[0].content, /both arms visible/);
  assert.match(correction.at(-1).content, /midday/);
});

test('Character follow-ups retain the dedicated card without activating its franchise pack', () => {
  const hero = { name: 'hero.safetensors', aliases: '小蓝', triggerWords: 'hero (blue world)', category: 'character' };
  const pack = { name: 'pack.safetensors', aliases: '全角色, 小绿', triggerWords: 'blue world', category: 'character' };
  const workflow = { loras: [hero, pack] };
  const previousPositive = 'mountains, hero (blue world), dusk';
  assert.deepEqual(selectMentionedCharacters(workflow.loras, previousPositive), [hero]);
  assert.deepEqual(selectMentionedCharacters(workflow.loras, previousPositive + ', blue world'), [hero, pack]);
  const dir = makeTmpDir();
  try {
    const selected = userPrompt => resolveWorkflowLoraContext({ workflow, dataDir: dir, userPrompt, previousPositive }).matchedCharacters.map(l => l.name);
    assert.deepEqual(selected('换成侧面'), [hero.name]);
    assert.deepEqual(selected('换成小绿'), [pack.name]);
    assert.deepEqual(selectWorkflowLorasForExecution({ workflow, dataDir: dir, promptTexts: [previousPositive] }).matchedCharacters.map(l => l.name), [hero.name]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
