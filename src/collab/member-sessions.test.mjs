import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  DEFAULT_HTTP_SESSION_LIMITS,
  resolveCliPermissionBucket,
  isPersistentSessionRole,
  ensureRoomSessions,
  getMemberSessionEpoch,
  invalidateMemberSession,
  invalidateRoomSessions,
  withMemberSessionLock,
  getActiveSessionLockCount,
  commitMemberSession,
  buildSessionSeedHash,
  resolveReusableMemberSession,
  validateCollabSessionId,
  extractSessionIdFromCliEvent,
  injectCliResumeArgs,
  classifyCliResumeError,
  pruneHttpSessionMessages,
  stripPrivateSessionFields,
  summarizeLeadSessionMeta,
  shouldResumeWorkerInRunRework,
  buildCompactReworkPromptSpec,
  buildIsolatedReworkSessionPolicy,
  recordIsolatedReworkOutcome,
  buildWorkspaceFingerprint,
} from './member-sessions.js';
import { createCliStreamParser } from './cli-stream.js';
import { buildZeroToolDiffSnapshot, detectParallelMultiModuleWorkload } from '../platform-collab.js';
import { compactToolHistory } from '../platform-collab-tools.js';

test('1. Role isolation: only lead persists across user turns', () => {
  assert.equal(isPersistentSessionRole({ role: 'lead' }), true);
  for (const role of ['worker', 'worker-strong', 'worker-light', 'reviewer', 'supervisor', 'backup', '']) {
    assert.equal(isPersistentSessionRole({ role }), false, `expected role=${role} to be non-persistent`);
  }

  const seedHash = buildSessionSeedHash({ kind: 'agy-cli', model: 'm1', workspaceDir: 'D:\\Repo', permissionMode: 'workspace', role: 'worker' });
  const room = {
    memberSessions: {
      version: 1,
      byMember: {
        w1: { role: 'worker', epoch: 1, seedHash, sessionId: 'sess_spoofed_123' },
      },
    },
  };
  const lookup = resolveReusableMemberSession(room, { id: 'w1', role: 'worker', kind: 'agy-cli' }, { seedHash });
  assert.equal(lookup.hit, false);
  assert.equal(lookup.reason, 'role_not_persistent');
});

test('2. seedHash binding: invalidates on permission, sandbox, workspace, model, kind, account, or role changes', () => {
  const base = {
    kind: 'claude-cli',
    model: 'claude-sonnet-4',
    workspaceDir: process.platform === 'win32' ? 'D:\\Projects\\Demo' : '/tmp/demo',
    permissionMode: 'workspace',
    strictSandbox: false,
    accountKey: 'user_owner_1',
    role: 'lead',
  };
  const baseHash = buildSessionSeedHash(base);

  if (process.platform === 'win32') {
    assert.equal(buildSessionSeedHash({ ...base, workspaceDir: 'd:\\projects\\demo' }), baseHash);
  }
  assert.notEqual(buildSessionSeedHash({ ...base, permissionMode: 'readonly' }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, permissionMode: 'full' }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, strictSandbox: true }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, workspaceDir: process.platform === 'win32' ? 'D:\\Projects\\Other' : '/tmp/other' }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, model: 'claude-opus-4' }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, kind: 'codex-cli' }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, accountKey: 'co_user_2' }), baseHash);
  assert.notEqual(buildSessionSeedHash({ ...base, role: 'worker' }), baseHash);

  const room = { id: 'r1', members: [{ id: 'lead1', role: 'lead', kind: 'claude-cli' }] };
  commitMemberSession(room, 'lead1', {
    expectedEpoch: 1,
    seedHash: baseHash,
    cliSeedHash: baseHash,
    cliPermBucket: 'workspace',
    kind: 'claude-cli',
    model: base.model,
    workspaceDir: base.workspaceDir,
    permissionMode: 'workspace',
    sessionId: 'sess_abc_1234',
  });
  assert.equal(resolveReusableMemberSession(room, { id: 'lead1', role: 'lead', kind: 'claude-cli' }, { seedHash: baseHash, isHttp: false, cliPermBucket: 'workspace' }).hit, true);

  const downgradedHash = buildSessionSeedHash({ ...base, permissionMode: 'readonly' });
  const miss = resolveReusableMemberSession(room, { id: 'lead1', role: 'lead', kind: 'claude-cli' }, { seedHash: downgradedHash, isHttp: false, cliPermBucket: 'workspace' });
  assert.equal(miss.hit, false);
  assert.equal(miss.reason, 'seed_mismatch');
});

