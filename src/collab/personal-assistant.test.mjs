import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeWorkspaceLockKey,
  normalizeAssistantDispatchMode,
  buildAssistantSessionKey,
  ensureAssistantThread,
  appendAssistantMessage,
  extractAssistantDispatchProposal,
  storeAssistantProposal,
  claimAssistantProposal,
  finalizeProposalClaim,
  bindProposalRunId,
  rollbackProposalClaim,
  cancelAssistantProposal,
  buildAssistantDispatchBrief,
  recordWorkflowDigestToAssistant,
  consumePendingDigestBridge,
  restorePendingDigestBridge,
  buildAssistantPrompts,
  shouldAutoDispatchProposal,
  hasAutoDispatchedTurn,
  markAutoDispatchedTurn,
  sanitizeAssistantThreadForViewer,
} from './personal-assistant.js';

import {
  buildSessionSeedHash,
  commitMemberSession,
  resolveReusableMemberSession,
  invalidateMemberSession,
  stripPrivateSessionFields,
} from './member-sessions.js';

test('session key isolation keeps assistant slot separate from workflow lead slot', () => {
  const room = { id: 'room_1', ownerId: 'u_owner', members: [{ id: 'm_lead', role: 'lead', kind: 'codex-cli' }] };
  const lead = room.members[0];
  const aKey = buildAssistantSessionKey({ roomId: room.id, userId: 'u_owner', memberId: lead.id, role: 'assistant' });
  const aKeyOtherUser = buildAssistantSessionKey({ roomId: room.id, userId: 'u_other', memberId: lead.id, role: 'assistant' });
  assert.notEqual(aKey, lead.id);
  assert.notEqual(aKey, aKeyOtherUser);

  const leadSeed = buildSessionSeedHash({ kind: 'codex-cli', model: 'gpt-5', workspaceDir: 'D:/repo', permissionMode: 'workspace', role: 'lead' });
  const assistSeed = buildSessionSeedHash({ kind: 'codex-cli', model: 'gpt-5', workspaceDir: 'D:/repo', permissionMode: 'readonly', role: 'assistant' });
  assert.notEqual(leadSeed, assistSeed);

  // Commit workflow lead session and assistant session independently.
  const c1 = commitMemberSession(room, lead.id, {
    seedHash: leadSeed,
    cliSeedHash: leadSeed,
    cliPermBucket: 'workspace',
    kind: 'codex-cli',
    model: 'gpt-5',
    workspaceDir: 'D:/repo',
    permissionMode: 'workspace',
    sessionId: 'sid_workflow_lead_001',
  });
  const c2 = commitMemberSession(room, aKey, {
    seedHash: assistSeed,
    cliSeedHash: assistSeed,
    cliPermBucket: 'readonly',
    kind: 'codex-cli',
    model: 'gpt-5',
    workspaceDir: 'D:/repo',
    permissionMode: 'readonly',
    sessionId: 'sid_assistant_001',
  });
  assert.equal(c1.committed, true);
  assert.equal(c2.committed, true);

  const rLead = resolveReusableMemberSession(room, lead, { seedHash: leadSeed, isHttp: false, cliPermBucket: 'workspace' });
  const rAssist = resolveReusableMemberSession(room, lead, { seedHash: assistSeed, isHttp: false, cliPermBucket: 'readonly', sessionKey: aKey });
  assert.equal(rLead.hit, true);
  assert.equal(rLead.entry.sessionId, 'sid_workflow_lead_001');
  assert.equal(rAssist.hit, true);
  assert.equal(rAssist.entry.sessionId, 'sid_assistant_001');

  // Resetting assistant session MUST NOT invalidate workflow lead session.
  invalidateMemberSession(room, aKey, { reason: 'assistant_reset' });
  const rAssistAfter = resolveReusableMemberSession(room, lead, { seedHash: assistSeed, isHttp: false, cliPermBucket: 'readonly', sessionKey: aKey });
  const rLeadAfter = resolveReusableMemberSession(room, lead, { seedHash: leadSeed, isHttp: false, cliPermBucket: 'workspace' });
  assert.equal(rAssistAfter.hit, false);
  assert.equal(rLeadAfter.hit, true);
  assert.equal(rLeadAfter.entry.sessionId, 'sid_workflow_lead_001');
});

