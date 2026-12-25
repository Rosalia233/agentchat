import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  clearUnsupportedEffortCache,
  closeApiBotTransport,
  requestBotApi,
} from './platform-apibot-transport.js';
import {
  allCommandsOnPath,
  collectCodexCliCandidates,
  createCollabRoutes,
  mergeWindowsRegistryPathEnv,
  readFreshWindowsRegistryPathDirs,
} from './platform-collab.js';
import { createLocalWebBridge } from './platform-local-web.js';
import { MarketService } from './platform-market.js';

const APP_ROOT = path.resolve(import.meta.dirname, '..');

test('fb_82c17a52: unsupportedEffortCache suppresses repeated 400 fallback warnings and preserves temperature', async (t) => {
  clearUnsupportedEffortCache();
  t.after(() => clearUnsupportedEffortCache());

  const requests = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    requests.push(body);
    if (body.thinking) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'thinking is not supported on this gateway' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await closeApiBotTransport();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  });

  const { port } = srv.address();
  const bot = {
    id: 'b_claude',
    apiType: 'anthropic',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'claude-test',
    maxTokens: 2048,
    temperature: 0.7,
    reasoningEffort: 'high',
  };
  const fallbacks = [];
  const r1 = await requestBotApi(bot, 'sk-test', [{ role: 'user', content: 'hi' }], {
    onReasoningFallback: (info) => fallbacks.push(info),
  });
  assert.equal(r1.text, 'ok');
  assert.equal(fallbacks.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].thinking, undefined);
  assert.equal(requests[1].temperature, 0.7);

  // Second request skips sending `thinking` upfront and triggers zero fallback warnings
  const r2 = await requestBotApi(bot, 'sk-test', [{ role: 'user', content: 'hi again' }], {
    onReasoningFallback: (info) => fallbacks.push(info),
  });
  assert.equal(r2.text, 'ok');
  assert.equal(fallbacks.length, 1, 'must not repeat thinking fallback warning on subsequent turns');
  assert.equal(requests.length, 3, 'second call must succeed in a single request without 400 retry');
  assert.equal(requests[2].thinking, undefined);
  assert.equal(requests[2].temperature, 0.7);
});

test('fb_baf69145: plugin author can delist and permanently remove plugin while others are rejected', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-market-del-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const market = new MarketService({ dataDir: dir });
  const zipPath = path.join(market.dir, 'plugins', 'demo-plugin.zip');
  fs.writeFileSync(zipPath, Buffer.from('PK\x05\x06' + '\x00'.repeat(18)));
  market.meta.items['plugins/demo-plugin'] = {
    title: 'Demo Plugin',
    ownerId: 'u_owner',
    ownerName: 'Owner',
    reviewStatus: 'approved',
    createdAt: Date.now(),
  };
  market.meta.delisted['plugins/demo-plugin'] = true;
  fs.writeFileSync(market.metaFile, JSON.stringify(market.meta), 'utf8');

  assert.throws(
    () => market.remove('plugins', 'demo-plugin', 'u_other', false),
    /只能删自己上传的条目/,
  );
  const res = market.remove('plugins', 'demo-plugin', 'u_owner', false);
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(zipPath), false);
  assert.equal(market.meta.items['plugins/demo-plugin'], undefined);
  assert.equal(market.meta.delisted['plugins/demo-plugin'], undefined);
});