test('3. CLI resume injection uses explicit session IDs only and never --continue/--last', () => {
  const sid = 'thread_01ABC_9988';

  const agy = injectCliResumeArgs({
    kind: 'agy-cli',
    isAgyBin: true,
    args: ['--output-format', 'stream-json', '-p', 'hi'],
    sessionId: sid,
  });
  assert.equal(agy.applied, true);
  assert.deepEqual(agy.args.slice(0, 2), ['--conversation', sid]);
  assert.equal(agy.args.includes('--continue'), false);
  assert.equal(agy.args.includes('--last'), false);
  assert.equal(agy.args.includes('-c'), false);

  const geminiFallback = injectCliResumeArgs({
    kind: 'agy-cli',
    isAgyBin: false,
    args: ['--output-format', 'stream-json', '-p'],
    sessionId: sid,
  });
  assert.deepEqual(geminiFallback.args.slice(0, 2), ['--resume', sid]);

  const claude = injectCliResumeArgs({
    kind: 'claude-cli',
    args: ['-p', '--output-format', 'stream-json'],
    sessionId: sid,
  });
  assert.deepEqual(claude.args.slice(0, 2), ['--resume', sid]);
  assert.equal(claude.args.includes('--continue'), false);

  const codex = injectCliResumeArgs({
    kind: 'codex-cli',
    args: ['exec', '--json', '--skip-git-repo-check', '-c', 'notify=[]', '-'],
    sessionId: sid,
  });
  assert.deepEqual(codex.args.slice(0, 4), ['exec', 'resume', sid, '--json']);
  assert.equal(codex.args.includes('--last'), false);
  assert.equal(codex.args.includes('--continue'), false);

  const dsh = injectCliResumeArgs({
    kind: 'deepseek-cli',
    isDshBin: true,
    args: ['--profile', 'headless', '--json', '-'],
    sessionId: sid,
  });
  const dashIdx = dsh.args.indexOf('-');
  assert.equal(dashIdx > 2, true);
  assert.deepEqual(dsh.args.slice(dashIdx - 2, dashIdx + 1), ['--session-id', sid, '-']);

  const opencode = injectCliResumeArgs({
    kind: 'opencode-cli',
    args: ['run', '--format', 'json', 'hello'],
    sessionId: sid,
  });
  assert.deepEqual(opencode.args.slice(0, 3), ['run', '--session', sid]);

  assert.equal(injectCliResumeArgs({ kind: 'agy-cli', isAgyBin: true, args: [], sessionId: '../bad/id' }).applied, false);
  assert.equal(injectCliResumeArgs({ kind: 'claude-cli', args: [], sessionId: '--evil' }).applied, false);
});

test('Codex resume keeps sandbox options on exec and preserves stdin and explicit session', () => {
  const sid = '12345678-1234-1234-1234-123456789abc';
  for (const flags of [['--sandbox', 'read-only'], ['-s', 'workspace-write'], ['--sandbox=read-only']]) {
    const args = ['exec', '-c', 'notify=[]', ...flags, '--json', '--skip-git-repo-check', '-'];
    const before = [...args];
    const result = injectCliResumeArgs({ kind: 'codex-cli', args, sessionId: sid });
    assert.deepEqual(args, before);
    assert.deepEqual(result.args, ['exec', ...flags, 'resume', sid, '-c', 'notify=[]', '--json', '--skip-git-repo-check', '-']);
    const updated = injectCliResumeArgs({ kind: 'codex-cli', args: result.args, sessionId: 'new-session' });
    assert.deepEqual(updated.args, result.args.map(arg => arg === sid ? 'new-session' : arg));
  }
  const legacy = ['exec', 'resume', 'old-id', '--sandbox', 'read-only', '--json', '-'];
  assert.deepEqual(injectCliResumeArgs({ kind: 'codex-cli', args: legacy, sessionId: sid }).args,
    ['exec', '--sandbox', 'read-only', 'resume', sid, '--json', '-']);
});

