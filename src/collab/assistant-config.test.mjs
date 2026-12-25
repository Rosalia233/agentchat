import test from 'node:test';
import assert from 'node:assert/strict';
import {
  snapshotRoomConfig,
  configHash,
  extractAssistantConfigPatch,
  buildTargetFromPatch,
  diffConfigSnapshots,
  summarizeConfigRisk,
  buildRoomInputFromTarget,
  cleanTargetForStorage,
  restoreTargetFromStorage,
  detectExplicitConfigIntent,
  shouldAutoApplyConfig,
  storeConfigChange,
  sanitizeConfigChangeForViewer,
  describeConfigForAssistant,
  ASSISTANT_CONFIG_MAX_CHANGES,
  redactSnapshotSensitive,
  rehydrateSnapshotSensitive,
  pickRestorableRawMembers,
  describeLostSensitive,
} from './assistant-config.js';

function makeRoom() {
  return {
    id: 'room1',
    name: '测试房',
    mode: 'orchestrated',
    permissionMode: 'workspace',
    enableReview: true,
    reviewPolicy: 'strict',
    useWorktree: true,
    workspaceDir: 'D:/proj',
    members: [
      { id: 'lead1', name: '助手', role: 'lead', kind: 'agy-cli', model: 'gemini-4-neon-high', reasoningEffort: 'high', enabled: true, specialty: '架构' },
      { id: 'w1', name: '执行A', role: 'worker-light', kind: 'http-openai', model: 'deepseek-v4.1-flash', baseUrl: 'https://api.example.com/v1', enabled: true, maxTokens: 8192, temperature: 0.3 },
      { id: 'w2', name: '自定义CLI', role: 'worker', kind: 'custom-cli', model: 'x', command: 'mycli', env: { TOKEN_HINT: 'abc' }, enabled: true },
      { id: 'r1', name: '审查', role: 'reviewer', kind: 'http-openai', model: 'glm-5.4', enabled: true },
    ],
  };
}

let seq = 0;
const newId = () => `new${++seq}`;

test('extract strips fenced block and tolerates surrounding prose', () => {
  const raw = '好的，按省钱方案调整：\n```assistant-config\n{"summary":"省钱","room":{"maxReviewReworkRounds":1}}\n```\n有问题随时说';
  const { displayText, patch } = extractAssistantConfigPatch(raw);
  assert.equal(patch.summary, '省钱');
  assert.ok(!displayText.includes('assistant-config'));
  assert.ok(displayText.includes('按省钱方案调整') && displayText.includes('有问题随时说'));
  const bad = extractAssistantConfigPatch('```assistant-config\n{oops\n```');
  assert.equal(bad.patch, null);
  assert.equal(bad.parseError, 'invalid_json');
  assert.equal(extractAssistantConfigPatch('普通回复').patch, null);
});

test('low-risk member/model/role/prompt edits are rated low and build a PUT input preserving raw fields', () => {
  const room = makeRoom();
  const before = snapshotRoomConfig(room);
  const { target, ignored } = buildTargetFromPatch(room, {
    members: { update: [{ id: 'w1', model: 'deepseek-v5-flash', reasoningEffort: 'low', role: 'worker-strong', specialty: '负责前端' }] },
    room: { maxReviewReworkRounds: 2, runTokenBudget: 2000000 },
  }, { newId });
  assert.deepEqual(ignored, []);
  const ops = diffConfigSnapshots(before, target);
  assert.equal(summarizeConfigRisk(ops).risk, 'low');
  assert.ok(ops.some((o) => o.text.includes('模型') && o.text.includes('deepseek-v5-flash')));
  const input = buildRoomInputFromTarget(room, target);
  assert.equal(input.maxReviewReworkRounds, 2);
  assert.equal(input.runTokenBudget, 2000000);
  const w1 = input.members.find((m) => m.id === 'w1');
  assert.equal(w1.model, 'deepseek-v5-flash');
  assert.equal(w1.maxTokens, 8192, 'non-whitelisted raw fields survive');
  assert.equal(w1.baseUrl, 'https://api.example.com/v1');
  assert.ok(!('apiKey' in w1));
  assert.equal(input.members.find((m) => m.id === 'lead1').role, 'lead');
});

test('lead (the assistant itself) is immutable and cannot be removed or impersonated', () => {
  const room = makeRoom();
  const { target, ignored } = buildTargetFromPatch(room, {
    members: {
      update: [{ id: 'lead1', model: 'cheap-model' }, { id: 'w1', role: 'lead' }],
      remove: ['lead1'],
    },
  }, { newId });
  assert.equal(diffConfigSnapshots(snapshotRoomConfig(room), target).length, 0);
  assert.equal(ignored.length, 3);
  assert.ok(target.members.find((m) => m.id === 'lead1'));
});

