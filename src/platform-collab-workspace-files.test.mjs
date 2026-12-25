import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  canCoCommanderReadWorkspace,
  resolveSafeWorkspaceBrowseDir,
  resolveSafeWorkspaceReadTarget,
  validateWorkspaceBrowseDir,
} from './platform-collab-security.js';
import { createCollabRelayServer } from './platform-collab-relay.js';
import { createCollabRoutes } from './platform-collab.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createJsonBodyReader() {
  return async (req, maxBytes = 4 * 1024 * 1024) => {
    const chunks = [];
    let total = 0;
    for await (const c of req) {
      total += c.length;
      if (total > maxBytes) throw new Error('Body too large');
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  };
}

function sendJson(res, status, val) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(val));
}

test('#71 读取授权策略校验：机主(含只读房间)恒允许，副指挥默认拒绝、按人覆盖、全室授权与暂停拦截', () => {
  const baseRoom = {
    id: 'r_read_1',
    hostUserId: 'u_host',
    permissionMode: 'workspace',
    coDefaultPermissionMode: 'workspace',
    allowCoWorkspaceRead: false,
    pauseCoCommanders: false,
    collaborators: [
      { userId: 'u_friend', displayName: 'wei_feng', status: 'active' },
      { userId: 'u_paused', displayName: 'paused', status: 'paused', allowWorkspaceRead: true },
      { userId: 'u_vip', displayName: 'vip', status: 'active', allowWorkspaceRead: true },
      { userId: 'u_deny', displayName: 'deny', status: 'active', allowWorkspaceRead: false },
    ],
  };

  // Host (local desktop or owner phone) always allowed, even on readonly room
  assert.equal(canCoCommanderReadWorkspace(baseRoom, 'u_host').allowed, true);
  assert.equal(canCoCommanderReadWorkspace({ ...baseRoom, permissionMode: 'readonly' }, 'u_host', { isHost: true }).allowed, true);

  // Untrusted co-commander denied by default
  const defRes = canCoCommanderReadWorkspace(baseRoom, 'u_friend');
  assert.equal(defRes.allowed, false);
  assert.equal(defRes.status, 403);
  assert.equal(defRes.code, 'READ_NOT_AUTHORIZED');

  // Per-collaborator allowWorkspaceRead: true overrides room false (even in readonly tier)
  assert.equal(canCoCommanderReadWorkspace({ ...baseRoom, permissionMode: 'readonly' }, 'u_vip').allowed, true);

  // Room-level allow enables u_friend, while per-collaborator false still denies u_deny
  const enabledRoom = { ...baseRoom, allowCoWorkspaceRead: true };
  assert.equal(canCoCommanderReadWorkspace(enabledRoom, 'u_friend').allowed, true);
  assert.equal(canCoCommanderReadWorkspace(enabledRoom, 'u_deny').code, 'READ_NOT_AUTHORIZED');

  // Paused collaborator or global pause denied
  assert.equal(canCoCommanderReadWorkspace(enabledRoom, 'u_paused').code, 'COLLABORATOR_PAUSED');
  assert.equal(canCoCommanderReadWorkspace({ ...enabledRoom, pauseCoCommanders: true }, 'u_friend').code, 'CO_PAUSED');
});

test('#71 目录浏览与文件读取文件系统安全校验：防穿越、防敏感文件/.git、防符号链接逃逸', (t) => {
  const wsDir = makeTempDir('ac-ws-read-sec-');
  const outsideDir = makeTempDir('ac-ws-read-out-');
  t.after(() => {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(wsDir, 'src', 'utils'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'utils', 'helper.js'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=123\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'secrets.json'), '{"k":"v"}', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.git', 'config'), '[core]', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'secret-outside', 'utf8');

  const badDirs = ['../outside', 'src/../../etc', '/etc', 'C:\\Windows', '\\\\server\\share', '.git', '.ssh', 'docs/.env.local', 'CON'];
  for (const d of badDirs) {
    assert.equal(validateWorkspaceBrowseDir(d).ok, false, `应拦截非法目录: ${d}`);
  }
  assert.equal(validateWorkspaceBrowseDir('').ok, true);
  assert.equal(validateWorkspaceBrowseDir('src/utils').relDir, 'src/utils');
  assert.equal(resolveSafeWorkspaceBrowseDir(wsDir, 'src/utils').ok, true);

  const okRead = resolveSafeWorkspaceReadTarget(wsDir, { relPath: 'src/utils/helper.js' });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.relPath, 'src/utils/helper.js');

  for (const badFile of ['.env', 'secrets.json', '.git/config', '../outside.txt', '.collab-worktrees/a.js']) {
    assert.equal(resolveSafeWorkspaceReadTarget(wsDir, { relPath: badFile }).ok, false, `应拦截敏感/越界读取: ${badFile}`);
  }

  let dirLinkOk = false;
  try {
    fs.symlinkSync(outsideDir, path.join(wsDir, 'sym-out'), process.platform === 'win32' ? 'junction' : 'dir');
    dirLinkOk = true;
  } catch {}
  if (dirLinkOk) {
    const res = resolveSafeWorkspaceBrowseDir(wsDir, 'sym-out');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    const resFile = resolveSafeWorkspaceReadTarget(wsDir, { relPath: 'sym-out/outside.txt' });
    assert.equal(resFile.ok, false);
    assert.equal(resFile.status, 403);
  }

  let fileLinkOk = false;
  try {
    fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(wsDir, 'src', 'sym-secret.txt'), 'file');
    fileLinkOk = true;
  } catch {}
  if (fileLinkOk) {
    const resSym = resolveSafeWorkspaceReadTarget(wsDir, { relPath: 'src/sym-secret.txt' });
    assert.equal(resSym.ok, false);
    assert.equal(resSym.status, 403);
    assert.equal(resSym.code, 'SYMLINK_FORBIDDEN');
  }
});

