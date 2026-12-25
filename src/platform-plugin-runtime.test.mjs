import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginRuntime, buildStarterPluginZip, buildStoredZip, unzipBuffer } from './platform-plugin-runtime.js';
import { MarketService } from './platform-market.js';

test('PluginRuntime + buildStarterPluginZip round-trip: install, panel UI, route invoke, message hook, uninstall', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-plugin-test-'));
  try {
    const zip = buildStarterPluginZip();
    const entries = unzipBuffer(zip);
    assert.ok(entries.some((e) => e.name === 'plugin.json'));
    assert.ok(entries.some((e) => e.name === 'index.js'));
    assert.ok(entries.some((e) => e.name === 'panel.html'));
    assert.ok(entries.some((e) => e.name === 'README.md'));
    const manifestEntry = JSON.parse(entries.find((e) => e.name === 'plugin.json').data.toString('utf8'));
    assert.equal(manifestEntry.ui?.entry, 'panel.html');

    const rt = new PluginRuntime({ dataDir: tmp, appVersion: '3.0.4', log: () => {} });
    const installed = await rt.install(zip, { source: 'test', itemKey: 'starter' });
    assert.equal(installed.ok, true);
    assert.equal(installed.id, 'agentchat-starter');

    const listed = rt.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'agentchat-starter');
    assert.equal(listed[0].enabled, true);
    assert.equal(listed[0].loaded, true);
    assert.equal(listed[0].hasPanel, true);
    assert.equal(listed[0].panelEntry, 'panel.html');
    assert.equal(listed[0].panelTitle, '示例插件面板');
    assert.deepEqual(listed[0].routes, ['GET /hello', 'POST /echo']);

    // Panel asset serving & traversal protection
    const panelAsset = rt.readPanelAsset('agentchat-starter');
    assert.ok(panelAsset);
    assert.match(panelAsset.contentType, /text\/html/);
    assert.match(panelAsset.data.toString('utf8'), /\/api\/plugin\/agentchat-starter\/hello/);
    assert.equal(rt.readPanelAsset('agentchat-starter', '../state.json'), null);
    assert.equal(rt.readPanelAsset('agentchat-starter', 'C:\\Windows\\win.ini'), null);

    const bundle = rt.getPanelBundle('agentchat-starter');
    assert.equal(bundle.ok, true);
    assert.equal(bundle.id, 'agentchat-starter');
    assert.match(bundle.html, /Agent Chat 插件面板示例/);

    // Dispatch a message hook and confirm /hello returns updated state
    await rt.dispatch('message', { kind: 'group', senderName: 'Tester', text: 'hello plugin' });

    let statusCode = 0;
    let bodyText = '';
    const fakeRes = {
      writeHead(code) { statusCode = code; },
      end(chunk) { bodyText = String(chunk || ''); },
    };
    const handled = await rt.handleHttp('GET', '/api/plugin/agentchat-starter/hello', {}, fakeRes, null);
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    const json = JSON.parse(bodyText);
    assert.equal(json.ok, true);
    assert.equal(json.id, 'agentchat-starter');
    assert.equal(json.messageCount, 1);
    assert.equal(json.lastMessage?.text, 'hello plugin');

    // invokeRoute bridge works for both GET /hello and POST /echo (including Desktop IPC mode)
    const invGet = await rt.invokeRoute('agentchat-starter', { method: 'GET', subPath: '/hello' });
    assert.equal(invGet.ok, true);
    assert.equal(invGet.status, 200);
    assert.equal(invGet.json?.messageCount, 1);

    const invPost = await rt.invokeRoute('agentchat-starter', {
      method: 'POST',
      subPath: '/echo',
      body: { text: 'hi from panel' },
    });
    assert.equal(invPost.ok, true);
    assert.equal(invPost.status, 200);
    assert.equal(invPost.json?.received?.text, 'hi from panel');

    // Disabling hides panel bundle safely
    await rt.setEnabled('agentchat-starter', false);
    const disabledBundle = rt.getPanelBundle('agentchat-starter');
    assert.equal(disabledBundle.ok, false);
    await rt.setEnabled('agentchat-starter', true);

    // Restart simulation via new PluginRuntime instance + loadAllEnabled (persisted messageCount via dataDir)
    const rt2 = new PluginRuntime({ dataDir: tmp, appVersion: '3.0.4', log: () => {} });
    await rt2.loadAllEnabled();
    const listed2 = rt2.list();
    assert.equal(listed2.length, 1);
    assert.equal(listed2[0].loaded, true);
    const invAfterRestart = await rt2.invokeRoute('agentchat-starter', { method: 'GET', subPath: '/hello' });
    assert.equal(invAfterRestart.json?.messageCount, 1);

    await rt2.uninstall('agentchat-starter');
    assert.equal(rt2.list().length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MarketService.isInstallablePluginZip distinguishes installable vs external tool zip', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-market-test-'));
  try {
    const market = new MarketService({ dataDir: tmp });
    const goodZip = path.join(tmp, 'good.zip');
    const nestedZip = path.join(tmp, 'nested.zip');
    const toolZip = path.join(tmp, 'tool.zip');

    fs.writeFileSync(goodZip, buildStarterPluginZip());
    fs.writeFileSync(nestedZip, buildStoredZip([
      { name: 'my-plugin\\plugin.json', data: '{"id":"p1","name":"p1","version":"1.0.0"}' },
      { name: 'my-plugin\\index.js', data: 'export default () => ({})' },
    ]));
    fs.writeFileSync(toolZip, buildStoredZip([
      { name: 'README.md', data: '# External Installer' },
      { name: 'install.bat', data: 'echo hi' },
    ]));

    assert.equal(market.isInstallablePluginZip(goodZip), true);
    assert.equal(market.isInstallablePluginZip(nestedZip), true);
    assert.equal(market.isInstallablePluginZip(toolZip), false);

    // MarketService.list('plugins') exposes file size and installable flag
    const dstDir = path.join(tmp, 'market', 'plugins');
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(goodZip, path.join(dstDir, 'starter.zip'));
    const listedMarket = await market.list('plugins', { userId: '' });
    assert.equal(listedMarket.length, 1);
    assert.equal(listedMarket[0].installable, true);
    assert.ok(listedMarket[0].size > 500);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