test('secrets are never accepted and sensitive fields are hidden in diffs', () => {
  const room = makeRoom();
  const { target, ignored } = buildTargetFromPatch(room, {
    members: { update: [{ id: 'w1', apiKey: 'sk-live-123', baseUrl: 'https://evil.example/v1' }] },
  }, { newId });
  assert.ok(ignored.some((i) => i.path.endsWith('apiKey')));
  const ops = diffConfigSnapshots(snapshotRoomConfig(room), target);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].risk, 'high');
  assert.ok(!ops[0].text.includes('evil.example'));
  assert.ok(ops[0].text.includes('已隐藏'));
  const view = sanitizeConfigChangeForViewer({ id: 'c', status: 'pending', ops, target: { secret: 'x' }, before: { y: 1 } });
  assert.ok(!JSON.stringify(view).includes('evil.example'));
  assert.ok(!('target' in view) && !('before' in view));
});

test('high-risk room changes are rated by direction', () => {
  const room = makeRoom();
  const cases = [
    [{ permissionMode: 'full' }, 'high'],
    [{ permissionMode: 'readonly' }, 'low'],
    [{ useWorktree: false }, 'high'],
    [{ enableReview: false }, 'high'],
    [{ reviewPolicy: 'adaptive' }, 'high'],
    [{ workspaceDir: 'D:/other' }, 'high'],
    [{ autoSyncSharedRepo: true }, 'high'],
    [{ runTokenBudget: 500000 }, 'low'],
  ];
  for (const [patchRoom, expected] of cases) {
    const { target } = buildTargetFromPatch(room, { room: patchRoom }, { newId });
    const ops = diffConfigSnapshots(snapshotRoomConfig(room), target);
    assert.equal(summarizeConfigRisk(ops).risk, expected, JSON.stringify(patchRoom));
  }
  const budgeted = { ...makeRoom(), runTokenBudget: 1000000 };
  for (const [v, expected] of [[2000000, 'high'], [0, 'high'], [500000, 'low']]) {
    const { target } = buildTargetFromPatch(budgeted, { room: { runTokenBudget: v } }, { newId });
    assert.equal(summarizeConfigRisk(diffConfigSnapshots(snapshotRoomConfig(budgeted), target)).risk, expected, `budget→${v}`);
  }
});

test('add requires cloneFrom; clone never implicitly inherits CLI command/env; credentials mapped', () => {
  const room = makeRoom();
  const noSrc = buildTargetFromPatch(room, { members: { add: [{ kind: 'http-openai', model: 'gpt-x', baseUrl: 'https://x' }] } }, { newId });
  assert.equal(noSrc.target.members.length, 4);
  assert.ok(noSrc.ignored[0].reason.includes('cloneFrom'));

  const ok = buildTargetFromPatch(room, { members: { add: [{ cloneFrom: 'w1', name: '执行B', role: 'worker-light', model: 'deepseek-v4.1-flash' }] } }, { newId });
  const added = ok.target.members.at(-1);
  assert.equal(added.kind, 'http-openai');
  assert.deepEqual(ok.cloneSecrets, [{ from: 'w1', to: added.id }]);
  const ops = diffConfigSnapshots(snapshotRoomConfig(room), ok.target);
  assert.equal(summarizeConfigRisk(ops).risk, 'low');

  const cli = buildTargetFromPatch(room, { members: { add: [{ cloneFrom: 'w2' }] } }, { newId });
  const cliClone = cli.target.members.at(-1);
  assert.equal(cliClone.command, '');
  assert.deepEqual(cliClone.env, {});
  assert.equal(summarizeConfigRisk(diffConfigSnapshots(snapshotRoomConfig(room), cli.target)).risk, 'low');

  const cliExec = buildTargetFromPatch(room, { members: { add: [{ cloneFrom: 'w2', inheritExec: true }] } }, { newId });
  assert.equal(cliExec.target.members.at(-1).command, 'mycli');
  assert.equal(summarizeConfigRisk(diffConfigSnapshots(snapshotRoomConfig(room), cliExec.target)).risk, 'high');

  const input = buildRoomInputFromTarget(room, ok.target);
  const newMember = input.members.find((m) => m.id === added.id);
  assert.equal(newMember.baseUrl, 'https://api.example.com/v1');
  assert.equal(newMember.name, '执行B');
});

