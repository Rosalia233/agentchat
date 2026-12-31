/**
 * Curated Resumable ComfyUI Model Downloader (`src/comfy-studio/model-downloader.js`).
 *
 * Security & Integrity Guarantees (Dragon Mom Stage 1 P0 #2 & #3):
 * - Static allowlisted catalog lookup ONLY (`resolveCatalogDownloadSpecs`); zero arbitrary user/AI URLs.
 * - Dedicated `node:https` per-hop Agent (no proxy), manual redirects (max 5), HTTPS-only,
 *   no embedded credentials, DNS lookup validates ALL A/AAAA records (including IPv4-mapped IPv6),
 *   pins validated public IP in `lookup` while preserving TLS SNI & cert verification, and re-checks
 *   `socket.remoteAddress` before reading a single byte.
 * - Target path strictly confined under `<comfyDir>/models/<allowlistedSubdir>/<safeFilename>`
 *   with segment-by-segment `lstat`/`realpath` symlink/junction escape rejection.
 * - Strict `.agentchat.part` + `.agentchat.part.meta.json` resume: requires strong ETag + `If-Range`
 *   and HTTP `206` with exact `Content-Range` match; resets cleanly on `200`, mirror switch, or version drift.
 * - Pre-flight `statfs` disk space check, format validation (`.safetensors` / `.gguf`), and full
 *   streaming SHA-256 verification before atomic `rename` into `models/`.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { URL } from 'node:url';
import { resolveCatalogDownloadSpecs, resolveEnhancerDownloadSpecs } from './base-catalog.js';
import { isPathWithinRoot, resolvePrimaryModelsRoot } from './comfy-client.js';
import { resolvePolisherDownloadSpec } from './prompt-polisher.js';

const ALLOWLISTED_SUBDIRS = new Set([
  'checkpoints',
  'diffusion_models',
  'unet',
  'clip',
  'text_encoders',
  'vae',
  'loras',
  'upscale_models',
  'polisher',
]);
const SAFE_MODEL_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,180}\.(?:safetensors|gguf|ckpt|pt|sft)$/i;
const MIRROR_HOSTS = {
  'hf-mirror': 'https://hf-mirror.com',
  huggingface: 'https://huggingface.co',
};
const MAX_REDIRECTS = 5;
const DEFAULT_HEADROOM_BYTES = 256 * 1024 * 1024;
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const DEFAULT_PARALLEL_SEGMENTS = 6;
const DEFAULT_MIN_PARALLEL_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_DOWNLOADS = 3;

function waitRetryDelay(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('ABORTED'));
  const dur = Math.max(0, Number(ms) || 0);
  if (!dur) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, dur);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function canonicalCmp(p = '') {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function redactErrorText(msg = '') {
  return String(msg || '').replace(/[A-Za-z]:\\(?:[^\s"'`,;)\]}]+)/g, (m) => `[HOST_PATH]/${path.win32.basename(m)}`);
}

function isBlockedIpv4Octets(a, b, c, _d) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4+
  return false;
}

function parseIpv6ToHextets(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (!ip) return null;
  const pct = ip.indexOf('%');
  if (pct !== -1) ip = ip.slice(0, pct);

  // Convert embedded trailing IPv4 (e.g. ::ffff:127.0.0.1) into 2 hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = ip.slice(lastColon + 1);
    if (net.isIPv4(v4)) {
      const oct = v4.split('.').map(Number);
      const hi = ((oct[0] << 8) | oct[1]).toString(16);
      const lo = ((oct[2] << 8) | oct[3]).toString(16);
      ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
    } else {
      return null;
    }
  }

  const dblIdx = ip.indexOf('::');
  if (dblIdx !== -1 && ip.indexOf('::', dblIdx + 2) !== -1) return null;

  let left = [];
  let right = [];
  if (dblIdx !== -1) {
    const lStr = ip.slice(0, dblIdx);
    const rStr = ip.slice(dblIdx + 2);
    left = lStr ? lStr.split(':') : [];
    right = rStr ? rStr.split(':') : [];
    const fill = 8 - (left.length + right.length);
    if (fill < 1) return null;
    const zeros = new Array(fill).fill('0');
    const full = [...left, ...zeros, ...right];
    if (full.length !== 8) return null;
    const out = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
    return out.some((x) => x < 0) ? null : out;
  }

  const parts = ip.split(':');
  if (parts.length !== 8) return null;
  const out = parts.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  return out.some((x) => x < 0) ? null : out;
}

/**
 * Return true if an IP address is private, loopback, link-local, ULA, CGNAT, reserved,
 * IPv4-mapped/compatible IPv6 pointing to a blocked IPv4, or unparseable.
 */
