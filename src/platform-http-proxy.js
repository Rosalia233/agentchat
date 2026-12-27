import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

const SYSTEM_PROXY_CACHE_TTL_MS = 5000;
const MAX_PROXY_AGENTS = 16;
const PROXY_FALLBACK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'EPIPE',
  'UND_ERR_HEADERS_TIMEOUT',
]);
const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_HEADERS_TIMEOUT',
]);

const execFileAsync = promisify(execFile);
let systemProxyCache = null;
let proxyPending = null;
let directDispatcher = null;
const proxyDispatchers = new Map();

export function clearSystemProxyCache() {
  systemProxyCache = null;
  proxyPending = null;
}

export function sanitizeUpstreamErrorText(rawMessage, apiKey = '') {
  let out = String(rawMessage || '').trim();
  if (!out) return '';
  const cleanKey = String(apiKey || '').trim();
  if (cleanKey) {
    out = out.replaceAll(cleanKey, '[密钥已隐藏]');
  }
  return out
    .replace(/sk-[\w-]+/g, '[密钥已隐藏]')
    .replace(/AIza[\w-]+/g, '[密钥已隐藏]')
    .replace(/AQ\.[\w.-]+/g, '[密钥已隐藏]');
}

export function formatApiUpstreamError(status, rawMessage, { apiKey = '' } = {}) {
  const raw = String(rawMessage || '').trim();
  const cleanMsg = sanitizeUpstreamErrorText(raw, apiKey);
  if (/user location is not supported|location is not supported for the api|region.*not supported/i.test(raw)) {
    return '当前服务器出口地区不受 Google Gemini 官方支持（例如香港 IP 会被 Google 拒绝）。云端 API Bot 请改用非香港中转/反代地址，或在桌面版协作室/个人服务器中开启非香港代理。';
  }
  if ((status === 401 || status === 403) && /api key|auth key|unauthenticated|invalid.*key/i.test(raw)) {
    return `API Key 无效或无权限 (HTTP ${status})`;
  }
  if (status === 400 && /invalid auth key|api key not valid|please pass a valid api key/i.test(raw)) {
    return `API Key 无效或格式不被该接口接受（HTTP 400）：${cleanMsg.slice(0, 240)}`;
  }
  return '';
}

function parseSingleHttpProxyUrl(candidate) {
  const cleaned = String(candidate || '').trim();
  if (!cleaned) return '';
  if (/^(?:socks\d*[a-z]?|ftp):\/\//i.test(cleaned)) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ? cleaned : `http://${cleaned}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname) return '';
    const auth = (u.username || u.password)
      ? `${u.username}${u.password ? `:${u.password}` : ''}@`
      : '';
    return `${u.protocol}//${auth}${u.host}`;
  } catch {
    return '';
  }
}

export function normalizeProxyUrl(rawVal) {
  const text = String(rawVal || '').trim();
  if (!text) return '';
  const segments = text.split(';').map((s) => s.trim()).filter(Boolean);
  let httpsPick = '';
  let httpPick = '';
  let barePick = '';
  for (const seg of segments) {
    const protoMatch = /^(https?|ftp|socks\d*[a-z]?)=(.+)$/i.exec(seg);
    if (protoMatch) {
      const proto = protoMatch[1].toLowerCase();
      const val = protoMatch[2].trim();
      if (proto === 'https' && !httpsPick) httpsPick = parseSingleHttpProxyUrl(val);
      else if (proto === 'http' && !httpPick) httpPick = parseSingleHttpProxyUrl(val);
      continue;
    }
    if (!barePick) {
      barePick = parseSingleHttpProxyUrl(seg);
    }
  }
  return httpsPick || httpPick || barePick || '';
}

