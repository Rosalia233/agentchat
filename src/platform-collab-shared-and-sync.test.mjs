import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import vm from 'node:vm';

import { isCollabInternalPath } from './collab/worktree.js';
import {
  autoSyncWorkspaceBeforeRun,
  buildGitNetworkArgs,
  cloneSharedRepoToDir,
  ensureParentDirExists,
  resolveDefaultCloneDir,
  runWorkspaceGitAction,
} from './collab/shared-repo.js';
import { createCollabRelayServer, createCollabRelayBridge } from './platform-collab-relay.js';
import { createCollabRoutes, inspectZcodeStartPlanCapability } from './platform-collab.js';
import { parseContractSections as parseGroupContractSections } from './platform-collab-groups.js';

function jsonReply(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = 16 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > maxBytes) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function makeTestAccounts() {
  return {
    accounts: [
      { id: 'u1', displayName: '房主小美' },
      { id: 'u2', displayName: '队友牢琴' },
      { id: 'u3', displayName: '路人甲' },
    ],
    canPrivate: () => true,
  };
}

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('Item 1A + 1B + 3B: 中继共享文件夹(离线上传下载删除) + 仓库鉴权 + 手机同步补齐/防乱序/resync', async (t) => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-relay-test-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-local-test-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ws-test-'));
  t.after(() => {
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  // 初始化一个带 .git/info 的工作区用于验收拉入 .collab-shared/
  execFileSync('git', ['init'], { cwd: wsDir, windowsHide: true });

  const relayHandler = createCollabRelayServer({
    dataDir: relayDir,
    accounts: makeTestAccounts(),
    json: jsonReply,
    body: readJsonBody,
  });

  const relaySrv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const uid = String(req.headers['x-test-uid'] || '');
    const me = uid ? { id: uid, displayName: uid } : null;
    const handled = await relayHandler(req, res, url, me);
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(() => new Promise((r) => relaySrv.server.close(r)));

  const rFetch = (p, uid = 'u1', opts = {}) => fetch(`${relaySrv.baseUrl}${p}`, {
    ...opts,
    headers: { ...(uid ? { 'x-test-uid': uid } : {}), ...(opts.headers || {}) },
  });

  // 1) 创建协作组并邀请 u2 加入
  const grpRes = await (await rFetch('/api/collab-relay/groups', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'grp_test_1',
      name: '共享文件夹与仓库测试组',
      workflows: [{ id: 'wf1', roomId: 'room_host_1', label: '主控工作流', hostUserId: 'u1' }],
    }),
  })).json();
  assert.equal(grpRes.ok, true);
  assert.equal(grpRes.group.isOwner, true);

  const invRes = await (await rFetch('/api/collab-relay/invites', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetType: 'group', targetId: 'grp_test_1', targetName: '共享文件夹与仓库测试组', friendId: 'u2' }),
  })).json();
  assert.equal(invRes.ok, true);
  const respInv = await (await rFetch(`/api/collab-relay/invites/${invRes.invite.id}/respond`, 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'accept' }),
  })).json();
  assert.equal(respInv.ok, true);

  // 2) Item 1A: 共享文件夹二进制上传 (u2 上传)、敏感文件 403、超 20MB 413
  const specBytes = Buffer.from('{"contract":"v2","endpoints":["/api/ping"]}\n', 'utf8');
  const expectedSha = crypto.createHash('sha256').update(specBytes).digest('hex');

  const sensResp = await rFetch('/api/collab-relay/groups/grp_test_1/artifacts/upload', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-artifact-name': encodeURIComponent('.env') },
    body: Buffer.from('SECRET=123'),
  });
  assert.equal(sensResp.status, 403);

  const bigBuf = Buffer.alloc(20 * 1024 * 1024 + 8, 65);
  const tooBigResp = await rFetch('/api/collab-relay/groups/grp_test_1/artifacts/upload', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-artifact-name': 'huge.bin' },
    body: bigBuf,
  });
  assert.equal(tooBigResp.status, 413);

  const upResp = await rFetch('/api/collab-relay/groups/grp_test_1/artifacts/upload', 'u2', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-artifact-name': encodeURIComponent('contract-v2.json'),
      'x-artifact-folder': encodeURIComponent('specs/v2'),
      'x-artifact-kind': 'doc',
      'x-artifact-summary': encodeURIComponent('v2 接口契约'),
    },
    body: specBytes,
  });
  // 注意：x-artifact-name 上传头若搭配 content-type: application/json 会走 JSON 解析分支，测试实际前端 octet-stream + JSON MIME 上传！
  assert.equal(upResp.status, 400);

  const upOkResp = await rFetch('/api/collab-relay/groups/grp_test_1/artifacts/upload', 'u2', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-artifact-name': encodeURIComponent('contract-v2.json'),
      'x-artifact-folder': encodeURIComponent('specs/v2'),
      'x-artifact-kind': 'doc',
      'x-artifact-summary': encodeURIComponent('v2 接口契约'),
    },
    body: specBytes,
  });
  assert.equal(upOkResp.status, 201);
  const upData = await upOkResp.json();
  assert.equal(upData.artifact.storageMode, 'relay-stored');
  assert.equal(upData.artifact.folder, 'specs/v2');
  assert.equal(upData.artifact.sha256, expectedSha);
  assert.equal(upData.artifact.storedRelPath, undefined);

  // 3) 即使 u1 与 u2 都没有任何 host SSE 连接，u1 仍可离线生成令牌并下载完整字节
  const tokResp = await rFetch(`/api/collab-relay/groups/grp_test_1/artifacts/${upData.artifact.id}/download-token`, 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(tokResp.status, 200);
  const tokData = await tokResp.json();
  assert.equal(tokData.storageMode, 'relay-stored');
  const dlBytes = Buffer.from(await (await rFetch(tokData.downloadPath, 'u1')).arrayBuffer());
  assert.equal(dlBytes.equals(specBytes), true);

  // 4) 本地引擎 pull-shared-artifact：把云端共享文件拉入工作区 .collab-shared/specs/v2/contract-v2.json + .git/info/exclude
  const localRoutes = createCollabRoutes({
    dataDir: localDir,
    apiBots: { list: () => [] },
    isLocal: () => true,
    body: async (req) => readJsonBody(req),
    json: (res, status, data) => jsonReply(res, status, data),
  });
  const localSrv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await localRoutes(req, res, url, { id: 'u1', displayName: '房主小美' });
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(() => new Promise((r) => localSrv.server.close(r)));

  await fetch(`${localSrv.baseUrl}/api/collab/relay-config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayBaseUrl: relaySrv.baseUrl, authToken: 'u1-test-token', enabled: false }),
  });
  // 注意 createCollabRoutes relay-config 用 Authorization 请求，此处直接在 local room test 传 token：
  const cfgResp = await fetch(`${localSrv.baseUrl}/api/collab/relay-config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayBaseUrl: relaySrv.baseUrl, authToken: 'test-token', enabled: false }),
  });
  assert.equal(cfgResp.status, 200);

  // 创建本地房间（mock x-test-uid header 无影响，这里通过 localRelayFetch 校验：relay 测试服务器读 x-test-uid，
  // 因此再启一个带 Bearer u1 的薄代理只在本测试验证 pull-shared-artifact！）
  const bearerProxy = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '');
    const uid = auth.replace(/^Bearer\s+/i, '').trim() || 'u1';
    const handled = await relayHandler(req, res, url, { id: uid, displayName: uid });
    if (!handled) jsonReply(res, 404, { ok: false });
  });
  t.after(() => new Promise((r) => bearerProxy.server.close(r)));

  await fetch(`${localSrv.baseUrl}/api/collab/relay-config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayBaseUrl: bearerProxy.baseUrl, authToken: 'u1', enabled: false }),
  });

  const roomCreate = await (await fetch(`${localSrv.baseUrl}/api/collab/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '本地工作流', workspaceDir: wsDir }),
  })).json();
  assert.equal(roomCreate.ok, true);

  const pullResp = await fetch(`${localSrv.baseUrl}/api/collab/rooms/${roomCreate.room.id}/pull-shared-artifact`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: 'grp_test_1', artifactId: upData.artifact.id, isRelayGroup: true }),
  });
  assert.equal(pullResp.status, 200);
  const pullData = await pullResp.json();
  assert.equal(pullData.relPath, '.collab-shared/specs/v2/contract-v2.json');
  assert.equal(isCollabInternalPath(pullData.relPath), true);
  assert.equal(fs.readFileSync(path.join(wsDir, '.collab-shared', 'specs', 'v2', 'contract-v2.json')).equals(specBytes), true);
  assert.match(fs.readFileSync(path.join(wsDir, '.git', 'info', 'exclude'), 'utf8'), /\.collab-shared\//);

  // 5) 删除鉴权：u3 无权 (404 非组成员)，假设把 u3 拉入也不应删他人，这里再测 u1(组长) 可删，且磁盘文件被清理
  const nonMemberDel = await rFetch(`/api/collab-relay/groups/grp_test_1/artifacts/${upData.artifact.id}`, 'u3', { method: 'DELETE' });
  assert.equal(nonMemberDel.status, 404);
  const filesBeforeDel = fs.readdirSync(path.join(relayDir, 'collab-group-files', 'grp_test_1'));
  assert.equal(filesBeforeDel.length, 1);
  const delOk = await rFetch(`/api/collab-relay/groups/grp_test_1/artifacts/${upData.artifact.id}`, 'u1', { method: 'DELETE' });
  assert.equal(delOk.status, 200);
  assert.equal(fs.readdirSync(path.join(relayDir, 'collab-group-files', 'grp_test_1')).length, 0);

  // 6) Item 1B: 共享仓库配置与跨机操作权限边界
  const repoDenied = await rFetch('/api/collab-relay/groups/grp_test_1/shared-repo', 'u2', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ remoteUrl: 'https://github.com/org/repo.git' }),
  });
  assert.equal(repoDenied.status, 403);

  const repoOk = await rFetch('/api/collab-relay/groups/grp_test_1/shared-repo', 'u1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ remoteUrl: 'https://github.com/org/repo.git', baseBranch: 'main', branchPrefix: 'collab/' }),
  });
  assert.equal(repoOk.status, 200);

  // 副指挥/好友 u2 禁止替 u1 的工作流执行 Git push/pull
  const remotePushDenied = await rFetch('/api/collab-relay/groups/grp_test_1/shared-repo/action', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_host_1', action: 'push' }),
  });
  assert.equal(remotePushDenied.status, 403);

  // 7) Item 3B: 单人房间(无好友无组)同步、version防乱序、snapshot-updated、resync 与 remove-room
  await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_solo_1',
      hostSessionId: 'hs_1',
      snapshotVersion: 2,
      snapshot: { id: 'room_solo_1', name: '研发总控', messages: [{ id: 'm1', status: 'done', text: 'v2 newest' }], running: false },
      events: [{ event: 'message', payload: { id: 'm1', status: 'done', text: 'v2 newest' } }],
    }),
  });
  // 乱序旧版本号 (snapshotVersion: 1 < 2) 不应覆盖 v2 快照
  const staleSync = await (await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_solo_1',
      hostSessionId: 'hs_1',
      snapshotVersion: 1,
      snapshot: { id: 'room_solo_1', name: '研发总控-OLD', messages: [], running: true },
      events: [],
    }),
  })).json();
  assert.equal(staleSync.staleIgnored, true);

  // u1 在手机端能看到 solo room 且 role === 'owner'，u2/u3 看不到
  const sharedU1 = await (await rFetch('/api/collab-relay/shared', 'u1')).json();
  assert.ok(sharedU1.rooms.some((r) => r.roomId === 'room_solo_1'));
  const snapU1 = await (await rFetch('/api/collab-relay/rooms/room_solo_1/snapshot', 'u1')).json();
  assert.equal(snapU1.role, 'owner');
  assert.equal(snapU1.room.name, '研发总控');
  assert.equal(snapU1.room.messages[0].text, 'v2 newest');

  const snapU2 = await rFetch('/api/collab-relay/rooms/room_solo_1/snapshot', 'u2');
  assert.equal(snapU2.status, 404);

  // 连接 SSE 并测试 resync（afterSeq > latestSeq 触发重同步）以及 snapshot-updated 实时事件
  const sseResync = await rFetch('/api/collab-relay/rooms/room_solo_1/events?afterSeq=999', 'u1', {
    signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  if (sseResync?.body) {
    const reader = sseResync.body.getReader();
    const firstChunks = [];
    for (let i = 0; i < 2; i += 1) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      firstChunks.push(Buffer.from(value).toString('utf8'));
      if (firstChunks.join('').includes('event: resync')) break;
    }
    reader.cancel().catch(() => {});
    assert.match(firstChunks.join(''), /event: resync/);
  }

  // 删除房间同步移除
  const rmRes = await (await rFetch('/api/collab-relay/host/remove-room', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_solo_1' }),
  })).json();
  assert.equal(rmRes.removed, true);
  assert.equal((await rFetch('/api/collab-relay/rooms/room_solo_1/snapshot', 'u1')).status, 404);
});

