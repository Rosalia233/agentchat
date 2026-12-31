import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export class ModelVaultError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ModelVaultError';
    this.status = status;
  }
}

export const VAULT_PRESETS = Object.freeze([
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    endpoint: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    hint: '国内直连、性价比高，中文对话与角色扮演自然流畅',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter 聚合',
    endpoint: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat-v3-0324',
    suggestedModels: [
      'deepseek/deepseek-chat-v3-0324',
      'anthropic/claude-3.7-sonnet',
      'google/gemini-2.5-pro',
      'mistralai/mistral-large-2411',
    ],
    hint: '一个 Key 畅玩全球主流与高自由度模型（需海外网络/代理）',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    endpoint: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    suggestedModels: [
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen2.5-72B-Instruct',
    ],
    hint: '国内直连，支持满血 DeepSeek / Qwen 等开源大模型',
  },
  {
    id: 'volcengine',
    label: '火山方舟 / 豆包（字节）',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6-250615',
    suggestedModels: ['doubao-seed-1-6-250615', 'doubao-1-5-pro-32k-250115', 'deepseek-v3-250324'],
    hint: '国内低延迟节点，填入推理接入点或官方模型 ID',
  },
  {
    id: 'openai',
    label: 'OpenAI / 兼容中转',
    endpoint: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
    hint: '支持 OpenAI 官方或任意兼容 OpenAI 格式的第三方中转站',
  },
  {
    id: 'local-openai',
    label: '本机 OpenAI 接口',
    endpoint: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
    suggestedModels: ['qwen2.5:14b', 'gemma3:12b'],
    hint: '直连本机 Ollama / LM Studio / vLLM / llama.cpp，无需密钥',
  },
]);

function fail(message, status = 400) {
  throw new ModelVaultError(message, status);
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

export function sanitizeVaultEndpoint(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 400) fail('请填写有效的 API 地址（如 https://api.deepseek.com/v1）');
  let u;
  try { u = new URL(s); } catch { fail('API 地址格式不正确'); }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || !u.hostname) {
    fail('API 地址仅支持标准 http/https 格式');
  }
  return u.href.replace(/\/+$/, '');
}