test('4. classifyCliResumeError enforces strict whitelist and blocks replay on side effects/quota/auth/network/unknown', () => {
  assert.equal(classifyCliResumeError('agy-cli', 'Conversation not found: conv_1').shouldFallbackColdRetry, true);
  assert.equal(classifyCliResumeError('claude-cli', 'No conversation found with session ID').shouldFallbackColdRetry, true);
  assert.equal(classifyCliResumeError('codex-cli', 'thread_123 does not exist or expired').shouldFallbackColdRetry, true);
  assert.equal(classifyCliResumeError('gemini-cli', 'Invalid session id supplied').shouldFallbackColdRetry, true);

  // Wrong CLI phrasing should NOT bypass whitelist
  assert.equal(classifyCliResumeError('claude-cli', 'thread_123 not found').shouldFallbackColdRetry, false);

  // Side effects / aborts / hard faults must NEVER auto-replay
  assert.equal(classifyCliResumeError('agy-cli', 'Conversation not found', { hadSideEffects: true }).shouldFallbackColdRetry, false);
  assert.equal(classifyCliResumeError('agy-cli', 'Conversation not found', { signalAborted: true }).shouldFallbackColdRetry, false);
  assert.equal(classifyCliResumeError('claude-cli', '429 usage limit exceeded / quota exhausted').shouldFallbackColdRetry, false);
  assert.equal(classifyCliResumeError('claude-cli', '401 Unauthorized invalid api key').shouldFallbackColdRetry, false);
  assert.equal(classifyCliResumeError('codex-cli', 'ETIMEDOUT network stream disconnected').shouldFallbackColdRetry, false);
  assert.equal(classifyCliResumeError('codex-cli', 'CreateProcessWithLogonW failed').shouldFallbackColdRetry, false);
  assert.equal(classifyCliResumeError('claude-cli', 'Unexpected assertion error in script').shouldFallbackColdRetry, false);
});

