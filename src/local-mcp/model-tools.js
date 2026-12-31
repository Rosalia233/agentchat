import { createHash } from 'node:crypto';
import { localEndpoint } from '../local-knowledge/local-vectors.js';

const MAX_ROUNDS = 4;
const MAX_CALLS = 8;
const TIMEOUT = 15000;

// Both an inbound flag and a previous gateway result may carry the taint.
// Callers can opt into a stricter boundary, never opt out of a detected hit.
export function hasPrivateMarker(input) {
  return input?.x_privacy==='local_private' || input?.privacy==='local_private' ||
    input?.local_private===true || input?.taintedPrivate===true || input?.privateData===true;
}

export function modelToolCatalog(hub, privateData) {
  const table = new Map();
  const overview = hub?.getOverview();
  for (const srv of overview?.servers || []) {
    if (!srv.connected || (privateData && srv.isRemote)) continue;
    for (const tool of srv.tools || []) {
      if (table.size >= 48) break;
      const policy = Object.hasOwn(srv.toolPolicies || {}, tool.name) && srv.toolPolicies[tool.name];
      if (policy?.enabled !== true || policy.allowAuto !== true || (privateData && policy.allowPrivate !== true)) continue;
      const name = 'mcp_' + createHash('sha256').update(srv.id + '\0' + tool.name).digest('hex').slice(0,12) +
        '_' + tool.name.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,44);
      const parameters = tool.inputSchema || { type:'object',properties:{} };
      if (parameters.type !== 'object' || JSON.stringify(parameters).length > 12000) continue;
      table.set(name, {serverId:srv.id, toolName:tool.name, remote:srv.isRemote,
        definition:{ type:'function', function:{ name, description:String(tool.description || tool.name).slice(0,240), parameters } }});
    }
  }
  return table;
}

function reason(error) {
  if (/超时|取消|abort|timeout/i.test(error?.message || '')) return 'timeout';
  if (/隐私隔离/.test(error?.message)) return 'private_denied';
  if (/参数范围/.test(error?.message)) return 'argument_scope';
  if (/授权|权限|未知/.test(error?.message)) return 'not_authorized';
  return 'tool_failed';
}

async function invoke(hub, tool, args, privateData, parent) {
  const deadline=AbortSignal.timeout(TIMEOUT);
  const signal=parent ? AbortSignal.any([parent,deadline]) : deadline;
  signal.throwIfAborted();
  const result = await hub.callTool({serverId:tool.serverId,toolName:tool.toolName,args,
    unattended:true,taintedPrivate:privateData,timeoutMs:TIMEOUT,signal,connectedOnly:true});
  return {ok:!result.isError, ...(result.isError ? {code:'tool_failed'} : {output:result.output.slice(0,8192)})};
}

function extractReplyText(msg) {
  let raw = typeof msg?.content === 'string' ? msg.content : '';
  if (Array.isArray(msg?.content)) {
    raw = msg.content.map((part) => (typeof part === 'string' ? part : (part?.text || ''))).join('');
  }
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (stripped) return stripped;
  const trimmedRaw = raw.trim();
  if (trimmedRaw) return trimmedRaw;
  const reasoning = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content.trim() : '';
  return reasoning;
}

export function normalizeStrictAlternatingMessages(messages) {
  const sysParts = [];
  const conv = [];
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') {
      if (typeof m.content === 'string' && m.content.trim()) sysParts.push(m.content.trim());
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant') {
      conv.push({ ...m });
      continue;
    }
    const text = typeof m.content === 'string' ? m.content : '';
    const last = conv[conv.length - 1];
    if (last && last.role === m.role && !last.tool_calls && !m.tool_calls) {
      last.content = [last.content, text].filter(Boolean).join('\n\n');
    } else {
      conv.push({ ...m });
    }
  }
  if (conv.length && conv[0].role === 'assistant') {
    conv.unshift({ role: 'user', content: '（开始角色扮演）' });
  }
  const out = [];
  if (sysParts.length) out.push({ role: 'system', content: sysParts.join('\n\n') });
  out.push(...conv);
  return out;
}