test('Item 3A: inspectZcodeStartPlanCapability 只读诊断不启动子进程', (t) => {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-zc-diag-'));
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
  const diag = inspectZcodeStartPlanCapability('', emptyHome);
  assert.equal(diag.cliSupportsStartPlanLock, false);
  assert.equal(diag.startPlanEntitledInCache, false);
  assert.match(diag.reason, /Start Plan/);
});

test('Item 3B 前端同步夹具: 中间消息变更指纹检测 & mergeGroupRecords 保留 sharedRepo/isOwner', () => {
  const uiPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'platform-ui', 'collab-studio.js');
  const src = fs.readFileSync(uiPath, 'utf8');
  const stubEl = () => ({
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    style: {}, textContent: '', value: '', innerHTML: '',
  });
  const sandbox = {
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      readyState: 'loading', addEventListener() {}, removeEventListener() {},
      getElementById() { return null; }, querySelector() { return null; },
      querySelectorAll() { return []; }, createElement() { return stubEl(); },
      body: stubEl(),
    },
    location: { href: '', origin: '', pathname: '', search: '' },
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: uiPath });
  const t = sandbox.window.__collabSyncTest;
  assert(t, '未导出 __collabSyncTest');

  const r1 = {
    id: 'r1', name: 'room', running: true,
    messages: [{ id: 'm1', status: 'streaming', text: 'abc' }, { id: 'm2', status: 'done', text: 'tail' }],
    tasks: [{ id: 't1', status: 'running' }],
  };
  const r2 = {
    ...r1,
    messages: [{ id: 'm1', status: 'done', text: 'abcdef' }, { id: 'm2', status: 'done', text: 'tail' }],
  };
  assert.notEqual(t.roomRenderFingerprint(r1), t.roomRenderFingerprint(r2), '非最后一条消息更新也必须触发重绘');

  const merged = t.mergeGroupRecords(
    {
      id: 'g1',
      name: 'G',
      members: [],
      workflows: [{ roomId: 'rw1', label: 'A' }, { roomId: 'rw2', label: 'B' }],
      sharedRepo: { remoteUrl: 'https://github.com/a/b.git' },
    },
    {
      id: 'g1',
      name: 'G',
      members: [],
      workflows: [{ roomId: 'rw1', label: 'A' }],
      blockedWorkflows: [{ roomId: 'rw2', label: 'B', blocked: true }],
      isOwner: true,
      viewerUserId: 'u1',
    }
  );
  assert.equal(merged.sharedRepo.remoteUrl, 'https://github.com/a/b.git');
  assert.equal(merged.isOwner, true);
  assert.equal(merged.viewerUserId, 'u1');
  assert.deepEqual(Array.from(merged.workflows, (w) => w.roomId), ['rw1']);
  assert.deepEqual(Array.from(merged.blockedWorkflows, (w) => w.roomId), ['rw2']);

  // 协议人话摘要与折叠静态检查
  assert.equal(typeof t.extractReadableDigest, 'function');
  assert.equal(typeof t.summarizeContractForHuman, 'function');

  const authoredDigest = t.summarizeContractForHuman({
    title: '《双线接口契约》A × B',
    goal: '完成双线对接',
    humanSummary: 'A 负责后端接口；B 负责交付包与评分器，通过共享文件夹交接。',
    fullText: '### 0. 摘要\n...\n### 1. 工作流 A\n详细内容',
  });
  assert.equal(authoredDigest.mode, 'authored');
  assert.match(authoredDigest.summaryText, /后端接口/);

  const longLegacyFull = [
    '# 《双线接口契约》v1',
    '## 1. 工作流 A 边界与职责',
    '- A 负责题库加载、评分调度、`benchmark.js` 隔离验证与排班收敛。',
    '- A 在超时或取消时终止子进程树。',
    '## 2. 工作流 B 边界与职责',
    '- B 负责补全评分器、资格判据与打包交付。\n'.repeat(25),
    '## 3. 接口与数据格式约定',
    '| 字段 | 说明 |\n|---|---|\n| `schemaVersion` | 固定 `probe-grade/1` |',
    '## 4. 联调验收红线',
    '1. 隔离实测与 SHA-256 一致性校验必须全部通过。',
  ].join('\n');
  const legacyDigest = t.summarizeContractForHuman({
    title: '《双线接口契约》Legacy',
    goal: '高难摸底题库接入',
    workflowALabel: '基米奈线',
    workflowBLabel: '克劳德线',
    fullText: longLegacyFull,
  });
  assert.equal(legacyDigest.mode, 'auto');
  assert.equal(legacyDigest.bullets.length, 3);
  assert.equal(legacyDigest.bullets[0].label, '基米奈线');
  assert.doesNotMatch(legacyDigest.summaryText, /\|---\|/);
  assert.ok(legacyDigest.summaryText.length < 400);

  // 前端 UI 折叠与零配置 Git 静态约束
  assert.equal(/<details\s+class="collab-gd-round"\s+open>/i.test(src), false, '协商轮次不得默认展开');
  assert.equal(/window\.prompt\s*\(/.test(src), false, 'collab-studio.js 严禁使用 window.prompt');
  assert.match(src, /data-fold-key="sync-rounds"/);
  assert.match(src, /data-fold-key="contract-full"/);
  assert.match(src, /data-fold-key="git-help"/);
  assert.match(src, /class="collab-gd-nav"/);
  assert.match(src, /\/api\/git\/repos/);
  assert.match(src, /data-git-op="init-and-bind"/);
  assert.match(src, /data-git-op="commit-and-push"/);
  assert.match(src, /一键创建并绑定云端仓库/);
  assert.match(src, /function probeEngineAlive\s*\(/);
  assert.match(src, /silentDisconnect/);
  assert.match(src, /err\?\.name === 'TimeoutError'/);
  assert.match(src, /return 60000;/);
});