test('#70/#71 端到端中继：远程机主完整读写上传改权、受信任副指挥读取脱敏/下载/上传/重跑、未信任拦截与实时收回', async (t) => {
  const relayDataDir = makeTempDir('ac-wfiles-relay-');
  const hostDataDir = makeTempDir('ac-wfiles-host-');
  const wsDir = makeTempDir('ac-wfiles-ws-');
  const outsideDir = makeTempDir('ac-wfiles-out-');

  // Local mock OpenAI server for retry-task verification
  const mockAiServer = http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    if (req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'retry completed' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => mockAiServer.listen(0, '127.0.0.1', r));
  const aiBaseUrl = `http://127.0.0.1:${mockAiServer.address().port}/v1`;

  // Populate workspace files including sensitive ones & symlinks that must be hidden/blocked
  fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'docs', 'config-sample.txt'), 'endpoint=https://example.com\napiKey: sk-1234567890abcdefghijklmnop\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'docs', 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  fs.writeFileSync(path.join(wsDir, 'docs', 'poc.svg'), '<svg><script>alert(1)</script></svg>', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.env'), 'TOP_SECRET=do_not_leak', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'secrets.json'), '{"k":"secret"}', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'nope', 'utf8');
  try { fs.symlinkSync(outsideDir, path.join(wsDir, 'sym-out-dir'), process.platform === 'win32' ? 'junction' : 'dir'); } catch {}
  try { fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(wsDir, 'sym-out.txt'), 'file'); } catch {}

  const roomId = 'room_wf_e2e';
  const preCollabDir = path.join(hostDataDir, 'collab');
  fs.mkdirSync(preCollabDir, { recursive: true });
  fs.writeFileSync(path.join(preCollabDir, 'rooms.json'), JSON.stringify([
    {
      id: roomId,
      name: 'TrustedE2ERoom',
      ownerId: 'u_host',
      hostUserId: 'u_host',
      workspaceDir: wsDir,
      mode: 'orchestrated',
      permissionMode: 'workspace',
      coDefaultPermissionMode: 'workspace',
      allowCoWorkspaceUpload: false,
      allowCoWorkspaceRead: false,
      pauseCoCommanders: false,
      members: [
        { id: 'm1', name: 'Worker1', role: 'worker', kind: 'http-openai', baseUrl: aiBaseUrl, model: 'mock-m1', enabled: true },
        { id: 'm_agy', name: 'Agy1', role: 'worker', kind: 'agy-cli', model: 'gemini', enabled: true },
      ],
      collaborators: [
        { userId: 'u_friend', displayName: 'wei_feng', role: 'co-commander', status: 'active' },
      ],
      tasks: [
        { id: 'task_1', title: 'Mock Task', status: 'error', assigneeId: 'm1', assigneeName: 'Worker1', instruction: 'ping' },
        { id: 'task_agy', title: 'Agy Task', status: 'error', assigneeId: 'm_agy', assigneeName: 'Agy1', instruction: 'agy' },
      ],
      commandQueue: [
        { id: 'q_other', userId: 'u_friend', displayName: 'wei_feng', role: 'co-commander', prompt: 'first' },
        { id: 'q_second', userId: 'u_friend', displayName: 'wei_feng', role: 'co-commander', prompt: 'second' },
      ],
      messages: [],
      checkpoints: [],
      schedules: [],
      sharedArtifacts: [],
    },
  ]), 'utf8');

  const tokens = {
    tok_host: { id: 'u_host', displayName: '机主老王' },
    tok_friend: { id: 'u_friend', displayName: 'wei_feng' },
  };
  const relayRoutes = createCollabRelayServer({
    dataDir: relayDataDir,
    accounts: {
      accounts: [
        { id: 'u_host', displayName: '机主老王' },
        { id: 'u_friend', displayName: 'wei_feng' },
      ],
      canPrivate: () => true,
    },
    json: sendJson,
    body: createJsonBodyReader(),
    heartbeatTimeoutMs: 10000,
    maxWorkspaceUploadBytes: 64 * 1024,
  });
  const hostRoutes = createCollabRoutes({
    dataDir: hostDataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    json: sendJson,
    body: createJsonBodyReader(),
    maxWorkspaceUploadBytes: 64 * 1024,
  });

  const relayServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    if (await relayRoutes(req, res, url, tokens[auth] || null)) return;
    res.writeHead(404);
    res.end('not found');
  });
  const hostServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    if (await hostRoutes(req, res, url, tokens[auth] || tokens.tok_host)) return;
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => relayServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const relayUrl = `http://127.0.0.1:${relayServer.address().port}`;
  const hostUrl = `http://127.0.0.1:${hostServer.address().port}`;

  t.after(async () => {
    await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${hostUrl}/api/collab/relay-config`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).catch(() => {});
    relayServer.close();
    relayServer.closeAllConnections?.();
    hostServer.close();
    hostServer.closeAllConnections?.();
    mockAiServer.close();
    mockAiServer.closeAllConnections?.();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(relayDataDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(hostDataDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(wsDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
  });

  // Pre-warm host harnesses once + connect relay bridge + push room snapshot
  await fetch(`${hostUrl}/api/collab/harnesses`, {
    headers: { authorization: 'Bearer tok_host' },
  }).catch(() => {});
  await fetch(`${hostUrl}/api/collab/relay-config`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, relayBaseUrl: relayUrl, authToken: 'tok_host', hostUserId: 'u_host' }),
  });
  await new Promise((r) => setTimeout(r, 250));
  await fetch(`${hostUrl}/api/collab/rooms/${roomId}/sync-relay`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: '{}',
  });
  await new Promise((r) => setTimeout(r, 150));

  // 1) Remote owner (phone) can browse, preview unredacted non-sensitive text, download binary, upload, and set permission/mode
  const hostListResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-files?dir=docs`, {
    headers: { authorization: 'Bearer tok_host' },
  });
  assert.equal(hostListResp.status, 200);
  const hostListJson = await hostListResp.json();
  assert.equal(hostListJson.ok, true);
  assert.ok(hostListJson.entries.some((e) => e.name === 'config-sample.txt'));

  const hostPvResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-file?path=${encodeURIComponent('docs/config-sample.txt')}&mode=preview`, {
    headers: { authorization: 'Bearer tok_host' },
  }).then((r) => r.json());
  assert.equal(hostPvResp.ok, true);
  assert.match(hostPvResp.file.content, /sk-1234567890abcdefghijklmnop/);

  // Sensitive .env is STILL blocked even for owner
  const hostEnvResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-file?path=.env&mode=preview`, {
    headers: { authorization: 'Bearer tok_host' },
  });
  assert.equal(hostEnvResp.status, 403);

  // Remote owner uploads a file directly to host workspace via relay
  const hostUpResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_host',
      'content-type': 'text/plain',
      'x-upload-name': 'phone-note.txt',
      'x-upload-dir': 'docs',
    },
    body: Buffer.from('from owner phone', 'utf8'),
  });
  assert.equal(hostUpResp.status, 201);
  assert.equal(fs.readFileSync(path.join(wsDir, 'docs', 'phone-note.txt'), 'utf8'), 'from owner phone');

  // Remote owner updates permission/mode while room is idle
  const setPermResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'set-permission', permissionMode: 'full' }),
  });
  assert.equal(setPermResp.status, 200);
  assert.equal((await setPermResp.json()).permissionMode, 'full');

  const setModeResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'set-mode', mode: 'parallel-synth' }),
  });
  assert.equal(setModeResp.status, 200);
  assert.equal((await setModeResp.json()).mode, 'parallel-synth');

  // 2) Untrusted co-commander is blocked on workspace-files, workspace-file, and owner-only set-permission / set-mode
  const coDeniedList = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-files`, {
    headers: { authorization: 'Bearer tok_friend' },
  });
  assert.equal(coDeniedList.status, 403);
  assert.equal((await coDeniedList.json()).code, 'READ_NOT_AUTHORIZED');

  const coDeniedRead = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-file?path=docs/config-sample.txt&mode=preview`, {
    headers: { authorization: 'Bearer tok_friend' },
  });
  assert.equal(coDeniedRead.status, 403);

  const coDeniedPerm = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'set-permission', permissionMode: 'workspace' }),
  });
  assert.equal(coDeniedPerm.status, 403);
  assert.equal((await coDeniedPerm.json()).code, 'OWNER_ONLY');

  // 3) Host grants trust (full + allowWorkspaceRead + allowWorkspaceUpload) to u_friend
  const grantResp = await fetch(`${hostUrl}/api/collab/rooms/${roomId}/collaborators`, {
    method: 'PUT',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: 'u_friend',
      permissionMode: 'full',
      allowWorkspaceRead: true,
      allowWorkspaceUpload: true,
    }),
  });
  assert.equal(grantResp.status, 200);
  await new Promise((r) => setTimeout(r, 200));

  // Co-commander root list excludes .env, secrets.json, .git, and symlinks
  const coRoot = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-files`, {
    headers: { authorization: 'Bearer tok_friend' },
  }).then((r) => r.json());
  assert.equal(coRoot.ok, true);
  const rootNames = new Set(coRoot.entries.map((e) => e.name));
  assert.equal(rootNames.has('docs'), true);
  assert.equal(rootNames.has('.env'), false);
  assert.equal(rootNames.has('secrets.json'), false);
  assert.equal(rootNames.has('.git'), false);
  assert.equal(rootNames.has('sym-out-dir'), false);
  assert.equal(rootNames.has('sym-out.txt'), false);

  // Co-commander text preview MUST redact sk- keys!
  const coPv = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-file?path=${encodeURIComponent('docs/config-sample.txt')}&mode=preview`, {
    headers: { authorization: 'Bearer tok_friend' },
  }).then((r) => r.json());
  assert.equal(coPv.ok, true);
  assert.equal(coPv.file.content.includes('sk-1234567890abcdefghijklmnop'), false);
  assert.match(coPv.file.content, /\[已脱敏\]/);

  // Binary PNG with inline=1 gets inline, while SVG with inline=1 MUST stay attachment
  const pngDl = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-file?path=${encodeURIComponent('docs/chart.png')}&mode=download&inline=1`, {
    headers: { authorization: 'Bearer tok_friend' },
  });
  assert.equal(pngDl.status, 200);
  assert.match(String(pngDl.headers.get('content-disposition') || ''), /^inline;/);
  assert.deepEqual(Buffer.from(await pngDl.arrayBuffer()), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  const svgDl = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-file?path=${encodeURIComponent('docs/poc.svg')}&mode=download&inline=1`, {
    headers: { authorization: 'Bearer tok_friend' },
  });
  assert.equal(svgDl.status, 200);
  assert.match(String(svgDl.headers.get('content-disposition') || ''), /^attachment;/);
  await svgDl.arrayBuffer();

  // Co-commander upload via relay lands directly in host workspace
  const coUpResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'application/octet-stream',
      'x-upload-name': encodeURIComponent('co-spec.md'),
      'x-upload-dir': encodeURIComponent('docs'),
    },
    body: Buffer.from('# Trusted Co-Commander Spec', 'utf8'),
  });
  assert.equal(coUpResp.status, 201);
  assert.equal(fs.readFileSync(path.join(wsDir, 'docs', 'co-spec.md'), 'utf8'), '# Trusted Co-Commander Spec');

  // Verify zero uploaded/downloaded files touched relayDataDir
  const relayEntries = fs.readdirSync(relayDataDir);
  assert.equal(relayEntries.some((f) => /co-spec|phone-note|chart|config-sample/.test(f)), false);

  // Co-commander retry-task blocked for Agy (AGY_OWNER_ONLY) but succeeds for non-Agy task
  const agyRetry = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry-task', taskId: 'task_agy' }),
  });
  assert.equal(agyRetry.status, 403);
  assert.equal((await agyRetry.json()).code, 'AGY_OWNER_ONLY');

  // While running or after retry-task completes, stop cleanly and also test remote owner promote
  const okRetry = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry-task', taskId: 'task_1' }),
  });
  assert.equal(okRetry.status, 200);
  const okRetryJson = await okRetry.json();
  assert.equal(okRetryJson.ok, true);
  assert.ok(okRetryJson.runId);
  await new Promise((r) => setTimeout(r, 300));

  const promoteResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/queue`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ queueId: 'q_second', op: 'promote' }),
  });
  assert.equal(promoteResp.status, 200);
  const promoteJson = await promoteResp.json();
  assert.equal(promoteJson.ok, true);
  assert.equal(promoteJson.commandQueue?.[0]?.id, 'q_second');

  await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/control`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'stop' }),
  });
  await new Promise((r) => setTimeout(r, 150));

  // 4) Host revokes read + downgrades to readonly -> read blocked immediately
  await fetch(`${hostUrl}/api/collab/rooms/${roomId}/collaborators`, {
    method: 'PUT',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ userId: 'u_friend', permissionMode: 'readonly', allowWorkspaceRead: false, allowWorkspaceUpload: false }),
  });
  await new Promise((r) => setTimeout(r, 200));

  const revokedRead = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-files`, {
    headers: { authorization: 'Bearer tok_friend' },
  });
  assert.equal(revokedRead.status, 403);
  assert.equal((await revokedRead.json()).code, 'READ_NOT_AUTHORIZED');
});

test('#70/#71 前端角色分离、信任授权 UI 与工作区文件弹层静态与 VM 校验', () => {
  const uiPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'platform-ui', 'collab-studio.js');
  const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'platform-ui', 'collab-studio.css');
  const src = fs.readFileSync(uiPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');

  assert.equal(/window\.prompt\s*\(/.test(src), false, 'collab-studio.js 禁止使用 window.prompt');
  assert.match(src, /function openWorkspaceFilesModal\(/);
  assert.match(src, /id="collab-ws-files-btn"/);
  assert.match(src, /id="ci-allow-ws-read"/);
  assert.match(src, /id="ci-allow-ws-upload"/);
  assert.match(src, /data-col-trust=/);
  assert.match(src, /attachBtn\.hidden = !r \|\| isCoCommanderPaused\(r\)/);
  assert.match(css, /\.collab-ws-modal\s*\{/);
  assert.match(css, /\.collab-trust-pill\s*\{/);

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
  assert.ok(t, '__collabSyncTest exported');

  const remoteOwnerRoom = {
    id: 'r1',
    isRemote: true,
    viewerRole: 'owner',
    viewerUserId: 'u_host',
    workspaceDir: 'D:\\ws',
    permissionMode: 'readonly',
    allowCoWorkspaceRead: false,
    allowCoWorkspaceUpload: false,
    collaborators: [],
  };
  assert.equal(t.isRemoteOwnerView(remoteOwnerRoom), true);
  assert.equal(t.isCoCommanderView(remoteOwnerRoom), false);
  assert.equal(t.canViewerReadWorkspace(remoteOwnerRoom), true);
  assert.equal(t.canViewerUploadWorkspace(remoteOwnerRoom), false, 'readonly 房间即使机主也禁止写入工作区');
  assert.equal(t.canViewerUploadWorkspace({ ...remoteOwnerRoom, permissionMode: 'workspace' }), true);

  const untrustedCoRoom = {
    id: 'r2',
    isRemote: true,
    viewerRole: 'co-commander',
    viewerUserId: 'u_friend',
    workspaceDir: 'D:\\ws',
    permissionMode: 'full',
    coDefaultPermissionMode: 'workspace',
    allowCoWorkspaceRead: false,
    allowCoWorkspaceUpload: false,
    collaborators: [{ userId: 'u_friend', status: 'active' }],
  };
  assert.equal(t.isCoCommanderView(untrustedCoRoom), true);
  assert.equal(t.getEffectiveViewerPermission(untrustedCoRoom), 'workspace');
  assert.equal(t.canViewerReadWorkspace(untrustedCoRoom), false);
  assert.equal(t.canViewerUploadWorkspace(untrustedCoRoom), false);

  const trustedCoRoom = {
    ...untrustedCoRoom,
    collaborators: [{ userId: 'u_friend', status: 'active', permissionMode: 'full', allowWorkspaceRead: true, allowWorkspaceUpload: true }],
  };
  assert.equal(t.getEffectiveViewerPermission(trustedCoRoom), 'full');
  assert.equal(t.canViewerReadWorkspace(trustedCoRoom), true);
  assert.equal(t.canViewerUploadWorkspace(trustedCoRoom), true);

  const pausedCoRoom = { ...trustedCoRoom, pauseCoCommanders: true };
  assert.equal(t.isCoCommanderPaused(pausedCoRoom), true);
  assert.equal(t.canViewerReadWorkspace(pausedCoRoom), false);
  assert.equal(t.canViewerUploadWorkspace(pausedCoRoom), false);
});