test('fb_31aeec61: Windows Registry PATH lookup prefers standalone codex over WindowsApps', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-codex-scan-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mockExecFile = async (_bin, args) => {
    const key = String(args?.[1] || '');
    if (/HKCU/i.test(key)) {
      return {
        stdout: '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    D:\\CodexCLI;%LOCALAPPDATA%\\Microsoft\\WinGet\\Links\r\n\r\n',
      };
    }
    return { stdout: '' };
  };
  const dirs = await readFreshWindowsRegistryPathDirs({
    execFile: mockExecFile,
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
    refresh: true,
  });
  assert.deepEqual(dirs, ['D:\\CodexCLI', 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WinGet\\Links']);

  const standaloneCmd = 'D:\\CodexCLI\\codex.cmd';
  const winAppsExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\resources\\codex.exe';
  const ordered = await allCommandsOnPath(['codex.exe', 'codex.cmd'], {
    platform: 'win32',
    refreshRegistry: true,
    execFile: async (bin, args) => {
      if (bin === 'where.exe') return { stdout: `${winAppsExe}\r\n` };
      return mockExecFile(bin, args);
    },
    existsSync: (p) => p === standaloneCmd || p === winAppsExe,
  });
  assert.equal(ordered[0], standaloneCmd);
  assert.equal(ordered[ordered.length - 1], winAppsExe);
});

test('Phase 3 static UI/runtime assertions: mobile Enter send, temperature, 4 collab bugs, group AI styling', () => {
  const appSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'index.html'), 'utf8');
  const styleSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'style.css'), 'utf8');
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  const csCss = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.css'), 'utf8');
  const collabJs = fs.readFileSync(path.join(APP_ROOT, 'src', 'platform-collab.js'), 'utf8');

  assert.match(htmlSrc, /id="chat-mobile-enter-send"/);
  assert.match(appSrc, /mobileEnterSend/);
  assert.match(appSrc, /syncComposerEnterBehavior/);
  assert.match(styleSrc, /\.is-bot-msg \.bubble/);

  assert.match(csJs, /class="cm-temperature"/);
  assert.match(csJs, /function collabModeLabel/);
  assert.match(csJs, /showParallelConflictModal\(conflict\)/);
  assert.match(csJs, /id="cb-rework-max"/);

  assert.match(csCss, /\.collab-status-dot\.pending/);
  assert.match(csCss, /\.collab-status-dot\.cancelled/);

  assert.equal(/MAX_REVIEW_REWORK_ROUNDS = Math\.max\(0, Math\.min\(4,/.test(collabJs), false);
  assert.match(collabJs, /MAX_REVIEW_REWORK_ROUNDS = Math\.max\(0, Math\.min\(6,/);
});

test('WP6-WP9 static assertions: usage panel wiring, K2 icons/cache tags, 3.0 site integrity, and version 3.0.0', () => {
  const htmlSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.js'), 'utf8');
  const uiAirySrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'ui-airy.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'manifest.webmanifest'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  const siteHtml = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'site', 'index.html'), 'utf8');
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');

  // WP6 usage panel entry points
  assert.match(htmlSrc, /id="workspace-usage"/);
  assert.match(htmlSrc, /data-view="usage"/);
  assert.match(htmlSrc, /usage-panel\.js/);
  assert.match(appSrc, /renderUsagePanel/);
  assert.match(uiAirySrc, /key:\s*'usage'/);
  assert.match(csJs, /__agentChatCollabUsageSummary/);
  assert.match(csJs, /cp-open-usage/);

  // WP8 K2 icons + 8 cache tags + ICO multi-size headers
  const iconTargets = [
    'platform-ui/icons/icon-32.png',
    'platform-ui/icons/icon-180.png',
    'platform-ui/icons/icon-192.png',
    'platform-ui/icons/icon-512.png',
    'platform-ui/icons/icon-maskable-512.png',
    'platform-ui/site/favicon.svg',
    'assets/icon.png',
    'assets/icon.ico',
    'assets/tray.ico',
  ];
  for (const rel of iconTargets) {
    const st = fs.statSync(path.join(APP_ROOT, rel));
    assert.ok(st.size > 0, `expected non-zero icon asset ${rel}`);
  }
  assert.equal(fs.readFileSync(path.join(APP_ROOT, 'assets/icon.ico')).readUInt16LE(4), 7);
  assert.equal(fs.readFileSync(path.join(APP_ROOT, 'assets/tray.ico')).readUInt16LE(4), 4);
  assert.equal((htmlSrc.match(/\?v=k2-20261207/g) || []).length, 3);
  assert.equal((appSrc.match(/\?v=k2-20261207/g) || []).length, 2);
  assert.equal(manifest.background_color, '#0E0E0E');
  assert.equal(manifest.theme_color, '#0E0E0E');
  assert.equal(manifest.icons.filter((i) => i.src.includes('?v=k2-20261207')).length, 3);

  // WP9 3.0 site clean & backwards-compatible hooks preserved
  assert.equal(/snow\.css|snow\/|鲸帽|鱼缸小世界|class="dc"/.test(siteHtml), false);
  for (const requiredId of [
    'hero-win', 'hero-apk', 'dl-win-full', 'dl-win-progress', 'dl-win-pause', 'dl-win-cancel',
    'dl-mac-copy', 'dl-mac-cmd', 'plug-grid', 'supporter-list', 'community-group',
    'reward-open', 'reward-dialog', 'feedback-open', 'feedback-dialog',
    'release-notes-open', 'release-notes-site', 'release-notes-site-title', 'release-notes-site-body',
  ]) {
    assert.ok(siteHtml.includes(`id="${requiredId}"`), `site/index.html missing required hook id=${requiredId}`);
  }
  for (const imgRel of ['v3-collab-dark.png', 'v3-collab-light.png', 'v3-memory-dark.png', 'v3-memory-light.png']) {
    assert.ok(fs.existsSync(path.join(APP_ROOT, 'platform-ui', 'site', 'img', imgRel)), `missing site screenshot ${imgRel}`);
  }

  // Package & encoding sanity
  assert.match(pkg.version, /^3\.0\.\d+$/);
  assert.equal(/[\uFFFD]|锟|锛/.test(`${pkg.description}\n${htmlSrc}\n${siteHtml}`), false);
});

test('v6 ink-black guard in dark mode, rail label threshold, circular presence dots, and feedback button absorption', () => {
  const appSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.js'), 'utf8');
  const uiAiryJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'ui-airy.js'), 'utf8');
  const uiAiryCss = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'ui-airy.css'), 'utf8');

  // Light-only market themes (e.g. Snow Whale) must not block ink-black in dark mode
  assert.match(appSrc, /function isLightOnlyMarketTheme\(customCss\)/);
  assert.match(appSrc, /const skipMarketInDark = dark && isLightOnlyMarketTheme\(rawCustomCss\);/);
  assert.match(appSrc, /const expectedMarketCss = \(expectedDark && isLightOnlyMarketTheme\(rawCustomCss\)\) \? '' : rawCustomCss;/);
  assert.match(uiAiryJs, /const lightOnly = \/\\\[data-theme/);
  assert.match(uiAiryJs, /Boolean\(node && css\.trim\(\) && !\(isDark && lightOnly\)\)/);

  // Rail labels stay visible at default 1360x860 height (hidden only <= 620px)
  assert.equal(/@media\s*\(\s*max-height:\s*840px\s*\)/.test(uiAiryCss), false);
  assert.match(uiAiryCss, /@media\s*\(\s*max-height:\s*620px\s*\)\s*\{[\s\S]*?\.v6-rail-label\s*\{\s*display:\s*none;\s*\}/);

  // Circular offline presence dot (no glowing red square), monochrome pin mask, and hidden floating feedback button
  const offlineRule = uiAiryCss.match(/html\.airy-v6-on #conversations \.presence\.offline\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(offlineRule, 'missing html.airy-v6-on #conversations .presence.offline rule');
  assert.equal(/#ef4444/i.test(offlineRule), false);
  assert.match(uiAiryCss, /html\.airy-v6-on #conversations \.presence\s*\{[^}]*border-radius:\s*50%\s*!important/);
  assert.match(uiAiryCss, /html\.airy-v6-on #conversations \.pin-mark\s*\{[^}]*-webkit-mask:/);
  assert.match(uiAiryCss, /html\.airy-v6-on \.feedback-admin-float\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(uiAiryJs, /menuPop\('v6-feedback-pop'/);
  assert.match(uiAiryJs, /adminFeedbackBadge:\s*true/);
});

test('download toast promotes to popover top layer above lightboxes and lightbox download button provides feedback', () => {
  const marketSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'market.js'), 'utf8');
  const marketMin = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'market.min.js'), 'utf8');
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');

  for (const src of [marketSrc, marketMin]) {
    assert.match(src, /z-index:\s*2147483000/);
    assert.match(src, /setAttribute\(["']popover["'],\s*["']manual["']\)/);
    assert.match(src, /showPopover/);
  }
  assert.match(csJs, /function openImageLightbox[\s\S]*?querySelector\(['"]#cil-dl['"]\)[\s\S]*?dlBtn\.onclick\s*=/);
});

test('fb_d1f41a20: mobile owner relay command and control succeed when local room ownerId differs from cloud hostUserId while strangers stay blocked', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-fb65-'));
  let sseRes = null;
  const rpcReplies = new Map();
  let syncCount = 0;

  const relaySrv = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && u.pathname === '/api/collab-relay/host/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      sseRes = res;
      res.write(`event: host-ready\ndata: ${JSON.stringify({ hostUserId: '1503141196', at: Date.now(), backlogCount: 0 })}\n\n`);
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/collab-relay/host/sync') {
      syncCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    const rpcMatch = u.pathname.match(/^\/api\/collab-relay\/rpc\/([^/]+)\/reply$/);
    if (req.method === 'POST' && rpcMatch) {
      rpcReplies.set(decodeURIComponent(rpcMatch[1]), JSON.parse(rawBody || '{}'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });

  await new Promise((r) => relaySrv.listen(0, '127.0.0.1', r));
  const { port } = relaySrv.address();
  const handler = createCollabRoutes({
    dataDir: root,
    apiBots: { list: () => [] },
    isLocal: () => true,
    body: async (req) => req.payload || {},
    json: (res, status, data) => Object.assign(res, { status, data }),
  });

  const callCollab = async (method, pathname, payload = {}) => {
    const url = new URL(pathname, 'http://127.0.0.1');
    const res = {};
    await handler({ method, headers: {}, payload }, res, url, { id: '21240935', displayName: 'LocalHost' });
    return res;
  };

  let roomId = '';

  t.after(async () => {
    if (roomId) {
      try { await callCollab('POST', `/api/collab/rooms/${roomId}/stop`, {}); } catch {}
    }
    try { await callCollab('POST', '/api/collab/relay-config', { enabled: false }); } catch {}
    try { sseRes?.end(); } catch {}
    relaySrv.closeAllConnections?.();
    await new Promise((r) => relaySrv.close(r));
    await new Promise((r) => setTimeout(r, 200));
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch (err) {
      if (!err || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) throw err;
    }
  });

  const waitUntil = async (fn, msg, timeoutMs = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timeout waiting for: ${msg}`);
  };

  const created = await callCollab('POST', '/api/collab/rooms', {
    name: 'Mobile Owner Room',
    workspaceDir: root,
    members: [],
  });
  assert.equal(created.status, 201);
  roomId = created.data.room.id;
  assert.equal(created.data.room.ownerId, '21240935');

  const cfgRes = await callCollab('POST', '/api/collab/relay-config', {
    relayBaseUrl: `http://127.0.0.1:${port}`,
    authToken: 'test-relay-token',
    enabled: true,
  });
  assert.equal(cfgRes.status, 200);

  await waitUntil(async () => {
    const cur = await callCollab('GET', '/api/collab/relay-config');
    return sseRes && syncCount >= 1 && cur.data?.config?.hostUserId === '1503141196' ? cur.data : null;
  }, 'relay host-ready sync & hostUserId update');

  // 1) Owner (1503141196) remote co-control succeeds
  sseRes.write(`event: co-control\ndata: ${JSON.stringify({
    rpcId: 'rpc_owner_pause',
    roomId,
    action: 'pause',
    userId: '1503141196',
    displayName: 'wei_feng',
    role: 'owner',
  })}\n\n`);
  const ownerCtrlReply = await waitUntil(() => rpcReplies.get('rpc_owner_pause'), 'owner co-control rpc reply');
  assert.equal(ownerCtrlReply.ok, true);
  assert.equal(ownerCtrlReply.result?.ok, true);

  // 2) Owner (1503141196) remote co-command bypasses stranger/co-commander block
  sseRes.write(`event: co-command\ndata: ${JSON.stringify({
    id: 'cmd_owner_mobile',
    roomId,
    userId: '1503141196',
    displayName: 'wei_feng',
    role: 'owner',
    prompt: '手机端机主测试指令',
  })}\n\n`);
  await waitUntil(async () => {
    const r = await callCollab('GET', `/api/collab/rooms/${roomId}`);
    return (r.data?.room?.messages || []).length > 0 ? r.data.room : null;
  }, 'owner co-command processed');
  await callCollab('POST', `/api/collab/rooms/${roomId}/stop`, {}).catch(() => {});

  const afterOwner = await callCollab('GET', `/api/collab/rooms/${roomId}`);
  const ownerTexts = (afterOwner.data?.room?.messages || []).map((m) => String(m.text || '')).join('\n');
  assert.equal(/你不是该协作室的副指挥成员|已拦截副指挥/.test(ownerTexts), false);

  // 3) Stranger (99999999) co-control & co-command MUST remain blocked
  sseRes.write(`event: co-control\ndata: ${JSON.stringify({
    rpcId: 'rpc_stranger_pause',
    roomId,
    action: 'pause',
    userId: '99999999',
    displayName: 'stranger',
    role: 'co-commander',
  })}\n\n`);
  const strangerCtrlReply = await waitUntil(() => rpcReplies.get('rpc_stranger_pause'), 'stranger co-control rpc reply');
  assert.equal(strangerCtrlReply.ok, false);
  assert.match(String(strangerCtrlReply.error || ''), /你不是该工作流的激活副指挥/);

  sseRes.write(`event: co-command\ndata: ${JSON.stringify({
    id: 'cmd_stranger',
    roomId,
    userId: '99999999',
    displayName: 'stranger',
    role: 'co-commander',
    prompt: '陌生人越权尝试',
  })}\n\n`);
  const strangerBlocked = await waitUntil(async () => {
    const r = await callCollab('GET', `/api/collab/rooms/${roomId}`);
    return (r.data?.room?.messages || []).find((m) => /已拦截副指挥「stranger」指令/.test(String(m.text || '')));
  }, 'stranger co-command security block');
  assert.match(String(strangerBlocked.text || ''), /你不是该协作室的副指挥成员/);

  // 4) UI auto-config also syncs hostUid
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  assert.match(csJs, /async function ensureHostRelayAutoConfigured[\s\S]*?hostUserId:\s*hostUid/);
});

function createAgentChatSaveFileHarness({ desktop = null, showSaveFilePicker = null, askPref = null, userAgent = '' } = {}) {
  const marketSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'market.js'), 'utf8');
  const sliceMatch = marketSrc.match(/const DOWNLOAD_ASK_KEY[\s\S]*?window\.agentChatSaveFile = agentChatSaveFile;/);
  assert.ok(sliceMatch, 'agentChatSaveFile block exists in market.js');
  const clicked = [];
  const toasts = [];
  const events = [];
  const store = new Map();
  if (askPref !== null) store.set('ac.downloadAskLocation', askPref);
  const createdObjUrls = [];
  const windowObj = {
    location: { href: 'https://agent-chat.top/app', origin: 'https://agent-chat.top' },
    AgentChatDesktop: desktop,
    showSaveFilePicker,
    dispatchEvent: (ev) => events.push(ev),
  };
  const sandbox = vm.createContext({
    window: windowObj,
    navigator: { userAgent },
    document: {
      body: { append() {} },
      createElement: (tag) => {
        const el = { tag, style: {}, href: '', download: '', click() { clicked.push({ href: el.href, download: el.download }); }, remove() {} };
        return el;
      },
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    URL: Object.assign(URL, {
      createObjectURL: (b) => { const u = `blob:mock/${createdObjUrls.length}`; createdObjUrls.push({ u, b }); return u; },
      revokeObjectURL: () => {},
    }),
    Blob,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    showMarketDownloadToast: (opts) => toasts.push(opts),
    fetch: async () => new Response(new Blob(['hello-bytes'], { type: 'image/png' }), { status: 200 }),
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(sliceMatch[0], sandbox);
  return { saveFile: sandbox.window.agentChatSaveFile, clicked, toasts, events };
}

test('downloads prompt save location before saving across native 3.0 shell, showSaveFilePicker, and legacy chooseDownloadDir', async () => {
  const marketMin = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'market.min.js'), 'utf8');
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.js'), 'utf8');
  const appMin = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.min.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'index.html'), 'utf8');
  const styleCss = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'style.css'), 'utf8');

  const buildHarness = createAgentChatSaveFileHarness;

  // 1) Native 3.0 desktop shell skips JS pickers and lets Electron will-download handle Save-As once
  let pickerCalls = 0;
  let dirCalls = 0;
  const nativeRun = buildHarness({
    desktop: { isDesktop: true, setAskBeforeDownload: async () => ({ ok: true }), chooseDownloadDir: async () => { dirCalls++; return { ok: true }; } },
    showSaveFilePicker: async () => { pickerCalls++; return null; },
  });
  const nativeRes = await nativeRun.saveFile({ url: '/api/market/plugins/p1/download?token=t', filename: 'p1.zip' });
  assert.equal(nativeRes.mode, 'native-will-download');
  assert.equal(pickerCalls, 0);
  assert.equal(dirCalls, 0);
  assert.equal(nativeRun.clicked.length, 1);
  assert.equal(nativeRun.clicked[0].download, 'p1.zip');

  // 2a) Browser / legacy shell with showSaveFilePicker writes chosen file cleanly
  const writtenChunks = [];
  let closed = false;
  const pickerRun = buildHarness({
    showSaveFilePicker: async () => ({
      name: 'custom.png',
      createWritable: async () => ({
        write: async (chunk) => writtenChunks.push(chunk),
        close: async () => { closed = true; },
        abort: async () => {},
      }),
    }),
  });
  const pickedRes = await pickerRun.saveFile({ url: 'https://agent-chat.top/files/pic', filename: '输出图片' });
  assert.equal(pickedRes.savedViaPicker, true);
  assert.equal(pickedRes.filename, 'custom.png');
  assert.equal(closed, true);
  assert.equal(writtenChunks.length, 1);
  assert.equal(pickerRun.clicked.length, 0);
  assert.match(pickerRun.toasts[0]?.title || '', /已保存：custom\.png/);

  // 2b) User cancels showSaveFilePicker -> returns canceled without fallback
  const abortRun = buildHarness({
    desktop: { isDesktop: true, chooseDownloadDir: async () => { dirCalls++; return { ok: true, dir: 'D:\\X' }; } },
    showSaveFilePicker: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
  });
  const abortRes = await abortRun.saveFile({ url: 'https://agent-chat.top/files/a.zip', filename: 'a.zip' });
  assert.equal(abortRes.canceled, true);
  assert.equal(abortRun.clicked.length, 0);
  assert.equal(dirCalls, 0);

  // 3) Legacy Electron shell where showSaveFilePicker rejects with SecurityError falls back to chooseDownloadDir
  const cancelDirRun = buildHarness({
    desktop: { isDesktop: true, chooseDownloadDir: async () => ({ ok: true, canceled: true }) },
    showSaveFilePicker: async () => { const e = new Error('blocked'); e.name = 'SecurityError'; throw e; },
  });
  const cancelDirRes = await cancelDirRun.saveFile({ url: '/api/market/plugins/p1/download?token=t', filename: 'p1.zip' });
  assert.equal(cancelDirRes.canceled, true);
  assert.equal(cancelDirRun.clicked.length, 0);

  const pickDirRun = buildHarness({
    desktop: { isDesktop: true, chooseDownloadDir: async () => ({ ok: true, canceled: false, dir: 'E:\\MyDownloads' }) },
    showSaveFilePicker: async () => { const e = new Error('blocked'); e.name = 'SecurityError'; throw e; },
  });
  const pickDirRes = await pickDirRun.saveFile({ url: '/api/market/plugins/p1/download?token=t', filename: 'p1.zip' });
  assert.equal(pickDirRes.ok, true);
  assert.equal(pickDirRes.mode, 'desktop-choose-dir');
  assert.equal(pickDirRes.dir, 'E:\\MyDownloads');
  assert.equal(pickDirRun.clicked.length, 1);
  assert.equal(pickDirRun.events[0]?.type, 'agentchat:download-dir-changed');

  // 4) Entry points & bundles static verification
  assert.match(marketMin, /agentChatSaveFile/);
  assert.match(marketMin, /isAskBeforeDownloadEnabled/);
  assert.match(csJs, /function openImageLightbox[\s\S]*?agentChatSaveFile/);
  assert.match(csJs, /#cfm-download'?\)\.onclick[\s\S]*?agentChatSaveFile/);
  assert.match(csJs, /if \(dl\) dl\.onclick[\s\S]*?agentChatSaveFile/);
  assert.match(appSrc, /function fileElement[\s\S]*?agentChatSaveFile/);
  assert.match(appSrc, /function downloadImage[\s\S]*?agentChatSaveFile/);
  assert.match(appSrc, /settings-download-ask/);
  assert.match(appMin, /agentChatSaveFile/);
  assert.match(appMin, /settings-download-ask/);
  assert.match(indexHtml, /id="settings-download-ask"/);
  assert.match(indexHtml, /market\.min\.js\?v=v302-20261207/);
  assert.match(indexHtml, /app\.min\.js\?v=v304-20261208/);
  assert.match(indexHtml, /collab-studio\.css\?v=v302-20261207/);
  assert.match(styleCss, /\.download-ask-toggle\{/);
});

test('mobile / Android WebView skips showSaveFilePicker and preserves sticker filename', async () => {
  const marketMin = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'market.min.js'), 'utf8');
  let mobilePickerCalls = 0;
  const mobileRun = createAgentChatSaveFileHarness({
    userAgent: 'Mozilla/5.0 (Linux; Android 17; V2520A Build/CP2A.260605.016_V000L1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/144.0.7559.132 Mobile Safari/537.36',
    showSaveFilePicker: async () => { mobilePickerCalls++; const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
  });
  const mobileStickerRes = await mobileRun.saveFile({ url: '/media/b0f2863432d8c7956ec37b65.png', filename: '__sticker__' });
  assert.equal(mobilePickerCalls, 0);
  assert.equal(mobileStickerRes.mode, 'mobile-direct');
  assert.equal(mobileStickerRes.filename, 'b0f2863432d8c7956ec37b65.png');
  assert.equal(mobileRun.clicked[0].download, 'b0f2863432d8c7956ec37b65.png');

  const mobileExtRes = await mobileRun.saveFile({ url: '/media/abc.webp', filename: '美图' });
  assert.equal(mobilePickerCalls, 0);
  assert.equal(mobileExtRes.filename, '美图.webp');
  assert.equal(mobileRun.clicked[1].download, '美图.webp');
  assert.match(marketMin, /mobile-direct/);
  assert.match(marketMin, /agentChatSaveFile/);
});

test('collab user message header renders top-right above bubble and places quote action left', () => {
  const csCss = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.css'), 'utf8');
  const headRule = csCss.match(/#workspace-collab \.collab-msg\.is-user \.collab-msg-head\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(headRule, /\border:\s*0;/);
  assert.doesNotMatch(headRule, /\border:\s*2;/);
  assert.match(headRule, /\bjustify-content:\s*flex-end;/);

  const quoteRule = csCss.match(/#workspace-collab \.collab-msg\.is-user \.collab-quote-btn\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(quoteRule, /\border:\s*-1;/);

  const attsRule = csCss.match(/#workspace-collab \.collab-msg\.is-user \.collab-msg-atts\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(attsRule, /\border:\s*2;/);
});

test('codex CLI discovery covers IDE extensions, NVM/scoop/volta/cargo/npm-prefix and UI syncs dropdowns', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-codex-disc-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const customNpmDir = path.join(tmpHome, 'custom-npm-global');
  fs.writeFileSync(path.join(tmpHome, '.npmrc'), `prefix="${customNpmDir}"\n`, 'utf8');

  const vscodeBin = path.join(tmpHome, '.vscode', 'extensions', 'openai.chatgpt-0.4.25', 'bin', 'windows-x86_64', 'codex.exe');
  const cursorBin = path.join(tmpHome, '.cursor', 'extensions', 'openai.chatgpt-0.5.1', 'bin', 'windows-x86_64', 'codex.exe');
  const windsurfBin = path.join(tmpHome, '.windsurf', 'extensions', 'openai.chatgpt-0.4.12', 'bin', 'windows-x86_64', 'codex.exe');
  for (const bin of [vscodeBin, cursorBin, windsurfBin]) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '', 'utf8');
  }

  const winAppsExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe';
  const nvmDir = 'D:\\nvm4w\\nodejs';
  const cands = collectCodexCliCandidates({
    home: tmpHome,
    appData: path.join(tmpHome, 'AppData', 'Roaming'),
    localAppData: path.join(tmpHome, 'AppData', 'Local'),
    programFiles: 'C:\\Program Files',
    env: { NVM_SYMLINK: nvmDir },
    codexWinApp: winAppsExe,
    platform: 'win32',
  });

  for (const expected of [
    path.win32.join(customNpmDir, 'codex.cmd'),
    path.win32.join(nvmDir, 'codex.cmd'),
    path.win32.join(tmpHome, 'scoop', 'shims', 'codex.cmd'),
    path.win32.join(tmpHome, '.volta', 'bin', 'codex.cmd'),
    path.win32.join(tmpHome, '.cargo', 'bin', 'codex.exe'),
    vscodeBin,
    cursorBin,
    windsurfBin,
  ]) {
    assert.ok(cands.includes(expected), `Expected candidate missing: ${expected}`);
  }
  assert.equal(cands[cands.length - 1], winAppsExe, 'WindowsApps Store binary must remain lowest priority after standalone binaries');

  // mergeWindowsRegistryPathEnv merges case-insensitively without mutating input env
  const inputEnv = { PATH: 'C:\\Windows\\System32;D:\\NodeJS' };
  const merged = mergeWindowsRegistryPathEnv(inputEnv, ['d:\\nodejs', 'D:\\NPM\\Global'], 'win32');
  assert.equal(inputEnv.PATH, 'C:\\Windows\\System32;D:\\NodeJS');
  assert.equal(merged.PATH, 'C:\\Windows\\System32;D:\\NodeJS;D:\\NPM\\Global');

  // Backend probe & UI dropdown sync checks
  const collabSrc = fs.readFileSync(path.join(APP_ROOT, 'src', 'platform-collab.js'), 'utf8');
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'index.html'), 'utf8');

  assert.match(collabSrc, /err\?\.code === 9009/);
  assert.match(collabSrc, /detectedConfig:\s*codexConfigDetected/);
  assert.match(csJs, /function syncHarnessesEverywhere\(\)/);
  assert.match(csJs, /apiJson\('\/api\/collab\/harnesses'\)[\s\S]*?syncHarnessesEverywhere\(\)/);
  assert.match(csJs, /#collab-refresh-harness[\s\S]*?syncHarnessesEverywhere\(\)/);
  assert.match(csJs, /saveCustomCliPath[\s\S]*?syncHarnessesEverywhere\(\)/);
  assert.match(csJs, /detectedUnreadyClis/);
  assert.match(csJs, /container\.__syncHarnesses\s*=/);
  assert.match(indexHtml, /collab-studio\.js\?v=v302-20261207/);
});

test('mention bar avatar click inserts @member instead of opening avatar DIY modal', () => {
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  const csCss = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.css'), 'utf8');

  const listenerMatch = csJs.match(
    /document\.addEventListener\('click',\s*\(e\)\s*=>\s*\{\s*const av\s*=\s*e\.target\.closest\?\.\('#workspace-collab \.collab-avatar\[data-member-id\]'\);[\s\S]*?openMemberAvatarDiy\(member\);\s*\},\s*true\);/,
  );
  assert.ok(listenerMatch && listenerMatch[0].length < 600, 'expected capture-phase avatar DIY click listener in collab-studio.js');

  assert.match(
    csJs,
    /const rerender\s*=\s*\(\)\s*=>\s*\{[\s\S]*?renderRosterBar\(\);[\s\S]*?renderMentionBar\(\);[\s\S]*?renderMessages\(\{\s*preserveScroll:\s*true\s*\}\);/,
    'expected openMemberAvatarDiy rerender to also refresh mention bar',
  );
  assert.match(
    csJs,
    /chip\.innerHTML\s*=\s*memberAvatarHtml\(m\.name,\s*m\.role,\s*'',\s*true,\s*m\);\s*[\r\n]+\s*chip\.querySelector\('\.collab-avatar'\)\?\.removeAttribute\('title'\);[\s\n\r]*chip\.onclick\s*=\s*\(\)\s*=>\s*\{[\s\S]*?ta\.value\s*=\s*`@\$\{m\.name\}\s`\s*\+\s*stripLeadingMentionClient/,
    'expected renderMentionBar chip to strip avatar title and insert @member on click',
  );

  const mentionOutlineRule = csCss.match(
    /#workspace-collab #collab-mention-bar \.collab-avatar\[data-member-id\]:hover\s*\{([^}]*)\}/,
  )?.[1] || '';
  assert.match(mentionOutlineRule, /\boutline:\s*none;/);

  const registered = [];
  const diyCalls = [];
  const targetMember = { id: 'm_gemini', name: 'Gemini' };
  const ctx = {
    document: {
      addEventListener(type, fn, capture) {
        registered.push({ type, fn, capture });
      },
    },
    studio: {
      currentRoom: { members: [targetMember] },
    },
    openMemberAvatarDiy(member) {
      diyCalls.push(member);
    },
  };
  vm.runInNewContext(listenerMatch[0], ctx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].type, 'click');
  assert.equal(registered[0].capture, true);
  const captureClick = registered[0].fn;

  const mentionAvatar = {
    dataset: { memberId: 'm_gemini' },
    closest(selector) {
      if (selector === '#workspace-collab .collab-avatar[data-member-id]') return mentionAvatar;
      if (selector === '#collab-mention-bar, .collab-mention-pill') return { className: 'collab-mention-pill' };
      return null;
    },
  };
  let mentionPrevented = false;
  let mentionStopped = false;
  captureClick({
    target: mentionAvatar,
    preventDefault() { mentionPrevented = true; },
    stopPropagation() { mentionStopped = true; },
  });
  assert.equal(mentionPrevented, false);
  assert.equal(mentionStopped, false);
  assert.equal(diyCalls.length, 0);

  const rosterAvatar = {
    dataset: { memberId: 'm_gemini' },
    closest(selector) {
      if (selector === '#workspace-collab .collab-avatar[data-member-id]') return rosterAvatar;
      return null;
    },
  };
  let rosterPrevented = false;
  let rosterStopped = false;
  captureClick({
    target: rosterAvatar,
    preventDefault() { rosterPrevented = true; },
    stopPropagation() { rosterStopped = true; },
  });
  assert.equal(rosterPrevented, true);
  assert.equal(rosterStopped, true);
  assert.deepEqual(diyCalls, [targetMember]);
});

test('collab-studio & cli-bot-ui support local and self-hosted open-source servers while isolating official cloud', (t) => {
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  const cliUiJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'cli-bot-ui.js'), 'utf8');
  const srvJs = fs.readFileSync(path.join(APP_ROOT, 'src', 'platform-server.js'), 'utf8');

  assert.doesNotMatch(csJs, /\bsameOriginDesktopToken\b/);
  assert.match(srvJs, /QQA_COLLAB_OPEN_LOCAL/);
  assert.match(cliUiJs, /AgentChatDesktop\?\.collabBridge/);
  assert.doesNotMatch(cliUiJs, /getCollabBridgeInfo/);

  const blockMatch = csJs.match(
    /function isPrivateOrLoopbackHost\(hostname\)[\s\S]*?function baseCandidates\(\)[\s\S]*?return out;\s*\}/,
  );
  assert.ok(blockMatch, 'expected host & baseCandidates helpers in collab-studio.js');
  const labelMatch = csJs.match(/function engineLabelFor\(target\)[\s\S]*?\n  \}/);
  assert.ok(labelMatch, 'expected engineLabelFor helper in collab-studio.js');

  function makeEnv({ hostname, protocol = 'http:', port = '3320', token = 'u_tok', bridge = null }) {
    const origin = `${protocol}//${hostname}${port ? ':' + port : ''}`;
    const ctx = {
      window: { location: { hostname, protocol, origin } },
      localStorage: { getItem: (k) => (k === 'agent-chat-token' ? token : '') },
      studio: { desktopBridge: bridge, activeEngine: null, rooms: [], forceEngineBase: false },
      readLocalBinding: () => null,
    };
    vm.runInNewContext(`${blockMatch[0]}\n${labelMatch[0]}`, ctx);
    return ctx;
  }

  // 1. Desktop pointed at local server (127.0.0.1:3320) with logged-in user puts same-origin user first, desktopBridge fallback second
  const localEnv = makeEnv({
    hostname: '127.0.0.1',
    port: '3320',
    token: 'user_jwt_1',
    bridge: { baseUrl: 'http://127.0.0.1:3320', token: 'collab_tok_hex' },
  });
  const localCands = localEnv.baseCandidates();
  assert.equal(localCands[0].base, '');
  assert.equal(localCands[0].isDesktopCollab, false);
  assert.equal(localCands[1].base, 'http://127.0.0.1:3320');
  assert.equal(localCands[1].isDesktopCollab, true);
  assert.equal(localEnv.engineLabelFor({ base: '' }), '本机服务器');

  // 2. Self-hosted open-source custom domain in browser allows same-origin Collab Studio
  const customDomainEnv = makeEnv({
    hostname: 'agentchat.my-team.dev',
    protocol: 'https:',
    port: '',
    token: 'oss_tok',
  });
  assert.equal(customDomainEnv.isOfficialCloudHost('agentchat.my-team.dev'), false);
  assert.deepEqual(Array.from(customDomainEnv.baseCandidates(), (c) => c.base), ['']);
  assert.equal(customDomainEnv.engineLabelFor({ base: '' }), '自建服务器');

  // 3. Official cloud domain (agent-chat.top) remains isolated and never adds base: ''
  const cloudEnv = makeEnv({
    hostname: 'agent-chat.top',
    protocol: 'https:',
    port: '',
    token: 'cloud_tok',
    bridge: { baseUrl: 'http://127.0.0.1:3320', token: 'collab_tok_hex' },
  });
  assert.equal(cloudEnv.isOfficialCloudHost('agent-chat.top'), true);
  assert.deepEqual(Array.from(cloudEnv.baseCandidates(), (c) => c.base), ['http://127.0.0.1:3320']);

  // 4. Direct unit verification of createLocalWebBridge without Origin on loopback vs proxy
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-localweb-unit-'));
  const prevBridgeEnv = process.env.QQA_LOCAL_WEB_BRIDGE;
  process.env.QQA_LOCAL_WEB_BRIDGE = '0';
  t.after(() => {
    if (prevBridgeEnv === undefined) delete process.env.QQA_LOCAL_WEB_BRIDGE;
    else process.env.QQA_LOCAL_WEB_BRIDGE = prevBridgeEnv;
    fs.rmSync(tmpData, { recursive: true, force: true });
  });
  const bridge = createLocalWebBridge(tmpData);
  const collabTok = fs.readFileSync(path.join(tmpData, '.collab-local-token'), 'utf8').trim();
  const makeMockRes = () => ({ setHeader() {}, writeHead() {}, end() {} });

  const noOriginCollab = bridge(
    { headers: { authorization: `Bearer ${collabTok}` }, socket: { remoteAddress: '127.0.0.1' }, method: 'GET' },
    makeMockRes(),
    '/api/collab/rooms',
  );
  assert.deepEqual(noOriginCollab, { ownerId: 'local-desktop' });

  const noOriginUser = bridge(
    { headers: { authorization: 'Bearer ordinary-user-token' }, socket: { remoteAddress: '127.0.0.1' }, method: 'GET' },
    makeMockRes(),
    '/api/collab/rooms',
  );
  assert.deepEqual(noOriginUser, {});

  const proxiedSpoof = bridge(
    {
      headers: { authorization: `Bearer ${collabTok}`, 'x-forwarded-for': '8.8.8.8' },
      socket: { remoteAddress: '127.0.0.1' },
      method: 'GET',
    },
    makeMockRes(),
    '/api/collab/rooms',
  );
  assert.deepEqual(proxiedSpoof, {});
});