test('一键建仓前端后端衔接: parseContractSections 兼容 ##/### + buildGitNetworkArgs 同源保护 + init-and-bind & commit-and-push', async (t) => {
  const sec3 = parseGroupContractSections(
    '### 0. 真人摘要\nA做底座；B做评分包\n### 1. 工作流 A 边界\n写底座\n### 2. 工作流 B 边界\n写评分器\n### 3. 接口约定\nJSON\n### 4. 联调验收红线\n全绿',
    { label: 'WF-A' },
    { label: 'WF-B' },
    '总目标'
  );
  assert.equal(sec3.humanSummary, 'A做底座；B做评分包');
  assert.equal(sec3.scopeA, '写底座');

  const sec2 = parseGroupContractSections(
    '## 1. 工作流 A 边界与职责\nA范围\n## 2. 工作流 B 边界与职责\nB范围\n## 3. 接口与数据格式约定\n标准格式\n## 4. 联调验收红线\n验收标准',
    { label: 'WF-A' },
    { label: 'WF-B' },
    '旧格式目标'
  );
  assert.equal(sec2.scopeA, 'A范围');
  assert.equal(sec2.scopeB, 'B范围');
  assert.equal(sec2.acceptanceCriteria, '验收标准');

  // 同源校验：只给与 auth.origin 一致的 URL 注入认证头，绝不给第三方域名注入
  const auth = { origin: 'https://agent-chat.top', token: 'secret-tok-123' };
  const sameOriginArgs = buildGitNetworkArgs(['fetch', 'origin'], 'https://agent-chat.top/git/test.git', auth);
  assert.equal(sameOriginArgs[0], '-c');
  assert.match(sameOriginArgs[1], /^http\.extraHeader=Authorization: Basic /);
  const crossOriginArgs = buildGitNetworkArgs(['fetch', 'origin'], 'https://github.com/org/repo.git', auth);
  assert.deepEqual(crossOriginArgs, ['fetch', 'origin']);

  // 完整本地 bare repo + init-and-bind + commit-and-push（含 main 自动切分支与 .env 拦截）
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-shared-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bareDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const plainWs = path.join(root, 'teammate-ws');
  fs.mkdirSync(plainWs, { recursive: true });
  fs.writeFileSync(path.join(plainWs, 'local-note.txt'), 'keep me intact\n', 'utf8');

  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { windowsHide: true });
  execFileSync('git', ['clone', bareDir, seedDir], { windowsHide: true });
  execFileSync('git', ['checkout', '-B', 'main'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'seed@agentchat.local'], { cwd: seedDir, windowsHide: true });
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'shared base\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'seed main'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, windowsHide: true });

  const sharedRepo = {
    remoteUrl: bareDir.startsWith('/') ? `file://${bareDir}` : `file:///${bareDir.replace(/\\/g, '/')}`,
    remoteName: 'origin',
    baseBranch: 'main',
    branchPrefix: 'collab/',
  };

  const initRes = await runWorkspaceGitAction(plainWs, sharedRepo, {
    action: 'init-and-bind',
    actorName: 'Firefly',
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.status.isGitRepo, true);
  assert.equal(initRes.status.remoteMatched, true);
  assert.equal(fs.readFileSync(path.join(plainWs, 'README.md'), 'utf8').trim(), 'shared base');
  assert.equal(fs.readFileSync(path.join(plainWs, 'local-note.txt'), 'utf8').trim(), 'keep me intact');
  assert.match(fs.readFileSync(path.join(plainWs, '.git', 'info', 'exclude'), 'utf8'), /\.collab-shared\//);

  // 敏感文件 .env 必须继续拦截 403
  fs.writeFileSync(path.join(plainWs, '.env'), 'API_KEY=123\n', 'utf8');
  await assert.rejects(
    runWorkspaceGitAction(plainWs, sharedRepo, {
      action: 'commit-and-push',
      commitMessage: 'should block secret',
      actorName: 'Firefly',
    }),
    (err) => err.status === 403 && /敏感文件/.test(err.message)
  );
  fs.rmSync(path.join(plainWs, '.env'));

  // 切回 main 模拟用户在受保护主干改动，验证 commit-and-push 自动切出 collab/ 分支并推送成功
  execFileSync('git', ['checkout', 'main'], { cwd: plainWs, windowsHide: true });
  fs.writeFileSync(path.join(plainWs, 'work.txt'), 'teammate contribution\n', 'utf8');
  const pushRes = await runWorkspaceGitAction(plainWs, sharedRepo, {
    action: 'commit-and-push',
    commitMessage: 'feat: teammate update',
    actorName: 'Firefly',
  });
  assert.equal(pushRes.ok, true);
  assert.match(pushRes.status.branch, /^collab\//);
  const remoteHeads = execFileSync('git', ['--git-dir', bareDir, 'for-each-ref', '--format=%(refname)'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(remoteHeads, /refs\/heads\/collab\//);
});

test('远程副指挥指令附件: 升级主机原生拉取 + 老版本主机文本自动内联兜底 + 空文本纯附件 + 权限隔离', async (t) => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-relay-cmdatt-'));
  t.after(() => fs.rmSync(relayDir, { recursive: true, force: true }));

  const relayHandler = createCollabRelayServer({
    dataDir: relayDir,
    accounts: makeTestAccounts(),
    json: jsonReply,
    body: readJsonBody,
  });
  const srv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const authHdr = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const uid = String(req.headers['x-test-uid'] || (authHdr === 'tok-u1' ? 'u1' : '') || '');
    const me = uid ? { id: uid, displayName: uid } : null;
    const handled = await relayHandler(req, res, url, me);
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(async () => {
    srv.server.closeAllConnections?.();
    await new Promise((r) => srv.server.close(r));
  });

  const rFetch = (p, uid = 'u1', opts = {}) => fetch(`${srv.baseUrl}${p}`, {
    signal: AbortSignal.timeout(5000),
    ...opts,
    headers: { ...(uid ? { 'x-test-uid': uid } : {}), ...(opts.headers || {}) },
  });

  // 最小合法 PNG 字节与 Markdown 文档
  const samplePng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  const sampleMd = Buffer.from('# UI 翻新任务书\n\n回归横屏三栏布局。\n', 'utf8');

  // 1) 初始化共享房间并加入副指挥 u2
  await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_att_1',
      snapshot: { id: 'room_att_1', name: 'UI重构工作流', messages: [] },
    }),
  });
  const invRes = await (await rFetch('/api/collab-relay/invites', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_att_1', roomName: 'UI重构工作流', friendId: 'u2' }),
  })).json();
  assert.equal(invRes.ok, true);
  await rFetch(`/api/collab-relay/invites/${invRes.invite.id}/respond`, 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept: true }),
  });

  // 2) 升级后的机主通过 createCollabRelayBridge (?capabilities=attachments) 连接
  let readyResolve;
  const hostReadyP = new Promise((r) => { readyResolve = r; });
  const receivedCmds = [];
  let cmdResolve;
  const firstCmdP = new Promise((r) => { cmdResolve = r; });

  const bridge = createCollabRelayBridge({
    relayBaseUrl: srv.baseUrl,
    getAuthToken: () => 'tok-u1',
    hostUserId: 'u1',
    getSharedRoomIds: () => ['room_att_1'],
    onConnected: () => readyResolve(),
    onCoCommand: (cmd) => {
      receivedCmds.push(cmd);
      cmdResolve(cmd);
    },
  });
  t.after(() => bridge.stop());
  bridge.start();
  await hostReadyP;

  // 副指挥 u2 发送文档 + 图片
  const cmdResp = await rFetch('/api/collab-relay/rooms/room_att_1/command', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: '@主控 看下文档和截图',
      attachments: [
        { name: 'claude-spec.md', data: sampleMd.toString('base64') },
        { name: 'shot.png', data: samplePng.toString('base64') },
      ],
    }),
  });
  assert.equal(cmdResp.status, 202);
  const cmdJson = await cmdResp.json();
  assert.equal(cmdJson.ok, true);
  assert.equal(cmdJson.attachmentsInlinedText, false);
  assert.equal(cmdJson.hostNeedsUpdateForBinary, false);
  assert.equal(cmdJson.command.attachments.length, 2);
  const [attMd, attPng] = cmdJson.command.attachments;
  assert.match(attMd.id, /^ra_[a-f0-9]{24}$/);
  assert.equal(attMd.relay, true);

  const wireCmd = await firstCmdP;
  assert.equal(wireCmd.prompt, '@主控 看下文档和截图');
  assert.equal(wireCmd.attachments.length, 2);

  // 主机能拉取字节且与原文完全一致
  const dlMd = await bridge.downloadCommandAttachment('room_att_1', attMd.id);
  const dlPng = await bridge.downloadCommandAttachment('room_att_1', attPng.id);
  assert.equal(Buffer.compare(dlMd, sampleMd), 0);
  assert.equal(Buffer.compare(dlPng, samplePng), 0);

  // 副指挥 u2 可预览下载，非成员路人 u3 被拒 404
  const u2Get = await rFetch(`/api/collab-relay/rooms/room_att_1/attachment?id=${encodeURIComponent(attPng.id)}`, 'u2');
  assert.equal(u2Get.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await u2Get.arrayBuffer()), samplePng), 0);
  const u3Get = await rFetch(`/api/collab-relay/rooms/room_att_1/attachment?id=${encodeURIComponent(attPng.id)}`, 'u3');
  assert.equal(u3Get.status, 404);

  // 纯附件空 prompt 也能正常发送并补默认指令
  const attOnlyJson = await (await rFetch('/api/collab-relay/rooms/room_att_1/command', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: '',
      attachments: [{ name: 'only.md', data: sampleMd.toString('base64') }],
    }),
  })).json();
  assert.equal(attOnlyJson.ok, true);
  assert.match(attOnlyJson.command.prompt, /请查看并处理我发送的附件/);

  bridge.stop();

  // 3) 模拟未升级的老客户端机主（连接 /host/stream 不带 capabilities=attachments）
  const legacyAbort = new AbortController();
  t.after(() => legacyAbort.abort());
  const legacyStream = await rFetch('/api/collab-relay/host/stream', 'u1', { signal: legacyAbort.signal });
  const reader = legacyStream.body.getReader();
  const dec = new TextDecoder();
  let sseText = '';
  while (!sseText.includes('event: host-ready')) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    sseText += dec.decode(value, { stream: true });
  }

  const legacyResp = await rFetch('/api/collab-relay/rooms/room_att_1/command', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: '请看方案',
      attachments: [
        { name: 'claude-spec.md', data: sampleMd.toString('base64') },
        { name: 'shot.png', data: samplePng.toString('base64') },
      ],
    }),
  });
  const legacyJson = await legacyResp.json();
  assert.equal(legacyResp.status, 202);
  assert.equal(legacyJson.attachmentsInlinedText, true);
  assert.equal(legacyJson.hostNeedsUpdateForBinary, true);
  assert.match(legacyJson.command.prompt, /副指挥随指令附带文档「claude-spec\.md」/);
  assert.match(legacyJson.command.prompt, /回归横屏三栏布局/);
  assert.match(legacyJson.command.prompt, /shot\.png/);

  while (!sseText.includes('event: co-command')) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    sseText += dec.decode(value, { stream: true });
  }
  assert.match(sseText, /回归横屏三栏布局/);
  reader.cancel().catch(() => {});
});

