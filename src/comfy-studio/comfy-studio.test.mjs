import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Dispose before removing the data directory. Windows may still hold a file
// during the final asynchronous write, so retry deletion without blocking it.
const studioCleanups = new Map();
function managedStudio(t, options) {
  const manager = createComfyStudioManager(options);
  const key = options.dataDir;
  if (!studioCleanups.has(key)) studioCleanups.set(key, new Set());
  const pending = studioCleanups.get(key);
  const dispose = () => {
    if (!pending.delete(dispose)) return;
    if (!pending.size) studioCleanups.delete(key);
    manager.dispose();
  };
  pending.add(dispose);
  t.after(dispose);
  return manager;
}

async function removeStudioFixture(dir) {
  for (const dispose of studioCleanups.get(dir) || []) dispose();
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

import { WebSocketServer } from 'ws';

import { probeLocalHardware, classifyVramTier, detectGpuArchFlags } from './hardware-profiler.js';
import { buildInventory, createComfyClient, findPromptInHistory, scanLocalComfyDir, validateComfyUrl } from './comfy-client.js';
import {
  BASE_MODEL_CATALOG,
  COMMUNITY_ENHANCERS,
  evaluateEnhancersAgainstInventory,
  matchCatalogToEnvironment,
  resolveCatalogDownloadSpecs,
  describeMissingModel,
  resolveEnhancerDownloadSpecs,
} from './base-catalog.js';
import { importExternalLora, listLoras, validateSafetensorsBuffer, validateSafetensorsFile } from './lora-manager.js';
import {
  adaptWorkflowForHardware,
  appendAnatomyGuardTags,
  applyLorasToGraph,
  applyOomDegradationStep,
  buildInpaintGraphFromCompiled,
  buildPresetWorkflow,
  inspectImageCatalog,
  buildVideoUpscaleGraph,
  compileWorkflowGraph,
  computeWorkflowTrustFingerprint,
  estimateGraphVramMB,
  inspectLoraInjectionTarget,
  sanitizeImportedGraphMeta,
  summarizeGraphStages,
  validateWorkflowGraph,
} from './workflow-engine.js';
import {
  authorizeComfyAccess,
  computeMatchedVideoResolution,
  createComfyStudioManager,
  detectMediaMagic,
  doWorkspacePathsOverlap,
  findFfmpegBinary,
  probeImageDimensions,
  restrictPermissionMode,
  roomWorkflowBindingKey,
  roomWorkflowIds,
  sanitizeWorkflowForViewer,
  stitchVideoSegments,
} from './studio-manager.js';
import {
  computeWorkflowActionHash,
  detectExplicitComfyIntent,
  extractComfyActionBlock,
  planComfyAction,
  sanitizeComfyActionForViewer,
  shouldAutoApplyComfyAction,
  snapshotWorkflowForUndo,
} from './creative-collab.js';
import { runOpenAiToolLoop } from '../platform-collab-tools.js';
import { decideTaskRoute, TASK_ROUTES } from '../collab/task-router.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);

function makeValidSafetensorsBuffer(headerObj = { __metadata__: { format: 'pt' }, weight: { dtype: 'F16', shape: [1, 1], data_offsets: [0, 2] } }) {
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  return Buffer.concat([lenBuf, headerBuf, Buffer.from([0x00, 0x00])]);
}

function makeTempDir(prefix = 'comfy-studio-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeComfyDir(root) {
  for (const sub of ['checkpoints', 'diffusion_models', 'unet', 'clip', 'vae', 'loras', 'controlnet', 'upscale_models']) {
    fs.mkdirSync(path.join(root, 'models', sub), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'custom_nodes', 'ComfyUI-GGUF'), { recursive: true });
  fs.writeFileSync(path.join(root, 'main.py'), '# mock comfyui\n');
  fs.writeFileSync(path.join(root, 'models', 'unet', 'anima-turbo-v1.1-Q8_0.gguf'), 'GGUF');
  fs.writeFileSync(path.join(root, 'models', 'unet', 'anima-turbo-v1.1-Q6_K.gguf'), 'GGUF');
  fs.writeFileSync(path.join(root, 'models', 'diffusion_models', 'anima-turbo-v1.1.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(root, 'models', 'checkpoints', 'Illustrious-XL-v1.0.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(root, 'models', 'clip', 'qwen_3_06b_base.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(root, 'models', 'vae', 'qwen_image_vae.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(root, 'models', 'loras', 'nono-style-v1.safetensors'), makeValidSafetensorsBuffer());
  return root;
}

async function startMockComfyServer({
  failFirstWithOom = false,
  oomCount = 0,
  nonEmptyQueue = false,
  dropWsAfterQueued = false,
  dropPromptResponseMode = 'none',
  includeCommunity = false,
  includeCustomNodes = false,
} = {}) {
  const socketsByClient = new Map();
  let promptSeq = 0;
  let freeCalls = 0;
  let interruptCalls = 0;
  const submittedGraphs = [];
  const historyMap = new Map();
  const effectiveOomCount = Number(oomCount) > 0 ? Number(oomCount) : (failFirstWithOom ? 1 : 0);

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/system_stats') {
      return json(200, {
        system: { comfyui_version: '0.37.0', pytorch_version: '2.5.1+cu121', ram_total: 32 * 1024 ** 3, ram_free: 16 * 1024 ** 3 },
        devices: [{ name: 'cuda:0 NVIDIA GeForce RTX 2080 Ti', type: 'cuda', vram_total: 11264 * 1024 ** 2, vram_free: 9000 * 1024 ** 2 }],
      });
    }
    if (u.pathname === '/object_info') {
      return json(200, {
        UnetLoaderGGUF: { input: { required: { unet_name: [['anima-turbo-v1.1-Q8_0.gguf', 'anima-turbo-v1.1-Q6_K.gguf']] } } },
        UNETLoader: { input: { required: { unet_name: [['anima-turbo-v1.1.safetensors']] } } },
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['Illustrious-XL-v1.0.safetensors']] } } },
        CLIPLoader: { input: { required: { clip_name: [['qwen_3_06b_base.safetensors']], type: [['stable_diffusion', 'lumina2', 'flux']] } } },
        VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors']] } } },
        LoraLoaderModelOnly: { input: { required: { lora_name: [['nono-style-v1.safetensors']] } } },
        LoraLoader: { input: { required: { lora_name: [['nono-style-v1.safetensors']] } } },
        EmptySD3LatentImage: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        LatentUpscaleBy: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        ...(includeCommunity ? {
          UpscaleModelLoader:{input:{required:{model_name:[['社区\\4x-UltraSharp.safetensors']]}}},
          ImageUpscaleWithModel:{input:{required:{}}},
          ImageScaleBy:{input:{required:{}}},
        } : {}),
        ...(includeCustomNodes ? {
          SomeThirdPartyCustomNode: { input: { required: {} } },
          PythonExecScriptNode: { input: { required: {} } },
        } : {}),
      });
    }
    if (u.pathname === '/queue') {
      return json(200, {
        queue_running: nonEmptyQueue ? [['running_1']] : [],
        queue_pending: [],
      });
    }
    if (u.pathname === '/free' && req.method === 'POST') {
      freeCalls += 1;
      return json(200, { ok: true });
    }
    if (u.pathname === '/interrupt' && req.method === 'POST') {
      interruptCalls += 1;
      return json(200, { ok: true });
    }
    if (u.pathname === '/prompt' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      promptSeq += 1;
      const pid = `pid_${promptSeq}`;
      submittedGraphs.push(body.prompt);
      const ws = socketsByClient.get(body.client_id);
      if (dropPromptResponseMode === 'queued_then_complete') {
        historyMap.set(pid, {
          [pid]: {
            prompt: [promptSeq, pid, body.prompt, { client_id: body.client_id }, []],
            outputs: {
              out: { images: [{ filename: `render_${pid}.png`, subfolder: '', type: 'output' }] },
            },
          },
        });
        req.socket.destroy();
        return;
      }
      if (dropPromptResponseMode === 'lost_unknown') {
        req.socket.destroy();
        return;
      }
      json(200, { prompt_id: pid, number: promptSeq });

      setTimeout(() => {
        if (!ws || ws.readyState !== 1) return;
        if (dropWsAfterQueued) {
          historyMap.set(pid, {
            [pid]: {
              outputs: {
                out: { images: [{ filename: `render_${pid}.png`, subfolder: '', type: 'output' }] },
              },
            },
          });
          ws.terminate();
          return;
        }
        ws.send(JSON.stringify({ type: 'executing', data: { prompt_id: pid, node: '7' } }));
        ws.send(JSON.stringify({ type: 'progress', data: { prompt_id: pid, node: '7', value: 6, max: 12 } }));
        // Binary preview frame (type=1, jpeg=1)
        const hdr = Buffer.alloc(8);
        hdr.writeUInt32BE(1, 0);
        hdr.writeUInt32BE(2, 4);
        ws.send(Buffer.concat([hdr, TINY_PNG]));

        setTimeout(() => {
          if (ws.readyState !== 1) return;
          if (promptSeq <= effectiveOomCount) {
            ws.send(JSON.stringify({
              type: 'execution_error',
              data: { prompt_id: pid, node_id: '10', node_type: 'VAEDecode', exception_message: 'CUDA out of memory. Tried to allocate 1.20 GiB' },
            }));
            return;
          }
          historyMap.set(pid, {
            [pid]: {
              outputs: {
                out: { images: [{ filename: `render_${pid}.png`, subfolder: '', type: 'output' }] },
              },
            },
          });
          ws.send(JSON.stringify({ type: 'executing', data: { prompt_id: pid, node: null } }));
        }, 25);
      }, 25);
      return;
    }
    if (u.pathname === '/history') {
      return json(200, Object.assign({}, ...historyMap.values()));
    }
    if (u.pathname.startsWith('/history/')) {
      const pid = decodeURIComponent(u.pathname.split('/').pop());
      return json(200, historyMap.get(pid) || {});
    }
    if (u.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    json(404, { error: 'not found' });
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const u = new URL(req.url || '/ws', 'http://127.0.0.1');
    const cid = u.searchParams.get('clientId') || '';
    if (cid) socketsByClient.set(cid, ws);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getStats: () => ({ promptSeq, freeCalls, interruptCalls, submittedGraphs }),
    close: async () => {
      for (const client of wss.clients) {
        try { client.terminate(); } catch {}
      }
      await new Promise((r) => wss.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}

test('hardware profiler classifies 8G / 11G Turing / 16G / 24G+ and flags live VRAM contention', async () => {
  assert.equal(classifyVramTier(8192), 'low_vram');
  assert.equal(classifyVramTier(11264), 'mid_vram');
  assert.equal(classifyVramTier(12288), 'mid_vram');
  assert.equal(classifyVramTier(16384), 'high_vram');
  assert.equal(classifyVramTier(24576), 'ultra_vram');
  assert.equal(classifyVramTier(0), 'cpu_or_unknown');

  const turing = detectGpuArchFlags('NVIDIA GeForce RTX 2080 Ti');
  assert.equal(turing.family, 'turing');
  assert.equal(turing.supportsNativeFp8, false);
  assert.equal(turing.preferGguf, true);

  const ada = detectGpuArchFlags('NVIDIA GeForce RTX 4090');
  assert.equal(ada.family, 'ada');
  assert.equal(ada.supportsNativeFp8, true);

  const hw = await probeLocalHardware({
    execFileImpl: async () => ({ stdout: 'NVIDIA GeForce RTX 2080 Ti, 11264, 2500, 581.57\n' }),
    osImpl: { totalmem: () => 32 * 1024 ** 3, freemem: () => 20 * 1024 ** 3 },
  });
  assert.equal(hw.vramTier, 'mid_vram');
  assert.equal(hw.vramContention, true);
  assert.equal(hw.canCpuOffload, true);
  assert.ok(hw.warnings.some((w) => w.includes('可用显存仅剩')));

  const fallbackHw = await probeLocalHardware({
    execFileImpl: async () => { throw new Error('nvidia-smi missing'); },
    osImpl: { totalmem: () => 16 * 1024 ** 3, freemem: () => 8 * 1024 ** 3 },
  });
  assert.equal(fallbackHw.vramTier, 'cpu_or_unknown');
});

test('AMD 20 GB is reported independently of the preset tier and other GPUs', async () => {
  const memory = 1024 ** 3;
  const rx = { type:'cuda', name:'cuda:0 AMD Radeon RX 7900 XT', vram_total:20*memory, vram_free:2*memory };
  const execFileImpl = async () => ({stdout:'NVIDIA GeForce RTX 3060, 12288, 11264, 581.57\n'});
  const hw = await probeLocalHardware({execFileImpl,comfySystemStats:{devices:[rx]}});
  assert.equal(hw.gpuVendor,'amd');
  assert.equal(hw.primaryGpuName,'AMD Radeon RX 7900 XT');
  assert.equal(hw.vramTotalGB,20);
  assert.equal(hw.totalCombinedVramMB,32*1024);
  assert.equal(hw.vramTier,'high_vram');
  assert.match(hw.vramTierLabel,/20/);
  assert.equal(hw.vramContention,true);
  assert.equal(hw.vramFreeGB,2);
  if (process.platform === 'win32') {
    const registry = await probeLocalHardware({execFileImpl:async cmd => ({stdout:cmd === 'powershell.exe' ? 'AMD Radeon RX 7900 XT|20480|test' : ''})});
    assert.equal(registry.gpuVendor,'amd');
    assert.equal(registry.vramTotalGB,20);
    assert.equal(registry.vramFreeKnown,false);
    assert.equal(registry.vramUsedMB,0);
  }
  const offline = await probeLocalHardware({execFileImpl});
  assert.equal(offline.gpuVendor,'nvidia');
  assert.equal(offline.vramTotalGB,12);
  const cpu = await probeLocalHardware({execFileImpl: async()=>({stdout:''}),comfySystemStats:{devices:[{type:'cpu',name:'CPU',vram_total:64*memory}]}});
  assert.equal(cpu.vramTotalGB,0);
  const unknown = await probeLocalHardware({execFileImpl:async()=>({stdout:''}),comfySystemStats:{devices:[{...rx,vram_free:undefined}]}});
  assert.equal(unknown.vramFreeKnown,false);
  assert.equal(unknown.vramContention,false);
});

test('catalog filters by measured single-card capacity, preserves manual preview and guards AMD precision', () => {
  const suggestions = [];
  for (const gb of [8,12,16,20,24]) {
    for (const gpuVendor of ['amd','nvidia']) {
      const vramTotalMB = gb * 1024;
      const hw = { gpuVendor, vramTotalMB, vramTier:classifyVramTier(vramTotalMB) };
      const {items} = matchCatalogToEnvironment(hw,{});
      assert.equal(items.length, BASE_MODEL_CATALOG.length);
      const candidates = items.filter(i => i.fitsBudget);
      assert.ok(candidates.filter(i => i.kind !== 'video').length >= 3);
      assert.ok(candidates.every(i => i.tierParams.estimatedVramMB <= vramTotalMB * 0.9));
      if (gpuVendor === 'amd') {
        assert.ok(candidates.every(i => !/NVFP4|FP8/i.test(i.tierParams.variantLabel)));
        suggestions.push(candidates.length);
      }
      if (gb === 20) {
        const preview = matchCatalogToEnvironment(hw,{}, {tier:'low_vram'});
        assert.equal(preview.effectiveTier,'low_vram');
        assert.ok(preview.items.filter(i=>i.fitsBudget).every(i=>i.tierParams.estimatedVramMB<=8192*0.90));
      }
    }
  }
  assert.ok(suggestions[3]>suggestions[2]);
});

test('AMD wide encoders share an exact allowlisted filename across download, workflow and repair', () => {
  const hardware = {gpuVendor:'amd',vramTier:'high_vram',vramTotalMB:20480,ramTotalGB:64};
  const inventory = {};
  const catalog = matchCatalogToEnvironment(hardware,inventory);
  for (const [id,slot,file] of [
    ...['flux-gguf','flux-krea-gguf','flux-schnell-gguf','flux-kontext-gguf'].map(id=>[id,'clip2','t5xxl_fp16.safetensors']),
    ['qwen-image','clip','qwen_2.5_vl_7b.safetensors'],
    ['moss-image-gguf','clip','qwen3.5_9b_bf16.safetensors'],
  ]) {
    const item = catalog.items.find(i=>i.id===id);
    const a = item.assetChecks.find(x=>x.slot===slot);
    assert.equal(a.downloadSlot,slot+'-wide');
    const [spec] = resolveCatalogDownloadSpecs(id,'high_vram',[a.downloadSlot]);
    assert.equal(spec.filename,file);
    assert.match(spec.sha256,/^[0-9a-f]{64}$/);
    assert.equal(spec.expectedBytes,describeMissingModel('clips',file).download.expectedBytes);
    const repair = describeMissingModel('clips',file).download;
    assert.equal(resolveCatalogDownloadSpecs(repair.presetId,repair.tier,[repair.slot])[0].filename,file);
    const wf = buildPresetWorkflow(id,{hardware,inventory});
    assert.equal(wf.baseModels[slot],file);
    assert.ok(Object.values(wf.graph).some(n=>n.inputs.device==='cpu' && Object.values(n.inputs).includes(file)));
    assert.equal(item.precisionWarning,false);
  }
  assert.deepEqual(resolveCatalogDownloadSpecs('flux-gguf','high_vram',['unet-wide']),[]);
  const existing = buildPresetWorkflow('flux-gguf',{hardware,inventory:{clips:['local/t5xxl_fp8_e4m3fn.safetensors']}});
  assert.equal(existing.baseModels.clip2,'local/t5xxl_fp8_e4m3fn.safetensors');
  for (const h of [{...hardware,ramTotalGB:16},{...hardware,gpuVendor:'nvidia'}]) {
    assert.equal(buildPresetWorkflow('flux-gguf',{hardware:h,inventory}).baseModels.clip2,'t5xxl_fp8_e4m3fn.safetensors');
  }
});

test('catalog validates actual live graph classes before recommending models without claiming GPU execution', () => {
  const hardware = {gpuVendor:'amd',vramTier:'high_vram',vramTotalMB:20480,ramTotalGB:32};
  const env = {hardware,inventory:{ggufSupported:true},health:{online:true},objectInfo:{}};
  const wf = buildPresetWorkflow('flux-gguf',env);
  for (const node of Object.values(wf.graph)) env.objectInfo[node.class_type]={};
  const get = (id) => inspectImageCatalog(env).items.find(i=>i.id===id);
  assert.equal(get('flux-gguf').preflight.label,'节点齐全');
  delete env.objectInfo.UnetLoaderGGUF;
  const missing = get('flux-gguf');
  assert.ok(missing.preflight.missing.includes('UnetLoaderGGUF'));
  assert.equal(missing.fitsBudget,false);
  assert.equal(get('qwen-image-21').precisionWarning,true);
  assert.equal(get('qwen-image').precisionWarning,true);
  assert.equal(get('anima-turbo-gguf').needsGguf,false);
  env.health.online=false;
  assert.equal(get('sdxl-anime').preflight.label,'节点待检测');
});

test('catalog matches mock assets and an independent disk scan without a cached inventory', async () => {
  const tmpComfy = makeTempDir();
  try {
    createFakeComfyDir(tmpComfy);
    const scan = scanLocalComfyDir(tmpComfy);
    const inv = buildInventory({ comfyDir: tmpComfy, diskScan: scan });
    const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 8000, systemRamGB: 32, canCpuOffload: true, arch: detectGpuArchFlags('RTX 2080 Ti') };
    const matched = matchCatalogToEnvironment(hw11, inv, { style: 'all' });
    assert.equal(matched.items.length, BASE_MODEL_CATALOG.length);
    assert.equal(matched.totalCatalogCount, BASE_MODEL_CATALOG.length);
    for (let idx = 1; idx < matched.items.length; idx += 1) {
      assert.ok(matched.items[idx - 1].fitScore >= matched.items[idx].fitScore, 'catalog must sort descending by fitScore');
    }
    const anima = matched.items.find((i) => i.id === 'anima-turbo-gguf');
    assert.equal(anima.installedStatus, 'ready');
    assert.equal(anima.fitLevel, 'best');
    assert.equal(anima.fitLabel, '本机最适');
    assert.equal(anima.matchedModels.unet, 'anima-turbo-v1.1-Q8_0.gguf');
    assert.equal(matched.items.find((i) => i.id === 'sdxl-anime').installedStatus, 'ready');
    // Ready models best fitted to hardware appear before unready models
    assert.ok(matched.items.slice(0, 3).some((i) => i.id === 'anima-turbo-gguf'));

    // Also test low_vram selects Q6_K automatically, marks heavy HunyuanVideo as tight, and ranks friendly models higher
    const hw8 = { vramTier: 'low_vram', vramTotalMB: 8192, vramFreeMB: 7000, systemRamGB: 32, canCpuOffload: true };
    const matched8 = matchCatalogToEnvironment(hw8, inv, { tier: 'low_vram', style: 'anime' });
    assert.equal(matched8.items.find((i) => i.id === 'anima-turbo-gguf').matchedModels.unet, 'anima-turbo-v1.1-Q6_K.gguf');

    const emptyInv = buildInventory({ comfyDir: '' });
    const cat8Empty = matchCatalogToEnvironment(hw8, emptyInv, { tier: 'low_vram', style: 'all' });
    const hy8 = cat8Empty.items.find((i) => i.id === 'hunyuan-video-gguf');
    const anima8 = cat8Empty.items.find((i) => i.id === 'anima-turbo-gguf');
    assert.equal(hy8.fitLevel, 'tight');
    assert.ok(anima8.fitScore > hy8.fitScore);

    // 24G ultra_vram should not flag HunyuanVideo as tight
    const hw24 = { vramTier: 'ultra_vram', vramTotalMB: 24576, vramFreeMB: 22000, systemRamGB: 64, canCpuOffload: true };
    const cat24Empty = matchCatalogToEnvironment(hw24, emptyInv, { tier: 'ultra_vram', style: 'all' });
    const hy24 = cat24Empty.items.find((i) => i.id === 'hunyuan-video-gguf');
    assert.notEqual(hy24.fitLevel, 'tight');

    // Multi-token search query filtering
    const qFluxKrea = matchCatalogToEnvironment(hw11, emptyInv, { query: 'flux krea' });
    assert.ok(qFluxKrea.items.some((i) => i.id === 'flux-krea-gguf'));
    assert.ok(!qFluxKrea.items.some((i) => i.id === 'noobai-xl-11'));
    const qHunyuan = matchCatalogToEnvironment(hw11, emptyInv, { query: '混元 视频' });
    assert.deepEqual(qHunyuan.items.map(i => i.id).sort(), ['hunyuan-video-15-i2v', 'hunyuan-video-15-t2v', 'hunyuan-video-gguf']);
    const qNoob = matchCatalogToEnvironment(hw11, emptyInv, { query: 'noobai' });
    assert.ok(['noobai-xl-11', 'noobai-xl-vpred', 'sdxl-anime'].every((id) => qNoob.items.some((i) => i.id === id)));
    const qMoos = matchCatalogToEnvironment(hw11, emptyInv, { query: 'moos' });
    assert.ok(qMoos.items.some((i) => i.id === 'moss-image-gguf'));
    const qMoss = matchCatalogToEnvironment(hw11, emptyInv, { query: 'moss' });
    assert.ok(qMoss.items.some((i) => i.id === 'moss-image-gguf'));
    const qKlein = matchCatalogToEnvironment(hw11, emptyInv, { query: 'flux2 klein' });
    assert.ok(qKlein.items.some((i) => i.id === 'flux2-klein-4b'));
    const qQwen21 = matchCatalogToEnvironment(hw11, emptyInv, { query: 'qwen 2.1' });
    assert.ok(qQwen21.items.some((i) => i.id === 'qwen-image-21'));

    const scanRoot = process.env.AGENTCHAT_TEST_COMFY_DIR || tmpComfy;
    {
      const realInv = buildInventory({ comfyDir: scanRoot });
      const realCat = matchCatalogToEnvironment(hw11, realInv, { style: 'anime' });
      assert.equal(realCat.items.find((i) => i.id === 'anima-turbo-gguf')?.installedStatus, 'ready');
      assert.equal(realCat.items.find((i) => i.id === 'sdxl-anime')?.installedStatus, 'ready');
    }
  } finally {
    fs.rmSync(tmpComfy, { recursive: true, force: true });
  }
});

test('topological LoRA injection: shared upstream anchor, SamplerCustomAdvanced/Guider/ModelSampling*, original LoRA preservation, ambiguity refusal', () => {
  const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, canCpuOffload: true, arch: detectGpuArchFlags('RTX 2080 Ti') };
  const tmpComfy = makeTempDir();
  try {
    createFakeComfyDir(tmpComfy);
    const inv = buildInventory({ comfyDir: tmpComfy });
    const preset = buildPresetWorkflow('anima-turbo-gguf', {
      hardware: hw11,
      inventory: inv,
      overrides: { hiresEnabled: true, loras: [{ name: 'nono-style-v1.safetensors', strengthModel: 0.6 }] },
    });
    // Both base KSampler (#7) and HiRes KSampler (#9) must share ONE managed LoraLoaderModelOnly node!
    const loraNodes = Object.entries(preset.graph).filter(([, n]) => n.class_type === 'LoraLoaderModelOnly');
    assert.equal(loraNodes.length, 1);
    const loraId = loraNodes[0][0];
    assert.deepEqual(preset.graph['7'].inputs.model, [loraId, 0]);
    assert.deepEqual(preset.graph['9'].inputs.model, [loraId, 0]);

    // SamplerCustomAdvanced -> CFGGuider -> ModelSamplingSD3 -> original LoRA -> UNETLoader
    const customGraph = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'base.safetensors', weight_dtype: 'default' } },
      '2': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: 'orig.safetensors', strength_model: 0.8 } },
      '3': { class_type: 'ModelSamplingSD3', inputs: { model: ['2', 0], shift: 3.0 } },
      '4': { class_type: 'CFGGuider', inputs: { model: ['3', 0], positive: ['10', 0], negative: ['11', 0], cfg: 4.5 } },
      '5': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['12', 0], guider: ['4', 0], sampler: ['13', 0], sigmas: ['14', 0], latent_image: ['15', 0] } },
      '10': { class_type: 'CLIPTextEncode', inputs: { clip: ['20', 0], text: 'hi' } },
      '11': { class_type: 'CLIPTextEncode', inputs: { clip: ['20', 0], text: '' } },
      '20': { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors', type: 'lumina2' } },
      '12': { class_type: 'RandomNoise', inputs: { noise_seed: 1 } },
      '13': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
      '14': { class_type: 'BasicScheduler', inputs: { model: ['3', 0], scheduler: 'simple', steps: 10, denoise: 1.0 } },
      '15': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
      '16': { class_type: 'VAEDecodeTiled', inputs: { samples: ['5', 0], vae: ['21', 0], tile_size: 512, overlap: 64 } },
      '21': { class_type: 'VAELoader', inputs: { vae_name: 'v.safetensors' } },
      '17': { class_type: 'SaveImage', inputs: { images: ['16', 0], filename_prefix: 't' } },
    };
    const tgt = inspectLoraInjectionTarget(customGraph);
    assert.equal(tgt.ok, true);
    assert.equal(tgt.anchorNodeId, '2'); // after original LoRA, BEFORE ModelSamplingSD3 (#3)!
    const spliced = applyLorasToGraph(customGraph, [{ name: 'ext.safetensors', strengthModel: 0.55 }]);
    assert.equal(spliced.ok, true);
    // Original LoRA #2 preserved!
    assert.equal(spliced.graph['2'].inputs.lora_name, 'orig.safetensors');
    const newLoraId = spliced.managedLoraNodeIds[0];
    // New LoRA is downstream of #2 and upstream of ModelSamplingSD3 (#3)
    assert.deepEqual(spliced.graph[newLoraId].inputs.model, ['2', 0]);
    assert.deepEqual(spliced.graph['3'].inputs.model, [newLoraId, 0]);

    // Ambiguous dual-base-model graph MUST refuse auto-rewiring
    const dualBaseGraph = {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'base1.safetensors' } },
      '2': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'refiner.safetensors' } },
      '3': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['1', 1], negative: ['1', 1], latent_image: ['1', 0] } },
      '4': { class_type: 'KSampler', inputs: { model: ['2', 0], positive: ['2', 1], negative: ['2', 1], latent_image: ['3', 0] } },
      '5': { class_type: 'SaveImage', inputs: { images: ['4', 0], filename_prefix: 'x' } },
    };
    const ambig = applyLorasToGraph(dualBaseGraph, [{ name: 'ext.safetensors', strengthModel: 0.5 }]);
    assert.equal(ambig.ok, false);
    assert.equal(ambig.ambiguous, true);
  } finally {
    fs.rmSync(tmpComfy, { recursive: true, force: true });
  }
});

