/**
 * Local AI Compute Hub (`src/comfy-studio/compute-hub.js`).
 *
 * Phase 1:
 * - Aggregates live multi-GPU / CPU / RAM telemetry from `systemMonitor`.
 * - Probes local loopback AI engines (ComfyUI, Ollama, llama-server) with short timeouts and caching.
 * - Computes accurate segmented VRAM breakdown (ComfyUI Torch VRAM, Ollama loaded VRAM, System/Other, Free)
 *   even on Windows WDDM where `nvidia-smi --query-compute-apps` reports `[N/A]`.
 * - Persists Compute Profile (`balanced` | `chat` | `creative` | `standby`) and provides safe
 *   one-click VRAM release across ComfyUI (`/free`) and Ollama (`keep_alive: 0`).
 */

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
const MAX_ACTION_LOGS = 20;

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

export function computeVramBreakdown(gpus = [], { comfyVramMB = 0, ollamaVramMB = 0, llamaVramMB = 0 } = {}) {
  const list = Array.isArray(gpus) ? gpus : [];
  if (!list.length) return [];

  // Attribute engine VRAM to primary GPU (index 0) when single/default GPU is active,
  // capped strictly to each GPU's actual memUsedMB so stacked bars never exceed 100%.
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
  nowFn = () => Date.now(),
} = {}) {
  const configFile = path.join(String(dataDir || '.'), 'comfy-studio', 'compute-hub.json');
  let state = {
    profile: 'balanced',
    profileUpdatedAt: 0,
    ollamaUrl: 'http://127.0.0.1:11434',
    llamaUrl: 'http://127.0.0.1:8080',
  };
  const actionLogs = [];

  let cachedEngines = null;
  let cachedEnginesAt = 0;
  let probeInFlight = null;

  function loadState() {
    try {
      if (!fs.existsSync(configFile)) return;
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (VALID_PROFILE_IDS.has(raw.profile)) state.profile = raw.profile;
        if (Number.isFinite(Number(raw.profileUpdatedAt))) state.profileUpdatedAt = Number(raw.profileUpdatedAt);
        if (raw.ollamaUrl) state.ollamaUrl = validateLoopbackUrl(raw.ollamaUrl, 'http://127.0.0.1:11434');
        if (raw.llamaUrl) state.llamaUrl = validateLoopbackUrl(raw.llamaUrl, 'http://127.0.0.1:8080');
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
      message: String(message || '').slice(0, 200),
    });
    if (actionLogs.length > MAX_ACTION_LOGS) {
      actionLogs.length = MAX_ACTION_LOGS;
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
        return { id: 'ollama', name: 'Ollama', online: false, url, vramMB: 0, loadedModels: [], installedCount: 0 };
      }
      const rawLoaded = Array.isArray(ps?.models) ? ps.models : [];
      const loadedModels = rawLoaded.map((m) => ({
        name: String(m?.name || m?.model || '').slice(0, 96),
        sizeMB: Math.round((Number(m?.size) || 0) / (1024 * 1024)),
        vramMB: Math.round((Number(m?.size_vram) || 0) / (1024 * 1024)),
        expiresAt: String(m?.expires_at || '').slice(0, 40),
      })).filter((m) => m.name);
      const vramMB = loadedModels.reduce((sum, m) => sum + m.vramMB, 0);
      const installedCount = Array.isArray(tags?.models) ? tags.models.length : 0;
      return {
        id: 'ollama',
        name: 'Ollama',
        online: true,
        url,
        vramMB,
        loadedModels,
        installedCount,
      };
    } catch {
      return { id: 'ollama', name: 'Ollama', online: false, url, vramMB: 0, loadedModels: [], installedCount: 0 };
    }
  }

  async function probeLlamaServer() {
    const url = validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
    try {
      const [health, models] = await Promise.all([
        fetchJsonQuick(`${url}/health`).catch(() => null),
        fetchJsonQuick(`${url}/v1/models`).catch(() => null),
      ]);
      if (!health && !models) {
        return { id: 'llama', name: 'llama-server', online: false, url, vramMB: 0, activeModel: '', status: 'offline' };
      }
      const firstModel = Array.isArray(models?.data) && models.data[0]?.id ? String(models.data[0].id).slice(0, 96) : '';
      return {
        id: 'llama',
        name: 'llama-server',
        online: true,
        url,
        vramMB: 0,
        activeModel: firstModel,
        status: String(health?.status || 'ok').slice(0, 32),
      };
    } catch {
      return { id: 'llama', name: 'llama-server', online: false, url, vramMB: 0, activeModel: '', status: 'offline' };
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

  async function releaseVram({ target = 'all', force = false } = {}) {
    const t = ['all', 'comfy', 'ollama'].includes(target) ? target : 'all';
    const engines = await probeEngines({ force: true });
    const result = {
      target: t,
      comfy: { attempted: false, ok: false, skipped: '', message: '' },
      ollama: { attempted: false, unloaded: [], failed: [] },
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

    cachedEngines = null;
    const summaryParts = [];
    if (result.comfy.ok) summaryParts.push('ComfyUI 显存已清');
    else if (result.comfy.skipped) summaryParts.push('ComfyUI 运行中已保护跳过');
    if (result.ollama.unloaded.length) summaryParts.push(`Ollama 已卸载 ${result.ollama.unloaded.length} 个模型`);
    if (!summaryParts.length) summaryParts.push('当前无需释放或引擎未驻留显存');
    pushLog('vram', `显存释放 (${t})：${summaryParts.join('；')}`);
    return result;
  }

  async function setProfile(profileId) {
    const id = String(profileId || '').trim();
    if (!VALID_PROFILE_IDS.has(id)) {
      throw new Error(`未知算力情景模式: ${id}`);
    }
    state.profile = id;
    state.profileUpdatedAt = nowFn();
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
    return {
      sampledAt: nowFn(),
      profile: state.profile,
      profileMeta: COMPUTE_PROFILES[state.profile] || COMPUTE_PROFILES.balanced,
      profiles: Object.values(COMPUTE_PROFILES),
      profileUpdatedAt: state.profileUpdatedAt,
      hardware,
      engines,
      vramBreakdown,
      logs: actionLogs.slice(0, 12),
    };
  }

  return {
    getOverview,
    setProfile,
    releaseVram,
    getState: () => ({ ...state }),
  };
}