test('collab studio filters harness list to detected tools by default and folds missing tools', () => {
  const csJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'collab-studio.js'), 'utf8');
  const collabSrc = fs.readFileSync(path.join(APP_ROOT, 'src', 'platform-collab.js'), 'utf8');

  assert.match(csJs, /function isCliKind\(kind\)/);
  assert.match(csJs, /isDetectedHarness\s*=\s*\(c\)\s*=>\s*c\.available\s*\|\|\s*Boolean\(c\.customPath\)\s*\|\|\s*Boolean\(c\.guiPath\s*\|\|\s*c\.detectedConfig\)/);
  assert.match(csJs, /class="collab-harness-more"/);
  assert.match(csJs, /手动指定未检出工具/);
  assert.match(collabSrc, /EXTRA_COLLAB_CLI_SPECS/);
  assert.match(collabSrc, /\.\.\.EXTRA_COLLAB_CLI_SPECS\.map\(\(s\) => s\.id\)/);
});

test('website Windows downloads avoid direct .cmd primary download and expose pure-Node npx updater', () => {
  const siteHtml = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'site', 'index.html'), 'utf8');
  const siteJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'site', 'site.js'), 'utf8');

  assert.doesNotMatch(siteHtml, /id="hero-win"[^>]*AgentChat-Patch\.cmd/);
  assert.doesNotMatch(siteHtml, /id="dl-win"[^>]*AgentChat-Patch\.cmd/);
  assert.doesNotMatch(siteJs, /for\s*\(\s*const id of \['hero-win',\s*'dl-win'\]\)\s*\{\s*[\s\S]*AgentChat-Patch\.cmd/);
  assert.match(siteHtml, /id="dl-win-npx-cmd"[^>]*><code>npx -y agentchat-cli update<\/code>/);
  assert.match(siteHtml, /id="dl-win-npx-copy"/);
  assert.match(siteJs, /dl-win-npx-copy/);
  assert.match(siteJs, /npx -y agentchat-cli update/);
  assert.match(siteJs, /function installerVersionOf\(fileName\)/);
  assert.match(siteJs, /win\.installerUnchanged/);

  const srvSrc = fs.readFileSync(path.join(APP_ROOT, 'src', 'platform-server.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(APP_ROOT, 'electron', 'platform-main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.js'), 'utf8');
  assert.match(srvSrc, /fetchOfficialUpdateFallback/);
  assert.match(srvSrc, /!hasLocalManifest && !localInfo\?\.latest/);
  assert.match(mainSrc, /function updateOriginOf\(info\)/);
  assert.match(mainSrc, /OFFICIAL_SERVER.*\/api\/update\/check/);
  assert.match(appSrc, /window\.AgentChatDesktop\?\.checkUpdate/);
});

test('personal/offline server update fallback supports localOnly, checkFailed offline error, desktop fallback & UI feedback', async (t) => {
  const srvSrc = fs.readFileSync(path.join(APP_ROOT, 'src', 'platform-server.js'), 'utf8');
  const startIdx = srvSrc.indexOf('const OFFICIAL_UPDATE_ORIGIN =');
  const routeIdx = srvSrc.indexOf("if (route === '/api/update/check'", startIdx);
  const endIdx = srvSrc.indexOf('// 发布管理只给本机', routeIdx);
  assert.ok(startIdx > 0 && routeIdx > startIdx && endIdx > routeIdx, 'unable to slice /api/update/check block from platform-server.js');
  const setupBlock = srvSrc.slice(startIdx, routeIdx);
  const routeBlock = srvSrc.slice(routeIdx, endIdx);

  let mockFail = false;
  let mockHits = 0;
  const mockOfficial = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/update/check') {
      mockHits += 1;
      if (mockFail) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad gateway' }));
        return;
      }
      const cur = u.searchParams.get('current') || '3.0.1';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        available: cur !== '3.0.2',
        current: cur,
        latest: '3.0.2',
        notes: 'test notes',
        url: '/downloads/Agent-Chat-2.5.5-Setup.exe',
        mirrors: [{ name: 'Mirror', url: '/downloads/mirror.exe' }],
        patch: {
          url: '/downloads/Agent-Chat-3.0.2.asar.br',
          deltas: {
            '3.0.1': { url: '/downloads/3.0.1-to-3.0.2.delta', size: 100 },
          },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOfficial.listen(0, '127.0.0.1', r));
  const mockOrigin = `http://127.0.0.1:${mockOfficial.address().port}`;
  t.after(async () => {
    mockOfficial.closeAllConnections?.();
    await new Promise((r) => mockOfficial.close(r));
  });

  const { execFileSync } = await import('node:child_process');
  const handler = new Function(
    'deps',
    `const { execFileSync, process, URL, URLSearchParams, fetch, AbortSignal, updates, APP_VERSION, json } = deps;
    ${setupBlock}
    return async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const route = url.pathname;
      ${routeBlock}
      res.writeHead(404);
      res.end();
    };`,
  )({
    execFileSync,
    process: { ...process, env: { ...process.env, QQA_OFFICIAL_UPDATE_ORIGIN: mockOrigin, QQA_OFFICIAL_UPDATE_FALLBACK: '1', HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '' } },
    URL,
    URLSearchParams,
    fetch,
    AbortSignal,
    updates: { read: () => null, check: (_p, cur) => ({ available: false, current: cur, latest: '' }) },
    APP_VERSION: '3.0.2',
    json: (res, status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    },
  });

  const personalSrv = http.createServer((req, res) => { Promise.resolve(handler(req, res)).catch((e) => { res.writeHead(500); res.end(String(e)); }); });
  await new Promise((r) => personalSrv.listen(0, '127.0.0.1', r));
  const srvBase = `http://127.0.0.1:${personalSrv.address().port}`;
  t.after(async () => {
    personalSrv.closeAllConnections?.();
    await new Promise((r) => personalSrv.close(r));
  });

  // 1. localOnly=1 returns empty latest fast without hitting official
  const localOnly = await fetch(`${srvBase}/api/update/check?platform=win&current=3.0.1&localOnly=1`).then((r) => r.json());
  assert.equal(localOnly.ok, true);
  assert.equal(localOnly.available, false);
  assert.equal(localOnly.latest, '');
  assert.equal(localOnly.checkFailed, undefined);
  assert.equal(mockHits, 0);

  // 2. Normal check falls back to mock official server and absolutizes URLs & mirrors
  const fallback = await fetch(`${srvBase}/api/update/check?platform=win&current=3.0.1`).then((r) => r.json());
  assert.equal(fallback.ok, true);
  assert.equal(fallback.available, true);
  assert.equal(fallback.latest, '3.0.2');
  assert.equal(fallback.updateOrigin, mockOrigin);
  assert.equal(fallback.updateSource, 'official-fallback');
  assert.equal(fallback.url, `${mockOrigin}/downloads/Agent-Chat-2.5.5-Setup.exe`);
  assert.equal(fallback.mirrors?.[0]?.url, `${mockOrigin}/downloads/mirror.exe`);
  assert.equal(fallback.patch?.deltas?.['3.0.1']?.url, `${mockOrigin}/downloads/3.0.1-to-3.0.2.delta`);
  assert.equal(mockHits, 1);

  // 3. Cached hit reuses response; refresh=1 bypasses cache
  await fetch(`${srvBase}/api/update/check?platform=win&current=3.0.1`).then((r) => r.json());
  assert.equal(mockHits, 1);
  await fetch(`${srvBase}/api/update/check?platform=win&current=3.0.1&refresh=1`).then((r) => r.json());
  assert.equal(mockHits, 2);

  // 4. When official fallback is unreachable/502, return explicit checkFailed + error
  mockFail = true;
  const offline = await fetch(`${srvBase}/api/update/check?platform=win&current=3.0.1&refresh=1`).then((r) => r.json());
  assert.equal(offline.ok, true);
  assert.equal(offline.available, false);
  assert.equal(offline.latest, '');
  assert.equal(offline.checkFailed, true);
  assert.equal(offline.updateSource, 'official-fallback-failed');
  assert.match(offline.error || '', /agent-chat\.top/);

  // 5. Static checks on Electron preload/main and frontend app.js
  const preloadSrc = fs.readFileSync(path.join(APP_ROOT, 'electron', 'platform-preload.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(APP_ROOT, 'electron', 'platform-main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'app.js'), 'utf8');

  assert.match(preloadSrc, /checkUpdate:\s*\(options\)\s*=>\s*ipcRenderer\.invoke\('agentchat:check-update',\s*options\)/);
  assert.match(srvSrc, /readWindowsSystemProxyForUpdate/);
  assert.match(srvSrc, /new ProxyAgent\(proxyUrl\)/);
  assert.match(mainSrc, /function isLoopbackUrl\(/);
  assert.match(mainSrc, /function compareSemver\(/);
  assert.match(mainSrc, /function fetchJsonDirectFallback\(/);
  assert.match(mainSrc, /function trustedPreferredUpdate\(/);
  assert.match(mainSrc, /&localOnly=1/);
  assert.match(mainSrc, /offline:\s*true/);
  assert.match(mainSrc, /Promise\.race\(\[\s*resolveProxyForSession\(proxyProbeTarget\)/);
  assert.match(appSrc, /function ensureSettingsUpdateButton\(/);
  assert.match(appSrc, /id\s*=\s*'settings-update-go'/);
  assert.match(appSrc, /data\?\.checkFailed/);
  assert.match(appSrc, /query\.set\('refresh',\s*'1'\)/);
  assert.match(appSrc, /const dlg = \$\('settings-dialog'\);/);
  assert.match(appSrc, /const updateOrigin = String\(info\.updateOrigin \|\| ''\)\.trim\(\) \|\| location\.origin;/);
});
