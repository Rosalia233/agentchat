import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  classifyCollabDifficulty,
  findSecondaryMemberMention,
  matchLeadingMemberMention,
} from './platform-collab.js';
import { createCollabRelayBridge, createCollabRelayServer } from './platform-collab-relay.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('matchLeadingMemberMention & findSecondaryMemberMention support spaces, parens, slashes, and unique base prefixes', () => {
  const members = [
    { id: 'm_lead', name: '主控架构师 (Claude Code · opus)', role: 'lead', enabled: true },
    { id: 'm_wa', name: '弱执行师 A (DeepSeek Harness · qwen-token-plan-cn/de', role: 'worker', enabled: true },
    { id: 'm_wb', name: '弱执行师 B (DeepSeek Harness · deepseek-official/dee', role: 'worker', enabled: true },
    { id: 'm_rev', name: '质量审查官 (DeepSeek Harness · deepseek-official/deep', role: 'reviewer', enabled: true },
  ];

  // Exact truncated 48-char stored name with spaces, parens, and slashes
  const hitA = matchLeadingMemberMention('@弱执行师 A (DeepSeek Harness · qwen-token-plan-cn/de 你好', members);
  assert.ok(hitA);
  assert.equal(hitA.member.id, 'm_wa');
  assert.equal(hitA.body, '你好');

  // Unique base prefix (before parenthesis)
  const hitShortA = matchLeadingMemberMention('@弱执行师 A 帮我看下这个报错', members);
  assert.ok(hitShortA);
  assert.equal(hitShortA.member.id, 'm_wa');
  assert.equal(hitShortA.body, '帮我看下这个报错');

  // Colon delimiter without space
  const hitLead = matchLeadingMemberMention('@主控架构师：拆解一下任务', members);
  assert.ok(hitLead);
  assert.equal(hitLead.member.id, 'm_lead');
  assert.equal(hitLead.body, '拆解一下任务');

  // Member ID match
  const hitId = matchLeadingMemberMention('@m_rev 复核改动', members);
  assert.ok(hitId);
  assert.equal(hitId.member.id, 'm_rev');

  // Ambiguous shared prefix does not match either worker
  const dupMembers = [
    { id: 'w1', name: '弱执行师 (A)', enabled: true },
    { id: 'w2', name: '弱执行师 (B)', enabled: true },
  ];
  assert.equal(matchLeadingMemberMention('@弱执行师 你好', dupMembers), null);
  assert.equal(matchLeadingMemberMention('@弱执行师 (A) 你好', dupMembers)?.member?.id, 'w1');

  // Secondary mention with space + parenthesis excludes current targetMember.id
  const sec = findSecondaryMemberMention(
    '改完后转给 @质量审查官 (DeepSeek Harness · deepseek-official/deep，麻烦复核！',
    members,
    'm_wa',
  );
  assert.equal(sec?.id, 'm_rev');
  assert.equal(findSecondaryMemberMention('自己提醒 @弱执行师 A 继续', members, 'm_wa'), null);
});

