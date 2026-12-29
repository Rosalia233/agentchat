/**
 * Unified CLI NDJSON streaming configuration, parser, and fallback classifier
 * for AgentChat Collab Studio (`src/collab/cli-stream.js`).
 */

import { extractSessionIdFromCliEvent } from './member-sessions.js';

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'run_command',
  'shell',
  'exec',
  'terminal',
  'run_shell_command',
  'command_execution',
]);

function isShellToolName(name) {
  const t = String(name || '').trim().toLowerCase();
  if (!t) return false;
  if (SHELL_TOOL_NAMES.has(t)) return true;
  return /(?:^|[_:.])(?:run_command|run_shell_command|command_execution|shell_command|execute_command)$/i.test(t);
}

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'replace',
  'apply_patch',
  'sed_file',
  'file_change',
]);

function findFlag(args, flag) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      return { idx: i, inline: false, value: String(args[i + 1]).trim() };
    }
    if (typeof args[i] === 'string' && args[i].startsWith(`${flag}=`)) {
      return { idx: i, inline: true, value: String(args[i].slice(flag.length + 1)).trim() };
    }
  }
  return null;
}

function stripFlag(args, flag, takesValue = false) {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    if (args[i] === flag) {
      args.splice(i, takesValue && i + 1 < args.length ? 2 : 1);
    } else if (takesValue && typeof args[i] === 'string' && args[i].startsWith(`${flag}=`)) {
      args.splice(i, 1);
    }
  }
}

function setFlagValue(args, flag, value, insertPos = 0) {
  const spec = findFlag(args, flag);
  if (spec) {
    if (spec.inline) {
      args.splice(spec.idx, 1, flag, value);
    } else {
      args[spec.idx + 1] = value;
    }
    return spec.idx;
  }
  const pos = Math.max(0, Math.min(insertPos, args.length));
  args.splice(pos, 0, flag, value);
  return pos;
}

export function unwrapShellCommand(rawCommand) {
  const raw = String(rawCommand || '');
  const shell = /(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)"?\s+.*-Command\s+"([\s\S]*)"$/i.exec(raw)
    || /(?:bash|sh)\s+-[lc]+\s+'([^']+)'$/.exec(raw);
  return (shell?.[1] || raw).trim();
}

/**
 * Normalize CLI invocation flags in-place to enable structured NDJSON streaming
 * (or cleanly disable it during compatibility fallback retries).
 */
export function configureCliStreamArgs({ kind, cmd, args, streamMode = 'full' }) {
  const mode = ['full', 'basic', 'off'].includes(streamMode) ? streamMode : 'full';
  const cmdStr = String(cmd || '');

  if (kind === 'claude-cli' || kind === 'workbuddy-cli') {
    const fmtSpec = findFlag(args, '--output-format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && val !== 'text' && val !== 'stream-json') {
      return { protocol: null, label: kind };
    }
    if (mode === 'off') {
      setFlagValue(args, '--output-format', 'text', 0);
      stripFlag(args, '--verbose', false);
      stripFlag(args, '--include-partial-messages', false);
      return { protocol: null, label: kind };
    }
    setFlagValue(args, '--output-format', 'stream-json', 0);
    stripFlag(args, '--verbose', false);
    stripFlag(args, '--include-partial-messages', false);
    const sjIdx = args.indexOf('stream-json');
    const extra = mode === 'full' ? ['--verbose', '--include-partial-messages'] : ['--verbose'];
    if (sjIdx >= 0) args.splice(sjIdx + 1, 0, ...extra);
    else args.unshift(...extra);
    return { protocol: 'claude-stream', label: kind };
  }

  if (kind === 'codex-cli') {
    if (args[0] === 'exec') {
      if (mode === 'off') {
        stripFlag(args, '--json', false);
        return { protocol: null, label: 'codex-cli' };
      }
      if (!args.includes('--json')) args.splice(1, 0, '--json');
      return { protocol: 'codex-jsonl', label: 'codex-cli' };
    }
    return { protocol: null, label: 'codex-cli' };
  }

  if (kind === 'agy-cli') {
    const isAgyBin = /(?:^|[\\/])agy(?:\.(?:exe|cmd|bat))?$/i.test(cmdStr);
    const label = isAgyBin ? 'agy-cli' : 'gemini-cli';
    const fmtSpec = findFlag(args, '--output-format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && val !== 'text' && val !== 'stream-json') {
      return { protocol: null, label };
    }
    if (mode === 'off') {
      if (isAgyBin) {
        setFlagValue(args, '--output-format', 'text', 0);
      } else if (fmtSpec && val === 'stream-json') {
        stripFlag(args, '--output-format', true);
      }
      return { protocol: null, label };
    }
    setFlagValue(args, '--output-format', 'stream-json', 0);
    return { protocol: isAgyBin ? 'agy-stream' : 'gemini-stream', label };
  }

  if (kind === 'deepseek-cli') {
    const isDshBin = /(?:^|[\\/])dsh(?:\.(?:cmd|exe|bat))?$/i.test(cmdStr);
    const isOpenCodeBin = /opencode/i.test(cmdStr);
    if (isDshBin) {
      if (mode === 'off') {
        stripFlag(args, '--json', false);
        return { protocol: null, label: 'deepseek-cli' };
      }
      if (!args.includes('--json')) {
        const dashIdx = args.lastIndexOf('-');
        if (dashIdx >= 0) args.splice(dashIdx, 0, '--json');
        else args.push('--json');
      }
      return { protocol: 'dsh-jsonl', label: 'deepseek-cli' };
    }
    if (isOpenCodeBin && args[0] === 'run') {
      const fmtSpec = findFlag(args, '--format');
      const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
      if (mode === 'off') {
        if (fmtSpec && val === 'json') stripFlag(args, '--format', true);
        return { protocol: null, label: 'opencode-cli' };
      }
      if (!fmtSpec || val === 'default' || val === 'json') {
        setFlagValue(args, '--format', 'json', 1);
        return { protocol: 'opencode-jsonl', label: 'opencode-cli' };
      }
    }
    return { protocol: null, label: 'deepseek-cli' };
  }

  if (kind === 'qoder-cli') {
    const fmtSpec = findFlag(args, '--output-format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && val !== 'text' && val !== 'stream-json') {
      return { protocol: null, label: 'qoder-cli' };
    }
    if (mode === 'off') {
      setFlagValue(args, '--output-format', 'text', 0);
      return { protocol: null, label: 'qoder-cli' };
    }
    setFlagValue(args, '--output-format', 'stream-json', 0);
    return { protocol: 'generic-stream-json', label: 'qoder-cli' };
  }

  if (kind === 'grok-cli') {
    const fmtSpec = findFlag(args, '--output-format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && !['plain', 'text', 'stream-json', 'streaming-json'].includes(val)) {
      return { protocol: null, label: 'grok-cli' };
    }
    if (mode === 'off') {
      setFlagValue(args, '--output-format', 'plain', 0);
      return { protocol: null, label: 'grok-cli' };
    }
    setFlagValue(args, '--output-format', mode === 'basic' ? 'streaming-json' : 'stream-json', 0);
    return { protocol: 'generic-stream-json', label: 'grok-cli' };
  }

  if (kind === 'gemini-cli' || kind === 'qwen-cli') {
    const fmtSpec = findFlag(args, '--output-format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && val !== 'text' && val !== 'stream-json') {
      return { protocol: null, label: kind };
    }
    if (mode === 'off') {
      setFlagValue(args, '--output-format', 'text', 0);
      return { protocol: null, label: kind };
    }
    setFlagValue(args, '--output-format', 'stream-json', 0);
    return { protocol: 'gemini-stream', label: kind };
  }

  if (kind === 'opencode-cli') {
    const fmtSpec = findFlag(args, '--format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && val !== 'default' && val !== 'json') {
      return { protocol: null, label: 'opencode-cli' };
    }
    const insertAt = args[0] === 'run' ? 1 : 0;
    if (mode === 'off') {
      setFlagValue(args, '--format', 'default', insertAt);
      return { protocol: null, label: 'opencode-cli' };
    }
    setFlagValue(args, '--format', 'json', insertAt);
    return { protocol: 'opencode-jsonl', label: 'opencode-cli' };
  }

  if (kind === 'cursor-agent-cli' || kind === 'droid-cli') {
    const fmtSpec = findFlag(args, '--output-format');
    const val = fmtSpec ? fmtSpec.value.toLowerCase() : '';
    if (fmtSpec && val !== 'text' && val !== 'stream-json') {
      return { protocol: null, label: kind };
    }
    const insertAt = kind === 'droid-cli' && args[0] === 'exec' ? 1 : 0;
    if (mode === 'off') {
      setFlagValue(args, '--output-format', 'text', insertAt);
      return { protocol: null, label: kind };
    }
    setFlagValue(args, '--output-format', 'stream-json', insertAt);
    return { protocol: 'generic-stream-json', label: kind };
  }

  return { protocol: null, label: kind || 'cli' };
}