test('security checks: loopback URL, redirect:error, trusted node allowlist, dangerous nodes, external LoRA import guards, 11G adaptation', async () => {
  assert.throws(() => validateComfyUrl('http://192.168.1.5:8188'));
  assert.throws(() => validateComfyUrl('http://user:pass@127.0.0.1:8188'));
  assert.equal(validateComfyUrl('http://127.0.0.1:8188/'), 'http://127.0.0.1:8188');

  let seenRedirect = '';
  const mockClient = createComfyClient({
    baseUrl: 'http://127.0.0.1:8188',
    fetchImpl: async (_url, init) => {
      seenRedirect = init.redirect;
      return { ok: true, status: 200, text: async () => '{"queue_running":[["q1"]],"queue_pending":[]}' };
    },
  });
  const freeSkipped = await mockClient.freeMemory({ onlyIfQueueIdle: true });
  assert.equal(seenRedirect, 'error');
  assert.equal(freeSkipped.skipped, true);

  // Trusted allowlist & dangerous node blocking
  const untrustedGraph = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'a.safetensors' } },
    '2': { class_type: 'SomeThirdPartyCustomNode', inputs: {} },
    '3': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'x' } },
  };
  const vUntrusted = validateWorkflowGraph(untrustedGraph, { allowUntrustedNodes: false });
  assert.equal(vUntrusted.executable, false);
  assert.equal(vUntrusted.requiresUserTrust, true);

  const dangerousGraph = {
    '1': { class_type: 'PythonExecScriptNode', inputs: { code: 'import os' } },
    '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'x' } },
  };
  const vDanger = validateWorkflowGraph(dangerousGraph, { allowUntrustedNodes: true });
  assert.equal(vDanger.valid, false);
  assert.equal(vDanger.blockedNodes.length, 1);

  // External LoRA import validation
  const tmpComfy = makeTempDir('comfy-lora-');
  const tmpSrc = makeTempDir('src-lora-');
  const tmpData = makeTempDir('data-lora-');
  try {
    createFakeComfyDir(tmpComfy);
    const validLora = path.join(tmpSrc, 'style_test.safetensors');
    fs.writeFileSync(validLora, makeValidSafetensorsBuffer());
    const badExt = path.join(tmpSrc, 'evil.ckpt');
    fs.writeFileSync(badExt, makeValidSafetensorsBuffer());
    const corruptSt = path.join(tmpSrc, 'corrupt.safetensors');
    fs.writeFileSync(corruptSt, Buffer.from('not-a-safetensors-file-at-all'));

    assert.throws(() => validateSafetensorsBuffer(Buffer.from('bad')));
    assert.throws(() => importExternalLora({ comfyDir: tmpComfy, sourcePath: badExt, dataDir: tmpData }), /safetensors/);
    assert.throws(() => importExternalLora({ comfyDir: tmpComfy, sourcePath: corruptSt, dataDir: tmpData }), /safetensors/);
    assert.throws(() => importExternalLora({ comfyDir: tmpComfy, sourcePath: validLora, subdir: '../../etc', dataDir: tmpData }), /上级跳转/);

    const imported = importExternalLora({
      comfyDir: tmpComfy,
      sourcePath: validLora,
      meta: { triggerWords: 'soft_art', recommendedStrength: 0.65, family: 'anima' },
      dataDir: tmpData,
    });
    assert.equal(imported.relativePath, 'agentchat-external/style_test.safetensors');
    assert.ok(fs.existsSync(path.join(tmpComfy, 'models', 'loras', 'agentchat-external', 'style_test.safetensors')));

    const inv = buildInventory({ comfyDir: tmpComfy });
    const listed = listLoras({ inventory: inv, dataDir: tmpData, query: 'soft_art' });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].recommendedStrength, 0.65);

    // 11G Turing raw graph adaptation
    const rawGraph = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'anima-turbo-v1.1.safetensors', weight_dtype: 'fp8_e4m3fn' } },
      '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_06b_base.safetensors', type: 'lumina2', device: 'default' } },
      '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
      '4': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1536, batch_size: 1 } },
      '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'pos' } },
      '6': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'neg' } },
      '7': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['4', 0], steps: 12, cfg: 4.5, seed: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
      '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
      '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'x' } },
    };
    const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 3000, canCpuOffload: true, arch: detectGpuArchFlags('RTX 2080 Ti') };
    const adapted = adaptWorkflowForHardware({ mode: 'raw', rawGraph }, hw11, inv);
    assert.equal(adapted.workflow.graph['1'].class_type, 'UnetLoaderGGUF');
    assert.equal(adapted.workflow.graph['1'].inputs.unet_name, 'anima-turbo-v1.1-Q8_0.gguf');
    assert.equal(adapted.workflow.graph['8'].class_type, 'VAEDecodeTiled');
    assert.equal(adapted.workflow.graph['2'].inputs.device, 'cpu');
  } finally {
    fs.rmSync(tmpComfy, { recursive: true, force: true });
    fs.rmSync(tmpSrc, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('authorization guard blocks comfyWorkflowId bypass, readonly mutations, co-commanders, and redacts host paths for remote viewers', () => {
  // Leftover comfyWorkflowId with comfyStudioEnabled: false MUST be denied
  const bypassCheck = authorizeComfyAccess({
    room: { comfyStudioEnabled: false, comfyWorkflowId: 'cwf_stale123' },
    isLocal: true,
    permissionMode: 'full',
    actionType: 'read',
    source: 'collab',
  });
  assert.equal(bypassCheck.ok, false);

  // Readonly allows read, denies mutate_workflow & run_gpu
  assert.equal(authorizeComfyAccess({
    room: { comfyStudioEnabled: true },
    isLocal: true,
    permissionMode: 'readonly',
    actionType: 'read',
    source: 'collab',
  }).ok, true);
  assert.equal(authorizeComfyAccess({
    room: { comfyStudioEnabled: true },
    isLocal: true,
    permissionMode: 'readonly',
    actionType: 'mutate_workflow',
    source: 'collab',
  }).ok, false);

  // Co-commander & relay denied
  assert.equal(authorizeComfyAccess({
    room: { comfyStudioEnabled: true },
    isLocal: true,
    triggeredBy: { role: 'co-commander' },
    actionType: 'read',
    source: 'collab',
  }).ok, false);
  assert.equal(authorizeComfyAccess({
    isLocal: false,
    actionType: 'run_gpu',
    source: 'http',
  }).ok, false);

  // Path & token redaction
  const redacted = sanitizeWorkflowForViewer({
    id: 'cwf_1',
    ownerId: 'u1',
    mode: 'preset',
    name: 'test',
    description: 'Loaded from D:\\deepseek\\comfyui with sk-secret123456789012',
    params: { positive: 'D:\\secret\\prompt.txt' },
    graph: { '1': { class_type: 'Note', inputs: { text: 'D:\\deepseek\\comfyui\\models' } } },
  }, { isLocal: false, comfyDir: 'D:\\deepseek\\comfyui' });
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes('D:\\deepseek\\comfyui'), false);
  assert.equal(serialized.includes('sk-secret123456789012'), false);
  assert.equal(serialized.includes('[HOST_COMFY_DIR]'), true);
});

test('studio manager job queue handles OOM degradation retry and Collab tool loop executes end-to-end', async (t) => {
  const tmpData = makeTempDir('comfy-mgr-data-');
  const tmpComfy = makeTempDir('comfy-mgr-dir-');
  const tmpWs = makeTempDir('comfy-mgr-ws-');
  createFakeComfyDir(tmpComfy);
  const mockComfy = await startMockComfyServer({ failFirstWithOom: true });

  try {
    const manager = managedStudio(t, {
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      hardwareProfiler: async () => ({
        gpuName: 'NVIDIA GeForce RTX 2080 Ti',
        vramTotalMB: 11264,
        vramFreeMB: 3000,
        ramTotalMB: 32768,
        vramTier: 'mid_vram',
        vramTierLabel: '10~12GB 显存（含 11G）',
        arch: detectGpuArchFlags('RTX 2080 Ti'),
        vramContention: true,
        canCpuOffload: true,
        warnings: [],
      }),
    });

    // Point manager to our mock ComfyUI port via local PUT /config
    let configResp;
    await manager.handleRoute(
      { method: 'PUT', headers: {} },
      { writeHead() {}, end(s) { configResp = JSON.parse(s); } },
      new URL('http://127.0.0.1/api/collab/comfy/config'),
      'owner1',
      { json: (_r, _c, d) => { configResp = d; }, body: async () => ({ comfyUrl: mockComfy.baseUrl, comfyDir: tmpComfy }), isLocal: true },
    );
    assert.equal(configResp.ok, true);

    // Run through Collab Studio runOpenAiToolLoop using extraTools!
    const room = { id: 'room_1', ownerId: 'owner1', comfyStudioEnabled: true, comfyWorkflowId: '' };
    const extraTools = manager.createCollabComfyTools({
      ownerId: 'owner1',
      room,
      isLocal: true,
      permissionMode: 'workspace',
      onBindWorkflow: (wid) => { room.comfyWorkflowId = wid; },
    });

    let step = 0;
    const toolSequence = [
      { id: 'c1', function: { name: 'comfy_inspect_env', arguments: JSON.stringify({ style: 'anime' }) } },
      { id: 'c2', function: { name: 'comfy_create_from_preset', arguments: JSON.stringify({ presetId: 'anima-turbo-gguf', name: 'Anima 11G Test', overrides: { tiledVae: false, hiresEnabled: true } }) } },
      { id: 'c3', function: { name: 'comfy_manage_loras', arguments: JSON.stringify({ action: 'add', loraName: 'nono-style-v1.safetensors', strength: 0.6 }) } },
      { id: 'c4', function: { name: 'comfy_run_workflow', arguments: JSON.stringify({ wait: true, timeoutSec: 30 }) } },
    ];

    const loopRes = await runOpenAiToolLoop({
      invokeModel: async (_msgs, opts) => {
        // Verify comfy_* tools were exposed cleanly
        assert.ok(opts.tools.some((t) => t.function.name === 'comfy_run_workflow'));
        if (step < toolSequence.length) {
          const tc = toolSequence[step];
          step += 1;
          return { text: '', toolCalls: [tc], promptTokens: 100, completionTokens: 20 };
        }
        return { text: '已完成 Anima 工作流配装、挂载 LoRA 并通过 OOM 自动降档成功出图。', toolCalls: null, promptTokens: 120, completionTokens: 30 };
      },
      systemPrompt: '你是 ComfyUI 创作架构师。',
      userPrompt: '帮我创建一个 11G Anima 工作流，挂上 nono-style LoRA 并试跑一张。',
      workspaceDir: tmpWs,
      permissionMode: 'workspace',
      extraTools,
    });

    assert.match(loopRes.text, /已完成/);
    assert.ok(room.comfyWorkflowId);

    const stats = mockComfy.getStats();
    // Attempt 1 failed with OOM on VAEDecode -> /free called -> degraded to VAEDecodeTiled -> Attempt 2 succeeded!
    assert.equal(stats.promptSeq, 2);
    assert.ok(stats.freeCalls >= 1);
    assert.equal(stats.submittedGraphs[1]['10'].class_type, 'VAEDecodeTiled');
  } finally {
    await mockComfy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

async function callManagerRoute(manager, {
  method = 'GET',
  pathname = '/api/collab/comfy/bootstrap',
  ownerId = 'owner1',
  isLocal = true,
  bodyObj = undefined,
  headers = {},
} = {}) {
  let status = 200;
  let respHeaders = {};
  let raw = Buffer.alloc(0);
  const res = {
    writeHead(code, hdrs = {}) {
      status = code;
      respHeaders = hdrs;
    },
    write(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      raw = Buffer.concat([raw, buf]);
    },
    end(chunk) {
      if (chunk !== undefined) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        raw = Buffer.concat([raw, buf]);
      }
    },
  };
  const req = { method, headers: { ...headers }, on() {} };
  await manager.handleRoute(
    req,
    res,
    new URL(`http://127.0.0.1${pathname}`),
    ownerId,
    {
      isLocal,
      json: (_r, code, obj) => {
        status = code;
        respHeaders = { 'content-type': 'application/json' };
        raw = Buffer.from(JSON.stringify(obj), 'utf8');
      },
      body: async () => bodyObj ?? {},
    },
  );
  const text = raw.toString('utf8');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status, headers: respHeaders, body: parsed, text, raw };
}

function makeMinimalCustomNodeGraph({ customClass = 'SomeThirdPartyCustomNode', flag = 'v1' } = {}) {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'pos' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: '' } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], steps: 8, cfg: 5, seed: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 't' } },
    '8': { class_type: customClass, inputs: { flag } },
  };
}

