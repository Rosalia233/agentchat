/**
 * ComfyUI Loopback HTTP/WebSocket Client & Local Asset Scanner (`src/comfy-studio/comfy-client.js`).
 *
 * Security & isolation guarantees:
 * - Strictly enforces loopback ComfyUI URLs (`127.0.0.1`, `localhost`, `[::1]`) with `redirect: 'error'`.
 * - Read-only disk scanning rejects symlink escapes outside `comfyDir`.
 * - Queue-aware `/free` guard avoids disrupting other running ComfyUI jobs.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8188';
const MODEL_SUBDIRS = [
  ['checkpoints', 'checkpoints'],
  ['diffusion_models', 'diffusionModels'],
  ['unet', 'unets'],
  ['clip', 'clips'],
  ['text_encoders', 'textEncoders'],
  ['vae', 'vaes'],
  ['loras', 'loras'],
  ['controlnet', 'controlnets'],
  ['upscale_models', 'upscalers'],
];
const MODEL_EXTENSIONS = new Set(['.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.gguf', '.sft', '.onnx']);

/**
 * Validate and normalize a ComfyUI endpoint URL. Only loopback HTTP/HTTPS is permitted.
 */
export function validateComfyUrl(rawUrl = DEFAULT_BASE_URL) {
  const input = String(rawUrl || DEFAULT_BASE_URL).trim();
  if (!input) throw new Error('ComfyUI 地址不能为空');
  let u;
  try {
    u = new URL(input);
  } catch {
    throw new Error('ComfyUI 地址格式无效');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('ComfyUI 地址只支持 http 或 https 协议');
  }
  if (u.username || u.password) {
    throw new Error('ComfyUI 地址不允许包含用户名或密码');
  }
  const host = String(u.hostname || '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error('安全限制：ComfyUI 服务地址仅允许连接本机回环地址（127.0.0.1 / localhost）');
  }
  return u.origin;
}

/**
 * Auto-detect a likely local ComfyUI installation folder without mutating disk.
 */
export function detectDefaultComfyDir(extraCandidates = []) {
  const home = os.homedir();
  const candidates = [
    ...extraCandidates,
    process.env.COMFYUI_DIR || '',
    'D:\\deepseek\\comfyui',
    'D:\\ComfyUI',
    'C:\\ComfyUI',
    path.join(home, 'ComfyUI'),
    path.join(home, 'Documents', 'ComfyUI'),
  ].filter(Boolean);

  for (const cand of candidates) {
    try {
      const resolved = path.resolve(String(cand).trim());
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue;
      if (fs.existsSync(path.join(resolved, 'models')) && (fs.existsSync(path.join(resolved, 'main.py')) || fs.existsSync(path.join(resolved, 'server.py')))) {
        return resolved;
      }
    } catch { /* ignore inaccessible candidate */ }
  }
  return '';
}

function isInsideDir(rootReal, targetPath) {
  try {
    const targetReal = fs.realpathSync(targetPath);
    const rel = path.relative(rootReal, targetReal);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function walkModelFiles(dirPath, rootReal, baseRel = '', depth = 0, out = []) {
  if (depth > 4 || out.length >= 2000) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent || !ent.name || ent.name.startsWith('.')) continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isSymbolicLink() && !isInsideDir(rootReal, full)) continue;
    const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
    let isDir = ent.isDirectory();
    let isFile = ent.isFile();
    if (ent.isSymbolicLink()) {
      try {
        const st = fs.statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) {
      walkModelFiles(full, rootReal, rel, depth + 1, out);
    } else if (isFile) {
      if (/^put_.*_here$/i.test(ent.name) || /^put_/.test(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!MODEL_EXTENSIONS.has(ext)) continue;
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(full).size;
      } catch { /* ignore */ }
      out.push({
        name: rel,
        basename: ent.name,
        ext,
        sizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(1)),
      });
    }
  }
  return out;
}

/**
 * Read-only scan of local ComfyUI models/ and custom_nodes/.
 */
