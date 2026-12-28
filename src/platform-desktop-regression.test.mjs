import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { readAsarEntries, verifyPreloadContract } from '../scripts/verify-agentchat-package.mjs';
import { PlatformConnector } from './platform-connector.js';

const desktop = fs.readFileSync(new URL('../electron/platform-main.js', import.meta.url), 'utf8');
const patcher = new URL('../platform-ui/site/AgentChat-Patch.ps1', import.meta.url);
const runFile = promisify(execFile);

function desktopFunction(name, context) {
  const declaration = desktop.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(declaration, name);
  return runInNewContext(`${declaration[0]}\n${name}`, context);
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-desktop-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function archive(version) {
  const pkg = Buffer.from('\uFEFF' + JSON.stringify({ version }));
  const entry = { offset: '0', size: pkg.length };
  const metadata = Buffer.from(JSON.stringify({ files: { 'package.json': entry, 'Readme': entry, 'README': entry } }));
  const header = Buffer.alloc(16 + Math.ceil(metadata.length / 4) * 4);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(header.length - 8, 4);
  header.writeUInt32LE(header.length - 12, 8);
  header.writeUInt32LE(metadata.length, 12);
  metadata.copy(header, 16);
  return Buffer.concat([header, pkg]);
}

test('Windows patcher reads the same package version as the desktop after replacing ASAR', {
  skip: process.platform !== 'win32', timeout: 45000
}, async (t) => {
  const dir = tempDir(t);
  const resources = path.join(dir, 'resources');
  fs.mkdirSync(path.join(resources, 'app'), { recursive: true });
  const asar = path.join(resources, 'app.asar');
  fs.writeFileSync(asar, archive('2.5.31'));
  fs.writeFileSync(path.join(resources, 'app', 'package.json'), '{"version":"2.5.1"}');
  const packed = path.join(dir, 'Agent-Chat-2.5.32.asar.deflate');
  fs.writeFileSync(packed, deflateRawSync(archive('2.5.32')));
  const script = path.join(dir, 'patch.ps1');
  // Windows PowerShell 5.1 needs a BOM to read Chinese string literals as UTF-8.
  const source = fs.readFileSync(patcher, 'utf8');
  fs.writeFileSync(script, '\uFEFF' + source.replace(/^\uFEFF/, ''));
  await runFile('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-AppRoot', dir, '-DownloadDir', dir, '-PatchFile', packed, '-Quiet', '-NoInstall', '-NoBrowser',
  ], { env: { ...process.env, LOCALAPPDATA: dir }, timeout: 40000 });

  const currentVersion = desktopFunction('currentAppVersion', {
    root: asar, path,
    fs: { readFileSync: () => readAsarEntries(fs.readFileSync(asar)).get('package.json').toString('utf8') },
    app: { getVersion: () => '2.5.31' },
  });
  assert.equal(currentVersion(), '2.5.32');
  const checkUpdate = desktopFunction('checkUpdate', {
    currentAppVersion: currentVersion, pendingUpdate: null,
    OFFICIAL_SERVER: 'https://official.invalid',
    compareSemver: desktopFunction('compareSemver', {}),
    apiBase: () => 'https://example.invalid',
    fetchJson: async url => {
      assert.equal(new URL(url).searchParams.get('current'), '2.5.32');
      return { available: true, latest: '2.5.32' };
    },
  });
  const result = await checkUpdate();
  assert.equal(result.ok, true);
  assert.equal(result.current, '2.5.32');
  assert.equal(result.latest, result.current);
  assert.equal(result.available, false);
  assert.deepEqual(fs.readFileSync(asar + '.bak'), archive('2.5.31'));
  assert.equal(fs.readFileSync(path.join(resources, 'app', 'package.json'), 'utf8'), '{"version":"2.5.1"}');
});

