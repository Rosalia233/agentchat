import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { BASE_MODEL_CATALOG, VRAM_TIER_DEFS, resolveCatalogDownloadSpecs } from './base-catalog.js';
import { TRUSTED_COMFY_NODE_CLASSES, buildPresetWorkflow } from './workflow-engine.js';
import {
  createComfyProcessManager,
  detectComfyPython,
  validateExplicitPythonPath,
} from './comfy-process-manager.js';
import {
  createModelDownloader,
  isBlockedIpAddress,
  isTunFakeIpAddress,
  validateModelFileFormat,
} from './model-downloader.js';
import { authorizeComfyAccess, createComfyStudioManager } from './studio-manager.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);

function makeTempDir(prefix = 'comfy-lc-dl-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidSafetensorsBuffer(payloadSize = 64, fillByte = 0x5a) {
  const hdr = Buffer.from(JSON.stringify({
    __metadata__: { format: 'pt' },
    weight: { dtype: 'F16', shape: [1, payloadSize / 2], data_offsets: [0, payloadSize] },
  }), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(hdr.length), 0);
  const body = Buffer.alloc(payloadSize, fillByte);
  return Buffer.concat([len, hdr, body]);
}

function makeValidGgufBuffer(version = 3, payloadSize = 64) {
  const head = Buffer.alloc(8);
  head.write('GGUF', 0, 'ascii');
  head.writeUInt32LE(version, 4);
  return Buffer.concat([head, Buffer.alloc(payloadSize, 0x33)]);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function makeSelfSignedCertPem() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algId = derTlv(0x30, Buffer.from('06092a864886f70d01010b', 'hex'), Buffer.from('0500', 'hex'));
  const cnOid = Buffer.from('0603550403', 'hex');
  const name = derTlv(0x30, derTlv(0x31, derTlv(0x30, cnOid, derTlv(0x0c, Buffer.from('hf-mirror.com')))));
  const validity = derTlv(0x30, derTlv(0x17, Buffer.from('250101000000Z')), derTlv(0x17, Buffer.from('350101000000Z')));
  const serial = derTlv(0x02, Buffer.from('01', 'hex'));
  const version = Buffer.from('a003020102', 'hex');
  const tbs = derTlv(0x30, version, serial, algId, name, validity, name, spki);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derTlv(0x30, tbs, algId, derTlv(0x03, Buffer.from([0x00]), sig));
  const cert = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { cert, key };
}

function createFakeComfyEnvironment(root, { withPython = true } = {}) {
  for (const sub of ['checkpoints', 'diffusion_models', 'unet', 'clip', 'vae', 'loras', 'controlnet', 'upscale_models']) {
    fs.mkdirSync(path.join(root, 'models', sub), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'custom_nodes', 'ComfyUI-GGUF'), { recursive: true });
  fs.writeFileSync(path.join(root, 'main.py'), '# mock comfy\n');
  fs.writeFileSync(path.join(root, 'models', 'unet', 'anima-turbo-v1.1-Q8_0.gguf'), makeValidGgufBuffer(3, 16));
  fs.writeFileSync(path.join(root, 'models', 'clip', 'qwen_3_06b_base.safetensors'), makeValidSafetensorsBuffer(16));
  fs.writeFileSync(path.join(root, 'models', 'vae', 'qwen_image_vae.safetensors'), makeValidSafetensorsBuffer(16));
  let pythonExe = '';
  if (withPython) {
    const embDir = path.join(root, 'python_embeded');
    fs.mkdirSync(embDir, { recursive: true });
    pythonExe = path.join(embDir, process.platform === 'win32' ? 'python.exe' : 'python3');
    fs.writeFileSync(pythonExe, 'mock-python');
  }
  return { comfyDir: root, pythonExe };
}

function createFakeHttpsModule(handler, { recordedOpts = null, useLookupIp = false } = {}) {
  class FakeAgent {
    constructor() { this.destroyed = false; }
    destroy() { this.destroyed = true; }
  }
  return {
    Agent: FakeAgent,
    request(reqOpts, cb) {
      if (recordedOpts) recordedOpts.push(reqOpts);
      const req = new EventEmitter();
      req.destroyed = false;
      req.destroy = (err) => {
        if (req.destroyed) return;
        req.destroyed = true;
        if (err) queueMicrotask(() => req.emit('error', err));
      };
      req.setTimeout = () => req;
      req.end = () => {
        queueMicrotask(async () => {
          try {
            let lookupAddrs = null;
            if (typeof reqOpts.lookup === 'function') {
              lookupAddrs = await new Promise((resLookup, rejLookup) => {
                reqOpts.lookup(reqOpts.hostname, { all: true }, (err, addrs) => {
                  if (err) rejLookup(err);
                  else resLookup(addrs);
                });
              });
            }
            const sock = new EventEmitter();
            sock.remoteAddress = reqOpts.__testRemoteAddress
              || (useLookupIp && Array.isArray(lookupAddrs) && lookupAddrs[0]?.address)
              || '93.184.216.34';
            req.emit('socket', sock);
            sock.emit('connect');
            if (req.destroyed) return;

            const outcome = await handler(reqOpts, req);
            if (!outcome || req.destroyed) return;
            const stream = outcome.stream || Readable.from(outcome.body !== undefined ? [outcome.body] : []);
            stream.statusCode = outcome.statusCode || 200;
            stream.headers = outcome.headers || {};
            stream.socket = { remoteAddress: outcome.remoteAddress || sock.remoteAddress };
            cb(stream);
          } catch (err) {
            req.destroy(err);
          }
        });
      };
      return req;
    },
  };
}

function makeFakeComfyClient({
  initialOnline = false,
  startDelayMs = 40,
  queueRunning = 0,
  queuePending = 0,
  onFree = null,
  onInterrupt = null,
  onSubmitPrompt = null,
} = {}) {
  let online = initialOnline;
  let freeCount = 0;
  let interruptCount = 0;
  let promptSeq = 0;
  return {
    setOnline: (v) => { online = Boolean(v); },
    isOnline: () => online,
    getFreeCount: () => freeCount,
    getInterruptCount: () => interruptCount,
    createClient: (baseUrl) => ({
      baseUrl,
      async health() {
        return { online, baseUrl, latencyMs: online ? 3 : 0, error: online ? '' : 'offline' };
      },
      async getSystemStats() {
        if (!online) throw new Error('offline');
        return {
          system: { ram_total: 32 * 1024 ** 3, ram_free: 20 * 1024 ** 3 },
          devices: [{ name: 'NVIDIA GeForce RTX 2080 Ti', type: 'cuda', vram_total: 11264 * 1024 ** 2, vram_free: 9200 * 1024 ** 2 }],
        };
      },
      async getObjectInfo() {
        if (!online) throw new Error('offline');
        return {
          UnetLoaderGGUF: { input: { required: { unet_name: [['anima-turbo-v1.1-Q8_0.gguf']] } } },
          UNETLoader: { input: { required: { unet_name: [[]] } } },
          CheckpointLoaderSimple: { input: { required: { ckpt_name: [[]] } } },
          CLIPLoader: { input: { required: { clip_name: [['qwen_3_06b_base.safetensors']], type: [['stable_diffusion', 'lumina2', 'flux']] } } },
          VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors']] } } },
          LoraLoaderModelOnly: { input: { required: { lora_name: [[]] } } },
          LoraLoader: { input: { required: { lora_name: [[]] } } },
          EmptySD3LatentImage: { input: { required: {} } },
          EmptyLatentImage: { input: { required: {} } },
          CLIPTextEncode: { input: { required: {} } },
          LatentUpscaleBy: { input: { required: {} } },
          KSampler: { input: { required: {} } },
          VAEDecode: { input: { required: {} } },
          VAEDecodeTiled: { input: { required: {} } },
          SaveImage: { input: { required: {} } },
        };
      },
      async getQueue() {
        if (!online) return { queue_running: [], queue_pending: [] };
        return {
          queue_running: Array.from({ length: queueRunning }, (_, i) => [`r_${i}`]),
          queue_pending: Array.from({ length: queuePending }, (_, i) => [`p_${i}`]),
        };
      },
      async freeMemory(opts) {
        freeCount += 1;
        onFree?.(opts);
        return { ok: true, skipped: false };
      },
      async interrupt() {
        interruptCount += 1;
        onInterrupt?.();
        return { ok: true };
      },
      async executePromptWithWatch(graph, clientId, { signal, onQueued, onProgress } = {}) {
        if (onSubmitPrompt) onSubmitPrompt({ graph, clientId });
        promptSeq += 1;
        const pid = `mock_pid_${promptSeq}`;
        onQueued?.(pid);
        onProgress?.({ value: 1, max: 1, node: '10' });
        if (signal?.aborted) throw new Error('aborted');
        await new Promise((r) => setTimeout(r, startDelayMs));
        if (signal?.aborted) throw new Error('aborted');
        return { promptId: pid };
      },
      async getHistory(pid) {
        return {
          [pid]: {
            outputs: {
              11: { images: [{ filename: `${pid}.png`, subfolder: '', type: 'output' }] },
            },
          },
        };
      },
      async fetchOutput() {
        return TINY_PNG;
      },
    }),
  };
}

function makeReqRes({ method = 'GET', urlPath = '/', bodyObj = null } = {}) {
  const rawBody = bodyObj !== null ? JSON.stringify(bodyObj) : '';
  const req = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
  req.method = method;
  req.url = urlPath;
  req.headers = { 'content-type': 'application/json' };
  let settled;
  const done = new Promise((r) => { settled = r; });
  const res = {
    statusCode: 0,
    headers: {},
    bodyText: '',
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headers = { ...hdrs };
    },
    write(chunk) {
      this.bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    },
    end(chunk = '') {
      if (chunk) this.write(chunk);
      settled();
    },
    destroy() {
      settled();
    },
  };
  const jsonHelper = (r, status, payload) => {
    r.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    r.end(JSON.stringify(payload));
  };
  const bodyHelper = async (r) => {
    const chunks = [];
    for await (const c of r) chunks.push(c);
    const txt = Buffer.concat(chunks).toString('utf8').trim();
    return txt ? JSON.parse(txt) : {};
  };
  return { req, res, done, jsonHelper, bodyHelper };
}

test('isBlockedIpAddress blocks private/loopback/link-local/IPv4-mapped/6to4/NAT64 and allows public IPs', () => {
  const blocked = [
    '',
    'not-an-ip',
    '127.0.0.1',
    '[127.0.0.1]',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.50',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '198.51.100.10',
    '203.0.113.1',
    '192.0.2.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    '64:ff9b::127.0.0.1',
    '2002:7f00:0001::1',
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedIpAddress(ip), true, `expected ${ip} to be blocked`);
  }

  const allowed = [
    '8.8.8.8',
    '1.1.1.1',
    '104.18.26.120',
    '172.32.0.1',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '::ffff:1.1.1.1',
  ];
  for (const ip of allowed) {
    assert.equal(isBlockedIpAddress(ip), false, `expected ${ip} to be allowed`);
  }
});

