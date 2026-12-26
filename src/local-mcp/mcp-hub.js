import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { isLoopbackUrl } from '../local-knowledge/knowledge-hub.js';

const MAX_SERVERS = 24;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const MAX_TOOL_OUTPUT_CHARS = 16_384;
const SAFE_ENV_KEYS = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'NODE_ENV'];
const FORBIDDEN_CMD_RE = /\.(?:cmd|bat|ps1|vbs|sh)$/i;
const SHELL_NAMES = new Set(['cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'sh', 'bash', 'zsh']);

export const MCP_CURATED_TEMPLATES = [
  {
    id: 'tpl_fs_readonly',
    name: '本地文件只读检索 (MCP Filesystem)',
    description: '安全只读访问你指定的本机目录（需本机已预装 @modelcontextprotocol/server-filesystem）',
    transport: 'stdio',
    command: 'node',
    args: ['<请填写已安装 server-filesystem 的 index.js 绝对路径>', '<授权目录绝对路径>'],
    allowRemote: false,
    category: 'files',
  },
  {
    id: 'tpl_sqlite',
    name: 'SQLite 本地数据库只读查询',
    description: '连接本地 SQLite 数据库进行只读 SQL 查询与结构分析',
    transport: 'stdio',
    command: '<请填写本地 mcp-server-sqlite.exe 或 node 脚本绝对路径>',
    args: ['--db-path', '<数据库文件绝对路径>'],
    allowRemote: false,
    category: 'database',
  },
  {
    id: 'tpl_local_http',
    name: '本机 HTTP MCP 服务 (Loopback)',
    description: '连接运行在 127.0.0.1 的 Streamable HTTP / JSON-RPC MCP 服务',
    transport: 'http',
    url: 'http://127.0.0.1:3800/mcp',
    allowRemote: false,
    category: 'http',
  },
  {
    id: 'tpl_obsidian_http',
    name: 'Obsidian 本地 MCP 桥接',
    description: '连接本机 Obsidian MCP 插件服务（仅限 127.0.0.1）',
    transport: 'http',
    url: 'http://127.0.0.1:27124/mcp',
    allowRemote: false,
    category: 'notes',
  },
];

function safeId(prefix = 'mcp') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Windows-safe command resolution (龙妈 P0):
 * - Forbids .cmd/.bat/shell wrappers & shell:true
 * - Maps 'node' to process.execPath
 * - Maps 'npx' to node.exe + npx-cli.js with --no-install (never auto-downloads unknown packages)
 */
export function resolveSafeStdioCommand(rawCommand, rawArgs = []) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) throw new Error('MCP stdio 命令不能为空');
  if (/[|&;<>`\r\n]/.test(cmd)) throw new Error('安全策略禁止在命令中包含 Shell 管道或连接符');
  const args = (Array.isArray(rawArgs) ? rawArgs : []).map((a) => String(a ?? ''));
  const base = path.basename(cmd).toLowerCase();

  if (SHELL_NAMES.has(base)) {
    throw new Error(`安全策略禁止直接启动 Shell 解释器 (${base})`);
  }
  if (FORBIDDEN_CMD_RE.test(cmd)) {
    throw new Error('安全策略禁止直接执行 .cmd/.bat/.ps1/.sh 脚本，请指定可信 .exe 或 node 脚本路径');
  }

  if (base === 'node' || base === 'node.exe') {
    return { execPath: process.execPath, execArgs: args };
  }

  if (base === 'npx' || base === 'npx.exe') {
    const nodeDir = path.dirname(process.execPath);
    const candidates = [
      path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
      path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    ];
    const npxCli = candidates.find((p) => fs.existsSync(p));
    if (!npxCli) {
      throw new Error('未找到本机可信 npx-cli.js，请改用 node + 已安装脚本的绝对路径');
    }
    const cleanArgs = args.filter((a) => a !== '-y' && a !== '--yes');
    if (!cleanArgs.includes('--no-install') && !cleanArgs.includes('--no')) {
      cleanArgs.unshift('--no-install');
    }
    return { execPath: process.execPath, execArgs: [npxCli, ...cleanArgs] };
  }

  if (!path.isAbsolute(cmd)) {
    throw new Error('安全策略要求非 node 命令必须填写可信可执行文件的绝对路径');
  }
  if (!fs.existsSync(cmd)) {
    throw new Error(`找不到可执行文件：${cmd}`);
  }
  return { execPath: fs.realpathSync(cmd), execArgs: args };
}

function buildWhitelistedEnv(customEnv = {}) {
  const env = {};
  for (const k of SAFE_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  if (customEnv && typeof customEnv === 'object') {
    for (const [k, v] of Object.entries(customEnv)) {
      const key = String(k || '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
      if (/^(LD_PRELOAD|DYLD_|NODE_OPTIONS)$/i.test(key)) continue;
      env[key] = String(v ?? '');
    }
  }
  return env;
}

function sanitizeServerInput(raw = {}, existing = null) {
  const name = String(raw.name ?? existing?.name ?? '').trim().slice(0, 64);
  if (!name) throw new Error('MCP 服务名称不能为空');
  const transport = raw.transport === 'http' || (!raw.transport && existing?.transport === 'http') ? 'http' : 'stdio';
  const allowRemote = Boolean(raw.allowRemote ?? existing?.allowRemote ?? false);

  let url = String(raw.url ?? existing?.url ?? '').trim();
  let command = String(raw.command ?? existing?.command ?? '').trim();
  let args = Array.isArray(raw.args) ? raw.args.map((x) => String(x ?? '').slice(0, 512)).slice(0, 32) : (existing?.args || []);
  let env = existing?.env ? { ...existing.env } : {};
  if (raw.env && typeof raw.env === 'object') {
    env = {};
    for (const [k, v] of Object.entries(raw.env)) {
      const key = String(k || '').trim();
      if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) env[key] = String(v ?? '').slice(0, 1024);
    }
  }

  let isRemote = false;
  if (transport === 'http') {
    if (!url) throw new Error('HTTP MCP 服务地址不能为空');
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅支持 http/https 协议的 MCP 服务');
    }
    const loopback = isLoopbackUrl(url);
    if (!loopback && !allowRemote) {
      throw new Error('非本机地址需显式开启「允许远程 MCP」选项');
    }
    isRemote = !loopback;
    command = '';
    args = [];
  } else {
    if (!command) throw new Error('stdio MCP 启动命令不能为空');
    url = '';
  }

  // Explicit per-tool authorization policy (龙妈 P0: unknown tools denied by default)
  const toolPolicies = {};
  const srcPol = (raw.toolPolicies && typeof raw.toolPolicies === 'object') ? raw.toolPolicies : (existing?.toolPolicies || {});
  for (const [tName, pol] of Object.entries(srcPol)) {
    const cleanT = String(tName || '').trim().slice(0, 96);
    if (!cleanT || !pol || typeof pol !== 'object') continue;
    toolPolicies[cleanT] = {
      enabled: Boolean(pol.enabled),
      allowAuto: Boolean(pol.allowAuto),
      allowPrivate: Boolean(pol.allowPrivate),
      argScope: String(pol.argScope || '').trim().slice(0, 200),
    };
  }

  return {
    id: existing?.id || safeId('mcp'),
    name,
    description: String(raw.description ?? existing?.description ?? '').trim().slice(0, 200),
    transport,
    command,
    args,
    url,
    allowRemote,
    isRemote,
    env,
    toolPolicies,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
}

export function createMcpHub({ dataDir, fetchImpl = globalThis.fetch, spawnImpl = spawn, nowFn = () => Date.now() } = {}) {
  if (!dataDir) throw new Error('createMcpHub requires dataDir');
  const rootDir = path.join(dataDir, 'local-mcp');
  const configPath = path.join(rootDir, 'mcp-servers.json');
  fs.mkdirSync(rootDir, { recursive: true });

  // Active runtime sessions: serverId -> { proc, pending: Map, buf, tools, connectedAt, lastError, rpcId }
  const sessions = new Map();
  const recentLogs = [];

  function pushLog(msg) {
    recentLogs.push({ ts: nowFn(), msg: String(msg || '').slice(0, 220) });
    if (recentLogs.length > 60) recentLogs.splice(0, recentLogs.length - 60);
  }

  function loadState() {
    try {
      if (!fs.existsSync(configPath)) return { version: 1, servers: [] };
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return { version: 1, servers: Array.isArray(raw?.servers) ? raw.servers : [] };
    } catch {
      return { version: 1, servers: [] };
    }
  }

  let state = loadState();
  function saveState() {
    atomicWriteJson(configPath, state);
  }

  function redactServerForClient(srv) {
    const sess = sessions.get(srv.id);
    const connected = Boolean(
      sess && (srv.transport === 'http' ? sess.connected : (sess.proc && sess.proc.exitCode === null && !sess.proc.killed)),
    );
    return {
      id: srv.id,
      name: srv.name,
      description: srv.description || '',
      transport: srv.transport,
      command: srv.command || '',
      args: Array.isArray(srv.args) ? srv.args : [],
      url: srv.url || '',
      allowRemote: Boolean(srv.allowRemote),
      isRemote: Boolean(srv.isRemote),
      envKeys: Object.keys(srv.env || {}), // Redact env values!
      toolPolicies: srv.toolPolicies || {},
      connected,
      tools: Array.isArray(sess?.tools) ? sess.tools : [],
      lastError: sess?.lastError || '',
      connectedAt: sess?.connectedAt || 0,
    };
  }

  function getOverview() {
    return {
      ok: true,
      servers: state.servers.map(redactServerForClient),
      templates: MCP_CURATED_TEMPLATES,
      logs: recentLogs.slice(-20),
    };
  }

  function upsertServer(raw = {}) {
    const incomingId = String(raw?.id || '').trim();
    const idx = incomingId ? state.servers.findIndex((s) => s.id === incomingId) : -1;
    if (idx < 0 && state.servers.length >= MAX_SERVERS) {
      throw new Error(`最多支持配置 ${MAX_SERVERS} 个 MCP 服务`);
    }
    const existing = idx >= 0 ? state.servers[idx] : null;
    const clean = sanitizeServerInput(raw, existing);
    if (idx >= 0) state.servers[idx] = clean;
    else state.servers.push(clean);
    saveState();
    pushLog(`${idx >= 0 ? '更新' : '新增'} MCP 服务「${clean.name}」(${clean.transport})`);
    return { ok: true, server: redactServerForClient(clean) };
  }

  async function disconnectServer(serverId) {
    const id = String(serverId || '').trim();
    const sess = sessions.get(id);
    if (!sess) return { ok: true, wasConnected: false };
    sessions.delete(id);
    for (const p of sess.pending?.values() || []) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP 连接已断开'));
    }
    sess.pending?.clear();
    if (sess.proc && sess.proc.exitCode === null && !sess.proc.killed) {
      const child = sess.proc;
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
        child.once('exit', finish);
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(); }, 2500);
        t.unref?.();
        try { child.kill('SIGTERM'); } catch { finish(); }
      });
    }
    pushLog(`已断开 MCP 服务：${id}`);
    return { ok: true, wasConnected: true };
  }

  async function deleteServer(serverId) {
    const id = String(serverId || '').trim();
    const idx = state.servers.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('找不到目标 MCP 服务');
    await disconnectServer(id);
    const [removed] = state.servers.splice(idx, 1);
    saveState();
    pushLog(`已删除 MCP 服务「${removed.name}」`);
    return { ok: true, id };
  }

  function sendStdioRpc(sess, method, params = {}, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (!sess.proc || sess.proc.exitCode !== null || sess.proc.killed) {
        return reject(new Error('MCP stdio 进程未运行'));
      }
      const id = ++sess.rpcId;
      const onAbort = () => {
        const p = sess.pending.get(id);
        if (!p) return;
        sess.pending.delete(id);
        clearTimeout(p.timer);
        reject(new Error('MCP 调用已取消'));
      };
      if (signal?.aborted) return reject(new Error('MCP 调用已取消'));
      signal?.addEventListener?.('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        sess.pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        reject(new Error(`MCP RPC (${method}) 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      sess.pending.set(id, {
        timer,
        resolve: (val) => { signal?.removeEventListener?.('abort', onAbort); resolve(val); },
        reject: (err) => { signal?.removeEventListener?.('abort', onAbort); reject(err); },
      });

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      try {
        sess.proc.stdin.write(payload, 'utf8');
      } catch (err) {
        sess.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        reject(err);
      }
    });
  }

  async function sendHttpRpc(srv, method, params = {}, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal } = {}) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetchImpl(srv.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nowFn(), method, params }),
        redirect: 'error',
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data?.error) throw new Error(data.error.message || JSON.stringify(data.error));
      return data?.result ?? data;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  async function connectServer(serverId) {
    const srv = state.servers.find((s) => s.id === serverId);
    if (!srv) throw new Error('找不到目标 MCP 服务');
    await disconnectServer(srv.id);

    if (srv.transport === 'http') {
      const sess = { connected: false, tools: [], lastError: '', connectedAt: 0 };
      try {
        await sendHttpRpc(srv, 'initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'agentchat-local-mcp', version: '1.0.0' },
        }, { timeoutMs: 8000 });
        const listRes = await sendHttpRpc(srv, 'tools/list', {}, { timeoutMs: 8000 });
        sess.tools = (Array.isArray(listRes?.tools) ? listRes.tools : []).map((t) => ({
          name: String(t.name || '').slice(0, 96),
          description: String(t.description || '').slice(0, 240),
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
        }));
        sess.connected = true;
        sess.connectedAt = nowFn();
        sessions.set(srv.id, sess);
        pushLog(`已连接 HTTP MCP「${srv.name}」，发现 ${sess.tools.length} 个工具`);
        return { ok: true, server: redactServerForClient(srv) };
      } catch (err) {
        sess.lastError = String(err?.message || err).slice(0, 180);
        sessions.set(srv.id, sess);
        throw new Error(`连接 HTTP MCP「${srv.name}」失败：${sess.lastError}`);
      }
    }

    // stdio transport
    const { execPath, execArgs } = resolveSafeStdioCommand(srv.command, srv.args);
    const proc = spawnImpl(execPath, execArgs, {
      shell: false,
      windowsHide: true,
      env: buildWhitelistedEnv(srv.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const sess = {
      proc,
      pending: new Map(),
      buf: '',
      tools: [],
      lastError: '',
      connectedAt: 0,
      rpcId: 0,
    };
    sessions.set(srv.id, sess);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      sess.buf += chunk;
      let nl;
      while ((nl = sess.buf.indexOf('\n')) >= 0) {
        const line = sess.buf.slice(0, nl).trim();
        sess.buf = sess.buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && sess.pending.has(msg.id)) {
            const p = sess.pending.get(msg.id);
            sess.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } catch {
          // Ignore non-JSON stdout banner lines
        }
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const msg = String(chunk || '').trim().slice(0, 180);
      if (msg) sess.lastError = msg;
    });
    proc.on('exit', (code) => {
      for (const p of sess.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP 进程已退出 (code ${code ?? 'null'})`));
      }
      sess.pending.clear();
    });

    try {
      await sendStdioRpc(sess, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'agentchat-local-mcp', version: '1.0.0' },
      }, { timeoutMs: 10_000 });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
      } catch {}
      const listRes = await sendStdioRpc(sess, 'tools/list', {}, { timeoutMs: 10_000 });
      sess.tools = (Array.isArray(listRes?.tools) ? listRes.tools : []).map((t) => ({
        name: String(t.name || '').slice(0, 96),
        description: String(t.description || '').slice(0, 240),
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
      }));
      sess.connectedAt = nowFn();
      sess.lastError = '';
      pushLog(`已连接 stdio MCP「${srv.name}」，发现 ${sess.tools.length} 个工具`);
      return { ok: true, server: redactServerForClient(srv) };
    } catch (err) {
      await disconnectServer(srv.id);
      throw new Error(`启动 stdio MCP「${srv.name}」失败：${err?.message || err}`);
    }
  }

  function setToolPolicy({ serverId, toolName, enabled, allowAuto, allowPrivate = false, argScope = '' } = {}) {
    const srv = state.servers.find((s) => s.id === serverId);
    if (!srv) throw new Error('找不到目标 MCP 服务');
    const cleanTool = String(toolName || '').trim().slice(0, 96);
    if (!cleanTool) throw new Error('工具名不能为空');
    srv.toolPolicies = srv.toolPolicies || {};
    srv.toolPolicies[cleanTool] = {
      enabled: Boolean(enabled),
      allowAuto: Boolean(enabled && allowAuto),
      allowPrivate: Boolean(enabled && allowPrivate && !srv.isRemote),
      argScope: String(argScope || '').trim().slice(0, 200),
    };
    srv.updatedAt = nowFn();
    saveState();
    pushLog(`更新 MCP「${srv.name}」工具授权：${cleanTool} (enabled=${srv.toolPolicies[cleanTool].enabled}, auto=${srv.toolPolicies[cleanTool].allowAuto}, private=${srv.toolPolicies[cleanTool].allowPrivate})`);
    return { ok: true, server: redactServerForClient(srv) };
  }

  /**
   * Execute an MCP tool with strict authorization & privacy enforcement (龙妈 P0):
   * - Unknown / unapproved tools denied by default
   * - Unattended calls require allowAuto === true
   * - Tainted local_private context cannot call remote MCP servers OR local MCP tools without explicit allowPrivate === true
   */
  async function callTool({ serverId, toolName, args = {}, unattended = false, taintedPrivate = false, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal } = {}) {
    const srv = state.servers.find((s) => s.id === serverId);
    if (!srv) throw new Error('找不到目标 MCP 服务');
    if (taintedPrivate && srv.isRemote) {
      throw new Error(`隐私隔离拦截：包含本机私密知识库数据的任务禁止调用远程 MCP「${srv.name}」`);
    }
    const cleanTool = String(toolName || '').trim();
    const policy = srv.toolPolicies?.[cleanTool];
    if (!policy || !policy.enabled) {
      throw new Error(`权限拦截：工具「${cleanTool}」尚未在 MCP「${srv.name}」中显式授权（默认拒绝未知工具）`);
    }
    if (taintedPrivate && !policy.allowPrivate) {
      throw new Error(`隐私隔离拦截：本机 MCP 工具「${cleanTool}」未声明离线无外传权限 (allowPrivate)，禁止接收 local_private 数据`);
    }
    if (unattended && !policy.allowAuto) {
      throw new Error(`无人值守暂停：工具「${cleanTool}」未授予自动调用权限 (allowAuto)，已安全拦截`);
    }
    if (policy.argScope) {
      const serialized = JSON.stringify(args || {});
      if (!serialized.includes(policy.argScope)) {
        throw new Error(`参数范围拦截：工具「${cleanTool}」参数未满足授权范围 (${policy.argScope})`);
      }
    }

    let sess = sessions.get(srv.id);
    if (!sess || (srv.transport === 'stdio' && (!sess.proc || sess.proc.exitCode !== null || sess.proc.killed))) {
      await connectServer(srv.id);
      sess = sessions.get(srv.id);
    }

    const result = srv.transport === 'http'
      ? await sendHttpRpc(srv, 'tools/call', { name: cleanTool, arguments: args || {} }, { timeoutMs, signal })
      : await sendStdioRpc(sess, 'tools/call', { name: cleanTool, arguments: args || {} }, { timeoutMs, signal });

    let text = '';
    if (Array.isArray(result?.content)) {
      text = result.content.map((c) => (c?.type === 'text' ? String(c.text || '') : JSON.stringify(c))).join('\n');
    } else if (typeof result === 'string') {
      text = result;
    } else {
      text = JSON.stringify(result ?? {});
    }
    const truncated = text.length > MAX_TOOL_OUTPUT_CHARS;
    const output = truncated ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…(已截断)` : text;
    pushLog(`调用 MCP「${srv.name}」.${cleanTool} 成功 (${output.length} chars)`);
    return { ok: true, serverId: srv.id, toolName: cleanTool, output, truncated, isError: Boolean(result?.isError) };
  }

  function isServerRemote(serverId) {
    const srv = state.servers.find((s) => s.id === serverId);
    return Boolean(srv?.isRemote);
  }

  async function dispose() {
    const ids = [...sessions.keys()];
    await Promise.all(ids.map((id) => disconnectServer(id).catch(() => {})));
  }

  const onExit = () => {
    for (const sess of sessions.values()) {
      try {
        if (sess?.proc && sess.proc.exitCode === null && !sess.proc.killed) sess.proc.kill('SIGTERM');
      } catch {}
    }
  };
  process.once('exit', onExit);

  return {
    getOverview,
    upsertServer,
    deleteServer,
    connectServer,
    disconnectServer,
    setToolPolicy,
    callTool,
    isServerRemote,
    dispose,
  };
}