export function isPathWithinRoot(canonicalRoot, canonicalTarget, { allowEqual = false } = {}) {
  const r = String(canonicalRoot || '').trim();
  const t = String(canonicalTarget || '').trim();
  if (!r || !t) return false;
  const nr = process.platform === 'win32' ? path.resolve(r).toLowerCase() : path.resolve(r);
  const nt = process.platform === 'win32' ? path.resolve(t).toLowerCase() : path.resolve(t);
  if (nr === nt) return Boolean(allowEqual);
  const rel = path.relative(nr, nt);
  if (!rel) return Boolean(allowEqual);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasControlChars(s) {
  return /[\0\r\n]/.test(String(s || ''));
}

function hasKnownModelSubdir(dirPath) {
  return MODEL_SUBDIRS.some(([dirName]) => {
    try {
      return fs.existsSync(path.join(dirPath, dirName));
    } catch {
      return false;
    }
  });
}

function resolveModelsRoot(rawDir, { isExplicitModelsDir = false } = {}) {
  const raw = String(rawDir || '').trim();
  if (!raw || hasControlChars(raw)) return null;
  try {
    const resolved = path.resolve(raw);
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const real = fs.realpathSync(resolved);
    if (isExplicitModelsDir) {
      // Explicit comfyModelsDir contract: treat as models root directly unless it has NO model subdirs
      // of its own AND has a direct `models/` subdirectory (legacy ComfyUI-Shared parent folder).
      if (hasKnownModelSubdir(real)) {
        return { rootReal: real, modelsDir: real, isModelsRoot: true };
      }
      const subModels = path.join(real, 'models');
      try {
        const subLst = fs.lstatSync(subModels);
        if (!subLst.isSymbolicLink() && subLst.isDirectory() && isPathWithinRoot(real, fs.realpathSync(subModels))) {
          return { rootReal: real, modelsDir: fs.realpathSync(subModels), isModelsRoot: false };
        }
      } catch {}
      return { rootReal: real, modelsDir: real, isModelsRoot: true };
    }
    const subModels = path.join(real, 'models');
    try {
      const subLst = fs.lstatSync(subModels);
      if (!subLst.isSymbolicLink() && subLst.isDirectory()) {
        const subReal = fs.realpathSync(subModels);
        if (isPathWithinRoot(real, subReal)) {
          return { rootReal: real, modelsDir: subReal, isModelsRoot: false };
        }
      }
    } catch {}
    if (path.basename(real).toLowerCase() === 'models' || hasKnownModelSubdir(real)) {
      return { rootReal: real, modelsDir: real, isModelsRoot: true };
    }
    return { rootReal: real, modelsDir: '', isModelsRoot: false };
  } catch {
    return null;
  }
}

export function resolvePrimaryModelsRoot({ comfyDir = '', comfyModelsDir = '' } = {}) {
  const rawExtra = String(comfyModelsDir || '').trim();
  if (rawExtra) {
    if (hasControlChars(rawExtra)) {
      return { ok: false, modelsDir: '', baseRoot: '', source: 'comfyModelsDir', isModelsRoot: true, error: '独立模型目录路径包含非法控制字符' };
    }
    const resolved = resolveModelsRoot(rawExtra, { isExplicitModelsDir: true });
    if (!resolved || !resolved.modelsDir) {
      return { ok: false, modelsDir: '', baseRoot: '', source: 'comfyModelsDir', isModelsRoot: true, error: `独立模型目录无效、不存在或为符号链接：${rawExtra}` };
    }
    return { ok: true, modelsDir: resolved.modelsDir, baseRoot: resolved.rootReal, source: 'comfyModelsDir', isModelsRoot: true, error: '' };
  }
  const rawComfy = String(comfyDir || '').trim();
  if (!rawComfy) {
    return { ok: false, modelsDir: '', baseRoot: '', source: 'comfyDir', isModelsRoot: false, error: '尚未配置 ComfyUI 安装目录或独立模型目录' };
  }
  if (hasControlChars(rawComfy)) {
    return { ok: false, modelsDir: '', baseRoot: '', source: 'comfyDir', isModelsRoot: false, error: 'ComfyUI 目录路径包含非法控制字符' };
  }
  const resolved = resolveModelsRoot(rawComfy, { isExplicitModelsDir: false });
  if (!resolved) {
    return { ok: false, modelsDir: '', baseRoot: '', source: 'comfyDir', isModelsRoot: false, error: `ComfyUI 目录无效、不存在或为符号链接：${rawComfy}` };
  }
  const modelsDir = resolved.modelsDir || path.join(resolved.rootReal, 'models');
  return { ok: true, modelsDir, baseRoot: resolved.rootReal, source: 'comfyDir', isModelsRoot: resolved.isModelsRoot, error: '' };
}

const MODEL_SEARCH_ROOTS_CACHE = new Map();
const MODEL_SEARCH_ROOTS_TTL_MS = 3000;
const MAX_MODEL_SEARCH_ROOTS_CACHE = 32;

export function resolveModelSearchRoots({ comfyDir = '', comfyModelsDir = '' } = {}) {
  const rawComfy = String(comfyDir || '').trim();
  const rawExtra = String(comfyModelsDir || '').trim();
  const cacheKey = `${rawComfy}||${rawExtra}`;
  const now = Date.now();
  const cached = MODEL_SEARCH_ROOTS_CACHE.get(cacheKey);
  if (cached && (now - cached.at) < MODEL_SEARCH_ROOTS_TTL_MS) {
    let yamlMtime = 0;
    if (cached.yamlPath) {
      try { yamlMtime = fs.statSync(cached.yamlPath).mtimeMs || 0; } catch { yamlMtime = 0; }
    }
    if (yamlMtime === cached.yamlMtime) {
      return cached.roots.slice();
    }
  }

  const out = [];
  const seen = new Set();
  const add = (pair, source) => {
    if (!pair || !pair.modelsDir) return;
    const key = process.platform === 'win32' ? path.resolve(pair.modelsDir).toLowerCase() : path.resolve(pair.modelsDir);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ rootReal: pair.rootReal, modelsDir: pair.modelsDir, source });
  };
  const extra = resolveModelsRoot(rawExtra, { isExplicitModelsDir: true });
  const primary = resolveModelsRoot(rawComfy, { isExplicitModelsDir: false });
  // Deterministic priority: explicit comfyModelsDir first, then comfyDir/models, then extra_model_paths.yaml
  add(extra, 'comfyModelsDir');
  add(primary, 'comfyDir');
  let yamlPath = '';
  let yamlMtime = 0;
  if (primary?.rootReal) {
    yamlPath = path.join(primary.rootReal, 'extra_model_paths.yaml');
    try { yamlMtime = fs.statSync(yamlPath).mtimeMs || 0; } catch { yamlMtime = 0; }
    for (const baseDir of readExtraModelPathsBaseDirs(primary.rootReal)) {
      add(resolveModelsRoot(baseDir, { isExplicitModelsDir: true }), 'extra_yaml');
    }
  }
  const canCache = out.length > 0 && (!rawExtra || Boolean(extra)) && (!rawComfy || Boolean(primary));
  if (canCache) {
    if (MODEL_SEARCH_ROOTS_CACHE.size >= MAX_MODEL_SEARCH_ROOTS_CACHE) {
      const oldest = MODEL_SEARCH_ROOTS_CACHE.keys().next().value;
      if (oldest !== undefined) MODEL_SEARCH_ROOTS_CACHE.delete(oldest);
    }
    MODEL_SEARCH_ROOTS_CACHE.set(cacheKey, {
      at: now,
      yamlPath,
      yamlMtime,
      roots: out.slice(),
    });
  }
  return out;
}

export function readExtraModelPathsBaseDirs(comfyRootReal) {
  if (!comfyRootReal) return [];
  const yamlPath = path.join(comfyRootReal, 'extra_model_paths.yaml');
  if (!fs.existsSync(yamlPath)) return [];
  try {
    const text = fs.readFileSync(yamlPath, 'utf8');
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*base_path\s*:\s*['"]?([^#'"\r\n]+?)['"]?\s*(?:#.*)?$/i);
      if (!m) continue;
      const p = m[1].trim();
      if (p) out.push(path.isAbsolute(p) ? p : path.resolve(comfyRootReal, p));
    }
    return out;
  } catch {
    return [];
  }
}

