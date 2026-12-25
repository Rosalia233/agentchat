import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchWithApiProxy, formatApiUpstreamError, formatNetworkFetchError, sanitizeUpstreamErrorText } from './platform-http-proxy.js';

export function maskApiKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function normalizeProfileUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.protocol}//${u.host}${u.pathname}${u.search}`.replace(/\/+$/, '');
    }
  } catch {}
  return s;
}

export function deriveDefaultProfileLabel(baseUrl, apiType = 'openai') {
  const cleanUrl = normalizeProfileUrl(baseUrl);
  const typeTag = String(apiType || '').trim().toLowerCase() === 'anthropic' ? ' (Anthropic)' : '';
  if (!cleanUrl) return `自定义接口${typeTag}`;
  try {
    const u = new URL(cleanUrl);
    const host = u.host || cleanUrl;
    return `${host}${typeTag}`.slice(0, 48);
  } catch {
    return `${cleanUrl.slice(0, 36)}${typeTag}`.slice(0, 48);
  }
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function readOrCreateSymmetricKey(keyFilePath) {
  const resolved = path.resolve(keyFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (!fs.existsSync(resolved)) {
    try {
      fs.writeFileSync(resolved, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  const key = fs.readFileSync(resolved);
  if (key.length !== 32) {
    throw new Error(`Invalid encryption key length at ${resolved}`);
  }
  return key;
}

/**
 * Creates an AES-256-GCM secret box backed by a 32-byte key file (0600).
 */
export function createEncryptedSecretBox(keyFilePath) {
  let cachedKey = null;
  const getKey = () => {
    if (!cachedKey) cachedKey = readOrCreateSymmetricKey(keyFilePath);
    return cachedKey;
  };

  function encryptText(plain) {
    const s = String(plain ?? '');
    if (!s) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    const enc = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
    return ['v2', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
  }

  function decryptText(payload) {
    const raw = String(payload ?? '');
    if (!raw) return '';
    if (!raw.startsWith('v2.')) return raw;
    const parts = raw.split('.');
    if (parts.length !== 4 || parts[0] !== 'v2' || !parts[1] || !parts[2] || !parts[3]) {
      throw new Error('SECRET_DECRYPT_FAILED');
    }
    try {
      const [, ivB64, tagB64, dataB64] = parts;
      const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('SECRET_DECRYPT_FAILED');
    }
  }

  function encryptJsonMap(map) {
    const entries = {};
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [k, v] of Object.entries(map)) {
        if (typeof v !== 'string' || !v) continue;
        entries[k] = encryptText(v);
      }
    }
    return { __encVersion: 2, entries };
  }

  function decryptJsonMap(parsed) {
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.__encVersion === 2 && parsed.entries && typeof parsed.entries === 'object') {
      const map = {};
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (typeof v !== 'string' || !v) continue;
        map[k] = decryptText(v);
      }
      return { map, wasLegacy: false };
    }
    const map = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v) map[k] = v;
      }
    }
    return { map, wasLegacy: true };
  }

  return { encryptText, decryptText, encryptJsonMap, decryptJsonMap };
}

/**
 * Read-only decryptor compatible with ApiBotStore (`apiKeyEnc` + `<apiBotsRoot>/.machine-key`).
 */