export function isLoopbackEndpoint(endpoint) {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isSameEndpointOrigin(a, b) {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function resolveChatCompletionsUrl(endpoint) {
  const clean = String(endpoint || '').replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export function resolveModelsListUrl(endpoint) {
  const clean = String(endpoint || '').replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (/\/models$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(clean)) return `${clean}/models`;
  return `${clean}/v1/models`;
}

export function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

const VALID_EFFORTS = new Set(['', 'off', 'low', 'medium', 'high']);
function normalizeEffort(v) {
  const s = String(v || '').trim().toLowerCase();
  return VALID_EFFORTS.has(s) ? s : '';
}

function publicProfile(p) {
  return {
    id: p.id,
    name: p.name,
    provider: p.provider || 'custom',
    endpoint: p.endpoint,
    model: p.model,
    reasoningEffort: normalizeEffort(p.reasoningEffort),
    hasApiKey: Boolean(p.apiKey),
    keyMask: maskApiKey(p.apiKey),
    isLocal: isLoopbackEndpoint(p.endpoint),
    updatedAt: p.updatedAt || 0,
  };
}

export function createModelVault({ dataDir, getCompute = null, cliBridge = null, fetchImpl = globalThis.fetch } = {}) {
  const file = path.join(dataDir, 'model-vault.json');

  function readStore() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const profiles = Array.isArray(raw?.profiles) ? raw.profiles.filter((p) => p && typeof p.id === 'string') : [];
      return { version: 1, profiles };
    } catch {
      return { version: 1, profiles: [] };
    }
  }

  function writeStore(store) {
    atomicWriteJson(file, { version: 1, profiles: store.profiles });
  }

  function listProfiles() {
    const store = readStore();
    return store.profiles
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(publicProfile);
  }

  function list() {
    const profiles = listProfiles();
    const localSlots = (getCompute?.()?.characterSlots?.() || []).map((s) => ({
      id: s.id,
      label: s.name || s.label || s.id,
      model: s.model || '',
      endpoint: s.endpoint || '',
      ready: s.ready !== false,
    }));
    const cliModels = (cliBridge?.list?.() || cliBridge?.listModels?.() || []).map((m) => ({
      id: m.id,
      label: m.name || m.label || m.id,
      provider: m.provider || '',
      ready: m.ready !== false,
    }));
    return {
      ok: true,
      presets: VAULT_PRESETS,
      profiles,
      localSlots,
      cliModels,
    };
  }

  function resolve(idOrPrefixed) {
    const cleanId = String(idOrPrefixed || '').replace(/^vault:/, '').trim();
    if (!cleanId) return null;
    const store = readStore();
    const found = store.profiles.find((p) => p.id === cleanId);
    if (!found) return null;
    return {
      ...found,
      isLocal: isLoopbackEndpoint(found.endpoint),
    };
  }

  function upsert(input = {}) {
    const store = readStore();
    const existingId = String(input.id || '').replace(/^vault:/, '').trim();
    const existing = existingId ? store.profiles.find((p) => p.id === existingId) : null;
    if (existingId && !existing) fail('未找到要编辑的模型方案', 404);

    const endpoint = sanitizeVaultEndpoint(input.endpoint);
    const model = String(input.model || '').trim().slice(0, 160);
    if (!model) fail('请填写模型名称（如 deepseek-chat）');
    const provider = String(input.provider || existing?.provider || 'custom').trim().slice(0, 40) || 'custom';
    const fallbackName = `${VAULT_PRESETS.find((p) => p.id === provider)?.label || '自定义方案'} · ${model}`;
    const name = String(input.name || '').trim().slice(0, 80) || fallbackName.slice(0, 80);

    let apiKey = existing && isSameEndpointOrigin(endpoint, existing.endpoint) ? (existing.apiKey || '') : '';
    if (input.clearApiKey === true) {
      apiKey = '';
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      apiKey = input.apiKey.trim().slice(0, 600);
    }

    const reasoningEffort = input.reasoningEffort !== undefined
      ? normalizeEffort(input.reasoningEffort)
      : normalizeEffort(existing?.reasoningEffort);

    const record = {
      id: existing ? existing.id : `vault_${randomBytes(6).toString('hex')}`,
      name,
      provider,
      endpoint,
      model,
      reasoningEffort,
      apiKey,
      updatedAt: Date.now(),
    };

    if (existing) {
      const idx = store.profiles.findIndex((p) => p.id === existing.id);
      store.profiles[idx] = record;
    } else {
      if (store.profiles.length >= 40) fail('模型库方案已达上限（最多 40 个），请先删除不用的方案');
      store.profiles.unshift(record);
    }
    writeStore(store);
    return { ok: true, profile: publicProfile(record), profiles: store.profiles.map(publicProfile) };
  }

  function remove(idOrPrefixed) {
    const cleanId = String(idOrPrefixed || '').replace(/^vault:/, '').trim();
    if (!cleanId) fail('缺少要删除的方案编号');
    const store = readStore();
    const before = store.profiles.length;
    store.profiles = store.profiles.filter((p) => p.id !== cleanId);
    if (store.profiles.length === before) fail('未找到该模型方案', 404);
    writeStore(store);
    return { ok: true, id: cleanId, profiles: store.profiles.map(publicProfile) };
  }

  async function test(input = {}) {
    let endpoint = '';
    let model = '';
    let apiKey = '';
    const refId = String(input.id || '').replace(/^vault:/, '').trim();
    const saved = refId ? resolve(refId) : null;
    if (refId && !saved) fail('未找到要测试的模型方案', 404);

    endpoint = input.endpoint ? sanitizeVaultEndpoint(input.endpoint) : saved?.endpoint;
    model = String(input.model || saved?.model || '').trim().slice(0, 160);
    const sameOriginSaved = saved && endpoint && isSameEndpointOrigin(endpoint, saved.endpoint);
    apiKey = typeof input.apiKey === 'string' && input.apiKey.trim()
      ? input.apiKey.trim().slice(0, 600)
      : (sameOriginSaved ? (saved.apiKey || '') : '');

    if (!endpoint) fail('请先填写 API 地址');
    if (!model) fail('请先填写模型名称');

    const url = resolveChatCompletionsUrl(endpoint);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const started = Date.now();
    const timeout = AbortSignal.timeout(18000);
    let resp;
    try {
      resp = await fetchImpl(url, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: timeout,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: '请只回复 OK' }],
          max_tokens: 16,
          temperature: 0,
          stream: false,
        }),
      });
    } catch (err) {
      const latencyMs = Date.now() - started;
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return { ok: false, latencyMs, httpStatus: 504, error: '连接超时（18秒），请检查网络代理或服务是否已启动' };
      }
      return {
        ok: false,
        latencyMs,
        httpStatus: 0,
        error: isLoopbackEndpoint(endpoint)
          ? '无法连接本机接口，请确认本地推理服务（如 Ollama / LM Studio / 算力中枢）已启动'
          : '无法连接目标服务器，请检查 API 地址与本机网络/代理设置',
      };
    }

    const latencyMs = Date.now() - started;
    if (!resp.ok) {
      let errMsg = `接口返回错误（HTTP ${resp.status}）`;
      if (resp.status === 401 || resp.status === 403) errMsg = `API Key 无效或没有权限（HTTP ${resp.status}）`;
      else if (resp.status === 404) errMsg = '接口路径或模型名不存在（HTTP 404），请检查 Base URL 与模型名';
      else if (resp.status === 429) errMsg = '账号额度不足或触发限流（HTTP 429）';
      return { ok: false, latencyMs, httpStatus: resp.status, error: errMsg };
    }

    const data = await resp.json().catch(() => null);
    const msg = data?.choices?.[0]?.message;
    const text = typeof msg?.content === 'string'
      ? msg.content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
      : (typeof msg?.reasoning_content === 'string' ? msg.reasoning_content.trim() : '');
    if (!msg) {
      return { ok: false, latencyMs, httpStatus: resp.status, error: '响应格式不兼容 OpenAI 标准，请检查 Base URL' };
    }
    return {
      ok: true,
      latencyMs,
      httpStatus: resp.status,
      replyPreview: (text || 'OK').slice(0, 60),
    };
  }

  async function fetchRemoteModels(input = {}) {
    const refId = String(input.id || '').replace(/^vault:/, '').trim();
    const saved = refId ? resolve(refId) : null;
    const endpoint = input.endpoint ? sanitizeVaultEndpoint(input.endpoint) : saved?.endpoint;
    const sameOriginSaved = saved && endpoint && isSameEndpointOrigin(endpoint, saved.endpoint);
    const apiKey = typeof input.apiKey === 'string' && input.apiKey.trim()
      ? input.apiKey.trim().slice(0, 600)
      : (sameOriginSaved ? (saved.apiKey || '') : '');
    if (!endpoint) fail('请先填写 API 地址');

    const url = resolveModelsListUrl(endpoint);
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let resp;
    try {
      resp = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
    } catch {
      fail('无法拉取模型列表，请检查接口地址与网络状态', 502);
    }
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) fail(`API Key 无效或无权访问模型列表（HTTP ${resp.status}）`, 502);
      fail(`该接口不支持拉取模型列表（HTTP ${resp.status}），请手动填写模型名`, 502);
    }
    const data = await resp.json().catch(() => null);
    const listRaw = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
    const models = [...new Set(listRaw.map((item) => String(item?.id || item?.name || '').trim()).filter(Boolean))].slice(0, 200);
    return { ok: true, models };
  }

  return {
    list,
    listProfiles,
    resolve,
    upsert,
    remove,
    test,
    fetchRemoteModels,
    presets: VAULT_PRESETS,
  };
}