test('Stage 3 P0-1: trust authorization binds to content hash, invalidates on edit/reimport, and never bypasses dangerous nodes', async (t) => {
  const tmpData = makeTempDir('comfy-trust-data-');
  const tmpComfy = makeTempDir('comfy-trust-dir-');
  createFakeComfyDir(tmpComfy);
  const mockComfy = await startMockComfyServer({ includeCustomNodes: true });

  try {
    const manager = managedStudio(t, {
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
    });
    const cfg = await callManagerRoute(manager, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      bodyObj: { comfyUrl: mockComfy.baseUrl, comfyDir: tmpComfy },
    });
    assert.equal(cfg.status, 200);

    // 1. Import graph with non-allowlisted custom node -> blocks auto-run
    const imp = await callManagerRoute(manager, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/import-json',
      bodyObj: { name: 'Custom Node Flow', rawGraph: makeMinimalCustomNodeGraph({ flag: 'v1' }), autoAdapt: false },
    });
    assert.equal(imp.status, 201);
    const wfId = imp.body.workflow.id;
    assert.equal(imp.body.validation.requiresUserTrust, true);
    assert.equal(imp.body.validation.executable, false);

    const runBlocked = await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfId}/run`,
      bodyObj: {},
    });
    assert.equal(runBlocked.status, 400);

    // 2. Local human trust binds trustedGraphHash and allows run
    const trusted = await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfId}/trust`,
      bodyObj: { confirmTrust: true },
    });
    assert.equal(trusted.status, 200);
    assert.equal(trusted.body.workflow.allowUntrustedNodes, true);
    assert.equal(trusted.body.validation.executable, true);

    const diskWfs1 = JSON.parse(fs.readFileSync(path.join(tmpData, 'comfy-studio', 'workflows.json'), 'utf8'));
    const wfDisk1 = diskWfs1.find((w) => w.id === wfId);
    assert.ok(wfDisk1.trustedGraphHash);
    assert.equal(wfDisk1.trustedGraphHash, computeWorkflowTrustFingerprint(wfDisk1.graph));

    const runOk = await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfId}/run`,
      bodyObj: {},
    });
    assert.equal(runOk.status, 202, runOk.body.error);
    const doneJob = await manager.waitForJob('owner1', runOk.body.job.id, { timeoutMs: 10000 });
    assert.equal(doneJob.status, 'completed');

    // 3. Node patch immediately invalidates trust & blocks next run
    const patched = await callManagerRoute(manager, {
      method: 'PATCH',
      pathname: `/api/collab/comfy/workflows/${wfId}`,
      bodyObj: { nodePatches: [{ nodeId: '8', inputs: { flag: 'v2-tampered' } }] },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.workflow.allowUntrustedNodes, false);
    assert.equal(patched.body.validation.requiresUserTrust, true);
    assert.equal(patched.body.validation.executable, false);
    const diskWfs2 = JSON.parse(fs.readFileSync(path.join(tmpData, 'comfy-studio', 'workflows.json'), 'utf8'));
    assert.equal(diskWfs2.find((w) => w.id === wfId).trustedGraphHash, '');

    const runAfterPatch = await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfId}/run`,
      bodyObj: {},
    });
    assert.equal(runAfterPatch.status, 400);

    // 4. Re-trust then re-import rawGraph -> trust invalidated again
    await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfId}/trust`,
      bodyObj: { confirmTrust: true },
    });
    const reimported = await callManagerRoute(manager, {
      method: 'PATCH',
      pathname: `/api/collab/comfy/workflows/${wfId}`,
      bodyObj: { rawGraph: makeMinimalCustomNodeGraph({ flag: 'v3-reimport' }) },
    });
    assert.equal(reimported.status, 200);
    assert.equal(reimported.body.workflow.allowUntrustedNodes, false);
    assert.equal(reimported.body.validation.requiresUserTrust, true);

    // 5. Dangerous node cannot be bypassed even after POST /trust
    const impDanger = await callManagerRoute(manager, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/import-json',
      bodyObj: { name: 'Dangerous Flow', rawGraph: makeMinimalCustomNodeGraph({ customClass: 'PythonExecScriptNode' }), autoAdapt: false },
    });
    assert.equal(impDanger.status, 201);
    const dangerId = impDanger.body.workflow.id;
    const trustDanger = await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${dangerId}/trust`,
      bodyObj: { confirmTrust: true },
    });
    assert.equal(trustDanger.status, 200);
    assert.equal(trustDanger.body.validation.blockedNodes.length, 1);
    assert.equal(trustDanger.body.validation.executable, false);
    const runDanger = await callManagerRoute(manager, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${dangerId}/run`,
      bodyObj: {},
    });
    assert.equal(runDanger.status, 400);
  } finally {
    await mockComfy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('Stage 3 P0-2: mid-turn room disable, live permissionMode readonly downgrade, and cross-owner resource isolation', async (t) => {
  const tmpData = makeTempDir('comfy-iso-data-');
  const tmpComfy = makeTempDir('comfy-iso-dir-');
  createFakeComfyDir(tmpComfy);
  const mockComfy = await startMockComfyServer();

  try {
    const manager = managedStudio(t, {
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
    });
    await callManagerRoute(manager, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      ownerId: 'owner1',
      bodyObj: { comfyUrl: mockComfy.baseUrl, comfyDir: tmpComfy },
    });

    let livePermMode = 'workspace';
    const room = { id: 'room_dyn', ownerId: 'owner1', comfyStudioEnabled: true, comfyWorkflowId: '' };
    const tools = manager.createCollabComfyTools({
      ownerId: 'owner1',
      room,
      isLocal: true,
      permissionMode: () => livePermMode,
      onBindWorkflow: (id) => { room.comfyWorkflowId = id; },
    });
    const execTool = async (name, args = {}) => {
      const rawOut = await tools.execute(name, args);
      if (typeof rawOut === 'string' && rawOut.startsWith('错误：')) {
        return { ok: false, error: rawOut };
      }
      return { ok: true, ...JSON.parse(rawOut) };
    };

    const created = await execTool('comfy_create_from_preset', { presetId: 'anima-turbo-gguf', name: 'Iso Flow' });
    assert.equal(created.ok, true);
    const wfId = created.workflow.id;

    // Flip live permissionMode -> readonly mid-turn
    livePermMode = 'readonly';
    assert.equal((await execTool('comfy_get_workflow', { workflowId: wfId })).ok, true);
    assert.equal((await execTool('comfy_patch_workflow', { workflowId: wfId, positive: 'new prompt' })).ok, false);
    assert.equal((await execTool('comfy_run_workflow', { workflowId: wfId, wait: true })).ok, false);

    // Flip room.comfyStudioEnabled -> false mid-turn (even with workspace permission)
    livePermMode = 'workspace';
    room.comfyStudioEnabled = false;
    assert.equal((await execTool('comfy_inspect_env', {})).ok, false);
    assert.equal((await execTool('comfy_get_workflow', { workflowId: wfId })).ok, false);

    // Re-enable to produce an output & verify cross-owner HTTP isolation
    room.comfyStudioEnabled = true;
    const ran = await execTool('comfy_run_workflow', { workflowId: wfId, wait: true, timeoutSec: 15 });
    assert.equal(ran.ok, true);
    const jobId = ran.job.id;
    const outFile = ran.job.outputs[0].filename;
    assert.ok(outFile);

    const listWf2 = await callManagerRoute(manager, { method: 'GET', pathname: '/api/collab/comfy/workflows', ownerId: 'owner2' });
    assert.equal(listWf2.status, 200);
    assert.equal(listWf2.body.workflows.length, 0);

    const listJobs2 = await callManagerRoute(manager, { method: 'GET', pathname: '/api/collab/comfy/jobs', ownerId: 'owner2' });
    assert.equal(listJobs2.status, 200);
    assert.equal(listJobs2.body.jobs.length, 0);

    const getWf2 = await callManagerRoute(manager, { method: 'GET', pathname: `/api/collab/comfy/workflows/${wfId}`, ownerId: 'owner2' });
    assert.equal(getWf2.status, 404);

    const getJob2 = await callManagerRoute(manager, { method: 'GET', pathname: `/api/collab/comfy/jobs/${jobId}`, ownerId: 'owner2' });
    assert.equal(getJob2.status, 404);

    const getSse2 = await callManagerRoute(manager, { method: 'GET', pathname: `/api/collab/comfy/jobs/${jobId}/events`, ownerId: 'owner2' });
    assert.equal(getSse2.status, 404);

    const getOut2 = await callManagerRoute(manager, { method: 'GET', pathname: `/api/collab/comfy/outputs/${outFile}`, ownerId: 'owner2' });
    assert.equal(getOut2.status, 404);
  } finally {
    await mockComfy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('Stage 3 P0-3: WS disconnect after queued prompt recovers output without duplicate POST /prompt, and skips /free when external queue is busy', async (t) => {
  const tmpData = makeTempDir('comfy-rec-data-');
  const tmpComfy = makeTempDir('comfy-rec-dir-');
  createFakeComfyDir(tmpComfy);
  const mockDrop = await startMockComfyServer({ dropWsAfterQueued: true });
  const mockBusy = await startMockComfyServer({ failFirstWithOom: true, nonEmptyQueue: true });

  try {
    // Part A: WS disconnect right after prompt queued
    const mgrA = managedStudio(t, { dataDir: tmpData, detectComfyDirFn: () => tmpComfy });
    await callManagerRoute(mgrA, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      bodyObj: { comfyUrl: mockDrop.baseUrl, comfyDir: tmpComfy },
    });
    const wfA = await callManagerRoute(mgrA, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/from-preset',
      bodyObj: { presetId: 'anima-turbo-gguf', name: 'WS Recovery Flow' },
    });
    const runA = await callManagerRoute(mgrA, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfA.body.workflow.id}/run`,
      bodyObj: {},
    });
    assert.equal(runA.status, 202);
    const doneA = await mgrA.waitForJob('owner1', runA.body.job.id, { timeoutMs: 10000 });
    assert.equal(doneA.status, 'completed');
    assert.equal(doneA.outputs.length, 1);
    assert.equal(mockDrop.getStats().promptSeq, 1);

    // Part B: OOM retry skips /free when external ComfyUI queue has pending/running items
    const tmpDataB = makeTempDir('comfy-busy-data-');
    try {
      const mgrB = managedStudio(t, {
        dataDir: tmpDataB,
        detectComfyDirFn: () => tmpComfy,
        hardwareProfiler: async () => ({
          gpuName: 'NVIDIA GeForce RTX 2080 Ti',
          vramTotalMB: 11264,
          vramFreeMB: 2500,
          ramTotalMB: 32768,
          vramTier: 'mid_vram',
          arch: detectGpuArchFlags('RTX 2080 Ti'),
          vramContention: true,
          canCpuOffload: true,
          warnings: [],
        }),
      });
      await callManagerRoute(mgrB, {
        method: 'PUT',
        pathname: '/api/collab/comfy/config',
        bodyObj: { comfyUrl: mockBusy.baseUrl, comfyDir: tmpComfy, autoFreeVramBeforeRun: true },
      });
      const wfB = await callManagerRoute(mgrB, {
        method: 'POST',
        pathname: '/api/collab/comfy/workflows/from-preset',
        bodyObj: { presetId: 'anima-turbo-gguf', name: 'Busy Queue Flow', overrides: { tiledVae: false, hiresEnabled: false } },
      });
      const runB = await callManagerRoute(mgrB, {
        method: 'POST',
        pathname: `/api/collab/comfy/workflows/${wfB.body.workflow.id}/run`,
        bodyObj: {},
      });
      const doneB = await mgrB.waitForJob('owner1', runB.body.job.id, { timeoutMs: 10000 });
      assert.equal(doneB.status, 'completed');
      assert.equal(mockBusy.getStats().promptSeq, 2);
      assert.equal(mockBusy.getStats().freeCalls, 0);
    } finally {
      await removeStudioFixture(tmpDataB);
    }
  } finally {
    await mockDrop.close();
    await mockBusy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('Stage 3 P1: forged _meta.agentchatManagedLora stripped, truncated safetensors rejected, and 3x OOM caps cumulatively without mutating stored workflow', async (t) => {
  const tmpData = makeTempDir('comfy-p1-data-');
  const tmpComfy = makeTempDir('comfy-p1-dir-');
  createFakeComfyDir(tmpComfy);
  const mockOom3 = await startMockComfyServer({ oomCount: 3 });

  try {
    // 1. Forged _meta.agentchatManagedLora must be stripped on import & original LoRA node preserved
    const forgedGraph = {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } },
      '2': {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: ['1', 0], lora_name: 'nono-style-v1.safetensors', strength_model: 0.7 },
        _meta: { title: '原作者 LoRA', agentchatManagedLora: true },
      },
      '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'pos' } },
      '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: '' } },
      '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
      '6': { class_type: 'KSampler', inputs: { model: ['2', 0], positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0], steps: 8, cfg: 5, seed: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
      '7': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
      '8': { class_type: 'SaveImage', inputs: { images: ['7', 0], filename_prefix: 't' } },
    };
    const sanitized = sanitizeImportedGraphMeta(forgedGraph);
    assert.equal(sanitized['2']._meta.agentchatManagedLora, undefined);

    // 2. Truncated tensor data_offsets & empty-tensor safetensors validation (buffer + file)
    const truncatedBuf = makeValidSafetensorsBuffer({
      __metadata__: { format: 'pt' },
      weight: { dtype: 'F16', shape: [100, 100], data_offsets: [0, 99999] },
    });
    const emptyTensorBuf = makeValidSafetensorsBuffer({ __metadata__: { format: 'pt' } });
    assert.throws(() => validateSafetensorsBuffer(truncatedBuf), /截断|边界/);
    assert.throws(() => validateSafetensorsBuffer(emptyTensorBuf), /张量/);
    const truncPath = path.join(tmpData, 'trunc.safetensors');
    const emptyPath = path.join(tmpData, 'empty.safetensors');
    fs.mkdirSync(tmpData, { recursive: true });
    fs.writeFileSync(truncPath, truncatedBuf);
    fs.writeFileSync(emptyPath, emptyTensorBuf);
    assert.throws(() => validateSafetensorsFile(truncPath), /截断|边界/);
    assert.throws(() => validateSafetensorsFile(emptyPath), /张量/);

    // Manager integration for forged _meta + 3x OOM cap
    const mgr = managedStudio(t, { dataDir: tmpData, detectComfyDirFn: () => tmpComfy });
    await callManagerRoute(mgr, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      bodyObj: { comfyUrl: mockOom3.baseUrl, comfyDir: tmpComfy },
    });

    const impForged = await callManagerRoute(mgr, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/import-json',
      bodyObj: { name: 'Forged Meta Flow', rawGraph: forgedGraph, autoAdapt: false },
    });
    assert.equal(impForged.status, 201);
    const attached = await callManagerRoute(mgr, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${impForged.body.workflow.id}/loras`,
      bodyObj: { loras: [{ name: 'nono-style-v1.safetensors', strengthModel: 0.4 }] },
    });
    assert.equal(attached.status, 200);
    // Original LoRA node #2 must survive alongside the newly appended managed LoRA node!
    assert.equal(attached.body.workflow.graph['2']?.class_type, 'LoraLoaderModelOnly');
    assert.equal(attached.body.workflow.graph['2']?.inputs?.lora_name, 'nono-style-v1.safetensors');
    const loraNodes = Object.values(attached.body.workflow.graph).filter((n) => n?.class_type === 'LoraLoaderModelOnly');
    assert.equal(loraNodes.length, 2);

    // 3. 3x consecutive OOM: cumulative degradation & maxAttempts=3 cap without mutating stored workflow
    const presetRes = await callManagerRoute(mgr, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/from-preset',
      bodyObj: {
        presetId: 'anima-turbo-gguf',
        name: '3x OOM Cap Test',
        autoAdapt: false,
        overrides: { tiledVae: false, hiresEnabled: true, width: 1024, height: 1536 },
      },
    });
    assert.equal(presetRes.status, 201);
    const wfId = presetRes.body.workflow.id;
    const storedGraphBefore = JSON.stringify(presetRes.body.workflow.graph);

    const runOom = await callManagerRoute(mgr, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfId}/run`,
      bodyObj: {},
    });
    assert.equal(runOom.status, 202);
    const failedJob = await mgr.waitForJob('owner1', runOom.body.job.id, { timeoutMs: 10000 });
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.degradationHistory.length, 2);

    const stats = mockOom3.getStats();
    assert.equal(stats.promptSeq, 3);
    assert.equal(stats.submittedGraphs[0]['10'].class_type, 'VAEDecode');
    assert.equal(stats.submittedGraphs[1]['10'].class_type, 'VAEDecodeTiled');
    // Attempt 3 keeps Tiled VAE, strips HiRes LatentUpscaleBy, and reduces width/height below 1024/1536
    assert.equal(stats.submittedGraphs[2]['10'].class_type, 'VAEDecodeTiled');
    assert.equal(Object.values(stats.submittedGraphs[2]).some((n) => n?.class_type === 'LatentUpscaleBy'), false);
    const latent3 = Object.values(stats.submittedGraphs[2]).find((n) => n?.class_type === 'EmptySD3LatentImage');
    assert.ok(latent3 && latent3.inputs.width < 1024 && latent3.inputs.height < 1536);

    const wfAfter = await callManagerRoute(mgr, { method: 'GET', pathname: `/api/collab/comfy/workflows/${wfId}` });
    assert.equal(JSON.stringify(wfAfter.body.workflow.graph), storedGraphBefore);
  } finally {
    await mockOom3.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('Stage 4 P0-1: monotonic permission override never bypasses room readonly downgrade, cross-room workflow access is blocked, and solo skipReview cannot bypass comfy auth', async (t) => {
  assert.equal(restrictPermissionMode('readonly', 'workspace'), 'readonly');
  assert.equal(restrictPermissionMode('readonly', 'full'), 'readonly');
  assert.equal(restrictPermissionMode('plan', 'full'), 'plan');
  assert.equal(restrictPermissionMode('workspace', 'readonly'), 'readonly');
  assert.equal(restrictPermissionMode('workspace', 'full'), 'workspace');
  assert.equal(restrictPermissionMode('full', ''), 'full');
  assert.equal(restrictPermissionMode('unknown_mode', 'full'), 'readonly');
  assert.equal(restrictPermissionMode('workspace', 'bogus_override'), 'readonly');

  const tmpData = makeTempDir('comfy-s4p01-data-');
  const tmpComfy = makeTempDir('comfy-s4p01-dir-');
  createFakeComfyDir(tmpComfy);
  const mockComfy = await startMockComfyServer();

  try {
    const manager = managedStudio(t, { dataDir: tmpData, detectComfyDirFn: () => tmpComfy });
    await callManagerRoute(manager, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      bodyObj: { comfyUrl: mockComfy.baseUrl, comfyDir: tmpComfy },
    });

    // Room A & Room B share owner1; simulate executeMember writable override ('workspace')
    const roomA = { id: 'room_A', ownerId: 'owner1', comfyStudioEnabled: true, comfyWorkflowId: '', permissionMode: 'workspace', taskRouting: 'auto' };
    const roomB = { id: 'room_B', ownerId: 'owner1', comfyStudioEnabled: true, comfyWorkflowId: '', permissionMode: 'workspace', taskRouting: 'auto' };
    const roomUnboundFreeWf = await callManagerRoute(manager, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/from-preset',
      bodyObj: { presetId: 'anima-turbo-gguf', name: 'Free Library Flow' },
    });
    const wfFreeId = roomUnboundFreeWf.body.workflow.id;

    // Task router 'solo' path produces skipReview=true, yet comfy auth & scope must enforce independently
    const soloPick = decideTaskRoute({
      room: roomA,
      mode: 'orchestrated',
      tier: 'light',
      effectiveMemberCount: 2,
      lead: { id: 'lead', name: 'Architect', role: 'lead', enabled: true },
      leadCanExecute: true,
      allDoers: [
        { id: 'lead', name: 'Architect', role: 'lead', enabled: true },
        { id: 'w1', name: 'Writer', role: 'worker-light', enabled: true, priority: 6 },
      ],
      canUseTools: () => true,
    });
    assert.equal(soloPick.route, TASK_ROUTES.SOLO);
    assert.equal(soloPick.skipReview, true);

    const allRooms = [roomA, roomB];
    const writableOverride = 'workspace';
    const toolsA = manager.createCollabComfyTools({
      ownerId: 'owner1',
      room: roomA,
      isLocal: true,
      permissionMode: () => restrictPermissionMode(roomA.permissionMode, writableOverride),
      onBindWorkflow: (wid) => { roomA.comfyWorkflowId = wid; },
      isWorkflowBoundToOtherRoom: (wid) => allRooms.some((r) => r.id !== roomA.id && r.comfyWorkflowId === wid),
    });
    const toolsB = manager.createCollabComfyTools({
      ownerId: 'owner1',
      room: roomB,
      isLocal: true,
      permissionMode: () => restrictPermissionMode(roomB.permissionMode, writableOverride),
      onBindWorkflow: (wid) => { roomB.comfyWorkflowId = wid; },
      isWorkflowBoundToOtherRoom: (wid) => allRooms.some((r) => r.id !== roomB.id && r.comfyWorkflowId === wid),
    });
    const execTool = async (tools, name, args = {}) => {
      const out = await tools.execute(name, args);
      return typeof out === 'string' && out.startsWith('错误：') ? { ok: false, error: out } : { ok: true, ...JSON.parse(out) };
    };

    // Room A creates & binds wfA
    const resA = await execTool(toolsA, 'comfy_create_from_preset', { presetId: 'anima-turbo-gguf', name: 'Room A Bound' });
    assert.equal(resA.ok, true);
    const wfA = resA.workflow.id;
    assert.equal(roomA.comfyWorkflowId, wfA);

    // Non-empty writable override ('workspace') MUST still block mutations when roomA downgrades to 'readonly' mid-turn!
    roomA.permissionMode = 'readonly';
    assert.equal((await execTool(toolsA, 'comfy_get_workflow', { workflowId: wfA })).ok, true);
    const patchBlocked = await execTool(toolsA, 'comfy_patch_workflow', { workflowId: wfA, params: { steps: 10 } });
    assert.equal(patchBlocked.ok, false);
    const runBlocked = await execTool(toolsA, 'comfy_run_workflow', { workflowId: wfA, wait: true });
    assert.equal(runBlocked.ok, false);

    // Room A also cannot access unbound Free Library Flow when bound to wfA
    roomA.permissionMode = 'workspace';
    const crossFreeFromA = await execTool(toolsA, 'comfy_get_workflow', { workflowId: wfFreeId });
    assert.equal(crossFreeFromA.ok, false);

    // Room B (same owner1, unbound) MUST NOT see, read, patch, or run Room A's bound workflow wfA!
    const listB = await execTool(toolsB, 'comfy_list_workflows', {});
    assert.equal(listB.ok, true);
    assert.equal(listB.workflows.some((w) => w.id === wfA), false);
    assert.equal(listB.workflows.some((w) => w.id === wfFreeId), true);
    assert.equal((await execTool(toolsB, 'comfy_get_workflow', { workflowId: wfA })).ok, false);
    assert.equal((await execTool(toolsB, 'comfy_patch_workflow', { workflowId: wfA, params: { steps: 8 } })).ok, false);
    assert.equal((await execTool(toolsB, 'comfy_run_workflow', { workflowId: wfA, wait: true })).ok, false);
  } finally {
    await mockComfy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('Stage 4 P0-2 & P1: lost POST /prompt response recovers via client_id history or fails closed without duplicate submit, and autoFreeVramBeforeRun defaults false', async (t) => {
  const tmpDataA = makeTempDir('comfy-s4p02a-data-');
  const tmpDataB = makeTempDir('comfy-s4p02b-data-');
  const tmpComfy = makeTempDir('comfy-s4p02-dir-');
  createFakeComfyDir(tmpComfy);
  const mockRecover = await startMockComfyServer({ dropPromptResponseMode: 'queued_then_complete' });
  const mockLost = await startMockComfyServer({ dropPromptResponseMode: 'lost_unknown' });

  try {
    // 1. Default autoFreeVramBeforeRun must be false for shared ComfyUI safety
    const mgrDefault = managedStudio(t, { dataDir: tmpDataA, detectComfyDirFn: () => tmpComfy });
    assert.equal(mgrDefault.getConfig().autoFreeVramBeforeRun, false);
    const bootDefault = await callManagerRoute(mgrDefault, { method: 'GET', pathname: '/api/collab/comfy/bootstrap' });
    assert.equal(bootDefault.body.config.autoFreeVramBeforeRun, false);

    // 2. POST /prompt response lost AFTER ComfyUI queued & finished -> recovers via /history?max_items=20 + client_id with ZERO resubmit
    await callManagerRoute(mgrDefault, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      bodyObj: { comfyUrl: mockRecover.baseUrl, comfyDir: tmpComfy },
    });
    const wfA = await callManagerRoute(mgrDefault, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/from-preset',
      bodyObj: { presetId: 'anima-turbo-gguf', name: 'Lost HTTP Resp Recover' },
    });
    const runA = await callManagerRoute(mgrDefault, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfA.body.workflow.id}/run`,
      bodyObj: {},
    });
    assert.equal(runA.status, 202);
    const jobA = await mgrDefault.waitForJob('owner1', runA.body.job.id, { timeoutMs: 10000 });
    assert.equal(jobA.status, 'completed');
    assert.equal(jobA.outputs.length, 1);
    assert.equal(mockRecover.getStats().promptSeq, 1);

    // Direct helper check on findPromptInHistory
    const histMatch = findPromptInHistory({
      p99: { prompt: [99, 'p99', {}, { client_id: 'cid_match' }, []], outputs: { o: {} } },
    }, { clientId: 'cid_match' });
    assert.equal(histMatch?.promptId, 'p99');

    // 3. POST /prompt response lost AND absent from both /queue and /history -> fail closed, ZERO duplicate POST /prompt!
    const mgrLost = managedStudio(t, { dataDir: tmpDataB, detectComfyDirFn: () => tmpComfy });
    await callManagerRoute(mgrLost, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      bodyObj: { comfyUrl: mockLost.baseUrl, comfyDir: tmpComfy },
    });
    const wfB = await callManagerRoute(mgrLost, {
      method: 'POST',
      pathname: '/api/collab/comfy/workflows/from-preset',
      bodyObj: { presetId: 'anima-turbo-gguf', name: 'Lost HTTP Resp FailClosed' },
    });
    const runB = await callManagerRoute(mgrLost, {
      method: 'POST',
      pathname: `/api/collab/comfy/workflows/${wfB.body.workflow.id}/run`,
      bodyObj: {},
    });
    assert.equal(runB.status, 202);
    const jobB = await mgrLost.waitForJob('owner1', runB.body.job.id, { timeoutMs: 10000 });
    assert.equal(jobB.status, 'failed');
    assert.match(jobB.error, /避免重复/);
    assert.equal(mockLost.getStats().promptSeq, 1);
  } finally {
    await mockRecover.close();
    await mockLost.close();
    await removeStudioFixture(tmpDataA);
    await removeStudioFixture(tmpDataB);
    await removeStudioFixture(tmpComfy);
  }
});

test('summarizeGraphStages formats VAE/HiRes CFG cleanly and workspace onboarding endpoints enforce local security & redaction', async (t) => {
  // 1. summarizeGraphStages fixes for VAE ('+' bug) & rounded HiRes CFG (2.025 -> 2)
  const animaRes = buildPresetWorkflow('anima-turbo-gguf', {
    overrides: { hiresEnabled: true, cfg: 4.5 },
  });
  const stages = summarizeGraphStages(animaRes.graph);
  const vaeStage = stages.find((s) => s.id === '3');
  assert.equal(vaeStage?.summary, 'qwen_image_vae.safetensors');
  const hiresStage = stages.find((s) => s.id === '9');
  assert.match(String(hiresStage?.summary || ''), /CFG 2\b/);
  assert.doesNotMatch(String(hiresStage?.summary || ''), /2\.025/);

  const dualStages = summarizeGraphStages({
    d1: { class_type: 'DualCLIPLoader', inputs: { clip_name1: 't5xxl.safetensors', clip_name2: 'clip_l.safetensors' } },
  });
  assert.equal(dualStages[0].summary, 't5xxl.safetensors + clip_l.safetensors');

  // 2. Drive discovery & workspace init/redaction
  const tmpData = makeTempDir('comfy-ws-data-');
  const tmpParent = makeTempDir('comfy-ws-parent-');
  const tmpExisting = makeTempDir('comfy-ws-exist-');
  const tmpComfy = makeTempDir('comfy-ws-dir-');
  createFakeComfyDir(tmpComfy);

  try {
    const manager = managedStudio(t, { dataDir: tmpData, detectComfyDirFn: () => tmpComfy });
    const bootInitial = await callManagerRoute(manager, { method: 'GET', pathname: '/api/collab/comfy/bootstrap', isLocal: true });
    assert.equal(bootInitial.body.config.workspaceConfirmed, false);
    assert.equal(bootInitial.body.config.workspaceDir, '');

    // Local vs remote GET /drives
    const drivesLocal = await callManagerRoute(manager, { method: 'GET', pathname: '/api/collab/comfy/drives', isLocal: true });
    assert.equal(drivesLocal.status, 200);
    assert.ok(Array.isArray(drivesLocal.body.drives) && drivesLocal.body.drives.length >= 1);
    assert.ok(drivesLocal.body.drives.some((d) => d.recommended === true));
    assert.equal(typeof drivesLocal.body.drives[0].freeGB, 'number');

    const drivesRemote = await callManagerRoute(manager, { method: 'GET', pathname: '/api/collab/comfy/drives', isLocal: false });
    assert.equal(drivesRemote.status, 403);

    // Remote POST /workspace/init denied
    const initRemote = await callManagerRoute(manager, {
      method: 'POST',
      pathname: '/api/collab/comfy/workspace/init',
      isLocal: false,
      bodyObj: { mode: 'existing', workspaceDir: tmpExisting },
    });
    assert.equal(initRemote.status, 403);

    // Unsafe paths / names rejected with 400
    for (const badBody of [
      { mode: 'create_on_drive', parentDir: tmpParent, folderName: '../evil' },
      { mode: 'create_on_drive', parentDir: tmpParent, folderName: 'foo*bar' },
      { mode: 'existing', workspaceDir: 'C:\\Windows' },
      { mode: 'existing', workspaceDir: 'C:\\' },
      { mode: 'existing', workspaceDir: path.join(tmpParent, 'does-not-exist-999') },
    ]) {
      const badRes = await callManagerRoute(manager, {
        method: 'POST',
        pathname: '/api/collab/comfy/workspace/init',
        isLocal: true,
        bodyObj: badBody,
      });
      assert.equal(badRes.status, 400);
    }

    // Valid create_on_drive creates folder + workflows/outputs/assets & binds getCreativeWorkspaceDir
    const createdRes = await callManagerRoute(manager, {
      method: 'POST',
      pathname: '/api/collab/comfy/workspace/init',
      isLocal: true,
      bodyObj: { mode: 'create_on_drive', parentDir: tmpParent, folderName: 'My-Comfy-Space' },
    });
    assert.equal(createdRes.status, 200);
    const expectedCreated = path.join(tmpParent, 'My-Comfy-Space');
    assert.equal(createdRes.body.workspaceDir, expectedCreated);
    assert.equal(createdRes.body.config.workspaceConfirmed, true);
    assert.ok(fs.existsSync(path.join(expectedCreated, 'workflows')));
    assert.ok(fs.existsSync(path.join(expectedCreated, 'outputs')));
    assert.ok(fs.existsSync(path.join(expectedCreated, 'assets')));
    assert.equal(manager.getCreativeWorkspaceDir('owner1'), expectedCreated);

    // Remote bootstrap redacts workspaceDir
    const bootRemote = await callManagerRoute(manager, { method: 'GET', pathname: '/api/collab/comfy/bootstrap', isLocal: false });
    assert.equal(bootRemote.status, 200);
    assert.equal(bootRemote.body.config.workspaceConfirmed, true);
    assert.equal(bootRemote.body.config.workspaceDir, '[HOST_WORKSPACE_DIR]');

    // Valid existing folder switch
    const existRes = await callManagerRoute(manager, {
      method: 'POST',
      pathname: '/api/collab/comfy/workspace/init',
      isLocal: true,
      bodyObj: { mode: 'existing', workspaceDir: tmpExisting },
    });
    assert.equal(existRes.status, 200);
    assert.equal(manager.getCreativeWorkspaceDir('owner1'), path.resolve(tmpExisting));
  } finally {
    await removeStudioFixture(tmpData);
    fs.rmSync(tmpParent, { recursive: true, force: true });
    fs.rmSync(tmpExisting, { recursive: true, force: true });
    await removeStudioFixture(tmpComfy);
  }
});

test('creative-collab parser, LoRA inventory guard, mixed-risk gating, and P0 auto-apply rules', () => {
  const raw = [
    '已为你把采样步数调高并挂载本机风格 LoRA。',
    '```comfy-action',
    JSON.stringify({
      summary: '调高步数并挂 nono LoRA + 试跑',
      params: { steps: 18, cfg: 4.25, width: 771, badField: 'drop' },
      loras: [
        { action: 'add', name: 'nono-style-v1.safetensors', strength: 0.8 },
        { action: 'add', name: 'fake_nonexistent.safetensors', strength: 0.7 },
      ],
      runWorkflow: true,
    }),
    '```',
  ].join('\n\n');

  const ext = extractComfyActionBlock(raw);
  assert.equal(ext.parseError, false);
  assert.ok(ext.payload);
  assert.doesNotMatch(ext.displayText, /comfy-action/);
  assert.match(ext.displayText, /采样步数/);

  const badExt = extractComfyActionBlock('说明\n```comfy-action\n{not-json}\n```');
  assert.equal(badExt.parseError, true);
  assert.equal(badExt.payload, null);

  const mockWf = {
    id: 'cwf_test1',
    name: 'Anima Test',
    mode: 'preset',
    params: { positive: '1girl', negative: 'bad', width: 1024, height: 1536, steps: 12, cfg: 4.5 },
    loras: [],
    graph: { '7': { class_type: 'KSampler', inputs: { steps: 12 } } },
  };
  const planned = planComfyAction(mockWf, ext.payload, {
    userText: '请挂载 nono LoRA 并试跑',
    inventory: { loras: ['anime/nono-style-v1.safetensors'] },
  });
  // Mixed low + runWorkflow MUST escalate whole action to high risk!
  assert.equal(planned.risk, 'high');
  assert.equal(planned.hasMutation, true);
  assert.equal(planned.hasRun, true);
  assert.equal(planned.patchInput.params.width, 768); // rounded to step 8
  assert.equal(planned.patchInput.params.steps, 18);
  assert.deepEqual(planned.patchInput.loras.map((l) => l.name), ['anime/nono-style-v1.safetensors']);
  assert.ok(planned.ignored.some((x) => x.path === 'params.badField'));
  assert.ok(planned.ignored.some((x) => /fake_nonexistent/.test(x.reason)));

  // graph patch forbids class_type & allowUntrustedNodes
  const graphPlan = planComfyAction(mockWf, {
    nodePatches: [{ nodeId: '7', inputs: { steps: 16, class_type: 'EvilNode', allowUntrustedNodes: true } }],
  });
  assert.equal(graphPlan.risk, 'high');
  assert.equal(graphPlan.patchInput.nodePatches[0].inputs.steps, 16);
  assert.equal('class_type' in graphPlan.patchInput.nodePatches[0].inputs, false);
  assert.equal('allowUntrustedNodes' in graphPlan.patchInput.nodePatches[0].inputs, false);

  // Explicit intent detector
  assert.equal(detectExplicitComfyIntent('把步数改成 16，挂上 nono lora'), true);
  assert.equal(detectExplicitComfyIntent('请问步数改成多少比较好？能看到吗'), false);
  assert.equal(detectExplicitComfyIntent('先别改，如果把步数改成20会怎样'), false);

  // P0 gate checks
  const lowBase = {
    isLocal: true,
    isOwnerInitiated: true,
    comfyStudioEnabled: true,
    hasBoundWorkflow: true,
    permissionMode: 'workspace',
    configMode: 'auto',
    explicitIntent: true,
    hasAttachments: false,
    attachmentTainted: false,
    risk: 'low',
    opCount: 2,
  };
  assert.equal(shouldAutoApplyComfyAction(lowBase).allow, true);
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, isLocal: false }).code, 'NOT_LOCAL');
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, permissionMode: 'readonly' }).code, 'PERMISSION_READONLY');
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, permissionMode: 'plan' }).code, 'PERMISSION_READONLY');
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, risk: 'high' }).code, 'HIGH_RISK');
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, attachmentTainted: true }).code, 'ATTACHMENT_TAINTED');
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, configMode: 'confirm' }).code, 'MODE_CONFIRM');
  assert.equal(shouldAutoApplyComfyAction({ ...lowBase, explicitIntent: false }).code, 'ADVISORY_ONLY');

  // sanitizeComfyActionForViewer strips rawGraph
  const s = sanitizeComfyActionForViewer({ id: 'ca_1', workflowId: 'cwf_1', status: 'applied', hasMutation: true, before: snapshotWorkflowForUndo(mockWf) });
  assert.equal('before' in s, false);
  assert.equal(s.reversible, true);
});