export function decryptApiBotKey(apiBotsRoot, apiKeyEnc) {
  if (!apiBotsRoot || !apiKeyEnc) return '';
  try {
    const parts = String(apiKeyEnc).split('.');
    const current = parts[0] === 'v2';
    if (current) parts.shift();
    const [ivB64, tagB64, dataB64] = parts;
    if (!ivB64 || !tagB64 || !dataB64) return '';
    let key;
    if (current) {
      const machineKeyFile = path.join(path.resolve(apiBotsRoot), '.machine-key');
      if (!fs.existsSync(machineKeyFile)) return '';
      key = fs.readFileSync(machineKeyFile);
      if (key.length !== 32) return '';
    } else {
      key = crypto.createHash('sha256').update(`agent-chat-apibot::${apiBotsRoot}`).digest();
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Stores per-owner reusable HTTP API channel presets with AES-256-GCM encrypted keys.
 */
export function createApiProfileStore({ filePath, keyFilePath, maxPerOwner = 60 }) {
  const resolvedFile = path.resolve(filePath);
  const box = createEncryptedSecretBox(keyFilePath);
  let entries = [];

  function load() {
    try {
      if (!fs.existsSync(resolvedFile)) {
        entries = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(resolvedFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.profiles) ? parsed.profiles : []);
      entries = list.filter((e) => e && typeof e === 'object' && e.id && e.baseUrl);
    } catch {
      entries = [];
    }
  }

  function save() {
    fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });
    const tmp = `${resolvedFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, profiles: entries }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, resolvedFile);
  }

  function toPublic(e) {
    return {
      id: String(e.id),
      label: String(e.label || ''),
      apiType: String(e.apiType || 'openai'),
      baseUrl: String(e.baseUrl || ''),
      keyMask: String(e.keyMask || ''),
      hasApiKey: Boolean(e.apiKeyEnc),
      lastModel: String(e.lastModel || ''),
      updatedAt: Number(e.updatedAt) || 0,
      useCount: Number(e.useCount) || 1,
    };
  }

  function list(ownerId) {
    const owner = String(ownerId ?? '*');
    return entries
      .filter((e) => String(e.ownerId ?? '*') === owner)
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .map(toPublic);
  }

  function remember(ownerId, { apiType = 'openai', baseUrl = '', apiKey = '', model = '', label = '' } = {}) {
    const owner = String(ownerId ?? '*');
    const cleanUrl = normalizeProfileUrl(baseUrl);
    if (!cleanUrl) return null;
    const rawType = String(apiType || 'openai').trim().toLowerCase();
    const cleanType = ['openai', 'anthropic', 'custom'].includes(rawType) ? rawType : 'openai';
    const rawKey = String(apiKey || '').trim();
    if (!rawKey && !isLoopbackUrl(cleanUrl)) return null;

    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const cleanModel = String(model || '').trim().slice(0, 160);
    const cleanLabel = String(label || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 48);
    const now = Date.now();

    const existing = entries.find((e) =>
      String(e.ownerId ?? '*') === owner
      && String(e.apiType || 'openai') === cleanType
      && normalizeProfileUrl(e.baseUrl).toLowerCase() === cleanUrl.toLowerCase()
      && String(e.keyHash || '') === keyHash,
    );

    if (existing) {
      existing.baseUrl = cleanUrl;
      existing.updatedAt = now;
      existing.useCount = (Number(existing.useCount) || 1) + 1;
      if (cleanModel) existing.lastModel = cleanModel;
      if (cleanLabel) existing.label = cleanLabel;
      save();
      return toPublic(existing);
    }

    const entry = {
      id: `ap_${crypto.randomBytes(6).toString('hex')}`,
      ownerId: owner,
      label: cleanLabel || deriveDefaultProfileLabel(cleanUrl, cleanType),
      apiType: cleanType,
      baseUrl: cleanUrl,
      keyHash,
      keyMask: maskApiKey(rawKey),
      apiKeyEnc: rawKey ? box.encryptText(rawKey) : '',
      lastModel: cleanModel,
      createdAt: now,
      updatedAt: now,
      useCount: 1,
    };
    entries.push(entry);

    const owned = entries
      .filter((e) => String(e.ownerId ?? '*') === owner)
      .sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0));
    if (owned.length > maxPerOwner) {
      const dropIds = new Set(owned.slice(0, owned.length - maxPerOwner).map((e) => e.id));
      entries = entries.filter((e) => !dropIds.has(e.id));
    }

    save();
    return toPublic(entry);
  }

  function resolve(ownerId, profileId) {
    const owner = String(ownerId ?? '*');
    const pid = String(profileId || '').trim();
    if (!pid) return null;
    const entry = entries.find((e) => String(e.ownerId ?? '*') === owner && String(e.id) === pid);
    if (!entry) return null;
    let apiKey = '';
    if (entry.apiKeyEnc) {
      try {
        apiKey = box.decryptText(entry.apiKeyEnc);
      } catch {
        return null;
      }
    }
    return {
      id: entry.id,
      label: entry.label,
      apiType: entry.apiType || 'openai',
      baseUrl: entry.baseUrl,
      apiKey,
      keyMask: entry.keyMask || '',
      lastModel: entry.lastModel || '',
    };
  }

  function touch(ownerId, profileId, model = '') {
    const owner = String(ownerId ?? '*');
    const pid = String(profileId || '').trim();
    const entry = entries.find((e) => String(e.ownerId ?? '*') === owner && String(e.id) === pid);
    if (!entry) return null;
    entry.updatedAt = Date.now();
    entry.useCount = (Number(entry.useCount) || 1) + 1;
    const cleanModel = String(model || '').trim().slice(0, 160);
    if (cleanModel) entry.lastModel = cleanModel;
    save();
    return toPublic(entry);
  }

  function rename(ownerId, profileId, label) {
    const owner = String(ownerId ?? '*');
    const pid = String(profileId || '').trim();
    const entry = entries.find((e) => String(e.ownerId ?? '*') === owner && String(e.id) === pid);
    if (!entry) return null;
    const cleanLabel = String(label || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 48);
    if (!cleanLabel) return null;
    entry.label = cleanLabel;
    entry.updatedAt = Date.now();
    save();
    return toPublic(entry);
  }

  function remove(ownerId, profileId) {
    const owner = String(ownerId ?? '*');
    const pid = String(profileId || '').trim();
    const before = entries.length;
    entries = entries.filter((e) => !(String(e.ownerId ?? '*') === owner && String(e.id) === pid));
    if (entries.length === before) return false;
    save();
    return true;
  }

  load();
  return { list, remember, resolve, touch, rename, remove };
}

async function extractRemoteErrorMessage(resp) {
  const raw = await resp.text().catch(() => '');
  if (!raw) return '';
  try {
    const data = JSON.parse(raw);
    const parsedMsg = data?.error?.message || data?.message || (Array.isArray(data) ? data[0]?.error?.message : '') || '';
    if (parsedMsg) return String(parsedMsg);
  } catch { /* plain text response */ }
  return raw;
}

async function formatModelListHttpFailure(resp, apiKey) {
  const rawMsg = await extractRemoteErrorMessage(resp);
  const friendly = formatApiUpstreamError(resp.status, rawMsg, { apiKey });
  const cleanMsg = sanitizeUpstreamErrorText(rawMsg, apiKey);
  if (friendly) return { warning: friendly, fatal: true };
  if (resp.status === 401 || resp.status === 403) {
    return {
      warning: apiKey ? `API Key 无效或无权限 (HTTP ${resp.status})` : `请先填写 API Key (HTTP ${resp.status})`,
      fatal: true,
    };
  }
  return {
    warning: cleanMsg ? `HTTP ${resp.status}：${cleanMsg.slice(0, 220)}` : `HTTP ${resp.status}`,
    fatal: false,
  };
}

export async function fetchRemoteModelsList({ baseUrl, apiType = 'openai', apiKey = '', timeoutMs = 20000, fetchImpl = null }) {
  const rawBase = normalizeProfileUrl(baseUrl);
  if (!rawBase) return { models: [], warning: '请填写 API 地址' };
  const stripped = rawBase.replace(/\/(?:chat\/completions|messages|responses)$/i, '').replace(/\/+$/, '');
  const mode = String(apiType || 'openai').trim().toLowerCase();

  if (mode === 'anthropic') {
    const antCandidates = /\/v\d+$/i.test(stripped) ? [`${stripped}/models`] : [`${stripped}/v1/models`, `${stripped}/models`];
    const models = [];
    let lastErr = '';
    for (const u of antCandidates) {
      try {
        const headers = { accept: 'application/json', 'anthropic-version': '2023-06-01' };
        if (apiKey) headers['x-api-key'] = apiKey;
        const resp = await fetchWithApiProxy(u, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) }, { fetchImpl });
        if (!resp.ok) {
          const fail = await formatModelListHttpFailure(resp, apiKey);
          lastErr = fail.warning;
          if (fail.fatal) break;
          continue;
        }
        const data = await resp.json().catch(() => null);
        const arr = Array.isArray(data?.data) ? data.data : [];
        for (const item of arr) {
          const id = String(item?.id || '').trim();
          if (id && !models.includes(id)) models.push(id);
        }
        if (models.length) break;
      } catch (err) {
        lastErr = formatNetworkFetchError(err, { apiKey, url: u });
      }
    }
    return { models, ...(models.length ? {} : { warning: lastErr || '该 Anthropic 网关未返回模型清单' }) };
  }

  const isGeminiNative = /generativelanguage\.googleapis\.com/i.test(stripped) && !/\/openai(?:\/|$)/i.test(stripped);
  const candidates = /(?:\/v\d+(?:beta\d*)?|\/openai)$/i.test(stripped)
    ? [`${stripped}/models`]
    : [`${stripped}/v1/models`, `${stripped}/models`];
  const models = [];
  let lastErr = '';
  for (const u of candidates) {
    let pageToken = '';
    const seenTokens = new Set();
    let fatalCandidateErr = false;
    for (let page = 0; page < 5; page += 1) {
      try {
        const pageUrl = pageToken
          ? `${u}${u.includes('?') ? '&' : '?'}pageToken=${encodeURIComponent(pageToken)}`
          : u;
        const headers = { accept: 'application/json' };
        if (apiKey) {
          if (isGeminiNative && (apiKey.startsWith('AIza') || apiKey.startsWith('AQ.'))) {
            headers['x-goog-api-key'] = apiKey;
          } else {
            headers.authorization = `Bearer ${apiKey}`;
          }
        }
        const resp = await fetchWithApiProxy(pageUrl, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) }, { fetchImpl });
        if (!resp.ok) {
          if (models.length > 0) break;
          const fail = await formatModelListHttpFailure(resp, apiKey);
          lastErr = fail.warning;
          fatalCandidateErr = fail.fatal;
          break;
        }
        const data = await resp.json().catch(() => null);
        const arr = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
        for (const item of arr) {
          const id = String(item?.id || item?.name || '').replace(/^models\//, '').trim();
          if (id && !models.includes(id)) models.push(id);
        }
        const nextToken = String(data?.nextPageToken || '').trim();
        if (!nextToken || seenTokens.has(nextToken)) break;
        seenTokens.add(nextToken);
        pageToken = nextToken;
      } catch (err) {
        if (!models.length) lastErr = formatNetworkFetchError(err, { apiKey, url: u });
        break;
      }
    }
    if (fatalCandidateErr || models.length) break;
  }
  return { models, ...(models.length ? {} : { warning: lastErr || '接口未返回模型列表，可手动输入模型名' }) };
}