test('privacy invariant strips assistantThreads from relay and co-commander views', () => {
  const room = { id: 'room_priv', ownerId: 'u_owner', hostUserId: 'u_owner' };
  const tOwner = ensureAssistantThread(room, 'u_owner');
  appendAssistantMessage(tOwner, { type: 'user', senderId: 'u_owner', text: '私人思考：不要给副指挥看' });
  const tCo = ensureAssistantThread(room, 'u_co');
  appendAssistantMessage(tCo, { type: 'user', senderId: 'u_co', text: '另一位用户线程' });

  const ownerView = sanitizeAssistantThreadForViewer(room, { viewerRole: 'owner', viewerUserId: 'u_owner', forRelay: false });
  assert.ok(ownerView);
  assert.equal(ownerView.messages.length, 1);
  assert.match(ownerView.messages[0].text, /私人思考/);

  const relayView = sanitizeAssistantThreadForViewer(room, { viewerRole: 'owner', viewerUserId: 'u_owner', forRelay: true });
  assert.equal(relayView, null);

  const coView = sanitizeAssistantThreadForViewer(room, { viewerRole: 'co-commander', viewerUserId: 'u_co', forRelay: false });
  assert.equal(coView, null);

  const stripped = stripPrivateSessionFields({ ...room, snapshot: { ...room } });
  assert.equal('assistantThreads' in stripped, false);
  assert.equal('assistantThreads' in stripped.snapshot, false);
});

test('extractAssistantDispatchProposal parses fenced proposal, strips raw block, and redacts secrets', () => {
  const raw = [
    '我已经读完 `src/auth.js`，定位到 token 刷新竞态问题。建议交给工作流按模块修复并补单测。',
    '```assistant-dispatch',
    JSON.stringify({
      title: '修复 Token 刷新并发竞态',
      goal: '在 src/auth.js 增加单飞刷新锁并补充并发单测，避免使用硬编码 sk-1234567890abcdef1234',
      facts: ['src/auth.js:88 并发调用会触发两次 POST /refresh'],
      rejectedApproaches: ['不要用 setTimeout 延迟规避'],
      constraints: ['不要改登录接口返回格式'],
      filesHint: ['src/auth.js', 'test/auth.test.mjs'],
      acceptance: 'node --test test/auth.test.mjs 全过',
      reason: '涉及并发锁与多测试场景，需要独立审查验证',
    }),
    '```',
  ].join('\n\n');

  const { displayText, proposal } = extractAssistantDispatchProposal(raw, { workspaceRevision: 'a1b2c3d (clean)' });
  assert.ok(proposal);
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.forceFullWorkflow, false);
  assert.equal(proposal.title, '修复 Token 刷新并发竞态');
  assert.equal(proposal.workspaceRevision, 'a1b2c3d (clean)');
  assert.equal(proposal.facts.length, 1);
  assert.equal(proposal.rejectedApproaches.length, 1);
  assert.equal(proposal.constraints.length, 1);
  assert.deepEqual(proposal.filesHint, ['src/auth.js', 'test/auth.test.mjs']);
  assert.doesNotMatch(proposal.goal, /sk-1234567890/);
  assert.match(proposal.goal, /\[REDACTED\]/);
  assert.doesNotMatch(displayText, /assistant-dispatch/);
  assert.match(displayText, /定位到 token 刷新竞态问题/);

  // Fallback ```json with action=dispatch_workflow
  const fallbackRaw = '建议派发：\n```json\n{"action":"dispatch_workflow","title":"补全导出","goal":"支持 CSV 导出"}\n```';
  const fb = extractAssistantDispatchProposal(fallbackRaw);
  assert.ok(fb.proposal);
  assert.equal(fb.proposal.title, '补全导出');

  // Regular chat must not produce a proposal
  const normal = extractAssistantDispatchProposal('这个报错是因为环境变量没配好，你可以先检查 `.env` 文件。');
  assert.equal(normal.proposal, null);
  assert.match(normal.displayText, /环境变量/);
});

