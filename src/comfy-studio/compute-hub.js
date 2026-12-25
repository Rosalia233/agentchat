/**
 * Local AI Compute Hub & VRAM Orchestrator (`src/comfy-studio/compute-hub.js`).
 *
 * Phase 1: Multi-GPU telemetry aggregation, engine-reported VRAM breakdown, Compute Profiles, one-click VRAM release.
 * Phase 2: Full Ollama model control (list/load/unload/benchmark tok/s) & managed `llama-server` GGUF launcher/logs/benchmark.
 * Phase 3: Automatic VRAM Orchestrator (`prepareVramForComfy` & `onComfyIdle`) with conflict protection & restore tracking.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const COMPUTE_PROFILES = Object.freeze({
  balanced: {
    id: 'balanced',
    name: '平衡调度',
    tagline: '聊天与生图按需自动让位显存',
  },
  chat: {
    id: 'chat',
    name: '对话优先',
    tagline: '本机 LLM 常驻显存，ComfyUI 空闲释放',
  },
  creative: {
    id: 'creative',
    name: '创作优先',
    tagline: 'ComfyUI 常驻显存，出图前自动卸载 LLM',
  },
  standby: {
    id: 'standby',
    name: '节能清场',
    tagline: '释放全部本地 AI 显存，显卡回归低温待机',
  },
});

const VALID_PROFILE_IDS = new Set(Object.keys(COMPUTE_PROFILES));
const ENGINE_PROBE_CACHE_MS = 1800;
const ENGINE_PROBE_TIMEOUT_MS = 1200;
const MAX_ACTION_LOGS = 24;
const MAX_LLAMA_LOGS = 80;

function validateLoopbackUrl(raw, fallback) {
  const s = String(raw || fallback || '').trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol)) return fallback;
    const host = String(u.hostname || '').toLowerCase();
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return fallback;
    return u.origin;
  } catch {
    return fallback;
  }
}

function isInsideRoot(rootReal, targetPath) {
  try {
    const targetReal = fs.realpathSync(targetPath);
    const rel = path.relative(rootReal, targetReal);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

export function scanGgufModels(modelsDir = '') {
  const raw = String(modelsDir || '').trim();
  if (!raw || /[\0\r\n]/.test(raw)) return [];
  let rootReal;
  try {
    const resolved = path.resolve(raw);
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return [];
    rootReal = fs.realpathSync(resolved);
  } catch {
    return [];
  }

  const out = [];
  const walk = (dir, baseRel = '', depth = 0) => {
    if (depth > 2 || out.length >= 200) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent || !ent.name || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink() && !isInsideRoot(rootReal, full)) continue;
      const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.gguf')) {
        let sizeMB = 0;
        try {
          sizeMB = Math.round(fs.statSync(full).size / (1024 * 1024));
        } catch {}
        out.push({
          name: ent.name,
          relPath: rel,
          sizeMB,
        });
      }
    }
  };
  walk(rootReal);
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}

export function computeVramBreakdown(gpus = [], { comfyVramMB = 0, ollamaVramMB = 0, llamaVramMB = 0 } = {}) {
  const list = Array.isArray(gpus) ? gpus : [];
  if (!list.length) return [];

  let remComfy = Math.max(0, Math.round(Number(comfyVramMB) || 0));
  let remOllama = Math.max(0, Math.round(Number(ollamaVramMB) || 0));
  let remLlama = Math.max(0, Math.round(Number(llamaVramMB) || 0));

  return list.map((g) => {
    const totalMB = Math.max(0, Number(g.memTotalMB) || 0);
    const usedMB = Math.max(0, Math.min(totalMB || Infinity, Number(g.memUsedMB) || 0));
    const freeMB = Math.max(0, totalMB - usedMB);

    let budget = usedMB;
    const comfy = Math.min(budget, remComfy);
    budget -= comfy;
    remComfy -= comfy;

    const ollama = Math.min(budget, remOllama);
    budget -= ollama;
    remOllama -= ollama;

    const llama = Math.min(budget, remLlama);
    budget -= llama;
    remLlama -= llama;

    const other = Math.max(0, budget);

    return {
      gpuIndex: g.index,
      totalMB,
      usedMB,
      freeMB,
      segments: [
        { key: 'comfy', label: 'ComfyUI', mb: comfy },
        { key: 'ollama', label: 'Ollama', mb: ollama },
        { key: 'llama', label: 'llama-server', mb: llama },
        { key: 'other', label: '系统 / 其他', mb: other },
      ],
    };
  });
}

export function createComputeHub({
  dataDir,
  systemMonitor,
  getComfyUrl = () => 'http://127.0.0.1:8188',
  getComfyClient = () => null,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  nowFn = () => Date.now(),
} = {}) {
  const configFile = path.join(String(dataDir || '.'), 'comfy-studio', 'compute-hub.json');
  let state = {
    profile: 'balanced',
    profileUpdatedAt: 0,
    ollamaUrl: 'http://127.0.0.1:11434',
    llamaUrl: 'http://127.0.0.1:8080',
    llamaConfig: {
      binPath: '',
      modelsDir: '',
      selectedModel: '',
      port: 8080,
      ngl: 99,
      ctxSize: 8192,
      disableThinking: false,
    },
    vramPolicy: {
      autoYieldOnComfyRun: true,
      autoFreeComfyOnIdle: false,
      autoRestoreLlamaAfterComfy: true,
      minFreeVramMB: 3072,
    },
  };

  const actionLogs = [];
  const llamaLogs = [];
  let managedLlamaProc = null;
  let managedLlamaModel = '';
  let managedLlamaStartedAt = 0;

  let yieldedState = {
    ollamaModels: [],
    llamaWasRunning: false,
    yieldedAt: 0,
  };

  let cachedEngines = null;
  let cachedEnginesAt = 0;
  let probeInFlight = null;

  function loadState() {
    try {
      if (!fs.existsSync(configFile)) return;
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (VALID_PROFILE_IDS.has(raw.profile)) state.profile = raw.profile;
      if (Number.isFinite(Number(raw.profileUpdatedAt))) state.profileUpdatedAt = Number(raw.profileUpdatedAt);
      if (raw.ollamaUrl) state.ollamaUrl = validateLoopbackUrl(raw.ollamaUrl, 'http://127.0.0.1:11434');
      if (raw.llamaUrl) state.llamaUrl = validateLoopbackUrl(raw.llamaUrl, 'http://127.0.0.1:8080');
      if (raw.llamaConfig && typeof raw.llamaConfig === 'object') {
        state.llamaConfig = {
          ...state.llamaConfig,
          binPath: String(raw.llamaConfig.binPath || '').trim().slice(0, 320),
          modelsDir: String(raw.llamaConfig.modelsDir || '').trim().slice(0, 320),
          selectedModel: String(raw.llamaConfig.selectedModel || '').trim().slice(0, 200),
          port: Math.max(1024, Math.min(65535, Math.round(Number(raw.llamaConfig.port) || 8080))),
          ngl: Math.max(0, Math.min(999, Math.round(Number(raw.llamaConfig.ngl ?? 99)))),
          ctxSize: Math.max(512, Math.min(262144, Math.round(Number(raw.llamaConfig.ctxSize) || 8192))),
          disableThinking: Boolean(raw.llamaConfig.disableThinking),
        };
      }
      if (raw.vramPolicy && typeof raw.vramPolicy === 'object') {
        state.vramPolicy = {
          ...state.vramPolicy,
          autoYieldOnComfyRun: raw.vramPolicy.autoYieldOnComfyRun !== false,
          autoFreeComfyOnIdle: Boolean(raw.vramPolicy.autoFreeComfyOnIdle),
          autoRestoreLlamaAfterComfy: raw.vramPolicy.autoRestoreLlamaAfterComfy !== false,
          minFreeVramMB: Math.max(512, Math.min(49152, Math.round(Number(raw.vramPolicy.minFreeVramMB) || 3072))),
        };
      }
    } catch { /* ignore corrupted config */ }
  }

  function saveState() {
    try {
      const dir = path.dirname(configFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${configFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, configFile);
    } catch { /* ignore disk error */ }
  }

  function pushLog(type, message) {
    actionLogs.unshift({
      ts: nowFn(),
      type: String(type || 'info'),
      message: String(message || '').slice(0, 220),
    });
    if (actionLogs.length > MAX_ACTION_LOGS) {
      actionLogs.length = MAX_ACTION_LOGS;
    }
  }

  function pushLlamaLog(chunk) {
    const lines = String(chunk || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      llamaLogs.push(`[${new Date(nowFn()).toTimeString().slice(0, 8)}] ${line.slice(0, 240)}`);
    }
    if (llamaLogs.length > MAX_LLAMA_LOGS) {
      llamaLogs.splice(0, llamaLogs.length - MAX_LLAMA_LOGS);
    }
  }

  loadState();

  async function fetchJsonQuick(url, opts = {}) {
    const resp = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs || ENGINE_PROBE_TIMEOUT_MS),
      ...opts,
    });
    if (!resp.ok) return null;
    return resp.json().catch(() => null);
  }

  async function probeComfy() {
    const url = validateLoopbackUrl(getComfyUrl?.(), 'http://127.0.0.1:8188');
    try {
      const [stats, queue] = await Promise.all([
        fetchJsonQuick(`${url}/system_stats`),
        fetchJsonQuick(`${url}/queue`).catch(() => null),
      ]);
      if (!stats || typeof stats !== 'object') {
        return { id: 'comfy', name: 'ComfyUI', online: false, url, vramMB: 0, queueRunning: 0, queuePending: 0, version: '' };
      }
      const devices = Array.isArray(stats.devices) ? stats.devices : [];
      const torchVramBytes = devices.reduce((sum, d) => sum + (Number(d?.torch_vram_total) || 0), 0);
      const vramMB = Math.round(torchVramBytes / (1024 * 1024));
      return {
        id: 'comfy',
        name: 'ComfyUI',
        online: true,
        url,
        vramMB,
        queueRunning: Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0,
        queuePending: Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0,
        version: String(stats?.system?.comfyui_version || '').slice(0, 32),
      };
    } catch {
      return { id: 'comfy', name: 'ComfyUI', online: false, url, vramMB: 0, queueRunning: 0, queuePending: 0, version: '' };
    }
  }

  async function probeOllama() {
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    try {
      const [ps, tags] = await Promise.all([
        fetchJsonQuick(`${url}/api/ps`),
        fetchJsonQuick(`${url}/api/tags`).catch(() => null),
      ]);
      if (!ps && !tags) {
        return { id: 'ollama', name: 'Ollama', online: false, url, vramMB: 0, loadedModels: [], models: [], installedCount: 0 };
      }
      const rawLoaded = Array.isArray(ps?.models) ? ps.models : [];
      const loadedMap = new Map();
      const loadedModels = rawLoaded.map((m) => {
        const name = String(m?.name || m?.model || '').slice(0, 96);
        const item = {
          name,
          sizeMB: Math.round((Number(m?.size) || 0) / (1024 * 1024)),
          vramMB: Math.round((Number(m?.size_vram) || 0) / (1024 * 1024)),
          expiresAt: String(m?.expires_at || '').slice(0, 40),
        };
        if (name) loadedMap.set(name, item);
        return item;
      }).filter((m) => m.name);

      const rawTags = Array.isArray(tags?.models) ? tags.models : [];
      const models = rawTags.map((m) => {
        const name = String(m?.name || m?.model || '').slice(0, 96);
        const loaded = loadedMap.get(name) || null;
        return {
          name,
          sizeMB: Math.round((Number(m?.size) || 0) / (1024 * 1024)),
          parameterSize: String(m?.details?.parameter_size || '').slice(0, 24),
          quantization: String(m?.details?.quantization_level || '').slice(0, 24),
          family: String(m?.details?.family || '').slice(0, 32),
          loaded: Boolean(loaded),
          vramMB: loaded ? loaded.vramMB : 0,
        };
      }).filter((m) => m.name);

      const vramMB = loadedModels.reduce((sum, m) => sum + m.vramMB, 0);
      return {
        id: 'ollama',
        name: 'Ollama',
        online: true,
        url,
        openaiUrl: `${url}/v1`,
        vramMB,
        loadedModels,
        models,
        installedCount: models.length,
      };
    } catch {
      return { id: 'ollama', name: 'Ollama', online: false, url, openaiUrl: `${url}/v1`, vramMB: 0, loadedModels: [], models: [], installedCount: 0 };
    }
  }

  async function probeLlamaServer() {
    const port = state.llamaConfig?.port || 8080;
    const url = validateLoopbackUrl(state.llamaUrl || `http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`);
    const managedRunning = Boolean(managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed);
    try {
      const [health, models] = await Promise.all([
        fetchJsonQuick(`${url}/health`).catch(() => null),
        fetchJsonQuick(`${url}/v1/models`).catch(() => null),
      ]);
      if (!health && !models) {
        return {
          id: 'llama',
          name: 'llama-server',
          online: false,
          url,
          openaiUrl: `${url}/v1`,
          vramMB: 0,
          activeModel: managedRunning ? managedLlamaModel : '',
          status: managedRunning ? 'starting' : 'offline',
          managedRunning,
          startedAt: managedRunning ? managedLlamaStartedAt : 0,
        };
      }
      const firstModel = Array.isArray(models?.data) && models.data[0]?.id ? String(models.data[0].id).slice(0, 96) : managedLlamaModel;
      return {
        id: 'llama',
        name: 'llama-server',
        online: true,
        url,
        openaiUrl: `${url}/v1`,
        vramMB: 0,
        activeModel: firstModel || '',
        status: String(health?.status || 'ok').slice(0, 32),
        managedRunning,
        startedAt: managedRunning ? managedLlamaStartedAt : 0,
      };
    } catch {
      return {
        id: 'llama',
        name: 'llama-server',
        online: false,
        url,
        openaiUrl: `${url}/v1`,
        vramMB: 0,
        activeModel: managedRunning ? managedLlamaModel : '',
        status: managedRunning ? 'starting' : 'offline',
        managedRunning,
        startedAt: managedRunning ? managedLlamaStartedAt : 0,
      };
    }
  }

  async function probeEngines({ force = false } = {}) {
    const now = nowFn();
    if (!force && cachedEngines && (now - cachedEnginesAt) < ENGINE_PROBE_CACHE_MS) {
      return cachedEngines;
    }
    if (probeInFlight) return probeInFlight;
    probeInFlight = (async () => {
      const [comfy, ollama, llama] = await Promise.all([
        probeComfy(),
        probeOllama(),
        probeLlamaServer(),
      ]);
      cachedEngines = { comfy, ollama, llama };
      cachedEnginesAt = nowFn();
      return cachedEngines;
    })();
    try {
      return await probeInFlight;
    } finally {
      probeInFlight = null;
    }
  }

  async function updateConfig(patch = {}) {
    if (patch.ollamaUrl !== undefined) {
      state.ollamaUrl = validateLoopbackUrl(patch.ollamaUrl, state.ollamaUrl);
    }
    if (patch.llamaUrl !== undefined) {
      state.llamaUrl = validateLoopbackUrl(patch.llamaUrl, state.llamaUrl);
    }
    if (patch.llamaConfig && typeof patch.llamaConfig === 'object') {
      const lc = patch.llamaConfig;
      const nextPort = lc.port !== undefined
        ? Math.max(1024, Math.min(65535, Math.round(Number(lc.port) || 8080)))
        : state.llamaConfig.port;
      state.llamaConfig = {
        ...state.llamaConfig,
        ...(lc.binPath !== undefined ? { binPath: String(lc.binPath || '').trim().slice(0, 320) } : {}),
        ...(lc.modelsDir !== undefined ? { modelsDir: String(lc.modelsDir || '').trim().slice(0, 320) } : {}),
        ...(lc.selectedModel !== undefined ? { selectedModel: String(lc.selectedModel || '').trim().slice(0, 200) } : {}),
        port: nextPort,
        ...(lc.ngl !== undefined ? { ngl: Math.max(0, Math.min(999, Math.round(Number(lc.ngl)))) } : {}),
        ...(lc.ctxSize !== undefined ? { ctxSize: Math.max(512, Math.min(262144, Math.round(Number(lc.ctxSize) || 8192))) } : {}),
        ...(lc.disableThinking !== undefined ? { disableThinking: Boolean(lc.disableThinking) } : {}),
      };
      if (lc.port !== undefined && patch.llamaUrl === undefined) {
        state.llamaUrl = `http://127.0.0.1:${nextPort}`;
      }
    }
    if (patch.vramPolicy && typeof patch.vramPolicy === 'object') {
      const vp = patch.vramPolicy;
      state.vramPolicy = {
        ...state.vramPolicy,
        ...(vp.autoYieldOnComfyRun !== undefined ? { autoYieldOnComfyRun: Boolean(vp.autoYieldOnComfyRun) } : {}),
        ...(vp.autoFreeComfyOnIdle !== undefined ? { autoFreeComfyOnIdle: Boolean(vp.autoFreeComfyOnIdle) } : {}),
        ...(vp.autoRestoreLlamaAfterComfy !== undefined ? { autoRestoreLlamaAfterComfy: Boolean(vp.autoRestoreLlamaAfterComfy) } : {}),
        ...(vp.minFreeVramMB !== undefined ? { minFreeVramMB: Math.max(512, Math.min(49152, Math.round(Number(vp.minFreeVramMB) || 3072))) } : {}),
      };
    }
    saveState();
    cachedEngines = null;
    pushLog('config', '已更新算力中枢引擎与显存调度配置');
    return { ...state };
  }

  // ---- Phase 2: Ollama Control ----
  async function loadOllamaModel(modelName, { keepAlive = '15m' } = {}) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const resp = await fetchImpl(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: keepAlive, stream: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`加载 Ollama 模型失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    cachedEngines = null;
    pushLog('ollama', `Ollama 已预热加载模型：${model}`);
    return { ok: true, model };
  }

  async function unloadOllamaModel(modelName) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const resp = await fetchImpl(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: 0, stream: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`卸载 Ollama 模型失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    cachedEngines = null;
    pushLog('ollama', `Ollama 已卸载模型释放显存：${model}`);
    return { ok: true, model };
  }

  async function benchmarkOllamaModel(modelName) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const t0 = nowFn();
    const resp = await fetchImpl(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: 'Write one short sentence about GPU computing.',
        stream: false,
        options: { num_predict: 48, temperature: 0.2 },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Ollama 测速失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    const data = await resp.json();
    const elapsedMs = Math.max(1, nowFn() - t0);
    const evalCount = Number(data?.eval_count) || 0;
    const evalNs = Number(data?.eval_duration) || 0;
    const promptNs = Number(data?.prompt_eval_duration) || 0;
    const tokensPerSec = evalCount > 0 && evalNs > 0
      ? Math.round((evalCount / (evalNs / 1e9)) * 10) / 10
      : Math.round((evalCount / (elapsedMs / 1000)) * 10) / 10;
    const ttftMs = promptNs > 0 ? Math.round(promptNs / 1e6) : elapsedMs;
    cachedEngines = null;
    pushLog('bench', `Ollama 测速 ${model}：${tokensPerSec} tok/s（首字 ${ttftMs}ms）`);
    return { model, tokensPerSec, evalCount, ttftMs, elapsedMs };
  }

  // ---- Phase 2: Managed llama-server Launcher ----
  async function startLlamaServer(override = {}) {
    if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
      throw new Error('托管的 llama-server 已在运行中，请先停止后再重新启动');
    }
    const cfg = { ...state.llamaConfig, ...override };
    const binPath = String(cfg.binPath || '').trim();
    const modelsDir = String(cfg.modelsDir || '').trim();
    const selectedModel = String(cfg.selectedModel || '').trim();
    if (!binPath || !fs.existsSync(binPath) || !fs.statSync(binPath).isFile()) {
      throw new Error('请先配置有效的 llama-server 可执行文件路径');
    }
    if (!modelsDir || !fs.existsSync(modelsDir) || !fs.statSync(modelsDir).isDirectory()) {
      throw new Error('请先配置有效的 GGUF 模型目录');
    }
    if (!selectedModel || !selectedModel.toLowerCase().endsWith('.gguf')) {
      throw new Error('请先选择一个 .gguf 模型文件');
    }
    const rootReal = fs.realpathSync(path.resolve(modelsDir));
    const modelAbs = path.resolve(rootReal, selectedModel);
    if (!fs.existsSync(modelAbs) || !isInsideRoot(rootReal, modelAbs)) {
      throw new Error('所选 GGUF 模型不存在或越出模型目录');
    }

    const port = Math.max(1024, Math.min(65535, Math.round(Number(cfg.port) || 8080)));
    const ngl = Math.max(0, Math.min(999, Math.round(Number(cfg.ngl ?? 99))));
    const ctxSize = Math.max(512, Math.min(262144, Math.round(Number(cfg.ctxSize) || 8192)));

    const args = [
      '-m', modelAbs,
      '--host', '127.0.0.1',
      '--port', String(port),
      '-ngl', String(ngl),
      '-c', String(ctxSize),
    ];
    if (cfg.disableThinking) {
      args.push('--reasoning-budget', '0');
    }

    llamaLogs.length = 0;
    pushLlamaLog(`启动命令: ${path.basename(binPath)} ${args.join(' ')}`);
    const child = spawnImpl(binPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    managedLlamaProc = child;
    managedLlamaModel = path.basename(modelAbs);
    managedLlamaStartedAt = nowFn();
    state.llamaUrl = `http://127.0.0.1:${port}`;
    saveState();

    child.stdout?.on('data', (d) => pushLlamaLog(d.toString('utf8')));
    child.stderr?.on('data', (d) => pushLlamaLog(d.toString('utf8')));
    child.on('exit', (code, signal) => {
      pushLlamaLog(`llama-server 已退出 (code=${code}, signal=${signal || 'none'})`);
      if (managedLlamaProc === child) {
        managedLlamaProc = null;
        managedLlamaModel = '';
        managedLlamaStartedAt = 0;
        cachedEngines = null;
      }
    });
    child.on('error', (err) => {
      pushLlamaLog(`llama-server 进程出错: ${err?.message || err}`);
    });

    cachedEngines = null;
    pushLog('llama', `已启动 llama-server：${managedLlamaModel} (:${port}, ngl=${ngl}, ctx=${ctxSize})`);
    return { ok: true, model: managedLlamaModel, port, url: state.llamaUrl };
  }

  async function stopLlamaServer() {
    const child = managedLlamaProc;
    if (!child || child.exitCode !== null || child.killed) {
      managedLlamaProc = null;
      managedLlamaModel = '';
      managedLlamaStartedAt = 0;
      return { ok: true, wasRunning: false };
    }
    const stoppedModel = managedLlamaModel;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', finish);
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish();
      }, 3000);
      killTimer.unref?.();
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
    managedLlamaProc = null;
    managedLlamaModel = '';
    managedLlamaStartedAt = 0;
    cachedEngines = null;
    pushLog('llama', `已停止托管的 llama-server${stoppedModel ? ` (${stoppedModel})` : ''}`);
    return { ok: true, wasRunning: true, stoppedModel };
  }

  async function benchmarkLlamaServer() {
    const url = validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
    const t0 = nowFn();
    const resp = await fetchImpl(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: managedLlamaModel || 'local',
        messages: [{ role: 'user', content: 'Write one short sentence about GPU acceleration.' }],
        max_tokens: 48,
        temperature: 0.2,
        stream: false,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`llama-server 测速失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    const data = await resp.json();
    const elapsedMs = Math.max(1, nowFn() - t0);
    const nativeTps = Number(data?.timings?.predicted_per_second);
    const evalCount = Number(data?.usage?.completion_tokens || data?.timings?.predicted_n || 0);
    const tokensPerSec = Number.isFinite(nativeTps) && nativeTps > 0
      ? Math.round(nativeTps * 10) / 10
      : Math.round((evalCount / (elapsedMs / 1000)) * 10) / 10;
    const ttftMs = Number.isFinite(Number(data?.timings?.prompt_ms))
      ? Math.round(Number(data.timings.prompt_ms))
      : elapsedMs;
    pushLog('bench', `llama-server 测速：${tokensPerSec} tok/s（首字 ${ttftMs}ms）`);
    return { model: data?.model || managedLlamaModel || 'llama-server', tokensPerSec, evalCount, ttftMs, elapsedMs };
  }

  // ---- Phase 1 + 2: VRAM Release ----
  async function releaseVram({ target = 'all', force = false } = {}) {
    const t = ['all', 'comfy', 'ollama', 'llama'].includes(target) ? target : 'all';
    const engines = await probeEngines({ force: true });
    const result = {
      target: t,
      comfy: { attempted: false, ok: false, skipped: '', message: '' },
      ollama: { attempted: false, unloaded: [], failed: [] },
      llama: { attempted: false, stopped: false },
    };

    if (t === 'all' || t === 'comfy') {
      if (engines.comfy.online) {
        result.comfy.attempted = true;
        if (!force && (engines.comfy.queueRunning > 0 || engines.comfy.queuePending > 0)) {
          result.comfy.skipped = 'queue_active';
          result.comfy.message = `ComfyUI 仍有 ${engines.comfy.queueRunning + engines.comfy.queuePending} 个任务在运行，已跳过以防打断出图`;
        } else {
          try {
            const client = getComfyClient?.();
            if (client && typeof client.freeMemory === 'function') {
              await client.freeMemory({ unloadModels: true, freeMemory: true });
            } else {
              const resp = await fetchImpl(`${engines.comfy.url}/free`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ unload_models: true, free_memory: true }),
                redirect: 'error',
                signal: AbortSignal.timeout(5000),
              });
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            }
            result.comfy.ok = true;
            result.comfy.message = 'ComfyUI 模型与显存缓存已释放';
          } catch (err) {
            result.comfy.message = `ComfyUI 释放失败: ${err?.message || err}`;
          }
        }
      } else {
        result.comfy.message = 'ComfyUI 当前未运行';
      }
    }

    if (t === 'all' || t === 'ollama') {
      if (engines.ollama.online && engines.ollama.loadedModels.length > 0) {
        result.ollama.attempted = true;
        for (const m of engines.ollama.loadedModels) {
          try {
            const resp = await fetchImpl(`${engines.ollama.url}/api/generate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: m.name, prompt: '', keep_alive: 0, stream: false }),
              redirect: 'error',
              signal: AbortSignal.timeout(8000),
            });
            if (resp.ok) result.ollama.unloaded.push(m.name);
            else result.ollama.failed.push(m.name);
          } catch {
            result.ollama.failed.push(m.name);
          }
        }
      }
    }

    if (t === 'all' || t === 'llama') {
      if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
        result.llama.attempted = true;
        const stopRes = await stopLlamaServer();
        result.llama.stopped = Boolean(stopRes.wasRunning);
      }
    }

    cachedEngines = null;
    const summaryParts = [];
    if (result.comfy.ok) summaryParts.push('ComfyUI 显存已清');
    else if (result.comfy.skipped) summaryParts.push('ComfyUI 运行中已保护跳过');
    if (result.ollama.unloaded.length) summaryParts.push(`Ollama 已卸载 ${result.ollama.unloaded.length} 个模型`);
    if (result.llama.stopped) summaryParts.push('托管 llama-server 已停止');
    if (!summaryParts.length) summaryParts.push('当前无需释放或引擎未驻留显存');
    pushLog('vram', `显存释放 (${t})：${summaryParts.join('；')}`);
    return result;
  }

  // ---- Phase 3: Automatic VRAM Orchestrator ----
  async function prepareVramForComfy({ requiredFreeMB = null } = {}) {
    if (!state.vramPolicy.autoYieldOnComfyRun || state.profile === 'chat') {
      return { yielded: false, reason: state.profile === 'chat' ? 'chat_priority' : 'policy_disabled' };
    }
    const thresholdMB = Math.max(512, Number(requiredFreeMB) || state.vramPolicy.minFreeVramMB || 3072);
    const [hw, engines] = await Promise.all([
      systemMonitor.getSnapshot({ force: true }),
      probeEngines({ force: true }),
    ]);
    const primaryGpu = Array.isArray(hw?.gpus) && hw.gpus[0] ? hw.gpus[0] : null;
    const freeMB = primaryGpu && primaryGpu.memTotalMB !== null && primaryGpu.memUsedMB !== null
      ? Math.max(0, primaryGpu.memTotalMB - primaryGpu.memUsedMB)
      : Infinity;

    const shouldYield = state.profile === 'creative' || freeMB < thresholdMB;
    if (!shouldYield) {
      return { yielded: false, reason: 'enough_vram', freeMB };
    }

    const unloadedOllama = [];
    if (engines.ollama.online && engines.ollama.loadedModels.length > 0) {
      for (const m of engines.ollama.loadedModels) {
        try {
          await unloadOllamaModel(m.name);
          unloadedOllama.push(m.name);
        } catch {}
      }
    }

    let stoppedLlama = false;
    if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
      const stopRes = await stopLlamaServer();
      stoppedLlama = Boolean(stopRes.wasRunning);
    }

    if (unloadedOllama.length || stoppedLlama) {
      yieldedState = {
        ollamaModels: unloadedOllama,
        llamaWasRunning: stoppedLlama,
        yieldedAt: nowFn(),
      };
      const parts = [];
      if (unloadedOllama.length) parts.push(`卸载 Ollama (${unloadedOllama.join(', ')})`);
      if (stoppedLlama) parts.push('挂起托管 llama-server');
      pushLog('orchestrator', `⚡ 出图前自动显存让位：${parts.join(' + ')}`);
      return { yielded: true, unloadedOllama, stoppedLlama, freeMB };
    }
    return { yielded: false, reason: 'nothing_to_yield', freeMB };
  }

  async function onComfyIdle() {
    const engines = await probeEngines({ force: true });
    if (engines.comfy.online && (engines.comfy.queueRunning > 0 || engines.comfy.queuePending > 0)) {
      return { acted: false, reason: 'queue_still_active' };
    }

    let freedComfy = false;
    if ((state.profile === 'chat' || state.vramPolicy.autoFreeComfyOnIdle) && engines.comfy.online && engines.comfy.vramMB > 128) {
      const res = await releaseVram({ target: 'comfy', force: false });
      freedComfy = Boolean(res.comfy.ok);
    }

    let restoredLlama = false;
    if (yieldedState.llamaWasRunning && state.vramPolicy.autoRestoreLlamaAfterComfy && state.profile !== 'standby') {
      try {
        await startLlamaServer();
        restoredLlama = true;
        pushLog('orchestrator', '⚡ 出图结束，已自动拉起此前让位的 llama-server');
      } catch (err) {
        pushLog('orchestrator', `自动恢复 llama-server 失败：${err?.message || err}`);
      }
    }
    yieldedState = { ollamaModels: [], llamaWasRunning: false, yieldedAt: 0 };
    return { acted: freedComfy || restoredLlama, freedComfy, restoredLlama };
  }

  async function setProfile(profileId) {
    const id = String(profileId || '').trim();
    if (!VALID_PROFILE_IDS.has(id)) {
      throw new Error(`未知算力情景模式: ${id}`);
    }
    state.profile = id;
    state.profileUpdatedAt = nowFn();
    if (id === 'chat') {
      state.vramPolicy.autoFreeComfyOnIdle = true;
    } else if (id === 'creative') {
      state.vramPolicy.autoYieldOnComfyRun = true;
      state.vramPolicy.autoFreeComfyOnIdle = false;
    }
    saveState();
    pushLog('profile', `切换情景模式 → ${COMPUTE_PROFILES[id].name}`);

    let releaseResult = null;
    if (id === 'standby') {
      releaseResult = await releaseVram({ target: 'all', force: false });
    }
    return {
      profile: state.profile,
      profileMeta: COMPUTE_PROFILES[id],
      profileUpdatedAt: state.profileUpdatedAt,
      releaseResult,
    };
  }

  async function getOverview({ force = false } = {}) {
    const [hardware, engines] = await Promise.all([
      systemMonitor.getSnapshot({ force }),
      probeEngines({ force }),
    ]);
    const vramBreakdown = computeVramBreakdown(hardware?.gpus || [], {
      comfyVramMB: engines.comfy.vramMB,
      ollamaVramMB: engines.ollama.vramMB,
      llamaVramMB: engines.llama.vramMB,
    });
    const ggufModels = scanGgufModels(state.llamaConfig.modelsDir);
    return {
      sampledAt: nowFn(),
      profile: state.profile,
      profileMeta: COMPUTE_PROFILES[state.profile] || COMPUTE_PROFILES.balanced,
      profiles: Object.values(COMPUTE_PROFILES),
      profileUpdatedAt: state.profileUpdatedAt,
      hardware,
      engines,
      vramBreakdown,
      llamaConfig: { ...state.llamaConfig },
      ggufModels,
      llamaLogs: llamaLogs.slice(-25),
      vramPolicy: { ...state.vramPolicy },
      orchestrator: { ...yieldedState },
      logs: actionLogs.slice(0, 14),
    };
  }

  return {
    getOverview,
    setProfile,
    updateConfig,
    releaseVram,
    loadOllamaModel,
    unloadOllamaModel,
    benchmarkOllamaModel,
    startLlamaServer,
    stopLlamaServer,
    benchmarkLlamaServer,
    prepareVramForComfy,
    onComfyIdle,
    getState: () => ({ ...state }),
  };
}