/**
 * Determine whether a failed CLI run without structured JSON events was caused by
 * unsupported streaming flags and should automatically retry at a lower stream mode.
 */
export function classifyStreamFallback({ kind, streamMode, stderrText, rawNonJson, sawJsonEvent }) {
  if (streamMode === 'off' || sawJsonEvent) return null;
  const combined = `${stderrText || ''}\n${rawNonJson || ''}`;

  if ((kind === 'claude-cli' || kind === 'workbuddy-cli') && streamMode === 'full') {
    const partialRejected = /(?:unknown|unrecognized|invalid|unsupported|unexpected)[^\r\n]*(?:include-partial-messages|partial-messages)/i.test(combined);
    const streamRejected = /(?:unknown|unrecognized|invalid|unsupported|unexpected)[^\r\n]*(?:stream-json|--output-format|--verbose)|requires --verbose/i.test(combined);
    if (partialRejected && !streamRejected) {
      return {
        nextMode: 'basic',
        notice: `\n[CLI 兼容] 当前 ${kind} 不支持 --include-partial-messages，已自动降级为标准 stream-json 流式模式重试。\n`,
      };
    }
  }

  if (kind === 'grok-cli' && streamMode === 'full') {
    if (/streaming-json/i.test(combined) && /(?:invalid|unknown|unsupported|expected|possible values)/i.test(combined)) {
      return {
        nextMode: 'basic',
        notice: '\n[CLI 兼容] Grok CLI 要求使用 streaming-json 参数，已自动切换重试。\n',
      };
    }
  }

  if (/(?:unknown|unrecognized|invalid|unsupported|unexpected)[^\r\n]*(?:stream-json|streaming-json|--output-format|--verbose|--json|--format|include-partial-messages)|requires --verbose|invalid value\s+['"]?(?:stream-json|streaming-json|json)['"]?/i.test(combined)) {
    return {
      nextMode: 'off',
      notice: `\n[CLI 兼容] 当前 ${kind} 不支持结构化流式参数，已自动降级为纯文本模式重试。\n`,
    };
  }

  return null;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

const NON_MODEL_FALLBACK_TOKENS = new Set([
  'text',
  'plain',
  'json',
  'stream-json',
  'streaming-json',
  'jsonl',
  'branch',
  'main',
  'master',
  'local',
  'remote',
  'file',
  'files',
  'stdio',
  'stdin',
  'stdout',
  'stderr',
  'http',
  'https',
  'mode',
  'retry',
  'sync',
  'async',
  'error',
  'warning',
  'none',
  'null',
  'true',
  'false',
]);

function normalizeModelToken(raw) {
  let token = String(raw || '').trim();
  token = token.replace(/^[`'"「『【(\[（<]+/, '').replace(/[`'"」』】)\]）>,.;:!?，。；：！？]+$/, '').trim();
  if (!token || token.length > 96) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(token)) return '';
  if (NON_MODEL_FALLBACK_TOKENS.has(token.toLowerCase())) return '';
  return token;
}

/**
 * Detect CLI model unavailability / automatic fallback routing notices (Chinese & English).
 * Returns `{ actualModel, reason }` when a fallback target model is detected, otherwise `null`.
 */
export function detectCliModelFallback(text, configuredModel = '') {
  const clean = String(text || '').replace(ANSI_ESCAPE_RE, '');
  if (!clean.trim()) return null;
  const configuredNorm = String(configuredModel || '').trim().toLowerCase();
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const patterns = [
    // Chinese explicit fallback / switch / downgrade / route notices
    /(?:不可用|无法使用|暂不可用|已下线|受限|不支持|失败)[^\r\n]{0,60}?(?:自动)?(?:回退|降级|切换|路由|改用)(?:到|至|为)?\s*[`'"「『【(（]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /(?:自动|已)?(?:回退|降级)(?:到|至|为)\s*(?:模型\s*)?[`'"「『【(（]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /(?:模型|当前模型|路由)[^\r\n]{0,40}?(?:自动|已)?(?:切换|路由|改用)(?:到|至|为)\s*[`'"「『【(（]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /(?:实际(?:路由|模型|使用))\s*[:：=]\s*[`'"「『【(（]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /(?:自动|已)?切换(?:到|至|为)\s*[`'"「『【(（]?\s*(auto)\b/i,
    // English explicit fallback / switch / downgrade / route notices
    /(?:unavailable|not\s+available|unsupported|not\s+found|deprecated|rate[- ]?limited)[^\r\n]{0,80}?(?:falling\s+back|fell\s+back|fallback|switching|switched|downgrading|downgraded|routing|routed)\s+(?:to\s+)?(?:model\s+)?[`'"(\[]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /\b(?:falling\s+back|fell\s+back|fallback)\s+to\s+(?:model\s+)?[`'"(\[]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /\b(?:fallback|routed|actual)\s+model\s*[:=]\s*[`'"(\[]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /\bmodel\b[^\r\n]{0,60}?\b(?:switching|switched|downgraded|downgrading|routing|routed)\s+to\s+[`'"(\[]?\s*([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})/i,
    /\b(?:switching|switched|routing|routed)\s+to\s+[`'"(\[]?\s*(auto)\b/i,
  ];

  for (const line of lines) {
    if (/^\[(?:CLI 兼容|模型能力适配|沙箱降级告警)\]/.test(line)) continue;
    for (const re of patterns) {
      const m = line.match(re);
      if (!m || !m[1]) continue;
      const actualModel = normalizeModelToken(m[1]);
      if (!actualModel) continue;
      if (configuredNorm && actualModel.toLowerCase() === configuredNorm) continue;
      return {
        actualModel,
        reason: line.slice(0, 160),
      };
    }
  }
  return null;
}

function summarizeInput(inp) {
  if (!inp || typeof inp !== 'object') return '';
  return String(
    inp.command
    || inp.cmd
    || inp.CommandLine
    || inp.file_path
    || inp.path
    || inp.TargetFile
    || inp.AbsolutePath
    || inp.pattern
    || inp.Query
    || inp.query
    || inp.url
    || inp.description
    || ''
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && (c.type === 'text' || typeof c.text === 'string'))
    .map((c) => String(c.text || ''))
    .join('\n');
}

function extractExitCode(isErr, resultText, rawExitCode) {
  if (Number.isInteger(rawExitCode)) return rawExitCode;
  if (!isErr) return 0;
  if (resultText) {
    const m = String(resultText).match(/exit(?:ed with)?\s+code[:\s]+(\d+)/i);
    if (m) return Number(m[1]);
  }
  return 1;
}

/** Normalize Antigravity CLI token usage payload without double-counting thinking_tokens. */
export function normalizeAgyUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const n = (v) => {
    const num = Number(v);
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  };
  const input_tokens = n(raw.input_tokens ?? raw.prompt_tokens);
  const output_tokens = n(raw.output_tokens ?? raw.completion_tokens);
  const thinking_tokens = n(raw.thinking_tokens ?? raw.reasoning_tokens);
  const cache_read_tokens = n(raw.cache_read_tokens ?? raw.cached_tokens);
  const total_tokens = n(raw.total_tokens) || (input_tokens + output_tokens);
  if (input_tokens + cache_read_tokens + output_tokens === 0 && total_tokens === 0) return null;
  return { input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens };
}

/** Merge two normalized CLI stream usage objects across retries while preserving incomplete status. */
export function mergeCliStreamUsages(prev, next) {
  if (!prev) return next || null;
  if (!next) return prev;
  const promptTokens = (Number(prev.promptTokens) || 0) + (Number(next.promptTokens) || 0);
  const cacheReadTokens = (Number(prev.cacheReadTokens) || 0) + (Number(next.cacheReadTokens) || 0);
  const completionTokens = (Number(prev.completionTokens) || 0) + (Number(next.completionTokens) || 0);
  const thinkingTokens = (Number(prev.thinkingTokens) || 0) + (Number(next.thinkingTokens) || 0);
  const netTokens = promptTokens + completionTokens;
  const grossTokens = promptTokens + cacheReadTokens + completionTokens;
  const rawList = [];
  if (Array.isArray(prev.rawUsages)) rawList.push(...prev.rawUsages);
  else if (prev.rawUsage) rawList.push(prev.rawUsage);
  if (Array.isArray(next.rawUsages)) rawList.push(...next.rawUsages);
  else if (next.rawUsage) rawList.push(next.rawUsage);
  return {
    promptTokens,
    cacheReadTokens,
    completionTokens,
    thinkingTokens,
    totalTokens: netTokens,
    netTokens,
    grossTokens,
    incomplete: Boolean(next.incomplete),
    source: next.source || prev.source || 'merged',
    rawUsage: next.rawUsage || prev.rawUsage || null,
    rawUsages: rawList,
  };
}

/**
 * Create a stateful NDJSON line parser tailored to a specific CLI streaming protocol.
 */
export function createCliStreamParser({
  protocol,
  cliKind,
  startedAt = Date.now(),
  configuredModel = '',
  waitingOutputThresholdMs = 10000,
  onChunk,
  onTestEvent,
  onModelFallback = null,
  isCollabTestCommand = () => false,
  isReadOnlyCommand = null,
}) {
  let buffer = '';
  const MAX_CLI_STREAM_TEXT = 1024 * 1024;
  const MAX_CLI_RAW_NON_JSON = 256 * 1024;
  const MAX_CLI_LINE_BUFFER = 2 * 1024 * 1024;
  const committedBlocks = [];
  let committedText = '';
  let lastCommittedBlock = '';
  let streamingText = '';
  let finalResult = '';
  let resultError = '';
  let sawTurnFailed = false;
  let capturedSessionId = '';
  const errorLines = [];
  let sawJsonEvent = false;
  let sawTerminalComplete = false;
  let rawNonJson = '';
  const progressLines = [];
  const pendingTools = new Map();
  const seenToolCallIds = new Set();
  const agyStepUsages = new Map();
  let agyResultUsage = null;
  let agyResultErrored = false;
  let toolCallCount = 0;
  const permissionDenials = [];
  let lastProgressEmitAt = 0;
  let lastTextEmitAt = 0;
  let lastOutputAt = startedAt;
  const configuredModelStr = String(configuredModel || '').trim();
  const waitingThresholdMs = Math.max(200, Number(waitingOutputThresholdMs) || 10000);
  let actualModel = '';
  let modelFallbackReason = '';
  let modelFallbackNotice = '';

  const noteToolCall = (id = '') => {
    const cleanId = String(id || '').trim();
    if (cleanId) {
      if (seenToolCallIds.has(cleanId)) return;
      seenToolCallIds.add(cleanId);
    }
    toolCallCount += 1;
  };

  const recordPermissionDenial = (name) => {
    const cleanName = String(name || '').trim();
    if (cleanName && !permissionDenials.includes(cleanName)) {
      permissionDenials.push(cleanName);
    }
  };

  const buildRouteTag = () => {
    if (!actualModel) return '';
    if (configuredModelStr && actualModel.toLowerCase() !== configuredModelStr.toLowerCase()) {
      return ` · 配置 ${configuredModelStr} → 实际 ${actualModel}`;
    }
    if (!configuredModelStr) {
      return ` · 实际路由 ${actualModel}`;
    }
    return '';
  };

  const formatProgressFooter = (now, { waitingOutput = false } = {}) => {
    const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
    const silentSec = Math.max(0, Math.round((now - lastOutputAt) / 1000));
    const routeTag = buildRouteTag();
    const headerText = waitingOutput
      ? `${cliKind} 进程仍在运行，等待输出（已运行 ${elapsedSec}s，距上次输出 ${silentSec}s）${routeTag}`
      : `${cliKind} 实时进度（已运行 ${elapsedSec}s）${routeTag}`;
    const lines = progressLines.length ? `\n${progressLines.map((l) => `> ${l}`).join('\n')}` : '';
    return `> ⏳ \`${headerText}\`${lines}`;
  };

  const appendCommittedBlock = (clean) => {
    if (!clean || lastCommittedBlock === clean) return;
    lastCommittedBlock = clean;
    committedBlocks.push(clean);
    committedText = committedText ? `${committedText}\n\n${clean}` : clean;
    if (committedText.length > MAX_CLI_STREAM_TEXT) {
      committedText = committedText.slice(-MAX_CLI_STREAM_TEXT);
    }
    if (committedBlocks.length > 256) {
      committedBlocks.splice(0, committedBlocks.length - 128);
    }
  };

  const composeBody = () => {
    const st = streamingText;
    if (st.trim() && st.trim() !== lastCommittedBlock) {
      return committedText ? `${committedText}\n\n${st}` : st;
    }
    return committedText;
  };

  const emitStreamingText = (force = false) => {
    const body = composeBody();
    if (!body.trim()) return;
    const now = Date.now();
    if (!force && now - lastTextEmitAt < 80) return;
    lastTextEmitAt = now;
    onChunk?.('', body);
  };

  const appendTextDelta = (delta) => {
    if (typeof delta !== 'string' || !delta) return;
    streamingText += delta;
    if (streamingText.length > MAX_CLI_STREAM_TEXT) {
      streamingText = streamingText.slice(-MAX_CLI_STREAM_TEXT);
    }
    onChunk?.('', undefined, delta);
    emitStreamingText(false);
  };

  const replaceStreamingText = (partial) => {
    if (typeof partial !== 'string' || !partial.trim()) return;
    if (partial !== streamingText) {
      const suffix = partial.startsWith(streamingText) ? partial.slice(streamingText.length) : partial;
      streamingText = partial.length > MAX_CLI_STREAM_TEXT ? partial.slice(-MAX_CLI_STREAM_TEXT) : partial;
      if (suffix) onChunk?.('', undefined, suffix.slice(-300));
    }
    emitStreamingText(false);
  };

  const flushStreamingToCommitted = () => {
    const clean = streamingText.trim();
    streamingText = '';
    appendCommittedBlock(clean);
  };

  const commitTextBlock = (text) => {
    const clean = String(text || '').trim();
    streamingText = '';
    if (!clean) return;
    if (lastCommittedBlock !== clean) {
      appendCommittedBlock(clean);
      onChunk?.('', undefined, `${clean.slice(0, 300)}\n`);
    }
    emitStreamingText(true);
  };

  const emitProgress = (stepLine, force = false) => {
    const cleanStep = String(stepLine || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!cleanStep) return;
    progressLines.push(cleanStep);
    if (progressLines.length > 8) progressLines.splice(0, progressLines.length - 8);
    onChunk?.('', undefined, `${cleanStep}\n`);
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < 500) return;
    lastProgressEmitAt = now;
    const footer = formatProgressFooter(now, { waitingOutput: false });
    const body = composeBody().trim();
    onChunk?.('', body ? `${body}\n\n${footer}` : footer);
  };

  const recordModelFallback = (hit) => {
    if (!hit || !hit.actualModel) return;
    const nextActual = String(hit.actualModel).trim();
    if (!nextActual) return;
    if (configuredModelStr && nextActual.toLowerCase() === configuredModelStr.toLowerCase()) return;
    const changed = nextActual !== actualModel || !modelFallbackNotice;
    actualModel = nextActual;
    if (hit.reason) modelFallbackReason = String(hit.reason).trim().slice(0, 160);
    modelFallbackNotice = configuredModelStr
      ? `配置模型 ${configuredModelStr} 已回退至实际路由 ${actualModel}${modelFallbackReason ? `（${modelFallbackReason}）` : ''}`
      : `实际路由已切换为 ${actualModel}${modelFallbackReason ? `（${modelFallbackReason}）` : ''}`;
    if (changed) {
      emitProgress(`🔀 模型回退：${configuredModelStr ? `${configuredModelStr} → ` : ''}${actualModel}`, true);
      onModelFallback?.({
        configuredModel: configuredModelStr,
        actualModel,
        reason: modelFallbackReason,
        notice: modelFallbackNotice,
      });
    }
  };

  const inspectFallbackText = (text) => {
    const hit = detectCliModelFallback(text, configuredModelStr);
    if (hit) recordModelFallback(hit);
    return hit;
  };

  const reportToolCompletion = ({ name, command, isErr, resultText, rawExitCode = null, blocked = false }) => {
    const tName = String(name || '').toLowerCase();
    const cleanCmd = unwrapShellCommand(command);
    if (isShellToolName(tName) && cleanCmd) {
      if (isCollabTestCommand(cleanCmd)) {
        onTestEvent?.({
          command: cleanCmd,
          exitCode: blocked ? null : extractExitCode(isErr, resultText, rawExitCode),
          blocked: Boolean(blocked),
        });
      } else if (typeof isReadOnlyCommand === 'function' && isReadOnlyCommand(cleanCmd)) {
        // Pure read-only shell commands must not mark passing test evidence stale.
      } else {
        onTestEvent?.({ workspaceMayHaveChanged: true });
      }
      return;
    }
    if (WRITE_TOOL_NAMES.has(tName) || /write|edit|patch|file_change|replace/i.test(tName)) {
      onTestEvent?.({ workspaceMayHaveChanged: true });
    }
  };

  const completePendingTool = (toolId, { isErr, resultText, rawExitCode = null }) => {
    const pending = toolId ? pendingTools.get(toolId) : null;
    if (toolId) pendingTools.delete(toolId);
    if (pending) {
      reportToolCompletion({
        name: pending.name,
        command: pending.command,
        isErr,
        resultText,
        rawExitCode,
      });
      emitProgress(`${isErr ? '⚠️' : '✓'} ${pending.name}${pending.summary ? `: ${pending.summary.slice(0, 80)}` : ''}`);
    } else {
      emitProgress(isErr ? '⚠️ 工具返回错误' : '✓ 工具执行完成');
    }
  };

  const handleClaudeStyleEvent = (event) => {
    if (event.type === 'system') {
      const sysMsg = String(event.message || event.text || event.warning || '').trim();
      if (sysMsg) inspectFallbackText(sysMsg);
      const explicitFallbackModel = String(event.fallback_model || event.routed_model || event.actual_model || '').trim();
      if (explicitFallbackModel) {
        recordModelFallback({ actualModel: explicitFallbackModel, reason: sysMsg || `会话路由为 ${explicitFallbackModel}` });
      } else if (event.subtype === 'init' && typeof event.model === 'string' && event.model.trim().toLowerCase() === 'auto' && configuredModelStr && configuredModelStr.toLowerCase() !== 'auto') {
        recordModelFallback({ actualModel: 'auto', reason: sysMsg || `会话初始化路由为 auto` });
      }
      if (event.subtype === 'init') {
        emitProgress(`🚀 会话已就绪${event.model ? ` (${event.model})` : ''}`, true);
      } else if (sysMsg) {
        emitProgress(`ℹ️ ${sysMsg.slice(0, 100)}`);
      }
      return true;
    }

    if (event.type === 'stream_event') {
      const ev = event.event && typeof event.event === 'object' ? event.event : event;
      if (ev.type === 'content_block_start') {
        const cb = ev.content_block || {};
        if (cb.type === 'tool_use') {
          noteToolCall(cb.id);
          flushStreamingToCommitted();
          emitProgress(`🔧 ${String(cb.name || 'Tool').trim()}`, true);
        } else if (cb.type === 'thinking') {
          emitProgress('💭 正在思考与规划…');
        }
      } else if (ev.type === 'content_block_delta') {
        const d = ev.delta || {};
        if (d.type === 'text_delta' && typeof d.text === 'string') {
          appendTextDelta(d.text);
        } else if (d.type === 'thinking_delta') {
          emitProgress('💭 正在深度思考…');
        }
      }
      return true;
    }

    if (event.type === 'assistant') {
      const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') {
          commitTextBlock(block.text);
        } else if (block.type === 'thinking') {
          emitProgress('💭 正在思考与规划…');
        } else if (block.type === 'tool_use') {
          noteToolCall(block.id);
          flushStreamingToCommitted();
          const toolName = String(block.name || 'Tool').trim();
          const inp = block.input && typeof block.input === 'object' ? block.input : {};
          const command = String(inp.command || inp.cmd || '').trim();
          const summary = summarizeInput(inp);
          if (block.id) pendingTools.set(block.id, { name: toolName, command, summary });
          emitProgress(`🔧 ${toolName}${summary ? `: ${summary}` : ''}`, true);
        }
      }
      return true;
    }

    if (event.type === 'user') {
      const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of blocks) {
        if (!block || block.type !== 'tool_result') continue;
        completePendingTool(block.tool_use_id, {
          isErr: Boolean(block.is_error),
          resultText: extractTextContent(block.content),
        });
      }
      return true;
    }

    if (event.type === 'result') {
      const payload = event.result && typeof event.result === 'object'
        ? event.result
        : (event.payload && typeof event.payload === 'object' ? event.payload : null);
      const denials = Array.isArray(event.permission_denials)
        ? event.permission_denials
        : (Array.isArray(payload?.permission_denials) ? payload.permission_denials : []);
      for (const d of denials) {
        recordPermissionDenial(typeof d === 'string' ? d : (d?.tool_name || d?.tool || d?.name));
      }
      if (event.is_error || payload?.is_error) {
        const errList = Array.isArray(event.errors)
          ? event.errors.map((x) => (typeof x === 'string' ? x : x?.message || JSON.stringify(x))).filter(Boolean).join('\n')
          : '';
        const errMsg = String(
          (typeof event.result === 'string' ? event.result : '')
          || errList
          || event.error?.message
          || payload?.error?.message
          || payload?.error
          || event.subtype
          || 'CLI 执行失败',
        ).trim();
        resultError = errMsg;
        errorLines.push(errMsg);
      } else {
        sawTerminalComplete = true;
        const text = typeof event.result === 'string'
          ? event.result
          : (typeof event.response === 'string'
            ? event.response
            : (typeof payload?.response === 'string'
              ? payload.response
              : (typeof payload?.result === 'string' ? payload.result : payload?.text)));
        if (typeof text === 'string' && text.trim()) {
          finalResult = text.trim();
          onChunk?.('', finalResult);
        }
      }
      return true;
    }

    if (event.type === 'error') {
      const msg = String(event.error?.message || event.message || 'CLI 执行错误').trim();
      const sev = String(event.severity || '').toLowerCase();
      if (msg) {
        inspectFallbackText(msg);
        errorLines.push(msg);
      }
      if (sev === 'warning') {
        emitProgress(`⚠️ ${msg.slice(0, 100)}`);
      } else if (!resultError) {
        resultError = msg;
      }
      return true;
    }

    if (event.type === 'warning' || event.type === 'notice') {
      const msg = String(event.message || event.text || '').trim();
      if (msg) {
        inspectFallbackText(msg);
        emitProgress(`⚠️ ${msg.slice(0, 100)}`, true);
      }
      return true;
    }

    return false;
  };

  const handleCodexEvent = (event) => {
    const t = String(event.type || '');
    if (t === 'thread.started') {
      emitProgress('🚀 Codex 会话已就绪', true);
      return true;
    }
    if (t === 'turn.started') {
      emitProgress('💭 正在分析任务…');
      return true;
    }
    if (t === 'item.delta' || t === 'agent_message_delta') {
      const deltaStr = typeof event.delta === 'string'
        ? event.delta
        : (typeof event.delta?.text === 'string' ? event.delta.text : event.text);
      if (typeof deltaStr === 'string' && deltaStr) appendTextDelta(deltaStr);
      return true;
    }

    const item = event.item;
    if (t === 'item.started' || t === 'item.updated') {
      if (!item || typeof item !== 'object') return true;
      const itype = String(item.type || '').toLowerCase();
      if (itype === 'agent_message' || itype === 'assistant_message') {
        const txt = String(item.text || extractTextContent(item.content) || '');
        if (txt) replaceStreamingText(txt);
      } else if (itype === 'reasoning') {
        const short = String(item.text || item.summary || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        emitProgress(`💭 ${short || '正在深度推理…'}`);
      } else if (itype === 'command_execution') {
        if (item.id) noteToolCall(`codex:${item.id}`);
        if (t === 'item.started') {
          onChunk?.('', undefined, String(item.command || '').slice(-400));
          emitProgress(`🔧 Shell: ${unwrapShellCommand(item.command || '').slice(0, 100)}`, true);
        } else if (item.aggregated_output) {
          onChunk?.('', undefined, String(item.aggregated_output).slice(-400));
        }
      } else if (itype === 'file_change') {
        if (item.id) noteToolCall(`codex:${item.id}`);
        emitProgress('🔧 正在修改文件…', true);
      } else if (itype === 'mcp_tool_call' || itype === 'web_search') {
        if (item.id) noteToolCall(`codex:${item.id}`);
        const label = String(item.tool || item.name || itype).trim();
        const detail = String(item.query || '').slice(0, 80);
        emitProgress(`🔧 ${label}${detail ? `: ${detail}` : ''}`, true);
      }
      return true;
    }

    if (t === 'item.completed') {
      if (!item || typeof item !== 'object') return true;
      const itype = String(item.type || '').toLowerCase();
      if (itype === 'agent_message' || itype === 'assistant_message') {
        const txt = String(item.text || extractTextContent(item.content) || '');
        commitTextBlock(txt);
      } else if (itype === 'command_execution') {
        noteToolCall(item.id ? `codex:${item.id}` : '');
        onChunk?.('', undefined, String(item.aggregated_output || item.command || '').slice(-400));
        const command = unwrapShellCommand(item.command || '');
        const blocked = !Number.isInteger(item.exit_code);
        reportToolCompletion({
          name: 'command_execution',
          command,
          isErr: blocked || item.exit_code !== 0,
          resultText: String(item.aggregated_output || ''),
          rawExitCode: item.exit_code,
          blocked,
        });
        emitProgress(`${item.exit_code === 0 ? '✓' : '⚠️'} Shell: ${command.slice(0, 80)}`);
      } else if (itype === 'file_change') {
        noteToolCall(item.id ? `codex:${item.id}` : '');
        onTestEvent?.({ workspaceMayHaveChanged: true });
        emitProgress('✓ 文件修改完成');
      } else if (itype === 'mcp_tool_call' || itype === 'web_search') {
        noteToolCall(item.id ? `codex:${item.id}` : '');
        emitProgress(`✓ ${String(item.tool || item.name || itype).trim()}`);
      }
      return true;
    }

    if (t === 'turn.completed') {
      sawTerminalComplete = true;
      return true;
    }

    if (t === 'turn.failed') {
      const msg = String(event.error?.message || event.message || 'Codex CLI 执行失败').trim();
      sawTurnFailed = true;
      resultError = msg;
      errorLines.push(msg);
      return true;
    }

    if (t === 'error') {
      const msg = String(event.error?.message || event.message || 'CLI 执行失败').trim();
      if (msg) {
        errorLines.push(msg);
        emitProgress(`⚠️ ${msg.slice(0, 100)}`);
      }
      return true;
    }

    return false;
  };

  const handleAgyEvent = (event) => {
    const evKind = String(event.event || '').toLowerCase();
    if (!evKind) return false;

    if (evKind === 'init') {
      emitProgress('🚀 Antigravity 会话已就绪', true);
      return true;
    }

    if (evKind === 'step_update') {
      const su = event.step_update && typeof event.step_update === 'object' ? event.step_update : event;
      const stepType = String(su.step_type || '').toLowerCase();
      const state = String(su.state || '').toUpperCase();
      if (stepType === 'user_input') return true;

      if (typeof su.delta === 'string' && su.delta) {
        appendTextDelta(su.delta);
      } else {
        const resp = typeof su.response === 'string'
          ? su.response
          : (typeof su.text === 'string' ? su.text : '');
        if (resp.trim()) {
          if (state === 'DONE') commitTextBlock(resp);
          else replaceStreamingText(resp);
        }
      }

      if (typeof su.thinking === 'string' && su.thinking.trim()) {
        emitProgress(`💭 ${su.thinking.replace(/\s+/g, ' ').trim().slice(0, 100)}`);
      }

      const isToolStep = Boolean(su.tool_name)
        || /(?:tool|command|shell|bash|run|write|edit|replace|search|grep|view|list|browser)/i.test(stepType);
      if (isToolStep) {
        const tName = String(su.tool_name || su.step_type || 'Tool').trim();
        if (su.step_index != null || state === 'DONE' || state === 'FAILED' || state === 'ERROR') {
          noteToolCall(su.step_index != null ? `agy:${su.step_index}:${tName}` : '');
        }
        const info = su.tool_info && typeof su.tool_info === 'object'
          ? su.tool_info
          : (su.run_command && typeof su.run_command === 'object' ? su.run_command : (su.input || su));
        const cmdStr = String(info.command || info.CommandLine || info.commandLine || info.command_line || info.cmd || su.command || su.commandLine || '').trim();
        const summary = summarizeInput(info);
        if (state === 'DONE' || state === 'FAILED' || state === 'ERROR') {
          const isErr = state !== 'DONE';
          reportToolCompletion({
            name: tName,
            command: cmdStr,
            isErr,
            resultText: String(su.output || su.error || ''),
            rawExitCode: info.exitCode ?? info.exit_code ?? su.exitCode ?? su.exit_code ?? null,
          });
          emitProgress(`${isErr ? '⚠️' : '✓'} ${tName}${summary ? `: ${summary.slice(0, 80)}` : ''}`);
        } else {
          emitProgress(`🔧 ${tName}${summary ? `: ${summary}` : ''}`, true);
        }
      }
      if (state === 'DONE' && su.usage) {
        const stepNorm = normalizeAgyUsage(su.usage);
        if (stepNorm) {
          const stepKey = su.step_index != null ? `step_${su.step_index}` : `anon_${agyStepUsages.size}`;
          agyStepUsages.set(stepKey, stepNorm);
        }
      }
      return true;
    }

    if (evKind === 'result') {
      const r = event.result && typeof event.result === 'object' ? event.result : event;
      const status = String(r.status || '').toUpperCase();
      const resUsage = normalizeAgyUsage(r.usage);
      if (resUsage) agyResultUsage = resUsage;
      if (status === 'ERROR' || r.is_error || (r.error && !r.response)) {
        const msg = String(r.error || r.message || 'Antigravity CLI 执行失败').trim();
        agyResultErrored = true;
        resultError = msg;
        errorLines.push(msg);
      } else {
        sawTerminalComplete = true;
        if (typeof r.response === 'string' && r.response.trim()) {
          finalResult = r.response.trim();
          onChunk?.('', finalResult);
        }
      }
      return true;
    }

    return false;
  };

  const handleGeminiEvent = (event) => {
    const t = String(event.type || '');
    if (t === 'init') {
      emitProgress(`🚀 Gemini 会话已就绪${event.model ? ` (${event.model})` : ''}`, true);
      return true;
    }
    if (t === 'message') {
      if (event.role === 'user') return true;
      const content = extractTextContent(event.content);
      if (!content) return true;
      if (event.delta === true) appendTextDelta(content);
      else commitTextBlock(content);
      return true;
    }
    if (t === 'tool_use') {
      if (event.part && event.part.state) return false;
      flushStreamingToCommitted();
      const toolName = String(event.tool_name || event.name || 'Tool').trim();
      const toolId = String(event.tool_id || event.id || '').trim();
      noteToolCall(toolId ? `gemini:${toolId}` : '');
      const params = (event.parameters && typeof event.parameters === 'object')
        ? event.parameters
        : (event.input && typeof event.input === 'object' ? event.input : {});
      const cmd = String(params.command || params.cmd || '').trim();
      const summary = summarizeInput(params);
      if (toolId) pendingTools.set(toolId, { name: toolName, command: cmd, summary });
      emitProgress(`🔧 ${toolName}${summary ? `: ${summary}` : ''}`, true);
      return true;
    }
    if (t === 'tool_result') {
      const toolId = String(event.tool_id || event.id || '').trim();
      const status = String(event.status || '').toLowerCase();
      const isErr = status === 'error' || status === 'failed' || Boolean(event.error);
      const resText = String(event.output || event.error?.message || event.error || '');
      completePendingTool(toolId, { isErr, resultText: resText, rawExitCode: event.exit_code ?? null });
      return true;
    }
    if (t === 'result' && (event.payload || event.status)) {
      const p = event.payload && typeof event.payload === 'object' ? event.payload : event;
      const status = String(event.status || p.status || '').toLowerCase();
      if (event.is_error || p.is_error || status === 'error') {
        const msg = String(p.error?.message || p.error || event.error?.message || p.result || 'Gemini CLI 执行失败').trim();
        resultError = msg;
        errorLines.push(msg);
      } else {
        sawTerminalComplete = true;
        const text = p.response ?? p.result ?? p.text ?? event.response ?? event.result;
        if (typeof text === 'string' && text.trim()) {
          finalResult = text.trim();
          onChunk?.('', finalResult);
        }
      }
      return true;
    }
    return false;
  };

  const handleDshEvent = (event) => {
    const t = String(event.type || '');
    if (t === 'session') {
      emitProgress('🚀 DeepSeek Harness 会话已就绪', true);
      return true;
    }
    if (t === 'status') {
      const phase = String(event.phase || '').toLowerCase();
      if (phase === 'turn_start') emitProgress('🚀 开始执行任务…');
      else if (phase === 'step_start') emitProgress(`⚙️ 步骤 ${event.step ?? ''} 进行中…`.trim());
      else if (phase === 'turn_end') emitProgress('✓ 轮次结束');
      return true;
    }
    if (t === 'thinking') {
      const snippet = String(event.text || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      emitProgress(`💭 ${snippet || '正在思考…'}`);
      return true;
    }
    if (t === 'text' && !event.part) {
      commitTextBlock(event.text);
      return true;
    }
    if (t === 'tool_call') {
      flushStreamingToCommitted();
      const toolName = String(event.tool || event.name || 'Tool').trim();
      const callId = String(event.callId || event.id || '').trim();
      noteToolCall(callId ? `dsh:${callId}` : '');
      const inp = event.input && typeof event.input === 'object' ? event.input : {};
      const cmd = String(inp.command || inp.cmd || '').trim();
      const summary = summarizeInput(inp);
      if (callId) pendingTools.set(callId, { name: toolName, command: cmd, summary });
      emitProgress(`🔧 ${toolName}${summary ? `: ${summary}` : ''}`, true);
      return true;
    }
    if (t === 'tool_result' && ('callId' in event || 'result' in event)) {
      const callId = String(event.callId || event.id || '').trim();
      const status = String(event.status || '').toLowerCase();
      const isErr = status === 'error' || Boolean(event.error);
      const errText = typeof event.error === 'string' ? event.error : (event.error?.message || '');
      completePendingTool(callId, {
        isErr,
        resultText: String(event.result || errText || ''),
        rawExitCode: event.exitCode ?? event.error?.exitCode ?? null,
      });
      return true;
    }
    if (t === 'final') {
      sawTerminalComplete = true;
      if (typeof event.text === 'string' && event.text.trim()) {
        finalResult = event.text.trim();
        onChunk?.('', finalResult);
      }
      return true;
    }
    if (t === 'error') {
      const msg = String(event.error?.message || event.message || event.error || 'DeepSeek Harness CLI 执行失败').trim();
      if (msg) errorLines.push(msg);
      if (!resultError) resultError = msg;
      return true;
    }
    return false;
  };

  const handleOpenCodeEvent = (event) => {
    const t = String(event.type || '');
    if (t === 'step_start') {
      emitProgress('⚙️ OpenCode 步骤开始…');
      return true;
    }
    if (t === 'reasoning') {
      const snippet = String(event.part?.text || event.text || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      emitProgress(`💭 ${snippet || '正在推理…'}`);
      return true;
    }
    if (t === 'text') {
      commitTextBlock(event.part?.text ?? event.text ?? '');
      return true;
    }
    if (t === 'tool_use') {
      const part = event.part || event;
      const st = part.state || {};
      const toolName = String(part.tool || event.tool || 'Tool').trim();
      const inp = st.input && typeof st.input === 'object' ? st.input : {};
      const cmd = String(inp.command || inp.cmd || '').trim();
      const summary = summarizeInput(inp);
      const status = String(st.status || '').toLowerCase();
      const ocId = String(part.callID || part.id || event.id || '').trim();
      if (ocId || status === 'completed' || status === 'error') {
        noteToolCall(ocId ? `opencode:${ocId}` : '');
      }
      if (status === 'completed' || status === 'error') {
        const isErr = status === 'error' || Boolean(st.error);
        reportToolCompletion({
          name: toolName,
          command: cmd,
          isErr,
          resultText: String(st.output || st.error || ''),
        });
        emitProgress(`${isErr ? '⚠️' : '✓'} ${toolName}${summary ? `: ${summary.slice(0, 80)}` : ''}`);
      } else {
        flushStreamingToCommitted();
        emitProgress(`🔧 ${toolName}${summary ? `: ${summary}` : ''}`, true);
      }
      return true;
    }
    if (t === 'step_finish') {
      const reason = String(event.part?.reason || event.reason || '').toLowerCase();
      if (['stop', 'end_turn', 'length', 'completed'].includes(reason)) {
        sawTerminalComplete = true;
      }
      emitProgress('✓ OpenCode 步骤完成');
      return true;
    }
    if (t === 'error') {
      const msg = String(event.error?.message || event.error?.data?.message || event.message || 'OpenCode CLI 执行失败').trim();
      if (msg) errorLines.push(msg);
      if (!resultError) resultError = msg;
      return true;
    }
    return false;
  };

  const handleGenericEvent = (event) => {
    if (handleAgyEvent(event)) return;
    if (handleGeminiEvent(event)) return;
    if (handleDshEvent(event)) return;
    if (handleOpenCodeEvent(event)) return;
    if (handleClaudeStyleEvent(event)) return;
    const t = String(event.type || '').toLowerCase();
    if (t === 'delta' || t === 'text_delta' || t === 'content_delta') {
      const deltaStr = typeof event.delta === 'string'
        ? event.delta
        : (typeof event.delta?.text === 'string' ? event.delta.text : (event.content ?? event.text));
      if (typeof deltaStr === 'string' && deltaStr) appendTextDelta(deltaStr);
    }
  };

  const handleLine = (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    lastOutputAt = Date.now();
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      rawNonJson += `${trimmed}\n`;
      if (rawNonJson.length > MAX_CLI_RAW_NON_JSON) {
        rawNonJson = rawNonJson.slice(-MAX_CLI_RAW_NON_JSON);
      }
      const fb = inspectFallbackText(trimmed);
      if (!sawJsonEvent && !fb) {
        onChunk?.('', undefined, `${trimmed.slice(0, 400)}\n`);
      }
      return;
    }
    if (!event || typeof event !== 'object') return;
    sawJsonEvent = true;
    const foundSid = extractSessionIdFromCliEvent(event);
    if (foundSid) capturedSessionId = foundSid;

    const directNotice = typeof event.warning === 'string'
      ? event.warning
      : (typeof event.notice === 'string' ? event.notice : '');
    if (directNotice) inspectFallbackText(directNotice);
    const directRouted = String(event.fallback_model || event.routed_model || event.actual_model || '').trim();
    if (directRouted) {
      recordModelFallback({ actualModel: directRouted, reason: directNotice || `路由切换为 ${directRouted}` });
    }

    if (protocol === 'claude-stream') {
      handleClaudeStyleEvent(event);
    } else if (protocol === 'codex-jsonl') {
      handleCodexEvent(event);
    } else if (protocol === 'agy-stream') {
      if (!handleAgyEvent(event)) {
        handleGeminiEvent(event) || handleClaudeStyleEvent(event);
      }
    } else if (protocol === 'gemini-stream') {
      if (!handleGeminiEvent(event)) handleClaudeStyleEvent(event);
    } else if (protocol === 'dsh-jsonl') {
      handleDshEvent(event);
    } else if (protocol === 'opencode-jsonl') {
      handleOpenCodeEvent(event);
    } else {
      handleGenericEvent(event);
    }
  };

  const computeStreamUsage = () => {
    if (agyResultUsage) {
      const u = agyResultUsage;
      const netTokens = u.input_tokens + u.output_tokens;
      const grossTokens = u.input_tokens + u.cache_read_tokens + u.output_tokens;
      return {
        promptTokens: u.input_tokens,
        cacheReadTokens: u.cache_read_tokens,
        completionTokens: u.output_tokens,
        thinkingTokens: u.thinking_tokens,
        totalTokens: netTokens,
        netTokens,
        grossTokens,
        incomplete: Boolean(agyResultErrored),
        source: agyResultErrored ? 'agy-stream-result-error' : 'agy-stream-result',
        rawUsage: { ...u },
      };
    }
    if (agyStepUsages.size > 0) {
      let promptTokens = 0;
      let cacheReadTokens = 0;
      let completionTokens = 0;
      let thinkingTokens = 0;
      let nativeTotal = 0;
      for (const u of agyStepUsages.values()) {
        promptTokens += u.input_tokens;
        cacheReadTokens += u.cache_read_tokens;
        completionTokens += u.output_tokens;
        thinkingTokens += u.thinking_tokens;
        nativeTotal += u.total_tokens;
      }
      const netTokens = promptTokens + completionTokens;
      const grossTokens = promptTokens + cacheReadTokens + completionTokens;
      return {
        promptTokens,
        cacheReadTokens,
        completionTokens,
        thinkingTokens,
        totalTokens: netTokens,
        netTokens,
        grossTokens,
        incomplete: true,
        source: 'agy-stream-steps-partial',
        rawUsage: {
          steps: agyStepUsages.size,
          input_tokens: promptTokens,
          output_tokens: completionTokens,
          thinking_tokens: thinkingTokens,
          cache_read_tokens: cacheReadTokens,
          total_tokens: nativeTotal,
        },
      };
    }
    return null;
  };

  return {
    feed(chunkStr) {
      const s = typeof chunkStr === 'string' ? chunkStr : String(chunkStr || '');
      if (s.trim()) lastOutputAt = Date.now();
      let combined = buffer + s;
      if (combined.length > MAX_CLI_LINE_BUFFER && !combined.includes('\n')) {
        combined = combined.slice(-MAX_CLI_LINE_BUFFER);
      }
      const lines = combined.split('\n');
      buffer = lines.pop() ?? '';
      if (buffer.length > MAX_CLI_LINE_BUFFER) {
        buffer = buffer.slice(-MAX_CLI_LINE_BUFFER);
      }
      for (const line of lines) handleLine(line);
    },
    flush() {
      if (buffer.trim()) {
        handleLine(buffer);
        buffer = '';
      }
    },
    inspectFallbackText(text) {
      return inspectFallbackText(text);
    },
    noteExternalOutput(now = Date.now()) {
      lastOutputAt = Math.max(lastOutputAt, Number(now) || Date.now());
    },
    emitHeartbeat(now = Date.now(), opts = {}) {
      // Heartbeat NEVER updates lastOutputAt and NEVER emits through the raw/stderr supervisor channel.
      const ts = Number(now) || Date.now();
      const silentMs = Math.max(0, ts - lastOutputAt);
      const waitingOutput = opts.waitingOutput !== undefined
        ? Boolean(opts.waitingOutput)
        : silentMs >= waitingThresholdMs;
      const footer = formatProgressFooter(ts, { waitingOutput });
      const body = composeBody().trim();
      onChunk?.('', body ? `${body}\n\n${footer}` : footer);
      return {
        runState: waitingOutput ? 'waiting_output' : 'running',
        waitingOutput,
        startedAt,
        lastOutputAt,
        elapsedMs: Math.max(0, ts - startedAt),
        silentMs,
        configuredModel: configuredModelStr,
        actualModel,
        modelFallbackReason,
        modelFallbackNotice,
      };
    },
    hasLiveOutput() {
      return Boolean(
        finalResult
        || committedBlocks.length
        || streamingText.trim()
        || progressLines.length
      );
    },
    getState() {
      const body = composeBody().trim();
      const text = finalResult || body || (!sawJsonEvent ? rawNonJson.trim() : '');
      const hasCompletedOutput = protocol === 'codex-jsonl'
        ? Boolean(sawTerminalComplete && body && !sawTurnFailed)
        : Boolean(finalResult || sawTerminalComplete);
      return {
        text,
        finalResult,
        resultError,
        sessionId: capturedSessionId,
        sawJsonEvent,
        sawTerminalComplete,
        rawNonJson,
        errorText: errorLines.join('\n'),
        progressTail: progressLines.slice(-4).join('\n'),
        hasCompletedOutput,
        toolCalls: toolCallCount,
        permissionDenials: [...permissionDenials],
        streamUsage: computeStreamUsage(),
        startedAt,
        lastOutputAt,
        configuredModel: configuredModelStr,
        actualModel,
        modelFallbackReason,
        modelFallbackNotice,
      };
    },
  };
}