test('workspace mirror isolates owner/room, names outputs by job+sha, blocks symlinks, checks low disk, and locked update detects concurrency conflict', async (t) => {
  const tmpData = makeTempDir('comfy-mir-data-');
  const tmpComfy = makeTempDir('comfy-mir-comfy-');
  const tmpWs = makeTempDir('comfy-mir-ws-');
  createFakeComfyDir(tmpComfy);
  const mockComfy = await startMockComfyServer();
  let simulateLowDisk = false;
  let mirrorDelayDone = false;

  try {
    const rooms = [
      { id: 'room_A', comfyWorkflowId: '', workspaceDir: tmpWs },
      { id: 'room_B', comfyWorkflowId: '', workspaceDir: tmpWs },
    ];
    const manager = managedStudio(t, {
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      resolveWorkflowRoom: (wfId) => rooms.find((r) => r.comfyWorkflowId === wfId) || null,
      statfsFn: async () => {
        // Simulate a disk slower than waitForJob's poll interval.
        if (!mirrorDelayDone) {
          await new Promise(resolve => setTimeout(resolve, 450));
          mirrorDelayDone = true;
        }
        return simulateLowDisk ? { bavail: 100, bsize: 4096 } : { bavail: 50 * 1024 * 1024, bsize: 4096 };
      },
    });
    await callManagerRoute(manager, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      ownerId: 'owner1',
      bodyObj: { comfyUrl: mockComfy.baseUrl, comfyDir: tmpComfy, workspaceDir: tmpWs },
    });

    const userAsset = path.join(tmpWs, 'assets', 'user_keep.txt');
    fs.mkdirSync(path.dirname(userAsset), { recursive: true });
    fs.writeFileSync(userAsset, 'DO_NOT_TOUCH');

    const { workflow: wfA } = await manager.createWorkflowFromPreset('owner1', { presetId: 'anima-turbo-gguf', name: 'RoomA Flow' });
    const { workflow: wfB } = await manager.createWorkflowFromPreset('owner1', { presetId: 'sdxl-anime', name: 'RoomB Flow' });
    rooms[0].comfyWorkflowId = wfA.id;
    rooms[1].comfyWorkflowId = wfB.id;

    // Mirror both rooms into scoped dirs and verify isolation + read-only watermark
    const mA = await manager.syncWorkspaceMirror('owner1', { workflowId: wfA.id, roomId: 'room_A', workspaceDir: tmpWs });
    const mB = await manager.syncWorkspaceMirror('owner1', { workflowId: wfB.id, roomId: 'room_B', workspaceDir: tmpWs });
    assert.equal(mA.ok, true);
    assert.equal(mB.ok, true);
    const activeA = JSON.parse(fs.readFileSync(path.join(tmpWs, 'workflows', 'owner1', 'room_A', 'active-workflow.json'), 'utf8'));
    const activeB = JSON.parse(fs.readFileSync(path.join(tmpWs, 'workflows', 'owner1', 'room_B', 'active-workflow.json'), 'utf8'));
    assert.equal(activeA.activeWorkflowId, wfA.id);
    assert.equal(activeB.activeWorkflowId, wfB.id);
    assert.equal(activeA.mirrorReadOnly, true);
    assert.equal(fs.readFileSync(userAsset, 'utf8'), 'DO_NOT_TOUCH');

    // Run job for wfA -> mirrors output with <jobId>-1-<sha8>.png
    const job = await manager.enqueueJob('owner1', wfA.id);
    const doneJob = await manager.waitForJob('owner1', job.id, { timeoutMs: 10000 });
    assert.equal(doneJob.status, 'completed');
    assert.equal(mirrorDelayDone, true, 'waitForJob resolved before room output synchronization');
    const outDirA = path.join(tmpWs, 'outputs', 'owner1', 'room_A');
    const outFilesA = fs.readdirSync(outDirA);
    assert.equal(outFilesA.length, 1);
    assert.match(outFilesA[0], new RegExp(`^${job.id}-1-[a-f0-9]{8}\\.png$`));

    // Low disk guard skips copying new job outputs without failing job
    simulateLowDisk = true;
    const job2 = await manager.enqueueJob('owner1', wfB.id);
    const doneJob2 = await manager.waitForJob('owner1', job2.id, { timeoutMs: 10000 });
    assert.equal(doneJob2.status, 'completed');
    const mB2 = await manager.syncWorkspaceMirror('owner1', { workflowId: wfB.id, roomId: 'room_B', workspaceDir: tmpWs });
    assert.match(mB2.mirrorSkippedReason || '', /可用空间不足/);
    simulateLowDisk = false;

    // Context snapshot full + compact + remote redaction
    const fullCtx = await manager.buildCreativeContextSnapshot('owner1', wfA.id, { isLocal: true, compact: false, userMessage: '有哪些 LoRA？', roomId: 'room_A', workspaceDir: tmpWs });
    assert.equal(fullCtx.baseHash, computeWorkflowActionHash(wfA));
    assert.match(fullCtx.promptText, /nono-style-v1\.safetensors/);
    const remoteCtx = await manager.buildCreativeContextSnapshot('owner1', wfA.id, { isLocal: false, compact: true, roomId: 'room_A', workspaceDir: tmpWs });
    assert.equal(remoteCtx.promptText.includes(tmpComfy), false);

    // Locked concurrency check + undo restore
    const startRev = wfA.revision;
    const startHash = computeWorkflowActionHash(wfA);
    const snapStart = snapshotWorkflowForUndo(wfA);
    const applied1 = await manager.applyComfyActionWithLock('owner1', wfA.id, {
      expectedRevision: startRev,
      expectedBaseHash: startHash,
      turnStartSnapshot: snapStart,
      patchInput: { params: { steps: 16 } },
      roomId: 'room_A',
      workspaceDir: tmpWs,
    });
    assert.equal(applied1.ok, true);
    assert.equal(applied1.afterRevision, startRev + 1);

    // Concurrent stale attempt with old revision MUST conflict with diff
    const staleTry = await manager.applyComfyActionWithLock('owner1', wfA.id, {
      expectedRevision: startRev,
      expectedBaseHash: startHash,
      turnStartSnapshot: snapStart,
      patchInput: { params: { steps: 20 } },
    });
    assert.equal(staleTry.ok, false);
    assert.equal(staleTry.conflict, true);
    assert.ok(staleTry.conflictDiff.some((d) => /步数/.test(d)));

    // Restore back to snapStart
    const restored = await manager.restoreWorkflowWithLock('owner1', wfA.id, {
      expectedRevision: applied1.afterRevision,
      expectedAfterHash: applied1.afterHash,
      beforeSnap: snapStart,
      roomId: 'room_A',
      workspaceDir: tmpWs,
    });
    assert.equal(restored.ok, true);
    assert.equal(manager.findOwnerWorkflow('owner1', wfA.id).params.steps, 12);

    // Symlink/junction rejection inside mirror path
    const symRoomDir = path.join(tmpWs, 'workflows', 'owner1', 'room_SYM');
    const outsideDir = makeTempDir('comfy-outside-');
    try {
      let symCreated = false;
      try {
        fs.symlinkSync(outsideDir, symRoomDir, process.platform === 'win32' ? 'junction' : 'dir');
        symCreated = true;
      } catch { /* ignore if unprivileged symlink unsupported */ }
      if (symCreated) {
        const mSym = await manager.syncWorkspaceMirror('owner1', { workflowId: wfA.id, roomId: 'room_SYM', workspaceDir: tmpWs });
        assert.equal(mSym.ok, false);
        assert.equal(fs.existsSync(path.join(outsideDir, 'active-workflow.json')), false);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    await mockComfy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Stage 3 hardening: approval-wait race, disjoint workspace sibling allocation, restart crash idempotency, mirror unbind cleanup and safe quota eviction', async (t) => {
  const tmpData = makeTempDir('comfy-s3h-data-');
  const tmpComfy = makeTempDir('comfy-s3h-comfy-');
  const tmpWs = makeTempDir('comfy-s3h-ws-');
  createFakeComfyDir(tmpComfy);
  const mockComfy = await startMockComfyServer();
  let extraSiblingParent = '';

  try {
    // 1. Disjoint path overlap & automatic sibling directory allocation (P0-2)
    assert.equal(doWorkspacePathsOverlap(tmpWs, tmpWs), true);
    assert.equal(doWorkspacePathsOverlap(tmpWs, path.join(tmpWs, 'nested', 'sub')), true);
    assert.equal(doWorkspacePathsOverlap(path.join(tmpWs, 'sub'), tmpWs), true);
    assert.equal(doWorkspacePathsOverlap(tmpWs, `${tmpWs}-other`), false);

    // Tight mirror quota (120 bytes) so we can deterministically test user-file preservation under eviction
    const manager = managedStudio(t, {
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      mirrorOutputMaxBytes: 120,
      statfsFn: () => ({ bavail: 50 * 1024 * 1024, bsize: 4096 }),
    });
    await callManagerRoute(manager, {
      method: 'PUT',
      pathname: '/api/collab/comfy/config',
      ownerId: 'owner1',
      bodyObj: { comfyUrl: mockComfy.baseUrl, comfyDir: tmpComfy, workspaceDir: tmpWs },
    });

    const ws1 = manager.getCreativeWorkspaceDir('owner1', { roomId: 'room_1', occupiedDirs: [] });
    assert.equal(path.resolve(ws1), path.resolve(tmpWs));
    const ws2 = manager.getCreativeWorkspaceDir('owner1', { roomId: 'room_2', occupiedDirs: [ws1] });
    assert.equal(doWorkspacePathsOverlap(ws1, ws2), false);
    extraSiblingParent = path.dirname(ws2);

    const { workflow: wf1 } = await manager.createWorkflowFromPreset('owner1', { presetId: 'anima-turbo-gguf', name: 'WaitRace Flow' });
    const { workflow: wf2 } = await manager.createWorkflowFromPreset('owner1', { presetId: 'sdxl-anime', name: 'Other Flow' });

    // 2. Approval-wait race in comfy_run_workflow (P0-1)
    // 2a: workflow modified while waiting for owner approval -> post-approval locked hash check rejects!
    const roomRace = {
      id: 'room_race',
      ownerId: 'owner1',
      hostUserId: 'owner1',
      comfyStudioEnabled: true,
      comfyWorkflowId: wf1.id,
      permissionMode: 'workspace',
    };
    let onApprovalWait = null;
    const toolsA = manager.createCollabComfyTools({
      ownerId: 'owner1',
      room: roomRace,
      isLocal: true,
      permissionMode: () => roomRace.permissionMode,
      requestGpuApproval: async () => {
        if (onApprovalWait) await onApprovalWait();
        return 'approve';
      },
    });

    onApprovalWait = async () => {
      await manager.updateWorkflow('owner1', wf1.id, { params: { steps: 18 } });
    };
    const driftOut = await toolsA.execute('comfy_run_workflow', { workflowId: wf1.id, wait: false });
    assert.match(driftOut, /工作流参数\/LoRA 已被改动/);
    assert.equal(mockComfy.getStats().promptSeq, 0);

    // 2b: permission downgraded to readonly while awaiting approval -> post-approval re-auth rejects!
    onApprovalWait = async () => {
      roomRace.permissionMode = 'readonly';
    };
    const permOut = await toolsA.execute('comfy_run_workflow', { workflowId: wf1.id, wait: false });
    assert.match(permOut, /审批后权限状态已变更/);
    assert.equal(mockComfy.getStats().promptSeq, 0);

    // 2c: room disabled or workflow unbound while awaiting approval -> post-approval scope/auth check rejects!
    roomRace.permissionMode = 'workspace';
    onApprovalWait = async () => {
      roomRace.comfyWorkflowId = '';
    };
    const unbindOut = await toolsA.execute('comfy_run_workflow', { workflowId: wf1.id, wait: false });
    assert.match(unbindOut, /绑定已变更或解绑/);
    assert.equal(mockComfy.getStats().promptSeq, 0);

    // 2d: permission downgraded AFTER approval WHILE waiting to acquire withWorkflowLock -> rejected INSIDE lock!
    roomRace.permissionMode = 'workspace';
    roomRace.comfyWorkflowId = wf1.id;
    let releaseBlocker;
    const lockBlocker = new Promise((r) => { releaseBlocker = r; });
    let blockerTask = null;
    onApprovalWait = async () => {
      // Acquire lock DURING approval wait so preSnap finished, postAuth runs while locked, and permission downgrades before enqueue lock opens!
      blockerTask = manager.withWorkflowLock(wf1.id, () => lockBlocker);
      setTimeout(() => {
        roomRace.permissionMode = 'readonly';
        releaseBlocker();
      }, 30);
    };
    const inLockDowngradeOut = await toolsA.execute('comfy_run_workflow', { workflowId: wf1.id, wait: false });
    if (blockerTask) await blockerTask;
    assert.match(inLockDowngradeOut, /入队前权限状态已变更/);
    assert.equal(mockComfy.getStats().promptSeq, 0);
    roomRace.permissionMode = 'workspace';

    // 3. clientRequestId deduplication across manager restart (P0-3)
    const jobFirst = await manager.enqueueJob('owner1', wf1.id, { clientRequestId: 'comfyact:ca_crash_1' });
    await manager.waitForJob('owner1', jobFirst.id, { timeoutMs: 10000 });
    assert.equal(mockComfy.getStats().promptSeq, 1);

    const restartedManager = managedStudio(t, {
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      mirrorOutputMaxBytes: 120,
      statfsFn: () => ({ bavail: 50 * 1024 * 1024, bsize: 4096 }),
    });
    const foundByReq = restartedManager.findJobByClientRequestId('owner1', 'comfyact:ca_crash_1', wf1.id);
    assert.equal(foundByReq?.id, jobFirst.id);
    const jobDup = await restartedManager.enqueueJob('owner1', wf1.id, { clientRequestId: 'comfyact:ca_crash_1' });
    assert.equal(jobDup.id, jobFirst.id);
    assert.equal(mockComfy.getStats().promptSeq, 1);

    // 4. Unbound workflow mirror skip + staleness skip, unbind cleanup, and managed-only quota pruning (P1)
    const unboundSkip = await restartedManager.syncWorkspaceMirror('owner1', { workflowId: wf2.id });
    assert.equal(unboundSkip.skipped, true);
    assert.equal(unboundSkip.reason, 'workflow_not_bound_to_room');
    assert.equal(fs.existsSync(path.join(ws1, 'workflows', 'owner1', 'studio')), false);

    const syncOk = await restartedManager.syncWorkspaceMirror('owner1', { workflowId: wf1.id, roomId: 'room_1', workspaceDir: ws1 });
    assert.equal(syncOk.ok, true);
    const wf1MirDir = path.join(ws1, 'workflows', 'owner1', 'room_1');
    assert.equal(fs.existsSync(path.join(wf1MirDir, `${wf1.id}.summary.json`)), true);

    // 4a: stale expectedRevision is skipped safely without overwriting disk
    const liveWf1 = restartedManager.findOwnerWorkflow('owner1', wf1.id);
    const ptrPath = path.join(wf1MirDir, 'active-workflow.json');
    const ptrDoc = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));
    ptrDoc.revision = liveWf1.revision + 5;
    fs.writeFileSync(ptrPath, JSON.stringify(ptrDoc, null, 2));
    const staleSkip = await restartedManager.syncWorkspaceMirror('owner1', { workflowId: wf1.id, roomId: 'room_1', workspaceDir: ws1 });
    assert.equal(staleSkip.skipped, true);
    assert.equal(staleSkip.reason, 'stale_revision');

    // 4b: unbinding with workflowId:'' in room context unlinks old cwf_* & active-workflow.json and does NOT fall back to wf2
    const unbindSync = await restartedManager.syncWorkspaceMirror('owner1', { workflowId: '', roomId: 'room_1', workspaceDir: ws1 });
    assert.equal(unbindSync.ok, true);
    assert.equal(fs.existsSync(path.join(wf1MirDir, `${wf1.id}.summary.json`)), false);
    assert.equal(fs.existsSync(path.join(wf1MirDir, `${wf2.id}.summary.json`)), false);
    assert.equal(fs.existsSync(ptrPath), false);
    assert.match(fs.readFileSync(path.join(wf1MirDir, 'README.md'), 'utf8'), /尚未创建或绑定工作流/);

    // 4c: quota pruning (120 bytes) prunes old managed cjob_* files while NEVER deleting user-placed files (even if matching cjob_* naming)!
    const out1MirDir = path.join(ws1, 'outputs', 'owner1', 'room_1');
    const userCustomOut = path.join(out1MirDir, 'my-custom-ref.png');
    const userCollidingNameOut = path.join(out1MirDir, 'cjob_999999999999-1-deadbeef.png');
    fs.mkdirSync(out1MirDir, { recursive: true });
    fs.writeFileSync(userCustomOut, Buffer.concat([TINY_PNG, Buffer.alloc(40, 1)]));
    fs.writeFileSync(userCollidingNameOut, Buffer.concat([TINY_PNG, Buffer.alloc(40, 2)]));

    const jobSecond = await restartedManager.enqueueJob('owner1', wf1.id, { clientRequestId: 'comfyact:ca_quota_2' });
    await restartedManager.waitForJob('owner1', jobSecond.id, { timeoutMs: 10000 });
    await restartedManager.syncWorkspaceMirror('owner1', { workflowId: wf1.id, roomId: 'room_1', workspaceDir: ws1 });
    // First job's mirror (~70B) + second job's mirror (~70B) > 120B -> first managed file pruned, userCustomOut & unmanifested colliding name intact!
    const mirroredNow = fs.readdirSync(out1MirDir);
    assert.equal(mirroredNow.includes('my-custom-ref.png'), true);
    assert.equal(mirroredNow.includes('cjob_999999999999-1-deadbeef.png'), true);
    assert.equal(mirroredNow.some((f) => f.startsWith(`${jobFirst.id}-`)), false);
    assert.equal(mirroredNow.some((f) => f.startsWith(`${jobSecond.id}-`)), true);
    const man = JSON.parse(fs.readFileSync(path.join(ws1, 'outputs', '.mirror-manifest.json'), 'utf8'));
    assert.equal(Object.keys(man.files).some((k) => k.includes(`${jobFirst.id}-`)), false);
    assert.equal(Object.keys(man.files).some((k) => k.includes(`${jobSecond.id}-`)), true);
  } finally {
    await mockComfy.close();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
    fs.rmSync(tmpWs, { recursive: true, force: true });
    if (extraSiblingParent && extraSiblingParent.endsWith('-rooms')) {
      fs.rmSync(extraSiblingParent, { recursive: true, force: true });
    }
  }
});