test('claimAssistantProposal prevents duplicate double-click dispatches and keeps forceFullWorkflow=false by default', () => {
  const room = { id: 'room_claim', ownerId: 'u1' };
  const thread = ensureAssistantThread(room, 'u1');
  const { proposal } = extractAssistantDispatchProposal(
    '```assistant-dispatch\n{"title":"重构日志","goal":"统一日志格式","acceptance":"npm test"}\n```',
  );
  storeAssistantProposal(thread, proposal);

  // First atomic claim succeeds and transitions immediately to dispatching
  const first = claimAssistantProposal(thread, proposal.id, { goal: '统一 JSON 日志格式并保留字段' });
  assert.equal(first.ok, true);
  assert.equal(first.proposal.status, 'dispatching');
  assert.equal(first.proposal.forceFullWorkflow, false);
  assert.equal(first.proposal.goal, '统一 JSON 日志格式并保留字段');

  // Concurrent double-click fails with 409
  const second = claimAssistantProposal(thread, proposal.id, {});
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
  assert.equal(second.code, 'PROPOSAL_ALREADY_CLAIMED');

  // Rollback restores pending if startLocalWorkflowRun fails
  rollbackProposalClaim(thread, proposal.id, 'workspace locked');
  assert.equal(thread.proposals[proposal.id].status, 'pending');

  // Re-claim with explicit forceFullWorkflow=true + finalize
  const third = claimAssistantProposal(thread, proposal.id, { forceFullWorkflow: true });
  assert.equal(third.ok, true);
  assert.equal(third.proposal.forceFullWorkflow, true);
  finalizeProposalClaim(thread, proposal.id, { runId: 'run_xyz', queued: false });
  assert.equal(thread.proposals[proposal.id].status, 'dispatched');
  assert.equal(thread.proposals[proposal.id].dispatchedRunId, 'run_xyz');

  // Cancel on already dispatched proposal is rejected
  const cancelRes = cancelAssistantProposal(thread, proposal.id);
  assert.equal(cancelRes.ok, false);
});

test('buildAssistantDispatchBrief carries facts, rejectedApproaches, constraints, and workspaceRevision', () => {
  const { proposal } = extractAssistantDispatchProposal(
    '```assistant-dispatch\n{"title":"优化缓存","goal":"加 LRU 上限","facts":["cache.js 无淘汰机制"],"rejectedApproaches":["不要引入 Redis"],"constraints":["零外部依赖"],"filesHint":["src/cache.js"],"acceptance":"node --test"}\n```',
    { workspaceRevision: '9f8e7d6 (+1 dirty)' },
  );
  const { brief, workflowPrompt } = buildAssistantDispatchBrief(proposal, { userId: 'u1' });
  assert.equal(brief.source, 'personal-assistant');
  assert.equal(brief.workspaceRevision, '9f8e7d6 (+1 dirty)');
  assert.deepEqual(brief.rejectedApproaches, ['不要引入 Redis']);
  assert.deepEqual(brief.evidence, ['cache.js 无淘汰机制']);
  assert.match(brief.summary, /已排除方案/);
  assert.match(brief.sharedContract, /零外部依赖/);
  assert.match(workflowPrompt, /分析基准版本：9f8e7d6/);
});

test('recordWorkflowDigestToAssistant deduplicates by runId and guards against out-of-order older completions', () => {
  const room = { id: 'room_dig', ownerId: 'u1' };
  const thread = ensureAssistantThread(room, 'u1');

  const r1 = recordWorkflowDigestToAssistant(thread, {
    runId: 'run_new',
    status: 'passed',
    title: '新任务',
    summary: '已完成新任务并通过审查',
    verdict: 'PASS',
    changedFiles: ['src/a.js'],
    completedAt: 2000,
  });
  assert.equal(r1.recorded, true);
  assert.equal(r1.isOutOfOrderOld, false);
  assert.equal(thread.pendingDigestBridge.length, 1);

  // Duplicate runId is ignored
  const dup = recordWorkflowDigestToAssistant(thread, {
    runId: 'run_new',
    status: 'failed',
    title: '重复回报',
    completedAt: 3000,
  });
  assert.equal(dup.recorded, false);
  assert.equal(dup.reason, 'duplicate_run_id');

  // Out-of-order older completion is recorded in history but does NOT overwrite newer bridge
  const old = recordWorkflowDigestToAssistant(thread, {
    runId: 'run_old',
    status: 'stopped',
    title: '旧任务',
    completedAt: 1000,
  });
  assert.equal(old.recorded, true);
  assert.equal(old.isOutOfOrderOld, true);
  assert.equal(thread.pendingDigestBridge.length, 1);
  assert.equal(thread.pendingDigestBridge[0].runId, 'run_new');

  // Consume bridge once and verify prompt injection
  const bridged = consumePendingDigestBridge(thread);
  assert.equal(bridged.length, 1);
  assert.equal(thread.pendingDigestBridge.length, 0);

  const { systemPrompt, userPrompt } = buildAssistantPrompts({
    room: { name: '测试项目', workspaceDir: 'D:/repo', members: [{ role: 'worker', enabled: true }] },
    leadMember: { name: '主控助手' },
    userMessage: '刚刚那个任务改了哪些文件？',
    thread,
    workflowStatus: { running: true, stage: '审查中', elapsedSec: 42, prompt: '修复登录' },
    workspaceRevision: 'abc1234 (clean)',
    bridgeDigests: bridged,
    isResumed: false,
  });
  assert.match(systemPrompt, /严格只读边界/);
  assert.match(systemPrompt, /assistant-dispatch/);
  assert.match(userPrompt, /后台工作流实时状态/);
  assert.match(userPrompt, /最近一次后台工作流交卷回报/);
  assert.match(userPrompt, /src\/a\.js/);
});

