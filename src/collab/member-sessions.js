/**
 * Host-side session lifecycle management for AgentChat Collab Studio (`src/collab/member-sessions.js`).
 *
 * Guarantees:
 * - Only `lead` persists sessions across user turns; workers and reviewers never accumulate cross-turn state.
 * - `seedHash` locks permissions, sandbox mode, workspace path, account, model, and role to prevent stale permission revival.
 * - Explicit session ID resume for CLIs (never `--continue` / `-c` / `--last`) + strict per-CLI cold-retry whitelist.
 * - Bounded HTTP tool-loop history pruning (16K tokens / 64KB / 6 turns) preserving atomic `assistant(tool_calls)` + `tool` pairs.
 * - Per-(room, member) mutex + monotonic epoch guard against stale concurrent write-backs.
 * - Bidirectional sanitization helpers stripping private session fields from client/relay snapshots.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execGitFile = promisify(execFile);

export const DEFAULT_HTTP_SESSION_LIMITS = Object.freeze({
  maxTokens: 16000,
  maxBytes: 65536,
  maxTurns: 6,
});

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;

const HARD_DENY_RESUME_ERROR_RE = /quota|usage.?limit|rate.?limit|\b429\b|unauthori[sz]ed|forbidden|invalid.?api.?key|authentication|billing|insufficient.?balance|ECONN|ENOTFOUND|ETIMEDOUT|timed?\s*out|network|stream disconnected|permission denied|access denied|CreateProcessWithLogonW|协作已被(?:用户)?停止/i;

const CLI_RESUME_FALLBACK_WHITELIST = Object.freeze({
  'agy-cli': /conversation.*(?:not found|does not exist|invalid|expired|deleted)|unknown conversation|session.*(?:not found|invalid|expired)|context.*(?:length|limit|window|overflow|too long|exceeded)/i,
  'claude-cli': /no conversation found|session.*(?:not found|invalid|expired|does not exist)|could not resume|prompt is too long|context.*(?:length|limit|window|exceeded)/i,
  'workbuddy-cli': /no conversation found|session.*(?:not found|invalid|expired|does not exist)|could not resume|prompt is too long|context.*(?:length|limit|window|exceeded)/i,
  'codex-cli': /thread.*(?:not found|does not exist|invalid|expired)|session.*(?:not found|invalid|expired)|could not resume|context_length_exceeded|context.*(?:window|limit).*exceeded/i,
  'gemini-cli': /session.*(?:not found|invalid|expired|does not exist)|invalid session|conversation.*(?:not found|expired)|context.*(?:length|limit|window|exceeded)/i,
  'qwen-cli': /session.*(?:not found|invalid|expired|does not exist)|invalid session|context.*(?:length|limit|exceeded)/i,
  'cursor-cli': /session.*(?:not found|invalid|expired)|conversation.*(?:not found|expired)|context.*(?:length|limit|exceeded)/i,
  'deepseek-cli': /session.*(?:not found|invalid|expired)|unknown session|context.*(?:length|limit|exceeded)/i,
  'opencode-cli': /session.*(?:not found|invalid|expired)|context.*(?:length|limit|exceeded)/i,
  'kimi-cli': /session.*(?:not found|invalid|expired)|context.*(?:length|limit|exceeded)/i,
});

const REWORK_ARCHITECTURAL_REJECT_RE = /架构|重写|推翻|方向错误|彻底重构|设计缺陷|方案不对|整体思路|wrong approach|rewrite|redesign|architecture/i;

const INTERNAL_NUDGE_USER_RE = /^(?:UNTRUSTED_COLLAB_MEMORY_DATA\b|\[效率提醒\]|⚠️\s*步数已达原定预算|⚠️\s*步数已使用|你刚才返回了空内容|你刚才只返回了开场进度说明)/;

const sessionLocks = new Map();

/** Return normalized CLI permission bucket so native CLI sessions never cross privilege tiers. */
export function resolveCliPermissionBucket(permissionMode = '') {
  const p = String(permissionMode || '').trim().toLowerCase();
  if (p === 'readonly') return 'readonly';
  if (p === 'plan') return 'plan';
  if (p === 'full') return 'full';
  return 'workspace';
}

/** Return true only for roles eligible for cross-turn session persistence (`lead`). */
export function isPersistentSessionRole(member) {
  return Boolean(member && String(member.role || '').trim() === 'lead');
}

/** Ensure `room.memberSessions` exists with normalized `{ version, byMember }` shape. */
export function ensureRoomSessions(room) {
  const empty = { version: 1, byMember: {} };
  if (!room || typeof room !== 'object') return empty;
  if (!room.memberSessions || typeof room.memberSessions !== 'object' || Array.isArray(room.memberSessions)) {
    room.memberSessions = { version: 1, byMember: {} };
    return room.memberSessions;
  }
  const ms = room.memberSessions;
  ms.version = Math.max(1, Math.round(Number(ms.version) || 1));
  if (!ms.byMember || typeof ms.byMember !== 'object' || Array.isArray(ms.byMember)) {
    ms.byMember = {};
  }
  return ms;
}

/** Return the current monotonic epoch for a `(room, memberId)` pair. */
export function getMemberSessionEpoch(room, memberId) {
  const ms = room?.memberSessions;
  const roomVer = Math.max(1, Number(ms?.version) || 1);
  const memberEpoch = memberId && ms?.byMember ? Number(ms.byMember[memberId]?.epoch) || 0 : 0;
  return Math.max(roomVer, memberEpoch);
}

