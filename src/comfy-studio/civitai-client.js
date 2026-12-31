/**
 * Modular Civitai Search & Safe LoRA Importer (`src/comfy-studio/civitai-client.js`).
 *
 * Security & Reliability Guarantees (Stage 1 Reviewed):
 * - Zero client-supplied URLs or SHA-256 hashes: all searches hit fixed `https://civitai.com/api/v1/models`
 *   and all imports resolve authoritative file metadata + SHA-256 from `https://civitai.com/api/v1/model-versions/<id>`.
 * - Cursor-safe pagination: never sends `page` when `query` is present; never follows raw `nextLink` URLs.
 * - Per-hop HTTPS-only redirect validation with DNS resolution, full private/loopback/CGNAT/IPv6-mapped SSRF
 *   blocking, pinned IP socket `lookup` (preserving TLS SNI), and strict `hostname === 'civitai.com'` check
 *   so `Authorization: Bearer <apiKey>` is NEVER leaked to third-party CDN/R2/S3 redirect hosts.
 * - SafeTensor-only enforcement (`.safetensors` + 8-byte header validation + streaming SHA-256 check when available),
 *   strictly confined under `resolvePrimaryModelsRoot()/loras/agentchat-external/` with atomic rename.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { URL } from 'node:url';
import { isPathWithinRoot, resolveModelSearchRoots, resolvePrimaryModelsRoot } from './comfy-client.js';
import { readLoraMetaMap, updateLoraMeta, validateSafetensorsFile } from './lora-manager.js';
import { fetchWithApiProxy } from '../platform-http-proxy.js';

const CIVITAI_ORIGIN = 'https://civitai.com';
const CIVITAI_HOST = 'civitai.com';
const CIVITAI_IMAGE_HOST = 'image.civitai.com';
const USER_AGENT = 'AgentChat-ComfyStudio/1.0';
const VERSION_ID_RE = /^[1-9]\d{0,11}$/;
const SAFE_CURSOR_RE = /^[A-Za-z0-9|._~:-]{1,200}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_REDIRECTS = 5;
const MAX_LORA_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const API_TIMEOUT_MS = 15_000;
const CIVITAI_PARALLEL_SEGMENTS = 8;
const CIVITAI_MIN_PARALLEL_BYTES = 4 * 1024 * 1024; // 4 MiB
const CIVITAI_SEGMENT_MIN_BYTES = 2 * 1024 * 1024; // 2 MiB
const CIVITAI_SEGMENT_MAX_RETRIES = 6;
const CIVITAI_TRANSIENT_HTTP = new Set([408, 429, 500, 502, 503, 504]);

function parseContentRangeTotal(headerVal = '') {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(headerVal || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total) || total <= 0) return null;
  return { start, end, total };
}

function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('ABORTED'));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); reject(new Error('ABORTED')); };
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    t.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (c) => h.update(c));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex').toLowerCase()));
  });
}

const ALLOWED_SORTS = new Set(['Relevance', 'Most Downloaded', 'Highest Rated', 'Newest']);
const ALLOWED_BASE_MODELS = new Map([
  ['Illustrious', 'Illustrious'],
  ['NoobAI', 'NoobAI'],
  ['Pony', 'Pony'],
  ['Pony V7', 'Pony V7'],
  ['SDXL 1.0', 'SDXL 1.0'],
  ['SDXL Turbo', 'SDXL Turbo'],
  ['SDXL Lightning', 'SDXL Lightning'],
  ['Flux.1 D', 'Flux.1 D'],
  ['Flux.1 S', 'Flux.1 S'],
  ['Flux.1 Kontext', 'Flux.1 Kontext'],
  ['Flux.2', 'Flux.2'],
  ['SD 1.5', 'SD 1.5'],
  ['Wan Video', 'Wan Video'],
  ['Qwen', 'Qwen'],
  ['Anima', 'Anima'],
]);
const CIVITAI_MODEL_URL_RE = /^(?:https?:\/\/)?(?:www\.)?civitai\.com\/models\/(\d{1,12})(?:[/?#].*)?$/i;
const CIVITAI_PURE_ID_RE = /^(\d{3,12})$/;

function stripControlChars(s = '') {
  return String(s || '').replace(/[\0-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function canonicalCmp(p = '') {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function mapCivitaiBaseModelToFamily(baseModel = '') {
  const s = String(baseModel || '').trim().toLowerCase();
  if (!s) return 'general';
  if (s.includes('anima')) return 'anima';
  if (s.includes('illustrious') || s.includes('noobai') || s.includes('pony') || s.includes('sdxl')) return 'sdxl';
  if (s.includes('flux.2') || s.includes('flux2') || s.includes('klein')) return 'flux2';
  if (s.includes('flux')) return 'flux';
  if (s.includes('sd 1.5') || s.includes('sd1.5') || s.includes('sd15')) return 'sd15';
  if (s.includes('wan')) return 'wan';
  return 'general';
}

export function sanitizeCivitaiPreviewUrl(rawUrl = '', width = 450) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== CIVITAI_IMAGE_HOST) return '';
    const w = Math.max(200, Math.min(1200, Math.round(Number(width) || 450)));
    // Use lightweight width transform instead of multi-megabyte original=true
    u.pathname = u.pathname.replace(/\/original=true\//i, `/width=${w}/`);
    return u.toString();
  } catch {
    return '';
  }
}

function stripCivitaiHtml(raw = '', maxLen = 1600) {
  const s = String(raw || '');
  if (!s.trim()) return '';
  const cleaned = s
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned.slice(0, maxLen);
}

export function sanitizeCivitaiFilename(rawName = '', fallbackVersionId = '') {
  let base = path.basename(String(rawName || '').trim());
  base = base.replace(/[^\w.\-() ]+/g, '_').replace(/\s+/g, '_').replace(/^[._-]+/, '');
  if (!base || base.length < 3) {
    base = `civitai_${fallbackVersionId || 'lora'}.safetensors`;
  }
  if (!/\.safetensors$/i.test(base)) {
    base = `${base.replace(/\.[^.]+$/, '')}.safetensors`;
  }
  base = base.slice(0, 140);
  if (!/\.safetensors$/i.test(base)) base = `${base}.safetensors`;
  if (
    base.includes('..')
    || base.includes('/')
    || base.includes('\\')
    || base.includes(':')
    || /[\0-\x1f]/.test(base)
    || /[. ]$/.test(base)
    || WIN_RESERVED_DEVICE_RE.test(base)
  ) {
    base = `civitai_${fallbackVersionId || Date.now()}.safetensors`;
  }
  return base;
}

function isBlockedIpv4Octets(a, b, c) {
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6ToGroups(ipRaw = '') {
  let ip = String(ipRaw || '').trim().toLowerCase().split('%')[0];
  if (!ip) return null;
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:127.0.0.1) to two hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const oct = v4.split('.').map(Number);
    const g1 = ((oct[0] << 8) | oct[1]).toString(16);
    const g2 = ((oct[2] << 8) | oct[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${g1}:${g2}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;
  const nums = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    nums.push(parseInt(part, 16));
  }
  return nums;
}

export function isBlockedIpAddress(ipRaw = '') {
  const ip = String(ipRaw || '').trim().toLowerCase();
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    return parts.length !== 4 || isBlockedIpv4Octets(parts[0], parts[1], parts[2]);
  }
  if (net.isIPv6(ip)) {
    const g = parseIpv6ToGroups(ip);
    if (!g) return true;
    const isAllZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: (unspecified) or ::1 (loopback)
    if (isAllZeroPrefix5 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96) — catches BOTH compressed and expanded forms like 0:0:0:0:0:ffff:7f00:1!
    if (isAllZeroPrefix5 && g[5] === 0xffff) {
      return isBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff);
    }
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

function isTunFakeIp(ipRaw = '') {
  const ip = String(ipRaw || '').trim().toLowerCase().split('%')[0];
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 198 && (b === 18 || b === 19);
  }
  return false;
}

async function resolvePublicHost(urlStr, dnsLookupFn) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    throw new Error('上游地址无效');
  }
  if (u.protocol !== 'https:') {
    throw new Error('安全限制：仅允许 HTTPS 连接');
  }
  if (u.username || u.password) {
    throw new Error('安全限制：不允许在 URL 中嵌入凭据');
  }
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('安全限制：拒绝访问本机或内网域名');
  }
  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) throw new Error('安全限制：拒绝访问私网或回环 IP');
    return { url: u, host, pinnedIp: host, family: net.isIPv6(host) ? 6 : 4 };
  }
  const records = await dnsLookupFn(host, { all: true, verbatim: true });
  if (!Array.isArray(records) || !records.length) {
    throw new Error(`DNS 解析失败：${host}`);
  }
  for (const rec of records) {
    if (!rec?.address || (isBlockedIpAddress(rec.address) && !isTunFakeIp(rec.address))) {
      throw new Error(`安全限制：目标主机解析到受保护的内网地址 (${host})`);
    }
  }
  const chosen = records.find((r) => r.family === 4) || records[0];
  return { url: u, host, pinnedIp: chosen.address, family: chosen.family || (net.isIPv6(chosen.address) ? 6 : 4) };
}

function selectPrimarySafeTensorFile(files = []) {
  const list = Array.isArray(files) ? files : [];
  const isSafe = (f) => {
    if (!f || typeof f !== 'object') return false;
    const fmt = String(f?.metadata?.format || '').toLowerCase();
    const name = String(f?.name || '').toLowerCase();
    return fmt === 'safetensor' || name.endsWith('.safetensors');
  };
  const safeFiles = list.filter(isSafe);
  if (!safeFiles.length) return null;
  return safeFiles.find((f) => f.primary === true && String(f.type || '').toLowerCase() === 'model')
    || safeFiles.find((f) => f.primary === true)
    || safeFiles.find((f) => String(f.type || '').toLowerCase() === 'model')
    || safeFiles[0];
}

function redactKeyFromText(text = '', apiKey = '') {
  let out = String(text || '');
  const cleanKey = String(apiKey || '').trim();
  if (cleanKey && cleanKey.length >= 6) {
    const escKey = cleanKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escKey, 'g'), '[REDACTED_CIVITAI_KEY]');
  }
  return out;
}

export function createCivitaiClient({
  dataDir,
  getConfig,
  isEnabled = () => true,
  fetchFn = (url, init) => fetchWithApiProxy(url, init),
  httpsModule = https,
  dnsLookupFn = (hostname, opts) => dns.promises.lookup(hostname, opts),
  onImported = null,
} = {}) {
  const imports = new Map(); // id -> job
  const activeByVersionId = new Map(); // versionId -> id
  const pendingVersionStarts = new Map(); // versionId -> Promise<job>
  const activeByTargetPath = new Map(); // canonicalPath -> id
  const abortById = new Map(); // id -> AbortController

  function pruneImportsMap(maxEntries = 100) {
    if (imports.size < maxEntries) return;
    for (const [id, entry] of imports.entries()) {
      if (imports.size < maxEntries) break;
      if (['completed', 'failed', 'cancelled'].includes(entry?.status)) {
        imports.delete(id);
      }
    }
  }

  function getApiKey() {
    return String(getConfig?.()?.civitaiApiKey || '').trim();
  }

  function isFilenameInstalled(filename, precomputedRoots = null) {
    const cleanName = String(filename || '').trim();
    if (!cleanName) return false;
    const roots = Array.isArray(precomputedRoots)
      ? precomputedRoots
      : (() => {
          const cfg = getConfig?.() || {};
          return resolveModelSearchRoots({ comfyDir: cfg.comfyDir || '', comfyModelsDir: cfg.comfyModelsDir || '' });
        })();
    for (const r of roots) {
      const p1 = path.join(r.modelsDir, 'loras', 'agentchat-external', cleanName);
      const p2 = path.join(r.modelsDir, 'loras', cleanName);
      if (fs.existsSync(p1) || fs.existsSync(p2)) return true;
    }
    return false;
  }

  async function fetchCivitaiJson(apiPath) {
    const url = `${CIVITAI_ORIGIN}${apiPath}`;
    const apiKey = getApiKey();
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let resp;
    try {
      resp = await fetchFn(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (err) {
      const rawMsg = redactKeyFromText(err?.message || err, apiKey);
      const hint = /fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network/i.test(rawMsg)
        ? '（请确认已开启代理/系统代理或 TUN 模式）'
        : '';
      throw new Error(`连接 Civitai 失败：${rawMsg}${hint}`);
    }

    const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        throw Object.assign(new Error('Civitai 拒绝访问（401/403）：请检查设置中的 Civitai API Key 是否有效'), { status: resp.status });
      }
      if (resp.status === 429) {
        throw Object.assign(new Error('Civitai 请求过于频繁（429），请稍后再试'), { status: 429 });
      }
      throw Object.assign(new Error(`Civitai 接口返回错误 (${resp.status})`), { status: resp.status });
    }
    if (!ct.includes('application/json')) {
      throw new Error('Civitai 返回了非 JSON 响应（可能被网络代理或防火墙拦截）');
    }
    try {
      return await resp.json();
    } catch {
      throw new Error('解析 Civitai JSON 响应失败');
    }
  }

  async function searchModels({
    query = '',
    baseModel = '',
    sort = 'Most Downloaded',
    nsfw = false,
    limit = 20,
    cursor = '',
    page = 1,
  } = {}) {
    const cleanQuery = stripControlChars(query).slice(0, 160);
    const cleanLimit = Math.max(1, Math.min(30, Number(limit) || 20));
    const cleanSort = ALLOWED_SORTS.has(sort) ? sort : (cleanQuery ? 'Relevance' : 'Most Downloaded');
    const cleanBase = ALLOWED_BASE_MODELS.get(String(baseModel || '').trim()) || '';
    const cleanCursor = String(cursor || '').trim();
    const allowNsfw = nsfw === true || nsfw === 'true' || nsfw === '1';

    let rawItems = [];
    let rawNextCursor = '';

    // 1. Direct Civitai model URL or pure numeric model ID lookup
    const urlMatch = cleanQuery.match(CIVITAI_MODEL_URL_RE) || cleanQuery.match(CIVITAI_PURE_ID_RE);
    if (urlMatch) {
      const directId = urlMatch[1];
      const model = await fetchCivitaiJson(`/api/v1/models/${encodeURIComponent(directId)}`);
      if (model && typeof model === 'object' && model.id) {
        rawItems = [model];
      }
    } else {
      const params = new URLSearchParams();
      params.set('limit', String(cleanLimit));
      params.append('types', 'LORA');
      params.append('types', 'LoCon');
      params.append('types', 'DoRA');
      // Only pass `sort` when not doing Relevance keyword search (Civitai v1 API breaks relevance when forced to Most Downloaded)
      if (cleanSort !== 'Relevance') {
        params.set('sort', cleanSort);
      }
      params.set('nsfw', allowNsfw ? 'true' : 'false');
      if (cleanBase) params.set('baseModels', cleanBase);

      let hasSearchFilter = false;
      if (cleanQuery.startsWith('#') && cleanQuery.length > 1) {
        params.set('tag', cleanQuery.slice(1).trim());
        hasSearchFilter = true;
      } else if (cleanQuery.startsWith('@') && cleanQuery.length > 1) {
        params.set('username', cleanQuery.slice(1).trim());
        hasSearchFilter = true;
      } else if (cleanQuery) {
        params.set('query', cleanQuery);
        hasSearchFilter = true;
      }

      if (hasSearchFilter) {
        // Civitai forbids `page` when `query` is present — use validated `cursor` only!
        if (cleanCursor && SAFE_CURSOR_RE.test(cleanCursor)) {
          params.set('cursor', cleanCursor);
        }
      } else if (cleanCursor && SAFE_CURSOR_RE.test(cleanCursor)) {
        params.set('cursor', cleanCursor);
      } else {
        const cleanPage = Math.max(1, Math.min(50, Number(page) || 1));
        if (cleanPage > 1) params.set('page', String(cleanPage));
      }

      const data = await fetchCivitaiJson(`/api/v1/models?${params.toString()}`);
      rawItems = Array.isArray(data?.items) ? data.items : [];
      rawNextCursor = String(data?.metadata?.nextCursor || '').trim();
    }

    const items = [];
    const baseLower = cleanBase.toLowerCase();

    const cfg = getConfig?.() || {};
    const sharedRoots = resolveModelSearchRoots({ comfyDir: cfg.comfyDir || '', comfyModelsDir: cfg.comfyModelsDir || '' });

    for (const m of rawItems) {
      const versions = Array.isArray(m?.modelVersions) ? m.modelVersions : [];
      const validVersions = [];
      for (const v of versions) {
        const f = selectPrimarySafeTensorFile(v?.files);
        if (f && VERSION_ID_RE.test(String(v?.id || ''))) {
          const versionId = String(v.id);
          const safeFile = sanitizeCivitaiFilename(f.name, versionId);
          const trainedWords = Array.isArray(v.trainedWords)
            ? v.trainedWords.map((w) => stripControlChars(w).slice(0, 120)).filter(Boolean).slice(0, 12)
            : [];
          const imgs = Array.isArray(v.images) ? v.images : [];
          const filteredImgs = imgs.filter((i) => i && (!allowNsfw ? (Number(i?.nsfwLevel || 1) <= 1) : true));
          const displayImgs = (filteredImgs.length ? filteredImgs : imgs.slice(0, 1))
            .map((i) => ({
              thumbUrl: sanitizeCivitaiPreviewUrl(i?.url || '', 450),
              fullUrl: sanitizeCivitaiPreviewUrl(i?.url || '', 960),
              prompt: stripControlChars(i?.meta?.prompt || '').slice(0, 1000),
            }))
            .filter((i) => i.thumbUrl)
            .slice(0, 8);
          const previewUrl = displayImgs[0]?.thumbUrl || '';
          const baseModelStr = stripControlChars(v.baseModel || '').slice(0, 60);
          const sha = String(f?.hashes?.SHA256 || '').trim().toLowerCase();
          validVersions.push({
            versionId,
            versionName: stripControlChars(v.name || '').slice(0, 60),
            baseModel: baseModelStr,
            family: mapCivitaiBaseModelToFamily(baseModelStr),
            trainedWords,
            filename: safeFile,
            sizeBytes: Math.max(0, Math.round(Number(f.sizeKB || 0) * 1024)),
            sha256: SHA256_HEX_RE.test(sha) ? sha : '',
            previewUrl,
            images: displayImgs,
            description: stripCivitaiHtml(v.description || '', 1200),
            alreadyInstalled: isFilenameInstalled(safeFile, sharedRoots),
          });
          if (validVersions.length >= 12) break;
        }
      }
      if (!validVersions.length) continue;

      const chosen = (baseLower
        ? validVersions.find((v) => v.baseModel.toLowerCase().includes(baseLower))
        : null) || validVersions[0];

      items.push({
        modelId: String(m.id || ''),
        versionId: chosen.versionId,
        name: stripControlChars(m.name || 'Unnamed LoRA').slice(0, 120),
        versionName: chosen.versionName,
        creator: stripControlChars(m?.creator?.username || '').slice(0, 60),
        baseModel: chosen.baseModel,
        family: chosen.family,
        trainedWords: chosen.trainedWords,
        filename: chosen.filename,
        sizeBytes: chosen.sizeBytes,
        sha256: chosen.sha256,
        previewUrl: chosen.previewUrl,
        images: chosen.images || [],
        description: stripCivitaiHtml(m.description || '', 1800),
        tags: (Array.isArray(m.tags) ? m.tags : []).map((t) => stripControlChars(t).slice(0, 40)).filter(Boolean).slice(0, 12),
        nsfw: Boolean(m.nsfw),
        downloads: Number(m?.stats?.downloadCount || 0),
        likes: Number(m?.stats?.thumbsUpCount || m?.stats?.favoriteCount || 0),
        modelUrl: `https://civitai.com/models/${encodeURIComponent(String(m.id || ''))}`,
        alreadyInstalled: chosen.alreadyInstalled,
        versions: validVersions,
      });
    }

    const nextCursor = rawNextCursor && rawNextCursor !== cleanCursor && SAFE_CURSOR_RE.test(rawNextCursor)
      ? rawNextCursor
      : '';

    return {
      items,
      nextCursor,
      hasMore: Boolean(nextCursor),
    };
  }

  async function openDownloadStreamWithRedirects(initialUrl, { signal, apiKey, rangeHeader = '' } = {}) {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const target = await resolvePublicHost(currentUrl, dnsLookupFn);
      const isExactCivitai = target.host === CIVITAI_HOST;
      const reqHeaders = {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
      };
      if (rangeHeader && !isExactCivitai) {
        reqHeaders.Range = rangeHeader;
      } else if (rangeHeader && hop > 0) {
        reqHeaders.Range = rangeHeader;
      }
      // CRITICAL: ONLY send Authorization to exact `civitai.com`; NEVER forward to redirected CDN/R2/S3 hosts!
      if (isExactCivitai && apiKey) {
        reqHeaders.Authorization = `Bearer ${apiKey}`;
      }

      const res = await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('ABORTED'));
        const req = httpsModule.request({
          protocol: 'https:',
          hostname: target.host,
          port: target.url.port ? Number(target.url.port) : 443,
          path: `${target.url.pathname}${target.url.search}`,
          method: 'GET',
          headers: reqHeaders,
          servername: target.host,
          lookup: (_h, opts, cb) => {
            if (typeof opts === 'function') return opts(null, target.pinnedIp, target.family);
            if (opts && opts.all) return cb(null, [{ address: target.pinnedIp, family: target.family }]);
            return cb(null, target.pinnedIp, target.family);
          },
        }, resolve);

        const onAbort = () => {
          req.destroy(new Error('ABORTED'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        req.on('error', (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        });
        req.on('response', () => {
          signal?.removeEventListener('abort', onAbort);
          try { req.setTimeout(0); } catch {}
        });
        req.setTimeout(30_000, () => {
          req.destroy(new Error('下载连接超时'));
        });
        req.end();
      });

      const status = Number(res.statusCode || 0);
      if ([301, 302, 303, 307, 308].includes(status)) {
        const loc = String(res.headers?.location || '').trim();
        res.resume();
        if (!loc) throw new Error('下载重定向缺少 Location 头');
        currentUrl = new URL(loc, target.url).toString();
        continue;
      }

      if (status === 401 || status === 403) {
        res.resume();
        if (isExactCivitai) {
          throw Object.assign(new Error('Civitai 要求登录/API Key 才能下载此模型，请先在设置中填写 Civitai API Key 后重试'), { statusCode: status, isCivitaiAuth: true });
        }
        throw Object.assign(new Error('模型对象存储链接拒绝访问或已过期（403），请重新点击导入'), { statusCode: status, isExpiredSignedUrl: true });
      }
      if (status !== 200 && status !== 206) {
        res.resume();
        throw Object.assign(new Error(`模型下载失败（HTTP ${status}）`), { statusCode: status });
      }

      const ct = String(res.headers?.['content-type'] || '').toLowerCase();
      if (ct.includes('text/html')) {
        res.resume();
        throw new Error('上游返回了 HTML 网页而非模型文件（可能需要 Civitai API Key 或模型已下架）');
      }
      res._finalResolvedUrl = currentUrl;
      return res;
    }
    throw new Error('下载重定向次数过多');
  }

  function sanitizeJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      versionId: job.versionId,
      modelId: job.modelId,
      name: job.name,
      filename: job.filename,
      relativePath: job.relativePath || '',
      status: job.status,
      bytesDownloaded: Number(job.bytesDownloaded || 0),
      totalBytes: Number(job.totalBytes || 0),
      speedBytesPerSec: Number(job.speedBytesPerSec || 0),
      segments: Number(job.segments || 1),
      percent: job.totalBytes > 0 ? Math.min(100, Math.round((Number(job.bytesDownloaded || 0) / Number(job.totalBytes)) * 100)) : 0,
      error: job.error || '',
      createdAt: job.createdAt,
      finishedAt: job.finishedAt || 0,
    };
  }

  function listImports() {
    return [...imports.values()]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 30)
      .map(sanitizeJob);
  }

  function cancelImport(id) {
    const job = imports.get(String(id || '').trim());
    if (!job) throw Object.assign(new Error('导入任务不存在'), { status: 404 });
    const ac = abortById.get(job.id);
    if (ac) ac.abort();
    if (['queued', 'downloading', 'verifying'].includes(job.status)) {
      job.status = 'cancelled';
      job.error = '已取消导入';
      job.finishedAt = Date.now();
    }
    return sanitizeJob(job);
  }

  async function startImport({
    versionId = '',
    aliases = '',
    category = '',
    recommendedStrength = 0.75,
    overwrite = false,
  } = {}) {
    const cleanVerId = String(versionId || '').trim();
    if (!VERSION_ID_RE.test(cleanVerId)) {
      throw Object.assign(new Error('无效的 Civitai 模型版本 ID'), { status: 400 });
    }
    const existingId = activeByVersionId.get(cleanVerId);
    if (existingId && imports.has(existingId)) {
      return sanitizeJob(imports.get(existingId));
    }
    if (pendingVersionStarts.has(cleanVerId)) {
      return pendingVersionStarts.get(cleanVerId);
    }

    const startTaskPromise = (async () => {
      const cfg = getConfig?.() || {};
      const resolvedModels = resolvePrimaryModelsRoot({ comfyDir: cfg.comfyDir || '', comfyModelsDir: cfg.comfyModelsDir || '' });
      if (!resolvedModels.ok || !resolvedModels.modelsDir) {
        throw Object.assign(new Error(resolvedModels.error || '请先在设置中配置 ComfyUI 目录或独立模型目录'), { status: 400 });
      }

      // Fetch authoritative metadata from Civitai API (never trust client-supplied URL/hash)
      const verData = await fetchCivitaiJson(`/api/v1/model-versions/${cleanVerId}`);
      if (!isEnabled()) {
        throw Object.assign(new Error('Civitai 扩展已停用，已中止导入'), { status: 403 });
      }
      // Re-check after await to eliminate concurrent duplicate-start race
      const afterAwaitId = activeByVersionId.get(cleanVerId);
      if (afterAwaitId && imports.has(afterAwaitId)) {
        return sanitizeJob(imports.get(afterAwaitId));
      }
    const fileSpec = selectPrimarySafeTensorFile(verData?.files);
    if (!fileSpec) {
      throw Object.assign(new Error('该模型版本不含安全的 .safetensors 文件，已拒绝导入'), { status: 400 });
    }
    const expectedBytes = Math.max(0, Math.round(Number(fileSpec.sizeKB || 0) * 1024));
    if (expectedBytes > MAX_LORA_BYTES) {
      throw Object.assign(new Error('该 LoRA 超过 2 GB 上限，暂不支持一键导入'), { status: 400 });
    }

    const safeFilename = sanitizeCivitaiFilename(fileSpec.name, cleanVerId);
    const lorasRoot = path.join(resolvedModels.modelsDir, 'loras');
    const extDir = path.join(lorasRoot, 'agentchat-external');
    fs.mkdirSync(extDir, { recursive: true });
    const realExtDir = fs.realpathSync(extDir);
    if (!isPathWithinRoot(resolvedModels.baseRoot, realExtDir, { allowEqual: false })) {
      throw Object.assign(new Error('安全限制：目标 LoRA 目录越界或包含符号链接'), { status: 400 });
    }
    const finalPath = path.join(realExtDir, safeFilename);
    const finalCanon = canonicalCmp(finalPath);
    if (activeByTargetPath.has(finalCanon)) {
      const dupId = activeByTargetPath.get(finalCanon);
      if (dupId && imports.has(dupId)) return sanitizeJob(imports.get(dupId));
    }
    if (fs.existsSync(finalPath) && !overwrite) {
      const lst = fs.lstatSync(finalPath);
      if (lst.isSymbolicLink() || lst.isDirectory()) {
        throw Object.assign(new Error('安全限制：目标路径为符号链接或目录'), { status: 400 });
      }
      throw Object.assign(new Error(`本机已存在同名 LoRA：agentchat-external/${safeFilename}`), { status: 409 });
    }

    const modelId = String(verData?.modelId || '');
    const modelName = stripControlChars(verData?.model?.name || verData?.name || safeFilename).slice(0, 120);
    const baseModelStr = stripControlChars(verData?.baseModel || '').slice(0, 60);
    const family = mapCivitaiBaseModelToFamily(baseModelStr);
    const trainedWords = Array.isArray(verData?.trainedWords)
      ? verData.trainedWords.map((w) => stripControlChars(w).slice(0, 120)).filter(Boolean).slice(0, 16)
      : [];
    const expectedSha256 = String(fileSpec?.hashes?.SHA256 || '').trim().toLowerCase();

    const jobId = `civ_${crypto.randomBytes(6).toString('hex')}`;
    const job = {
      id: jobId,
      versionId: cleanVerId,
      modelId,
      name: modelName,
      filename: safeFilename,
      relativePath: `agentchat-external/${safeFilename}`,
      status: 'downloading',
      bytesDownloaded: 0,
      totalBytes: expectedBytes,
      error: '',
      createdAt: Date.now(),
      finishedAt: 0,
    };
    const ac = new AbortController();
    pruneImportsMap(100);
    imports.set(jobId, job);
    activeByVersionId.set(cleanVerId, jobId);
    activeByTargetPath.set(finalCanon, jobId);
    abortById.set(jobId, ac);

    // Run async download in background so HTTP responds immediately with job handle
    const apiKey = getApiKey();
    const partPath = path.join(realExtDir, `.${safeFilename}.${jobId}.civitai.part`);
    const downloadUrl = `${CIVITAI_ORIGIN}/api/download/models/${cleanVerId}?type=Model&format=SafeTensor`;

    (async () => {
      let ws = null;
      let fh = null;
      try {
        let speedSampleAt = Date.now();
        let speedSampleBytes = 0;
        const recordProgress = (delta) => {
          if (delta <= 0) return;
          job.bytesDownloaded += delta;
          const now = Date.now();
          const dtMs = now - speedSampleAt;
          if (dtMs >= 600) {
            const inst = Math.round(((job.bytesDownloaded - speedSampleBytes) * 1000) / dtMs);
            job.speedBytesPerSec = job.speedBytesPerSec > 0
              ? Math.round(job.speedBytesPerSec * 0.45 + inst * 0.55)
              : inst;
            speedSampleAt = now;
            speedSampleBytes = job.bytesDownloaded;
          }
        };

        const isRetryableSegError = (err) => {
          if (!err || err.message === 'ABORTED' || ac.signal.aborted) return false;
          if (err.isCivitaiAuth) return false;
          if (err.isExpiredSignedUrl) return true;
          if (err.statusCode && CIVITAI_TRANSIENT_HTTP.has(Number(err.statusCode))) return true;
          const msg = String(err.message || '');
          const code = String(err.code || '').toUpperCase();
          if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(code)) return true;
          return /超时|中断|提前关闭|socket|reset|hang up|TLS|aborted|403/i.test(msg);
        };

        // Probe final CDN/R2 URL with `Range: bytes=0-0` (if upstream ignores Range and returns 200, stream it directly!)
        const probeRes = await openDownloadStreamWithRedirects(downloadUrl, { signal: ac.signal, apiKey, rangeHeader: 'bytes=0-0' });
        const probeStatus = Number(probeRes.statusCode || 0);
        const rangeInfo = probeStatus === 206 ? parseContentRangeTotal(probeRes.headers?.['content-range']) : null;
        let actualSha = '';

        if (probeStatus === 206 && rangeInfo && rangeInfo.total > 0) {
          probeRes.resume();
          const totalBytes = rangeInfo.total;
          if (totalBytes > MAX_LORA_BYTES) {
            throw new Error('模型文件超过 2 GB 上限');
          }
          job.totalBytes = totalBytes;
          let activeCdnUrl = probeRes._finalResolvedUrl || downloadUrl;

          const segCount = totalBytes >= CIVITAI_MIN_PARALLEL_BYTES
            ? Math.min(CIVITAI_PARALLEL_SEGMENTS, Math.max(2, Math.floor(totalBytes / CIVITAI_SEGMENT_MIN_BYTES)))
            : 1;
          job.segments = segCount;

          fh = await fs.promises.open(partPath, 'wx', 0o600);
          await fh.truncate(totalBytes);

          const chunkSize = Math.ceil(totalBytes / segCount);
          const segments = [];
          for (let i = 0; i < segCount; i += 1) {
            const start = i * chunkSize;
            const end = Math.min(totalBytes - 1, (i + 1) * chunkSize - 1);
            if (start <= end) segments.push({ idx: i, start, end });
          }

          let refreshPromise = null;
          const refreshCdnUrl = async () => {
            if (!refreshPromise) {
              refreshPromise = (async () => {
                const r = await openDownloadStreamWithRedirects(downloadUrl, { signal: ac.signal, apiKey, rangeHeader: 'bytes=0-0' });
                r.resume();
                if (r._finalResolvedUrl) activeCdnUrl = r._finalResolvedUrl;
              })().finally(() => { refreshPromise = null; });
            }
            return refreshPromise;
          };

          const downloadSegment = async (seg) => {
            let pos = seg.start;
            let attempt = 0;
            while (pos <= seg.end) {
              if (ac.signal.aborted) throw new Error('ABORTED');
              try {
                const segRes = await openDownloadStreamWithRedirects(activeCdnUrl, {
                  signal: ac.signal,
                  apiKey,
                  rangeHeader: `bytes=${pos}-${seg.end}`,
                });
                const st = Number(segRes.statusCode || 0);
                if (st !== 206) {
                  segRes.resume();
                  throw Object.assign(new Error(`分片下载未返回 206（HTTP ${st}）`), { statusCode: st });
                }
                const expectedLen = seg.end - pos + 1;
                let receivedInReq = 0;
                let queuedPos = pos;
                await new Promise((resolve, reject) => {
                  let settled = false;
                  let resEnded = false;
                  let writeChain = Promise.resolve();
                  const cleanup = () => {
                    ac.signal.removeEventListener('abort', onAbort);
                    try { segRes.setTimeout?.(0); } catch {}
                  };
                  const fail = (err) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    try { segRes.destroy(); } catch {}
                    writeChain.finally(() => reject(err));
                  };
                  const onAbort = () => fail(new Error('ABORTED'));
                  ac.signal.addEventListener('abort', onAbort, { once: true });
                  segRes.setTimeout?.(30_000, () => fail(new Error('下载数据流超时')));
                  segRes.once('aborted', () => fail(new Error('下载连接意外中断')));
                  segRes.on('error', fail);
                  segRes.on('data', (chunk) => {
                    if (settled) return;
                    const remaining = (seg.end - queuedPos + 1);
                    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
                    if (!slice.length) return;
                    const writeOffset = queuedPos;
                    queuedPos += slice.length;
                    segRes.pause();
                    writeChain = writeChain.then(async () => {
                      if (ac.signal.aborted) return;
                      await fh.write(slice, 0, slice.length, writeOffset);
                      pos = Math.max(pos, writeOffset + slice.length);
                      receivedInReq += slice.length;
                      recordProgress(slice.length);
                      if (!settled && !resEnded) segRes.resume();
                    }).catch(fail);
                  });
                  segRes.once('end', () => {
                    resEnded = true;
                    writeChain.then(() => {
                      if (settled) return;
                      if (receivedInReq < expectedLen && pos <= seg.end) {
                        return fail(new Error('下载连接提前关闭'));
                      }
                      settled = true;
                      cleanup();
                      resolve();
                    }).catch(fail);
                  });
                  segRes.once('close', () => {
                    if (!settled && !resEnded && segRes.complete !== true) {
                      fail(new Error('下载连接提前关闭'));
                    }
                  });
                });
                attempt = 0;
              } catch (err) {
                if (!isRetryableSegError(err) || attempt >= CIVITAI_SEGMENT_MAX_RETRIES) {
                  throw err;
                }
                attempt += 1;
                if (err.isExpiredSignedUrl) {
                  await refreshCdnUrl().catch(() => {});
                }
                const delayMs = Math.min(6000, 800 * (2 ** Math.min(attempt - 1, 3)));
                await waitAbortable(delayMs, ac.signal);
              }
            }
          };

          await Promise.all(segments.map((seg) => downloadSegment(seg)));
          await fh.close();
          fh = null;

          job.status = 'verifying';
          validateSafetensorsFile(partPath);
          if (SHA256_HEX_RE.test(expectedSha256)) {
            actualSha = await computeFileSha256(partPath);
          }
        } else {
          // Single-stream fallback (when upstream/mock returns 200 without Range 206)
          job.segments = 1;
          const res = probeRes;
          const contentLen = Number(res.headers?.['content-length'] || 0);
          if (contentLen > MAX_LORA_BYTES) {
            res.resume();
            throw new Error('模型文件超过 2 GB 上限');
          }
          if (contentLen > 0) job.totalBytes = contentLen;

          const hasher = crypto.createHash('sha256');
          ws = fs.createWriteStream(partPath, { flags: 'wx', mode: 0o600 });

          await new Promise((resolve, reject) => {
            let settled = false;
            let resEnded = false;
            const cleanupListeners = () => {
              ac.signal.removeEventListener('abort', onAbort);
              try { res.setTimeout?.(0); } catch {}
            };
            const fail = (err) => {
              if (settled) return;
              settled = true;
              cleanupListeners();
              try { res.destroy(); } catch {}
              try { ws.destroy(); } catch {}
              reject(err);
            };
            const onAbort = () => fail(new Error('ABORTED'));
            ac.signal.addEventListener('abort', onAbort, { once: true });
            res.setTimeout?.(45_000, () => fail(new Error('下载数据流超时')));
            res.once('end', () => { resEnded = true; });
            res.once('aborted', () => fail(new Error('下载连接意外中断')));
            res.once('close', () => {
              if (!settled && !resEnded && res.complete !== true) fail(new Error('下载连接提前关闭'));
            });

            res.on('data', (chunk) => {
              recordProgress(chunk.length);
              if (job.bytesDownloaded > MAX_LORA_BYTES) {
                return fail(new Error('下载字节数超过 2 GB 上限'));
              }
              hasher.update(chunk);
            });
            res.on('error', fail);
            ws.on('error', fail);
            ws.on('finish', () => {
              if (!settled) {
                settled = true;
                cleanupListeners();
                resolve();
              }
            });
            res.pipe(ws);
          });

          job.status = 'verifying';
          // 1. Validate SafeTensor 8-byte header & tensor table
          validateSafetensorsFile(partPath);
          // 2. Verify SHA-256 against Civitai authoritative hash when present
          actualSha = hasher.digest('hex').toLowerCase();
        }
        if (SHA256_HEX_RE.test(expectedSha256) && actualSha !== expectedSha256) {
          throw new Error('文件 SHA-256 校验不匹配，已自动删除损坏文件');
        }
        // 3. Re-verify target containment right before atomic rename
        const realExtAgain = fs.realpathSync(extDir);
        if (!isPathWithinRoot(resolvedModels.baseRoot, realExtAgain, { allowEqual: false })) {
          throw new Error('安全限制：写入前目录越界校验失败');
        }
        const safeFinal = path.join(realExtAgain, safeFilename);
        if (fs.existsSync(safeFinal)) {
          const lst = fs.lstatSync(safeFinal);
          if (lst.isSymbolicLink() || lst.isDirectory()) {
            throw new Error('安全限制：目标文件不能是符号链接或目录');
          }
        }
        fs.renameSync(partPath, safeFinal);

        // 4. Write metadata atomically into lora-meta.json
        const cleanAlias = stripControlChars(aliases || modelName).slice(0, 200);
        const strength = Number.isFinite(Number(recommendedStrength))
          ? Math.max(-2, Math.min(2, Number(recommendedStrength)))
          : 0.75;
        const civTagsStr = Array.isArray(verData?.model?.tags) ? verData.model.tags.join(' ') : '';
        const autoCat = category || (
          /(?:^|[\s_\-\[\(（【])(?:style|画风|质感|lighting|aesthetic|concept|background|3d|watercolor)(?:$|[\s_\-\]\)）】])/i.test(`${modelName} ${civTagsStr}`)
            ? 'style'
            : (/(?:character|角色)/i.test(`${modelName} ${civTagsStr}`) ? 'character' : undefined)
        );
        updateLoraMeta({
          dataDir,
          loraName: job.relativePath,
          triggerWords: trainedWords.join(', '),
          aliases: cleanAlias,
          category: autoCat,
          recommendedStrength: strength,
          family,
          notes: `Civitai #${modelId} v${cleanVerId} (${baseModelStr || family})`,
          source: 'civitai',
          isNew: true,
          importedAt: Date.now(),
        });

        job.status = 'completed';
        job.finishedAt = Date.now();
        // Persist rich snapshot into civitai-saved.json so users can always inspect description & examples later
        try {
          const verImgs = (Array.isArray(verData?.images) ? verData.images : []).slice(0, 8).map((i) => ({
            thumbUrl: sanitizeCivitaiPreviewUrl(i?.url || '', 450),
            fullUrl: sanitizeCivitaiPreviewUrl(i?.url || '', 960),
            prompt: stripControlChars(i?.meta?.prompt || '').slice(0, 1000),
          })).filter((i) => i.thumbUrl);
          let fullModelDesc = stripCivitaiHtml(verData?.model?.description || '', 1800);
          let modelTags = Array.isArray(verData?.model?.tags) ? verData.model.tags : [];
          let creatorName = stripControlChars(verData?.model?.creator?.username || '').slice(0, 60);
          if (!fullModelDesc && modelId && /^\d+$/.test(modelId)) {
            const mDetail = await fetchCivitaiJson(`/api/v1/models/${encodeURIComponent(modelId)}`).catch(() => null);
            if (mDetail) {
              fullModelDesc = stripCivitaiHtml(mDetail.description || '', 1800);
              if (Array.isArray(mDetail.tags)) modelTags = mDetail.tags;
              if (mDetail.creator?.username) creatorName = stripControlChars(mDetail.creator.username).slice(0, 60);
            }
          }
          const verDesc = stripCivitaiHtml(verData?.description || '', 1200);
          recordDownloadedSnapshot({
            modelId,
            versionId: cleanVerId,
            name: cleanAlias || modelName,
            versionName: stripControlChars(verData?.name || '').slice(0, 60),
            creator: creatorName,
            baseModel: baseModelStr,
            family,
            trainedWords,
            filename: safeFilename,
            sizeBytes: expectedBytes,
            previewUrl: verImgs[0]?.thumbUrl || '',
            images: verImgs,
            description: fullModelDesc,
            tags: modelTags,
            modelUrl: modelId ? `https://civitai.com/models/${modelId}` : '',
            versions: [{
              versionId: cleanVerId,
              versionName: stripControlChars(verData?.name || '').slice(0, 60),
              baseModel: baseModelStr,
              family,
              trainedWords,
              filename: safeFilename,
              sizeBytes: expectedBytes,
              previewUrl: verImgs[0]?.thumbUrl || '',
              images: verImgs,
              description: verDesc,
            }],
          });
        } catch {}
        try { onImported?.(job); } catch {}
      } catch (err) {
        if (fh) {
          await fh.close().catch(() => {});
          fh = null;
        }
        if (ws && !ws.closed) {
          await new Promise((r) => {
            const t = setTimeout(r, 1500);
            t.unref?.();
            ws.once('close', () => { clearTimeout(t); r(); });
          });
        }
        await fs.promises.unlink(partPath).catch(() => {});
        if (job.status !== 'cancelled') {
          job.status = err?.message === 'ABORTED' ? 'cancelled' : 'failed';
          job.error = err?.message === 'ABORTED' ? '已取消导入' : redactKeyFromText(err?.message || String(err), apiKey);
          job.finishedAt = Date.now();
        }
      } finally {
        activeByVersionId.delete(cleanVerId);
        activeByTargetPath.delete(finalCanon);
        abortById.delete(jobId);
      }
    })();

      return sanitizeJob(job);
    })();

    pendingVersionStarts.set(cleanVerId, startTaskPromise);
    try {
      return await startTaskPromise;
    } finally {
      if (pendingVersionStarts.get(cleanVerId) === startTaskPromise) {
        pendingVersionStarts.delete(cleanVerId);
      }
    }
  }

  const savedFilePath = dataDir ? path.join(dataDir, 'comfy-studio', 'civitai-saved.json') : '';

  function readSavedStore() {
    if (!savedFilePath) return { favorites: [], downloaded: [] };
    try {
      if (!fs.existsSync(savedFilePath)) return { favorites: [], downloaded: [] };
      const parsed = JSON.parse(fs.readFileSync(savedFilePath, 'utf8'));
      return {
        favorites: Array.isArray(parsed?.favorites) ? parsed.favorites : [],
        downloaded: Array.isArray(parsed?.downloaded) ? parsed.downloaded : [],
      };
    } catch {
      return { favorites: [], downloaded: [] };
    }
  }

  function writeSavedStore(store) {
    if (!savedFilePath) return;
    try {
      fs.mkdirSync(path.dirname(savedFilePath), { recursive: true });
      const tmp = `${savedFilePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        favorites: Array.isArray(store?.favorites) ? store.favorites.slice(0, 300) : [],
        downloaded: Array.isArray(store?.downloaded) ? store.downloaded.slice(0, 300) : [],
      }, null, 2), 'utf8');
      fs.renameSync(tmp, savedFilePath);
    } catch {}
  }

  function sanitizeSavedSnapshot(raw = {}) {
    const modelId = String(raw.modelId || '').trim().slice(0, 40);
    const versionId = String(raw.versionId || '').trim().slice(0, 40);
    if (!modelId && !versionId) return null;
    const cleanImages = (Array.isArray(raw.images) ? raw.images : []).slice(0, 8).map((im) => ({
      thumbUrl: sanitizeCivitaiPreviewUrl(im?.thumbUrl || im?.url || '', 450),
      fullUrl: sanitizeCivitaiPreviewUrl(im?.fullUrl || im?.url || im?.thumbUrl || '', 960),
      prompt: stripControlChars(im?.prompt || '').slice(0, 1000),
    })).filter((im) => im.thumbUrl);
    const cleanVersions = (Array.isArray(raw.versions) ? raw.versions : []).slice(0, 12).map((v) => ({
      versionId: String(v?.versionId || '').trim().slice(0, 40),
      versionName: stripControlChars(v?.versionName || '').slice(0, 60),
      baseModel: stripControlChars(v?.baseModel || '').slice(0, 60),
      family: stripControlChars(v?.family || '').slice(0, 40),
      trainedWords: Array.isArray(v?.trainedWords) ? v.trainedWords.map((w) => stripControlChars(w).slice(0, 120)).filter(Boolean).slice(0, 16) : [],
      filename: stripControlChars(v?.filename || '').slice(0, 160),
      sizeBytes: Math.max(0, Number(v?.sizeBytes) || 0),
      previewUrl: sanitizeCivitaiPreviewUrl(v?.previewUrl || '', 450),
      images: (Array.isArray(v?.images) ? v.images : []).slice(0, 8).map((im) => ({
        thumbUrl: sanitizeCivitaiPreviewUrl(im?.thumbUrl || im?.url || '', 450),
        fullUrl: sanitizeCivitaiPreviewUrl(im?.fullUrl || im?.url || im?.thumbUrl || '', 960),
        prompt: stripControlChars(im?.prompt || '').slice(0, 1000),
      })).filter((im) => im.thumbUrl),
      description: String(v?.description || '').slice(0, 1400),
    })).filter((v) => v.versionId);
    const filename = stripControlChars(raw.filename || cleanVersions[0]?.filename || '').slice(0, 160);
    return {
      modelId: modelId || `v_${versionId}`,
      versionId: versionId || cleanVersions[0]?.versionId || '',
      name: stripControlChars(raw.name || filename || 'Unnamed LoRA').slice(0, 120),
      versionName: stripControlChars(raw.versionName || cleanVersions[0]?.versionName || '').slice(0, 60),
      creator: stripControlChars(raw.creator || '').slice(0, 60),
      baseModel: stripControlChars(raw.baseModel || cleanVersions[0]?.baseModel || '').slice(0, 60),
      family: stripControlChars(raw.family || cleanVersions[0]?.family || '').slice(0, 40),
      trainedWords: Array.isArray(raw.trainedWords) ? raw.trainedWords.map((w) => stripControlChars(w).slice(0, 120)).filter(Boolean).slice(0, 16) : [],
      filename,
      sizeBytes: Math.max(0, Number(raw.sizeBytes) || 0),
      previewUrl: sanitizeCivitaiPreviewUrl(raw.previewUrl || cleanImages[0]?.thumbUrl || '', 450),
      images: cleanImages,
      description: String(raw.description || '').slice(0, 2000),
      tags: (Array.isArray(raw.tags) ? raw.tags : []).map((t) => stripControlChars(t).slice(0, 40)).filter(Boolean).slice(0, 12),
      downloads: Number(raw.downloads || 0),
      likes: Number(raw.likes || 0),
      modelUrl: modelId && /^\d+$/.test(modelId) ? `https://civitai.com/models/${modelId}` : String(raw.modelUrl || ''),
      versions: cleanVersions,
      savedAt: Number(raw.savedAt || Date.now()),
    };
  }

  function recordDownloadedSnapshot(snap) {
    const clean = sanitizeSavedSnapshot(snap);
    if (!clean) return;
    const store = readSavedStore();
    const rest = store.downloaded.filter((x) => !(x.versionId === clean.versionId || (clean.modelId && x.modelId === clean.modelId)));
    store.downloaded = [{ ...clean, downloadedAt: Date.now() }, ...rest].slice(0, 300);
    writeSavedStore(store);
  }

  function toggleFavorite(rawItem = {}) {
    const clean = sanitizeSavedSnapshot(rawItem);
    if (!clean || !clean.modelId) throw Object.assign(new Error('缺少模型信息'), { status: 400 });
    const store = readSavedStore();
    const exists = store.favorites.some((x) => x.modelId === clean.modelId);
    if (exists) {
      store.favorites = store.favorites.filter((x) => x.modelId !== clean.modelId);
    } else {
      store.favorites = [{ ...clean, savedAt: Date.now() }, ...store.favorites].slice(0, 300);
    }
    writeSavedStore(store);
    return { favorited: !exists, favorites: hydrateSavedList(store.favorites) };
  }

  function hydrateSavedList(list = []) {
    const cfg = getConfig?.() || {};
    const sharedRoots = resolveModelSearchRoots({ comfyDir: cfg.comfyDir || '', comfyModelsDir: cfg.comfyModelsDir || '' });
    return (Array.isArray(list) ? list : []).map((it) => {
      const vers = Array.isArray(it.versions) && it.versions.length
        ? it.versions.map((v) => ({ ...v, alreadyInstalled: isFilenameInstalled(v.filename, sharedRoots) }))
        : [{
            versionId: it.versionId,
            versionName: it.versionName || '',
            baseModel: it.baseModel || '',
            family: it.family || '',
            trainedWords: it.trainedWords || [],
            filename: it.filename || '',
            sizeBytes: it.sizeBytes || 0,
            previewUrl: it.previewUrl || '',
            images: it.images || [],
            description: '',
            alreadyInstalled: isFilenameInstalled(it.filename, sharedRoots),
          }];
      return {
        ...it,
        alreadyInstalled: isFilenameInstalled(it.filename, sharedRoots) || vers.some((v) => v.alreadyInstalled),
        versions: vers,
      };
    });
  }

  function getSavedLists() {
    const store = readSavedStore();
    const downloaded = [...store.downloaded];
    const seenModels = new Set(downloaded.map((x) => String(x.modelId || '')));
    const seenFiles = new Set(downloaded.map((x) => String(x.filename || '').toLowerCase()).filter(Boolean));
    // Backfill legacy Civitai imports from lora-meta.json so previously downloaded LoRAs appear immediately
    if (dataDir) {
      try {
        const metaMap = readLoraMetaMap(dataDir);
        const legacy = [];
        for (const [relName, meta] of Object.entries(metaMap || {})) {
          if (!meta || meta.source !== 'civitai') continue;
          const m = /Civitai\s+#(\d+)\s+v(\d+)(?:\s*\(([^)]+)\))?/i.exec(String(meta.notes || ''));
          const fname = path.posix.basename(String(relName || ''));
          if (seenFiles.has(fname.toLowerCase())) continue;
          const modelId = m ? m[1] : '';
          const versionId = m ? m[2] : '';
          if (modelId && seenModels.has(modelId)) continue;
          if (!modelId && !versionId) continue;
          seenModels.add(modelId);
          seenFiles.add(fname.toLowerCase());
          legacy.push({
            modelId,
            versionId,
            name: String(meta.aliases || fname).split(/[,，]/)[0].trim() || fname,
            versionName: versionId ? `v${versionId}` : '',
            creator: '',
            baseModel: m?.[3] || meta.family || '',
            family: meta.family || '',
            trainedWords: String(meta.triggerWords || '').split(',').map((s) => s.trim()).filter(Boolean),
            filename: fname,
            sizeBytes: 0,
            previewUrl: '',
            images: [],
            description: '',
            tags: [],
            downloads: 0,
            likes: 0,
            modelUrl: modelId ? `https://civitai.com/models/${modelId}` : '',
            versions: [],
            downloadedAt: Number(meta.importedAt || meta.updatedAt || 0),
            needsHydrate: true,
          });
        }
        legacy.sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0));
        downloaded.push(...legacy);
      } catch {}
    }
    downloaded.sort((a, b) => Number(b.downloadedAt || b.savedAt || 0) - Number(a.downloadedAt || a.savedAt || 0));
    return {
      favorites: hydrateSavedList(store.favorites),
      downloaded: hydrateSavedList(downloaded),
    };
  }

  function hasActiveImports() {
    return activeByVersionId.size > 0 || pendingVersionStarts.size > 0;
  }

  const translateCache = new Map();

  function polishLoraZhTranslation(text = '') {
    return String(text || '')
      .replace(/推荐重量/g, '推荐权重')
      .replace(/建议重量/g, '建议权重')
      .replace(/权重\s*[:：]\s*/g, '权重：')
      .replace(/触发字/g, '触发词')
      .trim();
  }

  function chunkTextForTranslate(text, maxChunk = 1200) {
    const lines = String(text || '').split('\n');
    const chunks = [];
    let cur = '';
    for (const line of lines) {
      if ((cur.length + line.length + 1) > maxChunk && cur) {
        chunks.push(cur);
        cur = '';
      }
      if (line.length > maxChunk) {
        for (let i = 0; i < line.length; i += maxChunk) {
          chunks.push(line.slice(i, i + maxChunk));
        }
      } else {
        cur = cur ? `${cur}\n${line}` : line;
      }
    }
    if (cur) chunks.push(cur);
    return chunks.slice(0, 4);
  }

  async function translateChunkGoogle(chunk) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(chunk)}`;
    const resp = await fetchFn(url, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const parts = Array.isArray(data?.[0]) ? data[0] : [];
    const out = parts.map((p) => (Array.isArray(p) && typeof p[0] === 'string' ? p[0] : '')).join('');
    if (!out.trim()) throw new Error('empty google result');
    return out;
  }

  async function translateChunkMyMemory(chunk) {
    const subChunks = chunkTextForTranslate(chunk, 450);
    const outParts = [];
    for (const sub of subChunks) {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(sub)}&langpair=en|zh-CN`;
      const resp = await fetchFn(url, {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const translated = String(data?.responseData?.translatedText || '').trim();
      if (!translated || /MYMEMORY WARNING/i.test(translated)) throw new Error('mymemory quota');
      outParts.push(translated);
    }
    return outParts.join('\n');
  }

  async function translateTextToZh(rawText = '') {
    const clean = String(rawText || '').replace(/\r/g, '').trim().slice(0, 3000);
    if (!clean) return { translated: '', provider: 'none', cached: false };
    const cacheKey = crypto.createHash('sha256').update(clean).digest('hex');
    if (translateCache.has(cacheKey)) {
      return { translated: translateCache.get(cacheKey), provider: 'cache', cached: true };
    }
    const chunks = chunkTextForTranslate(clean, 1200);
    let provider = 'google';
    let joined = '';
    try {
      const outs = [];
      for (const ch of chunks) outs.push(await translateChunkGoogle(ch));
      joined = outs.join('\n');
    } catch {
      provider = 'mymemory';
      try {
        const outs = [];
        for (const ch of chunks) outs.push(await translateChunkMyMemory(ch));
        joined = outs.join('\n');
      } catch (err) {
        throw new Error(`免费翻译服务暂时不可用（请确认代理正常后重试）：${err?.message || '网络超时'}`);
      }
    }
    const translated = polishLoraZhTranslation(joined);
    if (translateCache.size >= 200) {
      const firstKey = translateCache.keys().next().value;
      if (firstKey) translateCache.delete(firstKey);
    }
    translateCache.set(cacheKey, translated);
    return { translated, provider, cached: false };
  }

  return {
    searchModels,
    startImport,
    listImports,
    cancelImport,
    hasActiveImports,
    translateTextToZh,
    getSavedLists,
    toggleFavorite,
    recordDownloadedSnapshot,
  };
}
