import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(SRC_DIR, 'platform-server.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(baseUrl, child, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`platform-server exited prematurely with code ${child.exitCode}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/release`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('platform-server did not become ready in time');
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise((resolve) => child.once('close', () => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  if (!exited && child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((resolve) => child.once('close', resolve));
  }
}

test('local admin endpoints reject unauthenticated loopback & --permission sandbox, and honor .local-admin-token', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-local-auth-sec-'));
  const dataDir = path.join(tempRoot, 'data');
  const scratchDir = path.join(tempRoot, 'sandbox-work');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cleanEnv = { ...process.env };
  delete cleanEnv.QQA_PLATFORM_ADMIN_TOKEN;
  delete cleanEnv.QQA_PLATFORM_AUTO_TUNNEL;
  delete cleanEnv.QQA_LOCAL_WEB_OWNER;
  cleanEnv.QQA_PLATFORM_DATA_DIR = dataDir;
  cleanEnv.QQA_PLATFORM_HOST = '127.0.0.1';
  cleanEnv.QQA_PLATFORM_PORT = String(port);
  cleanEnv.QQA_LOCAL_WEB_BRIDGE = '0';

  let logs = '';
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: path.dirname(SRC_DIR),
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (c) => { logs += c.toString('utf8'); });
  child.stderr.on('data', (c) => { logs += c.toString('utf8'); });

  try {
    await waitForReady(baseUrl, child).catch((err) => {
      throw new Error(`${err.message}\n${logs}`);
    });

    // 0. Register a test user account
    const origPass = 'OrigPass#2026!';
    const regResp = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host_victim', password: origPass, displayName: '机主测试号' }),
    });
    assert.equal(regResp.status, 201);
    const regData = await regResp.json();
    const userToken = regData.account.token;

    // 1. .local-admin-token exists and is 64 lowercase hex chars
    const tokenPath = path.join(dataDir, '.local-admin-token');
    assert.equal(fs.existsSync(tokenPath), true);
    const localAdminToken = fs.readFileSync(tokenPath, 'utf8').trim();
    assert.match(localAdminToken, /^[a-f0-9]{64}$/);

    // 2. Unauthenticated loopback GET /api/local-accounts -> 403
    const unauthAcc = await fetch(`${baseUrl}/api/local-accounts`);
    assert.equal(unauthAcc.status, 403);

    // 3. Unauthenticated loopback POST /api/local-reset-password -> 403 & password untouched
    const attackerPass = 'AttackerPass#999';
    const unauthReset = await fetch(`${baseUrl}/api/local-reset-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host_victim', newPassword: attackerPass }),
    });
    assert.equal(unauthReset.status, 403);

    const loginOrig = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host_victim', password: origPass }),
    });
    assert.equal(loginOrig.status, 200);
    const loginAttacker = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host_victim', password: attackerPass }),
    });
    assert.notEqual(loginAttacker.status, 200);

    // 4 & 5. Unauthenticated loopback admin notice/broadcast/survey routes (bare & proxied) -> 401
    for (const [method, route, payload] of [
      ['POST', '/api/admin/broadcast', { text: 'spoofed' }],
      ['POST', '/api/admin/survey/send', {}],
      ['GET', '/api/notices/history', null],
      ['POST', '/api/notices/remove', { id: 'n1' }],
      ['GET', '/api/admin/broadcast', null],
    ]) {
      const bareRes = await fetch(`${baseUrl}${route}`, {
        method,
        headers: payload ? { 'content-type': 'application/json' } : {},
        body: payload ? JSON.stringify(payload) : undefined,
      });
      assert.equal(bareRes.status, 401, `expected 401 for bare ${method} ${route}`);

      const proxiedRes = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          'x-forwarded-for': '1.2.3.4',
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      assert.equal(proxiedRes.status, 401, `expected 401 for proxied ${method} ${route}`);
    }

    // 6. Unauthenticated loopback POST /api/update/broadcast -> 403
    const updateBcast = await fetch(`${baseUrl}/api/update/broadcast`, { method: 'POST' });
    assert.equal(updateBcast.status, 403);

    // 7. Unauthenticated loopback feedback admin routes -> 403
    const fbInbox = await fetch(`${baseUrl}/api/feedback/inbox`);
    assert.equal(fbInbox.status, 403);
    const fbHtml = await fetch(`${baseUrl}/feedback-inbox`);
    assert.equal(fbHtml.status, 403);

    // Non-admin logged-in user on 127.0.0.1 is NOT treated as admin by isAdminUser
    const nonAdminMarket = await fetch(`${baseUrl}/api/admin/market`, {
      headers: { authorization: `Bearer ${userToken}` },
    });
    assert.equal(nonAdminMarket.status, 403);

    // 8. End-to-end Node --permission sandbox exploit attempt fails cleanly
    const probeScript = `
      import fs from 'node:fs';
      import assert from 'node:assert/strict';
      const [tokenPath, baseUrl] = process.argv.slice(1);
      let fsErrCode = '';
      try {
        fs.readFileSync(tokenPath, 'utf8');
        fsErrCode = 'UNEXPECTED_READ';
      } catch (err) {
        fsErrCode = err.code || 'ERR';
      }
      assert.equal(fsErrCode, 'ERR_ACCESS_DENIED');
      const r1 = await fetch(baseUrl + '/api/local-accounts');
      assert.equal(r1.status, 403);
      const r2 = await fetch(baseUrl + '/api/local-reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'host_victim', newPassword: 'HijackedPassword#1' }),
      });
      assert.equal(r2.status, 403);
      console.log('SANDBOX_BLOCKED_OK');
    `;
    const restrictedEnv = {};
    if (process.platform === 'win32' && process.env.SystemRoot) restrictedEnv.SystemRoot = process.env.SystemRoot;
    if (process.versions.electron) restrictedEnv.ELECTRON_RUN_AS_NODE = '1';

    const probeRun = spawnSync(
      process.execPath,
      ['--permission', `--allow-fs-read=${scratchDir}`, '--input-type=module', '--eval', probeScript, '--', tokenPath, baseUrl],
      { cwd: scratchDir, env: restrictedEnv, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(probeRun.status, 0, `sandbox probe failed: ${probeRun.stderr}`);
    assert.equal(probeRun.stdout.trim(), 'SANDBOX_BLOCKED_OK');

    // 9. Authenticated host call WITH x-local-admin-token works cleanly
    const authAcc = await fetch(`${baseUrl}/api/local-accounts`, {
      headers: { 'x-local-admin-token': localAdminToken },
    });
    assert.equal(authAcc.status, 200);
    const accJson = await authAcc.json();
    assert.equal(accJson.accounts.some((a) => a.id === 'host_victim'), true);

    const newHostPass = 'HostRecovered#2026';
    const authReset = await fetch(`${baseUrl}/api/local-reset-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-local-admin-token': localAdminToken },
      body: JSON.stringify({ id: 'host_victim', newPassword: newHostPass }),
    });
    assert.equal(authReset.status, 200, `expected 200 for local reset, got ${authReset.status}: ${await authReset.clone().text()}`);

    const loginNew = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host_victim', password: newHostPass }),
    });
    assert.equal(loginNew.status, 200);

    // 10. Reverse-proxy headers reject even a valid x-local-admin-token
    const proxiedWithSecretAcc = await fetch(`${baseUrl}/api/local-accounts`, {
      headers: { 'x-local-admin-token': localAdminToken, 'x-forwarded-for': '8.8.8.8' },
    });
    assert.equal(proxiedWithSecretAcc.status, 403);
    const proxiedWithSecretReset = await fetch(`${baseUrl}/api/local-reset-password`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-local-admin-token': localAdminToken,
        'x-forwarded-for': '8.8.8.8',
      },
      body: JSON.stringify({ id: 'host_victim', newPassword: attackerPass }),
    });
    assert.equal(proxiedWithSecretReset.status, 403);
  } finally {
    await stopServer(child);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('local server (QQA_LOCAL_WEB_BRIDGE=0) opens Collab Studio & CLI Bot routes for local users while guarding spoofed proxy/tokens', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-local-collab-open-'));
  const dataDir = path.join(tempRoot, 'data');
  const workspaceDir = path.join(tempRoot, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cleanEnv = { ...process.env };
  delete cleanEnv.QQA_PLATFORM_ADMIN_TOKEN;
  delete cleanEnv.QQA_PLATFORM_AUTO_TUNNEL;
  delete cleanEnv.QQA_LOCAL_WEB_OWNER;
  delete cleanEnv.QQA_COLLAB_OPEN_LOCAL;
  cleanEnv.QQA_PLATFORM_DATA_DIR = dataDir;
  cleanEnv.QQA_PLATFORM_HOST = '127.0.0.1';
  cleanEnv.QQA_PLATFORM_PORT = String(port);
  cleanEnv.QQA_LOCAL_WEB_BRIDGE = '0';

  let logs = '';
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: path.dirname(SRC_DIR),
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (c) => { logs += c.toString('utf8'); });
  child.stderr.on('data', (c) => { logs += c.toString('utf8'); });

  try {
    await waitForReady(baseUrl, child).catch((err) => {
      throw new Error(`${err.message}\n${logs}`);
    });

    const regResp = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'oss_owner', password: 'OpenSource#2026', displayName: '开源自建用户' }),
    });
    assert.equal(regResp.status, 201);
    const { account } = await regResp.json();
    const userToken = account.token;

    // 1. Logged-in local server user can list/create Collab rooms, harnesses, and CLI Bot adapters
    const roomsRes = await fetch(`${baseUrl}/api/collab/rooms`, {
      headers: { authorization: `Bearer ${userToken}` },
    });
    assert.equal(roomsRes.status, 200);
    const roomsJson = await roomsRes.json();
    assert.equal(roomsJson.ok, true);
    assert.equal(roomsJson.localExecution, true);

    const createRes = await fetch(`${baseUrl}/api/collab/rooms`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl,
        authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({ name: '开源协作室', workspaceDir }),
    });
    assert.equal(createRes.status, 201);
    const createJson = await createRes.json();
    assert.equal(createJson.ok, true);
    assert.equal(createJson.room?.name, '开源协作室');

    const harnessRes = await fetch(`${baseUrl}/api/collab/harnesses`, {
      headers: { authorization: `Bearer ${userToken}` },
    });
    assert.equal(harnessRes.status, 200);
    const harnessJson = await harnessRes.json();
    assert.equal(harnessJson.localExecution, true);

    const cliBotAdaptersRes = await fetch(`${baseUrl}/api/collab/cli-bots/adapters`, {
      headers: { authorization: `Bearer ${userToken}` },
    });
    assert.equal(cliBotAdaptersRes.status, 200);
    const cliBotJson = await cliBotAdaptersRes.json();
    assert.equal(cliBotJson.adapters?.length, 22);

    // 2. Desktop loopback same-origin request WITHOUT Origin header using .collab-local-token succeeds
    const collabToken = fs.readFileSync(path.join(dataDir, '.collab-local-token'), 'utf8').trim();
    const noOriginValid = await fetch(`${baseUrl}/api/collab/rooms`, {
      headers: { authorization: `Bearer ${collabToken}` },
    });
    assert.equal(noOriginValid.status, 200);

    // 3. Forged token without Origin or valid .collab-local-token behind proxy headers must fail 401
    const noOriginBad = await fetch(`${baseUrl}/api/collab/rooms`, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    });
    assert.equal(noOriginBad.status, 401);

    const proxiedCollabTok = await fetch(`${baseUrl}/api/collab/rooms`, {
      headers: {
        authorization: `Bearer ${collabToken}`,
        'x-forwarded-for': '8.8.8.8',
      },
    });
    assert.equal(proxiedCollabTok.status, 401);

    // 4. Proxied userToken defaults to localExecution: false (safe default when exposed on WAN)
    const proxiedUserRooms = await fetch(`${baseUrl}/api/collab/rooms`, {
      headers: {
        authorization: `Bearer ${userToken}`,
        'x-forwarded-for': '8.8.8.8',
      },
    });
    assert.equal(proxiedUserRooms.status, 200);
    const proxiedRoomsJson = await proxiedUserRooms.json();
    assert.equal(proxiedRoomsJson.localExecution, false);
  } finally {
    await stopServer(child);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