/**
 * Invalidate stored session for a single member while preserving monotonic epoch protection
 * against in-flight stale commits.
 */
export function invalidateMemberSession(room, memberId, { reason = '' } = {}) {
  if (!room || typeof room !== 'object' || !memberId) return 1;
  const ms = ensureRoomSessions(room);
  const nextEpoch = getMemberSessionEpoch(room, memberId) + 1;
  ms.byMember[memberId] = {
    epoch: nextEpoch,
    invalidatedAt: Date.now(),
    reason: String(reason || '').slice(0, 120),
  };
  return nextEpoch;
}

/** Invalidate all member sessions in a room by bumping room session version above all member epochs. */
export function invalidateRoomSessions(room, { reason = '' } = {}) {
  if (!room || typeof room !== 'object') return 1;
  const ms = ensureRoomSessions(room);
  let maxEpoch = Math.max(1, Number(ms.version) || 1);
  for (const entry of Object.values(ms.byMember)) {
    const ep = Number(entry?.epoch) || 0;
    if (ep > maxEpoch) maxEpoch = ep;
  }
  const nextEpoch = maxEpoch + 1;
  ms.version = nextEpoch;
  ms.lastResetReason = String(reason || '').slice(0, 120);
  ms.lastResetAt = Date.now();
  ms.byMember = {};
  return nextEpoch;
}

/** Return current active in-memory lock count (diagnostics / unit test helper). */
export function getActiveSessionLockCount() {
  return sessionLocks.size;
}

/**
 * Serialize host operations per `(roomId, memberId)` so overlapping runs or writes
 * cannot interleave or corrupt member session state.
 */
export function withMemberSessionLock(roomId, memberId, fn) {
  const rid = String(roomId || '').trim();
  const mid = String(memberId || '').trim();
  if (!rid || !mid) return Promise.resolve().then(() => fn());
  const key = `${rid}:${mid}`;
  const prev = sessionLocks.get(key) || Promise.resolve();
  const runPromise = prev.catch(() => {}).then(() => fn());
  const tail = runPromise.then(
    () => {},
    () => {},
  ).finally(() => {
    if (sessionLocks.get(key) === tail) {
      sessionLocks.delete(key);
    }
  });
  sessionLocks.set(key, tail);
  return runPromise;
}

function normalizeWorkspaceKey(workspaceDir = '') {
  const raw = String(workspaceDir || '').trim();
  if (!raw) return '';
  try {
    const resolved = path.resolve(raw);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return process.platform === 'win32' ? raw.toLowerCase() : raw;
  }
}

/** Build deterministic SHA-256 fingerprint binding account, permissions, sandbox, workspace, model, and role. */
export function buildSessionSeedHash({
  kind = '',
  model = '',
  workspaceDir = '',
  permissionMode = '',
  strictSandbox = false,
  accountKey = '',
  role = '',
  systemRuleVersion = 'v1',
} = {}) {
  const payload = {
    kind: String(kind || '').trim(),
    model: String(model || '').trim(),
    workspaceDir: normalizeWorkspaceKey(workspaceDir),
    permissionMode: String(permissionMode || '').trim() || 'workspace',
    strictSandbox: Boolean(strictSandbox),
    accountKey: String(accountKey || '').trim(),
    role: String(role || '').trim(),
    systemRuleVersion: String(systemRuleVersion || 'v1').trim(),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/** Validate a CLI session/thread/conversation identifier before persisting or passing as a flag. */
export function validateCollabSessionId(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.length < 3 || s.length > 200) return '';
  if (!SESSION_ID_RE.test(s)) return '';
  return s;
}

/** Extract a validated session/thread/conversation ID from a parsed CLI JSON/NDJSON event object. */
export function extractSessionIdFromCliEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const candidates = [
    ev.session_id,
    ev.sessionId,
    ev.conversation_id,
    ev.conversationId,
    ev.thread_id,
    ev.threadId,
    ev.result?.session_id,
    ev.result?.conversation_id,
    ev.result?.thread_id,
    ev.payload?.session_id,
    ev.payload?.conversation_id,
    ev.payload?.thread_id,
    ev.session?.id,
    ev.type === 'session' ? ev.id : '',
    ev.type === 'thread.started' ? ev.thread_id : '',
  ];
  for (const c of candidates) {
    const valid = validateCollabSessionId(c);
    if (valid) return valid;
  }
  return '';
}

/**
 * Resolve whether an existing stored session can be reused for `(room, member)`.
 * For CLIs (`!isHttp`), resolves strictly within `cliPermBucket` to prevent privilege bleed.
 * Always fails closed on non-lead roles, missing state, invalidation tombstones, or `seedHash` mismatch.
 */
