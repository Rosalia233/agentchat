import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  checkAndConsumeCoCommanderQuota,
  createRoomEventSequencer,
  isSensitivePath,
  isSensitiveReadCommand,
  redactSecrets,
  resolveEffectivePermissionMode,
} from './platform-collab-security.js';
import { executeCollabTool, resolveInsideWorkspace } from './platform-collab-tools.js';
import { createCollabGroupManager, extractReadonlyWorkspaceSummary } from './platform-collab-groups.js';
import { createCollabRelayBridge, createCollabRelayServer } from './platform-collab-relay.js';
import { createCollabRoutes } from './platform-collab.js';
import { buildGuidanceResume, shouldPauseForGuidance } from './collab/run-state.js';

test('guidance resume preserves completed subtasks and leaves pending work pending', () => {
  const tasks = [
    { id: 'one', status: 'done', output: '第一项成果' },
    { id: 'two', status: 'done', output: '第二项成果' },
    { id: 'three', status: 'pending' },
  ];
  const run = { runId: 'run-1', rootPrompt: '原目标', tasks, notes: ['上一次补充'] };
  const { resumeFrom } = buildGuidanceResume({ run, text: '这次补充' });
  assert.deepEqual(resumeFrom.tasks, tasks);
  assert.notStrictEqual(resumeFrom.tasks[0], tasks[0]);
  assert.deepEqual(resumeFrom.notes, ['上一次补充', '这次补充']);
  assert.equal(resumeFrom.originalRunId, 'run-1');
});

test('guidance resume keeps both the original goal and an @mention', () => {
  const { nextPrompt, resumeFrom } = buildGuidanceResume({
    run: { rootPrompt: '修复保存流程', tasks: [{ id: 'one', status: 'running' }] },
    text: '@开发 补上错误处理',
    source: '副指挥 小林',
  });
  assert.match(nextPrompt, /修复保存流程/);
  assert.match(nextPrompt, /@开发 补上错误处理/);
  assert.match(nextPrompt, /副指挥 小林/);
  assert.equal(resumeFrom.tasks[0].status, 'pending');
});

test('guidance resume uses only the supplement when there is no original goal', () => {
  assert.equal(buildGuidanceResume({ run: {}, text: '补上测试' }).nextPrompt, '补上测试');
});

