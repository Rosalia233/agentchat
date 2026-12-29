/**
 * AgentChat CLI Bot 管理器与 WebSocket 桥接运行时（src/collab/cli-bot-bridge.js）。
 * 负责将本机/远程 CLI 会话挂载为 AgentChat 外部 Bot（`wss://.../connect?role=agent&...`），
 * 保证同一原生会话严格串行执行，支持首轮自动捕获 sessionId 及聊天内热切换。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  buildCliInvocation,
  detectCliBotAdapters,
  getCliBotAdapter,
  listAdapterSessions,
  parseCliTurnOutput,
  validateSessionId,
} from './cli-bot-adapters.js';
import {
  buildDshMissingCredentialMessage,
  isDshMissingCredentialError,
  resolveDshModelSelection,
} from './dsh-config.js';

const MAX_REPLY_CHUNK_CHARS = 5500;
const MAX_DEDUP_IDS = 2000;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function isStaleCliSessionError(errText) {
  const clean = String(errText || '').replace(ANSI_ESCAPE_RE, '').trim();
  if (!clean) return false;
  return (
    /(?:trajectory|conversation|thread|session)[^\r\n]{0,80}(?:not[\s_]*found|does not exist|no such|expired|missing|deleted)/i.test(clean)
    || /\bnot_found\b[^\r\n]{0,80}(?:trajectory|session|conversation|thread)/i.test(clean)
  );
}

export function maskPlatformWsUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.searchParams.has('secret')) u.searchParams.set('secret', '***');
    return u.toString();
  } catch {
    return raw.replace(/([?&]secret=)[^&]+/i, '$1***');
  }
}

export function validatePlatformWsUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) throw new Error('缺少平台连接地址 platformWs');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('platformWs 不是有效的 URL');
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error('platformWs 必须以 ws:// 或 wss:// 开头');
  }
  if (parsed.searchParams.get('role') !== 'agent' || !parsed.searchParams.get('agentId') || !parsed.searchParams.get('secret')) {
    throw new Error('platformWs 缺少有效的 role=agent / agentId / secret 参数');
  }
  return {
    url: value,
    agentId: String(parsed.searchParams.get('agentId') || '').trim(),
  };
}

export function splitLongReply(text, maxLen = MAX_REPLY_CHUNK_CHARS) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n\n', maxLen);
    if (splitIdx < Math.floor(maxLen * 0.4)) splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < Math.floor(maxLen * 0.4)) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

function quoteWinCmdArg(arg) {
  const str = String(arg ?? '');
  if (!str) return '""';
  return /[\s"&|<>^()]/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str;
}

export function resolveCliBotSpawn(invocation, platform = process.platform, env = process.env) {
  const args = Array.isArray(invocation?.args) ? invocation.args : [];
  const isNodeScript = Boolean(invocation?.isNodeScript) || /\.(?:mjs|cjs|js)$/i.test(String(args[0] || ''));
  const envExtra = isNodeScript ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  if (invocation?.useShell && platform === 'win32') {
    // 使用 cmd.exe /d /s /c "\"bin\" args" + windowsVerbatimArguments 避免含空格路径被截断及 DEP0190 告警
    const safeBin = String(invocation.bin || '').replace(/"/g, '');
    const cmdLine = `"${safeBin}"${args.length ? ` ${args.map(quoteWinCmdArg).join(' ')}` : ''}`;
    return {
      bin: env?.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
      envExtra,
    };
  }
  return {
    bin: invocation?.bin,
    args,
    shell: Boolean(invocation?.useShell),
    windowsVerbatimArguments: false,
    envExtra,
  };
}

function stripCliFlag(args, flag, takesValue = true) {
  const out = [];
  let removed = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] ?? '');
    if (tok === flag) {
      removed = true;
      if (takesValue && i + 1 < args.length) i += 1;
      continue;
    }
    if (takesValue && tok.startsWith(`${flag}=`)) {
      removed = true;
      continue;
    }
    out.push(args[i]);
  }
  return { args: out, removed };
}

function resolveDshProfile(args) {
  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] ?? '');
    if (tok === '--profile' && i + 1 < args.length) return String(args[i + 1] ?? '').trim().toLowerCase();
    if (tok.startsWith('--profile=')) return tok.slice('--profile='.length).trim().toLowerCase();
  }
  return '';
}

function killChildTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32' && pid) {
    try {
      const tk = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => {});
      tk.unref?.();
      return;
    } catch {}
  }
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 1500).unref?.();
}

export async function defaultExecCliTurn({
  invocation,
  cwd,
  signal,
  timeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  onChild,
}) {
  const workDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  const spec = resolveCliBotSpawn(invocation);
  const childEnv = { ...process.env, ...(spec.envExtra || {}), FORCE_COLOR: '0', NO_COLOR: '1', CI: '1' };
  if (/(?:^|[\\/])agy(?:\.(?:exe|cmd|bat))?$/i.test(String(invocation?.bin || ''))) {
    for (const k of Object.keys(childEnv)) {
      if (/^(?:ANTIGRAVITY_|AGY_ACCOUNT$|GOOGLE_OAUTH_ACCESS_TOKEN$)/i.test(k)) delete childEnv[k];
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(spec.bin, spec.args, {
      cwd: workDir,
      env: childEnv,
      shell: spec.shell,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    onChild?.(child);

    let stdout = '';
    let stderr = '';
    const appendCap = (cur, chunk) => {
      const next = cur + chunk.toString('utf8');
      return next.length > MAX_OUTPUT_BYTES ? next.slice(next.length - MAX_OUTPUT_BYTES) : next;
    };
    child.stdout?.on('data', (d) => { stdout = appendCap(stdout, d); });
    child.stderr?.on('data', (d) => { stderr = appendCap(stderr, d); });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChildTree(child);
      reject(new Error(`CLI 执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChildTree(child);
      reject(Object.assign(new Error('任务已被用户中止'), { aborted: true }));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        stdout,
        stderr,
        exitCode: typeof code === 'number' ? code : 1,
      });
    });

    try {
      if (invocation.stdinText) child.stdin?.end(invocation.stdinText);
      else child.stdin?.end();
    } catch {}
  });
}

function stripLeadingMention(text, botName) {
  const raw = String(text || '').trim();
  if (!botName) return raw;
  const escaped = String(botName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^@${escaped}(?:[:：\\s,，]+|$)`).exec(raw);
  return m ? raw.slice(m[0].length).trim() : raw;
}

export class CliBotRuntime {
  constructor(bot, {
    log = console.log,
    execTurn = null,
    resolveCommand = null,
    onPersist = null,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    dshHome = '',
  } = {}) {
    this.bot = bot;
    this.log = log;
    this.execTurn = execTurn || defaultExecCliTurn;
    this.isCustomExec = Boolean(execTurn);
    this.resolveCommand = resolveCommand;
    this.onPersist = onPersist;
    this.turnTimeoutMs = turnTimeoutMs;
    this.dshHome = String(dshHome || '').trim();

    this.socket = null;
    this.retryTimer = null;
    this.readyTimer = null;
    this.heartbeatTimer = null;
    this.retryDelay = 3000;
    this.stopped = true;
    this.status = 'disconnected';
    this.lastError = '';
    this.lastRunAt = 0;

    this.queue = [];
    this.running = false;
    this.activeAbort = null;
    this.activeChild = null;
    this.dedupIds = new Set();
    this.lastListedSessions = [];
  }

  agentId() {
    try {
      return new URL(this.bot.platformWs).searchParams.get('agentId') || this.bot.agentId || '';
    } catch {
      return this.bot.agentId || '';
    }
  }

  statusSnapshot() {
    return {
      status: this.status,
      running: this.running,
      queueLength: this.queue.length,
      lastError: this.lastError,
      lastRunAt: this.lastRunAt,
    };
  }

  start() {
    this.stopped = false;
    if (!this.bot.platformWs) {
      this.status = 'error';
      this.lastError = '未配置平台 WS 连接地址';
      return;
    }
    this.#connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.readyTimer);
    clearInterval(this.heartbeatTimer);
    this.retryTimer = null;
    this.readyTimer = null;
    this.heartbeatTimer = null;
    this.retryDelay = 3000;
    const old = this.socket;
    this.socket = null;
    try { old?.close(); } catch {}
    this.status = 'disconnected';
    this.abortCurrent('桥接已停止');
  }

  abortCurrent(reason = '已被手动中止') {
    const dropped = this.queue.splice(0, this.queue.length).length;
    let abortedActive = false;
    if (this.activeAbort) {
      abortedActive = true;
      try { this.activeAbort.abort(new Error(reason)); } catch {}
    }
    if (this.activeChild) {
      abortedActive = true;
      killChildTree(this.activeChild);
      this.activeChild = null;
    }
    return { abortedActive, droppedQueued: dropped };
  }

  #send(payload) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  #sendReply(target, text) {
    const chunks = splitLongReply(text);
    const aid = this.agentId();
    for (const part of chunks) {
      this.#send({
        type: target.kind === 'group' ? 'group-reply' : 'private-reply',
        peerId: target.kind === 'group' ? target.groupId : target.userId,
        groupId: target.kind === 'group' ? target.groupId : '',
        channelId: target.kind === 'group' ? String(target.channelId || '') : '',
        agentId: aid,
        text: part,
        senderName: this.bot.name,
        at: Date.now(),
      });
    }
  }

  #connect() {
    if (this.stopped || !this.bot.enabled || !this.bot.platformWs || this.socket || this.retryTimer) return;
    this.status = 'connecting';
    this.lastError = '';
    let ws;
    try {
      ws = new WebSocket(this.bot.platformWs, { handshakeTimeout: 10000 });
    } catch (err) {
      this.status = 'error';
      this.lastError = String(err?.message || '建立连接失败').slice(0, 260);
      this.#scheduleRetry();
      return;
    }
    this.socket = ws;
    let receivedPong = true;
    ws.on('pong', () => { receivedPong = true; });

    ws.on('open', () => {
      if (this.socket !== ws) return;
      this.status = 'connecting';
      clearTimeout(this.readyTimer);
      this.readyTimer = setTimeout(() => {
        this.readyTimer = null;
        if (this.socket !== ws || this.status === 'connected') return;
        this.status = 'error';
        this.lastError = 'WS 已连上，但 5 秒内未收到平台 ready 握手响应';
        try { ws.terminate(); } catch {}
      }, 5000);
      this.readyTimer.unref?.();
    });

    ws.on('message', (raw) => {
      if (this.socket !== ws) return;
      const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw?.data ?? raw ?? '');
      let msg;
      try { msg = JSON.parse(str); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ready') {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
        this.retryDelay = 3000;
        this.status = 'connected';
        this.lastError = '';
        if (!this.heartbeatTimer) {
          this.heartbeatTimer = setInterval(() => {
            if (!receivedPong || ws.readyState !== WebSocket.OPEN) {
              ws.terminate();
              return;
            }
            receivedPong = false;
            try { ws.ping(); } catch {}
          }, 30000);
          this.heartbeatTimer.unref?.();
        }
        return;
      }

      if (msg.type === 'error') {
        this.lastError = String(msg.error || '平台返回错误').slice(0, 260);
        return;
      }

      if (msg.type === 'clear-context') {
        this.bot.sessionId = '';
        this.bot.sessionTitle = '';
        this.bot.sessionMode = 'new';
        this.bot.forkSession = false;
        this.bot.updatedAt = Date.now();
        this.onPersist?.();
        return;
      }

      if (msg.type !== 'private-message' && msg.type !== 'group-message') return;
      this.#handleInboundMessage(msg);
    });

    ws.on('close', () => {
      if (this.socket !== ws) return;
      clearTimeout(this.readyTimer);
      clearInterval(this.heartbeatTimer);
      this.readyTimer = null;
      this.heartbeatTimer = null;
      const wasReady = this.status === 'connected';
      this.socket = null;
      if (!wasReady && !this.lastError) {
        this.lastError = '连接被平台关闭（请检查 agentId / secret 是否有效）';
      }
      this.status = wasReady ? 'disconnected' : 'error';
      this.#scheduleRetry();
    });

    ws.on('error', (err) => {
      if (this.socket !== ws) return;
      this.lastError = maskPlatformWsUrl(`${err?.message || 'WS 错误'} (${this.bot.platformWs})`).slice(0, 260);
    });
  }

  #scheduleRetry() {
    if (this.stopped || !this.bot.enabled || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.#connect();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    this.retryTimer.unref?.();
  }

  #rememberDedup(key) {
    if (!key) return true;
    if (this.dedupIds.has(key)) return false;
    this.dedupIds.add(key);
    if (this.dedupIds.size > MAX_DEDUP_IDS) {
      const oldest = this.dedupIds.values().next().value;
      if (oldest) this.dedupIds.delete(oldest);
    }
    return true;
  }

  #handleInboundMessage(msg) {
    const kind = msg.type === 'group-message' ? 'group' : 'private';
    const msgId = String(msg.id || '');
    const ack = () => {
      if (msgId) this.#send({ type: 'ack', id: msgId, at: Date.now() });
    };
    const aid = this.agentId();
    const dedupKey = msgId
      ? (kind === 'private' ? JSON.stringify([msg.userId, msg.agentId || aid, msgId]) : `g:${msgId}`)
      : '';
    if (kind === 'group') ack();
    if (dedupKey && !this.#rememberDedup(dedupKey)) {
      if (kind === 'private') ack();
      return;
    }
    if (kind === 'private') ack();

    // 防止 Bot 互聊死循环 & 遵守静音/限流规则
    if (this.bot.ignoreFromAgent !== false && msg.fromAgent === true) return;
    if (msg.paceLimited === true || msg.mayRespond === false || msg.muted === true) return;
    if (kind === 'group' && (this.bot.groupReplyMode || 'mention-only') !== 'all' && msg.mentioned === false) {
      return;
    }

    const attNote = msg.attachment?.url
      ? `[附件(${msg.attachment.kind || 'file'}): ${msg.attachment.name || msg.attachment.url}]`
      : '';
    const rawText = String(msg.text || '').trim();
    const bodyText = stripLeadingMention(rawText, this.bot.name);
    const fullPrompt = [bodyText, attNote].filter(Boolean).join('\n').trim();
    if (!fullPrompt) return;

    const target = {
      kind,
      userId: String(msg.userId || ''),
      groupId: String(msg.groupId || ''),
      channelId: String(msg.channelId || ''),
      senderName: String(msg.senderName || msg.userId || ''),
      isOwner: kind === 'private' || msg.senderIsOwner === true || String(msg.userId || '') === String(this.bot.ownerId || ''),
    };

    if (bodyText.startsWith('/')) {
      this.#handleSlashCommand(bodyText, target).catch((err) => {
        this.#sendReply(target, `指令执行失败：${err.message}`);
      });
      return;
    }

    this.queue.push({ prompt: fullPrompt, target, receivedAt: Date.now() });
    this.#drainQueue();
  }

  async #resolveCommandPath() {
    if (this.bot.command) return this.bot.command;
    if (typeof this.resolveCommand === 'function') {
      const resolved = await this.resolveCommand(this.bot.adapterId);
      if (resolved) {
        this.bot.command = resolved;
        return resolved;
      }
    }
    return '';
  }

  async #handleSlashCommand(bodyText, target) {
    const parts = bodyText.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(' ').trim();
    const adapter = getCliBotAdapter(this.bot.adapterId);

    if (cmd === '/help') {
      this.#sendReply(target, [
        `🤖 ${this.bot.name}（${adapter?.name || this.bot.adapterId}）可用指令：`,
        '• `/status` — 查看连接状态、当前绑定的会话与目录',
        '• `/sessions [关键词]` — 列出最近 8 个本机历史会话',
        '• `/switch <序号或会话ID>` — 热切换到指定历史会话继续聊',
        '• `/new` — 开启全新的持久化会话',
        '• `/stop` — 中止当前正在执行中的任务并清空排队',
      ].join('\n'));
      return;
    }

    if (cmd === '/status') {
      const modeMap = { resume: '指定历史会话', latest: '接管最近一次会话', new: '新建会话' };
      this.#sendReply(target, [
        `📊 **${this.bot.name}** 状态`,
        `- 适配器：${adapter?.name || this.bot.adapterId}`,
        `- WS 状态：${this.status}${this.running ? '（执行中）' : '（空闲）'}${this.queue.length ? ` · 排队 ${this.queue.length}` : ''}`,
        `- 会话模式：${modeMap[this.bot.sessionMode] || this.bot.sessionMode}`,
        `- 当前会话 ID：\`${this.bot.sessionId || '（首条消息自动生成）'}\``,
        this.bot.sessionTitle ? `- 会话标题：${this.bot.sessionTitle}` : '',
        `- 工作目录：\`${this.bot.cwd || os.homedir()}\``,
        `- 权限模式：\`${this.bot.permissionMode || 'workspace-write'}\``,
      ].filter(Boolean).join('\n'));
      return;
    }

    if (cmd === '/sessions') {
      const command = await this.#resolveCommandPath();
      const sessions = await listAdapterSessions(this.bot.adapterId, {
        command,
        cwd: this.bot.cwd,
        query: arg,
        limit: 8,
      });
      this.lastListedSessions = sessions;
      if (!sessions.length) {
        this.#sendReply(target, `暂未扫描到 ${adapter?.name || this.bot.adapterId} 的本地历史会话${arg ? `（关键词：${arg}）` : ''}。`);
        return;
      }
      const lines = sessions.map((s, idx) => {
        const dt = s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
        const cwdTag = s.cwd ? ` · ${path.basename(s.cwd)}` : '';
        return `${idx + 1}. \`${s.id.slice(0, 18)}\` | ${s.title}${cwdTag} (${dt})`;
      });
      this.#sendReply(target, `📜 最近历史会话（发送 \`/switch 序号\` 即可无缝接管）：\n${lines.join('\n')}`);
      return;
    }

    if (!target.isOwner && ['/switch', '/new', '/stop'].includes(cmd)) {
      this.#sendReply(target, '群聊中仅 Bot 主人可执行 `/switch`、`/new`、`/stop` 管理指令。');
      return;
    }

    if (cmd === '/stop') {
      const res = this.abortCurrent('收到 /stop 指令');
      this.#sendReply(
        target,
        res.abortedActive || res.droppedQueued
          ? `🛑 已中止当前执行并清空 ${res.droppedQueued} 条排队消息。`
          : '当前没有正在运行的任务。',
      );
      return;
    }

    if (cmd === '/new') {
      this.bot.sessionId = '';
      this.bot.sessionTitle = '';
      this.bot.sessionMode = 'new';
      this.bot.forkSession = false;
      this.lastError = '';
      this.bot.updatedAt = Date.now();
      this.onPersist?.();
      this.#sendReply(target, '🆕 已重置为新会话：你发送下一条消息时会自动创建并绑定新的原生会话。');
      return;
    }

    if (cmd === '/switch') {
      if (!arg) {
        this.#sendReply(target, '用法：`/switch <序号>` 或 `/switch <sessionId>`（先发 `/sessions` 查看序号）');
        return;
      }
      let picked = null;
      if (/^\d+$/.test(arg)) {
        const idx = Number(arg) - 1;
        if (!this.lastListedSessions.length) {
          const command = await this.#resolveCommandPath();
          this.lastListedSessions = await listAdapterSessions(this.bot.adapterId, { command, cwd: this.bot.cwd, limit: 12 });
        }
        picked = this.lastListedSessions[idx] || null;
        if (!picked) {
          this.#sendReply(target, `未找到序号 ${arg} 的历史会话，请先发 \`/sessions\` 刷新列表。`);
          return;
        }
      }
      const nextId = picked ? picked.id : validateSessionId(arg, { allowPath: this.bot.adapterId === 'aider' });
      if (!nextId) {
        this.#sendReply(target, '会话 ID 格式无效，请检查后重试。');
        return;
      }
      this.bot.sessionId = nextId;
      this.bot.sessionMode = 'resume';
      this.bot.forkSession = false;
      this.bot.sessionTitle = picked?.title || '';
      this.lastError = '';
      if (picked?.cwd && fs.existsSync(picked.cwd)) {
        this.bot.cwd = picked.cwd;
      }
      this.bot.updatedAt = Date.now();
      this.onPersist?.();
      this.#sendReply(
        target,
        `✅ 已切换接管会话 \`${nextId}\`${this.bot.sessionTitle ? `（${this.bot.sessionTitle}）` : ''}。下一条消息起将直接在原上下文中续聊！`,
      );
      return;
    }

    // 未知 /command 默认交由 CLI 本身处理
    this.queue.push({ prompt: bodyText, target, receivedAt: Date.now() });
    this.#drainQueue();
  }

  async #drainQueue() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const job = this.queue.shift();
        await this.#runJob(job);
      }
    } finally {
      this.running = false;
    }
  }

  async #runJob(job) {
    const adapter = getCliBotAdapter(this.bot.adapterId);
    const command = await this.#resolveCommandPath();
    if (!adapter) {
      this.#sendReply(job.target, `⚠️ 未找到适配器：${this.bot.adapterId}`);
      return;
    }
    if (!command) {
      this.#sendReply(job.target, `⚠️ 本机未找到 ${adapter.name} 的可执行命令，请在设置中补全 CLI 路径。`);
      return;
    }

    const workDir = this.bot.cwd && fs.existsSync(this.bot.cwd) ? this.bot.cwd : os.homedir();
    const hadSavedSession = Boolean(this.bot.sessionId);
    const staleSessionId = this.bot.sessionId || '';
    const prevMode = this.bot.sessionMode || 'new';
    const shouldCaptureLatestFallback = !this.isCustomExec && !this.bot.sessionId && ['new', 'latest'].includes(prevMode);
    let beforeLatestId = '';
    if (shouldCaptureLatestFallback) {
      try {
        const before = await listAdapterSessions(this.bot.adapterId, { command, cwd: workDir, limit: 1 });
        beforeLatestId = before[0]?.id || '';
      } catch {}
    }

    let invocation;
    try {
      invocation = buildCliInvocation({
        adapterId: this.bot.adapterId,
        command,
        prompt: job.prompt,
        cwd: workDir,
        sessionMode: this.bot.sessionId ? 'resume' : prevMode,
        sessionId: this.bot.sessionId || '',
        forkSession: Boolean(this.bot.forkSession),
        permissionMode: this.bot.permissionMode || 'workspace-write',
        model: this.bot.model || '',
        extraArgs: this.bot.extraArgs || '',
        customTemplate: this.bot.customTemplate || '',
      });
    } catch (err) {
      this.#sendReply(job.target, `⚠️ 无法构造 CLI 命令：${err.message}`);
      return;
    }

    const ac = new AbortController();
    this.activeAbort = ac;
    this.lastRunAt = Date.now();
    let tempDshPatchFile = '';
    try {
      let currentArgs = [...invocation.args];
      let effectiveOutputMode = invocation.outputMode;
      const dshProfile = this.bot.adapterId === 'deepseek' ? resolveDshProfile(invocation.args) : '';
      const isNonHeadlessDshProfile = Boolean(dshProfile && ['web', 'acp', 'sdk', 'sdk-minimal'].includes(dshProfile));
      const hasUserDshPatch = currentArgs.some((t) => t === '--patch' || t.startsWith('--patch='));

      if (this.bot.adapterId === 'deepseek' && !isNonHeadlessDshProfile && !hasUserDshPatch) {
        try {
          const resolvedDsh = resolveDshModelSelection({
            model: this.bot.model || '',
            home: this.dshHome || os.homedir(),
            env: process.env,
          });
          tempDshPatchFile = path.join(os.tmpdir(), `agentchat-dsh-clib-${crypto.randomBytes(6).toString('hex')}.yml`);
          fs.writeFileSync(tempDshPatchFile, resolvedDsh.patchYaml, { encoding: 'utf8', mode: 0o600 });
          const profIdx = currentArgs.indexOf('--profile');
          if (profIdx >= 0 && currentArgs[profIdx + 1]) {
            currentArgs.splice(profIdx + 2, 0, '--patch', tempDshPatchFile);
          } else {
            currentArgs.unshift('--patch', tempDshPatchFile);
          }
        } catch {
          tempDshPatchFile = '';
        }
      }

      const runTurn = (args, outputMode, inv = invocation) => this.execTurn({
        bot: this.bot,
        job,
        invocation: { ...inv, args, outputMode },
        cwd: workDir,
        signal: ac.signal,
        timeoutMs: this.turnTimeoutMs,
        onChild: (c) => { this.activeChild = c; },
      });

      let result = await runTurn(currentArgs, effectiveOutputMode);

      if (this.bot.adapterId === 'deepseek' && !isNonHeadlessDshProfile) {
        const dshOptionalFlags = [
          {
            flag: '--json',
            takesValue: false,
            allowed: true,
            re: /(?:unknown|unrecognized|unexpected|invalid|unsupported)\s+(?:option|flag|argument)[^\r\n]*--json(?=$|[^A-Za-z0-9_-])/i,
          },
          {
            flag: '--permission-mode',
            takesValue: true,
            allowed: this.bot.permissionMode !== 'readonly',
            re: /(?:unknown|unrecognized|unexpected|invalid|unsupported)\s+(?:option|flag|argument)[^\r\n]*--permission-mode(?=$|[^A-Za-z0-9_-])/i,
          },
          {
            flag: '--approval-policy',
            takesValue: true,
            allowed: true,
            re: /(?:unknown|unrecognized|unexpected|invalid|unsupported)\s+(?:option|flag|argument)[^\r\n]*--approval-policy(?=$|[^A-Za-z0-9_-])/i,
          },
        ];
        for (let attempt = 0; attempt < 4 && result?.exitCode !== 0; attempt += 1) {
          const rawErr = `${result?.stderr || ''}\n${result?.stdout || ''}`;
          let nextArgs = [...currentArgs];
          let nextOutputMode = effectiveOutputMode;
          let changed = false;
          for (const spec of dshOptionalFlags) {
            if (!spec.allowed || !spec.re.test(rawErr)) continue;
            const stripped = stripCliFlag(nextArgs, spec.flag, spec.takesValue);
            if (stripped.removed) {
              nextArgs = stripped.args;
              changed = true;
              if (spec.flag === '--json') nextOutputMode = 'text';
            }
          }
          if (!changed) break;
          currentArgs = nextArgs;
          effectiveOutputMode = nextOutputMode;
          result = await runTurn(currentArgs, effectiveOutputMode);
        }
      }

      let parsed = parseCliTurnOutput(result?.stdout || '', { outputMode: effectiveOutputMode });
      let recoveredFromStaleSession = false;
      if (
        hadSavedSession
        && (result?.exitCode !== 0 || parsed.isError)
        && !ac.signal.aborted
        && isStaleCliSessionError(`${parsed.errorText || ''}\n${result?.stderr || ''}\n${result?.stdout || ''}`)
      ) {
        this.bot.sessionId = '';
        this.bot.sessionTitle = '';
        this.bot.sessionMode = 'new';
        this.bot.forkSession = false;
        this.bot.updatedAt = Date.now();
        this.onPersist?.();
        if (!this.isCustomExec) {
          try {
            const before = await listAdapterSessions(this.bot.adapterId, { command, cwd: workDir, limit: 1 });
            beforeLatestId = before[0]?.id || '';
          } catch {}
        }
        recoveredFromStaleSession = true;
        invocation = buildCliInvocation({
          adapterId: this.bot.adapterId,
          command,
          prompt: job.prompt,
          cwd: workDir,
          sessionMode: 'new',
          sessionId: '',
          forkSession: false,
          permissionMode: this.bot.permissionMode || 'workspace-write',
          model: this.bot.model || '',
          extraArgs: this.bot.extraArgs || '',
          customTemplate: this.bot.customTemplate || '',
          dshPatchFile: tempDshPatchFile,
        });
        effectiveOutputMode = invocation.outputMode;
        result = await this.execTurn({
          bot: this.bot,
          job,
          invocation,
          cwd: workDir,
          signal: ac.signal,
          timeoutMs: this.turnTimeoutMs,
          onChild: (c) => { this.activeChild = c; },
        });
        parsed = parseCliTurnOutput(result?.stdout || '', { outputMode: effectiveOutputMode });
      }

      let capturedId = parsed.capturedSessionId;
      if (!capturedId && !this.isCustomExec && (shouldCaptureLatestFallback || recoveredFromStaleSession)) {
        try {
          const after = await listAdapterSessions(this.bot.adapterId, { command, cwd: workDir, limit: 3 });
          if (prevMode === 'latest' && !recoveredFromStaleSession && after[0]?.id) capturedId = after[0].id;
          else if (after[0]?.id && after[0].id !== beforeLatestId) capturedId = after[0].id;
        } catch {}
      }
      if (capturedId && (capturedId !== this.bot.sessionId || this.bot.forkSession || this.bot.sessionMode !== 'resume')) {
        this.bot.sessionId = capturedId;
        this.bot.sessionMode = 'resume';
        this.bot.forkSession = false;
        this.bot.updatedAt = Date.now();
        this.onPersist?.();
      }

      if (parsed.text) {
        if (!parsed.isError) this.lastError = '';
        const finalText = (recoveredFromStaleSession && !parsed.isError)
          ? `> ℹ️ 原会话 \`${staleSessionId.slice(0, 12)}…\` 已失效，已自动开启新会话。\n\n${parsed.text}`
          : parsed.text;
        this.#sendReply(job.target, finalText);
      } else if (result?.exitCode !== 0 || parsed.isError) {
        let errSnippet = String(parsed.errorText || result?.stderr || result?.stdout || '未知错误').trim().slice(0, 600);
        if (this.bot.adapterId === 'deepseek') {
          if (isNonHeadlessDshProfile && /(?:unknown|unrecognized|unexpected)\s+(?:option|flag|argument)/i.test(errSnippet)) {
            errSnippet += `\n（检测到额外参数指定了非无头 profile "${dshProfile}"，CLI Bot 需使用 --profile headless，请清空高级选项中的 --profile 参数）`;
          } else if (/(?:unknown|unrecognized|unexpected|invalid|unsupported)\s+(?:option|flag|argument)[^\r\n]*(?:--session-id|--json|--permission-mode|--approval-policy)/i.test(errSnippet)) {
            errSnippet += '\n（检测到本机 dsh CLI 版本过旧，如 0.1.x 不支持 headless 的 --json / --session-id 参数；请升级至 dsh ≥ 0.2 最新版后重试）';
          }
          if (isDshMissingCredentialError(errSnippet)) {
            errSnippet += buildDshMissingCredentialMessage(errSnippet, this.bot.model || '');
          }
        }
        this.lastError = errSnippet;
        this.#sendReply(job.target, `⚠️ ${adapter.name} 执行失败（退出码 ${result?.exitCode ?? 1}）：\n${errSnippet}`);
      } else {
        this.lastError = '';
        this.#sendReply(job.target, '（已完成本轮执行，CLI 未输出文本回复）');
      }
    } catch (err) {
      if (!err?.aborted) {
        this.lastError = String(err?.message || '执行异常').slice(0, 260);
        this.#sendReply(job.target, `⚠️ ${adapter.name} 调用失败：${this.lastError}`);
      }
    } finally {
      if (tempDshPatchFile) {
        try { fs.unlinkSync(tempDshPatchFile); } catch {}
      }
      if (this.activeAbort === ac) this.activeAbort = null;
      this.activeChild = null;
    }
  }
}

export function createCliBotManager({
  dataDir,
  autoStart = true,
  log = console.log,
  execTurn = null,
  dshHome = '',
} = {}) {
  const storeFile = path.join(dataDir, 'collab', 'cli-bots.json');
  let bots = [];
  const runtimes = new Map();

  const saveStore = () => {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const tmp = `${storeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, bots }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, storeFile);
  };

  try {
    if (fs.existsSync(storeFile)) {
      const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      if (Array.isArray(parsed?.bots)) {
        bots = parsed.bots.filter((b) => b && b.id && b.adapterId && b.platformWs);
      }
    }
  } catch {}

  const redactBot = (bot) => {
    const rt = runtimes.get(bot.id);
    const snap = rt ? rt.statusSnapshot() : { status: 'disconnected', running: false, queueLength: 0, lastError: '', lastRunAt: 0 };
    const adapter = getCliBotAdapter(bot.adapterId);
    return {
      id: bot.id,
      ownerId: bot.ownerId || '',
      name: bot.name,
      adapterId: bot.adapterId,
      adapterName: adapter?.name || bot.adapterId,
      command: bot.command || '',
      cwd: bot.cwd || '',
      sessionMode: bot.sessionMode || 'new',
      sessionId: bot.sessionId || '',
      sessionTitle: bot.sessionTitle || '',
      forkSession: Boolean(bot.forkSession),
      permissionMode: bot.permissionMode || 'workspace-write',
      model: bot.model || '',
      extraArgs: bot.extraArgs || '',
      customTemplate: bot.customTemplate || '',
      groupReplyMode: bot.groupReplyMode || 'mention-only',
      ignoreFromAgent: bot.ignoreFromAgent !== false,
      enabled: bot.enabled !== false,
      agentId: bot.agentId || '',
      maskedWs: maskPlatformWsUrl(bot.platformWs),
      hasSecret: Boolean(bot.platformWs),
      createdAt: bot.createdAt || 0,
      updatedAt: bot.updatedAt || 0,
      ...snap,
    };
  };

  let lastResolveFn = null;
  const ensureRuntime = (bot) => {
    let rt = runtimes.get(bot.id);
    if (!rt) {
      rt = new CliBotRuntime(bot, {
        log,
        execTurn,
        resolveCommand: (adapterId) => (
          lastResolveFn
            ? lastResolveFn(adapterId)
            : (detectCliBotAdapters().find((a) => a.id === adapterId)?.command || '')
        ),
        onPersist: saveStore,
        dshHome,
      });
      runtimes.set(bot.id, rt);
    }
    return rt;
  };

  if (autoStart) {
    for (const b of bots) {
      const rt = ensureRuntime(b);
      if (b.enabled !== false) rt.start();
    }
  }

  async function handleRoute(req, res, url, ownerId, ctx = {}) {
    const route = url.pathname;
    if (!route.startsWith('/api/collab/cli-bots')) return false;
    const { json, body, isLocal = false, discoverHarnesses = null, customCliPaths = {} } = ctx;

    if (!isLocal) {
      json(res, 403, { ok: false, error: '仅本机机主可管理与扫描本机 CLI Bot' });
      return true;
    }

    lastResolveFn = async (adapterId) => {
      const disc = discoverHarnesses ? await discoverHarnesses(ownerId, false) : null;
      const list = detectCliBotAdapters({ existingHarnesses: disc, customPaths: customCliPaths });
      return list.find((a) => a.id === adapterId)?.command || '';
    };

    if (route === '/api/collab/cli-bots/adapters' && req.method === 'GET') {
      const force = url.searchParams.get('refresh') === '1';
      const disc = discoverHarnesses ? await discoverHarnesses(ownerId, force) : null;
      const adapters = detectCliBotAdapters({ existingHarnesses: disc, customPaths: customCliPaths });
      json(res, 200, { ok: true, adapters });
      return true;
    }

    if (route === '/api/collab/cli-bots/sessions' && req.method === 'GET') {
      const adapterId = String(url.searchParams.get('adapter') || '').trim().toLowerCase();
      const adapter = getCliBotAdapter(adapterId);
      if (!adapter) {
        json(res, 400, { ok: false, error: '请指定有效的 adapter 参数' });
        return true;
      }
      const query = String(url.searchParams.get('q') || '').trim();
      const cwd = String(url.searchParams.get('cwd') || '').trim();
      const limit = Number(url.searchParams.get('limit')) || 30;
      let command = String(url.searchParams.get('command') || '').trim();
      if (!command) command = await lastResolveFn(adapterId);
      const sessions = await listAdapterSessions(adapterId, { command, cwd, limit, query });
      json(res, 200, { ok: true, adapterId, command, sessions });
      return true;
    }

    if (route === '/api/collab/cli-bots' && req.method === 'GET') {
      const mine = bots.filter((b) => String(b.ownerId || ownerId) === String(ownerId));
      json(res, 200, { ok: true, bots: mine.map(redactBot) });
      return true;
    }

    if (route === '/api/collab/cli-bots' && req.method === 'POST') {
      try {
        const input = await body(req);
        const adapterId = String(input?.adapterId || '').trim().toLowerCase();
        const adapter = getCliBotAdapter(adapterId);
        if (!adapter) {
          json(res, 400, { ok: false, error: `未知 CLI 适配器: ${adapterId}` });
          return true;
        }
        const wsInfo = validatePlatformWsUrl(input?.platformWs);
        const sessionMode = ['new', 'latest', 'resume'].includes(input?.sessionMode) ? input.sessionMode : 'new';
        const sessionId = sessionMode === 'resume'
          ? validateSessionId(input?.sessionId, { allowPath: adapterId === 'aider' })
          : '';
        if (sessionMode === 'resume' && !sessionId) {
          json(res, 400, { ok: false, error: '选择「无缝接管指定会话」时必须提供有效的 sessionId' });
          return true;
        }
        const resolvedCmd = String(input?.command || '').trim() || await lastResolveFn(adapterId);
        const now = Date.now();
        const bot = {
          id: `clib_${crypto.randomBytes(6).toString('hex')}`,
          ownerId: String(ownerId),
          name: String(input?.name || `${adapter.name} Bot`).trim().slice(0, 50) || `${adapter.name} Bot`,
          adapterId,
          command: resolvedCmd,
          cwd: String(input?.cwd || '').trim(),
          sessionMode,
          sessionId,
          sessionTitle: sessionMode === 'resume' ? String(input?.sessionTitle || '').trim().slice(0, 140) : '',
          forkSession: Boolean(input?.forkSession),
          permissionMode: ['readonly', 'workspace-write', 'full-auto'].includes(input?.permissionMode) ? input.permissionMode : 'workspace-write',
          model: String(input?.model || '').trim().slice(0, 120),
          extraArgs: String(input?.extraArgs || '').trim().slice(0, 300),
          customTemplate: String(input?.customTemplate || '').trim().slice(0, 300),
          groupReplyMode: input?.groupReplyMode === 'all' ? 'all' : 'mention-only',
          ignoreFromAgent: input?.ignoreFromAgent !== false,
          enabled: input?.enabled !== false,
          platformWs: wsInfo.url,
          agentId: wsInfo.agentId,
          createdAt: now,
          updatedAt: now,
        };
        bots.push(bot);
        saveStore();
        const rt = ensureRuntime(bot);
        if (bot.enabled) rt.start();
        json(res, 201, { ok: true, bot: redactBot(bot) });
      } catch (err) {
        json(res, 400, { ok: false, error: err.message });
      }
      return true;
    }

    const idMatch = route.match(/^\/api\/collab\/cli-bots\/([^/]+)(?:\/(start|stop|abort))?$/);
    if (!idMatch) return false;
    const botId = decodeURIComponent(idMatch[1]);
    const action = idMatch[2] || '';
    const idx = bots.findIndex((b) => b.id === botId && String(b.ownerId || ownerId) === String(ownerId));
    if (idx < 0) {
      json(res, 404, { ok: false, error: 'CLI Bot 不存在' });
      return true;
    }
    const bot = bots[idx];
    const rt = ensureRuntime(bot);

    if (!action && req.method === 'PATCH') {
      try {
        const input = await body(req);
        if (input?.name !== undefined) bot.name = String(input.name).trim().slice(0, 50) || bot.name;
        if (input?.command !== undefined) bot.command = String(input.command).trim();
        if (input?.cwd !== undefined) bot.cwd = String(input.cwd).trim();
        if (input?.sessionMode !== undefined && ['new', 'latest', 'resume'].includes(input.sessionMode)) {
          bot.sessionMode = input.sessionMode;
          if (bot.sessionMode !== 'resume') {
            if (input?.sessionId === undefined) bot.sessionId = '';
            if (input?.sessionTitle === undefined) bot.sessionTitle = '';
          }
        }
        if (input?.sessionId !== undefined) {
          bot.sessionId = input.sessionId
            ? validateSessionId(input.sessionId, { allowPath: bot.adapterId === 'aider' })
            : '';
          if (input.sessionId && !bot.sessionId) throw new Error('sessionId 格式无效');
        }
        if (input?.sessionTitle !== undefined) bot.sessionTitle = String(input.sessionTitle).trim().slice(0, 140);
        if (input?.forkSession !== undefined) bot.forkSession = Boolean(input.forkSession);
        if (input?.permissionMode !== undefined && ['readonly', 'workspace-write', 'full-auto'].includes(input.permissionMode)) {
          bot.permissionMode = input.permissionMode;
        }
        if (input?.model !== undefined) bot.model = String(input.model).trim().slice(0, 120);
        if (input?.extraArgs !== undefined) bot.extraArgs = String(input.extraArgs).trim().slice(0, 300);
        if (input?.customTemplate !== undefined) bot.customTemplate = String(input.customTemplate).trim().slice(0, 300);
        if (input?.groupReplyMode !== undefined) bot.groupReplyMode = input.groupReplyMode === 'all' ? 'all' : 'mention-only';
        if (input?.ignoreFromAgent !== undefined) bot.ignoreFromAgent = Boolean(input.ignoreFromAgent);
        let wsChanged = false;
        if (input?.platformWs !== undefined) {
          const wsInfo = validatePlatformWsUrl(input.platformWs);
          wsChanged = wsInfo.url !== bot.platformWs;
          bot.platformWs = wsInfo.url;
          bot.agentId = wsInfo.agentId;
        }
        if (input?.enabled !== undefined) bot.enabled = Boolean(input.enabled);
        bot.updatedAt = Date.now();
        saveStore();
        if (!bot.enabled) rt.stop();
        else if (wsChanged || input?.enabled === true) {
          if (wsChanged) rt.stop();
          rt.start();
        }
        json(res, 200, { ok: true, bot: redactBot(bot) });
      } catch (err) {
        json(res, 400, { ok: false, error: err.message });
      }
      return true;
    }

    if (!action && req.method === 'DELETE') {
      rt.stop();
      runtimes.delete(bot.id);
      bots.splice(idx, 1);
      saveStore();
      json(res, 200, { ok: true });
      return true;
    }

    if (action === 'start' && req.method === 'POST') {
      bot.enabled = true;
      bot.updatedAt = Date.now();
      saveStore();
      rt.start();
      json(res, 200, { ok: true, bot: redactBot(bot) });
      return true;
    }

    if (action === 'stop' && req.method === 'POST') {
      bot.enabled = false;
      bot.updatedAt = Date.now();
      saveStore();
      rt.stop();
      json(res, 200, { ok: true, bot: redactBot(bot) });
      return true;
    }

    if (action === 'abort' && req.method === 'POST') {
      const resAbort = rt.abortCurrent('用户点击中止');
      json(res, 200, { ok: true, ...resAbort, bot: redactBot(bot) });
      return true;
    }

    return false;
  }

  return {
    handleRoute,
    listBots: () => bots.map(redactBot),
    closeAll: () => {
      for (const rt of runtimes.values()) rt.stop();
      runtimes.clear();
    },
  };
}