test('QQA restores the saved connection and detects a silent disconnect', { timeout: 10000 }, async (t) => {
  const dir = tempDir(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: false });
  const original = new PlatformConnector({ webChat: {}, dataDir: dir, log: () => {} });
  let restored;
  t.after(() => {
    original.close();
    restored?.close();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  await once(server, 'listening');
  const firstConnection = once(server, 'connection');
  const url = new URL(`ws://127.0.0.1:${server.address().port}/`);
  url.search = new URLSearchParams({ role: 'agent', agentId: 'test-agent', secret: randomBytes(16).toString('hex') });
  original.configure({ url });
  const [first] = await firstConnection;
  const firstClosed = once(first, 'close');
  original.close();
  await firstClosed;

  restored = new PlatformConnector({ webChat: {}, dataDir: dir, log: () => {} });
  const nextConnection = once(server, 'connection');
  restored.start();
  const [peer] = await nextConnection;
  assert.equal(restored.info().agentId, 'test-agent');
  const ready = once(restored.socket, 'message');
  peer.send(JSON.stringify({ type: 'ready' }));
  await ready;
  assert.equal(restored.info().status, 'connected');
  const closed = once(restored.socket, 'close');
  t.mock.timers.tick(60000);
  await closed;
  assert.equal(restored.info().status, 'disconnected');
  assert.ok(restored.timer);
  assert.equal(restored.retryDelay, 10000);
  restored.setEnabled(false);
  assert.equal(restored.timer, null);
  const disabled = new PlatformConnector({ webChat: {}, dataDir: dir });
  disabled.start();
  assert.equal(disabled.socket, null);
});

test('desktop boot retries saved QQA service when the network starts late', async (t) => {
  const dir = tempDir(t);
  const token = randomBytes(32).toString('hex');
  const origin = 'https://example.invalid';
  fs.writeFileSync(path.join(dir, 'accounts.json'), '{"accounts":[{"id":"test-owner"}]}');
  fs.writeFileSync(path.join(dir, 'platform-session.json'), JSON.stringify({ token, cloudOrigin: origin }));
  const waits = [];
  let attempts = 0;
  const restore = desktopFunction('restoreLocalBotServicesOnBoot', {
    dataDir: dir, fs, path, OFFICIAL_SERVER: origin, quitting: false,
    localBotBinding: () => null,
    delay: async ms => waits.push(ms),
    localServices: {
      rootDir: path.join(dir, 'missing'), directory: () => dir, origin: () => origin,
      requestBinding: async (saved, options) => {
        assert.ok(saved === token);
        assert.equal(options.create, false);
        if (++attempts < 3) throw new Error('network unavailable');
      },
    },
  });
  await restore();
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [5000, 10000]);
});

test('silent boot skips the renderer and every native dialog until the user requests the window', async () => {
  const calls = [];
  const methods = ['showOpenDialog', 'showMessageBox', 'showErrorBox'];
  const context = {
    userRequestedShow: false, window: null, app: { isReady: () => true },
    createWindow: () => {
      calls.push('window');
      context.window = {};
    },
    dialog: Object.fromEntries(methods.map(method => [method, () => calls.push(method)])),
    process: { env: {} },
    notifyPendingPatchFailure: desktopFunction('notifyPendingPatchFailure', {
      consumePendingPatchFailure: () => null,
    }),
    tidyPatchLeftovers() {}, defaultServer: () => '',
    startDaemon: async () => ({ ok: true }),
    fs: { writeFileSync() {} }, path, os, currentAppVersion: () => '2.5.32',
    restoreLocalBotServicesOnBoot: async () => {},
    keepAwake() {}, readSettings: () => ({ autostart: false }),
    setTimeout() {}, setInterval() {}, UPDATE_INTERVAL: 1800000, updateTimer: null,
  };
  const show = desktopFunction('showDesktopDialog', context);
  await desktopFunction('start', context)();
  assert.doesNotMatch(desktop, /\bdialog\s*\.\s*show/);
  for (const method of methods) show(method);
  assert.deepEqual(calls, []);
  desktopFunction('openFromUser', context)();
  for (const method of methods) show(method);
  assert.deepEqual(calls, ['window', ...methods]);
});

test('desktop preload exposes the local collaboration bridge', () => {
  const preload = fs.readFileSync(new URL('../electron/platform-preload.js', import.meta.url));
  verifyPreloadContract(new Map([['electron/platform-preload.js', preload]]));
  assert.match(preload.toString('utf8'), /collabBridge: \(\) => ipcRenderer\.invoke\('agentchat:collab-bridge'\)/);
  assert.match(desktop, /ipcMain\.handle\('agentchat:collab-bridge'/);
});
