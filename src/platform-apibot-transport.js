import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  closeApiProxyDispatchers,
  fetchWithApiProxy,
  formatApiUpstreamError,
  sanitizeUpstreamErrorText,
} from './platform-http-proxy.js';

export function validateApiUrl(value) {
  let url;try{url=new URL(value);}catch{throw new Error('API 地址无效');}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('API 地址不能包含凭据、查询参数或锚点');
  return url;
}

export function isLoopbackApiUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

// 本机数据可以配远程模型；只有回环模型免密钥、走 llama.cpp 扩展。
export function validateImportedApiUrl(value) {
  if (!isLoopbackApiUrl(value)) return validateApiUrl(value);
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new Error('API 地址不能包含凭据、查询参数或锚点');
  return url;
}

function isHardQuota429(message, code = '') {
  return /insufficient_quota|quota_exceeded|exceeded your (?:current )?quota|out of credits|credits? (?:has|have) been exhausted|account.*(?:overdue|suspended|frozen)|余额不足|欠费|额度(?:已用完|耗尽|用尽|用光)/i.test(`${code || ''} ${message || ''}`);
}

function parseRetryAfterMs(response) {
  try {
    const raw = String(response?.headers?.get?.('retry-after') || '').trim();
    if (!raw) return 0;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(15000, Math.round(secs * 1000));
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.min(15000, Math.max(0, at - Date.now()));
  } catch {}
  return 0;
}

function publicError(status, message, key, code = '') {
  const friendly = formatApiUpstreamError(status, message, { apiKey: key });
  if (friendly && (status === 400 || /出口地区不受 Google Gemini/i.test(friendly))) return friendly;
  if (status === 429) {
    return isHardQuota429(message, code)
      ? 'API 额度不足或余额耗尽（HTTP 429）'
      : 'API 请求过于频繁，触发限流（HTTP 429）';
  }
  const known = {
    401: 'API Key 无效',
    403: 'API 没有访问权限',
    402: 'API 余额不足',
    404: 'API 端点或模型不存在，请检查 API 地址、类型和模型名',
  };
  if (known[status]) return known[status];
  const sanitized = sanitizeUpstreamErrorText(message || '请求失败', key);
  return `API 返回 ${status}：${sanitized.slice(0, 300)}`;
}

export function apiEndpoint(bot) {
  const url = bot.localProfile ? validateImportedApiUrl(bot.baseUrl) : validateApiUrl(bot.baseUrl);
  const base = url.href.replace(/\/+$/, '');
  if (bot.apiType === 'custom') return base;
  if (bot.apiType === 'anthropic') return base.endsWith('/messages') ? base : base + (url.pathname.replace(/\/+$/, '').endsWith('/v1') ? '/messages' : '/v1/messages');
  if (base.endsWith('/chat/completions')) return base;
  return base + (url.pathname.replace(/\/+$/, '') ? '/chat/completions' : '/v1/chat/completions');
}

function connectionError(error, endpoint) {
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return error;
  const code = error.cause?.code || error.code;
  if (isLoopbackApiUrl(endpoint) && ['ECONNREFUSED','ECONNRESET','UND_ERR_SOCKET'].includes(code)) {
    const target = new URL(endpoint);
    return Object.assign(new Error(`本机模型 ${target.host} 未连接。请在「算力 → 框架设置」启动模型，确认端口一致，等显示在线后重试。`), { code });
  }
  const reasons = {ENOTFOUND:'API 域名无法解析',EAI_AGAIN:'API 域名解析暂时失败',ECONNREFUSED:'API 服务器拒绝连接',ETIMEDOUT:'连接 API 服务器超时',UND_ERR_CONNECT_TIMEOUT:'连接 API 服务器超时',ECONNRESET:'API 服务器中断连接',CERT_HAS_EXPIRED:'API 服务器证书已过期',DEPTH_ZERO_SELF_SIGNED_CERT:'API 服务器证书不受信任',UNABLE_TO_VERIFY_LEAF_SIGNATURE:'API 服务器证书链验证失败',ERR_TLS_CERT_ALTNAME_INVALID:'API 服务器证书与域名不匹配'};
  if (error.cause?.message === 'API 地址不能指向内部网络') return new Error('API 域名解析到了内部网络，平台服务器无法访问该地址');
  return Object.assign(new Error(reasons[code] || '平台服务器无法连接 API，请检查地址、网络和服务器访问权限'), { code, cause: error });
}