export function resolveReusableMemberSession(room, member, {
  seedHash = '',
  allowKinds = null,
  isHttp = true,
  cliPermBucket = 'workspace',
  sessionKey = '',
} = {}) {
  const slotKey = String(sessionKey || member?.id || '').trim();
  const epoch = getMemberSessionEpoch(room, slotKey);
  if (!isPersistentSessionRole(member)) {
    return { hit: false, reason: 'role_not_persistent', epoch, entry: null };
  }
  if (allowKinds) {
    const allowed = allowKinds instanceof Set ? allowKinds.has(member.kind) : (Array.isArray(allowKinds) && allowKinds.includes(member.kind));
    if (!allowed) {
      return { hit: false, reason: 'kind_not_allowed', epoch, entry: null };
    }
  }
  const ms = room?.memberSessions;
  const entry = slotKey && ms?.byMember ? ms.byMember[slotKey] : null;
  if (!entry || typeof entry !== 'object') {
    return { hit: false, reason: 'missing', epoch, entry: null };
  }
  if (isHttp) {
    const hasHttpHistory = Array.isArray(entry.httpMessages) && entry.httpMessages.length > 0;
    if (!hasHttpHistory) {
      return { hit: false, reason: entry.reason || 'invalidated', epoch, entry: null };
    }
    if (!seedHash || entry.seedHash !== seedHash) {
      return { hit: false, reason: 'seed_mismatch', epoch, entry: null };
    }
    return { hit: true, entry, epoch, reason: 'hit' };
  }

  const bucket = resolveCliPermissionBucket(cliPermBucket);
  const bucketEntry = entry.cliSessions && typeof entry.cliSessions === 'object'
    ? entry.cliSessions[bucket]
    : null;
  const legacyMatched = !entry.cliSessions && validateCollabSessionId(entry.sessionId) && entry.seedHash === seedHash;
  const sid = validateCollabSessionId(bucketEntry?.sessionId || (legacyMatched ? entry.sessionId : ''));
  const targetSeed = bucketEntry ? bucketEntry.seedHash : entry.seedHash;
  if (!sid) {
    return { hit: false, reason: entry.reason || 'missing_cli_bucket', epoch, entry: null };
  }
  if (!seedHash || targetSeed !== seedHash) {
    return { hit: false, reason: 'seed_mismatch', epoch, entry: null };
  }
  return {
    hit: true,
    entry: {
      ...entry,
      sessionId: sid,
      cliPermBucket: bucket,
    },
    epoch,
    reason: 'hit',
  };
}

/**
 * Commit updated session state on the host, rejecting stale write-backs if the epoch changed while running.
 */
export function commitMemberSession(room, memberId, {
  expectedEpoch = 0,
  seedHash = '',
  cliSeedHash = '',
  cliPermBucket = 'workspace',
  kind = '',
  model = '',
  workspaceDir = '',
  permissionMode = '',
  strictSandbox = false,
  sessionId = '',
  httpMessages = null,
  lastDeliverableVersion = 0,
  lastBlackboardHash = '',
} = {}) {
  if (!room || typeof room !== 'object' || !memberId) {
    return { committed: false, reason: 'invalid_target', entry: null };
  }
  const ms = ensureRoomSessions(room);
  const currentEpoch = getMemberSessionEpoch(room, memberId);
  if (Number(expectedEpoch) > 0 && currentEpoch > Number(expectedEpoch)) {
    return { committed: false, reason: 'stale_epoch', entry: null, currentEpoch };
  }
  const prev = ms.byMember[memberId];
  const validSid = sessionId ? validateCollabSessionId(sessionId) : '';
  const cleanedMsgs = Array.isArray(httpMessages) ? httpMessages : null;
  const now = Date.now();
  const prevCliSessions = (prev?.cliSessions && typeof prev.cliSessions === 'object' && !Array.isArray(prev.cliSessions))
    ? { ...prev.cliSessions }
    : {};
  const bucket = resolveCliPermissionBucket(cliPermBucket || permissionMode);
  if (validSid) {
    prevCliSessions[bucket] = {
      sessionId: validSid,
      seedHash: String(cliSeedHash || seedHash || ''),
      permissionMode: bucket,
      updatedAt: now,
    };
  }
  const nextEntry = {
    role: 'lead',
    epoch: Math.max(currentEpoch, Number(expectedEpoch) || 1),
    seedHash: String(seedHash || prev?.seedHash || ''),
    kind: String(kind || prev?.kind || ''),
    model: String(model || prev?.model || ''),
    workspaceDir: String(workspaceDir ?? prev?.workspaceDir ?? ''),
    permissionMode: String(permissionMode || prev?.permissionMode || 'workspace'),
    strictSandbox: Boolean(strictSandbox),
    sessionId: validSid || String(prev?.sessionId || ''),
    cliSessions: prevCliSessions,
    httpMessages: cleanedMsgs !== null ? cleanedMsgs : (Array.isArray(prev?.httpMessages) ? prev.httpMessages : null),
    turnCount: Math.max(0, Number(prev?.turnCount) || 0) + 1,
    lastDeliverableVersion: Math.max(0, Number(lastDeliverableVersion) || 0),
    lastBlackboardHash: String(lastBlackboardHash || ''),
    createdAt: Number(prev?.createdAt) || now,
    updatedAt: now,
    lastActiveAt: now,
    lastIsolatedRework: null,
  };
  ms.byMember[memberId] = nextEntry;
  return { committed: true, entry: nextEntry, currentEpoch: nextEntry.epoch };
}

/**
 * Record verified post-rework delta metadata on an existing persistent lead session WITHOUT
 * mutating sessionId, cliSessions, httpMessages, or turnCount. Next resumed lead turn receives
 * only this concise verified summary + workspace version, preventing stale-implementation drift.
 */