test('relay POST /api/collab-relay/rooms/:id/control allows active co-commander and enforces pause/offline guards', async () => {
  const relayDir = makeTempDir('collab-ctrl-relay-');
  const tokens = {
    tok_host: { id: 'u_host', displayName: '机主老王' },
    tok_friend: { id: 'u_friend', displayName: '琴音汉莎' },
  };
  const relayRoutes = createCollabRelayServer({
    dataDir: relayDir,
    accounts: {
      accounts: [
        { id: 'u_host', displayName: '机主老王' },
        { id: 'u_friend', displayName: '琴音汉莎' },
      ],
      canPrivate: () => true,
    },
    json: (res, status, val) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(val));
    },
    body: async (req) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    },
    heartbeatTimeoutMs: 5000,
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
  const receivedControls = [];

  const bridge = createCollabRelayBridge({
    relayBaseUrl: baseUrl,
    getAuthToken: () => 'tok_host',
    hostUserId: 'u_host',
    getSharedRoomIds: () => ['room_ctrl_1'],
    onCoControl: async (payload) => {
      receivedControls.push(payload);
      if (payload.action === 'pause') {
        return { ok: true, paused: true, pausedRun: { prompt: '当前任务', doneCount: 1, totalCount: 3, pausedAt: Date.now() } };
      }
      if (payload.action === 'resume') {
        return { ok: true, resumed: true, running: true, pausedRun: null };
      }
      if (payload.action === 'stop') {
        return { ok: true, summary: '已由副指挥中止' };
      }
      if (payload.action === 'discard-pause') {
        return { ok: true };
      }
      if (payload.action === 'queue-edit') {
        return { ok: true, commandQueue: [{ id: payload.queueId, userId: payload.userId, prompt: payload.prompt }] };
      }
      if (payload.action === 'queue-cancel') {
        return { ok: true, commandQueue: [] };
      }
      throw new Error('unsupported');
    },
    reconnectMs: 200,
  });

  try {
    // Invite and accept co-commander (including verifying dailyRunLimit: 0 stays 0)
    const invZero = await fetch(`${baseUrl}/api/collab-relay/invites`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'room', targetId: 'room_ctrl_1', targetName: '控制测试室', friendId: 'u_friend', dailyRunLimit: 0 }),
    }).then((r) => r.json());
    assert.equal(invZero.ok, true);
    assert.equal(invZero.invite.dailyRunLimit, 0);

    const inv = await fetch(`${baseUrl}/api/collab-relay/invites`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'room', targetId: 'room_ctrl_1', targetName: '控制测试室', friendId: 'u_friend', dailyRunLimit: 10 }),
    }).then((r) => r.json());
    assert.equal(inv.ok, true);

    await fetch(`${baseUrl}/api/collab-relay/invites/${inv.invite.id}/respond`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }),
    });

    // Offline host returns 503
    const offlineResp = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/control`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(offlineResp.status, 503);

    // Connect host bridge & sync running snapshot
    bridge.start();
    await new Promise((r) => setTimeout(r, 150));
    await bridge.pushSync({
      roomId: 'room_ctrl_1',
      snapshot: { id: 'room_ctrl_1', name: '控制测试室', running: true, pauseCoCommanders: false, pausedRun: null, collaborators: [{ userId: 'u_friend', status: 'active' }] },
      events: [],
    });

    // Active co-commander can pause -> snapshot reflects paused state
    const pauseResp = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/control`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(pauseResp.status, 200);
    const pauseJson = await pauseResp.json();
    assert.equal(pauseJson.paused, true);
    assert.equal(receivedControls.at(-1)?.action, 'pause');

    const snapAfterPause = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/snapshot`, {
      headers: { authorization: 'Bearer tok_friend' },
    }).then((r) => r.json());
    assert.equal(snapAfterPause.room.running, false);
    assert.equal(snapAfterPause.room.pausedRun.totalCount, 3);

    // Active co-commander can resume -> snapshot reflects running state
    const resumeResp = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/control`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    assert.equal(resumeResp.status, 200);
    assert.equal(receivedControls.at(-1)?.action, 'resume');

    // Co-commander pause switch blocks control (403)
    await bridge.pushSync({
      roomId: 'room_ctrl_1',
      snapshot: { id: 'room_ctrl_1', name: '控制测试室', running: true, pauseCoCommanders: true, collaborators: [{ userId: 'u_friend', status: 'active' }] },
      events: [],
    });
    const blockedAll = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/control`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(blockedAll.status, 403);

    // Paused collaborator also gets 403 even when global pauseCoCommanders is false
    await bridge.pushSync({
      roomId: 'room_ctrl_1',
      snapshot: { id: 'room_ctrl_1', name: '控制测试室', running: true, pauseCoCommanders: false, collaborators: [{ userId: 'u_friend', status: 'paused' }] },
      events: [],
    });
    const blockedIndividual = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/control`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    });
    assert.equal(blockedIndividual.status, 403);

    // Online remote queue edit & cancel via co-control RPC
    const onlineQEdit = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/queue`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ queueId: 'q_online_1', op: 'edit', prompt: '在线改过的待办' }),
    });
    assert.equal(onlineQEdit.status, 200);
    const onlineQEditJson = await onlineQEdit.json();
    assert.equal(onlineQEditJson.commandQueue[0].prompt, '在线改过的待办');
    assert.equal(receivedControls.at(-1)?.action, 'queue-edit');

    const onlineQCancel = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/queue`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ queueId: 'q_online_1', op: 'cancel' }),
    });
    assert.equal(onlineQCancel.status, 200);
    assert.equal((await onlineQCancel.json()).commandQueue.length, 0);
    assert.equal(receivedControls.at(-1)?.action, 'queue-cancel');

    // Restore u_friend to active before testing offline queued commands
    await bridge.pushSync({
      roomId: 'room_ctrl_1',
      snapshot: { id: 'room_ctrl_1', name: '控制测试室', running: false, pauseCoCommanders: false, collaborators: [{ userId: 'u_friend', status: 'active' }] },
      events: [],
    });

    // Offline relay queuedCommands + viewerUserId + forceFullWorkflow forwarding
    bridge.stop();
    await new Promise((r) => setTimeout(r, 150));
    const offlineCmdResp = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/command`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '离线待办原文', forceFullWorkflow: true }),
    });
    assert.equal(offlineCmdResp.status, 202);
    const offlineCmdJson = await offlineCmdResp.json();
    assert.equal(offlineCmdJson.queuedOffline, true);
    assert.equal(offlineCmdJson.command.forceFullWorkflow, true);

    const offSnap = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/snapshot`, {
      headers: { authorization: 'Bearer tok_friend' },
    }).then((r) => r.json());
    assert.equal(offSnap.viewerUserId, 'u_friend');

    const offPromote = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/queue`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ queueId: offlineCmdJson.command.id, op: 'promote' }),
    });
    assert.equal(offPromote.status, 403);

    const offEdit = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/queue`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ queueId: offlineCmdJson.command.id, op: 'edit', prompt: '修改后的离线待办' }),
    });
    assert.equal(offEdit.status, 200);
    assert.equal((await offEdit.json()).commandQueue[0].prompt, '修改后的离线待办');

    const offCancel = await fetch(`${baseUrl}/api/collab-relay/rooms/room_ctrl_1/queue`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ queueId: offlineCmdJson.command.id, op: 'cancel' }),
    });
    assert.equal(offCancel.status, 200);
    assert.equal((await offCancel.json()).commandQueue.length, 0);
  } finally {
    bridge.stop();
    await new Promise((r) => srv.close(r));
    fs.rmSync(relayDir, { recursive: true, force: true });
  }
});