test('远程副指挥实时拉取机主产出附件 a_*（图片预览/HTML下载/权限隔离/未升级主机快速降级）', async (t) => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-relay-hostatt-'));
  const hostAttDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-host-attfiles-'));
  t.after(() => {
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(hostAttDir, { recursive: true, force: true });
  });

  const handler = createCollabRelayServer({
    dataDir: relayDir,
    accounts: makeTestAccounts(),
    json: jsonReply,
    body: readJsonBody,
  });
  const srv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const authHdr = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const uid = String(req.headers['x-test-uid'] || (authHdr === 'tok-u1' ? 'u1' : '') || '');
    const me = uid ? { id: uid, displayName: uid } : null;
    const handled = await handler(req, res, url, me);
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(async () => {
    srv.server.closeAllConnections?.();
    await new Promise((r) => srv.server.close(r));
  });

  const rFetch = (p, uid = 'u1', opts = {}) => fetch(`${srv.baseUrl}${p}`, {
    signal: AbortSignal.timeout(5000),
    ...opts,
    headers: { ...(uid ? { 'x-test-uid': uid } : {}), ...(opts.headers || {}) },
  });

  const pngId = 'a_111111111111111111111111';
  const htmlId = 'a_222222222222222222222222';
  const missingId = 'a_333333333333333333333333';
  const envId = 'a_444444444444444444444444';
  const samplePng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  const sampleHtml = Buffer.from('<!doctype html><html><body><h1>Airy Preview</h1></body></html>', 'utf8');
  fs.writeFileSync(path.join(hostAttDir, pngId), samplePng);
  fs.writeFileSync(path.join(hostAttDir, htmlId), sampleHtml);

  const metaById = {
    [pngId]: { id: pngId, name: '02-group-light.png', mime: 'image/png', size: samplePng.length, produced: true },
    [htmlId]: { id: htmlId, name: 'preview.html', mime: 'text/html; charset=utf-8', size: sampleHtml.length, produced: true },
    [missingId]: { id: missingId, name: 'gone.png', mime: 'image/png', size: 123, produced: true },
    [envId]: { id: envId, name: '.env', mime: 'text/plain', size: 10, produced: true },
  };

  await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_hostatt_1',
      snapshot: {
        id: 'room_hostatt_1',
        name: '产物透传测试室',
        messages: [
          { id: 'm1', senderName: '主控', text: '预览就绪', attachments: Object.values(metaById) },
        ],
      },
    }),
  });
  const invRes = await (await rFetch('/api/collab-relay/invites', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_hostatt_1', roomName: '产物透传测试室', friendId: 'u2' }),
  })).json();
  await rFetch(`/api/collab-relay/invites/${invRes.invite.id}/respond`, 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept: true }),
  });

  // 1) 已升级主机（传入 resolveAttachmentFile，自动携带 room-attachments 能力）
  let readyResolve;
  const readyP = new Promise((r) => { readyResolve = r; });
  const bridge = createCollabRelayBridge({
    relayBaseUrl: srv.baseUrl,
    getAuthToken: () => 'tok-u1',
    hostUserId: 'u1',
    getSharedRoomIds: () => ['room_hostatt_1'],
    onConnected: () => readyResolve(),
    resolveAttachmentFile: (payload) => {
      const rec = metaById[payload.attachmentId];
      if (!rec) return { error: '未找到附件', status: 404 };
      const fp = path.join(hostAttDir, rec.id);
      if (!fs.existsSync(fp)) return { error: '机主本地附件已清理', status: 404 };
      return { filePath: fp, mime: rec.mime, name: rec.name, size: rec.size };
    },
  });
  t.after(() => bridge.stop());
  bridge.start();
  await readyP;

  // u2 拉取 PNG（inline）与 HTML（attachment + nosniff 防 XSS）
  const pngResp = await rFetch(`/api/collab-relay/rooms/room_hostatt_1/attachment?id=${pngId}`, 'u2');
  assert.equal(pngResp.status, 200);
  assert.match(pngResp.headers.get('content-disposition') || '', /^inline;/);
  assert.equal(pngResp.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.compare(Buffer.from(await pngResp.arrayBuffer()), samplePng), 0);

  const htmlResp = await rFetch(`/api/collab-relay/rooms/room_hostatt_1/attachment?id=${htmlId}`, 'u2');
  assert.equal(htmlResp.status, 200);
  assert.match(htmlResp.headers.get('content-disposition') || '', /^attachment;/);
  assert.equal(htmlResp.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.compare(Buffer.from(await htmlResp.arrayBuffer()), sampleHtml), 0);

  // 路人 u3 被拒 404；敏感文件名 .env 被拦 403；缺失文件立即 404（不等 25s）
  assert.equal((await rFetch(`/api/collab-relay/rooms/room_hostatt_1/attachment?id=${pngId}`, 'u3')).status, 404);
  assert.equal((await rFetch(`/api/collab-relay/rooms/room_hostatt_1/attachment?id=${envId}`, 'u2')).status, 403);

  const t0 = Date.now();
  const missingResp = await rFetch(`/api/collab-relay/rooms/room_hostatt_1/attachment?id=${missingId}`, 'u2');
  assert.equal(missingResp.status, 404);
  assert.ok(Date.now() - t0 < 3000, 'missing host attachment should fail fast');

  bridge.stop();

  // 2) 未升级机主（未声明 room-attachments 能力）应立即返回 501 HOST_NEEDS_UPDATE
  const legacyAbort = new AbortController();
  t.after(() => legacyAbort.abort());
  const legacyStream = await rFetch('/api/collab-relay/host/stream?capabilities=attachments', 'u1', { signal: legacyAbort.signal });
  const reader = legacyStream.body.getReader();
  const dec = new TextDecoder();
  let sse = '';
  while (!sse.includes('event: host-ready')) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    sse += dec.decode(value, { stream: true });
  }
  const upgradeResp = await rFetch(`/api/collab-relay/rooms/room_hostatt_1/attachment?id=${pngId}`, 'u2');
  assert.equal(upgradeResp.status, 501);
  const upgradeJson = await upgradeResp.json();
  assert.equal(upgradeJson.code, 'HOST_NEEDS_UPDATE');
  reader.cancel().catch(() => {});
});

