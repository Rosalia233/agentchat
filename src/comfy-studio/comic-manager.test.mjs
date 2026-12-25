import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

import {
  DEFAULT_COMIC_STYLE,
  buildPanelLoras,
  composeComicPanelPrompt,
  createComicManager,
  deriveWorkflowComicCharacters,
  matchMentionedCharacters,
  splitStoryByLines,
} from './comic-manager.js';
import {
  buildComicStoryboardMessages,
  parseComicStoryboardOutput,
  reconcileNegativeWithPrompt,
} from './prompt-polisher.js';
import { createComfyStudioManager } from './studio-manager.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);

function makeTmpDir(prefix = 'comic-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidSafetensors() {
  const hdr = Buffer.from(JSON.stringify({
    __metadata__: { format: 'pt' },
    weight: { dtype: 'F16', shape: [1, 1], data_offsets: [0, 2] },
  }), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(hdr.length), 0);
  return Buffer.concat([len, hdr, Buffer.from([0, 0])]);
}

function makeFakeComfyDir(root) {
  for (const sub of ['checkpoints', 'diffusion_models', 'unet', 'clip', 'vae', 'loras']) {
    fs.mkdirSync(path.join(root, 'models', sub), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'custom_nodes', 'ComfyUI-GGUF'), { recursive: true });
  fs.writeFileSync(path.join(root, 'main.py'), '# mock comfyui\n');
  fs.writeFileSync(path.join(root, 'models', 'unet', 'anima-turbo-v1.1-Q8_0.gguf'), 'GGUF');
  fs.writeFileSync(path.join(root, 'models', 'clip', 'qwen_3_06b_base.safetensors'), makeValidSafetensors());
  fs.writeFileSync(path.join(root, 'models', 'vae', 'qwen_image_vae.safetensors'), makeValidSafetensors());
  fs.writeFileSync(path.join(root, 'models', 'loras', 'style-anime.safetensors'), makeValidSafetensors());
  fs.writeFileSync(path.join(root, 'models', 'loras', 'ch-v3-e8.safetensors'), makeValidSafetensors());
  fs.writeFileSync(path.join(root, 'models', 'loras', 'hero-b.safetensors'), makeValidSafetensors());
}

