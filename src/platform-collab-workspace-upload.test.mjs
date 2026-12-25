import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  canCoCommanderUploadToWorkspace,
  resolveSafeWorkspaceUploadTarget,
  validateWorkspaceUploadRelPath,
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

test('#67 权限策略校验：默认拒绝、机主授权、个人覆盖、只读禁写与暂停拦截', () => {
  const baseRoom = {
    id: 'r1',
    hostUserId: 'u_host',
    permissionMode: 'workspace',
    coDefaultPermissionMode: 'workspace',
    allowCoWorkspaceUpload: false,
    pauseCoCommanders: false,
    collaborators: [
      { userId: 'u_friend', displayName: 'zhou', status: 'active' },
      { userId: 'u_paused', displayName: 'paused', status: 'paused' },
      { userId: 'u_ro', displayName: 'ro', status: 'active', permissionMode: 'readonly', allowWorkspaceUpload: true },
      { userId: 'u_allow', displayName: 'vip', status: 'active', allowWorkspaceUpload: true },
      { userId: 'u_deny', displayName: 'deny', status: 'active', allowWorkspaceUpload: false },
    ],
  };

  // Default disabled
  assert.equal(canCoCommanderUploadToWorkspace(baseRoom, 'u_friend').allowed, false);
  assert.equal(canCoCommanderUploadToWorkspace(baseRoom, 'u_friend').code, 'UPLOAD_NOT_AUTHORIZED');

  // Per-collaborator allow overrides room false
  assert.equal(canCoCommanderUploadToWorkspace(baseRoom, 'u_allow').allowed, true);

  // Readonly collaborator ALWAYS denied even if allowWorkspaceUpload: true
  const roRes = canCoCommanderUploadToWorkspace(baseRoom, 'u_ro');
  assert.equal(roRes.allowed, false);
  assert.equal(roRes.code, 'READONLY_FORBIDDEN');

  // Room-level allow enables u_friend, while u_deny individual false still denies
  const enabledRoom = { ...baseRoom, allowCoWorkspaceUpload: true };
  assert.equal(canCoCommanderUploadToWorkspace(enabledRoom, 'u_friend').allowed, true);
  assert.equal(canCoCommanderUploadToWorkspace(enabledRoom, 'u_deny').allowed, false);
  assert.equal(canCoCommanderUploadToWorkspace(enabledRoom, 'u_deny').code, 'UPLOAD_NOT_AUTHORIZED');

  // Paused collaborator or global pause denied
  assert.equal(canCoCommanderUploadToWorkspace(enabledRoom, 'u_paused').code, 'COLLABORATOR_PAUSED');
  assert.equal(canCoCommanderUploadToWorkspace({ ...enabledRoom, pauseCoCommanders: true }, 'u_friend').code, 'CO_PAUSED');

  // Room-level readonly denies both co-commander and owner
  const readonlyRoom = { ...enabledRoom, permissionMode: 'readonly' };
  assert.equal(canCoCommanderUploadToWorkspace(readonlyRoom, 'u_friend').code, 'READONLY_FORBIDDEN');
  assert.equal(canCoCommanderUploadToWorkspace(readonlyRoom, 'u_host', { isHost: true }).code, 'READONLY_FORBIDDEN');

  // Co-default readonly denies co-commander even with allowCoWorkspaceUpload: true
  const coDefaultRo = { ...enabledRoom, coDefaultPermissionMode: 'readonly' };
  assert.equal(canCoCommanderUploadToWorkspace(coDefaultRo, 'u_friend').code, 'READONLY_FORBIDDEN');
});