export function recordIsolatedReworkOutcome(room, memberId, {
  summary = '',
  changedFiles = [],
  testStatus = '',
  workspaceFingerprint = '',
  roundNumber = 1,
} = {}) {
  if (!room || typeof room !== 'object' || !memberId) return false;
  const existing = room?.memberSessions?.byMember?.[memberId];
  if (!existing || typeof existing !== 'object') return false;
  const files = Array.isArray(changedFiles)
    ? [...new Set(changedFiles.map((f) => String(f || '').trim()).filter(Boolean))].slice(0, 16)
    : [];
  const cleanSummary = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 360);
  if (!cleanSummary && !files.length && !testStatus) return false;
  existing.lastIsolatedRework = {
    roundNumber: Math.max(1, Math.round(Number(roundNumber) || 1)),
    changedFiles: files,
    testStatus: String(testStatus || '').trim().slice(0, 80),
    workspaceFingerprint: String(workspaceFingerprint || '').trim().slice(0, 96),
    summary: cleanSummary || '已完成隔离返工修复。',
    at: Date.now(),
  };
  return true;
}

/**
 * Inject explicit session-ID resume flags into CLI argument arrays.
 * Never emits `--continue`, `-c`, or `--last` to prevent cross-room contamination.
 */
export function injectCliResumeArgs({
  kind = '',
  args = [],
  sessionId = '',
  isAgyBin = false,
  isDshBin = false,
} = {}) {
  const next = Array.isArray(args) ? [...args] : [];
  const sid = validateCollabSessionId(sessionId);
  if (!sid) return { applied: false, args: next };

  const stripResumeFlag = (flag, takesValue = true) => {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      if (next[i] === flag) {
        next.splice(i, takesValue && i + 1 < next.length ? 2 : 1);
      } else if (takesValue && typeof next[i] === 'string' && next[i].startsWith(`${flag}=`)) {
        next.splice(i, 1);
      }
    }
  };

  if (kind === 'agy-cli') {
    if (isAgyBin) {
      stripResumeFlag('--conversation', true);
      stripResumeFlag('-r', true);
      next.unshift('--conversation', sid);
    } else {
      stripResumeFlag('--resume', true);
      next.unshift('--resume', sid);
    }
    return { applied: true, args: next };
  }

  if (['claude-cli', 'workbuddy-cli', 'gemini-cli', 'qwen-cli', 'cursor-cli'].includes(kind)) {
    stripResumeFlag('--resume', true);
    next.unshift('--resume', sid);
    return { applied: true, args: next };
  }

  if (kind === 'codex-cli') {
    // Codex accepts --sandbox on exec, but rejects it after the resume subcommand.
    if (next[0] === 'exec') next.shift();
    const execFlags = [];
    for (let i = 0; i < next.length && next[i] !== '--';) {
      const arg = next[i];
      if (arg === '--sandbox' || arg === '-s') {
        execFlags.push(...next.splice(i, 2));
      } else if (/^(?:--sandbox|-s)=/.test(arg)) {
        execFlags.push(...next.splice(i, 1));
      } else {
        i += 1;
      }
    }
    if (next[0] === 'resume') {
      next.shift();
      if (next[0] && !next[0].startsWith('-')) next.shift();
    }
    next.unshift('exec', ...execFlags, 'resume', sid);
    return { applied: true, args: next };
  }

  if (kind === 'deepseek-cli') {
    if (isDshBin) {
      stripResumeFlag('--session-id', true);
      const dashIdx = next.lastIndexOf('-');
      if (dashIdx >= 0) next.splice(dashIdx, 0, '--session-id', sid);
      else next.push('--session-id', sid);
    } else {
      stripResumeFlag('--session', true);
      if (next[0] === 'run') next.splice(1, 0, '--session', sid);
      else next.unshift('--session', sid);
    }
    return { applied: true, args: next };
  }

  if (kind === 'opencode-cli' || kind === 'kimi-cli') {
    stripResumeFlag('--session', true);
    if (next[0] === 'run') next.splice(1, 0, '--session', sid);
    else next.unshift('--session', sid);
    return { applied: true, args: next };
  }

  return { applied: false, args: next };
}

/**
 * Strictly classify whether a failed resumed CLI call is eligible for a single automatic cold-start retry.
 * Only permits explicit per-CLI session-not-found / expired / context-overflow failures with zero side effects.
 */
export function classifyCliResumeError(kind = '', errText = '', { hadSideEffects = false, signalAborted = false } = {}) {
  if (signalAborted) return { shouldFallbackColdRetry: false, reason: 'aborted' };
  if (hadSideEffects) return { shouldFallbackColdRetry: false, reason: 'side_effects' };
  const text = String(errText || '').trim();
  if (!text) return { shouldFallbackColdRetry: false, reason: 'empty_error' };
  if (HARD_DENY_RESUME_ERROR_RE.test(text)) {
    return { shouldFallbackColdRetry: false, reason: 'hard_error_no_replay' };
  }
  const re = CLI_RESUME_FALLBACK_WHITELIST[kind];
  if (!re) return { shouldFallbackColdRetry: false, reason: 'unsupported_cli' };
  if (re.test(text)) {
    return { shouldFallbackColdRetry: true, reason: 'whitelisted_stale_or_overflow' };
  }
  return { shouldFallbackColdRetry: false, reason: 'unknown_error' };
}

function estimateHttpMsgsTokens(messages) {
  let bytes = 0;
  for (const m of messages) {
    bytes += Buffer.byteLength(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''), 'utf8') + 32;
    if (Array.isArray(m.tool_calls)) bytes += Buffer.byteLength(JSON.stringify(m.tool_calls), 'utf8');
  }
  return Math.ceil(bytes / 2.6);
}

