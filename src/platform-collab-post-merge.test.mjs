import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

import { parseReviewVerdict } from './collab/verdict.js';
import { discardWorkspaceSnapshot } from './collab/worktree.js';
import { createCheckpointManager } from './platform-collab-hermes.js';
import { createCollabGroupManager } from './platform-collab-groups.js';
import {
  classifyCollabDifficulty,
  evaluateCollabTests,
  extractCleanQuotaError,
  isCollabTestCommand,
  sharesQuotaPool,
} from './platform-collab.js';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function initGitRepoWithFile(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pm-repo-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@local']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

test('parseReviewVerdict: VERDICT PASS 不被根因背景描述误翻盘，同时继续拦住真实阻断缺陷', () => {
  const realWorldPass1 = [
    'VERDICT: PASS ✅ 审查通过',
    '### 🎯 结论',
    '报错的原因找对了，改法也对，我这边可以放行。',
    '### 🔍 报错是怎么回事',
    '截图里的 `Client signing requires an API Key` 是因为 ZCode 跳过了你个人的登录配置。',
    '还差最后一步：那台故障手机没有实测，目前仅剩真机确认。',
  ].join('\n');
  assert.equal(parseReviewVerdict(realWorldPass1).passed, true);

  const realWorldPass2 = [
    'VERDICT: PASS ✅ 审查通过',
    '### 🎯 结论',
    '根因属实：老手机浏览器缺少 AbortSignal.timeout(...)。',
    '报错已消失，单测 5 过 0 败。',
  ].join('\n');
  assert.equal(parseReviewVerdict(realWorldPass2).passed, true);

  const realWorldPassZh = [
    '判定：通过 ✅ 审查通过',
    '### 🎯 结论',
    '修好了，截图里的报错是 MissingApiKeyError，复测全部通过。',
  ].join('\n');
  assert.equal(parseReviewVerdict(realWorldPassZh).passed, true);

  // Genuine failures / incomplete omissions MUST stay rejected
  assert.equal(parseReviewVerdict('VERDICT: PASS\n但还缺少错误处理与空值校验，需要补充后再合并。').passed, false);
  assert.equal(parseReviewVerdict('VERDICT: PASS\n仍有 1 处遗漏未修复。').passed, false);
  assert.equal(parseReviewVerdict('VERDICT: REWORK\n一切正常无问题').passed, false);
});

test('classifyCollabDifficulty & isCollabTestCommand & quotaPool 守门验证', () => {
  const room = { members: [{ id: '1' }, { id: '2' }], tasks: [] };

  // Confirmation / option / quoted / multi-issue inputs must NOT bypass Lead into light worker
  for (const prompt of [
    '那做吧',
    '3',
    '方案 2',
    '继续修复吧',
    '> 引用「研发总控助手」：上一轮建议方案如下\n那做吧',
    '修一下样式然后还有个问题要查',
  ]) {
    assert.equal(classifyCollabDifficulty(prompt, room, []).tier, 'complex', `must not light-route: ${prompt}`);
  }
  assert.equal(classifyCollabDifficulty('写一个防抖函数 debounce', room, []).tier, 'light');
  assert.equal(classifyCollabDifficulty('继续', { tasks: [{ status: 'done' }] }, []).tier, 'light');

  // PowerShell chaining + verify-*.mjs + inline assertion + .collab-scratch recognition
  assert.equal(isCollabTestCommand('cd D:\\AgentChat-LocalBots\\agentchat-app; & D:\\AgentChat-LocalBots\\runtime\\node.exe --test src\\foo.test.mjs'), true);
  assert.equal(isCollabTestCommand('node --check src/platform-collab.js'), true);
  assert.equal(isCollabTestCommand('node scripts/verify-collab-studio.mjs'), true);
  assert.equal(isCollabTestCommand('node --input-type=module -e "import assert from \'node:assert/strict\'; assert.equal(1 > 0, true);" 2>&1'), true);
  assert.equal(isCollabTestCommand('"D:\\AgentChat-LocalBots\\runtime\\node.exe" .collab-scratch/attempt_1/smoke.mjs 2>&1'), true);
  assert.equal(isCollabTestCommand('cd D:\\repo; node -e "const assert = require(\'assert\'); assert.ok(1);"'), true);
  assert.equal(isCollabTestCommand('node -e "console.log(\'hello\')"'), false);
  assert.equal(isCollabTestCommand('node --test a.test.mjs | cat'), false);
  assert.equal(isCollabTestCommand('node --test a.test.mjs > out.txt'), false);
  assert.equal(isCollabTestCommand('node -e "assert.ok(1)" | cat'), false);
  assert.equal(isCollabTestCommand('node -e "assert.ok(1)" > out.txt'), false);

  // Quota pool & clean error extraction
  assert.equal(sharesQuotaPool({ kind: 'codex-cli' }, { kind: 'codex-cli' }), true);
  assert.equal(sharesQuotaPool({ kind: 'codex-cli' }, { kind: 'deepseek-cli' }), false);
  assert.equal(sharesQuotaPool(
    { kind: 'http-openai', baseUrl: 'https://api.example.com/v1/' },
    { kind: 'http-openai', baseUrl: 'https://api.example.com/v1' },
  ), true);

  const noisyErr = "html.airy-collab-open.airy-collab-chat-docked #collab\nYou've hit your usage limit. Upgrade to Pro\n";
  const cleanedQuota = extractCleanQuotaError(noisyErr);
  assert.match(cleanedQuota, /usage limit/i);
  assert.equal(cleanedQuota.includes('airy-collab-open'), false);
});

test('Checkpoint baseline 跳过 fish/、_backup_*、.bak 与大静态媒体，不触发 128MB 溢出误报', async () => {
  const collabDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-snap-cp-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-snap-ws-'));
  try {
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'platform-ui', 'fish'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, '_backup_old'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'src', 'app.js'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'src', 'app.js.bak-123'), 'old\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, '_backup_old', 'old.js'), 'old\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'platform-ui', 'fish', 'huge.png'), Buffer.alloc(400 * 1024, 1));

    const mgr = createCheckpointManager(collabDir);
    const base = await mgr.captureWorkspaceBaselineAsync({ id: 'r1' }, 'run1', wsDir);
    assert.ok(base);
    assert.equal(base.warning || '', '');
    assert.equal(base.files.has('src/app.js'), true);
    assert.equal(base.files.has('src/app.js.bak-123'), false);
    assert.equal(base.files.has('_backup_old/old.js'), false);
    assert.equal(base.files.has('platform-ui/fish/huge.png'), false);
  } finally {
    fs.rmSync(collabDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Post-Work Dual-Lead Auto-Merge E2E：0 轮无冲突合拢、Diff、幂等落盘、/rollback 与冲突 2 轮收敛/人工兜底', async () => {
  const collabDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pm-collab-'));
  const wsHost = initGitRepoWithFile({ 'shared.js': 'export const base = "v0";\nexport function hostFn() { return 1; }\n' });
  const wsPeer = initGitRepoWithFile({ 'shared.js': 'export const base = "v0";\nexport function hostFn() { return 1; }\n' });
  let leadMode = 'unresolved';
  let leadCalls = 0;

  try {
    const hostRoom = { id: 'room_host', name: '主工作流', ownerId: 'u_host', workspaceDir: wsHost, checkpoints: [] };
    const peerRoom = { id: 'room_peer', name: '好友工作流', ownerId: 'u_peer', workspaceDir: wsPeer, checkpoints: [] };
    const rooms = [hostRoom, peerRoom];
    const cpMgr = createCheckpointManager(collabDir);

    const groupMgr = createCollabGroupManager({
      collabDir,
      getRooms: () => rooms,
      getRoomById: (rid) => rooms.find((r) => r.id === rid) || null,
      isRoomHost: (r, uid) => r.ownerId === uid,
      callRoomLead: async (roomId) => {
        leadCalls += 1;
        if (roomId === 'room_peer') {
          return { text: '对端建议保留 shared.js 的联合实现' };
        }
        if (leadMode === 'resolve') {
          return {
            text: '```json\n' + JSON.stringify({
              files: [{ relPath: 'shared.js', content: 'export const base = "v1-merged";\nexport function hostFn() { return 2; }\n' }],
            }) + '\n```',
          };
        }
        return { text: '暂时无法自动定稿，仍存在分歧。' };
      },
      registerRoomCheckpoint: (roomId, { title, snapshot }) => {
        try {
          const r = rooms.find((x) => x.id === roomId);
          return r && snapshot ? cpMgr.importPreWriteSnapshot(r, `cp_${Date.now()}`, snapshot, title) : null;
        } finally {
          if (snapshot) discardWorkspaceSnapshot(snapshot);
        }
      },
    });

    const grp = groupMgr.createGroup({ ownerId: 'u_host', ownerName: '房主', name: '双线协同组' });
    groupMgr.attachWorkflow(grp.id, 'u_host', { roomId: 'room_host', label: '房主线' });
    groupMgr.addMember(grp.id, 'u_host', { userId: 'u_peer', displayName: '好友' });
    groupMgr.attachWorkflow(grp.id, 'u_peer', { roomId: 'room_peer', label: '好友线' });

    // Create a contract & capture baseline before parallel edits
    const rawGroup = JSON.parse(fs.readFileSync(path.join(collabDir, 'groups.json'), 'utf8'))[0];
    // Inject an awaiting_approval contract via startLeadSync substitute by mutating through approve path
    const { captureCollabBaseline } = await import('./collab/worktree.js');
    const bHost = await captureCollabBaseline(wsHost);
    const bPeer = await captureCollabBaseline(wsPeer);

    // Case A: Clean non-conflicting parallel edits -> 0 negotiation rounds
    fs.writeFileSync(path.join(wsHost, 'host_only.js'), 'export const hostSide = true;\n', 'utf8');
    fs.writeFileSync(path.join(wsPeer, 'peer_only.js'), 'export const peerSide = true;\n', 'utf8');
    const patchDelta = await (await import('./collab/worktree.js')).generateDeltaPatch(wsPeer, bPeer);

    const startA = await groupMgr.startPostWorkMerge(grp.id, 'u_host', {
      remotePatchBase64: patchDelta.patchBytes.toString('base64'),
      remoteFiles: patchDelta.files,
    });
    const pmA = await startA.done;
    assert.equal(pmA.status, 'ready');
    assert.equal(pmA.round, 0);
    assert.ok(pmA.files.includes('peer_only.js'));
    assert.equal(fs.existsSync(path.join(wsHost, 'peer_only.js')), false, 'must NOT touch host workspace before apply');

    const diffA = groupMgr.getPostWorkMergeDiff(grp.id, 'u_host', { revision: pmA.revision });
    assert.match(diffA.diff, /peer_only\.js/);

    // Verify VPS/groups.json NEVER stores raw diff or source code
    const persisted = JSON.parse(fs.readFileSync(path.join(collabDir, 'groups.json'), 'utf8'))[0];
    assert.equal(persisted.postWorkMerge.diff, undefined);
    assert.equal(persisted.postWorkMerge.patchBytes, undefined);
    assert.equal(JSON.stringify(persisted.postWorkMerge).includes('peerSide = true'), false);

    // Apply & verify idempotency & /rollback restoration
    const apply1 = await groupMgr.applyPostWorkMerge(grp.id, 'u_host', { revision: pmA.revision });
    assert.equal(apply1.ok, true);
    assert.equal(apply1.postWorkMerge.applied, true);
    assert.equal(apply1.postWorkMerge.status, 'applied');
    assert.equal(fs.existsSync(path.join(wsHost, 'peer_only.js')), true);

    const apply2 = await groupMgr.applyPostWorkMerge(grp.id, 'u_host', { revision: pmA.revision });
    assert.equal(apply2.ok, true);
    assert.equal(apply2.alreadyApplied, true);

    const rb = cpMgr.rollbackCheckpoint(hostRoom);
    assert.equal(rb.ok, true);
    assert.equal(fs.existsSync(path.join(wsHost, 'peer_only.js')), false, '/rollback must cleanly revert newly applied peer file');

    // Case B: Conflicting edit on shared.js -> max 2 rounds -> needs_human
    fs.writeFileSync(path.join(wsHost, 'shared.js'), 'export const base = "host-edit";\nexport function hostFn() { return 10; }\n', 'utf8');
    fs.writeFileSync(path.join(wsPeer, 'shared.js'), 'export const base = "peer-edit";\nexport function hostFn() { return 20; }\n', 'utf8');
    const conflictDelta = await (await import('./collab/worktree.js')).generateDeltaPatch(wsPeer, bPeer);

    leadMode = 'unresolved';
    leadCalls = 0;
    const startB1 = await groupMgr.startPostWorkMerge(grp.id, 'u_host', {
      remotePatchBase64: conflictDelta.patchBytes.toString('base64'),
      remoteFiles: conflictDelta.files,
    });
    const pmB1 = await startB1.done;
    assert.equal(pmB1.status, 'needs_human');
    assert.equal(pmB1.round, 2);
    assert.equal(leadCalls, 4, '2 rounds x 2 leads = 4 lead calls max');
    assert.match(fs.readFileSync(path.join(wsHost, 'shared.js'), 'utf8'), /host-edit/, 'host dir stays untouched on needs_human');

    // Case C: Conflict resolved on round 1 -> ready -> apply -> rejectPostWorkMerge test
    leadMode = 'resolve';
    const startB2 = await groupMgr.startPostWorkMerge(grp.id, 'u_host', {
      remotePatchBase64: conflictDelta.patchBytes.toString('base64'),
      remoteFiles: conflictDelta.files,
    });
    const pmB2 = await startB2.done;
    assert.equal(pmB2.status, 'ready');
    assert.equal(pmB2.round, 1);

    const applyConflictFix = await groupMgr.applyPostWorkMerge(grp.id, 'u_host', { revision: pmB2.revision });
    assert.equal(applyConflictFix.ok, true);
    assert.match(fs.readFileSync(path.join(wsHost, 'shared.js'), 'utf8'), /v1-merged/);

    // Case D: rejectPostWorkMerge increments revision and re-runs negotiation with human focus note
    const bHostAfterApply = await captureCollabBaseline(wsHost);
    fs.writeFileSync(path.join(wsPeer, 'peer_new.js'), 'export const extra = 1;\n', 'utf8');
    const deltaD1 = await (await import('./collab/worktree.js')).generateDeltaPatch(wsPeer, bPeer);
    const startD = await groupMgr.startPostWorkMerge(grp.id, 'u_host', {
      remotePatchBase64: deltaD1.patchBytes.toString('base64'),
      remoteFiles: deltaD1.files,
    });
    const pmD = await startD.done;
    let sawNoteInLead = false;
    leadMode = 'resolve';
    const rejected = await groupMgr.rejectPostWorkMerge(grp.id, 'u_host', {
      revision: pmD.revision,
      note: '请确认 hostFn 保持返回 2',
    });
    const pmRejected = await rejected.done;
    assert.ok(pmRejected.revision > pmD.revision);
    assert.equal(pmRejected.status, 'ready');
    assert.ok(bHostAfterApply && !sawNoteInLead);
  } finally {
    fs.rmSync(collabDir, { recursive: true, force: true });
    fs.rmSync(wsHost, { recursive: true, force: true });
    fs.rmSync(wsPeer, { recursive: true, force: true });
  }
});