export function isBlockedIpAddress(rawIp = '') {
  let clean = String(rawIp || '').trim();
  if (!clean) return true;
  if (clean.startsWith('[') && clean.endsWith(']')) clean = clean.slice(1, -1);
  const pct = clean.indexOf('%');
  if (pct !== -1) clean = clean.slice(0, pct);

  const kind = net.isIP(clean);
  if (kind === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return isBlockedIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (kind === 6) {
    const h = parseIpv6ToHextets(clean);
    if (!h) return true;
    const allZero = h.every((x) => x === 0);
    if (allZero) return true; // ::
    const isLoopback = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible IPv6 (::/96)
    const zeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (zeroPrefix5 && (h[5] === 0xffff || h[5] === 0)) {
      return isBlockedIpv4Octets(h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96 or 64:ff9b:1::/48 -> last 32 bits are IPv4
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return isBlockedIpv4Octets(h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff);
    }
    // 6to4 2002::/16
    if (h[0] === 0x2002) {
      return isBlockedIpv4Octets(h[1] >> 8, h[1] & 0xff, h[2] >> 8, h[2] & 0xff);
    }
    if ((h[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((h[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local
    if ((h[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo
    if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return true; // benchmarking
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard-only
    return false;
  }
  return true;
}

/**
 * Return true only for RFC 2544 benchmarking addresses (`198.18.0.0/15`) used as virtual
 * Fake-IP addresses by local Clash / Mihomo / V2Ray TUN proxy adapters.
 * Kept separate from `isBlockedIpAddress` so literal-IP URLs and non-domain sockets stay blocked.
 */
export function isTunFakeIpAddress(rawIp = '') {
  let clean = String(rawIp || '').trim();
  if (!clean) return false;
  if (clean.startsWith('[') && clean.endsWith(']')) clean = clean.slice(1, -1);
  const pct = clean.indexOf('%');
  if (pct !== -1) clean = clean.slice(0, pct);

  const kind = net.isIP(clean);
  if (kind === 4) {
    const parts = clean.split('.').map(Number);
    return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
  }
  if (kind === 6) {
    const h = parseIpv6ToHextets(clean);
    if (!h) return false;
    const zeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (zeroPrefix5 && (h[5] === 0xffff || h[5] === 0)) {
      const a = h[6] >> 8;
      const b = h[6] & 0xff;
      return a === 198 && (b === 18 || b === 19);
    }
  }
  return false;
}

/**
 * Inspect file magic/header to confirm downloaded model bytes are not HTML/error pages or truncated headers.
 */
export function validateModelFileFormat(filePath, filename = '') {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size < 16) {
    return { ok: false, error: '下载的模型文件为空或尺寸异常' };
  }
  const ext = path.extname(String(filename || filePath)).toLowerCase();
  const fd = fs.openSync(filePath, 'r');
  try {
    if (ext === '.safetensors' || ext === '.sft') {
      const head8 = Buffer.alloc(8);
      if (fs.readSync(fd, head8, 0, 8, 0) < 8) {
        return { ok: false, error: 'safetensors 文件头不完整' };
      }
      const headerLen = Number(head8.readBigUInt64LE(0));
      if (!Number.isFinite(headerLen) || headerLen <= 2 || headerLen > 64 * 1024 * 1024 || headerLen + 8 > st.size) {
        return { ok: false, error: 'safetensors 文件头长度异常（可能下载了错误页面或损坏文件）' };
      }
      const hdrBuf = Buffer.alloc(headerLen);
      fs.readSync(fd, hdrBuf, 0, headerLen, 8);
      const parsed = JSON.parse(hdrBuf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'safetensors JSON 元数据解析异常' };
      }
      const tensorKeys = Object.keys(parsed).filter((k) => k !== '__metadata__');
      if (!tensorKeys.length) {
        return { ok: false, error: 'safetensors 不包含任何张量索引' };
      }
      return { ok: true };
    }
    if (ext === '.gguf') {
      const head8 = Buffer.alloc(8);
      if (fs.readSync(fd, head8, 0, 8, 0) < 8) {
        return { ok: false, error: 'GGUF 文件头不完整' };
      }
      if (head8.subarray(0, 4).toString('ascii') !== 'GGUF') {
        return { ok: false, error: '文件头非 GGUF 魔数（可能下载了错误页面）' };
      }
      const version = head8.readUInt32LE(4);
      if (version < 1 || version > 10) {
        return { ok: false, error: `不支持的 GGUF 格式版本号：${version}` };
      }
      return { ok: true };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `模型格式校验失败：${err?.message || err}` };
  } finally {
    fs.closeSync(fd);
  }
}

function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function assertSafeModelTarget(comfyDirRaw, targetSubdirRaw, filenameRaw, comfyModelsDirRaw = '') {
  const resolved = resolvePrimaryModelsRoot({ comfyDir: comfyDirRaw, comfyModelsDir: comfyModelsDirRaw });
  if (!resolved.ok || !resolved.modelsDir) {
    throw new Error(resolved.error || '尚未配置 ComfyUI 安装目录或独立模型目录，无法放置模型文件');
  }
  const subdir = String(targetSubdirRaw || '').trim().toLowerCase();
  if (!ALLOWLISTED_SUBDIRS.has(subdir)) {
    throw new Error(`安全限制：不允许下载到非模型白名单目录（${subdir}）`);
  }
  const filename = String(filenameRaw || '').trim();
  if (
    !SAFE_MODEL_FILENAME_RE.test(filename)
    || filename.includes('..')
    || filename.includes('/')
    || filename.includes('\\')
    || filename.includes(':')
    || /[\0-\x1f]/.test(filename)
    || /[. ]$/.test(filename)
    || WIN_RESERVED_DEVICE_RE.test(filename)
  ) {
    throw new Error(`模型文件名不合法：${filename}`);
  }

  const realRoot = resolved.baseRoot;
  const modelsDir = resolved.modelsDir;
  const subPath = path.join(modelsDir, subdir);
  const segDirs = canonicalCmp(modelsDir) === canonicalCmp(realRoot) ? [subPath] : [modelsDir, subPath];
  for (const segDir of segDirs) {
    let lst = lstatSafe(segDir);
    if (!lst) {
      try {
        fs.mkdirSync(segDir, { recursive: false });
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
      lst = lstatSafe(segDir);
    }
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`安全限制：检测到符号链接或非目录目标 (${segDir})`);
    }
    const realSeg = fs.realpathSync(segDir);
    if (!isPathWithinRoot(realRoot, realSeg, { allowEqual: false })) {
      throw new Error(`安全限制：目录逃逸出授权模型根目录 (${segDir})`);
    }
  }

  const realSubPath = fs.realpathSync(subPath);
  if (!isPathWithinRoot(realRoot, realSubPath, { allowEqual: false })) {
    throw new Error(`安全限制：目录逃逸出授权模型根目录 (${subPath})`);
  }

  const finalPath = path.join(realSubPath, filename);
  const partPath = `${finalPath}.agentchat.part`;
  const metaPath = `${finalPath}.agentchat.part.meta.json`;
  for (const leaf of [finalPath, partPath, metaPath]) {
    const lst = lstatSafe(leaf);
    if (lst && (lst.isSymbolicLink() || lst.isDirectory())) {
      throw new Error(`安全限制：目标文件不能是符号链接或目录 (${path.basename(leaf)})`);
    }
  }
  return { realRoot, subPath: realSubPath, finalPath, partPath, metaPath, filename, subdir };
}

function readJsonSafe(p, fallback = null) {
  try {
    if (!p || !fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(p, data) {
  const tmp = `${p}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, p);
}

function parseContentRange(headerVal) {
  const m = String(headerVal || '').trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total) || start > end || end >= total) {
    return null;
  }
  return { start, end, total };
}

function isStrongEtag(etag) {
  const s = String(etag || '').trim();
  return Boolean(s) && !/^W\//i.test(s);
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

function collectPartFiles(modelsDir) {
  const found = [];
  if (!modelsDir || !fs.existsSync(modelsDir)) return found;
  for (const sub of ALLOWLISTED_SUBDIRS) {
    const dir = path.join(modelsDir, sub);
    const lst = lstatSafe(dir);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent || !ent.isFile()) continue;
      if (ent.name.endsWith('.agentchat.part') || ent.name.endsWith('.agentchat.part.meta.json')) {
        const full = path.join(dir, ent.name);
        let sizeBytes = 0;
        let updatedAt = 0;
        try {
          const st = fs.statSync(full);
          sizeBytes = st.size;
          updatedAt = st.mtimeMs;
        } catch {}
        found.push({
          subdir: sub,
          name: ent.name,
          path: full,
          isMeta: ent.name.endsWith('.meta.json'),
          sizeBytes,
          updatedAt,
        });
      }
    }
  }
  return found;
}

export function scanPartCaches(comfyDir, comfyModelsDir) {
  const root = resolvePrimaryModelsRoot({ comfyDir, comfyModelsDir });
  if (!root.ok) return [];
  return collectPartFiles(root.modelsDir).filter(p => !p.isMeta)
    .map(({ name, subdir, sizeBytes, updatedAt }) => ({ name, subdir, sizeBytes, updatedAt }));
}

export function createModelDownloader({
  dataDir,
  getComfyDir,
  getComfyModelsDir = () => '',
  getMirror = () => 'hf-mirror',
  statfsFn = (p) => fs.promises.statfs(p),
  dnsLookupFn = (hostname, opts) => dns.promises.lookup(hostname, opts),
  httpsModule = https,
  resolveSpecsFn = resolveCatalogDownloadSpecs,
  beforePublishFn = null,
  minFreeHeadroomBytes = DEFAULT_HEADROOM_BYTES,
  transientRetryDelaysMs = [800, 2000],
  parallelSegments = DEFAULT_PARALLEL_SEGMENTS,
  minParallelBytes = DEFAULT_MIN_PARALLEL_BYTES,
  maxConcurrentDownloads = DEFAULT_MAX_CONCURRENT_DOWNLOADS,
  onComplete = null,
} = {}) {
  const retryDelays = Array.isArray(transientRetryDelaysMs)
    ? transientRetryDelaysMs.map((n) => Math.max(0, Number(n) || 0))
    : [800, 2000];
  const maxSegments = Math.max(1, Math.min(8, Math.round(Number(parallelSegments) || DEFAULT_PARALLEL_SEGMENTS)));
  const segmentedMinBytes = Math.max(256, Number(minParallelBytes) || DEFAULT_MIN_PARALLEL_BYTES);
  const maxConcurrent = Math.max(1, Math.min(4, Math.round(Number(maxConcurrentDownloads) || DEFAULT_MAX_CONCURRENT_DOWNLOADS)));
  const rootDir = path.join(dataDir, 'comfy-studio');
  const statePath = path.join(rootDir, 'downloads.json');
  fs.mkdirSync(rootDir, { recursive: true });

  let tasks = readJsonSafe(statePath, []);
  if (!Array.isArray(tasks)) tasks = [];
  let dirtyStartup = false;
  for (const t of tasks) {
    if (t && (t.status === 'downloading' || t.status === 'queued' || t.status === 'verifying')) {
      t.status = 'cancelled';
      t.error = '服务已重启，已保留已下载分段，可再次点击一键续传';
      t.finishedAt = Date.now();
      dirtyStartup = true;
    }
  }
  // Deduplicate repeated failed/cancelled history rows per modelKey, keeping only the latest entry
  const seenInactiveKeys = new Set();
  const dedupedReversed = [];
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    const t = tasks[i];
    if (!t || typeof t !== 'object') { dirtyStartup = true; continue; }
    if ((t.status === 'failed' || t.status === 'cancelled') && t.modelKey) {
      if (seenInactiveKeys.has(t.modelKey)) { dirtyStartup = true; continue; }
      seenInactiveKeys.add(t.modelKey);
    }
    dedupedReversed.push(t);
  }
  tasks = dedupedReversed.reverse();
  if (dirtyStartup) atomicWriteJson(statePath, tasks.slice(-60));

  const queue = [];
  const abortById = new Map();
  let activeWorkers = 0;
  let saveTimer = null;

  function saveTasksNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    atomicWriteJson(statePath, tasks.slice(-60).map(({ _cleanupOnAbort, ...rest }) => rest));
  }

  function scheduleSaveTasks() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTasksNow(); }, 400);
    saveTimer.unref?.();
  }

  function sanitizeTaskForViewer(t, isLocal) {
    if (!t) return null;
    return {
      id: t.id,
      modelKey: t.modelKey,
      presetId: t.presetId,
      slot: t.slot,
      tier: t.tier || 'mid_vram',
      label: t.label,
      filename: t.filename,
      targetSubdir: t.targetSubdir,
      mirror: t.mirror,
      repo: t.repo,
      revision: t.revision,
      status: t.status,
      bytesDownloaded: Number(t.bytesDownloaded) || 0,
      totalBytes: Number(t.totalBytes) || 0,
      segments: Number(t.segments) || 1,
      percent: t.totalBytes > 0 ? Math.min(100, Math.round((Number(t.bytesDownloaded || 0) / Number(t.totalBytes)) * 100)) : 0,
      speedBytesPerSec: Number(t.speedBytesPerSec) || 0,
      resumed: Boolean(t.resumed),
      error: isLocal ? (t.error || '') : redactErrorText(t.error || ''),
      createdAt: t.createdAt || 0,
      startedAt: t.startedAt || 0,
      finishedAt: t.finishedAt || 0,
      targetPath: isLocal ? (t.targetPath || '') : '',
    };
  }

  function getResolvedModelsDirSafe() {
    const r = resolvePrimaryModelsRoot({
      comfyDir: String(getComfyDir?.() || '').trim(),
      comfyModelsDir: String(getComfyModelsDir?.() || '').trim(),
    });
    return r.ok ? r.modelsDir : '';
  }

  function listState({ isLocal = true, partCaches } = {}) {
    return {
      tasks: tasks.slice(-30).reverse().map((t) => sanitizeTaskForViewer(t, isLocal)),
      partCaches: isLocal ? (partCaches ?? scanPartCaches(getComfyDir?.(), getComfyModelsDir?.())) : [],
    };
  }

  function buildMirroredUrl(spec, mirrorName) {
    const base = MIRROR_HOSTS[mirrorName] || MIRROR_HOSTS['hf-mirror'];
    const repoParts = String(spec.repo).split('/').map((s) => encodeURIComponent(s)).join('/');
    const revPart = encodeURIComponent(String(spec.revision || 'main'));
    const pathParts = String(spec.filePath).split('/').map((s) => encodeURIComponent(s)).join('/');
    return `${base}/${repoParts}/resolve/${revPart}/${pathParts}`;
  }

  async function resolveAndValidateHttpsTarget(rawUrl) {
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      throw new Error(`下载 URL 格式无效`);
    }
    if (u.protocol !== 'https:') {
      throw new Error(`安全拦截：下载器仅允许 HTTPS 协议（拒绝 ${u.protocol}）`);
    }
    if (u.username || u.password) {
      throw new Error('安全拦截：拒绝包含嵌入式用户名/密码的 URL');
    }
    const hostname = String(u.hostname || '').replace(/^\[|\]$/g, '');
    if (!hostname) throw new Error('下载 URL 缺少主机名');
    const isLiteralIp = Boolean(net.isIP(hostname));

    let records = [];
    if (isLiteralIp) {
      records = [{ address: hostname, family: net.isIP(hostname) }];
    } else {
      const res = await dnsLookupFn(hostname, { all: true });
      records = Array.isArray(res) ? res : [res];
    }
    if (!records.length) {
      throw new Error(`DNS 解析未返回有效地址：${hostname}`);
    }
    for (const rec of records) {
      const addr = rec?.address || '';
      const blocked = isLiteralIp
        ? isBlockedIpAddress(addr)
        : (isBlockedIpAddress(addr) && !isTunFakeIpAddress(addr));
      if (!addr || blocked) {
        throw new Error(`安全拦截：域名 ${hostname} 解析至受禁私网/回环/保留 IP（${addr || 'unknown'}）`);
      }
    }
    const chosen = records[0];
    return {
      url: u,
      hostname,
      pinnedIp: chosen.address,
      pinnedFamily: chosen.family || net.isIP(chosen.address) || 4,
      allowTunFakeIp: !isLiteralIp && isTunFakeIpAddress(chosen.address),
    };
  }

  async function openValidatedHttpsResponse(entryUrl, headers, signal, { method = 'GET' } = {}) {
    let currentUrl = entryUrl;
    let activeReq = null;
    const onAbort = () => {
      try { activeReq?.destroy(new Error('ABORTED')); } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        if (signal?.aborted) throw new Error('ABORTED');
        const target = await resolveAndValidateHttpsTarget(currentUrl);
        const AgentCtor = httpsModule.Agent || https.Agent;
        const agent = new AgentCtor({ keepAlive: false });

        const resp = await new Promise((resolve, reject) => {
          let settled = false;
          const finishErr = (err) => {
            if (settled) return;
            settled = true;
            try { agent.destroy(); } catch {}
            reject(err);
          };
          const reqOpts = {
            protocol: 'https:',
            hostname: target.hostname,
            port: target.url.port ? Number(target.url.port) : 443,
            path: `${target.url.pathname}${target.url.search}`,
            method: method === 'HEAD' ? 'HEAD' : 'GET',
            agent,
            servername: target.hostname,
            rejectUnauthorized: true,
            autoSelectFamily: false,
            lookup: (lookupHost, opts, cb) => {
              if (String(lookupHost || '').replace(/^\[|\]$/g, '').toLowerCase() !== target.hostname.toLowerCase()) {
                return cb(new Error(`安全拦截：非预期解析主机 ${lookupHost}`));
              }
              if (opts && typeof opts === 'object' && opts.all) {
                return cb(null, [{ address: target.pinnedIp, family: target.pinnedFamily }]);
              }
              return cb(null, target.pinnedIp, target.pinnedFamily);
            },
            headers: {
              'User-Agent': 'AgentChat-ComfyDownloader/1.0',
              'Accept-Encoding': 'identity',
              ...headers,
            },
          };

          const isAddrBlockedForTarget = (addr) => (
            isBlockedIpAddress(addr) && !(target.allowTunFakeIp && isTunFakeIpAddress(addr))
          );

          const req = httpsModule.request(reqOpts, (res) => {
            const remoteAddr = res.socket?.remoteAddress || '';
            if (remoteAddr && isAddrBlockedForTarget(remoteAddr)) {
              res.destroy();
              return finishErr(new Error(`安全拦截：实际连接对端 IP 受限 (${remoteAddr})`));
            }
            if (settled) return;
            settled = true;
            resolve({ res, agent, currentUrl: target.url.toString() });
          });
          activeReq = req;
          req.setTimeout(30_000, () => req.destroy(new Error('连接或响应超时')));
          req.on('socket', (sock) => {
            const checkSock = () => {
              if (sock.remoteAddress && isAddrBlockedForTarget(sock.remoteAddress)) {
                req.destroy(new Error(`安全拦截：Socket 连接目标为受禁 IP (${sock.remoteAddress})`));
              }
            };
            sock.once('connect', checkSock);
            if (sock.remoteAddress) checkSock();
          });
          req.on('error', finishErr);
          req.end();
        });

        const status = Number(resp.res.statusCode || 0);
        if ([301, 302, 303, 307, 308].includes(status)) {
          const loc = String(resp.res.headers?.location || '').trim();
          resp.res.resume();
          try { resp.agent.destroy(); } catch {}
          if (!loc) throw new Error(`重定向响应 (${status}) 缺少 Location 头`);
          if (hop >= MAX_REDIRECTS) throw new Error(`下载重定向次数超过上限（${MAX_REDIRECTS} 次）`);
          currentUrl = new URL(loc, resp.currentUrl).toString();
          continue;
        }
        return resp;
      }
      throw new Error(`下载重定向次数超过上限（${MAX_REDIRECTS} 次）`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function openWithTransientRetry(entryUrl, headers, signal, { method = 'GET' } = {}) {
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      const opened = await openValidatedHttpsResponse(entryUrl, headers, signal, { method });
      const status = Number(opened.res.statusCode || 0);
      if (!TRANSIENT_HTTP_STATUSES.has(status) || attempt >= retryDelays.length) {
        return opened;
      }
      opened.res.resume();
      try { opened.agent.destroy(); } catch {}
      await waitRetryDelay(retryDelays[attempt], signal);
    }
    throw new Error('下载重试超出次数限制');
  }

  async function openFromMirrorWithFallback(spec, primaryMirror, headers, signal, { method = 'GET', allowFallback = true } = {}) {
    const primaryUrl = buildMirroredUrl(spec, primaryMirror);
    const opened = await openWithTransientRetry(primaryUrl, headers, signal, { method });
    const status = Number(opened.res.statusCode || 0);
    if (allowFallback && TRANSIENT_HTTP_STATUSES.has(status)) {
      const altMirror = primaryMirror === 'hf-mirror' ? 'huggingface' : 'hf-mirror';
      opened.res.resume();
      try { opened.agent.destroy(); } catch {}
      const altUrl = buildMirroredUrl(spec, altMirror);
      // Do not forward Range / If-Range headers belonging to primary mirror onto alternate mirror
      const altOpened = await openWithTransientRetry(altUrl, {}, signal, { method });
      return { opened: altOpened, mirror: altMirror, fellBack: true };
    }
    return { opened, mirror: primaryMirror, fellBack: false };
  }

  async function isExistingModelValid(filePath, spec) {
    const lst = lstatSafe(filePath);
    if (!lst || lst.isSymbolicLink() || lst.isDirectory() || !lst.isFile()) return false;
    if (spec.expectedBytes && lst.size !== spec.expectedBytes) return false;
    if (!validateModelFileFormat(filePath, spec.filename).ok) return false;
    if (spec.sha256 && (await computeFileSha256(filePath)) !== spec.sha256) return false;
    return true;
  }

  async function executeDownloadTask(task, spec, signal) {
    const comfyDir = String(getComfyDir?.() || '').trim();
    const comfyModelsDir = String(getComfyModelsDir?.() || '').trim();
    const tgt = assertSafeModelTarget(comfyDir, spec.targetSubdir, spec.filename, comfyModelsDir);
    task.targetPath = tgt.finalPath;

    if (fs.existsSync(tgt.finalPath)) {
      if (await isExistingModelValid(tgt.finalPath, spec)) {
        const existingSt = fs.statSync(tgt.finalPath);
        task.status = 'completed';
        task.bytesDownloaded = existingSt.size;
        task.totalBytes = existingSt.size;
        task.finishedAt = Date.now();
        saveTasksNow();
        onComplete?.(task);
        return;
      }
      throw new Error('目标路径已存在同名模型文件（尺寸或校验不符），已禁止覆盖现有文件');
    }

    let activeMirror = task.mirror === 'huggingface' ? 'huggingface' : 'hf-mirror';
    const meta = readJsonSafe(tgt.metaPath, null);
    const hasValidSegmentedMeta = Boolean(
      fs.existsSync(tgt.partPath)
      && meta
      && meta.mode === 'segmented'
      && meta.modelKey === spec.modelKey
      && meta.repo === spec.repo
      && meta.revision === spec.revision
      && meta.filePath === spec.filePath
      && meta.mirror === activeMirror
      && (!spec.sha256 || meta.sha256 === spec.sha256)
      && isStrongEtag(meta.etag)
      && Array.isArray(meta.segments)
      && meta.segments.length >= 2,
    );

    let legacyOffset = 0;
    if (
      !hasValidSegmentedMeta
      && fs.existsSync(tgt.partPath)
      && meta
      && meta.mode !== 'segmented'
      && meta.modelKey === spec.modelKey
      && meta.repo === spec.repo
      && meta.revision === spec.revision
      && meta.filePath === spec.filePath
      && meta.mirror === activeMirror
      && (!spec.sha256 || meta.sha256 === spec.sha256)
      && isStrongEtag(meta.etag)
    ) {
      const stPart = fs.statSync(tgt.partPath);
      const expectedTotal = Number(meta.totalBytes || spec.expectedBytes || 0);
      if (stPart.size > 0 && (!expectedTotal || stPart.size < expectedTotal)) {
        legacyOffset = stPart.size;
      }
    }

    const assertDiskHeadroom = async (neededBytes) => {
      if (neededBytes <= 0) return;
      const stFs = await statfsFn(tgt.subPath);
      const availBytes = Number(stFs?.bavail || 0) * Number(stFs?.bsize || 0);
      if (availBytes < neededBytes + minFreeHeadroomBytes) {
        const needGB = ((neededBytes + minFreeHeadroomBytes) / 1073741824).toFixed(2);
        const availGB = (availBytes / 1073741824).toFixed(2);
        throw new Error(`磁盘空间不足：至少需要 ${needGB} GB 可用空间，当前盘仅余 ${availGB} GB`);
      }
    };

    if (spec.expectedBytes) {
      const approxDone = hasValidSegmentedMeta
        ? meta.segments.reduce((acc, s) => acc + (Number(s?.written) || 0), 0)
        : legacyOffset;
      await assertDiskHeadroom(Math.max(0, spec.expectedBytes - approxDone));
    }

    let cleanupOnFailure = false;
    try {
      let totalBytes = Number(spec.expectedBytes || 0);
      let completedTransfer = false;

      // Try multi-segment parallel Range download for qualifying files
      const canTryParallel = maxSegments > 1
        && legacyOffset === 0
        && (!spec.expectedBytes || spec.expectedBytes >= segmentedMinBytes);

      if (canTryParallel) {
        let headAttempt = await openFromMirrorWithFallback(spec, activeMirror, {}, signal, { method: 'HEAD', allowFallback: true });
        if (headAttempt.fellBack) {
          activeMirror = headAttempt.mirror;
          task.mirror = activeMirror;
        }
        const headRes = headAttempt.opened.res;
        const headStatus = Number(headRes.statusCode || 0);
        const headCt = String(headRes.headers?.['content-type'] || '').toLowerCase();
        const headRanges = String(headRes.headers?.['accept-ranges'] || '').toLowerCase();
        const headCl = Number(headRes.headers?.['content-length'] || 0);
        const headEtag = String(headRes.headers?.etag || '').trim();
        const resolvedUrl = headAttempt.opened.currentUrl;
        headRes.resume();
        try { headAttempt.opened.agent.destroy(); } catch {}

        if (headStatus === 200 && headCt.includes('text/html')) {
          throw new Error('模型镜像返回了 HTML 页面而非模型二进制文件，已拦截写入');
        }
        if (headStatus === 200 && spec.expectedBytes && headCl > 0 && headCl !== spec.expectedBytes) {
          throw new Error(`远端文件大小（${headCl}）与目录记录（${spec.expectedBytes}）不一致，已阻止写入`);
        }

        if (
          headStatus === 200
          && headRanges.includes('bytes')
          && headCl >= segmentedMinBytes
          && isStrongEtag(headEtag)
        ) {
          totalBytes = headCl;
          const mirrorUrl = buildMirroredUrl(spec, activeMirror);
          let segments = null;
          let isResumed = false;

          if (
            hasValidSegmentedMeta
            && meta.mirror === activeMirror
            && meta.etag === headEtag
            && Number(meta.totalBytes) === totalBytes
          ) {
            const stPart = fs.statSync(tgt.partPath);
            let cursor = 0;
            let validSegs = stPart.size <= totalBytes;
            const checked = [];
            for (const rawSeg of meta.segments) {
              const sStart = Number(rawSeg?.start);
              const sEnd = Number(rawSeg?.end);
              const sWritten = Number(rawSeg?.written);
              const segSize = sEnd - sStart + 1;
              if (
                !Number.isInteger(sStart)
                || !Number.isInteger(sEnd)
                || !Number.isInteger(sWritten)
                || sStart !== cursor
                || sEnd < sStart
                || sWritten < 0
                || sWritten > segSize
              ) {
                validSegs = false;
                break;
              }
              checked.push({ index: checked.length, start: sStart, end: sEnd, written: sWritten });
              cursor = sEnd + 1;
            }
            if (validSegs && cursor === totalBytes) {
              segments = checked;
              isResumed = checked.some((s) => s.written > 0);
            }
          }

          if (!segments) {
            const curWorkers = Math.max(1, activeWorkers);
            const effMaxSegs = curWorkers >= 3
              ? Math.min(maxSegments, 3)
              : (curWorkers === 2 ? Math.min(maxSegments, 4) : maxSegments);
            const chunkFloor = Math.max(64, Math.floor(segmentedMinBytes / Math.max(1, effMaxSegs)));
            const count = Math.min(effMaxSegs, Math.max(2, Math.floor(totalBytes / chunkFloor)));
            const effCount = Math.max(2, Math.min(effMaxSegs, count));
            const baseSize = Math.floor(totalBytes / effCount);
            segments = [];
            let pos = 0;
            for (let idx = 0; idx < effCount; idx += 1) {
              const end = idx === effCount - 1 ? totalBytes - 1 : (pos + baseSize - 1);
              segments.push({ index: idx, start: pos, end, written: 0 });
              pos = end + 1;
            }
          }

          const alreadyWritten = segments.reduce((acc, s) => acc + s.written, 0);
          await assertDiskHeadroom(Math.max(0, totalBytes - alreadyWritten));

          const writeSegmentedMeta = () => {
            atomicWriteJson(tgt.metaPath, {
              mode: 'segmented',
              modelKey: spec.modelKey,
              repo: spec.repo,
              revision: spec.revision,
              filePath: spec.filePath,
              mirror: activeMirror,
              etag: headEtag,
              totalBytes,
              sha256: spec.sha256 || '',
              segments: segments.map(({ index, start, end, written }) => ({ index, start, end, written })),
              updatedAt: Date.now(),
            });
          };

          writeSegmentedMeta();
          task.status = 'downloading';
          task.segments = segments.length;
          task.resumed = isResumed;
          task.startedAt = task.startedAt || Date.now();
          task.bytesDownloaded = alreadyWritten;
          task.totalBytes = totalBytes;
          saveTasksNow();

          const fh = await fs.promises.open(tgt.partPath, isResumed ? 'r+' : 'w+', 0o600);
          const segAc = new AbortController();
          const onOuterAbortSeg = () => segAc.abort();
          signal?.addEventListener('abort', onOuterAbortSeg, { once: true });
          if (signal?.aborted) segAc.abort();

          let lastTickAt = Date.now();
          let lastMetaAt = Date.now();
          let bytesSinceTick = 0;
          let workerError = null;

          const runSegmentWorker = async (seg) => {
            let segUrl = resolvedUrl || mirrorUrl;
            let segRetries = 0;
            const maxSegRetries = Math.max(3, retryDelays.length + 1);

            while (seg.start + seg.written <= seg.end) {
              if (segAc.signal.aborted || signal?.aborted) throw new Error('ABORTED');
              const reqStart = seg.start + seg.written;
              let openedSeg = null;
              let switchedToMirror = false;
              try {
                openedSeg = await openValidatedHttpsResponse(
                  segUrl,
                  { Range: `bytes=${reqStart}-${seg.end}`, 'If-Range': headEtag },
                  segAc.signal,
                  { method: 'GET' },
                );
                const sStatus = Number(openedSeg.res.statusCode || 0);
                if ((sStatus === 401 || sStatus === 403) && segUrl !== mirrorUrl) {
                  openedSeg.res.resume();
                  try { openedSeg.agent.destroy(); } catch {}
                  openedSeg = null;
                  segUrl = mirrorUrl;
                  switchedToMirror = true;
                  continue;
                }
                if (TRANSIENT_HTTP_STATUSES.has(sStatus)) {
                  throw Object.assign(new Error(`分片 ${seg.index} 遇到瞬态 HTTP ${sStatus}`), { retryable: true });
                }
                if (sStatus !== 206) {
                  throw Object.assign(new Error(`分片 ${seg.index} 未返回 206 Range 响应（HTTP ${sStatus}）`), { fatal: true });
                }
                const cr = parseContentRange(openedSeg.res.headers?.['content-range']);
                const segEtag = String(openedSeg.res.headers?.etag || '').trim();
                if (
                  !cr
                  || cr.start !== reqStart
                  || cr.end < reqStart
                  || cr.end > seg.end
                  || cr.total !== totalBytes
                  || (segEtag && !isStrongEtag(segEtag))
                  || (segEtag && segEtag !== headEtag)
                ) {
                  throw Object.assign(new Error(`分片 ${seg.index} Range/ETag 校验不匹配`), { fatal: true });
                }

                const sliceEndCap = Math.min(seg.end, cr.end);
                const segRes = openedSeg.res;
                const onAbortStream = () => { try { segRes.destroy(new Error('ABORTED')); } catch {} };
                segAc.signal.addEventListener('abort', onAbortStream, { once: true });
                try {
                  for await (const chunk of segRes) {
                    if (segAc.signal.aborted || signal?.aborted) throw new Error('ABORTED');
                    const remainSlice = (sliceEndCap - seg.start + 1) - seg.written;
                    if (chunk.length > remainSlice) {
                      cleanupOnFailure = true;
                      throw Object.assign(new Error(`分片 ${seg.index} 超出预期字节上限，已拦截写入`), { fatal: true, cleanupOnFailure: true });
                    }
                    const writePos = seg.start + seg.written;
                    let bufOff = 0;
                    while (bufOff < chunk.length) {
                      const { bytesWritten } = await fh.write(chunk, bufOff, chunk.length - bufOff, writePos + bufOff);
                      if (!bytesWritten) throw new Error(`分片 ${seg.index} 写入返回 0 字节`);
                      bufOff += bytesWritten;
                    }
                    seg.written += chunk.length;
                    task.bytesDownloaded += chunk.length;
                    bytesSinceTick += chunk.length;
                    const now = Date.now();
                    if (now - lastTickAt >= 600) {
                      task.speedBytesPerSec = Math.round((bytesSinceTick * 1000) / Math.max(1, now - lastTickAt));
                      lastTickAt = now;
                      bytesSinceTick = 0;
                      scheduleSaveTasks();
                    }
                    if (now - lastMetaAt >= 1500) {
                      lastMetaAt = now;
                      try { writeSegmentedMeta(); } catch {}
                    }
                  }
                } finally {
                  segAc.signal.removeEventListener('abort', onAbortStream);
                }

                if (seg.start + seg.written <= sliceEndCap) {
                  throw Object.assign(new Error(`分片 ${seg.index} 提前断流`), { retryable: true });
                }
                segRetries = 0;
              } catch (err) {
                if (openedSeg) {
                  try { openedSeg.res.resume(); } catch {}
                  try { openedSeg.agent.destroy(); } catch {}
                  openedSeg = null;
                }
                if (switchedToMirror) continue;
                if (segAc.signal.aborted || signal?.aborted || err?.message === 'ABORTED') {
                  throw new Error('ABORTED');
                }
                const canRetrySeg = err?.retryable || (!err?.fatal && !/安全拦截/.test(String(err?.message || '')));
                if (canRetrySeg && segRetries < maxSegRetries) {
                  const delayMs = retryDelays[Math.min(segRetries, Math.max(0, retryDelays.length - 1))] ?? 800;
                  segRetries += 1;
                  if (segUrl !== mirrorUrl && segRetries >= 2) segUrl = mirrorUrl;
                  await waitRetryDelay(delayMs, segAc.signal);
                  continue;
                }
                throw err;
              } finally {
                if (openedSeg) {
                  try { openedSeg.res.resume(); } catch {}
                  try { openedSeg.agent.destroy(); } catch {}
                }
              }
            }
          };

          try {
            await Promise.all(
              segments.map((seg) => runSegmentWorker(seg).catch((err) => {
                if (!workerError) workerError = err;
                if (err?.cleanupOnFailure) cleanupOnFailure = true;
                segAc.abort();
                throw err;
              })),
            );
          } finally {
            signal?.removeEventListener('abort', onOuterAbortSeg);
            await fh.close().catch(() => {});
            if (!task._cleanupOnAbort && !cleanupOnFailure) {
              try { writeSegmentedMeta(); } catch {}
            }
          }
          if (workerError) throw workerError;
          completedTransfer = true;
        }
      }

      if (!completedTransfer) {
        const reqHeaders = {};
        if (legacyOffset > 0 && meta?.etag) {
          reqHeaders.Range = `bytes=${legacyOffset}-`;
          reqHeaders['If-Range'] = meta.etag;
        }

        let attempt = await openFromMirrorWithFallback(spec, activeMirror, reqHeaders, signal, { method: 'GET', allowFallback: true });
        if (attempt.fellBack) {
          activeMirror = attempt.mirror;
          task.mirror = activeMirror;
          legacyOffset = 0;
        }
        let opened = attempt.opened;
        let status = Number(opened.res.statusCode || 0);

        // If Range was 416 (mismatch or stale), truncate .part and retry once from offset 0
        if (status === 416 && legacyOffset > 0) {
          opened.res.resume();
          try { opened.agent.destroy(); } catch {}
          try { if (fs.existsSync(tgt.partPath)) fs.unlinkSync(tgt.partPath); } catch {}
          try { if (fs.existsSync(tgt.metaPath)) fs.unlinkSync(tgt.metaPath); } catch {}
          legacyOffset = 0;
          opened = await openWithTransientRetry(buildMirroredUrl(spec, activeMirror), {}, signal, { method: 'GET' });
          status = Number(opened.res.statusCode || 0);
        }

        const { res, agent } = opened;
        try {
          let writeMode = 'w';
          let effectiveOffset = 0;
          const respEtag = String(res.headers?.etag || '').trim();

          if (status === 206 && legacyOffset > 0) {
            const cr = parseContentRange(res.headers?.['content-range']);
            const recordedTotal = Number(meta?.totalBytes || spec.expectedBytes || 0);
            const etagMatch = !isStrongEtag(respEtag) ? false : (!meta?.etag || respEtag === meta.etag);
            if (
              !cr
              || cr.start !== legacyOffset
              || (recordedTotal && cr.total !== recordedTotal)
              || (spec.expectedBytes && cr.total !== spec.expectedBytes)
              || !etagMatch
            ) {
              throw new Error('断点续传分片校验不匹配（服务端文件或 ETag 已变更），请清理未完成缓存后重试');
            }
            writeMode = 'a';
            effectiveOffset = legacyOffset;
            totalBytes = cr.total;
            task.resumed = true;
          } else if (status === 200) {
            const ct = String(res.headers?.['content-type'] || '').toLowerCase();
            if (ct.includes('text/html')) {
              throw new Error('模型镜像返回了 HTML 页面而非模型二进制文件，已拦截写入');
            }
            const cl = Number(res.headers?.['content-length'] || 0);
            if (spec.expectedBytes && cl > 0 && cl !== spec.expectedBytes) {
              throw new Error(`远端文件大小（${cl}）与目录记录（${spec.expectedBytes}）不一致，已阻止写入`);
            }
            if (cl > 0) totalBytes = cl;
            writeMode = 'w';
            effectiveOffset = 0;
            task.resumed = false;
          } else {
            throw new Error(`模型镜像返回异常 HTTP 状态码：${status}`);
          }

          if (totalBytes > 0) {
            await assertDiskHeadroom(Math.max(0, totalBytes - effectiveOffset));
          }

          atomicWriteJson(tgt.metaPath, {
            mode: 'single',
            modelKey: spec.modelKey,
            repo: spec.repo,
            revision: spec.revision,
            filePath: spec.filePath,
            mirror: activeMirror,
            etag: isStrongEtag(respEtag) ? respEtag : '',
            totalBytes,
            sha256: spec.sha256 || '',
            updatedAt: Date.now(),
          });

          task.status = 'downloading';
          task.segments = 1;
          task.startedAt = task.startedAt || Date.now();
          task.bytesDownloaded = effectiveOffset;
          task.totalBytes = totalBytes;
          saveTasksNow();

          await new Promise((resolve, reject) => {
            const ws = fs.createWriteStream(tgt.partPath, { flags: writeMode, mode: 0o600 });
            let settled = false;
            let wsClosed = false;
            let wsFinished = false;
            let closingErr = null;
            let closeFallbackTimer = null;
            let lastTickAt = Date.now();
            let bytesSinceTick = 0;
            const finishPromise = (err) => {
              if (settled) return;
              settled = true;
              if (closeFallbackTimer) clearTimeout(closeFallbackTimer);
              signal?.removeEventListener('abort', onAbort);
              if (err) reject(err);
              else resolve();
            };
            const done = (err) => {
              if (settled || closingErr) return;
              signal?.removeEventListener('abort', onAbort);
              try { res.unpipe?.(ws); } catch {}
              try { res.destroy(); } catch {}
              if (err) {
                closingErr = err;
                if (wsClosed) {
                  finishPromise(err);
                  return;
                }
                try { ws.destroy(); } catch {}
                closeFallbackTimer = setTimeout(() => finishPromise(err), 1500);
                closeFallbackTimer.unref?.();
              } else {
                finishPromise(null);
              }
            };
            const onAbort = () => done(new Error('ABORTED'));
            signal?.addEventListener('abort', onAbort, { once: true });

            const maxAllowedBytes = spec.expectedBytes > 0 ? spec.expectedBytes : (totalBytes > 0 ? totalBytes : 0);
            res.on('data', (chunk) => {
              const nextBytes = task.bytesDownloaded + chunk.length;
              if (maxAllowedBytes > 0 && nextBytes > maxAllowedBytes) {
                cleanupOnFailure = true;
                task.bytesDownloaded = nextBytes;
                done(new Error(`下载流超出预期字节上限（>${maxAllowedBytes} B），已强行中止并拦截`));
                return;
              }
              task.bytesDownloaded = nextBytes;
              bytesSinceTick += chunk.length;
              const now = Date.now();
              if (now - lastTickAt >= 600) {
                task.speedBytesPerSec = Math.round((bytesSinceTick * 1000) / Math.max(1, now - lastTickAt));
                lastTickAt = now;
                bytesSinceTick = 0;
                scheduleSaveTasks();
              }
            });
            res.on('error', (err) => done(err));
            res.on('aborted', () => done(new Error('下载连接意外中断，已保存断点')));
            ws.on('error', (err) => done(err));
            ws.on('finish', () => { wsFinished = true; });
            ws.on('close', () => {
              wsClosed = true;
              if (closingErr) finishPromise(closingErr);
              else if (wsFinished) finishPromise(null);
              else if (!settled) finishPromise(new Error('文件写入提前关闭'));
            });
            res.pipe(ws);
          });
        } finally {
          try { agent.destroy(); } catch {}
        }
      }

      task.status = 'verifying';
      task.speedBytesPerSec = 0;
      saveTasksNow();

      // Re-verify target directory hierarchy BEFORE reading/stat-ing `.part` (blocks mid-download symlink/junction swaps).
      const verifiedMidTgt = assertSafeModelTarget(comfyDir, spec.targetSubdir, spec.filename, comfyModelsDir);
      if (canonicalCmp(verifiedMidTgt.finalPath) !== canonicalCmp(tgt.finalPath)) {
        throw new Error('安全限制：下载期间目标真实路径发生变更，已拒绝访问');
      }

      const partStat = fs.statSync(tgt.partPath);
      if (totalBytes > 0 && partStat.size !== totalBytes) {
        throw new Error(`文件字节数不完整（已写入 ${partStat.size}，预期 ${totalBytes}），已阻止覆盖安装`);
      }
      if (spec.expectedBytes && partStat.size !== spec.expectedBytes) {
        throw new Error(`文件大小与目录校验不符（${partStat.size} !== ${spec.expectedBytes}）`);
      }
      const fmtCheck = validateModelFileFormat(tgt.partPath, tgt.filename);
      if (!fmtCheck.ok) {
        try { fs.unlinkSync(tgt.partPath); } catch {}
        try { fs.unlinkSync(tgt.metaPath); } catch {}
        throw new Error(fmtCheck.error);
      }
      if (spec.sha256) {
        const actualSha = await computeFileSha256(tgt.partPath);
        if (actualSha !== spec.sha256.toLowerCase()) {
          try { fs.unlinkSync(tgt.partPath); } catch {}
          try { fs.unlinkSync(tgt.metaPath); } catch {}
          throw new Error(`模型 SHA-256 校验失败（预期 ${spec.sha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已清理损坏文件`);
        }
      }

      const finalizeCompletedExisting = () => {
        const existingSt = fs.statSync(tgt.finalPath);
        task.status = 'completed';
        task.speedBytesPerSec = 0;
        task.bytesDownloaded = existingSt.size;
        task.totalBytes = existingSt.size;
        task.finishedAt = Date.now();
        saveTasksNow();
        onComplete?.(task);
      };

      const unlinkPartAndMeta = () => {
        try { if (fs.existsSync(tgt.partPath)) fs.unlinkSync(tgt.partPath); } catch {}
        try { if (fs.existsSync(tgt.metaPath)) fs.unlinkSync(tgt.metaPath); } catch {}
      };

      // Re-verify target directory hierarchy right before atomic publish (guards against mid-download symlink/junction swaps).
      const verifiedFinalTgt = assertSafeModelTarget(comfyDir, spec.targetSubdir, spec.filename, comfyModelsDir);
      if (canonicalCmp(verifiedFinalTgt.finalPath) !== canonicalCmp(tgt.finalPath)) {
        throw new Error('安全限制：下载期间目标真实路径发生变更，已拒绝写入');
      }
      const leafCheck = lstatSafe(tgt.finalPath);
      if (leafCheck && (leafCheck.isSymbolicLink() || leafCheck.isDirectory())) {
        throw new Error('安全限制：目标文件名被符号链接或目录占位');
      }
      if (leafCheck && fs.existsSync(tgt.finalPath)) {
        unlinkPartAndMeta();
        if (await isExistingModelValid(tgt.finalPath, spec)) {
          finalizeCompletedExisting();
          return;
        }
        throw new Error('下载期间目标路径出现同名模型文件，已禁止覆盖');
      }

      if (typeof beforePublishFn === 'function') {
        await beforePublishFn(tgt, task);
      }

      // Same-volume atomic hard link never overwrites an existing destination (EEXIST on concurrent race).
      let publishedByLink = false;
      try {
        fs.linkSync(tgt.partPath, tgt.finalPath);
        publishedByLink = true;
      } catch (pubErr) {
        if (pubErr?.code === 'EEXIST') {
          unlinkPartAndMeta();
          if (await isExistingModelValid(tgt.finalPath, spec)) {
            finalizeCompletedExisting();
            return;
          }
          throw new Error('并发写入冲突：目标路径已存在同名模型文件，已禁止覆盖现有模型');
        }
        if (['ENOTSUP', 'ENOSYS', 'EXDEV', 'EPERM'].includes(pubErr?.code)) {
          const fallbackTarget = assertSafeModelTarget(comfyDir, spec.targetSubdir, spec.filename, comfyModelsDir);
          const fallbackLeaf = lstatSafe(fallbackTarget.finalPath);
          if (fallbackLeaf) {
            unlinkPartAndMeta();
            if (await isExistingModelValid(tgt.finalPath, spec)) {
              finalizeCompletedExisting();
              return;
            }
            throw new Error('目标路径已存在同名文件，已禁止覆盖');
          }
          fs.renameSync(tgt.partPath, tgt.finalPath);
          try { if (fs.existsSync(tgt.metaPath)) fs.unlinkSync(tgt.metaPath); } catch {}
        } else {
          throw pubErr;
        }
      }
      if (publishedByLink) {
        unlinkPartAndMeta();
      }
      task.status = 'completed';
      task.speedBytesPerSec = 0;
      task.finishedAt = Date.now();
      saveTasksNow();
      onComplete?.(task);
    } catch (dlErr) {
      if (task._cleanupOnAbort || cleanupOnFailure) {
        try { if (fs.existsSync(tgt.partPath)) fs.unlinkSync(tgt.partPath); } catch {}
        try { if (fs.existsSync(tgt.metaPath)) fs.unlinkSync(tgt.metaPath); } catch {}
      }
      throw dlErr;
    } finally {
      delete task._cleanupOnAbort;
    }
  }

  async function runQueueWorker() {
    while (queue.length) {
      const item = queue.shift();
      if (!item) continue;
      const { task, spec } = item;
      if (task.status === 'cancelled') continue;
      const ac = new AbortController();
      abortById.set(task.id, ac);
      try {
        await executeDownloadTask(task, spec, ac.signal);
      } catch (err) {
        task.speedBytesPerSec = 0;
        task.finishedAt = Date.now();
        if (ac.signal.aborted || err?.message === 'ABORTED') {
          if (task.status !== 'cancelled') {
            task.status = 'cancelled';
            task.error = '已暂停/取消下载，已保留断点数据';
          }
        } else {
          task.status = 'failed';
          task.error = String(err?.message || err || '下载失败');
        }
        saveTasksNow();
      } finally {
        abortById.delete(task.id);
      }
    }
  }

  async function processQueue() {
    while (activeWorkers < maxConcurrent && queue.length) {
      activeWorkers += 1;
      Promise.resolve()
        .then(() => runQueueWorker())
        .catch(() => {})
        .finally(() => {
          activeWorkers = Math.max(0, activeWorkers - 1);
          if (queue.length > 0 && activeWorkers < maxConcurrent) {
            processQueue().catch(() => {});
          }
        });
    }
  }

  function enqueueCatalogDownloads({ presetId, tier = 'mid_vram', slots = [], mirror = '' } = {}) {
    const comfyDir = String(getComfyDir?.() || '').trim();
    const comfyModelsDir = String(getComfyModelsDir?.() || '').trim();
    if (!comfyDir && !comfyModelsDir) {
      throw Object.assign(new Error('请先在设置中配置本地 ComfyUI 目录或独立模型目录再下载模型'), { status: 400 });
    }
    const rawPresetId = String(presetId || '').trim();
    const explicitSlots = Array.isArray(slots) && slots.length > 0;
    let specs = resolveSpecsFn(rawPresetId, tier, slots);
    if (!explicitSlots && Array.isArray(specs)) {
      specs = specs.filter((s) => s.required !== false);
    }
    if ((!Array.isArray(specs) || !specs.length) && rawPresetId.startsWith('polisher:')) {
      specs = resolvePolisherDownloadSpec(rawPresetId);
    }
    if ((!Array.isArray(specs) || !specs.length) && rawPresetId.startsWith('enhancer:')) {
      specs = resolveEnhancerDownloadSpecs(rawPresetId);
      if (explicitSlots) specs = specs.filter(spec => slots.includes(spec.slot));
    }
    if (!specs.length) {
      throw Object.assign(new Error('未找到对应的白名单推荐模型下载项'), { status: 400 });
    }
    const chosenMirror = mirror === 'huggingface' || mirror === 'hf-mirror'
      ? mirror
      : (getMirror?.() === 'huggingface' ? 'huggingface' : 'hf-mirror');

    const enqueued = [];
    for (const spec of specs) {
      const tgt = assertSafeModelTarget(comfyDir, spec.targetSubdir, spec.filename, comfyModelsDir);
      const targetNorm = canonicalCmp(tgt.finalPath);
      const existing = tasks.find((t) => (
        ['queued', 'downloading', 'verifying'].includes(t.status)
        && (t.modelKey === spec.modelKey || (t.targetPath && canonicalCmp(t.targetPath) === targetNorm))
      ));
      if (existing) {
        enqueued.push(existing);
        continue;
      }
      // Remove stale failed/cancelled rows for the same model/path before re-enqueueing
      tasks = tasks.filter((t) => !(
        (t.status === 'failed' || t.status === 'cancelled')
        && (t.modelKey === spec.modelKey || (t.targetPath && canonicalCmp(t.targetPath) === targetNorm))
      ));
      const task = {
        id: `cmdl_${crypto.randomBytes(6).toString('hex')}`,
        modelKey: spec.modelKey,
        presetId: spec.presetId,
        slot: spec.slot,
        tier: spec.tier || 'mid_vram',
        label: spec.label,
        filename: spec.filename,
        targetSubdir: spec.targetSubdir,
        mirror: chosenMirror,
        repo: spec.repo,
        revision: spec.revision,
        status: 'queued',
        bytesDownloaded: 0,
        totalBytes: spec.expectedBytes || 0,
        speedBytesPerSec: 0,
        resumed: false,
        error: '',
        targetPath: tgt.finalPath,
        createdAt: Date.now(),
        startedAt: 0,
        finishedAt: 0,
      };
      tasks.push(task);
      queue.push({ task, spec });
      enqueued.push(task);
    }
    saveTasksNow();
    processQueue().catch(() => {});
    return enqueued.map((t) => sanitizeTaskForViewer(t, true));
  }

  function cancelDownload(taskId, { cleanupPart = false } = {}) {
    const task = tasks.find((t) => t.id === String(taskId || '').trim());
    if (!task) throw Object.assign(new Error('下载任务不存在'), { status: 404 });
    const ac = abortById.get(task.id);
    if (ac) {
      if (cleanupPart) task._cleanupOnAbort = true;
      ac.abort();
    }
    if (['queued', 'downloading', 'verifying'].includes(task.status)) {
      task.status = 'cancelled';
      task.speedBytesPerSec = 0;
      task.finishedAt = Date.now();
      task.error = cleanupPart ? '已取消并清理未完成缓存' : '已取消下载（保留断点，可再次一键续传）';
    }
    if (!ac && cleanupPart && task.targetSubdir && task.filename) {
      try {
        const tgt = assertSafeModelTarget(getComfyDir?.() || '', task.targetSubdir, task.filename, getComfyModelsDir?.() || '');
        if (fs.existsSync(tgt.partPath)) fs.unlinkSync(tgt.partPath);
        if (fs.existsSync(tgt.metaPath)) fs.unlinkSync(tgt.metaPath);
      } catch {}
    }
    saveTasksNow();
    return sanitizeTaskForViewer(task, true);
  }

  function cleanupPartFiles() {
    const modelsDir = getResolvedModelsDirSafe();
    if (!modelsDir) return { removed: 0 };
    const activeTargets = new Set(
      tasks
        .filter((t) => ['downloading', 'verifying', 'queued'].includes(t.status) && t.targetPath)
        .map((t) => `${t.targetPath}.agentchat.part`.toLowerCase()),
    );
    const items = collectPartFiles(modelsDir);
    let removed = 0;
    for (const item of items) {
      const partBase = item.isMeta ? item.path.replace(/\.meta\.json$/, '').toLowerCase() : item.path.toLowerCase();
      if (activeTargets.has(partBase)) continue;
      try {
        fs.unlinkSync(item.path);
        removed += 1;
      } catch {}
    }
    return { removed };
  }

  function deleteDownload(taskId, { cleanupPart = true } = {}) {
    const cleanId = String(taskId || '').trim();
    const idx = tasks.findIndex((t) => t.id === cleanId);
    if (idx < 0) {
      throw Object.assign(new Error('下载任务不存在'), { status: 404 });
    }
    const task = tasks[idx];
    if (['queued', 'downloading', 'verifying'].includes(task.status)) {
      throw Object.assign(new Error('任务正在下载中，请先点击「暂停」后再删除'), { status: 409 });
    }
    tasks.splice(idx, 1);

    let cleanedPartFiles = 0;
    const comfyDir = String(getComfyDir?.() || '').trim();
    const comfyModelsDir = String(getComfyModelsDir?.() || '').trim();
    if (cleanupPart && (comfyDir || comfyModelsDir) && task.targetSubdir && task.filename) {
      try {
        const tgt = assertSafeModelTarget(comfyDir, task.targetSubdir, task.filename, comfyModelsDir);
        const targetNorm = canonicalCmp(tgt.finalPath);
        const stillActive = tasks.some((t) => (
          ['queued', 'downloading', 'verifying'].includes(t.status)
          && ((t.modelKey && task.modelKey && t.modelKey === task.modelKey) || (t.targetPath && canonicalCmp(t.targetPath) === targetNorm))
        ));
        if (!stillActive) {
          if (fs.existsSync(tgt.partPath)) { fs.unlinkSync(tgt.partPath); cleanedPartFiles += 1; }
          if (fs.existsSync(tgt.metaPath)) { fs.unlinkSync(tgt.metaPath); cleanedPartFiles += 1; }
        }
      } catch {}
    }

    saveTasksNow();
    return { removedTaskId: cleanId, cleanedPartFiles };
  }

  function clearInactiveDownloads({ cleanupPart = true } = {}) {
    const beforeCount = tasks.length;
    tasks = tasks.filter((t) => t && t.status !== 'failed' && t.status !== 'cancelled');
    const removedTasks = beforeCount - tasks.length;
    saveTasksNow();
    const partRes = cleanupPart ? cleanupPartFiles() : { removed: 0 };
    return {
      removedTasks,
      removedPartFiles: Number(partRes?.removed) || 0,
    };
  }

  return {
    listState,
    enqueueCatalogDownloads,
    cancelDownload,
    deleteDownload,
    clearInactiveDownloads,
    cleanupPartFiles,
    sanitizeTaskForViewer,
  };
}