function sanitizeMessageContentForStorage(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && part.type === 'image_url') {
        const url = String(part.image_url?.url || '');
        if (url.length > 2000 || url.startsWith('data:')) {
          return { type: 'text', text: '[历史图片附件已省略]' };
        }
      }
      return part;
    });
  }
  if (content === null || content === undefined) return '';
  return String(content);
}

function cloneMessage(msg) {
  const cloned = {
    role: msg.role,
    content: sanitizeMessageContentForStorage(msg.content),
  };
  if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    cloned.tool_calls = msg.tool_calls.map((tc) => ({
      id: String(tc?.id || ''),
      type: tc?.type || 'function',
      function: {
        name: String(tc?.function?.name || ''),
        arguments: typeof tc?.function?.arguments === 'string'
          ? tc.function.arguments
          : JSON.stringify(tc?.function?.arguments || {}),
      },
    }));
  }
  if (msg.role === 'tool') {
    cloned.tool_call_id = String(msg.tool_call_id || '');
    if (msg.name) cloned.name = String(msg.name);
  }
  return cloned;
}

function foldStringContent(text, maxLen = 220, label = '历史工具结果') {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  const headLen = Math.max(40, Math.floor((maxLen - 48) * 0.6));
  const tailLen = Math.max(24, Math.floor((maxLen - 48) * 0.3));
  return `${s.slice(0, headLen)}\n…[${label} ${s.length} chars 已折叠]…\n${s.slice(-tailLen)}`;
}

function flattenTurns(turns) {
  const out = [];
  for (const t of turns) {
    for (const unit of t.units) {
      for (const m of unit) out.push(m);
    }
  }
  return out;
}

function fitsHttpBudgets(turns, maxTokens, maxBytes) {
  const flat = flattenTurns(turns);
  const bytes = Buffer.byteLength(JSON.stringify(flat), 'utf8');
  if (bytes > maxBytes) return false;
  if (estimateHttpMsgsTokens(flat) > maxTokens) return false;
  return true;
}

function foldToolUnit(unit) {
  let changed = false;
  for (const m of unit) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      m.tool_calls = m.tool_calls.map((tc) => {
        const argStr = String(tc?.function?.arguments || '');
        if (argStr.length > 260) {
          changed = true;
          let pathHint = '';
          try {
            const parsed = JSON.parse(argStr);
            pathHint = String(parsed?.path || parsed?.file_path || '');
          } catch {}
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: JSON.stringify(pathHint ? { path: pathHint, _folded: true } : { _folded: true }),
            },
          };
        }
        return tc;
      });
    } else if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 240) {
      changed = true;
      m.content = foldStringContent(m.content, 200, '历史工具输出');
    }
  }
  return changed;
}

/**
 * Prune OpenAI-compatible conversation history to `(maxTokens, maxBytes, maxTurns)` budgets.
 * - Drops `system`, untrusted memory injections, and internal loop nudges.
 * - Groups `assistant(tool_calls)` + matching `tool` replies as atomic units so tool_call pairs are never broken.
 */