test('normalizeWorkspaceLockKey canonicalizes paths across slash/case differences', () => {
  const k1 = normalizeWorkspaceLockKey('D:/Repo/Sub/../App');
  const k2 = normalizeWorkspaceLockKey('d:\\repo\\app\\');
  if (process.platform === 'win32') {
    assert.equal(k1, k2);
  } else {
    assert.ok(k1.length > 0 && k2.length > 0);
  }
});

test('queued proposal stores queueItemId separately and atomically backfills real runId on start', () => {
  const room = { id: 'room_q', ownerId: 'u1' };
  const thread = ensureAssistantThread(room, 'u1');
  const { proposal } = extractAssistantDispatchProposal(
    '```assistant-dispatch\n{"title":"排队任务","goal":"测试排队回填"}\n```',
  );
  storeAssistantProposal(thread, proposal);
  assert.equal(claimAssistantProposal(thread, proposal.id).ok, true);
  finalizeProposalClaim(thread, proposal.id, { queueItemId: 'q_001', queued: true });
  assert.equal(thread.proposals[proposal.id].queued, true);
  assert.equal(thread.proposals[proposal.id].queueItemId, 'q_001');
  assert.equal(thread.proposals[proposal.id].dispatchedRunId, '');

  bindProposalRunId(thread, proposal.id, 'run_real_999');
  assert.equal(thread.proposals[proposal.id].queued, false);
  assert.equal(thread.proposals[proposal.id].queueItemId, 'q_001');
  assert.equal(thread.proposals[proposal.id].dispatchedRunId, 'run_real_999');

  // restorePendingDigestBridge deduplicates by runId
  const d1 = { runId: 'run_a', title: 'A' };
  const d2 = { runId: 'run_b', title: 'B' };
  thread.pendingDigestBridge = [d1];
  const restored = restorePendingDigestBridge(thread, [d1, d2]);
  assert.equal(restored.length, 2);
  assert.deepEqual(restored.map((x) => x.runId), ['run_a', 'run_b']);
});

test('shouldAutoDispatchProposal enforces all P0 safety gates (idle-only, no attachments, owner-only, turnId dedupe)', () => {
  const base = {
    dispatchMode: 'auto',
    isOwnerInitiated: true,
    workflowRunning: false,
    workflowPaused: false,
    workflowQueuedCount: 0,
    hasAttachments: false,
    hasWorkspace: true,
    workspaceReadonly: false,
    turnId: 'aturn_01',
    alreadyAutoDispatchedForTurn: false,
  };
  assert.equal(shouldAutoDispatchProposal(base).allow, true);
  assert.equal(shouldAutoDispatchProposal({ ...base, dispatchMode: 'confirm' }).code, 'MODE_CONFIRM');
  assert.equal(shouldAutoDispatchProposal({ ...base, isOwnerInitiated: false }).code, 'NOT_OWNER_TURN');
  assert.equal(shouldAutoDispatchProposal({ ...base, alreadyAutoDispatchedForTurn: true }).code, 'DUPLICATE_TURN');
  assert.equal(shouldAutoDispatchProposal({ ...base, hasAttachments: true }).code, 'ATTACHMENT_CONFIRM_REQUIRED');
  assert.equal(shouldAutoDispatchProposal({ ...base, attachmentTainted: true }).code, 'ATTACHMENT_TAINTED');
  assert.equal(shouldAutoDispatchProposal({ ...base, hasWorkspace: false }).code, 'NO_WORKSPACE');
  assert.equal(shouldAutoDispatchProposal({ ...base, workspaceReadonly: true }).code, 'WORKSPACE_READONLY');
  assert.equal(shouldAutoDispatchProposal({ ...base, workflowRunning: true }).code, 'WORKFLOW_BUSY');
  assert.equal(shouldAutoDispatchProposal({ ...base, workflowPaused: true }).code, 'WORKFLOW_BUSY');
  assert.equal(shouldAutoDispatchProposal({ ...base, workflowQueuedCount: 1 }).code, 'WORKFLOW_BUSY');

  const room = { id: 'room_auto', ownerId: 'u1', assistantDispatchMode: 'auto' };
  const thread = ensureAssistantThread(room, 'u1');
  assert.equal(hasAutoDispatchedTurn(thread, 'aturn_01'), false);
  assert.equal(markAutoDispatchedTurn(thread, 'aturn_01'), true);
  assert.equal(markAutoDispatchedTurn(thread, 'aturn_01'), false);
  assert.equal(hasAutoDispatchedTurn(thread, 'aturn_01'), true);

  // Attachment metadata stored safely without base64 blobs
  const msg = appendAssistantMessage(thread, {
    type: 'user',
    senderId: 'u1',
    text: '看这张截图',
    attachments: [{ name: 'err.png', mime: 'image/png', size: 2048, data: 'HUGE_BASE64_SHOULD_NOT_BE_STORED' }],
  });
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].isImage, true);
  assert.equal(msg.attachments[0].purged, true);
  assert.equal('data' in msg.attachments[0], false);

  assert.equal(normalizeAssistantDispatchMode('auto'), 'auto');
  assert.equal(normalizeAssistantDispatchMode('weird'), 'confirm');
  const pub = sanitizeAssistantThreadForViewer(room, { viewerRole: 'owner', viewerUserId: 'u1' });
  assert.equal(pub.dispatchMode, 'auto');
});

