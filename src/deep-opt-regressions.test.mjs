import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeLoraFamily,
  detectLoraFamilyFromHeader,
  extractSafetensorsTriggers,
  readLoraMetaMap,
  updateLoraMeta,
  deleteLora,
} from './comfy-studio/lora-manager.js';
import { coalesceMessageDeltaEvent } from './collab/delta-coalesce.js';
import { HistoryStore } from './platform-history.js';
import { createComfyClient, resolveModelSearchRoots } from './comfy-studio/comfy-client.js';
import { createComfyStudioManager } from './comfy-studio/studio-manager.js';

function mkTempDir(t, prefix = 'deep-opt-') {
  const base = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

function writeMinimalSafetensors(filePath, metadata = {}) {
  const headerObj = { __metadata__: metadata };
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  const tail = Buffer.alloc(16, 0);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([lenBuf, headerBuf, tail]));
}

function minimalRawGraph() {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'demo.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: '1girl', clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'bad', clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    5: {
      class_type: 'KSampler',
      inputs: {
        seed: 7,
        steps: 4,
        cfg: 2.5,
        sampler_name: 'euler',
        scheduler: 'normal',
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
      },
    },
    6: { class_type: 'VAEDecode', inputs: { vae: ['1', 2], samples: ['5', 0] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'deep_opt' } },
  };
}

test('lora-manager: normalizeLoraFamily word boundaries + LORA_INSPECT_CACHE + clone-on-read + deleteLora', (t) => {
  assert.equal(normalizeLoraFamily('illustrious_v1'), 'sdxl');
  assert.equal(normalizeLoraFamily('Pony Diffusion XL'), 'sdxl');
  assert.equal(normalizeLoraFamily('noobai-eps-1.1'), 'sdxl');
  assert.equal(normalizeLoraFamily('sd15_v1'), 'sd15');
  assert.equal(normalizeLoraFamily('flux_2-klein'), 'flux2');
  assert.equal(normalizeLoraFamily('flux.1-dev'), 'flux');
  assert.equal(normalizeLoraFamily('wan2.2-14b'), 'wan');
  assert.equal(normalizeLoraFamily('anima-preview'), 'anima');
  assert.equal(normalizeLoraFamily('qwen_image'), 'qwen');
  // Word boundaries should not match inside unrelated words such as "animal" or "illustriousxl"
  assert.equal(normalizeLoraFamily('animal portrait'), '');
  assert.equal(normalizeLoraFamily('illustriousxl'), '');

  const dir = mkTempDir(t, 'lora-opt-');
  const comfyDir = path.join(dir, 'ComfyUI');
  const dataDir = path.join(dir, 'data');
  const loraRel = 'agentchat-external/hero_card.safetensors';
  const loraPath = path.join(comfyDir, 'models', 'loras', ...loraRel.split('/'));

  writeMinimalSafetensors(loraPath, {
    ss_base_model_version: 'sd_xl_base_1.0',
    ss_tag_frequency: JSON.stringify({ set1: { silver_hair: 25, red_eyes: 18, hero_trig: 12 } }),
  });

  // Compact inspect cache hit consistency & invalidation when file is updated
  assert.equal(detectLoraFamilyFromHeader(loraPath), 'sdxl');
  assert.match(extractSafetensorsTriggers(loraPath), /silver_hair/);

  writeMinimalSafetensors(loraPath, {
    ss_base_model_version: 'flux_1_dev',
    ss_tag_frequency: JSON.stringify({ set1: { flux_hero_tok: 40 } }),
  });
  const bumpedTime = new Date(Date.now() + 5000);
  fs.utimesSync(loraPath, bumpedTime, bumpedTime);
  assert.equal(detectLoraFamilyFromHeader(loraPath), 'flux');
  assert.match(extractSafetensorsTriggers(loraPath), /flux_hero_tok/);

  // Meta cache defensive clone isolation & invalidation on write
  updateLoraMeta({
    dataDir,
    loraName: loraRel,
    aliases: '银发主角',
    triggerWords: 'hero_trig',
    category: 'character',
    family: 'sdxl',
  });
  const read1 = readLoraMetaMap(dataDir);
  assert.equal(read1[loraRel].aliases, '银发主角');
  read1[loraRel].aliases = 'MUTATED_LOCALLY';
  read1.injectedKey = { name: 'bad' };
  const read2 = readLoraMetaMap(dataDir);
  assert.equal(read2[loraRel].aliases, '银发主角');
  assert.equal(read2.injectedKey, undefined);

  // deleteLora mounted guard & safe move into lora-trash
  assert.throws(
    () => deleteLora({ dataDir, comfyDir, loraName: loraRel, mountedNames: [loraRel] }),
    /卸载/,
  );
  const delRes = deleteLora({ dataDir, comfyDir, loraName: loraRel, mountedNames: [] });
  assert.equal(delRes.name, loraRel);
  assert.equal(delRes.hadMeta, true);
  assert.equal(fs.existsSync(loraPath), false);
  assert.equal(fs.existsSync(path.join(delRes.trashDir, path.basename(loraPath))), true);
  assert.equal(fs.existsSync(path.join(delRes.trashDir, 'meta.json')), true);
});

