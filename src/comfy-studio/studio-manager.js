import { createCreativeSnapshotBuilder } from './creative-context.js';
import { LoraTrainer } from './lora-trainer.js';
/**
 * ComfyUI Creative Studio Manager (`src/comfy-studio/studio-manager.js`).
 *
 * Manages persisted config/workflows/jobs, single-GPU FIFO execution queue with WS progress
 * and OOM degradation retries, safe media serving (with HTTP Range 206), HTTP routes under
 * `/api/collab/comfy/*`, unified server-side authorization & path/token redaction, and
 * Collab Studio OpenAI tools (`comfy_*`).
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);
import { probeLocalHardware } from './hardware-profiler.js';
import { createComfyInstaller } from './comfy-installer.js';
import { createComfyProcessManager, detectComfyPython, validateExplicitPythonPath } from './comfy-process-manager.js';
import { createModelDownloader } from './model-downloader.js';
import {
  LOCAL_POLISHER_PRESETS,
  buildPolisherMessages,parsePolisherOutput,stripForeignCharacterTags,ensureLoraTriggersInPositive,
  createLocalPromptPolisher,
  deleteManagedPolisherModel,
  detectLocalPolisherEnvironment,
  reconcileNegativeWithPrompt,
  resolvePolisherTurn,
  validateLlamaServerPath,
  validateLoopbackOllamaUrl,
  validatePolisherModelPath,
} from './prompt-polisher.js';
// SMART-REFINE（2026-12-19）：看图审图 + 三档重绘幅度
import { reviewImage, normalizeRefineLevel, REFINE_LEVELS, DEFAULT_VISION_URL, DEFAULT_VISION_MODEL } from './image-refiner.js';
import { wakeLocalModel, isLocalModelUp } from '../local-model-wake.js'; // 模块在 src/ 下，这里在 src/comfy-studio/
import { createModelVault, ModelVaultError } from '../local-models/model-vault.js';
import { createEnvDoctor, EnvDoctorError } from '../local-models/env-doctor.js';
import { beginPolisherLogTurn } from './polisher-log.js';
import {
  buildPanelLoras,
  composeComicPanelPrompt,
  createComicManager,
  deriveWorkflowComicCharacters,
  matchMentionedCharacters,
  splitStoryByLines,
} from './comic-manager.js';
import {
  apiGraphToComfyUiWorkflow,
  buildInventory,
  createComfyClient,
  detectDefaultComfyDir,
  findPromptInHistory,
  findPromptInQueue,
  resolvePrimaryModelsRoot,
  scanLocalComfyDir,
  summarizeInventoryForLlm,
  validateComfyUrl,
} from './comfy-client.js';
import { createCivitaiClient } from './civitai-client.js';
import {
  activateProfileInConfig,
  deleteProfileInConfig,
  normalizeConfigWithProfiles,
  sanitizeProfilesForViewer,
  upsertProfileInConfig,
} from './comfy-profiles.js';
import { createStudioExtensionHost } from './studio-extensions.js';
import { createSystemMonitor } from './system-monitor.js';
import { windowsDrives, volumeStats } from '../platform-async-io.js';
import { createComputeHub } from './compute-hub.js';
import { createCharacterHub, CharacterError } from '../local-characters/character-hub.js';
import { createKnowledgeHub } from '../local-knowledge/knowledge-hub.js';
import { createMcpHub } from '../local-mcp/mcp-hub.js';
import { hasPrivateMarker } from '../local-mcp/model-tools.js';
import { createAutomationHub } from '../local-automation/automation-hub.js';
import { createUserExtensionsManager } from './user-extensions.js';
import { communityPatch, evaluateEnhancersAgainstInventory } from './base-catalog.js';
import {
  buildPreviewRunPlan,
  filterLorasByWorkflowFamily,
  importExternalLora,
  mergeFamilyMismatch,
  inferLoraCategory,
  listLoras,
  normalizeLoraActivationMode,
  normalizeLoraCategory,
  resolveWorkflowLoraContext,
  selectWorkflowLorasForExecution,
  applyFixedCharacterPrompts,
  applyFixedCharacterNegative,
  composeCharacterPromptInjection,
  shouldSkipFixedCharacterPrompts,
  stockingsGuardNegative,
  stripTermsFromPositive,
  readLoraMetaMap,
  unwrapCharacterTriggerWeights,
  updateLoraMeta,
  deleteLora,
} from './lora-manager.js';
import {
  ANATOMY_GUARD_NEGATIVE_TAGS,
  adaptWorkflowForHardware,
  appendAnatomyGuardTags,
  applyLorasToGraph,
  applyOomDegradationStep,
  buildInpaintGraphFromCompiled,
  buildImageTiledUpscaleFromCompiled,
  buildImageWideOutpaintFromCompiled,
  buildMultiRegionRemovalGraph,
  buildObjectRemovalGraph,
  buildPresetWorkflow,
  inspectImageCatalog,
  buildVideoUpscaleGraph,
  cloneGraph,
  compileWorkflowGraph,
  computeWorkflowTrustFingerprint,
  normalizeRemovalCrop,
  sanitizeImportedGraphMeta,
  summarizeGraphStages,
  validateWorkflowGraph,
} from './workflow-engine.js';
import {
  computeWorkflowActionHash,
  describeWorkflowConflictDiff,
  getWorkflowRevision,
  snapshotWorkflowForUndo,
} from './creative-collab.js';

import {createDeviceHub} from './device-hub.js';
const SAFE_OUTPUT_NAME_RE = /^[a-zA-Z0-9._-]{4,120}\.(?:png|jpg|jpeg|webp|gif|mp4|webm)$/;
const TOKEN_REDACT_RE = /(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/gi;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const INVALID_FOLDER_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/;
const WIN_BLOCKED_SYS_DIR_RE = /^[a-z]:\\(?:windows|program files|program files \(x86\)|programdata|recovery|\$recycle\.bin|system volume information)(?:\\|$)/i;
const SENSITIVE_DOT_DIR_RE = /(?:^|[\\/])\.(?:ssh|gemini)(?:[\\/]|$)/i;
const MIRROR_SINGLE_FILE_MAX_BYTES = 100 * 1024 * 1024;
const MIRROR_OUTPUT_MAX_BYTES = 512 * 1024 * 1024;
const MIRROR_MIN_FREE_BYTES = 512 * 1024 * 1024;
const MIRROR_MANAGED_OUTPUT_RE = /^cjob_[a-zA-Z0-9_-]+-\d+(?:-[a-f0-9]{8})?\.[a-z0-9]+$/i;
const MIRROR_MANAGED_WF_FILE_RE = /^cwf_[a-zA-Z0-9_-]+\.(?:summary|api)\.json$/i;

function detectImageDataUrlMime(filePath) {
  const ext = path.extname(String(filePath || '')).replace(/^\./, '').toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/png';
}

export function canonicalPathForCompare(rawPath = '') {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync(resolved);
  } catch {
    // Keep path.resolve fallback if path does not exist yet
  }
  const parsed = path.parse(resolved);
  while (resolved.length > parsed.root.length && (resolved.endsWith('/') || resolved.endsWith('\\'))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function doWorkspacePathsOverlap(dirA = '', dirB = '') {
  const a = canonicalPathForCompare(dirA);
  const b = canonicalPathForCompare(dirB);
  if (!a || !b) return false;
  if (a === b) return true;
  const aWithSep = a.endsWith(path.sep) ? a : `${a}${path.sep}`;
  const bWithSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return a.startsWith(bWithSep) || b.startsWith(aWithSep);
}

function uid(prefix = 'cf') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function safeOwnerSlug(ownerId = '') {
  const clean = String(ownerId || 'owner').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return /^\.+$/.test(clean) ? 'owner_' + crypto.createHash('sha256').update(clean).digest('hex').slice(0, 16) : clean || 'owner';
}

export async function listLocalDrives() {
  if (process.platform === 'win32') {
    const drives = (await windowsDrives()).map(({root,free,total,isSystemDrive}) => ({
      letter:root[0], root, label:root.slice(0,2), isSystemDrive, recommended:false,
      freeGB:Number((free / 1073741824).toFixed(1)),
      totalGB:Number((total / 1073741824).toFixed(1)),
    }));
    const nonSystem = drives.filter((d) => !d.isSystemDrive);
    const pool = nonSystem.length ? nonSystem : drives;
    let best = null;
    for (const d of pool) {
      if (!best || d.freeGB > best.freeGB) best = d;
    }
    if (best) best.recommended = true;
    drives.sort((a, b) => {
      if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
      return a.letter.localeCompare(b.letter);
    });
    return drives;
  }

  const home = os.homedir();
  let freeGB = 0;
  let totalGB = 0;
  try {
    const st = await volumeStats(home);
    if (st && st.blocks > 0) {
      freeGB = Number(((Number(st.bavail) * Number(st.bsize)) / 1073741824).toFixed(1));
      totalGB = Number(((Number(st.blocks) * Number(st.bsize)) / 1073741824).toFixed(1));
    }
  } catch {}
  return [{
    letter: 'HOME',
    root: home,
    label: home,
    freeGB,
    totalGB,
    isSystemDrive: false,
    recommended: true,
  }];
}

export function sanitizeWorkspaceFolderName(rawName) {
  const raw = rawName == null ? '' : String(rawName).trim();
  const name = raw || 'AgentChat-ComfyWorkspace';
  if (name === '.' || name === '..' || name.includes('..')) {
    return { ok: false, error: '文件夹名称不能包含 .. 或跳转路径' };
  }
  if (name.includes('/') || name.includes('\\')) {
    return { ok: false, error: '文件夹名称不能包含斜杠路径分隔符' };
  }
  if (name.length > 80) {
    return { ok: false, error: '文件夹名称不能超过 80 个字符' };
  }
  if (INVALID_FOLDER_CHARS_RE.test(name) || /[. ]$/.test(name)) {
    return { ok: false, error: '文件夹名称包含系统非法字符或末尾点/空格' };
  }
  if (WINDOWS_RESERVED_NAME_RE.test(name)) {
    return { ok: false, error: `文件夹名称不能使用系统保留名称：${name}` };
  }
  return { ok: true, value: name };
}

export function validateCreativeWorkspacePath(rawDir) {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, error: '工作区路径不能为空' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: '请填写完整的绝对路径（例如 D:\\AgentChat-ComfyWorkspace）' };
  }
  const resolved = path.resolve(trimmed);
  const parsed = path.parse(resolved);
  if (parsed.root === resolved) {
    return { ok: false, error: '不能直接把整个磁盘根目录设为工作区，请在盘内选择一个具体文件夹或新建子目录' };
  }

  const candidates = [resolved];
  try {
    if (fs.existsSync(resolved)) {
      candidates.push(fs.realpathSync(resolved));
    }
  } catch {}

  const homeLower = path.resolve(os.homedir()).toLowerCase();
  for (const cand of candidates) {
    if (SENSITIVE_DOT_DIR_RE.test(cand)) {
      return { ok: false, error: '出于安全限制，不能将 .ssh 或 .gemini 配置目录设为创作工作区' };
    }
    if (process.platform === 'win32' || /^[a-zA-Z]:\\/.test(cand)) {
      if (WIN_BLOCKED_SYS_DIR_RE.test(cand)) {
        return { ok: false, error: `不能将系统受保护目录设为创作工作区：${cand}` };
      }
      if (cand.toLowerCase() === homeLower) {
        return { ok: false, error: '请不要直接把用户主目录根级设为工作区，建议在里面新建子文件夹' };
      }
    } else {
      if (/^\/(?:etc|usr|bin|sbin|var|proc|sys|dev)(?:\/|$)/.test(cand) || cand === os.homedir()) {
        return { ok: false, error: `不能将系统目录设为创作工作区：${cand}` };
      }
    }
  }
  return { ok: true, value: resolved };
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function isPathInsideBase(baseReal, candidateReal) {
  const normBase = process.platform === 'win32' ? baseReal.toLowerCase() : baseReal;
  const normCand = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  return normCand === normBase || normCand.startsWith(normBase + path.sep);
}

function lstatSafe(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Verify `targetPath` lies strictly inside a non-symlink/junction `rootDir` (checks every segment).
 * Uses lstat (never `existsSync` alone) so even dangling symlinks / Windows NTFS Junctions are caught.
 */
function assertSafeRealPathWithin(rootDir, targetPath, { ensureParent = true } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const rootLst = lstatSafe(resolvedRoot);
  if (!rootLst) throw new Error('镜像根目录不存在');
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    throw new Error('安全限制：镜像根目录不得为符号链接或目录联接');
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('安全限制：目标路径越界出工作区根目录');
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (seg === '.' || seg === '..') throw new Error('安全限制：非法路径段');
    cur = path.join(cur, seg);
    const isLeaf = i === parts.length - 1;
    const lst = lstatSafe(cur);
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw new Error(`安全限制：检测到符号链接或目录联接，已拒绝写入（${seg}）`);
      }
      if (!isLeaf && !lst.isDirectory()) {
        throw new Error(`安全限制：非目录节点占用镜像路径（${seg}）`);
      }
      const realSeg = fs.realpathSync(cur);
      if (!isPathInsideBase(realRoot, realSeg)) {
        throw new Error(`安全限制：真实路径脱离工作区根目录（${seg}）`);
      }
    } else if (!isLeaf && ensureParent) {
      fs.mkdirSync(cur, { recursive: false });
      const realSeg = fs.realpathSync(cur);
      if (!isPathInsideBase(realRoot, realSeg)) {
        throw new Error(`安全限制：新建目录真实路径脱离工作区（${seg}）`);
      }
    }
  }
  return { realRoot, resolvedTarget };
}

function safeMirrorWriteBuffer(rootDir, targetPath, buf) {
  const { resolvedTarget } = assertSafeRealPathWithin(rootDir, targetPath, { ensureParent: true });
  const tmp = `${resolvedTarget}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
    const leafLst = lstatSafe(resolvedTarget);
    if (leafLst && leafLst.isSymbolicLink()) {
      throw new Error('安全限制：目标文件为符号链接');
    }
    fs.renameSync(tmp, resolvedTarget);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

async function collectMirrorFilesRecursively(dir, out = []) {
  const lst = await fs.promises.lstat(dir).catch(()=>null);
  if (!lst) return out;
  if (lst.isSymbolicLink() || !lst.isDirectory()) return out;
  for (const name of await fs.promises.readdir(dir)) {
    const full = path.join(dir, name);
    try {
      const st = await fs.promises.lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) await collectMirrorFilesRecursively(full, out);
      else if (st.isFile()) out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return out;
}

function readJsonSafe(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function detectMediaMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { ext: 'png', mime: 'image/png', kind: 'image' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp', kind: 'image' };
  }
  if (/^GIF8[79]a/.test(buf.toString('ascii', 0, 6))) {
    return { ext: 'gif', mime: 'image/gif', kind: 'image' };
  }
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    return { ext: 'mp4', mime: 'video/mp4', kind: 'video' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { ext: 'webm', mime: 'video/webm', kind: 'video' };
  }
  return null;
}

/**
 * Object removal (LaMa) needs two custom nodes plus the model file. All are optional: when absent, erase mode
 * silently falls back to the prompt-based inpaint path, so nothing breaks on a machine without them.
 */
function isObjectRemovalAvailable(env) {
  const info = env?.objectInfo || env?.inventory?.objectInfo || null;
  if (!info || typeof info !== 'object') return false;
  const loader = info.INPAINT_LoadInpaintModel;
  if (!loader || !info.INPAINT_InpaintWithModel) return false;
  // The loader's dropdown lists the files in models/inpaint, so it is the source of truth for "is LaMa there".
  const spec = loader?.input?.required?.model_name;
  const options = Array.isArray(spec) && Array.isArray(spec[1]?.options) ? spec[1].options : [];
  return options.some((f) => /lama/i.test(String(f)));
}

/**
 * Bounding box (in source-image pixels) of the painted area of the mask the studio's mask editor exports:
 * a black canvas with white strokes, soft feathered edges, saved as PNG.
 *
 * Decodes the PNG here (header + zlib inflate + unfilter) so no image library is needed. Returns null when the
 * mask cannot be decoded, in which case the caller processes the whole image instead of a crop.
 */
export function findPaintedBoundingBox(maskBuf, srcDims) {
  try {
    const fullWidth = Number(srcDims?.width) || 0;
    const fullHeight = Number(srcDims?.height) || 0;
    if (!Buffer.isBuffer(maskBuf) || maskBuf.length < 57 || !fullWidth || !fullHeight) return null;
    if (!(maskBuf[0] === 0x89 && maskBuf[1] === 0x50 && maskBuf[2] === 0x4e && maskBuf[3] === 0x47)) return null;

    // ---- parse PNG chunks ----
    let width = 0;
    let height = 0;
    let bitDepth = 8;
    let colorType = 6;
    const idat = [];
    let off = 8;
    while (off + 12 <= maskBuf.length) {
      const len = maskBuf.readUInt32BE(off);
      const type = maskBuf.toString('ascii', off + 4, off + 8);
      if (type === 'IHDR') {
        width = maskBuf.readUInt32BE(off + 8);
        height = maskBuf.readUInt32BE(off + 12);
        bitDepth = maskBuf[off + 16];
        colorType = maskBuf[off + 17];
      } else if (type === 'IDAT') {
        idat.push(maskBuf.subarray(off + 8, off + 8 + len));
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    if (!width || !height || !idat.length || bitDepth !== 8) return null;
    const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4; // 0=G, 2=RGB, 4=GA, 6=RGBA
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * channels;

    // ---- unfilter scanlines ----
    const px = Buffer.alloc(stride * height);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y += 1) {
      const filter = raw[y * (stride + 1)];
      const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      const cur = px.subarray(y * stride, (y + 1) * stride);
      for (let i = 0; i < stride; i += 1) {
        const a = i >= channels ? cur[i - channels] : 0;
        const b = prev[i];
        const c = i >= channels ? prev[i - channels] : 0;
        let v = line[i];
        if (filter === 1) v = (v + a) & 0xff;
        else if (filter === 2) v = (v + b) & 0xff;
        else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        cur[i] = v;
      }
      prev = cur;
    }

    // ---- find bright pixels (white strokes) ----
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = y * stride + x * channels;
        // take the max channel; for grey/RGB that is brightness, for RGBA alpha is not what is painted here
        let bright = 0;
        for (let ch = 0; ch < Math.min(channels, 3); ch += 1) bright = Math.max(bright, px[i + ch]);
        if (bright < 40) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < 0) return null;
    const sx = fullWidth / width;
    const sy = fullHeight / height;
    return {
      x: Math.floor(minX * sx),
      y: Math.floor(minY * sy),
      width: Math.max(1, Math.ceil((maxX - minX + 1) * sx)),
      height: Math.max(1, Math.ceil((maxY - minY + 1) * sy)),
      // kept so the caller can split wide masks into separate passes (see splitPaintedRegions)
      maskScale: { sx, sy },
      brightColumns: collectBrightColumns(px, stride, channels, width, height),
    };
  } catch {
    return null;
  }
}

/** For each mask column, the first and last painted row (or -1 when the column has no paint). */
function collectBrightColumns(px, stride, channels, width, height) {
  const cols = new Int32Array(width * 2).fill(-1);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    for (let x = 0; x < width; x += 1) {
      const i = row + x * channels;
      let bright = 0;
      for (let ch = 0; ch < Math.min(channels, 3); ch += 1) bright = Math.max(bright, px[i + ch]);
      if (bright < 40) continue;
      const top = cols[x * 2];
      if (top < 0) cols[x * 2] = y;
      cols[x * 2 + 1] = y;
    }
  }
  return cols;
}

/**
 * LaMa works on a 256px square. One wide box that spans several objects shrinks each to a blur, so strokes
 * are split where there is a horizontal gap wider than `gap` mask pixels; each part becomes its own box.
 * Returns boxes in source-image pixels. Always returns at least one box.
 */
export function splitPaintedRegions(bbox, { gap = 24, maxBoxes = 4, pad = 12 } = {}) {
  const one = () => [{ x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height }];
  if (!bbox || !bbox.brightColumns || !bbox.maskScale) return bbox ? one() : [];
  const { sx, sy } = bbox.maskScale;
  const cols = bbox.brightColumns;
  const width = cols.length / 2;
  const groups = [];
  let start = -1;
  let last = -1;
  for (let x = 0; x < width; x += 1) {
    const painted = cols[x * 2] >= 0;
    if (painted) {
      if (start < 0 || x - last > gap) {
        if (start >= 0) groups.push([start, last]);
        start = x;
      }
      last = x;
    }
  }
  if (start >= 0) groups.push([start, last]);
  if (groups.length <= 1) return one();
  const use = groups.length > maxBoxes ? [groups[0], groups[groups.length - 1]].map((g, i, a) => (i === 0 ? [g[0], a[1][0] - gap - 1] : g)) : groups;
  const boxes = [];
  for (const [gx0, gx1] of use) {
    let minY = -1;
    let maxY = -1;
    for (let x = gx0; x <= gx1; x += 1) {
      if (cols[x * 2] < 0) continue;
      if (minY < 0 || cols[x * 2] < minY) minY = cols[x * 2];
      if (cols[x * 2 + 1] > maxY) maxY = cols[x * 2 + 1];
    }
    if (minY < 0) continue;
    boxes.push({
      x: Math.floor(gx0 * sx) - pad,
      y: Math.floor(minY * sy) - pad,
      width: Math.ceil((gx1 - gx0 + 1) * sx) + pad * 2,
      height: Math.ceil((maxY - minY + 1) * sy) + pad * 2,
    });
  }
  return boxes.length ? boxes : one();
}
/**
 * Pure-Buffer image dimension parser for PNG, JPEG, GIF, and WebP (zero external deps).
 */
export function probeImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segLen;
    }
  }
  return null;
}

/**
 * Compute a multiple-of-16 video resolution matching an input image's aspect ratio while preserving VRAM pixel budget.
 */
export function computeMatchedVideoResolution(imgW, imgH, curW = 832, curH = 480) {
  const iw = Number(imgW);
  const ih = Number(imgH);
  if (!Number.isFinite(iw) || !Number.isFinite(ih) || iw <= 0 || ih <= 0) return null;
  const cw = Math.max(320, Number(curW) || 832);
  const ch = Math.max(320, Number(curH) || 480);
  const imgRatio = Math.max(0.45, Math.min(2.2, iw / ih));
  const curRatio = cw / ch;
  if (Math.abs(imgRatio - curRatio) <= 0.22) return null;
  const area = Math.max(300000, Math.min(921600, cw * ch));
  const round16 = (v) => Math.max(320, Math.min(1280, Math.round(v / 16) * 16));
  return {
    width: round16(Math.sqrt(area * imgRatio)),
    height: round16(Math.sqrt(area / imgRatio)),
  };
}

/**
 * Compute a fast-render 16-aligned resolution (~384x576 pixel budget) preserving aspect ratio
 * for "Fast Render + Auto 2x Upscale" mode (~2.2-2.8x faster video attention, then 2x upscaled to ~768x1152).
 */
export function computeFastUpscaleVideoResolution(width = 480, height = 832) {
  const w = Math.max(256, Number(width) || 480);
  const h = Math.max(256, Number(height) || 832);
  const ratio = Math.max(0.45, Math.min(2.2, w / h));
  const targetArea = 384 * 576; // 221,184 px (~47% of 528x800 -> ~2.5x faster 3D attention)
  const round16 = (v) => Math.max(288, Math.min(768, Math.round(v / 16) * 16));
  return {
    width: round16(Math.sqrt(targetArea * ratio)),
    height: round16(Math.sqrt(targetArea / ratio)),
  };
}

const CHAINABLE_VIDEO_FAMILIES = new Set(['wan_video', 'wan22_moe_video', 'ltx_video']);
const BRIDGEABLE_VIDEO_FAMILIES = new Set(['wan_video', 'wan22_moe_video']);

function clampVideoSegments(raw) {
  const n = Math.round(Number(raw) || 1);
  return Math.max(1, Math.min(20, Number.isFinite(n) ? n : 1));
}

function normalizeVideoKeyframes(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out = [];
  for (const item of raw.slice(0, 20)) {
    const rawImg = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? (item.image || item.filename || item.imageFilename || '') : '');
    const cleanImg = String(rawImg || '').trim().replace(/\\/g, '/');
    if (!cleanImg || cleanImg.includes('..') || cleanImg.startsWith('/') || /^[a-zA-Z]:/.test(cleanImg)) continue;
    out.push({
      image: cleanImg,
      hardCut: Boolean(item && typeof item === 'object' && item.hardCut === true),
    });
  }
  return out;
}

async function findExeInDir(dirPath, prefixRe) {
  try {
    if (!dirPath) return '';
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (ent && ent.isFile() && prefixRe.test(ent.name)) {
        return path.join(dirPath, ent.name);
      }
    }
  } catch {}
  return '';
}

/**
 * Locate an ffmpeg binary across env override, ComfyUI embedded Python, Python imageio-ffmpeg, or PATH.
 */
export async function findFfmpegBinary(comfyDir = '') {
  const envBin = String(process.env.FFMPEG_PATH || '').trim();
  if (envBin && fs.existsSync(envBin)) return path.resolve(envBin);

  const fileRe = process.platform === 'win32' ? /^ffmpeg.*\.exe$/i : /^ffmpeg/i;
  const candidateDirs = [];
  if (comfyDir) {
    const resolvedComfy = path.resolve(comfyDir);
    candidateDirs.push(
      path.join(path.dirname(resolvedComfy), 'python_embeded', 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries'),
      path.join(resolvedComfy, 'python_embeded', 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries'),
      path.dirname(resolvedComfy),
    );
  }
  if (process.platform === 'win32') {
    candidateDirs.push('D:\\Program Files\\Python311\\Lib\\site-packages\\imageio_ffmpeg\\binaries');
  }
  for (const dir of candidateDirs) {
    const hit = await findExeInDir(dir, fileRe);
    if (hit) return path.resolve(hit);
  }
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 3000, windowsHide: true });
    return 'ffmpeg';
  } catch {
    return '';
  }
}

/**
 * Seamlessly concatenate multiple generated video segments with optional 1-frame overlap trim.
 */
export async function stitchVideoSegments(segmentPaths = [], outPath = '', {
  fps = 16,
  dropOverlapFrame = true,
  dropOverlapFlags = null,
  trimStartFrames = null,
  ffmpegPath = '',
  comfyDir = '',
} = {}) {
  const inputs = Array.isArray(segmentPaths) ? segmentPaths.map((p) => path.resolve(String(p || ''))).filter(Boolean) : [];
  if (inputs.length < 2) {
    throw new Error('至少需要 2 段视频才能执行拼接');
  }
  for (const p of inputs) {
    if (!fs.existsSync(p) || fs.statSync(p).size <= 0) {
      throw new Error(`分段视频文件缺失或为空：${path.basename(p)}`);
    }
  }
  if (!outPath) throw new Error('未指定视频合并输出路径');
  const bin = String(ffmpegPath || '').trim() || await findFfmpegBinary(comfyDir);
  if (!bin) throw new Error('未检测到可用 ffmpeg，无法执行无痕拼接');

  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const targetFps = Math.max(8, Math.min(60, Math.round(Number(fps) || 16)));
  const filterParts = [];
  const concatLabels = [];
  const args = [];

  for (let i = 0; i < inputs.length; i += 1) {
    args.push('-i', inputs[i]);
    const explicitTrim = Array.isArray(trimStartFrames) ? Math.max(0, Math.round(Number(trimStartFrames[i]) || 0)) : 0;
    const shouldDrop = i > 0 && (Array.isArray(dropOverlapFlags) ? Boolean(dropOverlapFlags[i]) : Boolean(dropOverlapFrame));
    const trimCount = explicitTrim > 0 ? explicitTrim : (shouldDrop ? 1 : 0);
    const trimExpr = trimCount > 0 ? `trim=start_frame=${trimCount},` : '';
    filterParts.push(`[${i}:v]${trimExpr}setpts=PTS-STARTPTS[v${i}]`);
    concatLabels.push(`[v${i}]`);
  }
  filterParts.push(`${concatLabels.join('')}concat=n=${inputs.length}:v=1:a=0[vout]`);
  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '[vout]',
    '-r', String(targetFps),
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', '18',
    '-movflags', '+faststart',
    '-y',
    resolvedOut,
  );

  await execFileAsync(bin, args, {
    timeout: 300000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });

  if (!fs.existsSync(resolvedOut) || fs.statSync(resolvedOut).size < 64) {
    throw new Error('ffmpeg 拼接完成但输出视频无效');
  }
  return { ok: true, outPath: resolvedOut, ffmpegPath: bin };
}

/**
 * Smoothly double video framerate (e.g. 16fps -> 32fps) using ffmpeg motion-compensated interpolation
 * with graceful fallback to blend framerate filter.
 */
export async function interpolateVideoFps2x(inPath, outPath, {
  targetFps = 32,
  ffmpegPath = '',
  comfyDir = '',
} = {}) {
  const src = path.resolve(String(inPath || ''));
  const dst = path.resolve(String(outPath || ''));
  if (!src || !fs.existsSync(src)) throw new Error('待补帧视频不存在');
  const bin = String(ffmpegPath || '').trim() || await findFfmpegBinary(comfyDir);
  if (!bin) throw new Error('未检测到可用 ffmpeg，无法执行 2× 丝滑补帧');
  const fpsNum = Math.max(24, Math.min(60, Math.round(Number(targetFps) || 32)));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const runFfmpeg = async (vf) => {
    await execFileAsync(bin, [
      '-i', src,
      '-vf', vf,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-crf', '18',
      '-movflags', '+faststart',
      '-an',
      '-y',
      dst,
    ], { timeout: 240000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  };
  try {
    await runFfmpeg(`minterpolate=fps=${fpsNum}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`);
  } catch {
    await runFfmpeg(`framerate=fps=${fpsNum}`);
  }
  if (!fs.existsSync(dst) || fs.statSync(dst).size < 64) {
    throw new Error('ffmpeg 补帧输出无效');
  }
  return { ok: true, outPath: dst, fps: fpsNum };
}

/**
 * Align a relayed video tail frame's brightness, contrast, and color distribution back toward the
 * opening anchor frame (Reinhard mean/std matching blended at `blend`), preventing cumulative VAE
 * darkening/oversaturation/face-frying over 4~12 continuous relay segments. Fails open to `tailBuf`.
 */
export async function matchTailFrameToAnchor(anchorBuf, tailBuf, {
  comfyDir = '',
  pythonPath = '',
  blend = 0.72,
} = {}) {
  if (!Buffer.isBuffer(anchorBuf) || !Buffer.isBuffer(tailBuf) || anchorBuf.length < 128 || tailBuf.length < 128) {
    return tailBuf;
  }
  const pyBin = String(pythonPath || '').trim()
    || (comfyDir ? detectComfyPython(comfyDir)?.pythonPath : '')
    || '';
  if (!pyBin || !fs.existsSync(pyBin)) return tailBuf;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cm-'));
  const ancPath = path.join(tmpDir, 'anchor.png');
  const tailPath = path.join(tmpDir, 'tail.png');
  const outPath = path.join(tmpDir, 'matched.png');
  const alpha = Math.max(0.1, Math.min(1.0, Number(blend) || 0.72));
  const pyCode = [
    'import sys, numpy as np',
    'from PIL import Image',
    'a = Image.open(sys.argv[1]).convert("RGB")',
    't = Image.open(sys.argv[2]).convert("RGB")',
    'if a.width < 16 or a.height < 16 or t.width < 16 or t.height < 16: sys.exit(0)',
    'a_arr = np.asarray(a, dtype=np.float32)',
    't_arr = np.asarray(t, dtype=np.float32)',
    'a_mean = a_arr.mean(axis=(0, 1), keepdims=True)',
    'a_std = np.maximum(a_arr.std(axis=(0, 1), keepdims=True), 1.0)',
    't_mean = t_arr.mean(axis=(0, 1), keepdims=True)',
    't_std = np.maximum(t_arr.std(axis=(0, 1), keepdims=True), 1.0)',
    'scale = np.clip(a_std / t_std, 0.72, 1.35)',
    'matched = (t_arr - t_mean) * scale + a_mean',
    `alpha = float(${alpha.toFixed(3)})`,
    'out = np.clip(t_arr * (1.0 - alpha) + matched * alpha, 0.0, 255.0).astype(np.uint8)',
    'Image.fromarray(out, "RGB").save(sys.argv[3], "PNG")',
  ].join('\n');
  try {
    fs.writeFileSync(ancPath, anchorBuf);
    fs.writeFileSync(tailPath, tailBuf);
    await execFileAsync(pyBin, ['-c', pyCode, ancPath, tailPath, outPath], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 128) {
      return await fs.promises.readFile(outPath);
    }
    return tailBuf;
  } catch {
    return tailBuf;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Redact physical host paths and secrets from text when returning to remote/relay/co-commander callers.
 */
export function redactHostPathsAndSecrets(text = '', comfyDir = '') {
  let out = String(text ?? '').replace(TOKEN_REDACT_RE, '[REDACTED]');
  if (comfyDir) {
    const escaped = comfyDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '[HOST_COMFY_DIR]');
    const posix = comfyDir.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(posix, 'gi'), '[HOST_COMFY_DIR]');
  }
  out = out.replace(/[A-Za-z]:\\(?:[^\s"'`,;)\]}]+)/g, (m) => `[HOST_PATH]/${path.win32.basename(m)}`);
  return out;
}

const PERM_RANK = ['readonly', 'plan', 'workspace', 'full'];

/**
 * Monotonically intersect room permission mode with an optional override mode
 * so a permissive override can never silently re-enable write/GPU access after
 * the room downgrades to `readonly` or `plan`.
 */
export function restrictPermissionMode(roomMode, overrideMode = '') {
  const rRaw = String(roomMode || '').trim();
  const base = !rRaw ? 'workspace' : (PERM_RANK.includes(rRaw) ? rRaw : 'readonly');
  const oRaw = String(overrideMode || '').trim();
  if (!oRaw) return base;
  if (!PERM_RANK.includes(oRaw)) return 'readonly';
  return PERM_RANK[Math.min(PERM_RANK.indexOf(base), PERM_RANK.indexOf(oRaw))];
}

/**
 * Unified server-side authorization guard shared across HTTP routes, Collab `extraTools`
 * definition exposure, and tool execution (independent of `task-router` `solo` bypass).
 *
 * @param {object} opts
 * @param {object|null} opts.room
 * @param {boolean} opts.isLocal
 * @param {string} opts.viewerRole
 * @param {object|null} opts.triggeredBy
 * @param {string} opts.permissionMode
 * @param {'read'|'mutate_workflow'|'manage_lora_meta'|'import_lora'|'run_gpu'|'config'|'trust_untrusted_nodes'} opts.actionType
 * @param {'http'|'collab'} opts.source
 */
export function authorizeComfyAccess({
  room = null,
  isLocal = false,
  viewerRole = 'owner',
  triggeredBy = null,
  permissionMode = 'workspace',
  actionType = 'read',
  source = 'http',
} = {}) {
  const act = String(actionType || 'read');
  const isCoRole = viewerRole === 'co-commander' || triggeredBy?.role === 'co-commander';
  const isRelayTriggered = triggeredBy?.source === 'relay';

  if (isCoRole) {
    return { ok: false, status: 403, error: '安全限制：好友副指挥无权访问宿主机 ComfyUI 创作工作流能力' };
  }

  if (source === 'collab') {
    if (room?.comfyStudioEnabled !== true) {
      return { ok: false, status: 403, error: '当前协作室未开启 ComfyUI 创作工具授权（需房间显式启用 comfyStudioEnabled）' };
    }
    if (isLocal !== true || isRelayTriggered) {
      return { ok: false, status: 403, error: '安全限制：仅宿主机本地执行环境可调用 ComfyUI 创作工具' };
    }
    if (act === 'trust_untrusted_nodes') {
      return { ok: false, status: 403, error: '安全限制：AI 不得自行信任外部未审核自定义节点，请由机主在本机创作台手动确认' };
    }
    if (act === 'runtime' || act === 'download') {
      return { ok: false, status: 403, error: '安全限制：禁止通过对话/协作工具控制 ComfyUI 启停或触发大模型下载，请由机主在本机创作台操作' };
    }
    if ((permissionMode === 'readonly' || permissionMode === 'plan') && act !== 'read') {
      return { ok: false, status: 403, error: '当前协作室为只读/规划审阅权限，禁止修改工作流、导入 LoRA 或触发 GPU 生成' };
    }
    return { ok: true };
  }

  // HTTP route access checks: remote/proxied requests are strictly read-only and redacted.
  if (['config', 'import_lora', 'run_gpu', 'trust_untrusted_nodes', 'mutate_workflow', 'manage_lora_meta', 'runtime', 'download', 'polisher'].includes(act) && isLocal !== true) {
    return { ok: false, status: 403, error: '安全限制：仅允许在本机端修改 ComfyUI 配置/工作流、控制托管进程、下载模型、使用本地润色、导入本机 LoRA、信任节点或启动 GPU 生成' };
  }
  return { ok: true };
}

function redactDeep(value, comfyDir = '') {
  if (typeof value === 'string') return redactHostPathsAndSecrets(value, comfyDir);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, comfyDir));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, comfyDir);
    }
    return out;
  }
  return value;
}

function sanitizeConfigForViewer(cfg, isLocal) {
  const base = {
    comfyUrl: cfg.comfyUrl,
    comfyDirConfigured: Boolean(cfg.comfyDir),
    comfyDir: isLocal ? cfg.comfyDir : (cfg.comfyDir ? '[HOST_COMFY_DIR]' : ''),
    comfyModelsDir: isLocal ? (cfg.comfyModelsDir || '') : (cfg.comfyModelsDir ? '[HOST_MODELS_DIR]' : ''),
    comfyPythonPath: isLocal ? (cfg.comfyPythonPath || '') : (cfg.comfyPythonPath ? '[HOST_PYTHON]' : ''),
    workspaceDirConfigured: Boolean(cfg.workspaceDir),
    workspaceConfirmed: Boolean(cfg.workspaceConfirmed),
    workspaceDir: isLocal ? (cfg.workspaceDir || '') : (cfg.workspaceDir ? '[HOST_WORKSPACE_DIR]' : ''),
    autoFreeVramBeforeRun: cfg.autoFreeVramBeforeRun === true,
    autoReviewAfterGenerate: cfg.autoReviewAfterGenerate !== false,
    autoAdaptOnImport: cfg.autoAdaptOnImport !== false,
    autoStartComfy: cfg.autoStartComfy === true,
    idlePolicy: ['none', 'free_vram', 'stop_managed'].includes(cfg.idlePolicy) ? cfg.idlePolicy : 'none',
    idleTimeoutSec: Math.max(60, Math.min(7200, Number(cfg.idleTimeoutSec) || 600)),
    downloadMirror: cfg.downloadMirror === 'huggingface' ? 'huggingface' : 'hf-mirror',
    civitaiApiKeyConfigured: Boolean(cfg.civitaiApiKey),
    activeComfyProfileId: String(cfg.activeComfyProfileId || 'default'),
    configRevision: Number(cfg.configRevision) || 1,
    comfyProfiles: sanitizeProfilesForViewer(cfg.comfyProfiles, cfg.activeComfyProfileId, isLocal),
    comfyLaunchSageAttention: cfg.comfyLaunchSageAttention === true,
    comfyLaunchFastFp16: cfg.comfyLaunchFastFp16 === true,
    comfyLaunchFastFp8: cfg.comfyLaunchFastFp8 === true,
    polisherDevice: ['cpu', 'gpu', 'ollama'].includes(cfg.polisherDevice) ? cfg.polisherDevice : 'cpu',
    polisherLlamaPath: isLocal ? (cfg.polisherLlamaPath || '') : (cfg.polisherLlamaPath ? '[HOST_LLAMA_BIN]' : ''),
    polisherModelPath: isLocal ? (cfg.polisherModelPath || '') : (cfg.polisherModelPath ? '[HOST_POLISHER_MODEL]' : ''),
    polisherOllamaUrl: cfg.polisherOllamaUrl || 'http://127.0.0.1:11434',
    polisherOllamaModel: cfg.polisherOllamaModel || '',
    polisherAutoClose: cfg.polisherAutoClose !== false,
  };
  return base;
}

const activeWorkflowPrompts = new WeakMap();
export function sanitizeWorkflowForViewer(wf, { isLocal = true, comfyDir = '' } = {}) {
  if (!wf) return null;
  const rawStages = summarizeGraphStages(wf.graph || wf.rawGraph || {});
  const rawGraph = wf.graph || wf.rawGraph || {};
  const copy = {
    id: wf.id,
    ownerId: wf.ownerId,
    revision: getWorkflowRevision(wf),
    mode: wf.mode,
    presetId: wf.presetId || '',
    kind: wf.kind || 'image',
    loaderFamily: wf.loaderFamily || 'anima',
    name: wf.name,
    description: isLocal ? (wf.description || '') : redactHostPathsAndSecrets(wf.description || '', comfyDir),
    vramTier: wf.vramTier || 'mid_vram',
    baseModels: isLocal ? (wf.baseModels || {}) : redactDeep(wf.baseModels || {}, comfyDir),
    params: isLocal ? { ...wf.params, ...activeWorkflowPrompts.get(wf) }
      : redactDeep({ ...wf.params, ...activeWorkflowPrompts.get(wf) }, comfyDir),
    loras: Array.isArray(wf.loras) ? (isLocal ? wf.loras : redactDeep(wf.loras, comfyDir)) : [],
    allowUntrustedNodes: Boolean(wf.allowUntrustedNodes),
    stages: isLocal ? rawStages : redactDeep(rawStages, comfyDir),
    graph: isLocal ? rawGraph : redactDeep(rawGraph, comfyDir),
    lastValidation: isLocal ? (wf.lastValidation || null) : redactDeep(wf.lastValidation || null, comfyDir),
    createdAt: wf.createdAt,
    updatedAt: wf.updatedAt,
  };
  return copy;
}

export function roomWorkflowIds(room) {
  const out = [];
  const seen = new Set();
  const add = (val) => {
    const s = String(val || '').trim().slice(0, 80);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  if (Array.isArray(room?.comfyWorkflowIds)) {
    for (const id of room.comfyWorkflowIds) add(id);
  }
  add(room?.comfyWorkflowId);
  return out;
}

export function roomWorkflowBindingKey(room) {
  return roomWorkflowIds(room).slice().sort().join(',');
}

export function sanitizeJobForViewer(job, { isLocal = true, comfyDir = '' } = {}) {
  if (!job) return null;
  const deg = Array.isArray(job.degradationHistory) ? job.degradationHistory : [];
  return {
    id: job.id,
    workflowId: job.workflowId,
    workflowName: job.workflowName,
    kind: job.kind || 'image',
    status: job.status,
    progress: isLocal
      ? (job.progress || { value: 0, max: 0, percent: 0, node: '', nodeTitle: '' })
      : redactDeep(job.progress || { value: 0, max: 0, percent: 0, node: '', nodeTitle: '' }, comfyDir),
    previewDataUrl: job.status === 'running' ? (job.previewDataUrl || '') : '',
    attempt: job.attempt || 1,
    maxAttempts: job.maxAttempts || 3,
    batchTotal: Math.max(1, Number(job.batchTotal) || 1),
    batchCompleted: Math.max(0, Number(job.batchCompleted) || 0),
    batchCurrent: Math.max(0, Number(job.batchCurrent) || 0),
    videoSegmentTotal: Math.max(1, Number(job.videoSegmentTotal) || 1),
    videoSegmentCurrent: Math.max(0, Number(job.videoSegmentCurrent) || 0),
    fastDraft: Boolean(job.fastDraft),
    stableBestOf: Boolean(job.stableBestOf),
    stableReview: job.stableReview || null,
    completedNodes: Array.isArray(job.completedNodes) ? job.completedNodes.map(String) : [],
    currentSeed: Number.isFinite(Number(job.currentSeed)) ? Number(job.currentSeed) : null,
    degradationHistory: isLocal ? deg : redactDeep(deg, comfyDir),
    outputs: Array.isArray(job.outputs) ? job.outputs.filter((o) => o && !o.trashed) : [],
    trashedOutputsCount: Array.isArray(job.outputs) ? job.outputs.filter((o) => o && o.trashed).length : 0,
    matchedCharacters: Array.isArray(job.matchedCharacters) ? job.matchedCharacters.slice(0, 12) : [],
    matchedCharacterDetails: Array.isArray(job.matchedCharacterDetails) ? job.matchedCharacterDetails.slice(0, 12) : [],
    review: job.review && typeof job.review === 'object' ? { status: String(job.review.status || ''), verdict: String(job.review.verdict || ''), summary: String(job.review.summary || '').slice(0, 300), issues: Array.isArray(job.review.issues) ? job.review.issues.slice(0, 6) : [], startedAt: Number(job.review.startedAt) || 0, finishedAt: Number(job.review.finishedAt) || 0 } : null,
    comicMeta: job.comicMeta || null,
    skippedCharacters: Array.isArray(job.skippedCharacters) ? job.skippedCharacters : [],
    familyMismatch: Array.isArray(job.familyMismatch) ? job.familyMismatch : [],
    error: isLocal ? (job.error || '') : redactHostPathsAndSecrets(job.error || '', comfyDir),
    vramEstimate: job.vramEstimate || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt || 0,
    finishedAt: job.finishedAt || 0,
  };
}

/**
 * Create the ComfyUI Creative Studio manager instance.
 */
export function createComfyStudioManager({
  dataDir,
  comfyClientFactory = (baseUrl) => createComfyClient({ baseUrl }),
  hardwareProfiler = probeLocalHardware,
  detectComfyDirFn = detectDefaultComfyDir,
  listKnowledgeRooms = () => [],
  resolveWorkflowRoom = null,mobileRoom=null,mobileOrigin="",mobileSync=null,
  cliBridge = null,
  statfsFn = (p) => fs.promises.statfs(p),
  mirrorOutputMaxBytes = MIRROR_OUTPUT_MAX_BYTES,
  stitchVideosFn = null,
  processManagerOptions = null,
  downloaderOptions = null,
  polisherOptions = null,
  defaultExportDir = '',
} = {}) {
  const effectiveMirrorMaxBytes = Math.max(100, Number(mirrorOutputMaxBytes) || MIRROR_OUTPUT_MAX_BYTES);
  const rootDir = path.join(dataDir, 'comfy-studio');
  const configFile = path.join(rootDir, 'config.json');
  const workflowsFile = path.join(rootDir, 'workflows.json');
  const jobsFile = path.join(rootDir, 'jobs.json');
  const directorRunsFile = path.join(rootDir, 'director-runs.json');
  const exportRecordsFile = path.join(rootDir, 'export-records.json');
  const outputsRoot = path.join(rootDir, 'outputs');
  const workspacesRoot = path.join(rootDir, 'workspaces');

  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(outputsRoot, { recursive: true });
  fs.mkdirSync(workspacesRoot, { recursive: true });

  const defaultDir = detectComfyDirFn();
  const savedConfig = readJsonSafe(configFile, {});
  const config = {
    comfyUrl: (() => {
      try {
        return validateComfyUrl(savedConfig?.comfyUrl || 'http://127.0.0.1:8188');
      } catch {
        return 'http://127.0.0.1:8188';
      }
    })(),
    comfyDir: typeof savedConfig?.comfyDir === 'string' && savedConfig.comfyDir.trim()
      ? savedConfig.comfyDir.trim()
      : defaultDir,
    comfyModelsDir: typeof savedConfig?.comfyModelsDir === 'string' ? savedConfig.comfyModelsDir.trim() : '',
    comfyPythonPath: typeof savedConfig?.comfyPythonPath === 'string' ? savedConfig.comfyPythonPath.trim() : '',
    workspaceDir: typeof savedConfig?.workspaceDir === 'string' ? savedConfig.workspaceDir.trim() : '',
    workspaceConfirmed: savedConfig?.workspaceConfirmed === true
      && typeof savedConfig?.workspaceDir === 'string'
      && Boolean(savedConfig.workspaceDir.trim()),
    autoFreeVramBeforeRun: savedConfig?.autoFreeVramBeforeRun === true,
    autoReviewAfterGenerate: savedConfig?.autoReviewAfterGenerate !== false,
    autoAdaptOnImport: savedConfig?.autoAdaptOnImport !== false,
    autoStartComfy: savedConfig?.autoStartComfy === true,
    idlePolicy: ['none', 'free_vram', 'stop_managed'].includes(savedConfig?.idlePolicy) ? savedConfig.idlePolicy : 'none',
    idleTimeoutSec: Math.max(60, Math.min(7200, Number(savedConfig?.idleTimeoutSec) || 600)),
    downloadMirror: savedConfig?.downloadMirror === 'huggingface' ? 'huggingface' : 'hf-mirror',
    civitaiApiKey: typeof savedConfig?.civitaiApiKey === 'string' ? savedConfig.civitaiApiKey.trim() : '',
    comfyProfiles: Array.isArray(savedConfig?.comfyProfiles) ? savedConfig.comfyProfiles : [],
    activeComfyProfileId: typeof savedConfig?.activeComfyProfileId === 'string' ? savedConfig.activeComfyProfileId.trim() : '',
    configRevision: Number.isInteger(savedConfig?.configRevision) && savedConfig.configRevision > 0 ? savedConfig.configRevision : 1,
    disabledStudioExtensions: Array.isArray(savedConfig?.disabledStudioExtensions)
      ? savedConfig.disabledStudioExtensions.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : [],
    comfyLaunchSageAttention: savedConfig?.comfyLaunchSageAttention === true,
    comfyLaunchFastFp16: savedConfig?.comfyLaunchFastFp16 === true,
    comfyLaunchFastFp8: savedConfig?.comfyLaunchFastFp8 === true,
    polisherDevice: ['cpu', 'gpu', 'ollama'].includes(savedConfig?.polisherDevice) ? savedConfig.polisherDevice : 'cpu',
    // SMART-REFINE：审图用的看图模型（默认本地 Gemma :18088）。只接受回环地址。
    refineVisionUrl: /^http:\/\/127\.0\.0\.1:\d+$/.test(String(savedConfig?.refineVisionUrl || '')) ? savedConfig.refineVisionUrl : DEFAULT_VISION_URL,
    refineVisionModel: typeof savedConfig?.refineVisionModel === 'string' && savedConfig.refineVisionModel.trim() ? savedConfig.refineVisionModel.trim() : DEFAULT_VISION_MODEL,
    polisherLlamaPath: typeof savedConfig?.polisherLlamaPath === 'string' ? savedConfig.polisherLlamaPath.trim() : '',
    polisherModelPath: typeof savedConfig?.polisherModelPath === 'string' ? savedConfig.polisherModelPath.trim() : '',
    polisherOllamaUrl: (() => {
      const c = validateLoopbackOllamaUrl(savedConfig?.polisherOllamaUrl || '');
      return c.ok ? c.value : 'http://127.0.0.1:11434';
    })(),
    polisherOllamaModel: typeof savedConfig?.polisherOllamaModel === 'string' ? savedConfig.polisherOllamaModel.trim() : '',
    polisherAutoClose: savedConfig?.polisherAutoClose !== false,
  };
  if (!fs.existsSync(configFile)) atomicWriteJson(configFile, config);

  let workflows = readJsonSafe(workflowsFile, []);
  if (!Array.isArray(workflows)) workflows = [];
  for (const w of workflows) {
    if (w && typeof w === 'object') w.revision = getWorkflowRevision(w);
  }

  let jobs = readJsonSafe(jobsFile, []);
  if (!Array.isArray(jobs)) jobs = [];
  // Any previously running/queued jobs on disk were interrupted by server restart.
  let repairedInterrupted = false;
  for (const j of jobs) {
    if (j && (j.status === 'running' || j.status === 'queued')) {
      j.status = 'failed';
      j.error = '服务已重启，之前排队或运行中的任务已中断';
      j.finishedAt = Date.now();
      repairedInterrupted = true;
    }
  }
  if (repairedInterrupted) atomicWriteJson(jobsFile, jobs.slice(-500));

  const gatewayOwner=String(process.env.QQA_LOCAL_WEB_OWNER||'');
  const gatewayOrigin=(()=>{try{
    const u=new URL(process.env.QQA_PUBLIC_URL);
    return u.protocol==='https:' && process.env.QQA_LOCAL_WEB_BRIDGE==='1' ? u.origin : '';
  }catch{return ''}})();
  const devicesFile=path.join(rootDir,'paired-devices.json');
    // 2026-12-22 云端多模态看图：把成品图作为附件交给协作室 AI 自己看；以及供工作台显示的评审状态写入。
  async function getJobOutputAttachment(ownerId, jobId) {
    const job = findOwnerJob(ownerId, jobId);
    if (!job?.outputs?.length) return null;
    const out = job.outputs.find((o) => o.kind !== 'video') || job.outputs[0];
    const filePath = path.join(outputsRoot, safeOwnerSlug(ownerId), path.basename(String(out.filename || '')));
    const data = await fs.promises.readFile(filePath,'base64').catch(()=>null);
    if (!data) return null;
    return {
      name: path.basename(filePath),
      data,
      positive: String(out.positive || ''),
      negative: String(out.negative || ''),
      matchedCharacterDetails: Array.isArray(job.matchedCharacterDetails) ? job.matchedCharacterDetails.slice(0, 12) : [],
    };
  }
  // 2026-12-23：给协作室规划器用的 LoRA 元数据（含外观），用于「漏写触发词时自动补齐」
  function listLoraMetaForPlanner() {
    try {
      const metaMap = readLoraMetaMap(dataDir);
      return Object.entries(metaMap).map(([name, m]) => ({ name, triggerWords: String(m.triggerWords || '').trim(), appearance: String(m.appearance || '').trim(), category: m.category, aliases: String(m.aliases || '').trim() }));
    } catch { return []; }
  }
  function listRecentCompletedJobs(ownerId, { limit = 1, since = 0 } = {}) {
    return jobs
      .filter((j) => j && String(j.ownerId) === String(ownerId) && j.status === 'completed' && (j.outputs || []).some((o) => o && !o.trashed) && Number(j.finishedAt || j.createdAt || 0) >= since)
      .sort((a, b) => Number(b.finishedAt || b.createdAt || 0) - Number(a.finishedAt || a.createdAt || 0))
      .slice(0, limit);
  }
  function trashOutputs(ownerId, filenames = [], { reason = 'ai_review_failed' } = {}) {
    const want = new Set((Array.isArray(filenames) ? filenames : [filenames]).map((f) => path.basename(String(f || '').trim())).filter(Boolean));
    if (!want.size) return { ok: true, count: 0, trashed: [] };
    const trashed = [];
    const now = Date.now();
    for (const j of jobs) {
      if (!j || String(j.ownerId) !== String(ownerId) || !Array.isArray(j.outputs)) continue;
      for (const o of j.outputs) {
        if (!o || o.trashed) continue;
        const fn = path.basename(String(o.filename || ''));
        if (want.has(fn)) {
          o.trashed = true;
          o.trashedAt = now;
          o.trashReason = String(reason || 'ai_review_failed').slice(0, 120);
          trashed.push(fn);
        }
      }
    }
    if (trashed.length) saveJobs();
    return { ok: true, count: trashed.length, trashed };
  }
  function restoreOutputs(ownerId, filenames = []) {
    const want = new Set((Array.isArray(filenames) ? filenames : [filenames]).map((f) => path.basename(String(f || '').trim())).filter(Boolean));
    if (!want.size) return { ok: true, count: 0, restored: [] };
    const restored = [];
    for (const j of jobs) {
      if (!j || String(j.ownerId) !== String(ownerId) || !Array.isArray(j.outputs)) continue;
      for (const o of j.outputs) {
        if (!o || !o.trashed) continue;
        const fn = path.basename(String(o.filename || ''));
        if (want.has(fn)) {
          delete o.trashed;
          delete o.trashedAt;
          delete o.trashReason;
          restored.push(fn);
        }
      }
    }
    if (restored.length) saveJobs();
    return { ok: true, count: restored.length, restored };
  }
  function listTrashedOutputs(ownerId, { limit = 60 } = {}) {
    const out = [];
    for (const j of jobs) {
      if (!j || String(j.ownerId) !== String(ownerId) || !Array.isArray(j.outputs)) continue;
      for (const o of j.outputs) {
        if (!o || !o.trashed) continue;
        out.push({
          jobId: j.id,
          workflowId: j.workflowId,
          workflowName: j.workflowName,
          filename: o.filename,
          url: o.url,
          kind: o.kind || j.kind || 'image',
          trashedAt: o.trashedAt || 0,
          trashReason: o.trashReason || '',
          positive: o.positive || '',
        });
      }
    }
    return out.sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0)).slice(0, limit);
  }
  function setJobReviewStatus(ownerId, jobId, patch) {
    const job = findOwnerJob(ownerId, jobId);
    if (!job) return false;
    job.review = { ...(job.review || {}), ...patch };
    saveJobs();
    return true;
  }

  // 2026-12-22 协作室「看图评审」：等任务完成 → 读成品 → 本地视觉模型对照原话/提示词评审，返回结构化问题与修正建议。
  async function reviewJobOutput(ownerId, jobId, userRequest = '') {
    const job = findOwnerJob(ownerId, jobId);
    if (!job) throw Object.assign(new Error('任务不存在'), { status: 404 });
    // 2026-12-22 工作台显示看图进度：等待出图 → 看图中 → 完成/失败
    const setReview = (patch) => { try { job.review = { ...(job.review || {}), ...patch }; saveJobs(); } catch {} };
    setReview({ status: 'waiting_output', startedAt: Date.now() });
    try {
      const done = await waitForJob(ownerId, jobId, { timeoutMs: 20 * 60 * 1000 });
      if (done?.status !== 'completed' || !done.outputs?.length) {
        setReview({ status: 'unavailable', verdict: 'no_output', summary: `出图未完成（${done?.status || '未知'}），无法评审`, finishedAt: Date.now() });
        return { ok: false, verdict: 'no_output', summary_zh: `出图未完成（${done?.status || '未知'}），无法评审`, issues: [], fix: {} };
      }
      const out = done.outputs[0];
      const filePath = path.join(outputsRoot, safeOwnerSlug(ownerId), path.basename(String(out.filename || '')));
      if (!fs.existsSync(filePath)) {
        setReview({ status: 'unavailable', verdict: 'no_output', summary: '成品文件不存在，无法评审', finishedAt: Date.now() });
        return { ok: false, verdict: 'no_output', summary_zh: '成品文件不存在，无法评审', issues: [], fix: {} };
      }
      const mime = detectImageDataUrlMime(filePath);
      const imageDataUrl = `data:${mime};base64,${await fs.promises.readFile(filePath,'base64')}`;
      setReview({ status: 'running' });
      const env = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
      const requestedDevice = ['cpu', 'gpu', 'ollama'].includes(config.polisherDevice) ? config.polisherDevice : 'cpu';
      const review = await promptPolisher.reviewGeneratedImage({
        imageDataUrl,
        positive: String(out.positive || job.overrides?.positive || ''),
        negative: String(out.negative || job.overrides?.negative || ''),
        userRequest: String(userRequest || '').slice(0, 1500),
        device: requestedDevice,
        llamaServerPath: env.llamaServerPath,
        modelPath: env.defaultModelPath,
        ollamaUrl: config.polisherOllamaUrl || 'http://127.0.0.1:11434',
        ollamaModel: config.polisherOllamaModel || '',
        autoCloseAfterPolish: config.polisherAutoClose !== false,
        timeoutMs: 240000,
      });
      setReview({ status: review.ok === false ? 'unavailable' : 'done', verdict: String(review.verdict || ''), summary: String(review.summary_zh || ''), issues: Array.isArray(review.issues) ? review.issues : [], finishedAt: Date.now() });
      return { ...review, jobId, filename: out.filename };
    } catch (err) {
      setReview({ status: 'unavailable', verdict: 'error', summary: `看图评审异常：${err?.message || '未知错误'}`, finishedAt: Date.now() });
      throw err;
    }
  }

async function polishForStudio(ownerId,wf,input) {
        const env = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
        const requestedDevice = ['cpu', 'gpu', 'ollama'].includes(input?.device)
          ? input.device
          : (config.polisherDevice || 'cpu');
        let effectiveModelPath = env.defaultModelPath;
        if (typeof input?.modelPath === 'string' && input.modelPath.trim()) {
          const chk = validatePolisherModelPath(input.modelPath);
          if (!chk.ok) throw Object.assign(Error(chk.error),{status:400});
          effectiveModelPath = chk.value;
        }
        const turn = resolvePolisherTurn({
          userPrompt: input?.prompt,
          currentPositive: input?.useCurrentPositive === true ? wf?.params?.positive : '',
          history: input?.history,
        });
        const loraCtx = wf
          ? resolveWorkflowLoraContext({
              workflow: wf,
              dataDir,
              comfyDir: config.comfyDir,
              userPrompt: turn.userPrompt,
              currentPositive: turn.currentPositive,
              previousPositive: turn.history.at(-1)?.positive || '',
            })
          : { activeLoras: [], matchedCharacters: [], skippedCharacters: [], unmountedHints: [] };
        // 2026-12-18：把这一轮润色的输入输出记到本机文件（成功和失败都记），方便之后分析多轮对话的表现。
        const polishLogTurn = beginPolisherLogTurn({ dataDir, ownerId, workflow: wf, input });
        let polishRes;
        try {
          if(typeof input.complete==='function'){
            const started=Date.now();
            const msgs=buildPolisherMessages({...turn,workflow:wf,loraContexts:loraCtx.activeLoras});
            const raw=await input.complete(msgs);
            polishRes=parsePolisherOutput(raw,wf.params?.negative||'');
            polishRes.positive=ensureLoraTriggersInPositive(stripForeignCharacterTags(polishRes.positive,loraCtx.activeLoras,turn.userPrompt),loraCtx.activeLoras,turn.userPrompt);
            polishRes.elapsedMs=Date.now()-started;
          }else polishRes = await promptPolisher.polishPrompt({
          ...turn,
          workflow: wf,
          styleHint: String(input?.styleHint || ''),
          loraContexts: loraCtx.activeLoras,
          device: requestedDevice,
          llamaServerPath: env.llamaServerPath,
          modelPath: effectiveModelPath,
          ollamaUrl: typeof input?.ollamaUrl === 'string' ? input.ollamaUrl : config.polisherOllamaUrl,
          ollamaModel: typeof input?.ollamaModel === 'string' ? input.ollamaModel : config.polisherOllamaModel,
          autoCloseAfterPolish: input?.autoCloseAfterPolish !== false && config.polisherAutoClose !== false,
          });
        } catch (polishErr) {
          polishLogTurn.failure(polishErr);
          throw polishErr;
        }
        polishLogTurn.success(polishRes);
        const effectivePolisherNeg = reconcileNegativeWithPrompt({
          existingNegative: '',
          polishedNegative: polishRes.negative || '',
          userPrompt: String(input?.prompt || ''),
          positive: polishRes.positive || '',
          overwriteNegative: true,
        });
        const reconciledNeg = reconcileNegativeWithPrompt({
          existingNegative: wf?.params?.negative || '',
          polishedNegative: effectivePolisherNeg,
          userPrompt: String(input?.prompt || ''),
          positive: polishRes.positive || '',
          overwriteNegative: input?.overwriteNegative === true,
        });
        return {polishRes,effectivePolisherNeg,reconciledNeg,loraCtx};
  }
  let mobileEnv, mobileEnvTime=0;
  function mobileModels(){
    if(!mobileEnv || Date.now()-mobileEnvTime>60000){
      mobileEnv=detectLocalPolisherEnvironment({config,comfyDir:config.comfyDir});
      mobileEnvTime=Date.now();
    }
    const env=mobileEnv;
    return {device:env.device,ready:env.ready,model:env.device==='ollama'?env.ollamaModel:path.basename(env.defaultModelPath||''),
      models:env.device==='ollama'?[]:env.models.map(m=>path.basename(m.path))};
  }
  const deviceHub=createDeviceHub({
    owner:gatewayOwner,origin:mobileOrigin||gatewayOrigin,mobileSync,
    async character(owner,action,input,allowed){
      if(config.disabledStudioExtensions?.includes('local-characters'))throw Object.assign(Error('请在电脑上启用酒馆角色'),{public:true,status:403});
      try{
        if(action==='overview')return characters.overview(owner);
        if(action==='avatar')return await (input.small?characters.smallAvatar(owner,input.id):characters.avatar(owner,input.id));
        if(action==='model')return characters.setModel(owner,input,{remote:true});
        if(action==='detail')return await characters.detail(owner,input.id,input);
        if(action==='community')return await characters.searchCommunity(input);
        if(action==='import'&&input.attach===true)return await characters.attach(owner,input,allowed);
        if(action==='import'&&(input.chubPath||input.communityUrl||input.ctPath))return await characters.importFromChub(owner,input,allowed);
        if(action==='import')return await characters.importPng(owner,{png:input.png,importLore:input.importLore!==false,view:input.view},allowed);
        // The phone can select an existing fleet model but cannot redirect the PC to another endpoint.
        if(action==='translate')return await characters.translate(owner,{id:input.id,text:input.text});
        if(action==='memory')return await characters.memoryOp(owner,input);
        if(action==='saves')return await characters.savesOp(owner,input);
        if(action==='presets')return await characters.presetsOp(owner,input);
        if(action==='chat'&&input.abort===true)return characters.abort(owner,input.id,input.turnId);
        if(action==='chat')return await characters.chat(owner,{
          id:input.id,turnId:input.turnId,
          text:input.text,
          greeting:input.greeting,
          view:input.view,
          undo:input.undo===true,
          regenerate:input.regenerate===true,
          swipe:input.swipe,
          forceZh:input.forceZh===true,
          ...(input.storyGuide!==undefined?{storyGuide:Boolean(input.storyGuide)}:{}),
          ...(typeof input.expectedSessionId==='string'?{expectedSessionId:input.expectedSessionId}:{}),
          ...(input.sessionAction?{sessionAction:input.sessionAction,sessionId:input.sessionId,title:input.title}:{}),
          ...(input.setVariables&&typeof input.setVariables==='object'&&!Array.isArray(input.setVariables)?{setVariables:input.setVariables}:{}),
          ...(input.rawGenerate===true?{rawGenerate:true,messages:input.messages,prompt:input.prompt}:{}),
        },allowed);
      }catch(e){
        if(e instanceof CharacterError&&[400,403,404,409,502,503,504].includes(e.status))throw Object.assign(e,{public:true});
        throw Object.assign(Error('请确认电脑端模型已启动，或在电脑上配置角色的本机模型'),{public:true,status:502});
      }
    },
    save:record=>atomicWriteJson(devicesFile,record||{}),load:()=>readJsonSafe(devicesFile,null),
    ffmpeg:()=>findFfmpegBinary(config.comfyDir),jobs:()=>jobs,workflows:()=>workflows,dir:id=>path.join(outputsRoot,safeOwnerSlug(id)),
    redact:s=>redactHostPathsAndSecrets(s,config.comfyDir),
    online:async()=>Boolean((await comfyClientFactory(config.comfyUrl).health()).online),
    training:()=>{
      if(!trainer.active)return '';
      const j=trainer.getJob(trainer.active.id);
      if(trainer.active.preview)return '生成训练预览中';
      return j.stage==='captioning'?'自动打标 · '+j.caption.done+'/'+j.caption.total:'LoRA 训练 · '+j.train.step+'/'+j.train.totalSteps+' 步';
    },
    room(w){
      const r=mobileRoom?.(gatewayOwner,w.id);
      return r?{name:String(r.name).slice(0,80),model:String(r.model).slice(0,90)}:null;
    },
    conversation(w){return mobileRoom?.(gatewayOwner,w.id)?.recent().map(m=>({...m,text:redactHostPathsAndSecrets(m.text,config.comfyDir)}))||[]},
    models:mobileModels,
    async polish(wf,input){
      if(input.cloud){
        const r=mobileRoom?.(gatewayOwner,wf.id);
        if(!r)throw Error('请检查电脑上的协作室绑定');
        try{
          if(input.chat){await r.complete([],input.prompt,true);return {chat:true}}
          const {polishRes,reconciledNeg}=await polishForStudio(gatewayOwner,wf,{...input,complete:msgs=>r.complete(msgs,input.prompt)});
          return {positive:polishRes.positive,negative:reconciledNeg,elapsed:polishRes.elapsedMs,model:'协作室 · '+r.model};
        }catch(e){throw Error(/quota|额度|429|余额/i.test(e.message)?'协作室模型限流或额度不足，请检查电脑上的服务':'创作室忙、回复格式异常或连接失败，请稍后重试')}
      }
      const info=mobileModels();
      const chosen=input.model?mobileEnv.models.find(m=>path.basename(m.path)===input.model):null;
      if(input.model&&!chosen)throw Error('模型列表已更新，请刷新');
      const {polishRes,reconciledNeg,loraCtx}=await polishForStudio(gatewayOwner,wf,{
        prompt:input.prompt,history:input.history,device:info.device,modelPath:chosen?.path,
        useCurrentPositive:input.useCurrentPositive,overwriteNegative:false,applyToWorkflow:false});
      return {positive:polishRes.positive,negative:reconciledNeg,model:input.model||info.model,elapsed:polishRes.elapsedMs,
        matched:(loraCtx.matchedCharacters||[]).map(c=>String(c.aliases||c.name)).slice(0,10)};
    },
    run:(id,wid,opts)=>{
      if(opts.mobileWorkflow){
        const plan=resolveWorkflowForRun(opts.mobileWorkflow,{overrides:opts.overrides});
        const {workingWf}=plan;
        opts.lorasOverride=workingWf.loras;
        opts.overrides.positive=workingWf.params.positive;
        // 第二轮评审 P1-3：首次过滤剔除的 LoRA 在 enqueueJob 二次过滤时已不在链里，不会再产生 mismatch，
        // 必须把这次的记录带下去，否则用户看到的跳过记录为空。
        opts.priorFamilyMismatch=plan.familyMismatch||[];
        delete opts.mobileWorkflow;
      }
      return enqueueJob(id,wid,opts);
    },cancel:cancelJob,
  });

  const runtimeQueue = [];
  const trainer = new LoraTrainer({
    busy: () => Boolean(queueBusy || runtimeQueue.length || activeJobId),
    comfyDir: () => config.comfyDir,
    comfyModelsDir: () => config.comfyModelsDir,
    install: ({sourcePath,meta}) => {
      const result=importExternalLora({comfyDir:config.comfyDir,extraModelsDir:config.comfyModelsDir,sourcePath,meta,dataDir});
      if(meta.appearance) updateLoraMeta({dataDir,loraName:result.relativePath,...meta});
      invalidateInventoryCaches();
      return result;
    },
    preview: async ({owner,j,name,strength,input}) => {
      const wf=findOwnerWorkflow(owner,input.workflowId);
      if(!wf || wf.kind!=='image'||wf.mode!=='preset'||wf.loaderFamily!=='anima')throw Error('请先选择 Anima 生图预设工作流');
      const seed=Number(input.seed??42);
      if(!Number.isSafeInteger(seed)||seed<0)throw Error('种子无效');
      const positive=j.trigger+', '+String(input.prompt||'portrait, garden, soft sunlight, detailed background').slice(0,2000);
      const previewPlan=resolveWorkflowForRun(wf,{overrides:{positive}});
      // 第三轮评审 P1-1：训练预览此前只取 workingWf，首次过滤的 familyMismatch 被丢掉。
      // 现在用 buildPreviewRunPlan 统一组装 lorasOverride（末尾追加正在训练的 LoRA）并带上首次记录。
      const {lorasOverride,priorFamilyMismatch}=buildPreviewRunPlan({
        workingWf:previewPlan.workingWf,plan:previewPlan,
        excludeLoraNames:(j.train.checkpoints||[]).map(c=>c.installed).filter(Boolean),
        extraLoras:[{name,strengthModel:strength,strengthClip:strength,enabled:true}],
      });
      cachedObjectInfo=null;
      invalidateInventoryCaches();
      const job=await enqueueJob(owner,wf.id,{overrides:{seed,positive,hiresEnabled:false,width:768,height:768},lorasOverride,priorFamilyMismatch,confirmStartComfy:true});
      const result=await waitForJob(owner,job.id,{timeoutMs:600000});
      if(result.status!=='completed'||!result.outputs?.length)throw Error(result.error||'预览未完成');
      return path.join(outputsRoot,safeOwnerSlug(owner),path.basename(result.outputs[0].filename));
    }
  });

  let queueBusy = false;
  let activeAbortController = null;
  let activeJobId = '';
  let activeJobComfyDispatched = false;
  let disposed = false;
  const jobSubscribers = new Map(); // jobId -> Set<res>
  const workflowLocks = new Map(); // workflowId -> Promise chain
  const mirrorQueues = new Map(); // normalized workspace root -> Promise chain
  const inflightEnqueueByReqKey = new Map(); // ownerId::workflowId::clientRequestId -> Promise<job>
  let cachedObjectInfo = null;
  let cachedObjectInfoAt = 0;

  const processManager = createComfyProcessManager({
    dataDir,
    getLaunchHardware: () => cachedHardware || hardwareProfiler({}),
    getConfig: () => config,
    getClient: () => comfyClientFactory(config.comfyUrl),
    isJobQueueBusy: () => queueBusy || runtimeQueue.length > 0,
    ...(processManagerOptions || {}),
  });
  const modelDownloader = createModelDownloader({
    dataDir,
    getComfyDir: () => config.comfyDir,
    getComfyModelsDir: () => config.comfyModelsDir,
    getMirror: () => config.downloadMirror || 'hf-mirror',
    statfsFn,
    onComplete: () => { invalidateInventoryCaches(); },
    ...(downloaderOptions || {}),
  });
  const civitaiClient = createCivitaiClient({
    dataDir,
    getConfig: () => config,
    isEnabled: () => !(config.disabledStudioExtensions || []).includes('civitai-lora-source'),
    onImported: () => {
      invalidateInventoryCaches();
    },
  });
  const systemMonitor = createSystemMonitor();
  const comfyInstaller = createComfyInstaller({
    getHardware: () => cachedHardware,
    onInstalled: async ({ comfyDir }) => {
      if (!comfyDir) return;
      await withConfigLock(() => {
        config.comfyDir = comfyDir;
        config.comfyDirConfigured = true;
        config.configRevision = (Number(config.configRevision) || 1) + 1;
        normalizeConfigWithProfiles(config);
        saveConfig();
      });
      invalidateInventoryCaches();
    },
  });
  const extensionHost = createStudioExtensionHost({
    authorizeComfyAccess,
    getDisabledIds: () => config.disabledStudioExtensions || [],
    updateDisabledIds: async (mutator) => {
      await withConfigLock(() => {
        const nextIds = mutator(config.disabledStudioExtensions || []);
        config.disabledStudioExtensions = Array.isArray(nextIds) ? [...nextIds] : [];
        config.configRevision = (Number(config.configRevision) || 1) + 1;
        saveConfig();
      });
    },
    redactError: (msg, loc) => (loc ? String(msg || '扩展执行失败') : redactHostPathsAndSecrets(msg || '扩展执行失败', config.comfyDir)),
  });

  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'civitai-lora-source',
      name: 'Civitai LoRA 模型源',
      version: '1.0.0',
      description: '在创作台直接搜索 Civitai LoRA、查看预览图与官方触发词，并安全一键导入到本地模型目录。',
      category: 'model-source',
      permissions: ['read_status', 'import_lora'],
      capabilities: ['civitai_lora_search', 'civitai_lora_import'],
    },
    onDisable: async () => {
      for (const job of civitaiClient.listImports()) {
        if (job.status === 'downloading' || job.status === 'verifying') {
          try { civitaiClient.cancelImport(job.id); } catch {}
        }
      }
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/civitai/search',
        actionType: 'read_status',
        localOnly: false,
        allowWhenDisabled: false,
        handler: async ({ url, json }) => {
          const result = await civitaiClient.searchModels({
            query: url.searchParams.get('q') || '',
            baseModel: url.searchParams.get('baseModel') || '',
            sort: url.searchParams.get('sort') || 'Most Downloaded',
            nsfw: url.searchParams.get('nsfw') === '1' || url.searchParams.get('nsfw') === 'true',
            limit: Number(url.searchParams.get('limit') || 12),
            cursor: url.searchParams.get('cursor') || '',
            page: Number(url.searchParams.get('page') || 1),
          });
          json(200, { ok: true, ...result });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/civitai/imports',
        actionType: 'read_status',
        localOnly: false,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          json(200, { ok: true, items: civitaiClient.listImports() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/civitai/import',
        actionType: 'import_lora',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(64 * 1024);
          const job = await civitaiClient.startImport({
            versionId: input?.versionId,
            aliases: input?.aliases || '',
            category: input?.category || '',
            recommendedStrength: input?.recommendedStrength ?? 0.75,
            overwrite: input?.overwrite === true,
          });
          json(202, { ok: true, job });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/civitai/imports/:id/cancel',
        actionType: 'import_lora',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ params, json }) => {
          const job = civitaiClient.cancelImport(params.id);
          json(200, { ok: true, job });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/civitai/translate',
        actionType: 'read_status',
        localOnly: false,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024);
          const text = String(input?.text || '').trim();
          if (!text) { json(400, { ok: false, error: '缺少待翻译文本' }); return; }
          const result = await civitaiClient.translateTextToZh(text);
          json(200, { ok: true, ...result });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/civitai/saved',
        actionType: 'read_status',
        localOnly: false,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          const result = civitaiClient.getSavedLists();
          json(200, { ok: true, ...result });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/civitai/favorite',
        actionType: 'import_lora',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(256 * 1024);
          const result = civitaiClient.toggleFavorite(input?.item || input || {});
          json(200, { ok: true, ...result });
        },
      },
    ],
  });

  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'comfy-multi-profiles',
      name: 'ComfyUI 多实例管理',
      version: '1.0.0',
      description: '保存并一键切换多套 ComfyUI 实例（整合包 / ComfyUI-Desktop / 多端口与独立模型库）。',
      category: 'launcher',
      permissions: ['read_status', 'config'],
      capabilities: ['multi_comfy_profiles'],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/installer/status',
        actionType: 'read_status',
        localOnly: false,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          const st = await comfyInstaller.getStatus();
          json(200, { ok: true, ...st });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/installer/start',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024);
          const job = await comfyInstaller.startInstall({
            installDir: input?.installDir || '',
            variant: input?.variant || 'nvidia',
            mirror: input?.mirror || 'ghproxy',
          });
          json(202, { ok: true, job });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/installer/cancel',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          const job = comfyInstaller.cancelInstall();
          json(200, { ok: true, job });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/profiles',
        actionType: 'read_status',
        localOnly: false,
        allowWhenDisabled: true,
        handler: async ({ isLocal, json }) => {
          normalizeConfigWithProfiles(config);
          json(200, {
            ok: true,
            activeComfyProfileId: config.activeComfyProfileId,
            configRevision: config.configRevision,
            profiles: sanitizeProfilesForViewer(config.comfyProfiles, config.activeComfyProfileId, isLocal),
          });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/profiles',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, isLocal, json }) => {
          const input = await readBody(64 * 1024);
          const saved = await withConfigLock(() => {
            const p = upsertProfileInConfig(config, input, { validatePythonPathFn: validateExplicitPythonPath });
            if (p.id === config.activeComfyProfileId) invalidateEndpointCaches();
            saveConfig();
            return p;
          });
          json(200, {
            ok: true,
            profile: sanitizeProfilesForViewer([saved], config.activeComfyProfileId, isLocal)[0],
            config: sanitizeConfigForViewer(config, isLocal),
          });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/profiles/:id/activate',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ params, isLocal, json }) => {
          const profId = params.id;
          const rtNow = await processManager.getStatus();
          if (queueBusy || runtimeQueue.length > 0 || activeJobId || rtNow.starting || rtNow.stopping) {
            json(409, { ok: false, error: '当前有生成任务运行或 ComfyUI 正在启停中，请完成后再切换实例' });
            return;
          }
          if (civitaiClient.hasActiveImports()) {
            json(409, { ok: false, error: '当前有 Civitai LoRA 正在下载或校验中，请等待完成或取消后再切换实例' });
            return;
          }
          if (rtNow.managedByUs && rtNow.managedProfileId && rtNow.managedProfileId !== profId) {
            json(409, { ok: false, error: '当前实例由本软件托管启动的 ComfyUI 正在运行，请先点顶部「停止」关闭旧实例后再切换' });
            return;
          }
          const active = await withConfigLock(() => {
            const p = activateProfileInConfig(config, profId);
            invalidateEndpointCaches();
            saveConfig();
            return p;
          });
          json(200, {
            ok: true,
            profile: sanitizeProfilesForViewer([active], config.activeComfyProfileId, isLocal)[0],
            config: sanitizeConfigForViewer(config, isLocal),
          });
        },
      },
      {
        method: 'DELETE',
        path: '/api/collab/comfy/profiles/:id',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ params, isLocal, json }) => {
          const rtNow = await processManager.getStatus();
          const removed = await withConfigLock(() => {
            const p = deleteProfileInConfig(config, params.id, { runningManagedProfileId: rtNow.managedByUs ? rtNow.managedProfileId : '' });
            saveConfig();
            return p;
          });
          json(200, {
            ok: true,
            deletedId: removed.id,
            config: sanitizeConfigForViewer(config, isLocal),
          });
        },
      },
    ],
  });

  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'system-health-monitor',
      name: '硬件健康监控',
      version: '1.0.0',
      description: '实时监控本机多卡 GPU 温度、显存、核心负载、功耗、风扇转速与 CPU/内存曲线。',
      category: 'monitor',
      permissions: ['read_status'],
      capabilities: ['system_health_monitor'],
    },
    onDisable: () => {
      systemMonitor.reset();
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/monitor/snapshot',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const snapshot = await systemMonitor.getSnapshot();
          json(200, { ok: true, snapshot });
        },
      },
    ],
  });

  const knowledgeHub = createKnowledgeHub({ dataDir });
  function requireOwnedRoom(ownerId, roomId) {
    if (!roomId || !listKnowledgeRooms(ownerId).some(r=>r.id===roomId)) {
      throw Object.assign(new Error('只能访问本人在本机托管的房间'), {status:403});
    }
  }
  function knowledgeOverview(ownerId) {
    const ov = knowledgeHub.getOverview();
    const rooms = listKnowledgeRooms(ownerId);
    const roomIds = Object.fromEntries(rooms.filter(r=>ov.bindings.roomIds[r.id]).map(r=>[r.id,ov.bindings.roomIds[r.id]]));
    return {...ov,rooms,kbs:ov.kbs.filter(k=>!k.characterOwner || k.characterOwner===ownerId),bindings:{...ov.bindings,roomIds}};
  }
  function requireKbOwner(ownerId,id) {
    if(typeof id!=='string' || !id.trim()) throw Object.assign(new Error('知识库编号无效'),{status:400});
    const kb=knowledgeHub.getOverview().kbs.find(k=>k.id===id.trim());
    if (kb?.characterOwner && kb.characterOwner!==ownerId) throw Object.assign(new Error('无权访问此知识库'),{status:403});
  }
  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'local-knowledge',
      name: '本地私密知识库 (RAG)',
      version: '1.0.0',
      description: '100% 本机离线文本知识库索引与 BM25 检索，严禁云端同步，仅对本机可信模型组注入参考片段。',
      category: 'knowledge',
      permissions: ['read_status', 'config'],
      capabilities: ['local_rag', 'kb_search'],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/kb/overview',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json, ownerId }) => {
          json(200, knowledgeOverview(ownerId));
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/create',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(32 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = knowledgeHub.createKb(input || {});
          json(200, { ...resData, overview: knowledgeOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/update',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(32 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          requireKbOwner(ownerId,input?.id);
          const resData = knowledgeHub.updateKb(input || {});
          json(200, { ...resData, overview: knowledgeOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/delete',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          requireKbOwner(ownerId,input?.id);
          const resData = knowledgeHub.deleteKb(input?.id);
          json(200, { ...resData, overview: knowledgeOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/add-source',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(6 * 1024 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误或超出大小限制' }); return; }
          requireKbOwner(ownerId,input?.kbId);
          const resData = knowledgeHub.addSource(input || {});
          json(200, { ...resData, overview: knowledgeOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/remove-source',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          requireKbOwner(ownerId,input?.kbId);
          const resData = knowledgeHub.removeSource(input || {});
          json(200, { ...resData, overview: knowledgeOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/reindex',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          requireKbOwner(ownerId,input?.kbId || input?.id);
          const resData = await knowledgeHub.reindexKb(input?.kbId || input?.id);
          json(200, { ...resData, overview: knowledgeOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/search',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(32 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          if (input?.targetType === 'room') requireOwnedRoom(ownerId, input.targetId);
          const resData = await knowledgeHub.searchHybrid({...input,ownerId});
          json(200, resData);
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/kb/bindings',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(32 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          if (input?.targetType === 'room') requireOwnedRoom(ownerId, input.targetId);
          knowledgeHub.setBindings(input || {});
          const overview = knowledgeOverview(ownerId);
          json(200, { ok:true, bindings:overview.bindings, overview });
        },
      },
    ],
  });

  const mcpHub = createMcpHub({ dataDir });
  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'local-mcp',
      name: '本地 MCP 工具生态中心',
      version: '1.0.0',
      description: '标准 MCP (stdio/HTTP) 客户端托管、工具显式白名单授权与安全调用。',
      category: 'tools',
      permissions: ['read_status', 'config'],
      capabilities: ['local_mcp', 'mcp_tools'],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/mcp/overview',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => { json(200, mcpHub.getOverview()); },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/mcp/upsert',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = mcpHub.upsertServer(input || {});
          json(200, { ...resData, overview: mcpHub.getOverview() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/mcp/delete',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await mcpHub.deleteServer(input?.id);
          json(200, { ...resData, overview: mcpHub.getOverview() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/mcp/connect',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await mcpHub.connectServer(input?.id);
          json(200, { ...resData, overview: mcpHub.getOverview() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/mcp/disconnect',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await mcpHub.disconnectServer(input?.id);
          json(200, { ...resData, overview: mcpHub.getOverview() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/mcp/policy',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = mcpHub.setToolPolicy(input || {});
          json(200, { ...resData, overview: mcpHub.getOverview() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/mcp/call',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await mcpHub.callTool({
            serverId: input?.serverId,
            toolName: input?.toolName,
            args: input?.args || {},
            unattended: false,
            taintedPrivate: hasPrivateMarker(input),
          });
          json(200, resData);
        },
      },
    ],
  });

  const automationHub = createAutomationHub({
    dataDir,
    isEnabled: () => !config.disabledStudioExtensions?.includes('local-automation'),
    getKnowledgeHub: () => config.disabledStudioExtensions?.includes('local-knowledge') ? null : knowledgeHub,
    getMcpHub: () => config.disabledStudioExtensions?.includes('local-mcp') ? null : mcpHub,
  });
  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'local-automation',
      name: '本地定时 Agent 与自动化工作流',
      version: '1.0.0',
      description: '轻量级本地定时任务与文件夹触发工作流，内置 local_private 隐私隔离与 SSRF 防护。',
      category: 'automation',
      permissions: ['read_status', 'config'],
      capabilities: ['local_automation', 'cron_agent'],
    },
    routes: [
      {
        method:'POST',path:'/api/collab/comfy/automation/notices',actionType:'config',localOnly:true,allowWhenDisabled:false,
        handler:async ({readBody,json,ownerId}) => {
          const input=await readBody(32*1024);
          json(200,{ok:true,notices:automationHub.takeNotices(ownerId,input?.groups)});
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/automation/overview',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json, ownerId }) => { json(200, automationHub.getOverview(ownerId)); },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/automation/upsert',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = automationHub.upsertWorkflow(input || {},ownerId);
          json(200, { ...resData, overview: automationHub.getOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/automation/delete',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          automationHub.assertOwner(input?.id,ownerId);
          const resData = automationHub.deleteWorkflow(input?.id);
          json(200, { ...resData, overview: automationHub.getOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/automation/run',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(32 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          automationHub.assertOwner(input?.id,ownerId);
          const resData = await automationHub.runWorkflow(input?.id, { unattended: false, triggerPayload: input?.triggerPayload || {} });
          json(200, { ...resData, overview: automationHub.getOverview(ownerId) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/automation/cancel',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, ownerId }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          automationHub.assertOwner(input?.id,ownerId);
          const resData = automationHub.cancelWorkflow(input?.id);
          json(200, { ...resData, overview: automationHub.getOverview(ownerId) });
        },
      },
    ],
  });

  const computeHub = createComputeHub({
    dataDir,
    systemMonitor,
    getComfyUrl: () => config.comfyUrl,
    getComfyDir: () => config.comfyDir,
    getComfyModelsDir: () => config.comfyModelsDir,
    getComfyClient: () => comfyClientFactory(config.comfyUrl),
    getMcpHub: () => config.disabledStudioExtensions?.includes('local-mcp') ? null : mcpHub,
    getKnowledgeHub: () => config.disabledStudioExtensions?.includes('local-knowledge') ? null : knowledgeHub,
  });
  const modelVault = createModelVault({
    dataDir,
    getCompute: () => config.disabledStudioExtensions?.includes('compute-hub') ? null : computeHub,
    cliBridge,
  });
  const envDoctor = createEnvDoctor({
    getCompute: () => config.disabledStudioExtensions?.includes('compute-hub') ? null : computeHub,
    modelVault,
    cliBridge,
    getComfyHealth: () => comfyClientFactory(config.comfyUrl).health(),
    getComfyConfig: () => config,
    processManager,
    getMobileStatus: (ownerId) => deviceHub.admin(ownerId || gatewayOwner, 'status', {}),
    getAppVersion: () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', 'package.json'), 'utf8')).version || '';
      } catch { return ''; }
    },
  });
  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'env-doctor',
      name: '一键环境体检与自愈',
      version: '1.0.0',
      description: '3 秒检测引擎、显卡、本地模型、CLI、云端 API、ComfyUI 与手机中继，异常一键修复',
      category: 'monitor',
      permissions: ['read_status', 'config'],
      capabilities: ['env_doctor'],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/env-doctor/check',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json, ownerId }) => {
          try {
            return json(200, await envDoctor.runCheck({ ownerId }));
          } catch (err) {
            const safe = err instanceof EnvDoctorError;
            json(safe ? err.status : 500, { ok: false, error: safe ? err.message : '环境体检执行失败，请稍后重试' });
          }
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/env-doctor/heal',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json, ownerId, readBody }) => {
          try {
            const input = await readBody(8192);
            return json(200, await envDoctor.runHeal({ actionId: input?.actionId, ownerId }));
          } catch (err) {
            const safe = err instanceof EnvDoctorError;
            json(safe ? err.status : 400, { ok: false, error: safe ? err.message : '自动修复执行失败，请重试' });
          }
        },
      },
    ],
  });
  const comfyOutputsBridge = {
    listRecent(ownerId) {
      const dir = path.join(outputsRoot, safeOwnerSlug(ownerId || gatewayOwner));
      if (!fs.existsSync(dir)) return [];
      const entries = fs.readdirSync(dir)
        .filter((f) => /\.(?:png|jpe?g|webp)$/i.test(f))
        .map((f) => {
          try {
            const st = fs.statSync(path.join(dir, f));
            return { filename: f, mtimeMs: st.mtimeMs, size: st.size };
          } catch { return null; }
        })
        .filter((x) => x && x.size > 64 && x.size <= 4 * 1024 * 1024)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 20);
      return entries.map((e) => {
        const ext = path.extname(e.filename).toLowerCase().slice(1);
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png');
        let thumb = '';
        try {
          // 仅对 <= 1.2MB 的成品图直接内联缩略预览，大图仍支持一键导入
          if (e.size <= 1.2 * 1024 * 1024) {
            thumb = `data:${mime};base64,${fs.readFileSync(path.join(dir, e.filename)).toString('base64')}`;
          }
        } catch {}
        return { filename: e.filename, size: e.size, mtimeMs: e.mtimeMs, thumb };
      });
    },
    readImage(ownerId, filename) {
      const safeName = path.basename(String(filename || '').trim());
      if (!/\.(?:png|jpe?g|webp)$/i.test(safeName)) return null;
      const full = path.join(outputsRoot, safeOwnerSlug(ownerId || gatewayOwner), safeName);
      if (!fs.existsSync(full)) return null;
      const buf = fs.readFileSync(full);
      if (buf.length < 64 || buf.length > 4 * 1024 * 1024) return null;
      const ext = path.extname(safeName).toLowerCase().slice(1);
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png');
      return { filename: safeName, src: `data:${mime};base64,${buf.toString('base64')}` };
    },
  };
  const characters = createCharacterHub({
    dataDir,
    getKb: () => config.disabledStudioExtensions?.includes('local-knowledge') ? null : knowledgeHub,
    getMcp: () => config.disabledStudioExtensions?.includes('local-mcp') ? null : mcpHub,
    getCompute: () => config.disabledStudioExtensions?.includes('compute-hub') ? null : computeHub,
    cliBridge,
    modelVault,
    comfyOutputs: comfyOutputsBridge,
  });
  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'model-vault',
      name: '我的模型库',
      version: '1.0.0',
      description: '统一管理本机模型、云端 API 方案与订阅 CLI，一处配置全处复用（密钥仅存本机）',
      category: 'compute',
      permissions: ['read_status', 'config'],
      capabilities: ['model_vault'],
    },
    routes: ['list', 'save', 'delete', 'test', 'remote-models'].map((action) => ({
      method: action === 'list' ? 'GET' : 'POST',
      path: '/api/collab/comfy/model-vault/' + action,
      actionType: ['list', 'test', 'remote-models'].includes(action) ? 'read_status' : 'config',
      localOnly: true,
      allowWhenDisabled: true,
      handler: async ({ json, readBody }) => {
        try {
          if (action === 'list') return json(200, modelVault.list());
          const input = await readBody(32768);
          if (action === 'save') return json(200, modelVault.upsert(input));
          if (action === 'delete') return json(200, modelVault.remove(input?.id));
          if (action === 'test') return json(200, await modelVault.test(input));
          if (action === 'remote-models') return json(200, await modelVault.fetchRemoteModels(input));
          return json(404, { ok: false, error: '未知模型库操作' });
        } catch (err) {
          const safe = err instanceof ModelVaultError && [400, 401, 403, 404, 409, 502, 504].includes(err.status);
          json(safe ? err.status : 400, { ok: false, error: safe ? err.message : '模型库操作失败，请检查配置后重试' });
        }
      },
    })),
  });
  extensionHost.registerBuiltInExtension({
    manifest:{manifestVersion:1,id:'local-characters',name:'本机酒馆角色',version:'1.0.0',
      description:'本机 PNG 角色卡、世界书与私密对话',category:'knowledge',
      permissions:['read_status','config'],capabilities:['local_characters']},
    routes:['overview','detail','avatar','model','import','chat','delete','community','translate','memory','gallery','saves','presets','export-bundle','import-bundle'].map(action=>({
      method:action==='overview'?'GET':'POST',path:'/api/collab/comfy/characters/'+action,
      actionType:['detail','avatar','overview','community','export-bundle'].includes(action)?'read_status':'config',
      localOnly:true,allowWhenDisabled:false,
      handler:async({req,res,json,ownerId,readBody})=>{
        try {
          if(action==='overview')return json(200,characters.overview(ownerId));
          const input=await readBody(['import','gallery','import-bundle'].includes(action)?48*1024*1024:(action==='chat'||action==='presets'?2*1024*1024:(action==='saves'?1024*1024:32768)));
          if(action==='memory')return json(200,await characters.memoryOp(ownerId,input));
          if(action==='gallery')return json(200,await characters.galleryOp(ownerId,input));
          if(action==='saves')return json(200,await characters.savesOp(ownerId,input));
          if(action==='presets')return json(200,await characters.presetsOp(ownerId,input));
          if(action==='export-bundle')return json(200,characters.exportSyncBundle(ownerId,input.id));
          if(action==='import-bundle')return json(200,characters.importSyncBundle(ownerId,input));
          if(action==='community')return json(200,await characters.searchCommunity(input));
          if(action==='translate')return json(200,await characters.translate(ownerId,input));
          if(action==='avatar')return json(200,input.small?await characters.smallAvatar(ownerId,input.id):characters.avatar(ownerId,input.id));
          if(action==='model'&&input.probeModels===true)return json(200,await characters.probeModels(ownerId,input));
          if(action==='model')return json(200,characters.setModel(ownerId,input));
          if(action==='import'&&input.attach===true)return json(200,await characters.attach(ownerId,input));
          if(action==='import'&&(input.chubPath||input.communityUrl||input.ctPath))return json(200,await characters.importFromChub(ownerId,input));
          if(action==='import')return json(200,await characters.importPng(ownerId,input));
          if(action==='chat'&&input.abort===true)return json(200,characters.abort(ownerId,input.id,input.turnId));
          if(action==='chat'&&input.stream===true&&res){
            res.writeHead(200,{
              'content-type':'text/event-stream; charset=utf-8',
              'cache-control':'no-cache, no-store',
              connection:'keep-alive',
              'x-accel-buffering':'no',
            });
            const sendEv=(obj)=>{if(!res.writableEnded)res.write(`data: ${JSON.stringify(obj)}\n\n`);};
            try{
              const result=await characters.chat(ownerId,input,()=>true,{onDelta:(delta)=>sendEv({type:'delta',delta})});
              sendEv({type:'done',result});
            }catch(err){
              const safe=[400,401,404,409,502,503,504].includes(err?.status)&&err instanceof CharacterError;
              sendEv({type:'error',status:safe?err.status:400,error:safe?err.message:'本机角色操作失败，请检查文件、模型或存储空间'});
            }finally{
              if(!res.writableEnded)res.end();
            }
            return;
          }
          if(action==='chat')return json(200,await characters.chat(ownerId,input));
          if(action==='delete')return json(200,characters.remove(ownerId,input.id));
          return json(200,await characters.detail(ownerId,input.id,input));
        } catch (err) {
          // Never echo provider errors, card content or local paths.
          if (err?.status === 413 || err?.code === 'REQUEST_BODY_TOO_LARGE') {
            return json(413, { ok: false, error: action === 'import' ? '角色卡文件超过当前电脑端上传上限，请更新电脑端客户端或换较小的 PNG 原图' : '请求内容过大，请精简后重试' });
          }
          const safe=[400,401,403,404,409,502,503,504].includes(err?.status) && err instanceof CharacterError;
          const fallback=action==='import'?'导入请求未完成，请重新选择 PNG 原图。若已出现在好友列表，请直接打开角色':
            action==='overview'?'角色列表读取失败，请检查 AC 数据目录的读取权限后刷新':
            '本机角色操作失败，请检查文件、模型或存储空间';
          json(safe?err.status:400,{ok:false,error:safe?err.message:fallback});
        }
      },
    })),
  });

  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'compute-hub',
      name: '本机算力中枢',
      version: '1.0.0',
      description: '奥创/ProArt 风格本机 AI 算力总控台：多卡精密遥测、引擎级显存分段条、情景模式与一键显存清场。',
      category: 'monitor',
      permissions: ['read_status', 'config'],
      capabilities: ['compute_hub', 'vram_orchestrator'],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/compute/overview',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ url, json }) => {
          const force = url?.searchParams?.get('force') === '1';
          const overview = await computeHub.getOverview({ force });
          json(200, { ok: true, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/profile',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const resData = await computeHub.setProfile(input?.profile);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/release-vram',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try {
            input = await readBody(32 * 1024);
          } catch {
            json(400, { ok: false, error: '请求体格式错误' });
            return;
          }
          const validTargets = new Set(['all', 'comfy', 'ollama', 'llama', 'strata']);
          if (!input || typeof input !== 'object' || Array.isArray(input) || !validTargets.has(input.target)) {
            json(400, { ok: false, error: '请明确指定有效的显存释放目标 (all / comfy / ollama / llama / strata)' });
            return;
          }
          const result = await computeHub.releaseVram({
            target: input.target,
            force: input.force === true,
          });
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, result, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/config',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(64 * 1024).catch(() => ({}));
          await computeHub.updateConfig(input || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/llama/preset-ini/read',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const resData = await computeHub.readModelsPresetIni(input?.path);
          json(200, { ok: true, ...resData });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/llama/preset-ini/write',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(300 * 1024);
          const resData = await computeHub.writeModelsPresetIni(input?.path, input?.content);
          json(200, { ok: true, ...resData });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/ollama/load',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const resData = await computeHub.loadOllamaModel(input?.model, { keepAlive: input?.keepAlive || '15m' });
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/ollama/unload',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const resData = await computeHub.unloadOllamaModel(input?.model);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/ollama/benchmark',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const benchmark = await computeHub.benchmarkOllamaModel(input?.model);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, benchmark, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/llama/start',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(64 * 1024).catch(() => ({}));
          if (input && typeof input === 'object' && Object.keys(input).length) {
            await computeHub.updateConfig({ llamaConfig: input });
          }
          const started = await computeHub.startLlamaServer(input || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, started, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/llama/stop',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const stopped = await computeHub.stopLlamaServer();
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, stopped, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/llama/benchmark',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const benchmark = await computeHub.benchmarkLlamaServer();
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, benchmark, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/gpu/power-limit',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(16 * 1024).catch(() => ({}));
          const result = await computeHub.setGpuPowerLimit({
            gpuIndex: input?.gpuIndex,
            confirmed: input?.confirmed === true,
            watts: input?.watts,
          });
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, result, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/ollama/pull',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(16 * 1024).catch(() => ({}));
          const resData = await computeHub.pullOllamaModel(input?.model);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/compute/models/search',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ url, json }) => {
          const query = url?.searchParams?.get('q') || '';
          const sort = url?.searchParams?.get('sort') || 'downloads';
          const limit = Number(url?.searchParams?.get('limit') || 24);
          const result = await computeHub.searchCommunityModels({ query, sort, limit });
          json(200, result);
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/compute/models/files',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ url, json }) => {
          const repo = url?.searchParams?.get('repo') || '';
          const result = await computeHub.listRepoGgufFiles(repo);
          json(200, result);
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/models/download-gguf',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try {
            input = await readBody(32 * 1024);
          } catch {
            json(400, { ok: false, error: '请求体格式错误' });
            return;
          }
          const resData = await computeHub.downloadGgufFile({
            repo: input?.repo,
            filename: input?.filename,
            targetDir: input?.targetDir,
          });
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/models/download-cancel',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const resData = await computeHub.cancelGgufDownload();
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/strata/start',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try {
            input = await readBody(64 * 1024);
          } catch {
            json(400, { ok: false, error: '请求体格式错误' });
            return;
          }
          if (input && typeof input === 'object' && Object.keys(input).length) {
            await computeHub.updateConfig({ strataConfig: input });
          }
          const started = await computeHub.startStrataServer(input || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, started, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/strata/stop',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const stopped = await computeHub.stopStrataServer();
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, stopped, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/strata/benchmark',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const benchmark = await computeHub.benchmarkStrataServer();
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, benchmark, overview });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/compute/fleet/recipe/export',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ url, json }) => {
          const id = url.searchParams.get('id')?.trim();
          if (!id) return json(400, { ok: false, error: '请选择要导出的模型组' });
          const recipe = computeHub.exportFleetRecipe(id);
          // Arbitrary CLI flags may contain local paths and provider credentials.
          const slots = recipe.slots.map(slot => ({
            ...slot, selectedModel: path.win32.basename(slot.selectedModel), extraArgs: '',
          }));
          json(200, { ok: true, recipe: { ...recipe, slots } });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/upsert',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.upsertFleetSlot(input || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/delete',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.deleteFleetSlot(input?.id);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/start',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.startFleetSlot(input?.id, input?.override || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/stop',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.stopFleetSlot(input?.id);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/restart',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.restartFleetSlot(input?.id, input?.override || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/squad',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(32 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.manageFleetSquad(input || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/pipeline/save',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.saveFleetPipeline(input || {});
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/pipeline/delete',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(16 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.deleteFleetPipeline(input?.id);
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/pipeline/test',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          let input;
          try { input = await readBody(64 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          const resData = await computeHub.runFleetPipelineTest(input || {});
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/compute/fleet/v1/models',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          json(200, { object: 'list', data: computeHub.listFleetGatewayModels() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/fleet/v1/chat/completions',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json, res, ownerId }) => {
          let input;
          try { input = await readBody(512 * 1024); } catch { json(400, { ok: false, error: '请求体格式错误' }); return; }
          if (input?.roomId != null) requireOwnedRoom(ownerId, input.roomId);
          const result = await computeHub.executeFleetGroupChat(input || {}, {roomId: input?.roomId || ''});
          if (input?.stream === true && res) {
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
            const text = result.choices?.[0]?.message?.content || '';
            const chunk = {
              id: result.id,
              object: 'chat.completion.chunk',
              created: result.created,
              model: result.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
            };
            const doneChunk = {
              id: result.id,
              object: 'chat.completion.chunk',
              created: result.created,
              model: result.model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            };
            if (!res.writableEnded && !res.destroyed) {
              res.write(`data: ${JSON.stringify(chunk)}\n\n`);
              res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
            }
            return;
          }
          json(200, result);
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/ollama/delete',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(16 * 1024).catch(() => ({}));
          const resData = await computeHub.deleteOllamaModel(input?.model);
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, ...resData, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/sandbox/chat',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const chat = await computeHub.quickChatTest(input || {});
          const overview = await computeHub.getOverview({ force: true, rescan: false });
          json(200, { ok: true, chat, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/storage/scan',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          const storage = await computeHub.scanAiStorage({ force: true });
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, storage, overview });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/compute/storage/custom-dirs',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ readBody, json }) => {
          const input = await readBody(32 * 1024).catch(() => ({}));
          const storage = await computeHub.manageCustomModelDir({
            action: input?.action || 'add',
            id: input?.id || '',
            label: input?.label || '',
            dirPath: input?.path || input?.dirPath || '',
          });
          const overview = await computeHub.getOverview({ force: false });
          json(200, { ok: true, storage, overview });
        },
      },
    ],
  });

  const userModsManager = createUserExtensionsManager({ dataDir });
  extensionHost.registerBuiltInExtension({
    manifest: {
      manifestVersion: 1,
      id: 'user-mods-loader',
      name: '本地魔改扩展包',
      version: '1.0.0',
      description: '安全热加载本机 extensions/*.ext.json 声明式魔改包（自定义提词宏、Alt+1 快捷指令与主题变量）。',
      category: 'tool',
      permissions: ['read_status', 'config'],
      capabilities: ['user_mods_loader'],
    },
    routes: [
      {
        method: 'GET',
        path: '/api/collab/comfy/user-mods',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          json(200, { ok: true, ...userModsManager.getState() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/user-mods/reload',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          json(200, { ok: true, ...userModsManager.scan() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/user-mods/toggle',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json, readBody }) => {
          const input = await readBody(16 * 1024);
          if (typeof input?.enabled !== 'boolean' || !input?.id) {
            json(400, { ok: false, error: '缺少有效的 id 或 enabled 参数' });
            return;
          }
          json(200, { ok: true, ...userModsManager.setEnabled(input.id, input.enabled) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/user-mods/install-template',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json }) => {
          json(200, { ok: true, ...userModsManager.installStarterTemplate() });
        },
      },
      {
        method: 'GET',
        path: '/api/collab/comfy/user-mods/catalog',
        actionType: 'read_status',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json }) => {
          json(200, { ok: true, catalog: userModsManager.getCatalog(), ...userModsManager.getState() });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/user-mods/install',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: false,
        handler: async ({ json, readBody }) => {
          const input = await readBody(72 * 1024);
          const catalogId = String(input?.catalogId || '').trim();
          const pack = input?.pack && typeof input.pack === 'object' ? input.pack : null;
          if (!catalogId && !pack) {
            json(400, { ok: false, error: '请提供 catalogId 或合法的魔改包 JSON' });
            return;
          }
          json(200, { ok: true, ...userModsManager.installPack({ catalogId, pack, overwrite: true }) });
        },
      },
      {
        method: 'POST',
        path: '/api/collab/comfy/user-mods/uninstall',
        actionType: 'config',
        localOnly: true,
        allowWhenDisabled: true,
        handler: async ({ json, readBody }) => {
          const input = await readBody(16 * 1024);
          if (!input?.id) {
            json(400, { ok: false, error: '缺少要卸载的扩展包 id' });
            return;
          }
          json(200, { ok: true, ...userModsManager.uninstallPack(input.id) });
        },
      },
    ],
  });
  const promptPolisher = createLocalPromptPolisher({
    onBeforeGpuRun: async () => {
      try {
        const client = comfyClientFactory(config.comfyUrl);
        await client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: true });
      } catch {}
    },
    ...(polisherOptions || {}),
  });
  const comicManager = createComicManager({ dataDir });

  async function withWorkflowLock(workflowId, fn) {
    const key = String(workflowId || '__global__');
    const prev = workflowLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    workflowLocks.set(key, next);
    try {
      await prev.catch(() => {});
      return await fn();
    } finally {
      release();
      if (workflowLocks.get(key) === next) workflowLocks.delete(key);
    }
  }

  async function runInMirrorQueue(wsDir, fn) {
    const key = process.platform === 'win32' ? path.resolve(wsDir).toLowerCase() : path.resolve(wsDir);
    const prev = mirrorQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => fn());
    mirrorQueues.set(key, next);
    try {
      return await next;
    } finally {
      if (mirrorQueues.get(key) === next) mirrorQueues.delete(key);
    }
  }

  function saveConfig() {
    atomicWriteJson(configFile, config);
  }
  const { migrated: profilesMigrated } = normalizeConfigWithProfiles(config);
  if (profilesMigrated && fs.existsSync(configFile)) {
    try { saveConfig(); } catch {}
  }

  let configLockChain = Promise.resolve();
  function withConfigLock(fn) {
    const run = configLockChain.then(() => fn());
    configLockChain = run.catch(() => {});
    return run;
  }

  function invalidateInventoryCaches() {
    inventoryRevision += 1;
    for (const stop of scanStops) stop();
    partSnapshot = null;
    cachedInventoryObjRef = cachedInventoryDiskRef = null;
    cachedObjectInfo = null;
    cachedObjectInfoAt = 0;
    cachedDiskScan = null;
    cachedDiskScanAt = 0;
    cachedInventory = null;
    cachedInventoryKey = '';
  }

  let endpointGeneration = 1;
  function invalidateEndpointCaches() {
    endpointGeneration += 1;
    cachedHardwareAt = 0;
    invalidateInventoryCaches();
  }

  function saveWorkflows() {
    atomicWriteJson(workflowsFile, workflows);
  }

  let jobsSaveTimer = null;
  let jobsSaveDirty = false;
  let jobsSaveInFlight = false;
  let jobsSaveEpoch = 0;
  let jobsSaveRetryCount = 0;

  function serializeJobsSnapshot() {
    if (jobs.length > 500) jobs = jobs.slice(-500);
    return JSON.stringify(jobs.map(({ _compiledOverride, previewDataUrl, ...rest }) => rest));
  }

  function flushJobsSync() {
    if (jobsSaveTimer) {
      clearTimeout(jobsSaveTimer);
      jobsSaveTimer = null;
    }
    if (!jobsSaveDirty) return;
    jobsSaveDirty = false;
    jobsSaveEpoch += 1;
    jobsSaveRetryCount = 0;
    const tmp = `${jobsFile}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    try {
      const payload = serializeJobsSnapshot();
      fs.mkdirSync(path.dirname(jobsFile), { recursive: true });
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, jobsFile);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  async function drainJobsSaveAsync() {
    if (disposed || jobsSaveInFlight || !jobsSaveDirty) return;
    jobsSaveInFlight = true;
    let activeTmp = '';
    try {
      while (!disposed && jobsSaveDirty) {
        jobsSaveDirty = false;
        const myEpoch = ++jobsSaveEpoch;
        const payload = serializeJobsSnapshot();
        activeTmp = `${jobsFile}.tmp-${crypto.randomBytes(4).toString('hex')}`;
        await fs.promises.mkdir(path.dirname(jobsFile), { recursive: true });
        await fs.promises.writeFile(activeTmp, payload, { encoding: 'utf8', mode: 0o600 });
        if (myEpoch !== jobsSaveEpoch || disposed) {
          await fs.promises.unlink(activeTmp).catch(() => {});
          activeTmp = '';
          break;
        }
        await fs.promises.rename(activeTmp, jobsFile);
        activeTmp = '';
        jobsSaveRetryCount = 0;
      }
    } catch {
      if (activeTmp) {
        await fs.promises.unlink(activeTmp).catch(() => {});
      }
      jobsSaveDirty = true;
      if (!disposed && jobsSaveRetryCount < 3 && !jobsSaveTimer) {
        jobsSaveRetryCount += 1;
        jobsSaveTimer = setTimeout(() => {
          jobsSaveTimer = null;
          drainJobsSaveAsync();
        }, 500);
        jobsSaveTimer.unref?.();
      }
    } finally {
      jobsSaveInFlight = false;
    }
  }

  function saveJobs({ immediate = false } = {}) {
    if (disposed) return;
    if (jobs.length > 500) jobs = jobs.slice(-500);
    jobsSaveDirty = true;
    if (immediate) {
      flushJobsSync();
      return;
    }
    if (!jobsSaveTimer) {
      jobsSaveTimer = setTimeout(() => {
        jobsSaveTimer = null;
        drainJobsSaveAsync();
      }, 150);
      jobsSaveTimer.unref?.();
    }
  }

  let exportRecords = readJsonSafe(exportRecordsFile, {});
  if (!exportRecords || typeof exportRecords !== 'object' || Array.isArray(exportRecords)) {
    exportRecords = {};
  }
  function saveExportRecords() {
    if (disposed) return;
    atomicWriteJson(exportRecordsFile, exportRecords);
  }
  function resolveOwnerExportDir(overrideDir = '') {
    const custom = String(overrideDir || '').trim();
    if (custom) {
      if (custom.includes('\0') || !path.isAbsolute(custom)) {
        throw Object.assign(new Error('下载目录必须是有效的本机绝对路径'), { status: 400 });
      }
      return path.resolve(custom);
    }
    if (defaultExportDir && String(defaultExportDir).trim()) return path.resolve(String(defaultExportDir).trim());
    if (config.exportDir && String(config.exportDir).trim()) return path.resolve(String(config.exportDir).trim());
    return path.join(os.homedir(), 'Downloads', 'AgentChat-ComfyExports');
  }
  async function getVerifiedExportMap(ownerId, { isLocal = true } = {}) {
    if (!isLocal) return { exportDir: '', isCustomDir: false, files: {} };
    const exportDir = resolveOwnerExportDir();
    const isCustomDir = Boolean(
      (defaultExportDir && String(defaultExportDir).trim())
      || (config.exportDir && String(config.exportDir).trim()),
    );
    const ownerSlug = safeOwnerSlug(ownerId);
    const ownerMap = (exportRecords[ownerSlug] && typeof exportRecords[ownerSlug] === 'object')
      ? exportRecords[ownerSlug]
      : {};
    const verified = {};
    let dirty = false;
    // 1. Verify every recorded export still exists on disk — prune deleted files immediately on refresh!
    for (const [fname, rec] of Object.entries(ownerMap)) {
      if (!SAFE_OUTPUT_NAME_RE.test(fname)) {
        delete ownerMap[fname];
        dirty = true;
        continue;
      }
      const p = String(rec?.savedPath || path.join(exportDir, fname));
      const exists = await fs.promises.access(p).then(()=>true,err=>err.code!=='ENOENT');
      if (ownerMap[fname] !== rec) continue;
      if (exists) {
        verified[fname] = { savedPath: p, exportedAt: Number(rec?.exportedAt || 0) || Date.now() };
      } else {
        delete ownerMap[fname];
        dirty = true;
      }
    }
    // 2. Also detect any output files currently present directly inside exportDir (or root Downloads)
    {
      try {
        for (const ent of await fs.promises.readdir(exportDir)) {
          if (!SAFE_OUTPUT_NAME_RE.test(ent) || verified[ent]) continue;
          const fp = path.join(exportDir, ent);
          try {
            const st = await fs.promises.stat(fp);
            if (st.isFile()) {
              verified[ent] = { savedPath: fp, exportedAt: Math.round(st.mtimeMs || Date.now()) };
            }
          } catch {}
        }
      } catch {}
    }
    if (dirty) saveExportRecords();
    return { exportDir, isCustomDir, files: verified };
  }

  function listOwnerJobsForViewer(ownerId, { isLocal = true, limit = 200 } = {}) {
    return jobs
      .filter((j) => j && String(j.ownerId) === String(ownerId))
      .slice(-Math.max(1, limit))
      .reverse()
      .map((j) => sanitizeJobForViewer(j, { isLocal, comfyDir: config.comfyDir }));
  }

  function deleteOwnerOutputs(ownerId, rawFilenames, { isLocal = true } = {}) {
    if (!Array.isArray(rawFilenames)) {
      throw Object.assign(new Error('请提供要删除的成品文件名列表'), { status: 400 });
    }
    const validNames = [];
    const seen = new Set();
    for (const raw of rawFilenames) {
      const name = String(raw || '').trim();
      if (!name || seen.has(name)) continue;
      if (!SAFE_OUTPUT_NAME_RE.test(name)) {
        throw Object.assign(new Error(`无效的输出文件名：${name.slice(0, 60)}`), { status: 400 });
      }
      seen.add(name);
      validNames.push(name);
    }
    if (validNames.length === 0 || validNames.length > 200) {
      throw Object.assign(new Error('请提供 1~200 个有效输出文件名'), { status: 400 });
    }

    const ownerDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
    const deleted = [];
    const missing = [];
    for (const filename of validNames) {
      const filePath = path.join(ownerDir, filename);
      const st = lstatSafe(filePath);
      if (!st) {
        missing.push(filename);
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw Object.assign(new Error(`安全限制：拒绝删除非普通文件目标 (${filename})`), { status: 400 });
      }
      assertSafeRealPathWithin(ownerDir, filePath, { ensureParent: false });
      fs.unlinkSync(filePath);
      deleted.push(filename);
    }

    const delSet = new Set(validNames);
    const nextJobs = [];
    for (const j of jobs) {
      if (!j || String(j.ownerId) !== String(ownerId) || !Array.isArray(j.outputs)) {
        nextJobs.push(j);
        continue;
      }
      const hadMatch = j.outputs.some((o) => delSet.has(String(o?.filename || '')));
      if (!hadMatch) {
        nextJobs.push(j);
        continue;
      }
      j.outputs = j.outputs.filter((o) => !delSet.has(String(o?.filename || '')));
      if (j.outputs.length === 0 && j.status !== 'running' && j.status !== 'queued') {
        continue;
      }
      nextJobs.push(j);
    }
    jobs = nextJobs;
    saveJobs();

    // Best-effort cleanup of mirrored copies inside the configured creative workspace
    try {
      const wsCheck = config.workspaceDir ? validateCreativeWorkspacePath(config.workspaceDir) : { ok: false };
      if (wsCheck.ok && fs.existsSync(wsCheck.value)) {
        const wsDir = wsCheck.value;
        const allMirroredRoot = path.join(wsDir, 'outputs');
        const manifestPath = path.join(allMirroredRoot, '.mirror-manifest.json');
        const mlst = lstatSafe(manifestPath);
        if (mlst && !mlst.isSymbolicLink() && mlst.isFile()) {
          assertSafeRealPathWithin(wsDir, manifestPath, { ensureParent: false });
          const manifest = readJsonSafe(manifestPath, null);
          if (manifest && manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files)) {
            const matchers = validNames.map((fn) => {
              const ext = path.extname(fn);
              const base = path.basename(fn, ext);
              const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              return new RegExp(`^${escRe(base)}-[a-f0-9]{8}${escRe(ext)}$`, 'i');
            });
            let dirty = false;
            for (const relKey of Object.keys(manifest.files)) {
              const mirrorBase = path.basename(relKey);
              if (!matchers.some((re) => re.test(mirrorBase))) continue;
              const targetPath = path.join(allMirroredRoot, relKey);
              const tLst = lstatSafe(targetPath);
              if (tLst && !tLst.isSymbolicLink() && tLst.isFile()) {
                assertSafeRealPathWithin(allMirroredRoot, targetPath, { ensureParent: false });
                fs.unlinkSync(targetPath);
              }
              delete manifest.files[relKey];
              dirty = true;
            }
            if (dirty) {
              safeMirrorWriteBuffer(wsDir, manifestPath, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
            }
          }
        }
      }
    } catch {}

    return {
      ok: true,
      deleted,
      missing,
      removedCount: validNames.length,
      jobs: listOwnerJobsForViewer(ownerId, { isLocal, limit: 200 }),
    };
  }

  function getCreativeWorkspaceDir(ownerId = 'owner', { roomId = '', occupiedDirs = [] } = {}) {
    const occupiedList = (Array.isArray(occupiedDirs) ? occupiedDirs : [])
      .map((d) => String(d || '').trim())
      .filter(Boolean);
    const hasOverlap = (cand) => occupiedList.some((occ) => doWorkspacePathsOverlap(cand, occ));

    let baseCandidate = '';
    if (config.workspaceDir) {
      const check = validateCreativeWorkspacePath(config.workspaceDir);
      if (check.ok) baseCandidate = check.value;
    }
    if (!baseCandidate) {
      baseCandidate = path.join(workspacesRoot, safeOwnerSlug(ownerId));
    }

    let chosen = '';
    if (!hasOverlap(baseCandidate)) {
      chosen = baseCandidate;
    } else {
      const parent = path.dirname(baseCandidate);
      const baseName = path.basename(baseCandidate) || 'AgentChat-ComfyWorkspace';
      const roomSlug = roomId ? safeOwnerSlug(roomId) : `room_${crypto.randomBytes(4).toString('hex')}`;
      const roomsParent = (parent && parent !== baseCandidate)
        ? path.join(parent, `${baseName}-rooms`)
        : path.join(workspacesRoot, `${safeOwnerSlug(ownerId)}-rooms`);
      for (let i = 0; i < 8; i += 1) {
        const suffix = i === 0 ? roomSlug : `${roomSlug}-${i + 1}`;
        const sibCand = path.join(roomsParent, suffix);
        const sibCheck = validateCreativeWorkspacePath(sibCand);
        if (sibCheck.ok && !hasOverlap(sibCheck.value)) {
          chosen = sibCheck.value;
          break;
        }
      }
      if (!chosen) {
        chosen = path.join(workspacesRoot, `${safeOwnerSlug(ownerId)}-rooms`, `${roomSlug}-${crypto.randomBytes(3).toString('hex')}`);
      }
    }
    try {
      fs.mkdirSync(chosen, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        try { fs.chmodSync(chosen, 0o700); } catch {}
      }
      return chosen;
    } catch {
      const fallbackDir = path.join(workspacesRoot, safeOwnerSlug(ownerId), roomId ? safeOwnerSlug(roomId) : uid('ws'));
      fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
      return fallbackDir;
    }
  }

  const SAFE_DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i;
  const IS_EPHEMERAL_SSE = (ev) => ev === 'job-preview' || ev === 'job-progress';

  function sanitizeSsePayload(rawJob, payload, isLocal) {
    if (rawJob && payload?.job) {
      return { ...payload, job: sanitizeJobForViewer(rawJob, { isLocal, comfyDir: config.comfyDir }) };
    }
    if (isLocal) return payload;
    if (payload && typeof payload === 'object' && typeof payload.previewDataUrl === 'string' && SAFE_DATA_IMAGE_RE.test(payload.previewDataUrl)) {
      const { previewDataUrl, ...rest } = payload;
      return { ...redactDeep(rest, config.comfyDir), previewDataUrl };
    }
    return redactDeep(payload, config.comfyDir);
  }

  function emitJobSse(jobId, eventName, payload) {
    const subs = jobSubscribers.get(jobId);
    if (!subs || !subs.size) return;
    const rawJob = (payload?.job || jobs.find((j) => j.id === jobId)) || null;
    const isTerminal = ['job-complete', 'job-error', 'job-cancelled'].includes(eventName);
    const isEphemeral = IS_EPHEMERAL_SSE(eventName);
    let localFrame = '';
    let remoteFrame = '';
    for (const sub of [...subs]) {
      try {
        const resObj = sub?.res;
        if (!resObj || resObj.destroyed || resObj.writableEnded) {
          sub.cleanup?.();
          subs.delete(sub);
          continue;
        }
        if (isEphemeral && (resObj.writableNeedDrain || Number(resObj.writableLength || 0) > 512 * 1024)) {
          continue;
        }
        const subIsLocal = Boolean(sub?.isLocal);
        let frame = subIsLocal ? localFrame : remoteFrame;
        if (!frame) {
          const subPayload = sanitizeSsePayload(rawJob, payload, subIsLocal);
          frame = `event: ${eventName}\ndata: ${JSON.stringify(subPayload)}\n\n`;
          if (subIsLocal) localFrame = frame;
          else remoteFrame = frame;
        }
        resObj.write(frame);
        if (isTerminal) {
          sub.cleanup?.();
          resObj.end();
        }
      } catch {
          sub.cleanup?.();
          subs.delete(sub);
      }
    }
  }

  let cachedDiskScan = null;
  let cachedDiskScanDir = '';
  let cachedDiskScanAt = 0;
  let cachedInventory = null;
  let cachedInventoryKey = '';
  let cachedInventoryObjRef = null;
  let cachedInventoryDiskRef = null;
  let cachedHardware = null;
  let cachedHardwareAt = 0;
  let pendingInspectEnv = null;
  let inventoryRevision = 0;
  const scanStops = new Set();
  let partSnapshot = null;
  async function downloadState(isLocal, refresh = false) {
    if (!isLocal || disposed || (!config.comfyDir && !config.comfyModelsDir)) {
      return modelDownloader.listState({ isLocal, partCaches: [] });
    }
    const rev = inventoryRevision;
    if (!partSnapshot || refresh || Date.now() - partSnapshot.at > 10_000) {
      partSnapshot = { at: Date.now(), pending: scanOffThread(config.comfyDir, config.comfyModelsDir, true) };
    }
    const result = await partSnapshot.pending;
    return modelDownloader.listState({ isLocal, partCaches: rev === inventoryRevision ? result?.parts || [] : [] });
  }

  // Reuse the scanner's realpath checks without doing recursive I/O on Electron's main thread.
  function scanOffThread(comfyDir, extraModelsDir, partsOnly = false) {
    if (!comfyDir && !extraModelsDir) return Promise.resolve({ models: scanLocalComfyDir(''), parts: [] });
    return new Promise((resolve) => {
      let worker, timer, settled = false;
      const stop = () => finish(null);
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        scanStops.delete(stop);
        if (!result) worker?.terminate().catch(() => {});
        resolve(result);
      }
      try {
        worker = new Worker(new URL('./model-scan-worker.js', import.meta.url), {
          workerData: { comfyDir, extraModelsDir, partsOnly }, execArgv: [],
        });
        scanStops.add(stop);
        worker.once('message', finish);
        worker.once('error', stop);
        worker.once('exit', stop);
        timer = setTimeout(stop, 10_000);
      } catch { stop(); }
    });
  }

  // Inventory uses slash-separated paths. ComfyUI combo inputs require the
  // exact spelling of the installed file, including Windows separators.
  function liveModelName(info, type, field, value) {
    const choices = info?.[type]?.input?.required?.[field]?.[0];
    if (!Array.isArray(choices) || typeof value !== 'string') return value;
    const key = value.replaceAll('\\','/');
    return choices.find(n => typeof n === 'string' && n.replaceAll('\\','/') === key) || value;
  }

  async function inspectEnvironment({ refreshObjectInfo = false, retries = 2 } = {}) {
    if (disposed) throw new Error('创作台已关闭');
    const revision = inventoryRevision;
    if (pendingInspectEnv?.revision === revision) {
      if (!refreshObjectInfo || pendingInspectEnv.fresh) return pendingInspectEnv.run;
      // A forced refresh must not inherit an earlier cached result, or race its writes.
      await pendingInspectEnv.run.catch(() => {});
      return inspectEnvironment({ refreshObjectInfo, retries });
    }
    const run = (async () => {
      const gen = endpointGeneration;
      const targetDir = String(config.comfyDir || '');
      const extraModelsDir = String(config.comfyModelsDir || '');
      const scanCacheKey = JSON.stringify([gen, targetDir, extraModelsDir]);
      const previous = cachedDiskScanDir === scanCacheKey ? cachedDiskScan : null;
      const reuse = !refreshObjectInfo && previous && Date.now() - cachedDiskScanAt < 30_000;
      const client = comfyClientFactory(config.comfyUrl);
      let disk = previous;
      if (!reuse) {
        const pending = scanOffThread(targetDir, extraModelsDir);
        partSnapshot = { at: Date.now(), pending };
        disk = pending.then(result => result?.models);
      }
      const health = await client.health();
      const now = Date.now();
      const needsInfo = health.online && (refreshObjectInfo || !cachedObjectInfo || now - cachedObjectInfoAt >= 60_000);
      const needsHardware = refreshObjectInfo || !cachedHardware || now - cachedHardwareAt >= 15_000;
      const [scanned, info, profile] = await Promise.all([
        disk,
        needsInfo ? Promise.resolve().then(() => client.getObjectInfo()).catch(() => null) : cachedObjectInfo,
        needsHardware ? hardwareProfiler({ comfySystemStats: health.systemStats || null }) : cachedHardware,
      ]);
      if (disposed) throw new Error('创作台已关闭');
      if (revision !== inventoryRevision) {
        if (!retries) throw new Error('模型目录正在更新，请稍后刷新创作台');
        return inspectEnvironment({ refreshObjectInfo, retries: retries - 1 });
      }
      if (needsInfo && info) {
        cachedObjectInfo = info;
        cachedObjectInfoAt = Date.now();
      }
      if (needsHardware) {
        cachedHardware = profile;
        cachedHardwareAt = Date.now();
      }
      if (!reuse && scanned) {
        cachedDiskScan = scanned;
        cachedDiskScanDir = scanCacheKey;
        cachedDiskScanAt = Date.now();
      }
      const objectInfo = health.online ? cachedObjectInfo : null;
      const diskScan = scanned || previous || scanLocalComfyDir('');
      if (!cachedInventory || cachedInventoryKey !== scanCacheKey ||
          cachedInventoryObjRef !== objectInfo || cachedInventoryDiskRef !== diskScan) {
        cachedInventory = buildInventory({ comfyDir: targetDir, objectInfo, diskScan });
        cachedInventoryKey = scanCacheKey;
        cachedInventoryObjRef = objectInfo;
        cachedInventoryDiskRef = diskScan;
      }
      const hardware = scanned ? profile : { ...profile, warnings: [...(profile?.warnings || []),
        '没能读完本地模型目录，模型列表可能不完整。请检查磁盘连接后点刷新。'] };
      return { client, health, objectInfo, inventory: cachedInventory, hardware, revision };
    })();
    pendingInspectEnv = { revision, fresh: refreshObjectInfo, run };
    try { return await run; }
    finally { if (pendingInspectEnv?.run === run) pendingInspectEnv = null; }
  }

  function findOwnerWorkflow(ownerId, workflowId) {
    const oid = String(ownerId || '');
    const wid = String(workflowId || '');
    return workflows.find((w) => w && w.id === wid && String(w.ownerId) === oid) || null;
  }

  function findOwnerJob(ownerId, jobId) {
    const oid = String(ownerId || '');
    const jid = String(jobId || '');
    return jobs.find((j) => j && j.id === jid && String(j.ownerId) === oid) || null;
  }

  function findJobByClientRequestId(ownerId, clientRequestId, workflowId = '') {
    const oid = String(ownerId || '');
    const reqId = String(clientRequestId || '').trim();
    if (!reqId) return null;
    const wid = String(workflowId || '').trim();
    for (let i = jobs.length - 1; i >= 0; i -= 1) {
      const j = jobs[i];
      if (!j || String(j.ownerId) !== oid) continue;
      if (String(j.clientRequestId || '') !== reqId) continue;
      if (wid && String(j.workflowId || '') !== wid) continue;
      return j;
    }
    return null;
  }

  function resolveMirrorContext(ownerId, { workflowId = '', roomId = '', workspaceDir = '' } = {}) {
    const boundRoom = (workflowId && typeof resolveWorkflowRoom === 'function')
      ? (resolveWorkflowRoom(workflowId) || null)
      : null;
    const effectiveRoomId = String(roomId || boundRoom?.id || '').trim();
    const roomSlug = effectiveRoomId ? safeOwnerSlug(effectiveRoomId) : 'studio';
    const ownerSlug = safeOwnerSlug(ownerId);
    const candidates = (boundRoom && boundRoom.workspaceDir)
      ? [boundRoom.workspaceDir, workspaceDir, config.workspaceConfirmed ? config.workspaceDir : '']
      : [workspaceDir, boundRoom?.workspaceDir, config.workspaceConfirmed ? config.workspaceDir : ''];
    const cleanCandidates = candidates
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    let validWsDir = '';
    for (const cand of cleanCandidates) {
      const check = validateCreativeWorkspacePath(cand);
      if (!check.ok) continue;
      try {
        if (!fs.existsSync(check.value)) continue;
        const st = fs.lstatSync(check.value);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        validWsDir = fs.realpathSync(check.value);
        break;
      } catch {
        // try next candidate
      }
    }
    return {
      wsDir: validWsDir,
      ownerSlug,
      roomSlug,
      effectiveRoomId,
      relWorkflowDir: effectiveRoomId ? `workflows/${ownerSlug}/${roomSlug}` : '',
      relOutputDir: effectiveRoomId ? `outputs/${ownerSlug}/${roomSlug}` : '',
    };
  }

  async function syncWorkspaceMirror(ownerId, { workflowId = '', roomId = '', workspaceDir = '', expectedRevision = 0 } = {}) {
    const ctx = resolveMirrorContext(ownerId, { workflowId, roomId, workspaceDir });
    // Only write mirrors when scoped to an actual creative room so unbound workflows never leak `studio/` into a room workspace.
    if (!ctx.effectiveRoomId) return { ok: false, skipped: true, reason: 'workflow_not_bound_to_room' };
    if (!ctx.wsDir) return { ok: false, skipped: true, reason: 'no_valid_workspace' };
    try {
      return await runInMirrorQueue(ctx.wsDir, async () => {
        // When synced in a room context with empty workflowId (e.g. unbound), do NOT fall back to another workflow.
        const wf = workflowId
          ? findOwnerWorkflow(ownerId, workflowId)
          : (roomId ? null : (workflows.find((w) => w && String(w.ownerId) === String(ownerId)) || null));
        const wfDir = path.join(ctx.wsDir, 'workflows', ctx.ownerSlug, ctx.roomSlug);
        const outDir = path.join(ctx.wsDir, 'outputs', ctx.ownerSlug, ctx.roomSlug);
        const wfSlug = wf ? safeOwnerSlug(wf.id) : '';
        const rev = wf ? getWorkflowRevision(wf) : 0;

        if (wf && expectedRevision > 0 && rev < expectedRevision) {
          return { ok: true, skipped: true, reason: 'stale_expected_revision', relWorkflowDir: ctx.relWorkflowDir };
        }
        const activePointerPath = path.join(wfDir, 'active-workflow.json');
        if (wf && fs.existsSync(activePointerPath)) {
          try {
            const ptrLst = lstatSafe(activePointerPath);
            if (ptrLst && !ptrLst.isSymbolicLink() && ptrLst.isFile()) {
              const prevPtr = readJsonSafe(activePointerPath, null);
              if (prevPtr && String(prevPtr.activeWorkflowId || '') === wf.id && Number(prevPtr.revision || 0) > rev) {
                return { ok: true, skipped: true, reason: 'stale_revision', relWorkflowDir: ctx.relWorkflowDir };
              }
            }
          } catch {}
        }

        // Prune stale managed workflow mirror files belonging to previous/unbound workflows in this room mirror dir.
        try {
          if (fs.existsSync(wfDir)) {
            const dirLst = lstatSafe(wfDir);
            if (dirLst && !dirLst.isSymbolicLink() && dirLst.isDirectory()) {
              assertSafeRealPathWithin(ctx.wsDir, wfDir, { ensureParent: false });
              for (const fname of await fs.promises.readdir(wfDir)) {
                const isKeep = wfSlug && (fname === `${wfSlug}.summary.json` || fname === `${wfSlug}.api.json`);
                const isManagedWf = MIRROR_MANAGED_WF_FILE_RE.test(fname);
                const isPointerToDelete = !wf && fname === 'active-workflow.json';
                if ((isManagedWf && !isKeep) || isPointerToDelete) {
                  const full = path.join(wfDir, fname);
                  try {
                    const flst = lstatSafe(full);
                    if (flst && !flst.isSymbolicLink() && flst.isFile()) {
                      assertSafeRealPathWithin(ctx.wsDir, full, { ensureParent: false });
                      fs.unlinkSync(full);
                    }
                  } catch {}
                }
              }
            }
          }
        } catch {}

        const ownerJobs = wf
          ? jobs.filter((j) => j && String(j.ownerId) === String(ownerId) && j.status === 'completed' && j.workflowId === wf.id).slice(-12)
          : (roomId ? [] : jobs.filter((j) => j && String(j.ownerId) === String(ownerId) && j.status === 'completed').slice(-12));

        const recentOutRefs = [];
        let mirrorSkippedReason = '';
        const ownerRawOutDir = path.join(outputsRoot, ctx.ownerSlug);
        const allMirroredRoot = path.join(ctx.wsDir, 'outputs');
        const manifestPath = path.join(allMirroredRoot, '.mirror-manifest.json');
        let manifest = { version: 1, files: {} };
        let manifestDirty = false;
        try {
          if (fs.existsSync(manifestPath)) {
            const mlst = lstatSafe(manifestPath);
            if (mlst && !mlst.isSymbolicLink() && mlst.isFile()) {
              assertSafeRealPathWithin(ctx.wsDir, manifestPath, { ensureParent: false });
              const parsedMan = readJsonSafe(manifestPath, null);
              if (parsedMan && parsedMan.files && typeof parsedMan.files === 'object' && !Array.isArray(parsedMan.files)) {
                manifest.files = { ...parsedMan.files };
              }
            }
          }
        } catch {}

        for (const job of ownerJobs) {
          for (const out of (Array.isArray(job.outputs) ? job.outputs : [])) {
            const fname = path.basename(String(out?.filename || ''));
            if (!SAFE_OUTPUT_NAME_RE.test(fname)) continue;
            const srcPath = path.join(ownerRawOutDir, fname);
            if (!fs.existsSync(srcPath)) continue;
            try {
              const st = fs.statSync(srcPath);
              if (st.size <= 0 || st.size > MIRROR_SINGLE_FILE_MAX_BYTES) {
                mirrorSkippedReason = mirrorSkippedReason || '部分大文件超过单文件 100MB 镜像上限';
                continue;
              }
              const ext = path.extname(fname);
              const base = path.basename(fname, ext);
              const knownHashHex = String(out.sha256 || '').trim();
              let buf = null;
              let hashHex = knownHashHex;
              if (!hashHex) {
                buf = await fs.promises.readFile(srcPath);
                hashHex = crypto.createHash('sha256').update(buf).digest('hex');
              }
              const sha8 = hashHex.slice(0, 8);
              const destName = `${base}-${sha8}${ext}`;
              const destPath = path.join(outDir, destName);
              const relManifestKey = path.relative(allMirroredRoot, destPath).replace(/\\/g, '/');

              assertSafeRealPathWithin(ctx.wsDir, destPath, { ensureParent: true });
              let alreadyPresent = false;
              if (fs.existsSync(destPath)) {
                const dstSt = fs.lstatSync(destPath);
                if (!dstSt.isSymbolicLink() && dstSt.isFile() && dstSt.size === (buf ? buf.length : st.size)) {
                  alreadyPresent = true;
                }
              }
              if (!alreadyPresent) {
                if (!buf) buf = await fs.promises.readFile(srcPath);
                try {
                  const fsStat = await statfsFn(ctx.wsDir);
                  const freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
                  if (Number.isFinite(freeBytes) && freeBytes < buf.length + MIRROR_MIN_FREE_BYTES) {
                    mirrorSkippedReason = '工作区所在磁盘可用空间不足（需保留至少 512MB 余量）';
                    continue;
                  }
                } catch {}
                const existingFiles = (await collectMirrorFilesRecursively(allMirroredRoot))
                  .filter((f) => {
                    if (!MIRROR_MANAGED_OUTPUT_RE.test(path.basename(f.path))) return false;
                    const fRel = path.relative(allMirroredRoot, f.path).replace(/\\/g, '/');
                    return Object.prototype.hasOwnProperty.call(manifest.files, fRel);
                  });
                let totalBytes = existingFiles.reduce((acc, f) => acc + f.size, 0);
                if (totalBytes + buf.length > effectiveMirrorMaxBytes) {
                  const sortedOld = existingFiles
                    .filter((f) => path.resolve(f.path) !== path.resolve(destPath))
                    .sort((a, b) => a.mtimeMs - b.mtimeMs);
                  for (const old of sortedOld) {
                    if (totalBytes + buf.length <= effectiveMirrorMaxBytes) break;
                    try {
                      assertSafeRealPathWithin(ctx.wsDir, old.path, { ensureParent: false });
                      fs.unlinkSync(old.path);
                      const oldRel = path.relative(allMirroredRoot, old.path).replace(/\\/g, '/');
                      delete manifest.files[oldRel];
                      manifestDirty = true;
                      totalBytes = Math.max(0, totalBytes - old.size);
                    } catch {}
                  }
                }
                if (totalBytes + buf.length <= effectiveMirrorMaxBytes) {
                  safeMirrorWriteBuffer(ctx.wsDir, destPath, buf);
                  manifest.files[relManifestKey] = {
                    jobId: job.id,
                    workflowId: wf?.id || job.workflowId || '',
                    sha256: hashHex,
                    sizeBytes: buf.length,
                    updatedAt: Date.now(),
                  };
                  manifestDirty = true;
                } else {
                  mirrorSkippedReason = '工作区输出镜像已达 512MB 总容量上限';
                  continue;
                }
              }
              recentOutRefs.push({
                jobId: job.id,
                file: `${ctx.relOutputDir}/${destName}`,
                kind: out.kind || 'image',
                sizeBytes: buf.length,
                sha256: hashHex.slice(0, 16),
                createdAt: job.finishedAt || job.createdAt || 0,
              });
            } catch (err) {
              if (String(err?.message || '').includes('安全限制')) {
                mirrorSkippedReason = err.message;
              }
            }
          }
        }
        if (manifestDirty) {
          try {
            safeMirrorWriteBuffer(ctx.wsDir, manifestPath, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
          } catch {}
        }

        if (wf) {
          const summaryDoc = {
            mirrorReadOnly: true,
            note: '此目录为系统单向只读镜像，仅供查阅；任何对本文件的直接修改不会反向导入或获得节点信任。',
            workflowId: wf.id,
            revision: rev,
            roomId: ctx.effectiveRoomId,
            name: wf.name,
            presetId: wf.presetId || '',
            kind: wf.kind || 'image',
            loaderFamily: wf.loaderFamily || 'anima',
            vramTier: wf.vramTier || 'mid_vram',
            params: wf.params || {},
            baseModels: wf.baseModels || {},
            loras: Array.isArray(wf.loras) ? wf.loras : [],
            stages: summarizeGraphStages(wf.graph || wf.rawGraph || {}),
            lastValidation: wf.lastValidation || null,
            recentOutputs: recentOutRefs.slice(-8),
            updatedAt: wf.updatedAt || Date.now(),
          };
          const pointerDoc = {
            mirrorReadOnly: true,
            ownerSlug: ctx.ownerSlug,
            roomId: ctx.effectiveRoomId,
            activeWorkflowId: wf.id,
            revision: rev,
            name: wf.name,
            summaryFile: `${ctx.relWorkflowDir}/${wfSlug}.summary.json`,
            apiFile: `${ctx.relWorkflowDir}/${wfSlug}.api.json`,
            outputDir: ctx.relOutputDir,
            updatedAt: Date.now(),
          };
          const readmeLines = [
            `<!-- 只读镜像：仅用于 AI 与用户查阅；系统禁止从镜像反向导入或授予节点信任 -->`,
            `# 创作工作流镜像：${wf.name} (\`${wf.id}\` · r${rev})`,
            ``,
            `- **所属协作室**：${ctx.effectiveRoomId || '个人创作台'}`,
            `- **当前参数与 LoRA 摘要**：\`${wfSlug}.summary.json\``,
            `- **ComfyUI API 节点图**：\`${wfSlug}.api.json\``,
            `- **成品输出镜像目录**：\`../../${ctx.relOutputDir}/\``,
            `- **正向提示词**：${String(wf.params?.positive || '（空）')}`,
            `- **负向提示词**：${String(wf.params?.negative || '（空）')}`,
            `- **采样配置**：${wf.params?.width || '-'}×${wf.params?.height || '-'} · ${wf.params?.steps || '-'}步 · CFG ${wf.params?.cfg || '-'} · ${wf.params?.sampler || '-'} / ${wf.params?.scheduler || '-'} · TiledVAE=${wf.params?.tiledVae ? '开' : '关'} · CLIP=${wf.params?.clipDevice || 'default'}`,
            `- **挂载 LoRA (${(wf.loras || []).length})**：${(wf.loras || []).length ? (wf.loras || []).map((l) => `${l.name}(${l.category === 'character' ? '角色卡·按点名' : '画风'}, ${l.enabled === false ? '停用' : '开'}, 权重=${l.strengthModel ?? 0.75})`).join('；') : '无'}`,
            ...(mirrorSkippedReason ? [`- **镜像提示**：${mirrorSkippedReason}`] : []),
          ];
          safeMirrorWriteBuffer(ctx.wsDir, path.join(wfDir, `${wfSlug}.summary.json`), Buffer.from(JSON.stringify(summaryDoc, null, 2), 'utf8'));
          safeMirrorWriteBuffer(ctx.wsDir, path.join(wfDir, `${wfSlug}.api.json`), Buffer.from(JSON.stringify(wf.graph || {}, null, 2), 'utf8'));
          safeMirrorWriteBuffer(ctx.wsDir, path.join(wfDir, 'active-workflow.json'), Buffer.from(JSON.stringify(pointerDoc, null, 2), 'utf8'));
          safeMirrorWriteBuffer(ctx.wsDir, path.join(wfDir, 'README.md'), Buffer.from(readmeLines.join('\n'), 'utf8'));
        } else {
          const emptyReadme = [
            `<!-- 只读镜像：仅用于 AI 与用户查阅 -->`,
            `# 创作工作室镜像目录（\`${ctx.effectiveRoomId || 'studio'}\`）`,
            ``,
            `当前尚未创建或绑定工作流；在创作台选择基底模板创建并绑定后，此处会自动生成只读工作流摘要与节点图。`,
          ].join('\n');
          safeMirrorWriteBuffer(ctx.wsDir, path.join(wfDir, 'README.md'), Buffer.from(emptyReadme, 'utf8'));
        }
        return {
          ok: true,
          relWorkflowDir: ctx.relWorkflowDir,
          relOutputDir: ctx.relOutputDir,
          mirroredOutputs: recentOutRefs.length,
          mirrorSkippedReason,
        };
      });
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  const buildCreativeContextSnapshot = createCreativeSnapshotBuilder({
    inspectEnvironment, findOwnerWorkflow, resolveMirrorContext, dataDir, config,
    getJobs: () => jobs, sanitizeJobForViewer, sanitizeWorkflowForViewer,
  });

  async function createWorkflowFromPreset(ownerId, { presetId, name = '', overrides = {}, autoAdapt = true } = {}) {
    const env = await inspectEnvironment();
    let wf = buildPresetWorkflow(presetId, {
      hardware: env.hardware,
      inventory: env.inventory,
      name,
      overrides,
    });
    if (autoAdapt) {
      wf = adaptWorkflowForHardware(wf, env.hardware, env.inventory).workflow;
    }
    const validation = validateWorkflowGraph(wf.graph, {
      objectInfo: env.objectInfo,
      inventory: env.inventory,
      hardware: env.hardware,
      allowUntrustedNodes: false,
    });
    const record = {
      id: uid('cwf'),
      ownerId: String(ownerId),
      revision: 1,
      ...wf,
      trustedGraphHash: '',
      lastValidation: validation,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    workflows.unshift(record);
    saveWorkflows();
    await syncWorkspaceMirror(ownerId, { workflowId: record.id }).catch(() => {});
    return { workflow: record, validation, env };
  }

  async function importRawWorkflowJson(ownerId, { name = '导入工作流', rawGraph, autoAdapt = true } = {}) {
    if (!rawGraph || typeof rawGraph !== 'object') {
      throw new Error('工作流 JSON 不能为空');
    }
    if (Array.isArray(rawGraph.nodes) && Array.isArray(rawGraph.links)) {
      throw new Error('检测到这是 ComfyUI 画布保存格式，请在 ComfyUI 菜单开启 Dev Mode 后点击「Save (API Format)」导出 API JSON 再导入');
    }
    const sanitizedRaw = sanitizeImportedGraphMeta(rawGraph);
    const env = await inspectEnvironment();
    let record = {
      id: uid('cwf'),
      ownerId: String(ownerId),
      revision: 1,
      mode: 'raw',
      presetId: '',
      kind: Object.values(sanitizedRaw).some((n) => /Video|WanImageToVideo|LTXV|VHS_VideoCombine|SaveAnimatedWEBP/i.test(String(n?.class_type || '')))
        ? 'video'
        : 'image',
      loaderFamily: 'custom',
      name: String(name || '导入工作流').trim().slice(0, 80) || '导入工作流',
      description: '外部导入的 ComfyUI API 工作流',
      vramTier: env.hardware.vramTier,
      baseModels: {},
      params: {},
      loras: [],
      allowUntrustedNodes: false,
      trustedGraphHash: '',
      rawGraph: cloneGraph(sanitizedRaw),
      graph: cloneGraph(sanitizedRaw),
      managedLoraNodeIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    let patches = [];
    if (autoAdapt) {
      const adapted = adaptWorkflowForHardware(record, env.hardware, env.inventory);
      record = { ...record, ...adapted.workflow };
      patches = adapted.patches;
    } else {
      const compiled = compileWorkflowGraph(record, { inventory: env.inventory, hardware: env.hardware });
      record.graph = compiled.graph;
      record.managedLoraNodeIds = compiled.managedLoraNodeIds;
    }

    const validation = validateWorkflowGraph(record.graph, {
      objectInfo: env.objectInfo,
      inventory: env.inventory,
      hardware: env.hardware,
      allowUntrustedNodes: false,
      trustedGraphHash: '',
    });
    record.lastValidation = validation;
    workflows.unshift(record);
    saveWorkflows();
    await syncWorkspaceMirror(ownerId, { workflowId: record.id }).catch(() => {});
    return { workflow: record, validation, patches, env };
  }

  /**
   * 角色触发词守门（2026-12-23）：
   *  1) 提示词里一个角色触发词都没有，但命中某张已挂载角色卡 ≥2 个「有辨识度」外观标签 → 把该卡触发词补到开头；
   *  2) 提示词里出现 ≥2 个角色触发词 → 只保留第一个（多卡叠加会画成四不像），其余触发词与其外观标签一并剔除。
   * 返回 { positive, notes }；不改动 LoRA 链与权重。
   */
  function ensureCharacterTriggersInPositive(positive, wf) {
    let text = String(positive || '');
    const notes = { autofilled: [], removedExtra: [] };
    if (!text.trim() || !Array.isArray(wf?.loras)) return { positive: text, notes };
    const metaMap = readLoraMetaMap(dataDir);
    const cards = wf.loras
      .filter((l) => l && l.enabled !== false)
      .map((l) => {
        const meta = metaMap[l.name] || {};
        const cat = inferLoraCategory(l.name, { ...meta, aliases: l.aliases || meta.aliases, category: l.category || meta.category });
        if (cat !== 'character') return null;
        const trig = String(l.triggerWords || meta.triggerWords || '').split(',')[0].trim();
        return { name: String(l.name || ''), trig, look: String(meta.appearance || l.appearance || '').split(',').map((s) => s.trim()).filter(Boolean) };
      })
      .filter((c) => c && c.trig);
    if (!cards.length) return { positive: text, notes };
    const norm = (s) => String(s || '').toLowerCase().replace(/[_()]/g, ' ').replace(/\s+/g, ' ').trim();
        const esc = (s) => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
    const hasTrig = (t) => text.toLowerCase().includes(String(t).toLowerCase());
    const present = cards.filter((c) => hasTrig(c.trig));
    // 2) 多卡叠加：只保留第一个出现的
    if (present.length >= 2) {
      const order = present.map((c) => ({ c, idx: text.toLowerCase().indexOf(c.trig.toLowerCase()) })).sort((a, b) => a.idx - b.idx);
      const keep = order[0].c;
      for (const { c } of order.slice(1)) {
        text = text.replace(new RegExp(`(^|[^\\w])${esc(c.trig)}([^\\w]|$)`, 'gi'), '$1');
        for (const tag of c.look) {
          const n = norm(tag);
          if (n.length >= 5 && !/^(?:long |short |very long )?(?:hair|eyes?|twintails|ponytail|braid|breasts?|large breasts|small breasts|smile|blush|hat|gloves|dress|skirt)$/i.test(n)) {
            text = text.replace(new RegExp(`(^|[^\\w])${esc(tag)}([^\\w]|$)`, 'gi'), '$1');
          }
        }
        notes.removedExtra.push(c.name);
      }
      text = text.replace(/,\s*,/g, ',').replace(/^(\s*,\s*)+/, '').trim();
      return { positive: text, notes };
    }
    // 已经恰好有一个角色的触发词：正常状态，原样返回
    if (present.length === 1) return { positive: text, notes };
    // 1) 没有任何触发词：按外观识别并补齐
    const GENERIC_ONLY = /^(?:long |short |very long )?(?:hair|eyes?|twintails|ponytail|braid|breasts?|large breasts|small breasts|smile|blush|hat|gloves|dress|skirt)$/i;
    const posN = norm(text);
    let best = null;
    for (const c of cards) {
      const distinct = c.look.map(norm).filter((t) => t.length >= 5 && !GENERIC_ONLY.test(t));
      const hits = distinct.filter((t) => posN.includes(t)).length;
      if (distinct.length >= 2 && hits >= 2 && (!best || hits > best.hits)) best = { c, hits };
    }
    if (best) {
      text = `${best.c.trig}, ${text.replace(/^,\s*/, '')}`;
      notes.autofilled.push(best.c.name);
    }
    return { positive: text, notes };
  }

  async function _updateWorkflowUnlocked(ownerId, workflowId, patch = {}, { allowTrustFlagChange = false, mirrorRoomId = '', mirrorWorkspaceDir = '' } = {}) {
    const original = findOwnerWorkflow(ownerId, workflowId);
    if (!original) throw Object.assign(new Error('工作流不存在'), { status: 404 });
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Object.assign(new Error('工作流参数无效'), { status: 400 });
    // 验证和编译在副本上进行。失败时既不污染当前对象，也不改变已授权的图。
    const wf = structuredClone(original);
    const env = await inspectEnvironment();
    if (patch.communityEnhancerId) {
      const item = evaluateEnhancersAgainstInventory(env.inventory, env.hardware).items.find(e => e.id === patch.communityEnhancerId);
      patch = communityPatch(wf, item);
      if (!patch) throw Object.assign(new Error('模型尚未就绪或工作流不兼容，请刷新推荐基底并重选。'), { status: 400 });
    }
    let graphOrConfigMutated = false;
    let structuralOrNodeMutated = false;
    const prevUntrustedSig = wf.allowUntrustedNodes && wf.trustedGraphHash
      ? (validateWorkflowGraph(wf.graph, { allowUntrustedNodes: false }).untrustedNodes || []).map((u) => `${u.id}:${u.classType}`).sort().join('|')
      : '';

    if (patch.mode === 'preset' || patch.mode === 'raw') {
      if (wf.mode !== patch.mode) graphOrConfigMutated = true;
      wf.mode = patch.mode;
      if (wf.mode === 'preset') wf.rawGraph = null;
    }
    if (typeof patch.name === 'string' && patch.name.trim()) {
      wf.name = patch.name.trim().slice(0, 80);
    }
    if (typeof patch.description === 'string') {
      wf.description = patch.description.trim().slice(0, 1000);
    }
    if (patch.params && typeof patch.params === 'object') {
      // 2026-12-23 治本：保存提示词时做「角色触发词守门」。工作流提示词一旦丢了触发词，之后不管谁出图都会画成路人，
      // 所以在写入工作流这一步就保证：描述了某张角色卡的外观 → 必须带它的触发词；多张卡同时出现 → 只保留第一张。
      try {
        const fixed = patch.replaceExactSnapshot ? { positive: String(patch.params.positive ?? '') } : ensureCharacterTriggersInPositive(String(patch.params.positive ?? ''), wf);
        if (fixed.positive !== String(patch.params.positive ?? '')) {
          patch.params = { ...patch.params, positive: fixed.positive };
          wf._lastTriggerGuard = { at: Date.now(), ...fixed.notes };
        }
      } catch {}
      wf.params = patch.replaceExactSnapshot ? { ...patch.params } : { ...(wf.params || {}), ...patch.params };
      graphOrConfigMutated = true;
    }
    if (patch.baseModels && typeof patch.baseModels === 'object') {
      wf.baseModels = patch.replaceExactSnapshot ? { ...patch.baseModels } : { ...(wf.baseModels || {}), ...patch.baseModels };
      graphOrConfigMutated = true;
    }
    if (Array.isArray(patch.loras)) {
      wf.loras = patch.loras.map((l) => {
        const rawCat = normalizeLoraCategory(l?.category);
        const rawMode = typeof l?.activationMode === 'string' ? l.activationMode.trim() : '';
        const item = {
          name: String(l?.name || '').trim(),
          strengthModel: Number.isFinite(Number(l?.strengthModel ?? l?.strength))
            ? Math.max(-2, Math.min(2, Number(l?.strengthModel ?? l?.strength)))
            : 0.75,
          strengthClip: Number.isFinite(Number(l?.strengthClip))
            ? Math.max(-2, Math.min(2, Number(l?.strengthClip)))
            : Number.isFinite(Number(l?.strengthModel ?? l?.strength))
              ? Math.max(-2, Math.min(2, Number(l?.strengthModel ?? l?.strength)))
              : 0.75,
          enabled: l?.enabled !== false,
          triggerWords: String(l?.triggerWords || '').trim().slice(0, 300),
      suppressAliases: String(l?.suppressAliases || '').trim().slice(0, 800),
          aliases: String(l?.aliases || '').trim().slice(0, 200),
        };
        if (rawCat) {
          item.category = rawCat;
          item.activationMode = normalizeLoraActivationMode(rawMode, rawCat);
        } else if (rawMode) {
          item.activationMode = rawMode === 'on_mention' ? 'on_mention' : 'always';
        }
        return item;
      }).filter((l) => l.name);
      graphOrConfigMutated = true;
    }
    if (patch.rawGraph && typeof patch.rawGraph === 'object') {
      if (Array.isArray(patch.rawGraph.nodes)) {
        throw new Error('请使用 ComfyUI API Format JSON 更新工作流图');
      }
      wf.mode = 'raw';
      wf.rawGraph = sanitizeImportedGraphMeta(patch.rawGraph);
      wf.managedLoraNodeIds = [];
      graphOrConfigMutated = true;
      structuralOrNodeMutated = true;
    }
    if (Array.isArray(patch.nodePatches) && patch.nodePatches.length) {
      const targetGraph = cloneGraph(wf.mode === 'raw' && wf.rawGraph ? wf.rawGraph : wf.graph);
      for (const np of patch.nodePatches) {
        const nid = String(np?.nodeId || '').trim();
        if (!nid || !targetGraph[nid]) continue;
        if (np.inputs && typeof np.inputs === 'object') {
          targetGraph[nid].inputs = { ...(targetGraph[nid].inputs || {}), ...np.inputs };
        }
      }
      if (wf.mode === 'raw') wf.rawGraph = targetGraph;
      else wf.graph = targetGraph;
      graphOrConfigMutated = true;
      structuralOrNodeMutated = true;
    }

    if (wf.mode === 'preset' || wf.rawGraph) {
      const loraSel = selectWorkflowLorasForExecution({
        workflow: wf,
        dataDir,
        comfyDir: config.comfyDir,
        extraModelsDir: config.comfyModelsDir,
        promptTexts: [String(wf.params?.positive || '')],
      });
      const previewWf = { ...wf, loras: loraSel.executionLoras };
      const compiled = compileWorkflowGraph(previewWf, { inventory: env.inventory, hardware: env.hardware });
      if (compiled.loraWarning && Array.isArray(patch.loras)) {
        throw Object.assign(new Error(compiled.loraWarning), { status: 400 });
      }
      wf.graph = compiled.graph;
      wf.managedLoraNodeIds = compiled.managedLoraNodeIds;
    }
    if (patch.autoAdapt) {
      const adapted = adaptWorkflowForHardware(wf, env.hardware, env.inventory);
      Object.assign(wf, adapted.workflow);
      const loraSelAfter = selectWorkflowLorasForExecution({
        workflow: wf,
        dataDir,
        comfyDir: config.comfyDir,
        extraModelsDir: config.comfyModelsDir,
        promptTexts: [String(wf.params?.positive || '')],
      });
      if (loraSelAfter.skippedCharacters.length && (wf.mode === 'preset' || wf.rawGraph)) {
        const recompiled = compileWorkflowGraph({ ...wf, loras: loraSelAfter.executionLoras }, {
          inventory: env.inventory,
          hardware: env.hardware,
        });
        wf.graph = recompiled.graph;
        wf.managedLoraNodeIds = recompiled.managedLoraNodeIds;
      }
      graphOrConfigMutated = true;
      structuralOrNodeMutated = true;
    }

    if (graphOrConfigMutated && !allowTrustFlagChange) {
      if (structuralOrNodeMutated) {
        // Any change to rawGraph, nodePatches, or hardware adaptation invalidates prior human trust consent.
        wf.allowUntrustedNodes = false;
        wf.trustedGraphHash = '';
      } else if (wf.allowUntrustedNodes && wf.trustedGraphHash) {
        // Safe param/LoRA edits preserve human trust as long as the exact set of untrusted custom nodes is unchanged.
        const nextUntrustedSig = (validateWorkflowGraph(wf.graph, { allowUntrustedNodes: false }).untrustedNodes || []).map((u) => `${u.id}:${u.classType}`).sort().join('|');
        if (nextUntrustedSig === prevUntrustedSig) {
          wf.trustedGraphHash = computeWorkflowTrustFingerprint(wf.graph);
        } else {
          wf.allowUntrustedNodes = false;
          wf.trustedGraphHash = '';
        }
      }
    }
    if (allowTrustFlagChange && typeof patch.allowUntrustedNodes === 'boolean') {
      if (patch.allowUntrustedNodes) {
        wf.allowUntrustedNodes = true;
        wf.trustedGraphHash = computeWorkflowTrustFingerprint(wf.graph);
      } else {
        wf.allowUntrustedNodes = false;
        wf.trustedGraphHash = '';
      }
    }

    wf.lastValidation = validateWorkflowGraph(wf.graph, {
      objectInfo: env.objectInfo,
      inventory: env.inventory,
      hardware: env.hardware,
      allowUntrustedNodes: Boolean(wf.allowUntrustedNodes),
      trustedGraphHash: String(wf.trustedGraphHash || ''),
    });
    wf.revision = getWorkflowRevision(wf) + 1;
    wf.updatedAt = Date.now();
    atomicWriteJson(workflowsFile, workflows.map(item => item === original ? wf : item));
    Object.assign(original, wf);
    activeWorkflowPrompts.delete(original);
    await syncWorkspaceMirror(ownerId, {
      workflowId: wf.id,
      roomId: mirrorRoomId,
      workspaceDir: mirrorWorkspaceDir,
    }).catch(() => {});
    return { workflow: original, validation: wf.lastValidation, env };
  }

  async function updateWorkflow(ownerId, workflowId, patch = {}, opts = {}) {
    return withWorkflowLock(workflowId, () => _updateWorkflowUnlocked(ownerId, workflowId, patch, opts));
  }

  /**
   * Atomically check `expectedRevision` & `expectedBaseHash` inside `withWorkflowLock`
   * before mutating a workflow (eliminates CLI/Studio concurrent overwrite races).
   */
  async function applyComfyActionWithLock(ownerId, workflowId, {
    expectedRevision = 0,
    expectedBaseHash = '',
    turnStartSnapshot = null,
    patchInput = {},
    roomId = '',
    workspaceDir = '',
  } = {}) {
    return withWorkflowLock(workflowId, async () => {
      const wf = findOwnerWorkflow(ownerId, workflowId);
      if (!wf) {
        return { ok: false, status: 404, error: '绑定的工作流不存在或已被删除' };
      }
      const liveRev = getWorkflowRevision(wf);
      const liveHash = computeWorkflowActionHash(wf);
      if ((expectedRevision && liveRev !== expectedRevision) || (expectedBaseHash && liveHash !== expectedBaseHash)) {
        return {
          ok: false,
          status: 409,
          conflict: true,
          currentRevision: liveRev,
          currentHash: liveHash,
          conflictDiff: describeWorkflowConflictDiff(turnStartSnapshot, wf),
          error: '在你讨论或确认期间，工作流刚刚被改动过（版本冲突），请查看最新差异后重新提议',
        };
      }
      const { loraMetaUpdates, ...workflowPatch } = (patchInput && typeof patchInput === 'object') ? patchInput : {};
      if (Array.isArray(loraMetaUpdates) && loraMetaUpdates.length) {
        let wfLorasTouched = false;
        for (const item of loraMetaUpdates) {
          if (!item || !item.loraName) continue;
          const hasPos = typeof item.fixedPrompt === 'string';
          const hasNeg = typeof item.fixedNegative === 'string';
          const hasTrig = typeof item.triggerWords === 'string';
          const hasAlias = typeof item.aliases === 'string';
          const hasApp = typeof item.appearance === 'string';
          const hasSuppress = typeof item.suppressAliases === 'string';
          const hasCat = typeof item.category === 'string';
          const hasMode = typeof item.activationMode === 'string';
          const hasRecStr = Number.isFinite(Number(item.recommendedStrength));
          const hasNotes = typeof item.notes === 'string';
          if (!hasPos && !hasNeg && !hasTrig && !hasAlias && !hasApp && !hasSuppress && !hasCat && !hasMode && !hasRecStr && !hasNotes) continue;
          updateLoraMeta({
            dataDir,
            loraName: item.loraName,
            ...(hasPos ? { fixedPrompt: item.fixedPrompt } : {}),
            ...(hasNeg ? { fixedNegative: item.fixedNegative } : {}),
            ...(hasTrig ? { triggerWords: item.triggerWords } : {}),
            ...(hasAlias ? { aliases: item.aliases } : {}),
            ...(hasApp ? { appearance: item.appearance } : {}),
            ...(hasSuppress ? { suppressAliases: item.suppressAliases } : {}),
            ...(hasCat ? { category: item.category } : {}),
            ...(hasRecStr ? { recommendedStrength: Number(item.recommendedStrength) } : {}),
            ...(hasNotes ? { notes: item.notes } : {}),
          });
          if ((hasTrig || hasAlias || hasSuppress || hasCat || hasMode) && Array.isArray(wf?.loras)) {
            const normTarget = String(item.loraName).replace(/\\/g, '/').toLowerCase();
            for (const entry of wf.loras) {
              if (!entry) continue;
              if (String(entry.name || '').replace(/\\/g, '/').toLowerCase() === normTarget) {
                if (hasTrig) entry.triggerWords = item.triggerWords;
                if (hasAlias) entry.aliases = item.aliases;
                if (hasSuppress) entry.suppressAliases = item.suppressAliases;
                if (hasCat) entry.category = item.category;
                if (hasMode) entry.activationMode = item.activationMode;
                wfLorasTouched = true;
              }
            }
          }
        }
        if (wfLorasTouched) saveWorkflows();
      }
      const hasWorkflowPatch = Object.keys(workflowPatch).length > 0;
      if (!hasWorkflowPatch) {
        return {
          ok: true,
          workflow: wf,
          validation: wf.lastValidation || null,
          afterRevision: liveRev,
          afterHash: liveHash,
        };
      }
      const { workflow, validation } = await _updateWorkflowUnlocked(ownerId, workflowId, workflowPatch, {
        allowTrustFlagChange: false,
        mirrorRoomId: roomId,
        mirrorWorkspaceDir: workspaceDir,
      });
      return {
        ok: true,
        workflow,
        validation,
        afterRevision: getWorkflowRevision(workflow),
        afterHash: computeWorkflowActionHash(workflow),
      };
    });
  }

  async function restoreWorkflowWithLock(ownerId, workflowId, {
    expectedRevision = 0,
    expectedAfterHash = '',
    beforeSnap = null,
    currentSnapshot = null,
    roomId = '',
    workspaceDir = '',
  } = {}) {
    return withWorkflowLock(workflowId, async () => {
      const wf = findOwnerWorkflow(ownerId, workflowId);
      if (!wf) {
        return { ok: false, status: 404, error: '关联的工作流已不存在，无法撤销' };
      }
      if (!beforeSnap || typeof beforeSnap !== 'object') {
        return { ok: false, status: 400, error: '缺少撤销前工作流快照' };
      }
      const liveRev = getWorkflowRevision(wf);
      const liveHash = computeWorkflowActionHash(wf);
      if ((expectedRevision && liveRev !== expectedRevision) || (expectedAfterHash && liveHash !== expectedAfterHash)) {
        return {
          ok: false,
          status: 409,
          conflict: true,
          currentRevision: liveRev,
          currentHash: liveHash,
          conflictDiff: describeWorkflowConflictDiff(currentSnapshot || beforeSnap, wf),
          error: '之后工作流又被修改过，无法直接撤销，请让助手按你的新需求重新调整',
        };
      }
      const restorePatch = {
        mode: beforeSnap.mode === 'raw' ? 'raw' : 'preset',
        name: beforeSnap.name,
        description: beforeSnap.description,
        params: beforeSnap.params || {},
        baseModels: beforeSnap.baseModels || {},
        loras: Array.isArray(beforeSnap.loras) ? beforeSnap.loras : [],
        replaceExactSnapshot: true,
      };
      if (beforeSnap.mode === 'raw' && beforeSnap.rawGraph) {
        restorePatch.rawGraph = beforeSnap.rawGraph;
      }
      const { workflow, validation } = await _updateWorkflowUnlocked(ownerId, workflowId, restorePatch, {
        allowTrustFlagChange: false,
        mirrorRoomId: roomId,
        mirrorWorkspaceDir: workspaceDir,
      });
      return {
        ok: true,
        workflow,
        validation,
        afterRevision: getWorkflowRevision(workflow),
        afterHash: computeWorkflowActionHash(workflow),
      };
    });
  }

  async function processQueue() {
    if (queueBusy) return;
    queueBusy = true;
    try {
      while (!disposed && runtimeQueue.length) {
        const item = runtimeQueue.shift();
        if (!item) continue;
        const job = jobs.find((j) => j.id === item.jobId);
        if (!job || job.status === 'cancelled') continue;
        await runSingleJob(job, item);
      }
    } finally {
      queueBusy = false;
      activeJobId = '';
      activeAbortController = null;
      activeJobComfyDispatched = false;
      computeHub.onComfyIdle().catch(() => {});
    }
  }

  function clampBatchCount(raw) {
    const n = Math.round(Number(raw) || 1);
    return Math.max(1, Math.min(200, Number.isFinite(n) ? n : 1));
  }

  function applyFastDraftOverrides(wf, overrides = {}, fastDraft = false) {
    const out = { ...(overrides && typeof overrides === 'object' ? overrides : {}) };
    if (fastDraft && wf?.mode === 'preset' && wf?.kind === 'image') {
      out.hiresEnabled = false;
      const baseSteps = Number(out.steps ?? wf.params?.steps ?? 12);
      if (out.steps === undefined && Number.isFinite(baseSteps) && baseSteps > 16) {
        out.steps = 12;
      }
    }
    return out;
  }

  function resolveCardSeed(baseSeed, batchIndex = 0) {
    const n = Number(baseSeed);
    if (Number.isFinite(n) && n >= 0) {
      const s = Math.round(n);
      if (batchIndex === 0) return s;
      return ((s + batchIndex) % 2147483647) || 1;
    }
    return Math.floor(Math.random() * 2147483647) + 1;
  }

  async function runSingleJob(job, queueItem = {}) {
    const overrides = queueItem?.overrides || {};
    const lorasOverride = Array.isArray(queueItem?.lorasOverride) ? queueItem.lorasOverride : null;
    const comicMeta = queueItem?.comicMeta || job.comicMeta || null;
    const batchTotal = clampBatchCount(queueItem?.batchCount ?? job.batchTotal ?? 1);
    const isFastDraft = Boolean(queueItem?.fastDraft ?? job.fastDraft);
    const expectedRevision = queueItem?.expectedRevision;
    const expectedTrustHash = queueItem?.expectedTrustHash;
    const expectedActionHash = queueItem?.expectedActionHash;
    const preRunAuthCheck = queueItem?.preRunAuthCheck || null;

    const wfInitial = findOwnerWorkflow(job.ownerId, job.workflowId);
    if (!wfInitial) {
      job.status = 'failed';
      job.error = '关联的工作流已被删除';
      job.finishedAt = Date.now();
      saveJobs();
      if (comicMeta) {
        comicManager.recordPanelRenderResult(job.ownerId, comicMeta, {
          status: 'error',
          jobId: job.id,
          error: job.error,
        });
      }
      emitJobSse(job.id, 'job-error', { job: sanitizeJobForViewer(job) });
      return;
    }

    activeJobId = job.id;
    activeAbortController = new AbortController();
    activeJobComfyDispatched = false;
    processManager.markActivity();
    job.status = 'running';
    job.startedAt = Date.now();
    job.batchTotal = batchTotal;
    job.batchCompleted = 0;
    job.batchCurrent = 0;
    job.fastDraft = isFastDraft;
    job.completedNodes = [];
    saveJobs();
    if (comicMeta) {
      comicManager.recordPanelRenderResult(job.ownerId, comicMeta, {
        status: 'running',
        jobId: job.id,
      });
    }
    emitJobSse(job.id, 'job-start', { job: sanitizeJobForViewer(job) });

    try {
      if (disposed) return;
      const cachedInitial = queueItem?.initialEnv;
      let env = null;
      if (cachedInitial?.revision === inventoryRevision && cachedInitial.client && cachedInitial.objectInfo && (Date.now() - (cachedInitial.inspectedAt || 0)) < 2500) {
        const liveHealth = await cachedInitial.client.health();
        if (liveHealth?.online && cachedInitial.revision === inventoryRevision) {
          env = { ...cachedInitial, health: liveHealth };
        }
      }
      if (!env) {
        env = await inspectEnvironment({ refreshObjectInfo: false });
      }
      if (disposed) return;
      if (!env.health.online && queueItem?.canAutoStart === true) {
        job.progress = { value: 0, max: 0, percent: 0, node: '', nodeTitle: '正在启动本地 ComfyUI…' };
        emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: job.attempt, completedNodes: job.completedNodes, batchCurrent: job.batchCurrent, batchTotal });
        const sharedStart = processManager.ensureStarted({
          onProgress: (p) => {
            if (disposed || job.status === 'cancelled' || activeAbortController?.signal?.aborted) return;
            job.progress = { value: 0, max: 0, percent: 0, node: '', nodeTitle: p?.message || '正在启动本地 ComfyUI…' };
            emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: job.attempt, completedNodes: job.completedNodes, batchCurrent: job.batchCurrent, batchTotal });
          },
        });
        sharedStart.catch(() => {});
        const waitAbort = new Promise((_, reject) => {
          if (activeAbortController.signal.aborted) return reject(new Error('任务已被用户取消'));
          activeAbortController.signal.addEventListener('abort', () => reject(new Error('任务已被用户取消')), { once: true });
        });
        await Promise.race([sharedStart, waitAbort]);
        if (disposed) return;
        env = await inspectEnvironment({ refreshObjectInfo: true });
      } else if (!env.objectInfo) {
        env = await inspectEnvironment({ refreshObjectInfo: true });
      }
      if (disposed) return;
      if (!env.health.online) {
        throw new Error(`未连接到本机 ComfyUI（${config.comfyUrl}），请先启动 ComfyUI`);
      }

      if (typeof preRunAuthCheck === 'function') {
        const authAgain = await preRunAuthCheck();
        if (!authAgain?.ok) {
          throw new Error(authAgain?.error || '启动等待期间权限或房间状态已变更，已中止执行');
        }
      }
      const wf = findOwnerWorkflow(job.ownerId, job.workflowId);
      if (!wf) throw new Error('关联的工作流已被删除');
      if (expectedRevision !== undefined && expectedRevision !== null && getWorkflowRevision(wf) !== expectedRevision) {
        throw new Error('等待 ComfyUI 启动期间工作流已被修改，为防执行过期配置已中止，请重新确认后再运行');
      }
      if (expectedTrustHash !== undefined && String(wf.trustedGraphHash || '') !== expectedTrustHash) {
        throw new Error('等待 ComfyUI 启动期间工作流信任签名已变化，请重新确认节点授权后再运行');
      }
      if (expectedActionHash && computeWorkflowActionHash(wf) !== expectedActionHash) {
        throw new Error('等待 ComfyUI 启动期间工作流参数或 LoRA 已被修改，已中止提交');
      }

      // 接力提示词只影响运行期间的视图，不能污染下一张的版本/参数校验。
      if (overrides.syncWorkflowPrompt === true) {
        const preview = {};
        for (const key of ['positive', 'negative']) {
          if (typeof overrides[key] === 'string' && overrides[key].trim()) preview[key] = overrides[key].trim();
        }
        activeWorkflowPrompts.set(wf, preview);
      }
      const effectiveOverrides = applyFastDraftOverrides(wf, overrides, isFastDraft);
      const { workingWf: baseWorkingWf } = resolveWorkflowForRun(wf, {
        overrides: effectiveOverrides,
        lorasOverride,
      });
      // 2026-12-23 手指/脚趾防畸形兜底 + 正负向自相矛盾词自动清理：
      // 1) 普通生图/批量出图也默认自动补齐 ANATOMY_GUARD_NEGATIVE_TAGS（防止助手改写 negative 时把防多指/少指/多脚趾/少脚趾保护词弄丢）
      // 2) 若正向提示词明确写了某个词（如 thick white stockings），自动从负向里剔除同名冲突词，防止左右互搏
      if (baseWorkingWf?.params && baseWorkingWf.mode === 'preset') {
        const isVid = baseWorkingWf.kind === 'video';
        let nextNeg = appendAnatomyGuardTags(baseWorkingWf.params.negative || '', { isVideo: isVid });
        const posLow = String(baseWorkingWf.params.positive || '').toLowerCase();
        const strippedConflicts = [];
        if (posLow && nextNeg) {
          nextNeg = nextNeg
            .split(/[,，]+/)
            .map((t) => t.trim())
            .filter((t) => {
              if (!t) return false;
              const low = t.toLowerCase();
              if (low.length >= 6 && posLow.includes(low)) {
                strippedConflicts.push(t);
                return false;
              }
              return true;
            })
            .join(', ');
        }
        baseWorkingWf.params.negative = nextNeg;
        // 2026-12-23 可追溯 GenerationRecipe 快照：每张图记录最终编译条件，方便复现与归因
        job.recipe = {
          workflowId: wf.id,
          workflowRev: getWorkflowRevision(wf),
          loaderFamily: baseWorkingWf.loaderFamily || '',
          positive: String(baseWorkingWf.params.positive || '').slice(0, 2000),
          negative: String(nextNeg || '').slice(0, 1500),
          width: baseWorkingWf.params.width,
          height: baseWorkingWf.params.height,
          steps: baseWorkingWf.params.steps,
          cfg: baseWorkingWf.params.cfg,
          sampler: baseWorkingWf.params.sampler,
          scheduler: baseWorkingWf.params.scheduler,
          hiresEnabled: Boolean(baseWorkingWf.params.hiresEnabled),
          strippedConflicts,
        };
      }
      // ComfyUI validates combo values literally. Keep library keys portable, use its advertised spelling only for execution.
      if(baseWorkingWf.mode==='preset'&&Array.isArray(baseWorkingWf.loras)){
        const names=env.objectInfo?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0]||env.objectInfo?.LoraLoader?.input?.required?.lora_name?.[0];
        if(Array.isArray(names)){
          const byKey=new Map(names.map(n=>[String(n).replaceAll('\\','/'),n]));
          baseWorkingWf.loras=baseWorkingWf.loras.map(l=>({...l,name:byKey.get(String(l.name).replaceAll('\\','/'))||l.name}));
        }
      }
      const baseCompiled = compileWorkflowGraph(baseWorkingWf, { inventory: env.inventory, hardware: env.hardware });
      const validation = validateWorkflowGraph(baseCompiled.graph, {
        objectInfo: env.objectInfo,
        inventory: env.inventory,
        hardware: env.hardware,
        allowUntrustedNodes: Boolean(wf.allowUntrustedNodes),
        trustedGraphHash: resolveCompiledTrustHash(wf, baseCompiled.graph),
      });
      job.vramEstimate = validation.vramEstimate;
      if (!validation.executable) {
        const reason = validation.errors[0]
          || (validation.requiresUserTrust ? '包含未经机主确认的外部自定义节点（或工作流修改后授权已失效），已拦截自动执行' : '工作流校验未通过');
        throw new Error(reason);
      }

      if (config.autoFreeVramBeforeRun && env.hardware.vramContention) {
        await env.client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: true }).catch(() => {});
      }

      const collectOutputsFromNodeMap = (nodeOutputs) => {
        const out = [];
        if (!nodeOutputs || typeof nodeOutputs !== 'object') return out;
        for (const [nodeId, outObj] of Object.entries(nodeOutputs)) {
          if (!outObj || typeof outObj !== 'object') continue;
          for (const listKey of ['images', 'gifs', 'videos', 'latents']) {
            const arr = outObj[listKey];
            if (!Array.isArray(arr)) continue;
            for (const item of arr) {
              if (item?.filename && item.type !== 'temp') out.push({ ...item, nodeId });
            }
          }
        }
        return out;
      };

      const extractHistoryErrorMsg = (histEntry) => {
        const msgs = Array.isArray(histEntry?.status?.messages) ? histEntry.status.messages : [];
        for (const m of msgs) {
          if (Array.isArray(m) && m[0] === 'execution_error') {
            return String(m[1]?.exception_message || m[1]?.exception_type || 'ComfyUI 节点执行出错');
          }
        }
        if (histEntry?.status?.status_str === 'error') return 'ComfyUI 节点执行出错';
        return '';
      };

      const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(job.ownerId));
      fs.mkdirSync(ownerOutDir, { recursive: true });
      const savedOutputs = [];
      const baseSeedParam = effectiveOverrides.seed ?? wf.params?.seed;
      const rawKeyframes = normalizeVideoKeyframes(queueItem?.videoKeyframes ?? effectiveOverrides.videoKeyframes);
      const isKeyframeBridge = wf.kind === 'video' && rawKeyframes.length >= 2;
      const segPrompts = Array.isArray(queueItem?.videoSegmentPrompts)
        ? queueItem.videoSegmentPrompts
        : (Array.isArray(baseWorkingWf.params?.videoSegmentPrompts) ? baseWorkingWf.params.videoSegmentPrompts : []);
      const isMulticamCut = isKeyframeBridge
        && rawKeyframes.every((k) => k.hardCut === true)
        && (effectiveOverrides?.shootingStyle === 'multicam_cut' || segPrompts.length >= rawKeyframes.length);
      const segTotal = wf.kind === 'video'
        ? (isKeyframeBridge
          ? clampVideoSegments(isMulticamCut ? rawKeyframes.length : (rawKeyframes.length - 1))
          : clampVideoSegments(queueItem?.videoSegments ?? job.videoSegmentTotal ?? effectiveOverrides.videoSegments ?? wf.params?.videoSegments ?? 1))
        : 1;
      const isChain = isKeyframeBridge || segTotal > 1;
      // Evict leftover image/upscaler models from RAM & VRAM before starting heavy video models (e.g. Wan 2.2 MoE 25 GB RAM)
      if (wf.kind === 'video' && typeof env.client?.freeMemory === 'function') {
        await env.client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: true }).catch(() => {});
      }

      for (let b = 0; b < batchTotal; b += 1) {
        if (disposed || activeAbortController.signal.aborted || job.status === 'cancelled') {
          throw new Error('任务已被用户取消');
        }
        const keepNativeSeed = wf.mode === 'raw' && (wf.allowUntrustedNodes || (baseSeedParam == null && batchTotal === 1));
        const nativeSampler = keepNativeSeed && Object.values(baseCompiled.graph).find(n => ['KSampler', 'KSamplerAdvanced', 'RandomNoise', 'SamplerCustom'].includes(n?.class_type));
        const cardSeed = keepNativeSeed ? (nativeSampler?.inputs?.seed ?? nativeSampler?.inputs?.noise_seed ?? null) : resolveCardSeed(baseSeedParam, b);
        const cardStartedAt = Date.now();
        const cardWorkingWf = JSON.parse(JSON.stringify(baseWorkingWf));
        if (!keepNativeSeed) cardWorkingWf.params = { ...(cardWorkingWf.params || {}), seed: cardSeed };

        job.batchCurrent = b + 1;
        job.currentSeed = cardSeed;
        job.videoSegmentTotal = segTotal;

        const runCompiledSegment = async (segWorkingWf, segIdx) => {
          const cardCompletedSet = new Set();
          let lastActiveNode = '';
          const compileRes = compileWorkflowGraph(segWorkingWf, { inventory: env.inventory, hardware: env.hardware });
          let currentGraph = compileRes.graph;
          for (const node of Object.values(currentGraph)) {
            const type = node.class_type;
            const field = type === 'UpscaleModelLoader' ? 'model_name'
              : (type === 'LoraLoaderModelOnly' || type === 'LoraLoader') ? 'lora_name' : '';
            if (field && node.inputs?.[field]) {
              node.inputs[field] = liveModelName(env.objectInfo, type, field, node.inputs[field]);
            }
          }
          const tailFrameNodeId = !isKeyframeBridge && isChain && segIdx < segTotal - 1 ? String(compileRes.tailFrameNodeId || '') : '';
          const tailLatentNodeId = !isKeyframeBridge && isChain && segIdx < segTotal - 1 ? String(compileRes.tailLatentNodeId || '') : '';

          let finalPromptId = '';
          let lastErr = null;
          const maxAttempts = 3;
          const wsExecutedOutputs = {};
          const segTag = isChain ? `第 ${segIdx + 1}/${segTotal} 段 · ` : '';

          job.videoSegmentCurrent = segIdx + 1;
          job.completedNodes = [];
          job.previewDataUrl = '';
          job.progress = {
            value: 0,
            max: 0,
            percent: 0,
            node: '',
            nodeTitle: isChain
              ? `准备第 ${segIdx + 1}/${segTotal} 段…`
              : (batchTotal > 1 ? `准备第 ${b + 1}/${batchTotal} 张…` : '准备执行…'),
          };
          emitJobSse(job.id, 'job-progress', {
            progress: job.progress,
            attempt: job.attempt,
            completedNodes: job.completedNodes,
            batchCurrent: job.batchCurrent,
            batchTotal,
            videoSegmentCurrent: job.videoSegmentCurrent,
            videoSegmentTotal: segTotal,
            currentSeed: cardSeed,
          });

          const buildWatchCallbacks = (attemptNum) => {
            let tileSamplerId = '';
            let tileTotal = 0;
            let tileIndex = 0;
            let tileLastStep = 0;
            const splitEntry = Object.entries(currentGraph || {}).find(([, n]) => n?.class_type === 'SplitImageToTileList');
            const mergeEntry = Object.entries(currentGraph || {}).find(([, n]) => n?.class_type === 'ImageMergeTileList');
            if (splitEntry && mergeEntry) {
              const tw = Number(splitEntry[1]?.inputs?.tile_width) || 1024;
              const th = Number(splitEntry[1]?.inputs?.tile_height) || 1024;
              const ov = Number(splitEntry[1]?.inputs?.overlap) || 128;
              const fw = Number(mergeEntry[1]?.inputs?.final_width) || tw;
              const fh = Number(mergeEntry[1]?.inputs?.final_height) || th;
              const sx = Math.round(Math.max(tw * 0.25, tw - ov));
              const sy = Math.round(Math.max(th * 0.25, th - ov));
              let cols = 0;
              for (let x = 0; x < fw; x += sx) { cols++; if (x + tw >= fw) break; }
              let rows = 0;
              for (let y = 0; y < fh; y += sy) { rows++; if (y + th >= fh) break; }
              tileTotal = Math.max(1, cols * rows);
              const encEntry = Object.entries(currentGraph || {}).find(([, n]) =>
                (n?.class_type === 'VAEEncode' || n?.class_type === 'VAEEncodeTiled')
                && Array.isArray(n?.inputs?.pixels) && String(n.inputs.pixels[0]) === splitEntry[0]
              );
              const ksEntry = encEntry
                ? Object.entries(currentGraph || {}).find(([, n]) =>
                    n?.class_type === 'KSampler'
                    && Array.isArray(n?.inputs?.latent_image) && String(n.inputs.latent_image[0]) === encEntry[0]
                  )
                : null;
              if (ksEntry) tileSamplerId = ksEntry[0];
            }
            return {
            onCached: ({ nodes } = {}) => {
              if (!Array.isArray(nodes) || !nodes.length) return;
              for (const nid of nodes) cardCompletedSet.add(String(nid));
              job.completedNodes = [...cardCompletedSet];
              emitJobSse(job.id, 'job-progress', {
                progress: job.progress,
                attempt: attemptNum,
                completedNodes: job.completedNodes,
                batchCurrent: job.batchCurrent,
                batchTotal,
                videoSegmentCurrent: job.videoSegmentCurrent,
                videoSegmentTotal: segTotal,
                currentSeed: cardSeed,
              });
            },
            onNode: ({ node }) => {
              const nid = String(node || '');
              if (lastActiveNode && lastActiveNode !== nid) {
                cardCompletedSet.add(lastActiveNode);
              }
              lastActiveNode = nid;
              const baseTitle = currentGraph[nid]?._meta?.title || currentGraph[nid]?.class_type || nid;
              let title = `${segTag}${baseTitle}`;
              let pct = 0;
              if (tileSamplerId && nid === tileSamplerId && tileTotal > 1) {
                tileIndex = Math.min(tileTotal, tileIndex + 1);
                tileLastStep = 0;
                pct = Math.min(99, Math.round(((tileIndex - 1) / tileTotal) * 100));
                title = `${segTag}${baseTitle} · 第 ${tileIndex}/${tileTotal} 块`;
              }
              job.completedNodes = [...cardCompletedSet];
              job.progress = { value: 0, max: 0, percent: pct, node: nid, nodeTitle: title };
              emitJobSse(job.id, 'job-progress', {
                progress: job.progress,
                attempt: attemptNum,
                completedNodes: job.completedNodes,
                batchCurrent: job.batchCurrent,
                batchTotal,
                videoSegmentCurrent: job.videoSegmentCurrent,
                videoSegmentTotal: segTotal,
                currentSeed: cardSeed,
              });
            },
            onProgress: ({ value, max, node }) => {
              const nid = String(node || lastActiveNode || '');
              if (lastActiveNode && nid && lastActiveNode !== nid) {
                cardCompletedSet.add(lastActiveNode);
                lastActiveNode = nid;
              }
              let percent = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
              const baseTitle = currentGraph[nid]?._meta?.title || currentGraph[nid]?.class_type || job.progress?.nodeTitle || '';
              let title = baseTitle.startsWith(segTag) ? baseTitle : `${segTag}${baseTitle}`;
              if (tileSamplerId && nid === tileSamplerId && tileTotal > 1) {
                if (tileIndex === 0 || value < tileLastStep) {
                  tileIndex = Math.min(tileTotal, tileIndex + 1);
                }
                tileLastStep = value;
                percent = Math.min(99, Math.round((((Math.max(1, tileIndex) - 1) + (max > 0 ? value / max : 0)) / tileTotal) * 100));
                title = `${segTag}${baseTitle} · 第 ${Math.max(1, tileIndex)}/${tileTotal} 块`;
              }
              job.completedNodes = [...cardCompletedSet];
              job.progress = { value, max, percent, node: nid, nodeTitle: title };
              emitJobSse(job.id, 'job-progress', {
                progress: job.progress,
                attempt: attemptNum,
                completedNodes: job.completedNodes,
                batchCurrent: job.batchCurrent,
                batchTotal,
                videoSegmentCurrent: job.videoSegmentCurrent,
                videoSegmentTotal: segTotal,
                currentSeed: cardSeed,
              });
            },
            onPreview: ({ mime, base64 }) => {
              if (!base64 || base64.length > 2 * 1024 * 1024) return;
              job.previewDataUrl = `data:${mime};base64,${base64}`;
              emitJobSse(job.id, 'job-preview', { previewDataUrl: job.previewDataUrl });
            },
            onExecuted: ({ node, output }) => {
              const nid = String(node || '');
              if (nid) cardCompletedSet.add(nid);
              if (nid && output && typeof output === 'object') {
                wsExecutedOutputs[nid] = output;
              }
              job.completedNodes = [...cardCompletedSet];
            },
            };
          };

          const recoverPromptStateWithoutResubmit = async (probePid, clientId, attemptNum) => {
            let curPid = String(probePid || '').trim();
            let emptyPolls = 0;
            for (let poll = 0; poll < 24; poll += 1) {
              if (activeAbortController.signal.aborted) throw new Error('任务已被用户取消');
              const q = await env.client.getQueue().catch(() => null);
              const inQ = findPromptInQueue(q, { promptId: curPid, clientId });
              if (inQ?.promptId) {
                emptyPolls = 0;
                curPid = inQ.promptId;
                finalPromptId = curPid;
                job.comfyPromptId = curPid;
                try {
                  const watched = await env.client.watchPrompt(curPid, clientId, {
                    signal: activeAbortController.signal,
                    ...buildWatchCallbacks(attemptNum),
                  });
                  if (watched?.executedOutputs && typeof watched.executedOutputs === 'object') {
                    Object.assign(wsExecutedOutputs, watched.executedOutputs);
                  }
                  return { recovered: true, promptId: watched.promptId || curPid };
                } catch (reErr) {
                  if (reErr?.isOom) return { recovered: false, err: reErr, confirmed: true };
                  await new Promise((r) => setTimeout(r, 250));
                  continue;
                }
              }
              let histEntry = null;
              if (curPid) {
                const hist = await env.client.getHistory(curPid).catch(() => null);
                histEntry = hist?.[curPid] || hist;
              } else if (clientId) {
                const recentHist = await env.client.getRecentHistory(20).catch(() => null);
                const match = findPromptInHistory(recentHist, { clientId });
                if (match?.promptId) {
                  curPid = match.promptId;
                  finalPromptId = curPid;
                  job.comfyPromptId = curPid;
                  histEntry = match.entry;
                }
              }
              if (histEntry?.outputs && Object.keys(histEntry.outputs).length) {
                return { recovered: true, promptId: curPid };
              }
              const histErrMsg = extractHistoryErrorMsg(histEntry);
              if (histErrMsg) {
                const histErr = new Error(histErrMsg);
                histErr.isOom = /out of memory|cuda.*memory|allocation|oom/i.test(histErrMsg);
                return { recovered: false, err: histErr, confirmed: true };
              }
              emptyPolls += 1;
              if (emptyPolls >= 8) break;
              await new Promise((r) => setTimeout(r, 500));
            }
            return { recovered: false, err: null, confirmed: false };
          };

          for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (activeAbortController.signal.aborted) throw new Error('任务已被用户取消');
            job.attempt = attempt;
            job.maxAttempts = maxAttempts;
            cardCompletedSet.clear();
            lastActiveNode = '';
            job.completedNodes = [];
            saveJobs();
            emitJobSse(job.id, 'job-attempt', {
              attempt,
              maxAttempts,
              degradationHistory: job.degradationHistory,
              batchCurrent: b + 1,
              batchTotal,
              videoSegmentCurrent: segIdx + 1,
              videoSegmentTotal: segTotal,
            });

            const clientId = uid('ws');
            for (const k of Object.keys(wsExecutedOutputs)) delete wsExecutedOutputs[k];
            try {
              if (attempt === 1 && b === 0 && segIdx === 0) {
                await computeHub.prepareVramForComfy().catch(() => {});
              }
              if (validation.untrustedNodes?.length && !resolveCompiledTrustHash(wf, currentGraph)) {
                throw new Error('实际提交图与已授权工作流不一致，请重新确认节点授权');
              }
              activeJobComfyDispatched = true;
              const watchRes = await env.client.executePromptWithWatch(currentGraph, clientId, {
                signal: activeAbortController.signal,
                timeoutMs: wf.kind === 'video' ? 30 * 60 * 1000 : 15 * 60 * 1000,
                onQueued: (pid) => {
                  finalPromptId = pid;
                  job.comfyPromptId = pid;
                },
                ...buildWatchCallbacks(attempt),
              });
              finalPromptId = watchRes.promptId || finalPromptId;
              if (watchRes?.executedOutputs && typeof watchRes.executedOutputs === 'object') {
                Object.assign(wsExecutedOutputs, watchRes.executedOutputs);
              }
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              if (!err?.isOom && !activeAbortController.signal.aborted) {
                const rec = await recoverPromptStateWithoutResubmit(finalPromptId || err?.comfyPromptId, clientId, attempt);
                if (rec.recovered) {
                  finalPromptId = rec.promptId;
                  lastErr = null;
                  break;
                }
                if (rec.err) {
                  lastErr = rec.err;
                } else if (lastErr?.submissionUncertain) {
                  lastErr = Object.assign(
                    new Error('提交 ComfyUI 后连接中断且无法确认原任务状态，为避免重复生成已停止自动重试'),
                    { submissionUncertain: true, isOom: false },
                  );
                  throw lastErr;
                }
              }
              if (!lastErr?.isOom || attempt >= maxAttempts || activeAbortController.signal.aborted) {
                throw lastErr;
              }
              await env.client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: true }).catch(() => {});
              const degraded = applyOomDegradationStep(currentGraph, attempt);
              if (!degraded.applied) throw lastErr;
              currentGraph = degraded.graph;
              job.degradationHistory.push(`第 ${attempt} 次显存不足，自动降档重试：${degraded.stepLabel}`);
              saveJobs();
              emitJobSse(job.id, 'job-degraded', {
                attempt,
                stepLabel: degraded.stepLabel,
                degradationHistory: job.degradationHistory,
              });
            }
          }

          if (lastErr) throw lastErr;

          let collected = [];
          for (let histTry = 0; histTry < 10; histTry += 1) {
            if (disposed || activeAbortController.signal.aborted) throw new Error('任务已被用户取消');
            const historyData = await env.client.getHistory(finalPromptId).catch(() => null);
            const entry = historyData?.[finalPromptId] || historyData;
            collected = collectOutputsFromNodeMap(entry?.outputs);
            if (collected.length) break;
            if (histTry < 9) await new Promise((r) => setTimeout(r, 150));
          }
          if (!collected.length) {
            collected = collectOutputsFromNodeMap(wsExecutedOutputs);
          }
          if (!collected.length) {
            throw new Error('ComfyUI 执行完成，但未在输出节点中找到图片或视频文件');
          }
          if (lastActiveNode) cardCompletedSet.add(lastActiveNode);
          return { collected, currentGraph, tailFrameNodeId, tailLatentNodeId, completedNodes: [...cardCompletedSet] };
        };

        const fallbackGraphText = (graphObj, wantNeg = false) => {
          for (const n of Object.values(graphObj || {})) {
            if (!n || typeof n !== 'object') continue;
            if (!/CLIPTextEncode|Prompt|String/i.test(String(n.class_type || ''))) continue;
            const title = String(n._meta?.title || '');
            const looksNeg = /neg|负/i.test(title);
            if (wantNeg !== looksNeg) continue;
            const txt = typeof n.inputs?.text === 'string' ? n.inputs.text.trim() : '';
            if (txt) return txt;
          }
          return '';
        };

        const cardSavedOutputs = [];
        let lastCompletedNodes = [];
        const fastUpscaleActive = wf.kind === 'video' && cardWorkingWf.params?.fastUpscaleRender === true;

        const maybeApplyFastAutoUpscale = async () => {
          if (!fastUpscaleActive || !cardSavedOutputs.length) return;
          const vidOut = cardSavedOutputs.find((o) => o && o.kind === 'video' && o.filename);
          if (!vidOut) return;
          const upList = Array.isArray(env.inventory?.upscalers) ? env.inventory.upscalers : [];
          const selected = String(baseWorkingWf.params?.videoUpscaler || '');
          const chosenUpscaler = selected ? (upList.includes(selected) ? selected : '') : upList.find((u) => /animesharp/i.test(String(u)))
            || upList.find((u) => /ultrasharp|realesrgan/i.test(String(u)))
            || upList[0]
            || '';
          if (!chosenUpscaler || !config.comfyDir || !fs.existsSync(config.comfyDir)) {
            job.degradationHistory.push('极速渲染已完成；本机尚未安装超分模型（如 4x-AnimeSharp），已保留高速原片');
            return;
          }
          const srcVidPath = path.join(ownerOutDir, vidOut.filename);
          if (!fs.existsSync(srcVidPath)) return;
          const comfyInputDir = path.join(fs.realpathSync(config.comfyDir), 'input');
          fs.mkdirSync(comfyInputDir, { recursive: true });
          const autoUpTemps = [];
          try {
            // Unload heavy Wan 2.2 video models before 4x-AnimeSharp upscale so VRAM & RAM are wide open
            await env.client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: true }).catch(() => {});
            let chunks = [];
            const ffmpegBin = await findFfmpegBinary(config.comfyDir).catch(() => '');
            if (ffmpegBin && fs.statSync(srcVidPath).size > 700 * 1024) {
              const splitDir = path.join(ownerOutDir, `${job.id}_autoup_chunks`);
              fs.mkdirSync(splitDir, { recursive: true });
              autoUpTemps.push(splitDir);
              try {
                await execFileAsync(ffmpegBin, [
                  '-i', srcVidPath,
                  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p',
                  '-g', '16', '-force_key_frames', 'expr:gte(t,n_forced*4)',
                  '-f', 'segment', '-segment_time', '4', '-reset_timestamps', '1', '-y',
                  path.join(splitDir, 'chunk_%03d.mp4'),
                ], { timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
                const parts = (await fs.promises.readdir(splitDir))
                  .filter((f) => /^chunk_\d+\.mp4$/i.test(f))
                  .sort()
                  .map((f) => path.join(splitDir, f))
                  .filter((p) => fs.statSync(p).size > 64);
                if (parts.length >= 2) chunks = parts;
              } catch {}
            }
            const runPass = async (chunkSrc, ci, ct) => {
              const stName = `agentchat_autoup_${job.id}_c${ci + 1}_${crypto.randomBytes(2).toString('hex')}.mp4`;
              const stPath = path.join(comfyInputDir, stName);
              autoUpTemps.push(stPath);
              fs.copyFileSync(chunkSrc, stPath);
              const upGraph = buildVideoUpscaleGraph({
                videoFile: stName,
                upscalerName: liveModelName(env.objectInfo, 'UpscaleModelLoader', 'model_name', chosenUpscaler),
                scaleBy: 0.5,
                prefix: `agentchat_autohd_${job.id}_c${ci + 1}`,
              });
              const cid = `ac_aup_${crypto.randomBytes(4).toString('hex')}`;
              const execRes = await env.client.executePromptWithWatch(upGraph, cid, {
                signal: activeAbortController.signal,
                onProgress: ({ value, max }) => {
                  job.progress = {
                    value,
                    max,
                    percent: Math.min(99, 96 + Math.round(((ci + (max > 0 ? value / max : 0.5)) / ct) * 3)),
                    node: '4',
                    nodeTitle: ct > 1
                      ? `🚀 极速完片自动 2× 超分 [第 ${ci + 1}/${ct} 段 · ${value}/${max}]`
                      : `🚀 极速完片自动 2× 超分 (${value}/${max})`,
                  };
                  emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: job.attempt, completedNodes: lastCompletedNodes });
                },
              });
              const findOut = (bucket) => {
                for (const nodeOut of Object.values(bucket || {})) {
                  for (const list of [nodeOut?.videos, nodeOut?.gifs, nodeOut?.images]) {
                    if (!Array.isArray(list)) continue;
                    const hit = list.find((r) => r && r.filename && /\.(mp4|webm)$/i.test(r.filename));
                    if (hit) return hit;
                  }
                }
                return null;
              };
              let outRef = findOut(execRes?.executedOutputs);
              if (!outRef && execRes?.promptId && typeof env.client.getHistory === 'function') {
                const hist = await env.client.getHistory(execRes.promptId).catch(() => ({}));
                outRef = findOut(hist?.[execRes.promptId]?.outputs);
              }
              if (!outRef) throw new Error('自动超分未返回视频文件');
              return env.client.fetchOutput({ filename: outRef.filename, subfolder: outRef.subfolder || '', type: outRef.type || 'output' });
            };

            let hdBuf;
            if (chunks.length >= 2) {
              const hdParts = [];
              for (let ci = 0; ci < chunks.length; ci += 1) {
                const cBuf = await runPass(chunks[ci], ci, chunks.length);
                const cOut = path.join(ownerOutDir, `${job.id}-autohd-c${ci + 1}.mp4`);
                fs.writeFileSync(cOut, cBuf, { mode: 0o600 });
                autoUpTemps.push(cOut);
                hdParts.push(cOut);
              }
              const mergedHd = path.join(ownerOutDir, `${job.id}-autohd-merged.mp4`);
              autoUpTemps.push(mergedHd);
              await stitchVideoSegments(hdParts, mergedHd, { fps: vidOut.fps || 16, dropOverlapFrame: false, comfyDir: config.comfyDir });
              hdBuf = await fs.promises.readFile(mergedHd);
            } else {
              hdBuf = await runPass(srcVidPath, 0, 1);
            }
            const hdMagic = detectMediaMagic(hdBuf);
            if (hdMagic && hdMagic.kind === 'video') {
              fs.writeFileSync(srcVidPath, hdBuf, { mode: 0o600 });
              vidOut.sizeBytes = hdBuf.length;
              vidOut.sha256 = crypto.createHash('sha256').update(hdBuf).digest('hex');
              vidOut.enhanced = true;
              vidOut.upscaleModel = chosenUpscaler;
              vidOut.fastUpscaleRendered = true;
              vidOut.elapsedMs = Date.now() - cardStartedAt;
            }
          } catch (upErr) {
            job.degradationHistory.push(`极速渲染自动 2× 超分失败（${upErr?.message || '未知错误'}），已保留原成片`);
          } finally {
            for (const tp of autoUpTemps) {
              try { if (fs.existsSync(tp)) fs.rmSync(tp, { recursive: true, force: true }); } catch {}
            }
          }
        };

        if (!isChain) {
          if (fastUpscaleActive) {
            const fastRes = computeFastUpscaleVideoResolution(cardWorkingWf.params?.width, cardWorkingWf.params?.height);
            cardWorkingWf.params = { ...(cardWorkingWf.params || {}), width: fastRes.width, height: fastRes.height };
          }
          const { collected, currentGraph, completedNodes } = await runCompiledSegment(cardWorkingWf, 0);
          lastCompletedNodes = completedNodes;
          const recordedPositive = String(cardWorkingWf.params?.positive || '').trim()
            || (cardWorkingWf.mode === 'raw' ? fallbackGraphText(currentGraph, false) : '');
          const recordedNegative = String(cardWorkingWf.params?.negative || '').trim()
            || (cardWorkingWf.mode === 'raw' ? fallbackGraphText(currentGraph, true) : '');

          for (let i = 0; i < collected.length; i += 1) {
            const ref = collected[i];
            const buf = await env.client.fetchOutput({
              filename: ref.filename,
              subfolder: ref.subfolder || '',
              type: ref.type || 'output',
            });
            const magic = detectMediaMagic(buf);
            if (!magic) continue;
            const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
            const outFilename = batchTotal > 1
              ? `${job.id}-${b + 1}-${i + 1}.${magic.ext}`
              : `${job.id}-${i + 1}.${magic.ext}`;
            const outPath = path.join(ownerOutDir, outFilename);
            fs.writeFileSync(outPath, buf, { mode: 0o600 });
            // PROMPT-SIDECAR（2026-12-19）：把这张图实际使用的提示词永久存在图片旁边。
            // jobs.json 只留最近 ~130 条任务，旧成品的提示词会被挤掉；智能精修需要
            // "这张图当时"的词去对照，不能退回工作流当前的词（会把画对的地方全报成错）。
            try {
              fs.writeFileSync(`${outPath}.prompt.json`, JSON.stringify({
                positive: recordedPositive.slice(0, 4000),
                negative: recordedNegative.slice(0, 2000),
                seed: cardSeed,
                workflowId: cardWorkingWf.id || '',
                refineDenoise: Number.isFinite(Number(cardWorkingWf.params?.refineDenoise)) ? Number(cardWorkingWf.params.refineDenoise) : undefined,
                createdAt: Date.now(),
              }));
            } catch { /* 存不下不影响出图 */ }
            const samplingMeta = cardWorkingWf.mode === 'preset'
              ? {
                  ...(Number(cardWorkingWf.params?.steps) > 0 ? { steps: Number(cardWorkingWf.params.steps) } : {}),
                  ...(typeof cardWorkingWf.params?.hiresEnabled === 'boolean' ? { hiresEnabled: cardWorkingWf.params.hiresEnabled } : {}),
                  ...(Number(cardWorkingWf.params?.hiresSteps) > 0 ? { hiresSteps: Number(cardWorkingWf.params.hiresSteps) } : {}),
                  ...(Number.isFinite(Number(cardWorkingWf.params?.hiresDenoise)) ? { hiresDenoise: Number(cardWorkingWf.params.hiresDenoise) } : {}),
                }
              : {};
            cardSavedOutputs.push({
              filename: outFilename,
              kind: magic.kind,
              mime: magic.mime,
              sizeBytes: buf.length,
              sha256,
              seed: cardSeed,
              batchIndex: b + 1,
              batchTotal,
              draftMode: isFastDraft,
              ...samplingMeta,
              positive: recordedPositive.slice(0, 4000),
              negative: recordedNegative.slice(0, 2000),
              elapsedMs: Date.now() - cardStartedAt,
              url: `/api/collab/comfy/outputs/${encodeURIComponent(outFilename)}`,
            });
          }
        } else {
          let carryInputImage = String(cardWorkingWf.params?.inputImage || '').trim();
          let initialAnchorBuf = null;
          const userEndImage = String(cardWorkingWf.params?.endImage || '').trim();
          const stagedKeyframes = [];
          const kfHardCuts = [];
          if (!isKeyframeBridge && carryInputImage) {
            if (!carryInputImage.includes('/')) {
              const candidatePath = path.resolve(ownerOutDir, path.basename(carryInputImage));
              const ownerRootNorm = path.resolve(ownerOutDir);
              const insideOwner = candidatePath.toLowerCase().startsWith((ownerRootNorm + path.sep).toLowerCase());
              if (insideOwner && fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
                const anchorBuf = await fs.promises.readFile(candidatePath);
                const anchorMagic = detectMediaMagic(anchorBuf);
                if (!anchorMagic || anchorMagic.kind !== 'image') {
                  throw new Error(`起手定妆图（${carryInputImage}）不是合法图像文件`);
                }
                initialAnchorBuf = anchorBuf;
                const anchorDims = probeImageDimensions(anchorBuf);
                const upRes = await env.client.uploadImage(
                  anchorBuf,
                  `${job.id}_b${b + 1}_anchor.${anchorMagic.ext}`,
                  { subfolder: 'agentchat_chain', overwrite: true },
                );
                carryInputImage = upRes.subfolder ? `${upRes.subfolder}/${upRes.name}` : upRes.name;
                if (anchorDims && !effectiveOverrides.width && !effectiveOverrides.height) {
                  const matched = computeMatchedVideoResolution(
                    anchorDims.width,
                    anchorDims.height,
                    cardWorkingWf.params?.width,
                    cardWorkingWf.params?.height,
                  );
                  if (matched) {
                    cardWorkingWf.params = { ...(cardWorkingWf.params || {}), width: matched.width, height: matched.height };
                  }
                }
              }
            }
            if (!initialAnchorBuf && config.comfyDir) {
              try {
                const comfyInputCandidate = path.resolve(config.comfyDir, 'input', carryInputImage);
                const comfyInputRoot = path.resolve(config.comfyDir, 'input');
                if (comfyInputCandidate.toLowerCase().startsWith((comfyInputRoot + path.sep).toLowerCase())
                  && fs.existsSync(comfyInputCandidate) && fs.statSync(comfyInputCandidate).isFile()) {
                  initialAnchorBuf = await fs.promises.readFile(comfyInputCandidate);
                }
              } catch {}
            }
          }
          if (isKeyframeBridge) {
            let firstKfDims = null;
            for (let ki = 0; ki < rawKeyframes.length; ki += 1) {
              const kf = rawKeyframes[ki];
              let comfyRef = kf.image;
              // Auto-stage local studio output files (e.g. Anima outputs in ownerOutDir) into ComfyUI input/agentchat_kf
              if (!comfyRef.includes('/')) {
                const candidatePath = path.resolve(ownerOutDir, path.basename(comfyRef));
                const ownerRootNorm = path.resolve(ownerOutDir);
                const insideOwner = candidatePath.toLowerCase().startsWith((ownerRootNorm + path.sep).toLowerCase());
                if (insideOwner && fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
                  const kfBuf = await fs.promises.readFile(candidatePath);
                  const kfMagic = detectMediaMagic(kfBuf);
                  if (!kfMagic || kfMagic.kind !== 'image') {
                    throw new Error(`分镜关键帧 #${ki + 1}（${kf.image}）不是合法图像文件`);
                  }
                  if (ki === 0) firstKfDims = probeImageDimensions(kfBuf);
                  const upRes = await env.client.uploadImage(
                    kfBuf,
                    `${job.id}_b${b + 1}_kf${ki + 1}.${kfMagic.ext}`,
                    { subfolder: 'agentchat_kf', overwrite: true },
                  );
                  comfyRef = upRes.subfolder ? `${upRes.subfolder}/${upRes.name}` : upRes.name;
                }
              }
              stagedKeyframes.push(comfyRef);
              kfHardCuts.push(Boolean(kf.hardCut));
            }
            if (firstKfDims && !effectiveOverrides.width && !effectiveOverrides.height) {
              const matched = computeMatchedVideoResolution(
                firstKfDims.width,
                firstKfDims.height,
                cardWorkingWf.params?.width,
                cardWorkingWf.params?.height,
              );
              if (matched) {
                cardWorkingWf.params = { ...(cardWorkingWf.params || {}), width: matched.width, height: matched.height };
              }
            }
          }
          const segTempEntries = [];
          const fpsNum = Math.max(8, Math.min(60, Math.round(Number(cardWorkingWf.params?.fps || 16))));
          const segLen = Math.max(9, Math.round(Number(cardWorkingWf.params?.length || 49)));
          if (fastUpscaleActive) {
            const fastRes = computeFastUpscaleVideoResolution(cardWorkingWf.params?.width, cardWorkingWf.params?.height);
            cardWorkingWf.params = { ...(cardWorkingWf.params || {}), width: fastRes.width, height: fastRes.height };
          }
          const isSviRelay = !isKeyframeBridge
            && cardWorkingWf.loaderFamily === 'wan22_moe_video'
            && Boolean(cardWorkingWf.params?.sviProEnabled)
            && Boolean(carryInputImage)
            && !userEndImage;
          const sviAnchorRef = carryInputImage;
          let sviPrevLatentFile = '';
          const sviTempLatents = [];

          try {
            for (let segIdx = 0; segIdx < segTotal; segIdx += 1) {
              if (disposed || activeAbortController.signal.aborted || job.status === 'cancelled') {
                throw new Error('任务已被用户取消');
              }
              if (segIdx > 0 && Number(env.hardware?.vramTotalMB || 0) > 0 && Number(env.hardware.vramTotalMB) <= 13500) {
                await env.client.freeMemory({ unloadModels: false, freeMemory: true, onlyIfQueueIdle: true }).catch(() => {});
              }
              const isLastSeg = segIdx === segTotal - 1;
              const segSeed = segIdx === 0 ? cardSeed : (((cardSeed + segIdx * 1009) % 2147483647) || 1);
              const customSegPrompt = typeof segPrompts[segIdx] === 'string' && segPrompts[segIdx].trim()
                ? segPrompts[segIdx].trim()
                : '';
              const segWorkingWf = JSON.parse(JSON.stringify(cardWorkingWf));
              const segInputImg = isKeyframeBridge
                ? stagedKeyframes[segIdx]
                : (isSviRelay ? sviAnchorRef : carryInputImage);
              const segEndImg = isKeyframeBridge
                ? (kfHardCuts[segIdx] ? '' : (stagedKeyframes[segIdx + 1] || ''))
                : (isLastSeg ? userEndImage : '');
              segWorkingWf.params = {
                ...(segWorkingWf.params || {}),
                seed: segSeed,
                ...(customSegPrompt ? { positive: customSegPrompt } : {}),
                inputImage: segInputImg,
                endImage: segEndImg,
                exportTailFrame: !isKeyframeBridge && !isLastSeg && !isSviRelay,
                ...(isSviRelay ? {
                  sviProEnabled: true,
                  prevLatentFile: sviPrevLatentFile,
                  exportTailLatent: !isLastSeg,
                } : {}),
              };

              const { collected, tailFrameNodeId, tailLatentNodeId, completedNodes } = await runCompiledSegment(segWorkingWf, segIdx);
              lastCompletedNodes = completedNodes;

              const tailRefs = (!isKeyframeBridge && !isLastSeg && !isSviRelay && tailFrameNodeId)
                ? collected.filter((r) => String(r.nodeId || '') === tailFrameNodeId)
                : [];
              const latentRefs = (isSviRelay && !isLastSeg && tailLatentNodeId)
                ? collected.filter((r) => String(r.nodeId || '') === tailLatentNodeId)
                : [];
              const mediaRefs = collected.filter((r) => {
                const nid = String(r.nodeId || '');
                if (tailFrameNodeId && nid === tailFrameNodeId) return false;
                if (tailLatentNodeId && nid === tailLatentNodeId) return false;
                return !/\.latent$/i.test(String(r.filename || ''));
              });

              for (let i = 0; i < mediaRefs.length; i += 1) {
                const ref = mediaRefs[i];
                const buf = await env.client.fetchOutput({
                  filename: ref.filename,
                  subfolder: ref.subfolder || '',
                  type: ref.type || 'output',
                });
                const magic = detectMediaMagic(buf);
                if (!magic) continue;
                const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
                const segPrefix = batchTotal > 1 ? `${job.id}-${b + 1}` : job.id;
                const segFilename = `${segPrefix}-seg${segIdx + 1}-${i + 1}.${magic.ext}`;
                const segPath = path.join(ownerOutDir, segFilename);
                fs.writeFileSync(segPath, buf, { mode: 0o600 });
                segTempEntries.push({
                  filename: segFilename,
                  path: segPath,
                  kind: magic.kind,
                  mime: magic.mime,
                  sizeBytes: buf.length,
                  sha256,
                  seed: segSeed,
                  segmentIndex: segIdx + 1,
                  positive: String(segWorkingWf.params?.positive || '').slice(0, 4000),
                  negative: String(segWorkingWf.params?.negative || '').slice(0, 2000),
                });
                break;
              }

              if (isSviRelay && !isLastSeg) {
                if (!latentRefs.length) {
                  throw new Error(`SVI 2.0 Pro 第 ${segIdx + 1} 段未产出潜空间文件，无法无损接力下一段`);
                }
                const lRef = latentRefs[0];
                const comfyRoot = String(config.comfyDir || '').trim();
                const comfyInputRoot = path.join(comfyRoot, 'input');
                fs.mkdirSync(comfyInputRoot, { recursive: true });
                const stagedLatentName = `ac_svi_${job.id}_b${b + 1}_s${segIdx + 1}.latent`;
                const stagedLatentPath = path.join(comfyInputRoot, stagedLatentName);
                const srcLatentDisk = path.join(comfyRoot, 'output', String(lRef.subfolder || ''), path.basename(String(lRef.filename || '')));
                if (fs.existsSync(srcLatentDisk) && fs.statSync(srcLatentDisk).isFile()) {
                  fs.copyFileSync(srcLatentDisk, stagedLatentPath);
                } else {
                  const lBuf = await env.client.fetchOutput({
                    filename: lRef.filename,
                    subfolder: lRef.subfolder || '',
                    type: lRef.type || 'output',
                  });
                  fs.writeFileSync(stagedLatentPath, lBuf, { mode: 0o600 });
                }
                sviTempLatents.push(stagedLatentPath);
                sviPrevLatentFile = stagedLatentName;
              } else if (!isKeyframeBridge && !isLastSeg) {
                if (!tailRefs.length) {
                  throw new Error(`第 ${segIdx + 1} 段生成未产出尾帧图像，无法接力下一段`);
                }
                const tailRef = tailRefs[0];
                const tailBuf = await env.client.fetchOutput({
                  filename: tailRef.filename,
                  subfolder: tailRef.subfolder || '',
                  type: tailRef.type || 'output',
                });
                const tailMagic = detectMediaMagic(tailBuf);
                if (!tailMagic || tailMagic.kind !== 'image') {
                  throw new Error(`第 ${segIdx + 1} 段尾帧不是合法图像文件`);
                }
                const relayBuf = initialAnchorBuf
                  ? await matchTailFrameToAnchor(initialAnchorBuf, tailBuf, {
                      comfyDir: config.comfyDir,
                      pythonPath: config.comfyPythonPath || '',
                      blend: 0.72,
                    })
                  : tailBuf;
                const relayMagic = detectMediaMagic(relayBuf) || tailMagic;
                const upRes = await env.client.uploadImage(
                  relayBuf,
                  `${job.id}_b${b + 1}_seg${segIdx + 1}_tail.${relayMagic.ext}`,
                  { subfolder: 'agentchat_chain', overwrite: true },
                );
                carryInputImage = upRes.subfolder ? `${upRes.subfolder}/${upRes.name}` : upRes.name;
              }
            }
          } finally {
            for (const lp of sviTempLatents) {
              try { if (fs.existsSync(lp)) fs.unlinkSync(lp); } catch {}
            }
          }

          if (!segTempEntries.length) {
            throw new Error('多段视频生成未收集到有效视频分段文件');
          }

          const stitchedFilename = batchTotal > 1 ? `${job.id}-${b + 1}-1.mp4` : `${job.id}-1.mp4`;
          const stitchedPath = path.join(ownerOutDir, stitchedFilename);
          const stitcher = typeof stitchVideosFn === 'function' ? stitchVideosFn : stitchVideoSegments;
          let stitchedOk = false;
          if (segTempEntries.length === 1) {
            const only = segTempEntries[0];
            cardSavedOutputs.push({
              filename: only.filename,
              kind: only.kind,
              mime: only.mime,
              sizeBytes: only.sizeBytes,
              sha256: only.sha256,
              seed: only.seed,
              batchIndex: b + 1,
              batchTotal,
              bridged: isKeyframeBridge,
              keyframeCount: isKeyframeBridge ? stagedKeyframes.length : 0,
              segmentTotal: 1,
              totalFrames: segLen,
              fps: fpsNum,
              positive: only.positive,
              negative: only.negative,
              elapsedMs: Date.now() - cardStartedAt,
              url: `/api/collab/comfy/outputs/${encodeURIComponent(only.filename)}`,
            });
            stitchedOk = true;
          } else if (segTempEntries.length >= 2) {
            job.progress = {
              value: segTotal,
              max: segTotal,
              percent: 96,
              node: '',
              nodeTitle: isKeyframeBridge
                ? `正在无损拼接 ${segTempEntries.length} 段分镜桥接长视频…`
                : `正在无损拼接 ${segTempEntries.length} 段长视频…`,
            };
            emitJobSse(job.id, 'job-progress', {
              progress: job.progress,
              attempt: job.attempt,
              completedNodes: lastCompletedNodes,
              batchCurrent: job.batchCurrent,
              batchTotal,
              videoSegmentCurrent: segTotal,
              videoSegmentTotal: segTotal,
              currentSeed: cardSeed,
            });
            try {
              const dropFlags = isKeyframeBridge
                ? segTempEntries.map((_, idx) => idx > 0 && !kfHardCuts[idx - 1])
                : null;
              const sviTrimFrames = isSviRelay
                ? segTempEntries.map((_, idx) => (idx > 0 ? 5 : 0))
                : null;
              await stitcher(
                segTempEntries.map((s) => s.path),
                stitchedPath,
                {
                  fps: fpsNum,
                  dropOverlapFrame: !isSviRelay,
                  dropOverlapFlags: dropFlags,
                  trimStartFrames: sviTrimFrames,
                  comfyDir: config.comfyDir,
                },
              );
              const stitchedBuf = await fs.promises.readFile(stitchedPath);
              const stitchedMagic = detectMediaMagic(stitchedBuf);
              if (stitchedMagic && stitchedMagic.kind === 'video') {
                stitchedOk = true;
                const trimmedCount = sviTrimFrames
                  ? sviTrimFrames.reduce((a, b) => a + b, 0)
                  : (dropFlags ? dropFlags.filter(Boolean).length : (segTempEntries.length - 1));
                const totalFrames = Math.max(segLen, segLen * segTempEntries.length - trimmedCount);
                cardSavedOutputs.push({
                  filename: stitchedFilename,
                  kind: 'video',
                  mime: stitchedMagic.mime,
                  sizeBytes: stitchedBuf.length,
                  sha256: crypto.createHash('sha256').update(stitchedBuf).digest('hex'),
                  seed: cardSeed,
                  batchIndex: b + 1,
                  batchTotal,
                  stitched: true,
                  bridged: isKeyframeBridge,
                  keyframeCount: isKeyframeBridge ? stagedKeyframes.length : 0,
                  segmentTotal: segTempEntries.length,
                  totalFrames,
                  fps: fpsNum,
                  positive: String(cardWorkingWf.params?.positive || '').slice(0, 4000),
                  negative: String(cardWorkingWf.params?.negative || '').slice(0, 2000),
                  elapsedMs: Date.now() - cardStartedAt,
                  url: `/api/collab/comfy/outputs/${encodeURIComponent(stitchedFilename)}`,
                });
                for (const tmpSeg of segTempEntries) {
                  try { fs.unlinkSync(tmpSeg.path); } catch {}
                }
              }
            } catch {
              stitchedOk = false;
            }
          }

          if (!stitchedOk) {
            if (fs.existsSync(stitchedPath)) {
              try { fs.unlinkSync(stitchedPath); } catch {}
            }
            job.degradationHistory.push(`未检测到可用 ffmpeg 或拼接失败，已保留全部 ${segTempEntries.length} 段独立视频`);
            for (const segEntry of segTempEntries) {
              cardSavedOutputs.push({
                filename: segEntry.filename,
                kind: segEntry.kind,
                mime: segEntry.mime,
                sizeBytes: segEntry.sizeBytes,
                sha256: segEntry.sha256,
                seed: segEntry.seed,
                batchIndex: b + 1,
                batchTotal,
                segmentIndex: segEntry.segmentIndex,
                segmentTotal: segTempEntries.length,
                fps: fpsNum,
                positive: segEntry.positive,
                negative: segEntry.negative,
                elapsedMs: Date.now() - cardStartedAt,
                url: `/api/collab/comfy/outputs/${encodeURIComponent(segEntry.filename)}`,
              });
            }
          }
        }

        if (fastUpscaleActive && cardSavedOutputs.length) {
          await maybeApplyFastAutoUpscale();
        }
        if (!cardSavedOutputs.length) {
          throw new Error('ComfyUI 输出文件未能通过格式魔数校验');
        }

        savedOutputs.push(...cardSavedOutputs);
        job.outputs = savedOutputs.slice();
        job.batchCompleted = b + 1;
        job.completedNodes = lastCompletedNodes;
        job.previewDataUrl = '';
        saveJobs();
        emitJobSse(job.id, 'job-output', {
          job: sanitizeJobForViewer(job),
          newOutputs: cardSavedOutputs,
        });
      }

      if (disposed) return;
      if (job.stableBestOf && job.kind === 'image' && savedOutputs.length >= 2) {
        try {
          job.progress = { ...(job.progress || {}), stage: '稳出 AI 择优对比中…', percent: 96 };
          emitJobSse(job.id, 'job-progress', { job: sanitizeJobForViewer(job) });
          const env = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
          const requestedDevice = ['cpu', 'gpu', 'ollama'].includes(config.polisherDevice) ? config.polisherDevice : 'cpu';
          const scored = [];
          let vlmAvailable = true;
          for (let idx = 0; idx < savedOutputs.length; idx += 1) {
            const out = savedOutputs[idx];
            const fPath = path.join(outputsRoot, safeOwnerSlug(job.ownerId), path.basename(String(out.filename || '')));
            if (!vlmAvailable || !fs.existsSync(fPath)) {
              scored.push({ idx, score: Number(out.sizeBytes || 0) / 100000, reason: '', verdict: 'skipped' });
              continue;
            }
            try {
              const mime = detectImageDataUrlMime(fPath);
              const imageDataUrl = `data:${mime};base64,${await fs.promises.readFile(fPath, 'base64')}`;
              const rv = await promptPolisher.reviewGeneratedImage({
                imageDataUrl,
                positive: String(out.positive || ''),
                negative: String(out.negative || ''),
                userRequest: '请严格检查构图是否切头切脚、手脚关节是否正常、服装是否穿帮、角色是否准确。',
                device: requestedDevice,
                llamaServerPath: env.llamaServerPath,
                modelPath: env.defaultModelPath,
                ollamaUrl: config.polisherOllamaUrl || 'http://127.0.0.1:11434',
                ollamaModel: config.polisherOllamaModel || '',
                autoCloseAfterPolish: config.polisherAutoClose !== false,
                timeoutMs: 90000,
              });
              if (rv?.verdict === 'no_vision' || rv?.ok === false) {
                vlmAvailable = false;
                scored.push({ idx, score: Number(out.sizeBytes || 0) / 100000, reason: '', verdict: 'no_vision' });
                continue;
              }
              const issues = Array.isArray(rv?.issues) ? rv.issues : [];
              const summary = String(rv?.summary_zh || '').trim();
              let score = rv?.verdict === 'pass' ? 100 : 50;
              score -= issues.length * 18;
              if (/(切脚|切头|半身|只画到|多指|缺指|六指|崩坏|裂开|穿帮|多余)/.test(summary)) score -= 25;
              scored.push({ idx, score, reason: summary.slice(0, 120), verdict: String(rv?.verdict || 'done') });
            } catch {
              vlmAvailable = false;
              scored.push({ idx, score: Number(out.sizeBytes || 0) / 100000, reason: '', verdict: 'error' });
            }
          }
          if (scored.length) {
            scored.sort((a, b) => b.score - a.score);
            const best = scored[0];
            const winner = savedOutputs[best.idx];
            if (winner) {
              winner.bestPick = true;
              winner.bestOfTotal = savedOutputs.length;
              winner.bestScore = Math.round(best.score);
              winner.bestMode = vlmAvailable ? 'vlm' : 'fallback';
              if (best.reason) winner.bestReason = best.reason;
              // previewItems() reverses job.outputs so placing winner last makes it the immediate hero preview.
              const reordered = savedOutputs.filter((_, i) => i !== best.idx);
              reordered.push(winner);
              savedOutputs.splice(0, savedOutputs.length, ...reordered);
              job.stableReview = {
                mode: vlmAvailable ? 'vlm' : 'fallback',
                total: savedOutputs.length,
                winnerFilename: winner.filename,
                winnerScore: Math.round(best.score),
                reason: best.reason || (vlmAvailable ? 'AI 看图对比已优先展示综合表现最佳的一张' : '未启用本地视觉模型，已生成全部候选供左右切换挑选'),
              };
            }
          }
        } catch {}
      }
      job.outputs = savedOutputs;
      job.status = 'completed';
      job.batchCompleted = batchTotal;
      job.progress = { ...(job.progress || {}), percent: 100 };
      job.previewDataUrl = '';
      job.finishedAt = Date.now();
      saveJobs();
      if (comicMeta && savedOutputs[0]) {
        comicManager.recordPanelRenderResult(job.ownerId, comicMeta, {
          status: 'done',
          jobId: job.id,
          output: savedOutputs[0],
        });
      }
      await syncWorkspaceMirror(job.ownerId, { workflowId: job.workflowId }).catch(() => {});
      emitJobSse(job.id, 'job-complete', { job: sanitizeJobForViewer(job) });
    } catch (err) {
      if (disposed) return;
      const keptCount = Array.isArray(job.outputs) ? job.outputs.length : 0;
      if (activeAbortController?.signal?.aborted || job.status === 'cancelled') {
        job.status = 'cancelled';
        job.error = keptCount > 0
          ? `已取消剩余任务（已保留前 ${keptCount} 张成品）`
          : '任务已被用户取消';
      } else {
        job.status = 'failed';
        job.error = String(err?.message || err || 'ComfyUI 生成失败');
      }
      job.previewDataUrl = '';
      job.finishedAt = Date.now();
      saveJobs();
      if (comicMeta) {
        comicManager.recordPanelRenderResult(job.ownerId, comicMeta, {
          status: 'error',
          jobId: job.id,
          error: job.error,
        });
      }
      if (keptCount > 0) {
        await syncWorkspaceMirror(job.ownerId, { workflowId: job.workflowId }).catch(() => {});
      }
      emitJobSse(job.id, 'job-error', { job: sanitizeJobForViewer(job) });
    } finally {
      activeWorkflowPrompts.delete(wfInitial);
      activeJobComfyDispatched = false;
      processManager.markActivity();
    }
  }


  function resolveCompiledTrustHash(wf, compiledGraph) {
    const savedHash = String(wf?.trustedGraphHash || '');
    if (!wf?.allowUntrustedNodes || !savedHash) return '';
    if (computeWorkflowTrustFingerprint(wf.graph) !== savedHash) return '';
    const sig = (g) => (validateWorkflowGraph(g, { allowUntrustedNodes: false }).untrustedNodes || [])
      .map((u) => `${u.id}:${u.classType}`).sort().join('|');
    if (sig(wf.graph) !== sig(compiledGraph)) return '';
    return computeWorkflowTrustFingerprint(compiledGraph);
  }

  function resolveWorkflowForRun(wfObj, { overrides = null, lorasOverride = null } = {}) {
    const working = JSON.parse(JSON.stringify(wfObj));
    const promptHint = typeof overrides?.promptHint === 'string' ? overrides.promptHint : '';
    const skipFixedPrompt = overrides?.skipFixedPrompt === true
      || shouldSkipFixedCharacterPrompts(promptHint)
      || shouldSkipFixedCharacterPrompts(typeof overrides?.positive === 'string' ? overrides.positive : '');
    if (overrides && typeof overrides === 'object' && Object.keys(overrides).length) {
      working.params = { ...(working.params || {}), ...overrides };
    }
    if (working.params && 'promptHint' in working.params) {
      delete working.params.promptHint;
    }
    if (working.params && 'skipFixedPrompt' in working.params) {
      delete working.params.skipFixedPrompt;
    }
    if (Array.isArray(lorasOverride) && working.mode === 'preset') {
      // 2026-12-22 评审 P0-1：override 链（漫画分镜 buildPanelLoras、手机端预览、训练预览等自动构造）
      // 此前直接返回、完全跳过家族校验。现在和普通路径一样走 filterLorasByWorkflowFamily：
      // 保留调用方指定的权重、顺序与角色选择结果，只剔除不兼容项并如实上报 familyMismatch。
      const { kept, familyMismatch: mismatch } = filterLorasByWorkflowFamily({
        loras: lorasOverride.map((l) => ({ ...l })),
        workflow: working,
        dataDir,
        comfyDir: config.comfyDir,
        extraModelsDir: config.comfyModelsDir,
      });
      working.loras = kept;
      // The caller already selected the cast (e.g. comic panels). Respect it
      // without running alias matching a second time or trusting client text.
      if (working.params && kept.length && !skipFixedPrompt) {
        const metadata = readLoraMetaMap(dataDir);
        const cards = kept.filter(l => (l.category || metadata[l.name]?.category) === 'character')
          .map(l => metadata[l.name]).filter(Boolean);
        working.params.positive = applyFixedCharacterPrompts(working.params.positive, cards);
        working.params.negative = applyFixedCharacterNegative(working.params.negative, cards, working.params.positive);
      }
      return {
        workingWf: working,
        matchedCharacters: [],
        skippedCharacters: [],
        familyMismatch: mismatch.map((m) => ({
          name: m.name, family: m.family, workflowFamily: m.workflowFamily,
          label: m.aliases || m.name,
        })),
      };
    }
    const sel = selectWorkflowLorasForExecution({
      workflow: working,
      dataDir,
      comfyDir: config.comfyDir,
      extraModelsDir: config.comfyModelsDir,
      // 第 3 项：用户本次覆盖输入的 positive（若提供），用于判断「用户到底点名了谁」
      promptTexts: [String(working.params?.positive || ''), promptHint, typeof overrides?.positive === 'string' ? String(overrides.positive) : ''],
      basePositive: String(wfObj?.params?.positive || ''),
    });
    working.loras = sel.executionLoras;
    if (working.params && sel.otherCharacterTerms?.length) {
      // 点名角色卡时剔除其他角色卡的描述（见 lora-manager selectWorkflowLorasForExecution）
      working.params.positive = stripTermsFromPositive(String(working.params.positive || ''), sel.otherCharacterTerms);
    working.params.positive = unwrapCharacterTriggerWeights(working.params.positive, sel.matchedCharacters);
    }
    if (working.params) {
      working.params.positive = composeCharacterPromptInjection(String(working.params.positive || ''), {
        missingTriggers: sel.missingCharacterTriggers || [],
        missingAppearance: sel.missingCharacterAppearance || [],
        matchedCharacters: sel.matchedCharacters || [],
        skipFixed: skipFixedPrompt,
      });
      if (!skipFixedPrompt) {
        working.params.negative = applyFixedCharacterNegative(working.params.negative, sel.matchedCharacters || [], working.params.positive);
      }
    }
    if (working.params && working.mode === 'preset') {
      // 有丝袜时把脚留在丝袜里（默认提示词的 detailed toes 会把脚趾往裸露推）
      const guard = stockingsGuardNegative(working.params.positive);
      if (guard && !String(working.params.negative || '').includes('barefoot')) {
        working.params.negative = `${String(working.params.negative || '').trim()}, ${guard}`.replace(/^,\s*/, '');
      }
      // 2026-12-22 用户要求：普通出图也启用解剖保护（多指/缺指/粘连/多趾），此前只在擦除/关键帧/视频路径生效
      working.params.negative = appendAnatomyGuardTags(working.params.negative, { isVideo: false });
    }
    return {
      workingWf: working,
      matchedCharacters: sel.matchedCharacters.map((c) => c.aliases || c.name),
      matchedCharacterDetails: sel.matchedCharacters.map((c) => ({
        name: c.name,
        label: c.aliases || c.name,
        strength: Number(c.strengthModel ?? c.strength ?? 0.75),
        reason: String(c.matchedReason || ''),
      })),
      skippedCharacters: sel.skippedCharacters.map((c) => c.aliases || c.name),
      familyMismatch: sel.familyMismatch.map((m) => ({
        name: m.name, family: m.family, workflowFamily: m.workflowFamily,
        label: m.aliases || m.name,
      })),
    };
  }

  async function enqueueJob(ownerId, workflowId, {
    overrides = {},
    lorasOverride = null,
    comicMeta = null,
    batchCount = 1,
    stableBestOf = false,
    videoSegments = null,
    videoSegmentPrompts = null,
    videoKeyframes = null,
    fastDraft = false,
    clientRequestId = '',
    confirmStartComfy = false,
    allowAutoStart = true,
    preRunAuthCheck = null,
    priorFamilyMismatch = null,
  } = {}) {
    const isStableBestOf = Boolean(stableBestOf);
    const cleanBatchCount = clampBatchCount(isStableBestOf ? Math.max(2, Number(batchCount) || 2) : batchCount);
    const isFastDraft = Boolean(fastDraft);
    const cleanReqId = typeof clientRequestId === 'string' ? clientRequestId.trim().slice(0, 120) : '';
    const inflightKey = cleanReqId ? `${String(ownerId)}::${String(workflowId)}::${cleanReqId}` : '';
    if (cleanReqId) {
      const existingDup = findJobByClientRequestId(ownerId, cleanReqId, workflowId);
      if (existingDup) return existingDup;
      if (inflightEnqueueByReqKey.has(inflightKey)) {
        return inflightEnqueueByReqKey.get(inflightKey);
      }
    }

    const doEnqueue = async () => {
      if(trainer.active && !trainer.active.preview)throw Error('正在打标或训练，请稍后再出图');
      const wf = findOwnerWorkflow(ownerId, workflowId);
      if (!wf) throw Object.assign(new Error('工作流不存在'), { status: 404 });

      const effectiveOverrides = applyFastDraftOverrides(wf, overrides, isFastDraft);
      const cleanVideoKeyframes = wf.kind === 'video'
        ? normalizeVideoKeyframes(videoKeyframes ?? effectiveOverrides?.videoKeyframes)
        : [];
      const isKeyframeBridge = cleanVideoKeyframes.length >= 2;
      const rawSegPrompts = Array.isArray(videoSegmentPrompts)
        ? videoSegmentPrompts
        : (Array.isArray(effectiveOverrides?.videoSegmentPrompts)
          ? effectiveOverrides.videoSegmentPrompts
          : (Array.isArray(wf.params?.videoSegmentPrompts) ? wf.params.videoSegmentPrompts : []));
      const cleanSegPrompts = rawSegPrompts.slice(0, 20).map((s) => String(s || '').trim());
      const isMulticamCut = isKeyframeBridge
        && cleanVideoKeyframes.every((k) => k.hardCut === true)
        && (effectiveOverrides?.shootingStyle === 'multicam_cut' || cleanSegPrompts.length >= cleanVideoKeyframes.length);
      const rawSegments = isKeyframeBridge
        ? (isMulticamCut ? cleanVideoKeyframes.length : (cleanVideoKeyframes.length - 1))
        : (videoSegments ?? effectiveOverrides?.videoSegments ?? wf.params?.videoSegments ?? 1);
      const cleanVideoSegments = wf.kind === 'video' ? clampVideoSegments(rawSegments) : 1;

      if (isKeyframeBridge && (wf.mode !== 'preset' || !BRIDGEABLE_VIDEO_FAMILIES.has(wf.loaderFamily))) {
        throw Object.assign(
          new Error('当前视频模型暂不支持多关键帧首尾桥接，请切换 Wan 2.2 A14B / Wan 2.1 FLF2V 基底'),
          { status: 400 },
        );
      }
      if (!isKeyframeBridge && cleanVideoSegments > 1 && (wf.mode !== 'preset' || !CHAINABLE_VIDEO_FAMILIES.has(wf.loaderFamily))) {
        throw Object.assign(
          new Error('当前视频模型暂不支持首尾帧接力续帧，请切换 Wan 2.2 / Wan 2.1 / LTX-Video 基底'),
          { status: 400 },
        );
      }

      const expectedRevision = getWorkflowRevision(wf);
      const expectedTrustHash = String(wf.trustedGraphHash || '');
      const expectedActionHash = computeWorkflowActionHash(wf);

      const env = await inspectEnvironment({ refreshObjectInfo: false });
      const ownerConfirmedAutoStart = Boolean(allowAutoStart) && (config.autoStartComfy === true || confirmStartComfy === true);
      const willAutoStart = !env.health.online;
      if (willAutoStart) {
        if (!ownerConfirmedAutoStart) {
          throw Object.assign(
            new Error(`未连接到本机 ComfyUI（${config.comfyUrl}），请先启动或确认自动拉起 ComfyUI`),
            { status: 409, code: 'COMFY_OFFLINE_CONFIRM_START', needsStartConfirm: true },
          );
        }
        const canStart = processManager.canStartManaged();
        if (!canStart.ok) {
          throw Object.assign(new Error(canStart.error || '本机 ComfyUI 未配置就绪，无法自动启动'), { status: 400 });
        }
      }

      const runPlan = resolveWorkflowForRun(wf, {
        overrides: {
          ...effectiveOverrides,
          ...(isKeyframeBridge
            ? {
              inputImage: cleanVideoKeyframes[0].image,
              endImage: cleanVideoKeyframes[0].hardCut ? '' : cleanVideoKeyframes[1].image,
            }
            : (cleanVideoSegments > 1 ? { exportTailFrame: true } : {})),
        },
        lorasOverride,
      });
      const compiled = compileWorkflowGraph(runPlan.workingWf, { inventory: env.inventory, hardware: env.hardware });
      const validation = validateWorkflowGraph(compiled.graph, {
        objectInfo: env.health.online ? env.objectInfo : null,
        inventory: env.inventory,
        hardware: env.hardware,
        allowUntrustedNodes: Boolean(wf.allowUntrustedNodes),
        trustedGraphHash: resolveCompiledTrustHash(wf, compiled.graph),
      });
      if (!validation.executable) {
        const reason = validation.errors[0]
          || (validation.requiresUserTrust ? '该工作流包含未经机主确认的自定义节点（或修改后授权已失效），请先在创作台确认信任后再执行' : '工作流校验未通过');
        throw Object.assign(new Error(reason), { status: 400, validation });
      }

      const job = {
        id: uid('cjob'),
        ownerId: String(ownerId),
        workflowId: wf.id,
        workflowName: wf.name,
        kind: wf.kind || 'image',
        ...(comicMeta ? { comicMeta } : {}),
        ...(cleanReqId ? { clientRequestId: cleanReqId } : {}),
        matchedCharacters: runPlan.matchedCharacters,
        matchedCharacterDetails: Array.isArray(runPlan.matchedCharacterDetails) ? runPlan.matchedCharacterDetails : [],
        skippedCharacters: runPlan.skippedCharacters,
        familyMismatch: mergeFamilyMismatch(priorFamilyMismatch, runPlan.familyMismatch),
        status: 'queued',
        progress: {
          value: 0,
          max: 0,
          percent: 0,
          node: '',
          nodeTitle: willAutoStart
            ? '排队中（将自动启动本地 ComfyUI…）'
            : (isKeyframeBridge
              ? `排队中（准备 ${cleanVideoKeyframes.length} 镜关键帧首尾桥接长视频）`
              : (cleanVideoSegments > 1
                ? `排队中（准备 ${cleanVideoSegments} 段尾帧接力长视频）`
                : (cleanBatchCount > 1 ? `排队中（准备连抽 ${cleanBatchCount} 张）` : '排队等待 GPU'))),
        },
        previewDataUrl: '',
        attempt: 1,
        maxAttempts: 3,
        batchTotal: cleanBatchCount,
        batchCompleted: 0,
        batchCurrent: 0,
        stableBestOf: isStableBestOf && wf.kind === 'image',
        videoSegmentTotal: cleanVideoSegments,
        videoSegmentCurrent: 0,
        fastDraft: isFastDraft,
        completedNodes: [],
        currentSeed: null,
        degradationHistory: [],
        outputs: [],
        error: '',
        vramEstimate: validation.vramEstimate,
        createdAt: Date.now(),
        startedAt: 0,
        finishedAt: 0,
      };
      jobs.push(job);
      saveJobs();
      if (comicMeta) {
        comicManager.recordPanelRenderResult(ownerId, comicMeta, {
          status: 'queued',
          jobId: job.id,
        });
      }
      runtimeQueue.push({
        jobId: job.id,
        overrides,
        lorasOverride: Array.isArray(lorasOverride) ? lorasOverride : null,
        comicMeta,
        batchCount: cleanBatchCount,
        videoSegments: cleanVideoSegments,
        videoSegmentPrompts: cleanSegPrompts,
        videoKeyframes: isKeyframeBridge ? cleanVideoKeyframes : null,
        fastDraft: isFastDraft,
        initialEnv: env.health.online ? { ...env, inspectedAt: Date.now() } : null,
        canAutoStart: ownerConfirmedAutoStart,
        expectedRevision,
        expectedTrustHash,
        expectedActionHash,
        preRunAuthCheck,
      });
      processQueue().catch(() => {});
      return job;
    };

    if (!inflightKey) return doEnqueue();
    const p = doEnqueue().finally(() => {
      if (inflightEnqueueByReqKey.get(inflightKey) === p) inflightEnqueueByReqKey.delete(inflightKey);
    });
    inflightEnqueueByReqKey.set(inflightKey, p);
    return p;
  }

  async function cancelJob(ownerId, jobId) {
    const job = findOwnerJob(ownerId, jobId);
    if (!job) throw Object.assign(new Error('任务不存在'), { status: 404 });
    if (['completed', 'failed', 'cancelled'].includes(job.status)) return job;
    job.status = 'cancelled';
    job.error = '任务已被用户取消';
    job.finishedAt = Date.now();
    if (activeJobId === job.id && activeAbortController) {
      activeAbortController.abort();
      if (activeJobComfyDispatched) {
        const client = comfyClientFactory(config.comfyUrl);
        client.interrupt().catch(() => {});
      }
    }
    saveJobs();
    if (job.comicMeta) {
      comicManager.recordPanelRenderResult(ownerId, job.comicMeta, {
        status: 'error',
        jobId: job.id,
        error: job.error,
      });
    }
    emitJobSse(job.id, 'job-error', { job: sanitizeJobForViewer(job) });
    return job;
  }

  function waitForJob(ownerId, jobId, { timeoutMs = 180000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (disposed) return { done: true, err: new Error('服务已关闭') };
        const j = findOwnerJob(ownerId, jobId);
        if (!j) return { done: true, err: new Error('任务不存在') };
        // The room mirror selects completed jobs, so status is persisted before the
        // final copy. Do not release dependent tools while that copy is in flight.
        if (j.status === 'completed' && activeJobId === j.id && !disposed) return { done: false };
        if (['completed', 'failed', 'cancelled'].includes(j.status)) return { done: true, job: j };
        return { done: false };
      };
      if (signal?.aborted) return reject(new Error('已中止等待任务'));
      const first = check();
      if (first.done) return first.err ? reject(first.err) : resolve(first.job);
      const started = Date.now();
      let timer = null;
      const cleanup = () => {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('已中止等待任务'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setInterval(() => {
        if (signal?.aborted) return onAbort();
        const cur = check();
        if (cur.done) {
          cleanup();
          return cur.err ? reject(cur.err) : resolve(cur.job);
        }
        if (Date.now() - started >= timeoutMs) {
          cleanup();
          resolve(findOwnerJob(ownerId, jobId));
        }
      }, 250);
      timer.unref?.();
    });
  }

  /**
   * Build Collab Studio OpenAI tools (`comfy_*`) bound to a specific room and unified server auth.
   */
  function createCollabComfyTools({
    ownerId,
    room,
    isLocal = false,
    triggeredBy = null,
    permissionMode = 'workspace',
    onBindWorkflow = null,
    isWorkflowBoundToOtherRoom = null,
    requestGpuApproval = null,
  } = {}) {
    const getPermissionMode = () => (typeof permissionMode === 'function' ? permissionMode() : permissionMode);
    const makeCtx = () => ({
      room,
      isLocal,
      viewerRole: triggeredBy?.role === 'co-commander' ? 'co-commander' : 'owner',
      triggeredBy,
      permissionMode: getPermissionMode(),
      source: 'collab',
    });

    const specs = [
      {
        actionType: 'read',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_view_output',
            description: '查看一张已生成的成品图（用本机视觉模型看图）。当你需要确认画面是否满足用户要求、用户问「你能看到图吗」、或用户说某张图有问题时调用：传入 jobId 或 filename（都不传则看最新一张成品）和具体问题（如「脚趾数量是否正常？角色是不是白毛？」），返回对画面的如实描述。',
            parameters: {
              type: 'object',
              properties: {
                jobId: { type: 'string', description: '成品所属任务 ID（可从看图检查结论或任务记录中获取）' },
                filename: { type: 'string', description: '成品文件名，如 cjob_xxx-1.png（与 jobId 二选一）' },
                question: { type: 'string', description: '想确认的问题，必填，越具体越好' },
              },
              required: ['question'],
            },
          },
        },
      },
      {
        actionType: 'read',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_inspect_env',
            description: '查看本机 GPU 显存档位、ComfyUI 连接状态、推荐基底模型清单及本地可用模型/自定义节点；需要查看某节点具体输入参数时可传 nodeTypes。',
            parameters: {
              type: 'object',
              properties: {
                style: { type: 'string', enum: ['all', 'anime', 'realistic', 'general_design', 'video'], description: '按创作风格过滤推荐基底' },
                nodeTypes: { type: 'array', items: { type: 'string' }, description: '可选：按节点类名精准查询本机 /object_info 参数定义（最多 12 个）' },
              },
            },
          },
        },
      },
      {
        actionType: 'read',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_list_workflows',
            description: '列出当前用户已保存的 ComfyUI 工作流列表（含 ID、名称、预设基底与挂载 LoRA 数量）。',
            parameters: { type: 'object', properties: {} },
          },
        },
      },
      {
        actionType: 'read',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_get_workflow',
            description: '读取指定工作流的完整参数、底模、LoRA 链、阶段概要与显存校验结果（未传 workflowId 时优先读取房间绑定的工作流）。',
            parameters: {
              type: 'object',
              properties: {
                workflowId: { type: 'string', description: '工作流 ID' },
                includeGraph: { type: 'boolean', description: '是否返回完整 ComfyUI API JSON 图（默认 false 仅返回结构摘要）' },
              },
            },
          },
        },
      },
      {
        actionType: 'mutate_workflow',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_create_from_preset',
            description: '按推荐基底模板（如 anima-turbo-gguf、sdxl-anime、flux-gguf、z-image-turbo、qwen-image、wan-i2v-gguf、ltx-video）创建并自动适配当前显卡显存的新工作流。',
            parameters: {
              type: 'object',
              properties: {
                presetId: { type: 'string', description: '基底模板 ID，如 anima-turbo-gguf' },
                name: { type: 'string', description: '工作流名称' },
                bindToRoom: { type: 'boolean', description: '是否同时绑定到当前协作室（默认 true）' },
                overrides: { type: 'object', description: '可选初始参数覆盖（positive/negative/width/height/steps/cfg/loras 等）' },
              },
              required: ['presetId'],
            },
          },
        },
      },
      {
        actionType: 'mutate_workflow',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_patch_workflow',
            description: '修改工作流参数（提示词、分辨率、步数、CFG、Sampler、HiRes、Tiled VAE、CLIP CPU 卸载）、底模文件名，或通过 nodePatches 直接微调节点 inputs，并自动重新编译校验。',
            parameters: {
              type: 'object',
              properties: {
                workflowId: { type: 'string', description: '工作流 ID（留空取房间绑定工作流）' },
                name: { type: 'string' },
                params: { type: 'object', description: '参数补丁，如 { positive, negative, width, height, steps, cfg, tiledVae, clipDevice, hiresEnabled }' },
                baseModels: { type: 'object', description: '底模补丁，如 { unet, checkpoint, clip, vae }' },
                nodePatches: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      nodeId: { type: 'string' },
                      inputs: { type: 'object' },
                    },
                    required: ['nodeId', 'inputs'],
                  },
                },
              },
            },
          },
        },
      },
      {
        actionType: 'read', // dynamic check inside execute for mutating actions
        definition: {
          type: 'function',
          function: {
            name: 'comfy_manage_loras',
            description: '检索本机 LoRA、查看/更新触发词与权重元数据、将外部 .safetensors LoRA 文件安全导入到 ComfyUI 目录，以及在指定工作流上增删/重排/调整 LoRA 栈。',
            parameters: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['list', 'set_stack', 'add', 'remove', 'clear', 'update_meta', 'import_local'], description: '操作类型' },
                workflowId: { type: 'string', description: '目标工作流 ID（set_stack/add/remove/clear 时使用）' },
                query: { type: 'string', description: 'action=list 时的关键词搜索' },
                family: { type: 'string', description: 'action=list 时的基底家族过滤（all/anima/sdxl/flux/wan/qwen）' },
                loraName: { type: 'string', description: 'LoRA 相对路径或文件名' },
                strength: { type: 'number', description: 'LoRA 权重（默认 0.75，范围 -2~2）' },
                triggerWords: { type: 'string', description: '触发词' },
                fixedPrompt: { type: 'string', description: 'action=update_meta 时保存给角色卡的固定正向微调英文词（传空字符串清空，最长 4000 字）' },
                fixedNegative: { type: 'string', description: 'action=update_meta 时保存给角色卡的固定负向排除英文词（如 ponytail, see-through；传空字符串清空，最长 4000 字）' },
                loras: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      strengthModel: { type: 'number' },
                      strengthClip: { type: 'number' },
                      enabled: { type: 'boolean' },
                      triggerWords: { type: 'string' },
                    },
                    required: ['name'],
                  },
                },
                sourcePath: { type: 'string', description: 'action=import_local 时本机外部 .safetensors 文件完整路径' },
                subdir: { type: 'string', description: '导入子目录（默认 agentchat-external）' },
              },
              required: ['action'],
            },
          },
        },
      },
      {
        actionType: 'read', // dynamic check if autoAdapt=true
        definition: {
          type: 'function',
          function: {
            name: 'comfy_validate_and_adapt',
            description: '静态校验工作流结构、可信节点白名单、模型存在性与显存预算；当 autoAdapt=true 时自动按本机显存与硬件架构打适配补丁（Tiled VAE、CPU 内存卸载、GGUF 切换）。',
            parameters: {
              type: 'object',
              properties: {
                workflowId: { type: 'string' },
                autoAdapt: { type: 'boolean', description: '是否自动应用本机硬件适配补丁（默认 false）' },
              },
            },
          },
        },
      },
      {
        actionType: 'run_gpu',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_run_workflow',
            description: '将工作流提交到本机单卡队列执行并在 CUDA OOM 时自动降档重试，默认等待出图/出视频完成并返回本地预览地址与输出列表。',
            parameters: {
              type: 'object',
              properties: {
                workflowId: { type: 'string' },
                wait: { type: 'boolean', description: '是否等待执行完成（默认 true）' },
                timeoutSec: { type: 'integer', description: '等待超时秒数（默认 180，最大 300）' },
                overrides: { type: 'object', description: '本次临时覆盖参数（如 seed、positive）' },
              },
            },
          },
        },
      },
      {
        actionType: 'run_gpu',
        definition: {
          type: 'function',
          function: {
            name: 'comfy_director_make_long_video',
            description: 'AI 导演长视频一键流水线（方案 2）：先用房间绑定的生图工作流生成 2~12 张角色一致的高清分镜关键帧（或复用已有 imageFilename），再自动用房间绑定的视频工作流按 图1→图2→图3… 首尾帧桥接并无痕拼接成 15~60 秒以上长视频。',
            parameters: {
              type: 'object',
              required: ['keyframes'],
              properties: {
                keyframes: {
                  type: 'array',
                  description: '2~12 个按时间顺序排列的关键帧。每项可提供 prompt（自动调用生图工作流生成）或 imageFilename（直接复用已有成品/输入图文件名），以及可选 negative、seed、hardCut（若为 true，本镜到下镜为硬切而非首尾帧渐变）。',
                  items: {
                    type: 'object',
                    properties: {
                      prompt: { type: 'string' },
                      negative: { type: 'string' },
                      imageFilename: { type: 'string' },
                      seed: { type: 'integer' },
                      hardCut: { type: 'boolean' },
                    },
                  },
                },
                transitions: {
                  type: 'array',
                  description: '每两张关键帧之间的过渡动作描述数组（长度通常为 keyframes.length - 1），每项支持 prompt（英文视频运动词）与可选 hardCut。',
                  items: {
                    type: 'object',
                    properties: {
                      prompt: { type: 'string' },
                      hardCut: { type: 'boolean' },
                    },
                  },
                },
                imageWorkflowId: { type: 'string', description: '生图工作流 ID（留空自动选用本创作室绑定的生图工作流）' },
                videoWorkflowId: { type: 'string', description: '视频工作流 ID（留空自动选用本创作室绑定的视频工作流）' },
                length: { type: 'integer', description: '单段帧数，推荐 49（约 3 秒/段）或 81（约 5 秒/段）' },
                mode: { type: 'string', enum: ['full_auto', 'keyframes_only'], description: 'full_auto：画完全部关键帧后立刻排队首尾帧桥接拍成完整长片；keyframes_only：先生成分镜关键帧供用户审片' },
                waitVideo: { type: 'boolean', description: 'full_auto 模式下是否阻塞等待整条长视频渲染完毕（默认 false，入队后立刻返回任务 ID，创作台实时显示进度条）' },
              },
            },
          },
        },
      },
    ];

    const gate = authorizeComfyAccess({ ...makeCtx(), actionType: 'read' });
    if (!gate.ok) {
      return {
        definitions: [],
        names: new Set(),
        execute: async () => `错误：${gate.error}`,
      };
    }

    const allowedSpecs = specs.filter((s) => authorizeComfyAccess({ ...makeCtx(), actionType: s.actionType }).ok);
    const definitions = allowedSpecs.map((s) => s.definition);
    const names = new Set(definitions.map((d) => d.function.name));

    const resolveScopedWorkflowId = (args) => {
      const explicitId = String(args?.workflowId || '').trim();
      const boundIds = roomWorkflowIds(room);
      const activeId = String(room?.comfyWorkflowId || boundIds[0] || '').trim();
      if (boundIds.length && explicitId && !boundIds.includes(explicitId)) {
        return { ok: false, error: `当前协作室已绑定工作流 ${boundIds.join(', ')}，禁止跨工作流访问或修改 ${explicitId}` };
      }
      const wid = explicitId || activeId;
      if (wid && !boundIds.includes(wid) && typeof isWorkflowBoundToOtherRoom === 'function' && isWorkflowBoundToOtherRoom(wid)) {
        return { ok: false, error: `工作流 ${wid} 已绑定至其他协作室，禁止跨房间引用或修改` };
      }
      return { ok: true, wid };
    };

    const execute = async (toolName, rawArgs, { signal = null } = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      let actionType = 'read';
      if (toolName === 'comfy_create_from_preset' || toolName === 'comfy_patch_workflow') {
        actionType = 'mutate_workflow';
      } else if (toolName === 'comfy_run_workflow' || toolName === 'comfy_director_make_long_video') {
        actionType = 'run_gpu';
      } else if (toolName === 'comfy_validate_and_adapt' && args.autoAdapt) {
        actionType = 'mutate_workflow';
      } else if (toolName === 'comfy_manage_loras') {
        const act = String(args.action || 'list').toLowerCase();
        if (act === 'import_local') actionType = 'import_lora';
        else if (act === 'update_meta') actionType = 'manage_lora_meta';
        else if (['set_stack', 'add', 'remove', 'clear'].includes(act)) actionType = 'mutate_workflow';
        else actionType = 'read';
      }

      const auth = authorizeComfyAccess({ ...makeCtx(), actionType });
      if (!auth.ok) return `错误：${auth.error}`;

      if (toolName === 'comfy_view_output') {
        const question = String(args.question || '请描述这张图').trim().slice(0, 600);
        let job = String(args.jobId || '').trim() ? findOwnerJob(ownerId, String(args.jobId).trim()) : null;
        if (!job && String(args.filename || '').trim()) {
          const fn = path.basename(String(args.filename).trim());
          job = jobs.find((j) => String(j.ownerId) === String(ownerId) && (j.outputs || []).some((o) => o.filename === fn));
        }
        if (!job) {
          job = [...jobs].filter((j) => String(j.ownerId) === String(ownerId) && j.status === 'completed' && (j.outputs || []).length).sort((a, b) => (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0))[0];
        }
        if (!job) return '错误：没有找到可查看的成品图';
        const wantName = String(args.filename || '').trim();
        const out = (job.outputs || []).find((o) => o.kind !== 'video' && (!wantName || o.filename === path.basename(wantName))) || (job.outputs || [])[0];
        if (!out) return '错误：该任务没有图片成品';
        const filePath = path.join(outputsRoot, safeOwnerSlug(ownerId), path.basename(String(out.filename || '')));
        if (!fs.existsSync(filePath)) return `错误：成品文件不存在（${out.filename}）`;
        const mime = detectImageDataUrlMime(filePath);
        const imageDataUrl = `data:${mime};base64,${await fs.promises.readFile(filePath,'base64')}`;
        const env = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
        const answer = await promptPolisher.askAboutImage({
          imageDataUrl, question,
          device: ['cpu', 'gpu', 'ollama'].includes(config.polisherDevice) ? config.polisherDevice : 'cpu',
          llamaServerPath: env.llamaServerPath, modelPath: env.defaultModelPath,
          ollamaUrl: config.polisherOllamaUrl || 'http://127.0.0.1:11434', ollamaModel: config.polisherOllamaModel || '',
          autoCloseAfterPolish: config.polisherAutoClose !== false, timeoutMs: 240000,
        });
        return `【已查看 ${out.filename}】${answer.ok ? answer.text : answer.text}`;
      }

      if (toolName === 'comfy_inspect_env') {
        const env = await inspectEnvironment();
        const catalog = inspectImageCatalog(env, { style: args.style || 'all' });
        const payload = {
          hardware: {
            gpuName: env.hardware.gpuName,
            vramTotalGB: env.hardware.vramTotalGB,
            vramFreeGB: env.hardware.vramFreeGB,
            ramTotalGB: env.hardware.ramTotalGB,
            vramTier: env.hardware.vramTier,
            vramTierLabel: env.hardware.vramTierLabel,
            arch: env.hardware.arch,
            vramContention: env.hardware.vramContention,
            warnings: env.hardware.warnings,
          },
          comfyOnline: env.health.online,
          inventory: summarizeInventoryForLlm(env.inventory, { objectInfo: env.objectInfo, nodeTypes: args.nodeTypes || [] }),
          recommendedBases: catalog.items.map((item) => ({
            id: item.id,
            name: item.name,
            style: item.style,
            installedStatus: item.installedStatus,
            ...(item.preflight ? { preflight: item.preflight.label, issues: item.preflight.issues, hardwareNote:item.localHardwareNote } : {}),
            matchedModels: item.matchedModels,
            missingAssets: item.missingAssets.map((m) => ({ label: m.label, targetDir: m.targetDir, recommendedFilename: m.recommendedFilename })),
            tierParams: item.tierParams,
          })),
        };
        return JSON.stringify(payload, null, 2);
      }

      if (toolName === 'comfy_list_workflows') {
        const boundIds = roomWorkflowIds(room);
        const activeId = String(room?.comfyWorkflowId || boundIds[0] || '').trim();
        const list = workflows
          .filter((w) => {
            if (String(w.ownerId) !== String(ownerId)) return false;
            if (boundIds.length) return boundIds.includes(w.id);
            if (typeof isWorkflowBoundToOtherRoom === 'function' && isWorkflowBoundToOtherRoom(w.id)) return false;
            return true;
          })
          .map((w) => ({
            id: w.id,
            name: w.name,
            presetId: w.presetId || '',
            kind: w.kind,
            loraCount: (w.loras || []).filter((l) => l.enabled !== false).length,
            boundToCurrentRoom: boundIds.includes(w.id),
            isActiveFocus: w.id === activeId,
            updatedAt: w.updatedAt,
          }));
        return JSON.stringify({ boundWorkflowId: activeId, boundWorkflowIds: boundIds, workflows: list }, null, 2);
      }

      if (toolName === 'comfy_get_workflow') {
        const scoped = resolveScopedWorkflowId(args);
        if (!scoped.ok) return `错误：${scoped.error}`;
        const wid = scoped.wid;
        if (!wid) return '错误：请提供 workflowId，或先用 comfy_create_from_preset 创建工作流';
        const wf = findOwnerWorkflow(ownerId, wid);
        if (!wf) return `错误：未找到工作流 ${wid}`;
        const view = sanitizeWorkflowForViewer(wf, { isLocal, comfyDir: config.comfyDir });
        if (!args.includeGraph) delete view.graph;
        return JSON.stringify(view, null, 2);
      }

      if (toolName === 'comfy_create_from_preset') {
        const { workflow, validation } = await createWorkflowFromPreset(ownerId, {
          presetId: args.presetId,
          name: args.name || '',
          overrides: args.overrides || {},
          autoAdapt: true,
        });
        if (args.bindToRoom !== false && typeof onBindWorkflow === 'function') {
          onBindWorkflow(workflow.id);
        }
        return JSON.stringify({
          ok: true,
          workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }),
          validation,
        }, null, 2);
      }

      if (toolName === 'comfy_patch_workflow') {
        const scoped = resolveScopedWorkflowId(args);
        if (!scoped.ok) return `错误：${scoped.error}`;
        const wid = scoped.wid;
        if (!wid) return '错误：请提供 workflowId';
        const { workflow, validation } = await updateWorkflow(ownerId, wid, {
          name: args.name,
          params: args.params,
          baseModels: args.baseModels,
          nodePatches: args.nodePatches,
        }, {
          allowTrustFlagChange: false,
          mirrorRoomId: room?.id || '',
          mirrorWorkspaceDir: room?.workspaceDir || '',
        });
        return JSON.stringify({
          ok: true,
          workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }),
          validation,
        }, null, 2);
      }

      if (toolName === 'comfy_manage_loras') {
        const act = String(args.action || 'list').toLowerCase();
        if (act === 'list') {
          const env = await inspectEnvironment();
          const res = listLoras({ inventory: env.inventory, dataDir, query: args.query || '', family: args.family || 'all', limit: 60 });
          return JSON.stringify(res, null, 2);
        }
        if (act === 'update_meta') {
          const entry = updateLoraMeta({
            dataDir,
            loraName: args.loraName,
            triggerWords: args.triggerWords,
            recommendedStrength: args.strength ?? 0.75,
            family: args.family || '',
            aliases: args.aliases,
            appearance: args.appearance,
            fixedPrompt: args.fixedPrompt,
            fixedNegative: args.fixedNegative,
          });
          return JSON.stringify({ ok: true, meta: entry }, null, 2);
        }
        if (act === 'import_local') {
          const imported = importExternalLora({
            comfyDir: config.comfyDir,
            extraModelsDir: config.comfyModelsDir,
            sourcePath: args.sourcePath,
            subdir: args.subdir || 'agentchat-external',
            meta: {
              triggerWords: args.triggerWords || '',
              recommendedStrength: args.strength ?? 0.75,
              family: args.family || '',
            },
            dataDir,
          });
          cachedObjectInfo = null;
          return JSON.stringify({ ok: true, imported }, null, 2);
        }

        const scoped = resolveScopedWorkflowId(args);
        if (!scoped.ok) return `错误：${scoped.error}`;
        const wid = scoped.wid;
        if (!wid) return '错误：修改 LoRA 栈需要提供 workflowId';
        const wf = findOwnerWorkflow(ownerId, wid);
        if (!wf) return `错误：未找到工作流 ${wid}`;
        let nextLoras = Array.isArray(wf.loras) ? [...wf.loras] : [];
        if (act === 'clear') {
          nextLoras = [];
        } else if (act === 'set_stack') {
          nextLoras = Array.isArray(args.loras) ? args.loras : [];
        } else if (act === 'add') {
          if (!args.loraName) return '错误：action=add 需要提供 loraName';
          const env = await inspectEnvironment();
          const matched = env.inventory.loras.find((l) => l.toLowerCase() === String(args.loraName).toLowerCase())
            || env.inventory.loras.find((l) => l.toLowerCase().includes(String(args.loraName).toLowerCase()));
          if (!matched) return `错误：本机未找到匹配的 LoRA「${args.loraName}」，请先用 comfy_manage_loras(action=list) 确认文件名或导入外部 LoRA`;
          nextLoras = nextLoras.filter((l) => l.name !== matched);
          const metaList = listLoras({ inventory: env.inventory, dataDir, comfyDir: config.comfyDir, extraModelsDir: config.comfyModelsDir, limit: 300 }).items || [];
          const metaEntry = metaList.find((m) => m.name === matched);
          const inferredCat = normalizeLoraCategory(args.category) || metaEntry?.category || 'style';
          nextLoras.push({
            name: matched,
            strengthModel: args.strength ?? metaEntry?.recommendedStrength ?? 0.75,
            strengthClip: args.strength ?? metaEntry?.recommendedStrength ?? 0.75,
            enabled: true,
            category: inferredCat,
            activationMode: normalizeLoraActivationMode(args.activationMode, inferredCat),
            aliases: args.aliases || metaEntry?.aliases || '',
            triggerWords: args.triggerWords || metaEntry?.triggerWords || '',
          });
        } else if (act === 'remove') {
          if (!args.loraName) return '错误：action=remove 需要提供 loraName';
          nextLoras = nextLoras.filter((l) => l.name !== args.loraName && !l.name.toLowerCase().includes(String(args.loraName).toLowerCase()));
        }
        const { workflow, validation } = await updateWorkflow(ownerId, wid, { loras: nextLoras }, {
          allowTrustFlagChange: false,
          mirrorRoomId: room?.id || '',
          mirrorWorkspaceDir: room?.workspaceDir || '',
        });
        return JSON.stringify({
          ok: true,
          loras: workflow.loras,
          managedLoraNodeIds: workflow.managedLoraNodeIds,
          validation,
        }, null, 2);
      }

      if (toolName === 'comfy_validate_and_adapt') {
        const scoped = resolveScopedWorkflowId(args);
        if (!scoped.ok) return `错误：${scoped.error}`;
        const wid = scoped.wid;
        if (!wid) return '错误：请提供 workflowId';
        if (args.autoAdapt) {
          const { workflow, validation } = await updateWorkflow(ownerId, wid, { autoAdapt: true }, {
            allowTrustFlagChange: false,
            mirrorRoomId: room?.id || '',
            mirrorWorkspaceDir: room?.workspaceDir || '',
          });
          return JSON.stringify({ ok: true, adapted: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation }, null, 2);
        }
        const wf = findOwnerWorkflow(ownerId, wid);
        if (!wf) return `错误：未找到工作流 ${wid}`;
        const env = await inspectEnvironment();
        const compiled = compileWorkflowGraph(wf, { inventory: env.inventory, hardware: env.hardware });
        const validation = validateWorkflowGraph(compiled.graph, {
          objectInfo: env.objectInfo,
          inventory: env.inventory,
          hardware: env.hardware,
          allowUntrustedNodes: Boolean(wf.allowUntrustedNodes),
          trustedGraphHash: resolveCompiledTrustHash(wf, compiled.graph),
        });
        return JSON.stringify({ ok: true, adapted: false, validation }, null, 2);
      }

      if (toolName === 'comfy_run_workflow') {
        const preBoundKey = roomWorkflowBindingKey(room);
        const scoped = resolveScopedWorkflowId(args);
        if (!scoped.ok) return `错误：${scoped.error}`;
        const wid = scoped.wid;
        if (!wid) return '错误：请提供 workflowId';
        // Dragon Mom Stage 3 P0-1: capture pre-approval revision/hash WITHOUT holding workflow lock across user wait.
        const preSnap = await withWorkflowLock(wid, async () => {
          const liveWf = findOwnerWorkflow(ownerId, wid);
          if (!liveWf) return null;
          return { preRev: getWorkflowRevision(liveWf), preHash: computeWorkflowActionHash(liveWf) };
        });
        if (!preSnap) return `错误：未找到工作流 ${wid}`;
        if (typeof requestGpuApproval === 'function') {
          const decision = await requestGpuApproval({
            workflowId: wid,
            expectedRevision: preSnap.preRev,
            expectedHash: preSnap.preHash,
            overrides: args.overrides || {},
            signal,
          });
          if (decision !== 'approve') {
            return '错误：机主未批准本次 ComfyUI GPU 执行，请先说明参数方案等待确认';
          }
          // Re-verify room gate, permission mode, workflow binding, and revision/hash under lock after approval wait.
          const postAuth = authorizeComfyAccess({
            ...makeCtx(),
            actionType: 'run_gpu',
          });
          if (!postAuth.ok) return `错误：审批后权限状态已变更（${postAuth.error}），已终止执行`;
          const curBoundKey = roomWorkflowBindingKey(room);
          const curBoundIds = roomWorkflowIds(room);
          const postScoped = resolveScopedWorkflowId({ workflowId: wid });
          if (curBoundKey !== preBoundKey || (curBoundIds.length && !curBoundIds.includes(wid)) || !postScoped.ok || postScoped.wid !== wid) {
            return `错误：审批期间房间工作流绑定已变更或解绑（${postScoped.error || wid}），请重新检查工作流`;
          }
        }
        const lockedRun = await withWorkflowLock(wid, async () => {
          const lockedAuth = authorizeComfyAccess({
            ...makeCtx(),
            actionType: 'run_gpu',
          });
          if (!lockedAuth.ok) return { ok: false, error: `入队前权限状态已变更（${lockedAuth.error}），已终止执行` };
          const lockedBoundKey = roomWorkflowBindingKey(room);
          const lockedBoundIds = roomWorkflowIds(room);
          const lockedScoped = resolveScopedWorkflowId({ workflowId: wid });
          if (lockedBoundKey !== preBoundKey || (lockedBoundIds.length && !lockedBoundIds.includes(wid)) || !lockedScoped.ok || lockedScoped.wid !== wid) {
            return { ok: false, error: `入队前房间工作流绑定已变更或解绑（${lockedScoped.error || wid}），已终止执行` };
          }
          const liveWf = findOwnerWorkflow(ownerId, wid);
          if (!liveWf) return { ok: false, error: `工作流 ${wid} 在审批期间已被删除` };
          if (getWorkflowRevision(liveWf) !== preSnap.preRev || computeWorkflowActionHash(liveWf) !== preSnap.preHash) {
            return { ok: false, error: '审批等待期间工作流参数/LoRA 已被改动，请重新读取工作流并再次确认后执行' };
          }
          const job = await enqueueJob(ownerId, wid, {
            overrides: args.overrides || {},
            confirmStartComfy: config.autoStartComfy === true,
            preRunAuthCheck: () => {
              const postLockAuth = authorizeComfyAccess({
                ...makeCtx(),
                actionType: 'run_gpu',
              });
              if (!postLockAuth.ok) return postLockAuth;
              const boundKeyNow = roomWorkflowBindingKey(room);
              const boundIdsNow = roomWorkflowIds(room);
              const scopedNow = resolveScopedWorkflowId({ workflowId: wid });
              if (boundKeyNow !== preBoundKey || (boundIdsNow.length && !boundIdsNow.includes(wid)) || !scopedNow.ok || scopedNow.wid !== wid) {
                return { ok: false, error: `启动期间房间工作流绑定已变更或解绑（${scopedNow.error || wid}），已中止执行` };
              }
              return { ok: true };
            },
          });
          return { ok: true, job };
        });
        if (!lockedRun.ok) return `错误：${lockedRun.error}`;
        const job = lockedRun.job;
        if (args.wait === false) {
          return JSON.stringify({ ok: true, queued: true, job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) }, null, 2);
        }
        const timeoutSec = Math.max(10, Math.min(300, Number(args.timeoutSec) || 180));
        const done = await waitForJob(ownerId, job.id, { timeoutMs: timeoutSec * 1000, signal });
        return JSON.stringify({ ok: done.status === 'completed', job: sanitizeJobForViewer(done, { isLocal, comfyDir: config.comfyDir }) }, null, 2);
      }

      if (toolName === 'comfy_director_make_long_video') {
        const rawKfs = Array.isArray(args.keyframes) ? args.keyframes.slice(0, 12) : [];
        if (rawKfs.length < 2) {
          return '错误：至少需要 2 个分镜关键帧（keyframes）才能执行分镜桥接长视频';
        }
        const mode = args.mode === 'keyframes_only' ? 'keyframes_only' : 'full_auto';
        const boundIds = roomWorkflowIds(room);
        const ownerWfs = workflows.filter((w) => String(w.ownerId) === String(ownerId));
        const scopedWfs = boundIds.length
          ? ownerWfs.filter((w) => boundIds.includes(w.id))
          : ownerWfs;

        const pickBoundWf = (explicitId, targetKind) => {
          const cleanId = String(explicitId || '').trim();
          if (cleanId) {
            const sc = resolveScopedWorkflowId({ workflowId: cleanId });
            if (!sc.ok) return { ok: false, error: sc.error };
            const found = findOwnerWorkflow(ownerId, sc.wid);
            if (!found) return { ok: false, error: `未找到工作流 ${cleanId}` };
            return { ok: true, wf: found };
          }
          const found = scopedWfs.find((w) => w.kind === targetKind);
          if (!found) return { ok: false, error: `当前创作室未绑定${targetKind === 'video' ? '视频' : '生图'}工作流` };
          return { ok: true, wf: found };
        };

        const needsImageGen = rawKfs.some((k) => !String(k?.imageFilename || k?.image || '').trim());
        let imgWf = null;
        if (needsImageGen) {
          const imgPick = pickBoundWf(args.imageWorkflowId, 'image');
          if (!imgPick.ok) return `错误：${imgPick.error}`;
          imgWf = imgPick.wf;
        }
        let vidWf = null;
        if (mode === 'full_auto') {
          const vidPick = pickBoundWf(args.videoWorkflowId, 'video');
          if (!vidPick.ok) return `错误：${vidPick.error}`;
          vidWf = vidPick.wf;
        }

        const preBoundKey = roomWorkflowBindingKey(room);
        if (typeof requestGpuApproval === 'function') {
          const approvalWf = vidWf || imgWf;
          const decision = await requestGpuApproval({
            workflowId: approvalWf.id,
            expectedRevision: getWorkflowRevision(approvalWf),
            expectedHash: computeWorkflowActionHash(approvalWf),
            overrides: { directorKeyframes: rawKfs.length, mode },
            signal,
          });
          if (decision !== 'approve') {
            return '错误：机主未批准本次 AI 导演长视频 GPU 执行，请先说明分镜方案等待确认';
          }
        }

        const makePreRunGuard = (targetWid) => () => {
          const postAuth = authorizeComfyAccess({ ...makeCtx(), actionType: 'run_gpu' });
          if (!postAuth.ok) return postAuth;
          const curBoundKey = roomWorkflowBindingKey(room);
          const curBoundIds = roomWorkflowIds(room);
          if (curBoundKey !== preBoundKey || (curBoundIds.length && !curBoundIds.includes(targetWid))) {
            return { ok: false, error: `执行期间房间工作流绑定已变更（${targetWid}），已中止` };
          }
          return { ok: true };
        };

        const rawTransitions = Array.isArray(args.transitions) ? args.transitions : [];
        const resolvedKeyframes = [];
        const generatedKeyframeOutputs = [];

        for (let i = 0; i < rawKfs.length; i += 1) {
          if (signal?.aborted) return '错误：已取消 AI 导演长视频任务';
          const kf = rawKfs[i] || {};
          const existingImg = String(kf.imageFilename || kf.image || '').trim();
          const tr = rawTransitions[i] || {};
          const isHardCut = Boolean(kf.hardCut === true || tr.hardCut === true);
          if (existingImg) {
            resolvedKeyframes.push({ image: existingImg, hardCut: isHardCut });
            generatedKeyframeOutputs.push({ index: i + 1, filename: existingImg, reused: true });
            continue;
          }
          const kfPrompt = String(kf.prompt || '').trim();
          if (!kfPrompt) {
            return `错误：第 ${i + 1} 个分镜关键帧缺少 prompt 或 imageFilename`;
          }
          const kfOverrides = {
            positive: kfPrompt,
            ...(typeof kf.negative === 'string' && kf.negative.trim() ? { negative: kf.negative.trim() } : {}),
            ...(Number.isFinite(Number(kf.seed)) && Number(kf.seed) >= 0 ? { seed: Math.round(Number(kf.seed)) } : {}),
          };
          const kfJob = await enqueueJob(ownerId, imgWf.id, {
            overrides: kfOverrides,
            confirmStartComfy: config.autoStartComfy === true,
            preRunAuthCheck: makePreRunGuard(imgWf.id),
          });
          const kfDone = await waitForJob(ownerId, kfJob.id, { timeoutMs: 240000, signal });
          const firstOut = (kfDone.outputs || []).find((o) => o && o.kind === 'image');
          if (kfDone.status !== 'completed' || !firstOut?.filename) {
            return `错误：第 ${i + 1} 张分镜关键帧生成失败（${kfDone.error || kfDone.status}）`;
          }
          resolvedKeyframes.push({ image: firstOut.filename, hardCut: isHardCut });
          generatedKeyframeOutputs.push({
            index: i + 1,
            filename: firstOut.filename,
            url: firstOut.url,
            seed: firstOut.seed,
            reused: false,
          });
        }

        if (mode === 'keyframes_only') {
          return JSON.stringify({
            ok: true,
            mode: 'keyframes_only',
            keyframeCount: resolvedKeyframes.length,
            keyframes: generatedKeyframeOutputs,
            note: '分镜关键帧已全部生成，用户审片满意后可再次调用 comfy_director_make_long_video（传入这些 imageFilename + mode: full_auto）一键首尾帧桥接拍成完整长片。',
          }, null, 2);
        }

        const segPrompts = resolvedKeyframes.slice(0, -1).map((_, idx) => {
          const tr = rawTransitions[idx];
          if (typeof tr === 'string') return tr.trim();
          return String(tr?.prompt || '').trim();
        });
        const vidOverrides = {};
        if (Number.isFinite(Number(args.length)) && Number(args.length) >= 9) {
          vidOverrides.length = Math.max(9, Math.min(161, Math.round(Number(args.length))));
        }
        const vidJob = await enqueueJob(ownerId, vidWf.id, {
          overrides: vidOverrides,
          videoKeyframes: resolvedKeyframes,
          videoSegmentPrompts: segPrompts,
          confirmStartComfy: config.autoStartComfy === true,
          preRunAuthCheck: makePreRunGuard(vidWf.id),
        });
        if (args.waitVideo === true) {
          const vidDone = await waitForJob(ownerId, vidJob.id, { timeoutMs: 600000, signal });
          return JSON.stringify({
            ok: vidDone.status === 'completed',
            mode: 'full_auto',
            keyframes: generatedKeyframeOutputs,
            videoJob: sanitizeJobForViewer(vidDone, { isLocal, comfyDir: config.comfyDir }),
          }, null, 2);
        }
        return JSON.stringify({
          ok: true,
          mode: 'full_auto',
          queued: true,
          keyframes: generatedKeyframeOutputs,
          videoJob: sanitizeJobForViewer(vidJob, { isLocal, comfyDir: config.comfyDir }),
          note: `已生成 ${generatedKeyframeOutputs.length} 张分镜关键帧并提交 ${resolvedKeyframes.length - 1} 段首尾帧桥接长视频任务，可在创作台实时查看渲染进度与最终拼接成品。`,
        }, null, 2);
      }

      return `错误：未知 ComfyUI 工具 ${toolName}`;
    };

    return { definitions, names, execute };
  }

  /**
   * HTTP route handler for `/api/collab/comfy/*`.
   */
  async function handleRoute(req, res, url, ownerId, { json, body, isLocal = false } = {}) {
    const route = url.pathname;
    if (!route.startsWith('/api/collab/comfy')) return false;

    try {
      if(route==='/api/collab/comfy/devices'&&['POST','GET'].includes(req.method)){
        if(!isLocal || ['cf-connecting-ip','x-forwarded-for','x-real-ip','cf-ray','forwarded'].some(h=>req.headers?.[h])){
          json(res,403,{ok:false,error:'设备管理仅限本机'});return true;
        }
        res.setHeader?.('Cache-Control','no-store');
        const data=req.method==='POST'?await body(req,4096):{};
        try {
          if(data.action==='activity'){
            const latest=jobs.filter(j=>String(j.ownerId)===String(ownerId)&&j.clientRequestId?.startsWith('mobile-')).slice(-8);
            json(res,200,{ok:true,activity:latest.map(j=>[j.id,j.status,j.outputs?.length||0])});return true;
          }
          json(res,200,{ok:true,...await deviceHub.admin(ownerId,data.action||'status',data)});
        }catch(e){json(res,e.status||500,{ok:false,error:e.public?e.message:'设备管理失败'})}
        return true;
      }

      if (route === '/api/collab/comfy/bootstrap' && req.method === 'GET') {
        const env = await inspectEnvironment({ refreshObjectInfo: url.searchParams.get('refresh') === '1' });
        const catalog = inspectImageCatalog(env, { style: 'all' });
        const rescan = url.searchParams.get('refresh') === '1';
        const ownerWorkflows = workflows
          .filter((w) => String(w.ownerId) === String(ownerId))
          .map(w => {
            // Re-evaluate the saved graph against the new inventory without changing
            // its revision, parameters, user trust or the on-disk workflow record.
            const graph = w.graph || w.rawGraph;
            const known = env.inventory.hasLiveObjectInfo || env.inventory.hasDiskScan;
            const snapshot = graph && known && (rescan || !w.lastValidation || w.lastValidation.missingModels?.length)
              ? { ...w, lastValidation: validateWorkflowGraph(graph, {
                  objectInfo: env.objectInfo, inventory: env.inventory, hardware: env.hardware,
                  allowUntrustedNodes: Boolean(w.allowUntrustedNodes), trustedGraphHash: String(w.trustedGraphHash || ''),
                }) }
              : w;
            return sanitizeWorkflowForViewer(snapshot, { isLocal, comfyDir: config.comfyDir });
          });
        const enhancers = evaluateEnhancersAgainstInventory(env.inventory, env.hardware);
        for (const item of enhancers.items) {
          item.workflowIds = ownerWorkflows.filter(w => communityPatch(w, item)).map(w => w.id);
        }
        const ownerJobs = listOwnerJobsForViewer(ownerId, { isLocal, limit: 200 });
        json(res, 200, {
          ok: true,
          localExecution: Boolean(isLocal),
          config: sanitizeConfigForViewer(config, isLocal),
          health: { online: env.health.online, baseUrl: env.health.baseUrl, latencyMs: env.health.latencyMs, error: env.health.error || '' },
          runtime: processManager.sanitizeRuntimeForViewer(await processManager.getStatus({ health: env.health }), isLocal),
          downloads: await downloadState(isLocal),
          hardware: env.hardware,
          inventory: { ...summarizeInventoryForLlm(env.inventory), upscalers: env.inventory.upscalers || [] },
          catalog,
          enhancers,
          workflows: ownerWorkflows,
          jobs: ownerJobs,
          directorRuns: listOwnerDirectorRuns(ownerId),
          exportedOutputs: await getVerifiedExportMap(ownerId, { isLocal }),
          extensions: extensionHost.listExtensions(),
      userMods: userModsManager.getState(),
        });
        return true;
      }

      if (route === '/api/collab/comfy/config' && req.method === 'GET') {
        json(res, 200, { ok: true, config: sanitizeConfigForViewer(config, isLocal) });
        return true;
      }

      if (route === '/api/collab/comfy/config' && req.method === 'PUT') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'config', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const nextConfig = { ...config };
        if (typeof input?.comfyUrl === 'string' && input.comfyUrl.trim()) {
          nextConfig.comfyUrl = validateComfyUrl(input.comfyUrl);
        }
        if (typeof input?.comfyDir === 'string') {
          const dir = input.comfyDir.trim();
          if (dir && (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())) {
            json(res, 400, { ok: false, error: `指定的 ComfyUI 目录不存在：${dir}` });
            return true;
          }
          nextConfig.comfyDir = dir;
        }
        if (typeof input?.workspaceDir === 'string') {
          const wsRaw = input.workspaceDir.trim();
          if (!wsRaw) {
            nextConfig.workspaceDir = '';
            nextConfig.workspaceConfirmed = false;
          } else {
            const v = validateCreativeWorkspacePath(wsRaw);
            if (!v.ok) {
              json(res, 400, { ok: false, error: v.error });
              return true;
            }
            if (!fs.existsSync(v.value) || !fs.statSync(v.value).isDirectory()) {
              json(res, 400, { ok: false, error: `指定的创作工作区目录不存在：${v.value}` });
              return true;
            }
            nextConfig.workspaceDir = v.value;
            nextConfig.workspaceConfirmed = true;
          }
        }
        if (typeof input?.exportDir === 'string') {
          const expRaw = input.exportDir.trim();
          if (!expRaw) {
            nextConfig.exportDir = '';
          } else {
            if (expRaw.includes('\0') || !path.isAbsolute(expRaw)) {
              json(res, 400, { ok: false, error: '下载目录必须是有效的本机绝对路径' });
              return true;
            }
            const resolvedExp = path.resolve(expRaw);
            try {
              fs.mkdirSync(resolvedExp, { recursive: true });
              if (!fs.statSync(resolvedExp).isDirectory()) {
                json(res, 400, { ok: false, error: `指定的下载路径不是文件夹：${resolvedExp}` });
                return true;
              }
            } catch (err) {
              json(res, 400, { ok: false, error: `无法访问或创建下载目录：${err?.message || resolvedExp}` });
              return true;
            }
            nextConfig.exportDir = resolvedExp;
          }
        }
        if (typeof input?.autoFreeVramBeforeRun === 'boolean') nextConfig.autoFreeVramBeforeRun = input.autoFreeVramBeforeRun;
        if (typeof input?.autoReviewAfterGenerate === 'boolean') nextConfig.autoReviewAfterGenerate = input.autoReviewAfterGenerate;
        if (typeof input?.autoAdaptOnImport === 'boolean') nextConfig.autoAdaptOnImport = input.autoAdaptOnImport;
        if (typeof input?.comfyModelsDir === 'string') {
          const md = input.comfyModelsDir.trim();
          if (!md) {
            nextConfig.comfyModelsDir = '';
          } else {
            const resolved = resolvePrimaryModelsRoot({ comfyModelsDir: md });
            if (!resolved.ok || !resolved.modelsDir) {
              json(res, 400, { ok: false, error: resolved.error || `独立模型目录无效或不是文件夹：${md}` });
              return true;
            }
            nextConfig.comfyModelsDir = resolved.modelsDir;
          }
        }
        if (typeof input?.comfyPythonPath === 'string') {
          const pyRes = validateExplicitPythonPath(input.comfyPythonPath);
          if (!pyRes.ok) {
            json(res, 400, { ok: false, error: pyRes.error });
            return true;
          }
          nextConfig.comfyPythonPath = pyRes.value;
        }
        if (typeof input?.autoStartComfy === 'boolean') nextConfig.autoStartComfy = input.autoStartComfy;
        if (typeof input?.idlePolicy === 'string' && ['none', 'free_vram', 'stop_managed'].includes(input.idlePolicy)) {
          nextConfig.idlePolicy = input.idlePolicy;
        }
        if (input?.idleTimeoutSec !== undefined) {
          nextConfig.idleTimeoutSec = Math.max(60, Math.min(7200, Number(input.idleTimeoutSec) || 600));
        }
        if (typeof input?.downloadMirror === 'string' && ['hf-mirror', 'huggingface'].includes(input.downloadMirror)) {
          nextConfig.downloadMirror = input.downloadMirror;
        }
        if (typeof input?.civitaiApiKey === 'string') {
          const k = input.civitaiApiKey.trim();
          if (k === 'CLEAR') nextConfig.civitaiApiKey = '';
          else if (k) nextConfig.civitaiApiKey = k.slice(0, 256);
        }
        if (typeof input?.comfyLaunchSageAttention === 'boolean') {
          nextConfig.comfyLaunchSageAttention = input.comfyLaunchSageAttention;
        }
        if (typeof input?.comfyLaunchFastFp16 === 'boolean') {
          nextConfig.comfyLaunchFastFp16 = input.comfyLaunchFastFp16;
        }
        if (typeof input?.comfyLaunchFastFp8 === 'boolean') {
          nextConfig.comfyLaunchFastFp8 = input.comfyLaunchFastFp8;
        }
        if (typeof input?.polisherDevice === 'string' && ['cpu', 'gpu', 'ollama'].includes(input.polisherDevice)) {
          nextConfig.polisherDevice = input.polisherDevice;
        }
        if (typeof input?.polisherLlamaPath === 'string') {
          const chk = validateLlamaServerPath(input.polisherLlamaPath);
          if (!chk.ok) {
            json(res, 400, { ok: false, error: chk.error });
            return true;
          }
          nextConfig.polisherLlamaPath = chk.value;
        }
        if (typeof input?.polisherModelPath === 'string') {
          const chk = validatePolisherModelPath(input.polisherModelPath);
          if (!chk.ok) {
            json(res, 400, { ok: false, error: chk.error });
            return true;
          }
          nextConfig.polisherModelPath = chk.value;
        }
        if (typeof input?.polisherOllamaUrl === 'string') {
          const chk = validateLoopbackOllamaUrl(input.polisherOllamaUrl);
          if (!chk.ok) {
            json(res, 400, { ok: false, error: chk.error });
            return true;
          }
          nextConfig.polisherOllamaUrl = chk.value;
        }
        if (typeof input?.polisherOllamaModel === 'string') {
          nextConfig.polisherOllamaModel = input.polisherOllamaModel.trim().slice(0, 120);
        }
        if (typeof input?.polisherAutoClose === 'boolean') {
          nextConfig.polisherAutoClose = input.polisherAutoClose;
        }
        await withConfigLock(() => {
          Object.assign(config, nextConfig);
          normalizeConfigWithProfiles(config, { syncFromTopLevel: true });
          config.configRevision = (Number(config.configRevision) || 1) + 1;
          invalidateEndpointCaches();
          saveConfig();
        });
        json(res, 200, { ok: true, config: sanitizeConfigForViewer(config, isLocal) });
        return true;
      }

      if (route === '/api/collab/comfy/runtime' && req.method === 'GET') {
        const client = comfyClientFactory(config.comfyUrl);
        const health = await client.health().catch(() => ({ online: false, baseUrl: config.comfyUrl, latencyMs: 0 }));
        const rawStatus = await processManager.getStatus({ health });
        json(res, 200, { ok: true, runtime: processManager.sanitizeRuntimeForViewer(rawStatus, isLocal) });
        return true;
      }

      if (route === '/api/collab/comfy/runtime/start' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'runtime', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        cachedObjectInfo = null;
        const startRes = await processManager.ensureStarted();
        const env = await inspectEnvironment({ refreshObjectInfo: true });
        json(res, 200, {
          ok: true,
          alreadyOnline: Boolean(startRes.alreadyOnline),
          managedByUs: Boolean(startRes.managedByUs),
          runtime: processManager.sanitizeRuntimeForViewer(await processManager.getStatus({ health: env.health }), isLocal),
          health: env.health,
          hardware: env.hardware,
        });
        return true;
      }

      if (route === '/api/collab/comfy/runtime/stop' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'runtime', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 4096).catch(() => ({}));
        const stopRes = await processManager.stop({ force: input?.force === true, reason: 'manual' });
        if (!stopRes.ok) {
          json(res, stopRes.status || 409, {
            ok: false,
            stopped: false,
            requiresForceConfirm: Boolean(stopRes.requiresForceConfirm),
            busy: Boolean(stopRes.busy),
            error: stopRes.error || '停止 ComfyUI 失败',
          });
          return true;
        }
        const client = comfyClientFactory(config.comfyUrl);
        const health = await client.health().catch(() => ({ online: false, baseUrl: config.comfyUrl, latencyMs: 0 }));
        json(res, 200, {
          ok: true,
          ...stopRes,
          runtime: processManager.sanitizeRuntimeForViewer(await processManager.getStatus({ health }), isLocal),
        });
        return true;
      }

      if (route === '/api/collab/comfy/downloads' && req.method === 'GET') {
        json(res, 200, { ok: true, ...await downloadState(isLocal), mirror: config.downloadMirror });
        return true;
      }

      if (route === '/api/collab/comfy/downloads' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 32 * 1024);
        const createdTasks = modelDownloader.enqueueCatalogDownloads({
          presetId: String(input?.presetId || '').trim(),
          tier: String(input?.tier || 'mid_vram').trim(),
          slots: Array.isArray(input?.slots) ? input.slots : [],
          mirror: typeof input?.mirror === 'string' ? input.mirror : config.downloadMirror,
        });
        json(res, 202, { ok: true, tasks: createdTasks, ...await downloadState(isLocal, true) });
        return true;
      }

      if (route === '/api/collab/comfy/polisher/status' && req.method === 'GET') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'polisher', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const status = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
        json(res, 200, { ok: true, status, config: sanitizeConfigForViewer(config, isLocal) });
        return true;
      }

      if (route === '/api/collab/comfy/polisher/polish' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'polisher', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const wfId = String(input?.workflowId || '').trim();
        let wf = null;
        if (wfId) {
          wf = findOwnerWorkflow(ownerId, wfId);
          if (!wf) { json(res, 404, { ok: false, error: '工作流不存在' }); return true; }
        }
        const {polishRes,effectivePolisherNeg,reconciledNeg,loraCtx} = await polishForStudio(ownerId,wf,input);
        let updatedWorkflow = null;
        if (input?.applyToWorkflow === true && wf) {
          const paramsPatch = { positive: polishRes.positive };
          if (reconciledNeg !== String(wf.params?.negative || '').trim()) {
            paramsPatch.negative = reconciledNeg;
          }
          const updated = await updateWorkflow(ownerId, wf.id, { params: paramsPatch }, { allowTrustFlagChange: false });
          updatedWorkflow = sanitizeWorkflowForViewer(updated.workflow, { isLocal, comfyDir: config.comfyDir });
        }
        json(res, 200, {
          ok: true,
          result: {
            positive: polishRes.positive,
            negative: effectivePolisherNeg,
            modelUsed: polishRes.modelUsed,
            device: polishRes.device,
            elapsedMs: polishRes.elapsedMs,
            closedCleanly: Boolean(polishRes.closedCleanly),
            vramPolicy: polishRes.vramPolicy,
            appliedTriggers: loraCtx.activeLoras.map((l) => l.triggerWords).filter(Boolean),
            matchedCharacters: (loraCtx.matchedCharacters || []).map((c) => c.aliases || c.name),
            skippedCharacters: (loraCtx.skippedCharacters || []).map((c) => c.aliases || c.name),
            familyMismatch: (loraCtx.familyMismatch || []).map((m) => ({
              name: m.name, family: m.family, workflowFamily: m.workflowFamily, label: m.aliases || m.name,
            })),
            unmountedLoraHints: loraCtx.unmountedHints,
          },
          ...(updatedWorkflow ? { workflow: updatedWorkflow } : {}),
        });
        return true;
      }

      if (route === '/api/collab/comfy/polisher/director' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'polisher', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 128 * 1024);
        const storyText = String(input?.storyText || input?.prompt || '').trim();
        if (!storyText) {
          json(res, 400, { ok: false, error: '请先输入连续剧情描述' });
          return true;
        }
        const ownerWfs = workflows.filter((w) => String(w.ownerId) === String(ownerId));
        const vidWf = (input?.videoWorkflowId ? findOwnerWorkflow(ownerId, input.videoWorkflowId) : null)
          || ownerWfs.find((w) => w.kind === 'video')
          || null;
        const imgWf = (input?.imageWorkflowId ? findOwnerWorkflow(ownerId, input.imageWorkflowId) : null)
          || ownerWfs.find((w) => w.kind !== 'video')
          || null;
        const env = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
        const requestedDevice = ['cpu', 'gpu', 'ollama'].includes(input?.device)
          ? input.device
          : (config.polisherDevice || 'cpu');
        let effectiveModelPath = env.defaultModelPath;
        if (typeof input?.modelPath === 'string' && input.modelPath.trim()) {
          const chk = validatePolisherModelPath(input.modelPath);
          if (!chk.ok) { json(res, 400, { ok: false, error: chk.error }); return true; }
          effectiveModelPath = chk.value;
        }
        const loraCtx = imgWf
          ? resolveWorkflowLoraContext({
              workflow: imgWf,
              dataDir,
              comfyDir: config.comfyDir,
              userPrompt: storyText,
              currentPositive: '',
            })
          : { activeLoras: [], matchedCharacters: [], skippedCharacters: [], unmountedHints: [] };
        const requestedShootingStyle = ['single_take', 'multicam_cut', 'bridge'].includes(input?.shootingStyle)
          ? input.shootingStyle
          : 'single_take';
        const rawAnchorFile = String(input?.anchorImageFilename || '').trim();
        const anchorImageFilename = (rawAnchorFile && SAFE_OUTPUT_NAME_RE.test(rawAnchorFile)) ? rawAnchorFile : '';
        let anchorImagePrompt = '';
        let anchorImageDataUrl = '';
        if (anchorImageFilename) {
          for (let ji = jobs.length - 1; ji >= 0 && !anchorImagePrompt; ji -= 1) {
            const j = jobs[ji];
            if (!j || String(j.ownerId) !== String(ownerId) || !Array.isArray(j.outputs)) continue;
            const hit = j.outputs.find((o) => o && o.filename === anchorImageFilename && o.positive);
            if (hit) anchorImagePrompt = String(hit.positive || '').trim();
          }
          try {
            const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
            const ancPath = path.resolve(ownerOutDir, path.basename(anchorImageFilename));
            if (ancPath.toLowerCase().startsWith((path.resolve(ownerOutDir) + path.sep).toLowerCase())
              && fs.existsSync(ancPath) && fs.statSync(ancPath).isFile()) {
              const ancBuf = await fs.promises.readFile(ancPath);
              const ancMagic = detectMediaMagic(ancBuf);
              if (ancMagic && ancMagic.kind === 'image' && ancBuf.length <= 4.5 * 1024 * 1024) {
                anchorImageDataUrl = `data:${ancMagic.mime};base64,${ancBuf.toString('base64')}`;
              }
            }
          } catch {}
        }
        const dirRes = await promptPolisher.generateDirectorStoryboard({
          storyText,
          keyframeCount: Math.max(2, Math.min(12, Math.round(Number(input?.keyframeCount) || 6))),
          length: Math.max(9, Math.min(161, Math.round(Number(input?.length) || Number(vidWf?.params?.length) || 49))),
          mode: input?.mode === 'keyframes_only' ? 'keyframes_only' : 'full_auto',
          shootingStyle: requestedShootingStyle,
          anchorImageFilename,
          anchorImagePrompt,
          anchorImageDataUrl,
          imageWorkflow: imgWf,
          videoWorkflow: vidWf,
          loraContexts: loraCtx.activeLoras,
          history: Array.isArray(input?.history) ? input.history.slice(-4) : [],
          device: requestedDevice,
          llamaServerPath: env.llamaServerPath,
          modelPath: effectiveModelPath,
          ollamaUrl: typeof input?.ollamaUrl === 'string' ? input.ollamaUrl : config.polisherOllamaUrl,
          ollamaModel: typeof input?.ollamaModel === 'string' ? input.ollamaModel : config.polisherOllamaModel,
          autoCloseAfterPolish: input?.autoCloseAfterPolish !== false && config.polisherAutoClose !== false,
        });
        json(res, 200, {
          ok: true,
          summary: dirRes.summary,
          shootingStyle: dirRes.shootingStyle || requestedShootingStyle,
          outfitAnchor: dirRes.outfitAnchor || '',
          sceneAnchor: dirRes.sceneAnchor || '',
          directorLongVideo: {
            ...dirRes.directorLongVideo,
            shootingStyle: dirRes.shootingStyle || requestedShootingStyle,
            ...(imgWf ? { imageWorkflowId: imgWf.id } : {}),
            ...(vidWf ? { videoWorkflowId: vidWf.id } : {}),
          },
          modelUsed: dirRes.modelUsed,
          device: dirRes.device,
          elapsedMs: dirRes.elapsedMs,
          closedCleanly: Boolean(dirRes.closedCleanly),
          vramPolicy: dirRes.vramPolicy,
          matchedCharacters: (loraCtx.matchedCharacters || []).map((c) => c.aliases || c.name),
        });
        return true;
      }

      const pickFastLocalRepairModel = (polEnv) => {
        const models = Array.isArray(polEnv?.models) ? polEnv.models : [];
        if (!models.length) return polEnv?.defaultModelPath || '';
        const ranked = [...models].sort((a, b) => {
          const score = (m) => {
            const fn = String(m.filename || '').toLowerCase();
            const gb = (m.sizeBytes || 0) / (1024 ** 3);
            const unc = /uncensored|abliterated|heretic|dolphin/i.test(fn);
            if (unc && gb >= 1.0 && gb <= 4.5) return 0; // Best balance: fast 2B-4B uncensored (3-8s on CPU!)
            if (unc && gb <= 8.5) return 1;
            if (gb >= 0.4 && gb <= 3.5) return 2;
            if (unc) return 3;
            return 4;
          };
          const d = score(a) - score(b);
          if (d !== 0) return d;
          return (a.sizeBytes || 0) - (b.sizeBytes || 0);
        });
        return ranked[0]?.path || polEnv?.defaultModelPath || '';
      };

      if (route === '/api/collab/comfy/polisher/inpaint-plan' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'polisher', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const issueText = String(input?.issueText || '').trim();
        if (!issueText) {
          json(res, 400, { ok: false, error: '请先告诉 AI 圈选区域里哪里不对' });
          return true;
        }
        const ownerWfs = workflows.filter((w) => String(w.ownerId) === String(ownerId));
        const imgWf = (input?.workflowId ? findOwnerWorkflow(ownerId, input.workflowId) : null)
          || ownerWfs.find((w) => w.kind !== 'video')
          || null;
        const polEnv = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
        let effectiveModelPath = pickFastLocalRepairModel(polEnv);
        if (typeof input?.modelPath === 'string' && input.modelPath.trim()) {
          const chk = validatePolisherModelPath(input.modelPath);
          if (!chk.ok) { json(res, 400, { ok: false, error: chk.error }); return true; }
          effectiveModelPath = chk.value;
        }
        const requestedDevice = ['cpu', 'gpu', 'ollama'].includes(input?.device)
          ? input.device
          : (config.polisherDevice || 'cpu');
        const loraCtx = imgWf
          ? resolveWorkflowLoraContext({
              workflow: imgWf,
              dataDir,
              comfyDir: config.comfyDir,
              userPrompt: issueText,
              currentPositive: String(input?.positive || imgWf.params?.positive || ''),
            })
          : { activeLoras: [] };
        const plan = await promptPolisher.planInpaintRepair({
          issueText,
          basePositive: String(input?.positive || imgWf?.params?.positive || ''),
          baseNegative: String(input?.negative || imgWf?.params?.negative || ''),
          workflow: imgWf,
          loraContexts: loraCtx.activeLoras,
          fallbackDenoise: Number(input?.denoise) || 0.9,
          device: requestedDevice,
          llamaServerPath: polEnv.llamaServerPath,
          modelPath: effectiveModelPath,
          ollamaUrl: typeof input?.ollamaUrl === 'string' ? input.ollamaUrl : config.polisherOllamaUrl,
          ollamaModel: typeof input?.ollamaModel === 'string' ? input.ollamaModel : config.polisherOllamaModel,
          autoCloseAfterPolish: true,
        });
        json(res, 200, {
          ok: true,
          summary: plan.summary,
          regionPositive: plan.regionPositive,
          regionNegative: plan.regionNegative,
          suggestedDenoise: plan.suggestedDenoise,
          eraseOldStructure: plan.eraseOldStructure,
          modelUsed: plan.modelUsed,
          device: plan.device,
          elapsedMs: plan.elapsedMs,
          closedCleanly: Boolean(plan.closedCleanly),
        });
        return true;
      }

      if (route === '/api/collab/comfy/director/run' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 128 * 1024);
        const dirCfg = (input?.directorLongVideo && typeof input.directorLongVideo === 'object')
          ? input.directorLongVideo
          : input;
        const env = await inspectEnvironment({ refreshObjectInfo: false });
        if (!env.health?.online) {
          const canStart = processManager.canStartManaged();
          const wantAutoStart = input?.confirmStartComfy === true || config.autoStartComfy === true;
          if (wantAutoStart && canStart.ok) {
            const st = await processManager.ensureStarted();
            if (!st.ok) {
              json(res, 503, { ok: false, error: st.error || '自动启动 ComfyUI 失败' });
              return true;
            }
          } else {
            json(res, 409, {
              ok: false,
              needsStartConfirm: Boolean(canStart.ok),
              error: canStart.ok
                ? '本机 ComfyUI 当前离线，是否自动启动 ComfyUI 并立即开拍长视频？'
                : '请先启动本机 ComfyUI 再开拍长视频',
            });
            return true;
          }
        }
        const started = startDirectorLongVideoFromAction(ownerId, {
          room: null,
          directorLongVideo: dirCfg,
          isLocal: true,
          confirmStartComfy: input?.confirmStartComfy === true || config.autoStartComfy === true,
        });
        if (!started.ok) {
          json(res, started.status || 400, { ok: false, error: started.error || '启动导演长视频失败' });
          return true;
        }
        json(res, 202, {
          ok: true,
          directorStarted: true,
          directorRunId: started.directorRunId,
          mode: started.mode,
          keyframeCount: started.keyframeCount,
          imageWorkflowId: started.imageWorkflowId,
          videoWorkflowId: started.videoWorkflowId,
          directorRun: started.directorRun || null,
        });
        return true;
      }

      if (route === '/api/collab/comfy/director/reroll-shot' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const runId = String(input?.directorRunId || '').trim();
        const shotIdx = Math.round(Number(input?.shotIndex));
        const run = directorRuns.find((r) => r.id === runId && String(r.ownerId) === String(ownerId));
        if (!run) {
          json(res, 404, { ok: false, error: '找不到该分镜批次记录' });
          return true;
        }
        const shot = run.shots.find((s) => s.index === shotIdx);
        if (!shot) {
          json(res, 400, { ok: false, error: '无效的分镜编号' });
          return true;
        }
        const imgWf = (run.imageWorkflowId ? findOwnerWorkflow(ownerId, run.imageWorkflowId) : null)
          || workflows.find((w) => String(w.ownerId) === String(ownerId) && w.kind !== 'video');
        if (!imgWf) {
          json(res, 400, { ok: false, error: '未找到可用的生图工作流' });
          return true;
        }
        const nextPrompt = typeof input?.prompt === 'string' && input.prompt.trim()
          ? input.prompt.trim().slice(0, 3500)
          : shot.prompt;
        if (!nextPrompt) {
          json(res, 400, { ok: false, error: '该镜缺少提示词，无法重画' });
          return true;
        }
        shot.prompt = nextPrompt;
        shot.status = 'running';
        shot.error = '';
        const freshSeed = Math.floor(Math.random() * 2147483646) + 1;
        const baseNeg = shot.negative || imgWf.params?.negative || '';
        const effNeg = run.anatomyGuard !== false
          ? appendAnatomyGuardTags(baseNeg, { isVideo: false })
          : baseNeg;
        const job = await enqueueJob(ownerId, imgWf.id, {
          overrides: {
            positive: nextPrompt,
            ...(effNeg ? { negative: effNeg } : {}),
            ...(run.autoRefineKeyframes ? { hiresEnabled: true, hiresScale: 1.25, hiresSteps: 6, hiresDenoise: 0.36 } : {}),
            seed: freshSeed,
          },
          confirmStartComfy: input?.confirmStartComfy === true || config.autoStartComfy === true,
          allowAutoStart: true,
        });
        shot.jobId = job.id;
        void (async () => {
          try {
            const done = await waitForJob(ownerId, job.id, { timeoutMs: 1800000 });
            const firstOut = (done.outputs || []).find((o) => o && o.kind === 'image');
            if (done.status === 'completed' && firstOut?.filename) {
              shot.status = 'completed';
              shot.filename = firstOut.filename;
              shot.url = firstOut.url;
              shot.seed = firstOut.seed ?? freshSeed;
              shot.error = '';
            } else if (done.status === 'running' || done.status === 'queued') {
              shot.status = 'running';
              shot.error = '';
            } else {
              shot.status = 'failed';
              shot.error = done.error || done.status || '重画失败';
            }
            run.updatedAt = Date.now();
            saveDirectorRuns();
          } catch (err) {
            shot.status = 'failed';
            shot.error = err?.message || '重画异常';
            run.updatedAt = Date.now();
            saveDirectorRuns();
          }
        })();
        json(res, 202, {
          ok: true,
          directorRun: cloneDirectorRun(run),
          job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }),
        });
        return true;
      }

      // ── SMART-REFINE（2026-12-19）─────────────────────────────────────────────
      // 替换原来"只加步数"的精绘。流程：
      //   成品 → 本地 Gemma 看图找瑕疵（对照原提示词）→ 生成修正提示词
      //        → 图生图：在原图上按档位重绘（构图人物保留，只修问题、细化画风）
      // 档位 low/mid/high = 重绘幅度 0.22 / 0.36 / 0.52。
      if (route === '/api/collab/comfy/refine/review' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const refineOwnerDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
        const srcName = String(input?.filename || '').trim();
        if (!SAFE_OUTPUT_NAME_RE.test(srcName)) { json(res, 400, { ok: false, error: '成品文件名不合法' }); return true; }
        const srcPath = path.resolve(refineOwnerDir, srcName);
        if (!srcPath.toLowerCase().startsWith(path.resolve(refineOwnerDir).toLowerCase() + path.sep) || !fs.existsSync(srcPath)) {
          json(res, 404, { ok: false, error: '找不到这张成品' });
          return true;
        }
        const refineWfId = String(input?.workflowId || '').trim();
        const refineWf = refineWfId ? findOwnerWorkflow(ownerId, refineWfId) : null;
        // 原提示词：只用这张成品自己记录的（任务列表 或 图片旁的 .prompt.json）。
        // 绝不退回工作流的当前提示词 —— 那是"现在"的词，不是"这张图当时"的词，
        // 拿它对照会让 Gemma 把画对的地方全报成错（2026-12-19 实测踩坑）。
        const recorded = (jobs || []).flatMap((j) => (Array.isArray(j.outputs) ? j.outputs : [])).find((o) => o && o.filename === srcName);
        let sidecar = null;
        try { sidecar = JSON.parse(fs.readFileSync(`${srcPath}.prompt.json`, 'utf8')); } catch { sidecar = null; }
        const basePositive = String(recorded?.positive || sidecar?.positive || input?.positive || '').trim();
        const baseNegative = String(recorded?.negative || sidecar?.negative || input?.negative || '').trim();
        const hasReferencePrompt = basePositive.length > 0;
        try {
          // Gemma 空闲时会自动关闭：先确保它在跑（冷启动约 6~10 秒），再审图
          if (!(await isLocalModelUp())) {
            const woke = await wakeLocalModel({ timeoutMs: 150000 });
            if (!woke) throw new Error('本地看图模型启动失败（显存不足或启动脚本异常）');
          }
          const review = await reviewImage({
            imagePath: srcPath,
            positive: basePositive,
            negative: baseNegative,
            level: normalizeRefineLevel(input?.level),
            width: Number(input?.width) || Number(refineWf?.params?.width) || 1024,
            height: Number(input?.height) || Number(refineWf?.params?.height) || 1536,
            visionUrl: config.refineVisionUrl || DEFAULT_VISION_URL,
            visionModel: config.refineVisionModel || DEFAULT_VISION_MODEL,
          });
          // 审图结果落盘，精修启动时直接读取（两步分开：先给用户看问题，再决定要不要跑）
          const reviewDir = path.join(dataDir, 'comfy-studio', 'refine-reviews');
          fs.mkdirSync(reviewDir, { recursive: true });
          const reviewId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          fs.writeFileSync(path.join(reviewDir, `${reviewId}.json`), JSON.stringify({
            id: reviewId, filename: srcName, workflowId: refineWfId, level: normalizeRefineLevel(input?.level),
            positive: review.positive, negative: review.negative,
            issues: review.issues, issueTags: review.issueTags, styleOk: review.styleOk,
            basePositive, baseNegative, hasReferencePrompt, ok: review.ok, createdAt: Date.now(),
          }));
          json(res, 200, { ok: review.ok, reviewId, issues: review.issues, issueTags: review.issueTags, styleOk: review.styleOk, hasReferencePrompt, elapsedMs: review.elapsedMs, raw: review.ok ? undefined : review.raw });
        } catch (e) {
          json(res, 500, { ok: false, error: `看图审图失败：${String(e?.message || e)}` });
        }
        return true;
      }

      if (route === '/api/collab/comfy/refine/run' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const reviewId = String(input?.reviewId || '').trim();
        if (!/^[0-9]+_[0-9a-f]{6}$/.test(reviewId)) { json(res, 400, { ok: false, error: '审图记录不合法' }); return true; }
        const reviewPath = path.join(dataDir, 'comfy-studio', 'refine-reviews', `${reviewId}.json`);
        if (!fs.existsSync(reviewPath)) { json(res, 404, { ok: false, error: '审图记录已失效，请重新精修' }); return true; }
        const review = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
        const refineWf = findOwnerWorkflow(ownerId, String(review.workflowId || ''));
        if (!refineWf) { json(res, 404, { ok: false, error: '原工作流不存在了' }); return true; }
        const srcPath = path.join(path.join(outputsRoot, safeOwnerSlug(ownerId)), path.basename(String(review.filename || '')));
        if (!fs.existsSync(srcPath)) { json(res, 404, { ok: false, error: '找不到原成品' }); return true; }
        // ComfyUI 的 LoadImage 只认它自己的 input 目录 —— 复制一份进去
        const comfyInputDir = path.join(fs.realpathSync(config.comfyDir), 'input');
        fs.mkdirSync(comfyInputDir, { recursive: true });
        const stagedName = `agentchat_refine_${reviewId}.${(srcPath.split('.').pop() || 'png').toLowerCase()}`;
        fs.copyFileSync(srcPath, path.join(comfyInputDir, stagedName));
        const level = normalizeRefineLevel(review.level || input?.level);
        const lv = REFINE_LEVELS[level];
        // 允许用户在滑块上微调，但限制在档位附近，避免误操作把图画没
        const denoise = Number.isFinite(Number(input?.denoise))
          ? Math.max(0.08, Math.min(0.75, Number(input.denoise)))
          : lv.denoise;
        // 提示词策略：
        //  · 有参考提示词 + 审图成功 → 修正词放前面 + 原提示词（强调该强调的）
        //  · 有参考提示词 + 审图失败 → 只用原提示词
        //  · 没有参考提示词 → 不能编一份。只用负面排除词 + 极少量的质量词，
        //    让原图在低重绘幅度下自己说话（否则 Gemma 加的几个词会把画面带偏）。
        const lvlMeta = REFINE_LEVELS[level];
        let usePositive = '';
        let useNegative = '';
        if (review.hasReferencePrompt) {
          usePositive = review.ok ? String(review.positive || '') : String(review.basePositive || '');
          useNegative = review.ok ? String(review.negative || '') : String(review.baseNegative || '');
        } else {
          // 没有原提示词时只给"保持不变"的约束，不给任何内容词 ——
          // 实测给 "detailed / clean lineart" 之类质量词也会让模型自由发挥（在袜子上加图案）。
          usePositive = '';
          useNegative = String(review.ok ? (review.negative || '') : (review.baseNegative || ''));
        }
        try {
          const job = await enqueueJob(ownerId, refineWf.id, {
            overrides: {
              seed: -1,
              positive: usePositive,
              negative: useNegative,
              inputImage: stagedName,
              refineDenoise: denoise,
              hiresEnabled: false,
              width: Number(input?.width) || Number(refineWf.params?.width) || 1024,
              height: Number(input?.height) || Number(refineWf.params?.height) || 1536,
            },
            batchCount: 1,
            fastDraft: false,
            clientRequestId: `refine-${reviewId}`,
            confirmStartComfy: config.autoStartComfy === true,
          });
          json(res, 200, { ok: true, job, refine: { level, denoise, issues: review.issues || [], stagedName } });
        } catch (e) {
          json(res, 500, { ok: false, error: `精修启动失败：${String(e?.message || e)}` });
        }
        return true;
      }

      if (route === '/api/collab/comfy/polisher/download' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 32 * 1024);
        const presetId = String(input?.presetId || '').trim();
        if (!presetId.startsWith('polisher:')) {
          json(res, 400, { ok: false, error: '仅允许下载白名单中的轻量本地润色模型' });
          return true;
        }
        const createdTasks = modelDownloader.enqueueCatalogDownloads({
          presetId,
          tier: 'polisher',
          slots: ['polisher'],
          mirror: typeof input?.mirror === 'string' ? input.mirror : config.downloadMirror,
        });
        json(res, 202, { ok: true, tasks: createdTasks, ...await downloadState(isLocal, true) });
        return true;
      }

      if (route === '/api/collab/comfy/polisher/delete' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 32 * 1024).catch(() => ({}));
        const presetId = String(input?.presetId || '').trim();
        let targetFilename = String(input?.filename || '').trim();
        if (!targetFilename && presetId) {
          targetFilename = LOCAL_POLISHER_PRESETS.find((p) => p.id === presetId)?.filename || '';
        }
        const dlTasks = modelDownloader.listState({ isLocal: true, partCaches: [] })?.tasks || [];
        const isDownloading = dlTasks.some((t) => (
          ['queued', 'downloading', 'verifying'].includes(t.status)
          && (
            (presetId && t.presetId === presetId)
            || (targetFilename && String(t.filename || '').toLowerCase() === targetFilename.toLowerCase())
          )
        ));
        if (isDownloading) {
          json(res, 409, { ok: false, error: '该模型正在下载或校验中，请先取消下载后再删除' });
          return true;
        }
        const delRes = deleteManagedPolisherModel({ comfyDir: config.comfyDir, comfyModelsDir: config.comfyModelsDir, filename: targetFilename });
        if (!delRes.ok) {
          json(res, delRes.status || 400, { ok: false, error: delRes.error });
          return true;
        }
        if (config.polisherModelPath && canonicalPathForCompare(config.polisherModelPath) === canonicalPathForCompare(delRes.deletedPath)) {
          config.polisherModelPath = '';
          saveConfig();
        }
        const status = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
        json(res, 200, {
          ok: true,
          filename: delRes.filename,
          freedBytes: delRes.freedBytes,
          status,
          config: sanitizeConfigForViewer(config, isLocal),
        });
        return true;
      }

      if (route === '/api/collab/comfy/downloads/cleanup' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const resClean = modelDownloader.cleanupPartFiles();
        json(res, 200, { ok: true, ...resClean, ...await downloadState(isLocal, true) });
        return true;
      }

      if (route === '/api/collab/comfy/downloads/clear-inactive' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const clrRes = modelDownloader.clearInactiveDownloads({ cleanupPart: true });
        json(res, 200, { ok: true, ...clrRes, ...await downloadState(isLocal, true) });
        return true;
      }

      const dlCancelMatch = route.match(/^\/api\/collab\/comfy\/downloads\/([^/]+)\/cancel$/);
      if (dlCancelMatch && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const dlId = decodeURIComponent(dlCancelMatch[1]);
        const input = await body(req, 4096).catch(() => ({}));
        const task = modelDownloader.cancelDownload(dlId, { cleanupPart: input?.cleanupPart === true });
        json(res, 200, { ok: true, task, ...await downloadState(isLocal, true) });
        return true;
      }

      const dlDeleteMatch = route.match(/^\/api\/collab\/comfy\/downloads\/([^/]+)$/);
      if (dlDeleteMatch && req.method === 'DELETE') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'download', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const dlId = decodeURIComponent(dlDeleteMatch[1]);
        const delRes = modelDownloader.deleteDownload(dlId, { cleanupPart: true });
        json(res, 200, { ok: true, ...delRes, ...await downloadState(isLocal, true) });
        return true;
      }

      if (route === '/api/collab/comfy/drives' && req.method === 'GET') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'config', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        json(res, 200, { ok: true, drives: await listLocalDrives(), defaultFolderName: 'AgentChat-ComfyWorkspace' });
        return true;
      }

      if (route === '/api/collab/comfy/workspace/init' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'config', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const mode = String(input?.mode || 'existing').trim();
        let resolvedWorkspace = '';
        let createdSubdirs = [];

        if (mode === 'create_on_drive') {
          const folderCheck = sanitizeWorkspaceFolderName(input?.folderName);
          if (!folderCheck.ok) {
            json(res, 400, { ok: false, error: folderCheck.error });
            return true;
          }
          let parentResolved = '';
          const parentRaw = typeof input?.parentDir === 'string' ? input.parentDir.trim() : '';
          if (parentRaw) {
            if (!path.isAbsolute(parentRaw) || parentRaw.includes('\0')) {
              json(res, 400, { ok: false, error: '请提供有效的父目录绝对路径' });
              return true;
            }
            parentResolved = path.resolve(parentRaw);
          } else {
            const driveRaw = String(input?.drive || '').trim();
            if (process.platform === 'win32') {
              const m = driveRaw.match(/^([a-zA-Z])(?::[\\/]?)?$/);
              if (!m) {
                json(res, 400, { ok: false, error: `无效的磁盘盘符：${driveRaw}` });
                return true;
              }
              parentResolved = `${m[1].toUpperCase()}:\\`;
            } else {
              parentResolved = (!driveRaw || driveRaw === 'HOME') ? os.homedir() : path.resolve(driveRaw);
            }
          }
          if (!fs.existsSync(parentResolved) || !fs.statSync(parentResolved).isDirectory()) {
            json(res, 400, { ok: false, error: `目标磁盘或父目录不存在：${parentResolved}` });
            return true;
          }
          const targetDir = path.join(parentResolved, folderCheck.value);
          const v = validateCreativeWorkspacePath(targetDir);
          if (!v.ok) {
            json(res, 400, { ok: false, error: v.error });
            return true;
          }
          fs.mkdirSync(v.value, { recursive: true });
          const starter = ['workflows', 'outputs', 'assets'];
          for (const sub of starter) {
            fs.mkdirSync(path.join(v.value, sub), { recursive: true });
          }
          resolvedWorkspace = v.value;
          createdSubdirs = starter;
        } else if (mode === 'existing') {
          const v = validateCreativeWorkspacePath(input?.workspaceDir);
          if (!v.ok) {
            json(res, 400, { ok: false, error: v.error });
            return true;
          }
          if (!fs.existsSync(v.value) || !fs.statSync(v.value).isDirectory()) {
            json(res, 400, { ok: false, error: '选择的文件夹不存在，请重新选择或使用“在磁盘新建”' });
            return true;
          }
          resolvedWorkspace = v.value;
        } else {
          json(res, 400, { ok: false, error: `无效的工作区初始化模式：${mode}` });
          return true;
        }

        if (typeof input?.comfyDir === 'string') {
          const dir = input.comfyDir.trim();
          if (dir && (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())) {
            json(res, 400, { ok: false, error: `指定的 ComfyUI 目录不存在：${dir}` });
            return true;
          }
          config.comfyDir = dir;
        }

        config.workspaceDir = resolvedWorkspace;
        config.workspaceConfirmed = true;
        saveConfig();
        const ownerWfs = workflows.filter((w) => w && String(w.ownerId) === String(ownerId));
        for (const w of ownerWfs.slice(0, 12)) {
          const bound = typeof resolveWorkflowRoom === 'function' ? resolveWorkflowRoom(w.id) : null;
          if (!bound) continue;
          await syncWorkspaceMirror(ownerId, {
            workflowId: w.id,
            roomId: bound.id,
            workspaceDir: bound.workspaceDir || resolvedWorkspace,
          }).catch(() => {});
        }
        json(res, 200, {
          ok: true,
          workspaceDir: resolvedWorkspace,
          createdSubdirs,
          config: sanitizeConfigForViewer(config, isLocal),
        });
        return true;
      }

      if (route === '/api/collab/comfy/catalog' && req.method === 'GET') {
        const env = await inspectEnvironment();
        const tier = String(url.searchParams.get('tier') || '').trim();
        const style = String(url.searchParams.get('style') || 'all').trim();
        const query = String(url.searchParams.get('q') || '').trim();
        json(res, 200, { ok: true, hardware: env.hardware, catalog: inspectImageCatalog(env, { tier, style, query }) });
        return true;
      }

      if (route === '/api/collab/comfy/loras' && req.method === 'GET') {
        const env = await inspectEnvironment();
        const query = String(url.searchParams.get('q') || '').trim();
        const family = String(url.searchParams.get('family') || 'all').trim();
        const category = String(url.searchParams.get('category') || '').trim();
        const limit = Number(url.searchParams.get('limit')) || 200;
        json(res, 200, { ok: true, ...listLoras({ inventory: env.inventory, dataDir, comfyDir: config.comfyDir, extraModelsDir: config.comfyModelsDir, query, family, category, limit }) });
        return true;
      }

      if (route === '/api/collab/comfy/loras/meta' && req.method === 'PATCH') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'manage_lora_meta', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 32 * 1024);
        const entry = updateLoraMeta({
          dataDir,
          loraName: input?.loraName,
          triggerWords: input?.triggerWords,
          aliases: input?.aliases,
          category: input?.category,
          recommendedStrength: input?.recommendedStrength,
          family: input?.family,
          notes: input?.notes,
          fixedPrompt: input?.fixedPrompt,
          fixedNegative: input?.fixedNegative,
          appearance: input?.appearance,
          suppressAliases: input?.suppressAliases,
        });
        json(res, 200, { ok: true, meta: entry });
        return true;
      }

      // DELETE-LORA（2026-12-19）：从 LoRA 库删除一个创作台导入/训练出来的 LoRA。
      // 前端已经做了一次确认弹窗；这里再要求请求体带 `confirm: "删除"`，防止误触接口。
      // 文件挪进 loras/_trash/ 而不是直接销毁；挂在任一已保存工作流上的 LoRA 拒绝删除。
      if (route === '/api/collab/comfy/loras/delete' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'manage_lora_meta', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 32 * 1024).catch(() => ({}));
        if (input?.confirm !== '删除') { json(res, 400, { ok: false, error: '需要确认删除' }); return true; }
        const loraName = String(input?.loraName || '').trim();
        if (!loraName) { json(res, 400, { ok: false, error: '缺少 LoRA 名称' }); return true; }
        // 任何工作流还挂着它就不让删
        const mountedNames = [];
        for (const wf of Array.isArray(workflows) ? workflows : []) {
          for (const l of Array.isArray(wf?.loras) ? wf.loras : []) if (l?.name) mountedNames.push(l.name);
        }
        try {
          const result = deleteLora({ dataDir, comfyDir: config.comfyDir, extraModelsDir: config.comfyModelsDir, loraName, mountedNames });
          invalidateInventoryCaches();
          json(res, 200, { ok: true, ...result });
        } catch (e) {
          json(res, 400, { ok: false, error: String(e?.message || e) });
        }
        return true;
      }

      if (route === '/api/collab/comfy/loras/import' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'import_lora', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        // Allow up to 64MB base64 JSON upload or lightweight local disk path import
        const input = await body(req, 90 * 1024 * 1024);
        let uploadBuffer = null;
        if (typeof input?.dataBase64 === 'string' && input.dataBase64.trim()) {
          uploadBuffer = Buffer.from(input.dataBase64.trim(), 'base64');
        }
        const imported = importExternalLora({
          comfyDir: config.comfyDir,
          extraModelsDir: config.comfyModelsDir,
          sourcePath: input?.sourcePath || '',
          uploadBuffer,
          filename: input?.filename || '',
          subdir: input?.subdir || 'agentchat-external',
          overwrite: input?.overwrite === true,
          meta: {
            triggerWords: input?.triggerWords || '',
            aliases: input?.aliases || '',
            category: input?.category || '',
            recommendedStrength: input?.recommendedStrength ?? 0.75,
            family: input?.family || '',
            notes: input?.notes || '',
          },
          dataDir,
        });
        invalidateInventoryCaches();
        json(res, 201, { ok: true, imported });
        return true;
      }

      if (route.startsWith('/api/collab/comfy/train/')) {
        const auth=authorizeComfyAccess({isLocal,actionType:'import_lora',source:'http'});
        if(!auth.ok){json(res,auth.status,{ok:false,error:auth.error});return true}
        const m=route.match(/^\/api\/collab\/comfy\/train\/jobs(?:\/(t_\d{13}_[a-f0-9]{12})(?:\/(images|caption|train|cancel|preview|install)(?:\/([0-9]+(?:\.png)?))?)?)?$/);
        if(!m)throw Error('无效训练路径');
        const [,id,op,file]=m,method=req.method;
        let input={};
        if(method==='POST'&&op==='images'&&/^multipart\/form-data;/i.test(req.headers['content-type']||'')){
          const chunks=[];let size=0;
          for await(const chunk of req){size+=chunk.length;if(size>34*1024*1024)throw Error('单次上传不能超过 34 MB');chunks.push(chunk)}
          const form=await new Response(Buffer.concat(chunks),{headers:{'content-type':req.headers['content-type']}}).formData();
          input.files=[];
          for(const f of form.values())if(typeof f!=='string')input.files.push({dataBase64:Buffer.from(await f.arrayBuffer()).toString('base64')});
        }else if(['POST','PATCH'].includes(method))input=await body(req,op==='images'?34*1024*1024:32768);
        let result;
        if(!id&&method==='GET') result={jobs:trainer.listJobs(),environment:trainer.environment()};
        else if(!id&&method==='POST')result={job:trainer.createJob(input)};
        else if(!op&&method==='GET')result={job:trainer.getJob(id)};
        else if(op==='images'&&file&&method==='GET')result=trainer.image(id,file,'read');
        else if(op==='images'&&file&&method==='DELETE')result={job:trainer.image(id,file,'delete')};
        else if(op==='images'&&file&&method==='PATCH')result={job:trainer.image(id,file,'save',input.text)};
        else if(op==='preview'&&file&&method==='GET'){
          const c=trainer.getJob(id).train.checkpoints.find(c=>c.epoch===Number(file));
          if(!c?.preview)throw Error('尚无预览');
          result={data:await fs.promises.readFile(trainer.dir(id,'preview',c.preview),'base64')};
        }else if(method==='POST'&&!file){
          if(op==='images')result={job:await trainer.addImages(id,input.files)};
          if(op==='caption')result={job:trainer.startCaption(id,input)};
          if(op==='train')result={job:trainer.startTrain(id)};
          if(op==='cancel')result={job:await trainer.cancel(id)};
          if(op==='preview')result={job:await trainer.preview(id,input,ownerId)};
          if(op==='install')result={imported:trainer.install(id,input.epoch,input)};
        }
        if(!result)throw Error('不支持此训练操作');
        json(res,200,{ok:true,...result});return true;
      }

      if (route === '/api/collab/comfy/loras/upload' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'import_lora', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const rawFilename = String(url.searchParams.get('filename') || req.headers['x-filename'] || '').trim();
        if (!rawFilename || !/\.safetensors$/i.test(rawFilename)) {
          json(res, 400, { ok: false, error: '仅支持拖入 .safetensors 格式的 LoRA 文件' });
          return true;
        }
        const overwrite = url.searchParams.get('overwrite') === '1' || url.searchParams.get('overwrite') === 'true';
        const subdir = String(url.searchParams.get('subdir') || 'agentchat-external').trim();
        const MAX_STREAM_LORA_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
        const tmpUploadPath = path.join(os.tmpdir(), `agentchat-lora-drop-${crypto.randomBytes(6).toString('hex')}.safetensors`);
        let ws = null;
        try {
          await new Promise((resolve, reject) => {
            ws = fs.createWriteStream(tmpUploadPath, { mode: 0o600 });
            let received = 0;
            let settled = false;
            let reqEnded = false;
            const fail = (err) => {
              if (settled) return;
              settled = true;
              try { ws.destroy(); } catch {}
              reject(err);
            };
            req.once('end', () => { reqEnded = true; });
            req.once('aborted', () => fail(new Error('上传连接已中断')));
            req.once('close', () => {
              if (!settled && !reqEnded && req.complete !== true) fail(new Error('上传连接提前关闭'));
            });
            req.on('data', (chunk) => {
              received += chunk.length;
              if (received > MAX_STREAM_LORA_BYTES) {
                fail(Object.assign(new Error('LoRA 文件超过 2GB 上限'), { status: 413 }));
                try { req.destroy(); } catch {}
              }
            });
            req.on('error', fail);
            ws.on('error', fail);
            ws.on('finish', () => {
              if (!settled) { settled = true; resolve(); }
            });
            req.pipe(ws);
          });
          const imported = importExternalLora({
            comfyDir: config.comfyDir,
            extraModelsDir: config.comfyModelsDir,
            sourcePath: tmpUploadPath,
            filename: rawFilename,
            subdir,
            overwrite,
            meta: {
              recommendedStrength: 0.75,
            },
            dataDir,
          });
          invalidateInventoryCaches();
          json(res, 201, { ok: true, imported });
        } catch (err) {
          json(res, err?.status || 400, { ok: false, error: err?.message || '拖入安装 LoRA 失败' });
        } finally {
          if (ws && !ws.closed) {
            await new Promise((r) => {
              const t = setTimeout(r, 1500);
              t.unref?.();
              ws.once('close', () => { clearTimeout(t); r(); });
            });
          }
          await fs.promises.unlink(tmpUploadPath).catch(() => {});
        }
        return true;
      }

      if (route === '/api/collab/comfy/upload-image' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 28 * 1024 * 1024);
        let imgBuffer = null;

        if (typeof input?.sourceOutputFilename === 'string' && input.sourceOutputFilename.trim()) {
          const cleanName = path.basename(input.sourceOutputFilename.trim());
          if (!cleanName || cleanName !== input.sourceOutputFilename.trim() || cleanName.includes('..') || cleanName.includes('\0')) {
            json(res, 400, { ok: false, error: '非法成品文件名' });
            return true;
          }
          const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
          const candidatePath = path.join(ownerOutDir, cleanName);
          if (!fs.existsSync(ownerOutDir) || !fs.existsSync(candidatePath)) {
            json(res, 404, { ok: false, error: '找不到指定的本机成品图片' });
            return true;
          }
          const outReal = fs.realpathSync(ownerOutDir);
          const fileReal = fs.realpathSync(candidatePath);
          const relOut = path.relative(outReal, fileReal);
          if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
            json(res, 403, { ok: false, error: '安全限制：成品路径越界' });
            return true;
          }
          imgBuffer = await fs.promises.readFile(fileReal);
        } else if (typeof input?.dataBase64 === 'string' && input.dataBase64.trim()) {
          const rawB64 = input.dataBase64.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
          imgBuffer = Buffer.from(rawB64, 'base64');
        } else {
          json(res, 400, { ok: false, error: '请提供要上传的首帧图片或选择已生成成品' });
          return true;
        }

        if (!Buffer.isBuffer(imgBuffer) || imgBuffer.length < 12 || imgBuffer.length > 20 * 1024 * 1024) {
          json(res, 400, { ok: false, error: '图片体积无效或超过 20MB 限制' });
          return true;
        }
        const magic = detectMediaMagic(imgBuffer);
        if (!magic || magic.kind !== 'image') {
          json(res, 400, { ok: false, error: '安全拦截：仅允许上传 PNG/JPEG/WEBP/GIF 图片作为首帧' });
          return true;
        }

        const safeName = `agentchat_i2v_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}.${magic.ext}`;
        let uploadedName = safeName;
        let usedSource = 'comfy_input_dir';

        const client = comfyClientFactory(config.comfyUrl);
        const health = await client.health().catch(() => ({ online: false }));
        if (health?.online && typeof client.uploadImage === 'function') {
          const up = await client.uploadImage(imgBuffer, safeName, { overwrite: true });
          uploadedName = String(up?.name || safeName);
          usedSource = 'comfy_api';
        } else {
          const comfyRoot = String(config.comfyDir || '').trim();
          if (!comfyRoot || !fs.existsSync(comfyRoot) || !fs.statSync(comfyRoot).isDirectory()) {
            json(res, 400, { ok: false, error: '请先启动 ComfyUI 或在设置中配置有效的本机 ComfyUI 目录' });
            return true;
          }
          const comfyReal = fs.realpathSync(comfyRoot);
          const inputDir = path.join(comfyReal, 'input');
          fs.mkdirSync(inputDir, { recursive: true });
          const inputReal = fs.realpathSync(inputDir);
          const relIn = path.relative(comfyReal, inputReal);
          if (relIn === '..' || relIn.startsWith(`..${path.sep}`) || path.isAbsolute(relIn)) {
            json(res, 403, { ok: false, error: '安全限制：ComfyUI input 目录存在符号链接越界' });
            return true;
          }
          const destPath = path.join(inputReal, safeName);
          fs.writeFileSync(destPath, imgBuffer, { mode: 0o644 });
        }

        const imgDims = probeImageDimensions(imgBuffer);
        json(res, 201, {
          ok: true,
          filename: uploadedName,
          source: usedSource,
          width: imgDims?.width || 0,
          height: imgDims?.height || 0,
        });
        return true;
      }

      if (route === '/api/collab/comfy/videos/enhance' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 32 * 1024).catch(() => ({}));
        const rawFilename = String(input?.filename || '').trim();
        const cleanName = path.basename(rawFilename);
        if (!cleanName || cleanName !== rawFilename || !SAFE_OUTPUT_NAME_RE.test(cleanName) || !/\.(mp4|webm)$/i.test(cleanName)) {
          json(res, 400, { ok: false, error: '无效的视频成品文件名' });
          return true;
        }
        const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
        const srcPath = path.join(ownerOutDir, cleanName);
        if (!fs.existsSync(ownerOutDir) || !fs.existsSync(srcPath)) {
          json(res, 404, { ok: false, error: '找不到要高清精绘的视频成品' });
          return true;
        }
        const outReal = fs.realpathSync(ownerOutDir);
        const srcReal = fs.realpathSync(srcPath);
        const relOut = path.relative(outReal, srcReal);
        if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
          json(res, 403, { ok: false, error: '安全限制：视频路径越界' });
          return true;
        }

        const env = await inspectEnvironment({ refreshObjectInfo: true });
        if (!env.health?.online) {
          const canStart = processManager.canStartManaged();
          const wantAutoStart = input?.confirmStartComfy === true || config.autoStartComfy === true;
          if (wantAutoStart && canStart.ok) {
            const st = await processManager.ensureStarted();
            if (!st.ok) {
              json(res, 503, { ok: false, error: st.error || '自动启动 ComfyUI 失败' });
              return true;
            }
          } else {
            json(res, 409, {
              ok: false,
              needsStartConfirm: Boolean(canStart.ok),
              error: canStart.ok
                ? '本机 ComfyUI 当前离线，是否自动启动 ComfyUI 并立即执行视频高清精绘？'
                : '请先启动本机 ComfyUI 再执行视频高清精绘',
            });
            return true;
          }
        }
        const availUpscalers = Array.isArray(env.inventory?.upscalers) ? env.inventory.upscalers : [];
        const requestedUpscaler = String(input?.upscalerName || '').trim();
        if (requestedUpscaler && !availUpscalers.includes(requestedUpscaler)) {
          json(res, 400, { ok: false, error: '所选超分模型已不可用，请在参数中重选或重新下载。' });
          return;
        }
        let chosenUpscaler = requestedUpscaler && availUpscalers.includes(requestedUpscaler) ? requestedUpscaler : '';
        if (!chosenUpscaler) {
          chosenUpscaler = availUpscalers.find((u) => /4x[-_]?animesharp/i.test(u))
            || availUpscalers.find((u) => /4x[-_]?ultrasharp/i.test(u))
            || availUpscalers.find((u) => /\.(safetensors|pth)$/i.test(u))
            || '';
        }
        if (!chosenUpscaler) {
          json(res, 400, {
            ok: false,
            code: 'MISSING_UPSCALER',
            downloadPresetId: 'enhancer:upscale-animesharp-4x',
            error: '本机尚未安装超分模型，请先一键下载 4x-AnimeSharp（仅 32MB）',
          });
          return true;
        }

        const comfyRoot = String(config.comfyDir || '').trim();
        if (!comfyRoot || !fs.existsSync(comfyRoot)) {
          json(res, 400, { ok: false, error: '请先在设置中配置有效的本机 ComfyUI 目录' });
          return true;
        }
        const comfyInputDir = path.join(fs.realpathSync(comfyRoot), 'input');
        fs.mkdirSync(comfyInputDir, { recursive: true });

        // Deduplicate: if an active enhance job for the exact same video is already running, reuse it instead of double-queuing
        const existingEnhance = jobs.find((j) => (
          j && String(j.ownerId) === String(ownerId)
          && (j.status === 'running' || j.status === 'queued')
          && j._enhanceSourceFilename === cleanName
        ));
        if (existingEnhance) {
          json(res, 200, {
            ok: true,
            alreadyRunning: true,
            job: sanitizeJobForViewer(existingEnhance, { isLocal: true, comfyDir: config.comfyDir }),
            upscaler: chosenUpscaler,
          });
          return true;
        }

        const doInterpolate = input?.interpolate2x !== false;
        const targetFps = Math.max(24, Math.min(60, Math.round(Number(input?.targetFps) || 32)));
        const wfId = String(input?.workflowId || '').trim();
        const boundWf = wfId ? findOwnerWorkflow(ownerId, wfId) : null;
        const job = {
          id: uid('cjob'),
          ownerId: String(ownerId),
          workflowId: boundWf?.id || wfId || '',
          workflowName: boundWf ? `${boundWf.name} · 2×高清精绘` : '视频 2× 超分精绘',
          kind: 'video',
          status: 'running',
          _enhanceSourceFilename: cleanName,
          comfyPromptId: '',
          progress: { value: 1, max: 4, percent: 12, node: '1', nodeTitle: `载入视频并启动 ${chosenUpscaler} 2× 超分…` },
          previewDataUrl: '',
          attempt: 1,
          maxAttempts: 1,
          batchTotal: 1,
          batchCompleted: 0,
          batchCurrent: 1,
          videoSegmentTotal: 1,
          videoSegmentCurrent: 1,
          fastDraft: false,
          completedNodes: [],
          currentSeed: null,
          degradationHistory: [],
          outputs: [],
          error: '',
          createdAt: Date.now(),
          startedAt: Date.now(),
          finishedAt: 0,
        };
        jobs.push(job);
        saveJobs();

        const stagedName = `agentchat_up_${job.id}_${crypto.randomBytes(2).toString('hex')}${path.extname(cleanName) || '.mp4'}`;
        const stagedPath = path.join(comfyInputDir, stagedName);
        const tempChunkFiles = [];

        void (async () => {
          const startedAt = Date.now();
          try {
            const searchOutputs = (bucket) => {
              for (const nodeOut of Object.values(bucket || {})) {
                for (const list of [nodeOut?.videos, nodeOut?.gifs, nodeOut?.images]) {
                  if (!Array.isArray(list)) continue;
                  const hit = list.find((r) => r && r.filename && /\.(mp4|webm)$/i.test(r.filename));
                  if (hit) return hit;
                }
              }
              return null;
            };

            // For longer videos (> ~5s / > 1.2MB), split into ~4s chunks via ffmpeg before 4x-AnimeSharp
            // so peak CPU RAM stays < 4 GB instead of 19+ GB OOM on 15s+ clips!
            let inputChunks = [];
            const ffmpegBin = await findFfmpegBinary(config.comfyDir).catch(() => '');
            if (ffmpegBin && fs.statSync(srcReal).size > 900 * 1024) {
              const splitDir = path.join(ownerOutDir, `${job.id}_chunks`);
              fs.mkdirSync(splitDir, { recursive: true });
              tempChunkFiles.push(splitDir);
              try {
                await execFileAsync(ffmpegBin, [
                  '-i', srcReal,
                  '-c:v', 'libx264',
                  '-preset', 'veryfast',
                  '-crf', '14',
                  '-pix_fmt', 'yuv420p',
                  '-g', '16',
                  '-force_key_frames', 'expr:gte(t,n_forced*4)',
                  '-f', 'segment',
                  '-segment_time', '4',
                  '-reset_timestamps', '1',
                  '-y',
                  path.join(splitDir, 'chunk_%03d.mp4'),
                ], { timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
                const parts = (await fs.promises.readdir(splitDir))
                  .filter((f) => /^chunk_\d+\.mp4$/i.test(f))
                  .sort()
                  .map((f) => path.join(splitDir, f))
                  .filter((p) => fs.statSync(p).size > 64);
                if (parts.length >= 2) {
                  inputChunks = parts;
                }
              } catch {}
            }

            const runUpscalePass = async (chunkSrcPath, chunkIdx, chunkTotal) => {
              const passStagedName = chunkTotal > 1
                ? `agentchat_up_${job.id}_c${chunkIdx + 1}_${crypto.randomBytes(2).toString('hex')}.mp4`
                : stagedName;
              const passStagedPath = path.join(comfyInputDir, passStagedName);
              tempChunkFiles.push(passStagedPath);
              fs.copyFileSync(chunkSrcPath, passStagedPath);
              const upGraph = buildVideoUpscaleGraph({
                videoFile: passStagedName,
                upscalerName: liveModelName(env.objectInfo, 'UpscaleModelLoader', 'model_name', chosenUpscaler),
                scaleBy: 0.5,
                prefix: `agentchat_hd_${job.id}${chunkTotal > 1 ? `_c${chunkIdx + 1}` : ''}`,
              });
              const cid = `ac_up_${crypto.randomBytes(4).toString('hex')}`;
              const execRes = await env.client.executePromptWithWatch(upGraph, cid, {
                onQueued: (pid) => {
                  job.comfyPromptId = String(pid || '');
                },
                onNode: (nodeId) => {
                  const title = upGraph[nodeId]?._meta?.title || nodeId;
                  const basePct = Math.round(15 + (chunkIdx / chunkTotal) * 65);
                  job.progress = {
                    value: chunkIdx + 1,
                    max: chunkTotal,
                    percent: Math.min(78, basePct + 8),
                    node: String(nodeId),
                    nodeTitle: chunkTotal > 1 ? `[分段 ${chunkIdx + 1}/${chunkTotal}] ${title}` : title,
                  };
                  emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
                },
                onProgress: ({ value, max }) => {
                  const segFrac = max > 0 ? (value / max) : 0.5;
                  const overallFrac = (chunkIdx + segFrac) / chunkTotal;
                  const pct = Math.min(78, 18 + Math.round(overallFrac * 60));
                  job.progress = {
                    value,
                    max,
                    percent: pct,
                    node: '4',
                    nodeTitle: chunkTotal > 1
                      ? `AI 分段 2× 超分去糊 [第 ${chunkIdx + 1}/${chunkTotal} 段 · ${value}/${max}]`
                      : `AI 逐帧 2× 超分去糊 (${value}/${max})`,
                  };
                  emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
                },
              });
              let outRef = searchOutputs(execRes?.executedOutputs);
              if (!outRef && execRes?.promptId && typeof env.client.getHistory === 'function') {
                const hist = await env.client.getHistory(execRes.promptId).catch(() => ({}));
                outRef = searchOutputs(hist?.[execRes.promptId]?.outputs);
              }
              if (!outRef) throw new Error('超分完成但未从 ComfyUI 返回高清视频文件');
              return env.client.fetchOutput({
                filename: outRef.filename,
                subfolder: outRef.subfolder || '',
                type: outRef.type || 'output',
              });
            };

            let upBuf;
            if (inputChunks.length >= 2) {
              const upscaledPaths = [];
              for (let ci = 0; ci < inputChunks.length; ci += 1) {
                if (job.status === 'cancelled' || disposed) throw new Error('任务已被用户取消');
                const cBuf = await runUpscalePass(inputChunks[ci], ci, inputChunks.length);
                const cOutPath = path.join(ownerOutDir, `${job.id}-hd-chunk-${ci + 1}.mp4`);
                fs.writeFileSync(cOutPath, cBuf, { mode: 0o600 });
                tempChunkFiles.push(cOutPath);
                upscaledPaths.push(cOutPath);
              }
              const mergedPath = path.join(ownerOutDir, `${job.id}-hd-merged.mp4`);
              tempChunkFiles.push(mergedPath);
              job.progress = { value: 3, max: 4, percent: 80, node: 'ffmpeg', nodeTitle: `正在无损合并 ${upscaledPaths.length} 段高清超分视频…` };
              emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              await stitchVideoSegments(upscaledPaths, mergedPath, { fps: 16, dropOverlapFrame: false, comfyDir: config.comfyDir });
              upBuf = await fs.promises.readFile(mergedPath);
            } else {
              upBuf = await runUpscalePass(srcReal, 0, 1);
            }

            const magic = detectMediaMagic(upBuf);
            if (!magic || magic.kind !== 'video') throw new Error('超分返回文件不是合法视频');

            const finalName = `${job.id}-hd-1.${magic.ext}`;
            const finalPath = path.join(ownerOutDir, finalName);
            let finalBuf = upBuf;
            let interpolated = false;
            let finalFps = 16;

            if (doInterpolate) {
              const rawTmp = path.join(ownerOutDir, `${job.id}-hd-raw.${magic.ext}`);
              fs.writeFileSync(rawTmp, upBuf, { mode: 0o600 });
              job.progress = { value: 3, max: 4, percent: 86, node: 'ffmpeg', nodeTitle: `正在执行 ${targetFps}fps 丝滑补帧去撕裂…` };
              emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              try {
                await interpolateVideoFps2x(rawTmp, finalPath, { targetFps, comfyDir: config.comfyDir });
                finalBuf = await fs.promises.readFile(finalPath);
                interpolated = true;
                finalFps = targetFps;
              } catch {
                fs.writeFileSync(finalPath, upBuf, { mode: 0o600 });
                finalBuf = upBuf;
              } finally {
                try { fs.unlinkSync(rawTmp); } catch {}
              }
            } else {
              fs.writeFileSync(finalPath, upBuf, { mode: 0o600 });
            }

            job.outputs = [{
              filename: finalName,
              kind: 'video',
              mime: magic.mime,
              sizeBytes: finalBuf.length,
              sha256: crypto.createHash('sha256').update(finalBuf).digest('hex'),
              enhanced: true,
              upscaleModel: chosenUpscaler,
              interpolated,
              fps: finalFps,
              sourceFilename: cleanName,
              elapsedMs: Date.now() - startedAt,
              url: `/api/collab/comfy/outputs/${encodeURIComponent(finalName)}`,
            }];
            job.status = 'completed';
            job.batchCompleted = 1;
            job.progress = { value: 4, max: 4, percent: 100, node: '', nodeTitle: interpolated ? `2× 超分 + ${finalFps}fps 补帧完成` : '2× 超分高清精绘完成' };
            job.finishedAt = Date.now();
            saveJobs();
            emitJobSse(job.id, 'job-done', { status: 'completed', job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } catch (err) {
            if (job.status !== 'cancelled') {
              job.status = 'failed';
              job.error = String(err?.message || '视频高清精绘失败');
              job.finishedAt = Date.now();
              saveJobs();
              emitJobSse(job.id, 'job-done', { status: 'failed', error: job.error, job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
            }
          } finally {
            try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
            for (const tf of tempChunkFiles) {
              try {
                if (fs.existsSync(tf)) fs.rmSync(tf, { recursive: true, force: true });
              } catch {}
            }
          }
        })();

        json(res, 202, { ok: true, upscaler: chosenUpscaler, job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) });
        return true;
      }

      if (route === '/api/collab/comfy/images/upscale' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 2 * 1024 * 1024).catch(() => ({}));
        const rawFilename = String(input?.filename || '').trim();
        const cleanName = path.basename(rawFilename);
        if (!cleanName || cleanName !== rawFilename || !SAFE_OUTPUT_NAME_RE.test(cleanName) || !/\.(png|jpg|jpeg|webp)$/i.test(cleanName)) {
          json(res, 400, { ok: false, error: '无效的待超分图片文件名' });
          return true;
        }
        const tier = ['2k', '4k', '8k'].includes(String(input?.tier || '').toLowerCase()) ? String(input.tier).toLowerCase() : '4k';
        const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
        const srcPath = path.join(ownerOutDir, cleanName);
        if (!fs.existsSync(ownerOutDir) || !fs.existsSync(srcPath)) {
          json(res, 404, { ok: false, error: '找不到要超分的图片成品' });
          return true;
        }
        const outReal = fs.realpathSync(ownerOutDir);
        const srcReal = fs.realpathSync(srcPath);
        const relOut = path.relative(outReal, srcReal);
        if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
          json(res, 403, { ok: false, error: '安全限制：图片路径越界' });
          return true;
        }

        const env = await inspectEnvironment({ refreshObjectInfo: true });
        if (!env.health?.online) {
          if (config.comfyDir && !input?.confirmStartComfy) {
            json(res, 409, { ok: false, needsStartConfirm: true, error: '本机 ComfyUI 尚未启动，是否现在自动启动并开始超分重绘？' });
            return true;
          }
          if (config.comfyDir) {
            const st = await procMgr.ensureRunning(config.comfyDir, config.comfyUrl);
            if (!st?.ok) { json(res, 503, { ok: false, error: st?.error || '自动启动 ComfyUI 失败' }); return true; }
          } else {
            json(res, 503, { ok: false, error: '本地 ComfyUI 未启动，请先启动后再超分' });
            return true;
          }
        }

        const srcJob = jobs.find((j) => j && String(j.ownerId) === String(ownerId) && (j.outputs || []).some((o) => o && o.filename === cleanName));
        const targetWfId = String(input?.workflowId || srcJob?.workflowId || '').trim();
        const wf = workflows.find((w) => w && String(w.ownerId) === String(ownerId) && w.id === targetWfId && (w.kind || 'image') === 'image')
          || workflows.find((w) => w && String(w.ownerId) === String(ownerId) && (w.kind || 'image') === 'image');
        if (!wf) { json(res, 404, { ok: false, error: '未找到可用的生图工作流底模' }); return true; }

        // Two-stage pipeline polish:
        // 1) If drawn from a lightweight wide-shot workflow, automatically inherit the owner's richest same-family
        //    style/texture LoRA stack so 4K/8K restores full artstyle fidelity without pulling the camera closer.
        // 2) Re-attach ONLY the matched character LoRA(s) from the source job (never unrelated characters) so
        //    distant faces, eyes, hair, and accessories regain crisp character likeness at 4K/8K.
        const metaMap = readLoraMetaMap(dataDir);
        const isStyleEntry = (l) => {
          if (!l || l.enabled === false) return false;
          const m = metaMap[l.name] || metaMap[String(l.name || '').replace(/\\/g, '/')] || {};
          return normalizeLoraCategory(l.category || m.category || inferLoraCategory(l.name)) === 'style';
        };
        const wfFamily = String(wf.family || wf.presetId || '').toLowerCase();
        const sameFamilyWfs = workflows.filter((w) => w && String(w.ownerId) === String(ownerId) && (w.kind || 'image') === 'image'
          && (!wfFamily || String(w.family || w.presetId || '').toLowerCase() === wfFamily));
        const richestStyleWf = sameFamilyWfs
          .slice()
          .sort((a, b) => (b.loras || []).filter(isStyleEntry).length - (a.loras || []).filter(isStyleEntry).length)[0] || wf;
        const styleSourceLoras = (richestStyleWf.loras || []).filter(isStyleEntry).length > (wf.loras || []).filter(isStyleEntry).length
          ? richestStyleWf.loras
          : wf.loras;

        const matchedCharNames = new Set(
          (Array.isArray(srcJob?.matchedCharacterDetails) ? srcJob.matchedCharacterDetails.map((d) => String(d?.name || '').replace(/\\/g, '/').toLowerCase()) : [])
            .filter(Boolean),
        );
        const matchedCharLabels = new Set(
          (Array.isArray(srcJob?.matchedCharacters) ? srcJob.matchedCharacters.map((s) => String(s || '').trim().toLowerCase()) : [])
            .filter(Boolean),
        );
        const workingWf = JSON.parse(JSON.stringify(wf));
        workingWf.params = { ...(workingWf.params || {}), upscaleTier: '', thirdPassEnabled: false, hiresEnabled: false };
        const chosenLoras = [];
        const seenLoraKeys = new Set();
        for (const l of styleSourceLoras || []) {
          if (!isStyleEntry(l)) continue;
          const k = String(l.name || '').replace(/\\/g, '/').toLowerCase();
          if (seenLoraKeys.has(k)) continue;
          seenLoraKeys.add(k);
          chosenLoras.push(JSON.parse(JSON.stringify(l)));
        }
        for (const l of [...(wf.loras || []), ...(richestStyleWf.loras || [])]) {
          if (!l || l.enabled === false) continue;
          const normName = String(l.name || '').replace(/\\/g, '/').toLowerCase();
          if (seenLoraKeys.has(normName)) continue;
          const m = metaMap[l.name] || metaMap[normName] || {};
          const cat = normalizeLoraCategory(l.category || m.category || inferLoraCategory(l.name));
          if (cat !== 'character') continue;
          const aliasLbl = String(l.aliases || m.aliases || l.name || '').trim().toLowerCase();
          if (matchedCharNames.has(normName) || (aliasLbl && matchedCharLabels.has(aliasLbl))) {
            seenLoraKeys.add(normName);
            chosenLoras.push(JSON.parse(JSON.stringify(l)));
          }
        }
        const invLoras = Array.isArray(env.inventory?.loras) ? env.inventory.loras : [];
        const invLoraByNorm = new Map(invLoras.map((n) => [String(n || '').replace(/\\/g, '/').toLowerCase(), n]));
        workingWf.loras = chosenLoras.map((l) => {
          const norm = String(l?.name || '').replace(/\\/g, '/').toLowerCase();
          const canonical = invLoraByNorm.get(norm);
          return canonical ? { ...l, name: canonical } : l;
        });
        const compiled = compileWorkflowGraph(workingWf, env.inventory);
        const srcDims = probeImageDimensions(await fs.promises.readFile(srcReal));
        const upscalers = Array.isArray(env.inventory?.upscalers) ? env.inventory.upscalers : [];
        const chosenUpscaler = String(wf.params?.imageUpscaler || '').trim()
          || upscalers.find((u) => /animesharp/i.test(u))
          || upscalers.find((u) => /ultrasharp|remacri|esrgan|4x/i.test(u))
          || upscalers[0]
          || '';

        const comfyInputDir = path.join(config.comfyDir || detectDefaultComfyDir() || '', 'input');
        if (!comfyInputDir || !fs.existsSync(comfyInputDir)) {
          json(res, 500, { ok: false, error: '找不到本机 ComfyUI input 目录' });
          return true;
        }
        const jobId = uid('cjob');
        const tok = crypto.randomBytes(2).toString('hex');
        const stagedName = `agentchat_up_src_${jobId}_${tok}${path.extname(cleanName) || '.png'}`;
        const stagedPath = path.join(comfyInputDir, stagedName);

        let built;
        try {
          built = buildImageTiledUpscaleFromCompiled(compiled.graph, {
            imageFile: stagedName,
            srcWidth: srcDims?.width || 1080,
            srcHeight: srcDims?.height || 1584,
            tier,
            upscalerName: chosenUpscaler,
            prefix: `agentchat_up_${jobId}`,
          });
          for (const node of Object.values(built.graph)) {
            const type = node.class_type;
            const field = type === 'UpscaleModelLoader' ? 'model_name'
              : (type === 'LoraLoaderModelOnly' || type === 'LoraLoader') ? 'lora_name' : '';
            if (field && node.inputs?.[field]) {
              node.inputs[field] = liveModelName(env.objectInfo, type, field, node.inputs[field]);
            }
          }
          const check = validateWorkflowGraph(built.graph, { allowUntrusted: false, inventory: env.inventory });
          if (!check.valid || !check.executable) {
            throw new Error((check.errors || check.warnings || []).join('；') || '超分重绘工作流校验失败');
          }
        } catch (err) {
          json(res, 400, { ok: false, error: String(err?.message || '构建成品超分图失败') });
          return true;
        }

        const job = {
          id: jobId,
          ownerId: String(ownerId),
          workflowId: wf.id,
          workflowName: `${wf.name} · ${tier.toUpperCase()} 超分精绘`,
          kind: 'image',
          status: 'running',
          progress: { value: 0, max: 8, percent: 2, node: '1', nodeTitle: `准备 ${tier.toUpperCase()} 分块超分 (${built.targetW}×${built.targetH} · 共 ${built.tileTotal} 块)…` },
          previewDataUrl: '',
          attempt: 1,
          maxAttempts: 1,
          batchTotal: 1,
          batchCompleted: 0,
          batchCurrent: 1,
          fastDraft: false,
          completedNodes: [],
          currentSeed: built.seed,
          degradationHistory: [],
          outputs: [],
          error: '',
          createdAt: Date.now(),
          startedAt: Date.now(),
          finishedAt: 0,
        };
        jobs.push(job);
        saveJobs();

        void (async () => {
          const startedAt = Date.now();
          let tileIdx = 0;
          let lastStep = 0;
          try {
            fs.copyFileSync(srcReal, stagedPath);
            const cid = `ac_up_${crypto.randomBytes(4).toString('hex')}`;
            const execRes = await env.client.executePromptWithWatch(built.graph, cid, {
              onNode: (evt) => {
                const nid = String((evt && typeof evt === 'object' ? evt.node : evt) || '');
                const title = built.graph[nid]?._meta?.title || nid;
                let pct = job.progress?.percent || 5;
                let lbl = title;
                if (nid === built.tileSamplerId && built.tileTotal > 1) {
                  tileIdx = Math.min(built.tileTotal, tileIdx + 1);
                  lastStep = 0;
                  pct = Math.min(98, Math.max(5, Math.round(((tileIdx - 1) / built.tileTotal) * 100)));
                  lbl = `${tier.toUpperCase()} 分块高精重绘 · 第 ${tileIdx}/${built.tileTotal} 块`;
                }
                job.progress = { value: 0, max: 8, percent: pct, node: nid, nodeTitle: lbl };
                emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              },
              onProgress: ({ value, max, node }) => {
                const nid = String(node || job.progress?.node || '');
                let pct = max > 0 ? Math.min(98, Math.round((value / max) * 100)) : 50;
                let lbl = `${tier.toUpperCase()} 分块高精重绘`;
                if (nid === built.tileSamplerId && built.tileTotal > 1) {
                  if (tileIdx === 0 || value < lastStep) tileIdx = Math.min(built.tileTotal, tileIdx + 1);
                  lastStep = value;
                  pct = Math.min(99, Math.round((((Math.max(1, tileIdx) - 1) + (max > 0 ? value / max : 0)) / built.tileTotal) * 100));
                  lbl = `${tier.toUpperCase()} 分块高精重绘 · 第 ${Math.max(1, tileIdx)}/${built.tileTotal} 块`;
                }
                job.progress = { value, max, percent: pct, node: nid, nodeTitle: lbl };
                emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              },
            });
            const pickImg = (bucket) => {
              for (const nodeOut of Object.values(bucket || {})) {
                if (!Array.isArray(nodeOut?.images)) continue;
                const hit = nodeOut.images.find((r) => r && r.filename && /\.(png|jpg|jpeg|webp)$/i.test(r.filename));
                if (hit) return hit;
              }
              return null;
            };
            let outRef = pickImg(execRes?.executedOutputs);
            if (!outRef && execRes?.promptId && typeof env.client.getHistory === 'function') {
              const hist = await env.client.getHistory(execRes.promptId).catch(() => ({}));
              outRef = pickImg(hist?.[execRes.promptId]?.outputs);
            }
            if (!outRef) throw new Error('成品超分完成但未从 ComfyUI 返回图片');
            const outBuf = await env.client.fetchOutput({ filename: outRef.filename, subfolder: outRef.subfolder || '', type: outRef.type || 'output' });
            const outMagic = detectMediaMagic(outBuf);
            if (!outMagic || outMagic.kind !== 'image') throw new Error('成品超分返回的文件不是合法图片');
            const finalName = `${job.id}-${tier}-1.${outMagic.ext}`;
            const finalPath = path.join(ownerOutDir, finalName);
            fs.writeFileSync(finalPath, outBuf, { mode: 0o600 });
            const outUrl = `/api/collab/comfy/outputs/${encodeURIComponent(finalName)}`;
            const srcOut = srcJob?.outputs?.find((o) => o && o.filename === cleanName) || {};
            job.outputs = [{
              filename: finalName,
              kind: 'image',
              mime: outMagic.mime,
              sizeBytes: outBuf.length,
              sha256: crypto.createHash('sha256').update(outBuf).digest('hex'),
              width: built.targetW,
              height: built.targetH,
              seed: srcOut.seed ?? built.seed,
              positive: srcOut.positive || '',
              negative: srcOut.negative || '',
              enhanced: true,
              upscaleTier: tier,
              upscaleModel: chosenUpscaler,
              sourceFilename: cleanName,
              elapsedMs: Date.now() - startedAt,
              url: outUrl,
            }];
            job.status = 'completed';
            job.batchCompleted = 1;
            job.progress = { value: built.tileTotal, max: built.tileTotal, percent: 100, node: '', nodeTitle: `${tier.toUpperCase()} 成品超分完成 (${built.targetW}×${built.targetH})` };
            job.finishedAt = Date.now();
            saveJobs();
            emitJobSse(job.id, 'job-complete', { status: 'completed', job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } catch (err) {
            job.status = 'failed';
            job.error = String(err?.message || '成品超分重绘失败');
            job.finishedAt = Date.now();
            saveJobs();
            emitJobSse(job.id, 'job-complete', { status: 'failed', error: job.error, job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } finally {
            try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
          }
        })();

        json(res, 202, { ok: true, tier, targetW: built.targetW, targetH: built.targetH, tileTotal: built.tileTotal, job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) });
        return true;
      }

      if (route === '/api/collab/comfy/images/outpaint' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 2 * 1024 * 1024).catch(() => ({}));
        const rawFilename = String(input?.filename || '').trim();
        const cleanName = path.basename(rawFilename);
        if (!cleanName || cleanName !== rawFilename || !SAFE_OUTPUT_NAME_RE.test(cleanName) || !/\.(png|jpg|jpeg|webp)$/i.test(cleanName)) {
          json(res, 400, { ok: false, error: '无效的待扩图文件名' });
          return true;
        }
        const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
        const srcPath = path.join(ownerOutDir, cleanName);
        if (!fs.existsSync(ownerOutDir) || !fs.existsSync(srcPath)) {
          json(res, 404, { ok: false, error: '找不到要扩宽幅的图片成品' });
          return true;
        }
        const outReal = fs.realpathSync(ownerOutDir);
        const srcReal = fs.realpathSync(srcPath);
        const relOut = path.relative(outReal, srcReal);
        if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
          json(res, 403, { ok: false, error: '安全限制：图片路径越界' });
          return true;
        }

        const env = await inspectEnvironment({ refreshObjectInfo: true });
        if (!env.health?.online) {
          if (config.comfyDir && !input?.confirmStartComfy) {
            json(res, 409, { ok: false, needsStartConfirm: true, error: '本机 ComfyUI 尚未启动，是否现在自动启动并开始无缝扩宽幅？' });
            return true;
          }
          if (config.comfyDir) {
            const st = await procMgr.ensureRunning(config.comfyDir, config.comfyUrl);
            if (!st?.ok) { json(res, 503, { ok: false, error: st?.error || '自动启动 ComfyUI 失败' }); return true; }
          } else {
            json(res, 503, { ok: false, error: '本地 ComfyUI 未启动，请先启动后再扩宽幅' });
            return true;
          }
        }

        const srcJob = jobs.find((j) => j && String(j.ownerId) === String(ownerId) && (j.outputs || []).some((o) => o && o.filename === cleanName));
        const targetWfId = String(input?.workflowId || srcJob?.workflowId || '').trim();
        const wf = workflows.find((w) => w && String(w.ownerId) === String(ownerId) && w.id === targetWfId && (w.kind || 'image') === 'image')
          || workflows.find((w) => w && String(w.ownerId) === String(ownerId) && (w.kind || 'image') === 'image');
        if (!wf) { json(res, 404, { ok: false, error: '未找到可用的生图工作流底模' }); return true; }

        const srcOut = srcJob?.outputs?.find((o) => o && o.filename === cleanName) || {};
        const customPrompt = String(input?.prompt || '').trim();
        const customNegative = String(input?.negative || '').trim();
        // Never feed character subject tags from srcOut.positive into outpaint margins (causes duplicate character ghosts)
        const effPrompt = customPrompt;
        const effNegative = customNegative || 'extra person, duplicate character, face, portrait, 1girl, 2girls, people, seam, border, frame, haze, fog';
        const workingWf = JSON.parse(JSON.stringify(wf));
        const loraSel = selectWorkflowLorasForExecution({
          workflow: workingWf,
          dataDir,
          comfyDir: config.comfyDir || detectDefaultComfyDir() || '',
          extraModelsDir: config.comfyModelsDir || '',
          promptTexts: [effPrompt || wf.params?.positive || ''],
        });
        workingWf.loras = loraSel.executionLoras || [];
        const compiled = compileWorkflowGraph(workingWf, env.inventory);
        const srcDims = probeImageDimensions(await fs.promises.readFile(srcReal));
        const comfyInputDir = path.join(config.comfyDir || detectDefaultComfyDir() || '', 'input');
        if (!comfyInputDir || !fs.existsSync(comfyInputDir)) {
          json(res, 500, { ok: false, error: '找不到本机 ComfyUI input 目录' });
          return true;
        }
        const jobId = uid('cjob');
        const tok = crypto.randomBytes(2).toString('hex');
        const stagedName = `agentchat_wide_src_${jobId}_${tok}${path.extname(cleanName) || '.png'}`;
        const stagedPath = path.join(comfyInputDir, stagedName);
        const hasDiffDiff = Boolean(env.objectInfo && env.objectInfo.DifferentialDiffusion);

        let built;
        try {
          built = buildImageWideOutpaintFromCompiled(compiled.graph, {
            imageFile: stagedName,
            srcWidth: srcDims?.width || 1344,
            srcHeight: srcDims?.height || 768,
            aspectRatio: String(input?.aspectRatio || 'auto').trim(),
            prompt: effPrompt,
            negative: effNegative,
            hasDifferentialDiffusion: hasDiffDiff,
            prefix: `agentchat_wide_${jobId}`,
          });
          for (const node of Object.values(built.graph)) {
            const type = node.class_type;
            const field = type === 'UpscaleModelLoader' ? 'model_name'
              : (type === 'LoraLoaderModelOnly' || type === 'LoraLoader') ? 'lora_name' : '';
            if (field && node.inputs?.[field]) {
              node.inputs[field] = liveModelName(env.objectInfo, type, field, node.inputs[field]);
            }
          }
          const check = validateWorkflowGraph(built.graph, { allowUntrusted: false, inventory: env.inventory });
          if (!check.valid || !check.executable) {
            throw new Error((check.errors || check.warnings || []).join('；') || '无缝扩宽幅工作流校验失败');
          }
        } catch (err) {
          json(res, 400, { ok: false, error: String(err?.message || '构建无缝扩宽幅图失败') });
          return true;
        }

        const job = {
          id: jobId,
          ownerId: String(ownerId),
          workflowId: wf.id,
          workflowName: `${wf.name} · ↔ 无缝扩宽幅`,
          kind: 'image',
          status: 'running',
          progress: { value: 0, max: 26, percent: 2, node: '1', nodeTitle: `准备 2-Pass 无缝扩宽幅 (${built.targetW}×${built.targetH})…` },
          previewDataUrl: '',
          attempt: 1,
          maxAttempts: 1,
          batchTotal: 1,
          batchCompleted: 0,
          batchCurrent: 1,
          fastDraft: false,
          completedNodes: [],
          currentSeed: built.seed,
          degradationHistory: [],
          outputs: [],
          error: '',
          createdAt: Date.now(),
          startedAt: Date.now(),
          finishedAt: 0,
        };
        jobs.push(job);
        saveJobs();

        void (async () => {
          const startedAt = Date.now();
          try {
            fs.copyFileSync(srcReal, stagedPath);
            const cid = `ac_wide_${crypto.randomBytes(4).toString('hex')}`;
            const execRes = await env.client.executePromptWithWatch(built.graph, cid, {
              onNode: (evt) => {
                const nid = String((evt && typeof evt === 'object' ? evt.node : evt) || '');
                const title = built.graph[nid]?._meta?.title || nid;
                const pct = nid === built.pass2SamplerId ? 72 : (nid === built.pass1SamplerId ? 15 : (job.progress?.percent || 5));
                job.progress = { value: 0, max: nid === built.pass2SamplerId ? 8 : 18, percent: pct, node: nid, nodeTitle: title };
                emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              },
              onProgress: ({ value, max, node }) => {
                const nid = String(node || job.progress?.node || '');
                let pct = 50;
                if (nid === built.pass1SamplerId && max > 0) pct = Math.min(68, Math.max(10, Math.round(10 + (value / max) * 58)));
                else if (nid === built.pass2SamplerId && max > 0) pct = Math.min(96, Math.max(72, Math.round(72 + (value / max) * 24)));
                job.progress = {
                  value,
                  max,
                  percent: pct,
                  node: nid,
                  nodeTitle: built.graph[nid]?._meta?.title || job.progress?.nodeTitle || '无缝扩宽幅',
                };
                emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              },
              timeoutMs: 10 * 60 * 1000,
            });
            const pickImg = (outputsObj) => {
              for (const nodeOut of Object.values(outputsObj || {})) {
                if (!nodeOut || !Array.isArray(nodeOut.images)) continue;
                const hit = nodeOut.images.find((r) => r && r.filename && /\.(png|jpg|jpeg|webp)$/i.test(r.filename));
                if (hit) return hit;
              }
              return null;
            };
            let outRef = pickImg(execRes?.executedOutputs);
            if (!outRef && execRes?.promptId && typeof env.client.getHistory === 'function') {
              const hist = await env.client.getHistory(execRes.promptId).catch(() => ({}));
              outRef = pickImg(hist?.[execRes.promptId]?.outputs);
            }
            if (!outRef) throw new Error('无缝扩宽幅完成但未从 ComfyUI 返回图片');
            const outBuf = await env.client.fetchOutput({ filename: outRef.filename, subfolder: outRef.subfolder || '', type: outRef.type || 'output' });
            const outMagic = detectMediaMagic(outBuf);
            if (!outMagic || outMagic.kind !== 'image') throw new Error('无缝扩宽幅返回的文件不是合法图片');
            const finalName = `${job.id}-wide-1.${outMagic.ext}`;
            const finalPath = path.join(ownerOutDir, finalName);
            fs.writeFileSync(finalPath, outBuf, { mode: 0o600 });
            const outUrl = `/api/collab/comfy/outputs/${encodeURIComponent(finalName)}`;
            job.outputs = [{
              filename: finalName,
              kind: 'image',
              mime: outMagic.mime,
              sizeBytes: outBuf.length,
              sha256: crypto.createHash('sha256').update(outBuf).digest('hex'),
              width: built.targetW,
              height: built.targetH,
              seed: srcOut.seed ?? built.seed,
              positive: srcOut.positive || '',
              negative: srcOut.negative || '',
              enhanced: true,
              sourceFilename: cleanName,
              elapsedMs: Date.now() - startedAt,
              url: outUrl,
            }];
            job.status = 'completed';
            job.batchCompleted = 1;
            job.progress = { value: 26, max: 26, percent: 100, node: '', nodeTitle: `无缝扩宽幅完成 (${built.targetW}×${built.targetH})` };
            job.finishedAt = Date.now();
            saveJobs();
            emitJobSse(job.id, 'job-complete', { status: 'completed', job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } catch (err) {
            job.status = 'failed';
            job.error = String(err?.message || '无缝扩宽幅失败');
            job.finishedAt = Date.now();
            saveJobs();
            emitJobSse(job.id, 'job-complete', { status: 'failed', error: job.error, job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } finally {
            try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
          }
        })();

        json(res, 202, { ok: true, targetW: built.targetW, targetH: built.targetH, job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) });
        return true;
      }

      if (route === '/api/collab/comfy/images/inpaint' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 16 * 1024 * 1024).catch(() => ({}));
        const rawFilename = String(input?.filename || '').trim();
        const cleanName = path.basename(rawFilename);
        if (!cleanName || cleanName !== rawFilename || !SAFE_OUTPUT_NAME_RE.test(cleanName) || !/\.(png|jpg|jpeg|webp)$/i.test(cleanName)) {
          json(res, 400, { ok: false, error: '无效的待修复图片文件名' });
          return true;
        }
        const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
        const srcPath = path.join(ownerOutDir, cleanName);
        if (!fs.existsSync(ownerOutDir) || !fs.existsSync(srcPath)) {
          json(res, 404, { ok: false, error: '找不到要局部修复的图片成品' });
          return true;
        }
        const outReal = fs.realpathSync(ownerOutDir);
        const srcReal = fs.realpathSync(srcPath);
        const relOut = path.relative(outReal, srcReal);
        if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
          json(res, 403, { ok: false, error: '安全限制：图片路径越界' });
          return true;
        }

        const rawMask = String(input?.maskDataUrl || '').trim();
        const b64Match = rawMask.match(/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!b64Match) {
          json(res, 400, { ok: false, error: '请先在图片上涂抹需要修复的关节/手脚区域' });
          return true;
        }
        const maskBuf = Buffer.from(b64Match[1].replace(/\s+/g, ''), 'base64');
        const maskMagic = detectMediaMagic(maskBuf);
        if (!maskMagic || maskMagic.kind !== 'image' || maskBuf.length > 12 * 1024 * 1024) {
          json(res, 400, { ok: false, error: '遮罩图片格式无效或体积过大' });
          return true;
        }

        // Resolve source metadata (workflowId / positive / negative) from prior job output if available
        let srcMeta = null;
        let srcJobWfId = '';
        for (let ji = jobs.length - 1; ji >= 0; ji -= 1) {
          const j = jobs[ji];
          if (String(j.ownerId) !== String(ownerId)) continue;
          const hit = (j.outputs || []).find((o) => o && o.filename === cleanName);
          if (hit) {
            srcMeta = hit;
            srcJobWfId = j.workflowId || '';
            break;
          }
        }

        const targetDirRunId = String(input?.directorRunId || '').trim();
        const targetShotIdx = Number.isFinite(Number(input?.shotIndex)) ? Math.round(Number(input.shotIndex)) : 0;
        const dirRun = targetDirRunId
          ? directorRuns.find((r) => r.id === targetDirRunId && String(r.ownerId) === String(ownerId))
          : null;
        const dirShot = (dirRun && targetShotIdx > 0)
          ? dirRun.shots.find((s) => s.index === targetShotIdx)
          : null;

        const requestedWfId = String(input?.workflowId || dirRun?.imageWorkflowId || srcJobWfId || '').trim();
        let imgWf = requestedWfId ? findOwnerWorkflow(ownerId, requestedWfId) : null;
        if (!imgWf || imgWf.kind === 'video') {
          imgWf = workflows.find((w) => String(w.ownerId) === String(ownerId) && w.kind !== 'video') || null;
        }
        if (!imgWf) {
          json(res, 400, { ok: false, error: '未找到可用的生图工作流，请先在「生图创作」中创建或部署一个生图工作流' });
          return true;
        }

        const env = await inspectEnvironment({ refreshObjectInfo: false });
        if (!env.health?.online) {
          const canStart = processManager.canStartManaged();
          const wantAutoStart = input?.confirmStartComfy === true || config.autoStartComfy === true;
          if (wantAutoStart && canStart.ok) {
            const st = await processManager.ensureStarted();
            if (!st.ok) {
              json(res, 503, { ok: false, error: st.error || '自动启动 ComfyUI 失败' });
              return true;
            }
          } else {
            json(res, 409, {
              ok: false,
              needsStartConfirm: Boolean(canStart.ok),
              error: canStart.ok
                ? '本机 ComfyUI 当前离线，是否自动启动 ComfyUI 并立即执行局部关节修复？'
                : '请先启动本机 ComfyUI 再执行局部关节修复',
            });
            return true;
          }
        }

        const comfyRoot = String(config.comfyDir || '').trim();
        if (!comfyRoot || !fs.existsSync(comfyRoot)) {
          json(res, 400, { ok: false, error: '请先在设置中配置有效的本机 ComfyUI 目录' });
          return true;
        }
        const comfyInputDir = path.join(fs.realpathSync(comfyRoot), 'input');
        fs.mkdirSync(comfyInputDir, { recursive: true });

        const issueText = String(input?.issueText || '').trim().slice(0, 1000);
        let regionPrompt = String(input?.regionPrompt || '').trim().slice(0, 600);
        let extraRegionNeg = String(input?.regionNegative || '').trim().slice(0, 400);
        const basePos = String(input?.positive || dirShot?.prompt || srcMeta?.positive || imgWf.params?.positive || '').trim();
        const baseNeg = String(input?.negative || dirShot?.negative || srcMeta?.negative || imgWf.params?.negative || '').trim();
        let aiPlan = null;

        // If user described the defect in natural language (e.g. Chinese) without pre-generated English tags,
        // run fast local uncensored AI repair planner first (ephemeral child killed before ComfyUI uses GPU!).
        if (issueText && !regionPrompt && input?.useAiAssist !== false) {
          const polEnv = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
          const fastModel = pickFastLocalRepairModel(polEnv);
          if (polEnv.llamaServerFound && fastModel) {
            try {
              const loraCtx = resolveWorkflowLoraContext({
                workflow: imgWf,
                dataDir,
                comfyDir: config.comfyDir,
                extraModelsDir: config.comfyModelsDir,
                userPrompt: issueText,
                currentPositive: basePos,
              });
              aiPlan = await promptPolisher.planInpaintRepair({
                issueText,
                basePositive: basePos,
                baseNegative: baseNeg,
                workflow: imgWf,
                loraContexts: loraCtx.activeLoras,
                fallbackDenoise: Number(input?.denoise) || 0.9,
                device: 'cpu',
                llamaServerPath: polEnv.llamaServerPath,
                modelPath: fastModel,
                autoCloseAfterPolish: true,
              });
              if (aiPlan?.regionPositive) regionPrompt = aiPlan.regionPositive;
              if (aiPlan?.regionNegative) extraRegionNeg = [extraRegionNeg, aiPlan.regionNegative].filter(Boolean).join(', ');
            } catch {
              // Fallback gracefully to user's raw text if local LLM fails
              regionPrompt = issueText.slice(0, 600);
            }
          } else {
            regionPrompt = issueText.slice(0, 600);
          }
        }

        // ERASE-MODE（2026-12-19）：擦除多余物体时绝不能带上原提示词。
        // 实测：原提示词里有"画一个女孩…"，和"这里画地板"打架 → 模型在鞋的位置画出了一个女孩的头。
        // 擦除模式只用 regionPrompt（背景描述）+ 负面词。
        const eraseMode = input?.eraseMode === true
          || /^(empty|seamless|nothing here|blank)\b/i.test(String(regionPrompt || '').trim());
        const combinedPos = eraseMode
          ? String(regionPrompt || 'empty floor, seamless background').slice(0, 1500)
          : [regionPrompt, basePos].filter(Boolean).join(', ').slice(0, 4000);
        const useGuard = input?.anatomyGuard !== false;
        // 擦除模式：负面词只用前端给的排除词，不拼原负面词和人体护栏（画地板用不上，还可能打架）
        const mergedNeg = eraseMode
          ? String(extraRegionNeg || '')
          : [extraRegionNeg, baseNeg].filter(Boolean).join(', ');
        const combinedNeg = (!eraseMode && useGuard) ? appendAnatomyGuardTags(mergedNeg, { isVideo: false }) : mergedNeg;
        // 擦除模式强制完全重画
        const rawDenoise = eraseMode
          ? 1.0
          : (aiPlan && input?.autoDenoise !== false && Number.isFinite(Number(aiPlan.suggestedDenoise)))
            ? Number(aiPlan.suggestedDenoise)
            : (Number(input?.denoise) || 0.9);
        const effDenoise = Math.round(Math.max(0.25, Math.min(1.0, rawDenoise)) * 100) / 100;
        const effGrow = Math.max(0, Math.min(48, Math.round(Number(input?.maskGrow ?? 8))));
        const effErase = aiPlan && input?.autoDenoise !== false
          ? Boolean(aiPlan.eraseOldStructure)
          : (input?.eraseOldStructure !== undefined ? Boolean(input.eraseOldStructure) : effDenoise >= 0.72);

        // Validate & clamp optional Crop-and-Stitch context region against real source image bounds
        let safeCropRegion = null;
        if (input?.cropRegion && typeof input.cropRegion === 'object') {
          const srcDims = probeImageDimensions(await fs.promises.readFile(srcReal));
          const maxW = srcDims?.width || 0;
          const maxH = srcDims?.height || 0;
          if (maxW >= 256 && maxH >= 256) {
            const rx = Math.max(0, Math.min(maxW - 64, Math.round(Number(input.cropRegion.x) || 0)));
            const ry = Math.max(0, Math.min(maxH - 64, Math.round(Number(input.cropRegion.y) || 0)));
            const rw = Math.max(128, Math.min(maxW - rx, Math.round(Number(input.cropRegion.width) || 0)));
            const rh = Math.max(128, Math.min(maxH - ry, Math.round(Number(input.cropRegion.height) || 0)));
            // Only use crop-and-stitch when crop is meaningfully smaller than the full image (< 85% area)
            if (rw * rh < maxW * maxH * 0.85) {
              const longEdge = Math.max(rw, rh);
              const scale = longEdge < 1024 ? (1024 / longEdge) : (longEdge > 1152 ? (1152 / longEdge) : 1);
              const tw = Math.max(256, Math.min(1152, Math.round((rw * scale) / 16) * 16));
              const th = Math.max(256, Math.min(1152, Math.round((rh * scale) / 16) * 16));
              safeCropRegion = { x: rx, y: ry, width: rw, height: rh, targetWidth: tw, targetHeight: th };
            }
          }
        }
        const effSeed = (Number.isFinite(Number(input?.seed)) && Number(input.seed) >= 0)
          ? Math.round(Number(input.seed))
          : (Math.floor(Math.random() * 2147483646) + 1);

        const workingWf = {
          ...imgWf,
          params: {
            ...(imgWf.params || {}),
            positive: combinedPos,
            negative: combinedNeg,
            seed: effSeed,
            hiresEnabled: false,
          },
        };
        const loraSel = eraseMode
          // 擦除模式：不带任何 LoRA。角色 LoRA 会把画面强烈拉向"画这个角色"，
          // 和"这里画地板"打架（2026-12-19 实测：鞋的位置长出了一个女孩的头）。
          ? { executionLoras: [], missingCharacterTriggers: [] }
          : selectWorkflowLorasForExecution({
              workflow: workingWf,
              dataDir,
              comfyDir: config.comfyDir,
              extraModelsDir: config.comfyModelsDir,
              promptTexts: [combinedPos],
            });
        workingWf.loras = loraSel.executionLoras;
        if (loraSel.otherCharacterTerms?.length && workingWf.params) {
          workingWf.params.positive = stripTermsFromPositive(String(workingWf.params.positive || ''), loraSel.otherCharacterTerms);
    workingWf.params.positive = unwrapCharacterTriggerWeights(workingWf.params.positive, loraSel.matchedCharacters);
        }
        if (workingWf.params) {
          workingWf.params.positive = composeCharacterPromptInjection(String(workingWf.params.positive || ''), {
            missingTriggers: loraSel.missingCharacterTriggers || [],
            missingAppearance: loraSel.missingCharacterAppearance || [],
            matchedCharacters: loraSel.matchedCharacters || [],
          });
          workingWf.params.negative = applyFixedCharacterNegative(workingWf.params.negative, loraSel.matchedCharacters || [], workingWf.params.positive);
        }
        {
          const guard = stockingsGuardNegative(workingWf.params.positive);
          if (guard && !String(workingWf.params.negative || '').includes('barefoot')) {
            workingWf.params.negative = `${String(workingWf.params.negative || '').trim()}, ${guard}`.replace(/^,\s*/, '');
          }
          workingWf.params.negative = appendAnatomyGuardTags(workingWf.params.negative, { isVideo: false });
        }
        const finalPos = workingWf.params.positive;

        const compiled = compileWorkflowGraph(workingWf, { inventory: env.inventory, hardware: env.hardware });
        const job = {
          id: uid('cjob'),
          ownerId: String(ownerId),
          workflowId: imgWf.id,
          workflowName: `${imgWf.name} · 局部修关节`,
          kind: 'image',
          status: 'running',
          progress: { value: 1, max: 4, percent: 12, node: '1', nodeTitle: `局部差分重绘中 (强度 ${effDenoise})…` },
          previewDataUrl: '',
          attempt: 1,
          maxAttempts: 1,
          batchTotal: 1,
          batchCompleted: 0,
          batchCurrent: 1,
          fastDraft: false,
          completedNodes: [],
          currentSeed: effSeed,
          degradationHistory: [],
          outputs: [],
          error: '',
          createdAt: Date.now(),
          startedAt: Date.now(),
          finishedAt: 0,
        };
        jobs.push(job);
        saveJobs();
        if (dirShot) {
          dirShot.status = 'running';
          dirShot.jobId = job.id;
          dirShot.error = '';
          dirRun.updatedAt = Date.now();
        }

        const tok = crypto.randomBytes(2).toString('hex');
        const stagedImgName = `agentchat_inp_src_${job.id}_${tok}${path.extname(cleanName) || '.png'}`;
        const stagedMaskName = `agentchat_inp_msk_${job.id}_${tok}.${maskMagic.ext}`;
        const stagedImgPath = path.join(comfyInputDir, stagedImgName);
        const stagedMaskPath = path.join(comfyInputDir, stagedMaskName);

        let inpaintGraph;
        try {
          // 擦除模式 → 用 LaMa「按周围画面填补」，不让生图模型凭几个词自己编背景。
          // 需要本机装了 comfyui-inpaint-nodes 和 big-lama.pt；没装就自动退回原来的重绘方式。
          const lamaReady = eraseMode && isObjectRemovalAvailable(env);
          if (lamaReady) {
            const srcDims = probeImageDimensions(await fs.promises.readFile(srcReal));
            const painted = findPaintedBoundingBox(maskBuf, srcDims);
            // wide-spread strokes are split so each object fills LaMa's 256px frame
            const boxes = splitPaintedRegions(painted).map((b) => normalizeRemovalCrop(b, srcDims?.width || 0, srcDims?.height || 0)).filter(Boolean);
            inpaintGraph = buildMultiRegionRemovalGraph({
              imageFile: path.basename(stagedImgPath),
              maskFile: path.basename(stagedMaskPath),
              boxes,
              seed: effSeed,
              prefix: `agentchat_erase_${job.id}`,
            });
            job.progress = { value: 1, max: 3, percent: 15, node: 'erase', nodeTitle: '按周围画面擦除中…' };
            job.eraseMethod = 'lama';
          } else {
            inpaintGraph = buildInpaintGraphFromCompiled(compiled.graph, {
              imageFile: stagedImgName,
              maskFile: stagedMaskName,
              denoise: effDenoise,
              maskGrow: effGrow,
              eraseOldStructure: effErase,
              cropRegion: safeCropRegion,
              seed: effSeed,
              tiledVae: workingWf.params?.tiledVae !== false,
              prefix: `agentchat_fix_${job.id}`,
            });
          }
          const check = validateWorkflowGraph(inpaintGraph, {
            allowUntrusted: false,
            inventory: env.inventory,
          });
          if (!check.valid) {
            throw new Error((check.errors || []).join('；') || '局部修复工作流校验失败');
          }
        } catch (err) {
          job.status = 'failed';
          job.error = String(err?.message || '构建局部修复图失败');
          job.finishedAt = Date.now();
          saveJobs();
          if (dirShot) {
            dirShot.status = dirShot.filename ? 'completed' : 'failed';
            dirShot.error = job.error;
            dirRun.updatedAt = Date.now();
          }
          json(res, 400, { ok: false, error: job.error });
          return true;
        }

        void (async () => {
          const startedAt = Date.now();
          try {
            fs.copyFileSync(srcReal, stagedImgPath);
            fs.writeFileSync(stagedMaskPath, maskBuf, { mode: 0o600 });
            const cid = `ac_inp_${crypto.randomBytes(4).toString('hex')}`;
            const execRes = await env.client.executePromptWithWatch(inpaintGraph, cid, {
              onNode: (nodeId) => {
                const title = inpaintGraph[nodeId]?._meta?.title || nodeId;
                job.progress = { value: 2, max: 4, percent: 40, node: String(nodeId), nodeTitle: title };
                emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              },
              onProgress: ({ value, max }) => {
                const pct = max > 0 ? Math.min(92, 20 + Math.round((value / max) * 72)) : 55;
                job.progress = { value, max, percent: pct, node: 'sampler', nodeTitle: `局部修关节采样 (${value}/${max})` };
                emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
              },
            });
            const pickImg = (bucket) => {
              for (const nodeOut of Object.values(bucket || {})) {
                if (!Array.isArray(nodeOut?.images)) continue;
                const hit = nodeOut.images.find((r) => r && r.filename && /\.(png|jpg|jpeg|webp)$/i.test(r.filename));
                if (hit) return hit;
              }
              return null;
            };
            let outRef = pickImg(execRes?.executedOutputs);
            if (!outRef && execRes?.promptId && typeof env.client.getHistory === 'function') {
              const hist = await env.client.getHistory(execRes.promptId).catch(() => ({}));
              outRef = pickImg(hist?.[execRes.promptId]?.outputs);
            }
            if (!outRef) throw new Error('局部修复完成但未从 ComfyUI 返回图片');

            const outBuf = await env.client.fetchOutput({
              filename: outRef.filename,
              subfolder: outRef.subfolder || '',
              type: outRef.type || 'output',
            });
            const outMagic = detectMediaMagic(outBuf);
            if (!outMagic || outMagic.kind !== 'image') throw new Error('局部修复返回的文件不是合法图片');

            const finalName = `${job.id}-fix-1.${outMagic.ext}`;
            const finalPath = path.join(ownerOutDir, finalName);
            fs.writeFileSync(finalPath, outBuf, { mode: 0o600 });
            const outUrl = `/api/collab/comfy/outputs/${encodeURIComponent(finalName)}`;

            job.outputs = [{
              filename: finalName,
              kind: 'image',
              mime: outMagic.mime,
              sizeBytes: outBuf.length,
              sha256: crypto.createHash('sha256').update(outBuf).digest('hex'),
              seed: effSeed,
              positive: finalPos,
              negative: combinedNeg,
              inpainted: true,
              denoise: effDenoise,
              sourceFilename: cleanName,
              elapsedMs: Date.now() - startedAt,
              url: outUrl,
            }];
            job.status = 'completed';
            job.batchCompleted = 1;
            job.progress = { value: 4, max: 4, percent: 100, node: '', nodeTitle: '局部关节修复完成' };
            job.finishedAt = Date.now();
            saveJobs();

            if (dirShot) {
              dirShot.status = 'completed';
              dirShot.filename = finalName;
              dirShot.url = outUrl;
              dirShot.seed = effSeed;
              dirShot.error = '';
              dirRun.updatedAt = Date.now();
              saveDirectorRuns();
            }
            emitJobSse(job.id, 'job-complete', { status: 'completed', job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } catch (err) {
            job.status = 'failed';
            job.error = String(err?.message || '局部修复失败');
            job.finishedAt = Date.now();
            saveJobs();
            if (dirShot) {
              dirShot.status = dirShot.filename ? 'completed' : 'failed';
              dirShot.error = job.error;
              dirRun.updatedAt = Date.now();
              saveDirectorRuns();
            }
            emitJobSse(job.id, 'job-error', { status: 'failed', error: job.error, job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
          } finally {
            try { if (fs.existsSync(stagedImgPath)) fs.unlinkSync(stagedImgPath); } catch {}
            try { if (fs.existsSync(stagedMaskPath)) fs.unlinkSync(stagedMaskPath); } catch {}
          }
        })();

        json(res, 202, {
          ok: true,
          denoise: effDenoise,
          replacedShot: Boolean(dirShot),
          ...(aiPlan ? {
            aiPlan: {
              summary: aiPlan.summary,
              regionPositive: aiPlan.regionPositive,
              regionNegative: aiPlan.regionNegative,
              suggestedDenoise: aiPlan.suggestedDenoise,
              modelUsed: aiPlan.modelUsed,
              elapsedMs: aiPlan.elapsedMs,
            },
          } : {}),
          job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }),
        });
        return true;
      }

      if (route === '/api/collab/comfy/free-vram' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 4096).catch(() => ({}));
        const client = comfyClientFactory(config.comfyUrl);
        const result = await client.freeMemory({
          unloadModels: true,
          freeMemory: true,
          onlyIfQueueIdle: input?.force !== true,
        });
        const hardware = await hardwareProfiler({ comfySystemStats: await client.getSystemStats().catch(() => null) });
        json(res, 200, { ok: true, result, hardware });
        return true;
      }

      if (route === '/api/collab/comfy/workflows' && req.method === 'GET') {
        const list = workflows
          .filter((w) => String(w.ownerId) === String(ownerId))
          .map((w) => sanitizeWorkflowForViewer(w, { isLocal, comfyDir: config.comfyDir }));
        json(res, 200, { ok: true, workflows: list });
        return true;
      }

      if (route === '/api/collab/comfy/workflows/from-preset' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 256 * 1024);
        const { workflow, validation } = await createWorkflowFromPreset(ownerId, {
          presetId: String(input?.presetId || 'anima-turbo-gguf'),
          name: input?.name || '',
          overrides: input?.overrides || {},
          autoAdapt: input?.autoAdapt !== false,
        });
        json(res, 201, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
        return true;
      }

      if (route === '/api/collab/comfy/workflows/import-json' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 4 * 1024 * 1024);
        let parsedGraph = input?.graph || input?.rawGraph || input?.workflow;
        if (typeof parsedGraph === 'string') parsedGraph = JSON.parse(parsedGraph);
        const { workflow, validation, patches } = await importRawWorkflowJson(ownerId, {
          name: input?.name || '导入工作流',
          rawGraph: parsedGraph,
          autoAdapt: input?.autoAdapt !== false,
        });
        json(res, 201, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation, patches });
        return true;
      }

      const wfMatch = route.match(/^\/api\/collab\/comfy\/workflows\/([^/]+)(?:\/(loras|validate|run|trust|snapshots|snapshots\/restore|snapshots\/delete|push-native|pull-native))?$/);
      if (wfMatch) {
        const wfId = decodeURIComponent(wfMatch[1]);
        const subAction = wfMatch[2] || '';
        const wf = findOwnerWorkflow(ownerId, wfId);
        if (!wf) { json(res, 404, { ok: false, error: '工作流不存在' }); return true; }

        // ---- 工作流快照辅助（供 pull-native 覆盖前自动备份 & snapshots 路由共用）----
        const snapshotsFile = path.join(dataDir, 'comfy-studio', 'workflow-snapshots', safeOwnerSlug(ownerId), `${safeOwnerSlug(wfId)}.json`);
        const readSnapshots = () => {
          if (!fs.existsSync(snapshotsFile)) return [];
          const arr = JSON.parse(fs.readFileSync(snapshotsFile, 'utf8'));
          if (!Array.isArray(arr)) throw new Error('快照文件格式无效，已保留原文件');
          return arr;
        };
        const writeSnapshots = (arr) => atomicWriteJson(snapshotsFile, arr);
        const createWorkflowSnapshot = (targetOwnerId, targetWfId, { label: rawLabel = '' } = {}) => {
          const targetWf = findOwnerWorkflow(targetOwnerId, targetWfId);
          if (!targetWf) throw Object.assign(new Error('工作流不存在'), { status: 404 });
          const label = String(rawLabel || '').trim().slice(0, 80) || `快照 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
          const snap = {
            id: `snap_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
            label,
            createdAt: Date.now(),
            name: targetWf.name,
            mode: targetWf.mode,
            loaderFamily: targetWf.loaderFamily || '',
            baseModels: JSON.parse(JSON.stringify(targetWf.baseModels || {})),
            params: JSON.parse(JSON.stringify(targetWf.params || {})),
            loras: JSON.parse(JSON.stringify(targetWf.loras || [])),
            ...(targetWf.rawGraph ? { rawGraph: JSON.parse(JSON.stringify(targetWf.rawGraph)) } : {}),
          };
          const arr = readSnapshots();
          arr.unshift(snap);
          writeSnapshots(arr.slice(0, 50));
          return snap;
        };

        if (subAction === 'push-native' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const env = await inspectEnvironment({ refreshObjectInfo: false });
          if (!env.health?.online) {
            json(res, 503, { ok: false, error: '本机 ComfyUI 当前离线，请先启动 ComfyUI 再推送工作流' });
            return true;
          }
          const built = compileWorkflowGraph(wf, { inventory: env.inventory, hardware: env.hardware });
          const uiWf = apiGraphToComfyUiWorkflow(built?.graph || wf.graph || wf.rawGraph || {}, env.objectInfo);
          const safeTitle = String(wf.name || wf.id).replace(/[\\/:*?"<>|%]+/g, '_').trim().slice(0, 48) || wf.id;
          const shortId = String(wf.id || '').replace(/[^a-zA-Z0-9_-]+/g, '').slice(-8) || 'wf';
          // Strictly prefixed with AgentChat_ + workflow shortId so neither user's own ComfyUI workflows nor same-named Studio workflows collide
          const pushed = await env.client.saveUserWorkflow(`AgentChat_${safeTitle}_${shortId}.json`, uiWf);
          json(res, 200, {
            ok: true,
            filename: pushed.filename,
            comfyUrl: config.comfyUrl,
            nodeCount: Array.isArray(uiWf?.nodes) ? uiWf.nodes.length : 0,
            warnings: Array.isArray(uiWf?.extra?.agentchat_warnings) ? uiWf.extra.agentchat_warnings : [],
          });
          return true;
        }

        if (subAction === 'pull-native' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const beforePull = getWorkflowRevision(wf);
          const input = await body(req, 512 * 1024);
          const env = await inspectEnvironment({ refreshObjectInfo: false });
          if (!env.health?.online) {
            json(res, 503, { ok: false, error: '本机 ComfyUI 当前离线，无法读取最新工作流' });
            return true;
          }
          const latest = await env.client.getLatestHistoryPrompt();
          if (!latest?.graph || !Object.keys(latest.graph).length) {
            json(res, 404, { ok: false, error: '原生 ComfyUI 暂无最近一次运行记录：请先在原生 ComfyUI 里点一次「运行」，再点同步回来' });
            return true;
          }
          const nodeCount = Object.keys(latest.graph).length;
          const asCopy = input?.asCopy !== false;
          if (asCopy) {
            const { workflow, validation, patches } = await importRawWorkflowJson(ownerId, {
              name: `${String(wf.name || '工作流').slice(0, 62)} (原生同步)`,
              rawGraph: latest.graph,
              autoAdapt: false,
            });
            json(res, 201, { ok: true, asCopy: true, promptId: latest.promptId, nodeCount, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation, patches });
            return true;
          }
          const { workflow, validation } = await withWorkflowLock(wfId, async () => {
            const current = findOwnerWorkflow(ownerId, wfId);
            if (!current || getWorkflowRevision(current) !== beforePull) {
              throw Object.assign(new Error('同步期间工作流已变化，请刷新后重试'), { status: 409 });
            }
            createWorkflowSnapshot(ownerId, wfId, { label: '同步原生 ComfyUI 前自动备份' });
            // 原生图自带参数和 LoRA，不能再套用旧工作流的覆盖值。
            return _updateWorkflowUnlocked(ownerId, wfId, {
              rawGraph: latest.graph, params: {}, loras: [], replaceExactSnapshot: true,
            });
          });
          json(res, 200, { ok: true, asCopy: false, promptId: latest.promptId, nodeCount, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
          return true;
        }

        if (!subAction && req.method === 'GET') {
          json(res, 200, { ok: true, workflow: sanitizeWorkflowForViewer(wf, { isLocal, comfyDir: config.comfyDir }) });
          return true;
        }
        if (!subAction && req.method === 'PATCH') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 4 * 1024 * 1024);
          const { workflow, validation } = await updateWorkflow(ownerId, wfId, input, { allowTrustFlagChange: false });
          json(res, 200, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
          return true;
        }
        if (!subAction && req.method === 'DELETE') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          await withWorkflowLock(wfId, async () => {
            workflows = workflows.filter((w) => !(w.id === wfId && String(w.ownerId) === String(ownerId)));
            saveWorkflows();
          });
          json(res, 200, { ok: true });
          return true;
        }
        if (subAction === 'loras' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 256 * 1024);
          const { workflow, validation } = await updateWorkflow(ownerId, wfId, { loras: Array.isArray(input?.loras) ? input.loras : [] }, { allowTrustFlagChange: false });
          json(res, 200, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
          return true;
        }
        // ---- 2026-12-22 工作流快照（LoRA 工作流备份 / 回滚）----
        if (subAction === 'snapshots' && req.method === 'GET') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          json(res, 200, { ok: true, snapshots: readSnapshots().map((s) => ({ id: s.id, label: s.label, createdAt: s.createdAt, name: s.name, loraCount: Array.isArray(s.loras) ? s.loras.length : 0, loaderFamily: s.loaderFamily || '' })) });
          return true;
        }
        if (subAction === 'snapshots' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 64 * 1024).catch(() => ({}));
          const snap = createWorkflowSnapshot(ownerId, wfId, { label: input?.label || '' });
          json(res, 200, { ok: true, snapshot: { id: snap.id, label: snap.label, createdAt: snap.createdAt, loraCount: snap.loras.length } });
          return true;
        }
        if (subAction === 'snapshots/restore' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 64 * 1024).catch(() => ({}));
          const snap = readSnapshots().find((s) => s.id === String(input?.snapshotId || ''));
          if (!snap) { json(res, 404, { ok: false, error: '快照不存在' }); return true; }
          const parts = input?.parts || {};
          const patch = { replaceExactSnapshot: true };
          if (parts.loras !== false) patch.loras = JSON.parse(JSON.stringify(snap.loras || []));
          if (parts.params !== false) patch.params = JSON.parse(JSON.stringify(snap.params || {}));
          if (parts.baseModels === true) patch.baseModels = JSON.parse(JSON.stringify(snap.baseModels || {}));
          if (parts.rawGraph !== false) {
            if (snap.mode === 'preset') patch.mode = 'preset';
            else if (snap.rawGraph) patch.rawGraph = JSON.parse(JSON.stringify(snap.rawGraph));
          }
          const { workflow, validation } = await updateWorkflow(ownerId, wfId, patch, { allowTrustFlagChange: false });
          json(res, 200, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
          return true;
        }
        if (subAction === 'snapshots/delete' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 32 * 1024).catch(() => ({}));
          writeSnapshots(readSnapshots().filter((s) => s.id !== String(input?.snapshotId || '')));
          json(res, 200, { ok: true });
          return true;
        }
        if (subAction === 'validate' && req.method === 'POST') {
          const input = await body(req, 64 * 1024).catch(() => ({}));
          if (input?.autoAdapt) {
            const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
            if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
            const { workflow, validation } = await updateWorkflow(ownerId, wfId, { autoAdapt: true }, { allowTrustFlagChange: false });
            json(res, 200, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
            return true;
          }
          const env = await inspectEnvironment();
          const compiled = compileWorkflowGraph(wf, { inventory: env.inventory, hardware: env.hardware });
          const validation = validateWorkflowGraph(compiled.graph, {
            objectInfo: env.objectInfo,
            inventory: env.inventory,
            hardware: env.hardware,
            allowUntrustedNodes: Boolean(wf.allowUntrustedNodes),
            trustedGraphHash: String(wf.trustedGraphHash || ''),
          });
          if (isLocal) {
            wf.lastValidation = validation;
            saveWorkflows();
          }
          json(res, 200, { ok: true, validation: isLocal ? validation : redactDeep(validation, config.comfyDir) });
          return true;
        }
        if (subAction === 'trust' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'trust_untrusted_nodes', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 4096);
          if (input?.confirmTrust !== true) {
            json(res, 400, { ok: false, error: '需显式传入 confirmTrust: true 才可信任自定义节点' });
            return true;
          }
          const { workflow, validation } = await updateWorkflow(ownerId, wfId, { allowUntrustedNodes: true }, { allowTrustFlagChange: true });
          json(res, 200, { ok: true, workflow: sanitizeWorkflowForViewer(workflow, { isLocal, comfyDir: config.comfyDir }), validation });
          return true;
        }
        if (subAction === 'run' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 256 * 1024).catch(() => ({}));
          const job = await enqueueJob(ownerId, wfId, {
            overrides: input?.overrides || {},
            batchCount: input?.batchCount ?? 1,
            stableBestOf: input?.stableBestOf === true,
            videoSegments: input?.videoSegments ?? input?.overrides?.videoSegments ?? null,
            videoSegmentPrompts: Array.isArray(input?.videoSegmentPrompts)
              ? input.videoSegmentPrompts
              : (Array.isArray(input?.overrides?.videoSegmentPrompts) ? input.overrides.videoSegmentPrompts : null),
            videoKeyframes: Array.isArray(input?.videoKeyframes)
              ? input.videoKeyframes
              : (Array.isArray(input?.overrides?.videoKeyframes) ? input.overrides.videoKeyframes : null),
            fastDraft: input?.fastDraft === true,
            clientRequestId: input?.clientRequestId || '',
            confirmStartComfy: input?.confirmStartComfy === true,
            allowAutoStart: true,
          });
          json(res, 202, { ok: true, job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) });
          return true;
        }
      }

      if (route === '/api/collab/comfy/comic/state' && req.method === 'GET') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'polisher', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        json(res, 200, { ok: true, ...comicManager.getState(ownerId) });
        return true;
      }

      if (route === '/api/collab/comfy/comic/characters' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024);
        const character = comicManager.upsertCharacter(ownerId, input || {});
        json(res, 200, { ok: true, character, ...comicManager.getState(ownerId) });
        return true;
      }

      const comicCharMatch = route.match(/^\/api\/collab\/comfy\/comic\/characters\/([^/]+)$/);
      if (comicCharMatch && req.method === 'DELETE') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const charId = decodeURIComponent(comicCharMatch[1]);
        comicManager.deleteCharacter(ownerId, charId);
        json(res, 200, { ok: true, ...comicManager.getState(ownerId) });
        return true;
      }

      if (route === '/api/collab/comfy/comic/projects' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 256 * 1024);
        const project = comicManager.upsertProject(ownerId, input || {});
        json(res, 200, { ok: true, project, ...comicManager.getState(ownerId) });
        return true;
      }

      if (route === '/api/collab/comfy/comic/storyboard' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'polisher', source: 'http' });
        if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 128 * 1024);
        const projectId = String(input?.projectId || '').trim();
        const existingProj = projectId ? comicManager.findProject(ownerId, projectId) : null;
        if (projectId && !existingProj) {
          json(res, 404, { ok: false, error: '漫画项目不存在' });
          return true;
        }
        const storyText = String(input?.storyText ?? existingProj?.storyText ?? '').trim();
        const rawAnchorFile = String(input?.anchorImageFilename ?? existingProj?.anchorImageFilename ?? '').trim();
        const anchorImageFilename = (rawAnchorFile && SAFE_OUTPUT_NAME_RE.test(rawAnchorFile)) ? rawAnchorFile : '';
        if (!storyText && !anchorImageFilename) {
          json(res, 400, { ok: false, error: '请先输入漫画剧情梗概，或选择一张生图主图作为扩写基准' });
          return true;
        }
        const useAnchorAsPanel1 = input?.useAnchorAsPanel1 !== undefined
          ? Boolean(input.useAnchorAsPanel1)
          : Boolean(existingProj?.useAnchorAsPanel1 && anchorImageFilename);
        let anchorImagePrompt = String(input?.anchorPrompt ?? existingProj?.anchorPrompt ?? '').trim();
        let anchorImageDataUrl = '';
        if (anchorImageFilename) {
          if (!anchorImagePrompt) {
            for (let ji = jobs.length - 1; ji >= 0 && !anchorImagePrompt; ji -= 1) {
              const j = jobs[ji];
              if (!j || String(j.ownerId) !== String(ownerId) || !Array.isArray(j.outputs)) continue;
              const hit = j.outputs.find((o) => o && o.filename === anchorImageFilename && o.positive);
              if (hit) anchorImagePrompt = String(hit.positive || '').trim();
            }
          }
          try {
            const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
            const ancPath = path.resolve(ownerOutDir, path.basename(anchorImageFilename));
            if (ancPath.toLowerCase().startsWith((path.resolve(ownerOutDir) + path.sep).toLowerCase())
              && fs.existsSync(ancPath) && fs.statSync(ancPath).isFile()) {
              const ancBuf = await fs.promises.readFile(ancPath);
              const ancMagic = detectMediaMagic(ancBuf);
              if (ancMagic && ancMagic.kind === 'image' && ancBuf.length <= 4.5 * 1024 * 1024) {
                anchorImageDataUrl = `data:${ancMagic.mime};base64,${ancBuf.toString('base64')}`;
              }
            }
          } catch {}
        }
        const panelCount = Math.max(2, Math.min(8, Math.round(Number(input?.panelCount ?? existingProj?.panelCount ?? 4) || 4)));
        const ownerChars = comicManager.getState(ownerId).characters;
        const wfId = String(input?.workflowId || existingProj?.workflowId || '').trim();
        const boundWf = (wfId ? findOwnerWorkflow(ownerId, wfId) : null)
          || workflows.find((w) => String(w.ownerId) === String(ownerId) && w.kind !== 'video')
          || null;
        const allChars = deriveWorkflowComicCharacters(boundWf, ownerChars);
        const projCharIdSet = new Set(Array.isArray(input?.characterIds) ? input.characterIds : (existingProj?.characterIds || []));
        const mentionedChars = matchMentionedCharacters(`${storyText} ${anchorImagePrompt}`, allChars);
        const participatingChars = projCharIdSet.size
          ? allChars.filter((c) => projCharIdSet.has(c.id) || mentionedChars.some((m) => m.id === c.id))
          : allChars;
        const stylePrompt = String(input?.stylePrompt ?? existingProj?.stylePrompt ?? '').trim();
        const scenePrompt = String(input?.scenePrompt ?? existingProj?.scenePrompt ?? '').trim();
        const outfitPrompt = String(input?.outfitPrompt ?? existingProj?.outfitPrompt ?? '').trim();
        const splitMode = input?.mode === 'lines' ? 'lines' : 'ai';

        let outScene = scenePrompt;
        let outOutfit = outfitPrompt;
        let outPanels = [];
        let modelUsed = 'line-splitter';
        let elapsedMs = 0;
        let closedCleanly = true;

        if (splitMode === 'lines') {
          const lineFallbackIds = projCharIdSet.size
            ? Array.from(projCharIdSet)
            : mentionedChars.map((c) => c.id);
          outPanels = splitStoryByLines(storyText || '基准主图开场', panelCount, lineFallbackIds).map((pan) => {
            const panHits = matchMentionedCharacters([pan.actionPrompt, pan.speaker, pan.dialogue].join(' '), allChars);
            if (panHits.length) return { ...pan, characterIds: panHits.map((c) => c.id) };
            return pan;
          });
        } else {
          const env = detectLocalPolisherEnvironment({ config, comfyDir: config.comfyDir });
          const requestedDevice = ['cpu', 'gpu', 'ollama'].includes(input?.device)
            ? input.device
            : (config.polisherDevice || 'cpu');
          let effectiveModelPath = env.defaultModelPath;
          if (typeof input?.modelPath === 'string' && input.modelPath.trim()) {
            const chk = validatePolisherModelPath(input.modelPath);
            if (!chk.ok) { json(res, 400, { ok: false, error: chk.error }); return true; }
            effectiveModelPath = chk.value;
          }
          const sbRes = await promptPolisher.generateComicStoryboard({
            storyText,
            panelCount,
            stylePrompt,
            scenePrompt,
            outfitPrompt,
            anchorImageFilename,
            anchorImagePrompt,
            anchorImageDataUrl,
            useAnchorAsPanel1,
            characters: participatingChars,
            workflow: boundWf,
            device: requestedDevice,
            llamaServerPath: env.llamaServerPath,
            modelPath: effectiveModelPath,
            ollamaUrl: typeof input?.ollamaUrl === 'string' ? input.ollamaUrl : config.polisherOllamaUrl,
            ollamaModel: typeof input?.ollamaModel === 'string' ? input.ollamaModel : config.polisherOllamaModel,
            autoCloseAfterPolish: input?.autoCloseAfterPolish !== false && config.polisherAutoClose !== false,
          });
          outScene = sbRes.scene || outScene;
          outOutfit = sbRes.outfit || outOutfit;
          outPanels = sbRes.panels;
          modelUsed = sbRes.modelUsed;
          elapsedMs = sbRes.elapsedMs;
          closedCleanly = Boolean(sbRes.closedCleanly);
        }

        let updatedProject = existingProj;
        if (existingProj) {
          updatedProject = comicManager.applyStoryboardToProject(ownerId, existingProj.id, {
            scenePrompt: outScene,
            outfitPrompt: outOutfit,
            panels: outPanels,
            storyText,
            keepOutputs: false,
          });
        }
        json(res, 200, {
          ok: true,
          scene: outScene,
          outfit: outOutfit,
          panels: updatedProject ? updatedProject.panels : outPanels,
          ...(updatedProject ? { project: updatedProject } : {}),
          modelUsed,
          elapsedMs,
          closedCleanly,
        });
        return true;
      }

      const comicProjMatch = route.match(/^\/api\/collab\/comfy\/comic\/projects\/([^/]+)(?:\/(render-panel|render-all))?$/);
      if (comicProjMatch) {
        const pid = decodeURIComponent(comicProjMatch[1]);
        const subAct = comicProjMatch[2] || '';
        if (!subAct && req.method === 'DELETE') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          comicManager.deleteProject(ownerId, pid);
          json(res, 200, { ok: true, ...comicManager.getState(ownerId) });
          return true;
        }
        if ((subAct === 'render-panel' || subAct === 'render-all') && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const input = await body(req, 64 * 1024).catch(() => ({}));
          const project = comicManager.findProject(ownerId, pid);
          if (!project) { json(res, 404, { ok: false, error: '漫画项目不存在' }); return true; }

          const wf = (project.workflowId ? findOwnerWorkflow(ownerId, project.workflowId) : null)
            || workflows.find((w) => String(w.ownerId) === String(ownerId) && w.kind !== 'video')
            || null;
          if (!wf) { json(res, 400, { ok: false, error: '请先新建或绑定一个生图工作流后再渲染漫画' }); return true; }
          if (wf.kind === 'video') { json(res, 400, { ok: false, error: '漫画渲染需绑定生图工作流，当前绑定的是视频工作流' }); return true; }

          const ownerChars = comicManager.getState(ownerId).characters;
          let allChars = deriveWorkflowComicCharacters(wf, ownerChars);
          // 2026-12-22 第二轮评审 P1-2：漫画分镜在 composeComicPanelPrompt() 阶段就会注入角色触发词，
          // 等到运行选择器再过滤 LoRA 已经晚了——节点拦住了、触发词留下了。
          // 这里在组装提示词之前先做家族兼容性判断，把不兼容的角色从角色表里剔除（用户手写内容不受影响）。
          // 第三轮评审 P1-2：① 不再限定 preset——raw 工作流只要家族可识别就同样处理（识别不出为 unknown 时不拦）；
          // ② 不整个删掉角色：保留外观描述与负向词，只清空 loraName / triggerWords，这样 LoRA 与自动触发词都不进，
          //    用户手写内容与角色外观信息不受影响；③ 不兼容记录随分镜任务入队，用户能看到跳过原因。
          if (allChars.length) {
            const charLoraProbe = allChars
              .filter((ch) => String(ch?.loraName || '').trim())
              .map((ch) => ({ name: String(ch.loraName).trim(), enabled: true, category: 'character', activationMode: 'always' }));
            const fam = filterLorasByWorkflowFamily({ loras: charLoraProbe, workflow: wf, dataDir, comfyDir: config.comfyDir, extraModelsDir: config.comfyModelsDir });
            if (fam.familyMismatch.length) {
              const bad = new Map(fam.familyMismatch.map((m) => [m.name.toLowerCase(), m]));
              allChars = allChars.map((ch) => {
                const key = String(ch?.loraName || '').trim().toLowerCase();
                if (!bad.has(key)) return ch;
                return { ...ch, loraName: '', triggerWords: '', familyMismatch: bad.get(key) };
              });
            }
          }

          const preparePanelRun = (panel, { fastDraft = false, refine = false } = {}) => {
            // Auto-detect mentioned synced/manual character LoRAs if panel has no explicit characterIds
            let effectivePanel = panel;
            if (!Array.isArray(panel.characterIds) || panel.characterIds.length === 0) {
              const autoMatched = matchMentionedCharacters(
                [panel.actionPrompt, panel.speaker, panel.dialogue].filter(Boolean).join(' '),
                allChars,
              );
              if (autoMatched.length) {
                effectivePanel = { ...panel, characterIds: autoMatched.map((c) => c.id) };
              }
            }
            const composed = composeComicPanelPrompt({
              project,
              panel: effectivePanel,
              characters: allChars,
              fallbackNegative: String(wf.params?.negative || ''),
            });
            const lorasOverride = wf.mode === 'preset'
              ? buildPanelLoras(wf.loras || [], composed.activeCharacters, allChars)
              : null;
            const reconciledNeg = reconcileNegativeWithPrompt({
              existingNegative: composed.negative,
              polishedNegative: '',
              positive: composed.positive,
              overwriteNegative: false,
            });
            const overrides = {
              positive: composed.positive,
              ...(reconciledNeg ? { negative: reconciledNeg } : {}),
            };
            let effDraft = Boolean(fastDraft);
            if (refine && panel.seed != null && Number.isFinite(Number(panel.seed))) {
              overrides.seed = Number(panel.seed);
              effDraft = false;
              if (wf.mode === 'preset') {
                if (panel.draftMode) {
                  overrides.hiresEnabled = true;
                } else {
                  const wasHires = typeof panel.hiresEnabled === 'boolean'
                    ? panel.hiresEnabled
                    : Boolean(wf.params?.hiresEnabled);
                  if (!wasHires) {
                    overrides.hiresEnabled = true;
                    overrides.hiresSteps = Math.max(8, Number(wf.params?.hiresSteps || 8));
                    overrides.hiresDenoise = Math.max(0.35, Number(wf.params?.hiresDenoise || 0.35));
                  } else {
                    const prevSteps = Math.max(Number(wf.params?.steps || 12), Number(panel.steps || 0));
                    const prevHiresSteps = Math.max(Number(wf.params?.hiresSteps || 8), Number(panel.hiresSteps || 0));
                    const prevHiresDenoise = Math.max(Number(wf.params?.hiresDenoise || 0.35), Number(panel.hiresDenoise || 0));
                    overrides.steps = Math.min(40, prevSteps + 4);
                    overrides.hiresEnabled = true;
                    overrides.hiresSteps = Math.min(24, prevHiresSteps + 4);
                    overrides.hiresDenoise = Math.round(Math.min(0.55, Math.max(0.42, prevHiresDenoise + 0.08)) * 100) / 100;
                  }
                }
              }
            } else if (panel.seed != null && Number.isFinite(Number(panel.seed)) && input?.keepSeed === true) {
              overrides.seed = Number(panel.seed);
            }
            // 第四轮评审 P1-1：只记录「当前分镜实际出场」的不兼容角色（composed.activeCharacters 里被清空 loraName 的那些），
            // 单格与批量共用这一份，批量入口不再传全局记录（否则未出场的角色也会被误报为已跳过）。
            const panelMismatch = (composed.activeCharacters || [])
              .filter((ch) => ch && ch.familyMismatch && !String(ch.loraName || '').trim())
              .map((ch) => ({ name: ch.familyMismatch.name, family: ch.familyMismatch.family, workflowFamily: ch.familyMismatch.workflowFamily, label: ch.aliases || ch.name || ch.familyMismatch.name }));
            return { overrides, lorasOverride, fastDraft: effDraft, priorFamilyMismatch: panelMismatch };
          };

          if (subAct === 'render-panel') {
            const panelId = String(input?.panelId || '').trim();
            const panel = (project.panels || []).find((p) => p.id === panelId);
            if (!panel) { json(res, 404, { ok: false, error: '未找到指定分镜格' }); return true; }
            const cfgRun = preparePanelRun(panel, {
              fastDraft: input?.fastDraft === true,
              refine: input?.refine === true,
            });
            const job = await enqueueJob(ownerId, wf.id, {
              ...cfgRun,
              batchCount: 1,
              confirmStartComfy: input?.confirmStartComfy === true,
              allowAutoStart: true,
              comicMeta: { projectId: project.id, panelId: panel.id, panelIndex: panel.index },
            });
            json(res, 202, {
              ok: true,
              job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }),
              project: comicManager.findProject(ownerId, pid),
            });
            return true;
          }

          const onlyMissing = input?.onlyMissing === true;
          const skipAnchorP1 = Boolean(project.useAnchorAsPanel1 && project.anchorImageFilename && input?.includeAnchorPanel !== true);
          const targetPanels = (project.panels || []).filter((p, idx) => {
            if (skipAnchorP1 && idx === 0 && p.outputFilename === project.anchorImageFilename) return false;
            return !onlyMissing || !p.outputFilename;
          });
          if (!targetPanels.length) {
            json(res, 200, { ok: true, jobs: [], project });
            return true;
          }
          const queuedJobs = [];
          for (let k = 0; k < targetPanels.length; k += 1) {
            const pan = targetPanels[k];
            const cfgRun = preparePanelRun(pan, { fastDraft: input?.fastDraft === true, refine: false });
            const job = await enqueueJob(ownerId, wf.id, {
              ...cfgRun,
              batchCount: 1,
              confirmStartComfy: k === 0 && input?.confirmStartComfy === true,
              allowAutoStart: true,
              comicMeta: { projectId: project.id, panelId: pan.id, panelIndex: pan.index },
            });
            queuedJobs.push(sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }));
          }
          json(res, 202, {
            ok: true,
            jobs: queuedJobs,
            project: comicManager.findProject(ownerId, pid),
          });
          return true;
        }
      }

      if (route === '/api/collab/comfy/jobs' && req.method === 'GET') {
        const list = listOwnerJobsForViewer(ownerId, { isLocal, limit: 200 });
        json(res, 200, { ok: true, jobs: list });
        return true;
      }

      const jobMatch = route.match(/^\/api\/collab\/comfy\/jobs\/([^/]+)(?:\/(cancel|events))?$/);
      if (jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        const sub = jobMatch[2] || '';
        const job = findOwnerJob(ownerId, jobId);
        if (!job) { json(res, 404, { ok: false, error: '任务不存在' }); return true; }
        if (!sub && req.method === 'GET') {
          json(res, 200, { ok: true, job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) });
          return true;
        }
        if (sub === 'cancel' && req.method === 'POST') {
          const auth = authorizeComfyAccess({ isLocal, actionType: 'run_gpu', source: 'http' });
          if (!auth.ok) { json(res, auth.status, { ok: false, error: auth.error }); return true; }
          const updated = await cancelJob(ownerId, jobId);
          json(res, 200, { ok: true, job: sanitizeJobForViewer(updated, { isLocal, comfyDir: config.comfyDir }) });
          return true;
        }
        if (sub === 'events' && req.method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-store',
            connection: 'keep-alive',
          });
          res.write(`event: snapshot\ndata: ${JSON.stringify({ job: sanitizeJobForViewer(job, { isLocal, comfyDir: config.comfyDir }) })}\n\n`);
          if (['completed', 'failed', 'cancelled'].includes(job.status)) {
            res.end();
            return true;
          }
          if (!jobSubscribers.has(jobId)) jobSubscribers.set(jobId, new Set());
          const subs = jobSubscribers.get(jobId);
          const cleanup = () => {
            clearInterval(ping);
            subs.delete(subEntry);
            if (!subs.size && jobSubscribers.get(jobId) === subs) jobSubscribers.delete(jobId);
            res.off?.('close', cleanup);
            res.off?.('error', cleanup);
            if (!res.once) req.off?.('close', cleanup);
          };
          const subEntry = { res, isLocal: Boolean(isLocal), cleanup };
          subs.add(subEntry);
          const ping = setInterval(() => {
            try { res.write(': ping\n\n'); } catch { cleanup(); }
          }, 15000);
          ping.unref?.();
          if (res.once) {
            res.once('close', cleanup);
            res.once('error', cleanup);
          } else req.on?.('close', cleanup);
          if (res.destroyed || res.writableEnded) cleanup();
          return true;
        }
      }

      if (route === '/api/collab/comfy/outputs/trash' && req.method === 'GET') {
        json(res, 200, { ok: true, items: listTrashedOutputs(ownerId, { limit: 80 }) });
        return true;
      }
      if (route === '/api/collab/comfy/outputs/trash' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status || 403, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024).catch(() => ({}));
        const list = Array.isArray(input?.filenames) ? input.filenames : (input?.filename ? [input.filename] : []);
        json(res, 200, trashOutputs(ownerId, list, { reason: String(input?.reason || 'manual_trash') }));
        return true;
      }
      if (route === '/api/collab/comfy/outputs/restore' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status || 403, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024).catch(() => ({}));
        const list = Array.isArray(input?.filenames) ? input.filenames : (input?.filename ? [input.filename] : []);
        json(res, 200, restoreOutputs(ownerId, list));
        return true;
      }
      if (route === '/api/collab/comfy/outputs/export' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status || 403, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 128 * 1024).catch(() => ({}));
        const rawList = Array.isArray(input?.filenames) ? input.filenames : (input?.filename ? [input.filename] : []);
        const uniqueNames = [...new Set(rawList.map((n) => String(n || '').trim()).filter(Boolean))].slice(0, 200);
        if (!uniqueNames.length) {
          json(res, 400, { ok: false, error: '请至少选择 1 个要下载的成品文件' });
          return true;
        }
        const rawTargetDir = typeof input?.targetDir === 'string' ? input.targetDir.trim() : '';
        let exportDir;
        try {
          exportDir = resolveOwnerExportDir(rawTargetDir);
          fs.mkdirSync(exportDir, { recursive: true });
        } catch (err) {
          json(res, err?.status || 400, { ok: false, error: err?.message || '无法访问目标下载目录' });
          return true;
        }
        if (rawTargetDir && input?.rememberDir !== false) {
          config.exportDir = exportDir;
          saveConfig();
        }
        const ownerSlug = safeOwnerSlug(ownerId);
        const ownerOutDir = path.join(outputsRoot, ownerSlug);
        const outReal = fs.existsSync(ownerOutDir) ? fs.realpathSync(ownerOutDir) : '';
        const overwrite = input?.overwrite === true;
        if (!exportRecords[ownerSlug] || typeof exportRecords[ownerSlug] !== 'object') {
          exportRecords[ownerSlug] = {};
        }
        const ownerMap = exportRecords[ownerSlug];
        const exported = [];
        const skipped = [];
        const failed = [];
        for (const rawName of uniqueNames) {
          const cleanName = path.basename(rawName);
          if (!cleanName || cleanName !== rawName || !SAFE_OUTPUT_NAME_RE.test(cleanName)) {
            failed.push({ filename: rawName, error: '无效文件名' });
            continue;
          }
          if (!outReal) {
            failed.push({ filename: cleanName, error: '成品目录不存在' });
            continue;
          }
          const srcPath = path.join(ownerOutDir, cleanName);
          if (!fs.existsSync(srcPath)) {
            failed.push({ filename: cleanName, error: '成品文件不存在' });
            continue;
          }
          const srcReal = fs.realpathSync(srcPath);
          const relOut = path.relative(outReal, srcReal);
          if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
            failed.push({ filename: cleanName, error: '安全限制：路径越界' });
            continue;
          }
          const destPath = path.join(exportDir, cleanName);
          const existingRec = ownerMap[cleanName];
          const sameTargetOnDisk = fs.existsSync(destPath);
          const legacyRecOnDisk = !rawTargetDir && existingRec?.savedPath && fs.existsSync(existingRec.savedPath);
          const alreadyOnDisk = sameTargetOnDisk || legacyRecOnDisk;
          if (alreadyOnDisk && !overwrite) {
            const actualPath = sameTargetOnDisk ? destPath : existingRec.savedPath;
            ownerMap[cleanName] = {
              savedPath: actualPath,
              exportedAt: existingRec?.exportedAt || Date.now(),
              sizeBytes: fs.statSync(actualPath).size,
            };
            skipped.push({ filename: cleanName, savedPath: actualPath });
            continue;
          }
          try {
            fs.copyFileSync(srcReal, destPath);
            const st = fs.statSync(destPath);
            ownerMap[cleanName] = {
              savedPath: destPath,
              exportedAt: Date.now(),
              sizeBytes: st.size,
            };
            exported.push({ filename: cleanName, savedPath: destPath, sizeBytes: st.size });
          } catch (err) {
            failed.push({ filename: cleanName, error: err?.message || '保存失败' });
          }
        }
        saveExportRecords();
        json(res, 200, {
          ok: true,
          exportDir,
          exported,
          skipped,
          failed,
          exportedOutputs: await getVerifiedExportMap(ownerId, { isLocal }),
        });
        return true;
      }

      if (route === '/api/collab/comfy/outputs/open-export-dir' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status || 403, { ok: false, error: auth.error }); return true; }
        const exportDir = resolveOwnerExportDir();
        fs.mkdirSync(exportDir, { recursive: true });
        try {
          if (process.platform === 'win32') {
            spawn('explorer.exe', [exportDir], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
          } else if (process.platform === 'darwin') {
            spawn('open', [exportDir], { detached: true, stdio: 'ignore' }).unref();
          } else {
            spawn('xdg-open', [exportDir], { detached: true, stdio: 'ignore' }).unref();
          }
        } catch {}
        json(res, 200, { ok: true, exportDir });
        return true;
      }

      if (route === '/api/collab/comfy/outputs/delete' && req.method === 'POST') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status || 403, { ok: false, error: auth.error }); return true; }
        const input = await body(req, 64 * 1024).catch(() => ({}));
        const result = deleteOwnerOutputs(ownerId, input?.filenames, { isLocal });
        json(res, 200, result);
        return true;
      }

      const outMatch = route.match(/^\/api\/collab\/comfy\/outputs\/([^/]+)$/);
      if (outMatch && req.method === 'DELETE') {
        const auth = authorizeComfyAccess({ isLocal, actionType: 'mutate_workflow', source: 'http' });
        if (!auth.ok) { json(res, auth.status || 403, { ok: false, error: auth.error }); return true; }
        let filename = '';
        try {
          filename = decodeURIComponent(outMatch[1]);
        } catch {
          json(res, 400, { ok: false, error: '无效的输出文件名' });
          return true;
        }
        const result = deleteOwnerOutputs(ownerId, [filename], { isLocal });
        json(res, 200, result);
        return true;
      }
      if (outMatch && req.method === 'GET') {
        let filename = '';
        try {
          filename = decodeURIComponent(outMatch[1]);
        } catch {
          json(res, 400, { ok: false, error: '无效的输出文件名' });
          return true;
        }
        if (!SAFE_OUTPUT_NAME_RE.test(filename)) {
          json(res, 400, { ok: false, error: '无效的输出文件名' });
          return true;
        }
        const ownerDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
        const filePath = path.join(ownerDir, filename);
        if (!fs.existsSync(filePath)) {
          json(res, 404, { ok: false, error: '输出文件不存在' });
          return true;
        }
        const fd = await fs.promises.open(filePath, 'r');
        let st, head;
        try {
          st = await fd.stat();
          head = Buffer.alloc(Math.min(32, st.size));
          await fd.read(head, 0, head.length, 0);
        } finally {
          await fd.close();
        }
        const magic = detectMediaMagic(head);
        const contentType = magic ? magic.mime : 'application/octet-stream';
        const rangeHdr = String(req.headers?.range || '').trim();
        if (rangeHdr) {
          const m = rangeHdr.match(/^bytes=(\d*)-(\d*)$/);
          if (!m) {
            res.writeHead(416, { 'content-range': `bytes */${st.size}` });
            res.end();
            return true;
          }
          const start = m[1] ? Math.min(st.size - 1, Number(m[1])) : Math.max(0, st.size - Number(m[2] || 0));
          const end = m[2] ? Math.min(st.size - 1, Number(m[2])) : st.size - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
            res.writeHead(416, { 'content-range': `bytes */${st.size}` });
            res.end();
            return true;
          }
          res.writeHead(206, {
            'content-type': contentType,
            'content-length': end - start + 1,
            'content-range': `bytes ${start}-${end}/${st.size}`,
            'accept-ranges': 'bytes',
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, max-age=3600',
          });
          const rangeStream = fs.createReadStream(filePath, { start, end });
          res.once('close', () => { if (!res.writableEnded) rangeStream.destroy(); });
          rangeStream.on('error', () => { if (!res.destroyed) res.destroy(); }).pipe(res);
          return true;
        }
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': st.size,
          'accept-ranges': 'bytes',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',
        });
        const fullStream = fs.createReadStream(filePath);
        res.once('close', () => { if (!res.writableEnded) fullStream.destroy(); });
        fullStream.on('error', () => { if (!res.destroyed) res.destroy(); }).pipe(res);
        return true;
      }

      if (await extensionHost.handleRoute({ req, res, url, route, ownerId, isLocal, json, body })) {
        return true;
      }

      json(res, 404, { ok: false, error: '未知 ComfyUI 创作台接口' });
      return true;
    } catch (err) {
      const msg = isLocal ? (err?.message || String(err)) : redactHostPathsAndSecrets(err?.message || String(err), config.comfyDir);
      const errValidation = err?.validation
        ? (isLocal ? err.validation : redactDeep(err.validation, config.comfyDir))
        : null;
      json(res, err?.status || 400, {
        ok: false,
        error: msg,
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.needsStartConfirm ? { needsStartConfirm: true } : {}),
        ...(errValidation ? { validation: errValidation } : {}),
      });
      return true;
    }
  }

  let directorRuns = readJsonSafe(directorRunsFile, []);
  if (!Array.isArray(directorRuns)) directorRuns = [];
  let repairedDirectorRuns = false;
  for (const r of directorRuns) {
    if (!r || typeof r !== 'object') continue;
    const shotsArr = Array.isArray(r.shots) ? r.shots : [];
    for (const s of shotsArr) {
      if (s && s.status === 'running') {
        s.status = s.filename ? 'completed' : 'failed';
        repairedDirectorRuns = true;
      }
    }
    if (['running_keyframes', 'running_video'].includes(r.status)) {
      const doneCnt = shotsArr.filter((s) => s && s.filename).length;
      r.status = doneCnt >= 2 ? 'awaiting_review' : 'failed';
      if (r.status === 'awaiting_review') r.error = '';
      repairedDirectorRuns = true;
    }
  }
  if (repairedDirectorRuns) atomicWriteJson(directorRunsFile, directorRuns.slice(-16));

  function saveDirectorRuns() {
    if (disposed) return;
    if (directorRuns.length > 16) directorRuns = directorRuns.slice(-16);
    atomicWriteJson(directorRunsFile, directorRuns);
  }
  function cloneDirectorRun(run) {
    if (!run) return null;
    return {
      id: run.id,
      mode: run.mode,
      status: run.status,
      summary: run.summary || '',
      outfitAnchor: run.outfitAnchor || '',
      sceneAnchor: run.sceneAnchor || '',
      length: run.length,
      baseSeed: run.baseSeed,
      imageWorkflowId: run.imageWorkflowId || '',
      videoWorkflowId: run.videoWorkflowId || '',
      videoJobId: run.videoJobId || '',
      error: run.error || '',
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      shots: (run.shots || []).map((s) => ({ ...s })),
      transitions: (run.transitions || []).map((t) => ({ ...t })),
    };
  }
  function listOwnerDirectorRuns(ownerId) {
    return directorRuns
      .filter((r) => String(r.ownerId) === String(ownerId))
      .slice(-5)
      .reverse()
      .map(cloneDirectorRun);
  }

  /**
   * Launch an AI Director multi-keyframe -> video bridge pipeline asynchronously from a confirmed
   * ```comfy-action``` card (used by the Collab Assistant channel so HTTP confirm returns immediately).
   */
  function startDirectorLongVideoFromAction(ownerId, {
    room = null,
    directorLongVideo = null,
    isLocal = false,
    confirmStartComfy = false,
  } = {}) {
    if (!isLocal) {
      return { ok: false, status: 403, error: '仅宿主机本地环境支持执行 AI 导演长视频流水线' };
    }
    const cfgDir = directorLongVideo && typeof directorLongVideo === 'object' ? directorLongVideo : null;
    const rawTransitions = Array.isArray(cfgDir?.transitions) ? cfgDir.transitions : [];
    const rawKfsAll = Array.isArray(cfgDir?.keyframes) ? cfgDir.keyframes.slice(0, 12) : [];
    const shootingStyle = ['single_take', 'multicam_cut', 'bridge'].includes(cfgDir?.shootingStyle)
      ? cfgDir.shootingStyle
      : (rawKfsAll.length === 1 && rawTransitions.length >= 1 ? 'single_take' : 'bridge');
    const rawKfs = shootingStyle === 'single_take' ? rawKfsAll.slice(0, 1) : rawKfsAll;
    if (shootingStyle === 'single_take') {
      if (rawKfs.length < 1) {
        return { ok: false, status: 400, error: '一镜到底长视频至少需要 1 张起手图或起手提示词' };
      }
    } else if (rawKfs.length < 2) {
      return { ok: false, status: 400, error: '分镜长视频至少需要 2 张关键帧' };
    }
    const mode = cfgDir.mode === 'keyframes_only' ? 'keyframes_only' : 'full_auto';
    const boundIds = room ? roomWorkflowIds(room) : [];
    const ownerWfs = workflows.filter((w) => String(w.ownerId) === String(ownerId));
    const scopedWfs = boundIds.length ? ownerWfs.filter((w) => boundIds.includes(w.id)) : ownerWfs;

    const pickWf = (explicitId, targetKind) => {
      const cleanId = String(explicitId || '').trim();
      if (cleanId) {
        if (boundIds.length && !boundIds.includes(cleanId)) return { ok: false, error: `工作流 ${cleanId} 未绑定到当前创作室` };
        const found = findOwnerWorkflow(ownerId, cleanId);
        if (!found) return { ok: false, error: `未找到工作流 ${cleanId}` };
        return { ok: true, wf: found };
      }
      const found = scopedWfs.find((w) => w.kind === targetKind);
      if (!found) return { ok: false, error: `当前创作室未绑定${targetKind === 'video' ? '视频' : '生图'}工作流` };
      return { ok: true, wf: found };
    };

    const needsImageGen = rawKfs.some((k) => !String(k?.imageFilename || k?.image || '').trim());
    let imgWf = null;
    if (needsImageGen) {
      const p = pickWf(cfgDir.imageWorkflowId, 'image');
      if (!p.ok) return { ok: false, status: 400, error: p.error };
      imgWf = p.wf;
    } else {
      const pOpt = pickWf(cfgDir.imageWorkflowId, 'image');
      if (pOpt.ok) imgWf = pOpt.wf;
    }
    let vidWf = null;
    if (mode === 'full_auto') {
      const p = pickWf(cfgDir.videoWorkflowId, 'video');
      if (!p.ok) return { ok: false, status: 400, error: p.error };
      vidWf = p.wf;
    } else {
      const pOpt = pickWf(cfgDir.videoWorkflowId, 'video');
      if (pOpt.ok) vidWf = pOpt.wf;
    }

    const effAutoStart = Boolean(confirmStartComfy || config.autoStartComfy === true);
    const directorRunId = uid('cdir');
    // Shared baseSeed keeps character face, outfit, and room lighting far more consistent across all keyframes!
    const baseSeed = (Number.isFinite(Number(cfgDir.baseSeed)) && Number(cfgDir.baseSeed) > 0)
      ? Math.round(Number(cfgDir.baseSeed))
      : (Math.floor(Math.random() * 2147483646) + 1);
    const effLen = Number.isFinite(Number(cfgDir.length)) && Number(cfgDir.length) >= 9
      ? Math.max(9, Math.min(161, Math.round((Number(cfgDir.length) - 1) / 4) * 4 + 1))
      : 49;
    const anatomyGuard = cfgDir.anatomyGuard !== false;
    const autoRefineKeyframes = cfgDir.autoRefineKeyframes === true;

    const plannedTransCount = shootingStyle === 'single_take'
      ? Math.max(1, Math.min(12, rawTransitions.length || Number(cfgDir.segmentCount) || 4))
      : (shootingStyle === 'multicam_cut' ? rawKfs.length : Math.max(1, rawKfs.length - 1));

    const runRec = {
      id: directorRunId,
      ownerId: String(ownerId),
      mode,
      shootingStyle,
      status: needsImageGen ? 'running_keyframes' : 'running_video',
      summary: String(cfgDir.summary || '').trim().slice(0, 200),
      outfitAnchor: String(cfgDir.outfitAnchor || '').trim().slice(0, 400),
      sceneAnchor: String(cfgDir.sceneAnchor || '').trim().slice(0, 300),
      length: effLen,
      baseSeed,
      anatomyGuard,
      autoRefineKeyframes,
      imageWorkflowId: imgWf?.id || '',
      videoWorkflowId: vidWf?.id || '',
      videoJobId: '',
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      shots: rawKfs.map((kf, idx) => {
        const existingImg = String(kf?.imageFilename || kf?.image || '').trim();
        const tr = rawTransitions[idx] || {};
        return {
          index: idx + 1,
          prompt: String(kf?.prompt || '').trim(),
          negative: String(kf?.negative || '').trim(),
          hardCut: shootingStyle === 'multicam_cut' ? true : Boolean(kf?.hardCut === true || tr?.hardCut === true),
          status: existingImg ? 'completed' : 'pending',
          jobId: '',
          filename: existingImg,
          url: existingImg ? `/api/collab/comfy/outputs/${encodeURIComponent(existingImg)}` : '',
          seed: Number.isFinite(Number(kf?.seed)) && Number(kf?.seed) >= 0 ? Math.round(Number(kf.seed)) : baseSeed,
          error: '',
        };
      }),
      transitions: Array.from({ length: plannedTransCount }, (_, idx) => {
        const tr = rawTransitions[idx];
        return {
          prompt: typeof tr === 'string' ? tr.trim() : String(tr?.prompt || '').trim(),
          hardCut: shootingStyle === 'multicam_cut'
            ? true
            : (shootingStyle === 'single_take' ? false : Boolean((typeof tr === 'object' && tr?.hardCut === true) || rawKfs[idx]?.hardCut === true)),
        };
      }),
    };
    directorRuns.push(runRec);
    if (directorRuns.length > 16) directorRuns.splice(0, directorRuns.length - 16);
    saveDirectorRuns();

    const promise = (async () => {
      const resolvedKeyframes = [];
      for (let i = 0; i < rawKfs.length; i += 1) {
        if (disposed) {
          runRec.status = 'failed';
          runRec.error = '服务正在关闭';
          runRec.updatedAt = Date.now();
          return { ok: false, error: '服务正在关闭' };
        }
        const kf = rawKfs[i] || {};
        const shot = runRec.shots[i];
        const existingImg = String(kf.imageFilename || kf.image || '').trim();
        const tr = rawTransitions[i] || {};
        const isHardCut = shootingStyle === 'multicam_cut'
          ? true
          : Boolean(kf.hardCut === true || tr.hardCut === true);
        if (existingImg) {
          shot.status = 'completed';
          shot.filename = existingImg;
          shot.url = `/api/collab/comfy/outputs/${encodeURIComponent(existingImg)}`;
          resolvedKeyframes.push({ image: existingImg, hardCut: isHardCut });
          continue;
        }
        const kfPrompt = String(kf.prompt || '').trim();
        if (!kfPrompt) {
          shot.status = 'failed';
          shot.error = `第 ${i + 1} 张关键帧缺少 prompt`;
          runRec.status = 'failed';
          runRec.error = shot.error;
          runRec.updatedAt = Date.now();
          return { ok: false, error: shot.error };
        }
        shot.status = 'running';
        runRec.updatedAt = Date.now();
        const shotSeed = (Number.isFinite(Number(kf.seed)) && Number(kf.seed) >= 0)
          ? Math.round(Number(kf.seed))
          : baseSeed;
        const rawKfNeg = (typeof kf.negative === 'string' && kf.negative.trim())
          ? kf.negative.trim()
          : String(imgWf.params?.negative || '');
        const guardedKfNeg = anatomyGuard
          ? appendAnatomyGuardTags(rawKfNeg, { isVideo: false })
          : rawKfNeg;
        const kfJob = await enqueueJob(ownerId, imgWf.id, {
          overrides: {
            positive: kfPrompt,
            ...(guardedKfNeg ? { negative: guardedKfNeg } : {}),
            ...(autoRefineKeyframes ? { hiresEnabled: true, hiresScale: 1.25, hiresSteps: 6, hiresDenoise: 0.36 } : {}),
            seed: shotSeed,
          },
          confirmStartComfy: effAutoStart,
          allowAutoStart: true,
        });
        shot.jobId = kfJob.id;
        runRec.updatedAt = Date.now();
        const kfDone = await waitForJob(ownerId, kfJob.id, { timeoutMs: 240000 });
        const firstOut = (kfDone.outputs || []).find((o) => o && o.kind === 'image');
        if (kfDone.status !== 'completed' || !firstOut?.filename) {
          shot.status = 'failed';
          shot.error = kfDone.error || kfDone.status || '生成失败';
          runRec.status = 'failed';
          runRec.error = `第 ${i + 1} 张分镜关键帧生成失败（${shot.error}）`;
          runRec.updatedAt = Date.now();
          return { ok: false, error: runRec.error };
        }
        shot.status = 'completed';
        shot.filename = firstOut.filename;
        shot.url = firstOut.url;
        shot.seed = firstOut.seed ?? shotSeed;
        runRec.updatedAt = Date.now();
        saveDirectorRuns();
        resolvedKeyframes.push({ image: firstOut.filename, hardCut: isHardCut });
      }
      if (mode === 'keyframes_only') {
        runRec.status = 'awaiting_review';
        runRec.updatedAt = Date.now();
        saveDirectorRuns();
        return { ok: true, mode, shootingStyle, keyframeCount: resolvedKeyframes.length, keyframes: resolvedKeyframes };
      }
      const segPrompts = runRec.transitions.map((t) => String(t?.prompt || '').trim());
      const vidOverrides = {
        length: effLen,
        shootingStyle,
        ...(anatomyGuard ? { negative: appendAnatomyGuardTags(vidWf.params?.negative || '', { isVideo: true }) } : {}),
      };
      runRec.status = 'running_video';
      runRec.updatedAt = Date.now();
      let vidJob;
      if (shootingStyle === 'single_take') {
        const anchorFilename = resolvedKeyframes[0]?.image || '';
        const relaySegs = Math.max(1, Math.min(12, segPrompts.length || 4));
        vidJob = await enqueueJob(ownerId, vidWf.id, {
          overrides: {
            ...vidOverrides,
            inputImage: anchorFilename,
            endImage: '',
            videoSegments: relaySegs,
          },
          videoSegments: relaySegs,
          videoSegmentPrompts: segPrompts,
          confirmStartComfy: effAutoStart,
          allowAutoStart: true,
        });
      } else {
        vidJob = await enqueueJob(ownerId, vidWf.id, {
          overrides: vidOverrides,
          videoKeyframes: resolvedKeyframes,
          videoSegmentPrompts: segPrompts,
          confirmStartComfy: effAutoStart,
          allowAutoStart: true,
        });
      }
      runRec.videoJobId = vidJob.id;
      runRec.updatedAt = Date.now();
      saveDirectorRuns();
      const segCntForTimeout = shootingStyle === 'single_take'
        ? Math.max(1, segPrompts.length)
        : (shootingStyle === 'multicam_cut' ? resolvedKeyframes.length : Math.max(1, resolvedKeyframes.length - 1));
      const vidTimeoutMs = Math.max(3600000, segCntForTimeout * 900000);
      void waitForJob(ownerId, vidJob.id, { timeoutMs: vidTimeoutMs }).then((vd) => {
        if (vd?.status === 'completed') {
          runRec.status = 'completed';
          runRec.error = '';
        } else if (vd?.status === 'running' || vd?.status === 'queued') {
          runRec.status = 'running_video';
          runRec.error = '';
        } else {
          runRec.status = 'failed';
          runRec.error = vd?.error || vd?.status || '';
        }
        runRec.updatedAt = Date.now();
        saveDirectorRuns();
      }).catch(() => {});
      return { ok: true, mode, shootingStyle, keyframeCount: resolvedKeyframes.length, videoJobId: vidJob.id };
    })().catch((err) => {
      runRec.status = 'failed';
      runRec.error = err?.message || 'AI 导演流水线执行失败';
      runRec.updatedAt = Date.now();
      return { ok: false, error: runRec.error };
    });

    return {
      ok: true,
      directorRunId,
      mode,
      keyframeCount: rawKfs.length,
      imageWorkflowId: imgWf?.id || '',
      videoWorkflowId: vidWf?.id || '',
      directorRun: cloneDirectorRun(runRec),
      promise,
    };
  }

  async function enqueueWideOutpaintJob(ownerId, wfId, { filename = '', sourceFilePath = '', prompt = '', negative = '' } = {}) {
    const ownerOutDir = path.join(outputsRoot, safeOwnerSlug(ownerId));
    let cleanName = path.basename(String(filename || '').trim());
    let srcReal = '';
    if (sourceFilePath && fs.existsSync(sourceFilePath)) {
      srcReal = fs.realpathSync(sourceFilePath);
      if (!cleanName) cleanName = path.basename(srcReal);
    } else {
      if (!cleanName || !SAFE_OUTPUT_NAME_RE.test(cleanName) || !fs.existsSync(path.join(ownerOutDir, cleanName))) {
        const ownerJobs = jobs
          .filter((j) => j && String(j.ownerId) === String(ownerId) && j.status === 'completed' && Array.isArray(j.outputs) && j.outputs.length)
          .sort((a, b) => Number(b.finishedAt || b.createdAt || 0) - Number(a.finishedAt || a.createdAt || 0));
        const picked = ownerJobs.find((j) => String(j.workflowId) === String(wfId) && j.outputs.some((o) => o?.kind === 'image' && o.filename))
          || ownerJobs.find((j) => j.outputs.some((o) => o?.kind === 'image' && o.filename));
        const imgOut = picked?.outputs?.slice().reverse().find((o) => o?.kind === 'image' && o.filename);
        cleanName = imgOut?.filename ? path.basename(imgOut.filename) : '';
      }
      if (!cleanName || !fs.existsSync(path.join(ownerOutDir, cleanName))) {
        throw new Error('找不到可供扩宽幅的成品图，请先生成一张图或指定成品文件名');
      }
      srcReal = fs.realpathSync(path.join(ownerOutDir, cleanName));
    }
    const env = await inspectEnvironment({ refreshObjectInfo: true });
    if (!env.health?.online) {
      if (config.comfyDir) {
        const st = await procMgr.ensureRunning(config.comfyDir, config.comfyUrl);
        if (!st?.ok) throw new Error(st?.error || '自动启动 ComfyUI 失败');
      } else {
        throw new Error('本地 ComfyUI 未启动');
      }
    }
    const wf = workflows.find((w) => w && String(w.ownerId) === String(ownerId) && w.id === String(wfId) && (w.kind || 'image') === 'image')
      || workflows.find((w) => w && String(w.ownerId) === String(ownerId) && (w.kind || 'image') === 'image');
    if (!wf) throw new Error('未找到可用的生图工作流');
    const srcJob = jobs.find((j) => j && String(j.ownerId) === String(ownerId) && (j.outputs || []).some((o) => o && o.filename === cleanName));
    const srcOut = srcJob?.outputs?.find((o) => o && o.filename === cleanName) || {};
    const effPrompt = String(prompt || '').trim() || srcOut.positive || '';
    const effNegative = String(negative || '').trim() || srcOut.negative || '';
    const workingWf = JSON.parse(JSON.stringify(wf));
    const loraSel = selectWorkflowLorasForExecution({
      workflow: workingWf,
      dataDir,
      comfyDir: config.comfyDir || detectDefaultComfyDir() || '',
      extraModelsDir: config.comfyModelsDir || '',
      promptTexts: [effPrompt || wf.params?.positive || ''],
    });
    workingWf.loras = loraSel.executionLoras || [];
    const compiled = compileWorkflowGraph(workingWf, env.inventory);
    const srcDims = probeImageDimensions(await fs.promises.readFile(srcReal));
    const comfyInputDir = path.join(config.comfyDir || detectDefaultComfyDir() || '', 'input');
    const jobId = uid('cjob');
    const tok = crypto.randomBytes(2).toString('hex');
    const stagedName = `agentchat_wide_src_${jobId}_${tok}${path.extname(cleanName) || '.png'}`;
    const stagedPath = path.join(comfyInputDir, stagedName);
    const built = buildImageWideOutpaintFromCompiled(compiled.graph, {
      imageFile: stagedName,
      srcWidth: srcDims?.width || 1344,
      srcHeight: srcDims?.height || 768,
      prompt: effPrompt,
      negative: effNegative,
      hasDifferentialDiffusion: Boolean(env.objectInfo && env.objectInfo.DifferentialDiffusion),
      prefix: `agentchat_wide_${jobId}`,
    });
    for (const node of Object.values(built.graph)) {
      const type = node.class_type;
      const field = type === 'UpscaleModelLoader' ? 'model_name'
        : (type === 'LoraLoaderModelOnly' || type === 'LoraLoader') ? 'lora_name' : '';
      if (field && node.inputs?.[field]) node.inputs[field] = liveModelName(env.objectInfo, type, field, node.inputs[field]);
    }
    const check = validateWorkflowGraph(built.graph, { allowUntrusted: false, inventory: env.inventory });
    if (!check.valid || !check.executable) throw new Error((check.errors || check.warnings || []).join('；') || '无缝扩宽幅校验失败');
    const job = {
      id: jobId,
      ownerId: String(ownerId),
      workflowId: wf.id,
      workflowName: `${wf.name} · ↔ 无缝扩宽幅`,
      kind: 'image',
      status: 'running',
      progress: { value: 0, max: 26, percent: 2, node: '1', nodeTitle: `准备 2-Pass 无缝扩宽幅 (${built.targetW}×${built.targetH})…` },
      previewDataUrl: '',
      attempt: 1,
      maxAttempts: 1,
      batchTotal: 1,
      batchCompleted: 0,
      batchCurrent: 1,
      fastDraft: false,
      completedNodes: [],
      currentSeed: built.seed,
      degradationHistory: [],
      outputs: [],
      error: '',
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: 0,
    };
    jobs.push(job);
    saveJobs();
    void (async () => {
      const startedAt = Date.now();
      try {
        fs.copyFileSync(srcReal, stagedPath);
        const cid = `ac_wide_${crypto.randomBytes(4).toString('hex')}`;
        const execRes = await env.client.executePromptWithWatch(built.graph, cid, {
          onNode: (evt) => {
            const nid = String((evt && typeof evt === 'object' ? evt.node : evt) || '');
            const title = built.graph[nid]?._meta?.title || nid;
            const pct = nid === built.pass2SamplerId ? 72 : (nid === built.pass1SamplerId ? 15 : (job.progress?.percent || 5));
            job.progress = { value: 0, max: nid === built.pass2SamplerId ? 8 : 18, percent: pct, node: nid, nodeTitle: title };
            emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
          },
          onProgress: ({ value, max, node }) => {
            const nid = String(node || job.progress?.node || '');
            let pct = 50;
            if (nid === built.pass1SamplerId && max > 0) pct = Math.min(68, Math.max(10, Math.round(10 + (value / max) * 58)));
            else if (nid === built.pass2SamplerId && max > 0) pct = Math.min(96, Math.max(72, Math.round(72 + (value / max) * 24)));
            job.progress = { value, max, percent: pct, node: nid, nodeTitle: built.graph[nid]?._meta?.title || job.progress?.nodeTitle || '无缝扩宽幅' };
            emitJobSse(job.id, 'job-progress', { progress: job.progress, attempt: 1, completedNodes: job.completedNodes });
          },
          timeoutMs: 10 * 60 * 1000,
        });
        const pickImg = (outputsObj) => {
          for (const nodeOut of Object.values(outputsObj || {})) {
            if (!nodeOut || !Array.isArray(nodeOut.images)) continue;
            const hit = nodeOut.images.find((r) => r && r.filename && /\.(png|jpg|jpeg|webp)$/i.test(r.filename));
            if (hit) return hit;
          }
          return null;
        };
        let outRef = pickImg(execRes?.executedOutputs);
        if (!outRef && execRes?.promptId && typeof env.client.getHistory === 'function') {
          const hist = await env.client.getHistory(execRes.promptId).catch(() => ({}));
          outRef = pickImg(hist?.[execRes.promptId]?.outputs);
        }
        if (!outRef) throw new Error('无缝扩宽幅完成但未返回图片');
        const outBuf = await env.client.fetchOutput({ filename: outRef.filename, subfolder: outRef.subfolder || '', type: outRef.type || 'output' });
        const outMagic = detectMediaMagic(outBuf);
        if (!outMagic || outMagic.kind !== 'image') throw new Error('无缝扩宽幅返回的不是合法图片');
        const finalName = `${job.id}-wide-1.${outMagic.ext}`;
        fs.writeFileSync(path.join(ownerOutDir, finalName), outBuf, { mode: 0o600 });
        job.outputs = [{
          filename: finalName,
          kind: 'image',
          mime: outMagic.mime,
          sizeBytes: outBuf.length,
          sha256: crypto.createHash('sha256').update(outBuf).digest('hex'),
          width: built.targetW,
          height: built.targetH,
          seed: srcOut.seed ?? built.seed,
          positive: effPrompt,
          negative: effNegative,
          enhanced: true,
          sourceFilename: cleanName,
          elapsedMs: Date.now() - startedAt,
          url: `/api/collab/comfy/outputs/${encodeURIComponent(finalName)}`,
        }];
        job.status = 'completed';
        job.batchCompleted = 1;
        job.progress = { value: 26, max: 26, percent: 100, node: '', nodeTitle: `无缝扩宽幅完成 (${built.targetW}×${built.targetH})` };
        job.finishedAt = Date.now();
        saveJobs();
        emitJobSse(job.id, 'job-complete', { status: 'completed', job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
      } catch (err) {
        job.status = 'failed';
        job.error = String(err?.message || '无缝扩宽幅失败');
        job.finishedAt = Date.now();
        saveJobs();
        emitJobSse(job.id, 'job-complete', { status: 'failed', error: job.error, job: sanitizeJobForViewer(job, { isLocal: true, comfyDir: config.comfyDir }) });
      } finally {
        try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch {}
      }
    })();
    return job;
  }

  return {
    handleDevice:deviceHub.handle,
    handleRoute,
    createCollabComfyTools,
    getRoomKnowledge: () => disposed || config.disabledStudioExtensions?.includes('local-knowledge') ? null : knowledgeHub,
    getLocalMcpHub: () => disposed || config.disabledStudioExtensions?.includes('local-mcp') ? null : mcpHub,
    startDirectorLongVideoFromAction,
    getCreativeWorkspaceDir,
    inspectEnvironment,
    findOwnerWorkflow,
    findOwnerJob,
    findJobByClientRequestId,
    syncWorkspaceMirror,
    buildCreativeContextSnapshot,
    applyComfyActionWithLock,
    restoreWorkflowWithLock,
    withWorkflowLock,
    createWorkflowFromPreset,
    importRawWorkflowJson,
    updateWorkflow,
    enqueueJob,
    enqueueWideOutpaintJob,
    cancelJob,
    waitForJob,
    reviewJobOutput,
    polishForStudio,
    listRecentCompletedJobs,
    trashOutputs,
    restoreOutputs,
    listTrashedOutputs,
    listLoraMetaForPlanner,
    getJobOutputAttachment,
    setJobReviewStatus,
    processManager,
    modelDownloader,
    promptPolisher,
    computeHub,
    dispose: () => {
      flushJobsSync();
      disposed = true;
      for (const stop of scanStops) stop();
      partSnapshot = null;
      runtimeQueue.length = 0;
      try { activeAbortController?.abort(); } catch {}
      for (const subs of jobSubscribers.values()) {
        for (const s of subs) { s.cleanup?.(); try { s.res?.end?.(); } catch {} }
      }
      jobSubscribers.clear();
      processManager.dispose();
      automationHub.dispose();
      characters.dispose();
      knowledgeHub.dispose();
      mcpHub.dispose().catch(() => {});
      computeHub.dispose().catch(() => {});
      promptPolisher.dispose().catch(() => {});
    },
    getActiveJobCount: () => (queueBusy ? 1 : 0) + runtimeQueue.length,
    getConfig: () => ({ ...config }),
  };
}