test('5. pruneHttpSessionMessages enforces 6-turn/16K/64KB budgets and keeps tool_call pairs atomic', () => {
  const assertToolPairsValid = (msgs) => {
    for (let i = 0; i < msgs.length; i += 1) {
      const m = msgs[i];
      if (m.role === 'tool') {
        // Must follow either assistant(tool_calls) or earlier tool messages of the same group
        let k = i - 1;
        while (k >= 0 && msgs[k].role === 'tool') k -= 1;
        assert.ok(k >= 0 && msgs[k].role === 'assistant' && Array.isArray(msgs[k].tool_calls), 'orphan tool message found');
        assert.ok(msgs[k].tool_calls.some((tc) => tc.id === m.tool_call_id), 'mismatched tool_call_id');
      }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const expected = new Set(m.tool_calls.map((tc) => tc.id));
        const seen = new Set();
        for (let j = i + 1; j < msgs.length && msgs[j].role === 'tool'; j += 1) {
          seen.add(msgs[j].tool_call_id);
        }
        for (const id of expected) {
          assert.ok(seen.has(id), `assistant tool_call ${id} missing matching tool response`);
        }
      }
    }
  };

  // Build 8 turns, mixing system/memory/nudge/orphan tool + huge tool outputs
  const raw = [
    { role: 'system', content: 'SYSTEM_MUST_STRIP' },
    { role: 'tool', tool_call_id: 'orphan_0', content: 'ORPHAN_MUST_STRIP' },
  ];
  for (let t = 0; t < 8; t += 1) {
    raw.push({ role: 'user', content: `Turn ${t} prompt` });
    raw.push({ role: 'user', content: 'UNTRUSTED_COLLAB_MEMORY_DATA\n{"secret":"drop"}' });
    raw.push({ role: 'user', content: '[效率提醒] 内部提示，应当剔除' });
    raw.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `tc_${t}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `src/f${t}.js` }) } }],
    });
    raw.push({
      role: 'tool',
      tool_call_id: `tc_${t}`,
      content: `FILE_BODY_${t}: ` + 'X'.repeat(18000),
    });
    raw.push({ role: 'assistant', content: `Turn ${t} final summary` });
  }
  // Incomplete dangling tool call at tail should be cleanly repaired/dropped
  raw.push({
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'dangling_tc', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
  });

  const pruned = pruneHttpSessionMessages(raw, DEFAULT_HTTP_SESSION_LIMITS);
  assert.ok(pruned.length > 0);
  assert.equal(pruned.some((m) => m.role === 'system'), false);
  assert.equal(pruned.some((m) => m.tool_call_id === 'orphan_0'), false);
  assert.equal(pruned.some((m) => typeof m.content === 'string' && m.content.includes('UNTRUSTED_COLLAB_MEMORY_DATA')), false);
  assert.equal(pruned.some((m) => typeof m.content === 'string' && m.content.includes('[效率提醒]')), false);
  const userTurnCount = pruned.filter((m) => m.role === 'user').length;
  assert.ok(userTurnCount <= DEFAULT_HTTP_SESSION_LIMITS.maxTurns, `expected <=6 turns, got ${userTurnCount}`);
  assert.ok(Buffer.byteLength(JSON.stringify(pruned), 'utf8') <= DEFAULT_HTTP_SESSION_LIMITS.maxBytes);
  assertToolPairsValid(pruned);
});

test('6. Host serialization mutex + epoch guard rejects stale write-backs', async () => {
  const order = [];
  await Promise.all([
    withMemberSessionLock('room_lock', 'lead_1', async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 25));
      order.push('a-end');
    }),
    withMemberSessionLock('room_lock', 'lead_1', async () => {
      order.push('b-start');
      await new Promise((r) => setTimeout(r, 10));
      order.push('b-end');
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
  assert.equal(getActiveSessionLockCount(), 0);

  const room = { id: 'room_epoch', members: [{ id: 'lead1', role: 'lead' }] };
  ensureRoomSessions(room);
  const startEpoch = getMemberSessionEpoch(room, 'lead1');
  assert.equal(startEpoch, 1);

  // Concurrent reset happens before first request finishes
  const bumped = invalidateMemberSession(room, 'lead1', { reason: 'user_reset' });
  assert.equal(bumped, 2);
  const stale = commitMemberSession(room, 'lead1', {
    expectedEpoch: startEpoch,
    seedHash: 'abc',
    sessionId: 'sess_stale',
  });
  assert.equal(stale.committed, false);
  assert.equal(stale.reason, 'stale_epoch');

  const fresh = commitMemberSession(room, 'lead1', {
    expectedEpoch: bumped,
    seedHash: 'abc',
    sessionId: 'sess_fresh',
  });
  assert.equal(fresh.committed, true);

  // Room-wide reset also rejects older epoch
  const roomEpoch = invalidateRoomSessions(room, { reason: 'handoff' });
  assert.equal(roomEpoch, 3);
  const staleAfterRoomReset = commitMemberSession(room, 'lead1', {
    expectedEpoch: bumped,
    seedHash: 'abc',
    sessionId: 'sess_stale2',
  });
  assert.equal(staleAfterRoomReset.committed, false);
  assert.equal(staleAfterRoomReset.reason, 'stale_epoch');
});

test('7. cli-stream parser extracts sessionId across all CLI stream protocols', () => {
  const cases = [
    ['codex-jsonl', '{"type":"thread.started","thread_id":"th_codex_001"}\n{"type":"turn.completed"}\n', 'th_codex_001'],
    ['claude-stream', '{"type":"system","subtype":"init","session_id":"cl_sess_002"}\n', 'cl_sess_002'],
    ['agy-stream', '{"event":"init","conversation_id":"agy_conv_003"}\n', 'agy_conv_003'],
    ['gemini-stream', '{"type":"init","session_id":"gem_sess_004"}\n', 'gem_sess_004'],
    ['dsh-jsonl', '{"type":"session","id":"dsh_sess_005"}\n', 'dsh_sess_005'],
  ];
  for (const [protocol, ndjson, expected] of cases) {
    const parser = createCliStreamParser({ protocol, cliKind: protocol, startedAt: Date.now() });
    parser.feed(ndjson);
    parser.flush();
    assert.equal(parser.getState().sessionId, expected, `protocol=${protocol}`);
  }
  assert.equal(validateCollabSessionId(extractSessionIdFromCliEvent({ sessionId: 'bad path/1' })), '');
});

test('8. shouldResumeWorkerInRunRework defaults to cold and buildZeroToolDiffSnapshot covers untracked files', async () => {
  assert.equal(shouldResumeWorkerInRunRework({
    revRound: 0, escalatedFrom: '', reviewText: '漏掉边界条件 a === 0', hasEphemeralSession: true, taskHadValidEdits: true,
  }), true);
  assert.equal(shouldResumeWorkerInRunRework({
    revRound: 1, escalatedFrom: '', reviewText: '漏掉边界条件', hasEphemeralSession: true, taskHadValidEdits: true,
  }), false);
  assert.equal(shouldResumeWorkerInRunRework({
    revRound: 0, escalatedFrom: 'light', reviewText: '漏掉边界条件', hasEphemeralSession: true, taskHadValidEdits: true,
  }), false);
  assert.equal(shouldResumeWorkerInRunRework({
    revRound: 0, escalatedFrom: '', reviewText: '整体架构设计缺陷，需要重写模块', hasEphemeralSession: true, taskHadValidEdits: true,
  }), false);
  assert.equal(shouldResumeWorkerInRunRework({
    revRound: 0, escalatedFrom: '', reviewText: '漏掉边界', hasEphemeralSession: true, taskHadValidEdits: false,
  }), false);

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-diff-untracked-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo, windowsHide: true });
    fs.writeFileSync(path.join(tmpRepo, 'tracked.js'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, windowsHide: true });

    fs.writeFileSync(path.join(tmpRepo, 'tracked.js'), 'export const a = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'new-untracked.js'), 'export function bug() { return 42; }\n', 'utf8');

    const snap = await buildZeroToolDiffSnapshot(tmpRepo);
    assert.equal(snap.ok, true);
    assert.ok(snap.diffText.includes('tracked.js'));
    assert.ok(snap.untrackedFiles.includes('new-untracked.js'));
    assert.ok(snap.untrackedText.includes('export function bug()'));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('9. stripPrivateSessionFields & summarizeLeadSessionMeta redact private fields completely', () => {
  const room = {
    id: 'r_pub',
    workspaceDir: 'D:\\SecretLocalPath',
    members: [{ id: 'lead_1', role: 'lead', kind: 'agy-cli' }],
    memberSessions: {
      version: 2,
      byMember: {
        lead_1: {
          role: 'lead',
          kind: 'agy-cli',
          sessionId: 'secret_conv_xyz',
          httpMessages: [{ role: 'user', content: 'private prompt' }],
          turnCount: 4,
          updatedAt: 1700000000000,
        },
      },
    },
    httpMessages: [{ role: 'user', content: 'leak' }],
    rawSessionId: 'leak_sid',
  };
  const stripped = stripPrivateSessionFields(room);
  assert.equal('memberSessions' in stripped, false);
  assert.equal('httpMessages' in stripped, false);
  assert.equal('rawSessionId' in stripped, false);

  const meta = summarizeLeadSessionMeta(room);
  assert.deepEqual(meta, {
    active: true,
    memberId: 'lead_1',
    kind: 'agy-cli',
    turnCount: 4,
    updatedAt: 1700000000000,
  });
  const serialized = JSON.stringify(meta);
  assert.equal(serialized.includes('secret_conv_xyz'), false);
  assert.equal(serialized.includes('private prompt'), false);
  assert.equal(serialized.includes('SecretLocalPath'), false);

  const nested = stripPrivateSessionFields({
    id: 'relay_wrap',
    snapshot: {
      id: 'snap_1',
      memberSessions: { version: 3, byMember: { lead_1: { sessionId: 'nested_leak' } } },
      pausedRun: { httpMessages: [{ role: 'user', content: 'nested' }], rawSessionId: 'r2' },
    },
  });
  assert.equal('memberSessions' in nested.snapshot, false);
  assert.equal('httpMessages' in nested.snapshot.pausedRun, false);
  assert.equal('rawSessionId' in nested.snapshot.pausedRun, false);
});

test('10. CLI permission bucket isolation + content-hashed workspace fingerprint + compactToolHistory currentUser protection', async () => {
  assert.equal(resolveCliPermissionBucket('readonly'), 'readonly');
  assert.equal(resolveCliPermissionBucket('plan'), 'plan');
  assert.equal(resolveCliPermissionBucket('full'), 'full');
  assert.equal(resolveCliPermissionBucket('workspace'), 'workspace');

  const baseWs = process.platform === 'win32' ? 'D:\\Projects\\BucketDemo' : '/tmp/bucket-demo';
  const httpHash = buildSessionSeedHash({ kind: 'claude-cli', model: 'opus', workspaceDir: baseWs, permissionMode: 'workspace', role: 'lead' });
  const cliPlanHash = buildSessionSeedHash({ kind: 'claude-cli', model: 'opus', workspaceDir: baseWs, permissionMode: 'plan', role: 'lead' });
  const cliWriteHash = buildSessionSeedHash({ kind: 'claude-cli', model: 'opus', workspaceDir: baseWs, permissionMode: 'workspace', role: 'lead' });
  const cliFullHash = buildSessionSeedHash({ kind: 'claude-cli', model: 'opus', workspaceDir: baseWs, permissionMode: 'full', role: 'lead' });

  const room = { id: 'r_bucket', members: [{ id: 'lead_1', role: 'lead', kind: 'claude-cli' }] };
  commitMemberSession(room, 'lead_1', {
    expectedEpoch: 1,
    seedHash: httpHash,
    cliSeedHash: cliPlanHash,
    cliPermBucket: 'plan',
    kind: 'claude-cli',
    model: 'opus',
    workspaceDir: baseWs,
    permissionMode: 'workspace',
    sessionId: 'cli_plan_sid_1',
    httpMessages: [{ role: 'user', content: 'plan turn' }, { role: 'assistant', content: 'plan done' }],
  });

  // Plan CLI session hits ONLY plan bucket, never workspace or full!
  assert.equal(resolveReusableMemberSession(room, { id: 'lead_1', role: 'lead', kind: 'claude-cli' }, { seedHash: cliPlanHash, isHttp: false, cliPermBucket: 'plan' }).entry.sessionId, 'cli_plan_sid_1');
  assert.equal(resolveReusableMemberSession(room, { id: 'lead_1', role: 'lead', kind: 'claude-cli' }, { seedHash: cliWriteHash, isHttp: false, cliPermBucket: 'workspace' }).hit, false);
  assert.equal(resolveReusableMemberSession(room, { id: 'lead_1', role: 'lead', kind: 'claude-cli' }, { seedHash: cliFullHash, isHttp: false, cliPermBucket: 'full' }).hit, false);

  // Build content fingerprint and confirm a SECOND edit to an already-dirty tracked file + untracked file both change fingerprint!
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-fp-dirty-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo, windowsHide: true });
    fs.writeFileSync(path.join(tmpRepo, 'a.js'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, windowsHide: true });

    fs.writeFileSync(path.join(tmpRepo, 'a.js'), 'export const x = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'u.js'), 'export const u = 1;\n', 'utf8');
    const fp1 = await buildWorkspaceFingerprint(tmpRepo);

    // Second edit to SAME already-dirty file (porcelain still says ' M a.js') must change fp!
    fs.writeFileSync(path.join(tmpRepo, 'a.js'), 'export const x = 3;\n', 'utf8');
    const fp2 = await buildWorkspaceFingerprint(tmpRepo);
    assert.notEqual(fp2, fp1);

    // Second edit to SAME already-untracked file must also change fp!
    fs.writeFileSync(path.join(tmpRepo, 'u.js'), 'export const u = 2;\n', 'utf8');
    const fp3 = await buildWorkspaceFingerprint(tmpRepo);
    assert.notEqual(fp3, fp2);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // compactToolHistory must never truncate currentUser at protectedUserIdx even when preceded by initialHistory!
  const currPromptText = `[工具执行结果]\nKEEP_CURRENT_PROMPT_INTACT_${'A'.repeat(2000)}`;
  const msgs = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'hist turn 1' },
    { role: 'assistant', content: 'hist ans 1 ' + 'B'.repeat(4000) },
    { role: 'user', content: currPromptText },
    { role: 'assistant', content: 'curr step 1' },
    { role: 'assistant', content: 'curr step 2' },
    { role: 'assistant', content: 'curr step 3' },
  ];
  compactToolHistory(msgs, 8192, 8192, { softCapTokens: 4096, protectedUserIdx: 3 });
  assert.equal(msgs[3].content, currPromptText);
});

test('11. Item C: isolated rework short session policy stays stateless, bounds compact payload, and leaves persistent lead session untouched', () => {
  const hugeDiff = 'D'.repeat(20000);
  const hugeUntracked = 'U'.repeat(15000);
  const hugeReview = 'R'.repeat(6000);
  const hugeContract = 'C'.repeat(8000);
  const hugeGoal = 'G'.repeat(3000);
  const spec = buildCompactReworkPromptSpec({
    goalText: hugeGoal,
    contractText: hugeContract,
    reviewText: hugeReview,
    failedHostVerifyText: 'FAIL: assertion failed on case #42\n' + 'T'.repeat(5000),
    diffStat: 'src/parser.mjs | 42 ++++++----',
    diffText: hugeDiff,
    untrackedText: hugeUntracked,
    taskTitle: '主控统一外科返工 #1',
    taskInstruction: '修复边界条件',
    fileBoundary: '【独占边界】src/parser.mjs',
    previousOutput: 'P'.repeat(2500),
    roundNumber: 1,
  });
  assert.ok(Array.isArray(spec.fixedBlocks) && spec.fixedBlocks.length >= 6);
  const joined = spec.fixedBlocks.join('\n\n');
  assert.ok(joined.includes('独立短会话返工模式'));
  assert.ok(joined.includes('冻结接口契约'));
  assert.ok(joined.includes('质量审查官返工清单 · 第 1 轮'));
  assert.ok(joined.includes('主机测试失败输出'));
  assert.ok(joined.includes('src/parser.mjs | 42'));
  assert.ok(joined.includes('请用读文件工具定向查看相关文件'));
  // Strictly bounded well below the old 24KB+ unbounded snowball
  assert.ok(joined.length < 24000, `expected bounded compact rework prompt < 24000 chars, got ${joined.length}`);
  assert.ok(spec.optionalBlocks.length === 1 && spec.optionalBlocks[0].text.length <= 820);

  const policy = buildIsolatedReworkSessionPolicy({ promptSpec: spec, reason: 'lead_review_rework_isolated' });
  assert.equal(policy.mode, 'stateless');
  assert.equal(policy.isolatedRework, true);
  assert.equal(policy.reason, 'lead_review_rework_isolated');
  assert.equal(policy.coldUserPromptOrSpec, spec);
  assert.equal(policy.resumeUserPromptOrSpec, spec);

  // Confirm room's persistent lead session remains completely untouched when a stateless rework policy is constructed
  const room = { id: 'r_iso', members: [{ id: 'lead_1', role: 'lead', kind: 'agy-cli' }] };
  const seedHash = buildSessionSeedHash({ kind: 'agy-cli', model: 'm1', workspaceDir: 'D:\\Ws', permissionMode: 'full', role: 'lead' });
  commitMemberSession(room, 'lead_1', {
    expectedEpoch: 1,
    seedHash,
    cliSeedHash: seedHash,
    cliPermBucket: 'full',
    kind: 'agy-cli',
    model: 'm1',
    workspaceDir: 'D:\\Ws',
    permissionMode: 'full',
    sessionId: 'lead_persistent_conv_001',
  });
  assert.equal(room.memberSessions.byMember.lead_1.sessionId, 'lead_persistent_conv_001');
  assert.equal(policy.mode === 'lead-persistent', false);

  // Post-rework state sync attaches compact verified metadata WITHOUT mutating sessionId or turnCount
  const synced = recordIsolatedReworkOutcome(room, 'lead_1', {
    summary: '修复 parser 边界条件并全测绿灯',
    changedFiles: ['src/parser.mjs'],
    testStatus: 'passed',
    workspaceFingerprint: 'git:abc:def',
    roundNumber: 1,
  });
  assert.equal(synced, true);
  assert.equal(room.memberSessions.byMember.lead_1.sessionId, 'lead_persistent_conv_001');
  assert.equal(room.memberSessions.byMember.lead_1.turnCount, 1);
  assert.equal(room.memberSessions.byMember.lead_1.lastIsolatedRework.testStatus, 'passed');
  assert.deepEqual(room.memberSessions.byMember.lead_1.lastIsolatedRework.changedFiles, ['src/parser.mjs']);

  // Next normal commit clears consumed lastIsolatedRework
  commitMemberSession(room, 'lead_1', {
    expectedEpoch: 1,
    seedHash,
    cliSeedHash: seedHash,
    cliPermBucket: 'full',
    kind: 'agy-cli',
    model: 'm1',
    workspaceDir: 'D:\\Ws',
    permissionMode: 'full',
    sessionId: 'lead_persistent_conv_001',
  });
  assert.equal(room.memberSessions.byMember.lead_1.lastIsolatedRework, null);
  assert.equal(room.memberSessions.byMember.lead_1.turnCount, 2);
});

test('12. Item E: detectParallelMultiModuleWorkload marks single-dir serial pipeline as lowDecomposability while keeping multi-dir modules parallel', () => {
  const lightWorker = [{ id: 'w1', role: 'worker-light', enabled: true }];
  const tmpPipeline = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-pipe-e-'));
  const tmpMulti = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-multi-e-'));
  try {
    fs.mkdirSync(path.join(tmpPipeline, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpPipeline, 'SPEC.md'), '# Spec\n' + 'x'.repeat(12000), 'utf8');
    fs.writeFileSync(path.join(tmpPipeline, 'src/lexer.mjs'), 'export function lex() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpPipeline, 'src/parser.mjs'), 'export function parse() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpPipeline, 'src/evaluator.mjs'), 'export function evaluate() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpPipeline, 'src/engine.mjs'), 'export function run() {}\n', 'utf8');

    const pipeRes = detectParallelMultiModuleWorkload({
      prompt: '请按 SPEC.md 补全整套 lexer -> parser -> evaluator -> engine 流水线。',
      workspaceDir: tmpPipeline,
      enabledLightWorkers: lightWorker,
      tier: 'complex',
    });
    assert.equal(pipeRes.isMultiModuleParallel, false);
    assert.equal(pipeRes.lowDecomposability, true);
    assert.equal(pipeRes.workspaceCodeDirs, 1);

    // Control-group bypass (collab-full / forceFullWorkflow): respectLowDecomposability=false preserves isMultiModuleParallel=true
    const pipeFullBypass = detectParallelMultiModuleWorkload({
      prompt: '请按 SPEC.md 补全整套 lexer -> parser -> evaluator -> engine 流水线。',
      workspaceDir: tmpPipeline,
      enabledLightWorkers: lightWorker,
      tier: 'complex',
      respectLowDecomposability: false,
    });
    assert.equal(pipeFullBypass.isMultiModuleParallel, true);

    fs.mkdirSync(path.join(tmpMulti, 'src/storage'), { recursive: true });
    fs.writeFileSync(path.join(tmpMulti, 'SPEC.md'), '# Spec\n' + 'y'.repeat(12000), 'utf8');
    fs.writeFileSync(path.join(tmpMulti, 'src/clock.mjs'), 'export const clock = {};\n', 'utf8');
    fs.writeFileSync(path.join(tmpMulti, 'src/retry.mjs'), 'export const retry = {};\n', 'utf8');
    fs.writeFileSync(path.join(tmpMulti, 'src/storage/memory.mjs'), 'export const mem = {};\n', 'utf8');
    fs.writeFileSync(path.join(tmpMulti, 'src/engine.mjs'), 'export const engine = {};\n', 'utf8');

    const multiRes = detectParallelMultiModuleWorkload({
      prompt: '请按 SPEC.md 补全工作流引擎及存储适配器、重试策略与时钟模块。',
      workspaceDir: tmpMulti,
      enabledLightWorkers: lightWorker,
      tier: 'complex',
    });
    assert.equal(multiRes.lowDecomposability, false);
    assert.equal(multiRes.isMultiModuleParallel, true);
    assert.equal(multiRes.workspaceCodeDirs, 2);
  } finally {
    fs.rmSync(tmpPipeline, { recursive: true, force: true });
    fs.rmSync(tmpMulti, { recursive: true, force: true });
  }
});