export function pruneHttpSessionMessages(rawMessages = [], limits = DEFAULT_HTTP_SESSION_LIMITS) {
  if (!Array.isArray(rawMessages) || !rawMessages.length) return [];
  const maxTokens = Math.max(256, Number(limits?.maxTokens) || DEFAULT_HTTP_SESSION_LIMITS.maxTokens);
  const maxBytes = Math.max(512, Number(limits?.maxBytes) || DEFAULT_HTTP_SESSION_LIMITS.maxBytes);
  const maxTurns = Math.max(1, Number(limits?.maxTurns) || DEFAULT_HTTP_SESSION_LIMITS.maxTurns);

  const filtered = [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const role = String(raw.role || '').trim();
    if (!['user', 'assistant', 'tool'].includes(role)) continue;
    if (role === 'user') {
      const textStr = typeof raw.content === 'string' ? raw.content : '';
      if (INTERNAL_NUDGE_USER_RE.test(textStr.trim())) continue;
    }
    filtered.push(cloneMessage(raw));
  }

  // Group into atomic units first so assistant(tool_calls) + matching tool responses stay together.
  const units = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const msg = filtered[i];
    if (msg.role === 'user') {
      units.push({ kind: 'user', msgs: [msg] });
      continue;
    }
    if (msg.role === 'tool') {
      // Orphan tool message without preceding assistant.tool_calls: drop safely.
      continue;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = msg.tool_calls.map((tc) => String(tc?.id || '')).filter(Boolean);
      const collectedTools = [];
      let j = i + 1;
      while (j < filtered.length && filtered[j].role === 'tool') {
        collectedTools.push(filtered[j]);
        j += 1;
      }
      const matched = expectedIds.length > 0
        ? expectedIds.every((id) => collectedTools.some((t) => t.tool_call_id === id))
        : collectedTools.length >= msg.tool_calls.length;
      if (matched && collectedTools.length > 0) {
        const expectedSet = new Set(expectedIds);
        const keptTools = expectedIds.length > 0
          ? collectedTools.filter((t) => expectedSet.has(t.tool_call_id))
          : collectedTools;
        if (keptTools.length > 0) {
          units.push({ kind: 'tool_group', msgs: [msg, ...keptTools] });
          i = j - 1;
          continue;
        }
      }
      // Incomplete tool_call group: downgrade assistant text if any, otherwise drop.
      const fallbackText = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (fallbackText) {
        units.push({ kind: 'assistant', msgs: [{ role: 'assistant', content: msg.content }] });
      }
      i = j - 1;
      continue;
    }
    if (msg.role === 'assistant') {
      const hasText = typeof msg.content === 'string'
        ? msg.content.trim().length > 0
        : (Array.isArray(msg.content) && msg.content.length > 0);
      if (hasText) units.push({ kind: 'assistant', msgs: [msg] });
    }
  }

  // Segment atomic units into user turns.
  const turns = [];
  let currentTurn = null;
  for (const unit of units) {
    if (unit.kind === 'user') {
      currentTurn = { units: [unit.msgs], kinds: [unit.kind] };
      turns.push(currentTurn);
    } else if (currentTurn) {
      currentTurn.units.push(unit.msgs);
      currentTurn.kinds.push(unit.kind);
    }
  }

  if (!turns.length) return [];
  while (turns.length > maxTurns) turns.shift();

  // Phase 1: Fold tool groups in older turns first.
  if (!fitsHttpBudgets(turns, maxTokens, maxBytes)) {
    for (let tIdx = 0; tIdx < turns.length - 1; tIdx += 1) {
      const turn = turns[tIdx];
      for (let uIdx = 0; uIdx < turn.units.length; uIdx += 1) {
        if (turn.kinds[uIdx] === 'tool_group' && foldToolUnit(turn.units[uIdx])) {
          if (fitsHttpBudgets(turns, maxTokens, maxBytes)) return flattenTurns(turns);
        }
      }
    }
  }

  // Phase 2: Drop oldest complete turns while > 1 turn remains.
  while (turns.length > 1 && !fitsHttpBudgets(turns, maxTokens, maxBytes)) {
    turns.shift();
  }

  // Phase 3: Compact/trim inside the single remaining turn while preserving atomic tool pairs.
  if (turns.length === 1 && !fitsHttpBudgets(turns, maxTokens, maxBytes)) {
    const only = turns[0];
    for (let uIdx = 0; uIdx < only.units.length && !fitsHttpBudgets(turns, maxTokens, maxBytes); uIdx += 1) {
      if (only.kinds[uIdx] === 'tool_group') foldToolUnit(only.units[uIdx]);
    }
    // Drop oldest intermediate tool_group units (never splitting a group).
    while (!fitsHttpBudgets(turns, maxTokens, maxBytes)) {
      const tgIdx = only.kinds.indexOf('tool_group');
      if (tgIdx === -1) break;
      only.units.splice(tgIdx, 1);
      only.kinds.splice(tgIdx, 1);
    }
    // Trim overly long user/assistant text if still above budget.
    if (!fitsHttpBudgets(turns, maxTokens, maxBytes)) {
      const maxChars = Math.max(80, Math.min(Math.floor(maxBytes * 0.4), Math.floor(maxTokens * 1.1)));
      for (const unit of only.units) {
        for (const m of unit) {
          if (typeof m.content === 'string' && m.content.length > maxChars) {
            m.content = foldStringContent(m.content, maxChars, m.role === 'user' ? '用户长输入' : '长回复');
          }
        }
      }
    }
  }

  return flattenTurns(turns);
}

/**
 * Recursively strip server-private session state (`memberSessions`, `httpMessages`, `rawSessionId`,
 * `cliSessions`, `sessionId` on internal entries) from snapshots/payloads across nested containers.
 */
export function stripPrivateSessionFields(obj, depth = 0) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    if (depth >= 4) return obj;
    return obj.map((item) => (item && typeof item === 'object' ? stripPrivateSessionFields(item, depth + 1) : item));
  }
  const copy = { ...obj };
  delete copy.memberSessions;
  delete copy.httpMessages;
  delete copy.rawSessionId;
  delete copy.cliSessions;
  delete copy.assistantThreads;
  if (depth < 3) {
    for (const key of ['snapshot', 'pausedRun', 'room', 'state']) {
      if (copy[key] && typeof copy[key] === 'object') {
        copy[key] = stripPrivateSessionFields(copy[key], depth + 1);
      }
    }
    if (Array.isArray(copy.members)) {
      copy.members = copy.members.map((m) => {
        if (!m || typeof m !== 'object') return m;
        const cleanM = { ...m };
        delete cleanM.memberSessions;
        delete cleanM.httpMessages;
        delete cleanM.rawSessionId;
        delete cleanM.cliSessions;
        return cleanM;
      });
    }
  }
  return copy;
}

/** Return lightweight UI-safe metadata about the active Lead session without leaking IDs or transcripts. */
export function summarizeLeadSessionMeta(room) {
  const members = Array.isArray(room?.members) ? room.members : [];
  const lead = members.find((m) => m && m.role === 'lead' && m.enabled !== false) || members.find((m) => m && m.role === 'lead');
  if (!lead) return null;
  const entry = room?.memberSessions?.byMember?.[lead.id];
  if (!entry || typeof entry !== 'object') return null;
  const hasCliBucket = Boolean(
    entry.cliSessions
    && typeof entry.cliSessions === 'object'
    && Object.values(entry.cliSessions).some((b) => validateCollabSessionId(b?.sessionId)),
  );
  const active = Boolean(validateCollabSessionId(entry.sessionId) || hasCliBucket || (Array.isArray(entry.httpMessages) && entry.httpMessages.length > 0));
  if (!active) return null;
  return {
    active: true,
    memberId: lead.id,
    kind: String(entry.kind || lead.kind || ''),
    turnCount: Math.max(1, Number(entry.turnCount) || 1),
    updatedAt: Number(entry.updatedAt || entry.lastActiveAt || 0),
  };
}