test('ComfyUI 0.37 execution_success before /history commit and empty /history WS executed fallback both save outputs cleanly', async () => {
  const tmpData = makeTempDir('comfy-race-hist-d-');
  const tmpComfy = makeTempDir('comfy-race-hist-c-');
  createFakeComfyDir(tmpComfy);

  let mode = 'delayed_history'; // 'delayed_history' | 'empty_history_fallback'
  const historyMap = new Map();
  const socketsByClient = new Map();
  let promptSeq = 0;

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/system_stats') {
      return json(200, {
        system: { comfyui_version: '0.37.0', ram_total: 32e9, ram_free: 20e9 },
        devices: [{ name: 'NVIDIA GeForce RTX 2080 Ti', type: 'cuda', vram_total: 11264 * 1048576, vram_free: 9000 * 1048576 }],
      });
    }
    if (u.pathname === '/object_info') {
      return json(200, {
        UnetLoaderGGUF: { input: { required: { unet_name: [['anima-turbo-v1.1-Q8_0.gguf']] } } },
        CLIPLoader: { input: { required: { clip_name: [['qwen_3_06b_base.safetensors']], type: [['lumina2']] } } },
        VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors']] } } },
        EmptySD3LatentImage: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        LatentUpscaleBy: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
      });
    }
    if (u.pathname === '/queue') return json(200, { queue_running: [], queue_pending: [] });
    if (u.pathname === '/prompt' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      promptSeq += 1;
      const pid = `race_pid_${promptSeq}`;
      const ws = socketsByClient.get(body.client_id);
      json(200, { prompt_id: pid, number: promptSeq });

      setTimeout(() => {
        if (!ws || ws.readyState !== 1) return;
        const outPayload = { images: [{ filename: `${mode}_${pid}.png`, subfolder: '', type: 'output' }] };
        // Mirror real ComfyUI 0.37 order: executed -> execution_success -> delay -> task_done writes /history -> executing(node:null)
        ws.send(JSON.stringify({ type: 'executed', data: { prompt_id: pid, node: '11', output: outPayload } }));
        ws.send(JSON.stringify({ type: 'execution_success', data: { prompt_id: pid } }));
        setTimeout(() => {
          if (mode === 'delayed_history') {
            historyMap.set(pid, { [pid]: { outputs: { 11: outPayload } } });
          }
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'executing', data: { prompt_id: pid, node: null } }));
          }
        }, 180);
      }, 20);
      return;
    }
    if (u.pathname.startsWith('/history/')) {
      const pid = decodeURIComponent(u.pathname.split('/').pop());
      return json(200, historyMap.get(pid) || {});
    }
    if (u.pathname === '/history') return json(200, Object.assign({}, ...historyMap.values()));
    if (u.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    json(404, {});
  });
  const wss = new WebSocketServer({ server: srv, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const cid = new URL(req.url || '/ws', 'http://127.0.0.1').searchParams.get('clientId') || '';
    if (cid) socketsByClient.set(cid, ws);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  let mgr = null;
  try {
    mgr = createComfyStudioManager({
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      hardwareProfiler: async () => ({
        gpuName: 'RTX 2080 Ti', vramTotalMB: 11264, vramFreeMB: 9000,
        vramTotalGB: 11, vramFreeGB: 9, vramTier: 'mid_vram',
      }),
      processManagerOptions: { idleCheckIntervalMs: 0 },
    });
    // Configure comfyUrl cleanly via PUT /api/collab/comfy/config
    const { Readable } = await import('node:stream');
    const cfgReq = Object.assign(Readable.from([Buffer.from(JSON.stringify({ comfyUrl: `http://127.0.0.1:${port}`, comfyDir: tmpComfy }))]), {
      method: 'PUT', url: '/api/collab/comfy/config', headers: { 'content-type': 'application/json' },
    });
    await new Promise((doneCfg) => {
      const cfgRes = { statusCode: 0, headers: {}, body: '', writeHead(c, h) { this.statusCode = c; this.headers = h; }, end(s) { this.body = s; doneCfg(); } };
      mgr.handleRoute(cfgReq, cfgRes, new URL('http://127.0.0.1/api/collab/comfy/config'), 'owner_race', {
        json: (r, c, d) => { r.writeHead(c); r.end(JSON.stringify(d)); },
        body: async () => ({ comfyUrl: `http://127.0.0.1:${port}`, comfyDir: tmpComfy }),
        isLocal: true,
      });
    });

    const { workflow: wf } = await mgr.createWorkflowFromPreset('owner_race', { presetId: 'anima-turbo-gguf', name: 'Race Test' });

    // Case 1: execution_success arrives 180ms before /history commits & executing(node:null)
    mode = 'delayed_history';
    const job1 = await mgr.enqueueJob('owner_race', wf.id);
    const done1 = await mgr.waitForJob('owner_race', job1.id, { timeoutMs: 8000 });
    assert.equal(done1.status, 'completed');
    assert.equal(done1.outputs.length, 1);

    // Case 2: /history stays empty ({}), falls back cleanly to WS executed outputs
    mode = 'empty_history_fallback';
    const job2 = await mgr.enqueueJob('owner_race', wf.id);
    const done2 = await mgr.waitForJob('owner_race', job2.id, { timeoutMs: 8000 });
    assert.equal(done2.status, 'completed');
    assert.equal(done2.outputs.length, 1);
  } finally {
    mgr?.dispose();
    await new Promise((r) => srv.close(r));
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('Batch Gacha mode runs sequential cards with distinct seeds, fastDraft, execution_cached trace, SSE stream, and mid-batch cancel preservation', async () => {
  const tmpData = makeTempDir('comfy-batch-gacha-d-');
  const tmpComfy = makeTempDir('comfy-batch-gacha-c-');
  createFakeComfyDir(tmpComfy);

  const submittedPrompts = [];
  const historyMap = new Map();
  const socketsByClient = new Map();
  let hwProbeCalls = 0;
  let promptSeq = 0;
  let perCardDelayMs = 25;

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/system_stats') {
      return json(200, {
        system: { comfyui_version: '0.37.0', ram_total: 32e9, ram_free: 20e9 },
        devices: [{ name: 'NVIDIA GeForce RTX 2080 Ti', type: 'cuda', vram_total: 11264 * 1048576, vram_free: 9000 * 1048576 }],
      });
    }
    if (u.pathname === '/object_info') {
      return json(200, {
        UnetLoaderGGUF: { input: { required: { unet_name: [['anima-turbo-v1.1-Q8_0.gguf']] } } },
        CLIPLoader: { input: { required: { clip_name: [['qwen_3_06b_base.safetensors']], type: [['lumina2']] } } },
        VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors']] } } },
        EmptySD3LatentImage: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        LatentUpscaleBy: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
      });
    }
    if (u.pathname === '/queue') return json(200, { queue_running: [], queue_pending: [] });
    if (u.pathname === '/interrupt' && req.method === 'POST') return json(200, {});
    if (u.pathname === '/prompt' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      promptSeq += 1;
      submittedPrompts.push(body.prompt);
      const pid = `batch_pid_${promptSeq}`;
      const ws = socketsByClient.get(body.client_id);
      json(200, { prompt_id: pid, number: promptSeq });

      setTimeout(() => {
        if (!ws || ws.readyState !== 1) return;
        const outPayload = { images: [{ filename: `gacha_${pid}.png`, subfolder: '', type: 'output' }] };
        ws.send(JSON.stringify({ type: 'execution_cached', data: { prompt_id: pid, nodes: ['1', '2', '3'] } }));
        ws.send(JSON.stringify({ type: 'executing', data: { prompt_id: pid, node: '7' } }));
        ws.send(JSON.stringify({ type: 'progress', data: { prompt_id: pid, node: '7', value: 1, max: 2 } }));
        historyMap.set(pid, { [pid]: { outputs: { 11: outPayload } } });
        ws.send(JSON.stringify({ type: 'executed', data: { prompt_id: pid, node: '11', output: outPayload } }));
        ws.send(JSON.stringify({ type: 'executing', data: { prompt_id: pid, node: null } }));
      }, perCardDelayMs);
      return;
    }
    if (u.pathname.startsWith('/history/')) {
      const pid = decodeURIComponent(u.pathname.split('/').pop());
      return json(200, historyMap.get(pid) || {});
    }
    if (u.pathname === '/view') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    json(404, {});
  });
  const wss = new WebSocketServer({ server: srv, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const cid = new URL(req.url || '/ws', 'http://127.0.0.1').searchParams.get('clientId') || '';
    if (cid) socketsByClient.set(cid, ws);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  let mgr = null;
  try {
    mgr = createComfyStudioManager({
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      hardwareProfiler: async () => {
        hwProbeCalls += 1;
        return {
          gpuName: 'RTX 2080 Ti', vramTotalMB: 11264, vramFreeMB: 9000,
          vramTotalGB: 11, vramFreeGB: 9, vramTier: 'mid_vram',
        };
      },
      processManagerOptions: { idleCheckIntervalMs: 0 },
    });
    await new Promise((doneCfg) => {
      const cfgReq = Object.assign({ method: 'PUT', url: '/api/collab/comfy/config', headers: {} }, {});
      const cfgRes = { writeHead() {}, end() { doneCfg(); } };
      mgr.handleRoute(cfgReq, cfgRes, new URL('http://127.0.0.1/api/collab/comfy/config'), 'owner_batch', {
        json: (r, c, d) => { r.writeHead(c); r.end(JSON.stringify(d)); },
        body: async () => ({ comfyUrl: `http://127.0.0.1:${port}`, comfyDir: tmpComfy }),
        isLocal: true,
      });
    });

    const { workflow: wf } = await mgr.createWorkflowFromPreset('owner_batch', {
      presetId: 'anima-turbo-gguf',
      name: 'Gacha Test',
      overrides: { hiresEnabled: true, steps: 22, seed: -1 },
    });

    // Warm env probe once, then reset counter to assert initialEnv reuse avoids double probe on enqueue+run
    assert.ok(hwProbeCalls > 0);
    const probesBeforeBatch = hwProbeCalls;
    let sseJob = null;
    const sseEvents = [];
    await new Promise((doneRun) => {
      const runRes = {
        writeHead() {},
        end(raw) {
          sseJob = JSON.parse(raw).job;
          doneRun();
        },
      };
      mgr.handleRoute(
        { method: 'POST', url: `/api/collab/comfy/workflows/${wf.id}/run`, headers: {} },
        runRes,
        new URL(`http://127.0.0.1/api/collab/comfy/workflows/${wf.id}/run`),
        'owner_batch',
        {
          json: (r, c, d) => { r.writeHead(c); r.end(JSON.stringify(d)); },
          body: async () => ({ batchCount: 3, fastDraft: true }),
          isLocal: true,
        },
      );
    });
    assert.ok(sseJob?.id);
    assert.equal(sseJob.batchTotal, 3);
    assert.equal(sseJob.fastDraft, true);

    const fakeSseRes = Object.assign(new (await import('node:events')).EventEmitter(), {
      writeHead() {},
      write(chunk) {
        const str = String(chunk || '');
        const evM = str.match(/event:\s*(\S+)/);
        const dtM = str.match(/data:\s*(.+)/);
        if (evM && dtM) sseEvents.push({ event: evM[1], data: JSON.parse(dtM[1]) });
      },
      end() { this.emit('close'); },
    });
    const fakeSseReq = { method: 'GET' };
    await mgr.handleRoute(
      fakeSseReq,
      fakeSseRes,
      new URL(`http://127.0.0.1/api/collab/comfy/jobs/${sseJob.id}/events`),
      'owner_batch',
      { json() {}, body: async () => ({}), isLocal: true },
    );

    const doneBatch = await mgr.waitForJob('owner_batch', sseJob.id, { timeoutMs: 8000 });
    assert.equal(fakeSseRes.listenerCount('close'), 0);
    assert.equal(fakeSseRes.listenerCount('error'), 0);
    assert.equal(doneBatch.status, 'completed', doneBatch.error);
    assert.equal(doneBatch.batchTotal, 3);
    assert.equal(doneBatch.batchCompleted, 3);
    assert.equal(doneBatch.outputs.length, 3);
    assert.equal(hwProbeCalls, probesBeforeBatch, 'warm batch reuses the cached hardware sample');

    const seeds = doneBatch.outputs.map((o) => o.seed);
    assert.equal(new Set(seeds).size, 3);
    assert.deepEqual(doneBatch.outputs.map((o) => o.batchIndex), [1, 2, 3]);
    assert.ok(doneBatch.outputs.every((o) => o.draftMode === true && o.batchTotal === 3));
    for (const [i, out] of doneBatch.outputs.entries()) {
      const graph = submittedPrompts[i];
      const sampler = Object.values(graph).find(n => n.class_type === 'KSampler');
      assert.equal(out.positive, graph[sampler.inputs.positive[0]].inputs.text);
      assert.equal(out.negative, graph[sampler.inputs.negative[0]].inputs.text);
    }
    assert.ok(doneBatch.completedNodes.includes('1'));
    assert.ok(doneBatch.completedNodes.includes('11'));

    // Verify fastDraft skipped HiRes nodes (no LatentUpscaleBy, single KSampler) and capped steps to 12 across all 3 submitted graphs
    assert.equal(submittedPrompts.length, 3);
    for (const g of submittedPrompts) {
      assert.ok(!Object.values(g).some((n) => n.class_type === 'LatentUpscaleBy'));
      assert.equal(Object.values(g).filter((n) => n.class_type === 'KSampler').length, 1);
      assert.equal(g['7'].inputs.steps, 12);
    }
    const outputEvents = sseEvents.filter((e) => e.event === 'job-output');
    assert.equal(outputEvents.length, 3);
    const progressWithCached = sseEvents.find((e) => e.event === 'job-progress' && Array.isArray(e.data?.completedNodes) && e.data.completedNodes.includes('1'));
    assert.ok(progressWithCached, 'execution_cached nodes forwarded in job-progress SSE');

    // Mid-batch cancel preserves completed first card while cancelling remaining cards
    perCardDelayMs = 120;
    const cancelJob = await mgr.enqueueJob('owner_batch', wf.id, { batchCount: 3, fastDraft: false });
    const cancelSseHandlers = [];
    let cancelledOnce = false;
    const waitOneOutput = new Promise((resolveCancel) => {
      const checkRes = {
        writeHead() {},
        write(chunk) {
          const s = String(chunk || '');
          if (!cancelledOnce && s.includes('event: job-output')) {
            cancelledOnce = true;
            mgr.cancelJob('owner_batch', cancelJob.id).finally(resolveCancel);
          }
        },
        end() {},
      };
      mgr.handleRoute(
        { method: 'GET', on(ev, fn) { if (ev === 'close') cancelSseHandlers.push(fn); } },
        checkRes,
        new URL(`http://127.0.0.1/api/collab/comfy/jobs/${cancelJob.id}/events`),
        'owner_batch',
        { json() {}, body: async () => ({}), isLocal: true },
      );
    });
    await waitOneOutput;
    const afterCancel = await mgr.waitForJob('owner_batch', cancelJob.id, { timeoutMs: 8000 });
    for (const fn of cancelSseHandlers) fn();
    assert.equal(afterCancel.status, 'cancelled');
    assert.ok(afterCancel.outputs.length >= 1 && afterCancel.outputs.length < 3);

    // High batch presets (50) and custom batch clamping (250 -> 200)
    const job50 = await mgr.enqueueJob('owner_batch', wf.id, { batchCount: 50, fastDraft: true });
    assert.equal(job50.batchTotal, 50);
    await mgr.cancelJob('owner_batch', job50.id);
    await mgr.waitForJob('owner_batch', job50.id, { timeoutMs: 8000 });

    const job250 = await mgr.enqueueJob('owner_batch', wf.id, { batchCount: 250, fastDraft: false });
    assert.equal(job250.batchTotal, 200);
    await mgr.cancelJob('owner_batch', job250.id);
    await mgr.waitForJob('owner_batch', job250.id, { timeoutMs: 8000 });
  } finally {
    mgr?.dispose();
    await new Promise((r) => srv.close(r));
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('ltx_video compiles T2V & I2V (LTXVImgToVideo) graphs and /upload-image enforces security & stages start frames', async () => {
  const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, systemRamGB: 32, canCpuOffload: true };
  const t2vWf = buildPresetWorkflow('ltxv-2b-098-distilled', { hardware: hw11, inventory: null });
  assert.ok(Object.values(t2vWf.graph).some((n) => n.class_type === 'EmptyLTXVLatentVideo'));
  assert.ok(!Object.values(t2vWf.graph).some((n) => n.class_type === 'LTXVImgToVideo'));

  const i2vWf = buildPresetWorkflow('ltxv-2b-098-distilled', {
    hardware: hw11,
    inventory: null,
    overrides: { inputImage: 'agentchat_i2v_start.png' },
  });
  assert.ok(Object.values(i2vWf.graph).some((n) => n.class_type === 'LoadImage' && n.inputs.image === 'agentchat_i2v_start.png'));
  assert.ok(Object.values(i2vWf.graph).some((n) => n.class_type === 'LTXVImgToVideo'));

  const tmpData = makeTempDir('comfy-upimg-d-');
  const tmpComfy = makeTempDir('comfy-upimg-c-');
  let mgr;
  try {
    createFakeComfyDir(tmpComfy);
    mgr = createComfyStudioManager({
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      comfyClientFactory: () => ({
        health: async () => ({ online: false }),
        getObjectInfo: async () => ({}),
      }),
      hardwareProfiler: async () => ({ ...hw11, gpuName: 'RTX 2080 Ti' }),
    });
    const helpers = {
      json: (res, status, obj) => { res.status = status; res.payload = obj; },
      body: async (req) => req._body,
    };

    // Remote caller rejected
    const rRemote = {};
    await mgr.handleRoute({ method: 'POST', _body: { dataBase64: TINY_PNG.toString('base64') } }, rRemote, new URL('http://127.0.0.1/api/collab/comfy/upload-image'), 'u1', { ...helpers, isLocal: false });
    assert.equal(rRemote.status, 403);

    // Path traversal rejected
    const rTrav = {};
    await mgr.handleRoute({ method: 'POST', _body: { sourceOutputFilename: '../secret.png' } }, rTrav, new URL('http://127.0.0.1/api/collab/comfy/upload-image'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rTrav.status, 400);

    // Non-image payload rejected
    const rBadMagic = {};
    await mgr.handleRoute({ method: 'POST', _body: { dataBase64: Buffer.from('not-an-image-payload').toString('base64') } }, rBadMagic, new URL('http://127.0.0.1/api/collab/comfy/upload-image'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rBadMagic.status, 400);

    // Base64 PNG staged into comfyDir/input when ComfyUI offline
    const rB64 = {};
    await mgr.handleRoute({ method: 'POST', _body: { dataBase64: `data:image/png;base64,${TINY_PNG.toString('base64')}` } }, rB64, new URL('http://127.0.0.1/api/collab/comfy/upload-image'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rB64.status, 201);
    assert.equal(rB64.payload.ok, true);
    assert.equal(rB64.payload.source, 'comfy_input_dir');
    assert.ok(fs.existsSync(path.join(tmpComfy, 'input', rB64.payload.filename)));

    // Existing owner output image staged into comfyDir/input
    const ownerOutDir = path.join(tmpData, 'comfy-studio', 'outputs', 'u1');
    fs.mkdirSync(ownerOutDir, { recursive: true });
    fs.writeFileSync(path.join(ownerOutDir, 'cjob_test-1.png'), TINY_PNG);
    const rOut = {};
    await mgr.handleRoute({ method: 'POST', _body: { sourceOutputFilename: 'cjob_test-1.png' } }, rOut, new URL('http://127.0.0.1/api/collab/comfy/upload-image'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rOut.status, 201);
    assert.ok(fs.existsSync(path.join(tmpComfy, 'input', rOut.payload.filename)));
  } finally {
    mgr?.dispose();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('output delete endpoints enforce local auth, block path traversal, and remove single/batch outputs cleanly', async () => {
  const tmpData = makeTempDir('comfy-del-d-');
  const tmpComfy = makeTempDir('comfy-del-c-');
  let mgr;
  try {
    createFakeComfyDir(tmpComfy);
    const studioRoot = path.join(tmpData, 'comfy-studio');
    const ownerOutDir = path.join(studioRoot, 'outputs', 'u1');
    fs.mkdirSync(ownerOutDir, { recursive: true });
    for (const fn of ['cjob_del1-1.png', 'cjob_del2-1-1.png', 'cjob_del2-2-1.png', 'cjob_del2-3-1.png']) {
      fs.writeFileSync(path.join(ownerOutDir, fn), TINY_PNG);
    }
    fs.writeFileSync(path.join(studioRoot, 'jobs.json'), JSON.stringify([
      {
        id: 'cjob_del1',
        ownerId: 'u1',
        workflowId: 'cwf_1',
        workflowName: 'WF1',
        kind: 'image',
        status: 'completed',
        outputs: [
          { filename: 'cjob_del1-1.png', kind: 'image', seed: 111, draftMode: true, url: '/api/collab/comfy/outputs/cjob_del1-1.png' },
        ],
        createdAt: 1000,
        finishedAt: 1100,
      },
      {
        id: 'cjob_del2',
        ownerId: 'u1',
        workflowId: 'cwf_1',
        workflowName: 'WF1',
        kind: 'image',
        status: 'completed',
        outputs: [
          { filename: 'cjob_del2-1-1.png', kind: 'image', seed: 201, steps: 14, hiresEnabled: true, hiresSteps: 12, hiresDenoise: 0.48, url: '/api/collab/comfy/outputs/cjob_del2-1-1.png' },
          { filename: 'cjob_del2-2-1.png', kind: 'image', seed: 202, steps: 14, hiresEnabled: true, hiresSteps: 12, hiresDenoise: 0.48, url: '/api/collab/comfy/outputs/cjob_del2-2-1.png' },
          { filename: 'cjob_del2-3-1.png', kind: 'image', seed: 203, steps: 14, hiresEnabled: true, hiresSteps: 12, hiresDenoise: 0.48, url: '/api/collab/comfy/outputs/cjob_del2-3-1.png' },
        ],
        createdAt: 2000,
        finishedAt: 2100,
      },
    ], null, 2));

    mgr = createComfyStudioManager({
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      comfyClientFactory: () => ({
        health: async () => ({ online: false }),
        getObjectInfo: async () => ({}),
      }),
      hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, systemRamGB: 32, canCpuOffload: true, gpuName: 'RTX 2080 Ti' }),
    });
    const helpers = {
      json: (res, status, obj) => { res.status = status; res.payload = obj; },
      body: async (req) => req._body,
    };

    // 1. Remote caller rejected (403)
    const rRemote = {};
    await mgr.handleRoute({ method: 'POST', _body: { filenames: ['cjob_del1-1.png'] } }, rRemote, new URL('http://127.0.0.1/api/collab/comfy/outputs/delete'), 'u1', { ...helpers, isLocal: false });
    assert.equal(rRemote.status, 403);
    assert.ok(fs.existsSync(path.join(ownerOutDir, 'cjob_del1-1.png')));

    // 2. Path traversal / invalid filename rejected (400)
    const rTrav = {};
    await mgr.handleRoute({ method: 'POST', _body: { filenames: ['../secret.png'] } }, rTrav, new URL('http://127.0.0.1/api/collab/comfy/outputs/delete'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rTrav.status, 400);

    // 3. Single DELETE removes file and prunes now-empty completed job
    const rSingle = {};
    await mgr.handleRoute({ method: 'DELETE' }, rSingle, new URL('http://127.0.0.1/api/collab/comfy/outputs/cjob_del1-1.png'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rSingle.status, 200);
    assert.equal(rSingle.payload.ok, true);
    assert.deepEqual(rSingle.payload.deleted, ['cjob_del1-1.png']);
    assert.ok(!fs.existsSync(path.join(ownerOutDir, 'cjob_del1-1.png')));
    assert.equal(rSingle.payload.jobs.length, 1);
    assert.equal(rSingle.payload.jobs[0].id, 'cjob_del2');

    // 4. Batch delete removes 2 files + a non-existent missing name gracefully, preserving the remaining output
    const rBatch = {};
    await mgr.handleRoute(
      { method: 'POST', _body: { filenames: ['cjob_del2-1-1.png', 'cjob_del2-3-1.png', 'cjob_missing-1.png'] } },
      rBatch,
      new URL('http://127.0.0.1/api/collab/comfy/outputs/delete'),
      'u1',
      { ...helpers, isLocal: true },
    );
    assert.equal(rBatch.status, 200);
    assert.equal(rBatch.payload.ok, true);
    assert.deepEqual(rBatch.payload.deleted, ['cjob_del2-1-1.png', 'cjob_del2-3-1.png']);
    assert.deepEqual(rBatch.payload.missing, ['cjob_missing-1.png']);
    assert.ok(!fs.existsSync(path.join(ownerOutDir, 'cjob_del2-1-1.png')));
    assert.ok(!fs.existsSync(path.join(ownerOutDir, 'cjob_del2-3-1.png')));
    assert.ok(fs.existsSync(path.join(ownerOutDir, 'cjob_del2-2-1.png')));
    assert.equal(rBatch.payload.jobs.length, 1);
    assert.deepEqual(rBatch.payload.jobs[0].outputs.map((o) => o.filename), ['cjob_del2-2-1.png']);
    assert.equal(rBatch.payload.jobs[0].outputs[0].hiresSteps, 12);
    assert.equal(rBatch.payload.jobs[0].outputs[0].hiresDenoise, 0.48);
  } finally {
    mgr?.dispose();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('universal multi-VRAM catalog has zero 11G/2080Ti copy bias, covers all 4 tiers, and scores tier-preview objectively', () => {
  const hwSrc = fs.readFileSync(new URL('./hardware-profiler.js', import.meta.url), 'utf8');
  const catSrc = fs.readFileSync(new URL('./base-catalog.js', import.meta.url), 'utf8');
  assert.equal((hwSrc.match(/11G|2080Ti/gi) || []).length, 0);
  assert.equal((catSrc.match(/11G|2080Ti|32G(?!\+?\s*内存)/gi) || []).length, 0);

  assert.equal(BASE_MODEL_CATALOG.length, 48);
  assert.equal(new Set(BASE_MODEL_CATALOG.map(m => m.id)).size, BASE_MODEL_CATALOG.length);
  const videoModels = BASE_MODEL_CATALOG.filter((e) => e.kind === 'video');
  assert.equal(videoModels.length, 19);
  const ultraLightCat = matchCatalogToEnvironment({ vramTier: 'low_vram', vramTotalMB: 4096, vramFreeMB: 3600, ramTotalGB: 16 }, null, { style: 'ultra_light' });
  assert.ok(ultraLightCat.items.length >= 6, `expected >= 6 ultra-light presets, got ${ultraLightCat.items.length}`);
  assert.ok(ultraLightCat.items.some((x) => x.id === 'anima-turbo-q4-lite'));
  assert.ok(ultraLightCat.items.some((x) => x.id === 'sd15-counterfeit-v3'));
  assert.ok(ultraLightCat.items.some((x) => x.id === 'flux2-klein-4b-gguf-q4'));

  // Verify EasyCache & LowNoise CFG=1 compile cleanly on Wan2.2 MoE video
  const wanFast = buildPresetWorkflow('wan22-i2v-a14b-gguf', {
    hardware: null,
    inventory: null,
    overrides: { easyCacheEnabled: true, easyCacheThreshold: 0.2, lowNoiseCfgOne: true, lightx2vEnabled: false, steps: 20, cfg: 3.5 },
  });
  const ecNodes = Object.values(wanFast.graph).filter((n) => n.class_type === 'EasyCache');
  assert.equal(ecNodes.length, 2, 'Wan2.2 MoE should inject EasyCache on both HighNoise and LowNoise experts');
  assert.equal(wanFast.graph['9a'].inputs.cfg, 3.5);
  assert.equal(wanFast.graph['9b'].inputs.cfg, 1.0);
  assert.equal(validateWorkflowGraph(wanFast.graph, { allowUntrusted: false }).valid, true);
  for (const id of ['wan21-flf2v-14b-gguf', 'wan22-i2v-a14b-gguf', 'wan22-t2v-a14b-gguf']) {
    const entry = BASE_MODEL_CATALOG.find((e) => e.id === id);
    assert.ok(entry, `missing catalog entry ${id}`);
    const mainReq = entry.requirements[0];
    for (const tier of ['low_vram', 'mid_vram', 'high_vram', 'ultra_vram']) {
      assert.ok(mainReq.downloadSpecsByTier?.[tier]?.sha256, `${id} missing downloadSpec for ${tier}`);
    }
  }

  // Previewing 24G+ tier from an 11G PC should evaluate score against 24G+ headroom and emit localHardwareNote
  const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, systemRamGB: 32, canCpuOffload: true };
  const emptyInv = buildInventory({ comfyDir: '' });
  const preview24 = matchCatalogToEnvironment(hw11, emptyInv, { tier: 'ultra_vram', style: 'video' });
  const a14b = preview24.items.find((i) => i.id === 'wan22-i2v-a14b-gguf');
  assert.equal(a14b.isPreviewOtherTier, true);
  assert.equal(a14b.fitLabel, '该档最适');
  assert.notEqual(a14b.fitLevel, 'tight');
  assert.match(a14b.localHardwareNote, /当前预览「24G\+」档配置/);
  assert.equal(a14b.assetChecks.find((a) => a.slot === 'unetHigh').recommendedFilename, 'Wan2.2-I2V-A14B-HighNoise-Q8_0.gguf');

  const preview8 = matchCatalogToEnvironment(hw11, emptyInv, { tier: 'low_vram', style: 'video' });
  const wan5b = preview8.items.find((i) => i.id === 'wan22-ti2v-5b-gguf');
  assert.notEqual(wan5b.fitLevel, 'tight');
  assert.ok(['该档最适', '该档推荐'].includes(wan5b.fitLabel));
  assert.equal(wan5b.assetChecks.find((a) => a.slot === 'unet').recommendedFilename, 'Wan2.2-TI2V-5B-Q4_K_S.gguf');
});

test('video workflow engine compiles Wan2.2 5B, FLF2V, A14B MoE dual-stage, native SaveVideo MP4, and tail-frame export', () => {
  const hw16 = { vramTier: 'high_vram', vramTotalMB: 16384, vramFreeMB: 15000, systemRamGB: 32, canCpuOffload: true };
  const invNative = {
    availableClassTypes: ['CreateVideo', 'SaveVideo', 'ImageFromBatch', 'SaveImage', 'VAEDecodeTiled', 'VAEDecode'],
  };

  // 1. Wan 2.2 TI2V-5B uses Wan22ImageToVideoLatent
  const w5b = buildPresetWorkflow('wan22-ti2v-5b-gguf', {
    hardware: hw16,
    inventory: invNative,
    overrides: { inputImage: 'start.png' },
  });
  const nodes5b = Object.values(w5b.graph);
  assert.ok(nodes5b.some((n) => n.class_type === 'Wan22ImageToVideoLatent' && Array.isArray(n.inputs.start_image)));
  assert.ok(nodes5b.some((n) => n.class_type === 'CreateVideo'));
  assert.ok(nodes5b.some((n) => n.class_type === 'SaveVideo' && n.inputs.format === 'mp4'));

  // 2. Wan 2.1 FLF2V compiles WanFirstLastFrameToVideo with start_image & end_image
  const wFlf = buildPresetWorkflow('wan21-flf2v-14b-gguf', {
    hardware: hw16,
    inventory: invNative,
    overrides: { inputImage: 'first.png', endImage: 'last.png' },
  });
  const nodesFlf = Object.values(wFlf.graph);
  assert.ok(nodesFlf.some((n) => n.class_type === 'WanFirstLastFrameToVideo' && Array.isArray(n.inputs.start_image) && Array.isArray(n.inputs.end_image)));

  // 3. Wan 2.2 A14B MoE compiles dual UNET loaders + dual KSamplerAdvanced + dual-branch LoRAs
  const wMoe = buildPresetWorkflow('wan22-i2v-a14b-gguf', {
    hardware: hw16,
    inventory: invNative,
    overrides: {
      inputImage: 'hero.png',
      steps: 20,
      loras: [{ name: 'motion_lora.safetensors', enabled: true, strengthModel: 0.8 }],
    },
  });
  const nodesMoe = Object.values(wMoe.graph);
  const unets = nodesMoe.filter((n) => n.class_type === 'UnetLoaderGGUF');
  const samplers = nodesMoe.filter((n) => n.class_type === 'KSamplerAdvanced');
  const loras = nodesMoe.filter((n) => n.class_type === 'LoraLoaderModelOnly');
  assert.equal(unets.length, 2);
  assert.equal(samplers.length, 2);
  assert.equal(samplers[0].inputs.return_with_leftover_noise, 'enable');
  assert.equal(samplers[1].inputs.add_noise, 'disable');
  assert.equal(loras.length, 2);

  // 4. Tail-frame export compiles ImageFromBatch + SaveImage and propagates node IDs
  const compiledTail = compileWorkflowGraph({
    ...w5b,
    params: { ...w5b.params, length: 49, exportTailFrame: true },
  }, { inventory: invNative, hardware: hw16 });
  assert.ok(compiledTail.tailFrameNodeId);
  assert.ok(compiledTail.videoOutNodeId);
  assert.equal(compiledTail.graph[compiledTail.tailFrameNodeId].class_type, 'SaveImage');
  assert.ok(Object.values(compiledTail.graph).some((n) => n.class_type === 'ImageFromBatch' && n.inputs.batch_index === 48));
});

test('multi-segment tail-frame chaining runs sequential ComfyUI passes, stitches seamlessly, falls back cleanly on stitch error, and rejects unsupported families', async () => {
  const tmpData = makeTempDir('comfy-chain-d-');
  const tmpComfy = makeTempDir('comfy-chain-c-');
  const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d0000000866726565', 'hex');
  const promptCalls = [];
  const uploadCalls = [];
  const freeCalls = [];
  let stitchFailMode = false;
  let mgr;

  try {
    createFakeComfyDir(tmpComfy);
    fs.writeFileSync(path.join(tmpComfy, 'models', 'unet', 'Wan2.2-TI2V-5B-Q5_K_M.gguf'), Buffer.alloc(64));
    fs.writeFileSync(path.join(tmpComfy, 'models', 'clip', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'), makeValidSafetensorsBuffer());
    fs.writeFileSync(path.join(tmpComfy, 'models', 'vae', 'Wan2.2_VAE.safetensors'), makeValidSafetensorsBuffer());
    let callSeq = 0;
    const fakeOutputs = new Map();
    const mgrClientFactory = () => ({
      health: async () => ({ online: true }),
      getObjectInfo: async () => ({
        UnetLoaderGGUF: { input: { required: {} } },
        CLIPLoader: { input: { required: { type: [['wan', 'hunyuan_video']] } } },
        VAELoader: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        EmptyHunyuanLatentVideo: { input: { required: {} } },
        Wan22ImageToVideoLatent: { input: { required: {} } },
        WanImageToVideo: { input: { required: {} } },
        LoadImage: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        CreateVideo: { input: { required: {} } },
        SaveVideo: { input: { required: {} } },
        ImageFromBatch: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        DualCLIPLoader: { input: { required: {} } },
        FluxGuidance: { input: { required: {} } },
        ConditioningZeroOut: { input: { required: {} } },
      }),
      freeMemory: async (opts) => { freeCalls.push(opts); },
      uploadImage: async (_buf, filename, opts) => {
        uploadCalls.push({ filename, subfolder: opts?.subfolder || '' });
        return { name: filename, subfolder: opts?.subfolder || '' };
      },
      executePromptWithWatch: async (graph, _cid, callbacks) => {
        callSeq += 1;
        promptCalls.push(graph);
        const pid = `prompt_seg_${callSeq}`;
        const outEntries = {};
        const saveVidId = Object.keys(graph).find((k) => graph[k].class_type === 'SaveVideo');
        const saveImgId = Object.keys(graph).find((k) => graph[k].class_type === 'SaveImage');
        if (saveVidId) {
          const vFn = `seg_out_${callSeq}.mp4`;
          fakeOutputs.set(vFn, Buffer.concat([fakeMp4, Buffer.from(`_${callSeq}`)]));
          outEntries[saveVidId] = { videos: [{ filename: vFn, subfolder: '', type: 'output' }] };
        }
        if (saveImgId) {
          const iFn = `seg_tail_${callSeq}.png`;
          fakeOutputs.set(iFn, TINY_PNG);
          outEntries[saveImgId] = { images: [{ filename: iFn, subfolder: '', type: 'output' }] };
        }
        callbacks?.onQueued?.(pid);
        return { promptId: pid, executedOutputs: outEntries };
      },
      getHistory: async () => ({}),
      fetchOutput: async ({ filename }) => fakeOutputs.get(filename) || Buffer.alloc(0),
    });

    const stitchCalls = [];
    mgr = createComfyStudioManager({
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      comfyClientFactory: mgrClientFactory,
      hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, systemRamGB: 32, canCpuOffload: true }),
      stitchVideosFn: async (segPaths, outPath) => {
        stitchCalls.push({ segPaths: [...segPaths], outPath });
        if (stitchFailMode) throw new Error('simulated missing ffmpeg');
        fs.writeFileSync(outPath, Buffer.concat([fakeMp4, Buffer.from('_stitched')]));
        return { ok: true, outPath };
      },
    });

    // Reject videoSegments > 1 on unsupported hunyuan_video
    const createdHy = await mgr.createWorkflowFromPreset('u1', { presetId: 'hunyuan-video-gguf', autoAdapt: true });
    await assert.rejects(
      () => mgr.enqueueJob('u1', createdHy.workflow.id, { videoSegments: 2 }),
      /暂不支持首尾帧接力/,
    );

    // 3-segment Wan 2.2 TI2V-5B tail-frame chaining E2E
    const createdWan = await mgr.createWorkflowFromPreset('u1', { presetId: 'wan22-ti2v-5b-gguf', autoAdapt: true });
    const job1 = await mgr.enqueueJob('u1', createdWan.workflow.id, {
      videoSegments: 3,
      videoSegmentPrompts: ['shot 1 start', 'shot 2 wave', 'shot 3 finale'],
      overrides: { seed: 42 },
    });
    const done1 = await mgr.waitForJob('u1', job1.id, 10000);
    assert.equal(done1.status, 'completed');
    assert.equal(promptCalls.length, 3);
    assert.equal(uploadCalls.length, 2);
    assert.equal(uploadCalls[0].subfolder, 'agentchat_chain');
    assert.equal(freeCalls.length, 3); // preflight + two inter-segment flushes
    assert.ok(freeCalls.every(call => call.onlyIfQueueIdle === true));
    assert.equal(stitchCalls.length, 1);
    assert.equal(stitchCalls[0].segPaths.length, 3);

    // Verify graph 1 has T2V + tail export, graph 2 has I2V with uploaded seg1 tail + prompt 2 + tail export, graph 3 has I2V with seg2 tail + prompt 3 + no tail export
    assert.ok(!Object.values(promptCalls[0]).some((n) => n.class_type === 'LoadImage'));
    assert.ok(Object.values(promptCalls[0]).some((n) => n.class_type === 'SaveImage'));
    assert.ok(Object.values(promptCalls[1]).some((n) => n.class_type === 'LoadImage' && n.inputs.image.startsWith('agentchat_chain/')));
    assert.ok(Object.values(promptCalls[1]).some((n) => n.class_type === 'CLIPTextEncode' && n.inputs.text === 'shot 2 wave'));
    assert.ok(Object.values(promptCalls[2]).some((n) => n.class_type === 'LoadImage' && n.inputs.image.startsWith('agentchat_chain/')));
    assert.ok(!Object.values(promptCalls[2]).some((n) => n.class_type === 'SaveImage'));

    assert.equal(done1.outputs.length, 1);
    assert.equal(done1.outputs[0].stitched, true);
    assert.equal(done1.outputs[0].segmentTotal, 3);
    // Temp segments deleted after stitching
    const ownerOutDir = path.join(tmpData, 'comfy-studio', 'outputs', 'u1');
    assert.ok(!fs.existsSync(stitchCalls[0].segPaths[0]));
    assert.ok(fs.existsSync(path.join(ownerOutDir, done1.outputs[0].filename)));

    // Verify fallback keeps all 3 segments if stitching fails
    stitchFailMode = true;
    const job2 = await mgr.enqueueJob('u1', createdWan.workflow.id, { videoSegments: 3, overrides: { seed: 77 } });
    const done2 = await mgr.waitForJob('u1', job2.id, 10000);
    assert.equal(done2.status, 'completed');
    assert.equal(done2.outputs.length, 3);
    assert.equal(done2.outputs[0].segmentIndex, 1);
    assert.equal(done2.outputs[2].segmentTotal, 3);
    assert.ok(done2.degradationHistory.some((d) => /保留全部 3 段/.test(d)));
  } finally {
    mgr?.dispose();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('stitchVideoSegments merges real MP4 clips with local ffmpeg and trims overlap frame cleanly', async (t) => {
  const ffmpegBin = await findFfmpegBinary('');
  if (!ffmpegBin) {
    t.skip('ffmpeg binary unavailable on host');
    return;
  }
  const tmpDir = makeTempDir('comfy-ffmpeg-');
  try {
    const seg1 = path.join(tmpDir, 'seg1.mp4');
    const seg2 = path.join(tmpDir, 'seg2.mp4');
    const merged = path.join(tmpDir, 'merged.mp4');
    execFileSync(ffmpegBin, ['-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=16:d=0.5', '-pix_fmt', 'yuv420p', '-y', seg1], { windowsHide: true });
    execFileSync(ffmpegBin, ['-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=16:d=0.5', '-pix_fmt', 'yuv420p', '-y', seg2], { windowsHide: true });

    const res = await stitchVideoSegments([seg1, seg2], merged, { fps: 16, dropOverlapFrame: true, ffmpegPath: ffmpegBin });
    assert.equal(res.ok, true);
    const outBuf = fs.readFileSync(merged);
    const magic = detectMediaMagic(outBuf);
    assert.equal(magic?.kind, 'video');
    assert.equal(magic?.ext, 'mp4');
    assert.ok(outBuf.length > 500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unified creative collab room supports multi-workflow binding across image & video while blocking external workflows', async (t) => {
  const tmpData = makeTempDir('comfy-unified-data-');
  const tmpComfy = makeTempDir('comfy-unified-dir-');
  fs.mkdirSync(path.join(tmpComfy, 'models', 'checkpoints'), { recursive: true });
  fs.writeFileSync(path.join(tmpComfy, 'models', 'checkpoints', 'Illustrious-XL-v0.1.safetensors'), 'ckpt');

  const mgr = createComfyStudioManager({
    dataDir: tmpData,
    detectComfyDirFn: () => tmpComfy,
    comfyClientFactory: () => ({
      health: async () => ({ online: false, baseUrl: 'http://127.0.0.1:8188', latencyMs: 1 }),
      getObjectInfo: async () => ({}),
    }),
    hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, systemRamGB: 32, canCpuOffload: true }),
  });

  t.after(async () => {
    mgr.dispose();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  });

  assert.deepEqual(roomWorkflowIds({ comfyWorkflowId: 'w1' }), ['w1']);
  assert.deepEqual(roomWorkflowIds({ comfyWorkflowId: 'w2', comfyWorkflowIds: ['w1', 'w2', ''] }), ['w1', 'w2']);
  assert.equal(roomWorkflowBindingKey({ comfyWorkflowId: 'w2', comfyWorkflowIds: ['w1'] }), 'w1,w2');

  const { workflow: imgWf } = await mgr.createWorkflowFromPreset('owner-1', { presetId: 'illustrious-xl', name: '生图流程', autoAdapt: false });
  const { workflow: vidWf } = await mgr.createWorkflowFromPreset('owner-1', { presetId: 'wan22-i2v-a14b-gguf', name: '视频流程', autoAdapt: false });
  const { workflow: extWf } = await mgr.createWorkflowFromPreset('owner-1', { presetId: 'illustrious-xl', name: '未绑定流程', autoAdapt: false });

  const unifiedRoom = {
    id: 'room-unified',
    ownerId: 'owner-1',
    comfyStudioEnabled: true,
    comfyWorkflowId: vidWf.id,
    comfyWorkflowIds: [imgWf.id, vidWf.id],
    permissionMode: 'full',
  };

  const tools = mgr.createCollabComfyTools({
    ownerId: 'owner-1',
    room: unifiedRoom,
    isLocal: true,
    permissionMode: 'full',
    isWorkflowBoundToOtherRoom: () => false,
    onBindWorkflow: (wfId) => {
      if (!unifiedRoom.comfyWorkflowIds.includes(wfId)) unifiedRoom.comfyWorkflowIds.push(wfId);
      unifiedRoom.comfyWorkflowId = wfId;
    },
  });

  // comfy_list_workflows lists BOTH image & video workflows bound to the unified room, excludes unbound extWf
  const listOut = JSON.parse(await tools.execute('comfy_list_workflows', {}));
  assert.equal(listOut.boundWorkflowId, vidWf.id);
  assert.deepEqual(listOut.boundWorkflowIds, [imgWf.id, vidWf.id]);
  assert.deepEqual(listOut.workflows.map((w) => w.id).sort(), [imgWf.id, vidWf.id].sort());
  assert.equal(listOut.workflows.find((w) => w.id === vidWf.id)?.isActiveFocus, true);
  assert.equal(listOut.workflows.find((w) => w.id === imgWf.id)?.isActiveFocus, false);

  // Can inspect both active focus (vidWf) and co-bound image workflow (imgWf), while extWf is blocked
  const gotDefault = JSON.parse(await tools.execute('comfy_get_workflow', {}));
  assert.equal(gotDefault.id, vidWf.id);
  const gotImg = JSON.parse(await tools.execute('comfy_get_workflow', { workflowId: imgWf.id }));
  assert.equal(gotImg.id, imgWf.id);
  const blockedExt = await tools.execute('comfy_get_workflow', { workflowId: extWf.id });
  assert.match(blockedExt, /禁止跨工作流访问/);

  // Creative context snapshot lists peer bound workflows in the unified room
  const snap = await mgr.buildCreativeContextSnapshot('owner-1', vidWf.id, {
    isLocal: true,
    compact: true,
    roomId: unifiedRoom.id,
    boundWorkflowIds: unifiedRoom.comfyWorkflowIds,
  });
  assert.ok(snap.promptText.includes('同创作室统一绑定的全部工作流'));
  assert.ok(snap.promptText.includes(imgWf.id));
  assert.ok(snap.promptText.includes(vidWf.id));
});

test('Wan 2.2 LightX2V dual-expert LoRA acceleration, optional catalog slots, GGUF VRAM offload estimate, and 20-segment relay clamp', async () => {
  const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9800, systemRamGB: 32, canCpuOffload: true };
  const baseInv = {
    unets: ['Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf', 'Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf'],
    diffusionModels: [],
    clips: ['umt5_xxl_fp8_e4m3fn_scaled.safetensors'],
    vaes: ['wan_2.1_vae.safetensors'],
    loras: [],
    ggufSupported: true,
    customNodes: ['ComfyUI-GGUF'],
    fileDetails: {
      'unets:Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf': { sizeMB: 9205 },
      'unets:Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf': { sizeMB: 9205 },
    },
  };

  // 1. Optional LightX2V slots do NOT make wan22-i2v-a14b-gguf appear missing when base models exist
  const cat = matchCatalogToEnvironment(hw11, baseInv, { style: 'video' });
  const wan22Item = cat.items.find((i) => i.id === 'wan22-i2v-a14b-gguf');
  assert.ok(wan22Item);
  assert.equal(wan22Item.installedStatus, 'ready');
  assert.equal(wan22Item.missingAssets.length, 0);
  const optSlots = wan22Item.assetChecks.filter((a) => a.slot === 'loraLightx2vHigh' || a.slot === 'loraLightx2vLow');
  assert.equal(optSlots.length, 2);
  assert.ok(optSlots.every((a) => a.required === false && a.downloadable === true && a.found === false));

  // Explicit slot resolution returns both verified LightX2V LoRA download specs targeting models/loras
  const l2vSpecs = resolveCatalogDownloadSpecs('wan22-i2v-a14b-gguf', 'mid_vram', ['loraLightx2vHigh', 'loraLightx2vLow']);
  assert.equal(l2vSpecs.length, 2);
  assert.ok(l2vSpecs.every((s) => s.targetSubdir === 'loras' && s.required === false && /^[0-9a-f]{40}$/i.test(s.revision) && /^[0-9a-f]{64}$/.test(s.sha256)));

  // 2. Compiling wan22_moe_video with lightx2vEnabled wires LoraLoaderModelOnly on BOTH 1a and 1b before 6a/6b
  const invWithL2v = {
    ...baseInv,
    loras: [
      'Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors',
      'Wan_2_2_I2V_A14B_LOW_lightx2v_4step_lora_260412_rank_64_fp16.safetensors',
    ],
  };
  const wfBase = buildPresetWorkflow('wan22-i2v-a14b-gguf', { hardware: hw11, inventory: invWithL2v });
  assert.equal(wfBase.graph['1a_l2v'], undefined);
  assert.equal(wfBase.graph['1b_l2v'], undefined);
  assert.deepEqual(wfBase.graph['6a'].inputs.model, ['1a', 0]);

  const wfFast = compileWorkflowGraph({
    ...wfBase,
    params: { ...wfBase.params, lightx2vEnabled: true, steps: 6, cfg: 1.0 },
  }, { hardware: hw11, inventory: invWithL2v });
  assert.equal(wfFast.graph['1a_l2v']?.class_type, 'LoraLoaderModelOnly');
  assert.equal(wfFast.graph['1b_l2v']?.class_type, 'LoraLoaderModelOnly');
  assert.equal(wfFast.graph['1a_l2v'].inputs.lora_name, 'Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors');
  assert.equal(wfFast.graph['1b_l2v'].inputs.lora_name, 'Wan_2_2_I2V_A14B_LOW_lightx2v_4step_lora_260412_rank_64_fp16.safetensors');
  assert.deepEqual(wfFast.graph['6a'].inputs.model, ['1a_l2v', 0]);
  assert.deepEqual(wfFast.graph['6b'].inputs.model, ['1b_l2v', 0]);
  assert.equal(wfFast.graph['9a'].inputs.steps, 6);
  assert.equal(wfFast.graph['9a'].inputs.cfg, 1.0);
  // LightX2V asymmetric detail split: 6 steps -> 2 HighNoise + 4 LowNoise for sharper textures
  assert.equal(wfFast.graph['9a'].inputs.end_at_step, 3);
  assert.equal(wfFast.graph['9b'].inputs.start_at_step, 3);
  assert.equal(wfFast.graph['9b'].inputs.end_at_step, 6);

  // 8-step LightX2V also biases toward LowNoise detail expert (3 High + 5 Low)
  const wfFast8 = compileWorkflowGraph({
    ...wfBase,
    params: { ...wfBase.params, lightx2vEnabled: true, steps: 8, cfg: 1.0 },
  }, { hardware: hw11, inventory: invWithL2v });
  assert.equal(wfFast8.graph['9a'].inputs.end_at_step, 4);
  assert.equal(wfFast8.graph['9b'].inputs.start_at_step, 4);
  assert.equal(wfFast8.graph['9b'].inputs.end_at_step, 8);

  // 3. GGUF VRAM estimator reflects LowVRAM RAM streaming on 11 GB GPU + 32 GB RAM instead of misleading 15.1 GB high_risk
  const vramEst = estimateGraphVramMB(wfBase.graph, baseInv, hw11);
  assert.equal(vramEst.ggufOffloaded, true);
  assert.ok(vramEst.estimatedGB < 11.0, `Expected offloaded estimate < 11.0 GB, got ${vramEst.estimatedGB}`);
  assert.notEqual(vramEst.level, 'high_risk');
});

test('Keyframe-bridged long video (videoKeyframes + hardCut + auto-staging) and comfy_director_make_long_video tool', async () => {
  const tmpData = makeTempDir('comfy-kf-bridge-');
  const tmpComfy = makeTempDir('comfy-kf-dir-');
  const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d0000000866726565', 'hex');

  createFakeComfyDir(tmpComfy);
  fs.writeFileSync(path.join(tmpComfy, 'models', 'checkpoints', 'illustriousXL_v01.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(tmpComfy, 'models', 'unet', 'Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf'), Buffer.alloc(64));
  fs.writeFileSync(path.join(tmpComfy, 'models', 'unet', 'Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf'), Buffer.alloc(64));
  fs.writeFileSync(path.join(tmpComfy, 'models', 'clip', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(tmpComfy, 'models', 'vae', 'wan_2.1_vae.safetensors'), makeValidSafetensorsBuffer());

  const submittedGraphs = [];
  const uploadedFiles = [];
  const stitchCalls = [];
  const fakeOutputs = new Map();
  let promptSeq = 0;

  const fakeClient = {
    async health() { return { online: true }; },
    async getObjectInfo() {
      return {
        CheckpointLoaderSimple: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        UnetLoaderGGUF: { input: { required: {} } },
        CLIPLoader: { input: { required: { type: [['wan', 'hunyuan_video']] } } },
        VAELoader: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        EmptyHunyuanLatentVideo: { input: { required: {} } },
        LoadImage: { input: { required: {} } },
        WanImageToVideo: { input: { required: {} } },
        WanFirstLastFrameToVideo: { input: { required: {} } },
        KSamplerAdvanced: { input: { required: {} } },
        CreateVideo: { input: { required: {} } },
        SaveVideo: { input: { required: {} } },
        LoraLoaderModelOnly: { input: { required: {} } },
      };
    },
    async freeMemory() { return { ok: true }; },
    async uploadImage(buf, filename, opts = {}) {
      uploadedFiles.push({ filename, subfolder: opts.subfolder || '', bytes: buf.length });
      return { name: filename, subfolder: opts.subfolder || '' };
    },
    async executePromptWithWatch(graph, _cid, callbacks) {
      promptSeq += 1;
      const pid = `pid_${promptSeq}`;
      submittedGraphs.push({ pid, graph });
      const outEntries = {};
      const saveVidId = Object.keys(graph).find((k) => graph[k].class_type === 'SaveVideo');
      const saveImgId = Object.keys(graph).find((k) => graph[k].class_type === 'SaveImage');
      if (saveVidId) {
        const vFn = `${pid}.mp4`;
        fakeOutputs.set(vFn, Buffer.concat([fakeMp4, Buffer.from(`_${promptSeq}`)]));
        outEntries[saveVidId] = { videos: [{ filename: vFn, subfolder: '', type: 'output' }] };
      } else if (saveImgId) {
        const iFn = `${pid}.png`;
        fakeOutputs.set(iFn, TINY_PNG);
        outEntries[saveImgId] = { images: [{ filename: iFn, subfolder: '', type: 'output' }] };
      }
      callbacks?.onQueued?.(pid);
      return { promptId: pid, executedOutputs: outEntries };
    },
    async getHistory() { return {}; },
    async fetchOutput({ filename }) {
      return fakeOutputs.get(filename) || Buffer.alloc(0);
    },
  };

  const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9800, ramTotalGB: 32, canCpuOffload: true };
  const mgr = createComfyStudioManager({
    dataDir: tmpData,
    detectComfyDirFn: () => tmpComfy,
    comfyClientFactory: () => fakeClient,
    hardwareProfiler: async () => hw11,
    stitchVideosFn: async (segPaths, outPath, opts) => {
      stitchCalls.push({ segPaths: [...segPaths], outPath, opts });
      fs.writeFileSync(outPath, Buffer.concat([fakeMp4, Buffer.from('_bridged')]));
      return { ok: true, outPath };
    },
  });

  const { workflow: imgWf } = await mgr.createWorkflowFromPreset('u1', { presetId: 'illustrious-xl', name: '生图流程', autoAdapt: false });
  const { workflow: vidWf } = await mgr.createWorkflowFromPreset('u1', { presetId: 'wan22-i2v-a14b-gguf', name: '视频流程', autoAdapt: false });

  // 1. Direct videoKeyframes bridge (3 keyframes -> 2 segments; seg 0 smooth FLF2V, seg 1 hardCut I2V)
  const ownerOutDir = path.join(tmpData, 'comfy-studio', 'outputs', 'u1');
  fs.mkdirSync(ownerOutDir, { recursive: true });
  fs.writeFileSync(path.join(ownerOutDir, 'kf_a.png'), TINY_PNG);
  fs.writeFileSync(path.join(ownerOutDir, 'kf_b.png'), TINY_PNG);
  fs.writeFileSync(path.join(ownerOutDir, 'kf_c.png'), TINY_PNG);

  const bridgeJob = await mgr.enqueueJob('u1', vidWf.id, {
    videoKeyframes: [
      { image: 'kf_a.png', hardCut: false },
      { image: 'kf_b.png', hardCut: true },
      { image: 'kf_c.png', hardCut: false },
    ],
    videoSegmentPrompts: ['smooth smile to turn', 'hard cut close up wave'],
    overrides: { seed: 101 },
  });
  const bridgeDone = await mgr.waitForJob('u1', bridgeJob.id, 10000);
  assert.equal(bridgeDone.status, 'completed', bridgeDone.error || '');
  assert.equal(bridgeDone.outputs.length, 1);
  assert.equal(bridgeDone.outputs[0].bridged, true);
  assert.equal(bridgeDone.outputs[0].keyframeCount, 3);
  assert.equal(bridgeDone.outputs[0].segmentTotal, 2);
  // All 3 local studio outputs were auto-staged into ComfyUI agentchat_kf/
  assert.equal(uploadedFiles.filter((u) => u.subfolder === 'agentchat_kf').length, 3);
  // Segment 0 used WanFirstLastFrameToVideo (start+end), Segment 1 (hardCut) used WanImageToVideo (start only)
  assert.equal(submittedGraphs[0].graph['8']?.class_type, 'WanFirstLastFrameToVideo');
  assert.equal(submittedGraphs[1].graph['8']?.class_type, 'WanImageToVideo');
  assert.equal(stitchCalls.length, 1);
  assert.deepEqual(stitchCalls[0].opts.dropOverlapFlags, [false, true]);

  // 2. comfy_director_make_long_video tool (full_auto: generates 2 keyframes via imgWf + bridges via vidWf)
  const unifiedRoom = {
    id: 'room_dir_test',
    ownerId: 'u1',
    comfyStudioEnabled: true,
    comfyWorkflowId: vidWf.id,
    comfyWorkflowIds: [imgWf.id, vidWf.id],
    permissionMode: 'full',
  };
  const tools = mgr.createCollabComfyTools({
    ownerId: 'u1',
    room: unifiedRoom,
    isLocal: true,
    permissionMode: 'full',
  });
  assert.ok(tools.names.has('comfy_director_make_long_video'));
  const dirOut = JSON.parse(await tools.execute('comfy_director_make_long_video', {
    keyframes: [
      { prompt: 'anime girl by sunlit window smiling' },
      { prompt: 'anime girl walking closer waving hand' },
    ],
    transitions: [{ prompt: 'smooth walking forward, gentle hair motion' }],
    mode: 'full_auto',
    waitVideo: true,
    length: 49,
  }));
  assert.equal(dirOut.ok, true);
  assert.equal(dirOut.keyframes.length, 2);
  assert.equal(dirOut.keyframes[0].reused, false);
  assert.equal(dirOut.videoJob.status, 'completed');
  assert.equal(dirOut.videoJob.outputs[0].bridged, true);
  assert.equal(dirOut.videoJob.outputs[0].keyframeCount, 2);

  // 3. Auto aspect-ratio matching for portrait 1328x2000 into landscape 832x512
  assert.deepEqual(probeImageDimensions(TINY_PNG), { width: 1, height: 1 });
  const matchedPort = computeMatchedVideoResolution(1328, 2000, 832, 512);
  assert.ok(matchedPort && matchedPort.height > matchedPort.width, 'Expected vertical portrait video resolution');
  assert.equal(matchedPort.width % 16, 0);
  assert.equal(matchedPort.height % 16, 0);
  assert.equal(computeMatchedVideoResolution(832, 480, 832, 512), null);

  mgr.dispose();
  await removeStudioFixture(tmpData);
  await removeStudioFixture(tmpComfy);
});

test('Community enhancers catalog, GPU accel flags, buildVideoUpscaleGraph, and POST /api/collab/comfy/videos/enhance', async () => {
  // 1. Hardware profiler flags for RTX 2080 Ti (Turing) vs RTX 4090 (Ada) vs RTX 3090 (Ampere)
  const fl2080 = detectGpuArchFlags('NVIDIA GeForce RTX 2080 Ti');
  assert.equal(fl2080.supportsNativeFp8, false);
  assert.equal(fl2080.supportsSageAttention, false);
  assert.equal(fl2080.supportsFastFp16Accum, true);

  const fl4090 = detectGpuArchFlags('NVIDIA GeForce RTX 4090');
  assert.equal(fl4090.supportsNativeFp8, true);
  assert.equal(fl4090.supportsSageAttention, true);
  assert.equal(fl4090.supportsFastFp16Accum, true);

  const fl3090 = detectGpuArchFlags('NVIDIA GeForce RTX 3090');
  assert.equal(fl3090.supportsNativeFp8, false);
  assert.equal(fl3090.supportsSageAttention, true);
  assert.equal(fl3090.supportsFastFp16Accum, true);

  // 2. Every COMMUNITY_ENHANCERS entry has pinned 40-char commit SHA, 64-char sha256, and resolves via enhancer:<id>
  assert.ok(COMMUNITY_ENHANCERS.length >= 8);
  for (const item of COMMUNITY_ENHANCERS) {
    const specs = resolveEnhancerDownloadSpecs(`enhancer:${item.id}`);
    assert.ok(specs.length >= 1, `enhancer ${item.id} must resolve >= 1 download spec`);
    for (const s of specs) {
      assert.match(s.revision, /^[0-9a-f]{40}$/i, `${item.id} revision must be pinned 40-char commit SHA`);
      assert.match(s.sha256, /^[0-9a-f]{64}$/, `${item.id} sha256 must be 64-char hex`);
      assert.ok(s.expectedBytes > 0, `${item.id} expectedBytes > 0`);
      assert.ok(['upscale_models', 'loras'].includes(s.targetSubdir), `${item.id} subdir allowlisted`);
    }
  }
  const evalEmpty = evaluateEnhancersAgainstInventory({ upscalers: [], loras: [] }, { gpuName: 'RTX 2080 Ti', arch: fl2080 });
  assert.equal(evalEmpty.items.find((x) => x.id === 'upscale-animesharp-4x')?.installed, false);
  assert.equal(evalEmpty.gpuAccel.supportsSageAttention, false);
  assert.equal(evalEmpty.gpuAccel.supportsFastFp16Accum, true);

  const evalReady = evaluateEnhancersAgainstInventory({
    upscalers: ['4x-AnimeSharp.safetensors'],
    loras: ['dmd2_sdxl_4step_lora_fp16.safetensors'],
  }, { gpuName: 'RTX 4090', arch: fl4090 });
  assert.equal(evalReady.items.find((x) => x.id === 'upscale-animesharp-4x')?.installed, true);
  assert.equal(evalReady.items.find((x) => x.id === 'sdxl-dmd2-4step')?.installed, true);
  assert.equal(evalReady.gpuAccel.supportsSageAttention, true);
  assert.equal(evalReady.gpuAccel.supportsNativeFp8, true);

  // 3. buildVideoUpscaleGraph uses 100% built-in ComfyUI core nodes
  const upGraph = buildVideoUpscaleGraph({
    videoFile: 'agentchat_up_test.mp4',
    upscalerName: '4x-AnimeSharp.safetensors',
    scaleBy: 0.5,
  });
  assert.equal(upGraph['1'].class_type, 'LoadVideo');
  assert.equal(upGraph['2'].class_type, 'GetVideoComponents');
  assert.equal(upGraph['3'].class_type, 'UpscaleModelLoader');
  assert.equal(upGraph['3'].inputs.model_name, '4x-AnimeSharp.safetensors');
  assert.equal(upGraph['4'].class_type, 'ImageUpscaleWithModel');
  assert.equal(upGraph['5'].class_type, 'ImageScaleBy');
  assert.equal(upGraph['5'].inputs.scale_by, 0.5);
  assert.equal(upGraph['6'].class_type, 'CreateVideo');
  assert.equal(upGraph['7'].class_type, 'SaveVideo');

  // 4. Studio manager POST /api/collab/comfy/videos/enhance (MISSING_UPSCALER -> 400; installed -> 202 + completed HD MP4)
  const tmpData = makeTempDir('comfy-vid-enh-');
  const tmpComfy = makeTempDir('comfy-vid-enh-dir-');
  const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d0000000866726565', 'hex');
  createFakeComfyDir(tmpComfy);
  fs.mkdirSync(path.join(tmpComfy, 'models', 'upscale_models'), { recursive: true });
  fs.mkdirSync(path.join(tmpComfy, 'input'), { recursive: true });

  const ownerOutDir = path.join(tmpData, 'comfy-studio', 'outputs', 'u1');
  fs.mkdirSync(ownerOutDir, { recursive: true });
  fs.writeFileSync(path.join(ownerOutDir, 'src_clip.mp4'), fakeMp4);

  const seenGraphs = [];
  const fakeClient = {
    async health() { return { online: true }; },
    async getObjectInfo() {
      return {
        CheckpointLoaderSimple: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        UnetLoaderGGUF: { input: { required: {} } },
        CLIPLoader: { input: { required: { type: [['wan', 'hunyuan_video']] } } },
        VAELoader: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        EmptyHunyuanLatentVideo: { input: { required: {} } },
        LoadImage: { input: { required: {} } },
        WanImageToVideo: { input: { required: {} } },
        WanFirstLastFrameToVideo: { input: { required: {} } },
        KSamplerAdvanced: { input: { required: {} } },
        CreateVideo: { input: { required: {} } },
        SaveVideo: { input: { required: {} } },
        LoraLoaderModelOnly: { input: { required: {} } },
      };
    },
    async freeMemory() { return { ok: true }; },
    async executePromptWithWatch(graph, _cid, cb) {
      seenGraphs.push(graph);
      cb?.onQueued?.('pid_up_1');
      return {
        promptId: 'pid_up_1',
        executedOutputs: { '7': { videos: [{ filename: 'up_out.mp4', subfolder: '', type: 'output' }] } },
      };
    },
    async getHistory() { return {}; },
    async fetchOutput() { return Buffer.concat([fakeMp4, Buffer.from('_hd2x')]); },
  };

  const mgr = createComfyStudioManager({
    dataDir: tmpData,
    detectComfyDirFn: () => tmpComfy,
    comfyClientFactory: () => fakeClient,
    hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9500, ramTotalGB: 32, gpuName: 'RTX 2080 Ti', ...fl2080 }),
  });

  const callRoute = async (method, urlPath, bodyObj = null) => {
    const req = { method, headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } };
    let outStatus = 0;
    let outBody = '';
    const res = {
      writeHead(code) { outStatus = code; },
      end(chunk) { outBody = String(chunk || ''); },
      setHeader() {},
    };
    const handled = await mgr.handleRoute(req, res, new URL(`http://127.0.0.1:3323${urlPath}`), 'u1', {
      isLocal: true,
      body: async () => bodyObj || {},
      json: (_r, code, payload) => { outStatus = code; outBody = JSON.stringify(payload); },
    });
    assert.equal(handled, true);
    return { status: outStatus, data: outBody ? JSON.parse(outBody) : null };
  };

  // Config PUT persists GPU launch acceleration flags
  const cfgPut = await callRoute('PUT', '/api/collab/comfy/config', {
    comfyLaunchFastFp16: true,
    comfyLaunchSageAttention: true,
    comfyLaunchFastFp8: false,
  });
  assert.equal(cfgPut.status, 200);
  assert.equal(cfgPut.data.config.comfyLaunchFastFp16, true);
  assert.equal(cfgPut.data.config.comfyLaunchSageAttention, true);
  assert.equal(cfgPut.data.config.comfyLaunchFastFp8, false);

  // Missing upscaler returns 400 MISSING_UPSCALER with 1-click downloadPresetId
  const missRes = await callRoute('POST', '/api/collab/comfy/videos/enhance', { filename: 'src_clip.mp4', interpolate2x: false });
  assert.equal(missRes.status, 400);
  assert.equal(missRes.data.code, 'MISSING_UPSCALER');
  assert.equal(missRes.data.downloadPresetId, 'enhancer:upscale-animesharp-4x');

  // Install 4x-AnimeSharp.safetensors -> enhance succeeds & cleans up staged input MP4
  fs.writeFileSync(path.join(tmpComfy, 'models', 'upscale_models', '4x-AnimeSharp.safetensors'), makeValidSafetensorsBuffer());
  const okRes = await callRoute('POST', '/api/collab/comfy/videos/enhance', { filename: 'src_clip.mp4', interpolate2x: false });
  assert.equal(okRes.status, 202, okRes.data.error);
  assert.equal(okRes.data.upscaler, '4x-AnimeSharp.safetensors');
  const doneJob = await mgr.waitForJob('u1', okRes.data.job.id, 8000);
  assert.equal(doneJob.status, 'completed', doneJob.error || '');
  assert.equal(doneJob.outputs.length, 1);
  assert.equal(doneJob.outputs[0].enhanced, true);
  assert.equal(doneJob.outputs[0].upscaleModel, '4x-AnimeSharp.safetensors');
  assert.equal(doneJob.outputs[0].sourceFilename, 'src_clip.mp4');
  assert.equal(seenGraphs.length, 1);
  assert.equal(seenGraphs[0]['3'].inputs.model_name, '4x-AnimeSharp.safetensors');

  mgr.dispose();
  await removeStudioFixture(tmpData);
  await removeStudioFixture(tmpComfy);
});

test('extractComfyActionBlock ignores inline prose mentions, planComfyAction supports video params & directorLongVideo, and startDirectorLongVideoFromAction executes pipeline', async () => {
  // 1. Inline prose mention of ```comfy-action``` must NOT trigger parseError or truncate reply text
  const proseReply = '如果你愿意，我可以用 ```` ```comfy-action ```` 改「Anima Turbo v1.1」，再回复我一句即可。';
  const extProse = extractComfyActionBlock(proseReply);
  assert.equal(extProse.payload, null);
  assert.equal(extProse.parseError, false);
  assert.equal(extProse.displayText, proseReply);

  // Real standalone fenced block extracts cleanly
  const fencedReply = [
    '已为你拆好 2 镜分镜：',
    '```comfy-action',
    JSON.stringify({
      summary: '2 镜长视频分镜方案',
      params: { length: 81, fps: 16, videoSegments: 2, lightx2vEnabled: true },
      directorLongVideo: {
        mode: 'full_auto',
        length: 49,
        keyframes: [
          { prompt: '1girl by window smiling' },
          { prompt: '1girl turning toward camera waving', hardCut: false },
        ],
        transitions: [{ prompt: 'she turns smoothly and waves', hardCut: false }],
      },
    }),
    '```',
  ].join('\n');
  const extReal = extractComfyActionBlock(fencedReply);
  assert.equal(extReal.parseError, false);
  assert.ok(extReal.payload);
  assert.equal(extReal.displayText, '已为你拆好 2 镜分镜：');

  // 2. planComfyAction whitelists video params & directorLongVideo (high risk, confirm-only)
  const fakeVidWf = {
    id: 'wf_vid_1',
    name: 'Wan2.2',
    kind: 'video',
    params: { length: 49, fps: 16, videoSegments: 1, lightx2vEnabled: false },
    loras: [],
  };
  const planned = planComfyAction(fakeVidWf, extReal.payload, { inventory: { loras: [] } });
  assert.equal(planned.ignored.length, 0, `unexpected ignored: ${JSON.stringify(planned.ignored)}`);
  assert.equal(planned.patchInput.params.length, 81);
  assert.equal(planned.patchInput.params.videoSegments, 2);
  assert.equal(planned.patchInput.params.lightx2vEnabled, true);
  assert.equal(planned.hasDirector, true);
  assert.equal(planned.hasRun, true);
  assert.equal(planned.risk, 'high');
  assert.equal(planned.directorLongVideo.keyframes.length, 2);
  assert.equal(planned.directorLongVideo.mode, 'full_auto');

  // 3. startDirectorLongVideoFromAction runs async keyframe generation -> bridged video job
  const tmpData = makeTempDir('comfy-dir-act-');
  const tmpComfy = makeTempDir('comfy-dir-act-dir-');
  const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d0000000866726565', 'hex');
  createFakeComfyDir(tmpComfy);
  fs.writeFileSync(path.join(tmpComfy, 'models', 'checkpoints', 'illustriousXL_v01.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(tmpComfy, 'models', 'unet', 'Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf'), Buffer.alloc(64));
  fs.writeFileSync(path.join(tmpComfy, 'models', 'unet', 'Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf'), Buffer.alloc(64));
  fs.writeFileSync(path.join(tmpComfy, 'models', 'clip', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'), makeValidSafetensorsBuffer());
  fs.writeFileSync(path.join(tmpComfy, 'models', 'vae', 'wan_2.1_vae.safetensors'), makeValidSafetensorsBuffer());

  let seq = 0;
  const fakeOutputs = new Map();
  const fakeClient = {
    async health() { return { online: true }; },
    async getObjectInfo() {
      return {
        CheckpointLoaderSimple: { input: { required: {} } },
        CLIPTextEncode: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        VAEDecodeTiled: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        UnetLoaderGGUF: { input: { required: {} } },
        CLIPLoader: { input: { required: { type: [['wan', 'hunyuan_video']] } } },
        VAELoader: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        EmptyHunyuanLatentVideo: { input: { required: {} } },
        LoadImage: { input: { required: {} } },
        WanImageToVideo: { input: { required: {} } },
        WanFirstLastFrameToVideo: { input: { required: {} } },
        KSamplerAdvanced: { input: { required: {} } },
        CreateVideo: { input: { required: {} } },
        SaveVideo: { input: { required: {} } },
        LoraLoaderModelOnly: { input: { required: {} } },
      };
    },
    async freeMemory() { return { ok: true }; },
    async uploadImage(_buf, filename, opts = {}) { return { name: filename, subfolder: opts.subfolder || '' }; },
    async executePromptWithWatch(graph, _cid, cb) {
      seq += 1;
      const pid = `diract_${seq}`;
      const out = {};
      const saveVid = Object.keys(graph).find((k) => graph[k].class_type === 'SaveVideo');
      const saveImg = Object.keys(graph).find((k) => graph[k].class_type === 'SaveImage');
      if (saveVid) {
        fakeOutputs.set(`${pid}.mp4`, fakeMp4);
        out[saveVid] = { videos: [{ filename: `${pid}.mp4`, subfolder: '', type: 'output' }] };
      } else if (saveImg) {
        fakeOutputs.set(`${pid}.png`, TINY_PNG);
        out[saveImg] = { images: [{ filename: `${pid}.png`, subfolder: '', type: 'output' }] };
      }
      cb?.onQueued?.(pid);
      return { promptId: pid, executedOutputs: out };
    },
    async getHistory() { return {}; },
    async fetchOutput({ filename }) { return fakeOutputs.get(filename) || Buffer.alloc(0); },
  };
  const mgr = createComfyStudioManager({
    dataDir: tmpData,
    detectComfyDirFn: () => tmpComfy,
    comfyClientFactory: () => fakeClient,
    hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9800, ramTotalGB: 32, canCpuOffload: true }),
    stitchVideosFn: async (_segs, outPath) => {
      fs.writeFileSync(outPath, fakeMp4);
      return { ok: true, outPath };
    },
  });
  const { workflow: imgWf } = await mgr.createWorkflowFromPreset('u1', { presetId: 'illustrious-xl', name: '生图', autoAdapt: false });
  const { workflow: vidWf } = await mgr.createWorkflowFromPreset('u1', { presetId: 'wan22-i2v-a14b-gguf', name: '视频', autoAdapt: false });
  const room = { id: 'room_act_dir', ownerId: 'u1', comfyStudioEnabled: true, comfyWorkflowId: vidWf.id, comfyWorkflowIds: [imgWf.id, vidWf.id] };

  const started = mgr.startDirectorLongVideoFromAction('u1', {
    room,
    directorLongVideo: planned.directorLongVideo,
    isLocal: true,
  });
  assert.equal(started.ok, true);
  assert.equal(started.keyframeCount, 2);
  const finished = await started.promise;
  assert.equal(finished.ok, true, finished.error || '');
  assert.ok(finished.videoJobId, 'expected queued bridged video job id');
  const vidDone = await mgr.waitForJob('u1', finished.videoJobId, 8000);
  assert.equal(vidDone.status, 'completed', vidDone.error || '');
  assert.equal(vidDone.outputs[0].bridged, true);

  mgr.dispose();
  await removeStudioFixture(tmpData);
  await removeStudioFixture(tmpComfy);
});

test('Differential Inpaint graph compiler, anatomy guard tags, and POST /api/collab/comfy/images/inpaint replace director shots cleanly', async () => {
  // 1. Anatomy guard helper appends missing tags idempotently for image and video
  const imgNeg = appendAnatomyGuardTags('blurry, lowres', { isVideo: false });
  assert.ok(imgNeg.includes('twisted limbs') && imgNeg.includes('unnatural joints') && imgNeg.includes('extra toes'));
  assert.equal(appendAnatomyGuardTags(imgNeg, { isVideo: false }), imgNeg);
  const vidNeg = appendAnatomyGuardTags('static', { isVideo: true });
  assert.ok(vidNeg.includes('morphing joints') && vidNeg.includes('rubbery legs'));

  // Both modes use DifferentialDiffusion. Structural cleanup requests a pre-wipe explicitly.
  const animaBuilt = buildPresetWorkflow('anima-turbo-gguf', { hardware: null, inventory: null });
  const inpaintAnimaSubtle = buildInpaintGraphFromCompiled(animaBuilt.graph, {
    imageFile: 'src.png',
    maskFile: 'msk.png',
    denoise: 0.55,
    maskGrow: 6,
    seed: 123456,
    tiledVae: true,
    prefix: 'agentchat_fix_subtle',
  });
  const subtleTypes = Object.values(inpaintAnimaSubtle).map((n) => n.class_type);
  assert.ok(subtleTypes.includes('DifferentialDiffusion'));
  assert.ok(!subtleTypes.includes('ImageBlur'));
  assert.equal(validateWorkflowGraph(inpaintAnimaSubtle, { allowUntrusted: false }).valid, true);

  const inpaintAnima = buildInpaintGraphFromCompiled(animaBuilt.graph, {
    imageFile: 'src.png',
    maskFile: 'msk.png',
    denoise: 0.90,
    eraseOldStructure: true,
    maskGrow: 8,
    seed: 123456,
    tiledVae: true,
    prefix: 'agentchat_fix_test',
  });
  const nodeTypes = Object.values(inpaintAnima).map((n) => n.class_type);
  assert.ok(nodeTypes.includes('ImageBlur'), 'structural joint reset should wipe old silhouette with ambient ImageBlur');
  assert.ok(nodeTypes.includes('DifferentialDiffusion'), 'structural cleanup retains feathering at the mask boundary');
  assert.ok(nodeTypes.includes('SetLatentNoiseMask'));
  assert.ok(nodeTypes.includes('VAEEncodeTiled'));
  assert.ok(nodeTypes.includes('ImageToMask'));
  assert.ok(nodeTypes.includes('GrowMask'));
  assert.ok(nodeTypes.includes('ImageCompositeMasked'));
  assert.ok(!nodeTypes.includes('EmptySD3LatentImage'), 'orphan empty latent should be removed');
  const ksampler = Object.values(inpaintAnima).find((n) => n.class_type === 'KSampler');
  assert.equal(ksampler.inputs.denoise, 0.9);
  assert.ok(ksampler.inputs.steps >= 14, 'structural joint reset should boost turbo steps >= 14');
  assert.equal(ksampler.inputs.seed, 123456);
  const vCheck = validateWorkflowGraph(inpaintAnima, { allowUntrusted: false });
  assert.equal(vCheck.valid, true, (vCheck.errors || []).join('; '));

  // 2b. Crop-and-Stitch mode crops context window around circled joint, upscales to target resolution, and stitches back at (x, y)
  const inpaintCropped = buildInpaintGraphFromCompiled(animaBuilt.graph, {
    imageFile: 'src.png',
    maskFile: 'msk.png',
    denoise: 0.9,
    maskGrow: 8,
    cropRegion: { x: 100, y: 800, width: 640, height: 760, targetWidth: 864, targetHeight: 1024 },
    seed: 654321,
    tiledVae: true,
    prefix: 'agentchat_fix_crop',
  });
  const cropTypes = Object.values(inpaintCropped).map((n) => n.class_type);
  assert.ok(cropTypes.includes('ImageCrop'));
  assert.ok(cropTypes.includes('CropMask'));
  assert.ok(cropTypes.includes('MaskToImage'));
  assert.ok(cropTypes.includes('ImageScale'));
  const stitchNode = Object.values(inpaintCropped).find((n) => n.class_type === 'ImageCompositeMasked' && n.inputs?.x === 100 && n.inputs?.y === 800);
  assert.ok(stitchNode, 'expected final stitch ImageCompositeMasked positioned at crop (x=100, y=800)');
  assert.equal(validateWorkflowGraph(inpaintCropped, { allowUntrusted: false }).valid, true);

  // 3. End-to-end POST /api/collab/comfy/images/inpaint enforces local auth, path safety, replaces director shot & cleans staged files
  const tmpData = makeTempDir('comfy-inp-d-');
  const tmpComfy = makeTempDir('comfy-inp-c-');
  let mgr;
  try {
    createFakeComfyDir(tmpComfy);
    const submittedGraphs = [];
    const fakeOutputs = new Map();
    const fakeClient = {
      async health() { return { online: true, systemStats: { devices: [{ name: 'RTX 2080 Ti', vram_total: 11 * 1024 ** 3, vram_free: 9 * 1024 ** 3 }] } }; },
      async getObjectInfo() {
        return {
          CheckpointLoaderSimple: { input: { required: {} } },
          CLIPTextEncode: { input: { required: {} } },
          EmptyLatentImage: { input: { required: {} } },
          KSampler: { input: { required: {} } },
          VAEDecode: { input: { required: {} } },
          VAEDecodeTiled: { input: { required: {} } },
          VAEEncode: { input: { required: {} } },
          VAEEncodeTiled: { input: { required: {} } },
          LoadImage: { input: { required: {} } },
          ImageToMask: { input: { required: {} } },
          GrowMask: { input: { required: {} } },
          SetLatentNoiseMask: { input: { required: {} } },
          DifferentialDiffusion: { input: { required: {} } },
          ImageBlur: { input: { required: {} } },
          ImageCompositeMasked: { input: { required: {} } },
          SaveImage: { input: { required: {} } },
        };
      },
      async freeMemory() { return { ok: true }; },
      async executePromptWithWatch(graph, _cid, cb) {
        submittedGraphs.push(graph);
        const saveId = Object.keys(graph).find((k) => graph[k].class_type === 'SaveImage');
        const fname = `inpaint_res_${submittedGraphs.length}.png`;
        fakeOutputs.set(fname, TINY_PNG);
        cb?.onQueued?.(`pid_${submittedGraphs.length}`);
        return { promptId: `pid_${submittedGraphs.length}`, executedOutputs: { [saveId]: { images: [{ filename: fname, subfolder: '', type: 'output' }] } } };
      },
      async getHistory() { return {}; },
      async fetchOutput({ filename }) { return fakeOutputs.get(filename) || Buffer.alloc(0); },
    };
    mgr = createComfyStudioManager({
      dataDir: tmpData,
      detectComfyDirFn: () => tmpComfy,
      comfyClientFactory: () => fakeClient,
      hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9800, ramTotalGB: 32, canCpuOffload: true }),
    });
    const { workflow: imgWf } = await mgr.createWorkflowFromPreset('u1', { presetId: 'illustrious-xl', name: 'SDXL 生图', autoAdapt: false });

    // Start a 2-shot keyframes_only director run to produce real shot outputs + test anatomyGuard injection
    const dirStarted = mgr.startDirectorLongVideoFromAction('u1', {
      directorLongVideo: {
        mode: 'keyframes_only',
        anatomyGuard: true,
        keyframes: [
          { prompt: '1girl sitting on bed, white silk stockings', negative: 'blurry' },
          { prompt: '1girl smiling close up, white silk stockings', negative: 'blurry' },
        ],
        transitions: [{ prompt: 'she smiles gently' }],
      },
      isLocal: true,
    });
    const dirDone = await dirStarted.promise;
    assert.equal(dirDone.ok, true, dirDone.error || '');
    const origShot1 = dirDone.keyframes[0].image;
    assert.ok(origShot1);
    // Verify anatomyGuard tags were auto-injected into the director keyframe negative prompt
    const negTexts = Object.values(submittedGraphs[0])
      .filter((n) => n.class_type === 'CLIPTextEncode')
      .map((n) => String(n.inputs?.text || ''));
    assert.ok(negTexts.some((t) => t.includes('twisted limbs') && t.includes('unnatural joints')), 'director anatomyGuard should inject joint negative tags');

    const helpers = {
      json: (res, status, obj) => { res.status = status; res.payload = obj; },
      body: async (req) => req._body,
    };
    const maskUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

    // Remote caller rejected
    const rRemote = {};
    await mgr.handleRoute({ method: 'POST', _body: { filename: origShot1, maskDataUrl: maskUrl } }, rRemote, new URL('http://127.0.0.1/api/collab/comfy/images/inpaint'), 'u1', { ...helpers, isLocal: false });
    assert.equal(rRemote.status, 403);

    // Traversal rejected
    const rTrav = {};
    await mgr.handleRoute({ method: 'POST', _body: { filename: '../evil.png', maskDataUrl: maskUrl } }, rTrav, new URL('http://127.0.0.1/api/collab/comfy/images/inpaint'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rTrav.status, 400);

    // Valid local inpaint replaces shot 1 in directorRun!
    const rOk = {};
    await mgr.handleRoute({
      method: 'POST',
      _body: {
        filename: origShot1,
        maskDataUrl: maskUrl,
        workflowId: imgWf.id,
        regionPrompt: 'natural ankle and five slender toes',
        denoise: 0.90,
        directorRunId: dirStarted.directorRunId,
        shotIndex: 1,
      },
    }, rOk, new URL('http://127.0.0.1/api/collab/comfy/images/inpaint'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rOk.status, 202, JSON.stringify(rOk.payload));
    assert.equal(rOk.payload.ok, true);
    assert.equal(rOk.payload.replacedShot, true);

    const fixDone = await mgr.waitForJob('u1', rOk.payload.job.id, 8000);
    assert.equal(fixDone.status, 'completed', fixDone.error || '');
    assert.equal(fixDone.outputs[0].inpainted, true);
    assert.equal(fixDone.outputs[0].sourceFilename, origShot1);
    const lastGraph = submittedGraphs[submittedGraphs.length - 1];
    assert.ok(Object.values(lastGraph).some((n) => n.class_type === 'ImageBlur'));
    assert.ok(Object.values(lastGraph).some((n) => n.class_type === 'ImageCompositeMasked'));

    // Verify bootstrap directorRuns has shot 1 updated to the repaired image filename
    const rBoot = {};
    await mgr.handleRoute({ method: 'GET' }, rBoot, new URL('http://127.0.0.1/api/collab/comfy/bootstrap'), 'u1', { ...helpers, isLocal: true });
    const updatedRun = rBoot.payload.directorRuns.find((r) => r.id === dirStarted.directorRunId);
    assert.equal(updatedRun.shots[0].filename, fixDone.outputs[0].filename);
    assert.notEqual(updatedRun.shots[0].filename, origShot1);
  } finally {
    mgr?.dispose();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
  }
});

test('batch output export tracks downloaded files on disk and detects local deletion on refresh', async () => {
  const tmpData = makeTempDir('comfy-export-data-');
  const tmpComfy = makeTempDir('comfy-export-comfy-');
  const tmpExportDir = makeTempDir('comfy-export-dl-');
  createFakeComfyDir(tmpComfy);
  const ownerOutDir = path.join(tmpData, 'comfy-studio', 'outputs', 'u1');
  fs.mkdirSync(ownerOutDir, { recursive: true });
  const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(ownerOutDir, 'img_a.png'), TINY_PNG);
  fs.writeFileSync(path.join(ownerOutDir, 'img_b.png'), Buffer.concat([TINY_PNG, Buffer.from('b')]));

  let mgr;
  try {
    mgr = createComfyStudioManager({
      dataDir: tmpData,
      defaultExportDir: tmpExportDir,
      detectComfyDirFn: () => tmpComfy,
      hardwareProfiler: async () => ({ vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9500, ramTotalGB: 32, gpuName: 'RTX 2080 Ti' }),
      comfyClientFactory: () => ({
        async health() { return { online: true }; },
        async getObjectInfo() { return {}; },
      }),
    });

    const helpers = {
      json: (res, status, obj) => { res.status = status; res.payload = obj; },
      body: async (req) => req._body,
    };

    // 1. Remote caller rejected with 403
    const rRemote = {};
    await mgr.handleRoute({ method: 'POST', _body: { filenames: ['img_a.png'] } }, rRemote, new URL('http://127.0.0.1/api/collab/comfy/outputs/export'), 'u1', { ...helpers, isLocal: false });
    assert.equal(rRemote.status, 403);

    // 2. Batch export copies valid files and rejects traversal names in failed[]
    const rExp1 = {};
    await mgr.handleRoute(
      { method: 'POST', _body: { filenames: ['img_a.png', 'img_b.png', '../evil.png'] } },
      rExp1,
      new URL('http://127.0.0.1/api/collab/comfy/outputs/export'),
      'u1',
      { ...helpers, isLocal: true },
    );
    assert.equal(rExp1.status, 200);
    assert.equal(rExp1.payload.ok, true);
    assert.deepEqual(rExp1.payload.exported.map((x) => x.filename).sort(), ['img_a.png', 'img_b.png']);
    assert.equal(rExp1.payload.skipped.length, 0);
    assert.equal(rExp1.payload.failed.length, 1);
    assert.equal(fs.existsSync(path.join(tmpExportDir, 'img_a.png')), true);
    assert.equal(fs.existsSync(path.join(tmpExportDir, 'img_b.png')), true);

    // 3. Re-exporting already-downloaded files skips them (notifies already downloaded)
    const rExp2 = {};
    await mgr.handleRoute(
      { method: 'POST', _body: { filenames: ['img_a.png', 'img_b.png'], overwrite: false } },
      rExp2,
      new URL('http://127.0.0.1/api/collab/comfy/outputs/export'),
      'u1',
      { ...helpers, isLocal: true },
    );
    assert.equal(rExp2.status, 200);
    assert.equal(rExp2.payload.exported.length, 0);
    assert.deepEqual(rExp2.payload.skipped.map((x) => x.filename).sort(), ['img_a.png', 'img_b.png']);

    // 4. Bootstrap reports both files in exportedOutputs.files
    const rBoot1 = {};
    await mgr.handleRoute({ method: 'GET' }, rBoot1, new URL('http://127.0.0.1/api/collab/comfy/bootstrap'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rBoot1.status, 200);
    assert.ok(rBoot1.payload.exportedOutputs?.files?.['img_a.png']);
    assert.ok(rBoot1.payload.exportedOutputs?.files?.['img_b.png']);

    // 5. User deletes img_a.png from local Downloads folder -> next bootstrap refresh immediately clears its badge!
    fs.unlinkSync(path.join(tmpExportDir, 'img_a.png'));
    const rBoot2 = {};
    await mgr.handleRoute({ method: 'GET' }, rBoot2, new URL('http://127.0.0.1/api/collab/comfy/bootstrap'), 'u1', { ...helpers, isLocal: true });
    assert.equal(rBoot2.status, 200);
    assert.equal(rBoot2.payload.exportedOutputs?.files?.['img_a.png'], undefined, 'deleted local file must be cleared on refresh');
    assert.ok(rBoot2.payload.exportedOutputs?.files?.['img_b.png'], 'remaining local file must stay marked downloaded');

    // 6. Re-downloading img_a.png now succeeds while img_b.png stays skipped
    const rExp3 = {};
    await mgr.handleRoute(
      { method: 'POST', _body: { filenames: ['img_a.png', 'img_b.png'], overwrite: false } },
      rExp3,
      new URL('http://127.0.0.1/api/collab/comfy/outputs/export'),
      'u1',
      { ...helpers, isLocal: true },
    );
    assert.equal(rExp3.status, 200);
    assert.deepEqual(rExp3.payload.exported.map((x) => x.filename), ['img_a.png']);
    assert.deepEqual(rExp3.payload.skipped.map((x) => x.filename), ['img_b.png']);
    assert.equal(fs.existsSync(path.join(tmpExportDir, 'img_a.png')), true);
  } finally {
    mgr?.dispose();
    await removeStudioFixture(tmpData);
    await removeStudioFixture(tmpComfy);
    fs.rmSync(tmpExportDir, { recursive: true, force: true });
  }
});

test('single_take relay, multicam_cut hard cuts, and LightX2V<=6 EasyCache guard work cleanly', async () => {
  // 1. LightX2V <= 6 steps skips EasyCache to prevent ring/noise artifacts; 8 steps / 20 steps allow it
  const wan6 = buildPresetWorkflow('wan22-i2v-a14b-gguf', {
    hardware: null,
    inventory: null,
    overrides: { lightx2vEnabled: true, steps: 6, cfg: 1.0, easyCacheEnabled: true },
  });
  assert.equal(Object.values(wan6.graph).filter((n) => n.class_type === 'EasyCache').length, 0, 'LightX2V 6-step must guard off EasyCache');
  const wan8 = buildPresetWorkflow('wan22-i2v-a14b-gguf', {
    hardware: null,
    inventory: null,
    overrides: { lightx2vEnabled: true, steps: 8, cfg: 1.0, easyCacheEnabled: true },
  });
  assert.equal(Object.values(wan8.graph).filter((n) => n.class_type === 'EasyCache').length, 2, 'LightX2V 8-step allows EasyCache');
  assert.equal(wan8.graph['1a_l2v'].inputs.strength_model, 0.8, 'LightX2V HighNoise defaults to 0.80 to protect anime faces');
  assert.equal(wan8.graph['1b_l2v'].inputs.strength_model, 1.0, 'LightX2V LowNoise defaults to 1.0');
  assert.equal(wan8.graph['9a'].inputs.end_at_step, 4, 'LightX2V 8-step uses exact 50% split (4+4)');

  // SVI 2.0 Pro compiles WanImageToVideoSVIPro + paired SVI LoRAs + SaveLatent + LoadLatent
  const wanSvi = buildPresetWorkflow('wan22-i2v-a14b-gguf', {
    hardware: null,
    inventory: null,
    overrides: {
      lightx2vEnabled: true,
      sviProEnabled: true,
      steps: 6,
      cfg: 1.0,
      inputImage: 'agentchat_chain/anchor.png',
      prevLatentFile: 'ac_svi_prev.latent',
      exportTailLatent: true,
    },
  });
  assert.equal(wanSvi.graph['8'].class_type, 'WanImageToVideoSVIPro');
  assert.equal(wanSvi.graph['7_prev'].class_type, 'LoadLatent');
  assert.equal(wanSvi.graph['10_lat'].class_type, 'SaveLatent');
  assert.equal(wanSvi.graph['1a_svi'].class_type, 'LoraLoaderModelOnly');
  assert.equal(wanSvi.graph['1b_svi'].class_type, 'LoraLoaderModelOnly');
  assert.equal(wanSvi.graph['9a'].inputs.end_at_step, 3, 'LightX2V 6-step uses exact 50% split (3+3)');

  const { computeFastUpscaleVideoResolution } = await import('./studio-manager.js');
  const fastPort = computeFastUpscaleVideoResolution(528, 800);
  assert.equal(fastPort.width, 384);
  assert.equal(fastPort.height, 576);
  const fastLand = computeFastUpscaleVideoResolution(832, 480);
  assert.ok(fastLand.width > fastLand.height && fastLand.width % 16 === 0 && fastLand.height % 16 === 0);

  // 2. parseDirectorStoryboardOutput supports single_take (1 keyframe + N transitions) and multicam_cut (N hardCut shots + N transitions)
  const { buildDirectorStoryboardMessages, parseDirectorStoryboardOutput } = await import('./prompt-polisher.js');
  const anchorMsgs = buildDirectorStoryboardMessages({
    storyText: '她轻轻摇晃双腿并微笑',
    keyframeCount: 4,
    shootingStyle: 'single_take',
    anchorImageFilename: 'hero_anchor.png',
    anchorImagePrompt: 'navy sailor uniform, white thighhighs, bare feet',
  });
  assert.ok(anchorMsgs[0].content.includes('HARD ANTI-WARDROBE-HALLUCINATION'));
  assert.ok(anchorMsgs[0].content.includes('navy sailor uniform, white thighhighs'));
  assert.ok(anchorMsgs[0].content.includes('STRICTLY IN ENGLISH ONLY'));

  const stParsed = parseDirectorStoryboardOutput(JSON.stringify({
    summary: '单图一镜到底',
    outfitAnchor: 'black dress, white thighhighs',
    sceneAnchor: 'warm bedroom',
    keyframes: [{ prompt: '1girl sitting on bed smiling' }],
    transitions: [
      { prompt: 'she slowly lifts her foot' },
      { prompt: 'she gently presses down with a smirk' },
      { prompt: 'she leans forward playfully' },
    ],
  }), { keyframeCount: 3, shootingStyle: 'single_take', anchorImageFilename: 'hero_anchor.png' });
  assert.equal(stParsed.directorLongVideo.shootingStyle, 'single_take');
  assert.equal(stParsed.directorLongVideo.keyframes.length, 1);
  assert.equal(stParsed.directorLongVideo.keyframes[0].imageFilename, 'hero_anchor.png');
  assert.equal(stParsed.directorLongVideo.transitions.length, 3);
  assert.ok(stParsed.directorLongVideo.transitions[0].prompt.includes('exact original outfit completely unchanged'));

  const mcParsed = parseDirectorStoryboardOutput(JSON.stringify({
    summary: '多机位硬切',
    keyframes: [
      { prompt: 'wide shot sitting on bed' },
      { prompt: 'close up face smiling' },
      { prompt: 'low angle legs' },
    ],
    transitions: [
      { prompt: 'gentle breath and blink' },
      { prompt: 'smirk widens slowly' },
      { prompt: 'toes curl softly' },
    ],
  }), { keyframeCount: 3, shootingStyle: 'multicam_cut' });
  assert.equal(mcParsed.directorLongVideo.shootingStyle, 'multicam_cut');
  assert.equal(mcParsed.directorLongVideo.keyframes.length, 3);
  assert.equal(mcParsed.directorLongVideo.transitions.length, 3);
  assert.ok(mcParsed.directorLongVideo.keyframes.every((k) => k.hardCut === true));
  assert.ok(mcParsed.directorLongVideo.transitions.every((t) => t.hardCut === true));
});

test('fleet recipe export is direct-local only and excludes machine paths and launch arguments',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-export-'));
  t.after(()=>removeStudioFixture(dataDir));
  const dir=path.join(dataDir,'comfy-studio');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'compute-hub.json'),JSON.stringify({
    modelFleet:['a','b'].map((id,i)=>({id,name:id,port:8111+i,selectedModel:'private/'+id+'.gguf',extraArgs:'--log-file private/log'})),
    fleetSquads:[{id:'demo',name:'demo',slotIds:['a','b']}],
  }));
  const mgr=managedStudio(t,{dataDir,detectComfyDirFn:()=>''});
  const base='/api/collab/comfy/compute/fleet/recipe/export';
  const pathname=base+'?id=demo';
  const result=await callManagerRoute(mgr,{pathname});
  assert.equal(result.status,200,result.body?.error);
  assert.deepEqual(result.body.recipe.slots.map(s=>s.selectedModel),['a.gguf','b.gguf']);
  assert.doesNotMatch(result.text,/private|--log-file/);
  assert.equal((await callManagerRoute(mgr,{pathname:base})).status,400);
  assert.equal((await callManagerRoute(mgr,{pathname,isLocal:false})).status,403);
  assert.equal((await callManagerRoute(mgr,{pathname,headers:{'x-forwarded-for':'127.0.0.1'}})).status,403);
});

test('studio seed locking and config writes use the registered HTTP methods',()=>{
  for(const name of ['comfy-studio.js','comfy-studio.min.js']){
    const ui=fs.readFileSync(new URL('../../platform-ui/'+name,import.meta.url),'utf8');
    const lock=ui.indexOf('[data-lock-seed]');
    assert.ok(lock>=0);
    const request=ui.slice(lock).match(/api\/collab\/comfy\/workflows\/[^\n]{0,150}?[`]['"]?\s*,\s*\{\s*method:\s*['"]([A-Z]+)['"]/);
    assert.equal(request?.[1],'PATCH',name);
    const config=[...ui.matchAll(/api\/collab\/comfy\/config['"]\s*,\s*\{\s*method:\s*['"]([A-Z]+)['"]/g)];
    assert.ok(config.length>0);
    for(const m of config) assert.equal(m[1],'PUT');
  }
});

test('community shelf applies installed files under the workflow lock and rejects incompatible choices',async t=>{
  const dir=makeTempDir('community-dir-'),data=makeTempDir('community-data-');
  createFakeComfyDir(dir);
  const mock=await startMockComfyServer({includeCommunity:true});
  try {
    const model='社区/4x-UltraSharp.safetensors';
    fs.mkdirSync(path.join(dir,'models','upscale_models','社区'));
    const lora='dmd2_sdxl_4step_lora_fp16.safetensors';
    for(const [slot,file] of [['upscale_models',model],['loras',lora]]) {
      fs.writeFileSync(path.join(dir,'models',slot,file),makeValidSafetensorsBuffer());
    }
    const manager=managedStudio(t,{dataDir:data,detectComfyDirFn:()=>dir});
    await callManagerRoute(manager,{method:'PUT',pathname:'/api/collab/comfy/config',bodyObj:{comfyUrl:mock.baseUrl,comfyDir:dir}});
    const {workflow}=await manager.createWorkflowFromPreset('owner1',{presetId:'sdxl-anime'});
    const boot=(await callManagerRoute(manager,{})).body;
    const item=boot.enhancers.items.find(e=>e.id==='upscale-ultrasharp-4x');
    assert.ok(item.workflowIds.includes(workflow.id));
    const apply=communityEnhancerId=>callManagerRoute(manager,{method:'PATCH',pathname:'/api/collab/comfy/workflows/'+workflow.id,bodyObj:{communityEnhancerId}});
    const up=await apply(item.id);
    assert.equal(up.status,200);
    assert.equal(up.body.workflow.params.imageUpscaler,model);
    const accelerated=await apply('sdxl-dmd2-4step');
    assert.equal(accelerated.status,200);
    const nodes=Object.values(accelerated.body.workflow.graph);
    assert.ok(nodes.some(n=>n.inputs.model_name===model));
    assert.ok(nodes.some(n=>n.inputs.lora_name===lora));
    assert.equal(accelerated.body.workflow.params.steps,4);
    assert.equal((await apply('wan22-svi2-pro')).status,400);
    const run=await callManagerRoute(manager,{method:'POST',pathname:'/api/collab/comfy/workflows/'+workflow.id+'/run',bodyObj:{}});
    assert.equal(run.status,202,run.body.error);
    const done=await manager.waitForJob('owner1',run.body.job.id,{timeoutMs:10000});
    assert.equal(done.status,'completed',done.error);
    const sent=Object.values(mock.getStats().submittedGraphs[0]);
    assert.ok(sent.some(n=>n.inputs.model_name===model.replace('/','\\')));
    assert.ok(sent.some(n=>n.inputs.lora_name===lora));
  } finally {
    await mock.close();
    await removeStudioFixture(data);
    await removeStudioFixture(dir);
  }
});