const resumableRequests = new Map();
const resumeTtlMs = 5 * 60 * 1000;

const UNSUPPORTED_EFFORT_MAX = 256;
const UNSUPPORTED_EFFORT_TTL_MS = 30 * 60 * 1000;
const unsupportedEffortCache = new Map();

function unsupportedEffortKey(endpoint, model, effort) {
  return `${String(endpoint || '').trim()}|${String(model || '').trim()}|${String(effort || '').trim().toLowerCase()}`;
}

function isEffortKnownUnsupported(key) {
  if (!key) return false;
  const hit = unsupportedEffortCache.get(key);
  if (!hit) return false;
  if (Date.now() - hit.at > UNSUPPORTED_EFFORT_TTL_MS) {
    unsupportedEffortCache.delete(key);
    return false;
  }
  unsupportedEffortCache.delete(key);
  unsupportedEffortCache.set(key, hit);
  return true;
}

function markEffortUnsupported(key) {
  if (!key) return;
  unsupportedEffortCache.delete(key);
  while (unsupportedEffortCache.size >= UNSUPPORTED_EFFORT_MAX) {
    const oldest = unsupportedEffortCache.keys().next().value;
    if (oldest === undefined) break;
    unsupportedEffortCache.delete(oldest);
  }
  unsupportedEffortCache.set(key, { at: Date.now() });
}

export function clearUnsupportedEffortCache() {
  unsupportedEffortCache.clear();
}

const unsupportedResponseFormat = new Map();

function unsupportedResponseFormatKey(endpoint, model) {
  return `${String(endpoint || '').trim()}|${String(model || '').trim()}`;
}

function getKnownResponseFormatFallback(key) {
  if (!key) return '';
  const hit = unsupportedResponseFormat.get(key);
  if (!hit) return '';
  if (Date.now() - hit.at > UNSUPPORTED_EFFORT_TTL_MS) {
    unsupportedResponseFormat.delete(key);
    return '';
  }
  unsupportedResponseFormat.delete(key);
  unsupportedResponseFormat.set(key, hit);
  return hit.level || '';
}

function markResponseFormatUnsupported(key, level) {
  if (!key || !level) return;
  unsupportedResponseFormat.delete(key);
  while (unsupportedResponseFormat.size >= UNSUPPORTED_EFFORT_MAX) {
    const oldest = unsupportedResponseFormat.keys().next().value;
    if (oldest === undefined) break;
    unsupportedResponseFormat.delete(oldest);
  }
  unsupportedResponseFormat.set(key, { level, at: Date.now() });
}

export function clearUnsupportedResponseFormatCache() {
  unsupportedResponseFormat.clear();
}

function retryable(error) {
  const code = error?.retryCode || error?.cause?.code || error?.code;
  const status = Number(error?.status);
  return ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)
    || /socket hang up/i.test(String(error?.cause?.message || error?.message || ''))
    || (status === 429 && !error?.isQuotaExhausted)
    || (status >= 500 && status <= 599);
}

const endpointGates = new Map();

function getEndpointGate(bot) {
  let origin = '';
  try {
    origin = new URL(apiEndpoint(bot)).origin;
  } catch {
    origin = String(bot?.baseUrl || 'default').trim().toLowerCase() || 'default';
  }
  let gate = endpointGates.get(origin);
  if (!gate) {
    gate = {
      active: 0,
      cooldownUntil: 0,
      singleFlightUntil: 0,
      lastStartAt: 0,
      waiters: [],
      effectiveLimit() {
        return Date.now() < this.singleFlightUntil ? 1 : 2;
      },
    };
    endpointGates.set(origin, gate);
  }
  return gate;
}