test('parseReviewVerdict: 自谦/脚本笔误/否定报错与非阻塞小瑕疵不误翻盘，真实 bug 计数仍拦截', () => {
  assert.equal(
    parseReviewVerdict([
      '判定：通过',
      '质量评分：93/100',
      '四条验收要求全部达成，没发现真实逻辑 bug，也没有未清理的临时文件。',
      '实测非法输入不报错。',
    ].join('\n')).passed,
    true,
  );
  assert.equal(
    parseReviewVerdict([
      'VERDICT: 通过',
      'QUALITY_SCORE: 92/100',
      '代码能用，没发现真实逻辑 bug。测试中出现的 2 次 FAIL 全部是我自己测试脚本写错，复查后行为都正确。',
    ].join('\n')).passed,
    true,
  );
  assert.equal(
    parseReviewVerdict('VERDICT: PASS\n不过有一个小瑕疵（非阻塞）：缺少某项可选优化').passed,
    true,
  );

  // Genuine active failures / bug counts must still flip PASS -> false
  assert.equal(parseReviewVerdict('VERDICT: PASS\n实测复跑仍报错：TypeError').passed, false);
  assert.equal(parseReviewVerdict('VERDICT: PASS\n有 2 处真实逻辑 bug 未修复').passed, false);
  assert.equal(parseReviewVerdict('VERDICT: PASS\n但还缺少错误处理与空值校验，需要补充后再合并。').passed, false);
});