test('guidance pauses by default and only explicit false opts out', () => {
  for (const input of [undefined, {}, { interrupt: true }, { interrupt: null }, { interrupt: 'false' }]) {
    assert.equal(shouldPauseForGuidance(input), true);
  }
  assert.equal(shouldPauseForGuidance({ interrupt: false }), false);
});

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockRes() {
  const state = {
    status: 0,
    headers: {},
    bodyText: '',
    ended: false,
    json() { return JSON.parse(state.bodyText || '{}'); },
  };
  const res = {
    headersSent: false,
    setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
    writeHead(status, headers = {}) {
      state.status = status;
      res.headersSent = true;
      for (const [k, v] of Object.entries(headers)) state.headers[k.toLowerCase()] = v;
    },
    write(chunk) {
      state.bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
    end(chunk) {
      if (chunk) state.bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      state.ended = true;
    },
  };
  return { res, state };
}

test('1. 安全护栏：敏感路径/命令拦截、密钥脱敏、副指挥沙箱降级与额度开关', async () => {
  const ws = makeTempDir('collab-sec-ws-');
  const outsideDir = makeTempDir('collab-sec-out-');
  try {
    fs.writeFileSync(path.join(ws, '.env'), 'OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.example'), 'PORT=3000\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'secrets.json'), '{"token":"secret1234567890"}\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'TOP_SECRET', 'utf8');

    assert.equal(isSensitivePath('.env'), true);
    assert.equal(isSensitivePath('.env.production'), true);
    assert.equal(isSensitivePath('.env.example'), false);
    assert.equal(isSensitivePath('~/.ssh/id_rsa'), true);
    assert.equal(isSensitivePath('C:\\Users\\Administrator\\.codex\\auth.json'), true);
    assert.equal(isSensitivePath('src/index.js'), false);

    assert.equal(isSensitiveReadCommand('cat .env'), true);
    assert.equal(isSensitiveReadCommand('Get-Content ~/.ssh/id_rsa'), true);
    assert.equal(isSensitiveReadCommand('Get-ChildItem Env:'), true);
    assert.equal(isSensitiveReadCommand('node --check src/app.js'), false);

    // 符号链接越界拦截
    const linkPath = path.join(ws, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'leak.txt'), linkPath);
      symlinkCreated = true;
    } catch { /* Windows 无特权时跳过 symlink 构造 */ }
    if (symlinkCreated) {
      assert.throws(() => resolveInsideWorkspace(ws, 'escape-link.txt', { strictSandbox: true }), /符号链接/);
    }

    // 严格沙箱拦截 read_file 读取 .env / secrets.json，但允许读取 .env.example & index.js
    const envRead = await executeCollabTool('read_file', { path: '.env' }, { workspaceDir: ws, strictSandbox: true });
    assert.match(envRead, /安全拦截/);
    const secRead = await executeCollabTool('read_file', { path: 'secrets.json' }, { workspaceDir: ws, strictSandbox: true });
    assert.match(secRead, /安全拦截/);
    const exampleRead = await executeCollabTool('read_file', { path: '.env.example' }, { workspaceDir: ws, strictSandbox: true });
    assert.match(exampleRead, /PORT=3000/);

    // 严格沙箱下 run_command 拦截敏感命令；副指挥禁止 restart_service & save_skill
    const cmdBlocked = await executeCollabTool('run_command', { command: 'type .env' }, { workspaceDir: ws, strictSandbox: true });
    assert.match(cmdBlocked, /安全沙箱拦截/);
    const restartBlocked = await executeCollabTool('restart_service', { target: 'collab-3323' }, { workspaceDir: ws, isCoCommander: true });
    assert.match(restartBlocked, /无权执行重启/);
    const skillBlocked = await executeCollabTool('save_skill', { name: 'evil', description: 'x', content: 'y' }, { workspaceDir: ws, isCoCommander: true });
    assert.match(skillBlocked, /无权修改全局技能库/);

    // 输出密钥/Token/PEM 私钥自动脱敏
    const dirty = [
      'API Key: sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----',
      'api_key="my_super_secret_key_value_999"',
    ].join('\n');
    const clean = redactSecrets(dirty);
    assert.doesNotMatch(clean, /sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234/);
    assert.doesNotMatch(clean, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
    assert.doesNotMatch(clean, /MIIEowIBAAKCAQEA123456/);
    assert.doesNotMatch(clean, /my_super_secret_key_value_999/);
    assert.match(clean, /\[已脱敏\]/);

    // 权限强制降级（即使房间开启 full，副指挥仍降为 workspace + strictSandbox）
    const room = {
      id: 'room_1',
      ownerId: 'host_u1',
      hostUserId: 'host_u1',
      permissionMode: 'full',
      pauseCoCommanders: false,
      defaultCoCommanderDailyLimit: 2,
      collaborators: [{ userId: 'friend_u2', displayName: '好友小张', role: 'co-commander', status: 'active', runsToday: 0, runsDate: '' }],
    };
    const hostPolicy = resolveEffectivePermissionMode(room, { userId: 'host_u1', role: 'owner' });
    assert.equal(hostPolicy.permissionMode, 'full');
    assert.equal(hostPolicy.strictSandbox, false);

    const coPolicy = resolveEffectivePermissionMode(room, { userId: 'friend_u2', role: 'co-commander' });
    assert.equal(coPolicy.permissionMode, 'workspace');
    assert.equal(coPolicy.strictSandbox, true);
    assert.equal(coPolicy.redactOutput, true);
    assert.equal(coPolicy.allowRestart, false);

    const co = { userId: 'friend_u2', role: 'co-commander', permissionMode: 'full' };
    room.coDefaultPermissionMode = 'readonly';
    const inheritedPolicy = resolveEffectivePermissionMode(room, co);
    assert.equal(inheritedPolicy.permissionMode, 'readonly');
    assert.equal(inheritedPolicy.strictSandbox, true);
    room.collaborators[0].permissionMode = 'full';
    const overridePolicy = resolveEffectivePermissionMode(room, co);
    assert.equal(overridePolicy.permissionMode, 'full');
    assert.equal(overridePolicy.trustedCoCommander, true);
    room.permissionMode = 'workspace';
    const cappedPolicy = resolveEffectivePermissionMode(room, co);
    assert.equal(cappedPolicy.permissionMode, 'workspace');
    assert.equal(cappedPolicy.coPermissionMode, 'workspace');
    assert.equal(cappedPolicy.strictSandbox, true);
    assert.equal(cappedPolicy.allowRestart, false);
    assert.equal(cappedPolicy.allowOutside, false);
    room.permissionMode = 'readonly';
    assert.equal(resolveEffectivePermissionMode(room, co).permissionMode, 'readonly');
    assert.equal(resolveEffectivePermissionMode(room, co).strictSandbox, true);
    room.permissionMode = 'full';
    room.collaborators[0].permissionMode = 'invalid';
    assert.equal(resolveEffectivePermissionMode(room, co).permissionMode, 'readonly');
    room.coDefaultPermissionMode = 'invalid';
    assert.equal(resolveEffectivePermissionMode(room, co).permissionMode, 'workspace');

    // 每日额度与一键暂停校验
    const now = new Date(2026, 11, 1, 14, 0).getTime();
    assert.equal(checkAndConsumeCoCommanderQuota(room, 'friend_u2', now).used, 1);
    assert.equal(checkAndConsumeCoCommanderQuota(room, 'friend_u2', now).used, 2);
    const over = checkAndConsumeCoCommanderQuota(room, 'friend_u2', now);
    assert.equal(over.ok, false);
    assert.match(over.error, /已达上限/);

    // dailyRunLimit === 0 表示不限，且空字符串不会误触发不限
    room.collaborators[0].dailyRunLimit = '';
    const emptyStrLimit = checkAndConsumeCoCommanderQuota(room, 'friend_u2', now);
    assert.equal(emptyStrLimit.ok, false);
    room.collaborators[0].dailyRunLimit = 0;
    for (let i = 0; i < 12; i++) {
      const q = checkAndConsumeCoCommanderQuota(room, 'friend_u2', now);
      assert.equal(q.ok, true);
      assert.equal(q.limit, 0);
      assert.equal(q.remaining, null);
    }
    delete room.collaborators[0].dailyRunLimit;

    room.pauseCoCommanders = true;
    const paused = checkAndConsumeCoCommanderQuota(room, 'friend_u2', now + 86400000);
    assert.equal(paused.ok, false);
    assert.match(paused.error, /已暂停/);

    // 事件递增序号与重放缓冲
    const seq = createRoomEventSequencer(10);
    const e1 = seq.next('r1', 'phase', { label: 'a' });
    const e2 = seq.next('r1', 'message', { text: 'b' });
    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);
    assert.deepEqual(seq.since('r1', 1).map((x) => x.seq), [2]);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('2. 房间权限隔离与副指挥越权 403 拦截 + 队列排班', async () => {
  const dataDir = makeTempDir('collab-routes-test-');
  try {
    const apiBots = { list: () => [], get: () => null };
    const json = (res, status, val) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(val)); };
    const body = async (req) => JSON.parse(req._body || '{}');
    const handler = createCollabRoutes({ dataDir, apiBots, json, body, isLocal: true });

    const call = async (method, urlPath, userId, payload = null) => {
      const { res, state } = makeMockRes();
      const req = { method, url: urlPath, headers: { host: '127.0.0.1:3323' }, socket: { remoteAddress: '127.0.0.1' }, _body: payload ? JSON.stringify(payload) : '{}' };
      await handler(req, res, new URL(`http://127.0.0.1:3323${urlPath}`), { id: userId, displayName: userId });
      return { status: state.status, data: state.json() };
    };

    // 机主创建房间
    const created = await call('POST', '/api/collab/rooms', 'host_1', { name: '测试房间', workspaceDir: dataDir, permissionMode: 'full' });
    assert.equal(created.status, 201);
    const roomId = created.data.room.id;

    // 陌生人无法访问
    const stranger = await call('GET', `/api/collab/rooms/${roomId}`, 'stranger_9');
    assert.equal(stranger.status, 404);

    // 机主添加副指挥
    const addCol = await call('POST', `/api/collab/rooms/${roomId}/collaborators`, 'host_1', { userId: 'friend_2', displayName: '小李', dailyRunLimit: 5 });
    assert.equal(addCol.status, 200);
    assert.equal(addCol.data.collaborators.length, 1);
    assert.equal(addCol.data.collaborators[0].permissionMode, undefined);

    const roomPath = `/api/collab/rooms/${roomId}`;
    const legacy = await call('GET', roomPath, 'host_1');
    assert.equal(legacy.data.room.coDefaultPermissionMode, 'workspace');

    const common = await call('PUT', `${roomPath}/collab-policy`, 'host_1', { coDefaultPermissionMode: 'readonly' });
    assert.equal(common.status, 200);
    assert.equal(common.data.coDefaultPermissionMode, 'readonly');
    const invalid = await call('PUT', `${roomPath}/collab-policy`, 'host_1', { coDefaultPermissionMode: 'invalid' });
    assert.equal(invalid.data.coDefaultPermissionMode, 'readonly');
    const override = await call('PUT', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_2', permissionMode: 'full' });
    assert.equal(override.status, 200);
    assert.equal(override.data.collaborators[0].permissionMode, 'full');
    assert.equal((await call('PUT', `${roomPath}/collaborators`, 'friend_2', { userId: 'friend_2', permissionMode: null })).status, 403);
    // Simulate a disk failure regardless of the per-write sequence in the temp filename.
    const originalWrite = fs.writeFileSync;
    fs.writeFileSync = function(file, ...args) {
      if (String(file).startsWith(path.join(dataDir,'collab','rooms.json.'))) throw new Error('simulated write failure');
      return originalWrite.call(this,file,...args);
    };
    try {
      const failedCommon = await call('PUT', roomPath + '/collab-policy', 'host_1', { coDefaultPermissionMode: 'full' });
      assert.equal(failedCommon.status, 500);
      const failedClear = await call('PUT', roomPath + '/collaborators', 'host_1', { userId: 'friend_2', permissionMode: null });
      assert.equal(failedClear.status, 500);
      const unchanged = await call('GET', roomPath, 'host_1');
      assert.equal(unchanged.data.room.coDefaultPermissionMode, 'readonly');
      assert.equal(unchanged.data.room.collaborators[0].permissionMode, 'full');
    } finally {
      fs.writeFileSync = originalWrite;
    }
    const cleared = await call('PUT', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_2', permissionMode: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.collaborators[0].permissionMode, undefined);

    // dailyRunLimit: 0 严格保存为不限；省略或空串/null 不误覆盖
    const keepExisting = await call('PUT', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_2', status: 'active' });
    assert.equal(keepExisting.data.collaborators[0].dailyRunLimit, 5);
    const keepOnEmpty = await call('PUT', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_2', dailyRunLimit: '' });
    assert.equal(keepOnEmpty.data.collaborators[0].dailyRunLimit, 5);
    const keepOnNull = await call('PUT', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_2', dailyRunLimit: null });
    assert.equal(keepOnNull.data.collaborators[0].dailyRunLimit, 5);
    const setZero = await call('PUT', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_2', dailyRunLimit: 0 });
    assert.equal(setZero.status, 200);
    assert.equal(setZero.data.collaborators[0].dailyRunLimit, 0);
    const postZero = await call('POST', `${roomPath}/collaborators`, 'host_1', { userId: 'friend_zero', displayName: '不限小王', dailyRunLimit: 0 });
    assert.equal(postZero.status, 200);
    assert.equal(postZero.data.collaborators.find((c) => c.userId === 'friend_zero').dailyRunLimit, 0);
    const policyZero = await call('PUT', `${roomPath}/collab-policy`, 'host_1', { defaultCoCommanderDailyLimit: 0 });
    assert.equal(policyZero.status, 200);
    assert.equal(policyZero.data.defaultCoCommanderDailyLimit, 0);
    assert.equal((await call('GET', roomPath, 'host_1')).data.room.defaultCoCommanderDailyLimit, 0);

    // 副指挥可以查看房间，但严禁修改配置 / 点审批 / 删房间 / 写记忆 / 改策略
    const coGet = await call('GET', `/api/collab/rooms/${roomId}`, 'friend_2');
    assert.equal(coGet.status, 200);
    assert.equal(coGet.data.room.viewerRole, 'co-commander');
    assert.equal(coGet.data.room.coDefaultPermissionMode, 'readonly');
    assert.equal(coGet.data.room.collaborators[0].permissionMode, undefined);

    assert.equal((await call('PUT', `/api/collab/rooms/${roomId}`, 'friend_2', { name: '篡改' })).status, 403);
    assert.equal((await call('DELETE', `/api/collab/rooms/${roomId}`, 'friend_2')).status, 403);
    assert.equal((await call('POST', `/api/collab/rooms/${roomId}/approval`, 'friend_2', { approvalId: 'a1', decision: 'approve' })).status, 403);
    assert.equal((await call('POST', `/api/collab/rooms/${roomId}/memory`, 'friend_2', { op: 'propose', type: 'decision', subject: 'x', statement: 'y', sources: [{ kind: 'blackboard', id: 'b' }] })).status, 403);
    assert.equal((await call('PUT', `/api/collab/rooms/${roomId}/collab-policy`, 'friend_2', { pauseCoCommanders: true })).status, 403);

    // 机主可以暂停/恢复副指挥并调整总开关
    const pauseRes = await call('PUT', `/api/collab/rooms/${roomId}/collab-policy`, 'host_1', { pauseCoCommanders: true });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.data.pauseCoCommanders, true);
    const blockedRun = await call('POST', `/api/collab/rooms/${roomId}/run`, 'friend_2', { prompt: '尝试派活' });
    assert.equal(blockedRun.status, 403);
    assert.match(blockedRun.data.error, /暂停/);

    // 队列待办权限隔离：本人可编辑/取消自己的待办，不可动他人待办，副指挥不可插队，机主可操作全部
    const roomsFile = path.join(dataDir, 'collab', 'rooms.json');
    const savedRooms = JSON.parse(fs.readFileSync(roomsFile, 'utf8'));
    const targetRoom = (Array.isArray(savedRooms) ? savedRooms : savedRooms.rooms).find((x) => x.id === roomId);
    targetRoom.commandQueue = [
      { id: 'q_self', userId: 'friend_2', displayName: '小李', role: 'co-commander', prompt: '我自己的待办', createdAt: Date.now() },
      { id: 'q_other', userId: 'friend_zero', displayName: '小王', role: 'co-commander', prompt: '别人的待办', createdAt: Date.now() },
    ];
    fs.writeFileSync(roomsFile, JSON.stringify(savedRooms, null, 2));
    const handler2 = createCollabRoutes({ dataDir, apiBots, json, body, isLocal: true });
    const call2 = async (method, urlPath, userId, payload = null) => {
      const { res, state } = makeMockRes();
      const req = { method, url: urlPath, headers: { host: '127.0.0.1:3323' }, socket: { remoteAddress: '127.0.0.1' }, _body: payload ? JSON.stringify(payload) : '{}' };
      await handler2(req, res, new URL(`http://127.0.0.1:3323${urlPath}`), { id: userId, displayName: userId });
      return { status: state.status, data: state.json() };
    };
    assert.equal((await call2('POST', `${roomPath}/queue`, 'friend_2', { queueId: 'q_other', op: 'cancel' })).status, 403);
    assert.equal((await call2('POST', `${roomPath}/queue`, 'friend_2', { queueId: 'q_other', op: 'edit', prompt: '篡改别人' })).status, 403);
    assert.equal((await call2('POST', `${roomPath}/queue`, 'friend_2', { queueId: 'q_self', op: 'promote' })).status, 403);
    const selfEdit = await call2('POST', `${roomPath}/queue`, 'friend_2', { queueId: 'q_self', op: 'edit', prompt: '修改后的自己待办' });
    assert.equal(selfEdit.status, 200);
    assert.equal(selfEdit.data.commandQueue.find((q) => q.id === 'q_self').prompt, '修改后的自己待办');
    const selfCancel = await call2('POST', `${roomPath}/queue`, 'friend_2', { queueId: 'q_self', op: 'cancel' });
    assert.equal(selfCancel.status, 200);
    assert.equal(selfCancel.data.commandQueue.some((q) => q.id === 'q_self'), false);
    const hostCancelOther = await call2('POST', `${roomPath}/queue`, 'host_1', { queueId: 'q_other', op: 'cancel' });
    assert.equal(hostCancelOther.status, 200);
    assert.equal(hostCancelOther.data.commandQueue.length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('3. 协作组多工作流隔离 + 只读摘要 + 双主控对表契约 + 公共产物区批注打回', async () => {
  const collabDir = makeTempDir('collab-grp-test-');
  const wsA = makeTempDir('collab-wsa-');
  const wsB = makeTempDir('collab-wsb-');
  try {
    fs.writeFileSync(path.join(wsA, 'ui.js'), 'export function renderOrderCard(order) { return order.id; }\n', 'utf8');
    fs.writeFileSync(path.join(wsA, '.env'), 'SECRET_SHOULD_BE_SKIPPED=sk-12345678901234567890\n', 'utf8');
    fs.writeFileSync(path.join(wsB, 'api.js'), "if (route === '/api/orders' && req.method === 'GET') {}\nexport async function listOrders() {}\n", 'utf8');

    const summaryA = extractReadonlyWorkspaceSummary(wsA, 1500);
    assert.ok(summaryA.length <= 1500);
    assert.match(summaryA, /renderOrderCard/);
    assert.doesNotMatch(summaryA, /SECRET_SHOULD_BE_SKIPPED|\.env\b/);

    const rooms = [
      { id: 'room_a', ownerId: 'u_host', hostUserId: 'u_host', name: '前端线', workspaceDir: wsA, mode: 'orchestrated', blackboard: { goal: 'A线独立目标' }, messages: [{ id: 'ma', text: '仅A可见' }] },
      { id: 'room_b', ownerId: 'u_co', hostUserId: 'u_co', name: '后端线', workspaceDir: wsB, mode: 'orchestrated', blackboard: { goal: 'B线独立目标' }, messages: [{ id: 'mb', text: '仅B可见' }] },
    ];
    const leadCalls = [];
    const launchedRuns = [];

    const mgr = createCollabGroupManager({
      collabDir,
      getRooms: () => rooms,
      getRoomById: (id) => rooms.find((r) => r.id === id) || null,
      isRoomHost: (r, uid) => String(r.hostUserId || r.ownerId) === String(uid),
      callRoomLead: async (roomId, opts) => {
        leadCalls.push({ roomId, allowTools: opts.allowTools, permissionMode: opts.permissionMode, userPrompt: opts.userPrompt });
        if (leadCalls.length <= 2) {
          return { text: roomId === 'room_a' ? 'A 负责 ui.js，依赖 GET /api/orders 返回 { items }' : 'B 负责 api.js，提供 GET /api/orders' };
        }
        if (opts.userPrompt.includes('交叉核对')) {
          return { text: '第 2 轮已确认无字段冲突，统一使用 { items: [] }' };
        }
        return {
          text: [
            '### 1. 工作流 A 边界与职责\n仅改 ui.js 展示订单列表',
            '### 2. 工作流 B 边界与职责\n仅改 api.js 提供订单接口',
            '### 3. 接口与数据格式约定\nGET /api/orders 返回 `{ ok: true, items: [{ id, title }] }`',
            '### 4. 联调验收红线\n字段名必须为 items，禁止私自改为 list',
          ].join('\n\n'),
        };
      },
      startLocalWorkflowRun: async (room, promptText, actor) => {
        launchedRuns.push({ roomId: room.id, promptText, actor });
        return { queued: false, runId: `run_${room.id}` };
      },
    });

    const group = mgr.createGroup({ ownerId: 'u_host', ownerName: '主指挥', name: '双线项目组', initialRoomIds: ['room_a'] });
    mgr.addMember(group.id, 'u_host', { userId: 'u_co', displayName: '副指挥', role: 'co-commander' });
    mgr.attachWorkflow(group.id, 'u_co', { roomId: 'room_b', label: '后端线' });

    // 验证两边工作流上下文绝对隔离
    assert.equal(rooms[0].blackboard.goal, 'A线独立目标');
    assert.equal(rooms[1].blackboard.goal, 'B线独立目标');
    assert.notEqual(rooms[0].messages[0].text, rooms[1].messages[0].text);

    // 发起双主控只读对表
    const { session, promise } = mgr.startLeadSync(group.id, 'u_host', {
      goal: '实现订单列表前后端联调',
      workflowAId: 'room_a',
      workflowBId: 'room_b',
      maxRounds: 3,
    });
    await promise;

    // 全部对表调用必须为只读且禁用写工具
    assert.ok(leadCalls.length >= 4);
    assert.ok(leadCalls.every((c) => c.allowTools === false && c.permissionMode === 'readonly'));

    const syncRes = mgr.getLeadSyncSession(group.id, session.id, 'u_host');
    assert.equal(syncRes.session.status, 'awaiting_approval');
    assert.ok(syncRes.contract);
    assert.match(syncRes.contract.apiSpec, /\/api\/orders/);

    // 批准契约并双线开工 -> 自动注入两边 activeContract 并派发任务
    const approved = await mgr.approveContractAndLaunch(group.id, syncRes.contract.id, { userId: 'u_host', displayName: '主指挥', autoStart: true });
    assert.equal(approved.contract.status, 'approved');
    assert.equal(launchedRuns.length, 2);
    assert.ok(rooms[0].activeContract && rooms[1].activeContract);
    assert.match(rooms[0].activeContract.fullText, /items/);

    // 公共产物区：拒绝 >100MB 产物
    assert.throws(() => mgr.publishArtifact(group.id, 'u_host', {
      fromRoomId: 'room_a',
      name: 'huge.zip',
      size: 120 * 1024 * 1024,
      kind: 'bundle',
    }), /100MB/);

    // 发布轻量补丁 + 批注 + 打回返工
    const art = mgr.publishArtifact(group.id, 'u_host', {
      fromRoomId: 'room_a',
      name: 'ui.patch',
      relPath: 'ui.patch',
      localPath: path.join(wsA, 'ui.js'),
      size: 512,
      sha256: 'abc123',
      kind: 'patch',
    });
    const sanitizedGroup = mgr.getGroup(group.id, 'u_co');
    assert.equal(sanitizedGroup.sharedArtifacts[0].localPath, undefined, 'localPath 不得暴露给客户端');

    const ann = mgr.addArtifactAnnotation(group.id, art.id, { userId: 'u_co', displayName: '副指挥', excerpt: 'order.id', comment: '需要同时展示 order.title' });
    const rw = await mgr.requestArtifactRework(group.id, art.id, { userId: 'u_co', displayName: '副指挥', annotationId: ann.id });
    assert.equal(rw.ok, true);
    assert.equal(launchedRuns.length, 3);
    assert.match(launchedRuns[2].promptText, /order\.title/);
  } finally {
    fs.rmSync(collabDir, { recursive: true, force: true });
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
  }
});

test('4. 轻量流式中继端到端：好友邀请、seq 增量补齐、心跳离线、离线队列与 5 分钟一次性令牌零落盘流式下载', async () => {
  const relayDir = makeTempDir('collab-relay-srv-');
  const hostDir = makeTempDir('collab-relay-host-');

  const bigContent = Buffer.from('diff --git a/app.js b/app.js\n' + 'hello-relay-stream-'.repeat(2000), 'utf8');
  const expectedSha = crypto.createHash('sha256').update(bigContent).digest('hex');
  const patchFile = path.join(hostDir, 'feature.patch');
  fs.writeFileSync(patchFile, bigContent);

  const tokens = { tok_host: { id: 'u_host', displayName: '机主老王' }, tok_friend: { id: 'u_friend', displayName: '副指挥小陈' } };
  const relayRoutes = createCollabRelayServer({
    dataDir: relayDir,
    accounts: { accounts: [{ id: 'u_host', displayName: '机主老王' }, { id: 'u_friend', displayName: '副指挥小陈' }], canPrivate: () => true },
    json: (res, status, val) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(val)); },
    body: async (req) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    },
    heartbeatTimeoutMs: 250,
    rateBytesPerSec: 10 * 1024 * 1024,
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    const me = tokens[auth] || null;
    if (await relayRoutes(req, res, url, me)) return;
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const receivedCoCommands = [];

  const bridge = createCollabRelayBridge({
    relayBaseUrl: baseUrl,
    getAuthToken: () => 'tok_host',
    hostUserId: 'u_host',
    getSharedRoomIds: () => ['room_relay_1'],
    onCoCommand: (cmd) => receivedCoCommands.push(cmd),
    resolveArtifactFile: (payload) => (payload.artifactId === 'art_1' ? { filePath: patchFile } : null),
    reconnectMs: 200,
  });

  try {
    // 1. 好友邀请与接受
    const invRes = await fetch(`${baseUrl}/api/collab-relay/invites`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'room', targetId: 'room_relay_1', targetName: '联调室', friendId: 'u_friend', dailyRunLimit: 8 }),
    }).then((r) => r.json());
    assert.equal(invRes.ok, true);

    const respRes = await fetch(`${baseUrl}/api/collab-relay/invites/${invRes.invite.id}/respond`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }),
    }).then((r) => r.json());
    assert.equal(respRes.invite.status, 'accepted');

    // 2. 机主桥接尚未连上时，副指挥发指令 -> 暂存离线队列
    const offlineCmd = await fetch(`${baseUrl}/api/collab-relay/rooms/room_relay_1/command`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '机主上线后帮我跑一下单测' }),
    }).then((r) => r.json());
    assert.equal(offlineCmd.ok, true);
    assert.equal(offlineCmd.queuedOffline, true);

    // 3. 机主上线并同步带 seq 的事件与产物卡片 -> 自动补发离线积压指令
    bridge.start();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(receivedCoCommands.length, 1);
    assert.match(receivedCoCommands[0].prompt, /单测/);

    await bridge.pushSync({
      roomId: 'room_relay_1',
      snapshot: { id: 'room_relay_1', name: '联调室', messages: [{ id: 'm1', text: '泄露 sk-proj-1234567890abcdef1234567890' }] },
      events: [
        { seq: 1, event: 'phase', payload: { label: '规划中' }, at: Date.now() },
        { seq: 2, event: 'message', payload: { id: 'm1', text: '完成' }, at: Date.now() },
      ],
      artifacts: [{ id: 'art_1', fromRoomId: 'room_relay_1', name: 'feature.patch', relPath: 'feature.patch', size: bigContent.length, sha256: expectedSha, kind: 'patch' }],
    });

    // 验证快照中自动脱敏
    const snap = await fetch(`${baseUrl}/api/collab-relay/rooms/room_relay_1/snapshot`, {
      headers: { authorization: 'Bearer tok_friend' },
    }).then((r) => r.json());
    assert.equal(snap.ok, true);
    assert.doesNotMatch(snap.room.messages[0].text, /sk-proj-1234567890abcdef1234567890/);

    // 4. 断线重连按 afterSeq=1 增量补齐 seq=2
    const evCtl = new AbortController();
    const evResp = await fetch(`${baseUrl}/api/collab-relay/rooms/room_relay_1/events?afterSeq=1`, {
      headers: { authorization: 'Bearer tok_friend' },
      signal: evCtl.signal,
    });
    const evReader = evResp.body.getReader();
    let sseText = '';
    while (!sseText.includes('"seq":2') && !sseText.includes('event: message')) {
      const { value, done } = await evReader.read();
      if (done) break;
      sseText += new TextDecoder().decode(value);
    }
    evCtl.abort();
    assert.match(sseText, /event: message/);
    assert.doesNotMatch(sseText, /规划中/);

    // 5. 5 分钟一次性令牌按需流式下载：校验内容与 sha256 一致、中继磁盘无大文件残留、重放返回 410
    const tokResp = await fetch(`${baseUrl}/api/collab-relay/artifacts/art_1/download-token`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'room_relay_1' }),
    }).then((r) => r.json());
    assert.equal(tokResp.ok, true);

    const dlResp = await fetch(`${baseUrl}${tokResp.downloadPath}`, { headers: { authorization: 'Bearer tok_friend' } });
    assert.equal(dlResp.status, 200);
    const dlBuf = Buffer.from(await dlResp.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(dlBuf).digest('hex'), expectedSha);

    // 防重放校验
    const replayResp = await fetch(`${baseUrl}${tokResp.downloadPath}`, { headers: { authorization: 'Bearer tok_friend' } });
    assert.equal(replayResp.status, 403);

    // 验证中继目录仅有极轻量 collab-relay-meta.json，没有任何大文件落盘
    const relayFiles = fs.readdirSync(relayDir);
    assert.deepEqual(relayFiles, ['collab-relay-meta.json']);

    // 6. 停止桥接等待超过 heartbeatTimeoutMs (250ms) -> 自动判定执行机离线
    bridge.stop();
    await new Promise((r) => setTimeout(r, 320));
    const snapOffline = await fetch(`${baseUrl}/api/collab-relay/rooms/room_relay_1/snapshot`, {
      headers: { authorization: 'Bearer tok_friend' },
    }).then((r) => r.json());
    assert.equal(snapOffline.meta.hostOnline, false);
  } finally {
    bridge.stop();
    srv.close();
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(hostDir, { recursive: true, force: true });
  }
});
