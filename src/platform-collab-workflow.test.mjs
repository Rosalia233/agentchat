import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normalizeModelSchedule,
  resolveMemberModel,
  memberModelIdentity,
  allocateLightTasks,
  isHardCollabTask,
  dedupePlannedTasks,
  buildWorkspaceDiskEvidence,
  parseReviewVerdict,
  parseLeadReworkDirective,
  parseSupervisorProgress,
  routePlannedTasks,
  groupPlannedTasksForExecution,
  taskFileScopesOverlap,
  mergeConflictingReworkTargets,
  createWorkspaceWriteGuard,
  isCollabInternalPath,
  applyWorktreeChanges,
  createTempWorktree,
  collectWorktreeSummary,
  removeTempWorktree,
  commitUsageOnce,
  clearStoppedRun,
  detectLightFastReviewContext,
  buildReworkDiffContext,
  evaluateCollabTests,
  cleanupStrayWorkspaceTempFiles,
  shouldEscalateLightRework,
  resolveCliInstallRecipe,
  createCollabRoutes,
  resolveCliSpawn,
  validateWorkspaceDir,
  sanitizeMemberInput,
  stripThinkBlocks,
  isLocalLlamaTarget,
  extractPolishText,
  detectCliFatalApiOutput,
  normalizeKnownModelAlias,
  pickFallbackModelAlias,
  classifyCollabDifficulty,
  isRetryableCollabError,
  hasRecentSupervisorActivity,
  getRecentSupervisorWorktreeFiles,
  recordSupervisorCliOutput,
  cleanSupervisorSummary,
  markCliExecutionFailure,
  parseMemberEnvText,
  resolvePlanningMember,
  sanitizeJsonPlan,
} from './platform-collab.js';
import { aggregateRunUsage, buildSubscriptionUsage } from './platform-collab-usage.js';
import { createCheckpointManager } from './platform-collab-hermes.js';
import { createLocalWebBridge } from './platform-local-web.js';
import { executeCollabTool, runOpenAiToolLoop } from './platform-collab-tools.js';
import test from 'node:test';

test('实际命令退出状态控制代码验收', async (t) => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-test-gate-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext; });
  const task = { changedFiles: ['feature.js'], testResults: {} };
  const command = `${process.platform === 'win32' ? '& ' : ''}"${process.execPath}" --test example.test.mjs`;
  assert.equal(evaluateCollabTests([task], [command]).status, 'not-run');
  for (const [source, expected] of [['process.exitCode = 9;', 'failed'], ['', 'passed']]) {
    fs.writeFileSync(path.join(workspaceDir, 'example.test.mjs'), source);
    let actual;
    const output = await executeCollabTool('run_command', { command }, {
      workspaceDir, onCommandResult: (event) => { actual = event; },
    });
    const exit = /^\[exit (\d+)\]/.exec(output);
    assert.ok(exit, output);
    assert.deepEqual(actual, { command, exitCode: Number(exit[1]), blocked: false });
    task.testResults[command] = actual;
    assert.equal(evaluateCollabTests([task], [command]).status, expected, output);
  }
  task.testResults[command] = { blocked: true, exitCode: null };
  assert.equal(evaluateCollabTests([task], [command]).status, 'blocked');
});

test('轻量规划同时拦住标准调用和内联调用中的写工具', async (t) => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-readonly-tools-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  const write = { name: 'write_file', arguments: { path: 'forbidden.txt', content: 'modified' } };
  const results = [
    { toolCalls: [{ id: 'write', type: 'function', function: { ...write, arguments: JSON.stringify(write.arguments) } }] },
    { text: `<tool_call>${JSON.stringify(write)}</tool_call>` },
    { text: '已完成只读规划，目标文件需要由执行成员修改。' },
  ];
  let blocked = 0;
  await runOpenAiToolLoop({
    systemPrompt: '只读规划', userPrompt: '先整理方案', workspaceDir, fileReadsOnly: true,
    invokeModel: async (_messages, { tools }) => {
      assert.deepEqual(tools.map((tool) => tool.function.name).sort(), ['list_dir', 'read_file', 'search_text']);
      return results.shift();
    },
    onToolEvent(event) {
      if (event.status === 'error' && event.outputPreview.includes('禁止调用')) blocked += 1;
    },
  });
  assert.equal(blocked, 2);
  assert.equal(fs.existsSync(path.join(workspaceDir, 'forbidden.txt')), false);
});

test('定向执行按工具的真实退出码放行或拦截', async (t) => {
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext; });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-direct-gate-'));
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-direct-ws-'));
  const filename = 'test-gate-with-a-long-command-argument.fixture.test.mjs';
  const command = (process.platform === 'win32' ? '& ' : '') + '"' + process.execPath + '" --test ' + filename;
  const bot = {id:'fixture', name:'Fixture', apiType:'openai', model:'test', enabled:true};
  const apiBots = {
    list: () => [bot],
    get: () => bot,
    callRaw: async (_owner, _bot, messages) => {
      if (messages.some((message) => message.role === 'tool')) return {text:'Fixture result ready.'};
      return {text:'', toolCalls:[{id:'fixture-call',type:'function',function:{name:'run_command',arguments:JSON.stringify({command})}}]};
    },
  };
  const route = createCollabRoutes({
    dataDir:tempDir, apiBots, isLocal:true, body: async (req) => req.input,
    json: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });
  const owner = {id:'fixture-owner', displayName:'Fixture owner'};
  async function request(method, pathname, input) {
    const res = {writeHead(code) { this.statusCode = code; }, end(text) { this.payload = JSON.parse(text); }};
    const req = {method, headers:{}, socket:{remoteAddress:'127.0.0.1'}, input};
    assert.equal(await route(req, res, new URL(pathname, 'http://127.0.0.1'), owner), true);
    assert.ok(res.statusCode < 400, JSON.stringify(res.payload));
    return res.payload;
  }
  try {
    for (const [source, expected] of [['process.exitCode = 9;', 'failed'], ['', 'passed']]) {
      fs.writeFileSync(path.join(workspaceDir, filename), source);
      const {room} = await request('POST','/api/collab/rooms',{workspaceDir,name:'Fixture',enableReview:false,useWorktree:false,members:[{kind:'apibot',botId:bot.id,role:'worker',name:'Fixture'}]});
      const base = '/api/collab/rooms/' + room.id;
      await request('POST', base + '/run', {prompt:'@Fixture Run the required validation. ' + String.fromCharCode(96) + command + String.fromCharCode(96)});
      const deadline = Date.now() + 15000;
      let state;
      while (Date.now() < deadline) {
        ({room:state} = await request('GET', base));
        if (state.supervisorState?.percent === 100 && !state.supervisorState.running) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(state.supervisorState?.percent, 100);
      assert.equal(Boolean(state.supervisorState.alert), expected === 'failed');
      if (expected === 'failed') assert.match(state.supervisorState.alert, /退出码/);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});


const schedule = normalizeModelSchedule([
  { start: '23:00', end: '07:00', model: 'free-night' },
  { start: '06:00', end: '09:00', model: 'overlap-dropped' },
  { start: '09:00', end: '12:00', model: 'day-model' },
]);
assert.equal(schedule.length, 2);
const scheduledMember = { model: 'default', modelSchedule: schedule };
assert.equal(resolveMemberModel(scheduledMember, new Date(2026, 11, 1, 2, 0).getTime()), 'free-night');
assert.equal(resolveMemberModel(scheduledMember, new Date(2026, 11, 1, 10, 0).getTime()), 'day-model');

const cliA = { id: 'a', role: 'worker-light', priority: 8, kind: 'codex-cli', command: 'C:\\codex.exe', model: 'm1' };
const cliB = { id: 'b', role: 'worker-light', priority: 5, kind: 'codex-cli', command: 'C:\\codex.exe', model: 'm2' };
assert.notEqual(memberModelIdentity(cliA), memberModelIdentity(cliB));
assert.equal(memberModelIdentity({ ...cliA, model: 'm1', baseUrl: 'http://same/v1' }), memberModelIdentity({ ...cliA, id: 'a2', model: 'm1', baseUrl: 'http://same/v1' }));
const httpA = { id: 'ha', role: 'worker-light', kind: 'http-openai', baseUrl: 'https://shared.test/v1', model: 'deepseek-flash' };
const httpB = { id: 'hb', role: 'worker-light', kind: 'http-openai', baseUrl: 'https://shared.test/v1', model: 'glm-flash' };
const httpSame = { id: 'hc', role: 'worker-light', kind: 'http-openai', baseUrl: 'https://shared.test/v1', model: 'deepseek-flash' };
assert.notEqual(memberModelIdentity(httpA), memberModelIdentity(httpB));
assert.equal(memberModelIdentity(httpA), memberModelIdentity(httpSame));
assert.deepEqual(
  allocateLightTasks([{ id: 't1', files: ['a.js'] }, { id: 't2', files: ['b.js'] }], [httpA, httpB]).map((task) => task.assigneeId),
  ['ha', 'hb'],
);

const grouped = groupPlannedTasksForExecution([
  { id: 'a', assigneeId: 'ha', files: ['src/a.js'] },
  { id: 'b', assigneeId: 'hb', files: ['src/b.js'] },
  { id: 'c', assigneeId: 'hb', files: ['src/a.js'] },
  { id: 'd', assigneeId: 'hb', files: [] },
], [httpA, httpB]);
assert.equal(grouped.length, 1, 'overlap and unknown scope transitively serialize the component');
assert.deepEqual(grouped[0].map(({ task }) => task.id), ['a', 'b', 'c', 'd']);
const independentGroups = groupPlannedTasksForExecution([
  { id: 'a', assigneeId: 'ha', files: ['src/a.js'] },
  { id: 'b', assigneeId: 'hb', files: ['src/b.js'] },
], [httpA, httpB]);
assert.equal(independentGroups.length, 2, 'different model sessions with disjoint files may run in parallel');
const sameHttpParallelGroups = groupPlannedTasksForExecution([
  { id: 'a', assigneeId: 'ha', files: ['src/a.js'] },
  { id: 'b', assigneeId: 'hc', files: ['src/b.js'] },
], [httpA, httpSame]);
assert.equal(sameHttpParallelGroups.length, 2, 'stateless http-openai workers with disjoint files may run in parallel');
const sameCliSessionGroups = groupPlannedTasksForExecution([
  { id: 'a', assigneeId: 'a', files: ['src/a.js'] },
  { id: 'b', assigneeId: 'a2', files: ['src/b.js'] },
], [cliA, { ...cliA, id: 'a2' }]);
assert.equal(sameCliSessionGroups.length, 1, 'same CLI model identity remains serialized');
assert.equal(taskFileScopesOverlap({ files: ['src/a'] }, { files: ['src/a/b'] }), true);
assert.equal(taskFileScopesOverlap({ files: ['src/a'] }, { files: ['src/b'] }), false);
const reworkTargets = mergeConflictingReworkTargets([
  { member: httpA, task: { title: '修 UI', instruction: '调整布局', files: ['platform-ui/collab.js'] }, output: 'UI fix' },
  { member: httpB, task: { title: '补测试', instruction: '更新交互测试', files: ['platform-ui/collab.js'] }, output: 'test fix' },
  { member: httpB, task: { title: '补 API 测试', instruction: '新增 API 覆盖', files: ['src/api.test.js'] }, output: 'api test' },
]);
assert.equal(reworkTargets.length, 2, 'overlapping review rework is merged; disjoint scope remains separate');
assert.match(reworkTargets[0].task.title, /修 UI.*补测试/);
const unknownRework = mergeConflictingReworkTargets([
  { member: httpA, task: { title: '未标路径返工', files: [] } },
  { member: httpB, task: { title: '另一项返工', files: ['src/other.js'] } },
]);
assert.equal(unknownRework.length, 1, 'unknown rework scope is never dispatched in parallel');
const conflictingWrites = routePlannedTasks([
  { id: 'u1', title: '改接口', instruction: '', files: ['src/api.js'] },
  { id: 'u2', title: '补接口测试', instruction: '', files: ['src/api.js'] },
  { id: 'u3', title: '独立样式', instruction: '', files: ['platform-ui/card.css'] },
], [httpA, httpB]);
assert.equal(conflictingWrites.length, 2, 'conflicting file tasks assigned to different models merge before Worktree creation');
assert.equal(conflictingWrites.find(task => task.files.includes('src/api.js')).files.length, 1);
assert.equal(groupPlannedTasksForExecution(conflictingWrites, [httpA, httpB]).length, 2, 'post-route groups contain only disjoint explicit scopes');

const writeGuard = createWorkspaceWriteGuard();
assert.equal(writeGuard.checkAndClaimWrite('C:\\workspace\\src\\shared.js', 'member-a').blocked, false);
assert.equal(writeGuard.recordRead('C:\\workspace\\src\\shared.js', 'member-b'), undefined);
assert.equal(writeGuard.checkAndClaimWrite('C:\\workspace\\src\\shared.js', 'member-b').blocked, true, 'rereading cannot transfer a concurrent file write scope');
assert.equal(writeGuard.checkAndClaimWrite('C:\\workspace\\src\\shared.js', 'member-a').blocked, false, 'assigned writer may continue its own file');

const strong = { id: 's', role: 'worker-strong', priority: 7, kind: 'codex-cli', command: 'C:\\codex.exe', model: 'hard' };
const lightA = { id: 'la', role: 'worker-light', priority: 8, kind: 'http-openai', baseUrl: 'https://a', model: 'a' };
const lightB = { id: 'lb', role: 'worker-light', priority: 4, kind: 'http-openai', baseUrl: 'https://b', model: 'b' };
test('单一强耦合修复合为一项，优先交给最高优先级的强执行师', () => {
  const difficulty = classifyCollabDifficulty('修复同一个 Bug，涉及 src/a.js 和 src/b.js');
  assert.equal(difficulty.coupled, true);
  assert.equal(classifyCollabDifficulty('修同一个模块里的两个彼此独立的问题').coupled, undefined);
  const tasks = [
    { id: 'a', title: '改入口', instruction: '处理输入', files: ['src/a.js'], requiredTests: ['node --test a.test.js'] },
    { id: 'b', title: '改共享逻辑', instruction: '处理状态', files: ['src/b.js'], requiredTests: ['node --test b.test.js'], assigneeId: 'la', plannerAssigned: true },
    { id: 'c', title: '查日志', instruction: '只读分析', files: [], readOnly: true },
  ];
  const [top, next] = [{ ...strong, id: 'top', priority: 9 }, strong];
  const routed = routePlannedTasks(tasks, [next, lightA, top], Date.now(), difficulty);
  const writes = routed.filter((task) => !task.readOnly);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].assigneeId, 'top');
  assert.deepEqual(writes[0].files, ['src/a.js', 'src/b.js']);
  assert.deepEqual(writes[0].requiredTests, ['node --test a.test.js', 'node --test b.test.js']);
  assert.match(writes[0].instruction, /处理输入[\s\S]*处理状态/);
  assert.equal(routed.filter((task) => task.readOnly).length, 1);
});
const routed = routePlannedTasks([
  { id: 'h', title: '跨模块架构重构', instruction: '', complexity: 'complex', files: ['src/core.js'] },
  { id: 'a', title: 'a', instruction: '', files: ['ui/a.css'] },
  { id: 'b', title: 'b', instruction: '', files: ['ui/b.css'] },
  { id: 'c', title: 'c', instruction: '', files: ['ui/a.css'] },
], [strong, lightA, lightB]);
assert.equal(routed.find((task) => task.id === 'h').assigneeId, 's');
assert.equal(routed.filter((task) => (task.files || []).includes('ui/a.css')).length, 1);
assert.equal(isHardCollabTask({ title: '安全漏洞排查' }), true);