test('#67 路径与文件系统安全校验：防穿越、防敏感文件/.git、防符号链接逃逸与覆盖保护', (t) => {
  const wsDir = makeTempDir('ac-ws-upload-sec-');
  const outsideDir = makeTempDir('ac-ws-upload-outside-');
  t.after(() => {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // Path traversal, absolute paths, reserved names, sensitive files, .git
  const badCases = [
    { relPath: '../escape.txt' },
    { targetDir: 'a/../../b', fileName: 'x.txt' },
    { relPath: '/etc/passwd' },
    { relPath: 'C:\\Windows\\win.ini' },
    { relPath: '\\\\server\\share\\x.txt' },
    { targetDir: 'docs', fileName: 'CON.txt' },
    { targetDir: 'docs', fileName: 'bad\0name.txt' },
    { relPath: '.env' },
    { relPath: 'config/.env.local' },
    { relPath: '.ssh/id_rsa' },
    { relPath: 'certs/prod.pem' },
    { relPath: 'secrets.json' },
    { relPath: '.git/hooks/pre-commit' },
    { relPath: '.git/config' },
    { relPath: '.collab-worktrees/evil.js' },
  ];
  for (const c of badCases) {
    const r = validateWorkspaceUploadRelPath(c);
    assert.equal(r.ok, false, `应拦截非法路径: ${JSON.stringify(c)}`);
  }

  // Allowed normal path
  const okPath = validateWorkspaceUploadRelPath({ targetDir: 'uploads/design', fileName: 'spec.md' });
  assert.equal(okPath.ok, true);
  assert.equal(okPath.relPath, 'uploads/design/spec.md');

  // Overwrite protection
  fs.mkdirSync(path.join(wsDir, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'uploads', 'exist.txt'), 'original', 'utf8');
  const noOverwrite = resolveSafeWorkspaceUploadTarget(wsDir, { targetDir: 'uploads', fileName: 'exist.txt', overwrite: false });
  assert.equal(noOverwrite.ok, false);
  assert.equal(noOverwrite.status, 409);
  assert.equal(noOverwrite.code, 'FILE_EXISTS');

  const withOverwrite = resolveSafeWorkspaceUploadTarget(wsDir, { targetDir: 'uploads', fileName: 'exist.txt', overwrite: true });
  assert.equal(withOverwrite.ok, true);
  assert.equal(withOverwrite.existed, true);

  // Symlink / junction directory escape & target symlink protection
  const linkedDir = path.join(wsDir, 'linked-out');
  const linkedFile = path.join(wsDir, 'uploads', 'sym.txt');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideFile, 'outside', 'utf8');
  let dirLinkCreated = false;
  try {
    fs.symlinkSync(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirLinkCreated = true;
  } catch {}
  if (dirLinkCreated) {
    const escRes = resolveSafeWorkspaceUploadTarget(wsDir, { targetDir: 'linked-out', fileName: 'pwn.txt', overwrite: true });
    assert.equal(escRes.ok, false);
    assert.equal(escRes.status, 403);
    assert.ok(['SYMLINK_FORBIDDEN', 'SYMLINK_ESCAPE'].includes(escRes.code));
  }

  let fileLinkCreated = false;
  try {
    fs.symlinkSync(outsideFile, linkedFile, 'file');
    fileLinkCreated = true;
  } catch {}
  if (fileLinkCreated) {
    const fileSymRes = resolveSafeWorkspaceUploadTarget(wsDir, { targetDir: 'uploads', fileName: 'sym.txt', overwrite: true });
    assert.equal(fileSymRes.ok, false);
    assert.equal(fileSymRes.status, 403);
    assert.equal(fileSymRes.code, 'SYMLINK_FORBIDDEN');
  }
});

test('#67 端到端中继流式上传与机主独立权威校验：授权上传、覆盖保护、防穿越、大小上限与离线拦截', async (t) => {
  const relayDataDir = makeTempDir('ac-wup-relay-');
  const hostDataDir = makeTempDir('ac-wup-host-');
  const wsDir = makeTempDir('ac-wup-ws-');
  const outsideDir = makeTempDir('ac-wup-out-');
  t.after(() => {
    fs.rmSync(relayDataDir, { recursive: true, force: true });
    fs.rmSync(hostDataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const tokens = {
    tok_host: { id: 'u_host', displayName: '机主老王' },
    tok_friend: { id: 'u_friend', displayName: 'zhou' },
  };
  const relayBody = createJsonBodyReader();
  const relayRoutes = createCollabRelayServer({
    dataDir: relayDataDir,
    accounts: {
      accounts: [
        { id: 'u_host', displayName: '机主老王' },
        { id: 'u_friend', displayName: 'zhou' },
      ],
      canPrivate: () => true,
    },
    json: sendJson,
    body: relayBody,
    heartbeatTimeoutMs: 10000,
    maxWorkspaceUploadBytes: 2048,
  });

  const hostBody = createJsonBodyReader();
  const hostRoutes = createCollabRoutes({
    dataDir: hostDataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    json: sendJson,
    body: hostBody,
    maxWorkspaceUploadBytes: 2048,
  });

  const relayServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    const me = tokens[auth] || null;
    if (await relayRoutes(req, res, url, me)) return;
    res.writeHead(404);
    res.end('not found');
  });
  const hostServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    const me = tokens[auth] || tokens.tok_host;
    if (await hostRoutes(req, res, url, me)) return;
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => relayServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const relayUrl = `http://127.0.0.1:${relayServer.address().port}`;
  const hostUrl = `http://127.0.0.1:${hostServer.address().port}`;
  t.after(async () => {
    // Disable relay bridge first so SSE loop stops cleanly
    await fetch(`${hostUrl}/api/collab/relay-config`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).catch(() => {});
    relayServer.close();
    hostServer.close();
  });

  // 1) Create host room + add collaborator zhou
  const roomRes = await fetch(`${hostUrl}/api/collab/rooms`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceDir: wsDir, name: 'UploadRoom', permissionMode: 'workspace', members: [] }),
  }).then((r) => r.json());
  assert.equal(roomRes.ok, true);
  const roomId = roomRes.room.id;
  assert.equal(roomRes.room.allowCoWorkspaceUpload, false);

  await fetch(`${hostUrl}/api/collab/rooms/${roomId}/collaborators`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ userId: 'u_friend', displayName: 'zhou', status: 'active' }),
  }).then((r) => r.json());

  // 2) Connect host relay bridge & sync room
  const cfgRes = await fetch(`${hostUrl}/api/collab/relay-config`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, relayBaseUrl: relayUrl, authToken: 'tok_host', hostUserId: 'u_host' }),
  }).then((r) => r.json());
  assert.equal(cfgRes.ok, true);
  await new Promise((r) => setTimeout(r, 250));

  await fetch(`${hostUrl}/api/collab/rooms/${roomId}/sync-relay`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: '{}',
  });
  await new Promise((r) => setTimeout(r, 150));

  // 3) Before owner authorization -> 403 UPLOAD_NOT_AUTHORIZED
  const unauthResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'application/octet-stream',
      'x-upload-name': encodeURIComponent('spec.md'),
      'x-upload-dir': encodeURIComponent('uploads'),
    },
    body: Buffer.from('# unauthorized'),
  });
  assert.equal(unauthResp.status, 403);
  const unauthJson = await unauthResp.json();
  assert.equal(unauthJson.code, 'UPLOAD_NOT_AUTHORIZED');
  assert.equal(fs.existsSync(path.join(wsDir, 'uploads', 'spec.md')), false);

  // 4) Owner enables allowCoWorkspaceUpload via PUT /collab-policy
  const polResp = await fetch(`${hostUrl}/api/collab/rooms/${roomId}/collab-policy`, {
    method: 'PUT',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ allowCoWorkspaceUpload: true }),
  }).then((r) => r.json());
  assert.equal(polResp.ok, true);
  assert.equal(polResp.allowCoWorkspaceUpload, true);
  await new Promise((r) => setTimeout(r, 200));

  // 5) Raw binary streaming upload via relay -> 201 + lands in host workspace (zero disk on relay)
  const payloadBytes = Buffer.from('# 协作需求文档\n来自 zhou 的流式上传内容。\n', 'utf8');
  const upResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'text/markdown',
      'x-upload-name': encodeURIComponent('需求说明.md'),
      'x-upload-dir': encodeURIComponent('uploads/docs'),
      'x-upload-note': encodeURIComponent('初版需求'),
    },
    body: payloadBytes,
  });
  assert.equal(upResp.status, 201);
  const upJson = await upResp.json();
  assert.equal(upJson.ok, true);
  assert.equal(upJson.file.relPath, 'uploads/docs/需求说明.md');
  assert.equal(upJson.file.size, payloadBytes.length);
  assert.equal(upJson.file.overwritten, false);
  const landedPath = path.join(wsDir, 'uploads', 'docs', '需求说明.md');
  assert.equal(fs.readFileSync(landedPath).equals(payloadBytes), true);
  // Relay must NOT persist uploaded workspace file on relay disk
  const relayEntries = fs.readdirSync(relayDataDir);
  assert.equal(relayEntries.some((n) => n.includes('需求说明')), false);

  // 6) Overwrite protection: same path with overwrite=false -> 409 FILE_EXISTS, original preserved
  const dupResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'text/markdown',
      'x-upload-name': encodeURIComponent('需求说明.md'),
      'x-upload-dir': encodeURIComponent('uploads/docs'),
    },
    body: Buffer.from('should-not-overwrite'),
  });
  assert.equal(dupResp.status, 409);
  const dupJson = await dupResp.json();
  assert.equal(dupJson.code, 'FILE_EXISTS');
  assert.equal(fs.readFileSync(landedPath).equals(payloadBytes), true);

  // 7) Explicit overwrite=true -> 201 and content updated
  const newBytes = Buffer.from('# 更新后的需求文档 v2\n', 'utf8');
  const owResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'text/markdown',
      'x-upload-name': encodeURIComponent('需求说明.md'),
      'x-upload-dir': encodeURIComponent('uploads/docs'),
      'x-upload-overwrite': 'true',
    },
    body: newBytes,
  });
  assert.equal(owResp.status, 201);
  const owJson = await owResp.json();
  assert.equal(owJson.file.overwritten, true);
  assert.equal(fs.readFileSync(landedPath).equals(newBytes), true);

  // 8) JSON contentBase64 upload mode works
  const jsonUpResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
    body: JSON.stringify({
      targetDir: 'uploads',
      fileName: 'hello.json',
      mime: 'application/json',
      contentBase64: Buffer.from('{"ok":true}').toString('base64'),
    }),
  });
  assert.equal(jsonUpResp.status, 201);
  assert.equal(fs.readFileSync(path.join(wsDir, 'uploads', 'hello.json'), 'utf8'), '{"ok":true}');

  // 9) Sensitive / .git / traversal / symlink escape rejected
  const gitResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'application/octet-stream',
      'x-upload-path': encodeURIComponent('.git/hooks/pre-commit'),
    },
    body: Buffer.from('#!/bin/sh\necho pwn'),
  });
  assert.equal(gitResp.status, 403);

  const envResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'application/octet-stream',
      'x-upload-name': encodeURIComponent('.env'),
    },
    body: Buffer.from('SECRET=1'),
  });
  assert.equal(envResp.status, 403);

  let junctionOk = false;
  try {
    fs.symlinkSync(outsideDir, path.join(wsDir, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
    junctionOk = true;
  } catch {}
  if (junctionOk) {
    const symResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok_friend',
        'content-type': 'application/octet-stream',
        'x-upload-dir': encodeURIComponent('escape-link'),
        'x-upload-name': encodeURIComponent('evil.txt'),
      },
      body: Buffer.from('nope'),
    });
    assert.equal(symResp.status, 403);
    assert.equal(fs.existsSync(path.join(outsideDir, 'evil.txt')), false);
  }

  // 10) Oversize payload (> 2048B) -> 413 FILE_TOO_LARGE and no leftover temp files
  const bigResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'application/octet-stream',
      'x-upload-name': encodeURIComponent('too-big.bin'),
      'x-upload-dir': encodeURIComponent('uploads'),
    },
    body: Buffer.alloc(3000, 0x41),
  });
  assert.equal(bigResp.status, 413);
  const uploadDirFiles = fs.readdirSync(path.join(wsDir, 'uploads'));
  assert.equal(uploadDirFiles.some((f) => f.includes('.tmp') || f === 'too-big.bin'), false);

  // 11) Readonly mode blocks upload even when allowCoWorkspaceUpload is still true
  await fetch(`${hostUrl}/api/collab/rooms/${roomId}`, {
    method: 'PUT',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ permissionMode: 'readonly' }),
  });
  await new Promise((r) => setTimeout(r, 150));

  const roUpResp = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_friend',
      'content-type': 'application/octet-stream',
      'x-upload-name': encodeURIComponent('blocked-ro.txt'),
    },
    body: Buffer.from('nope'),
  });
  assert.equal(roUpResp.status, 403);
  assert.equal((await roUpResp.json()).code, 'READONLY_FORBIDDEN');
  assert.equal(fs.existsSync(path.join(wsDir, 'blocked-ro.txt')), false);

  // 12) Local endpoint works when switched back to workspace
  await fetch(`${hostUrl}/api/collab/rooms/${roomId}`, {
    method: 'PUT',
    headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
    body: JSON.stringify({ permissionMode: 'workspace' }),
  });
  const localResp = await fetch(`${hostUrl}/api/collab/rooms/${roomId}/workspace-upload`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer tok_host',
      'content-type': 'text/plain',
      'x-upload-name': encodeURIComponent('owner-note.txt'),
    },
    body: Buffer.from('from owner'),
  });
  assert.equal(localResp.status, 201);
  assert.equal(fs.readFileSync(path.join(wsDir, 'owner-note.txt'), 'utf8'), 'from owner');
});