async function acquireEndpointSlot(gate, signal) {
  while (true) {
    signal?.throwIfAborted();
    const now = Date.now();
    if (now < gate.cooldownUntil) {
      await delay(gate.cooldownUntil - now, undefined, { signal });
      continue;
    }
    const limit = gate.effectiveLimit();
    if (gate.active < limit) {
      if (now < gate.singleFlightUntil) {
        const gap = gate.lastStartAt + 600 - now;
        if (gap > 0) {
          await delay(gap, undefined, { signal });
          continue;
        }
      }
      gate.active += 1;
      gate.lastStartAt = Date.now();
      return;
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        const idx = gate.waiters.indexOf(wake);
        if (idx >= 0) gate.waiters.splice(idx, 1);
        fn(arg);
      };
      const wake = () => done(resolve);
      const onAbort = () => done(reject, signal.reason);
      gate.waiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

function releaseEndpointSlot(gate) {
  gate.active = Math.max(0, gate.active - 1);
  const next = gate.waiters.shift();
  if (next) next();
}

async function runWithRetry(bot, key, messages, options) {
  const total = AbortSignal.timeout(options.requestTimeoutMs ?? 600000);
  const signal = options.signal ? AbortSignal.any([options.signal, total]) : total;
  const gate = getEndpointGate(bot);
  let partialText = '';
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let sleepMs = 0;
    await acquireEndpointSlot(gate, signal);
    const controller = new AbortController();
    const attemptSignal = AbortSignal.any([signal, controller.signal]);
    let timer;
    const arm = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(Object.assign(new Error('API 等待响应超时'), { code: 'ETIMEDOUT' })), ms);
      timer.unref?.();
    };
    arm(options.headersTimeoutMs ?? 60000);
    try {
      return await executeBotApi(bot, key, messages, {
        ...options, signal: attemptSignal,
        activity: phase => arm(phase === 'headers' ? (options.headersTimeoutMs ?? 60000) : (options.idleTimeoutMs ?? 120000)),
        onDelta: typeof options.onDelta === 'function' ? delta => {
          partialText += delta;
          options.onDelta(delta);
        } : undefined,
      });
    } catch (error) {
      if (signal.aborted) {
        if (!partialText) throw signal.reason;
        throw Object.assign(new Error(signal.reason?.message || 'API 请求已取消'), {
          name: signal.reason?.name || 'AbortError', cause: signal.reason, partialText,
        });
      }
      const failure = controller.signal.aborted ? controller.signal.reason : error;
      const isTransient429 = Number(failure?.status) === 429 && !failure?.isQuotaExhausted;
      const maxRetries = isTransient429 ? 4 : 2;
      // 已展示的流不能重新生成，否则会重复内容或重复调用工具。
      if (partialText || attempt >= maxRetries || !retryable(failure)) {
        if (partialText) throw Object.assign(new Error(failure.message), { cause: failure, code: failure.code, partialText });
        throw failure;
      }
      if (isTransient429) {
        const now = Date.now();
        gate.singleFlightUntil = Math.max(gate.singleFlightUntil, now + 60000);
        const backoffMs = Math.min(15000, Math.max(Number(failure.retryAfterMs) || 0, 2000 * 2 ** attempt) + Math.floor(Math.random() * 800));
        gate.cooldownUntil = Math.max(gate.cooldownUntil, now + backoffMs);
        sleepMs = backoffMs;
      } else {
        sleepMs = (options.retryBaseMs ?? 500) * 2 ** attempt;
      }
    } finally {
      clearTimeout(timer);
      releaseEndpointSlot(gate);
    }
    await delay(sleepMs, undefined, { signal });
  }
}