/**
 * Decide whether worker rework may reuse an in-run ephemeral session.
 * Default is false (clean short context + baseline diff + untracked files + failing tests).
 * Only enabled on round 0 with same non-escalated worker, prior file edits, and localized omissions.
 */
export function shouldResumeWorkerInRunRework({
  revRound = 0,
  escalatedFrom = '',
  reviewText = '',
  hasEphemeralSession = false,
  taskHadValidEdits = false,
} = {}) {
  if (Number(revRound) !== 0) return false;
  if (String(escalatedFrom || '').trim()) return false;
  if (!hasEphemeralSession) return false;
  if (!taskHadValidEdits) return false;
  if (REWORK_ARCHITECTURAL_REJECT_RE.test(String(reviewText || ''))) return false;
  return true;
}

function clipSessionText(raw, maxChars, { fromEnd = false, readFileHint = false } = {}) {
  const str = String(raw || '').trim();
  const limit = Math.max(0, Number(maxChars) || 0);
  if (!str || limit <= 0) return '';
  if (str.length <= limit) return str;
  if (fromEnd) return `…(前文已省略)\n${str.slice(-limit)}`;
  return readFileHint
    ? `${str.slice(0, limit)}\n…(已截断，完整内容请用读文件工具定向查看相关文件)`
    : `${str.slice(0, limit)}\n…(已截断)`;
}

/**
 * Build a lean, bounded prompt spec for isolated rework turns (Item C):
 * passes ONLY goal summary + frozen contract + review defects + failed host test output + compact diff + task scope,
 * excluding full multi-turn blackboard/chat history so rework never snowballs cache_read tokens.
 */
export function buildCompactReworkPromptSpec({
  goalText = '',
  contractText = '',
  reviewText = '',
  failedHostVerifyText = '',
  diffStat = '',
  diffText = '',
  untrackedText = '',
  taskTitle = '',
  taskInstruction = '',
  fileBoundary = '',
  previousOutput = '',
  roundNumber = 1,
  headerLabel = '质量审查官返工清单',
  maxGoalChars = 600,
  maxContractChars = 3500,
  maxReviewChars = 2400,
  maxVerifyChars = 2000,
  maxDiffStatChars = 1500,
  maxDiffChars = 8000,
  maxUntrackedChars = 4000,
  maxTaskInstructionChars = 1200,
  maxPrevOutputChars = 800,
} = {}) {
  const fixedBlocks = [
    '【独立短会话返工模式】当前为隔离返工短会话，仅聚焦下方冻结契约、缺陷清单、失败测试与当前工作区差异；需要查看具体文件行请按需读取，修复后务必实跑验证。',
  ];
  const goalSnippet = clipSessionText(goalText, maxGoalChars);
  if (goalSnippet) {
    fixedBlocks.push(`【目标摘要】\n${goalSnippet}`);
  }
  const contractSnippet = clipSessionText(contractText, maxContractChars, { readFileHint: true });
  if (contractSnippet) {
    fixedBlocks.push(`【冻结接口契约（返工必须严格保持兼容）】\n${contractSnippet}`);
  }
  const reviewSnippet = clipSessionText(reviewText, maxReviewChars);
  if (reviewSnippet) {
    const roundTag = Number(roundNumber) > 0 ? `第 ${Math.round(Number(roundNumber))} 轮` : '';
    fixedBlocks.push(`【${headerLabel}${roundTag ? ` · ${roundTag}` : ''}】\n${reviewSnippet}`);
  }
  const verifySnippet = clipSessionText(failedHostVerifyText, maxVerifyChars, { fromEnd: true });
  if (verifySnippet) {
    fixedBlocks.push(verifySnippet.startsWith('【') ? verifySnippet : `【主机测试失败输出】\n${verifySnippet}`);
  }
  const statSnippet = clipSessionText(diffStat, maxDiffStatChars);
  if (statSnippet) {
    fixedBlocks.push(`【当前工作区变更清单（diff stat）】\n${statSnippet}`);
  }
  const diffSnippet = clipSessionText(diffText, maxDiffChars, { readFileHint: true });
  if (diffSnippet) {
    fixedBlocks.push(`【相关文件实际 diff（节选）】\n${diffSnippet}`);
  }
  const untrackedSnippet = clipSessionText(untrackedText, maxUntrackedChars, { readFileHint: true });
  if (untrackedSnippet) {
    fixedBlocks.push(`【新增未跟踪文件节选】\n${untrackedSnippet}`);
  }
  const instSnippet = clipSessionText(taskInstruction, maxTaskInstructionChars);
  if (taskTitle || instSnippet) {
    fixedBlocks.push(`【本次返工任务${taskTitle ? `：${String(taskTitle).trim()}` : ''}】\n${instSnippet || '请按上方缺陷清单与失败测试就地修复并完成验证。'}`);
  }
  const boundarySnippet = String(fileBoundary || '').trim();
  if (boundarySnippet) {
    fixedBlocks.push(boundarySnippet);
  }
  const optionalBlocks = [];
  const prevSnippet = clipSessionText(previousOutput, maxPrevOutputChars);
  if (prevSnippet) {
    optionalBlocks.push({ title: '上一轮简报节选', text: prevSnippet });
  }
  return { fixedBlocks, optionalBlocks };
}