export function createThinkTagFilter(onEmit) {
  let buf = '';
  let inThink = false;
  const emit = (s) => {
    if (!s || typeof onEmit !== 'function') return;
    try { onEmit(s); } catch {}
  };
  const trailingTagPrefixLen = (str, tag) => {
    const low = str.toLowerCase();
    for (let len = Math.min(tag.length - 1, low.length); len >= 1; len--) {
      if (tag.startsWith(low.slice(low.length - len))) return len;
    }
    return 0;
  };
  return {
    push(delta) {
      if (!delta) return;
      buf += delta;
      while (buf) {
        const low = buf.toLowerCase();
        if (!inThink) {
          const idx = low.indexOf('<think>');
          if (idx >= 0) {
            emit(buf.slice(0, idx));
            buf = buf.slice(idx + 7);
            inThink = true;
            continue;
          }
          const keep = trailingTagPrefixLen(buf, '<think>');
          emit(buf.slice(0, buf.length - keep));
          buf = keep ? buf.slice(buf.length - keep) : '';
          break;
        }
        const closeIdx = low.indexOf('</think>');
        if (closeIdx >= 0) {
          buf = buf.slice(closeIdx + 8);
          inThink = false;
          continue;
        }
        const keep = trailingTagPrefixLen(buf, '</think>');
        buf = keep ? buf.slice(buf.length - keep) : '';
        break;
      }
    },
    flush() {
      if (!inThink && buf) emit(buf);
      buf = '';
    },
  };
}

export async function readOpenAISseStream(resp, { onDelta = null, onUsage = null } = {}) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder('utf-8');
  const filter = createThinkTagFilter(onDelta);
  let buf = '', rawContent = '', rawReasoning = '', tokens = 0;
  const handleLines = (lines) => {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payloadStr = trimmed.slice(5).trim();
      if (!payloadStr || payloadStr === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(payloadStr); } catch { continue; }
      if (chunk?.error) {
        throw Object.assign(new Error(chunk.error.message || '上游流式返回错误'), { sseError: true });
      }
      if (chunk?.usage && onUsage) onUsage(chunk.usage);
      if (chunk?.usage?.completion_tokens) tokens = Number(chunk.usage.completion_tokens) || tokens;
      const delta = chunk?.choices?.[0]?.delta;
      if (!delta) continue;
      const rText = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
      if (rText) rawReasoning += rText;
      let cText = typeof delta.content === 'string' ? delta.content : '';
      if (!cText && Array.isArray(delta.content)) {
        cText = delta.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('');
      }
      if (cText) {
        rawContent += cText;
        filter.push(cText);
      }
    }
  };
  try {
    while (true) {
      const { done: eof, value } = await reader.read();
      if (eof) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      handleLines(lines);
    }
    buf += dec.decode();
    if (buf.trim()) handleLines(buf.split(/\r?\n/));
    filter.flush();
  } finally {
    reader.cancel().catch(() => {});
  }
  return { rawContent, rawReasoning, tokens };
}

