import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { PlatformConnector } from './platform-connector.js';

test('QQA restores a saved connection and backs off until the platform is ready', { timeout: 10000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-connector-test-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const config = path.join(dataDir, 'platform', 'connector.json');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, '\uFEFF' + JSON.stringify({
    enabled: true,
    url: `ws://127.0.0.1:${server.address().port}/?role=agent&agentId=123&secret=test-fixture`,
  }));
  const connector = new PlatformConnector({ dataDir, webChat: {}, log() {} });
  t.after(async () => {
    connector.close();
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  async function opened(action) {
    const accepted = once(server, 'connection');
    action();
    const opened = once(connector.socket, 'open');
    const [[peer]] = await Promise.all([accepted, opened]);
    return peer;
  }
  async function disconnect(peer) {
    const closed = once(connector.socket, 'close');
    peer.terminate();
    await closed;
  }

  const first = await opened(() => connector.start());
  assert.equal(connector.info().agentId, '123');
  assert.equal(connector.info().status, 'connecting');
  await disconnect(first);
  t.mock.timers.tick(4999);
  assert.equal(connector.socket, null);

  const second = await opened(() => t.mock.timers.tick(1));
  await disconnect(second);
  t.mock.timers.tick(9999);
  connector.start();
  assert.equal(connector.socket, null);

  const third = await opened(() => t.mock.timers.tick(1));
  const ready = once(connector.socket, 'message');
  third.send(JSON.stringify({ type: 'ready' }));
  await ready;
  assert.equal(connector.info().status, 'connected');
  await disconnect(third);

  await opened(() => t.mock.timers.tick(5000));
  const oldClosed = once(connector.socket, 'close');
  connector.setEnabled(false);
  const disabled = new PlatformConnector({ dataDir, webChat: {}, log() {} });
  disabled.start();
  assert.equal(disabled.socket, null);
  const replacement = await opened(() => connector.setEnabled(true));
  await oldClosed;
  const replacementReady = once(connector.socket, 'message');
  replacement.send(JSON.stringify({ type: 'ready' }));
  await replacementReady;
  assert.equal(connector.info().status, 'connected');
});