function normalizeHostName(rawHost) {
  let host = String(rawHost || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  return host.replace(/\.+$/, '');
}

function isPrivateOrLoopbackIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export function isDirectLocalHost(hostname) {
  const host = normalizeHostName(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateOrLoopbackIPv4(host);
  if (ipVer === 6) {
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateOrLoopbackIPv4(mapped);
    }
    const first = host.split(':')[0] || '';
    if (/^(?:fc|fd)[0-9a-f]{2}$/i.test(first) || /^fe80$/i.test(first)) return true;
  }
  return false;
}

function stripRulePort(rule) {
  if (!rule.startsWith('[') && /^[a-z0-9.*_-]+:\d+$/i.test(rule)) {
    return rule.replace(/:\d+$/, '');
  }
  return rule;
}

export function matchesBypassRules(hostname, bypassRaw) {
  const host = normalizeHostName(hostname);
  if (!host) return false;
  const rules = String(bypassRaw || '')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const rawRule of rules) {
    if (rawRule.toLowerCase() === '<local>') {
      if (isDirectLocalHost(host) || !host.includes('.')) return true;
      continue;
    }
    const rule = normalizeHostName(stripRulePort(rawRule));
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule.includes('*')) {
      const escaped = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      if (new RegExp(`^${escaped}$`, 'i').test(host)) return true;
      continue;
    }
    if (rule.startsWith('.')) {
      const trimmed = rule.slice(1);
      if (host === trimmed || host.endsWith(rule)) return true;
      continue;
    }
    if (host === rule || host.endsWith(`.${rule}`)) return true;
  }
  return false;
}

async function defaultWindowsRegQuery(valueName) {
  const { stdout } = await execFileAsync(
    'reg',
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', valueName],
    { encoding: 'utf8', timeout: 2000, windowsHide: true },
  );
  return stdout;
}

function extractRegValue(rawOutput, valueName) {
  const text = String(rawOutput || '').trim();
  if (!text) return '';
  const re = new RegExp(`^\\s*${valueName}\\s+REG_[A-Z0-9_]+\\s+(.+)$`, 'im');
  const m = re.exec(text);
  return m ? m[1].trim() : text;
}

export async function readSystemProxySettings(options = {}) {
  if (options.env !== undefined || options.platform !== undefined || options.regQuery !== undefined) {
    return querySystemProxy(options);
  }
  if (systemProxyCache && (Date.now() - systemProxyCache.at) < SYSTEM_PROXY_CACHE_TTL_MS) return systemProxyCache.value;
  if (proxyPending) return proxyPending;
  const request = proxyPending = querySystemProxy(options);
  try {
    const value = await request;
    if (proxyPending === request) systemProxyCache = { at: Date.now(), value };
    return value;
  } finally {
    if (proxyPending === request) proxyPending = null;
  }
}

async function querySystemProxy(options) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const regQuery = options.regQuery || defaultWindowsRegQuery;
  const envBypass = String(env.NO_PROXY || env.no_proxy || '').trim();
  const envRaw = String(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '').trim();
  const envProxyUrl = normalizeProxyUrl(envRaw);
  if (envProxyUrl) {
    const res = { proxyUrl: envProxyUrl, bypass: envBypass, source: 'env' };
    return res;
  }

  if (platform === 'win32' && String(env.QQA_DISABLE_SYSTEM_PROXY || '').trim() !== '1') {
    try {
      const enableRaw = extractRegValue(await regQuery('ProxyEnable'), 'ProxyEnable');
      const enabled = /^0x/i.test(enableRaw)
        ? Number.parseInt(enableRaw, 16) > 0
        : Number(enableRaw) > 0;
      if (enabled) {
        const serverRaw = extractRegValue(await regQuery('ProxyServer'), 'ProxyServer');
        const proxyUrl = normalizeProxyUrl(serverRaw);
        let overrideRaw = '';
        try {
          overrideRaw = extractRegValue(await regQuery('ProxyOverride'), 'ProxyOverride');
        } catch { /* ProxyOverride is optional in Registry */ }
        const bypass = [envBypass, overrideRaw].filter(Boolean).join(';');
        if (proxyUrl) {
          const res = { proxyUrl, bypass, source: 'winreg' };
          return res;
        }
      }
    } catch { /* Registry inaccessible or proxy keys absent */ }
  }

  const empty = { proxyUrl: '', bypass: envBypass, source: 'none' };
  return empty;
}

function parseHostMap(rawList, normalizeValue) {
  const map = new Map();
  const entries = String(rawList || '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const rawHost = entry.slice(0, eq).trim().toLowerCase();
    const rawVal = entry.slice(eq + 1).trim();
    const val = normalizeValue ? normalizeValue(rawVal) : rawVal;
    if (rawHost && val) map.set(rawHost, val);
  }
  return map;
}