// Session-local state is shared by all rounds, including calls in the same response.
// The model sees only the current authorization snapshot. The hub rechecks on use.
export async function runLocalToolChat({ endpoint, model, messages, fetchImpl=globalThis.fetch, hub, privateData=false,
  maxTokens=1024, temperature, topP, minP, repeatPenalty, apiKey='', signal, onDelta=null, timeoutMs=120000 }) {
  const base=localEndpoint(endpoint).href.replace(/\/+$/,'').replace(/\/chat\/completions$/i,'').replace(/\/v1$/,'');
  privateData ||= messages.some(hasPrivateMarker);
  const history = normalizeStrictAlternatingMessages(messages);
  const events = [];
  const seen = new Set();
  let tokens = 0;
  const done = reply => ({reply,tokens,events,privateData});
  for (let round=1; round<=MAX_ROUNDS; round++) {
    signal?.throwIfAborted();
    const table = modelToolCatalog(hub,privateData);
    const wantStream = typeof onDelta === 'function' && !table.size;
    const timeout=AbortSignal.timeout(Math.max(30000,Number(timeoutMs)||120000));
    const reqSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
    const basePayload = {
      model, messages:history, max_tokens:maxTokens, stream:wantStream,
      ...(Number.isFinite(temperature) ? {temperature} : {}),
      ...(Number.isFinite(topP) ? {top_p:topP} : {}),
      ...(table.size ? {tools:[...table.values()].map(t=>t.definition),tool_choice:'auto'} : {}),
    };
    const reqHeaders = { 'Content-Type': 'application/json' };
    if (apiKey) reqHeaders.Authorization = 'Bearer ' + apiKey;
    const sendCompletion = (payload) => fetchImpl(base + '/v1/chat/completions', {
      method:'POST',headers:reqHeaders,redirect:'error',
      signal:reqSignal,
      body:JSON.stringify(payload),
    });
    // Gemma 4 默认先思考再回答，1024 token 全花在思考上导致正文为空且超时；优先尝试关闭思考并开启 KV Prompt 缓存，
    // 若后端不识别扩展字段（HTTP 400/422），自动去掉扩展字段重试一次；
    // 若触发 exceed_context_size_error（上下文超限），自动裁剪最早的历史轮次无缝重试（最多 4 次）。
    const fastExt = {
      reasoning_effort:'none',
      chat_template_kwargs:{ enable_thinking:false },
      cache_prompt:true,
      ...(Number.isFinite(minP) ? { min_p:minP } : {}),
      ...(Number.isFinite(repeatPenalty) ? { repeat_penalty:repeatPenalty } : {}),
    };
    let resp = await sendCompletion({ ...basePayload, ...fastExt });
    if (resp.status === 400 || resp.status === 422) {
      const errTxt = await resp.text().catch(() => '');
      const contextOverflow = /exceed_context_size_error|context_length_exceeded|exceeds the available context size|context length/i;
      if (contextOverflow.test(errTxt)) {
        resp = new Response(errTxt, {status:resp.status});
        for (let trim = 0; trim < 4 && history.length > 3; trim++) {
          const dropIdx = history[0]?.role === 'system' ? 1 : 0;
          // Shrink long plain chats geometrically so four attempts still cover
          // small context windows. Keep the existing step for tool transcripts.
          const turns = history.length - dropIdx - 1;
          const plain = turns > 12 && history.slice(dropIdx).every(m =>
            (m.role === 'user' || m.role === 'assistant') && !m.tool_calls);
          const dropCount = plain ? Math.floor(turns / 8) * 4 : Math.min(4, Math.max(2, turns - 1));
          if (dropCount <= 0) break;
          history.splice(dropIdx, dropCount);
          const trimmedHistory = normalizeStrictAlternatingMessages(history);
          history.splice(0, history.length, ...trimmedHistory);
          basePayload.messages = history;
          resp = await sendCompletion({ ...basePayload, ...fastExt });
          if (resp.ok) break;
          const nextErr = await resp.text().catch(() => '');
          resp = new Response(nextErr, { status: resp.status, headers: resp.headers });
          if (![400,422].includes(resp.status) || !contextOverflow.test(nextErr)) break;
        }
      } else {
        resp = await sendCompletion(basePayload);
      }
    }
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      throw Object.assign(new Error('本机模型调用失败 HTTP ' + resp.status + (detail ? ' · ' + detail.slice(0, 120) : '')), { httpStatus: resp.status });
    }
    if (wantStream && String(resp.headers.get('content-type') || '').includes('text/event-stream') && resp.body) {
      const sse = await readOpenAISseStream(resp, { onDelta });
      if (sse.tokens) tokens = sse.tokens;
      const finalText = extractReplyText({ content: sse.rawContent, reasoning_content: sse.rawReasoning });
      return done(finalText);
    }
    const data=await resp.json();
    const msg=data?.choices?.[0]?.message;
    if (!msg) throw new Error('本机模型响应格式错误');
    tokens+=Number(data.usage?.completion_tokens)||0;
    if (!Array.isArray(msg.tool_calls) || !msg.tool_calls.length) return done(extractReplyText(msg));
    if (round===MAX_ROUNDS || events.length+msg.tool_calls.length>MAX_CALLS) {
      events.push({ok:false,round,code:'tool_limit'});
      return done('已达到本轮工具调用上限，未执行后续操作。');
    }
    const calls=msg.tool_calls.map((tc,i)=>({
      id:typeof tc?.id==='string' && tc.id.length<=128 && tc.id ? tc.id : 'call_'+round+'_'+i,
      type:'function',function:{name:String(tc?.function?.name||'').slice(0,64),
        arguments:typeof tc?.function?.arguments==='string' ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {})},
    }));
    history.push({role:'assistant',content:typeof msg.content==='string'?msg.content:null,tool_calls:calls});
    for (const tc of calls) {
      const tool=table.get(tc.function.name);
      let result;
      if (!tool || (privateData && tool.remote)) result={ok:false,code:privateData?'private_denied':'not_authorized'};
      else if (seen.has(tc.id)) result={ok:false,code:'duplicate_call'};
      else {
        seen.add(tc.id);
        let args;
        try { if (tc.function.arguments.length<=32768) args=JSON.parse(tc.function.arguments); } catch {}
        if (!args || typeof args!=='object' || Array.isArray(args)) result={ok:false,code:'invalid_arguments'};
        else {
          try {
            result=await invoke(hub,tool,args,privateData,signal);
            if (!tool.remote && result.ok) privateData=true;
          } catch (err) {
            signal?.throwIfAborted();
            result={ok:false,code:reason(err)};
          }
        }
      }
      events.push({round,ok:result.ok,code:result.code||'ok',...(tool?{serverId:tool.serverId,toolName:tool.toolName}:{})});
      history.push({role:'tool',tool_call_id:tc.id,content:JSON.stringify(result)});
    }
  }
  return done('工具轮次结束');
}