// requestScope 必须由已认证的路由提供；signal 只断开订阅，cancelSignal 才取消生成。
// 路由需要透传 requestId/requestScope/resumeOffset，旧调用保持原有取消语义。
export async function requestBotApi(bot, key, messages, options = {}) {
  if (!options.requestId) return runWithRetry(bot, key, messages, options);
  const { requestId, requestScope, resumeOffset = 0, signal, cancelSignal, onDelta } = options;
  if (!/^[\w-]{16,80}$/.test(requestId) || typeof requestScope !== 'string' || !requestScope
      || !Number.isSafeInteger(resumeOffset) || resumeOffset < 0) throw new Error('续接参数无效');
  signal?.throwIfAborted();
  const digest = value => createHash('sha256').update(value).digest('hex');
  const id = digest(JSON.stringify([requestScope, String(bot.id || ''), requestId]));
  const fingerprint = digest(JSON.stringify([bot, key, messages, options.tools, options.toolChoice, options.reasoningEffort, options.collectStreamTools, options.responseFormat, typeof onDelta === 'function']));
  for (const [entryId, entry] of resumableRequests) {
    if (entry.finishedAt && Date.now() - entry.finishedAt > resumeTtlMs) resumableRequests.delete(entryId);
  }
  let entry = resumableRequests.get(id);
  if (entry && entry.fingerprint !== fingerprint) throw new Error('requestId 已用于其他请求');
  if (!entry) {
    if (resumeOffset) throw new Error('续接结果已过期，请读取会话记录');
    if (resumableRequests.size >= 32) {
      const oldest = [...resumableRequests].filter(([, value]) => value.finishedAt)
        .sort((a, b) => a[1].finishedAt - b[1].finishedAt)[0];
      if (oldest) resumableRequests.delete(oldest[0]);
      else throw new Error('续接请求过多，请稍后重试');
    }
    entry = { fingerprint, text: '', listeners: new Set(), finishedAt: 0, controller: new AbortController() };
    resumableRequests.set(id, entry);
    entry.promise = runWithRetry(bot, key, messages, {
      ...options, signal: entry.controller.signal,
      onDelta: typeof onDelta === 'function' ? delta => {
        entry.text += delta;
        for (const listener of entry.listeners) listener(delta);
      } : undefined,
    }).finally(() => { entry.finishedAt = Date.now(); });
    // 客户端断开后仍完成生成；无订阅者时也不产生未处理拒绝。
    entry.promise.catch(() => {});
  }
  if (cancelSignal) {
    const cancel = () => entry.controller.abort(cancelSignal.reason);
    if (cancelSignal.aborted) cancel();
    else {
      cancelSignal.addEventListener('abort', cancel, { once: true });
      entry.promise.finally(() => cancelSignal.removeEventListener('abort', cancel)).catch(() => {});
    }
  }
  if (resumeOffset > entry.text.length) throw new Error('续接偏移超出已生成内容');
  return new Promise((resolve, reject) => {
    const cleanup = () => { entry.listeners.delete(deliver); signal?.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(signal.reason); };
    const deliver = delta => {
      try { onDelta?.(delta); }
      catch (error) { cleanup(); reject(error); }
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    entry.listeners.add(deliver);
    if (entry.text.length > resumeOffset) deliver(entry.text.slice(resumeOffset));
    entry.promise.then(result => { cleanup(); resolve(result); }, error => { cleanup(); reject(error); });
  });
}

function safeJsonParse(raw, fallback = {}) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function formatAnthropicTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((t) => t && (t.function?.name || t.name))
    .map((t) => ({
      name: String(t.function?.name || t.name),
      description: String(t.function?.description || t.description || ''),
      input_schema: t.function?.parameters || t.input_schema || { type: 'object', properties: {} },
    }));
}

function toAnthropicContentBlocks(content) {
  if (!Array.isArray(content)) {
    const text = String(content ?? '');
    return text ? [{ type: 'text', text }] : [];
  }
  const blocks = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') {
      const text = String(part.text ?? '');
      if (text) blocks.push({ type: 'text', text });
    } else if (part.type === 'image_url') {
      const url = String(part.image_url?.url || part.image_url || '');
      const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(url);
      if (dataMatch) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: dataMatch[1].toLowerCase(), data: dataMatch[2] },
        });
      } else if (/^https?:\/\//i.test(url)) {
        blocks.push({ type: 'image', source: { type: 'url', url } });
      }
    } else if (part.type === 'image' && part.source) {
      blocks.push(part);
    }
  }
  return blocks;
}

export function formatAnthropicMessages(messages) {
  const out = [];
  const pushMerged = (role, blocks) => {
    if (!blocks.length) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      const prevBlocks = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: String(prev.content || '') }];
      prev.content = [...prevBlocks, ...blocks];
    } else {
      out.push({ role, content: blocks });
    }
  };

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || msg.role === 'system') continue;
    if (msg.role === 'tool') {
      pushMerged('user', [{
        type: 'tool_result',
        tool_use_id: String(msg.tool_call_id || 'tool_0'),
        content: String(msg.content ?? ''),
      }]);
      continue;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const blocks = toAnthropicContentBlocks(msg.content);
      for (const tc of msg.tool_calls) {
        if (!tc?.function?.name) continue;
        blocks.push({
          type: 'tool_use',
          id: String(tc.id || `toolu_${blocks.length}`),
          name: String(tc.function.name),
          input: safeJsonParse(tc.function.arguments, {}),
        });
      }
      pushMerged('assistant', blocks);
      continue;
    }
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks = toAnthropicContentBlocks(msg.content);
    if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
    if (blocks.length === 1 && blocks[0].type === 'text' && (!out.length || out[out.length - 1].role !== role)) {
      out.push({ role, content: blocks[0].text });
    } else {
      pushMerged(role, blocks);
    }
  }
  return out;
}