test('creative room assistant prompts inject comfyContext on both cold and resumed turns and redact comfyActions for relay', () => {
  const room = {
    id: 'room_comfy_pa',
    name: '创作室 · Anima',
    ownerId: 'u_owner',
    hostUserId: 'u_owner',
    comfyStudioEnabled: true,
    comfyWorkflowId: 'cwf_1',
    workspaceDir: 'D:/AgentChat-ComfyWorkspace',
    members: [{ id: 'm_lead', role: 'lead', name: '工作流架构师', enabled: true }],
  };
  const thread = ensureAssistantThread(room, 'u_owner');
  thread.comfyActions.ca_1 = {
    id: 'ca_1',
    kind: 'forward',
    workflowId: 'cwf_1',
    status: 'applied',
    risk: 'low',
    hasMutation: true,
    hasRun: false,
    summary: '步数 12 -> 16',
    ops: [{ type: 'patch_params', risk: 'low', text: '采样步数：12 → 16' }],
    before: { rawGraph: { secret: 'strip-me' } },
  };

  const cold = buildAssistantPrompts({
    room,
    leadMember: room.members[0],
    userMessage: '能看到创作台吗？',
    thread,
    isResumed: false,
    comfyContext: { promptText: '当前绑定工作流：Anima Turbo v1.1（steps=12）' },
    comfyProtocolText: '【创作工作流直接调整协议】\n```comfy-action```',
  });
  assert.match(cold.systemPrompt, /ComfyUI 创作室（「创作室 · Anima」）的资深视觉总监与提示词专家/);
  assert.match(cold.systemPrompt, /comfy-action/);
  assert.match(cold.userPrompt, /ComfyUI 创作台实时状态/);
  assert.match(cold.userPrompt, /Anima Turbo v1\.1/);

  const resumed = buildAssistantPrompts({
    room,
    leadMember: room.members[0],
    userMessage: '改好之后再告诉我',
    thread,
    isResumed: true,
    comfyContext: { promptText: '当前绑定工作流：Anima Turbo v1.1（steps=16）' },
    comfyProtocolText: '【创作工作流直接调整协议】',
  });
  assert.match(resumed.userPrompt, /每轮自动刷新/);
  assert.match(resumed.userPrompt, /steps=16/);

  const ownerView = sanitizeAssistantThreadForViewer(room, { viewerRole: 'owner', viewerUserId: 'u_owner', forRelay: false });
  assert.ok(ownerView.comfyActions.ca_1);
  assert.equal('before' in ownerView.comfyActions.ca_1, false);
  assert.equal(ownerView.comfyActions.ca_1.reversible, true);

  assert.equal(sanitizeAssistantThreadForViewer(room, { viewerRole: 'owner', viewerUserId: 'u_owner', forRelay: true }), null);
  assert.equal(sanitizeAssistantThreadForViewer(room, { viewerRole: 'co-commander', viewerUserId: 'u_co', forRelay: false }), null);
});