export function scanLocalComfyDir(comfyDir = '', { extraModelsDir = '' } = {}) {
  const raw = String(comfyDir || '').trim();
  const extraRaw = String(extraModelsDir || '').trim();
  const empty = {
    exists: false,
    comfyDir: '',
    checkpoints: [],
    diffusionModels: [],
    unets: [],
    clips: [],
    textEncoders: [],
    vaes: [],
    loras: [],
    controlnets: [],
    upscalers: [],
    customNodes: [],
    fileDetails: {},
  };
  if (!raw && !extraRaw) return empty;
  const primary = resolveModelsRoot(raw, { isExplicitModelsDir: false });
  const extra = resolveModelsRoot(extraRaw, { isExplicitModelsDir: true });
  if (!primary && !extra) return empty;

  const rootReal = primary?.rootReal || extra?.rootReal || '';
  const out = { ...empty, exists: true, comfyDir: rootReal, fileDetails: {} };

  const candidateRoots = resolveModelSearchRoots({ comfyDir: raw, comfyModelsDir: extraRaw });

  for (const [dirName, key] of MODEL_SUBDIRS) {
    const merged = [];
    const seen = new Set();
    for (const pair of candidateRoots) {
      const sub = path.join(pair.modelsDir, dirName);
      if (!fs.existsSync(sub) || !isInsideDir(pair.rootReal, sub)) continue;
      const files = walkModelFiles(sub, pair.rootReal, '', 0, []);
      for (const f of files) {
        const nk = f.name.toLowerCase();
        if (seen.has(nk)) continue;
        seen.add(nk);
        merged.push(f);
        out.fileDetails[`${key}:${f.name}`] = f;
      }
    }
    merged.sort((a, b) => a.name.localeCompare(b.name));
    out[key] = merged.map((f) => f.name);
  }

  const customDir = path.join(rootReal, 'custom_nodes');
  if (fs.existsSync(customDir) && isInsideDir(rootReal, customDir)) {
    try {
      const entries = fs.readdirSync(customDir, { withFileTypes: true });
      out.customNodes = entries
        .filter((e) => e && e.name && !e.name.startsWith('.') && e.name !== '__pycache__' && (e.isDirectory() || e.isSymbolicLink()))
        .filter((e) => !e.isSymbolicLink() || isInsideDir(rootReal, path.join(customDir, e.name)))
        .map((e) => e.name)
        .sort();
    } catch { /* ignore */ }
  }
  return out;
}

function normalizeModelPath(v) {
  return String(v || '').replace(/\\/g, '/').trim();
}