function messagesContainImages(messages) {
  return (Array.isArray(messages) ? messages : []).some((m) =>
    Array.isArray(m?.content) && m.content.some((p) => p && (p.type === 'image_url' || p.type === 'image')),
  );
}

async function executeBotApi(bot,key,messages,{signal,cachePrompt=false,onDelta,activity=()=>{},tools=null,toolChoice='auto',reasoningEffort='',onReasoningFallback,collectStreamTools=false,strictToolProtocol=false,responseFormat=null}={}) {
  const endpoint=apiEndpoint(bot),anthropic=bot.apiType==='anthropic',stream=typeof onDelta==='function';
  const classifyFailure = (message,code,detail) => collectStreamTools ? Object.assign(new Error(message), {code,...detail}) : new Error(message);
  const bufferToolDraft = collectStreamTools && Array.isArray(tools) && tools.length > 0;
  const hasImages = messagesContainImages(messages);
  const system=messages.filter(m=>m.role==='system').map(m=>typeof m.content==='string'?m.content:'').filter(Boolean).join('\n');
  const payload={model:bot.model,max_tokens:bot.maxTokens,temperature:bot.temperature,stream,messages:anthropic?formatAnthropicMessages(messages):messages};
  const effort = String(reasoningEffort || bot.reasoningEffort || '').trim().toLowerCase();
  const initialEffortKey = ['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
    ? unsupportedEffortKey(endpoint, bot.model, effort)
    : '';
  if (['off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort) && !isEffortKnownUnsupported(initialEffortKey)) {
    if (anthropic) {
      // Multi-turn tool_use requires preserved thinking blocks/signatures when extended thinking is enabled;
      // disable thinking on tool-loop requests so Claude gateways do not reject tool results with HTTP 400.
      const hasTools = Array.isArray(tools) && tools.length > 0;
      if (effort !== 'off' && !hasTools) {
        const budgets = { low: 2048, medium: 6144, high: 12288, xhigh: 20480, max: 32768 };
        const budget = budgets[effort] || 6144;
        payload.thinking = { type: 'enabled', budget_tokens: budget };
        payload.max_tokens = Math.max(Number(payload.max_tokens) || 4096, budget + 1024);
        delete payload.temperature;
      }
    } else {
      const openaiMap = { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'high' };
      payload.reasoning_effort = openaiMap[effort];
    }
  }
  let toolsRejected = false;
  if (Array.isArray(tools) && tools.length) {
    if (anthropic) {
      payload.tools = formatAnthropicTools(tools);
      if (toolChoice && toolChoice !== 'auto') payload.tool_choice = toolChoice === 'required' ? { type: 'any' } : toolChoice;
    } else {
      payload.tools = tools;
      payload.tool_choice = toolChoice;
    }
  }
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const rfKey = (!anthropic && responseFormat && !hasTools) ? unsupportedResponseFormatKey(endpoint, bot.model) : '';
  if (rfKey) {
    const rfLevel = getKnownResponseFormatFallback(rfKey);
    if (rfLevel === 'all') {
      // known unsupported: skip response_format
    } else if (rfLevel === 'json_schema' && responseFormat.type === 'json_schema') {
      payload.response_format = { type: 'json_object' };
    } else {
      payload.response_format = responseFormat;
    }
  }
  if (cachePrompt && !anthropic && isLoopbackApiUrl(endpoint)) payload.cache_prompt = true;
  if(anthropic)payload.system=system;else if(stream&&bot.apiType==='openai')payload.stream_options={include_usage:true};
  const send = async () => {
    activity('headers');
    try { const response = await fetchWithApiProxy(endpoint,{method:'POST',headers:anthropic?{'content-type':'application/json','x-api-key':key,'anthropic-version':'2023-06-01'}:{'content-type':'application/json',authorization:'Bearer '+key},body:JSON.stringify(payload),signal,redirect:'error'}); activity(); return response; }
    catch(error) { throw connectionError(error,endpoint); }
  };
  let response=await send();
  if (response.status >= 500) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 503 && isLoopbackApiUrl(endpoint)) {
      throw Object.assign(new Error('本机模型还在加载或暂时繁忙，请在算力页确认在线后重试。'), {status:503,providerStatus:503});
    }
    throw Object.assign(new Error(publicError(response.status, '', key)), { status: response.status, providerStatus: response.status });
  }
  const buildStatusErr = (resp, message, errCode = '') => {
    const quotaHit = resp.status === 429 && isHardQuota429(message, errCode);
    const retryAfterMs = resp.status === 429 ? parseRetryAfterMs(resp) : 0;
    return Object.assign(
      new Error(publicError(resp.status, message, key, errCode)),
      {
        status: resp.status,
        providerStatus: resp.status,
        ...(errCode ? { code: errCode } : {}),
        ...(resp.status === 429 ? { isQuotaExhausted: quotaHit, retryAfterMs } : {}),
      },
    );
  };
  for (let retry = 0; retry < 4 && !response.ok; retry++) {
    const rawBody = await response.text().catch(() => '');
    let data = {};
    try { data = rawBody ? JSON.parse(rawBody) : {}; } catch {}
    const message=String(data.error?.message || data.message || rawBody || '').trim();
    const errCode=String(data.error?.code || data.code || '').trim();
    if (hasImages && [400, 422].includes(response.status) && /image_url|image_data|vision|multimodal|does not support image|unknown variant.*image|expected.*string/i.test(message)) {
      throw Object.assign(
        new Error('当前模型或接口不支持直接看图，请在「编辑 Bot」中更换支持视觉的多模态模型（如 gpt-4o / claude / gemini / qwen-vl）。原始提示：' + message.slice(0, 140)),
        { status: response.status, providerStatus: response.status, code: 'QQA_IMAGE_UNSUPPORTED' },
      );
    }
    if (payload.cache_prompt && [400,422].includes(response.status) && /cache_prompt|unknown (?:field|parameter)|extra inputs/i.test(rawBody)) {
      delete payload.cache_prompt;
      response = await send();
      continue;
    }
    // Some compatible gateways reject the optional usage extension before generation.
    if ([400,422].includes(response.status) && payload.stream_options && /stream_options|include_usage/i.test(message)) {
      delete payload.stream_options;
      response=await send();
      continue;
    }
    if ([400,422].includes(response.status) && payload.response_format && /response_format|json_schema|json_object|structured|additionalProperties|schema/i.test(message)) {
      if (payload.response_format.type === 'json_schema') {
        markResponseFormatUnsupported(rfKey, 'json_schema');
        payload.response_format = { type: 'json_object' };
      } else {
        markResponseFormatUnsupported(rfKey, 'all');
        delete payload.response_format;
      }
      response=await send();
      continue;
    }
    if ([400,422].includes(response.status) && payload.tools && /tools|tool_choice|function.?call|input_schema/i.test(message)) {
      if (strictToolProtocol) {
        // The collaboration loop must decide whether a protocol change is safe before replaying.
        const detail = /tool_choice/i.test(message) ? 'tool_choice rejected'
          : !/invalid schema|input_schema|context_length/i.test(message) &&
            /unsupported|not support|not allowed|unknown (?:parameter|field)|unrecognized|不支持/i.test(message)
            ? 'tools not supported' : 'tool schema rejected';
        throw Object.assign(new Error(detail), { status: response.status, providerStatus: response.status });
      }
      toolsRejected = true;
      delete payload.tools;
      delete payload.tool_choice;
      response=await send();
      continue;
    }
    if ([400,422].includes(response.status) && (payload.reasoning_effort !== undefined || payload.thinking !== undefined) && /\b(?:reasoning_effort|thinking(?:\.budget_tokens)?|budget_tokens|redacted_thinking)\b|expected.*thinking|unsupported.*thinking/i.test([message, data.error?.param, data.error?.parameter, ...(Array.isArray(data.detail) ? data.detail.map(item => (item.loc || []).join('.')) : [])].join(' '))) {
      const from = payload.reasoning_effort || effort;
      if (payload.reasoning_effort === 'xhigh') {
        payload.reasoning_effort = 'high';
      } else {
        if (initialEffortKey) markEffortUnsupported(initialEffortKey);
        delete payload.reasoning_effort;
        delete payload.thinking;
        if (anthropic && payload.temperature === undefined && bot.temperature !== undefined) payload.temperature = bot.temperature;
      }
      onReasoningFallback?.({ from, to: payload.reasoning_effort || '接口默认（未启用显式思维参数）' });
      response=await send();
      continue;
    }
    throw buildStatusErr(response, message, errCode);
  }
  if (!response.ok) {
    const rawBody = await response.text().catch(() => '');
    let data = {};
    try { data = rawBody ? JSON.parse(rawBody) : {}; } catch {}
    const message=String(data.error?.message || data.message || rawBody || '').trim();
    const errCode=String(data.error?.code || data.code || '').trim();
    throw buildStatusErr(response, message, errCode);
  }
  if(!response.headers.get('content-type')?.includes('text/event-stream')){
    const data=await response.json().catch(()=>{throw new Error('API 返回了非 JSON 内容，请检查是否填成网站首页或登录页');});
    const choice = data.choices?.[0];
    const text = anthropic?(data.content||[]).filter(b=>b.type==='text').map(b=>b.text).join(''):choice?.message?.content;
    const reasoningText = anthropic ? '' : String(choice?.message?.reasoning_content || choice?.message?.reasoning || '');
    // 命令模式：模型可能返回 tool_calls 而不是文字。原样交给上层，由它执行工具再回传。
    const toolCalls = anthropic
      ? (data.content || []).filter((b) => b && b.type === 'tool_use' && b.name).map((b, idx) => ({
          id: b.id || `toolu_${idx}`,
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }))
      : (choice?.message?.tool_calls || null);
    if (toolCalls && toolCalls.length) {
      return { text: typeof text === 'string' ? text : '', toolCalls, toolsRejected,
        promptTokens:data.usage?.prompt_tokens??data.usage?.input_tokens,
        completionTokens:data.usage?.completion_tokens??data.usage?.output_tokens };
    }
    const nonStreamLimitReached = choice?.finish_reason === 'length' || data.stop_reason === 'max_tokens';
    if (typeof text !== 'string' || !text.trim()) {
      if (reasoningText.trim()) {
        if (nonStreamLimitReached) {
          throw classifyFailure('思考过程占满了 max_tokens 导致正文为空，请调大 max_tokens 或在本地模型服务端关闭 thinking 模式', 'QQA_CLOUD_EMPTY_REPLY', { outputLimitReached: true });
        }
        onDelta?.(reasoningText.trim());
        return { text: reasoningText.trim(), toolsRejected, promptTokens: data.usage?.prompt_tokens ?? data.usage?.input_tokens, completionTokens: data.usage?.completion_tokens ?? data.usage?.output_tokens };
      }
      throw classifyFailure('API 未返回文字回复', 'QQA_CLOUD_EMPTY_REPLY', { outputLimitReached: nonStreamLimitReached });
    }
    onDelta?.(text);return {text,toolsRejected,promptTokens:data.usage?.prompt_tokens??data.usage?.input_tokens,completionTokens:data.usage?.completion_tokens??data.usage?.output_tokens};
  }
  const decoder=new TextDecoder();let pending='',text='',reasoningText='',usage={},complete=false;
  const toolCallMap = new Map();
  let outputLimitReached = false;
  const consume=block=>{
    const data=block.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!data)return;
    if(data==='[DONE]'){complete=true;return;}
    const item=JSON.parse(data);if(item.error||item.type==='error')throw new Error(publicError(502,item.error?.message,key));
    Object.assign(usage,item.usage||item.message?.usage||{});
    if (anthropic) {
      if (item.type === 'content_block_start' && item.content_block?.type === 'tool_use') {
        const idx = Number.isInteger(item.index) ? item.index : toolCallMap.size;
        const initArgs = item.content_block.input && Object.keys(item.content_block.input).length
          ? JSON.stringify(item.content_block.input)
          : '';
        toolCallMap.set(idx, {
          id: item.content_block.id || `toolu_${idx}`,
          type: 'function',
          function: { name: String(item.content_block.name || ''), arguments: initArgs },
        });
      } else if (item.type === 'content_block_delta') {
        if (item.delta?.type === 'text_delta' && item.delta.text) {
          text += item.delta.text;
          if (text.length > 500000) throw new Error('API 回复过长');
          if (!bufferToolDraft) onDelta?.(item.delta.text);
        } else if (item.delta?.type === 'input_json_delta' && typeof item.delta.partial_json === 'string') {
          const idx = Number.isInteger(item.index) ? item.index : (toolCallMap.size - 1);
          const entry = toolCallMap.get(idx);
          if (entry) entry.function.arguments += item.delta.partial_json;
        }
      } else if (item.type === 'message_delta') {
        if (item.delta?.stop_reason === 'max_tokens') outputLimitReached = true;
      } else if (item.type === 'message_stop') {
        complete = true;
      }
      return;
    }
    const choiceDelta=item.choices?.[0]?.delta;
    const delta=choiceDelta?.content||(item.delta?.type==='text_delta'?item.delta.text:'');
    const rDelta=choiceDelta?.reasoning_content||choiceDelta?.reasoning||'';
    if(rDelta&&reasoningText.length<500000)reasoningText+=rDelta;
    if(delta){text+=delta;if(text.length>500000)throw new Error('API 回复过长');if(!bufferToolDraft)onDelta?.(delta);}
    if(Array.isArray(choiceDelta?.tool_calls)){
      for(const tc of choiceDelta.tool_calls){
        const idx=Number.isInteger(tc?.index)?tc.index:toolCallMap.size;
        let entry=toolCallMap.get(idx);
        if(!entry){
          entry={id:tc?.id||`call_${idx}`,type:'function',function:{name:'',arguments:''}};
          toolCallMap.set(idx,entry);
        }
        if(tc?.id)entry.id=tc.id;
        if(tc?.function?.name)entry.function.name+=tc.function.name;
        if(typeof tc?.function?.arguments==='string')entry.function.arguments+=tc.function.arguments;
      }
    }
    if(item.choices?.[0]?.finish_reason==='length')outputLimitReached=true;
    if(item.type==='message_stop'||item.choices?.[0]?.finish_reason)complete=true;
  };
  for await(const chunk of response.body){activity();pending+=decoder.decode(chunk,{stream:true}).replace(/\r/g,'');if(pending.length>2000000)throw new Error('API 分片过大');let end;while((end=pending.indexOf('\n\n'))>=0){consume(pending.slice(0,end));pending=pending.slice(end+2);}}
  pending+=decoder.decode();if(pending.trim())consume(pending);
  if(!complete)throw Object.assign(classifyFailure('API 连接中断，回复未完成','QQA_CLOUD_STREAM_INTERRUPTED'), { retryCode: 'ECONNRESET', partialText: text });
  const toolCalls=[...toolCallMap.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v).filter(v=>v.function?.name);
  if(toolCalls.length){
    if(collectStreamTools && outputLimitReached)throw classifyFailure('API 未返回完整的工具调用','QQA_CLOUD_STREAM_INTERRUPTED');
    return {text,toolCalls,toolsRejected,promptTokens:usage.prompt_tokens??usage.input_tokens,completionTokens:usage.completion_tokens??usage.output_tokens};
  }
  if(!text.trim()){
    if(reasoningText.trim()){
      if(outputLimitReached){
        throw classifyFailure('思考过程占满了 max_tokens 导致正文为空，请调大 max_tokens 或在本地模型服务端关闭 thinking 模式','QQA_CLOUD_EMPTY_REPLY',{outputLimitReached:true});
      }
      text=reasoningText.trim();
      if(!bufferToolDraft)onDelta?.(text);
    }else{
      throw classifyFailure('API 未返回文字回复','QQA_CLOUD_EMPTY_REPLY',{outputLimitReached});
    }
  }
  if(bufferToolDraft)onDelta?.(text);
  return {text,toolsRejected,promptTokens:usage.prompt_tokens??usage.input_tokens,completionTokens:usage.completion_tokens??usage.output_tokens};
}

export function closeApiBotTransport(){return closeApiProxyDispatchers();}
