import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { AccountStore } from './platform-auth.js';
import { createCollabRelayServer } from './platform-collab-relay.js';
import { createGitHttpRoutes } from './platform-git-http.js';

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function body(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error('body too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function basicHeader(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

async function runGit(args, { cwd, authHeader = '', extraEnv = {} } = {}) {
  const cmdArgs = authHeader
    ? ['-c', `http.extraHeader=Authorization: ${authHeader}`, ...args]
    : [...args];
  const { stdout } = await execFileAsync('git', cmdArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      ...extraEnv,
    },
  });
  return stdout;
}

test('platform-git-http handles Smart-HTTP auth, membership, session safety, branch push, and token lifecycle', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-git-http-'));
  const dataDir = path.join(tmpDir, 'data');
  const reposDir = path.join(dataDir, 'git-repos');
  fs.mkdirSync(reposDir, { recursive: true });

  const bareDir = path.join(reposDir, 'agentchat.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir], { windowsHide: true });
  execFileSync('git', ['--git-dir', bareDir, 'config', 'http.receivepack', 'true'], { windowsHide: true });

  const accounts = new AccountStore(path.join(dataDir, 'accounts.json'));
  const owner = await accounts.register({ id: '21240935', password: 'owner-password-123', displayName: '琴音汉莎' });
  const member = await accounts.register({ id: 'firefly', password: 'member-password-123', displayName: 'Firefly' });
  const outsider = await accounts.register({ id: 'outsider1', password: 'outsider-password-123', displayName: '路人甲' });

  const groupId = 'grp_ec84014124fd';
  const groupId2 = 'grp_quick_repo_1';
  const seedMembers = [
    { userId: owner.id, displayName: '琴音汉莎', role: 'commander', status: 'active', joinedAt: Date.now() },
    { userId: member.id, displayName: 'Firefly', role: 'co-commander', status: 'active', joinedAt: Date.now() },
  ];
  fs.writeFileSync(path.join(dataDir, 'collab-relay-meta.json'), JSON.stringify({
    invites: [],
    sharedRooms: {},
    sharedGroups: {
      [groupId]: {
        id: groupId,
        name: '测试协作组',
        ownerId: owner.id,
        members: seedMembers,
        workflows: [],
        sharedArtifacts: [],
        contracts: [],
        leadSyncSessions: [],
      },
      [groupId2]: {
        id: groupId2,
        name: '一键建仓测试组',
        ownerId: owner.id,
        members: seedMembers,
        workflows: [],
        sharedArtifacts: [],
        contracts: [],
        leadSyncSessions: [],
      },
    },
  }, null, 2));

  fs.writeFileSync(path.join(dataDir, 'git-repos.json'), JSON.stringify({
    version: 1,
    repos: {
      agentchat: {
        slug: 'agentchat',
        groupId,
        ownerId: owner.id,
        defaultBranch: 'main',
        createdAt: Date.now(),
      },
    },
    tokens: {},
  }, null, 2));

  const collabRelay = createCollabRelayServer({
    dataDir,
    accounts,
    json,
    body,
  });
  const gitRoutes = createGitHttpRoutes({
    dataDir,
    accounts,
    collabRelay,
    json,
    body,
    reposDir,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const authHdr = String(req.headers.authorization || '');
    const bearerTok = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
    const me = bearerTok ? accounts.user(bearerTok) : null;
    if (url.pathname.startsWith('/api/collab-relay/') && await collabRelay(req, res, url, me)) {
      return;
    }
    if ((url.pathname.startsWith('/git/') || url.pathname.startsWith('/api/git/'))
      && await gitRoutes(req, res, url, me, '127.0.0.1')) {
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const remoteUrl = `${baseUrl}/git/agentchat.git`;

  // 1. Unauthenticated request -> 401 + WWW-Authenticate: Basic
  const unauthRes = await fetch(`${remoteUrl}/info/refs?service=git-upload-pack`);
  assert.equal(unauthRes.status, 401);
  assert.match(unauthRes.headers.get('www-authenticate') || '', /^Basic /i);

  // 2. Dumb HTTP & path traversal rejection
  const cfgRes = await fetch(`${remoteUrl}/config`, {
    headers: { authorization: basicHeader(owner.id, 'owner-password-123') },
  });
  assert.equal(cfgRes.status, 404);

  const travRes = await fetch(`${baseUrl}/git/../secret.git/info/refs?service=git-upload-pack`, {
    headers: { authorization: basicHeader(owner.id, 'owner-password-123') },
  });
  assert.ok([403, 404].includes(travRes.status));

  // 3. Non-member -> 403
  const outsiderRes = await fetch(`${remoteUrl}/info/refs?service=git-upload-pack`, {
    headers: { authorization: basicHeader(outsider.id, 'outsider-password-123') },
  });
  assert.equal(outsiderRes.status, 403);

  // 4. Owner clone/commit/push to main without rotating sessions
  const ownerAcct = accounts.accounts.find((a) => a.id === owner.id);
  const sessionsBefore = [...ownerAcct.sessions];
  const ownerAuth = basicHeader(owner.id, 'owner-password-123');

  const workA = path.join(tmpDir, 'work-a');
  await runGit(['clone', remoteUrl, workA], { authHeader: ownerAuth });
  await runGit(['checkout', '-B', 'main'], { cwd: workA });
  await runGit(['config', 'user.name', 'Owner'], { cwd: workA });
  await runGit(['config', 'user.email', 'owner@agent-chat.top'], { cwd: workA });
  fs.writeFileSync(path.join(workA, 'README.md'), 'AgentChat baseline\n', 'utf8');
  fs.writeFileSync(path.join(workA, 'bulk.txt'), crypto.randomBytes(64 * 1024).toString('hex'), 'utf8');
  await runGit(['add', '.'], { cwd: workA });
  await runGit(['commit', '-m', 'init baseline'], { cwd: workA });
  await runGit(['push', '-u', 'origin', 'main'], { cwd: workA, authHeader: ownerAuth });

  assert.deepEqual(ownerAcct.sessions, sessionsBefore, 'Git Basic Auth must never rotate user login sessions');

  // 5. Group member (firefly) clone + push collab branch
  const memberAuth = basicHeader(member.id, 'member-password-123');
  const workB = path.join(tmpDir, 'work-b');
  await runGit(['clone', remoteUrl, workB], { authHeader: memberAuth });
  assert.equal(fs.readFileSync(path.join(workB, 'README.md'), 'utf8').trim(), 'AgentChat baseline');
  await runGit(['checkout', '-b', 'collab/firefly-smoke'], { cwd: workB });
  await runGit(['config', 'user.name', 'Firefly'], { cwd: workB });
  await runGit(['config', 'user.email', 'firefly@agent-chat.top'], { cwd: workB });
  fs.writeFileSync(path.join(workB, 'member.txt'), 'hello from firefly\n', 'utf8');
  await runGit(['add', 'member.txt'], { cwd: workB });
  await runGit(['commit', '-m', 'add member note'], { cwd: workB });
  await runGit(['push', '-u', 'origin', 'collab/firefly-smoke'], { cwd: workB, authHeader: memberAuth });

  // 6. Personal Git token lifecycle
  const mintRes = await fetch(`${baseUrl}/api/git/tokens`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${owner.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ label: 'ci-smoke' }),
  });
  assert.equal(mintRes.status, 201);
  const minted = await mintRes.json();
  assert.equal(minted.ok, true);
  assert.match(minted.token, /^acgit_[a-f0-9]{48}$/);

  const tokenAuth = basicHeader(owner.id, minted.token);
  const lsOut = await runGit(['ls-remote', remoteUrl], { authHeader: tokenAuth });
  assert.match(lsOut, /refs\/heads\/main/);
  assert.match(lsOut, /refs\/heads\/collab\/firefly-smoke/);

  const listRes = await fetch(`${baseUrl}/api/git/tokens`, {
    headers: { authorization: `Bearer ${owner.token}` },
  });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.tokens.length, 1);
  assert.equal(listed.tokens[0].token, undefined);
  assert.equal(listed.tokens[0].hash, undefined);

  const delRes = await fetch(`${baseUrl}/api/git/tokens/${encodeURIComponent(minted.id)}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${owner.token}` },
  });
  assert.equal(delRes.status, 200);

  const revokedCheck = await fetch(`${remoteUrl}/info/refs?service=git-upload-pack`, {
    headers: { authorization: tokenAuth },
  });
  assert.equal(revokedCheck.status, 401);

  // 7. POST /api/git/repos one-click cloud repository creation, permissions, idempotency & immediate push/clone
  const unauthCreate = await fetch(`${baseUrl}/api/git/repos`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: groupId2 }),
  });
  assert.equal(unauthCreate.status, 401);

  const memberCreate = await fetch(`${baseUrl}/api/git/repos`, {
    method: 'POST',
    headers: { authorization: `Bearer ${member.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: groupId2 }),
  });
  assert.equal(memberCreate.status, 403);

  const ownerCreate = await fetch(`${baseUrl}/api/git/repos`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: groupId2, name: '一键建仓测试组' }),
  });
  assert.equal(ownerCreate.status, 201);
  const createdRepo = await ownerCreate.json();
  assert.equal(createdRepo.ok, true);
  assert.equal(createdRepo.existed, false);
  assert.equal(createdRepo.baseBranch, 'main');
  assert.equal(createdRepo.branchPrefix, 'collab/');
  assert.ok(createdRepo.remoteUrl.startsWith(`${baseUrl}/git/`));
  assert.ok(createdRepo.remoteUrl.endsWith('.git'));

  const ownerReuse = await fetch(`${baseUrl}/api/git/repos`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: groupId2 }),
  });
  assert.equal(ownerReuse.status, 200);
  const reusedRepo = await ownerReuse.json();
  assert.equal(reusedRepo.existed, true);
  assert.equal(reusedRepo.slug, createdRepo.slug);
  assert.equal(reusedRepo.remoteUrl, createdRepo.remoteUrl);

  // Immediately push/clone using session token Basic Auth (git:<sessionToken>)
  const workQuickA = path.join(tmpDir, 'work-quick-a');
  const workQuickB = path.join(tmpDir, 'work-quick-b');
  await runGit(['clone', createdRepo.remoteUrl, workQuickA], { authHeader: basicHeader('git', owner.token) });
  await runGit(['checkout', '-B', 'main'], { cwd: workQuickA });
  await runGit(['config', 'user.name', 'Owner'], { cwd: workQuickA });
  await runGit(['config', 'user.email', 'owner@agent-chat.top'], { cwd: workQuickA });
  fs.writeFileSync(path.join(workQuickA, 'hello.txt'), 'zero-config\n', 'utf8');
  await runGit(['add', 'hello.txt'], { cwd: workQuickA });
  await runGit(['commit', '-m', 'init quick repo'], { cwd: workQuickA });
  await runGit(['push', '-u', 'origin', 'main'], { cwd: workQuickA, authHeader: basicHeader('git', owner.token) });

  await runGit(['clone', createdRepo.remoteUrl, workQuickB], { authHeader: basicHeader('git', member.token) });
  assert.equal(fs.readFileSync(path.join(workQuickB, 'hello.txt'), 'utf8').trim(), 'zero-config');
});