function normalizeOriginOverride(rawVal) {
  const s = String(rawVal || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export async function resolveApiTargetAndProxy(rawUrl, options = {}) {
  const env = options.env || process.env;
  const urlObj = new URL(String(rawUrl));
  const origHost = urlObj.hostname.toLowerCase();
  const origHostWithPort = urlObj.host.toLowerCase();

  const originMap = parseHostMap(env.QQA_API_ORIGIN_OVERRIDES, normalizeOriginOverride);
  const geminiOrigin = normalizeOriginOverride(env.QQA_GEMINI_ORIGIN_OVERRIDE);
  if (geminiOrigin) originMap.set('generativelanguage.googleapis.com', geminiOrigin);

  const originTarget = originMap.get(origHostWithPort) || originMap.get(origHost) || '';
  let effectiveUrl = urlObj.href;
  let overriddenFromHost = '';
  if (originTarget) {
    const ov = new URL(originTarget);
    const basePath = ov.pathname.replace(/\/+$/, '');
    const origPath = urlObj.pathname === '/' && basePath ? '' : urlObj.pathname;
    urlObj.protocol = ov.protocol;
    urlObj.host = ov.host;
    urlObj.pathname = `${basePath}${origPath}` || '/';
    effectiveUrl = urlObj.href;
    overriddenFromHost = origHost;
  }

  const effectiveHost = urlObj.hostname.toLowerCase();
  const effectiveHostWithPort = urlObj.host.toLowerCase();

  if (isDirectLocalHost(effectiveHost)) {
    return { url: effectiveUrl, proxyUrl: '', proxySource: 'direct-local', overriddenFromHost };
  }

  const domainProxyMap = parseHostMap(env.QQA_API_DOMAIN_PROXIES, normalizeProxyUrl);
  const geminiProxy = normalizeProxyUrl(env.QQA_GEMINI_PROXY_URL);
  if (geminiProxy) domainProxyMap.set('generativelanguage.googleapis.com', geminiProxy);

  const domainProxy = domainProxyMap.get(origHostWithPort)
    || domainProxyMap.get(origHost)
    || domainProxyMap.get(effectiveHostWithPort)
    || domainProxyMap.get(effectiveHost)
    || '';
  if (domainProxy) {
    return { url: effectiveUrl, proxyUrl: domainProxy, proxySource: 'domain-proxy', overriddenFromHost };
  }

  const sys = await readSystemProxySettings(options);
  if (sys.proxyUrl && !matchesBypassRules(effectiveHost, sys.bypass)) {
    return { url: effectiveUrl, proxyUrl: sys.proxyUrl, proxySource: 'system-proxy', overriddenFromHost };
  }

  return { url: effectiveUrl, proxyUrl: '', proxySource: 'direct', overriddenFromHost };
}

function getDirectDispatcher() {
  if (!directDispatcher) {
    directDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 20_000 } });
  }
  return directDispatcher;
}

function resetDirectDispatcher() {
  if (!directDispatcher) return;
  const old = directDispatcher;
  directDispatcher = null;
  try { old.close?.(); } catch {}
}

function getProxyDispatcher(proxyUrl) {
  const existing = proxyDispatchers.get(proxyUrl);
  if (existing) {
    proxyDispatchers.delete(proxyUrl);
    proxyDispatchers.set(proxyUrl, existing);
    return existing;
  }
  while (proxyDispatchers.size >= MAX_PROXY_AGENTS) {
    const oldestKey = proxyDispatchers.keys().next().value;
    if (oldestKey === undefined) break;
    const oldAgent = proxyDispatchers.get(oldestKey);
    proxyDispatchers.delete(oldestKey);
    try { oldAgent?.close?.(); } catch {}
  }
  const agent = new ProxyAgent({ uri: proxyUrl, headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 20_000 } });
  proxyDispatchers.set(proxyUrl, agent);
  return agent;
}

function evictProxyDispatcher(proxyUrl) {
  const existing = proxyDispatchers.get(proxyUrl);
  if (!existing) return;
  proxyDispatchers.delete(proxyUrl);
  try { existing.close?.(); } catch {}
}