test('delta-coalesce: merges incremental append chunks, supports fallbackFullText, handles mismatches', () => {
  // Append chunk merged onto text baseline
  const m1 = coalesceMessageDeltaEvent(
    { event: 'message-delta', payload: { messageId: 'm1', text: 'hello' } },
    { event: 'message-delta', payload: { messageId: 'm1', append: ' world', baseLen: 5 } },
  );
  assert.equal(m1.payload.text, 'hello world');
  assert.equal(m1.payload.append, undefined);
  assert.equal(m1.payload.baseLen, undefined);

  // Append chunk merged onto previous append chunk
  const m2 = coalesceMessageDeltaEvent(
    { event: 'message-delta', payload: { messageId: 'm1', append: 'foo', baseLen: 10 } },
    { event: 'message-delta', payload: { messageId: 'm1', append: 'bar', baseLen: 13 } },
  );
  assert.equal(m2.payload.append, 'foobar');
  assert.equal(m2.payload.baseLen, 10);

  // Non-contiguous gap falls back to fallbackFullText if provided, or returns null
  const mFallback = coalesceMessageDeltaEvent(
    { event: 'message-delta', payload: { messageId: 'm1', text: 'hi' } },
    { event: 'message-delta', payload: { messageId: 'm1', append: '!', baseLen: 99 } },
    'full text!',
  );
  assert.equal(mFallback.payload.text, 'full text!');
  assert.equal(mFallback.payload.append, undefined);

  const mGapNoFallback = coalesceMessageDeltaEvent(
    { event: 'message-delta', payload: { messageId: 'm1', text: 'hi' } },
    { event: 'message-delta', payload: { messageId: 'm1', append: '!', baseLen: 99 } },
    '',
  );
  assert.equal(mGapNoFallback, null);

  // Full text event passes through verbatim
  const nextFull = { event: 'message-delta', payload: { messageId: 'm1', text: 'complete' } };
  assert.equal(
    coalesceMessageDeltaEvent({ event: 'message-delta', payload: { messageId: 'm1', text: 'old' } }, nextFull),
    nextFull,
  );
});

test('HistoryStore: corrupt shard isolation, Proxy chatsByUser index, getChatRevision, async/sync flush', async (t) => {
  const dir = mkTempDir(t, 'hist-opt-');
  const histFile = path.join(dir, 'history.json');

  const h = new HistoryStore(histFile);
  h.append('u1', 'friend:a', { id: 'm1', ts: 1700000001000, text: 'alpha token', senderId: 'u1', senderName: '甲' });
  const rev1 = h.getChatRevision('u1', 'friend:a');
  h.append('u1', 'friend:a', { id: 'm2', ts: 1700000002000, text: 'beta token', senderId: 'u1', senderName: '甲' });
  const rev2 = h.getChatRevision('u1', 'friend:a');
  assert.ok(rev2 > rev1, 'chat revision should increment on append');

  // Direct mutation via Proxy must keep chatsByUser index accurate
  h.chats['u1\u0000friend:b'] = [
    { id: 'm3', ts: 1700000003000, text: 'proxy gamma', senderId: 'u1', senderName: '甲' },
  ];
  h.chats['u2\u0000friend:a'] = [
    { id: 'm4', ts: 1700000004000, text: 'other user only', senderId: 'u2', senderName: '乙' },
  ];

  const sumU1 = h.summaries('u1');
  assert.equal(sumU1['friend:a']?.text, 'beta token');
  assert.equal(sumU1['friend:a']?.at, 1700000002000);
  assert.equal(sumU1['friend:b']?.text, 'proxy gamma');
  assert.equal(sumU1['friend:b']?.at, 1700000003000);

  assert.deepEqual(
    h.search('u1', '', { keyword: 'gamma' }).messages.map((m) => m.id),
    ['m3'],
  );
  assert.deepEqual(
    h.search('u1', '', { keyword: 'other user' }).messages,
    [],
  );
  assert.deepEqual(
    h.search('u2', 'friend:a', { keyword: 'other' }).messages.map((m) => m.id),
    ['m4'],
  );

  // Use append() for durable persistence + flush(), then async debounced save
  h.append('u2', 'friend:a', { id: 'm4b', ts: 1700000004500, text: 'persisted u2 shard', senderId: 'u2', senderName: '乙' });
  h.flush();

  // Wait > 350ms after another append so debounced #saveAsync runs cleanly
  h.append('u1', 'friend:c', { id: 'm5', ts: 1700000005000, text: 'debounced msg', senderId: 'u1', senderName: '甲' });
  await new Promise((r) => setTimeout(r, 420));

  // Inject a corrupt sibling shard file inside any shard directory created next to histFile
  const subdirs = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(subdirs.length >= 1, 'HistoryStore should create shard directory');
  const shardDir = path.join(dir, subdirs[0].name);
  fs.writeFileSync(path.join(shardDir, 'corrupt-shard.json'), '{broken json!!!', 'utf8');

  // Reloading must isolate the corrupt shard without losing valid user chats
  const h2 = new HistoryStore(histFile);
  assert.equal(h2.search('u1', 'friend:a', { keyword: 'alpha' }).total, 1);
  assert.equal(h2.search('u1', 'friend:c', { keyword: 'debounced' }).total, 1);
  assert.equal(h2.search('u2', 'friend:a', { keyword: 'other' }).total, 1);

  // revokeForUsers cleans indexed chat entries
  h2.revokeForUsers(['u1', 'u2'], 'friend:a', 'm1', { asAdmin: true });
  assert.equal(h2.search('u1', 'friend:a', { keyword: 'alpha' }).total, 0);
  h2.close?.();
  h.close?.();
});