test('一键下载共享项目到本机并自动复制 AI 团队建工作流', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-clone-test-'));
  const bareDir = path.join(root, 'agentchat.git');
  const seedDir = path.join(root, 'seed');
  const collabDataDir = path.join(root, 'collab-data');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  execFileSync('git', ['init', '--bare', bareDir], { windowsHide: true });
  execFileSync('git', ['init', seedDir], { windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'seed@test.local'], { cwd: seedDir, windowsHide: true });
  fs.writeFileSync(path.join(seedDir, 'README.md'), '# AgentChat Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['branch', '-M', 'main'], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: seedDir, windowsHide: true });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, windowsHide: true });

  // 1) resolveDefaultCloneDir 规范推荐路径
  const defDir = resolveDefaultCloneDir('https://agent-chat.top/git/agentchat.git');
  assert.equal(defDir.slug, 'agentchat');
  assert.ok(defDir.suggestedDir.endsWith(path.join('AgentChat-Projects', 'agentchat')));

  const bareRemoteUrl = bareDir.startsWith('/') ? `file://${bareDir}` : `file:///${bareDir.replace(/\\/g, '/')}`;
  const repoCfg = { remoteUrl: bareRemoteUrl, remoteName: 'origin', baseBranch: 'main', branchPrefix: 'collab/' };

  // 2) 空目录直接下载并自动切出个人草稿分支 + 幂等连接
  const emptyTarget = path.join(root, 'clean-dest');
  const c1 = await cloneSharedRepoToDir(repoCfg, { targetDir: emptyTarget, actorName: 'Firefly' });
  assert.equal(c1.alreadyCloned, false);
  assert.equal(c1.emptyRepo, false);
  assert.equal(path.resolve(c1.destDir), path.resolve(emptyTarget));
  assert.match(c1.branch, /^collab\/firefly/);
  assert.equal(fs.existsSync(path.join(emptyTarget, 'README.md')), true);

  const c1Repeat = await cloneSharedRepoToDir(repoCfg, { targetDir: emptyTarget, actorName: 'Firefly' });
  assert.equal(c1Repeat.alreadyCloned, true);

  // 3) 非空无关目录（如已有 D:\dsh记忆插件）自动新建子文件夹，不覆盖原文件
  const unrelatedDir = path.join(root, 'dsh-plugin');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.writeFileSync(path.join(unrelatedDir, 'keep-me.txt'), 'original content', 'utf8');
  const c2 = await cloneSharedRepoToDir(repoCfg, { targetDir: unrelatedDir, actorName: 'Firefly' });
  assert.equal(fs.readFileSync(path.join(unrelatedDir, 'keep-me.txt'), 'utf8'), 'original content');
  assert.equal(path.dirname(path.resolve(c2.destDir)), path.resolve(unrelatedDir));
  assert.equal(fs.existsSync(path.join(c2.destDir, 'README.md')), true);

  // 4) API 端：GET default-dir + POST clone（新建工作流并复制已有 AI 团队 + 密钥；拦截系统目录）
  const route = createCollabRoutes({
    dataDir: collabDataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    body: readJsonBody,
    json: jsonReply,
  });
  const owner = { id: 'firefly', displayName: 'Firefly' };
  const callApi = async (method, urlPath, payload = null) => {
    const req = {
      method,
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () {
        if (payload != null) yield Buffer.from(JSON.stringify(payload), 'utf8');
      },
    };
    const res = {
      writeHead(code) { this.statusCode = code; },
      end(text) { this.payload = JSON.parse(text); },
    };
    const handled = await route(req, res, new URL(urlPath, 'http://127.0.0.1'), owner);
    assert.equal(handled, true);
    return res;
  };

  // 先建一个已有工作流（带定制成员与密钥）
  const srcRoomRes = await callApi('POST', '/api/collab/rooms', {
    workspaceDir: unrelatedDir,
    name: '老协作室',
    members: [
      { id: 'lead', name: 'Claude架构师', role: 'lead', kind: 'claude-cli', model: 'opus' },
      { id: 'coder', name: '云端API兵', role: 'worker', kind: 'http-openai', baseUrl: 'https://api.example/v1', model: 'gpt-x', apiKey: 'sk-copy-secret-123' },
    ],
  });
  assert.equal(srcRoomRes.statusCode, 201);
  const srcRoomId = srcRoomRes.payload.room.id;

  const defApiRes = await callApi('GET', `/api/collab/shared-repo/default-dir?remoteUrl=${encodeURIComponent(bareRemoteUrl)}`);
  assert.equal(defApiRes.statusCode, 200);
  assert.equal(defApiRes.payload.ok, true);

  // 拦截系统目录
  const blockedDir = process.platform === 'win32' ? 'C:\\Windows' : '/etc';
  const secRes = await callApi('POST', '/api/collab/shared-repo/clone', {
    remoteUrl: bareRemoteUrl,
    targetDir: blockedDir,
    roomMode: 'clone-only',
  });
  assert.equal(secRes.statusCode, 403);

  // 真正下载并新建工作流，自动复制 AI 团队
  const cloneTarget = path.join(root, 'new-ws-clone');
  const cloneRes = await callApi('POST', '/api/collab/shared-repo/clone', {
    remoteUrl: bareRemoteUrl,
    targetDir: cloneTarget,
    roomMode: 'new-room',
    roomName: 'UI 翻新源码房',
    copyFromRoomId: srcRoomId,
  });
  assert.equal(cloneRes.statusCode, 201);
  assert.equal(cloneRes.payload.ok, true);
  assert.equal(path.resolve(cloneRes.payload.room.workspaceDir), path.resolve(cloneTarget));
  assert.equal(cloneRes.payload.room.name, 'UI 翻新源码房');
  assert.equal(cloneRes.payload.room.members.length, 2);
  assert.equal(cloneRes.payload.room.members[0].model, 'opus');
  assert.equal(cloneRes.payload.room.members[1].hasApiKey, true, 'secret apiKey must be copied to cloned workflow room');
  assert.equal(fs.existsSync(path.join(cloneTarget, 'README.md')), true);

  // 5) 组长空仓库一键 share-folder 上传本地目录 -> 队友立刻可下载到最新代码
  const emptyBareDir = path.join(root, 'empty-share.git');
  execFileSync('git', ['init', '--bare', emptyBareDir], { windowsHide: true });
  const emptyBareUrl = emptyBareDir.startsWith('/') ? `file://${emptyBareDir}` : `file:///${emptyBareDir.replace(/\\/g, '/')}`;
  const emptyCfg = { remoteUrl: emptyBareUrl, remoteName: 'origin', baseBranch: 'main', branchPrefix: 'collab/' };

  const ownerFolder = path.join(root, 'owner-plain-folder');
  fs.mkdirSync(ownerFolder, { recursive: true });
  fs.writeFileSync(path.join(ownerFolder, 'app.js'), 'console.log("hello shared project");\n', 'utf8');
  fs.writeFileSync(path.join(ownerFolder, '.env'), 'SECRET=1\n', 'utf8');

  await assert.rejects(
    runWorkspaceGitAction(ownerFolder, emptyCfg, { action: 'share-folder', actorName: 'Owner' }),
    /安全拦截/
  );
  fs.rmSync(path.join(ownerFolder, '.env'));

  const shareRes = await runWorkspaceGitAction(ownerFolder, emptyCfg, { action: 'share-folder', actorName: 'Owner' });
  assert.equal(shareRes.ok, true);
  assert.equal(shareRes.remoteWasEmpty, true);
  assert.equal(shareRes.committedCount, 1);

  const friendDest = path.join(root, 'friend-downloaded');
  const friendClone = await cloneSharedRepoToDir(emptyCfg, { targetDir: friendDest, actorName: 'Friend' });
  assert.equal(friendClone.emptyRepo, false);
  assert.equal(fs.existsSync(path.join(friendDest, 'app.js')), true);
});