test('validateExplicitPythonPath and detectComfyPython reject unsafe inputs and detect embedded python', () => {
  const dir = makeTempDir('comfy-py-');
  try {
    const env = createFakeComfyEnvironment(dir, { withPython: true });
    assert.equal(validateExplicitPythonPath('').ok, true);
    assert.equal(validateExplicitPythonPath('python.exe').ok, false);
    assert.equal(validateExplicitPythonPath('\\\\server\\share\\python.exe').ok, false);
    assert.equal(validateExplicitPythonPath(path.join(dir, 'python.exe|calc')).ok, false);

    const badBin = path.join(dir, 'cmd.exe');
    fs.writeFileSync(badBin, 'nope');
    assert.equal(validateExplicitPythonPath(badBin).ok, false);

    const detected = detectComfyPython(env.comfyDir, '');
    assert.equal(detected.ok, true);
    assert.equal(path.resolve(detected.value), path.resolve(env.pythonExe));

    const explicit = validateExplicitPythonPath(env.pythonExe);
    assert.equal(explicit.ok, true);
    assert.equal(path.resolve(explicit.value), path.resolve(env.pythonExe));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('comfy-process-manager handles reload adoption, fail-closed ownership, graceful retain, force stop, and idle policies', async () => {
  const tmp = makeTempDir('comfy-pm-');
  try {
    const comfyDir = path.join(tmp, 'comfy');
    const dataDir = path.join(tmp, 'data');
    const env = createFakeComfyEnvironment(comfyDir, { withPython: true });

    let cfg = {
      comfyUrl: 'http://127.0.0.1:18188',
      comfyDir: env.comfyDir,
      comfyPythonPath: env.pythonExe,
      idlePolicy: 'none',
      idleTimeoutSec: 60,
    };

    const fakeComfy = makeFakeComfyClient({ initialOnline: false });
    let alive = false;
    let createTime = '134418000000000001';
    let imagePath = env.pythonExe;
    let portOwners = [];
    let gracefulShouldSucceed = true;
    let gracefulCalls = 0;
    let terminateCalls = 0;
    let fakeNow = 1_000_000;
    let jobBusy = false;

    Object.assign(cfg, { comfyLaunchSageAttention:true, comfyLaunchFastFp16:true, comfyLaunchFastFp8:true });
    let launchArgs;
    const makePm = () => createComfyProcessManager({
      dataDir,
      getConfig: () => cfg,
      getLaunchHardware: () => ({gpuVendor:'amd'}),
      getClient: () => fakeComfy.createClient(cfg.comfyUrl),
      isJobQueueBusy: () => jobBusy,
      startTimeoutMs: 3000,
      gracefulTimeoutMs: 250,
      idleCheckIntervalMs: 0,
      nowFn: () => fakeNow,
      spawnFn: (_exe,args) => {
        launchArgs = args;
        alive = true;
        fakeComfy.setOnline(true);
        portOwners = [42424];
        return { pid: 42424, unref() {} };
      },
      inspectProcessFn: (pid) => (
        Number(pid) === 42424 && alive
          ? { alive: true, pid: 42424, createTime, imagePath }
          : { alive: false, pid: Number(pid) }
      ),
      portOwnerFn: () => portOwners,
      gracefulStopFn: async () => {
        gracefulCalls += 1;
        if (gracefulShouldSucceed) {
          alive = false;
          fakeComfy.setOnline(false);
          return true;
        }
        return false;
      },
      terminateJobFn: async () => {
        terminateCalls += 1;
        alive = false;
        fakeComfy.setOnline(false);
        return true;
      },
    });

    const pm1 = makePm();
    const startRes = await pm1.ensureStarted();
    assert.equal(startRes.ok, true);
    assert.equal(startRes.managedByUs, true);

    assert.ok(!launchArgs.includes('--fast') && !launchArgs.includes('--use-sage-attention'));
    assert.equal(cfg.comfyLaunchFastFp8,true);

    // Reload handover: new manager instance adopts managed-comfy.json
    const pm2 = makePm();
    const stReloaded = await pm2.getStatus({ health: { online: true } });
    assert.equal(stReloaded.managedByUs, true);
    assert.equal(stReloaded.pid, 42424);

    // Non-local redaction
    const sanitized = pm2.sanitizeRuntimeForViewer(stReloaded, false);
    assert.equal(sanitized.pid, 0);
    assert.equal(sanitized.pythonPath, '');
    assert.equal(sanitized.jobName, '');
    assert.equal(sanitized.canStart, false);
    assert.deepEqual(sanitized.logTail, []);

    // image_mismatch refuses stop
    imagePath = 'C:\\Windows\\System32\\powershell.exe';
    const mismatchRes = await pm2.stop({ force: true });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.status, 409);
    assert.match(mismatchRes.error, /image_mismatch/);
    imagePath = env.pythonExe;

    // port_owned_by_other refuses stop
    portOwners = [77777];
    const portOther = await pm2.stop({ force: false });
    assert.equal(portOther.ok, false);
    assert.equal(portOther.status, 409);
    assert.match(portOther.error, /port_owned_by_other/);
    portOwners = [42424];

    // Fail-closed createTime mismatch (including empty createTime when record has createTime)
    createTime = '';
    assert.equal((await pm2.getStatus({ health: { online: true } })).managedByUs, false);
    // Re-seed managed-comfy.json via fresh start after restoring createTime
    createTime = '134418000000000002';
    alive = false;
    fakeComfy.setOnline(false);
    await pm2.ensureStarted();

    // Graceful failure retains process & asks force confirmation (no auto force kill!)
    gracefulShouldSucceed = false;
    const stopFail = await pm2.stop({ force: false });
    assert.equal(stopFail.ok, false);
    assert.equal(stopFail.status, 409);
    assert.equal(stopFail.requiresForceConfirm, true);
    assert.equal(terminateCalls, 0);
    assert.equal(alive, true);

    // Explicit force=true terminates job and clears record
    const stopForce = await pm2.stop({ force: true });
    assert.equal(stopForce.ok, true);
    assert.equal(stopForce.stopped, true);
    assert.equal(stopForce.forced, true);
    assert.equal(terminateCalls, 1);
    assert.equal(alive, false);

    // Never stops unmanaged external ComfyUI
    fakeComfy.setOnline(true);
    const extStop = await pm2.stop({ force: true });
    assert.equal(extStop.ok, false);
    assert.equal(extStop.status, 409);

    // Idle policy: free_vram
    cfg.idlePolicy = 'free_vram';
    cfg.idleTimeoutSec = 60;
    pm2.markActivity();
    assert.equal((await pm2.runIdleCheckNow()).reason, 'not_expired');
    fakeNow += 65_000;
    const freed = await pm2.runIdleCheckNow();
    assert.equal(freed.ok, true);
    assert.equal(freed.action, 'free_vram');
    assert.equal(fakeComfy.getFreeCount(), 1);

    // Idle policy: stop_managed never stops external unmanaged ComfyUI
    cfg.idlePolicy = 'stop_managed';
    pm2.markActivity();
    fakeNow += 65_000;
    const unmanagedIdle = await pm2.runIdleCheckNow();
    assert.equal(unmanagedIdle.reason, 'unmanaged_external');

    // Idle policy: stop_managed DOES stop managed ComfyUI when queue idle & graceful succeeds
    fakeComfy.setOnline(false);
    gracefulShouldSucceed = true;
    await pm2.ensureStarted();
    pm2.markActivity();
    fakeNow += 65_000;
    const stoppedIdle = await pm2.runIdleCheckNow();
    assert.equal(stoppedIdle.ok, true);
    assert.equal(stoppedIdle.action, 'stop_managed');
    assert.equal(alive, false);
    pm1.dispose();
    pm2.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('base-catalog has complete pinned commit revisions, sha256, verified workflow compilation, and Q5_K_S flux filename across all 48 presets (including 19 video & 6 ultra-light 4GB/6GB models)', () => {
  assert.equal(BASE_MODEL_CATALOG.length, 48);
  const videoPresets = BASE_MODEL_CATALOG.filter((p) => p.kind === 'video');
  assert.equal(videoPresets.length, 19);
  const ultraLightPresets = BASE_MODEL_CATALOG.filter((p) => p.ultraLight === true);
  assert.equal(ultraLightPresets.length, 6);
  for (const vidId of ['wan21-t2v-1.3b', 'ltxv-2b-098-distilled', 'wan21-t2v-14b-gguf', 'wan21-i2v-720p-gguf', 'ltxv-13b-098-distilled', 'wan21-flf2v-14b-gguf', 'wan22-i2v-a14b-gguf', 'wan22-t2v-a14b-gguf',
    'minimax-h3-fl2va-gguf','minimax-h3-ref2va-gguf','wan22-i2v-a14b-4step-gguf',
    'hunyuan-video-15-i2v','hunyuan-video-15-t2v','ltx25-22b-distilled','skyreels-v2-i2v-14b-gguf']) {
    assert.ok(videoPresets.some((p) => p.id === vidId), `Expected video preset ${vidId}`);
  }
  const hw11 = { vramTier: 'mid_vram', vramTotalMB: 11264, vramFreeMB: 9000, systemRamGB: 32, canCpuOffload: true };
  for (const preset of BASE_MODEL_CATALOG) {
    for (const tier of VRAM_TIER_DEFS) {
      const specs = resolveCatalogDownloadSpecs(preset.id, tier.id);
      assert.ok(specs.length >= 1, `${preset.id}/${tier.id} must have download specs`);
      for (const s of specs) {
        assert.match(s.revision, /^[0-9a-f]{40}$/i, `${s.modelKey} must pin 40-char commit SHA`);
        assert.match(s.sha256, /^[0-9a-f]{64}$/, `${s.modelKey} must have 64-char sha256`);
        assert.ok(s.expectedBytes > 0, `${s.modelKey} must have expectedBytes`);
        assert.ok(s.filename && s.targetSubdir, `${s.modelKey} must have target file info`);
      }
    }
    const compiled = buildPresetWorkflow(preset.id, { hardware: hw11, inventory: null });
    const nodeEntries = Object.values(compiled.graph || {});
    assert.ok(nodeEntries.length >= 5, `${preset.id} must compile a workflow graph`);
    for (const node of nodeEntries) {
      assert.ok(TRUSTED_COMFY_NODE_CLASSES.has(node.class_type), `${preset.id} uses untrusted node ${node.class_type}`);
    }
  }

  const imageVideo = buildPresetWorkflow('hunyuan-video-15-i2v', { hardware:hw11, overrides:{ inputImage:'first.png' } });
  assert.ok(Object.values(imageVideo.graph).some(n=>n.class_type==='HunyuanVideo15ImageToVideo'));
  assert.ok(Object.values(imageVideo.graph).every(n=>TRUSTED_COMFY_NODE_CLASSES.has(n.class_type)));
  assert.ok(!TRUSTED_COMFY_NODE_CLASSES.has('HunyuanVideo15Unknown'));
  const fluxMid = resolveCatalogDownloadSpecs('flux-gguf', 'mid_vram');
  const fluxUnet = fluxMid.find((x) => x.slot === 'unet');
  assert.equal(fluxUnet.filename, 'flux1-dev-Q5_K_S.gguf');
  assert.equal(fluxUnet.expectedBytes, 8285267232);

  const hunyuanWf = buildPresetWorkflow('hunyuan-video-gguf', { hardware: hw11, inventory: null });
  assert.equal(hunyuanWf.baseModels.clip1, 'clip_l.safetensors');
  assert.equal(hunyuanWf.baseModels.clip2, 'llava_llama3_fp8_scaled.safetensors');
  assert.equal(hunyuanWf.baseModels.vae, 'hunyuan_video_vae_bf16.safetensors');
  assert.ok(Object.values(hunyuanWf.graph).some((n) => n.class_type === 'DualCLIPLoader' && n.inputs.type === 'hunyuan_video'));
  assert.ok(Object.values(hunyuanWf.graph).some((n) => n.class_type === 'EmptyHunyuanLatentVideo'));

  const wan22Wf = buildPresetWorkflow('wan22-ti2v-5b-gguf', { hardware: hw11, inventory: null });
  assert.equal(wan22Wf.baseModels.vae, 'Wan2.2_VAE.safetensors');

  const mossWf = buildPresetWorkflow('moss-image-gguf', { hardware: hw11, inventory: null });
  assert.equal(mossWf.baseModels.unet, 'MOSS-Image-SFT-UD-Q5_K_XL.gguf');
  assert.equal(mossWf.baseModels.clip, 'qwen3.5_9b_int8_convrot.safetensors');
  assert.equal(mossWf.baseModels.vae, 'flux2-vae.safetensors');

  const kleinWf = buildPresetWorkflow('flux2-klein-4b', { hardware: hw11, inventory: null });
  assert.equal(kleinWf.baseModels.unet, 'flux-2-klein-4b.safetensors');
  assert.equal(kleinWf.baseModels.vae, 'flux2-vae.safetensors');

  const qwen21Wf = buildPresetWorkflow('qwen-image-21', { hardware: hw11, inventory: null });
  assert.equal(qwen21Wf.baseModels.unet, 'qwen_image_2.1_turbo_int8_convrot.safetensors');
  assert.equal(qwen21Wf.baseModels.vae, 'qwen_image_2.1_vae_bf16.safetensors');
});

test('model-downloader blocks SSRF/DNS-rebinding (including real TLS socket loopback check) and validates file formats', async () => {
  const tmp = makeTempDir('comfy-dl-ssrf-');
  const certPair = makeSelfSignedCertPem();
  let tlsServer = null;
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    createFakeComfyEnvironment(comfyDir);

    const payload = makeValidSafetensorsBuffer(64);
    const tinySpec = {
      modelKey: 'test-preset:clip:mid_vram',
      presetId: 'test-preset',
      slot: 'clip',
      tier: 'mid_vram',
      label: 'Test Clip',
      repo: 'org/repo',
      revision: '1111111111111111111111111111111111111111',
      filePath: 'split/test_clip.safetensors',
      filename: 'test_clip.safetensors',
      targetSubdir: 'clip',
      expectedBytes: payload.length,
      sha256: sha256Hex(payload),
    };

    // 1. Format validator checks
    const badHtml = path.join(tmp, 'bad.safetensors');
    fs.writeFileSync(badHtml, '<html>404 Not Found</html>');
    assert.equal(validateModelFileFormat(badHtml, 'bad.safetensors').ok, false);
    const badGguf = path.join(tmp, 'bad.gguf');
    fs.writeFileSync(badGguf, 'HTMLNOTGGUF123456');
    assert.equal(validateModelFileFormat(badGguf, 'bad.gguf').ok, false);

    // 2. Real HTTPS server on 127.0.0.1 triggers anti-DNS-rebinding socket remoteAddress guard
    tlsServer = https.createServer({ key: certPair.key, cert: certPair.cert }, (_req, res) => {
      res.writeHead(200, { 'content-length': payload.length, etag: '"ok"' });
      res.end(payload);
    });
    await new Promise((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = tlsServer.address().port;

    const realSocketRebindHttps = {
      Agent: https.Agent,
      request(opts, cb) {
        return https.request({
          ...opts,
          port: tlsPort,
          rejectUnauthorized: false,
          lookup: (_host, o, fn) => {
            if (o && typeof o === 'object' && o.all) return fn(null, [{ address: '127.0.0.1', family: 4 }]);
            return fn(null, '127.0.0.1', 4);
          },
        }, cb);
      },
    };
    const dlRebind = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsModule: realSocketRebindHttps,
      resolveSpecsFn: () => [tinySpec],
      minFreeHeadroomBytes: 1024,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
    });
    const [rebindTask] = dlRebind.enqueueCatalogDownloads({ presetId: 'test-preset', tier: 'mid_vram', slots: ['clip'] });
    for (let i = 0; i < 60 && ['queued', 'downloading', 'verifying'].includes(rebindTask.status || dlRebind.listState().tasks[0].status); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const afterRebind = dlRebind.listState().tasks.find((t) => t.id === rebindTask.id);
    assert.equal(afterRebind.status, 'failed');
    assert.match(afterRebind.error, /安全拦截/);
    assert.equal(fs.existsSync(path.join(comfyDir, 'models', 'clip', 'test_clip.safetensors')), false);

    // 3. Redirect to HTTP / private IP / embedded credentials / too many redirects
    for (const badLocation of [
      'http://cdn.example.com/model.safetensors',
      'https://127.0.0.1/internal.safetensors',
      'https://user:pass@cdn.example.com/secret.safetensors',
      'https://169.254.169.254/latest/meta-data/',
    ]) {
      const dlRedir = createModelDownloader({
        dataDir: path.join(tmp, 'd_' + Math.random().toString(16).slice(2, 8)),
        getComfyDir: () => comfyDir,
        dnsLookupFn: async (host) => (
          host === '127.0.0.1' || host === '169.254.169.254'
            ? [{ address: host, family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }]
        ),
        httpsModule: createFakeHttpsModule(() => ({
          statusCode: 302,
          headers: { location: badLocation },
        })),
        resolveSpecsFn: () => [{ ...tinySpec, modelKey: `k_${Math.random()}` }],
        minFreeHeadroomBytes: 1024,
        statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      });
      const [t] = dlRedir.enqueueCatalogDownloads({ presetId: 'test-preset', tier: 'mid_vram', slots: ['clip'] });
      for (let i = 0; i < 40 && ['queued', 'downloading', 'verifying'].includes(dlRedir.listState().tasks[0].status); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const fin = dlRedir.listState().tasks.find((x) => x.id === t.id);
      assert.equal(fin.status, 'failed');
      assert.match(fin.error, /安全拦截/);
    }

    // 4. statfs low disk space check & NTFS Junction / symlink rejection
    const dlDisk = createModelDownloader({
      dataDir: path.join(tmp, 'd_disk'),
      getComfyDir: () => comfyDir,
      statfsFn: () => ({ bavail: 1, bsize: 512 }),
      minFreeHeadroomBytes: 256 * 1024 * 1024,
      resolveSpecsFn: () => [tinySpec],
    });
    const [diskTask] = dlDisk.enqueueCatalogDownloads({ presetId: 'test-preset', tier: 'mid_vram', slots: ['clip'] });
    for (let i = 0; i < 40 && ['queued', 'downloading'].includes(dlDisk.listState().tasks[0].status); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.match(dlDisk.listState().tasks[0].error, /磁盘空间不足/);

    if (process.platform === 'win32') {
      const outside = path.join(tmp, 'outside-dir');
      fs.mkdirSync(outside, { recursive: true });
      fs.rmSync(path.join(comfyDir, 'models', 'unet'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(comfyDir, 'models', 'unet'), 'junction');
      const dlJunc = createModelDownloader({
        dataDir: path.join(tmp, 'd_junc'),
        getComfyDir: () => comfyDir,
        resolveSpecsFn: () => [{ ...tinySpec, slot: 'unet', targetSubdir: 'unet', filename: 'evil.gguf' }],
      });
      assert.throws(
        () => dlJunc.enqueueCatalogDownloads({ presetId: 'test-preset', tier: 'mid_vram', slots: ['unet'] }),
        /符号链接/,
      );
    }
  } finally {
    if (tlsServer) await new Promise((r) => tlsServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-downloader supports 206 resume, rejects corrupt 206/HTML/SHA256, handles cancel cleanup on Windows, deduplicates shared paths, and redacts remote state', async () => {
  const tmp = makeTempDir('comfy-dl-resume-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    createFakeComfyEnvironment(comfyDir);

    const payload = makeValidSafetensorsBuffer(128, 0x42);
    const fullSha = sha256Hex(payload);
    const splitAt = 64;
    const spec = {
      modelKey: 'preset-a:vae:mid_vram',
      presetId: 'preset-a',
      slot: 'vae',
      tier: 'mid_vram',
      label: 'Shared VAE',
      repo: 'org/vae',
      revision: '2222222222222222222222222222222222222222',
      filePath: 'ae.safetensors',
      filename: 'new_ae.safetensors',
      targetSubdir: 'vae',
      expectedBytes: payload.length,
      sha256: fullSha,
    };

    const recordedOpts = [];
    let mode = 'pause_half'; // 'pause_half' | 'bad_etag_206' | 'resume_206' | 'reset_200' | '416' | 'html_200' | 'bad_sha'
    const partPath = path.join(comfyDir, 'models', 'vae', 'new_ae.safetensors.agentchat.part');
    // Cancel after Windows has flushed the first chunk, not after an arbitrary delay.
    const waitForPartialSize = async size => {
      for (let i = 0; i < 200; i++) {
        if (fs.statSync(partPath, { throwIfNoEntry: false })?.size === size) return;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.fail('expected partial download size ' + String(size));
    };
    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      minFreeHeadroomBytes: 1024,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      resolveSpecsFn: (pid) => [{
        ...spec,
        modelKey: `${pid}:vae:mid_vram`,
        presetId: pid,
      }],
      httpsModule: createFakeHttpsModule(async (reqOpts) => {
        if (mode === 'html_200') {
          return {
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '20' },
            body: Buffer.from('<html>blocked</html>'),
          };
        }
        if (mode === 'pause_half') {
          const rs = new Readable({ read() {} });
          rs.push(payload.subarray(0, splitAt));
          return {
            statusCode: 200,
            headers: { 'content-length': String(payload.length), etag: '"strong-etag-v1"' },
            stream: rs,
          };
        }
        if (mode === 'bad_etag_206') {
          return {
            statusCode: 206,
            headers: {
              etag: '"wrong-etag-v2"',
              'content-range': `bytes ${splitAt}-${payload.length - 1}/${payload.length}`,
            },
            body: Buffer.alloc(payload.length - splitAt, 0x99),
          };
        }
        if (mode === 'resume_206') {
          assert.equal(reqOpts.headers.Range, `bytes=${splitAt}-`);
          assert.equal(reqOpts.headers['If-Range'], '"strong-etag-v1"');
          return {
            statusCode: 206,
            headers: {
              etag: '"strong-etag-v1"',
              'content-range': `bytes ${splitAt}-${payload.length - 1}/${payload.length}`,
            },
            body: payload.subarray(splitAt),
          };
        }
        if (mode === '416' && reqOpts.headers.Range) {
          return { statusCode: 416, headers: {} };
        }
        if (mode === 'bad_sha') {
          const badBuf = makeValidSafetensorsBuffer(128, 0x77);
          return {
            statusCode: 200,
            headers: { 'content-length': String(badBuf.length), etag: '"bad"' },
            body: badBuf,
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-length': String(payload.length), etag: '"full-v1"' },
          body: payload,
        };
      }, { recordedOpts }),
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 80; i++) {
        const cur = dl.listState({ isLocal: true }).tasks.find((t) => t.id === id);
        if (cur && !['queued', 'downloading', 'verifying'].includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timeout waiting task ${id}`);
    };

    // A. Start & pause half -> .agentchat.part preserved
    const [t1] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    // Cross-preset dedup sharing exact targetPath
    const [tDup] = dl.enqueueCatalogDownloads({ presetId: 'preset-b', tier: 'mid_vram', slots: ['vae'] });
    assert.equal(tDup.id, t1.id, 'must deduplicate concurrent tasks targeting the same file path');

    await waitForPartialSize(splitAt);
    dl.cancelDownload(t1.id, { cleanupPart: false });
    const pausedTask = await waitTask(t1.id);
    assert.equal(pausedTask.status, 'cancelled');
    assert.equal(fs.statSync(partPath).size, splitAt);
    assert.equal(dl.listState({ isLocal: false }).partCaches.length, 0, 'remote view must hide partCaches');

    // Verify TLS reqOpts security flags
    const firstReq = recordedOpts[0];
    assert.equal(firstReq.rejectUnauthorized, true);
    assert.equal(firstReq.autoSelectFamily, false);
    assert.equal(firstReq.servername, 'hf-mirror.com');
    assert.equal(firstReq.headers['Accept-Encoding'], 'identity');

    // B. Mismatched ETag on 206 rejects WITHOUT corrupting .part
    mode = 'bad_etag_206';
    const [tBad206] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    const doneBad206 = await waitTask(tBad206.id);
    assert.equal(doneBad206.status, 'failed');
    assert.match(doneBad206.error, /断点续传分片校验不匹配/);
    assert.equal(fs.statSync(partPath).size, splitAt);

    // C. Valid 206 resume completes & atomically renames to final path
    mode = 'resume_206';
    const [tResumed] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    const doneResumed = await waitTask(tResumed.id);
    assert.equal(doneResumed.status, 'completed');
    assert.equal(doneResumed.resumed, true);
    const finalPath = path.join(comfyDir, 'models', 'vae', 'new_ae.safetensors');
    assert.equal(sha256Hex(fs.readFileSync(finalPath)), fullSha);
    assert.equal(fs.existsSync(partPath), false);

    // D. Active cancel with cleanupPart=true cleans .part after Windows handle closes, leaving clean error
    fs.unlinkSync(finalPath);
    mode = 'pause_half';
    const [tCleanAbort] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    await waitForPartialSize(splitAt);
    const resCancel = dl.cancelDownload(tCleanAbort.id, { cleanupPart: true });
    assert.match(resCancel.error, /清理未完成缓存/);
    const doneCleanAbort = await waitTask(tCleanAbort.id);
    assert.equal(doneCleanAbort.status, 'cancelled');
    assert.match(doneCleanAbort.error, /清理未完成缓存/);
    await waitForPartialSize(undefined);
    assert.equal(fs.existsSync(partPath), false);

    // E. 416 retry + HTML reject + SHA256 mismatch
    mode = 'html_200';
    const [tHtml] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    assert.match((await waitTask(tHtml.id)).error, /HTML/);
    assert.equal(fs.existsSync(partPath), false);

    mode = 'bad_sha';
    const [tSha] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    assert.match((await waitTask(tSha.id)).error, /SHA-256/);
    assert.equal(fs.existsSync(partPath), false);

    // Seed stale .part and verify 416 falls back to clean 200 download
    fs.writeFileSync(partPath, Buffer.alloc(16, 0x01));
    fs.writeFileSync(`${finalPath}.agentchat.part.meta.json`, JSON.stringify({
      modelKey: spec.modelKey, repo: spec.repo, revision: spec.revision,
      filePath: spec.filePath, mirror: 'hf-mirror', etag: '"old"', totalBytes: payload.length, sha256: fullSha,
    }));
    mode = '416';
    const [t416] = dl.enqueueCatalogDownloads({ presetId: 'preset-a', tier: 'mid_vram', slots: ['vae'] });
    const done416 = await waitTask(t416.id);
    assert.equal(done416.status, 'completed');
    assert.equal(sha256Hex(fs.readFileSync(finalPath)), fullSha);

    // Non-local redaction of Windows path in error
    const remoteErrView = dl.sanitizeTaskForViewer({ ...done416, targetPath: 'D:\\deepseek\\comfyui\\models\\vae\\x.safetensors', error: 'err at D:\\secret\\path\\file.gguf' }, false);
    assert.equal(remoteErrView.targetPath, '');
    assert.ok(!remoteErrView.error.includes('D:\\secret'));
    assert.ok(remoteErrView.error.includes('[HOST_PATH]'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('studio-manager Option B async auto-start handles confirm 409, shared startup, cancel race, stale online-queued safety, post-start recheck, and strict auth', async () => {
  const tmp = makeTempDir('comfy-sm-optb-');
  let sm = null;
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    const env = createFakeComfyEnvironment(comfyDir, { withPython: true });
    const fakeComfy = makeFakeComfyClient({ initialOnline: false, startDelayMs: 60 });

    let spawnCount = 0;
    let fakeAlive = false;
    let submittedPromptCount = 0;

    // Wrap fakeComfy client with custom prompt counter & controlled start delay
    const baseFactory = fakeComfy.createClient;
    sm = createComfyStudioManager({
      dataDir,
      comfyClientFactory: (url) => {
        const c = baseFactory(url);
        const origExec = c.executePromptWithWatch.bind(c);
        c.executePromptWithWatch = async (graph, clientId, opts) => {
          submittedPromptCount += 1;
          return origExec(graph, clientId, opts);
        };
        return c;
      },
      detectComfyDirFn: () => env.comfyDir,
      hardwareProfiler: async () => ({
        gpuName: 'RTX 2080 Ti',
        vramTotalMB: 11264,
        vramFreeMB: 9200,
        vramTotalGB: 11,
        vramFreeGB: 9,
        vramTier: 'mid_vram',
        vramTierLabel: '8~12 GB',
        supportsFp8: false,
        vramContention: false,
      }),
      processManagerOptions: {
        startTimeoutMs: 5000,
        idleCheckIntervalMs: 0,
        spawnFn: () => {
          spawnCount += 1;
          fakeAlive = true;
          setTimeout(() => fakeComfy.setOnline(true), 120);
          return { pid: 51515, unref() {} };
        },
        inspectProcessFn: (pid) => (Number(pid) === 51515 && fakeAlive ? { alive: true, pid: 51515, createTime: '999', imagePath: env.pythonExe } : { alive: false }),
        portOwnerFn: () => [51515],
      },
      downloaderOptions: {
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        httpsModule: createFakeHttpsModule(() => ({ statusCode: 404 })),
      },
    });

    const ownerId = 'owner_1';
    const { workflow: wf } = await sm.createWorkflowFromPreset(ownerId, {
      presetId: 'anima-turbo-gguf',
      name: 'Test Option B',
    });

    // 1. Offline without confirmStartComfy throws 409 COMFY_OFFLINE_CONFIRM_START
    await assert.rejects(
      () => sm.enqueueJob(ownerId, wf.id, { confirmStartComfy: false }),
      (err) => err?.status === 409 && err?.code === 'COMFY_OFFLINE_CONFIRM_START' && err?.needsStartConfirm === true,
    );

    // 2. Concurrent jobs share ONE ensureStarted(); cancelling Job 1 while starting leaves Job 2 to finish cleanly
    const job1 = await sm.enqueueJob(ownerId, wf.id, { confirmStartComfy: true, clientRequestId: 'req-1' });
    const job2 = await sm.enqueueJob(ownerId, wf.id, { confirmStartComfy: true, clientRequestId: 'req-2' });
    assert.ok(['queued', 'running'].includes(job1.status));
    assert.ok(['queued', 'running'].includes(job2.status));
    assert.equal(sm.findJobByClientRequestId(ownerId, 'req-1', wf.id)?.id, job1.id);

    // Cancel Job 1 right as startup begins
    await new Promise((r) => setTimeout(r, 25));
    await sm.cancelJob(ownerId, job1.id);
    const done1 = await sm.waitForJob(ownerId, job1.id, { timeoutMs: 5000 });
    const done2 = await sm.waitForJob(ownerId, job2.id, { timeoutMs: 5000 });
    assert.equal(done1.status, 'cancelled');
    assert.equal(done2.status, 'completed');
    assert.equal(spawnCount, 1, 'concurrent offline jobs must share single spawn');
    assert.equal(submittedPromptCount, 1);

    // 3. Post-start revision check rejects if workflow mutated during offline startup
    fakeComfy.setOnline(false);
    fakeAlive = false;
    const jobMut = await sm.enqueueJob(ownerId, wf.id, { confirmStartComfy: true });
    await new Promise((r) => setTimeout(r, 25));
    await sm.updateWorkflow(ownerId, wf.id, { params: { steps: 15 } });
    const doneMut = await sm.waitForJob(ownerId, jobMut.id, { timeoutMs: 5000 });
    assert.equal(doneMut.status, 'failed');
    assert.match(doneMut.error, /已被修改/);
    assert.equal(submittedPromptCount, 1, 'mutated workflow must abort before /prompt');

    // 4. Online-queued job with autoStartComfy=false does NOT auto-start if ComfyUI goes offline before execution
    // Queue a long job while online, then queue second job without confirmStartComfy, and force offline
    fakeComfy.setOnline(true);
    let canHold = true;
    const jobHold = await sm.enqueueJob(ownerId, wf.id, { confirmStartComfy: false });
    const jobNoAuto = await sm.enqueueJob(ownerId, wf.id, { confirmStartComfy: false });
    void canHold;
    fakeComfy.setOnline(false);
    fakeAlive = false;
    const spawnBeforeNoAuto = spawnCount;
    const doneNoAuto = await sm.waitForJob(ownerId, jobNoAuto.id, { timeoutMs: 5000 });
    await sm.waitForJob(ownerId, jobHold.id, { timeoutMs: 5000 });
    assert.equal(doneNoAuto.status, 'failed');
    assert.match(doneNoAuto.error, /未连接到本机 ComfyUI/);
    assert.equal(spawnCount, spawnBeforeNoAuto, 'job queued without auto-start confirmation must NOT spawn ComfyUI');

    // 5. Strict authorization: !isLocal blocked on HTTP writes & redacted on reads; collab exposes zero runtime/download tools
    for (const [method, urlPath, bodyObj] of [
      ['POST', '/api/collab/comfy/runtime/start', {}],
      ['POST', '/api/collab/comfy/runtime/stop', {}],
      ['POST', '/api/collab/comfy/downloads', { presetId: 'anima-turbo-gguf' }],
      ['POST', '/api/collab/comfy/downloads/cleanup', {}],
      ['POST', '/api/collab/comfy/downloads/fake_id/cancel', {}],
    ]) {
      const { req, res, done, jsonHelper, bodyHelper } = makeReqRes({ method, urlPath, bodyObj });
      await sm.handleRoute(req, res, new URL(`http://127.0.0.1${urlPath}`), ownerId, {
        json: jsonHelper,
        body: bodyHelper,
        isLocal: false,
      });
      await done;
      assert.equal(res.statusCode, 403, `non-local ${method} ${urlPath} must return 403`);
    }

    // Set explicit comfyPythonPath locally, then verify remote bootstrap redacts it
    const { req: reqCfg, res: resCfg, done: doneCfg, jsonHelper: jCfg, bodyHelper: bCfg } = makeReqRes({
      method: 'PUT',
      urlPath: '/api/collab/comfy/config',
      bodyObj: { comfyPythonPath: env.pythonExe },
    });
    await sm.handleRoute(reqCfg, resCfg, new URL('http://127.0.0.1/api/collab/comfy/config'), ownerId, {
      json: jCfg,
      body: bCfg,
      isLocal: true,
    });
    await doneCfg;
    assert.equal(resCfg.statusCode, 200);
    assert.equal(JSON.parse(resCfg.bodyText).config.comfyPythonPath, path.resolve(env.pythonExe));

    const { req: reqBoot, res: resBoot, done: doneBoot, jsonHelper: jBoot, bodyHelper: bBoot } = makeReqRes({
      method: 'GET',
      urlPath: '/api/collab/comfy/bootstrap',
    });
    await sm.handleRoute(reqBoot, resBoot, new URL('http://127.0.0.1/api/collab/comfy/bootstrap'), ownerId, {
      json: jBoot,
      body: bBoot,
      isLocal: false,
    });
    await doneBoot;
    const remoteBoot = JSON.parse(resBoot.bodyText);
    assert.equal(remoteBoot.runtime.pid, 0);
    assert.equal(remoteBoot.runtime.pythonPath, '');
    assert.equal(remoteBoot.config.comfyPythonPath, '[HOST_PYTHON]');
    assert.deepEqual(remoteBoot.downloads.partCaches, []);

    const tools = sm.createCollabComfyTools({
      ownerId,
      room: { id: 'r1', comfyStudioEnabled: true },
      isLocal: true,
      permissionMode: 'workspace',
    });
    assert.equal([...tools.names].some((n) => /runtime|download/i.test(n)), false);
    assert.equal(authorizeComfyAccess({ room: { comfyStudioEnabled: true }, isLocal: true, source: 'collab', actionType: 'runtime' }).ok, false);
    assert.equal(authorizeComfyAccess({ room: { comfyStudioEnabled: true }, isLocal: true, source: 'collab', actionType: 'download' }).ok, false);
  } finally {
    sm?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('comfy-process-manager fails closed when /queue errors and aborts idle_timeout stop if QQ bridge inserts prompt during settle window', async () => {
  const tmp = makeTempDir('comfy-pm-race-');
  try {
    const comfyDir = path.join(tmp, 'comfy');
    const dataDir = path.join(tmp, 'data');
    const env = createFakeComfyEnvironment(comfyDir, { withPython: true });
    let queueMode = 'error'; // 'error' | 'race_inject'
    let queueCalls = 0;
    let alive = true;
    let fakeNow = 2_000_000;
    let gracefulCalls = 0;

    const pm = createComfyProcessManager({
      dataDir,
      getConfig: () => ({
        comfyUrl: 'http://127.0.0.1:18189',
        comfyDir: env.comfyDir,
        comfyPythonPath: env.pythonExe,
        idlePolicy: 'stop_managed',
        idleTimeoutSec: 60,
      }),
      getClient: () => ({
        async health() { return { online: true, baseUrl: 'http://127.0.0.1:18189' }; },
        async getQueue() {
          queueCalls += 1;
          if (queueMode === 'error') throw new Error('queue rpc error');
          // First 2 calls empty (runIdleCheckNow + stop initial check), 3rd call (post-settle recheck) sees QQ bridge job!
          if (queueCalls >= 3) return { queue_running: [['qq_job_1']], queue_pending: [] };
          return { queue_running: [], queue_pending: [] };
        },
        async freeMemory() { return { ok: true }; },
      }),
      idleCheckIntervalMs: 0,
      idleStopSettleMs: 40,
      nowFn: () => fakeNow,
      spawnFn: () => ({ pid: 55111, unref() {} }),
      inspectProcessFn: (pid) => (Number(pid) === 55111 && alive ? { alive: true, pid: 55111, createTime: '777', imagePath: env.pythonExe } : { alive: false }),
      portOwnerFn: () => [55111],
      gracefulStopFn: async () => { gracefulCalls += 1; alive = false; return true; },
    });

    // Seed managed-comfy.json
    fs.mkdirSync(path.join(dataDir, 'comfy-studio'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'comfy-studio', 'managed-comfy.json'), JSON.stringify({
      pid: 55111,
      port: 18189,
      comfyDir: env.comfyDir,
      pythonPath: env.pythonExe,
      imagePath: env.pythonExe,
      processCreateTime: '777',
      jobName: 'Local\\AgentChatRaceTest',
    }));

    pm.markActivity();
    fakeNow += 65_000;
    const unknownRes = await pm.runIdleCheckNow();
    assert.equal(unknownRes.skipped, true);
    assert.equal(unknownRes.reason, 'queue_unknown');
    assert.equal(gracefulCalls, 0);

    queueMode = 'race_inject';
    queueCalls = 0;
    const raceRes = await pm.runIdleCheckNow();
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.result?.busy, true);
    assert.equal(raceRes.result?.reason, 'queue_became_busy');
    assert.equal(gracefulCalls, 0);
    assert.equal(alive, true);
    pm.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-downloader aborts chunked overflow immediately, blocks mid-download directory swap, and refuses overwriting existing models', async () => {
  const tmp = makeTempDir('comfy-dl-s3-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    createFakeComfyEnvironment(comfyDir);
    const validBuf = makeValidSafetensorsBuffer(64, 0x22);
    const spec = {
      modelKey: 's3:vae:mid_vram',
      presetId: 's3',
      slot: 'vae',
      tier: 'mid_vram',
      label: 'S3 VAE',
      repo: 'org/s3',
      revision: '3333333333333333333333333333333333333333',
      filePath: 's3.safetensors',
      filename: 's3_model.safetensors',
      targetSubdir: 'vae',
      expectedBytes: validBuf.length,
      sha256: sha256Hex(validBuf),
    };

    let scenario = 'overflow'; // 'overflow' | 'mid_swap'
    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      minFreeHeadroomBytes: 1024,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      resolveSpecsFn: () => [spec],
      httpsModule: createFakeHttpsModule(async () => {
        if (scenario === 'overflow') {
          const rs = new Readable({ read() {} });
          rs.push(validBuf.subarray(0, 32));
          setTimeout(() => {
            rs.push(Buffer.alloc(validBuf.length + 128, 0xaa));
            rs.push(null);
          }, 15);
          return {
            statusCode: 200, // chunked without content-length
            headers: { 'content-type': 'application/octet-stream', etag: '"ovf"' },
            stream: rs,
          };
        }
        // mid_swap: hold stream open slightly, swap vae/ or place leaf right before rename?
        // Placing an existing unexpected file at finalPath mid-download tests both mid-swap/non-overwrite!
        const rs = new Readable({ read() {} });
        rs.push(validBuf.subarray(0, 32));
        setTimeout(() => {
          fs.writeFileSync(path.join(comfyDir, 'models', 'vae', 's3_model.safetensors'), makeValidSafetensorsBuffer(64, 0x88));
          rs.push(validBuf.subarray(32));
          rs.push(null);
        }, 20);
        return {
          statusCode: 200,
          headers: { 'content-length': String(validBuf.length), etag: '"swap"' },
          stream: rs,
        };
      }),
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 60; i++) {
        const t = dl.listState({ isLocal: true }).tasks.find((x) => x.id === id);
        if (t && !['queued', 'downloading', 'verifying'].includes(t.status)) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout');
    };

    // 1. Streaming overflow immediately aborts and cleans .part
    const [tOvf] = dl.enqueueCatalogDownloads({ presetId: 's3', tier: 'mid_vram', slots: ['vae'] });
    const doneOvf = await waitTask(tOvf.id);
    assert.equal(doneOvf.status, 'failed');
    assert.match(doneOvf.error, /超出预期字节上限/);
    const partPath = path.join(comfyDir, 'models', 'vae', 's3_model.safetensors.agentchat.part');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fs.existsSync(partPath), false);

    // 2. Existing different model appeared mid-download -> refuses overwrite!
    scenario = 'mid_swap';
    const [tMid] = dl.enqueueCatalogDownloads({ presetId: 's3', tier: 'mid_vram', slots: ['vae'] });
    const doneMid = await waitTask(tMid.id);
    assert.equal(doneMid.status, 'failed');
    assert.match(doneMid.error, /禁止覆盖/);
    assert.equal(
      sha256Hex(fs.readFileSync(path.join(comfyDir, 'models', 'vae', 's3_model.safetensors'))),
      sha256Hex(makeValidSafetensorsBuffer(64, 0x88)),
    );

    // 3. Starting download when mismatched file already exists also refuses overwrite!
    const [tExist] = dl.enqueueCatalogDownloads({ presetId: 's3', tier: 'mid_vram', slots: ['vae'] });
    const doneExist = await waitTask(tExist.id);
    assert.equal(doneExist.status, 'failed');
    assert.match(doneExist.error, /禁止覆盖/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('studio-manager deduplicates concurrent clientRequestId, supports cancelling all waiting offline jobs, and marks interrupted jobs failed on restart without resubmit', async () => {
  const tmp = makeTempDir('comfy-sm-s3-');
  let sm1 = null;
  let sm2 = null;
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    const env = createFakeComfyEnvironment(comfyDir, { withPython: true });
    const fakeComfy = makeFakeComfyClient({ initialOnline: false, startDelayMs: 40 });
    let submittedCount = 0;

    const makeMgr = () => createComfyStudioManager({
      dataDir,
      detectComfyDirFn: () => env.comfyDir,
      comfyClientFactory: (url) => {
        const c = fakeComfy.createClient(url);
        const orig = c.executePromptWithWatch.bind(c);
        c.executePromptWithWatch = async (g, id, opts) => { submittedCount += 1; return orig(g, id, opts); };
        return c;
      },
      hardwareProfiler: async () => ({
        gpuName: 'RTX 2080 Ti', vramTotalMB: 11264, vramFreeMB: 9000,
        vramTotalGB: 11, vramFreeGB: 9, vramTier: 'mid_vram',
      }),
      processManagerOptions: {
        startTimeoutMs: 4000,
        idleCheckIntervalMs: 0,
        spawnFn: () => {
          setTimeout(() => fakeComfy.setOnline(true), 140);
          return { pid: 61616, unref() {} };
        },
        inspectProcessFn: () => ({ alive: true, pid: 61616, createTime: '888', imagePath: env.pythonExe }),
        portOwnerFn: () => [61616],
      },
    });

    sm1 = makeMgr();
    const { workflow: wf } = await sm1.createWorkflowFromPreset('owner_s3', { presetId: 'anima-turbo-gguf', name: 'S3 Test' });

    // 1. Concurrent duplicate clientRequestId returns identical single job
    const [jA, jB] = await Promise.all([
      sm1.enqueueJob('owner_s3', wf.id, { confirmStartComfy: true, clientRequestId: 'dup-race-1' }),
      sm1.enqueueJob('owner_s3', wf.id, { confirmStartComfy: true, clientRequestId: 'dup-race-1' }),
    ]);
    assert.equal(jA.id, jB.id);

    // Queue a second distinct job, then cancel ALL waiting offline jobs before startup completes!
    const jC = await sm1.enqueueJob('owner_s3', wf.id, { confirmStartComfy: true, clientRequestId: 'dup-race-2' });
    await sm1.cancelJob('owner_s3', jA.id);
    await sm1.cancelJob('owner_s3', jC.id);
    const doneA = await sm1.waitForJob('owner_s3', jA.id, { timeoutMs: 3000 });
    const doneC = await sm1.waitForJob('owner_s3', jC.id, { timeoutMs: 3000 });
    assert.equal(doneA.status, 'cancelled');
    assert.equal(doneC.status, 'cancelled');
    assert.equal(submittedCount, 0, 'cancelling all waiters must submit zero prompts to ComfyUI');

    // 2. Simulated restart while a job is queued/running marks old jobs failed & never auto-resubmits
    fakeComfy.setOnline(false);
    const jRestart = await sm1.enqueueJob('owner_s3', wf.id, { confirmStartComfy: true, clientRequestId: 'before-restart' });
    sm1.dispose();
    sm1 = null;

    sm2 = makeMgr();
    const afterRestart = sm2.findOwnerJob('owner_s3', jRestart.id);
    assert.equal(afterRestart.status, 'failed');
    assert.match(afterRestart.error, /服务已重启/);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(submittedCount, 0, 'restarted studio manager must never auto-resubmit interrupted jobs');
  } finally {
    sm1?.dispose();
    sm2?.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-downloader atomic linkSync catches EEXIST race after lstatSafe and preserves existing model intact', async () => {
  const tmp = makeTempDir('comfy-dl-eexist-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    createFakeComfyEnvironment(comfyDir);
    const validBuf = makeValidSafetensorsBuffer(64, 0x3a);
    const mismatchBuf = makeValidSafetensorsBuffer(64, 0x7b);
    const makeSpec = (filename) => ({
      modelKey: `eexist:vae:${filename}`,
      presetId: 'eexist',
      slot: 'vae',
      tier: 'mid_vram',
      label: filename,
      repo: 'org/repo',
      revision: '6666666666666666666666666666666666666666',
      filePath: filename,
      filename,
      targetSubdir: 'vae',
      expectedBytes: validBuf.length,
      sha256: sha256Hex(validBuf),
    });

    let raceMode = 'valid'; // 'valid' | 'mismatch'
    let racingIno = 0;
    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      minFreeHeadroomBytes: 1024,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      resolveSpecsFn: (_pid, _tier, slots) => [makeSpec(slots[0])],
      httpsModule: createFakeHttpsModule(() => ({
        statusCode: 200,
        headers: { 'content-length': String(validBuf.length), etag: '"eexist"' },
        body: validBuf,
      })),
      beforePublishFn: (tgt) => {
        const data = raceMode === 'valid' ? validBuf : mismatchBuf;
        fs.writeFileSync(tgt.finalPath, data);
        racingIno = fs.statSync(tgt.finalPath).ino;
      },
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 60; i++) {
        const t = dl.listState({ isLocal: true }).tasks.find((x) => x.id === id);
        if (t && !['queued', 'downloading', 'verifying'].includes(t.status)) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout');
    };

    // Case A: concurrent valid model created after lstatSafe -> EEXIST keeps original inode/file intact & marks completed
    const [tValid] = dl.enqueueCatalogDownloads({ presetId: 'eexist', tier: 'mid_vram', slots: ['race_valid.safetensors'] });
    const doneValid = await waitTask(tValid.id);
    assert.equal(doneValid.status, 'completed');
    const validPath = path.join(comfyDir, 'models', 'vae', 'race_valid.safetensors');
    assert.equal(fs.statSync(validPath).ino, racingIno, 'existing valid racing file inode must not be overwritten');
    assert.equal(fs.existsSync(`${validPath}.agentchat.part`), false);

    // Case B: concurrent mismatched model created after lstatSafe -> EEXIST rejects without overwriting original file
    raceMode = 'mismatch';
    const [tBad] = dl.enqueueCatalogDownloads({ presetId: 'eexist', tier: 'mid_vram', slots: ['race_bad.safetensors'] });
    const doneBad = await waitTask(tBad.id);
    assert.equal(doneBad.status, 'failed');
    assert.match(doneBad.error, /禁止覆盖/);
    const badPath = path.join(comfyDir, 'models', 'vae', 'race_bad.safetensors');
    assert.equal(fs.statSync(badPath).ino, racingIno, 'existing mismatched racing file inode must remain intact');
    assert.equal(sha256Hex(fs.readFileSync(badPath)), sha256Hex(mismatchBuf));
    assert.equal(fs.existsSync(`${badPath}.agentchat.part`), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-downloader allows Clash/TUN Fake-IP (198.18.0.0/15) only for DNS hostnames, still blocks literal Fake-IPs and LAN, and deduplicates failed retries', async () => {
  assert.equal(isBlockedIpAddress('198.18.0.18'), true);
  assert.equal(isTunFakeIpAddress('198.18.0.18'), true);
  assert.equal(isTunFakeIpAddress('198.19.255.1'), true);
  assert.equal(isTunFakeIpAddress('::ffff:198.18.0.18'), true);
  assert.equal(isTunFakeIpAddress('127.0.0.1'), false);
  assert.equal(isTunFakeIpAddress('10.0.0.1'), false);
  assert.equal(isTunFakeIpAddress('198.20.0.1'), false);

  const tmp = makeTempDir('comfy-fakeip-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    fs.mkdirSync(path.join(comfyDir, 'models', 'polisher'), { recursive: true });

    const ggufBuf = makeValidGgufBuffer(3, 128);
    const ggufSha = sha256Hex(ggufBuf);
    const makeSpec = (key, filename) => ({
      modelKey: key,
      presetId: 'fakeip',
      slot: 'polisher',
      tier: 'balanced',
      label: filename,
      repo: 'unsloth/Qwen3.5-2B-GGUF',
      revision: '7777777777777777777777777777777777777777',
      filePath: filename,
      filename,
      targetSubdir: 'polisher',
      expectedBytes: ggufBuf.length,
      sha256: ggufSha,
    });

    let scenario = 'ok-redirect';
    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      minFreeHeadroomBytes: 1024,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      dnsLookupFn: async (hostname) => {
        if (hostname === 'hf-mirror.com') return [{ address: '198.18.0.18', family: 4 }];
        if (hostname === 'huggingface.co') return [{ address: '198.18.0.19', family: 4 }];
        if (hostname === 'evil.internal') return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      },
      resolveSpecsFn: (_pid, _tier, slots) => [makeSpec(`fakeip:${slots[0]}`, slots[0])],
      httpsModule: createFakeHttpsModule((reqOpts) => {
        if (reqOpts.hostname === 'hf-mirror.com') {
          if (scenario === 'literal-fakeip') {
            return { statusCode: 302, headers: { location: 'https://198.18.0.18/evil.gguf' } };
          }
          if (scenario === 'loopback-redirect') {
            return { statusCode: 302, headers: { location: 'https://evil.internal/evil.gguf' } };
          }
          return {
            statusCode: 308,
            headers: { location: `https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/main/${path.basename(reqOpts.path)}` },
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-length': String(ggufBuf.length), etag: '"tunok"' },
          body: ggufBuf,
        };
      }, { useLookupIp: true }),
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 60; i++) {
        const t = dl.listState({ isLocal: true }).tasks.find((x) => x.id === id);
        if (t && !['queued', 'downloading', 'verifying'].includes(t.status)) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout');
    };

    // 1) Domain -> 198.18.0.18 (308) -> domain huggingface.co -> 198.18.0.19 succeeds cleanly
    const [tOk] = dl.enqueueCatalogDownloads({ presetId: 'fakeip', tier: 'balanced', slots: ['tun_ok.gguf'] });
    const doneOk = await waitTask(tOk.id);
    assert.equal(doneOk.status, 'completed');
    assert.equal(fs.existsSync(path.join(comfyDir, 'models', 'polisher', 'tun_ok.gguf')), true);

    // 2) Literal Fake-IP redirect is still blocked
    scenario = 'literal-fakeip';
    const [tLit] = dl.enqueueCatalogDownloads({ presetId: 'fakeip', tier: 'balanced', slots: ['lit_fail.gguf'] });
    const doneLit = await waitTask(tLit.id);
    assert.equal(doneLit.status, 'failed');
    assert.match(doneLit.error, /受禁私网\/回环\/保留 IP/);

    // 3) Loopback redirect is still blocked and retrying deduplicates the prior failed entry
    scenario = 'loopback-redirect';
    const [tRetry1] = dl.enqueueCatalogDownloads({ presetId: 'fakeip', tier: 'balanced', slots: ['retry_dedup.gguf'] });
    const doneRetry1 = await waitTask(tRetry1.id);
    assert.equal(doneRetry1.status, 'failed');

    scenario = 'ok-redirect';
    const [tRetry2] = dl.enqueueCatalogDownloads({ presetId: 'fakeip', tier: 'balanced', slots: ['retry_dedup.gguf'] });
    const doneRetry2 = await waitTask(tRetry2.id);
    assert.equal(doneRetry2.status, 'completed');
    const allForKey = dl.listState({ isLocal: true }).tasks.filter((t) => t.modelKey === 'fakeip:retry_dedup.gguf');
    assert.equal(allForKey.length, 1, 'Retry should replace prior failed entry instead of accumulating duplicates');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('deleteDownload & clearInactiveDownloads clean part caches safely and HTTP routes enforce isLocal', async () => {
  const tmp = makeTempDir('comfy-dl-del-');
  let manager = null;
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    const vaeDir = path.join(comfyDir, 'models', 'vae');
    fs.mkdirSync(vaeDir, { recursive: true });

    const okBuf = makeValidSafetensorsBuffer(64, 0x22);
    const makeSpec = (slot) => ({
      modelKey: `deltest:${slot}`,
      presetId: 'deltest',
      slot,
      tier: 'mid_vram',
      label: slot,
      repo: 'org/repo',
      revision: '8888888888888888888888888888888888888888',
      filePath: slot,
      filename: slot,
      targetSubdir: 'vae',
      expectedBytes: okBuf.length,
      sha256: sha256Hex(okBuf),
    });

    let failNext = false;
    let holdActive = false;
    let releaseActive = null;
    manager = createComfyStudioManager({
      dataDir,
      detectComfyDirFn: () => comfyDir,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      downloaderOptions: {
        minFreeHeadroomBytes: 1024,
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        resolveSpecsFn: (_pid, _tier, slots) => [makeSpec(slots[0])],
        httpsModule: createFakeHttpsModule(async () => {
          if (holdActive) {
            await new Promise((r) => { releaseActive = r; });
          }
          if (failNext) {
            return { statusCode: 500, headers: {}, body: Buffer.from('internal server error') };
          }
          return {
            statusCode: 200,
            headers: { 'content-length': String(okBuf.length), etag: '"delok"' },
            body: okBuf,
          };
        }),
      },
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 60; i++) {
        const t = manager.modelDownloader.listState({ isLocal: true }).tasks.find((x) => x.id === id);
        if (t && !['queued', 'downloading', 'verifying'].includes(t.status)) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout');
    };

    // Completed task preserves final model file
    const [tComp] = manager.modelDownloader.enqueueCatalogDownloads({ presetId: 'deltest', tier: 'mid_vram', slots: ['keep.safetensors'] });
    assert.equal((await waitTask(tComp.id)).status, 'completed');
    const keepPath = path.join(vaeDir, 'keep.safetensors');

    // Failed tasks + stale .agentchat.part files
    failNext = true;
    const [tFail1] = manager.modelDownloader.enqueueCatalogDownloads({ presetId: 'deltest', tier: 'mid_vram', slots: ['fail1.safetensors'] });
    assert.equal((await waitTask(tFail1.id)).status, 'failed');
    fs.writeFileSync(path.join(vaeDir, 'fail1.safetensors.agentchat.part'), 'partial');
    fs.writeFileSync(path.join(vaeDir, 'fail1.safetensors.agentchat.part.meta.json'), '{}');

    const [tFail2] = manager.modelDownloader.enqueueCatalogDownloads({ presetId: 'deltest', tier: 'mid_vram', slots: ['fail2.safetensors'] });
    assert.equal((await waitTask(tFail2.id)).status, 'failed');

    // Non-local HTTP requests blocked (403)
    const remoteDel = makeReqRes({ method: 'DELETE', urlPath: `/api/collab/comfy/downloads/${tFail1.id}` });
    await manager.handleRoute(remoteDel.req, remoteDel.res, new URL(`http://127.0.0.1/api/collab/comfy/downloads/${tFail1.id}`), 'u1', { json: remoteDel.jsonHelper, body: remoteDel.bodyHelper, isLocal: false });
    await remoteDel.done;
    assert.equal(remoteDel.res.statusCode, 403);

    const remoteClr = makeReqRes({ method: 'POST', urlPath: '/api/collab/comfy/downloads/clear-inactive', bodyObj: {} });
    await manager.handleRoute(remoteClr.req, remoteClr.res, new URL('http://127.0.0.1/api/collab/comfy/downloads/clear-inactive'), 'u1', { json: remoteClr.jsonHelper, body: remoteClr.bodyHelper, isLocal: false });
    await remoteClr.done;
    assert.equal(remoteClr.res.statusCode, 403);

    // Local DELETE removes tFail1 + cleans its .part/.meta.json
    const localDel = makeReqRes({ method: 'DELETE', urlPath: `/api/collab/comfy/downloads/${tFail1.id}` });
    await manager.handleRoute(localDel.req, localDel.res, new URL(`http://127.0.0.1/api/collab/comfy/downloads/${tFail1.id}`), 'u1', { json: localDel.jsonHelper, body: localDel.bodyHelper, isLocal: true });
    await localDel.done;
    assert.equal(localDel.res.statusCode, 200);
    assert.equal(fs.existsSync(path.join(vaeDir, 'fail1.safetensors.agentchat.part')), false);
    assert.equal(fs.existsSync(path.join(vaeDir, 'fail1.safetensors.agentchat.part.meta.json')), false);

    // Cannot delete an active downloading task (409)
    failNext = false;
    holdActive = true;
    const [tActive] = manager.modelDownloader.enqueueCatalogDownloads({ presetId: 'deltest', tier: 'mid_vram', slots: ['active.safetensors'] });
    const actDel = makeReqRes({ method: 'DELETE', urlPath: `/api/collab/comfy/downloads/${tActive.id}` });
    await manager.handleRoute(actDel.req, actDel.res, new URL(`http://127.0.0.1/api/collab/comfy/downloads/${tActive.id}`), 'u1', { json: actDel.jsonHelper, body: actDel.bodyHelper, isLocal: true });
    await actDel.done;
    assert.equal(actDel.res.statusCode, 409);
    holdActive = false;
    releaseActive?.();
    assert.equal((await waitTask(tActive.id)).status, 'completed');

    // clear-inactive removes tFail2 while keeping completed tasks & final files intact
    const localClr = makeReqRes({ method: 'POST', urlPath: '/api/collab/comfy/downloads/clear-inactive', bodyObj: {} });
    await manager.handleRoute(localClr.req, localClr.res, new URL('http://127.0.0.1/api/collab/comfy/downloads/clear-inactive'), 'u1', { json: localClr.jsonHelper, body: localClr.bodyHelper, isLocal: true });
    await localClr.done;
    assert.equal(localClr.res.statusCode, 200);
    const clrBody = JSON.parse(localClr.res.bodyText);
    assert.equal(clrBody.removedTasks, 1);
    assert.equal(clrBody.tasks.some((t) => t.id === tFail2.id), false);
    assert.equal(clrBody.tasks.some((t) => t.id === tComp.id), true);
    assert.equal(fs.existsSync(keepPath), true);
  } finally {
    try { manager?.dispose?.(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-downloader retries transient 502/503 and falls back to alternate mirror cleanly', async () => {
  const tmp = makeTempDir('comfy-retry-fb-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    fs.mkdirSync(path.join(comfyDir, 'models', 'polisher'), { recursive: true });

    const ggufBuf = makeValidGgufBuffer(3, 192);
    const ggufSha = sha256Hex(ggufBuf);
    const makeSpec = (key, filename) => ({
      modelKey: key,
      presetId: 'retryfb',
      slot: 'polisher',
      tier: 'balanced',
      label: filename,
      repo: 'unsloth/Qwen3.5-2B-GGUF',
      revision: '9999999999999999999999999999999999999999',
      filePath: filename,
      filename,
      targetSubdir: 'polisher',
      expectedBytes: ggufBuf.length,
      sha256: ggufSha,
    });

    let mode = 'recover-on-retry';
    const hostCalls = [];
    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      minFreeHeadroomBytes: 1024,
      transientRetryDelaysMs: [10, 15],
      parallelSegments: 1,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      resolveSpecsFn: (_pid, _tier, slots) => [makeSpec(`retryfb:${slots[0]}`, slots[0])],
      httpsModule: createFakeHttpsModule((reqOpts) => {
        hostCalls.push(reqOpts.hostname);
        if (mode === 'recover-on-retry') {
          if (hostCalls.length === 1) {
            return { statusCode: 502, headers: {}, body: Buffer.from('bad gateway') };
          }
          return {
            statusCode: 200,
            headers: { 'content-length': String(ggufBuf.length), etag: '"r1"' },
            body: ggufBuf,
          };
        }
        if (mode === 'fallback-to-hf') {
          if (reqOpts.hostname === 'hf-mirror.com') {
            return { statusCode: 503, headers: {}, body: Buffer.from('unavailable') };
          }
          return {
            statusCode: 200,
            headers: { 'content-length': String(ggufBuf.length), etag: '"hfok"' },
            body: ggufBuf,
          };
        }
        return { statusCode: 404, headers: {}, body: Buffer.from('not found') };
      }),
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 60; i++) {
        const t = dl.listState({ isLocal: true }).tasks.find((x) => x.id === id);
        if (t && !['queued', 'downloading', 'verifying'].includes(t.status)) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout');
    };

    // Case A: single 502 recovers cleanly on retry on primary hf-mirror
    const [tA] = dl.enqueueCatalogDownloads({ presetId: 'retryfb', tier: 'balanced', slots: ['retry_a.gguf'] });
    const doneA = await waitTask(tA.id);
    assert.equal(doneA.status, 'completed');
    assert.equal(doneA.mirror, 'hf-mirror');
    assert.deepEqual(hostCalls, ['hf-mirror.com', 'hf-mirror.com']);

    // Case B: persistent 503 on hf-mirror falls back to huggingface.co after 3 attempts
    hostCalls.length = 0;
    mode = 'fallback-to-hf';
    const [tB] = dl.enqueueCatalogDownloads({ presetId: 'retryfb', tier: 'balanced', slots: ['retry_b.gguf'] });
    const doneB = await waitTask(tB.id);
    assert.equal(doneB.status, 'completed');
    assert.equal(doneB.mirror, 'huggingface');
    assert.deepEqual(hostCalls, ['hf-mirror.com', 'hf-mirror.com', 'hf-mirror.com', 'huggingface.co']);

    // Case C: 404 fails immediately in 1 request with zero retries/fallback
    hostCalls.length = 0;
    mode = '404';
    const [tC] = dl.enqueueCatalogDownloads({ presetId: 'retryfb', tier: 'balanced', slots: ['retry_c.gguf'] });
    const doneC = await waitTask(tC.id);
    assert.equal(doneC.status, 'failed');
    assert.equal(hostCalls.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('switching a running model download changes host and never sends old partial headers to the new mirror', async t => {
  const tmp = makeTempDir('comfy-switch-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const dir = path.join(tmp, 'models', 'polisher');
  fs.mkdirSync(dir, { recursive: true });
  const payload = makeValidGgufBuffer(3, 4096);
  const split = Math.floor(payload.length / 2);
  const spec = {
    modelKey: 'switch:polisher', presetId: 'switch', slot: 'polisher', tier: 'balanced',
    label: 'switch', repo: 'unsloth/Qwen3.5-2B-GGUF', revision: '9'.repeat(40),
    filePath: 'switch.gguf', filename: 'switch.gguf', targetSubdir: 'polisher',
    expectedBytes: payload.length, sha256: sha256Hex(payload),
  };
  const target = path.join(dir, spec.filename);
  const requests = [];
  const dl = createModelDownloader({
    dataDir: path.join(tmp, 'data'), getComfyDir: () => tmp,
    minFreeHeadroomBytes: 1024, parallelSegments: 1, transientRetryDelaysMs: [],
    statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
    dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    resolveSpecsFn: () => [spec],
    httpsModule: createFakeHttpsModule(opts => {
      requests.push({host: opts.hostname, range: opts.headers.Range, validator: opts.headers['If-Range']});
      if (requests.length === 1) {
        const stream = new Readable({ read() {} });
        stream.push(payload.subarray(0, split));
        return { statusCode: 200, headers: { 'content-length': String(payload.length), etag: '"first"' }, stream };
      }
      return { statusCode: 200, headers: { 'content-length': String(payload.length), etag: '"second"' }, body: payload };
    }),
  });
  const start = mirror => dl.enqueueCatalogDownloads({ presetId: 'switch', tier: 'balanced', slots: ['polisher'], mirror })[0];
  const until = async check => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail('download did not reach expected state');
  };
  const first = start('huggingface');
  try {
    await until(() => fs.statSync(target + '.agentchat.part', { throwIfNoEntry: false })?.size === split);
  } finally {
    dl.cancelDownload(first.id);
  }
  const next = start('hf-mirror');
  assert.notEqual(next.id, first.id);
  await until(() => dl.listState({ isLocal: true }).tasks.some(row => row.id === next.id && row.status === 'completed'));
  assert.deepEqual(requests, [
    { host: 'huggingface.co', range: undefined, validator: undefined },
    { host: 'hf-mirror.com', range: undefined, validator: undefined },
  ]);
  assert.equal(sha256Hex(fs.readFileSync(target)), spec.sha256);
  assert.equal(fs.existsSync(target + '.agentchat.part'), false);
});

test('model-downloader runs 4-segment parallel Range download, resumes partial segments, and verifies exact SHA-256', async () => {
  const tmp = makeTempDir('comfy-seg-parallel-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    const polDir = path.join(comfyDir, 'models', 'polisher');
    fs.mkdirSync(polDir, { recursive: true });

    // Create 1024-byte deterministic GGUF payload (unique byte patterns across all offsets)
    const ggufHead = Buffer.alloc(8);
    ggufHead.write('GGUF', 0, 'ascii');
    ggufHead.writeUInt32LE(3, 4);
    const body = Buffer.alloc(1016);
    for (let i = 0; i < body.length; i += 1) body[i] = (i * 37 + 13) & 0xff;
    const ggufBuf = Buffer.concat([ggufHead, body]);
    const ggufSha = sha256Hex(ggufBuf);

    const makeSpec = (key, filename) => ({
      modelKey: key,
      presetId: 'segpar',
      slot: 'polisher',
      tier: 'balanced',
      label: filename,
      repo: 'unsloth/Qwen3.5-2B-GGUF',
      revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      filePath: filename,
      filename,
      targetSubdir: 'polisher',
      expectedBytes: ggufBuf.length,
      sha256: ggufSha,
    });

    const recordedRanges = [];
    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      minFreeHeadroomBytes: 1024,
      transientRetryDelaysMs: [10, 15],
      parallelSegments: 4,
      minParallelBytes: 256,
      statfsFn: () => ({ bavail: 100000, bsize: 4096 }),
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      resolveSpecsFn: (_pid, _tier, slots) => [makeSpec(`segpar:${slots[0]}`, slots[0])],
      httpsModule: createFakeHttpsModule(async (reqOpts) => {
        if (reqOpts.method === 'HEAD') {
          return {
            statusCode: 200,
            headers: {
              'content-length': String(ggufBuf.length),
              'accept-ranges': 'bytes',
              etag: '"seg4-etag"',
              'content-type': 'application/octet-stream',
            },
            body: Buffer.alloc(0),
          };
        }
        const rangeHdr = String(reqOpts.headers?.Range || '');
        recordedRanges.push(rangeHdr);
        const m = rangeHdr.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m, `Expected byte range header, got: ${rangeHdr}`);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = ggufBuf.subarray(start, end + 1);
        const mid = Math.ceil(slice.length / 2);
        return {
          statusCode: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${ggufBuf.length}`,
            etag: '"seg4-etag"',
          },
          stream: Readable.from([slice.subarray(0, mid), slice.subarray(mid)]),
        };
      }),
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 60; i++) {
        const t = dl.listState({ isLocal: true }).tasks.find((x) => x.id === id);
        if (t && !['queued', 'downloading', 'verifying'].includes(t.status)) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout');
    };

    // Case 1: Fresh 4-segment parallel download
    const [t1] = dl.enqueueCatalogDownloads({ presetId: 'segpar', tier: 'balanced', slots: ['par_fresh.gguf'] });
    const done1 = await waitTask(t1.id);
    assert.equal(done1.status, 'completed');
    assert.equal(done1.segments, 4);
    assert.deepEqual(recordedRanges.slice().sort(), [
      'bytes=0-255',
      'bytes=256-511',
      'bytes=512-767',
      'bytes=768-1023',
    ]);
    const written1 = fs.readFileSync(path.join(polDir, 'par_fresh.gguf'));
    assert.equal(sha256Hex(written1), ggufSha);

    // Case 2: Segmented resume (seg 0 complete, seg 1 half-done, seg 2-3 partial)
    recordedRanges.length = 0;
    const resTarget = path.join(polDir, 'par_resume.gguf');
    const preBuf = Buffer.alloc(1024);
    ggufBuf.copy(preBuf, 0, 0, 384); // covers seg 0 [0..255] + first half of seg 1 [256..383]
    fs.writeFileSync(`${resTarget}.agentchat.part`, preBuf);
    fs.writeFileSync(`${resTarget}.agentchat.part.meta.json`, JSON.stringify({
      mode: 'segmented',
      modelKey: 'segpar:par_resume.gguf',
      repo: 'unsloth/Qwen3.5-2B-GGUF',
      revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      filePath: 'par_resume.gguf',
      mirror: 'hf-mirror',
      etag: '"seg4-etag"',
      totalBytes: 1024,
      sha256: ggufSha,
      segments: [
        { index: 0, start: 0, end: 255, written: 256 },
        { index: 1, start: 256, end: 511, written: 128 },
        { index: 2, start: 512, end: 767, written: 0 },
        { index: 3, start: 768, end: 1023, written: 0 },
      ],
    }));

    const [t2] = dl.enqueueCatalogDownloads({ presetId: 'segpar', tier: 'balanced', slots: ['par_resume.gguf'] });
    const done2 = await waitTask(t2.id);
    assert.equal(done2.status, 'completed');
    assert.equal(done2.segments, 4);
    assert.equal(done2.resumed, true);
    assert.deepEqual(recordedRanges.slice().sort(), [
      'bytes=384-511',
      'bytes=512-767',
      'bytes=768-1023',
    ]);
    assert.equal(sha256Hex(fs.readFileSync(resTarget)), ggufSha);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-downloader runs up to 3 file downloads concurrently and pausing one does not block others', async () => {
  const tmp = makeTempDir('comfy-concurrent-');
  try {
    const dataDir = path.join(tmp, 'data');
    const comfyDir = path.join(tmp, 'comfy');
    const polDir = path.join(comfyDir, 'models', 'polisher');
    fs.mkdirSync(polDir, { recursive: true });

    const mkBuf = (seedByte, len = 1024) => {
      const b = makeValidGgufBuffer(3, len - 8);
      b.fill(seedByte, 16);
      return b;
    };
    const fileMap = new Map([
      ['c1.gguf', mkBuf(0x11)],
      ['c2.gguf', mkBuf(0x22)],
      ['c3.gguf', mkBuf(0x33)],
    ]);

    let activeGetCount = 0;
    let peakGetCount = 0;
    const activeByFile = new Map();
    let peakConcurrentFiles = 0;
    let c1Release = null;
    const c1PausedGate = new Promise((resolve) => { c1Release = resolve; });
    const mockSpecs = {
      'con:f1': [{
        modelKey: 'con:f1', presetId: 'con', slot: 'f1', label: 'C1',
        repo: 'unsloth/Qwen3.5-2B-GGUF', revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        filePath: 'c1.gguf', filename: 'c1.gguf', targetSubdir: 'polisher',
        expectedBytes: 1024, sha256: sha256Hex(fileMap.get('c1.gguf')),
      }],
      'con:f2': [{
        modelKey: 'con:f2', presetId: 'con', slot: 'f2', label: 'C2',
        repo: 'unsloth/Qwen3.5-2B-GGUF', revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        filePath: 'c2.gguf', filename: 'c2.gguf', targetSubdir: 'polisher',
        expectedBytes: 1024, sha256: sha256Hex(fileMap.get('c2.gguf')),
      }],
      'con:f3': [{
        modelKey: 'con:f3', presetId: 'con', slot: 'f3', label: 'C3',
        repo: 'unsloth/Qwen3.5-2B-GGUF', revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        filePath: 'c3.gguf', filename: 'c3.gguf', targetSubdir: 'polisher',
        expectedBytes: 1024, sha256: sha256Hex(fileMap.get('c3.gguf')),
      }],
    };

    const mockHttps = {
      request(opts, cb) {
        const uPath = opts.path || '/';
        const fname = path.basename(uPath);
        const fullBuf = fileMap.get(fname) || fileMap.get('c1.gguf');
        const req = new EventEmitter();
        req.setTimeout = () => req;
        let currentRes = null;
        req.end = () => {
          queueMicrotask(() => {
            const res = new Readable({ read() {} });
            currentRes = res;
            if (opts.method === 'HEAD') {
              res.statusCode = 200;
              res.headers = { 'content-length': String(fullBuf.length), 'accept-ranges': 'bytes', etag: `"etag-${fname}"` };
              cb(res);
              res.push(null);
              return;
            }
            activeGetCount += 1;
            if (activeGetCount > peakGetCount) peakGetCount = activeGetCount;
            activeByFile.set(fname, (activeByFile.get(fname) || 0) + 1);
            if (activeByFile.size > peakConcurrentFiles) peakConcurrentFiles = activeByFile.size;
            const rangeHeader = String(opts.headers?.Range || '');
            const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
            const start = m ? Number(m[1]) : 0;
            const end = m ? Number(m[2]) : (fullBuf.length - 1);
            res.statusCode = m ? 206 : 200;
            res.headers = {
              'content-length': String(end - start + 1),
              'content-range': `bytes ${start}-${end}/${fullBuf.length}`,
              etag: `"etag-${fname}"`,
            };
            cb(res);
            setTimeout(async () => {
              if (fname === 'c1.gguf') await c1PausedGate;
              if (!res.destroyed) {
                res.push(fullBuf.subarray(start, end + 1));
                res.push(null);
              }
              activeGetCount = Math.max(0, activeGetCount - 1);
              const left = (activeByFile.get(fname) || 1) - 1;
              if (left <= 0) activeByFile.delete(fname);
              else activeByFile.set(fname, left);
            }, 35);
          });
        };
        req.destroy = () => {
          try { currentRes?.destroy(); } catch {}
          activeGetCount = Math.max(0, activeGetCount - 1);
          const left = (activeByFile.get(fname) || 1) - 1;
          if (left <= 0) activeByFile.delete(fname);
          else activeByFile.set(fname, left);
        };
        return req;
      },
    };

    const dl = createModelDownloader({
      dataDir,
      getComfyDir: () => comfyDir,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      httpsModule: mockHttps,
      resolveSpecsFn: (_id, _tier, slots) => mockSpecs[`con:${slots[0]}`] || [],
      parallelSegments: 2,
      minParallelBytes: 256,
      maxConcurrentDownloads: 3,
      transientRetryDelaysMs: [10],
    });

    const waitTask = async (id) => {
      for (let i = 0; i < 120; i += 1) {
        const cur = dl.listState().tasks.find((t) => t.id === id);
        if (cur && !['queued', 'downloading', 'verifying'].includes(cur.status)) return cur;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timeout waiting ${id}`);
    };

    const [t1] = dl.enqueueCatalogDownloads({ presetId: 'con', slots: ['f1'] });
    const [t2] = dl.enqueueCatalogDownloads({ presetId: 'con', slots: ['f2'] });
    const [t3] = dl.enqueueCatalogDownloads({ presetId: 'con', slots: ['f3'] });

    // Wait while c1 is intentionally stalled: c2 & c3 must BOTH finish concurrently!
    const [done2, done3] = await Promise.all([waitTask(t2.id), waitTask(t3.id)]);
    assert.equal(done2.status, 'completed', done2.error || '');
    assert.equal(done3.status, 'completed', done3.error || '');
    assert.ok(peakConcurrentFiles >= 3, `expected >= 3 concurrent files, got ${peakConcurrentFiles}`);
    assert.ok(peakGetCount >= 3, `expected >= 3 concurrent HTTP streams across files, got ${peakGetCount}`);
    assert.equal(dl.listState().tasks.find((t) => t.id === t1.id)?.status, 'downloading');

    // Now release c1 -> finishes cleanly too
    c1Release();
    const done1 = await waitTask(t1.id);
    assert.equal(done1.status, 'completed', done1.error || '');
    assert.equal(sha256Hex(fs.readFileSync(path.join(polDir, 'c1.gguf'))), sha256Hex(fileMap.get('c1.gguf')));
    assert.equal(sha256Hex(fs.readFileSync(path.join(polDir, 'c2.gguf'))), sha256Hex(fileMap.get('c2.gguf')));
    assert.equal(sha256Hex(fs.readFileSync(path.join(polDir, 'c3.gguf'))), sha256Hex(fileMap.get('c3.gguf')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('comfy-process-manager appends allowlisted GPU acceleration launch flags from config', async () => {
  const tmp = makeTempDir('comfy-pm-gpuflags-');
  try {
    const comfyDir = path.join(tmp, 'comfy');
    const env = createFakeComfyEnvironment(comfyDir, { withPython: true });
    let capturedArgs = null;
    const fakeSpawn = (_cmd, args) => {
      capturedArgs = [...args];
      const child = new EventEmitter();
      child.pid = 77889;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { setTimeout(() => child.emit('exit', 0, null), 10); };
      return child;
    };
    const fakeComfy = makeFakeComfyClient({ initialOnline: false });
    const pm = createComfyProcessManager({
      dataDir: path.join(tmp, 'data'),
      getConfig: () => ({
        comfyUrl: 'http://127.0.0.1:8188',
        comfyDir,
        comfyPythonPath: env.pythonPath,
        comfyLaunchFastFp16: true,
        comfyLaunchSageAttention: true,
        comfyLaunchFastFp8: true,
      }),
      getClient: () => fakeComfy.createClient('http://127.0.0.1:8188'),
      spawnFn: fakeSpawn,
      probeProcessAliveFn: () => true,
      killPidFn: () => {},
      readyPollIntervalMs: 15,
      readyTimeoutMs: 400,
    });
    setTimeout(() => fakeComfy.setOnline(true), 25);
    const res = await pm.ensureStarted();
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(capturedArgs));
    assert.ok(capturedArgs.includes('--use-sage-attention'), 'must include --use-sage-attention');
    const fastIdx = capturedArgs.indexOf('--fast');
    assert.ok(fastIdx >= 0, 'must include --fast');
    assert.ok(capturedArgs.includes('fp16_accumulation'), 'must include fp16_accumulation');
    assert.ok(capturedArgs.includes('fp8_matrix_mult'), 'must include fp8_matrix_mult');
    await pm.stop();
    pm.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

