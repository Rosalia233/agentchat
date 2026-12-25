import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForServer(baseUrl, child, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`platform-server exited early (${child.exitCode})`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/local-bot-status`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for ephemeral platform-server');
}

async function apiJson(baseUrl, route, opts = {}, token = '') {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, { ...opts, headers });
  const data = await res.json();
  assert.ok(res.ok, `${opts.method || 'GET'} ${route} failed (${res.status}): ${JSON.stringify(data)}`);
  return data;
}

function connectWs(url) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(msg)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  const waitForMessage = (predicate, label = 'ws message', timeoutMs = 8000) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((x) => x.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label}; got=${JSON.stringify(messages.slice(-8))}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };
  return { ws, messages, waitForMessage };
}

test('external WS bridge: group presence broadcast, >64KB payload, ping/pong, and same-agentId supersede', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ws-bridge-qa-'));
  const dataDir = path.join(tmpRoot, 'data');
  const uiOverrideDir = path.join(tmpRoot, 'ui-override');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uiOverrideDir, { recursive: true });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['src/platform-server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      QQA_PLATFORM_HOST: '127.0.0.1',
      QQA_PLATFORM_PORT: String(port),
      QQA_PLATFORM_DATA_DIR: dataDir,
      QQA_UI_OVERRIDE_DIR: uiOverrideDir,
      QQA_LOCAL_WEB_BRIDGE: '0',
      QQA_PLATFORM_AUTO_TUNNEL: '0',
      QQA_DESKTOP_APP: '0',
      QQA_COLLAB_OPEN_LOCAL: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += String(d); });

  const openSockets = [];
  try {
    await waitForServer(baseUrl, child);

    // Register User A (bot owner) and User B (non-friend group member)
    const regA = await apiJson(baseUrl, '/api/register', {
      method: 'POST',
      body: JSON.stringify({ id: 'ws_owner_a', password: 'Password1234!', displayName: 'OwnerA' }),
    });
    const regB = await apiJson(baseUrl, '/api/register', {
      method: 'POST',
      body: JSON.stringify({ id: 'ws_member_b', password: 'Password1234!', displayName: 'MemberB' }),
    });
    const tokenA = regA.account.token;
    const tokenB = regB.account.token;

    // Create external agent bot under User A
    const createdAgent = await apiJson(baseUrl, '/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: 'BridgeTestBot' }),
    }, tokenA);
    const agentId = createdAgent.agent.id;
    const agentSecret = createdAgent.agent.secret;

    // Create an open group with the agent attached and have User B join
    const createdGroup = await apiJson(baseUrl, '/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: 'WS Bridge QA Group', agentIds: [agentId], joinMode: 'open' }),
    }, tokenA);
    const groupNumber = createdGroup.group.number;
    const groupId = createdGroup.group.id;

    const joined = await apiJson(baseUrl, '/api/groups/join', {
      method: 'POST',
      body: JSON.stringify({ number: groupNumber }),
    }, tokenB);
    assert.equal(joined.joined, true);

    // Connect User B over WS and verify initial ready
    const userB = connectWs(`${wsBase}/connect?role=user&token=${encodeURIComponent(tokenB)}`);
    openSockets.push(userB.ws);
    await userB.waitForMessage((m) => m.type === 'ready', 'User B ready');

    // 1. Connect Agent #1 -> ready + User B receives agent-status online=true
    const agentUrl = `${wsBase}/connect?role=agent&agentId=${encodeURIComponent(agentId)}&secret=${encodeURIComponent(agentSecret)}`;
    const agent1 = connectWs(agentUrl);
    openSockets.push(agent1.ws);
    await agent1.waitForMessage((m) => m.type === 'ready', 'Agent #1 ready');

    const statusOnline = await userB.waitForMessage(
      (m) => m.type === 'agent-status' && m.agentId === agentId && m.online === true,
      'User B agent-status online=true',
    );
    assert.equal(statusOnline.agentName, 'BridgeTestBot');

    // 2. App-level ping -> pong
    agent1.ws.send(JSON.stringify({ type: 'ping' }));
    const pong1 = await agent1.waitForMessage((m) => m.type === 'pong', 'Agent #1 pong');
    assert.equal(typeof pong1.at, 'number');

    // 3. Send a >64KB (120KB) WS frame -> must NOT trip 1009 disconnect
    const bigText = 'A'.repeat(120 * 1024);
    agent1.ws.send(JSON.stringify({ type: 'message', kind: 'group', target: groupId, text: bigText }));
    const pongBeforeCount = agent1.messages.filter((m) => m.type === 'pong').length;
    agent1.ws.send(JSON.stringify({ type: 'ping' }));
    await agent1.waitForMessage(
      () => agent1.messages.filter((m) => m.type === 'pong').length > pongBeforeCount,
      'Agent #1 pong after 120KB payload',
    );
    assert.equal(agent1.ws.readyState, WebSocket.OPEN);

    // 4. Reconnect with same agentId -> Agent #1 closes with 4000 ('superseded') & User B gets NO spurious online=false
    const statusCountBeforeSupersede = userB.messages.filter((m) => m.type === 'agent-status' && m.agentId === agentId).length;
    const agent1ClosePromise = new Promise((resolve) => {
      agent1.ws.once('close', (code, reasonBuf) => resolve({ code, reason: String(reasonBuf || '') }));
    });
    const agent2 = connectWs(agentUrl);
    openSockets.push(agent2.ws);
    await agent2.waitForMessage((m) => m.type === 'ready', 'Agent #2 ready');
    const closeInfo = await agent1ClosePromise;
    assert.equal(closeInfo.code, 4000);
    assert.equal(closeInfo.reason, 'superseded');

    await new Promise((r) => setTimeout(r, 250));
    const statusesDuringSupersede = userB.messages
      .slice(statusCountBeforeSupersede)
      .filter((m) => m.type === 'agent-status' && m.agentId === agentId);
    assert.equal(
      statusesDuringSupersede.some((m) => m.online === false),
      false,
      `Expected no spurious offline event during supersede, saw: ${JSON.stringify(statusesDuringSupersede)}`,
    );

    // 5. Close Agent #2 cleanly -> User B receives agent-status online=false
    const msgIdxBeforeClose = userB.messages.length;
    agent2.ws.close(1000, 'done');
    const statusOffline = await userB.waitForMessage(
      (m) => m.type === 'agent-status' && m.agentId === agentId && m.online === false && userB.messages.indexOf(m) >= msgIdxBeforeClose,
      'User B agent-status online=false',
    );
    assert.equal(statusOffline.online, false);
  } catch (err) {
    if (stderrBuf) console.error('[ephemeral stderr]', stderrBuf);
    throw err;
  } finally {
    for (const s of openSockets) {
      try { s.terminate(); } catch {}
    }
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill('SIGTERM'); } catch {}
      });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