test('autoSyncWorkspaceBeforeRun 安全性（清洁快进/脏目录跳过/分叉跳过/非受管仓库跳过）与派活前自动同步端到端', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-autosync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bareDir = path.join(root, 'agentchat.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { windowsHide: true });
  const bareUrl = bareDir.startsWith('/') ? `file://${bareDir}` : `file:///${bareDir.replace(/\\/g, '/')}`;
  const repoCfg = { remoteUrl: bareUrl, remoteName: 'origin', baseBranch: 'main', branchPrefix: 'collab/' };

  // Seed initial commit onto bare main
  const seedDir = path.join(root, 'seed');
  execFileSync('git', ['clone', bareUrl, seedDir], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Owner'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'owner@example.com'], { windowsHide: true });
  fs.writeFileSync(path.join(seedDir, 'base.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', seedDir, 'add', 'base.txt'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'init v1'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { windowsHide: true });

  // 1) Clean personal collab/firefly branch behind origin/main -> auto fast-forward
  const cleanDir = path.join(root, 'ws-clean');
  await cloneSharedRepoToDir(repoCfg, { targetDir: cleanDir, actorName: 'Firefly', branchName: 'collab/firefly' });

  fs.writeFileSync(path.join(seedDir, 'new-update.txt'), 'from-cloud-v2\n', 'utf8');
  execFileSync('git', ['-C', seedDir, 'add', 'new-update.txt'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'cloud v2'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { windowsHide: true });

  const syncClean = await autoSyncWorkspaceBeforeRun(cleanDir, repoCfg);
  assert.equal(syncClean.ok, true);
  assert.equal(syncClean.updated, true);
  assert.equal(syncClean.pulledCommits, 1);
  assert.equal(fs.readFileSync(path.join(cleanDir, 'new-update.txt'), 'utf8').trim(), 'from-cloud-v2');

  // 2) Dirty workspace -> safely skip without touching local edits
  fs.writeFileSync(path.join(seedDir, 'new-update-3.txt'), 'v3\n', 'utf8');
  execFileSync('git', ['-C', seedDir, 'add', 'new-update-3.txt'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'cloud v3'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { windowsHide: true });

  fs.writeFileSync(path.join(cleanDir, 'base.txt'), 'dirty-local-edit\n', 'utf8');
  const syncDirty = await autoSyncWorkspaceBeforeRun(cleanDir, repoCfg);
  assert.equal(syncDirty.ok, true);
  assert.equal(syncDirty.updated, false);
  assert.equal(syncDirty.skipped, true);
  assert.equal(syncDirty.reason, 'dirty');
  assert.equal(fs.readFileSync(path.join(cleanDir, 'base.txt'), 'utf8'), 'dirty-local-edit\n');
  assert.equal(fs.existsSync(path.join(cleanDir, 'new-update-3.txt')), false);

  // 3) Diverged collab/firefly branch (1 local commit ahead + 1 commit on origin/main) -> skip safely
  const divDir = path.join(root, 'ws-diverged');
  await cloneSharedRepoToDir(repoCfg, { targetDir: divDir, actorName: 'Firefly', branchName: 'collab/firefly' });
  fs.writeFileSync(path.join(divDir, 'my-draft.txt'), 'draft\n', 'utf8');
  execFileSync('git', ['-C', divDir, 'add', 'my-draft.txt'], { windowsHide: true });
  execFileSync('git', ['-C', divDir, 'commit', '-m', 'local draft commit'], { windowsHide: true });

  fs.writeFileSync(path.join(seedDir, 'new-update-4.txt'), 'v4\n', 'utf8');
  execFileSync('git', ['-C', seedDir, 'add', 'new-update-4.txt'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'cloud v4'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { windowsHide: true });

  const syncDiv = await autoSyncWorkspaceBeforeRun(divDir, repoCfg);
  assert.equal(syncDiv.ok, true);
  assert.equal(syncDiv.updated, false);
  assert.equal(syncDiv.skipped, true);
  assert.equal(syncDiv.reason, 'diverged');
  assert.equal(syncDiv.behindBase, 1);
  assert.equal(syncDiv.ahead, 1);
  assert.equal(fs.existsSync(path.join(divDir, 'my-draft.txt')), true);
  assert.equal(fs.existsSync(path.join(divDir, 'new-update-4.txt')), false);

  // 4) Unmanaged remote -> skip cleanly without network touch
  const syncUnmanaged = await autoSyncWorkspaceBeforeRun(cleanDir, { remoteUrl: 'https://example.com/other.git', remoteName: 'origin', baseBranch: 'main' });
  assert.equal(syncUnmanaged.ok, true);
  assert.equal(syncUnmanaged.updated, false);
  assert.equal(syncUnmanaged.skipped, true);
  assert.equal(syncUnmanaged.reason, 'unmanaged-remote');

  // 5) End-to-end: cloneSharedRepo -> persist room.sharedRepo -> push new main commit -> run AI reads latest file
  const dataDir = path.join(root, 'collab-data');
  const dummySrcWs = path.join(root, 'dummy-src-ws');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(dummySrcWs, { recursive: true });

  const mockCliPath = path.join(root, 'mock-worker.mjs');
  fs.writeFileSync(mockCliPath, `
import fs from 'node:fs';
import path from 'node:path';
const content = fs.existsSync('fresh-from-main.txt') ? fs.readFileSync('fresh-from-main.txt', 'utf8').trim() : 'MISSING';
process.stdout.write('READ_FRESH:' + content + '\\n');
`, 'utf8');

  const route = createCollabRoutes({
    dataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    body: async (req) => {
      const bufs = [];
      for await (const c of req) bufs.push(c);
      const s = Buffer.concat(bufs).toString('utf8');
      return s ? JSON.parse(s) : {};
    },
    json: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });
  const owner = { id: 'firefly', displayName: 'Firefly' };
  const callApi = async (method, urlPath, payload = null) => {
    const req = {
      method,
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () {
        if (payload != null) yield Buffer.from(JSON.stringify(payload), 'utf8');
      },
    };
    const res = {
      writeHead(code) { this.statusCode = code; },
      end(text) { this.payload = JSON.parse(text); },
    };
    assert.equal(await route(req, res, new URL(urlPath, 'http://127.0.0.1'), owner), true);
    return res;
  };

  const templateRoomRes = await callApi('POST', '/api/collab/rooms', {
    workspaceDir: dummySrcWs,
    name: 'SourceTemplateRoom',
    enableReview: false,
    useWorktree: false,
    members: [
      { id: 'coder', name: 'ReaderMock', role: 'lead', kind: 'custom-cli', command: mockCliPath, argsTemplate: '', promptMode: 'stdin', maxRetries: 0 },
    ],
  });
  assert.equal(templateRoomRes.statusCode, 201);

  const e2eDir = path.join(root, 'e2e-cloned-ws');
  const e2eCloneRes = await callApi('POST', '/api/collab/shared-repo/clone', {
    remoteUrl: bareUrl,
    targetDir: e2eDir,
    roomMode: 'new-room',
    roomName: '自动更新测试房',
    copyFromRoomId: templateRoomRes.payload.room.id,
  });
  assert.equal(e2eCloneRes.statusCode, 201);
  const e2eRoomId = e2eCloneRes.payload.room.id;
  assert.equal(e2eCloneRes.payload.room.sharedRepo?.remoteUrl, bareUrl);
  assert.equal(e2eCloneRes.payload.room.autoSyncSharedRepo, true);

  // Push fresh file after clone
  fs.writeFileSync(path.join(seedDir, 'fresh-from-main.txt'), 'auto-synced-secret-42\n', 'utf8');
  execFileSync('git', ['-C', seedDir, 'add', 'fresh-from-main.txt'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'push fresh-from-main'], { windowsHide: true });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'HEAD:main'], { windowsHide: true });

  assert.equal(fs.existsSync(path.join(e2eDir, 'fresh-from-main.txt')), false);

  const runRes = await callApi('POST', `/api/collab/rooms/${e2eRoomId}/run`, {
    prompt: '@ReaderMock 检查目录里最新文件',
  });
  assert.equal(runRes.statusCode, 202);

  let finalRoom = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const snap = await callApi('GET', `/api/collab/rooms/${e2eRoomId}`);
    const rm = snap.payload?.room;
    const msgs = (rm?.messages || []).filter((m) => m.senderId === 'coder');
    if (msgs.length && !rm?.running && msgs[msgs.length - 1].status === 'done') {
      finalRoom = rm;
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(finalRoom, 'E2E room must finish');
  const reply = finalRoom.messages.filter((m) => m.senderId === 'coder').pop();
  assert.match(reply.text, /READ_FRESH:auto-synced-secret-42/);
  assert.ok(
    finalRoom.messages.some((m) => m.type === 'system' && /已自动同步云端最新代码/.test(m.text)),
    'Room should show automatic cloud code sync notice',
  );

  // Toggling autoSyncSharedRepo to false disables pre-run auto-sync cleanly
  const putRes = await callApi('PUT', `/api/collab/rooms/${e2eRoomId}`, { autoSyncSharedRepo: false });
  assert.equal(putRes.statusCode, 200);
  assert.equal(putRes.payload.room.autoSyncSharedRepo, false);
});

test('ensureParentDirExists skips existing Windows drive root without EPERM and handles invalid parents', (t) => {
  if (process.platform === 'win32') {
    const existingRoots = new Set([
      path.parse(os.tmpdir()).root,
      path.parse(process.cwd()).root,
    ].filter(Boolean));
    for (const rootDrive of existingRoots) {
      assert.doesNotThrow(() => ensureParentDirExists(path.join(rootDrive, 'AgentChat-Test-Child')));
    }
    const unused = ['Z', 'Y', 'X', 'W', 'V', 'Q'].find((letter) => !fs.existsSync(`${letter}:\\`));
    if (unused) {
      assert.throws(
        () => ensureParentDirExists(`${unused}:\\AgentChat-Test`),
        (err) => err?.status === 400 && /不存在/.test(err.message),
      );
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-parent-guard-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const nestedTarget = path.join(tmpDir, 'nested', 'sub', 'repo');
  ensureParentDirExists(nestedTarget);
  assert.equal(fs.existsSync(path.join(tmpDir, 'nested', 'sub')), true);

  const regularFile = path.join(tmpDir, 'not-a-dir');
  fs.writeFileSync(regularFile, 'x', 'utf8');
  assert.throws(
    () => ensureParentDirExists(path.join(regularFile, 'repo')),
    (err) => err?.status === 400 && /不是文件夹/.test(err.message),
  );
});

test('工作流删除自动退组 + 组长屏蔽/恢复/移出工作流全链路权限与隔离校验', async (t) => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wf-block-relay-'));
  const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wf-block-local-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wf-block-ws-'));
  t.after(() => {
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const relayHandler = createCollabRelayServer({
    dataDir: relayDir,
    accounts: makeTestAccounts(),
    json: jsonReply,
    body: readJsonBody,
  });
  const srv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const uid = String(req.headers['x-test-uid'] || '');
    const me = uid ? { id: uid, displayName: uid } : null;
    const handled = await relayHandler(req, res, url, me);
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(() => new Promise((r) => srv.server.close(r)));

  const rFetch = (p, uid = 'u1', opts = {}) => fetch(`${srv.baseUrl}${p}`, {
    ...opts,
    headers: { 'x-test-uid': uid, ...(opts.headers || {}) },
  });

  await rFetch('/api/collab-relay/groups', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'grp_blk_1',
      name: '屏蔽测试组',
      workflows: [{ id: 'wf_u1', roomId: 'room_u1', label: '组长工作流', hostUserId: 'u1' }],
    }),
  });
  const inv = await (await rFetch('/api/collab-relay/invites', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetType: 'group', targetId: 'grp_blk_1', targetName: '屏蔽测试组', friendId: 'u2' }),
  })).json();
  await rFetch(`/api/collab-relay/invites/${inv.invite.id}/respond`, 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'accept' }),
  });

  await rFetch('/api/collab-relay/groups/grp_blk_1/workflows', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wf_u2', roomId: 'room_u2', label: '队友误建工作流', hostUserId: 'u2' }),
  });
  await rFetch('/api/collab-relay/groups/grp_blk_1/workflows', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wf_u2_b', roomId: 'room_u2_b', label: '队友正常删房', hostUserId: 'u2' }),
  });

  // 1) 非组长禁止屏蔽
  const nonOwnerBlock = await rFetch('/api/collab-relay/groups/grp_blk_1/workflows/block', 'u2', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_u1', blocked: true }),
  });
  assert.equal(nonOwnerBlock.status, 403);

  // 2) 组长屏蔽 room_u2：从 workflows / shared-repo/status / shared 消失，仅组长可见 blockedWorkflows
  const blockRes = await rFetch('/api/collab-relay/groups/grp_blk_1/workflows/block', 'u1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_u2', blocked: true }),
  });
  assert.equal(blockRes.status, 200);
  const blockJson = await blockRes.json();
  assert.equal(blockJson.blocked, true);
  assert.equal(blockJson.group.workflows.some((w) => w.roomId === 'room_u2'), false);
  assert.equal(blockJson.group.blockedWorkflows.some((w) => w.roomId === 'room_u2'), true);

  const u2Group = await (await rFetch('/api/collab-relay/groups/grp_blk_1', 'u2')).json();
  assert.equal(u2Group.group.workflows.some((w) => w.roomId === 'room_u2'), false);
  assert.deepEqual(u2Group.group.blockedWorkflows, []);

  const stJson = await (await rFetch('/api/collab-relay/groups/grp_blk_1/shared-repo/status', 'u1')).json();
  assert.equal(stJson.workflows.some((w) => w.roomId === 'room_u2'), false);

  const sharedForU1 = await (await rFetch('/api/collab-relay/shared', 'u1')).json();
  assert.equal(sharedForU1.rooms.some((r) => r.roomId === 'room_u2'), false);

  const blockedAction = await rFetch('/api/collab-relay/groups/grp_blk_1/shared-repo/action', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_u2', action: 'status' }),
  });
  assert.equal(blockedAction.status, 403);

  const blockedSync = await rFetch('/api/collab-relay/groups/grp_blk_1/lead-sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowAId: 'room_u1', workflowBId: 'room_u2', goal: 'test' }),
  });
  assert.equal(blockedSync.status, 409);

  // 队友重复上传心跳/注册工作流不会自动解封已被屏蔽项
  const resyncPost = await (await rFetch('/api/collab-relay/groups/grp_blk_1/workflows', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_u2', label: '队友误建工作流', hostUserId: 'u2' }),
  })).json();
  assert.equal(resyncPost.group.workflows.some((w) => w.roomId === 'room_u2'), false);

  // 3) 组长恢复屏蔽 -> 重新回到 workflows
  const unblockJson = await (await rFetch('/api/collab-relay/groups/grp_blk_1/workflows/block', 'u1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_u2', blocked: false }),
  })).json();
  assert.equal(unblockJson.blocked, false);
  assert.equal(unblockJson.group.workflows.some((w) => w.roomId === 'room_u2'), true);
  assert.deepEqual(unblockJson.group.blockedWorkflows, []);

  // 4) DELETE /workflows 权限及移出
  const nonHostDel = await rFetch('/api/collab-relay/groups/grp_blk_1/workflows?id=room_u1', 'u2', { method: 'DELETE' });
  assert.equal(nonHostDel.status, 403);
  const ownerDel = await (await rFetch('/api/collab-relay/groups/grp_blk_1/workflows?id=room_u2', 'u1', { method: 'DELETE' })).json();
  assert.equal(ownerDel.removedRoomId, 'room_u2');
  assert.equal(ownerDel.group.workflows.some((w) => w.roomId === 'room_u2'), false);

  // 5) host/remove-room 同步清理协作组 workflows 列表
  const rmHost = await (await rFetch('/api/collab-relay/host/remove-room', 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_u2_b' }),
  })).json();
  assert.equal(rmHost.removed, true);
  const afterRm = await (await rFetch('/api/collab-relay/groups/grp_blk_1', 'u1')).json();
  assert.equal(afterRm.group.workflows.some((w) => w.roomId === 'room_u2_b'), false);

  // 6) 本地路由：block / unblock 与删除本地房间自动解除分组挂载
  const route = createCollabRoutes({
    dataDir: localDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    body: async (req) => {
      const bufs = [];
      for await (const c of req) bufs.push(c);
      const s = Buffer.concat(bufs).toString('utf8');
      return s ? JSON.parse(s) : {};
    },
    json: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });
  const callApi = async (actor, method, urlPath, payload = null) => {
    const req = {
      method,
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () {
        if (payload != null) yield Buffer.from(JSON.stringify(payload), 'utf8');
      },
    };
    const res = {
      writeHead(code) { this.statusCode = code; },
      end(text) { this.payload = JSON.parse(text); },
    };
    assert.equal(await route(req, res, new URL(urlPath, 'http://127.0.0.1'), actor), true);
    return res;
  };
  const owner = { id: 'u1', displayName: 'U1' };
  const grpLoc = await callApi(owner, 'POST', '/api/collab/groups', { name: '本地小组' });
  assert.equal(grpLoc.statusCode, 201);
  const gid = grpLoc.payload.group.id;

  const r1 = await callApi(owner, 'POST', '/api/collab/rooms', { workspaceDir: wsDir, name: 'LocalW1', groupId: gid });
  const r2 = await callApi(owner, 'POST', '/api/collab/rooms', { workspaceDir: wsDir, name: 'LocalW2', groupId: gid });
  assert.equal(r1.statusCode, 201);
  assert.equal(r2.statusCode, 201);
  const r1Id = r1.payload.room.id;
  const r2Id = r2.payload.room.id;
  await callApi(owner, 'POST', `/api/collab/groups/${gid}/workflows`, { roomId: r1Id, label: 'LocalW1' });
  await callApi(owner, 'POST', `/api/collab/groups/${gid}/workflows`, { roomId: r2Id, label: 'LocalW2' });

  const locBlk = await callApi(owner, 'PUT', `/api/collab/groups/${gid}/workflows/block`, { roomId: r2Id, blocked: true });
  assert.equal(locBlk.statusCode, 200);
  assert.equal(locBlk.payload.group.workflows.some((w) => w.roomId === r2Id), false);
  assert.equal(locBlk.payload.group.blockedWorkflows.some((w) => w.roomId === r2Id), true);

  const locUnblk = await callApi(owner, 'PUT', `/api/collab/groups/${gid}/workflows/block`, { roomId: r2Id, blocked: false });
  assert.equal(locUnblk.statusCode, 200);
  assert.equal(locUnblk.payload.group.workflows.some((w) => w.roomId === r2Id), true);

  const delR1 = await callApi(owner, 'DELETE', `/api/collab/rooms/${r1Id}`);
  assert.equal(delR1.statusCode, 200);
  const afterDelLoc = await callApi(owner, 'GET', `/api/collab/groups/${gid}`);
  assert.equal(afterDelLoc.payload.group.workflows.some((w) => w.roomId === r1Id), false);
});

