import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PlatformConnector } from './platform-connector.js';
import { AccountStore } from './platform-auth.js';
import { HistoryStore } from './platform-history.js';
import { RelayOutbox } from './platform-outbox.js';

async function until(read, description) {
  const deadline = Date.now() + 9000;
  do {
    const result = await read();
    if (result) return result;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail('Timed out: ' + description);
}

function wire(url, params, sockets) {
  const endpoint = new URL('/connect', url);
  endpoint.search = new URLSearchParams(params);
  const ws = new WebSocket(endpoint);
  sockets.add(ws);
  const messages = [];
  let connectionError;
  ws.on('error', () => { connectionError = new Error('Fixture websocket connection failed'); });
  ws.on('message', raw => messages.push(JSON.parse(String(raw))));
  return {
    disconnect: async () => {
      const closed = once(ws, 'close');
      ws.terminate();
      await closed;
    },
    send: msg => ws.send(JSON.stringify(msg)),
    take: (type, id) => until(() => {
      if (connectionError) throw connectionError;
      const index = messages.findIndex(msg => msg.type === type && (id === undefined || msg.id === id));
      return index < 0 ? null : messages.splice(index, 1)[0];
    }, type + ' ' + (id || '')),
  };
}

async function fixture(t, { separateProcess = false } = {}) {
  const data = await mkdtemp(path.join(tmpdir(), 'qqa-protocol-'));
  const sockets = new Set();
  let server;
  let child;
  const stop = async () => {
    if (child) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
      child = null;
    }
  };
  t.after(async () => {
    await stop();
    for (const ws of sockets) ws.terminate();
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(data, { recursive: true, force: true });
  });

  const reservation = createServer();
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  assert.notEqual(port, 3323);

  const accountPath = path.join(data, 'accounts.json');
  const historyPath = path.join(data, 'history.json');
  const accounts = new AccountStore(accountPath);
  const owner = await accounts.register({ id: 'owner-login', password: 'fixture-password-a', displayName: 'Owner' });
  const member = await accounts.register({ id: 'member-login', password: 'fixture-password-b', displayName: 'Member' });
  await accounts.requestFriend(owner.id, member.publicId);
  await accounts.acceptFriend(member.id, owner.id);
  const agent = await accounts.createAgent(owner.token, 'Fixture Bot');
  const sibling = await accounts.createAgent(owner.token, 'Second Bot');
  const offline = await accounts.createAgent(owner.token, 'Offline Bot');
  const group = await accounts.createGroup(owner.id, 'Fixture Group', [member.id], [agent.id, offline.id]);
  const attachmentGroup = await accounts.createGroup(owner.id, 'Attachment Group', [member.id], []);
  const legacyChat = 'group:' + group.id;
  const groupChat = legacyChat + ':' + group.channels[0].id;
  const friendChat = 'friend:' + member.id;
  const peerChat = 'friend:' + owner.id;
  const attachment = { kind: 'image', url: '/media/fixture.png' };
  const seed = new HistoryStore(historyPath);
  for (const [userId, chat, id, senderId] of [
    [member.id, groupChat, 'legacy-mixed', member.id],
    [owner.id, legacyChat, 'legacy-mixed', member.id],
    [member.id, legacyChat, 'legacy-admin', member.id],
    [owner.id, groupChat, 'legacy-admin', member.id],
    [owner.id, friendChat, 'friend-revoke', owner.id],
    [member.id, peerChat, 'friend-revoke', owner.id],
    [owner.id, friendChat, 'retry-revoke', owner.id],
    [member.id, peerChat, 'retry-revoke', owner.id],
  ]) {
    seed.append(userId, chat, {
      id, senderId, fromMe: userId === senderId, text: 'original content',
      attachment, attachments: [attachment, { ...attachment, url: '/media/other.png' }],
    });
  }
  seed.close();

  const outboxFile = path.join(data, 'outbox.json');
  const outbox = new RelayOutbox({ file: outboxFile });
  outbox.push(owner.id, offline.id, {
    kind: 'group', type: 'group-message', id: 'old-outbox', text: 'old frame',
    userId: member.id, ownerId: owner.id, groupOwnerId: owner.id, groupId: group.id,
  });
  outbox.close();

  const env = {
    QQA_PLATFORM_HOST: '127.0.0.1', QQA_PLATFORM_PORT: String(port),
    QQA_PLATFORM_DATA_DIR: data, QQ_AGENT_DATA_DIR: path.join(data, 'qqa'),
    QQA_PLATFORM_AUTO_TUNNEL: '0', QQA_LOCAL_WEB_BRIDGE: '0', QQA_PUBLIC_URL: '',
    QQA_PLATFORM_TLS_CERT: '', QQA_PLATFORM_TLS_KEY: '',
  };
  await new Promise(resolve => reservation.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const start = async () => {
    child = spawn(process.execPath, [fileURLToPath(new URL('./platform-server.js', import.meta.url))], {
      env: { ...process.env, ...env }, stdio: 'ignore', windowsHide: true,
    });
    await until(async () => {
      if (child.exitCode !== null) assert.fail('Fixture server exited during startup');
      return fetch(base + '/api/local-bot-status').then(res => res.ok, () => false);
    }, 'fixture server startup');
  };
  if (separateProcess) await start();
  else {
    Object.assign(process.env, env);
    const { startPlatformServer } = await import('./platform-server.js');
    server = await startPlatformServer();
  }
  const agentParams = record => ({ role: 'agent', agentId: record.id, secret: record.secret });
  const userWire = account => wire(base, { role: 'user', token: account.token }, sockets);
  const agentWire = record => wire(base, agentParams(record), sockets);
  const api = async (account, route, payload) => {
    const response = await fetch(base + route, {
      method: payload ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + account.token, 'content-type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  };
  return {
    stop, start, data, historyPath, base, owner, member, group, attachmentGroup, agent, sibling, offline, agentParams, userWire, agentWire, api,
    legacyChat, groupChat, friendChat, peerChat,
  };
}

test('QQA outbox retains 1000 frames by default and reports gaps when the capacity shrinks', t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'qqa-outbox-resize-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldLimit = process.env.QQA_PLATFORM_OUTBOX_LIMIT;
  try {
    delete process.env.QQA_PLATFORM_OUTBOX_LIMIT;
    const outbox = new RelayOutbox();
    for (let id = 1; id <= 1000; id++) outbox.push('owner', 'bot', { id });
    const queued = outbox.take('owner', 'bot');
    assert.equal(queued.events.length, 1000);
    assert.equal(queued.dropped, 0);

    process.env.QQA_PLATFORM_OUTBOX_LIMIT = '2';
    const smaller = new RelayOutbox();
    for (let id = 1; id <= 3; id++) smaller.push('owner', 'bot', { id });
    const truncated = smaller.take('owner', 'bot');
    assert.deepEqual(truncated.events.map(frame => frame.id), [2, 3]);
    assert.equal(truncated.dropped, 1);

    const file = path.join(dir, 'outbox.json');
    const beforeRestart = new RelayOutbox({ limit: 4, file });
    for (let id = 1; id <= 5; id++) {
      beforeRestart.push('owner', 'with-gap', { id, groupId: 'group-a', channelId: 'channel-' + id });
    }
    for (let id = 1; id <= 3; id++) {
      beforeRestart.push('owner', 'without-gap', { id, groupId: 'group-b', channelId: 'channel-' + id });
    }
    beforeRestart.close();

    const afterRestart = new RelayOutbox({ file });
    assert.equal(afterRestart.stats().droppedTotal, 4);
    const withGap = afterRestart.take('owner', 'with-gap');
    assert.deepEqual(withGap.events.map(frame => frame.id), [4, 5]);
    assert.equal(withGap.dropped, 3);
    assert.deepEqual(withGap.gap, { groupId: 'group-a', channelId: 'channel-1' });
    assert.equal(withGap.oldestAt, withGap.events[0]._queuedAt);
    const withoutGap = afterRestart.take('owner', 'without-gap');
    assert.deepEqual(withoutGap.events.map(frame => frame.id), [2, 3]);
    assert.equal(withoutGap.dropped, 1);
    assert.deepEqual(withoutGap.gap, { groupId: 'group-b', channelId: 'channel-1' });
    afterRestart.close();
  } finally {
    if (oldLimit === undefined) delete process.env.QQA_PLATFORM_OUTBOX_LIMIT;
    else process.env.QQA_PLATFORM_OUTBOX_LIMIT = oldLimit;
  }
});

test('QQA relay and revoke through live WebSocket and HTTP routes', async t => {
  const f = await fixture(t);
  const owner = f.userWire(f.owner);
  const member = f.userWire(f.member);
  const agent = f.agentWire(f.agent);
  const sibling = f.agentWire(f.sibling);
  await Promise.all([owner.take('ready'), member.take('ready'), sibling.take('ready')]);
  const ready = await agent.take('ready');
  assert.equal(ready.userId, f.owner.id);
  assert.equal(ready.publicId, f.owner.publicId);

  await t.test('uploaded media replaces browser-only placeholders across chat history copies', async () => {
    const placeholder = { kind: 'image', url: 'blob:https://fixture.local/image' };
    const response = await fetch(f.base + '/api/media', {
      method: 'POST', headers: { authorization: 'Bearer ' + f.owner.token, 'content-type': 'image/png' },
      body: Buffer.from('89504e470d0a1a0a', 'hex'),
    });
    assert.equal(response.status, 201);
    const { url } = await response.json();
    const attachments = [{ kind: 'image', url }];
    const load = (account, chat) => f.api(account, '/api/history?chat=' + encodeURIComponent(chat));

    const friendId = 'pending-friend-image';
    owner.send({ type: 'message', kind: 'private', peerId: f.member.id, id: friendId, attachment: placeholder });
    await member.take('private-message', friendId);
    const before = await load(f.member, f.peerChat);
    assert.equal(before.messages.find(item => item.id === friendId).attachment.url, placeholder.url);
    const forbidden = await fetch(f.base + '/api/history/attachments', {
      method: 'POST', headers: { authorization: 'Bearer ' + f.member.token, 'content-type': 'application/json' },
      body: JSON.stringify({ chat: f.peerChat, id: friendId, attachments }),
    });
    assert.equal(forbidden.status, 404);
    await f.api(f.owner, '/api/history/attachments', { chat: f.friendChat, id: friendId, attachments });
    const friendUpdate = await member.take('message-updated');
    assert.equal(friendUpdate.chat, f.peerChat);
    assert.equal(friendUpdate.message.id, friendId);
    assert.equal(friendUpdate.message.attachment.url, url);
    assert.equal((await load(f.member, f.peerChat)).messages.find(item => item.id === friendId).attachment.url, url);
    const stored = new HistoryStore(f.historyPath);
    assert.equal(stored.find(f.owner.id, f.friendChat, friendId).attachment.url, url);
    assert.equal(stored.find(f.member.id, f.peerChat, friendId).attachment.url, url);
    stored.close();

    const groupId = 'pending-group-image';
    const legacyChat = 'group:' + f.attachmentGroup.id;
    const groupChat = legacyChat + ':' + f.attachmentGroup.channels[0].id;
    const existing = { kind: 'image', url: '/media/already-uploaded.png' };
    owner.send({ type: 'message', kind: 'group', groupId: f.attachmentGroup.id, id: groupId,
      attachment: existing, attachments: [existing, placeholder] });
    await member.take('group-message', groupId);
    const result = await f.api(f.owner, '/api/history/attachments', { chat: legacyChat, id: groupId, attachments });
    assert.deepEqual(result.message.attachments.map(item => item.url), [existing.url, url]);
    const groupUpdate = await member.take('message-updated');
    assert.equal(groupUpdate.chat, groupChat);
    assert.deepEqual(groupUpdate.message.attachments.map(item => item.url), [existing.url, url]);
    await f.api(f.owner, '/api/history/revoke', { chat: groupChat, id: groupId });
    const after = await load(f.member, groupChat);
    assert.equal(after.messages.find(item => item.id === groupId).attachment, null);
  });

  await t.test('cooldown traffic still reaches QQA and legacy outbox frames replay with public IDs', async () => {
    const { PlatformConnector } = await import('./platform-connector.js');
    const seen = [];
    const connector = new PlatformConnector({ webChat: { receive: item => seen.push(item) }, log: () => {} });
    t.after(() => connector.close());
    const endpoint = new URL('/connect', f.base.replace(/^http/, 'ws'));
    endpoint.search = new URLSearchParams(f.agentParams(f.agent));
    connector.configure({ url: endpoint.href });
    await until(() => connector.status === 'connected', 'connector handshake');

    const groupId = f.group.id;
    for (let index = 1; index <= 4; index++) {
      member.send({ type: 'message', kind: 'group', groupId, id: 'pace-' + index, text: 'group traffic ' + index });
      const frame = await agent.take('group-message', 'pace-' + index);
      assert.equal(frame.paceLimited, index === 4);
      if (index === 4) {
        assert.equal(frame.mentioned, false);
        assert.equal(frame.mayRespond, false);
        assert.equal(frame.userId, f.member.publicId);
        assert.equal(frame.ownerId, f.owner.publicId);
        assert.equal(frame.groupOwnerId, f.owner.publicId);
        assert.deepEqual(frame.groupRoster.map(item => item.id).sort(), [f.owner.publicId, f.member.publicId].sort());
        assert.ok(frame.groupBots.every(item => item.ownerId === f.owner.publicId));
        assert.ok(frame.groupRoster.every(item => /^\d{8}$/.test(item.id)));
      }
    }

    member.send({ type: 'message', kind: 'group', groupId, id: 'after-cooldown', text: 'called directly', mentions: [f.agent.id] });
    const mentioned = await agent.take('group-message', 'after-cooldown');
    assert.equal(mentioned.mayRespond, true);
    assert.equal(mentioned.paceLimited, false);
    // The relay selects one socket per bot. Exercise the connector with an independent offline bot replay.
    connector.close();
    endpoint.search = new URLSearchParams(f.agentParams(f.offline));
    connector.configure({ url: endpoint.href });
    const replay = await until(() => seen.find(frame => frame.messageId === 'old-outbox'), 'legacy replay');
    assert.equal(replay.userId, f.member.publicId);
    assert.equal(replay.mayRespond, false);
    assert.equal(replay.mentioned, false);
    assert.equal(replay.ownerId, f.owner.publicId);
    assert.equal(replay.groupRoster.length, 2);
    await until(() => seen.find(frame => frame.messageId === 'pace-4'), 'offline cooldown traffic');
    for (let index = 1; index <= 4; index++) {
      member.send({ type: 'message', kind: 'group', groupId, id: 'connector-' + index, text: 'connector traffic ' + index });
    }
    const limited = await until(() => seen.find(frame => frame.messageId === 'connector-4'), 'connector live cooldown traffic');
    assert.deepEqual([limited.mayRespond, limited.paceLimited, limited.mentioned], [false, true, false]);
    connector.close();
  });

  await t.test('private business frames expose public IDs and both reply address formats route', async () => {
    owner.send({ type: 'message', id: 'private-public', agentId: f.agent.id, peerId: f.owner.id, text: 'hello' });
    const frame = await agent.take('private-message', 'private-public');
    assert.deepEqual([frame.userId, frame.peerId, frame.ownerId, frame.agentUserId], Array(4).fill(f.owner.publicId));
    assert.equal(frame.senderIsOwner, true);
    agent.send({ type: 'ack', id: frame.id });

    for (const [id, peerId] of [['reply-public', f.owner.publicId], ['reply-legacy', f.owner.id]]) {
      agent.send({ type: 'private-reply', id, peerId, text: 'hello back' });
      assert.equal((await owner.take('private-message', id)).text, 'hello back');
    }
  });

  await t.test('ping and agent ack bypass quota, user and each agent have separate buckets', async () => {
    const baseline = (await f.api(f.owner, '/metrics')).acks;
    for (let i = 0; i < 30; i++) owner.send({ type: 'noop' });
    owner.send({ type: 'ping' });
    await owner.take('pong');

    for (let i = 0; i < 185; i++) agent.send({ type: 'ack', id: 'delivered-' + i });
    agent.send({ type: 'private-reply', id: 'after-acks', peerId: f.owner.publicId, text: 'agent quota still available' });
    await owner.take('private-message', 'after-acks');

    for (let i = 0; i < 180; i++) agent.send({ type: 'noop' });
    agent.send({ type: 'private-reply', id: 'blocked-reply', peerId: f.owner.publicId, text: 'quota exceeded' });
    agent.send({ type: 'ack', id: 'after-cap' });
    agent.send({ type: 'ping' });
    await agent.take('pong');
    sibling.send({ type: 'private-reply', id: 'sibling-reply', peerId: f.owner.publicId, text: 'separate agent quota' });
    await owner.take('private-message', 'sibling-reply');
    assert.equal((await f.api(f.owner, '/metrics')).acks, baseline + 186);
    const history = await f.api(f.owner, '/api/history?' + new URLSearchParams({ chat: 'bot:' + f.agent.id }));
    assert.equal(history.messages.some(item => item.id === 'blocked-reply'), false);
  });

  await t.test('member, admin and friend revoke update peer history and persisted shards', async subtest => {
    const revoke = (actor, chat, id) => f.api(actor, '/api/history/revoke', { chat, id });
    const read = async (actor, chat, id) => {
      const result = await f.api(actor, '/api/history?' + new URLSearchParams({ chat }));
      return result.messages.find(msg => msg.id === id);
    };
    const redacted = item => {
      assert.equal(item?.revoked, true);
      assert.equal(item.text, '');
      assert.equal(item.attachment, null);
      assert.equal(item.attachments, undefined);
    };

    assert.equal((await read(f.owner, f.groupChat, 'legacy-mixed')).text, 'original content');
    await revoke(f.member, f.groupChat, 'legacy-mixed');
    const groupUpdate = await owner.take('message-revoked', 'legacy-mixed');
    assert.equal(groupUpdate.byAdmin, false);
    redacted(await read(f.owner, f.groupChat, 'legacy-mixed'));

    await revoke(f.owner, f.legacyChat, 'legacy-admin');
    assert.equal((await member.take('message-revoked', 'legacy-admin')).byAdmin, true);
    redacted(await read(f.member, f.groupChat, 'legacy-admin'));

    await revoke(f.owner, f.friendChat, 'friend-revoke');
    const privateUpdate = await member.take('message-revoked', 'friend-revoke');
    assert.equal(privateUpdate.chat, f.peerChat);
    redacted(await read(f.member, f.peerChat, 'friend-revoke'));
    await until(() => {
      const persisted = new HistoryStore(f.historyPath);
      const items = [
        persisted.find(f.owner.id, f.legacyChat, 'legacy-mixed'),
        persisted.find(f.member.id, f.legacyChat, 'legacy-admin'),
        persisted.find(f.member.id, f.peerChat, 'friend-revoke'),
      ];
      if (!items.every(item => item?.revoked)) return false;
      items.forEach(redacted);
      return true;
    }, 'revocations persisted');

    const journalPath = path.join(f.data, 'revoke-pending.json');
    const journal = () => JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    await until(() => journal().length === 0, 'prior revoke journal drained');
    const rename = fs.renameSync;
    let writeFailures = 0;
    const injection = subtest.mock.method(fs, 'renameSync', (sourcePath, targetPath) => {
      if (path.dirname(targetPath) === f.historyPath + '.d' && path.basename(targetPath).startsWith(f.member.id + '_friend_')) {
        writeFailures++;
        throw new Error('fixture simulates peer history write failure');
      }
      return rename(sourcePath, targetPath);
    });
    try {
      await revoke(f.owner, f.friendChat, 'retry-revoke');
      redacted(await read(f.member, f.peerChat, 'retry-revoke'));
      await until(() => writeFailures > 0 && journal().some(item => item.messageId === 'retry-revoke'), 'failed write retained in journal');
      assert.equal(new HistoryStore(f.historyPath).find(f.member.id, f.peerChat, 'retry-revoke').revoked, false);
    } finally {
      injection.mock.restore();
    }
    await revoke(f.owner, f.friendChat, 'retry-revoke');
    await until(() => journal().length === 0, 'peer write recovered and journal drained');
    redacted(new HistoryStore(f.historyPath).find(f.member.id, f.peerChat, 'retry-revoke'));
  });
});

test('unconfirmed private frames replay in order across disconnect and process restart', async t => {
  const f = await fixture(t, { separateProcess: true });
  let owner = f.userWire(f.owner);
  let agent = f.agentWire(f.agent);
  const sibling = f.agentWire(f.sibling);
  await Promise.all([owner.take('ready'), agent.take('ready'), sibling.take('ready')]);
  const pending = () => {
    const persisted = JSON.parse(fs.readFileSync(path.join(f.data, 'outbox.json'), 'utf8'));
    return Object.values(persisted.boxes).flatMap(box => box.items).map(frame => frame.id);
  };
  const send = id => owner.send({ type: 'message', id, agentId: f.agent.id, peerId: f.owner.id, text: id });
  send('unconfirmed-live');
  await agent.take('private-message', 'unconfirmed-live');
  assert.deepEqual(pending(), ['old-outbox', 'unconfirmed-live']);
  await agent.disconnect();
  send('queued-second');
  await owner.take('message-ack', 'queued-second');
  await until(() => pending().includes('queued-second'), 'offline private message saved');

  agent = f.agentWire(f.agent);
  await agent.take('ready');
  for (const id of ['unconfirmed-live', 'queued-second']) {
    const replay = await agent.take('private-message');
    assert.equal(replay.id, id);
    assert.equal(replay.replayed, true);
  }
  sibling.send({ type: 'ack', id: 'unconfirmed-live' });
  sibling.send({ type: 'ping' });
  await sibling.take('pong');
  assert.ok(pending().includes('unconfirmed-live'));

  agent.send({ type: 'ack', id: 'unconfirmed-live' });
  agent.send({ type: 'ping' });
  await agent.take('pong');
  assert.deepEqual(pending(), ['old-outbox', 'queued-second']);
  await f.stop();
  await f.start();

  owner = f.userWire(f.owner);
  agent = f.agentWire(f.agent);
  await Promise.all([owner.take('ready'), agent.take('ready')]);
  assert.equal((await agent.take('private-message')).id, 'queued-second');
  agent.send({ type: 'ack', id: 'queued-second' });
  agent.send({ type: 'ping' });
  await agent.take('pong');
  assert.deepEqual(pending(), ['old-outbox']);
  await agent.disconnect();
  agent = f.agentWire(f.agent);
  await agent.take('ready');
  send('fresh-after-ack');
  assert.equal((await agent.take('private-message')).id, 'fresh-after-ack');
});

test('connector acknowledges replayed private frames without processing them twice', async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'qqa-connector-replay-'));
  const received = [];
  const connector = new PlatformConnector({ dataDir, webChat: { receive: msg => received.push(msg.messageId) }, log: () => {} });
  t.after(async () => {
    connector.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const url = 'ws://127.0.0.1:' + server.address().port + '/connect?role=agent&agentId=fixture&secret=fixture';
  let connecting = once(server, 'connection');
  connector.configure({ url });
  const frame = { type: 'private-message', id: 'same-id', userId: 'owner', text: 'hello' };
  for (let i = 0; i < 2; i++) {
    const [ws] = await connecting;
    const ack = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'ready' }));
    ws.send(JSON.stringify({ ...frame, replayed: i > 0 }));
    assert.equal(JSON.parse(String((await ack)[0])).id, frame.id);
    if (i === 0) {
      connecting = once(server, 'connection');
      connector.close();
      connector.start();
    }
  }
  assert.deepEqual(received, ['same-id']);
});