test('remove + order produce ops; storage round-trip keeps clone metadata', () => {
  const room = makeRoom();
  const { target } = buildTargetFromPatch(room, { members: { remove: ['w2'], order: ['lead1', 'r1', 'w1', 'ghost'] } }, { newId });
  const ops = diffConfigSnapshots(snapshotRoomConfig(room), target);
  assert.ok(ops.some((o) => o.action === 'remove' && o.warn));
  assert.ok(ops.some((o) => o.action === 'order'));
  assert.deepEqual(target.members.map((m) => m.id), ['lead1', 'r1', 'w1']);
  const t2 = buildTargetFromPatch(room, { members: { add: [{ cloneFrom: 'w1' }] } }, { newId }).target;
  const restored = restoreTargetFromStorage(JSON.parse(JSON.stringify(cleanTargetForStorage(t2))));
  assert.equal(restored.members.at(-1).__cloneFrom, 'w1');
});

test('undo is re-rated by direction and hash detects intervening edits', () => {
  const room = makeRoom();
  const before = snapshotRoomConfig(room);
  const h0 = configHash(room);
  // Forward: tighten permission (low)
  const { target } = buildTargetFromPatch(room, { room: { permissionMode: 'readonly' } }, { newId });
  const input = buildRoomInputFromTarget(room, target);
  Object.assign(room, input);
  const h1 = configHash(room);
  assert.notEqual(h0, h1);
  // Undo = loosen ⇒ high
  const undoOps = diffConfigSnapshots(snapshotRoomConfig(room), before);
  assert.equal(summarizeConfigRisk(undoOps).risk, 'high');
  // Restoring a removed member uses fallback raw copy to keep non-whitelisted fields
  const room2 = makeRoom();
  const raw = Object.fromEntries(room2.members.map((m) => [m.id, JSON.parse(JSON.stringify(m))]));
  const before2 = snapshotRoomConfig(room2);
  const t2 = buildTargetFromPatch(room2, { members: { remove: ['w1'] } }, { newId }).target;
  room2.members = buildRoomInputFromTarget(room2, t2).members;
  const undoInput = buildRoomInputFromTarget(room2, before2, raw);
  assert.equal(undoInput.members.find((m) => m.id === 'w1').maxTokens, 8192);
});

test('explicit intent detection separates commands from advice questions', () => {
  for (const t of ['帮我配一套省钱的工作流', '把审查换成 glm-5.4', '设置单次预算 200 万 token', '按你说的改', '关闭独立审查']) {
    assert.equal(detectExplicitConfigIntent(t), true, t);
  }
  for (const t of ['怎么配更好？', '你建议审查用什么模型', '帮我看看现在的配置', '要不要换模型', '今天天气不错']) {
    assert.equal(detectExplicitConfigIntent(t), false, t);
  }
});

test('auto-apply gate enforces every condition', () => {
  const base = { configMode: 'auto', isOwnerInitiated: true, explicitIntent: true, risk: 'low', opCount: 2 };
  assert.equal(shouldAutoApplyConfig(base).allow, true);
  for (const extra of [
    { risk: 'high' }, { isOwnerInitiated: false }, { explicitIntent: false }, { configMode: 'confirm' },
    { attachmentTainted: true }, { hasAttachments: true }, { workflowRunning: true }, { workflowPaused: true },
    { workflowQueuedCount: 1 }, { opCount: 0 },
  ]) {
    const r = shouldAutoApplyConfig({ ...base, ...extra });
    assert.equal(r.allow, false, JSON.stringify(extra));
    assert.ok(r.reason);
  }
});

test('config change storage is bounded and assistant description is secret-free', () => {
  const thread = {};
  for (let i = 0; i < ASSISTANT_CONFIG_MAX_CHANGES + 5; i++) storeConfigChange(thread, { id: `c${i}`, createdAt: i });
  assert.equal(Object.keys(thread.configChanges).length, ASSISTANT_CONFIG_MAX_CHANGES);
  assert.ok(!thread.configChanges.c0 && thread.configChanges[`c${ASSISTANT_CONFIG_MAX_CHANGES + 4}`]);
  const desc = describeConfigForAssistant(makeRoom());
  assert.ok(desc.includes('id=w1') && desc.includes('不可修改'));
  assert.ok(!desc.includes('api.example.com') && !desc.includes('mycli') && !desc.includes('TOKEN_HINT'));
});