test('comfy-client: resolveModelSearchRoots caches results and invalidates on extra_model_paths.yaml mtime change', (t) => {
  const dir = mkTempDir(t, 'roots-opt-');
  const comfyDir = path.join(dir, 'ComfyRoot');
  const modelsDir = path.join(comfyDir, 'models');
  const extraModels = path.join(dir, 'ExtraModels');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(extraModels, { recursive: true });

  const first = resolveModelSearchRoots({ comfyDir });
  assert.equal(first.length, 1);
  assert.equal(first[0].source, 'comfyDir');

  // Second call returns equivalent cached slice
  const second = resolveModelSearchRoots({ comfyDir });
  assert.equal(second.length, 1);
  assert.notEqual(second, first);

  // Write extra_model_paths.yaml and bump mtime so cache invalidates immediately
  const yamlPath = path.join(comfyDir, 'extra_model_paths.yaml');
  fs.writeFileSync(yamlPath, `custom:\n  base_path: ${extraModels}\n`, 'utf8');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(yamlPath, future, future);

  const third = resolveModelSearchRoots({ comfyDir });
  assert.equal(third.some((r) => r.source === 'extra_yaml'), true);
});

test('studio-manager: previewDataUrl stripped on save, syncWorkspaceMirror fast-path skips readFile, waitForJob abort/dispose', async (t) => {
  const dir = mkTempDir(t, 'studio-opt-');
  const comfyDir = path.join(dir, 'ComfyRoot');
  const wsDir = path.join(dir, 'ws');
  const studioRoot = path.join(dir, 'comfy-studio');
  const u1OutDir = path.join(studioRoot, 'outputs', 'u1');
  fs.mkdirSync(path.join(comfyDir, 'models', 'checkpoints'), { recursive: true });
  fs.writeFileSync(path.join(comfyDir, 'models', 'checkpoints', 'demo.safetensors'), Buffer.alloc(32, 1));
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(u1OutDir, { recursive: true });

  const outBytes = Buffer.from('FAKE_PNG_BINARY_CONTENT_FOR_MIRROR_TEST');
  const outSha = crypto.createHash('sha256').update(outBytes).digest('hex');
  const outFile = path.join(u1OutDir, 'out_fast.png');
  fs.writeFileSync(outFile, outBytes);

  const rawGraph = minimalRawGraph();
  const wfRec = {
    id: 'wf1',
    ownerId: 'u1',
    name: 'FastTest',
    kind: 'image',
    mode: 'raw',
    revision: 1,
    rawGraph,
    graph: rawGraph,
    params: { positive: '1girl', negative: 'bad', width: 512, height: 512, steps: 4, cfg: 2.5, seed: 7 },
    baseModels: { checkpoint: 'demo.safetensors' },
    loras: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const completedJob = {
    id: 'job_done_1',
    ownerId: 'u1',
    workflowId: 'wf1',
    status: 'completed',
    previewDataUrl: 'data:image/png;base64,TRANSIENT_PREVIEW_SHOULD_BE_STRIPPED',
    outputs: [{ filename: 'out_fast.png', kind: 'image', sha256: outSha }],
    createdAt: Date.now(),
    finishedAt: Date.now(),
  };
  fs.writeFileSync(path.join(studioRoot, 'workflows.json'), JSON.stringify([wfRec]));
  fs.writeFileSync(path.join(studioRoot, 'jobs.json'), JSON.stringify([completedJob]));

  let activeRunResolve;
  const mockClient = {
    ...createComfyClient({
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === '/system_stats') return Response.json({ system: {}, devices: [] });
        if (p === '/object_info') {
          return Response.json({
            CheckpointLoaderSimple: { input: { required: { ckpt_name: [['demo.safetensors']] } } },
            CLIPTextEncode: { input: { required: {} } },
            EmptyLatentImage: { input: { required: {} } },
            KSampler: { input: { required: {} } },
            VAEDecode: { input: { required: {} } },
            SaveImage: { input: { required: {} } },
          });
        }
        if (p === '/queue') return Response.json({ queue_running: [], queue_pending: [] });
        return Response.json({});
      },
    }),
    async executePromptWithWatch(_graph, _cid, { signal }) {
      return await new Promise((resolve, reject) => {
        activeRunResolve = resolve;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };

  const mgr = createComfyStudioManager({
    dataDir: dir,
    detectComfyDirFn: () => comfyDir,
    comfyClientFactory: () => mockClient,
    hardwareProfiler: async () => ({ vramTier: 'cpu_or_unknown', gpus: [], warnings: [] }),
    resolveWorkflowRoom: (wid) => (wid === 'wf1' ? { id: 'room1', workspaceDir: wsDir } : null),
  });
  t.after(() => mgr.dispose());

  // 1. First syncWorkspaceMirror populates mirrored output; second call must skip re-reading source output
  const mir1 = await mgr.syncWorkspaceMirror('u1', { workflowId: 'wf1', roomId: 'room1', workspaceDir: wsDir });
  assert.equal(mir1.ok, true);
  const expectedMirrorPath = path.join(wsDir, 'outputs', 'u1', 'room1', `out_fast-${outSha.slice(0, 8)}.png`);
  assert.equal(fs.existsSync(expectedMirrorPath), true);

  let srcReadCount = 0;
  const origReadFile = fs.promises.readFile;
  fs.promises.readFile = async function patchedReadFile(p, ...rest) {
    if (typeof p === 'string' && path.resolve(p) === path.resolve(outFile)) {
      srcReadCount += 1;
    }
    return origReadFile.call(this, p, ...rest);
  };
  try {
    const mir2 = await mgr.syncWorkspaceMirror('u1', { workflowId: 'wf1', roomId: 'room1', workspaceDir: wsDir });
    assert.equal(mir2.ok, true);
    assert.equal(srcReadCount, 0, 'fast-path mirror must not re-read unchanged output binary');
  } finally {
    fs.promises.readFile = origReadFile;
  }

  // 2. setJobReviewStatus + dispose() must flush jobs.json without transient previewDataUrl
  assert.equal(mgr.setJobReviewStatus('u1', 'job_done_1', { verdict: 'ok' }), true);

  // 3. waitForJob pre-aborted & in-flight AbortSignal & dispose() cleanup
  const runningJob = await mgr.enqueueJob('u1', 'wf1', { confirmStartComfy: true });
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    mgr.waitForJob('u1', runningJob.id, { signal: preAborted.signal, timeoutMs: 30000 }),
    /中止/,
  );

  const ac = new AbortController();
  const abortWait = mgr.waitForJob('u1', runningJob.id, { signal: ac.signal, timeoutMs: 30000 });
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(abortWait, /中止/);
  assert.ok(Date.now() - t0 < 200, 'waitForJob AbortSignal rejection should be prompt, not polling-delayed');

  const disposeWait = mgr.waitForJob('u1', runningJob.id, { timeoutMs: 30000 });
  mgr.dispose();
  await assert.rejects(disposeWait, /关闭/);
  activeRunResolve?.({ promptId: 'noop' });

  const persistedJobs = JSON.parse(fs.readFileSync(path.join(studioRoot, 'jobs.json'), 'utf8'));
  const persistedDone = persistedJobs.find((j) => j.id === 'job_done_1');
  assert.equal(persistedDone.review?.verdict, 'ok');
  assert.equal('previewDataUrl' in persistedDone, false);
});