// Cost-saving preferLightWorker routing: test tasks & independent modules stay on light workers,
// and an empty-files read-only task must NOT glue unrelated explicit-file tasks together.
const costSaved = routePlannedTasks([
  { id: 't1', title: '修复计费事务与幂等', complexity: 'complex', files: ['src/services/orderService.js'] },
  { id: 't2', title: '修复租户限流与审计', files: ['src/auth/rateLimit.js'] },
  { id: 't3', title: '补齐跨模块端到端回归测试', files: ['test/e2e.test.mjs'] },
  { id: 't4', title: '只读核验', files: [] },
], [strong, lightA], Date.now(), { preferLightWorker: true });
assert.equal(costSaved.length, 4, 'empty files:[] task must not merge disjoint explicit-file tasks');
assert.equal(costSaved.find((t) => t.id === 't1').assigneeId, 's');
assert.equal(costSaved.find((t) => t.id === 't2').assigneeId, 'la');
assert.equal(costSaved.find((t) => t.id === 't3').assigneeId, 'la', 'test task offloaded to light worker in preferLightWorker mode');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-wt-test-'));
const repo = path.join(tmp, 'repo');
const worktree = path.join(tmp, 'wt');
try {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\ntwo\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(worktree, 'tracked.txt'), 'one\nchanged\n');
  fs.writeFileSync(path.join(worktree, 'new.txt'), 'new\n');
  const patch = execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: worktree });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: worktree }).toString().split('\0').filter(Boolean);
  await applyWorktreeChanges(repo, worktree, { patch, untracked });
  assert.match(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), /changed/);
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'new\n');
  const fastOk = await detectLightFastReviewContext({
    workspaceDir: repo,
    taskOutputs: [{ task: { testResults: { 'node --test': { exitCode: 0 } } } }],
    hasContract: false,
    revRound: 0,
  });
  assert.equal(fastOk.eligible, true, 'small clean diff with green tests should trigger light fast review');
  assert.equal(fastOk.changedFiles.length, 2);
  assert.match(fastOk.diffSnippet, /changed/);
  const fastNoTest = await detectLightFastReviewContext({
    workspaceDir: repo,
    taskOutputs: [{ output: '测试全部通过' }],
    hasContract: false,
    revRound: 0,
  });
  assert.equal(fastNoTest.eligible, false);
  assert.equal(fastNoTest.reason, 'no-green-test-evidence');
  const fastReReview = await detectLightFastReviewContext({
    workspaceDir: repo,
    taskOutputs: [{ output: '测试通过' }],
    hasContract: false,
    revRound: 1,
  });
  assert.equal(fastReReview.eligible, false);
  assert.equal(fastReReview.reason, 're-review');
  const fastTooManyFiles = await detectLightFastReviewContext({
    workspaceDir: repo,
    taskOutputs: [{ task: { testResults: { 'node --test': { exitCode: 0 } } } }],
    hasContract: false,
    revRound: 0,
    maxFiles: 1,
  });
  assert.equal(fastTooManyFiles.eligible, false);
  assert.equal(fastTooManyFiles.reason, 'too-many-files');
} finally {
  try { execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: repo, stdio: 'ignore' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 1) dedupePlannedTasks merges duplicate instructions while keeping distinct tasks separate
const dedupedTasks = dedupePlannedTasks([
  { id: 'd1', title: '子任务 A', instruction: '实现 L0 减法构建脚本并生成 192 个请求', files: ['host/prepare.mjs'] },
  { id: 'd2', title: '子任务 B', instruction: '实现 L0 减法构建脚本并生成 192 个请求', files: ['host/prepare.mjs'] },
  { id: 'd3', title: '子任务 C', instruction: '编写独立单测校验输出数量', files: ['test/prepare.test.mjs'] },
]);
assert.equal(dedupedTasks.length, 2, 'duplicate instructions must collapse into one task');
assert.deepEqual(dedupedTasks.map((t) => t.id), ['d1', 'd3']);

// 2) buildWorkspaceDiskEvidence counts files and flags undefined.json anomaly
const diskTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-disk-ev-'));
try {
  fs.mkdirSync(path.join(diskTmp, 'host', 'requests'), { recursive: true });
  fs.writeFileSync(path.join(diskTmp, 'host', 'requests', 'undefined.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(diskTmp, 'ok.txt'), 'hello', 'utf8');
  const diskEv = await buildWorkspaceDiskEvidence(diskTmp, Date.now() - 10000);
  assert.equal(diskEv.recentFiles.length, 2);
  assert.equal(diskEv.anomalies.length, 1);
  assert.match(diskEv.anomalies[0].rel, /undefined\.json/);
  assert.match(diskEv.text, /异常产物/);
} finally {
  try { fs.rmSync(diskTmp, { recursive: true, force: true }); } catch {}
}

// 3) parseReviewVerdict rejects reports citing build crash/missing outputs without line-1 pass
assert.equal(parseReviewVerdict('构建失败，host/requests 里只有 undefined.json，产物缺失').passed, false);
assert.equal(parseReviewVerdict('✅ 审查通过\n所有产物核验完整').passed, true);
assert.equal(parseReviewVerdict('❌ 需要返工\n缺少 index.json').passed, false);

// 4) createLocalWebBridge allows same-origin loopback PUT to pass through, while rejecting cross-origin invalid tokens
const bridgeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-bridge-test-'));
try {
  const bridge = createLocalWebBridge(bridgeTmp);
  let resStatus = 0;
  let resBody = '';
  const mkRes = () => ({
    setHeader() {},
    writeHead(s) { resStatus = s; },
    end(b) { resBody = String(b || ''); },
  });
  const sameOriginOut = bridge(
    { method: 'PUT', headers: { origin: 'http://127.0.0.1:3320', host: '127.0.0.1:3320', authorization: 'Bearer plat_tok_123' } },
    mkRes(),
    '/api/collab/rooms/r1',
  );
  assert.equal(Boolean(sameOriginOut.handled), false, 'same-origin loopback PUT should pass through to platform session auth');

  const crossOriginOut = bridge(
    { method: 'PUT', headers: { origin: 'https://agent-chat.top', host: '127.0.0.1:3320', authorization: 'Bearer wrong_tok' } },
    mkRes(),
    '/api/collab/rooms/r1',
  );
  assert.equal(crossOriginOut.handled, true);
  assert.equal(resStatus, 401);
  assert.match(resBody, /本机(?:协作| Bot )授权无效/);
} finally {
  try { fs.rmSync(bridgeTmp, { recursive: true, force: true }); } catch {}
}

// 5) Guard electron preload bridge, no window.prompt in Electron UI, and no leaked developer copy
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preloadSrc = fs.readFileSync(path.join(appRoot, 'electron', 'platform-preload.js'), 'utf8');
assert.match(preloadSrc, /collabBridge\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(\s*['"]agentchat:collab-bridge['"]\s*\)/);

const uiSrc = fs.readFileSync(path.join(appRoot, 'platform-ui', 'collab-studio.js'), 'utf8');
assert.equal(/window\.prompt\s*\(/.test(uiSrc), false, 'collab-studio.js must not use window.prompt (unsupported in Electron)');
assert.match(uiSrc, /function openCollabInputModal\s*\(/);
assert.equal(/本机 18088 Gemma-4|AgentChat-LocalBots/.test(uiSrc), false, 'user-facing collab UI must not leak dev-only strings');

// 6) Verify downloadUpdate resets idle timeout per chunk across multi-chunk Range streaming
const { downloadUpdate } = await import('../electron/platform-update-download.mjs');
const dlPayload = Buffer.alloc(1536 * 1024, 0x61); // 1.5 MB (> 1 MB blockSize, exercises 2 blocks)
const dlTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-dl-test-'));
const dlTarget = path.join(dlTmp, 'out.bin');
const dlServer = http.createServer(async (req, res) => {
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  if (!m) {
    res.writeHead(200, { 'content-length': dlPayload.length });
    res.end(dlPayload);
    return;
  }
  const s = Number(m[1]);
  const e = Math.min(dlPayload.length - 1, Number(m[2]));
  res.writeHead(206, {
    'content-range': `bytes ${s}-${e}/${dlPayload.length}`,
    'content-length': e - s + 1,
  });
  const slice = dlPayload.subarray(s, e + 1);
  const mid = Math.floor(slice.length / 2);
  res.write(slice.subarray(0, mid));
  await new Promise((r) => setTimeout(r, 80));
  res.end(slice.subarray(mid));
});
try {
  await new Promise((resolve) => dlServer.listen(0, '127.0.0.1', resolve));
  const { port } = dlServer.address();
  const seenPercents = [];
  await downloadUpdate(`http://127.0.0.1:${port}/test.bin`, dlTarget, (pct) => seenPercents.push(pct), { timeout: 150, connections: 2 });
  assert.equal(Buffer.compare(fs.readFileSync(dlTarget), dlPayload), 0, 'downloaded bytes match exact payload');
  assert.equal(seenPercents.at(-1), 100);
} finally {
  try { dlServer.close(); } catch {}
  try { fs.rmSync(dlTmp, { recursive: true, force: true }); } catch {}
}

// 7) Verify resolveInstallLayout temporarily forces process.noAsar = true and restores prior value
const { resolveInstallLayout } = await import('../scripts/verify-agentchat-package.mjs');
const asarTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-noasar-test-'));
const origStatSync = fs.statSync;
const prevNoAsar = process.noAsar;
try {
  const fakeAsar = path.join(asarTmp, 'app.asar');
  fs.writeFileSync(fakeAsar, Buffer.from('asar-bytes'));
  process.noAsar = false;
  let observedNoAsarInsideStat = null;
  fs.statSync = function patchedStat(p, ...rest) {
    const st = origStatSync.call(this, p, ...rest);
    if (path.resolve(String(p)) === path.resolve(fakeAsar)) {
      observedNoAsarInsideStat = process.noAsar;
      if (!process.noAsar) {
        return {
          isFile: () => false,
          isDirectory: () => true,
        };
      }
    }
    return st;
  };
  const layout = resolveInstallLayout(asarTmp);
  assert.equal(observedNoAsarInsideStat, true, 'resolveInstallLayout must set process.noAsar = true before statSync');
  assert.equal(layout?.layout, 'asar');
  assert.equal(layout?.hasAsar, true);
  assert.equal(process.noAsar, false, 'resolveInstallLayout must restore process.noAsar after statSync');
} finally {
  fs.statSync = origStatSync;
  process.noAsar = prevNoAsar;
  try { fs.rmSync(asarTmp, { recursive: true, force: true }); } catch {}
}

// 8) Verify non-C default download storage priority & Settings UI/preload IPC wiring
const preloadDlSrc = fs.readFileSync(path.join(appRoot, 'electron', 'platform-preload.js'), 'utf8');
for (const method of ['getDownloadDir', 'setDownloadDir', 'chooseDownloadDir', 'openDownloadDir']) {
  assert.match(preloadDlSrc, new RegExp(`\\b${method}\\s*:`));
}
const mainSrc = fs.readFileSync(path.join(appRoot, 'electron', 'platform-main.js'), 'utf8');
assert.match(mainSrc, /ipcMain\.handle\('agentchat:get-download-dir'/);
assert.match(mainSrc, /ipcMain\.handle\('agentchat:set-download-dir'/);
assert.match(mainSrc, /ipcMain\.handle\('agentchat:choose-download-dir'/);
assert.match(mainSrc, /ipcMain\.handle\('agentchat:open-download-dir'/);
assert.match(mainSrc, /on\('will-download'/);
const sortMatch = mainSrc.match(/function listStorageDrives\([\s\S]*?\n\}/);
assert.ok(sortMatch, 'listStorageDrives helper must exist in electron/platform-main.js');
const appHtml = fs.readFileSync(path.join(appRoot, 'platform-ui', 'index.html'), 'utf8');
assert.match(appHtml, /id="settings-download-dir-box"/);
const appJs = fs.readFileSync(path.join(appRoot, 'platform-ui', 'app.js'), 'utf8');
assert.match(appJs, /async function refreshDownloadDir\(\)/);

// Verify sorting invariant directly: even if C: has 200GB free and D: has 10GB free, D: wins over C:
const syntheticDrives = [
  { drive: 'C:\\', free: 200 * 1024 ** 3, isSystemDrive: true },
  { drive: 'E:\\', free: 5 * 1024 ** 3, isSystemDrive: false },
  { drive: 'D:\\', free: 10 * 1024 ** 3, isSystemDrive: false },
];
syntheticDrives.sort((a, b) => {
  const aPreferred = !a.isSystemDrive && a.free >= 512 * 1024 * 1024;
  const bPreferred = !b.isSystemDrive && b.free >= 512 * 1024 * 1024;
  if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
  if (a.isSystemDrive !== b.isSystemDrive) return a.isSystemDrive ? 1 : -1;
  return b.free - a.free;
});
assert.equal(syntheticDrives[0].drive, 'D:\\', 'largest non-C drive must beat C: even when C: has more free space');
assert.equal(syntheticDrives[2].drive, 'C:\\', 'C: drive must be ranked last');

// 9) Verify clean AV-safe AgentChat-Patch.cmd launcher structure (no base64/certutil dropper heuristics)
const cmdFile = fs.readFileSync(path.join(appRoot, 'platform-ui', 'site', 'AgentChat-Patch.cmd'), 'utf8');
for (const token of [':runps', ':nops', 'pause', 'https://agent-chat.top/downloads/AgentChat-Patch.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%"']) {
  assert.ok(cmdFile.includes(token), `AgentChat-Patch.cmd must include ${token}`);
}
assert.equal(/certutil|FromBase64String|__PAYLOAD_BEGIN__/i.test(cmdFile), false, 'AgentChat-Patch.cmd must not use base64/certutil dropper patterns');

// 10) Verify Feedback Inbox <-> Collab Studio bridge (@feedback expansion + 1-click dispatch)
const fbUiSrc = fs.readFileSync(path.join(appRoot, 'platform-ui', 'feedback-admin-ui.js'), 'utf8');
assert.match(fbUiSrc, /派发到协作室/);
assert.match(fbUiSrc, /一键派发未解决/);
assert.match(fbUiSrc, /function formatBatchFeedbackForCollab\(/);
assert.match(fbUiSrc, /window\.FeedbackAdminBridge\s*=/);
assert.match(fbUiSrc, /window\.dispatchFeedbackToCollab/);
const csFbSrc = fs.readFileSync(path.join(appRoot, 'platform-ui', 'collab-studio.js'), 'utf8');
assert.match(csFbSrc, /async function expandFeedbackMentions\(/);
assert.match(csFbSrc, /window\.dispatchFeedbackToCollab\s*=/);
assert.match(csFbSrc, /🐛 @feedback/);

// 11) Desktop Defect 2: resolveCliSpawn quotes .cmd/.bat paths with spaces via cmd /d /s /c + windowsVerbatimArguments
const spaceCmdSpec = resolveCliSpawn('D:\\New Folder\\Tools (x64)\\dsh.cmd', ['--version', 'hello world']);
if (process.platform === 'win32') {
  assert.equal(spaceCmdSpec.verbatim, true, '.cmd spawn on Windows must set verbatim: true');
  assert.match(spaceCmdSpec.runBin, /cmd(\.exe)?$/i);
  assert.equal(spaceCmdSpec.runArgs[0], '/d');
  assert.equal(spaceCmdSpec.runArgs[1], '/s');
  assert.equal(spaceCmdSpec.runArgs[2], '/c');
  assert.match(spaceCmdSpec.runArgs[3], /^""D:\\New Folder\\Tools \(x64\)\\dsh\.cmd" --version "hello world""$/);

  // Execute a real temporary .cmd script inside a directory containing spaces
  const spaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab space dir '));
  try {
    const testCmdPath = path.join(spaceDir, 'probe tool.cmd');
    fs.writeFileSync(testCmdPath, '@echo off\r\necho PROBE_OK:%~1:%~2\r\n', 'utf8');
    const sp = resolveCliSpawn(testCmdPath, ['--version', 'hello world']);
    const out = await new Promise((resolve, reject) => {
      execFile(sp.runBin, sp.runArgs, { windowsHide: true, windowsVerbatimArguments: Boolean(sp.verbatim) }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message} | stderr=${stderr}`));
        else resolve(String(stdout || '').trim());
      });
    });
    assert.equal(out, 'PROBE_OK:--version:hello world', 'real .cmd in path with spaces must execute cleanly');
  } finally {
    try { fs.rmSync(spaceDir, { recursive: true, force: true }); } catch {}
  }
}

// 12) Desktop Defect 3 (Option A) + S1 (deepseek-cli sandbox) + Minor 5 (retry preserves strictSandbox)
const collabSrc = fs.readFileSync(path.join(appRoot, 'src', 'platform-collab.js'), 'utf8');
assert.match(collabSrc, /dshProv\s*===\s*'deepseek-account'/);
assert.match(collabSrc, /- id: deepseek-account\\n  disabled: false/);
assert.match(collabSrc, /- id: credentials\\n  disabled: false/);
assert.match(collabSrc, /- id: authorization\\n  disabled: false/);
assert.match(collabSrc, /'--permission-mode',\s*dshPermissionPreset/);
assert.match(collabSrc, /skipDshSandbox\s*=\s*false/);
assert.match(collabSrc, /permissionMode:\s*permMode,\s*strictSandbox\s*\},\s*true,\s*skipDshSandbox/);
assert.match(collabSrc, /msVal\s*>=\s*60000\s*\?[^;]+秒/);

// 13) S2 + M4: parseReviewVerdict handles all negated/failure cases & environment blocker detection
assert.equal(parseReviewVerdict('测试尚未审查通过，有 2 个 fail').passed, false, 'must reject negated pass with fails');
assert.equal(parseReviewVerdict('本轮 2 个用例失败，请修复').passed, false, 'must reject failing test count');
assert.equal(parseReviewVerdict('不通过：wordcount.js 缺失').passed, false, 'must reject explicit fail');
assert.equal(parseReviewVerdict('不 PASS，缺测试').passed, false, 'must reject negated PASS');
assert.equal(parseReviewVerdict('全部通过，没有未生成的文件').passed, true, 'must accept pass with negated missing phrase');
assert.equal(parseReviewVerdict('**✅ 审查通过**\n所有用例通过，无缺失文件').passed, true, 'must accept markdown-bold pass');
const envBlockerVerdict = parseReviewVerdict('❌ 需要返工\n根因不在代码层，当前沙箱 spawn EPERM 无法执行单测');
assert.equal(envBlockerVerdict.passed, false);
assert.equal(envBlockerVerdict.envBlocked, true, 'must flag environment/sandbox blocker');

// 14) S3: routePlannedTasks preserves explicit planner assignment and load-balances unassigned hard tasks
const strongA = { id: 'sa', role: 'worker-strong', priority: 8, kind: 'codex-cli', command: 'C:\\codex.exe', model: 'm-a' };
const strongB = { id: 'sb', role: 'worker-strong', priority: 7, kind: 'claude-cli', command: 'C:\\claude.exe', model: 'm-b' };
const preservedPlan = routePlannedTasks([
  { id: 'p1', title: '实现核心模块 A', assigneeId: 'sa', plannerAssigned: true, complexity: 'complex', files: ['src/a.js'] },
  { id: 'p2', title: '实现核心模块 B', assigneeId: 'sb', plannerAssigned: true, complexity: 'complex', files: ['src/b.js'] },
], [strongA, strongB]);
assert.equal(preservedPlan.find((t) => t.id === 'p1').assigneeId, 'sa');
assert.equal(preservedPlan.find((t) => t.id === 'p2').assigneeId, 'sb', 'explicit planner assignment to second worker must not be overwritten');

const balancedHard = routePlannedTasks([
  { id: 'bh1', title: '复杂重构任务一', complexity: 'complex', files: ['src/x.js'] },
  { id: 'bh2', title: '复杂重构任务二', complexity: 'complex', files: ['src/y.js'] },
], [strongA, strongB]);
assert.deepEqual(
  balancedHard.map((t) => t.assigneeId).sort(),
  ['sa', 'sb'],
  'unassigned hard tasks should load-balance across available strong workers',
);

// 15) S5 + S1 readonly: CLI workspace checkpoints record & rollback, and revertUnauthorized reverts create/modify/delete
const cpTestTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-cp-cli-'));
try {
  const wsDir = path.join(cpTestTmp, 'ws');
  const cpDir = path.join(cpTestTmp, 'collab');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'keep.txt'), 'original-content', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'drop.txt'), 'must-stay', 'utf8');

  const cpMgr = createCheckpointManager(cpDir);
  const fakeRoom = { id: 'room_cp_test', workspaceDir: wsDir, checkpoints: [] };

  // (a) Normal CLI run: record new, modified, and deleted files, then /rollback restores everything
  const b1 = await cpMgr.captureWorkspaceBaseline(fakeRoom, 'run_cli_1', wsDir);
  fs.writeFileSync(path.join(wsDir, 'keep.txt'), 'modified-by-cli-longer', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'created.txt'), 'new-file', 'utf8');
  fs.unlinkSync(path.join(wsDir, 'drop.txt'));
  const res1 = await cpMgr.commitWorkspaceDiffToCheckpoint(fakeRoom, 'run_cli_1', wsDir, b1, { revertUnauthorized: false });
  assert.equal(res1.recorded, 3, 'should record created, modified, and deleted files');
  assert.equal(fakeRoom.checkpoints.length, 1);

  const rb = cpMgr.rollbackCheckpoint(fakeRoom, 'run_cli_1');
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(path.join(wsDir, 'keep.txt'), 'utf8'), 'original-content');
  assert.equal(fs.readFileSync(path.join(wsDir, 'drop.txt'), 'utf8'), 'must-stay');
  assert.equal(fs.existsSync(path.join(wsDir, 'created.txt')), false);

  // (b) Readonly enforcement: unauthorized CLI writes are reverted immediately
  const b2 = await cpMgr.captureWorkspaceBaseline(fakeRoom, 'run_cli_ro', wsDir);
  fs.writeFileSync(path.join(wsDir, 'keep.txt'), 'unauthorized-overwrite', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'rogue.txt'), 'should-be-deleted', 'utf8');
  fs.unlinkSync(path.join(wsDir, 'drop.txt'));
  const res2 = await cpMgr.commitWorkspaceDiffToCheckpoint(fakeRoom, 'run_cli_ro', wsDir, b2, { revertUnauthorized: true });
  assert.equal(res2.reverted.length, 3, 'readonly guard must revert create, modify, and delete');
  assert.equal(fs.readFileSync(path.join(wsDir, 'keep.txt'), 'utf8'), 'original-content');
  assert.equal(fs.readFileSync(path.join(wsDir, 'drop.txt'), 'utf8'), 'must-stay');
  assert.equal(fs.existsSync(path.join(wsDir, 'rogue.txt')), false);
} finally {
  try { fs.rmSync(cpTestTmp, { recursive: true, force: true }); } catch {}
}

// 16) M1 & M2 + Minor 4: validateWorkspaceDir & sanitizeMemberInput
const badWs = validateWorkspaceDir(path.join(os.tmpdir(), 'definitely-does-not-exist-collab-xyz-9999'));
assert.equal(badWs.ok, false, 'nonexistent workspaceDir must be rejected');
const goodWs = validateWorkspaceDir(os.tmpdir());
assert.equal(goodWs.ok, true);

const { cleaned: sanitized } = sanitizeMemberInput({
  id: 'm1',
  name: `<img src=x onerror=alert(1)>${'超长名字'.repeat(30)}`,
  role: '超级管理员',
  kind: 'claude-cli',
  timeoutMs: -50,
  priority: 999,
  __proto_evil__: 'drop-me',
  unknownField: 'drop-me',
});
assert.equal(sanitized.name.length <= 48, true, 'member name must be capped at 48 chars');
assert.equal(/[<>]/.test(sanitized.name), false, 'HTML tags must be stripped from member name');
assert.equal(sanitized.role, 'worker', 'invalid role must fall back to worker');
assert.equal(sanitized.timeoutMs, 900_000, 'invalid negative timeoutMs must fall back to default 900s');
assert.equal(sanitized.priority, 10, 'priority must be clamped to 1..10');
assert.equal('unknownField' in sanitized, false, 'unknown fields must be stripped');

const { cleaned: syncedKindName } = sanitizeMemberInput(
  { id: 'm2', name: '强执行师 (Codex)', kind: 'claude-cli', role: 'worker-strong' },
  { id: 'm2', name: '强执行师 (Codex)', kind: 'codex-cli', role: 'worker-strong' },
);
assert.equal(syncedKindName.name, '强执行师 (Claude Code)', 'switching kind should sync default parenthesized tool suffix');

// 17) M3, M5, M6, Minor 1-3 & Quota reset UI guards
assert.match(collabSrc, /协作任务运行中，请先停止后再修改房间权限、成员或工作目录/);
assert.match(collabSrc, /⚠️ \*\*未通过审查（草稿 v\$\{nextVersion\}）\*\*/);
assert.match(collabSrc, /reviewPassed:\s*runInfo\.failed\s*\?\s*false\s*:\s*\(room\.enableReview\s*\?\s*runInfo\.reviewPassed\s*===\s*true\s*:\s*null\)/);
assert.match(collabSrc, /idle:\s*true/);
assert.match(collabSrc, /task\.status\s*=\s*pausedByGuidance\s*\?\s*'pending'\s*:\s*'cancelled'/);
assert.equal(/\bserializeRoom\s*\(/.test(collabSrc), false, 'polish-config must use sanitizeRoomForClient instead of undefined serializeRoom');
assert.match(csFbSrc, /已重置 <small>\(待下次调用确认\)<\/small>/);

// 18) N3: 450+ pre-existing files must NEVER be misclassified as newly created or deleted on /rollback
const n3Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-n3-450-'));
try {
  const ws450 = path.join(n3Tmp, 'ws');
  const cp450 = path.join(n3Tmp, 'cp');
  fs.mkdirSync(ws450, { recursive: true });
  for (let i = 0; i < 450; i += 1) {
    fs.writeFileSync(path.join(ws450, `old_${String(i).padStart(3, '0')}.txt`), `keep-${i}`, 'utf8');
  }
  const mgr450 = createCheckpointManager(cp450);
  const room450 = { id: 'room_n3', workspaceDir: ws450, checkpoints: [] };

  // (a) Full 450-file baseline + 1 new file -> /rollback deletes only the new file
  const base450 = await mgr450.captureWorkspaceBaseline(room450, 'run_n3_full', ws450);
  assert.equal(base450.files.size, 450);
  const newFileFull = path.join(ws450, 'brand_new_full.txt');
  fs.writeFileSync(newFileFull, 'created-in-run', 'utf8');
  const diffFull = await mgr450.commitWorkspaceDiffToCheckpoint(room450, 'run_n3_full', ws450, base450, { revertUnauthorized: false });
  assert.equal(diffFull.recorded, 1);
  const rb450 = mgr450.rollbackCheckpoint(room450, 'run_n3_full');
  assert.equal(rb450.ok, true);
  assert.equal(fs.existsSync(newFileFull), false, 'newly created file must be removed by /rollback');
  for (let i = 0; i < 450; i += 1) {
    assert.equal(fs.existsSync(path.join(ws450, `old_${String(i).padStart(3, '0')}.txt`)), true, `old_${i} must not be deleted`);
  }

  // (b) Truncated scan (maxFiles=200 on 450 files) must still never delete unscanned pre-existing files
  const baseTrunc = await mgr450.captureWorkspaceBaseline(room450, 'run_n3_trunc', ws450, { maxFiles: 200 });
  assert.equal(baseTrunc.truncated, true);
  assert.ok(baseTrunc.warning, 'truncated baseline must emit explicit warning');
  const newFileTrunc = path.join(ws450, 'zzz_brand_new_trunc.txt');
  fs.writeFileSync(newFileTrunc, 'created-under-trunc', 'utf8');
  await mgr450.commitWorkspaceDiffToCheckpoint(room450, 'run_n3_trunc', ws450, baseTrunc, { revertUnauthorized: false });
  mgr450.rollbackCheckpoint(room450, 'run_n3_trunc');
  for (let i = 0; i < 450; i += 1) {
    assert.equal(fs.existsSync(path.join(ws450, `old_${String(i).padStart(3, '0')}.txt`)), true, `truncated rollback must preserve old_${i}`);
  }
} finally {
  try { fs.rmSync(n3Tmp, { recursive: true, force: true }); } catch {}
}

// 19) N4 & N7: >160 files still backed up (not silently skipped), warnings surfaced, and commitCliBaseline runs in finally
const n4Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-n4-'));
try {
  const ws200 = path.join(n4Tmp, 'ws');
  const cp200 = path.join(n4Tmp, 'cp');
  fs.mkdirSync(ws200, { recursive: true });
  for (let i = 0; i < 200; i += 1) {
    fs.writeFileSync(path.join(ws200, `f_${String(i).padStart(3, '0')}.txt`), `v1-${i}`, 'utf8');
  }
  const mgr200 = createCheckpointManager(cp200);
  const room200 = { id: 'room_n4', workspaceDir: ws200, checkpoints: [] };
  const base200 = await mgr200.captureWorkspaceBaseline(room200, 'run_n4', ws200);
  assert.equal(base200.snapshotExisting, true, '>160 files must still enable pre-edit backup');
  assert.equal(base200.backups.size, 200);
  fs.writeFileSync(path.join(ws200, 'f_199.txt'), 'v2-edited', 'utf8');
  const diff200 = await mgr200.commitWorkspaceDiffToCheckpoint(room200, 'run_n4', ws200, base200, { revertUnauthorized: false });
  assert.equal(diff200.recorded, 1);
  assert.equal(room200.checkpoints.length, 1);
  mgr200.rollbackCheckpoint(room200, 'run_n4');
  assert.equal(fs.readFileSync(path.join(ws200, 'f_199.txt'), 'utf8'), 'v1-199');
} finally {
  try { fs.rmSync(n4Tmp, { recursive: true, force: true }); } catch {}
}
assert.match(collabSrc, /const commitCliBaseline = async \(\) => \{/);
assert.match(collabSrc, /finally\s*\{[\s\S]{0,200}commitCliBaseline\(\)/);

// 20) N2 + N1 + N5: parallel-synth permission, Phase 4 synth baseline/readonly guard, dsh sandbox non-silent fallback
assert.match(collabSrc, /readOnly:\s*room\.permissionMode\s*===\s*'readonly'/);
assert.match(collabSrc, /const synthBaseline\s*=[\s\S]{0,160}checkpointManager\.captureWorkspaceBaseline(?:Async)?\(room,\s*runId,\s*synthCwd\)/);
assert.match(collabSrc, /const synthReadOnly\s*=\s*room\.permissionMode\s*===\s*'readonly'/);
assert.match(collabSrc, /checkpointManager\.commitWorkspaceDiffToCheckpoint\(room,\s*runId,\s*synthCwd,\s*synthBaseline,\s*\{\s*revertUnauthorized:\s*synthReadOnly/);
assert.match(collabSrc, /DeepSeek Harness CLI 不支持 --sandbox 沙箱参数，严格沙箱模式下拒绝降级裸跑/);
assert.match(collabSrc, /\[沙箱降级告警\] DeepSeek Harness CLI 不支持 --sandbox 参数/);

// 21) N6: parseReviewVerdict 24-sentence accuracy suite
const verdictCases = [
  // Structured VERDICT lines (6)
  ['VERDICT: PASS', true],
  ['VERDICT: REWORK', false],
  ['VERDICT: BLOCKED', false],
  ['VERDICT: PASS\n所有检查项通过', true],
  ['VERDICT: REWORK\n需要补充边界测试', false],
  ['VERDICT: BLOCKED\n沙箱权限受限', false],
  // False-rejects that must pass (6)
  ['18 个测试全部通过，fail 0', true],
  ['无测试失败', true],
  ['全部通过，没有未生成的文件', true],
  ['**✅ 审查通过**\n所有用例通过，无缺失文件', true],
  ['0 个失败，所有测试通过', true],
  ['没有发现阻塞问题，全部通过', true],
  // False-passes that must fail (10)
  ['fail 2，pass 16', false],
  ['有 1 处缺陷：空串未处理', false],
  ['存在阻塞缺陷，打回', false],
  ['不建议通过', false],
  ['通过不了，wordcount 报错', false],
  ['结果：FAIL', false],
  ['测试尚未审查通过，有 2 个 fail', false],
  ['本轮 2 个用例失败，请修复', false],
  ['不通过：wordcount.js 缺失', false],
  ['不 PASS，缺测试', false],
  // Ambiguous / empty defaults to false (2)
  ['已查看代码，逻辑比较复杂，请继续关注', false],
  ['', false],
];
assert.equal(verdictCases.length, 24);
for (const [text, expected] of verdictCases) {
  assert.equal(parseReviewVerdict(text).passed, expected, `parseReviewVerdict failed for: ${JSON.stringify(text)}`);
}

// 22) 4 minor fixes: empty workspaceDir rejected, no pickPool dead code, group count > 1 message, runId stale event filter & cleanup wait
assert.equal(validateWorkspaceDir('').ok, false, 'empty workspaceDir must be rejected');
assert.equal(validateWorkspaceDir('   ').ok, false, 'whitespace workspaceDir must be rejected');
assert.equal(/allDoerPool\.length\s*>\s*1\s*&&\s*!preferLightWorker\s*\?\s*hardPool\s*:\s*hardPool/.test(collabSrc), false, 'pickPool dead ternary must be removed');
assert.match(collabSrc, /const phaseLabel\s*=\s*taskGroups\.length\s*>\s*1\s*\r?\n\s*\?\s*`正在并行执行/);
assert.doesNotMatch(collabSrc, /taskGroups\.size/);
assert.match(collabSrc, /正在顺序执行/);
assert.match(collabSrc, /stoppedRunIds\.has\(evRunId\)/);
assert.match(collabSrc, /await waitForPriorRunCleanup\(room\.id,\s*6000\)/);

// 23) Frontend read-only checks (app.js, api-bot-contacts.js, collab-studio.js, collab-studio.css)
const appJsSrc = fs.readFileSync(path.join(appRoot, 'platform-ui', 'app.js'), 'utf8');
assert.match(appJsSrc, /function isConversationCurrentlyVisible\s*\(/);
assert.match(appJsSrc, /window\.isConversationCurrentlyVisible\s*=\s*isConversationCurrentlyVisible/);
assert.match(appJsSrc, /innerWidth\s*<\s*760/);
assert.match(appJsSrc, /airy-compact-home/);
assert.match(appJsSrc, /airy-collab-open/);
assert.match(appJsSrc, /_retried\s*=\s*false/);
assert.match(appJsSrc, /2200/);

const apiBotSrc = fs.readFileSync(path.join(appRoot, 'platform-ui', 'api-bot-contacts.js'), 'utf8');
assert.match(apiBotSrc, /isConversationCurrentlyVisible\('apiBot:'\+bot\.id\)/);
assert.match(apiBotSrc, /state\.unread\.delete\('apiBot:'\+id\);window\.refreshUnreadBadge&&window\.refreshUnreadBadge\(\)/);

const guideCssSrc = fs.readFileSync(path.join(appRoot, 'platform-ui', 'collab-studio.css'), 'utf8');
const guideCardCssMatch = guideCssSrc.match(/\.collab-guide-panel[\s\S]*?\.collab-guide-card code\s*\{[^}]*\}/);
assert.ok(guideCardCssMatch, 'collab-guide styles must exist');
assert.equal(/--airy-ink-muted/.test(guideCardCssMatch[0]), false, 'collab guide must not use low-contrast --airy-ink-muted');
assert.match(guideCssSrc, /:root\[data-theme="dark"\]\s*\.collab-guide-panel/);

const guideBlockMatch = uiSrc.match(/function openCollabGuideModal\s*\([^)]*\)\s*\{[\s\S]*?\n  \}/);
assert.ok(guideBlockMatch, 'openCollabGuideModal must exist');
const guideCards = guideBlockMatch[0].match(/class="collab-guide-card"/g) || [];
assert.ok(guideCards.length >= 7, 'collab guide must have rich guide cards');
assert.equal(/同源请求|桥接令牌|Worktree|不重叠子任务/.test(guideBlockMatch[0]), false, 'collab guide must avoid technical jargon');

// #collab-prompt syncPromptHeight(ta) height reset
assert.match(uiSrc, /function syncPromptHeight\s*\(ta\)\s*\{/);
assert.match(uiSrc, /if\s*\(!ta\.value\)\s*\{\s*ta\.style\.height\s*=\s*'';\s*return;\s*\}/);
assert.match(uiSrc, /const resizePrompt\s*=\s*\(\)\s*=>\s*syncPromptHeight\(ta\)/);
assert.ok((uiSrc.match(/syncPromptHeight\(ta\)/g) || []).length >= 8, 'syncPromptHeight(ta) must be called across input and programmatic ta.value updates');

// 24) Reviewer runs on main workspace without stale worktree, tracks changedFiles for Phase 4 audit, plus schedule UI label/layout
assert.match(collabSrc, /member\.role !== 'reviewer' && !task\?\.noWorktree/);
assert.match(collabSrc, /审查官自修改动核验清单（主控定稿前必须复核）/);
{
  const revWs = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-rev-diff-'));
  const revCpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-rev-cp-'));
  const revCp = createCheckpointManager(revCpDir);
  fs.writeFileSync(path.join(revWs, 'existing.js'), 'const a = 1;\n');
  const revRoom = { id: 'room_rev', workspaceDir: revWs, checkpoints: [] };
  const base = await revCp.captureWorkspaceBaseline(revRoom, 'run_rev_1', revWs);
  fs.writeFileSync(path.join(revWs, 'existing.js'), 'const a = 200; // modified by reviewer\n');
  fs.writeFileSync(path.join(revWs, 'added.js'), 'const b = 3;\n');
  const revDiff = await revCp.commitWorkspaceDiffToCheckpoint(revRoom, 'run_rev_1', revWs, base, { revertUnauthorized: false });
  assert.ok(Array.isArray(revDiff.changedFiles) && revDiff.changedFiles.length === 2, 'changedFiles must record modified and created files');
  assert.ok(revDiff.changedFiles.some((f) => f.relPath === 'existing.js' && f.action === 'modified'));
  assert.ok(revDiff.changedFiles.some((f) => f.relPath === 'added.js' && f.action === 'created'));
  fs.rmSync(revWs, { recursive: true, force: true });
  fs.rmSync(revCpDir, { recursive: true, force: true });
}
assert.match(uiSrc, /function resolveEffectiveMemberModel\s*\(/);
assert.match(uiSrc, /__agentChatCollabScheduleTicker/);
assert.match(guideCssSrc, /\.cm-schedule-time-row\s*\{/);
assert.match(guideCssSrc, /\.cm-schedule-action-row\s*\{/);

// 25) Subscription-saving light-worker-first dispatch + rework escalation to strong worker
assert.match(collabSrc, /const preferLightActive = hasLightWorkers && room\.preferLightWorker !== false;/);
assert.match(collabSrc, /【订阅额度优先策略】/);
assert.match(collabSrc, /preferLightWorker:\s*preferLightActive/);
assert.match(collabSrc, /弱执行师返工未果，已自动升级强执行师接力/);

// 26) Phase 4 Lead bounded re-dispatch, merged reviewer-supervisor role & progress bar, and blueprint/anti-coupled-split rules
{
  const supSanitized = sanitizeMemberInput({ name: '进度监工', role: 'supervisor', kind: 'http-openai', baseUrl: 'http://127.0.0.1:3010/v1', model: 'deepseek-v4.1-flash' });
  assert.equal(supSanitized.cleaned.role, 'reviewer', 'legacy supervisor role must normalize into reviewer');

  const leadInline = parseLeadReworkDirective('复核发现测试缺失\nLEAD_REWORK_JSON: {"reason":"缺少边界校验","tasks":[{"assigneeId":"dev","title":"补齐边界测试","files":["src/a.js"],"instruction":"补齐空值校验并运行单测"}]}');
  assert.ok(leadInline && leadInline.tasks.length === 1);
  assert.equal(leadInline.reason, '缺少边界校验');
  assert.equal(leadInline.tasks[0].assigneeId, 'dev');
  assert.deepEqual(leadInline.tasks[0].files, ['src/a.js']);

  const leadFenced = parseLeadReworkDirective('```lead-rework\n{"reason":"接口404","tasks":[{"assigneeId":"dev_strong","title":"修路由","files":["src/r.js"],"instruction":"修复路由映射"}]}\n```');
  assert.ok(leadFenced && leadFenced.tasks.length === 1 && leadFenced.tasks[0].assigneeId === 'dev_strong');
  assert.equal(parseLeadReworkDirective('一切正常，直接定稿交付。'), null);

  const supOk = parseSupervisorProgress('{"percent":145,"stage":"并行修改","velocity":"slow","driftRisk":"high","summary":"多次修改同一文件","alert":"疑似原地打转","guidance":"请先定位报错行"}');
  assert.ok(supOk);
  assert.equal(supOk.percent, 100, 'percent clamped to 100');
  assert.equal(supOk.velocity, 'slow');
  assert.equal(supOk.driftRisk, 'high');
  assert.equal(supOk.alert, '疑似原地打转');
  assert.equal(supOk.guidance, '请先定位报错行');
  assert.equal(parseSupervisorProgress('纯文本无法解析'), null);
}
assert.match(collabSrc, /const supervisors = reviewers;/);
assert.match(collabSrc, /const SUPERVISOR_MIN_INTERVAL_MS = 120000;/);
assert.match(collabSrc, /const MAX_SUPERVISOR_LLM_CHECKS = 12;/);
assert.match(collabSrc, /await waitSupervisorIdle\(\);/);
assert.match(collabSrc, /emitEvent\(room\.id,\s*'supervisor-progress'/);
assert.match(collabSrc, /【主控二审兜底重派（最多 1 轮）】/);
assert.match(collabSrc, /主控二审触发兜底重派（1\/1）/);
assert.match(collabSrc, /严禁强行拆给多个并行执行者/);
assert.match(collabSrc, /【计划要求与施工蓝图】/);
assert.match(uiSrc, /id="collab-supervisor-bar"/);
assert.match(uiSrc, /审查·监工/);
assert.match(uiSrc, /eventName === 'supervisor-progress'/);
assert.match(guideCssSrc, /\.collab-supervisor-bar\s*\{/);
// 12-07：执行段后监工继续观测（只更新进度，不干预），进度上限按阶段 67 / 86 / 97，100 只由收尾给出
assert.match(collabSrc, /runSupervisorCheck\('阶段观测巡检', \{ observeOnly: true \}\)/);
assert.match(collabSrc, /supPctCap = 86;\s*startPostExecTicker\(\);/);
assert.match(collabSrc, /supPctCap = 97;/);
assert.match(collabSrc, /if \(patch && patch\.running === false\) stopPostExecTicker\(\);/);
// 12-07：主控定稿阶段自己跑的测试 / 落的盘计入门禁（三处定稿调用都接测试事件）
assert.equal(collabSrc.split('onTestEvent: onSynthTestEvent').length - 1, 3);
assert.match(collabSrc, /evaluateCollabTests\(\[\.\.\.\(room\.tasks \|\| \[\]\),(?:\s*\.\.\.hostGateTasks,)?\s*synthEvidence\], requiredTests\)/);
{
  const failedWorker = { status: 'error', changedFiles: [], testResults: {} };
  const synthEvidence = { changedFiles: ['stats.js', 'stats.test.js'], testResults: {} };
  assert.equal(evaluateCollabTests([failedWorker, synthEvidence], []).status, 'not-run');
  synthEvidence.testResults['node --test'] = { exitCode: 0, blocked: false, at: Date.now() };
  assert.equal(evaluateCollabTests([failedWorker, synthEvidence], []).status, 'passed');
  synthEvidence.testResults['node --test'].stale = true;
  assert.equal(evaluateCollabTests([failedWorker, synthEvidence], []).status, 'not-run');
}

// 27) Round-4 regression guards: B1 synthSys, M1 async incremental baseline, M2 Markdown/negation verdict edge cases, M3 supervisor settle
assert.match(collabSrc, /const synthSys\s*=\s*\[[\s\S]{100,4500}const synthEffectiveSys\s*=\s*`\$\{synthSys\}/);
assert.match(collabSrc, /function settleSupervisorStateOnStopOrFail\(/);
assert.match(collabSrc, /function settleStuckStreamingMessages\(/);

const m2Cases = [
  ['## VERDICT: REWORK\n其余检查均通过。', false],
  ['- VERDICT: REWORK', false],
  ['> VERDICT: REWORK\n其余检查均通过。', false],
  ['VERDICT: PASS | REWORK | BLOCKED', false],
  ['VERDICT: PASS\n❌ 需要返工', false],
  ['没通过。', false],
  ['未全部通过。', false],
  ['并非全部通过。', false],
  ['部分通过。', false],
  ['3 个测试中 1 个没有通过。', false],
  ['没有报错，但有 2 个测试失败，其余通过。', false],
  ['VERDICT: PASS ✅ 审查通过', true],
];
for (const [sample, expected] of m2Cases) {
  const actual = parseReviewVerdict(sample);
  assert.equal(actual.passed, expected, `M2 parseReviewVerdict mismatch for: ${JSON.stringify(sample)} -> ${JSON.stringify(actual)}`);
}

const m1Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-m1-async-'));
try {
  const m1Ws = path.join(m1Tmp, 'ws');
  const m1CpDir = path.join(m1Tmp, 'cp');
  fs.mkdirSync(m1Ws, { recursive: true });
  for (let i = 0; i < 60; i += 1) {
    fs.writeFileSync(path.join(m1Ws, `file_${String(i).padStart(2, '0')}.txt`), `payload-${i}`, 'utf8');
  }
  const m1Mgr = createCheckpointManager(m1CpDir);
  const m1Room = { id: 'room_m1', workspaceDir: m1Ws, checkpoints: [] };
  const bAsync1 = await m1Mgr.captureWorkspaceBaselineAsync(m1Room, 'run_async_1', m1Ws, { maxFiles: 30 });
  assert.ok(bAsync1 && bAsync1.truncated === true && bAsync1.backups.size === 30);
  assert.match(bAsync1.warning, /\/rollback/);
  const bAsync2 = await m1Mgr.captureWorkspaceBaselineAsync(m1Room, 'run_async_2', m1Ws, { maxFiles: 30 });
  assert.ok(bAsync2 && bAsync2.backups.size === 30);
  fs.writeFileSync(path.join(m1Ws, 'file_00.txt'), 'edited-by-task', 'utf8');
  const m1Diff = await m1Mgr.commitWorkspaceDiffToCheckpoint(m1Room, 'run_async_2', m1Ws, bAsync2, { revertUnauthorized: false });
  assert.equal(m1Diff.recorded, 1);
  const m1Rb = m1Mgr.rollbackCheckpoint(m1Room, 'run_async_2');
  assert.equal(m1Rb.ok, true, `rollback must succeed: ${JSON.stringify(m1Rb)}`);
  assert.equal(fs.readFileSync(path.join(m1Ws, 'file_00.txt'), 'utf8'), 'payload-0');
} finally {
  try { fs.rmSync(m1Tmp, { recursive: true, force: true }); } catch {}
}

// 28) Worktree internal-path skip (.collab-attachments / .collab-worktrees), Pause/Resume routes & UI, and Mac bridge hash auto-pair
{
  assert.equal(isCollabInternalPath('.collab-attachments/room_1/img.png'), true);
  assert.equal(isCollabInternalPath('./.collab-worktrees/wt1/foo.js'), true);
  assert.equal(isCollabInternalPath('src/platform-collab.js'), false);

  const wtTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-wt-internal-'));
  try {
    const mainWs = path.join(wtTmp, 'main');
    const wtWs = path.join(wtTmp, 'wt');
    fs.mkdirSync(path.join(mainWs, '.collab-attachments', 'room_1'), { recursive: true });
    fs.mkdirSync(path.join(wtWs, '.collab-attachments', 'room_1'), { recursive: true });
    fs.writeFileSync(path.join(mainWs, '.collab-attachments', 'room_1', 'a.png'), 'main-img');
    fs.writeFileSync(path.join(wtWs, '.collab-attachments', 'room_1', 'a.png'), 'wt-img');
    fs.writeFileSync(path.join(wtWs, 'new-output.txt'), 'ok');
    await applyWorktreeChanges(mainWs, wtWs, {
      patch: Buffer.alloc(0),
      untracked: ['.collab-attachments/room_1/a.png', '.collab-worktrees/wt1/tmp.txt', 'new-output.txt'],
    });
    assert.equal(fs.readFileSync(path.join(mainWs, 'new-output.txt'), 'utf8'), 'ok');
    assert.equal(fs.readFileSync(path.join(mainWs, '.collab-attachments', 'room_1', 'a.png'), 'utf8'), 'main-img');
  } finally {
    try { fs.rmSync(wtTmp, { recursive: true, force: true }); } catch {}
  }

  assert.match(collabSrc, /action === 'pause' && req\.method === 'POST'/);
  assert.match(collabSrc, /action === 'resume' && req\.method === 'POST'/);
  assert.match(collabSrc, /action === 'discard-pause' && req\.method === 'POST'/);
  assert.match(collabSrc, /const isResuming = Boolean\(resumeFrom && Array\.isArray\(resumeFrom\.tasks\)/);
  assert.match(uiSrc, /id="collab-pause-btn"/);
  assert.match(uiSrc, /id="collab-resume-bar"/);
  assert.match(uiSrc, /#local-bridge=\(/);
}

// 29) Round-5 2.5.40 hardening: P1 planning readonly, N1 concurrent baseline lock, N2 hash-verified cache, Worktree --3way, verdict polish, resume continuity, reviewPassed null
{
  assert.match(collabSrc, /const planBaseline =[\s\S]*?captureWorkspaceBaselineAsync/);
  assert.match(collabSrc, /commitWorkspaceDiffToCheckpoint\(room,\s*runId,\s*planCwd,\s*planBaseline,\s*\{\s*revertUnauthorized:\s*planIsReadOnly/);
  assert.match(collabSrc, /reviewPassed:\s*runInfo\.failed\s*\?\s*false/);
  assert.match(collabSrc, /originalRunId:\s*running\.runId/);
  const worktreeModSrc = fs.readFileSync(path.join(appRoot, 'src', 'collab', 'worktree.js'), 'utf8');
  assert.match(worktreeModSrc, /git',\s*\['merge-file',\s*'-p'/);

  for (const [txt, exp] of [
    ['失败 0 个，通过 18 个', true],
    ['没有发现失败的用例，审查通过', true],
    ['非常不错，通过', true],
    ['不建议通过', false],
  ]) {
    assert.equal(parseReviewVerdict(txt).passed, exp, `verdict check failed for ${txt}`);
  }

  // N1 + N2 runtime verification
  const nTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hermes-n1n2-'));
  try {
    const ws = path.join(nTmp, 'ws');
    const cp = path.join(nTmp, 'cp');
    fs.mkdirSync(ws, { recursive: true });
    for (let i = 0; i < 60; i += 1) {
      fs.writeFileSync(path.join(ws, `f_${String(i).padStart(2, '0')}.txt`), `body-${i}`, 'utf8');
    }
    const verFile = path.join(ws, 'version.txt');
    fs.writeFileSync(verFile, 'VERSION-ONE', 'utf8');
    const st1 = fs.statSync(verFile);

    const mgr = createCheckpointManager(cp);
    const roomObj = { id: 'room_n1n2', workspaceDir: ws, checkpoints: [] };

    // N1: concurrent baseline captures share repo lock and must lose 0 backups
    const [b1, b2] = await Promise.all([
      mgr.captureWorkspaceBaselineAsync(roomObj, 'run_c1', ws),
      mgr.captureWorkspaceBaselineAsync(roomObj, 'run_c2', ws),
    ]);
    assert.ok(b1 && b2);
    assert.equal(b1.backups.size, 61);
    assert.equal(b2.backups.size, 61);
    assert.equal(b1.warning || '', '');
    assert.equal(b2.warning || '', '');

    // N2: same byte length + preserved mtime must still invalidate cache via content sha256 / ctimeMs
    fs.writeFileSync(verFile, 'VERSION-TWO', 'utf8');
    fs.utimesSync(verFile, st1.atime, st1.mtime);
    const b3 = await mgr.captureWorkspaceBaselineAsync(roomObj, 'run_n2', ws);
    assert.ok(b3);
    fs.writeFileSync(verFile, 'BROKEN-TEXT', 'utf8');
    const diff3 = await mgr.commitWorkspaceDiffToCheckpoint(roomObj, 'run_n2', ws, b3, { revertUnauthorized: false });
    assert.ok(diff3.recorded >= 1);
    const rb3 = mgr.rollbackCheckpoint(roomObj, 'run_n2');
    assert.equal(rb3.ok, true);
    assert.equal(fs.readFileSync(verFile, 'utf8'), 'VERSION-TWO');
  } finally {
    try { fs.rmSync(nTmp, { recursive: true, force: true }); } catch {}
  }

  // Worktree --3way merge test (line drift in dirty workspace)
  const w3Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-wt-3way-'));
  try {
    const repo = path.join(w3Tmp, 'repo');
    const wt = path.join(w3Tmp, 'wt');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, 'index.html'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['worktree', 'add', '--detach', wt, 'HEAD'], { cwd: repo, windowsHide: true });
    // Main workspace inserts line at top (unrelated hunk), worktree edits bottom line
    fs.writeFileSync(path.join(repo, 'index.html'), 'HEAD_NEW\nL1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n', 'utf8');
    fs.writeFileSync(path.join(wt, 'index.html'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10_EDITED\n', 'utf8');
    const patch = execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: wt, windowsHide: true });
    await applyWorktreeChanges(repo, wt, { patch, untracked: [] });
    const merged = fs.readFileSync(path.join(repo, 'index.html'), 'utf8');
    assert.ok(merged.includes('HEAD_NEW') && merged.includes('L10_EDITED'), '3way merge must preserve both non-overlapping edits');
  } finally {
    try { fs.rmSync(w3Tmp, { recursive: true, force: true }); } catch {}
  }
}

// 30) Round-6 2.5.41 fixes: R1 _reverted backup, R2 stoppedRunIds resume clear, R3 8 verdict counterexamples, R4 index-free git merge-file, R5 gpgsign-safe dirty base, Minor 1-3
{
  // R1: reverted files are backed up under _reverted/
  const r1Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-r1-rev-'));
  try {
    const ws = path.join(r1Tmp, 'ws');
    const cp = path.join(r1Tmp, 'cp');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'keep.txt'), 'original', 'utf8');
    const mgr = createCheckpointManager(cp);
    const roomObj = { id: 'room_r1', workspaceDir: ws, checkpoints: [] };
    const bl = await mgr.captureWorkspaceBaselineAsync(roomObj, 'run_r1', ws);
    fs.writeFileSync(path.join(ws, 'keep.txt'), 'changed', 'utf8');
    fs.writeFileSync(path.join(ws, 'new.txt'), 'user-new', 'utf8');
    const diffRes = await mgr.commitWorkspaceDiffToCheckpoint(roomObj, 'run_r1', ws, bl, { revertUnauthorized: true });
    assert.equal(diffRes.reverted.length, 2);
    assert.equal(fs.readFileSync(path.join(ws, 'keep.txt'), 'utf8'), 'original');
    assert.equal(fs.existsSync(path.join(ws, 'new.txt')), false);
    const revDir = path.join(cp, 'checkpoints', 'room_r1', 'run_r1', '_reverted');
    assert.ok(fs.existsSync(revDir) && fs.readdirSync(revDir).length === 2, 'reverted files must be backed up in _reverted');
  } finally {
    try { fs.rmSync(r1Tmp, { recursive: true, force: true }); } catch {}
  }

  // R2 & Minor 1 & Minor 2 & Minor 3
  const sSet = new Set(['run_1', 'run_2']);
  clearStoppedRun(sSet, 'run_1');
  assert.equal(sSet.has('run_1'), false);
  assert.match(collabSrc, /clearStoppedRun\(stoppedRunIds,\s*runId\)/);
  assert.match(collabSrc, /dshSandboxUnsupported/);
  const standaloneSrc = fs.readFileSync(path.join(appRoot, 'src', 'collab-standalone-server.js'), 'utf8');
  assert.match(standaloneSrc, /QQA_COLLAB_RESTART_SCRIPT/);
  assert.equal(/D:\\\\AgentChat-LocalBots\\\\_persist-start-3323\.ps1/.test(standaloneSrc), false, 'standalone server must not hardcode dev machine path');

  const uRoom = { id: 'u1', usageTotals: { apiPromptTokens: 0, apiCompletionTokens: 0, apiTotalTokens: 0, subscriptionCalls: 0 } };
  const uRun = { runId: 'run_u1' };
  const uCollector = [{ memberId: 'm1', memberName: 'm1', role: 'worker-light', kind: 'http-openai', model: 'm', usage: { billingType: 'api', promptTokens: 100, completionTokens: 50, totalTokens: 150, calls: 1 } }];
  commitUsageOnce(uRoom, uRun, uCollector, aggregateRunUsage);
  commitUsageOnce(uRoom, uRun, uCollector, aggregateRunUsage);
  assert.equal(uRoom.usageTotals.apiTotalTokens, 150, 'commitUsageOnce must not double count the same run');

  // R3: all 8 Claude Round-6 counterexamples must return passed: false
  for (const bad of [
    '- 文件存在：通过\n- 边界用例：wordcount 空串返回 1，应为 0',
    'slugify：通过\nwordcount：返回值错误，需要修',
    'slugify 通过，wordcount 漏了空串处理',
    '通过 0 个，失败 0 个（测试没跑起来）',
    '语法检查：通过；README 缺失',
    '本轮 不 通过',
    '没有 通过',
    '审查意见：暂缓。slugify 通过',
  ]) {
    assert.equal(parseReviewVerdict(bad).passed, false, `R3 false pass caught: ${JSON.stringify(bad)}`);
  }

  // R4 & R5: dirty workspace + commit.gpgsign + git merge-file + identical skip + genuine conflict rollback
  const r4Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-r4r5-'));
  try {
    const repo = path.join(r4Tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'commit.gpgsign', 'true'], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, 'app.txt'), 'A1\nA2\nA3\nA4\nA5\nA6\nA7\nA8\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    // Uncommitted dirty edit in main before creating worktree (R5)
    fs.writeFileSync(path.join(repo, 'app.txt'), 'A1_DIRTY\nA2\nA3\nA4\nA5\nA6\nA7\nA8\n', 'utf8');
    const wt1 = await createTempWorktree(repo, 'run_r5', 'm1');
    assert.ok(fs.readFileSync(path.join(wt1, 'app.txt'), 'utf8').includes('A1_DIRTY'), 'worktree must inherit dirty baseline even with gpgsign=true');

    // Member edits bottom of app.txt while main ALSO changes top unstaged line again (R4)
    fs.writeFileSync(path.join(wt1, 'app.txt'), 'A1_DIRTY\nA2\nA3\nA4\nA5\nA6\nA7\nA8_WT\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.txt'), 'A1_MAIN2\nA2\nA3\nA4\nA5\nA6\nA7\nA8\n', 'utf8');
    const sum1 = await collectWorktreeSummary(wt1);
    await applyWorktreeChanges(repo, wt1, sum1);
    const afterMerge = fs.readFileSync(path.join(repo, 'app.txt'), 'utf8');
    assert.ok(afterMerge.includes('A1_MAIN2') && afterMerge.includes('A8_WT'), 'index-free merge-file must merge dirty main + wt cleanly');
    const st = execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf8', windowsHide: true });
    assert.equal(/\bUU\b/.test(st), false, 'git index must never be polluted with unmerged conflict entries');

    // Case A: identical content skip
    await applyWorktreeChanges(repo, wt1, sum1);
    assert.equal(fs.readFileSync(path.join(repo, 'app.txt'), 'utf8'), afterMerge);

    // True same-line conflict: must throw and leave zero conflict markers
    const wt2 = await createTempWorktree(repo, 'run_r4c', 'm2');
    fs.writeFileSync(path.join(wt2, 'app.txt'), 'A1_WT_CONFLICT\nA2\nA3\nA4\nA5\nA6\nA7\nA8_WT\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.txt'), 'A1_MAIN_CONFLICT\nA2\nA3\nA4\nA5\nA6\nA7\nA8_WT\n', 'utf8');
    const sum2 = await collectWorktreeSummary(wt2);
    await assert.rejects(() => applyWorktreeChanges(repo, wt2, sum2), /Worktree 改动合并失败/);
    const mainAfterConflict = fs.readFileSync(path.join(repo, 'app.txt'), 'utf8');
    assert.equal(mainAfterConflict.includes('<<<<<<<'), false, 'main file must never contain leftover conflict markers');
    assert.ok(mainAfterConflict.includes('A1_MAIN_CONFLICT'));

    await removeTempWorktree(repo, wt1);
    await removeTempWorktree(repo, wt2);
  } finally {
    try { fs.rmSync(r4Tmp, { recursive: true, force: true }); } catch {}
  }
}

// 31) 无 supervisor 时 emitSupervisorState 仍能驱动顶部进度条并附带 doneTasks/totalTasks，
//     各模式收尾均发送 running:false/percent:100（去掉了 supervisors.length>0 限制）。
{
  const src = collabSrc;
  // 不再因无 supervisor 直接 return
  assert.equal(src.includes('if (!supervisors.length) return;'), false, 'emitSupervisorState 不应在无 supervisor 时直接 return');
  // 无 supervisor 回退：空 supervisorId + 「团队进度」显示名
  assert.match(src, /supervisorId:\s*sup \? sup\.id : ''/, '无 supervisor 时 supervisorId 应为空串');
  assert.match(src, /supervisorName:\s*sup \? sup\.name : '团队进度'/, '无 supervisor 时 supervisorName 应为「团队进度」');
  // 自动统计 doneTasks / totalTasks，并允许 patch 覆盖（展开顺序在自动统计之后）
  assert.match(src, /const autoDoneTasks = Array\.isArray\(room\.tasks\) \? room\.tasks\.filter\(\(t\) => t && t\.status === 'done'\)\.length : 0;/, '应从 room.tasks 统计 done 数');
  assert.match(src, /doneTasks:\s*autoDoneTasks/, 'next 应附带 doneTasks');
  assert.match(src, /totalTasks:\s*autoTotalTasks/, 'next 应附带 totalTasks');
  // 各模式进度上报点
  assert.match(src, /doneTasks:\s*completedSubtasks/, '规划完成/编排子任务完成应上报 doneTasks=completedSubtasks');
  assert.match(src, /summary: '定向对话已回复完成'/, '直聊分支收尾应上报完成摘要');
  assert.match(src, /stage: '本轮已完成'/, '直聊分支收尾 stage 应为「本轮已完成」');
  // run-end 附带 supervisorState
  assert.match(src, /supervisorState:\s*room\.supervisorState \|\| null,/, 'run-end 事件应附带 supervisorState');
  // 收尾的两处应发送 running:false / percent:100（不再被 supervisors.length>0 包裹）
  const n100 = (src.match(/percent:\s*100/g) || []).length;
  assert.ok(n100 >= 2, `收尾应至少两处上报 percent:100（实际 ${n100}）`);
  // 定时抽检仍只对真实 supervisor 生效（避免无谓 LLM 开销）
  assert.match(src, /if \(!supervisors\.length \|\| signal\.aborted\) return;/, 'supTicker 仍应仅在存在 supervisor 时运行');
}

// 30) 润色接口：SSE 解析、3010 反代不被误判为 llama、max_tokens>=2000、多候选回退。
{
  const src = collabSrc;
  // max_tokens 基线：本机 llama 至少 1200、云端/代理至少 2400（均 >= 2000 兜底门槛）
  assert.match(src, /const baseMaxTokens = isLocalLlama \? 1200 : 2400;/, 'max_tokens 基线应为 isLocalLlama?1200:2400');
  // 云端基线 2400 与重试 4096 均 >= 2000；本机小模型按 1200 起步避免思考链耗光 token
  assert.match(src, /maxTokens: is3010 \|\| sysErr \? 4096 : baseMaxTokens/, '重试时应把 max_tokens 提升到 4096（>=2000）');
  // 读原文按 text 解析，不再直接 r.json()
  assert.match(src, /const rawText = await r\.text\(\);/, '应先读取 r.text() 再解析');
  assert.match(src, /return \{ ok: r\.ok && Boolean\(text\), text, errMsg/, '应构造 doAttempt 统一返回（含 ok/text/errMsg）');
  // 官方 SSE 解析特征
  assert.match(src, /text\\\/event-stream/i, '应识别 text/event-stream');
  assert.match(src, /delta\?\.content/, 'SSE 解析应兼容 delta.content');
  assert.match(src, /delta\?\.text/, 'SSE 解析应兼容 delta.text');
  // 3010 反代不属于本地 llama（仅 18088/11434/1234 且无 apiKey 才算）
  assert.match(src, /127\\?\.0\\?\.0\\?\.1:\$?\{?/, 'isLocalLlamaTarget 应匹配 127.0.0.1 特征');
  assert.match(src, /\['18088', '11434', '1234'\]\.includes\(port\)/, '本机推理端口应仅限 18088/11434/1234');
  // 多候选回退：循环 target 并在失败时记录原因继续
  assert.match(src, /for \(const target of targets\) \{/, '应循环候选 target');
  assert.match(src, /failures\.push\(`\$\{target\.label\}: \$\{err\?\.message \|\| '网络异常'\}`\)/, '候选失败应记录原因');
  assert.match(src, /润色模型全部尝试失败/, '全部失败应返回清晰错误');

  // 行为断言：extractPolishText 直接把纯 SSE 文本流解析为正文（而非空内容）
  const sseRaw = 'data: {"choices":[{"delta":{"content":"优化后的"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"提示词正文"}}]}\n\n' +
    'data: [DONE]\n\n';
  const fromSse = extractPolishText(sseRaw, null);
  assert.equal(fromSse, '优化后的提示词正文', 'SSE 文本流应被拼接为完整正文');

  // 行为断言：JSON(OpenAI) 与 Anthropic、数组分段、思考块清洗
  assert.equal(extractPolishText('', { choices: [{ message: { content: '云端正文A' } }] }), '云端正文A');
  assert.equal(extractPolishText('', { choices: [{ message: { content: [{ type: 'text', text: '分段' }, { type: 'text', text: '正文' }] } }] }),
    '分段\n正文', 'content 数组应被拼接');
  assert.equal(extractPolishText('', { content: [{ type: 'text', text: 'Anthropic正文' }] }), 'Anthropic正文');
  assert.equal(extractPolishText('', { choices: [{ message: { content: '<think>内部推理</think>最终正文' } }] }), '最终正文',
    '应剥离 <think> 思考块');

  // 行为断言：isLocalLlamaTarget 判定
  assert.equal(isLocalLlamaTarget('local', { baseUrl: 'http://127.0.0.1:18088/v1' }), true, 'mode=local 应判为本地 llama');
  // 3010 云端反代网关不应被误判为本地 llama（即使 host 是 127.0.0.1）
  assert.equal(isLocalLlamaTarget('auto', { baseUrl: 'http://127.0.0.1:3010/v1' }), false, '3010 反代网关不应判为本地 llama');
  // 云端域名不应判为本地 llama
  assert.equal(isLocalLlamaTarget('auto', { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-x' }), false, '云端域名不应判为本地 llama');
}

// =========================================================================
// Tests 32+: Regression tests for Claude's benchmark report (8 bug fixes + difficulty routing)
// =========================================================================
{
  // Bug #1: CLI HTTP 403 / fatal API output even with exit code 0
  assert.ok(detectCliFatalApiOutput('API Error: 403 {"error":{"message":"Request blocked"}}', ''), 'detects API Error 403');
  assert.ok(detectCliFatalApiOutput('', 'HTTP 429 rate limit exceeded'), 'detects stderr HTTP 429');
  assert.equal(detectCliFatalApiOutput('export function ok() { return 403; }', ''), '', 'ignores normal code mentioning 403');
  assert.equal(detectCliFatalApiOutput('{"directReply":"上一轮显示 HTTP 403，这轮已经恢复正常了"}', ''), '', 'ignores structured directReply mentioning HTTP 403');
  assert.equal(detectCliFatalApiOutput('### 结论\n刚才因为节点问题出现过 HTTP 403，现在换了线路已经完全恢复正常，可以继续干活了。', ''), '', 'ignores Chinese prose mentioning HTTP 403');

  // Bug #2: parseReviewVerdict handles explicit VERDICT: PASS with negated/resolved commentary
  const claudeRepro1 = 'VERDICT: PASS\n复测所有接口响应正常，无遗漏字段，也未见缺失异常。';
  const claudeRepro2 = 'VERDICT: PASS\n此前日志里的报错系测试脚本路径笔误，已复跑通过，没有发现剩余问题。';
  assert.equal(parseReviewVerdict(claudeRepro1).passed, true, 'Claude repro 1 passes cleanly');
  assert.equal(parseReviewVerdict(claudeRepro2).passed, true, 'Claude repro 2 passes cleanly');
  const counterexamples = [
    'VERDICT: PASS\n但还缺少错误处理与空值校验，需要补充后再合并。',
    'VERDICT: PASS\n仍有 1 处遗漏未修复。',
    'VERDICT: REWORK\n一切正常无问题',
    '发现明显 bug，需要返工修改',
    '存在潜在安全风险，建议先修再合并',
    '目前还有阻塞问题未完成',
    '测试仍失败，需要修复',
    '代码未完成，漏了边界分支',
  ];
  for (const cx of counterexamples) {
    assert.equal(parseReviewVerdict(cx).passed, false, `counterexample must still fail: ${cx}`);
  }

  // Bug #3 & #7: member env parser + resolveRuntimeMember preservation + Codex notify suppression
  const parsedEnv = parseMemberEnvText('HTTPS_PROXY=http://127.0.0.1:7892\n# comment\nFOO="bar baz"\nINVALID KEY=1');
  assert.deepEqual(parsedEnv, { HTTPS_PROXY: 'http://127.0.0.1:7892', FOO: 'bar baz' });
  // Verify behavior with the current path repair branch, not a specific expression spelling.
  const resolverBody=collabSrc.match(/  function resolveRuntimeMember\(member\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(resolverBody);
  const resolveMember=Function('lastDiscovered','isMissingExplicitPath','healVersionedWindowsAppsPathSync',
    resolverBody+'\nreturn resolveRuntimeMember;')({clis:[{id:'codex',available:true,command:'discovered'}]},
      cmd=>cmd==='missing'||cmd==='outdated',cmd=>cmd==='outdated'?'repaired':'');
  assert.equal(resolveMember({kind:'codex',command:'  custom  '}).command,'custom');
  assert.equal(resolveMember({kind:'codex',command:'missing'}).command,'discovered');
  assert.equal(resolveMember({kind:'codex',command:'outdated'}).command,'repaired');
  assert.equal(resolveMember({kind:'codex',command:''}).command,'discovered');
  assert.match(collabSrc, /argsTemplate:\s*String\(member\.argsTemplate \|\| ''\)\.trim\(\) \|\| cliInfo\.argsTemplate/, 'resolveRuntimeMember keeps custom argsTemplate');
  assert.match(collabSrc, /notify=\[\]/, 'codex-cli suppresses desktop notify popups by default');

  // Bug #4: subscription usage labels estimated vs real token delta
  const estUsage = buildSubscriptionUsage({ kind: 'codex-cli', model: 'gpt-5', promptText: 'hello', outputText: 'world' });
  assert.equal(estUsage.estimated, true);
  assert.match(estUsage.summaryText, /（估算）/);
  const realUsage = buildSubscriptionUsage({
    kind: 'codex-cli',
    model: 'gpt-5',
    realUsage: { promptTokens: 12000, completionTokens: 800, totalTokens: 12800 },
  });
  assert.equal(realUsage.estimated, false);
  assert.equal(realUsage.totalTokens, 12800);
  assert.equal(/（估算）/.test(realUsage.summaryText), false);

  // Bug #5: single-member or fast-routed skips redundant Phase 4 final synthesis
  assert.match(collabSrc, /shouldUseDeterministicSingleDeliverable\s*\(\{/, 'single-member skips Phase 4 synthesis');

  // Bug #6: createMemberFromSlot priority order & multi-model slot reuse + apibot->CLI fallback
  assert.match(collabSrc, /const prefs = Array\.isArray\(slot\.preferred\) \? slot\.preferred : \[\];/, 'slot matches preferred priority order');
  assert.match(collabSrc, /`cli-model:\$\{cli\.id\}:/, 'slot supports multi-model selection reuse');
  assert.match(collabSrc, /tryPickBot\(\)\s*\|\|\s*tryPickCli\(\)/, 'apibot-preferred slots fall back to ready/multi-model CLIs');

  // Bug #8: removeTempWorktree cleans only directories it created.
  const wtRootBase = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-clean-'));
  try {
    const wtRoot = path.join(wtRootBase, '.collab-worktrees');
    execFileSync('git', ['init'], { cwd: wtRootBase, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=test@local', '-c', 'user.name=Test',
      'commit', '--allow-empty', '-m', 'init'], { cwd: wtRootBase, stdio: 'ignore' });
    const ownedDir = await createTempWorktree(wtRootBase, 'run', 'owned');
    await removeTempWorktree(wtRootBase, ownedDir);
    assert.equal(fs.existsSync(ownedDir), false);
    assert.equal(fs.existsSync(wtRoot), false, 'empty .collab-worktrees parent removed');
  } finally {
    try { fs.rmSync(wtRootBase, { recursive: true, force: true }); } catch {}
  }

  // Difficulty auto-routing: light vs complex, and Lead Assistant direct chat mode
  const { isLeadAssistantChat } = await import('./platform-collab.js');
  assert.equal(classifyCollabDifficulty('写一个防抖函数 debounce', { members: [{ id: '1' }, { id: '2' }] }, []).tier, 'light');
  assert.equal(classifyCollabDifficulty('请对整个认证与数据库架构进行跨模块重构，并补充 E2E 集成测试与安全审计', { members: [{ id: '1' }, { id: '2' }] }, []).tier, 'complex');
  assert.equal(isLeadAssistantChat('你好，在吗？'), true);
  assert.equal(isLeadAssistantChat('这两个方案有什么区别？先聊聊看'), true);
  assert.equal(isLeadAssistantChat('帮我修复 benchmark.js 里的 JSON 解析 Bug'), false);
  assert.equal(isLeadAssistantChat('写一个防抖函数 debounce'), false);
  // 询问/讨论句里带"重启/修改"等词也应走主控直答，而不是派给弱执行
  assert.equal(isLeadAssistantChat('重启了 3323 会丢流吗'), true);
  assert.equal(isLeadAssistantChat('这个识别太不聪明了得优化，你觉得怎么改'), true);
  assert.equal(isLeadAssistantChat('那做吧'), false);

  // Plain-spoken conversational reporting style wired into workers, reviewers, and final synthesis
  assert.match(collabSrc, /const PLAIN_REPORT_STYLE\s*=/);
  assert.match(collabSrc, /说话风格：直白好懂、说人话/);
  assert.ok((collabSrc.match(/PLAIN_REPORT_STYLE/g) || []).length >= 9, 'PLAIN_REPORT_STYLE wired across worker/reviewer/synth prompts');

  // Anti-spin circuit breaker + live supervisor whip & real eyes
  const toolsMod = await import('./platform-collab-tools.js');
  const tmpToolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-spin-'));
  try {
    let whipObserved = '';
    let turn = 0;
    const whipRes = await toolsMod.runOpenAiToolLoop({
      workspaceDir: tmpToolDir,
      systemPrompt: 'sys',
      userPrompt: 'usr',
      permissionMode: 'workspace',
      consumeLiveGuidance: () => (turn === 1 ? '别一直读了，立刻改 target.txt' : ''),
      maxSpinSteps: 6,
      invokeModel: async (msgs) => {
        turn += 1;
        const lastToolMsg = msgs.filter((m) => m.role === 'tool').pop()?.content || '';
        if (lastToolMsg.includes('监工点名抽鞭子')) whipObserved = lastToolMsg;
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'c1', function: { name: 'list_dir', arguments: '{}' } }] };
        }
        return { text: '已改好', toolCalls: null };
      },
    });
    assert.match(whipObserved, /监工点名抽鞭子/);
    assert.equal(whipRes.text, '已改好');

    await assert.rejects(
      toolsMod.runOpenAiToolLoop({
        workspaceDir: tmpToolDir,
        systemPrompt: 'sys',
        userPrompt: 'usr',
        permissionMode: 'workspace',
        maxSpinSteps: 3,
        invokeModel: async () => ({ text: '', toolCalls: [{ id: `c_${Math.random()}`, function: { name: 'list_dir', arguments: '{}' } }] }),
      }),
      /疑似空转死循环/,
    );
  } finally {
    try { fs.rmSync(tmpToolDir, { recursive: true, force: true }); } catch {}
  }

  // Benchmark v2 + supervisor checks + UI markers
  assert.match(collabSrc, /const MAX_SUPERVISOR_LLM_CHECKS = 12;/);
  assert.match(collabSrc, /liveTaskMonitors/);
  assert.match(collabSrc, /action === 'benchmark-stop'/);
  assert.match(collabSrc, /selectedMemberIds/);
  assert.match(collabSrc, /roomRunning:/);
  assert.match(collabSrc, /forceFullWorkflow/);
  const studioUiSrc = fs.readFileSync(new URL('../platform-ui/collab-studio.js', import.meta.url), 'utf8');
  assert.match(studioUiSrc, /cb-bench-stop/);
  assert.match(studioUiSrc, /collab-bill-bar/);
  assert.match(studioUiSrc, /collab-light-rerun-btn/);
  assert.match(studioUiSrc, /refreshBenchmarkStatus/);

  // Model alias compatibility checks (deprecated/multi-name model IDs)
  assert.equal(normalizeKnownModelAlias('deepseek-cli', 'deepseek-official/deepseek-pro'), 'deepseek-official/deepseek-v4-pro');
  assert.equal(
    pickFallbackModelAlias('deepseek-official/deepseek-pro', 'valid model names are deepseek-flash, deepseek-v4-pro, but you passed deepseek-pro'),
    'deepseek-official/deepseek-v4-pro',
  );
  assert.equal(pickFallbackModelAlias('deepseek-v4-flash', 'model not found'), 'deepseek-flash');
}

// ---- Ponytail upgrade: codebase map, relay protection, supervisor activity, continuation routing ----
{
  const { buildCodebaseMap, createSkillRegistry } = await import('./platform-collab-hermes.js');
  assert.equal(typeof buildCodebaseMap, 'function');

  // 1) Codebase map: async, bounded, cached per workspace, degrades silently.
  const mapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-map-'));
  fs.mkdirSync(path.join(mapDir, 'utils'));
  fs.mkdirSync(path.join(mapDir, 'node_modules'));
  fs.writeFileSync(path.join(mapDir, 'utils', 'helper.js'), 'export function alphaHelper() {}\nexport const BETA_LIMIT = 3;\nmodule.exports = { gammaLegacy: 1 };\n');
  for (const [file, source] of Object.entries({
    'helper.ts': 'export type MapShape = string;\n',
    'helpers.py': 'def load_map(): pass\n',
    'helper.go': 'func LoadMap() {}\n',
    'helper.rs': 'pub fn read_map() {}\n',
    'MapParser.java': 'public class MapParser {}\n',
    'helper.rb': 'module MapHelpers\nend\n',
  })) fs.writeFileSync(path.join(mapDir, 'utils', file), source);
  fs.writeFileSync(path.join(mapDir, 'feature.test.js'), 'export function shouldSkip() {}\n');
  fs.writeFileSync(path.join(mapDir, 'node_modules', 'dep.js'), 'export function depIgnored() {}\n');
  const smallMap = await buildCodebaseMap(mapDir, { budgetChars: 2000 });
  assert.ok(smallMap.length <= 2000, `map over budget: ${smallMap.length}`);
  assert.match(smallMap, /^utils: /m, 'shared dir must lead');
  for (const symbol of ['alphaHelper', 'MapShape', 'load_map', 'LoadMap', 'read_map', 'MapParser', 'MapHelpers']) {
    assert.ok(smallMap.includes(symbol), 'missing mapped symbol: ' + symbol);
  }
  assert.doesNotMatch(smallMap, /shouldSkip|depIgnored/, 'tests / node_modules must be skipped');
  const capped = await buildCodebaseMap(mapDir, { budgetChars: 30 });
  assert.ok(capped.length <= 30, `capped map over budget: ${capped.length}`);
  assert.equal(await buildCodebaseMap('', { budgetChars: 2000 }), '');
  assert.equal(await buildCodebaseMap(path.join(mapDir, 'nope-deleted'), { budgetChars: 2000 }), '');
  assert.equal(await buildCodebaseMap(mapDir, { budgetChars: 0 }), '');
  // Cache: 60s TTL means a brand-new file is not visible until expiry; ttlMs: 0 forces rescan.
  fs.writeFileSync(path.join(mapDir, 'utils', 'helper.js'), 'export function freshSymbol() {}\n');
  assert.doesNotMatch(await buildCodebaseMap(mapDir), /freshSymbol/, 'map must be cached within TTL');
  assert.match(await buildCodebaseMap(mapDir, { ttlMs: 0 }), /freshSymbol/, 'ttlMs=0 must rescan');

  // Starter skills: 3 ponytail skills present, user-defined skills preserved on re-init.
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-skills-'));
  const userSkillDir = path.join(skillDir, 'skills', 'my-own-skill');
  fs.mkdirSync(userSkillDir, { recursive: true });
  fs.writeFileSync(path.join(userSkillDir, 'SKILL.md'), '# my own\n');
  const registry = createSkillRegistry(skillDir);
  registry.ensureStarterSkills();
  registry.ensureStarterSkills(); // idempotent
  const indexText = JSON.stringify(registry.buildSkillIndexBlock(mapDir)) + registry.loadSkill('ponytail-debt', mapDir);
  for (const name of ['agentchat-local-deploy', 'collab-safe-patching', 'ponytail-review', 'ponytail-audit', 'ponytail-debt']) {
    assert.ok(registry.listSkills(mapDir).some((s) => s.name === name), `missing starter skill: ${name}`);
    assert.ok(fs.existsSync(path.join(skillDir, 'skills', name, 'SKILL.md')), `missing SKILL.md: ${name}`);
  }
  assert.ok(registry.listSkills(mapDir).some((s) => s.name === 'my-own-skill'), 'user skill must survive starter init');
  assert.match(fs.readFileSync(path.join(skillDir, 'skills', 'ponytail-debt', 'SKILL.md'), 'utf8'), /no-trigger/);

  // 2) Relay protection: pre-launch rejections must not be flagged as possible side effects.
  assert.doesNotMatch(await buildCodebaseMap(skillDir), /freshSymbol|alphaHelper/, 'map caches must be isolated by workspace');
  assert.match(collabSrc, /effRole !== 'reviewer'[\s\S]{0,250}await buildCodebaseMap\(room.workspaceDir\)/);
  const preLaunch = Object.assign(new Error('DeepSeek Harness CLI 不支持 --sandbox 沙箱参数，严格沙箱模式下拒绝降级裸跑'), { collabNoSideEffects: true });
  markCliExecutionFailure(preLaunch);
  assert.equal(Boolean(preLaunch.collabSideEffectsPossible), false, 'pre-launch rejection must not block relay');
  const midRun = new Error('CLI 进程退出码 1');
  markCliExecutionFailure(midRun);
  assert.equal(midRun.collabSideEffectsPossible, true, 'mid-run failure must still block relay');
  assert.equal(isRetryableCollabError(midRun), false);

  // 3) Supervisor: status-bar summary must not leak raw Markdown; recent CLI output is treated as activity.
  const cleaned = cleanSupervisorSummary('## 进度 **很好** `ok` \n- 列表 ~~划掉~~ ![图](a.png) [链](b)');
  assert.doesNotMatch(cleaned, /[#*`~!\[\]()]/, `raw markdown leaked: ${cleaned}`);
  assert.ok(cleaned.length <= 60);
  assert.equal(cleanSupervisorSummary(null), '');
  const actNow = 1_000_000_000;
  const monitor = { externalCli: true, lastChunkAt: 0, recentOutputTail: '' };
  recordSupervisorCliOutput(monitor, 'ping\n{"type":"heartbeat"}\n', actNow - 500);
  assert.equal(monitor.lastChunkAt, 0);
  recordSupervisorCliOutput(monitor, 'test output: ' + 'a'.repeat(450), actNow);
  assert.equal(monitor.lastChunkAt, actNow);
  assert.equal(monitor.recentOutputTail.length, 400);
  recordSupervisorCliOutput(monitor, 'pong\n', actNow + 500);
  assert.equal(monitor.lastChunkAt, actNow);
  assert.equal(hasRecentSupervisorActivity([], [{ externalCli: true, lastChunkAt: actNow - 5_000 }], actNow), true);
  assert.equal(hasRecentSupervisorActivity([], [{ externalCli: true, lastChunkAt: actNow - 181_000 }], actNow), false);
  assert.equal(hasRecentSupervisorActivity([{ mtimeMs: actNow - 179_000 }], [], actNow), true);
  assert.equal(hasRecentSupervisorActivity([{ mtimeMs: actNow - 181_000 }], [], actNow), false);

  const workspace = path.join(mapDir, 'supervisor-workspace');
  const isolated = path.join(workspace, '.collab-worktrees', 'isolated');
  const other = path.join(workspace, '.collab-worktrees', 'other');
  fs.mkdirSync(isolated, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  for (const [dir, file, ageSec] of [
    [isolated, 'recent.js', 28], [isolated, 'old.js', 181],
    [isolated, 'before-attempt.js', 90], [other, 'other.js', 15],
  ]) {
    const fullPath = path.join(dir, file);
    fs.writeFileSync(fullPath, '// fixture');
    const mtime = new Date(actNow - ageSec * 1000);
    fs.utimesSync(fullPath, mtime, mtime);
  }
  const worktreeStartedAt = actNow - 60_000;
  const files = await getRecentSupervisorWorktreeFiles({ worktreeDir: isolated, worktreeStartedAt }, actNow);
  assert.deepEqual(files.map((file) => file.rel), ['recent.js']);
  assert.equal(hasRecentSupervisorActivity(files, [], actNow), true);
  assert.deepEqual(await getRecentSupervisorWorktreeFiles({}, actNow), []);
  assert.deepEqual((await buildWorkspaceDiskEvidence(workspace, actNow - 180_000)).recentFiles, [],
    'shared workspace evidence must exclude other worktrees');

  // 4) Routing: a short "continue" must go complex when a contract exists or tasks are unfinished.
  const contractRoom = { members: [{ id: '1' }], activeContract: { fullText: '契约正文' }, tasks: [] };
  const shortContinuation = '继续' + '核对本轮结果并收尾'.repeat(7) + '即可完成本轮';
  const exactContinuation = shortContinuation.slice(0, 60);
  assert.equal(exactContinuation.length, 60);
  assert.equal(classifyCollabDifficulty(exactContinuation, contractRoom, []).tier, 'complex');
  assert.equal(classifyCollabDifficulty('继续', { tasks: [{ status: 'done' }] }, []).tier, 'light');
  assert.equal(classifyCollabDifficulty('继续', contractRoom, []).reason, '存在已批准契约或未完成工程续跑');
  assert.equal(classifyCollabDifficulty('继续', contractRoom, []).coupled, undefined);
  const openRoom = { members: [{ id: '1' }], tasks: [{ title: 't', status: 'doing' }] };
  assert.equal(classifyCollabDifficulty('推进剩余项', openRoom, []).tier, 'complex');
  assert.equal(classifyCollabDifficulty('继续完成剩余项', { ...openRoom, tasks: [...openRoom.tasks, { title: 't', status: 'done' }] }, []).tier, 'complex');
  assert.equal(classifyCollabDifficulty('验收并自检', { members: [{ id: '1' }] }, []).tier, 'complex', '验收/自检 must count as complex features');
  // Regression: a brand-new light request in the same room must still pass straight through.
  assert.equal(classifyCollabDifficulty('写一个防抖函数 debounce', openRoom, []).tier, 'light');
  fs.rmSync(mapDir, { recursive: true, force: true });
  fs.rmSync(skillDir, { recursive: true, force: true });
}

// ---- 2026-12-08: Three-state lead routing, hardcore task classification, & pass-fast direct delivery ----
{
  assert.equal(isHardCollabTask({ title: '实现 TxKV 存储引擎与崩溃恢复', instruction: '协调 wal.mjs / mvcc.mjs，支持真 SSI 写偏斜检测' }, { preferLightWorker: true }), true);
  assert.equal(isHardCollabTask({ title: '并发调度器 DAG', instruction: '多资源池限流与超时重试' }, { preferLightWorker: true }), true);
  assert.equal(isHardCollabTask({ title: '补齐状态机单元测试', instruction: '在 test/state.test.mjs 补单测' }, { preferLightWorker: true }), false);
  assert.match(collabSrc, /fastDelegate/, 'lead supports three-state fastDelegate single-task dispatch');
  assert.match(collabSrc, /leadFastDelegated = true;/, 'lead fastDelegate skips redundant worktree setup');
  assert.match(collabSrc, /const canDirectDeliverAfterPass = canDirectDeliverCollabRun\(/, 'orchestrated pass skips redundant slow xhigh synthesis');
  assert.match(collabSrc, /shouldUseDeterministicSingleDeliverable\s*\(\{/, 'existing single-member skip preserved');
}

// ---- 2026-12-08: Feedback #66 fixes — cwd tool check without room.workspaceDir + Anthropic benchmark & Claude CLI env ----
{
  const transportSrc = fs.readFileSync(new URL('./platform-apibot-transport.js', import.meta.url), 'utf8');
  assert.match(collabSrc, /function memberCanUseLocalTools\(member, room, apiBotObj = null, cwdOverride = ''\)/);
  assert.match(collabSrc, /memberCanUseLocalTools\(member, room, apiBotObj, cwd\)/, 'executeMember passes live cwd to allow isolated benchmark sandboxes');
  assert.match(collabSrc, /return apiType === 'openai' \|\| apiType === 'anthropic';/, 'Anthropic API members/bots allow tool loop');
  assert.match(collabSrc, /memberCustomEnv \|\| \{\}, 'ANTHROPIC_API_KEY'/, 'claude-cli preserves member.env credentials');
  assert.match(collabSrc, /apiType = rawApiType === 'anthropic'/, 'normalizeBenchmarkCandidate preserves Anthropic protocol');
  assert.match(transportSrc, /const hasTools = Array\.isArray\(tools\) && tools\.length > 0;\s*if \(effort !== 'off' && !hasTools\)/, 'Anthropic skips extended thinking during tool calls');
}

// ---- 2026-12-08: Round-2 benchmark workflow fixes (routing, verdict, worktree cleanup, review rigor, fast-deliver) ----
{
  const stateTask = routePlannedTasks([
    {
      title: '持久化防重重试队列',
      instruction: '实现原子落盘 store.mjs 与幂等队列 queue.mjs',
      files: ['store.mjs', 'queue.mjs'],
      assigneeId: 'light',
      complexity: 'simple',
    },
  ], [
    { id: 'strong', name: '强执行', role: 'worker-strong', priority: 8, enabled: true },
    { id: 'light', name: '弱执行', role: 'worker-light', priority: 9, enabled: true },
  ], { preferLightWorker: true });
  assert.equal(stateTask[0].assigneeId, 'strong', 'stateful persistence / atomic write / retry queue routes to strong worker even under preferLightWorker');

  assert.equal(parseReviewVerdict('判定结果：需返工\n质量评分：5/100').passed, false);
  assert.equal(parseReviewVerdict('结论：重审\n发现崩溃恢复异常').passed, false);
  assert.equal(parseReviewVerdict('检查结果：通过\n质量评分：93/100\n所有断言全绿').passed, true);
  assert.equal(parseReviewVerdict('结论：通过 (PASS)\n质量评分：92/100').passed, true);
  assert.equal(parseReviewVerdict('结论：通过 (PASS)\n但还缺少错误处理，需要补充后再合并。').passed, false);

  assert.match(collabSrc, /noWorktree:\s*true,\s*assigneeId:\s*m\.id/s, 'sequential rework task disables redundant worktree');
  assert.match(collabSrc, /effortOverride:\s*isDeepEscalate \? 'xhigh' : ''/, 'light fast review must not downgrade reviewer effort to low');
  assert.doesNotMatch(collabSrc, /const canDirectDeliverAfterPass =[\s\S]{0,360}&&\s*!run\.notes\?\.length/, 'execution-time notes must not block fast delivery once review PASSED');
  assert.match(collabSrc, /await cleanupSupersededWorktrees\(\);/, 'superseded unmerged worktrees are cleaned up after retry or failover success');
}

// ---- 2026-12-08: Planning effort cap, discipline prompt, timeout budget, & tolerant sanitizeJsonPlan ----
{
  const lightPlanLead = resolvePlanningMember({ kind: 'agy-cli', model: 'gemini-4-neon-xhigh', reasoningEffort: '' }, { lightPlan: true });
  assert.equal(lightPlanLead.reasoningEffort, 'low');
  assert.equal(lightPlanLead.maxRetries, 0);

  const agyXhigh = resolvePlanningMember({ kind: 'agy-cli', model: 'gemini-4-neon-xhigh', reasoningEffort: '' });
  assert.equal(agyXhigh.reasoningEffort, 'high');

  const codexMax = resolvePlanningMember({ kind: 'codex-cli', model: 'gpt-6.2-astra', reasoningEffort: 'max' });
  assert.equal(codexMax.reasoningEffort, 'high');

  const agyMed = resolvePlanningMember({ kind: 'agy-cli', model: 'gemini-4-neon-medium', reasoningEffort: '' });
  assert.equal(agyMed.reasoningEffort, '');

  const validPlan = sanitizeJsonPlan('```json\n{"planSummary":"并行推进","tasks":[{"assigneeId":"dev","title":"改UI","files":["platform-ui/collab-studio.js"],"instruction":"补充上传按钮"}]}\n```');
  assert.equal(validPlan?.planSummary, '并行推进');
  assert.equal(validPlan?.tasks?.length, 1);

  const rawControlsPlan = sanitizeJsonPlan('{\n  "planSummary": "含换行与尾随逗号",\n  "tasks": [\n    {\n      "assigneeId": "dev_strong",\n      "title": "后端修复",\n      "instruction": "第一行\n\t第二行",\n    },\n  ],\n}');
  assert.equal(rawControlsPlan?.tasks?.length, 1);
  assert.match(rawControlsPlan.tasks[0].instruction, /第一行\n\t第二行/);

  const innerQuotesPlan = sanitizeJsonPlan('{"planSummary":"含未转义引号","tasks":[{"assigneeId":"dev_strong","title":"修复回退","instruction":"匹配"当前不可用"提示并回退到 auto"}]}');
  assert.equal(innerQuotesPlan?.tasks?.length, 1);
  assert.match(innerQuotesPlan.tasks[0].instruction, /"当前不可用"/);

  const truncatedPlan = sanitizeJsonPlan('```json\n{"planSummary":"前后并行拆单","tasks":[{"assigneeId":"dev_strong","title":"后端核心","files":["src/platform-collab.js"],"instruction":"完成鉴权校验"},{"assigneeId":"dev","title":"前端界面","files":["platform-ui/collab-studio.js"],"instruction":"实现上传弹');
  assert.equal(truncatedPlan?.planSummary, '前后并行拆单');
  assert.equal(truncatedPlan?.tasks?.length, 1);
  assert.equal(truncatedPlan?.tasks?.[0]?.title, '后端核心');

  assert.equal(sanitizeJsonPlan('你好，请解释一下这个架构怎么设计的？'), null);
  assert.match(collabSrc, /【快速规划纪律】/);
  assert.match(collabSrc, /complexPlanningTimeoutMs/);
}

// ---- 2026-12-09: P0+P1 benchmark fixes (test gate, PATH, scratch hygiene, reviewer self-edits fast delivery, early nudge) ----
{
  assert.match(collabSrc, /buildWorkspaceCommandEnv\(mergeWindowsRegistryPathEnv\(/, 'CLI workers prepend bundled Node dir on PATH');
  assert.match(collabSrc, /isReadOnlyCommand:\s*(?:isGuaranteedReadOnlyCommand|\(cmd\)\s*=>\s*isGuaranteedReadOnlyCommand\(cmd\))/, 'CLI stream parser ignores read-only commands when tracking test staleness');
  assert.match(collabSrc, /else if \(!isGuaranteedReadOnlyCommand\(event\.command\)[^\n]*\) onTestEvent(?:\?\.)?\(\{ workspaceMayHaveChanged: true \}\)/, 'HTTP tool loop ignores read-only commands when tracking test staleness');
  assert.match(collabSrc, /\*\.test\.mjs \/ \*\.spec\.mjs \/ test-\*\.mjs \/ verify-\*\.mjs/, 'scratchNote warns against root *.test.mjs leftovers');
  assert.match(collabSrc, /const reviewerSelfEditsSafeForDirect = reviewerSelfEdits\.size === 0/, 'reviewer self-edits allow verified direct delivery');
  assert.match(collabSrc, /nudgeEarly:\s*Boolean\(task && \(task\.complexity === 'simple' \|\| task\.size === 'small' \|\| stepBudget <= 80\)\)/, 'small/simple tasks enable early step nudge');

  // Non-staling verification simulation: running test then read-only inspection preserves testGate passed
  const simTask = { changedFiles: ['txkv.mjs'], testResults: {} };
  simTask.testResults['node --input-type=module -e "assert.ok(1)"'] = { exitCode: 0, blocked: false, at: Date.now() };
  assert.equal(evaluateCollabTests([simTask], []).status, 'passed');
}

// ---- 2026-12-09: v4.2 Verdict Conclusion alias, tight review budgets, and rework git diff context ----
{
  assert.equal(parseReviewVerdict('判定结论：通过\n质量评分：95/100\n所有断言全绿').passed, true, '判定结论：通过 must parse as PASS');
  assert.equal(parseReviewVerdict('判定结论：需返工\n质量评分：15/100').passed, false, '判定结论：需返工 must parse as REWORK');

  assert.match(collabSrc, /isReReviewTask && !isDeepReviewTask/, 're-review uses stricter loop budget');
  assert.match(collabSrc, /finalizeOnStepCap:\s*true/, 'reviewer enables finalizeOnStepCap to emit verdict gracefully at cap');
  assert.match(collabSrc, /compactRunCommands:\s*true/, 'reviewer and light worker enable proactive command folding');
  assert.match(collabSrc, /reworkDiffBlock/, 're-review injects precomputed rework diff snapshot');

  const rwTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-rw-diff-'));
  try {
    assert.equal(await buildReworkDiffContext(rwTmp, ['a.mjs']), '', 'non-git directory returns empty diff');
    execFileSync('git', ['init'], { cwd: rwTmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: rwTmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: rwTmp, stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(rwTmp, 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(rwTmp, 'b.mjs'), 'export const b = 1;\n', 'utf8');
    execFileSync('git', ['add', 'a.mjs', 'b.mjs'], { cwd: rwTmp, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: rwTmp, stdio: 'ignore', windowsHide: true });

    fs.writeFileSync(path.join(rwTmp, 'a.mjs'), 'export const a = 2;\n', 'utf8');
    fs.writeFileSync(path.join(rwTmp, 'b.mjs'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(rwTmp, 'c.mjs'), 'export const c = 3;\n', 'utf8');
    fs.mkdirSync(path.join(rwTmp, '.collab-scratch'), { recursive: true });
    fs.writeFileSync(path.join(rwTmp, '.collab-scratch', 'tmp.mjs'), 'console.log(1);\n', 'utf8');

    const diffScoped = await buildReworkDiffContext(rwTmp, ['a.mjs', 'c.mjs', '.collab-scratch/tmp.mjs'], 6000);
    assert.match(diffScoped, /a\.mjs/, 'includes changed tracked file from rework scope');
    assert.match(diffScoped, /c\.mjs[\s\S]*\+export const c = 3;/, 'includes untracked file created in rework scope');
    assert.doesNotMatch(diffScoped, /b\.mjs/, 'excludes dirty files outside rework scope when changedRelPaths specified');
    assert.doesNotMatch(diffScoped, /\.collab-scratch/, 'excludes internal scratch directory');
  } finally {
    try { fs.rmSync(rwTmp, { recursive: true, force: true }); } catch {}
  }
}

// ---- 2026-12-09: v4.3 anti-amnesia repeat-read breaker, total tool-call & task-token caps ----
{
  assert.match(collabSrc, /isReadOnlyAudit\s*=\s*Boolean\(enforceReadOnly \|\| room\.permissionMode === 'readonly'\)/, 'readonly rooms inherit strict audit guardrails');
  // 2026-12-26 策略变更：全面解除隐式步数、重复读取、工具调用次数与单任务 Token 熔断，仅按房间显式预算控制。
  assert.doesNotMatch(collabSrc, /maxTotalToolCalls:\s*[1-9]/, 'implicit maxTotalToolCalls caps are disabled everywhere (2026-12-26)');
  assert.doesNotMatch(collabSrc, /maxTaskTokens:\s*[1-9]/, 'implicit maxTaskTokens caps are disabled everywhere (2026-12-26)');
  assert.doesNotMatch(collabSrc, /maxSameFileReads:\s*[1-9]/, 'repeat-read breaker is disabled everywhere (2026-12-22)');
  assert.doesNotMatch(collabSrc, /hardMaxSteps:\s*(?:Math\.min|stepBudget|[1-9])/, 'step caps are disabled everywhere (2026-12-22)');
  assert.doesNotMatch(collabSrc, /maxZeroWriteSteps:[^\n]*\?\s*0\s*:\s*[1-9]/, 'zero-write step breaker is disabled everywhere (2026-12-22)');
}

// ---- 2026-12-09: v4.4 qualified PASS verdicts, cross-task test superseding, stray tmp cleanup, light rework caps & escalation ----
{
  // 1) Qualified PASS verdicts ("总体判定：**通过，附 1 个次要问题**") without relaxing real blockers
  assert.equal(parseReviewVerdict('总体判定：**通过，附 1 个次要问题**\n其余核心逻辑与单测均完整通过。').passed, true);
  assert.equal(parseReviewVerdict('最终判定：通过（仅 1 处轻微瑕疵，无需返工）').passed, true);
  assert.equal(parseReviewVerdict('综合结论：审查通过，非阻塞提示不影响合并').passed, true);
  assert.equal(parseReviewVerdict('总体判定：通过\n但还缺少关键错误处理，需要补充后再合并').passed, false);
  assert.equal(parseReviewVerdict('最终判定：通过\n存在阻塞缺陷，测试失败').passed, false);
  assert.equal(parseReviewVerdict('终审判定：**需要返工**\n核心边界条件未修复').passed, false);

  // 2) Cross-task ephemeral test superseding when a later rework task fixes & passes
  const failedWorkerTask = {
    id: 't1',
    changedFiles: ['queue.js'],
    testResults: { "node -e 'process.exit(1)'": { exitCode: 1, blocked: false, stale: false, at: 100 } },
  };
  const passingReworkTask = {
    id: 't2',
    isRework: true,
    changedFiles: ['queue.js'],
    testResults: { 'node --test': { exitCode: 0, blocked: false, stale: false, at: 200 } },
  };
  assert.equal(evaluateCollabTests([failedWorkerTask, passingReworkTask], []).status, 'passed');

  const failedReviewCheck = {
    id: 'rev1',
    isReviewTask: true,
    changedFiles: [],
    testResults: { 'node .collab-scratch/verify.mjs': { exitCode: 1, blocked: false, stale: false, at: 150 } },
  };
  const passingReworkAfterReview = {
    id: 'rw2',
    isRework: true,
    changedFiles: ['app.js'],
    testResults: { 'node app.test.mjs': { exitCode: 0, blocked: false, stale: false, at: 250 } },
  };
  assert.equal(evaluateCollabTests([failedReviewCheck, passingReworkAfterReview], []).status, 'passed');

  const parallelFailTask = {
    id: 'p1',
    changedFiles: ['a.js'],
    testResults: { "node -e 'process.exit(1)'": { exitCode: 1, blocked: false, stale: false, at: 100 } },
  };
  const parallelPassTask = {
    id: 'p2',
    changedFiles: ['b.js'],
    testResults: { "node -e 'process.exit(0)'": { exitCode: 0, blocked: false, stale: false, at: 200 } },
  };
  assert.equal(evaluateCollabTests([parallelFailTask, parallelPassTask], []).status, 'failed');

  // 3) Stray agent-created temp file cleanup while preserving baseline & source files
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-stray-tmp-'));
  try {
    fs.mkdirSync(path.join(tmpWs, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, '.tmp-existing-baseline.json'), '{"keep":true}');
    fs.writeFileSync(path.join(tmpWs, '.tmp-store-test.json'), '{"stray":true}');
    fs.writeFileSync(path.join(tmpWs, 'sub', 'tmp-verify-check.mjs'), 'console.log(1);');
    fs.writeFileSync(path.join(tmpWs, 'index.js'), 'export default 1;');
    fs.writeFileSync(path.join(tmpWs, 'store.test.js'), 'test();');
    const removed = cleanupStrayWorkspaceTempFiles(tmpWs, new Map([['.tmp-existing-baseline.json', { size: 13 }]]));
    assert.deepEqual([...removed].sort(), ['.tmp-store-test.json', 'sub/tmp-verify-check.mjs']);
    assert.equal(fs.existsSync(path.join(tmpWs, '.tmp-store-test.json')), false);
    assert.equal(fs.existsSync(path.join(tmpWs, 'sub', 'tmp-verify-check.mjs')), false);
    assert.equal(fs.existsSync(path.join(tmpWs, '.tmp-existing-baseline.json')), true);
    assert.equal(fs.existsSync(path.join(tmpWs, 'index.js')), true);
    assert.equal(fs.existsSync(path.join(tmpWs, 'store.test.js')), true);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }

  // 4) shouldEscalateLightRework escalates light workers on revRound >= 1, cap hit, or untested code edits
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-strong' }, task: { hitCap: true } }, 1), false);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: {} }, 1), true);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { hitCap: true } }, 0), true);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { hitReadLoopBreaker: true } }, 0), true);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { changedFiles: ['queue.js'], testResults: {} } }, 0), true);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { changedFiles: ['queue.js'], testResults: { 'node --test': { exitCode: 1 } } } }, 0), true);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { changedFiles: ['queue.js'], testResults: { 'node --test': { exitCode: 0, stale: true } } } }, 0), true);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { changedFiles: ['queue.js'], testResults: { 'node --test': { exitCode: 0, blocked: false, stale: false } } } }, 0), false);
  assert.equal(shouldEscalateLightRework({ member: { role: 'worker-light' }, task: { changedFiles: ['README.md'], testResults: {} } }, 0), false);

  // 5) 2026-12-26: implicit tool-call/token ceilings disabled everywhere; finalizeOnStepCap, stray cleanup call & escalation wiring intact
  assert.match(collabSrc, /maxTotalToolCalls:\s*0,\s*maxTaskTokens:\s*0,\s*maxSameFileReads:\s*0,/, 'workers keep implicit tool-call/token/repeat-read caps disabled');
  assert.match(collabSrc, /maxSameFileReads:\s*0,[^\n]*\n\s*finalizeOnStepCap:\s*true,\s*compactRunCommands:\s*true/, 'strong worker still finalizes cleanly when explicit cap is set');
  assert.match(collabSrc, /cleanupStrayWorkspaceTempFiles\(execCwd,\s*cliBaseline\.files\)/, 'cleans stray workspace temp files before baseline commit');
  assert.match(collabSrc, /shouldEscalateLightRework\(t,\s*revRound(?:,\s*reviewText)?\)/, 'rework dispatch uses shouldEscalateLightRework');
  assert.match(collabSrc, /isRework:\s*true,/, 'rework tasks tagged with isRework: true');
}

// ---- 2026-12-09: v4.5 interactive CLI install guide for desktop-only and missing harnesses ----
{
  const codexWin = resolveCliInstallRecipe('codex-cli', 'win32');
  assert.ok(codexWin && codexWin.commands.some((c) => c.cmd === 'npm i -g @openai/codex'));
  assert.ok(codexWin.commands.some((c) => c.cmd === 'winget install OpenAI.Codex'));
  const agyWin = resolveCliInstallRecipe('agy-cli', 'win32');
  assert.ok(agyWin && agyWin.commands.some((c) => c.cmd === 'irm https://antigravity.google/cli/install.ps1 | iex'));
  const agyMac = resolveCliInstallRecipe('agy-cli', 'darwin');
  assert.ok(agyMac && agyMac.commands.some((c) => c.cmd === 'curl -fsSL https://antigravity.google/cli/install.sh | sh'));
  assert.equal(resolveCliInstallRecipe('evil; whoami', 'win32'), null);
  assert.match(collabSrc, /route === '\/api\/collab\/harnesses\/launch-install'[\s\S]{0,200}isLocalExecutionRequest\(req\)/);
  assert.match(uiSrc, /value="install-cli::\$\{esc\(c\.id\)\}"/);
  assert.match(uiSrc, /data-cli-install="\$\{esc\(c\.id\)\}"/);
  assert.match(uiSrc, /function openCliInstallGuideModal\(/);
}

console.log('COLLAB_WORKFLOW_TESTS_OK');