test('中继性能优化：message-delta 合并、磁盘跳过 events 紧凑持久化、tail 切片与 sinceVersion/sinceSeq 跳过', async (t) => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-relay-perf-'));
  t.after(() => fs.rmSync(relayDir, { recursive: true, force: true }));

  const relayHandler = createCollabRelayServer({
    dataDir: relayDir,
    accounts: makeTestAccounts(),
    json: jsonReply,
    body: readJsonBody,
  });
  const srv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const uid = String(req.headers['x-test-uid'] || '');
    const me = uid ? { id: uid, displayName: uid } : null;
    const handled = await relayHandler(req, res, url, me);
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(() => new Promise((r) => srv.server.close(r)));

  const rFetch = (p, uid = 'u1', opts = {}) => fetch(`${srv.baseUrl}${p}`, {
    ...opts,
    headers: { 'x-test-uid': uid, ...(opts.headers || {}) },
  });

  const msgs = [1, 2, 3, 4, 5].map((n) => ({
    id: `m_${n}`,
    type: n % 2 === 1 ? 'user' : 'agent',
    senderName: n % 2 === 1 ? 'U1' : 'Claude',
    text: `第 ${n} 条历史消息 ${'x'.repeat(200)}`,
    status: 'done',
    at: 1000 + n,
  }));

  const syncRes = await (await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_perf_1',
      hostSessionId: 'hs_perf',
      snapshotVersion: 7,
      snapshot: { id: 'room_perf_1', name: '性能压测房', running: true, messages: msgs },
      events: [
        { event: 'message-delta', payload: { id: 'm_2', text: 'chunk-1', status: 'streaming' } },
        { event: 'message-delta', payload: { id: 'm_2', text: 'chunk-2', status: 'streaming' } },
        { event: 'message-delta', payload: { id: 'm_2', text: 'chunk-3-latest', status: 'streaming' } },
        { event: 'message-delta', payload: { id: 'm_4', text: 'other-latest', status: 'done' } },
      ],
    }),
  })).json();
  assert.equal(syncRes.ok, true);
  const latestSeq = syncRes.latestSeq;
  assert.equal(syncRes.latestSeq, 4);

  // 触发同步写盘（组创建会立即调用 save()）
  await rFetch('/api/collab-relay/groups', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'grp_perf_1', name: 'G', workflows: [] }),
  });
  const rawDisk = fs.readFileSync(path.join(relayDir, 'collab-relay-meta.json'), 'utf8');
  assert.equal(rawDisk.includes('\n  "sharedRooms"'), false, '持久化应使用紧凑 JSON');
  const parsedDisk = JSON.parse(rawDisk);
  assert.equal(parsedDisk.sharedRooms.room_perf_1.events, undefined, '持久化不应落盘历史 events 缓冲');
  assert.equal(parsedDisk.sharedRooms.room_perf_1.snapshotVersion, 7);

  // 1) tail 切片校验
  const tailSnap = await (await rFetch('/api/collab-relay/rooms/room_perf_1/snapshot?tail=2', 'u1')).json();
  assert.equal(tailSnap.ok, true);
  assert.equal(tailSnap.room.messages.length, 2);
  assert.equal(tailSnap.room.totalMessages, 5);
  assert.equal(tailSnap.room.messagesTruncated, true);
  assert.deepEqual(tailSnap.room.messages.map((m) => m.id), ['m_4', 'm_5']);
  assert.equal(tailSnap.meta.snapshotVersion, 7);

  // 2) sinceVersion + sinceSeq 命中未变化快速短路
  const unchSnap = await (await rFetch(`/api/collab-relay/rooms/room_perf_1/snapshot?tail=2&sinceVersion=7&sinceSeq=${latestSeq}`, 'u1')).json();
  assert.equal(unchSnap.ok, true);
  assert.equal(unchSnap.unchanged, true);
  assert.equal(unchSnap.room, undefined);

  // 3) sinceSeq 落后时必须返回完整 room
  const staleSnap = await (await rFetch(`/api/collab-relay/rooms/room_perf_1/snapshot?tail=2&sinceVersion=7&sinceSeq=${latestSeq - 1}`, 'u1')).json();
  assert.equal(staleSnap.ok, true);
  assert.equal(staleSnap.unchanged, undefined);
  assert.equal(staleSnap.room.messages.length, 2);

  // 4) 验证 SSE 重放仅剩合并后的最新 delta
  const sseResp = await rFetch('/api/collab-relay/rooms/room_perf_1/events?afterSeq=0', 'u1', {
    signal: AbortSignal.timeout(1500),
  });
  const reader = sseResp.body.getReader();
  let sseText = '';
  for (let i = 0; i < 4; i += 1) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    sseText += Buffer.from(value).toString('utf8');
    if (sseText.includes('other-latest')) break;
  }
  reader.cancel().catch(() => {});
  assert.equal(sseText.includes('chunk-1'), false, '旧的 m_2 delta 应已被合并剔除');
  assert.equal(sseText.includes('chunk-2'), false, '旧的 m_2 delta 应已被合并剔除');
  assert.equal(sseText.includes('chunk-3-latest'), true);
  assert.equal(sseText.includes('other-latest'), true);
});