function makeFakeSpawnChild() {
  const child = new EventEmitter();
  child.pid = 515151;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (sig = 'SIGTERM') => {
    setTimeout(() => {
      if (child.exitCode === null) {
        child.signalCode = sig;
        child.exitCode = 0;
        child.emit('exit', 0, sig);
        child.emit('close', 0, sig);
      }
    }, 10);
    return true;
  };
  return child;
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

const helpers = {
  json: (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  },
  body: async (req) => req._body || {},
};

async function startMockComfy() {
  const socketsByClient = new Map();
  let seq = 0;
  const submittedGraphs = [];
  const historyMap = new Map();

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/system_stats') {
      return sendJson(200, {
        system: { comfyui_version: '0.37.0', ram_total: 32 * 1024 ** 3, ram_free: 16 * 1024 ** 3 },
        devices: [{ name: 'cuda:0 NVIDIA GeForce RTX 2080 Ti', type: 'cuda', vram_total: 11264 * 1024 ** 2, vram_free: 9200 * 1024 ** 2 }],
      });
    }
    if (u.pathname === '/object_info') {
      return sendJson(200, {
        UnetLoaderGGUF: { input: { required: { unet_name: [['anima-turbo-v1.1-Q8_0.gguf']] } } },
        CLIPLoader: { input: { required: { clip_name: [['qwen_3_06b_base.safetensors']], type: [['stable_diffusion', 'lumina2', 'flux']] } } },
        VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors']] } } },
        LoraLoaderModelOnly: { input: { required: { lora_name: [['style-anime.safetensors', 'ch-v3-e8.safetensors', 'hero-b.safetensors']] } } },
        LoraLoader: { input: { required: { lora_name: [['style-anime.safetensors', 'ch-v3-e8.safetensors', 'hero-b.safetensors']] } } },
        EmptySD3LatentImage: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        LatentUpscaleBy: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
      });
    }
    if (u.pathname === '/queue') return sendJson(200, { queue_running: [], queue_pending: [] });
    if (u.pathname === '/prompt' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seq += 1;
      const pid = `cpid_${seq}`;
      submittedGraphs.push(parsed.prompt);
      const ws = socketsByClient.get(parsed.client_id);
      sendJson(200, { prompt_id: pid, number: seq });
      setTimeout(() => {
        if (!ws || ws.readyState !== 1) return;
        historyMap.set(pid, {
          [pid]: { outputs: { out: { images: [{ filename: `comic_${pid}.png`, subfolder: '', type: 'output' }] } } },
        });
        ws.send(JSON.stringify({ type: 'executed', data: { prompt_id: pid, node: 'out', output: { images: [{ filename: `comic_${pid}.png`, subfolder: '', type: 'output' }] } } }));
        ws.send(JSON.stringify({ type: 'executing', data: { prompt_id: pid, node: null } }));
      }, 25);
      return;
    }
    if (u.pathname.startsWith('/history/')) {
      const pid = decodeURIComponent(u.pathname.slice('/history/'.length));
      return sendJson(200, historyMap.get(pid) || {});
    }
    if (u.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    sendJson(404, {});
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cid = u.searchParams.get('clientId') || '';
    wss.handleUpgrade(req, socket, head, (ws) => {
      socketsByClient.set(cid, ws);
      ws.on('close', () => socketsByClient.delete(cid));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    submittedGraphs,
    close: async () => {
      for (const c of socketsByClient.values()) { try { c.terminate(); } catch {} }
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
}

test('composeComicPanelPrompt, buildPanelLoras, splitStoryByLines, and reconcileNegativeWithPrompt handle consistency and conflicts', () => {
  const chars = [
    {
      id: 'c_a',
      name: '椿花',
      aliases: '椿花,春花',
      triggerWords: 'chhgirl',
      loraName: 'ch-v3-e8.safetensors',
      loraStrength: 0.85,
      appearance: 'long black hair, red eyes',
      negative: 'hat',
    },
    {
      id: 'c_b',
      name: '小柚',
      aliases: '小柚',
      triggerWords: 'youzi',
      loraName: 'hero-b.safetensors',
      loraStrength: 0.7,
      appearance: 'blonde twin tails',
      negative: '',
    },
  ];
  const project = {
    stylePrompt: 'anime manga cel shading',
    scenePrompt: 'sunny seaside boardwalk',
    negativePrompt: 'lowres, bad hands',
    characterIds: ['c_a', 'c_b'],
  };

  // Explicit single-character panel picks only c_a's trigger & appearance
  const composed = composeComicPanelPrompt({
    project,
    panel: { shot: '特写', characterIds: ['c_a'], actionPrompt: 'smiling shyly at viewer' },
    characters: chars,
  });
  assert.ok(composed.positive.startsWith('chhgirl, long black hair, red eyes, anime manga cel shading, sunny seaside boardwalk, extreme close-up'));
  assert.ok(!composed.positive.includes('youzi'));
  assert.equal(composed.negative, 'lowres, bad hands, hat');

  // Empty characterIds [] means pure scenery panel with zero character triggers
  const scenery = composeComicPanelPrompt({
    project,
    panel: { shot: '远景', characterIds: [], actionPrompt: 'waves crashing on shore' },
    characters: chars,
  });
  assert.ok(!scenery.positive.includes('chhgirl'));
  assert.ok(!scenery.positive.includes('youzi'));

  // Per-panel LoRA stack keeps style LoRA, enables active character LoRA, disables absent character LoRA
  const loras = buildPanelLoras(
    [
      { name: 'style-anime.safetensors', strengthModel: 0.4, strengthClip: 0.4, enabled: true },
      { name: 'hero-b.safetensors', strengthModel: 0.7, strengthClip: 0.7, enabled: true },
    ],
    [chars[0]],
    chars,
  );
  assert.equal(loras.find((l) => l.name === 'style-anime.safetensors')?.enabled, true);
  assert.equal(loras.find((l) => l.name === 'ch-v3-e8.safetensors')?.enabled, true);
  assert.equal(loras.find((l) => l.name === 'ch-v3-e8.safetensors')?.strengthModel, 0.85);
  assert.equal(loras.find((l) => l.name === 'hero-b.safetensors')?.enabled, false);

  // Offline line splitter preserves speaker & dialogue
  const split = splitStoryByLines('椿花：好热啊！\n冰淇淋掉地上了\n旁白：于是两人笑了起来', 4, ['c_a']);
  assert.equal(split.length, 4);
  assert.equal(split[0].speaker, '椿花');
  assert.equal(split[0].dialogue, '好热啊！');
  assert.equal(split[2].bubbleStyle, 'narration');

  // reconcileNegativeWithPrompt strips anti-nudity negative tags when prompt requests revealing/explicit content
  const staleNeg = 'nude, naked, topless, bare breasts, nipples, overexposed, clipped whites';
  const fixedNeg = reconcileNegativeWithPrompt({
    existingNegative: staleNeg,
    polishedNegative: '',
    userPrompt: '来张椿花巨乳诱惑色图',
    positive: 'chhgirl, large breasts, seductive',
    overwriteNegative: false,
  });
  assert.ok(!/nude|naked|topless|bare breasts|nipples/i.test(fixedNeg));
  assert.equal(fixedNeg, 'overexposed, clipped whites');

  // overwriteNegative: true replaces old negative cleanly and still protects explicit intent
  const owNeg = reconcileNegativeWithPrompt({
    existingNegative: staleNeg,
    polishedNegative: 'nsfw, blurry, bad hands',
    userPrompt: '露点诱惑',
    positive: 'topless anime girl',
    overwriteNegative: true,
  });
  assert.equal(owNeg, 'blurry, bad hands');

  // Benign existing negative is preserved when overwriteNegative is false
  assert.equal(
    reconcileNegativeWithPrompt({
      existingNegative: staleNeg,
      polishedNegative: 'blurry',
      userPrompt: '阳光窗边微笑少女',
      positive: 'anime girl smiling by window',
      overwriteNegative: false,
    }),
    staleNeg,
  );
});

test('buildComicStoryboardMessages and parseComicStoryboardOutput map character aliases and reject refusals', () => {
  const chars = [
    { id: 'c1', name: '椿花', aliases: '椿花,春花', triggerWords: 'chhgirl', appearance: 'black hair' },
    { id: 'c2', name: '小柚', aliases: '小柚', triggerWords: 'youzi', appearance: 'blonde hair' },
  ];
  const msgs = buildComicStoryboardMessages({ storyText: '海边吃冰', panelCount: 4, characters: chars });
  assert.ok(msgs[0].content.includes('EXACTLY 4'));
  assert.ok(msgs[0].content.includes('name="椿花"'));

  const raw = '<think>planning panels...</think>```json\n' + JSON.stringify({
    scene: 'sunny beach boardwalk at sunset',
    panels: [
      { shot: '远景', characters: ['椿花', '小柚'], action: 'two girls walking happily', speaker: '椿花', dialogue: '海风好舒服' },
      { shot: 'close-up', characters: ['春花'], action: 'ice cream dropping on sand', speaker: '旁白', dialogue: '啪嗒掉了' },
      { shot: '特写', characters: [], action: 'melted ice cream cone on boardwalk', speaker: '', dialogue: '' },
    ],
  }) + '\n```';

  const parsed = parseComicStoryboardOutput(raw, { panelCount: 4, characters: chars });
  assert.equal(parsed.scene, 'sunny beach boardwalk at sunset');
  assert.equal(parsed.panels.length, 4);
  assert.deepEqual(parsed.panels[0].characterIds, ['c1', 'c2']);
  assert.deepEqual(parsed.panels[1].characterIds, ['c1']); // matched alias 春花
  assert.equal(parsed.panels[1].shot, '近景');
  assert.equal(parsed.panels[1].bubbleStyle, 'narration');
  assert.deepEqual(parsed.panels[2].characterIds, []); // explicit empty stays empty

  assert.throws(
    () => parseComicStoryboardOutput('Sorry, I cannot assist with explicit stories.'),
    /内置拒答/,
  );
});

test('createComicManager persists across reloads and enforces owner isolation & character deletion cleanup', () => {
  const tmp = makeTmpDir('comic-mgr-');
  try {
    const m1 = createComicManager({ dataDir: tmp });
    const cA = m1.upsertCharacter('u1', { name: '椿花', loraName: 'ch-v3-e8.safetensors', triggerWords: 'chhgirl' });
    const cOther = m1.upsertCharacter('u2', { name: '其他人' });
    const p1 = m1.upsertProject('u1', { title: '第一话', panelCount: 2, characterIds: [cA.id] });
    assert.equal(p1.panels.length, 2);

    const m2 = createComicManager({ dataDir: tmp });
    assert.equal(m2.getState('u1').characters.length, 1);
    assert.equal(m2.getState('u1').projects.length, 1);
    assert.equal(m2.getState('u2').characters[0].id, cOther.id);
    assert.equal(m2.getState('u2').projects.length, 0);

    m2.deleteCharacter('u1', cA.id);
    assert.equal(m2.findProject('u1', p1.id).characterIds.length, 0);
    assert.throws(() => m2.deleteCharacter('u2', cA.id), /未找到/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('studio-manager /api/collab/comfy/comic/* enforces local auth, runs AI storyboard, renders panels with dynamic LoRAs & refines cleanly', async (t) => {
  const tmp = makeTmpDir('comic-e2e-');
  const dataDir = path.join(tmp, 'data');
  const comfyDir = path.join(tmp, 'comfy');
  makeFakeComfyDir(comfyDir);
  const binPath = path.join(comfyDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const modelPath = path.join(comfyDir, 'models', 'polisher', 'HauhauCS-4B.gguf');
  fs.mkdirSync(path.dirname(modelPath), { recursive: true });
  fs.writeFileSync(binPath, 'bin');
  fs.writeFileSync(modelPath, 'GGUF');

  const mockLlm = http.createServer((req, res) => {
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
              scene: 'sunset rooftop school terrace',
              panels: [
                { shot: '远景', characters: ['椿花'], action: 'standing by fence looking at sunset', speaker: '椿花', dialogue: '放学了呢' },
                { shot: '特写', characters: [], action: 'orange sky and glowing clouds', speaker: '旁白', dialogue: '夕阳渐渐落下' },
              ],
            }),
          },
        }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const llmPort = mockLlm.address().port;
  const mockComfy = await startMockComfy();

  const studio = createComfyStudioManager({
    dataDir,
    detectComfyDirFn: () => comfyDir,
    hardwareProfiler: async () => ({
      gpuName: 'RTX 2080 Ti',
      vramTier: 'mid_vram',
      vramTotalMB: 11264,
      vramFreeMB: 9200,
      ramTotalGB: 32,
      canCpuOffload: true,
    }),
    polisherOptions: {
      allocatePortFn: async () => llmPort,
      pollIntervalMs: 10,
      waitExitGraceMs: 250,
      gpuSettleMs: 5,
      spawnFn: () => makeFakeSpawnChild(),
    },
  });

  t.after(async () => {
    studio.dispose();
    await mockComfy.close();
    await new Promise((r) => mockLlm.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Point studio to mockComfy
  const rCfg = createMockRes();
  await studio.handleRoute(
    { _body: { comfyUrl: mockComfy.baseUrl, polisherLlamaPath: binPath, polisherModelPath: modelPath }, method: 'PUT' },
    rCfg,
    new URL('http://127.0.0.1/api/collab/comfy/config'),
    'u1',
    { ...helpers, isLocal: true },
  );
  assert.equal(rCfg.statusCode, 200);

  // Remote caller blocked on /comic/*
  const rRem = createMockRes();
  await studio.handleRoute({ method: 'GET' }, rRem, new URL('http://127.0.0.1/api/collab/comfy/comic/state'), 'u1', { ...helpers, isLocal: false });
  assert.equal(rRem.statusCode, 403);

  // Create preset workflow with style LoRA
  const { workflow } = await studio.createWorkflowFromPreset('u1', { presetId: 'anima-turbo-gguf', autoAdapt: true });
  await studio.updateWorkflow('u1', workflow.id, {
    params: { steps: 10, hiresEnabled: true, hiresSteps: 6, hiresDenoise: 0.35 },
    loras: [{ name: 'style-anime.safetensors', strengthModel: 0.4, strengthClip: 0.4, enabled: true }],
  });

  // Create character + project via HTTP
  const rChar = createMockRes();
  await studio.handleRoute(
    { method: 'POST', _body: { name: '椿花', loraName: 'ch-v3-e8.safetensors', loraStrength: 0.9, triggerWords: 'chhgirl', appearance: 'black hair' } },
    rChar,
    new URL('http://127.0.0.1/api/collab/comfy/comic/characters'),
    'u1',
    { ...helpers, isLocal: true },
  );
  assert.equal(rChar.statusCode, 200);
  const charId = JSON.parse(rChar.body).character.id;

  const rProj = createMockRes();
  await studio.handleRoute(
    { method: 'POST', _body: { title: '天台日落', workflowId: workflow.id, layout: 'grid_2x2', panelCount: 2, characterIds: [charId] } },
    rProj,
    new URL('http://127.0.0.1/api/collab/comfy/comic/projects'),
    'u1',
    { ...helpers, isLocal: true },
  );
  assert.equal(rProj.statusCode, 200);
  const projId = JSON.parse(rProj.body).project.id;

  // Run AI storyboard split
  const rSb = createMockRes();
  await studio.handleRoute(
    { method: 'POST', _body: { projectId: projId, storyText: '放学在天台看夕阳', panelCount: 2, mode: 'ai' } },
    rSb,
    new URL('http://127.0.0.1/api/collab/comfy/comic/storyboard'),
    'u1',
    { ...helpers, isLocal: true },
  );
  assert.equal(rSb.statusCode, 200);
  const sbData = JSON.parse(rSb.body);
  assert.equal(sbData.project.panels.length, 2);
  assert.deepEqual(sbData.project.panels[0].characterIds, [charId]);
  assert.deepEqual(sbData.project.panels[1].characterIds, []);
  const p1Id = sbData.project.panels[0].id;

  // Render all 2 panels sequentially
  const rAll = createMockRes();
  await studio.handleRoute(
    { method: 'POST', _body: { fastDraft: false } },
    rAll,
    new URL(`http://127.0.0.1/api/collab/comfy/comic/projects/${projId}/render-all`),
    'u1',
    { ...helpers, isLocal: true },
  );
  assert.equal(rAll.statusCode, 202);
  const allJobs = JSON.parse(rAll.body).jobs;
  assert.equal(allJobs.length, 2);
  await studio.waitForJob('u1', allJobs[0].id);
  await studio.waitForJob('u1', allJobs[1].id);

  // Panel 1 graph MUST include ch-v3-e8.safetensors + style-anime.safetensors; Panel 2 MUST ONLY include style-anime.safetensors
  assert.equal(mockComfy.submittedGraphs.length, 2);
  const g1Str = JSON.stringify(mockComfy.submittedGraphs[0]);
  const g2Str = JSON.stringify(mockComfy.submittedGraphs[1]);
  assert.ok(g1Str.includes('ch-v3-e8.safetensors'));
  assert.ok(g1Str.includes('style-anime.safetensors'));
  assert.ok(!g2Str.includes('ch-v3-e8.safetensors'), 'Scenery panel must NOT inject absent character LoRA');
  assert.ok(g2Str.includes('style-anime.safetensors'));

  // Comic state now stores outputs & seeds on both panels
  const rState = createMockRes();
  await studio.handleRoute({ method: 'GET' }, rState, new URL('http://127.0.0.1/api/collab/comfy/comic/state'), 'u1', { ...helpers, isLocal: true });
  const liveProj = JSON.parse(rState.body).projects[0];
  assert.equal(liveProj.panels[0].status, 'done');
  assert.ok(liveProj.panels[0].outputFilename.endsWith('.png'));
  assert.ok(liveProj.panels[0].seed != null);

  // Refine panel 1 bumps steps (10 -> 14) and hiresSteps (6 -> 10) cleanly while preserving seed
  const rRef = createMockRes();
  await studio.handleRoute(
    { method: 'POST', _body: { panelId: p1Id, refine: true } },
    rRef,
    new URL(`http://127.0.0.1/api/collab/comfy/comic/projects/${projId}/render-panel`),
    'u1',
    { ...helpers, isLocal: true },
  );
  assert.equal(rRef.statusCode, 202);
  const refJob = JSON.parse(rRef.body).job;
  await studio.waitForJob('u1', refJob.id);
  assert.equal(mockComfy.submittedGraphs.length, 3);
  const g3 = mockComfy.submittedGraphs[2];
  assert.equal(g3['7'].inputs.seed, liveProj.panels[0].seed);
  assert.equal(g3['7'].inputs.steps, 14);
  assert.equal(g3['9'].inputs.steps, 10);
});

test('deriveWorkflowComicCharacters & matchMentionedCharacters auto-sync image workflow LoRAs without manual comic cards', () => {
  assert.equal(DEFAULT_COMIC_STYLE, '');
  const wf = {
    id: 'cwf_img',
    loras: [
      { name: 'style-anime.safetensors', category: 'style', activationMode: 'always', strengthModel: 0.4, enabled: true },
      { name: 'ch-v3-e8.safetensors', category: 'character', activationMode: 'on_mention', aliases: '椿花,春花', triggerWords: 'chhgirl', strengthModel: 0.75, enabled: true },
      { name: 'wuwaall_v2.safetensors', category: 'character', activationMode: 'on_mention', aliases: '鸣潮全角色', triggerWords: '', notes: 'ROSTER: 今汐=jinhsi; 长离=changli', strengthModel: 0.85, enabled: true },
      { name: 'disabled-char.safetensors', category: 'character', activationMode: 'on_mention', aliases: '禁用角色', enabled: false },
    ],
  };
  const synced = deriveWorkflowComicCharacters(wf, []);
  assert.equal(synced.length, 2);
  assert.equal(synced[0].id, 'wfchar::ch-v3-e8.safetensors');
  assert.equal(synced[0].name, '椿花');
  assert.equal(synced[0].loraStrength, 0.75);
  assert.equal(synced[0].syncedFromWorkflow, true);
  assert.equal(synced[1].id, 'wfchar::wuwaall_v2.safetensors');

  // Direct mention & ROSTER sub-character mention both match cleanly
  const m1 = matchMentionedCharacters('椿花拿着冰淇淋在海边笑', synced);
  assert.deepEqual(m1.map((c) => c.id), ['wfchar::ch-v3-e8.safetensors']);
  const m2 = matchMentionedCharacters('今汐在夕阳下回眸', synced);
  assert.deepEqual(m2.map((c) => c.id), ['wfchar::wuwaall_v2.safetensors']);
  const mEmpty = matchMentionedCharacters('waves crashing on empty shore', synced);
  assert.deepEqual(mEmpty, []);

  // Composing with outfitPrompt locks unified clothing while inheriting empty default style
  const comp = composeComicPanelPrompt({
    project: { outfitPrompt: 'white summer sundress, straw hat', scenePrompt: 'coastal boardwalk' },
    panel: { shot: '中景', characterIds: ['wfchar::ch-v3-e8.safetensors'], actionPrompt: 'holding ice cream' },
    characters: synced,
  });
  assert.ok(comp.positive.includes('chhgirl'));
  assert.ok(comp.positive.includes('white summer sundress, straw hat'));
  assert.ok(!comp.positive.includes('crisp lineart'));
});

test('anchor-image comic expansion attaches multimodal image_url and preserves Panel 1 when useAnchorAsPanel1 is enabled', () => {
  const msgs = buildComicStoryboardMessages({
    storyText: '',
    panelCount: 4,
    anchorImageFilename: 'furina_main.png',
    anchorImagePrompt: 'furina sitting on sofa, white lace socks',
    anchorImageDataUrl: 'data:image/png;base64,AAAA',
    useAnchorAsPanel1: true,
    characters: [{ id: 'wfchar::furina.safetensors', name: '芙宁娜', triggerWords: 'furina' }],
  });
  assert.ok(msgs[0].content.includes('ANCHOR IMAGE CONTINUATION MODE'));
  assert.ok(msgs[0].content.includes('Panel #1 IS the anchor image itself'));
  assert.ok(Array.isArray(msgs[1].content));
  assert.equal(msgs[1].content[0].type, 'image_url');
  assert.equal(msgs[1].content[0].image_url.url, 'data:image/png;base64,AAAA');

  const tmp = makeTmpDir('comic-anchor-');
  try {
    const mgr = createComicManager({ dataDir: tmp });
    const proj = mgr.upsertProject('u1', {
      title: '主图扩写测试',
      panelCount: 4,
      anchorImageFilename: 'furina_main.png',
      anchorImageUrl: '/api/collab/comfy/outputs/furina_main.png',
      anchorSeed: 123456,
      useAnchorAsPanel1: true,
    });
    assert.equal(proj.panels[0].outputFilename, 'furina_main.png');
    assert.equal(proj.panels[0].status, 'done');
    const updated = mgr.applyStoryboardToProject('u1', proj.id, {
      scenePrompt: 'warm bedroom sofa',
      outfitPrompt: 'dark blue dress, white lace socks',
      panels: [
        { shot: '中景', actionPrompt: 'sitting on sofa', dialogue: '你在看哪里呀？' },
        { shot: '近景', actionPrompt: 'blushing and pulling feet back', dialogue: '不准盯着看！' },
      ],
    });
    assert.equal(updated.panels[0].outputFilename, 'furina_main.png');
    assert.equal(updated.panels[0].status, 'done');
    assert.equal(updated.panels[0].dialogue, '你在看哪里呀？');
    assert.equal(updated.panels[1].outputFilename, '');
    assert.equal(updated.panels[1].status, 'idle');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