function mergeUniqueNames(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const norm = normalizeModelPath(raw);
      if (!norm) continue;
      const key = norm.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

function extractComboList(objectInfo, nodeClass, inputName) {
  const spec = objectInfo?.[nodeClass]?.input?.required?.[inputName]
    || objectInfo?.[nodeClass]?.input?.optional?.[inputName];
  if (!Array.isArray(spec)) return [];
  if (Array.isArray(spec[0])) return spec[0].map((x) => String(x || '')).filter(Boolean);
  if (spec[0] === 'COMBO' && Array.isArray(spec[1]?.options)) {
    return spec[1].options.map((x) => String(x || '')).filter(Boolean);
  }
  return [];
}

/**
 * Merge live `/object_info` enums and local disk scan into a unified environment inventory.
 */
export function buildInventory({ comfyDir = '', objectInfo = null, diskScan = null } = {}) {
  const disk = diskScan || (comfyDir ? scanLocalComfyDir(comfyDir) : scanLocalComfyDir(''));
  const obj = objectInfo && typeof objectInfo === 'object' ? objectInfo : null;

  const checkpoints = mergeUniqueNames(
    extractComboList(obj, 'CheckpointLoaderSimple', 'ckpt_name'),
    extractComboList(obj, 'CheckpointLoader', 'ckpt_name'),
    disk.checkpoints,
  );
  const diffusionModels = mergeUniqueNames(
    extractComboList(obj, 'UNETLoader', 'unet_name'),
    disk.diffusionModels,
  );
  const unets = mergeUniqueNames(
    extractComboList(obj, 'UnetLoaderGGUF', 'unet_name'),
    extractComboList(obj, 'UNETLoaderGGUF', 'unet_name'),
    disk.unets,
  );
  const clips = mergeUniqueNames(
    extractComboList(obj, 'CLIPLoader', 'clip_name'),
    extractComboList(obj, 'CLIPLoaderGGUF', 'clip_name'),
    extractComboList(obj, 'DualCLIPLoader', 'clip_name1'),
    extractComboList(obj, 'DualCLIPLoader', 'clip_name2'),
    ...['DualCLIPLoaderGGUF', 'TripleCLIPLoader', 'TripleCLIPLoaderGGUF'].flatMap(cls =>
      ['clip_name1','clip_name2','clip_name3'].map(key => extractComboList(obj, cls, key))),
    disk.clips,
    disk.textEncoders,
  );
  const vaes = mergeUniqueNames(
    extractComboList(obj, 'VAELoader', 'vae_name'),
    disk.vaes,
  );
  const loras = mergeUniqueNames(
    extractComboList(obj, 'LoraLoaderModelOnly', 'lora_name'),
    extractComboList(obj, 'LoraLoader', 'lora_name'),
    disk.loras,
  );
  const controlnets = mergeUniqueNames(
    extractComboList(obj, 'ControlNetLoader', 'control_net_name'),
    extractComboList(obj, 'DiffControlNetLoader', 'control_net_name'),
    disk.controlnets,
  );
  const upscalers = mergeUniqueNames(
    extractComboList(obj, 'UpscaleModelLoader', 'model_name'),
    disk.upscalers,
  );

  const clipTypes = mergeUniqueNames(extractComboList(obj, 'CLIPLoader', 'type'));
  const availableClassTypes = obj ? Object.keys(obj).sort() : [];
  const customNodes = mergeUniqueNames(disk.customNodes);

  const ggufSupported = Boolean(
    availableClassTypes.includes('UnetLoaderGGUF')
    || availableClassTypes.includes('UNETLoaderGGUF')
    || customNodes.some((n) => /gguf/i.test(n)),
  );
  const videoSupported = Boolean(
    availableClassTypes.includes('VHS_VideoCombine')
    || availableClassTypes.includes('SaveVideo')
    || availableClassTypes.includes('SaveAnimatedWEBP'),
  );
  const ipAdapterSupported = Boolean(
    availableClassTypes.some((c) => /^IPAdapter/i.test(c))
    || customNodes.some((n) => /ipadapter/i.test(n)),
  );

  return {
    source: obj ? (disk.exists ? 'live+disk' : 'live') : (disk.exists ? 'disk' : 'none'),
    hasLiveObjectInfo: Boolean(obj),
    hasDiskScan: Boolean(disk.exists),
    comfyDir: disk.comfyDir || '',
    checkpoints,
    diffusionModels,
    unets,
    allDiffusionAndUnet: mergeUniqueNames(unets, diffusionModels),
    clips,
    vaes,
    loras,
    controlnets,
    upscalers,
    clipTypes,
    customNodes,
    availableClassTypes,
    ggufSupported,
    videoSupported,
    ipAdapterSupported,
    fileDetails: disk.fileDetails || {},
  };
}

/**
 * Find an exact or basename-equivalent model file inside an inventory list.
 */
export function matchModelInList(list = [], candidate = '') {
  const target = normalizeModelPath(candidate);
  if (!target || !Array.isArray(list) || !list.length) return '';
  const targetLower = target.toLowerCase();
  const exact = list.find((item) => normalizeModelPath(item).toLowerCase() === targetLower);
  if (exact) return exact;
  const targetBase = path.posix.basename(targetLower);
  const byBase = list.find((item) => path.posix.basename(normalizeModelPath(item).toLowerCase()) === targetBase);
  return byBase || '';
}

/**
 * Produce a compact, token-efficient summary of local ComfyUI inventory for LLM agents.
 */
export function summarizeInventoryForLlm(inventory, { objectInfo = null, nodeTypes = [] } = {}) {
  const inv = inventory || buildInventory({});
  const out = {
    source: inv.source,
    ggufSupported: inv.ggufSupported,
    videoSupported: inv.videoSupported,
    ipAdapterSupported: inv.ipAdapterSupported,
    counts: {
      checkpoints: inv.checkpoints.length,
      diffusionModels: inv.diffusionModels.length,
      unets: inv.unets.length,
      clips: inv.clips.length,
      vaes: inv.vaes.length,
      loras: inv.loras.length,
      controlnets: inv.controlnets.length,
      upscalers: inv.upscalers.length,
    },
    checkpoints: inv.checkpoints.slice(0, 40),
    diffusionModels: inv.diffusionModels.slice(0, 40),
    unets: inv.unets.slice(0, 40),
    clips: inv.clips.slice(0, 30),
    vaes: inv.vaes.slice(0, 30),
    lorasSample: inv.loras.slice(0, 40),
    controlnets: inv.controlnets.slice(0, 30),
    upscalers: inv.upscalers.slice(0, 30),
    clipTypes: inv.clipTypes,
    customNodes: inv.customNodes,
    totalClassTypes: inv.availableClassTypes.length,
  };
  if (Array.isArray(nodeTypes) && nodeTypes.length && objectInfo) {
    out.nodeSchemas = {};
    for (const rawType of nodeTypes.slice(0, 12)) {
      const cls = String(rawType || '').trim();
      if (!cls || !objectInfo[cls]) continue;
      const def = objectInfo[cls];
      out.nodeSchemas[cls] = {
        inputRequired: def.input?.required || {},
        inputOptional: def.input?.optional || {},
        output: def.output || [],
        outputName: def.output_name || [],
      };
    }
  }
  return out;
}

/**
 * Locate a prompt entry inside ComfyUI `/queue` (`queue_running` / `queue_pending`) by `promptId` or `clientId`.
 */
export function findPromptInQueue(queueData, { promptId = '', clientId = '' } = {}) {
  if (!queueData || typeof queueData !== 'object') return null;
  const pid = String(promptId || '').trim();
  const cid = String(clientId || '').trim();
  for (const bucket of ['queue_running', 'queue_pending']) {
    const arr = Array.isArray(queueData[bucket]) ? queueData[bucket] : [];
    for (const entry of arr) {
      if (!Array.isArray(entry)) continue;
      const entryPid = String(entry[1] || '').trim();
      const extra = entry[3] && typeof entry[3] === 'object' ? entry[3] : {};
      const entryCid = String(extra.client_id || extra.clientId || '').trim();
      if ((pid && entryPid === pid) || (cid && entryCid === cid)) {
        return { bucket, promptId: entryPid, clientId: entryCid };
      }
    }
  }
  return null;
}

/**
 * Locate a prompt entry inside ComfyUI `/history` or `/history?max_items=...` by `promptId` or `clientId`.
 */
export function findPromptInHistory(historyData, { promptId = '', clientId = '' } = {}) {
  if (!historyData || typeof historyData !== 'object') return null;
  const pid = String(promptId || '').trim();
  const cid = String(clientId || '').trim();
  for (const [entryPid, entry] of Object.entries(historyData)) {
    if (!entry || typeof entry !== 'object') continue;
    const extra = Array.isArray(entry?.prompt) && entry.prompt[3] && typeof entry.prompt[3] === 'object'
      ? entry.prompt[3]
      : {};
    const entryCid = String(extra.client_id || extra.clientId || '').trim();
    if ((pid && String(entryPid) === pid) || (cid && entryCid === cid)) {
      return { promptId: String(entryPid), entry };
    }
  }
  return null;
}

/**
 * Create a loopback-only HTTP + WebSocket client for ComfyUI.
 */
export function createComfyClient({
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
  WebSocketImpl = WebSocket,
} = {}) {
  const origin = validateComfyUrl(baseUrl);
  const wsOrigin = origin.replace(/^http/i, 'ws');

  async function reqJson(endpointPath, { method = 'GET', body = null, timeoutMs = 15000, signal } = {}) {
    const url = new URL(endpointPath, origin).toString();
    const headers = {};
    let payload;
    if (body !== null && body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const resp = await fetchImpl(url, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 500) };
    }
    if (!resp.ok) {
      const baseDetail = data?.error?.message || data?.error || data?.raw || `HTTP ${resp.status}`;
      let nodeHint = '';
      if (data?.node_errors && typeof data.node_errors === 'object') {
        const parts = [];
        for (const [nid, info] of Object.entries(data.node_errors).slice(0, 3)) {
          const ct = info?.class_type ? ` (${info.class_type})` : '';
          const errs = Array.isArray(info?.errors) ? info.errors : [];
          const msg = errs.map((e) => [e?.message, e?.details].filter(Boolean).join(': ')).filter(Boolean).join('; ');
          if (msg) parts.push(`节点#${nid}${ct}: ${msg}`);
        }
        if (parts.length) nodeHint = ` — ${parts.join(' | ')}`;
      }
      const err = new Error(`ComfyUI 请求失败 (${resp.status}): ${String(baseDetail + nodeHint).slice(0, 600)}`);
      err.status = resp.status;
      err.comfyData = data;
      throw err;
    }
    return data;
  }

  async function health() {
    const started = Date.now();
    try {
      const stats = await reqJson('/system_stats', { timeoutMs: 3000 });
      return { online: true, baseUrl: origin, latencyMs: Date.now() - started, systemStats: stats };
    } catch (err) {
      return { online: false, baseUrl: origin, latencyMs: Date.now() - started, error: err.message };
    }
  }

  async function getSystemStats() {
    return reqJson('/system_stats', { timeoutMs: 4000 });
  }

  async function getObjectInfo() {
    return reqJson('/object_info', { timeoutMs: 25000 });
  }

  async function getQueue() {
    return reqJson('/queue', { timeoutMs: 5000 });
  }

  async function getHistory(promptId) {
    const pid = encodeURIComponent(String(promptId || '').trim());
    if (!pid) throw new Error('缺少 promptId');
    return reqJson(`/history/${pid}`, { timeoutMs: 10000 });
  }

  async function getRecentHistory(maxItems = 20) {
    const limit = Math.max(1, Math.min(100, Number(maxItems) || 20));
    return reqJson(`/history?max_items=${limit}`, { timeoutMs: 10000 });
  }

  async function queuePrompt(promptGraph, clientId, signal) {
    if (!promptGraph || typeof promptGraph !== 'object') throw new Error('工作流图不能为空');
    return reqJson('/prompt', {
      method: 'POST',
      body: { prompt: promptGraph, ...(clientId ? { client_id: String(clientId) } : {}) },
      signal,
      timeoutMs: 15000,
    });
  }

  async function interrupt() {
    return reqJson('/interrupt', { method: 'POST', body: {}, timeoutMs: 5000 });
  }

  /**
   * Release ComfyUI cached VRAM/models. When `onlyIfQueueIdle` is true, refuses to disturb
   * if ComfyUI currently has active or pending queue items.
   */
  async function freeMemory({ unloadModels = true, freeMemory: freeMem = true, onlyIfQueueIdle = true } = {}) {
    if (onlyIfQueueIdle) {
      try {
        const q = await getQueue();
        if (!Array.isArray(q?.queue_running) || !Array.isArray(q?.queue_pending)) return { skipped: true, reason: '队列状态未知' };
        const running = q.queue_running.length;
        const pending = q.queue_pending.length;
        if (running + pending > 0) {
          return { skipped: true, reason: `ComfyUI 当前队列仍有 ${running + pending} 个任务在跑/排队，已跳过自动释放显存以避免干扰` };
        }
      } catch { return { skipped: true, reason: '队列不可读' }; }
    }
    return reqJson('/free', {
      method: 'POST',
      body: { unload_models: Boolean(unloadModels), free_memory: Boolean(freeMem) },
      timeoutMs: 10000,
    });
  }

  async function uploadImage(buffer, filename = 'input.png', { subfolder = '', type = 'input', overwrite = true } = {}) {
    const safeName = path.basename(String(filename || 'input.png')).replace(/[^\w.-]/g, '_') || 'input.png';
    const form = new FormData();
    form.append('image', new Blob([buffer]), safeName);
    if (subfolder) form.append('subfolder', String(subfolder));
    form.append('type', String(type || 'input'));
    form.append('overwrite', overwrite ? 'true' : 'false');
    const url = new URL('/upload/image', origin).toString();
    const resp = await fetchImpl(url, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`上传图片到 ComfyUI 失败 (${resp.status}): ${text.slice(0, 200)}`);
    return JSON.parse(text || '{}');
  }

  async function fetchOutput({ filename, subfolder = '', type = 'output' } = {}) {
    const cleanName = path.basename(String(filename || '').trim());
    if (!cleanName || cleanName.includes('..')) throw new Error('输出文件名无效');
    const u = new URL('/view', origin);
    u.searchParams.set('filename', cleanName);
    if (subfolder) u.searchParams.set('subfolder', String(subfolder));
    u.searchParams.set('type', String(type || 'output'));
    const resp = await fetchImpl(u.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) throw new Error(`获取 ComfyUI 输出文件失败 (${resp.status})`);
    return Buffer.from(await resp.arrayBuffer());
  }

  /**
   * Subscribe to ComfyUI WebSocket progress/previews for a submitted promptId.
   */
  function watchPrompt(promptId, clientId, {
    onProgress = null,
    onPreview = null,
    onNode = null,
    onCached = null,
    onExecuted = null,
    signal = null,
    timeoutMs = 15 * 60 * 1000,
  } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('任务已取消'));
      const wsUrl = `${wsOrigin}/ws?clientId=${encodeURIComponent(String(clientId || ''))}`;
      let ws;
      try {
        ws = new WebSocketImpl(wsUrl, { followRedirects: false });
      } catch (err) {
        return reject(err);
      }
      let settled = false;
      let idleTimer = null;
      let successGraceTimer = null;
      let sawExecutionSuccess = false;
      const executedOutputs = {};

      const cleanup = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (successGraceTimer) {
          clearTimeout(successGraceTimer);
          successGraceTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        try {
          ws.removeAllListeners?.();
          // ws 在 CONNECTING 状态关闭后会异步触发 error。
          ws.once?.('error', () => {});
          if (ws.readyState === 0 || ws.readyState === 1) ws.close();
        } catch { /* ignore */ }
      };

      const resetTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!settled) finishErr(new Error('等待 ComfyUI 执行结果超时'));
        }, timeoutMs);
        idleTimer.unref?.();
      };

      const finishOk = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const outErr = err instanceof Error ? err : new Error(String(err || 'ComfyUI 执行失败'));
        if (promptId && !outErr.comfyPromptId) outErr.comfyPromptId = String(promptId);
        if (clientId && !outErr.comfyClientId) outErr.comfyClientId = clientId;
        reject(outErr);
      };

      const onAbort = () => {
        finishErr(new Error('任务已取消'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      resetTimer();

      ws.on('error', (err) => finishErr(err));
      ws.on('close', () => {
        if (!settled) {
          if (sawExecutionSuccess) finishOk({ promptId, completedAt: Date.now(), executedOutputs });
          else finishErr(new Error('ComfyUI WebSocket 连接意外断开'));
        }
      });

      ws.on('message', (raw, isBinary) => {
        const looksBinary = Boolean(isBinary) || (Buffer.isBuffer(raw) && raw.length >= 8 && raw.readUInt32BE(0) <= 4 && raw[0] !== 0x7b);
        if (looksBinary) {
          resetTimer();
          try {
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            if (buf.length > 8) {
              const eventType = buf.readUInt32BE(0);
              if (eventType === 1 || eventType === 2) {
                const imgFormat = buf.readUInt32BE(4);
                const mime = imgFormat === 2 ? 'image/png' : 'image/jpeg';
                onPreview?.({ mime, base64: buf.subarray(8).toString('base64') });
              }
            }
          } catch { /* ignore binary preview parse error */ }
          return;
        }

        let msg;
        try {
          const txt = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
          msg = JSON.parse(txt);
        } catch {
          return;
        }
        const type = String(msg?.type || '');
        const data = msg?.data || {};
        if (data.prompt_id && String(data.prompt_id) !== String(promptId)) return;
        if (data.prompt_id || type === 'executing') resetTimer();

        if (type === 'executing') {
          if (data.node === null && String(data.prompt_id || promptId) === String(promptId)) {
            finishOk({ promptId, completedAt: Date.now(), executedOutputs });
            return;
          }
          onNode?.({ node: String(data.node || ''), promptId });
        } else if (type === 'execution_cached') {
          if (Array.isArray(data.nodes) && data.nodes.length) {
            onCached?.({ nodes: data.nodes.map(String), promptId: String(data.prompt_id || promptId) });
          }
        } else if (type === 'progress') {
          onProgress?.({
            value: Number(data.value) || 0,
            max: Number(data.max) || 0,
            node: String(data.node || ''),
          });
        } else if (type === 'executed') {
          if (data.output && typeof data.output === 'object') {
            executedOutputs[String(data.node || '')] = data.output;
          }
          onExecuted?.({ node: String(data.node || ''), output: data.output || {} });
        } else if (type === 'execution_success') {
          // ComfyUI emits `execution_success` before `q.task_done()` writes `/history/<id>`;
          // wait briefly for the trailing `executing: { node: null }` committed post-task_done.
          sawExecutionSuccess = true;
          if (!successGraceTimer) {
            successGraceTimer = setTimeout(() => {
              finishOk({ promptId, completedAt: Date.now(), executedOutputs });
            }, 600);
            successGraceTimer.unref?.();
          }
        } else if (type === 'execution_error') {
          const errMsg = String(data.exception_message || data.exception_type || 'ComfyUI 节点执行出错');
          const err = new Error(errMsg);
          err.comfyNodeId = String(data.node_id || '');
          err.comfyNodeType = String(data.node_type || '');
          err.isOom = /out of memory|cuda.*memory|allocation|oom/i.test(errMsg);
          finishErr(err);
        }
      });
    });
  }

  /**
   * Race-free helper: connect WebSocket FIRST, then POST `/prompt`, then resolve when execution finishes.
   */
  function executePromptWithWatch(promptGraph, clientId, {
    onQueued = null,
    onProgress = null,
    onPreview = null,
    onNode = null,
    onCached = null,
    onExecuted = null,
    signal = null,
    timeoutMs = 15 * 60 * 1000,
  } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('任务已取消'));
      const wsUrl = `${wsOrigin}/ws?clientId=${encodeURIComponent(String(clientId || ''))}`;
      let ws;
      try {
        ws = new WebSocketImpl(wsUrl, { followRedirects: false });
      } catch (err) {
        return reject(err);
      }

      let settled = false;
      let idleTimer = null;
      let successGraceTimer = null;
      let sawExecutionSuccess = false;
      const executedOutputs = {};
      let activePromptId = '';
      let promptDispatched = false;
      const earlyQueue = [];
      const submitController = new AbortController();

      const cleanup = () => {
        submitController.abort();
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (successGraceTimer) {
          clearTimeout(successGraceTimer);
          successGraceTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        try {
          ws.removeAllListeners?.();
          // ws 在 CONNECTING 状态关闭后会异步触发 error。
          ws.once?.('error', () => {});
          if (ws.readyState === 0 || ws.readyState === 1) ws.close();
        } catch { /* ignore */ }
      };

      const resetTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!settled) finishErr(new Error('等待 ComfyUI 执行结果超时'));
        }, timeoutMs);
        idleTimer.unref?.();
      };

      const finishOk = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!activePromptId && earlyQueue.length) {
          for (const [raw, isBinary] of earlyQueue) {
            if (isBinary) continue;
            try {
              const parsed = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
              if (parsed?.data?.prompt_id) {
                activePromptId = String(parsed.data.prompt_id);
                break;
              }
            } catch { /* ignore */ }
          }
        }
        const outErr = err instanceof Error ? err : new Error(String(err || 'ComfyUI 执行失败'));
        if (activePromptId && !outErr.comfyPromptId) outErr.comfyPromptId = activePromptId;
        if (clientId && !outErr.comfyClientId) outErr.comfyClientId = clientId;
        const status = Number(outErr.status) || 0;
        if (promptDispatched && !activePromptId && !(status >= 400 && status < 500)) {
          outErr.submissionUncertain = true;
        }
        reject(outErr);
      };

      const onAbort = () => finishErr(new Error('任务已取消'));
      signal?.addEventListener('abort', onAbort, { once: true });
      resetTimer();

      const handleMsg = (raw, isBinary) => {
        if (settled) return;
        const looksBinary = Boolean(isBinary) || (Buffer.isBuffer(raw) && raw.length >= 8 && raw.readUInt32BE(0) <= 4 && raw[0] !== 0x7b);
        if (looksBinary) {
          resetTimer();
          try {
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            if (buf.length > 8) {
              const eventType = buf.readUInt32BE(0);
              if (eventType === 1 || eventType === 2) {
                const imgFormat = buf.readUInt32BE(4);
                const mime = imgFormat === 2 ? 'image/png' : 'image/jpeg';
                onPreview?.({ mime, base64: buf.subarray(8).toString('base64') });
              }
            }
          } catch { /* ignore */ }
          return;
        }
        let msg;
        try {
          msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        } catch {
          return;
        }
        const type = String(msg?.type || '');
        const data = msg?.data || {};
        if (activePromptId && data.prompt_id && String(data.prompt_id) !== String(activePromptId)) return;
        if (data.prompt_id || type === 'executing') resetTimer();

        if (type === 'executing') {
          if (data.node === null && (!data.prompt_id || String(data.prompt_id) === String(activePromptId))) {
            finishOk({ promptId: activePromptId, completedAt: Date.now(), executedOutputs });
            return;
          }
          onNode?.({ node: String(data.node || ''), promptId: activePromptId });
        } else if (type === 'execution_cached') {
          if (Array.isArray(data.nodes) && data.nodes.length) {
            onCached?.({ nodes: data.nodes.map(String), promptId: String(data.prompt_id || activePromptId) });
          }
        } else if (type === 'progress') {
          onProgress?.({ value: Number(data.value) || 0, max: Number(data.max) || 0, node: String(data.node || '') });
        } else if (type === 'executed') {
          if (data.output && typeof data.output === 'object') {
            executedOutputs[String(data.node || '')] = data.output;
          }
          onExecuted?.({ node: String(data.node || ''), output: data.output || {} });
        } else if (type === 'execution_success') {
          // ComfyUI emits `execution_success` before `q.task_done()` commits `/history/<id>`;
          // wait briefly for trailing `executing: { node: null }` emitted right after `task_done()`.
          sawExecutionSuccess = true;
          if (!successGraceTimer) {
            successGraceTimer = setTimeout(() => {
              finishOk({ promptId: activePromptId, completedAt: Date.now(), executedOutputs });
            }, 600);
            successGraceTimer.unref?.();
          }
        } else if (type === 'execution_error') {
          const errMsg = String(data.exception_message || data.exception_type || 'ComfyUI 节点执行出错');
          const err = new Error(errMsg);
          err.comfyNodeId = String(data.node_id || '');
          err.comfyNodeType = String(data.node_type || '');
          err.isOom = /out of memory|cuda.*memory|allocation|oom/i.test(errMsg);
          finishErr(err);
        }
      };

      ws.on('error', (err) => finishErr(err));
      ws.on('close', () => {
        if (!settled) {
          if (sawExecutionSuccess && activePromptId) {
            finishOk({ promptId: activePromptId, completedAt: Date.now(), executedOutputs });
          } else {
            finishErr(new Error('ComfyUI WebSocket 连接意外断开'));
          }
        }
      });
      ws.on('message', (raw, isBinary) => {
        if (!activePromptId) {
          if (isBinary || settled) return;
          if (earlyQueue.length >= 256) earlyQueue.shift();
          earlyQueue.push([raw, isBinary]);
          return;
        }
        handleMsg(raw, isBinary);
      });

      ws.on('open', async () => {
        try {
          if (settled) return;
          promptDispatched = true;
          const queued = await queuePrompt(promptGraph, clientId, submitController.signal);
          if (settled) return;
          const pid = String(queued?.prompt_id || '').trim();
          if (!pid) throw new Error('ComfyUI 未返回有效的 prompt_id');
          activePromptId = pid;
          onQueued?.(pid);
          while (earlyQueue.length && !settled) {
            const [r, bin] = earlyQueue.shift();
            handleMsg(r, bin);
          }
        } catch (err) {
          finishErr(err);
        }
      });
    });
  }

  async function saveUserWorkflow(filename, uiWorkflowObj) {
    const clean = String(filename || 'AgentChat_workflow.json').replace(/[\\/:*?"<>|%]+/g, '_').trim();
    const finalName = clean.endsWith('.json') ? clean : `${clean}.json`;
    const encodedPath = encodeURIComponent(`workflows/${finalName}`);
    const payloadStr = JSON.stringify(uiWorkflowObj || {});

    const postTo = async (apiPrefix, comfyUser = '') => {
      const url = `${origin}${apiPrefix}/userdata/${encodedPath}?overwrite=true&full_info=false`;
      const headers = { 'Content-Type': 'application/json' };
      if (comfyUser) headers['Comfy-User'] = comfyUser;
      return fetchImpl(url, {
        method: 'POST',
        headers,
        body: payloadStr,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    };

    let resp = await postTo('/api');
    // Fallback for older ComfyUI builds without /api prefix
    if (resp.status === 404 || resp.status === 405) {
      resp = await postTo('');
    }
    // 只有未配置默认用户的单账号实例允许自动重试，永不跨账号批量写入。
    if (resp.status === 500) {
      const usersResp = await fetchImpl(`${origin}/api/users`, {
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      const users = usersResp?.ok ? (await usersResp.json().catch(() => null))?.users : null;
      const userIds = users && typeof users === 'object' && !Array.isArray(users)
        ? Object.keys(users).filter(id => id && !id.startsWith('__')) : [];
      if (userIds.length > 1) {
        throw new Error('检测到多个原生 ComfyUI 用户，请在目标账号中手动导入工作流');
      }
      if (userIds.length === 1) {
        resp = await postTo('/api', userIds[0]);
        if (resp.ok) return { ok: true, filename: finalName, multiUserCount: 1 };
      }
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`推送工作流到原生 ComfyUI 失败 (${resp.status}): ${txt.slice(0, 200)}`);
    }
    return { ok: true, filename: finalName };
  }

  async function getLatestHistoryPrompt() {
    const hist = await getRecentHistory(8);
    if (!hist || typeof hist !== 'object') return null;
    const entries = Object.entries(hist)
      .map(([promptId, rec]) => ({
        promptId,
        num: Number(rec?.prompt?.[0] || 0),
        graph: rec?.prompt?.[2] && typeof rec.prompt[2] === 'object' ? rec.prompt[2] : null,
      }))
    .filter((e) => e.graph && !Array.isArray(e.graph) && Object.keys(e.graph).length > 0)
      .sort((a, b) => b.num - a.num);
    return entries[0] || null;
  }

  return {
    baseUrl: origin,
    health,
    getSystemStats,
    getObjectInfo,
    getQueue,
    getHistory,
    getRecentHistory,
    saveUserWorkflow,
    getLatestHistoryPrompt,
    queuePrompt,
    interrupt,
    freeMemory,
    uploadImage,
    fetchOutput,
    watchPrompt,
    executePromptWithWatch,
  };
}

/**
 * Convert a ComfyUI API-format prompt graph into a ComfyUI LiteGraph UI workflow JSON
 * so it can be opened & edited natively in ComfyUI's browser canvas.
 */
export function apiGraphToComfyUiWorkflow(apiGraph = {}, objectInfo = null) {
  const entries = Object.entries(apiGraph || {}).filter(([, n]) => n && typeof n === 'object' && n.class_type);
  const idMap = new Map();
  let nextId = 1;
  for (const [rawId] of entries) {
    const num = Number(rawId);
    const id = Number.isInteger(num) && num > 0 && ![...idMap.values()].includes(num) ? num : nextId++;
    if (id >= nextId) nextId = id + 1;
    idMap.set(String(rawId), id);
  }

  // Compute topological column depth for clean left-to-right layout
  const depthMap = new Map();
  const visiting = new Set();
  const getDepth = (rawId) => {
    if (depthMap.has(rawId)) return depthMap.get(rawId);
    if (visiting.has(rawId)) return 0;
    visiting.add(rawId);
    const node = apiGraph[rawId];
    let d = 0;
    for (const val of Object.values(node?.inputs || {})) {
      if (Array.isArray(val) && val.length >= 2 && apiGraph[String(val[0])]) {
        d = Math.max(d, getDepth(String(val[0])) + 1);
      }
    }
    visiting.delete(rawId);
    depthMap.set(rawId, d);
    return d;
  };
  const colRows = new Map();
  const nodes = [];
  const links = [];
  let nextLinkId = 1;

  // Pre-build output slot link lists per node
  const nodeOutputLinks = new Map();
  const linkSpecByTarget = new Map();
  for (const [rawId, node] of entries) {
    for (const [inName, val] of Object.entries(node.inputs || {})) {
      if (Array.isArray(val) && val.length >= 2 && idMap.has(String(val[0]))) {
        const srcRawId = String(val[0]);
        const srcSlot = Number(val[1]) || 0;
        const srcNode = apiGraph[srcRawId];
        const srcDef = objectInfo?.[srcNode?.class_type];
        const outType = Array.isArray(srcDef?.output) && srcDef.output[srcSlot] ? String(srcDef.output[srcSlot]) : '*';
        const linkId = nextLinkId++;
        linkSpecByTarget.set(`${rawId}:${inName}`, { linkId, srcId: idMap.get(srcRawId), srcSlot, outType });
        const okey = `${srcRawId}:${srcSlot}`;
        if (!nodeOutputLinks.has(okey)) nodeOutputLinks.set(okey, []);
        nodeOutputLinks.get(okey).push(linkId);
      }
    }
  }

  const warnings = [];
  for (const [rawId, node] of entries) {
    const id = idMap.get(String(rawId));
    const def = objectInfo?.[node.class_type] || null;
    if (!def) {
      warnings.push(`节点 #${rawId} (${node.class_type}) 缺少本机 object_info 定义，打开后可能需要手动确认参数`);
    } else if (node.class_type === 'PrimitiveNode') {
      warnings.push(`节点 #${rawId} (PrimitiveNode) 为前端特殊节点，打开后请确认连线`);
    }
    const col = getDepth(String(rawId));
    const row = colRows.get(col) || 0;
    colRows.set(col, row + 1);

    const reqInputs = def?.input?.required || {};
    const optInputs = def?.input?.optional || {};
    const reqKeys = Object.keys(reqInputs);
    const optKeys = Object.keys(optInputs);
    const orderedKeys = [...reqKeys, ...optKeys];
    const extraKeys = Object.keys(node.inputs || {}).filter((k) => !orderedKeys.includes(k));
    const allKeys = [...orderedKeys, ...extraKeys];

    // Find the last optional widget key that actually has a value/link in node.inputs
    // so we pad missing optional widgets strictly before it without fabricating trailing optional widgets.
    let lastPopulatedOptIdx = -1;
    for (let i = 0; i < optKeys.length; i++) {
      const k = optKeys[i];
      const spec = optInputs[k];
      const specType = Array.isArray(spec) ? spec[0] : null;
      const isW = Array.isArray(specType) || ['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO'].includes(String(specType || '').toUpperCase());
      if (isW && node.inputs && Object.prototype.hasOwnProperty.call(node.inputs, k)) {
        lastPopulatedOptIdx = i;
      }
    }

    const uiInputs = [];
    const widgetValues = [];
    let visibleWidgetCount = 0;
    let inputSlotIdx = 0;

    for (const key of allKeys) {
      const isOptional = !Object.prototype.hasOwnProperty.call(reqInputs, key) && Object.prototype.hasOwnProperty.call(optInputs, key);
      const spec = reqInputs[key] || optInputs[key] || null;
      const val = node.inputs?.[key];
      const hasVal = Boolean(node.inputs && Object.prototype.hasOwnProperty.call(node.inputs, key));
      const isLinked = Array.isArray(val) && val.length >= 2 && idMap.has(String(val[0]));
      const specType = Array.isArray(spec) ? spec[0] : null;
      const specTypeUpper = typeof specType === 'string' ? specType.toUpperCase() : '';
      const specMeta = Array.isArray(spec) && spec[1] && typeof spec[1] === 'object' ? spec[1] : null;
      const isWidgetSpec = Array.isArray(specType) || ['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO'].includes(specTypeUpper);
      const hasControlAfterGen = Boolean(
        specMeta?.control_after_generate === true
        || (specTypeUpper === 'INT' && (key === 'seed' || key === 'noise_seed'))
        || (!spec && (key === 'seed' || key === 'noise_seed')),
      );
      if (specMeta?.image_upload === true) {
        warnings.push(`节点 #${rawId} (${node.class_type}) 包含图片上传控件 (${key})，打开后请确认图片文件`);
      }

      if (isLinked) {
        const lspec = linkSpecByTarget.get(`${rawId}:${key}`);
        const typeName = (typeof specType === 'string' && !isWidgetSpec) ? specType : (lspec?.outType || '*');
        const inputEntry = { name: key, type: typeName, link: lspec ? lspec.linkId : null };
        if (isWidgetSpec) {
          // Converted widget-to-input: LiteGraph requires both `widget: { name }` AND a placeholder in `widgets_values`
          inputEntry.widget = { name: key };
          const defaultPlaceholder = specMeta && Object.prototype.hasOwnProperty.call(specMeta, 'default')
            ? specMeta.default
            : (Array.isArray(specType) && specType.length ? specType[0] : null);
          widgetValues.push(defaultPlaceholder);
          if (hasControlAfterGen) widgetValues.push('randomize');
        }
        uiInputs.push(inputEntry);
        if (lspec) {
          links.push([lspec.linkId, lspec.srcId, lspec.srcSlot, id, inputSlotIdx, typeName]);
        }
        inputSlotIdx++;
      } else if (spec && !isWidgetSpec && typeof specType === 'string') {
        uiInputs.push({ name: key, type: specType, link: null });
        inputSlotIdx++;
      } else if (hasVal && val !== undefined) {
        widgetValues.push(val);
        visibleWidgetCount++;
        if (hasControlAfterGen) {
          widgetValues.push('randomize');
          visibleWidgetCount++;
        }
      } else if (isWidgetSpec && isOptional) {
        const optIdx = optKeys.indexOf(key);
        if (optIdx >= 0 && optIdx < lastPopulatedOptIdx) {
          const defaultPlaceholder = specMeta && Object.prototype.hasOwnProperty.call(specMeta, 'default')
            ? specMeta.default
            : (Array.isArray(specType) && specType.length ? specType[0] : null);
          widgetValues.push(defaultPlaceholder);
          visibleWidgetCount++;
          if (hasControlAfterGen) {
            widgetValues.push('randomize');
            visibleWidgetCount++;
          }
        }
      }
    }

    const outTypes = Array.isArray(def?.output) ? def.output : [];
    const outNames = Array.isArray(def?.output_name) ? def.output_name : outTypes;
    const uiOutputs = outTypes.map((t, idx) => ({
      name: String(outNames[idx] || t || `out_${idx}`),
      type: String(t || '*'),
      links: nodeOutputLinks.get(`${rawId}:${idx}`) || [],
      slot_index: idx,
    }));

    const isPromptNode = /CLIPTextEncode/i.test(node.class_type);
    const slotRows = Math.max(uiInputs.length, uiOutputs.length);
    nodes.push({
      id,
      type: node.class_type,
      pos: [80 + col * 380, 80 + row * 240],
      size: isPromptNode ? [340, 180] : [300, Math.max(90, 56 + (slotRows + visibleWidgetCount) * 26)],
      flags: {},
      order: col * 100 + row,
      mode: 0,
      inputs: uiInputs,
      outputs: uiOutputs,
      properties: { 'Node name for S&R': node.class_type },
      ...(node._meta?.title ? { title: String(node._meta.title) } : {}),
      widgets_values: widgetValues,
    });
  }

  return {
    last_node_id: nextId - 1,
    last_link_id: nextLinkId - 1,
    nodes,
    links,
    groups: [],
    config: {},
    extra: {
      ds: { scale: 0.85, offset: [60, 60] },
      ...(warnings.length ? { agentchat_warnings: warnings } : {}),
    },
    version: 0.4,
  };
}
