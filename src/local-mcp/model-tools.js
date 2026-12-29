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

// Session-local state is shared by all rounds, including calls in the same response.
// The model sees only the current authorization snapshot. The hub rechecks on use.
export async function runLocalToolChat({ endpoint, model, messages, fetchImpl=globalThis.fetch, hub, privateData=false,
  maxTokens=1024, temperature, signal }) {
  const base=localEndpoint(endpoint).href.replace(/\/+$/,'').replace(/\/v1$/,'');
  privateData ||= messages.some(hasPrivateMarker);
  const history = messages.map(m=>({...m}));
  const events = [];
  const seen = new Set();
  let tokens = 0;
  const done = reply => ({reply,tokens,events,privateData});
  for (let round=1; round<=MAX_ROUNDS; round++) {
    signal?.throwIfAborted();
    const table = modelToolCatalog(hub,privateData);
    const timeout=AbortSignal.timeout(45000);
    const resp = await fetchImpl(base + '/v1/chat/completions', {
      method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',
      signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
      body:JSON.stringify({model, messages:history, max_tokens:maxTokens, stream:false,
        // Gemma 4 默认先思考再回答，1024 token 全花在思考上导致正文为空且超时；关闭思考
        reasoning_effort:'none',
        ...(Number.isFinite(temperature) ? {temperature} : {}),
        ...(table.size ? {tools:[...table.values()].map(t=>t.definition),tool_choice:'auto'} : {})}),
    });
    if (!resp.ok) throw new Error('本机模型调用失败 HTTP '+resp.status);
    const data=await resp.json();
    const msg=data?.choices?.[0]?.message;
    if (!msg) throw new Error('本机模型响应格式错误');
    tokens+=Number(data.usage?.completion_tokens)||0;
    if (!Array.isArray(msg.tool_calls) || !msg.tool_calls.length) return done(String(msg.content||'').trim());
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