test('Stage 3 hardening ④: enabling disabled member or promoting non-executor to executor is high risk', () => {
  const room = makeRoom();
  room.members.push({ id: 'w_off', name: '停用执行', role: 'worker-light', kind: 'http-openai', model: 'm', enabled: false });
  // Enabling a disabled member ⇒ high risk
  const en = buildTargetFromPatch(room, { members: { update: [{ id: 'w_off', enabled: true }] } }, { newId });
  assert.equal(summarizeConfigRisk(diffConfigSnapshots(snapshotRoomConfig(room), en.target)).risk, 'high');
  // Promoting reviewer -> worker-strong ⇒ high risk
  const prom = buildTargetFromPatch(room, { members: { update: [{ id: 'r1', role: 'worker-strong' }] } }, { newId });
  assert.equal(summarizeConfigRisk(diffConfigSnapshots(snapshotRoomConfig(room), prom.target)).risk, 'high');
  // Demoting worker -> reviewer ⇒ still low risk
  const dem = buildTargetFromPatch(room, { members: { update: [{ id: 'w1', role: 'reviewer' }] } }, { newId });
  assert.equal(summarizeConfigRisk(diffConfigSnapshots(snapshotRoomConfig(room), dem.target)).risk, 'low');
});

test('Stage 3 hardening ④: negation, hypothetical, and quoted phrasing downgrade explicit intent', () => {
  for (const t of ['不要把审查换成别的模型', '先别改配置', '如果把预算设为 500 万会怎样', '比如把执行A改成 low', '他说"把模型换成 gpt"']) {
    assert.equal(detectExplicitConfigIntent(t), false, t);
  }
});

test('Stage 3 hardening ③: redactSnapshotSensitive strips sensitive values & rehydrate reports lost ones', () => {
  const room = makeRoom();
  const snap = snapshotRoomConfig(room);
  const redacted = redactSnapshotSensitive(snap, room);
  const rawJson = JSON.stringify(redacted);
  assert.equal(rawJson.includes('api.example.com'), false, 'baseUrl redacted');
  assert.equal(rawJson.includes('mycli'), false, 'command redacted');
  assert.equal(rawJson.includes('TOKEN_HINT'), false, 'env redacted');

  // Rehydrate against intact room succeeds with 0 lost
  const ok = rehydrateSnapshotSensitive(redacted, room);
  assert.equal(ok.lost.length, 0);
  assert.equal(ok.snap.members.find((m) => m.id === 'w1').baseUrl, 'https://api.example.com/v1');
  assert.equal(ok.snap.members.find((m) => m.id === 'w2').command, 'mycli');

  // Rehydrate after deleting w2 reports lost command/env without leaking them
  const roomAfterDelete = { ...room, members: room.members.filter((m) => m.id !== 'w2') };
  const after = rehydrateSnapshotSensitive(redacted, roomAfterDelete);
  assert.ok(after.lost.some((l) => l.memberId === 'w2' && l.key === 'command'));
  assert.ok(after.lost.some((l) => l.memberId === 'w2' && l.key === 'env'));
  assert.equal(after.snap.members.find((m) => m.id === 'w2').command, '');
  assert.deepEqual(after.snap.members.find((m) => m.id === 'w2').env, {});
  const notices = describeLostSensitive(after.lost);
  assert.ok(notices.length >= 2 && notices.every((n) => n.reason.includes('重新填写')));

  // pickRestorableRawMembers excludes env/command/baseUrl/apiKey
  const picked = pickRestorableRawMembers(room);
  const pJson = JSON.stringify(picked);
  assert.equal(pJson.includes('mycli'), false);
  assert.equal(pJson.includes('TOKEN_HINT'), false);
  assert.equal(pJson.includes('api.example.com'), false);
  assert.equal(picked.w1.maxTokens, 8192);
});

test('Phase B: taskRouting single-exec <-> auto <-> off round-trips through snapshot, patch, buildRoomInput, and undo', () => {
  const room = { ...makeRoom(), taskRouting: 'single-exec' };
  const snap0 = snapshotRoomConfig(room);
  assert.equal(snap0.room.taskRouting, 'single-exec');

  const pAuto = buildTargetFromPatch(room, { room: { taskRouting: 'auto' } }, { newId });
  assert.equal(pAuto.ignored.length, 0);
  const diffToAuto = diffConfigSnapshots(snap0, pAuto.target);
  assert.equal(summarizeConfigRisk(diffToAuto).risk, 'low');
  const putAuto = buildRoomInputFromTarget(room, pAuto.target);
  assert.equal(putAuto.taskRouting, 'auto');

  const roomAuto = { ...room, taskRouting: 'auto' };
  const pOff = buildTargetFromPatch(roomAuto, { room: { taskRouting: 'off' } }, { newId });
  assert.equal(pOff.target.room.taskRouting, 'off');
  const storedBefore = cleanTargetForStorage(snap0);
  const undoToSingleExec = buildRoomInputFromTarget({ ...room, taskRouting: 'off' }, restoreTargetFromStorage(storedBefore));
  assert.equal(undoToSingleExec.taskRouting, 'single-exec');
});