export function formatNetworkFetchError(err, { apiKey = '' } = {}) {
  const name = String(err?.name || '');
  const msg = String(err?.message || '').trim();
  const causeCode = String(err?.cause?.code || err?.code || '').trim();
  const causeMsg = String(err?.cause?.message || '').trim();
  if (name === 'TimeoutError' || name === 'AbortError' || causeCode === 'UND_ERR_CONNECT_TIMEOUT' || causeCode === 'ETIMEDOUT' || /timed out|timeout/i.test(`${msg} ${causeMsg}`)) {
    return '连接超时（若访问 Google/海外接口，请确认代理已开启且节点可用）';
  }
  if (causeCode === 'ECONNREFUSED') {
    return '代理或接口端口拒绝连接（请确认代理软件已启动，代码 ECONNREFUSED）';
  }
  if (TRANSIENT_SOCKET_CODES.has(causeCode)) {
    return `网络连接被重置或代理断线（可切换稳定代理节点后重试，代码 ${causeCode}）`;
  }
  if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN') {
    return `域名解析失败（请检查网络/DNS，代码 ${causeCode}）`;
  }
  if (/CERT|SSL|TLS|UNABLE_TO_VERIFY|SELF_SIGNED|WRONG_VERSION_NUMBER/i.test(`${causeCode} ${causeMsg} ${msg}`)) {
    const detail = sanitizeUpstreamErrorText(causeCode || causeMsg || msg, apiKey).slice(0, 120);
    return `HTTPS/TLS 握手失败（${detail}）`;
  }
  const combined = [msg, causeCode, causeMsg && causeMsg !== msg ? causeMsg : ''].filter(Boolean).join(' · ') || '请求失败';
  return sanitizeUpstreamErrorText(combined, apiKey).slice(0, 220);
}

function isRetryableProxyConnectionError(err) {
  const code = err?.cause?.code || err?.code || '';
  if (PROXY_FALLBACK_CODES.has(code)) return true;
  const msg = String(err?.cause?.message || err?.message || '');
  return /proxy/i.test(msg);
}

function canReplayBody(body) {
  return body === undefined || body === null || typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array;
}

export async function fetchWithApiProxy(rawUrl, init = {}, options = {}) {
  const resolved = await resolveApiTargetAndProxy(rawUrl, options);
  if (typeof options.fetchImpl === 'function') {
    return options.fetchImpl(resolved.url, init);
  }
  const baseInit = { ...init };
  delete baseInit.dispatcher;

  if (!resolved.proxyUrl) {
    try {
      return await undiciFetch(resolved.url, { ...baseInit, dispatcher: getDirectDispatcher() });
    } catch (err) {
      const code = err?.cause?.code || err?.code || '';
      if (!init?.signal?.aborted && canReplayBody(baseInit.body) && TRANSIENT_SOCKET_CODES.has(code)) {
        resetDirectDispatcher();
        return undiciFetch(resolved.url, { ...baseInit, dispatcher: getDirectDispatcher() });
      }
      throw err;
    }
  }

  try {
    return await undiciFetch(resolved.url, { ...baseInit, dispatcher: getProxyDispatcher(resolved.proxyUrl) });
  } catch (err) {
    let lastErr = err;
    const code = lastErr?.cause?.code || lastErr?.code || '';
    const canReplay = !init?.signal?.aborted && canReplayBody(baseInit.body);
    if (canReplay && TRANSIENT_SOCKET_CODES.has(code)) {
      evictProxyDispatcher(resolved.proxyUrl);
      if (resolved.proxySource === 'system-proxy') clearSystemProxyCache();
      try {
        return await undiciFetch(resolved.url, { ...baseInit, dispatcher: getProxyDispatcher(resolved.proxyUrl) });
      } catch (retryErr) {
        lastErr = retryErr;
      }
    }
    if (resolved.proxySource === 'system-proxy' && !init?.signal?.aborted && canReplayBody(baseInit.body) && isRetryableProxyConnectionError(lastErr)) {
      evictProxyDispatcher(resolved.proxyUrl);
      return undiciFetch(resolved.url, { ...baseInit, dispatcher: getDirectDispatcher() });
    }
    throw lastErr;
  }
}

export async function closeApiProxyDispatchers() {
  const closing = [];
  if (directDispatcher) {
    const a = directDispatcher;
    directDispatcher = null;
    closing.push(Promise.resolve(a.close?.()).catch(() => {}));
  }
  for (const [, agent] of proxyDispatchers) {
    closing.push(Promise.resolve(agent?.close?.()).catch(() => {}));
  }
  proxyDispatchers.clear();
  await Promise.all(closing);
}