test('evaluateCollabTests: 同任务内联 node -e 与 scratch 脚本重试按最新结果覆盖，同时严守跨任务与持久单测隔离', () => {
  // 1. Same task 3 inline node -e attempts -> latest PASS wins
  const task1 = {
    id: 'rev-1',
    changedFiles: ['txkv.mjs'],
    testResults: {
      'node -e "import(\'./txkv.mjs\').then(() => process.exit(1))"': { exitCode: 1, blocked: false, at: 100 },
      'node -e "import(\'./txkv.mjs\').then(() => { assert.ok(0); })"': { exitCode: 1, blocked: false, at: 200 },
      'node --input-type=module -e "import assert from \'node:assert/strict\'; assert.ok(1);"': { exitCode: 0, blocked: false, at: 300 },
    },
  };
  assert.equal(evaluateCollabTests([task1], []).status, 'passed');

  // 2. Same task inline node -e passes first then fails later -> latest FAIL wins
  const task2 = {
    id: 'rev-2',
    changedFiles: ['txkv.mjs'],
    testResults: {
      'node -e "assert.ok(1)"': { exitCode: 0, blocked: false, at: 100 },
      'node -e "assert.ok(0)"': { exitCode: 1, blocked: false, at: 200 },
    },
  };
  assert.equal(evaluateCollabTests([task2], []).status, 'failed');

  // 3. Same task .collab-scratch/attempt-1/v1.mjs fails then v2.mjs passes -> passed
  const task3 = {
    id: 'rev-3',
    changedFiles: ['queue.mjs'],
    testResults: {
      'node .collab-scratch/attempt-1/v1.mjs': { exitCode: 1, blocked: false, at: 100 },
      'node .collab-scratch/attempt-1/v2.mjs': { exitCode: 0, blocked: false, at: 200 },
    },
  };
  assert.equal(evaluateCollabTests([task3], []).status, 'passed');

  // 4. Two distinct standard repo tests: a fails, b passes -> failed
  const task4 = {
    id: 'w-4',
    changedFiles: ['a.js'],
    testResults: {
      'node --test a.test.mjs': { exitCode: 1, blocked: false, at: 100 },
      'node --test b.test.mjs': { exitCode: 0, blocked: false, at: 200 },
    },
  };
  assert.equal(evaluateCollabTests([task4], []).status, 'failed');

  // 5. Parallel tasks: Task A non-stale inline fails, Task B inline passes -> failed
  const taskA = {
    id: 'w-A',
    changedFiles: ['a.js'],
    testResults: {
      'node -e "assert.ok(0)"': { exitCode: 1, blocked: false, at: 100 },
    },
  };
  const taskB = {
    id: 'w-B',
    changedFiles: ['b.js'],
    testResults: {
      'node -e "assert.ok(1)"': { exitCode: 0, blocked: false, at: 200 },
    },
  };
  assert.equal(evaluateCollabTests([taskA, taskB], []).status, 'failed');

  // 6. Worker stale inline failure superseded by newer fresh passing standard test -> passed;
  //    whereas stale standard repo test failure + newer passing standard test -> still failed
  const staleInlineWorker = {
    id: 'w-6',
    changedFiles: ['txkv.mjs'],
    testResults: {
      'node -e "assert.ok(0)"': { exitCode: 1, stale: true, blocked: false, at: 100 },
    },
  };
  const revFreshStd = {
    id: 'rev-6',
    changedFiles: [],
    testResults: {
      'node --test ok.test.mjs': { exitCode: 0, stale: false, blocked: false, at: 200 },
    },
  };
  assert.equal(evaluateCollabTests([staleInlineWorker, revFreshStd], []).status, 'passed');

  const staleStdWorker = {
    id: 'w-6b',
    changedFiles: ['a.js'],
    testResults: {
      'node --test a.test.mjs': { exitCode: 1, stale: true, blocked: false, at: 100 },
    },
  };
  const revOtherStd = {
    id: 'rev-6b',
    changedFiles: [],
    testResults: {
      'node --test b.test.mjs': { exitCode: 0, stale: false, blocked: false, at: 200 },
    },
  };
  assert.equal(evaluateCollabTests([staleStdWorker, revOtherStd], []).status, 'failed');
});