// Bot chats can include local memory even without an explicit RAG hit. Never
// offer remote or non-private tools to them. Scope is one foreground DM only.
export function localBotToolSession(bot, options, getHub) {
  if (!bot?.localProfile || bot.commandMode !== true || options.groupId || options.skipAllTools ||
      options.terminalBackground || !getHub) return null;
  try { localEndpoint(bot.baseUrl); } catch { return null; }
  const hub = getHub();
  const allowed=modelToolCatalog(hub,true);
  if (!allowed.size) return null;
  const seen=new Set();
  return {
    used:false,
    definitions:[...allowed.values()].map(t=>t.definition),
    async dispatch(call, round) {
      const tool=allowed.get(call?.function?.name);
      if (!tool || getHub()!==hub) return {ok:false,code:'not_authorized'};
      if (round>=MAX_ROUNDS-1 || seen.size>=MAX_CALLS) return {ok:false,code:'tool_limit'};
      if (!call.id || seen.has(call.id)) return {ok:false,code:'duplicate_call'};
      seen.add(call.id);
      let args=call.function.arguments;
      try {
        if (typeof args==='string' && args.length<=32768) args=JSON.parse(args);
      } catch { return {ok:false,code:'invalid_arguments'}; }
      if (!args || typeof args!=='object' || Array.isArray(args)) return {ok:false,code:'invalid_arguments'};
      this.used=true;
      try { return await invoke(hub,tool,args,true,options.signal); }
      catch (err) { options.signal?.throwIfAborted(); return {ok:false,code:reason(err)}; }
    },
  };
}