/**
 * Build a stateless, isolated short-session policy for Lead rework turns so rework neither resumes
 * the bloated cross-turn CLI/HTTP session nor overwrites `room.memberSessions.byMember[lead.id]`.
 */
export function buildIsolatedReworkSessionPolicy({
  promptSpec = null,
  reason = 'lead_rework_isolated_short_session',
} = {}) {
  return {
    mode: 'stateless',
    isolatedRework: true,
    reason: String(reason || 'lead_rework_isolated_short_session'),
    coldUserPromptOrSpec: promptSpec || null,
    resumeUserPromptOrSpec: promptSpec || null,
  };
}

/**
 * Compute a content-aware workspace fingerprint for paused-run validation and side-effect detection.
 * Includes git HEAD, porcelain status, actual diff contents (catching repeated edits to dirty files),
 * and untracked file size+content digests.
 */
// Never reuse a completed fingerprint across a write or test boundary.
// Only simultaneous readers can share the same in-flight Git operation.
const fingerprintReads = new Map();
export async function buildWorkspaceFingerprint(workspaceDir, { bypassCache = false } = {}) {
  const dir = String(workspaceDir || '').trim();
  if (!dir) return '';
  const normDir = normalizeWorkspaceKey(dir);
  if (!bypassCache && fingerprintReads.has(normDir)) return fingerprintReads.get(normDir);
  const pending = readFingerprint(dir,normDir);
  fingerprintReads.set(normDir,pending);
  try { return await pending; }
  finally { if (fingerprintReads.get(normDir)===pending) fingerprintReads.delete(normDir); }
}

async function readFingerprint(dir,normDir) {
  const hashFileSafe = async (absPath) => {
    try {
      const st = await fs.promises.lstat(absPath);
      if (st.isDirectory()) return `dir:${Math.floor(st.mtimeMs)}`;
      const buf = st.isFile() && st.size <= 512 * 1024 ? await fs.promises.readFile(absPath) : Buffer.from(`${st.size}:${Math.floor(st.mtimeMs)}`);
      return `${st.size}:${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12)}`;
    } catch { return 'missing'; }
  };
  try {
    const opts={cwd:dir,encoding:'utf8',timeout:3000,windowsHide:true};
    const [rev,status] = await Promise.all([
      execGitFile('git',['rev-parse','HEAD'],opts),
      execGitFile('git',['-c','core.quotepath=false','status','--porcelain=v1'],opts),
    ]);
    const head=rev.stdout.trim();
    const porcelain=status.stdout;
    const dirtyContentParts = [];
    try {
      const {stdout:trackedDiff} = await execGitFile('git', ['diff', 'HEAD'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (trackedDiff) dirtyContentParts.push(trackedDiff);
    } catch {}
    const filteredPorcelainLines = [];
    for (const line of porcelain.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const code = line.slice(0, 2);
      const rel = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
      if (!rel || /^\.collab-(?:scratch|attachments|checkpoints)(?:[\\/]|$)/.test(rel)) continue;
      filteredPorcelainLines.push(line);
      if (code === '??' || code.includes('M') || code.includes('A') || code.includes('R')) {
        dirtyContentParts.push(`${code}:${rel}:${await hashFileSafe(path.join(dir, rel))}`);
      }
    }
    const contentHash = crypto.createHash('sha1').update(`${filteredPorcelainLines.join('\n')}\n${dirtyContentParts.join('\n')}`).digest('hex').slice(0, 16);
    return `git:${normDir}:${head}:${contentHash}`;
  } catch {
    try {
      const entries = (await fs.promises.readdir(dir,{withFileTypes:true})).slice(0,80);
      const parts = [];
      for (const e of entries) {
        if (!e.name.startsWith('.collab-')) parts.push(`${e.name}:${await hashFileSafe(path.join(dir,e.name))}`);
      }
      const summary=parts.join('|');
      const sig = crypto.createHash('sha1').update(summary).digest('hex').slice(0, 16);
      return `fs:${normDir}:${sig}`;
    } catch {
      return '';
    }
  }
}

/**
 * Summarize concise workspace changes (`git status --short` + `--stat`) for resumed Lead incremental prompts.
 */
export async function summarizeWorkspaceChanges(workspaceDir, maxChars = 1200) {
  const dir = String(workspaceDir || '').trim();
  if (!dir) return '';
  const runGit = async (gitArgs) => (await execGitFile('git', gitArgs, {
    cwd: dir,
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })).stdout;
  try {
    await runGit(['rev-parse', '--is-inside-work-tree']);
    const statusLines = (await runGit(['status', '--short']))
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l && !/\.collab-(?:scratch|attachments|checkpoints)/.test(l))
      .slice(0, 25);
    let diffStat = '';
    try {
      diffStat = (await runGit(['diff', '--stat', 'HEAD'])).trim();
    } catch {
      try { diffStat = (await runGit(['diff', '--stat'])).trim(); } catch {}
    }
    const parts = [];
    if (statusLines.length) parts.push(`工作区变更文件（git status --short）：\n${statusLines.join('\n')}`);
    if (diffStat) parts.push(`变更统计（git diff --stat）：\n${diffStat}`);
    return parts.join('\n\n').slice(0, maxChars);
  } catch {
    return '';
  }
}