test('light fast-path is opt-in by default and UI redesign requests never route to light', () => {
  assert.equal(
    classifyCollabDifficulty('还有协作室也要翻新，现在的文字信息量太多了', { members: [{ id: '1' }, { id: '2' }] }, []).tier,
    'complex',
  );
  const collabSrc = fs.readFileSync(new URL('./platform-collab.js', import.meta.url), 'utf8');
  assert.match(collabSrc, /room\.autoRouteLight === true/);
});

test('sticky pausedRun & paused supervisorState clear automatically when a new run streams via relay or UI SSE', async () => {
  const relayDir = makeTempDir('collab-pause-clear-');
  const tokens = {
    tok_host: { id: 'u_host', displayName: '机主' },
    tok_friend: { id: 'u_friend', displayName: '副指挥' },
  };
  const relayRoutes = createCollabRelayServer({
    dataDir: relayDir,
    accounts: {
      accounts: [
        { id: 'u_host', displayName: '机主' },
        { id: 'u_friend', displayName: '副指挥' },
      ],
      canPrivate: () => true,
    },
    json: (res, status, val) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(val));
    },
    body: async (req) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    },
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
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const bridge = createCollabRelayBridge({
    relayBaseUrl: baseUrl,
    getAuthToken: () => 'tok_host',
    hostUserId: 'u_host',
    getSharedRoomIds: () => ['room_pause_1'],
    reconnectMs: 200,
  });

  try {
    const inv = await fetch(`${baseUrl}/api/collab-relay/invites`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_host', 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'room', targetId: 'room_pause_1', targetName: '断点清理测试', friendId: 'u_friend' }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/collab-relay/invites/${inv.invite.id}/respond`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_friend', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }),
    });

    bridge.start();
    await new Promise((r) => setTimeout(r, 120));

    await bridge.pushSync({
      roomId: 'room_pause_1',
      snapshot: {
        id: 'room_pause_1',
        name: '断点清理测试',
        running: false,
        pausedRun: { prompt: '上一轮旧指令', doneCount: 0, totalCount: 1, pausedAt: Date.now() },
        supervisorState: { active: true, running: false, stage: '⏸ 已暂停（可断点续跑）', percent: 30 },
        collaborators: [{ userId: 'u_friend', status: 'active' }],
      },
      events: [],
    });

    await bridge.pushSync({
      roomId: 'room_pause_1',
      events: [
        { event: 'message', payload: { id: 'm_stream_1', type: 'agent', status: 'streaming', text: '正在执行' } },
      ],
    });

    const snapAfterStream = await fetch(`${baseUrl}/api/collab-relay/rooms/room_pause_1/snapshot`, {
      headers: { authorization: 'Bearer tok_friend' },
    }).then((r) => r.json());
    assert.equal(snapAfterStream.room.running, true);
    assert.equal(snapAfterStream.room.pausedRun, null);
    assert.equal(snapAfterStream.room.supervisorState.running, true);
    assert.doesNotMatch(String(snapAfterStream.room.supervisorState.stage || ''), /已暂停/);

    const ctrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/collab-relay/rooms/room_pause_1/events?afterSeq=0`, {
      headers: { authorization: 'Bearer tok_friend' },
      signal: ctrl.signal,
    });
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    ctrl.abort();
    const chunk = Buffer.from(value || []).toString('utf8');
    assert.match(chunk, /event: hello/);
    assert.match(chunk, /"running":true/);
    assert.match(chunk, /"pausedRun":null/);

    await bridge.pushSync({
      roomId: 'room_pause_1',
      snapshot: {
        id: 'room_pause_1',
        name: '断点清理测试',
        running: false,
        pausedRun: { prompt: '第二次断点', doneCount: 1, totalCount: 2, pausedAt: Date.now() },
        supervisorState: { active: true, running: false, stage: '⏸ 已暂停（可断点续跑）', percent: 50 },
        collaborators: [{ userId: 'u_friend', status: 'active' }],
      },
      events: [
        { event: 'phase', payload: { phase: 'start', label: '正在启动新一轮协作…' } },
        { event: 'supervisor-progress', payload: { active: true, running: true, stage: '主控规划', percent: 15 } },
      ],
    });
    const snapAfterSup = await fetch(`${baseUrl}/api/collab-relay/rooms/room_pause_1/snapshot`, {
      headers: { authorization: 'Bearer tok_friend' },
    }).then((r) => r.json());
    assert.equal(snapAfterSup.room.running, true);
    assert.equal(snapAfterSup.room.pausedRun, null);
    assert.equal(snapAfterSup.room.supervisorState.stage, '主控规划');
  } finally {
    bridge.stop();
    await new Promise((r) => srv.close(r));
    fs.rmSync(relayDir, { recursive: true, force: true });
  }

  const uiSrc = fs.readFileSync(new URL('../platform-ui/collab-studio.js', import.meta.url), 'utf8');
  assert.match(uiSrc, /function clearStalePausedUi\(/);
  assert.match(uiSrc, /if \(payload\?\.type === 'agent' && payload\?\.status === 'streaming'\)[\s\S]{0,120}clearStalePausedUi\(room, \{ running: true \}\)/);
  assert.match(uiSrc, /!isStandby && room\.running && effectiveState\.running === false && \/已暂停\//);
});