test('远程附件加速：内存 LRU 缓存 + 304 ETag + 并发合并 + 活跃浏览主动预热 + 前端骨架与 Cache API', async (t) => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-relay-fastatt-'));
  const hostAttDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-host-fastfiles-'));
  t.after(() => {
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(hostAttDir, { recursive: true, force: true });
  });

  const handler = createCollabRelayServer({
    dataDir: relayDir,
    accounts: makeTestAccounts(),
    json: jsonReply,
    body: readJsonBody,
  });
  const srv = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const authHdr = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const uid = String(req.headers['x-test-uid'] || (authHdr === 'tok-u1' ? 'u1' : '') || '');
    const me = uid ? { id: uid, displayName: uid } : null;
    const handled = await handler(req, res, url, me);
    if (!handled) jsonReply(res, 404, { ok: false, error: 'not found' });
  });
  t.after(async () => {
    srv.server.closeAllConnections?.();
    await new Promise((r) => srv.server.close(r));
  });

  const rFetch = (p, uid = 'u1', opts = {}) => fetch(`${srv.baseUrl}${p}`, {
    signal: AbortSignal.timeout(5000),
    ...opts,
    headers: { ...(uid ? { 'x-test-uid': uid } : {}), ...(opts.headers || {}) },
  });

  const img1Id = 'a_aaaaaaaaaaaaaaaaaaaaaaaa';
  const img2Id = 'a_bbbbbbbbbbbbbbbbbbbbbbbb';
  const img3Id = 'a_cccccccccccccccccccccccc';
  const img1Buf = Buffer.alloc(64 * 1024, 0x41);
  const img2Buf = Buffer.alloc(48 * 1024, 0x42);
  const img3Buf = Buffer.alloc(32 * 1024, 0x43);
  fs.writeFileSync(path.join(hostAttDir, img1Id), img1Buf);
  fs.writeFileSync(path.join(hostAttDir, img2Id), img2Buf);
  fs.writeFileSync(path.join(hostAttDir, img3Id), img3Buf);

  const metaById = {
    [img1Id]: { id: img1Id, name: 'shot1.png', mime: 'image/png', size: img1Buf.length, produced: true },
    [img2Id]: { id: img2Id, name: 'shot2.png', mime: 'image/png', size: img2Buf.length, produced: true },
    [img3Id]: { id: img3Id, name: 'shot3.png', mime: 'image/png', size: img3Buf.length, produced: true },
  };
  const pullCounts = new Map();

  let readyResolve;
  const readyP = new Promise((r) => { readyResolve = r; });
  const bridge = createCollabRelayBridge({
    relayBaseUrl: srv.baseUrl,
    getAuthToken: () => 'tok-u1',
    hostUserId: 'u1',
    getSharedRoomIds: () => ['room_fast_1'],
    onConnected: () => readyResolve(),
    resolveAttachmentFile: async (payload) => {
      pullCounts.set(payload.attachmentId, (pullCounts.get(payload.attachmentId) || 0) + 1);
      await new Promise((r) => setTimeout(r, 80));
      const rec = metaById[payload.attachmentId];
      if (!rec) return { error: '未找到附件', status: 404 };
      return { filePath: path.join(hostAttDir, rec.id), mime: rec.mime, name: rec.name, size: rec.size };
    },
  });
  t.after(() => bridge.stop());
  bridge.start();
  await readyP;

  await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_fast_1',
      snapshot: {
        id: 'room_fast_1',
        name: '附件加速测试室',
        messages: [{ id: 'm1', senderName: '主控', text: '截图', attachments: [metaById[img1Id], metaById[img2Id]] }],
      },
    }),
  });
  const invRes = await (await rFetch('/api/collab-relay/invites', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_fast_1', roomName: '附件加速测试室', friendId: 'u2' }),
  })).json();
  await rFetch(`/api/collab-relay/invites/${invRes.invite.id}/respond`, 'u2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept: true }),
  });

  // 1) 首拉 miss -> 再拉直出内存 hit + 304 ETag，机主只读一次
  const r1 = await rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img1Id}`, 'u2');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-relay-cache'), 'miss');
  assert.equal(r1.headers.get('etag'), `"${img1Id}"`);
  assert.equal(Buffer.compare(Buffer.from(await r1.arrayBuffer()), img1Buf), 0);

  const r2 = await rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img1Id}`, 'u2');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-relay-cache'), 'hit');
  assert.equal(Buffer.compare(Buffer.from(await r2.arrayBuffer()), img1Buf), 0);

  const r304 = await rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img1Id}`, 'u2', {
    headers: { 'if-none-match': `"${img1Id}"` },
  });
  assert.equal(r304.status, 304);
  assert.equal(pullCounts.get(img1Id), 1);

  // 未授权用户即便命中缓存也不能绕过鉴权
  assert.equal((await rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img1Id}`, 'u3')).status, 404);

  // 2) 并发重复拉取合并成单次机主上传
  const [c1, c2] = await Promise.all([
    rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img2Id}`, 'u2'),
    rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img2Id}`, 'u2'),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await c1.arrayBuffer()), img2Buf), 0);
  assert.equal(Buffer.compare(Buffer.from(await c2.arrayBuffer()), img2Buf), 0);
  assert.equal(pullCounts.get(img2Id), 1);

  // 3) 活跃浏览器连接 SSE 时，host/sync 新消息图片自动后台预热进内存缓存
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseResp = await rFetch('/api/collab-relay/rooms/room_fast_1/events?afterSeq=0', 'u2', { signal: sseAbort.signal });
  const sseReader = sseResp.body.getReader();
  await sseReader.read();

  await rFetch('/api/collab-relay/host/sync', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId: 'room_fast_1',
      events: [
        { event: 'message', payload: { id: 'm2', senderName: '主控', type: 'agent', status: 'done', attachments: [metaById[img3Id]] } },
      ],
    }),
  });
  for (let i = 0; i < 20 && (pullCounts.get(img3Id) || 0) < 1; i += 1) {
    await new Promise((r) => setTimeout(r, 40));
  }
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(pullCounts.get(img3Id), 1);

  const preHit = await rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img3Id}`, 'u2');
  assert.equal(preHit.status, 200);
  assert.equal(preHit.headers.get('x-relay-cache'), 'hit');
  assert.equal(Buffer.compare(Buffer.from(await preHit.arrayBuffer()), img3Buf), 0);
  assert.equal(pullCounts.get(img3Id), 1);

  sseReader.cancel().catch(() => {});
  sseAbort.abort();

  // 4) 房间销毁时自动清理内存缓存
  const rmRes = await (await rFetch('/api/collab-relay/host/remove-room', 'u1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room_fast_1' }),
  })).json();
  assert.equal(rmRes.ok, true);
  assert.equal((await rFetch(`/api/collab-relay/rooms/room_fast_1/attachment?id=${img1Id}`, 'u2')).status, 404);

  // 5) 前端骨架占位、Cache API 持久化、增量跳过重绘与失败重试断言
  const uiSrc = fs.readFileSync(new URL('../platform-ui/collab-studio.js', import.meta.url), 'utf8');
  assert.match(uiSrc, /collab-msg-att-skeleton/);
  assert.match(uiSrc, /agentchat-collab-att-v1/);
  assert.match(uiSrc, /attWrap\.dataset\.attSig !== nextAttSig/);
  assert.match(uiSrc, /collab-msg-att-retry/);
});
