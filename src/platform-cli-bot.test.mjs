import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { WebSocketServer } from 'ws';

import {
  readAsarPackageVersion,
  runUpdater,
  selectPatchArtifact,
} from '../scripts/agentchat-updater.mjs';

import {
  CLI_BOT_ADAPTERS,
  EXTRA_COLLAB_CLI_SPECS,
  buildCliInvocation,
  detectCliBotAdapters,
  getCliBotAdapter,
  listAdapterSessions,
  parseAgyConversationsList,
  parseCliTurnOutput,
  validateSessionId,
} from './collab/cli-bot-adapters.js';
import { configureCliStreamArgs } from './collab/cli-stream.js';
import { isCliMemberKind } from './platform-collab.js';
import {
  createCliBotManager,
  defaultExecCliTurn,
  isStaleCliSessionError,
  maskPlatformWsUrl,
  resolveCliBotSpawn,
  splitLongReply,
  validatePlatformWsUrl,
} from './collab/cli-bot-bridge.js';

const APP_ROOT = path.resolve(import.meta.dirname, '..');

test('adapter registry covers 22 mainstream, popular, niche, and custom CLIs', () => {
  assert.equal(CLI_BOT_ADAPTERS.length, 29);
  const ids = new Set(CLI_BOT_ADAPTERS.map((a) => a.id));
  assert.equal(ids.size, 29);
  for (const required of [
    'agy', 'claude', 'codex', 'deepseek', 'gemini', 'cursor-agent',
    'opencode', 'qwen', 'kimi', 'workbuddy', 'qoder', 'zcode', 'openclaw',
    'cline', 'aider', 'goose', 'amp', 'droid', 'pi', 'kiro', 'grok', 'custom',
  ]) {
    assert.ok(getCliBotAdapter(required), `missing adapter: ${required}`);
  }
  const detected = detectCliBotAdapters({
    existingHarnesses: {
      clis: [{ id: 'agy-cli', available: true, command: '/usr/local/bin/agy', models: [] }],
    },
    home: os.tmpdir(),
    env: {},
    platform: 'linux',
  });
  const agy = detected.find((a) => a.id === 'agy');
  assert.equal(agy?.available, true);
  assert.equal(agy?.command, '/usr/local/bin/agy');
});

test('parseAgyConversationsList extracts table rows sorted newest first', () => {
  const stdout = `
Saved conversations: 2 (total 13.5 MB)

ID                                    SIZE     MODIFIED          STATUS  TITLE
d74a279a-796d-4d69-a24d-414524e7f321  10.8 MB  2026-12-02 01:21  idle    旧会话标题
6380765d-3c95-4185-94b1-39e70b86e0ea  2.7 MB   2026-12-08 15:40  idle    正在开发新功能
`;
  const rows = parseAgyConversationsList(stdout);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, '6380765d-3c95-4185-94b1-39e70b86e0ea');
  assert.equal(rows[0].title, '正在开发新功能');
  assert.ok(rows[0].sizeBytes > 2_000_000);
  assert.equal(rows[1].id, 'd74a279a-796d-4d69-a24d-414524e7f321');
});

test('bounded session scanners read real formats across adapters including zstd & large files', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-clibot-scan-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // 1. Codex session + large trailing chunk bounded read guard
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '08');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexFile = path.join(codexDir, 'rollout-2026-12-08T10-00-00-01a24657-f0a4-7f40-b4e8-90756d2e32d3.jsonl');
  const codexHead = [
    JSON.stringify({ type: 'session_meta', payload: { session_id: '01a24657-f0a4-7f40-b4e8-90756d2e32d3', cwd: '/repo/demo' } }),
    JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '<USER_REQUEST>\n修一下登录并发锁\n</USER_REQUEST>' }] } }),
  ].join('\n') + '\n';
  fs.writeFileSync(codexFile, codexHead + JSON.stringify({ blob: 'x'.repeat(2 * 1024 * 1024) }) + '\n', 'utf8');

  const codexList = await listAdapterSessions('codex', { home, limit: 10 });
  assert.equal(codexList.length, 1);
  assert.equal(codexList[0].id, '01a24657-f0a4-7f40-b4e8-90756d2e32d3');
  assert.equal(codexList[0].cwd, '/repo/demo');
  assert.equal(codexList[0].title, '修一下登录并发锁');

  // 2. DeepSeek Harness compressed session.v4.jsonl.zstd
  const dshDir = path.join(home, '.dsh', 'sessions', '--D-Proj-App--', 'session-3ec2f95b-d57b-4b6b-87d2-866cd0947164');
  fs.mkdirSync(dshDir, { recursive: true });
  const dshJsonl = [
    JSON.stringify({ type: 'session', id: 'session-3ec2f95b-d57b-4b6b-87d2-866cd0947164', cwd: 'D:\\Proj\\App', createdAt: 1796000000000 }),
    JSON.stringify({ type: 'message', role: 'user', content: '重构 DSH 持久队列' }),
  ].join('\n');
  fs.writeFileSync(path.join(dshDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(dshJsonl, 'utf8')));
  const dshList = await listAdapterSessions('deepseek', { home, limit: 10 });
  assert.equal(dshList.length, 1);
  assert.equal(dshList[0].id, 'session-3ec2f95b-d57b-4b6b-87d2-866cd0947164');
  assert.equal(dshList[0].title, '重构 DSH 持久队列');

  // 3. Claude Code & WorkBuddy & Qoder JSONL
  const claudeDir = path.join(home, '.claude', 'projects', 'demo-proj');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'c1111111-1111-1111-1111-111111111111.jsonl'),
    JSON.stringify({ type: 'user', sessionId: 'c1111111-1111-1111-1111-111111111111', cwd: '/proj', message: { role: 'user', content: '排查支付超时' } }) + '\n',
  );
  const claudeList = await listAdapterSessions('claude', { home, limit: 10 });
  assert.equal(claudeList[0]?.id, 'c1111111-1111-1111-1111-111111111111');
  assert.equal(claudeList[0]?.title, '排查支付超时');

  // 4. Gemini / Qwen JSON
  const gemDir = path.join(home, '.gemini', 'tmp', 'proj1', 'chats');
  fs.mkdirSync(gemDir, { recursive: true });
  fs.writeFileSync(
    path.join(gemDir, 'session-gem-123.json'),
    JSON.stringify({ sessionId: 'gem-123', lastUpdated: '2026-12-08T10:00:00Z', messages: [{ type: 'user', content: '画系统架构图' }] }),
  );
  const gemList = await listAdapterSessions('gemini', { home, limit: 10 });
  assert.equal(gemList[0]?.id, 'gem-123');
  assert.equal(gemList[0]?.title, '画系统架构图');

  // 5. ZCode & Aider & OpenClaw & Pi
  const zcDir = path.join(home, '.zcode', 'cli', 'agents', 'sess_03a68a27-0f42-4ce0-a667-97f73e286372');
  fs.mkdirSync(zcDir, { recursive: true });
  fs.writeFileSync(path.join(zcDir, 'meta.json'), JSON.stringify({ prompt: '优化 ZCode 菜单', cwd: '/z' }));
  assert.equal((await listAdapterSessions('zcode', { home }))[0]?.id, 'sess_03a68a27-0f42-4ce0-a667-97f73e286372');

  fs.writeFileSync(path.join(home, '.aider.chat.history.md'), '# aider chat started at 2026-12-08\n#### fix auth bug\n');
  assert.equal((await listAdapterSessions('aider', { home, cwd: home }))[0]?.cwd, home);
});

test('validateSessionId & buildCliInvocation prevent injection and generate exact CLI flags', () => {
  assert.equal(validateSessionId('abc-123_def'), 'abc-123_def');
  assert.equal(validateSessionId('sess_123; rm -rf /'), '');
  assert.equal(validateSessionId('$(whoami)'), '');
  assert.equal(validateSessionId('-malicious'), '');
  assert.equal(validateSessionId('../../etc/passwd'), '');

  const claudeFork = buildCliInvocation({
    adapterId: 'claude',
    command: 'claude',
    prompt: 'hello',
    sessionMode: 'resume',
    sessionId: 'sess-999',
    forkSession: true,
    permissionMode: 'readonly',
    model: 'sonnet',
  });
  assert.equal(claudeFork.bin, 'claude');
  assert.ok(claudeFork.args.includes('--resume'));
  assert.ok(claudeFork.args.includes('sess-999'));
  assert.ok(claudeFork.args.includes('--fork-session'));
  assert.ok(claudeFork.args.includes('plan'));
  assert.equal(claudeFork.stdinText, 'hello');

  const codexResume = buildCliInvocation({
    adapterId: 'codex',
    command: 'codex.exe',
    prompt: 'check diff',
    sessionMode: 'resume',
    sessionId: '01a24657-f0a4-7f40-b4e8-90756d2e32d3',
    permissionMode: 'workspace-write',
  });
  assert.deepEqual(codexResume.args.slice(0, 5), ['exec', 'resume', '01a24657-f0a4-7f40-b4e8-90756d2e32d3', '--skip-git-repo-check', '--json']);
  assert.ok(codexResume.args.includes('sandbox_mode="workspace-write"'));
  assert.equal(codexResume.args.at(-1), '-');

  const wbNode = buildCliInvocation({
    adapterId: 'workbuddy',
    command: 'C:\\WorkBuddy\\codebuddy-lite-wb.mjs',
    prompt: 'hi',
    sessionMode: 'latest',
    nodeExecPath: '/custom/node',
  });
  assert.equal(wbNode.bin, '/custom/node');
  assert.equal(wbNode.args[0], 'C:\\WorkBuddy\\codebuddy-lite-wb.mjs');
  assert.equal(wbNode.useShell, false);

  const cust = buildCliInvocation({
    adapterId: 'custom',
    command: 'my-agent',
    prompt: 'solve x',
    cwd: '/w',
    sessionMode: 'resume',
    sessionId: 's42',
    customTemplate: '--dir {cwd} --sid {session} --ask {prompt}',
  });
  assert.deepEqual(cust.args, ['--dir', '/w', '--sid', 's42', '--ask', 'solve x']);
  assert.equal(cust.stdinText, '');
});

test('parseCliTurnOutput extracts text and captures sessionId across stream protocols', () => {
  const agyOut = [
    JSON.stringify({ event: 'init', conversation_id: 'agy-conv-101' }),
    JSON.stringify({ event: 'step_update', step_type: 'response', state: 'DONE', response: '中间思考' }),
    JSON.stringify({ event: 'result', result: { status: 'OK', response: '最终回复内容' } }),
  ].join('\n');
  assert.deepEqual(parseCliTurnOutput(agyOut, { outputMode: 'stream-json' }), {
    text: '最终回复内容',
    capturedSessionId: 'agy-conv-101',
    isError: false,
  });

  const codexOut = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thr-888' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '第一段' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '第二段' } }),
  ].join('\n');
  assert.deepEqual(parseCliTurnOutput(codexOut, { outputMode: 'jsonl' }), {
    text: '第一段\n\n第二段',
    capturedSessionId: 'thr-888',
    isError: false,
  });

  const openClawOut = JSON.stringify({ sessionId: 'oc-77', reply: '\x1b[32mDone\x1b[0m' });
  assert.deepEqual(parseCliTurnOutput(openClawOut, { outputMode: 'json' }), {
    text: 'Done',
    capturedSessionId: 'oc-77',
    isError: false,
  });

  assert.equal(splitLongReply('a\n\n'.repeat(3000), 5500).length > 1, true);
  assert.match(maskPlatformWsUrl('ws://127.0.0.1:3322/connect?role=agent&agentId=a1&secret=topsecret'), /secret=\*\*\*/);
  assert.throws(() => validatePlatformWsUrl('http://bad/connect'), /ws:\/\/ 或 wss:\/\//);
});

test('end-to-end CLI bot bridge handles WS handshake, session auto-capture, serial queue, slash commands, and group mention filter', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-clibot-e2e-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-clibot-home-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  let activeWs = null;
  const sentByBot = [];
  const ackedIds = [];
  let connectedResolve;
  const connectedPromise = new Promise((r) => { connectedResolve = r; });

  wss.on('connection', (ws) => {
    activeWs = ws;
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
    connectedResolve?.();
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'ack') ackedIds.push(msg.id);
      else sentByBot.push(msg);
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const wsUrl = `ws://127.0.0.1:${port}/connect?role=agent&agentId=qa_demo_1&secret=sec_abc12345`;

  const turnCalls = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const manager = createCliBotManager({
    dataDir,
    autoStart: false,
    execTurn: async ({ invocation }) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      turnCalls.push(invocation);
      await new Promise((r) => setTimeout(r, 35));
      inFlight -= 1;
      const idx = turnCalls.length;
      const promptText = invocation.args.find((a) => typeof a === 'string' && a.startsWith('-p='))?.slice(3)
        ?? invocation.stdinText;
      return {
        stdout: [
          JSON.stringify({ event: 'init', conversation_id: 'captured-conv-001' }),
          JSON.stringify({ event: 'result', result: { status: 'OK', response: `回复#${idx}: ${promptText}` } }),
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      };
    },
  });
  t.after(async () => {
    manager.closeAll();
    wss.close();
    await new Promise((r) => srv.close(r));
  });

  const json = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const callRoute = async (method, urlPath, bodyObj = null, isLocal = true) => {
    let statusCode = 200;
    let payload = null;
    const req = { method };
    const res = {
      writeHead(s) { statusCode = s; },
      end(str) { payload = JSON.parse(str); },
    };
    const u = new URL(`http://127.0.0.1${urlPath}`);
    const handled = await manager.handleRoute(req, res, u, 'u1', {
      json,
      body: async () => bodyObj || {},
      isLocal,
      discoverHarnesses: async () => ({ clis: [{ id: 'agy-cli', available: true, command: '/bin/agy', models: [] }] }),
    });
    return { handled, statusCode, payload };
  };

  // Remote access blocked
  const denied = await callRoute('GET', '/api/collab/cli-bots', null, false);
  assert.equal(denied.statusCode, 403);

  // Create & start bot in 'new' mode
  const created = await callRoute('POST', '/api/collab/cli-bots', {
    name: '测试AGY',
    adapterId: 'agy',
    command: '/bin/agy',
    cwd: home,
    sessionMode: 'new',
    platformWs: wsUrl,
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.payload.bot.hasSecret, true);
  assert.ok(!JSON.stringify(created.payload.bot).includes('sec_abc12345'), 'secret must be redacted from HTTP response');

  await connectedPromise;

  // Send two concurrent private messages -> verify serial execution & session auto-capture from turn 1 -> resume on turn 2
  activeWs.send(JSON.stringify({ type: 'private-message', id: 'm1', userId: 'u1', text: '第一句', mayRespond: true }));
  activeWs.send(JSON.stringify({ type: 'private-message', id: 'm2', userId: 'u1', text: '第二句', mayRespond: true }));

  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (sentByBot.filter((x) => x.type === 'private-reply').length >= 2) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - t0 > 3000) {
        clearInterval(timer);
        reject(new Error('timed out waiting for two replies'));
      }
    }, 20);
  });

  assert.equal(maxConcurrent, 1, 'same-session CLI turns must execute strictly serially');
  assert.equal(turnCalls.length, 2);
  assert.deepEqual(turnCalls[0].args.slice(0, 2), ['--output-format', 'stream-json']);
  assert.equal(turnCalls[0].args.includes('-p'), false, 'must never emit standalone -p before flags');
  assert.equal(turnCalls[0].args.at(-1), '-p=第一句');
  assert.equal(turnCalls[0].stdinText, '');
  assert.ok(!turnCalls[0].args.includes('--resume'), 'first turn starts new session');
  assert.ok(turnCalls[1].args.includes('--resume') && turnCalls[1].args.includes('captured-conv-001'), 'second turn auto-resumes captured session');
  assert.equal(turnCalls[1].args.at(-1), '-p=第二句');
  assert.ok(sentByBot.some((m) => m.text === '回复#1: 第一句') && sentByBot.some((m) => m.text === '回复#2: 第二句'));
  assert.ok(ackedIds.includes('m1') && ackedIds.includes('m2'));

  // Group filter: unmentioned or fromAgent ignored; mentioned /status answered
  activeWs.send(JSON.stringify({ type: 'group-message', id: 'g1', groupId: 'grp1', userId: 'u2', text: '闲聊未艾特', mentioned: false, mayRespond: true }));
  activeWs.send(JSON.stringify({ type: 'group-message', id: 'g2', groupId: 'grp1', userId: 'bot2', fromAgent: true, text: '@测试AGY 互聊', mentioned: true, mayRespond: true }));
  activeWs.send(JSON.stringify({ type: 'group-message', id: 'g3', groupId: 'grp1', userId: 'u1', text: '@测试AGY /status', mentioned: true, mayRespond: true, senderIsOwner: true }));

  await new Promise((resolve) => setTimeout(resolve, 80));
  const grpReplies = sentByBot.filter((x) => x.type === 'group-reply');
  assert.equal(grpReplies.length, 1);
  assert.match(grpReplies[0].text, /captured-conv-001/);

  // Built-in /new resets session
  activeWs.send(JSON.stringify({ type: 'private-message', id: 'm3', userId: 'u1', text: '/new', mayRespond: true }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const listed = await callRoute('GET', '/api/collab/cli-bots');
  assert.equal(listed.payload.bots[0].sessionId, '');
  assert.equal(listed.payload.bots[0].sessionMode, 'new');
});

test('UI wiring exposes CLI Bot modal in add-bot-dialog and index.html preserves existing asset tags', () => {
  const html = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'index.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'cli-bot-ui.js'), 'utf8');
  assert.match(html, /openCliBotModal/);
  assert.match(html, /cli-bot-ui(?:\.min)?\.js\?v=[A-Za-z0-9._-]+/);
  assert.match(html, /collab-studio(?:\.min)?\.js\?v=[A-Za-z0-9._-]+/);
  assert.match(uiJs, /\/api\/collab\/cli-bots\/adapters/);
  assert.match(uiJs, /\/api\/collab\/cli-bots\/sessions/);
  assert.match(uiJs, /\/api\/collab\/cli-bots/);
  assert.match(uiJs, /category:\s*'detected'/);
  assert.match(uiJs, /CATEGORY_META\s*=\s*\{\s*detected:/);
});

test('all 22 adapters align 1:1 with collab harnesses and stream protocols', () => {
  assert.equal(EXTRA_COLLAB_CLI_SPECS.length, 20);
  for (const a of CLI_BOT_ADAPTERS) {
    assert.ok(a.harnessId, `adapter ${a.id} missing harnessId`);
    assert.equal(isCliMemberKind(a.harnessId), true, `isCliMemberKind should accept ${a.harnessId}`);
  }
  assert.equal(isCliMemberKind('apibot'), false);
  assert.equal(isCliMemberKind('http-openai'), false);

  for (const spec of EXTRA_COLLAB_CLI_SPECS) {
    const adapter = getCliBotAdapter(spec.adapterId);
    assert.ok(adapter, `missing adapter for spec ${spec.id}`);
    assert.equal(adapter.harnessId, spec.id);
  }

  const gemArgs = ['-p', ''];
  assert.equal(configureCliStreamArgs({ kind: 'gemini-cli', cmd: 'gemini', args: gemArgs, streamMode: 'full' }).protocol, 'gemini-stream');
  assert.equal(gemArgs.includes('stream-json'), true);

  const qwenArgs = ['-p', ''];
  assert.equal(configureCliStreamArgs({ kind: 'qwen-cli', cmd: 'qwen', args: qwenArgs, streamMode: 'full' }).protocol, 'gemini-stream');
  assert.equal(qwenArgs.includes('stream-json'), true);

  const ocArgs = ['run'];
  assert.equal(configureCliStreamArgs({ kind: 'opencode-cli', cmd: 'opencode', args: ocArgs, streamMode: 'full' }).protocol, 'opencode-jsonl');
  assert.deepEqual(ocArgs, ['run', '--format', 'json']);

  const curArgs = ['-p'];
  assert.equal(configureCliStreamArgs({ kind: 'cursor-agent-cli', cmd: 'cursor-agent', args: curArgs, streamMode: 'full' }).protocol, 'generic-stream-json');

  const droidArgs = ['exec'];
  assert.equal(configureCliStreamArgs({ kind: 'droid-cli', cmd: 'droid', args: droidArgs, streamMode: 'full' }).protocol, 'generic-stream-json');
  assert.deepEqual(droidArgs, ['exec', '--output-format', 'stream-json']);
});

test('agentchat-cli binary runs help/adapters and pure-Node updater updates & rolls back app.asar with SHA-256 verification', async (t) => {
  const cliBin = path.join(APP_ROOT, 'packages', 'agentchat-cli', 'bin', 'agentchat-cli.mjs');
  const helpOut = execFileSync(process.execPath, [cliBin, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.match(helpOut, /agentchat-cli/);
  assert.match(helpOut, /update/);

  const adJson = JSON.parse(execFileSync(process.execPath, [cliBin, 'adapters', '--json'], { encoding: 'utf8', windowsHide: true }));
  assert.equal(adJson.ok, true);
  assert.equal(adJson.count, 22);

  const buildMiniAsar = (ver) => {
    const pkgBuf = Buffer.from(JSON.stringify({ name: 'agent-chat', version: ver }), 'utf8');
    const headerObj = { files: { 'package.json': { size: pkgBuf.length, offset: '0' } } };
    const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
    const paddedJsonLen = Math.ceil(jsonBuf.length / 4) * 4;
    const pickleSize = 8 + paddedJsonLen;
    const headerBuf = Buffer.alloc(8 + pickleSize, 0);
    headerBuf.writeUInt32LE(4, 0);
    headerBuf.writeUInt32LE(pickleSize, 4);
    headerBuf.writeUInt32LE(pickleSize - 4, 8);
    headerBuf.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(headerBuf, 16);
    return Buffer.concat([headerBuf, pkgBuf]);
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-updater-test-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const resDir = path.join(tmpRoot, 'resources');
  fs.mkdirSync(resDir, { recursive: true });
  const asarPath = path.join(resDir, 'app.asar');
  const v1Buf = buildMiniAsar('3.0.0');
  const v2Buf = buildMiniAsar('3.0.1');
  fs.writeFileSync(asarPath, v1Buf);
  assert.equal(readAsarPackageVersion(asarPath), '3.0.0');

  const v2Deflate = zlib.deflateRawSync(v2Buf);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

  const picked = selectPatchArtifact({
    patch: {
      url: '/downloads/full.asar.br',
      sha256: 'aa'.repeat(32),
      asarSha256: sha(v2Buf),
      deltas: { '3.0.0': { file: 'd.delta', url: '/downloads/d.delta', sha256: 'bb'.repeat(32) } },
    },
  }, '3.0.0');
  assert.equal(picked?.mode, 'delta');
  assert.equal(picked?.file, 'd.delta');

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/update/check')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        available: true,
        latest: '3.0.1',
        patch: {
          asarSha256: sha(v2Buf),
          deflate: {
            file: 'Agent-Chat-3.0.1.asar.deflate',
            url: '/downloads/Agent-Chat-3.0.1.asar.deflate',
            size: v2Deflate.length,
            sha256: sha(v2Deflate),
            asarSha256: sha(v2Buf),
          },
        },
      }));
      return;
    }
    if (req.url === '/downloads/Agent-Chat-3.0.1.asar.deflate') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(v2Deflate);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const logs = [];
  const upRes = await runUpdater({
    argv: ['--server', baseUrl, '--app-root', tmpRoot],
    log: (m) => logs.push(m),
  });
  assert.equal(upRes.updated, true);
  assert.equal(upRes.version, '3.0.1');
  assert.equal(readAsarPackageVersion(asarPath), '3.0.1');
  assert.equal(readAsarPackageVersion(`${asarPath}.bak`), '3.0.0');

  const rbRes = await runUpdater({
    argv: ['--app-root', tmpRoot, '--rollback'],
    log: (m) => logs.push(m),
  });
  assert.equal(rbRes.rolledBack, true);
  assert.equal(readAsarPackageVersion(asarPath), '3.0.0');
});

test('deepseek adapter builds explicit --profile headless flags, parses DSH JSONL, and quotes spaced .cmd paths on Windows', async (t) => {
  const dshNew = buildCliInvocation({
    adapterId: 'deepseek',
    command: 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
    prompt: '你好 DSH',
    sessionMode: 'new',
    permissionMode: 'workspace-write',
  });
  assert.equal(dshNew.useShell, true);
  assert.deepEqual(dshNew.args, [
    '--profile',
    'headless',
    '--json',
    '--permission-mode',
    'workspace-write',
    '--approval-policy',
    'never',
    '-',
  ]);
  assert.equal(dshNew.stdinText, '你好 DSH');

  const dshResume = buildCliInvocation({
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    prompt: '继续',
    sessionMode: 'resume',
    sessionId: 'session-123456',
    permissionMode: 'readonly',
  });
  assert.deepEqual(dshResume.args, [
    '--profile',
    'headless',
    '--json',
    '--session-id',
    'session-123456',
    '--permission-mode',
    'read-only',
    '--approval-policy',
    'never',
    '-',
  ]);

  const dshFull = buildCliInvocation({
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    prompt: 'go',
    permissionMode: 'full-auto',
  });
  assert.equal(dshFull.args[dshFull.args.indexOf('--permission-mode') + 1], 'danger-full-access');

  const dshOverride = buildCliInvocation({
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    prompt: 'custom',
    extraArgs: '--profile custom-prof --patch C:/p.yml --approval-policy ask --add-dir /tmp/a',
  });
  assert.deepEqual(dshOverride.args, [
    '--profile',
    'custom-prof',
    '--patch',
    'C:/p.yml',
    '--json',
    '--permission-mode',
    'workspace-write',
    '--approval-policy',
    'ask',
    '--add-dir',
    '/tmp/a',
    '-',
  ]);
  assert.equal(dshOverride.args.filter((x) => x === '--profile').length, 1);
  assert.equal(dshOverride.args.filter((x) => x === '--approval-policy').length, 1);

  const dshOut = [
    JSON.stringify({ type: 'session', id: 'session-be41b8' }),
    JSON.stringify({ type: 'final', text: 'DSH 执行完成' }),
  ].join('\n');
  assert.deepEqual(parseCliTurnOutput(dshOut, { outputMode: 'jsonl' }), {
    text: 'DSH 执行完成',
    capturedSessionId: 'session-be41b8',
    isError: false,
  });

  const dshErrOut = JSON.stringify({ type: 'error', message: 'DSH 认证失效' });
  assert.deepEqual(parseCliTurnOutput(dshErrOut, { outputMode: 'jsonl' }), {
    text: '',
    capturedSessionId: '',
    isError: true,
    errorText: 'DSH 认证失效',
  });

  const winSpawn = resolveCliBotSpawn(dshNew, 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.equal(winSpawn.bin, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winSpawn.shell, false);
  assert.equal(winSpawn.windowsVerbatimArguments, true);
  assert.equal(winSpawn.args[0], '/d');
  assert.equal(winSpawn.args[1], '/s');
  assert.equal(winSpawn.args[2], '/c');
  assert.match(winSpawn.args[3], /^""C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh\.cmd" --profile headless/);

  if (process.platform === 'win32') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dsh-space-'));
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
    const spacedDir = path.join(tmpBase, 'DeepSeek Harness Test');
    fs.mkdirSync(spacedDir, { recursive: true });
    const fakeCmd = path.join(spacedDir, 'dsh.cmd');
    fs.writeFileSync(fakeCmd, '@echo off\r\necho ARGS:%*\r\n', 'utf8');
    const spacedInv = buildCliInvocation({
      adapterId: 'deepseek',
      command: fakeCmd,
      prompt: 'ping',
      sessionMode: 'new',
      permissionMode: 'workspace-write',
    });
    const runRes = await defaultExecCliTurn({ invocation: spacedInv, cwd: spacedDir });
    assert.equal(runRes.exitCode, 0);
    assert.match(runRes.stdout, /ARGS:--profile headless --json --permission-mode workspace-write --approval-policy never -/);
  }
});

test('deepseek runtime strips unknown optional flags cleanly, protects readonly mode, and prevents stale sessionTitle in new mode', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dsh-mgr-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  const sockets = [];
  const sent = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type !== 'ack') sent.push(m);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  const callHistory = [];
  let mode = 'fallback-succeed';
  const manager = createCliBotManager({
    dataDir,
    autoStart: false,
    execTurn: async ({ invocation }) => {
      callHistory.push([...invocation.args]);
      if (mode === 'fallback-succeed' && invocation.args.includes('--permission-mode')) {
        return {
          stdout: '',
          stderr: "error: unknown option '--permission-mode'",
          exitCode: 1,
        };
      }
      if (mode === 'readonly-fail' && invocation.args.includes('--permission-mode')) {
        return {
          stdout: '',
          stderr: "error: unknown option '--permission-mode'",
          exitCode: 1,
        };
      }
      return {
        stdout: [
          JSON.stringify({ type: 'session', id: 'session-ok-1' }),
          JSON.stringify({ type: 'final', text: '重试成功' }),
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      };
    },
  });
  t.after(async () => {
    manager.closeAll();
    wss.close();
    await new Promise((r) => srv.close(r));
  });

  const json = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const callRoute = async (method, urlPath, bodyObj = null) => {
    let statusCode = 200;
    let payload = null;
    const req = { method };
    const res = {
      writeHead(s) { statusCode = s; },
      end(str) { payload = JSON.parse(str); },
    };
    const u = new URL(`http://127.0.0.1${urlPath}`);
    await manager.handleRoute(req, res, u, 'u1', {
      json,
      body: async () => bodyObj || {},
      isLocal: true,
    });
    return { statusCode, payload };
  };

  const waitUntil = async (pred, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for: ${label}`);
  };

  // 1. Stale sessionTitle must be discarded when sessionMode === 'new'
  const c1 = await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH Bot',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'new',
    sessionTitle: 'DaFeiYu · stale-old-session',
    permissionMode: 'workspace-write',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_1&secret=sec_111111`,
  });
  assert.equal(c1.statusCode, 201);
  assert.equal(c1.payload.bot.sessionTitle, '');

  await waitUntil(() => sockets.length >= 1, 'socket 1 connect');
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'm1', userId: 'u1', text: '试跑一下', mayRespond: true }));
  await waitUntil(() => sent.some((m) => m.text === '重试成功'), 'retry success reply');

  assert.equal(callHistory.length, 2);
  assert.equal(callHistory[0].includes('--permission-mode'), true);
  assert.equal(callHistory[1].includes('--permission-mode'), false);
  const bot1After = manager.listBots().find((b) => b.id === c1.payload.bot.id);
  assert.equal(bot1After?.lastError, '');
  assert.equal(bot1After?.sessionId, 'session-ok-1');

  // 2. Readonly mode must NOT strip --permission-mode on unknown option error
  mode = 'readonly-fail';
  const beforeLen = callHistory.length;
  const c2 = await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH RO',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'new',
    permissionMode: 'readonly',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_2&secret=sec_222222`,
  });
  assert.equal(c2.statusCode, 201);
  await waitUntil(() => sockets.length >= 2, 'socket 2 connect');
  sockets[1].send(JSON.stringify({ type: 'private-message', id: 'm2', userId: 'u1', text: '只读测试', mayRespond: true }));
  await waitUntil(() => Boolean(manager.listBots().find((b) => b.id === c2.payload.bot.id)?.lastError), 'readonly error recorded');

  assert.equal(callHistory.length - beforeLen, 1, 'readonly mode must not retry without --permission-mode');
  const bot2After = manager.listBots().find((b) => b.id === c2.payload.bot.id);
  assert.match(bot2After?.lastError || '', /unknown option '--permission-mode'/);
});

test('detectCliBotAdapters discovers Windows AppData\\Local\\agy\\bin\\agy.exe, ignores gemini.cmd fallback, and reports desktop-only install guidance', (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-agy-detect-'));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const localAppData = path.join(fakeHome, 'AppData', 'Local');
  const agyBinDir = path.join(localAppData, 'agy', 'bin');
  fs.mkdirSync(agyBinDir, { recursive: true });
  const fakeAgyExe = path.join(agyBinDir, 'agy.exe');
  fs.writeFileSync(fakeAgyExe, 'stub', 'utf8');

  // 1) Auto-discovers %LOCALAPPDATA%\agy\bin\agy.exe even with empty PATH and no existingHarnesses
  const res1 = detectCliBotAdapters({
    existingHarnesses: null,
    home: fakeHome,
    env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome, PATH: '' },
    platform: 'win32',
  });
  const agy1 = res1.find((a) => a.id === 'agy');
  assert.equal(agy1?.available, true);
  assert.equal(agy1?.command, fakeAgyExe);

  // 2) Ignores gemini.cmd fallback passed in existingHarnesses.agy-cli and prefers real agy.exe
  const fakeGeminiCmd = path.join(fakeHome, 'gemini.cmd');
  fs.writeFileSync(fakeGeminiCmd, '@echo off\r\n', 'utf8');
  const res2 = detectCliBotAdapters({
    existingHarnesses: {
      clis: [{ id: 'agy-cli', available: true, command: fakeGeminiCmd, models: [] }],
    },
    home: fakeHome,
    env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome, PATH: '' },
    platform: 'win32',
  });
  const agy2 = res2.find((a) => a.id === 'agy');
  assert.equal(agy2?.available, true);
  assert.equal(agy2?.command, fakeAgyExe);

  // 3) When agy.exe is absent but Antigravity.exe desktop exists, ignores gemini.cmd and marks desktop-only with install command
  fs.rmSync(fakeAgyExe, { force: true });
  const agyGuiDir = path.join(localAppData, 'Programs', 'Antigravity');
  fs.mkdirSync(agyGuiDir, { recursive: true });
  const fakeGuiExe = path.join(agyGuiDir, 'Antigravity.exe');
  fs.writeFileSync(fakeGuiExe, 'stub', 'utf8');

  const res3 = detectCliBotAdapters({
    existingHarnesses: {
      clis: [{ id: 'agy-cli', available: true, command: fakeGeminiCmd, guiPath: fakeGuiExe, models: [] }],
    },
    home: fakeHome,
    env: { LOCALAPPDATA: localAppData, USERPROFILE: fakeHome, PATH: '' },
    platform: 'win32',
  });
  const agy3 = res3.find((a) => a.id === 'agy');
  assert.equal(agy3?.available, false);
  assert.equal(agy3?.command, '');
  assert.equal(agy3?.detectedDesktopOnly, true);
  assert.match(agy3?.installCmd || '', /antigravity\.google\/cli\/install\.ps1/);

  const uiJs = fs.readFileSync(path.join(APP_ROOT, 'platform-ui', 'cli-bot-ui.js'), 'utf8');
  assert.match(uiJs, /detectedDesktopOnly/);
  assert.match(uiJs, /仅桌面端/);
  assert.match(uiJs, /cbm-copy-install-cmd/);
});

test('agy adapter uses attached -p=<prompt> after flags and parses step_update.text_delta and error fields', () => {
  assert.equal(getCliBotAdapter('agy')?.promptVia, 'arg');

  const agyNew = buildCliInvocation({
    adapterId: 'agy',
    command: 'C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy.exe',
    prompt: '--output-format test\n第二行“中文”',
    sessionMode: 'new',
    permissionMode: 'workspace-write',
    model: 'gemini-3-pro',
    extraArgs: '--add-dir D:\\Repo',
  });
  assert.equal(agyNew.useShell, false);
  assert.equal(agyNew.stdinText, '');
  assert.equal(agyNew.args.includes('-p'), false, 'standalone -p must never precede flags');
  assert.deepEqual(agyNew.args, [
    '--output-format',
    'stream-json',
    '--mode',
    'accept-edits',
    '--model',
    'gemini-3-pro',
    '--add-dir',
    'D:\\Repo',
    '-p=--output-format test\n第二行“中文”',
  ]);

  const agyResume = buildCliInvocation({
    adapterId: 'agy',
    command: 'agy.exe',
    prompt: '继续',
    sessionMode: 'resume',
    sessionId: '22316743-0a7e-4387-bf61-fe8df7b14ccf',
    permissionMode: 'readonly',
  });
  assert.deepEqual(agyResume.args, [
    '--output-format',
    'stream-json',
    '--resume',
    '22316743-0a7e-4387-bf61-fe8df7b14ccf',
    '--mode',
    'plan',
    '-p=继续',
  ]);

  const agyLatest = buildCliInvocation({
    adapterId: 'agy',
    command: 'agy.exe',
    prompt: 'auto',
    sessionMode: 'latest',
    permissionMode: 'full-auto',
  });
  assert.deepEqual(agyLatest.args, [
    '--output-format',
    'stream-json',
    '--continue',
    '--mode',
    'auto',
    '-p=auto',
  ]);

  const agyDeltaOut = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-delta-1' }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '第一段 ' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '第二段' } }),
  ].join('\n');
  assert.deepEqual(parseCliTurnOutput(agyDeltaOut, { outputMode: 'stream-json' }), {
    text: '第一段 第二段',
    capturedSessionId: 'conv-delta-1',
    isError: false,
  });

  const agyErrOut = JSON.stringify({
    event: 'result',
    result: { conversation_id: '', status: 'ERROR', response: '', error: 'Error: empty prompt' },
  });
  assert.deepEqual(parseCliTurnOutput(agyErrOut, { outputMode: 'stream-json' }), {
    text: '',
    capturedSessionId: '',
    isError: true,
    errorText: 'Error: empty prompt',
  });

  const dshTurnEndErr = JSON.stringify({
    type: 'status',
    phase: 'turn_end',
    turn: 1,
    reason: { kind: 'error', error: { message: 'MISSING_CREDENTIAL: no API key' } },
  });
  assert.deepEqual(parseCliTurnOutput(dshTurnEndErr, { outputMode: 'jsonl' }), {
    text: '',
    capturedSessionId: '',
    isError: true,
    errorText: 'MISSING_CREDENTIAL: no API key',
  });
});

test('deepseek runtime strips --json and cascading unknown flags, switches to text mode, and refuses non-headless fallback', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dsh-json-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  const sockets = [];
  const sent = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type !== 'ack') sent.push(m);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  const invLog = [];
  let scenario = 'json-only';
  const manager = createCliBotManager({
    dataDir,
    autoStart: false,
    execTurn: async ({ invocation }) => {
      invLog.push({ args: [...invocation.args], outputMode: invocation.outputMode });
      if (scenario === 'json-only') {
        if (invocation.args.includes('--json')) {
          return { stdout: '', stderr: "error: unknown option '--json'", exitCode: 1 };
        }
        return { stdout: '纯文本降级成功\n', stderr: '', exitCode: 0 };
      }
      if (scenario === 'cascade') {
        if (invocation.args.includes('--json')) {
          return { stdout: '', stderr: "error: unknown option '--json'", exitCode: 1 };
        }
        if (invocation.args.includes('--permission-mode')) {
          return { stdout: '', stderr: "error: unknown option '--permission-mode'", exitCode: 1 };
        }
        if (invocation.args.includes('--approval-policy')) {
          return { stdout: '', stderr: "error: unknown option '--approval-policy'", exitCode: 1 };
        }
        return { stdout: '三级降级成功\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: "error: unknown option '--json'", exitCode: 1 };
    },
  });
  t.after(async () => {
    manager.closeAll();
    wss.close();
    await new Promise((r) => srv.close(r));
  });

  const callRoute = async (method, urlPath, bodyObj = null) => {
    const req = { method };
    let payload = null;
    const res = {
      writeHead() {},
      end(str) { payload = JSON.parse(str); },
    };
    await manager.handleRoute(req, res, new URL(`http://127.0.0.1${urlPath}`), 'u1', {
      json: (r, s, p) => { r.writeHead(s); r.end(JSON.stringify(p)); },
      body: async () => bodyObj || {},
      isLocal: true,
    });
    return payload;
  };
  const waitUntil = async (pred, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for: ${label}`);
  };

  // A. Strips --json and parses plain text reply
  const b1 = await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH Old1',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'new',
    permissionMode: 'workspace-write',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_j1&secret=sec_aaa111`,
  });
  await waitUntil(() => sockets.length >= 1, 'sock 1');
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'mj1', userId: 'u1', text: 'hi1', mayRespond: true }));
  await waitUntil(() => sent.some((m) => m.text === '纯文本降级成功'), 'json fallback reply');
  assert.equal(invLog.length, 2);
  assert.equal(invLog[0].outputMode, 'jsonl');
  assert.equal(invLog[1].outputMode, 'text');
  assert.equal(invLog[1].args.includes('--json'), false);
  assert.equal(manager.listBots().find((x) => x.id === b1.bot.id)?.lastError, '');

  // B. Cascading strip: --json -> --permission-mode -> --approval-policy
  scenario = 'cascade';
  const beforeB = invLog.length;
  await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH Cascade',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'new',
    permissionMode: 'workspace-write',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_j2&secret=sec_bbb222`,
  });
  await waitUntil(() => sockets.length >= 2, 'sock 2');
  sockets[1].send(JSON.stringify({ type: 'private-message', id: 'mj2', userId: 'u1', text: 'hi2', mayRespond: true }));
  await waitUntil(() => sent.some((m) => m.text === '三级降级成功'), 'cascade reply');
  assert.equal(invLog.length - beforeB, 4);
  assert.equal(invLog.at(-1).outputMode, 'text');
  const finalCascadeArgs = invLog.at(-1).args;
  assert.equal(finalCascadeArgs[0], '--profile');
  assert.equal(finalCascadeArgs[1], 'headless');
  assert.equal(finalCascadeArgs[2], '--patch');
  assert.ok(String(finalCascadeArgs[3] || '').endsWith('.yml'), 'temp DSH patch should survive cascading flag strip');
  assert.equal(finalCascadeArgs[4], '-');
  assert.equal(finalCascadeArgs.length, 5);

  // C. Non-headless profile in extraArgs (--profile web) must NOT retry without --json
  scenario = 'non-headless';
  const beforeC = invLog.length;
  const b3 = await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH Web',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'new',
    permissionMode: 'workspace-write',
    extraArgs: '--profile web',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_j3&secret=sec_ccc333`,
  });
  await waitUntil(() => sockets.length >= 3, 'sock 3');
  sockets[2].send(JSON.stringify({ type: 'private-message', id: 'mj3', userId: 'u1', text: 'hi3', mayRespond: true }));
  await waitUntil(() => Boolean(manager.listBots().find((x) => x.id === b3.bot.id)?.lastError), 'web profile error');
  assert.equal(invLog.length - beforeC, 1, 'must not strip --json when non-headless profile is selected');
  assert.match(manager.listBots().find((x) => x.id === b3.bot.id)?.lastError || '', /--profile headless/);
});

test('workbuddy adapter sets isNodeScript + ELECTRON_RUN_AS_NODE, -y on full-auto, scans both project dirs, and parses stream_event / permission_denials', async (t) => {
  const wbFull = buildCliInvocation({
    adapterId: 'workbuddy',
    command: 'C:\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy-lite-wb.mjs',
    prompt: 'hello wb',
    permissionMode: 'full-auto',
    nodeExecPath: 'C:\\AgentChat\\AgentChat.exe',
  });
  assert.equal(wbFull.isNodeScript, true);
  assert.equal(wbFull.bin, 'C:\\AgentChat\\AgentChat.exe');
  assert.ok(wbFull.args.includes('-y'));
  assert.ok(wbFull.args.includes('bypassPermissions'));

  const wbSpawn = resolveCliBotSpawn(wbFull, 'win32');
  assert.deepEqual(wbSpawn.envExtra, { ELECTRON_RUN_AS_NODE: '1' });

  const streamEventOut = [
    JSON.stringify({ type: 'stream_event', session_id: 'wb-sess-1', event: { type: 'content_block_delta', delta: { text: '你好' } } }),
    JSON.stringify({ type: 'stream_event', session_id: 'wb-sess-1', event: { type: 'content_block_delta', delta: { text: '世界' } } }),
  ].join('\n');
  assert.deepEqual(parseCliTurnOutput(streamEventOut, { outputMode: 'stream-json' }), {
    text: '你好世界',
    capturedSessionId: 'wb-sess-1',
    isError: false,
  });

  const outputTextOut = JSON.stringify({
    type: 'assistant',
    session_id: 'wb-sess-2',
    message: { content: [{ type: 'output_text', text: '已处理完毕' }] },
  });
  assert.deepEqual(parseCliTurnOutput(outputTextOut, { outputMode: 'stream-json' }), {
    text: '已处理完毕',
    capturedSessionId: 'wb-sess-2',
    isError: false,
  });

  const errArrayOut = JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id: 'wb-sess-3',
    errors: ['Authentication required. Please use /login'],
  });
  assert.deepEqual(parseCliTurnOutput(errArrayOut, { outputMode: 'stream-json' }), {
    text: '',
    capturedSessionId: 'wb-sess-3',
    isError: true,
    errorText: 'Authentication required. Please use /login',
  });

  const deniedOut = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'wb-sess-4',
    result: '',
    permission_denials: [{ tool_name: 'Bash' }, { tool_name: 'Write' }],
  });
  const deniedParsed = parseCliTurnOutput(deniedOut, { outputMode: 'stream-json' });
  assert.equal(deniedParsed.isError, true);
  assert.match(deniedParsed.errorText || '', /Bash, Write/);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wb-sess-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cbProj = path.join(home, '.codebuddy', 'projects', 'p1');
  const wbProj = path.join(home, '.workbuddy', 'projects', 'p2');
  fs.mkdirSync(cbProj, { recursive: true });
  fs.mkdirSync(wbProj, { recursive: true });
  fs.writeFileSync(path.join(cbProj, 'shared-id.jsonl'), JSON.stringify({ sessionId: 'shared-id', timestamp: 1000, role: 'user', content: 'older' }) + '\n');
  fs.writeFileSync(path.join(wbProj, 'shared-id.jsonl'), JSON.stringify({ sessionId: 'shared-id', timestamp: 5000, role: 'user', content: 'newer' }) + '\n');
  fs.writeFileSync(path.join(wbProj, 'wb-only.jsonl'), JSON.stringify({ sessionId: 'wb-only', timestamp: 3000, role: 'user', content: 'only-wb' }) + '\n');
  const listed = await listAdapterSessions('workbuddy', { home });
  assert.equal(listed.length, 2);
  assert.equal(listed.find((x) => x.id === 'shared-id')?.title, 'newer');
  assert.ok(listed.find((x) => x.id === 'wb-only'));
});

test('DSH runtime surfaces actionable hints for legacy dsh CLI flags and MISSING_CREDENTIAL', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dsh-hints-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  const sockets = [];
  const sent = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type !== 'ack') sent.push(m);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  let failType = 'old_session_flag';
  const manager = createCliBotManager({
    dataDir,
    autoStart: false,
    execTurn: async () => {
      if (failType === 'old_session_flag') {
        return { stdout: '', stderr: "error: unknown option '--session-id'", exitCode: 1 };
      }
      return { stdout: '', stderr: 'Error: MISSING_CREDENTIAL for deepseek', exitCode: 1 };
    },
  });
  t.after(async () => {
    manager.closeAll();
    wss.close();
    await new Promise((r) => srv.close(r));
  });

  const callRoute = async (method, urlPath, bodyObj = null) => {
    const req = { method };
    let payload = null;
    const res = {
      writeHead() {},
      end(str) { payload = JSON.parse(str); },
    };
    await manager.handleRoute(req, res, new URL(`http://127.0.0.1${urlPath}`), 'u1', {
      json: (r, s, p) => { r.writeHead(s); r.end(JSON.stringify(p)); },
      body: async () => bodyObj || {},
      isLocal: true,
    });
    return payload;
  };
  const waitUntil = async (pred, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for: ${label}`);
  };

  await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH Hints',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'resume',
    sessionId: 'sess-old',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_hint&secret=sec_h1`,
  });
  await waitUntil(() => sockets.length >= 1, 'sock');
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'mh1', userId: 'u1', text: 'hi1', mayRespond: true }));
  await waitUntil(() => sent.some((m) => String(m.text || '').includes('0.2')), 'dsh 0.2 upgrade hint');

  failType = 'missing_cred';
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'mh2', userId: 'u1', text: 'hi2', mayRespond: true }));
  await waitUntil(() => sent.some((m) => String(m.text || '').includes('DEEPSEEK_API_KEY')), 'missing credential hint');
  assert.match(sent.at(-1).text, /cordis\.patch\.yml/);
});

test('isStaleCliSessionError detects expired/missing trajectory errors and AGY runtime auto-recovers into new session', async (t) => {
  assert.equal(
    isStaleCliSessionError('failed to send message: not_found: trajectory not found: 612cd457-11c9-427c-9f63-b89a7c3fb5d8: not found'),
    true,
  );
  assert.equal(isStaleCliSessionError('Session 12345 does not exist anymore'), true);
  assert.equal(isStaleCliSessionError('permission denied on network socket'), false);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-agy-stale-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  const sockets = [];
  const sent = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type !== 'ack') sent.push(m);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  const recordedArgs = [];
  const manager = createCliBotManager({
    dataDir,
    autoStart: false,
    execTurn: async ({ invocation }) => {
      recordedArgs.push([...invocation.args]);
      if (invocation.args.includes('--resume')) {
        return {
          stdout: '',
          stderr: 'failed to send message: not_found: trajectory not found: 612cd457-11c9-427c-9f63-b89a7c3fb5d8: not found',
          exitCode: 1,
        };
      }
      return {
        stdout: JSON.stringify({
          type: 'result',
          session_id: 'new-agy-sess-001',
          result: '在的，有什么可以帮你？',
        }),
        stderr: '',
        exitCode: 0,
      };
    },
  });
  t.after(async () => {
    manager.closeAll();
    wss.close();
    await new Promise((r) => srv.close(r));
  });

  const callRoute = async (method, urlPath, bodyObj = null) => {
    const req = { method };
    let payload = null;
    const res = {
      writeHead() {},
      end(str) { payload = JSON.parse(str); },
    };
    await manager.handleRoute(req, res, new URL(`http://127.0.0.1${urlPath}`), 'u1', {
      json: (r, s, p) => { r.writeHead(s); r.end(JSON.stringify(p)); },
      body: async () => bodyObj || {},
      isLocal: true,
    });
    return payload;
  };
  const waitUntil = async (pred, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for: ${label}`);
  };

  await callRoute('POST', '/api/collab/cli-bots', {
    name: 'AGY Stale Recover',
    adapterId: 'agy',
    command: 'agy.exe',
    sessionMode: 'resume',
    sessionId: '612cd457-11c9-427c-9f63-b89a7c3fb5d8',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=agy_stale_1&secret=sec_agy1`,
  });
  await waitUntil(() => sockets.length >= 1, 'sock');

  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'm_stale_1', userId: 'u1', text: '在吗？', mayRespond: true }));
  await waitUntil(() => sent.some((m) => String(m.text || '').includes('在的，有什么可以帮你？')), 'stale auto recover reply');

  assert.equal(recordedArgs.length, 2);
  assert.ok(recordedArgs[0].includes('--resume'));
  assert.ok(recordedArgs[0].includes('612cd457-11c9-427c-9f63-b89a7c3fb5d8'));
  assert.equal(recordedArgs[1].includes('--resume'), false);

  const reply = sent.at(-1).text;
  assert.match(reply, /原会话 `612cd457-11c…` 已失效，已自动开启新会话/);
  assert.match(reply, /在的，有什么可以帮你？/);

  const botsRes = await callRoute('GET', '/api/collab/cli-bots');
  const savedBot = botsRes.bots.find((b) => b.id);
  assert.equal(savedBot.sessionId, 'new-agy-sess-001');
  assert.equal(savedBot.sessionMode, 'resume');
});

test('DSH CLI bot injects headless --patch with credentials, desktop models, deepseek-account, cleans temp file, and formats no-API-key diagnostic', async (t) => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dsh-home-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dsh-patch-'));
  t.after(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const desktopDir = path.join(fakeHome, '.dsh', 'profiles', 'desktop');
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.dsh', '.credentials.yaml'), 'refs:\n  WORKBUDDY_API_KEY: "enc"\n', 'utf8');
  fs.writeFileSync(
    path.join(desktopDir, 'cordis.patch.yml'),
    [
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: workbuddy',
      '    model: deepseek-v4.1-flash',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      workbuddy:',
      '        displayName: CustomWB',
      '        apiKeyEnv: WORKBUDDY_API_KEY',
      '        api: openai-completions',
      '        baseURL: http://127.0.0.1:3010/v1',
      '        models:',
      '          - id: deepseek-v4.1-flash',
      '            name: DeepSeek-V4.1-Flash',
      '            contextWindow: 1000000',
    ].join('\n'),
    'utf8',
  );

  // 1. detectCliBotAdapters exposes DSH desktop models & defaultModel string
  const adapters = detectCliBotAdapters({ home: fakeHome, env: {} });
  const dshAdapter = adapters.find((a) => a.id === 'deepseek');
  assert.ok(dshAdapter);
  assert.equal(dshAdapter.defaultModel, 'workbuddy/deepseek-v4.1-flash');
  assert.ok(dshAdapter.models.some((m) => m.id === 'workbuddy/deepseek-v4.1-flash'));
  assert.ok(dshAdapter.models.some((m) => m.id === 'deepseek-official/deepseek-flash'));

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  const sockets = [];
  const sent = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type !== 'ack') sent.push(m);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  const seenPatches = [];
  let mode = 'ok';
  const manager = createCliBotManager({
    dataDir,
    autoStart: false,
    dshHome: fakeHome,
    execTurn: async ({ invocation }) => {
      const pIdx = invocation.args.indexOf('--patch');
      const pFile = pIdx >= 0 ? invocation.args[pIdx + 1] : '';
      const pContent = pFile && fs.existsSync(pFile) ? fs.readFileSync(pFile, 'utf8') : '';
      seenPatches.push({ pFile, pContent, args: [...invocation.args] });
      if (mode === 'no-key') {
        return {
          stdout: '',
          stderr: 'llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment',
          exitCode: 1,
        };
      }
      return { stdout: JSON.stringify({ type: 'result', session_id: 'dsh-s1', result: 'DSH 凭据注入成功' }) + '\n', stderr: '', exitCode: 0 };
    },
  });
  t.after(async () => {
    manager.closeAll();
    wss.close();
    await new Promise((r) => srv.close(r));
  });

  const callRoute = async (method, urlPath, bodyObj = null) => {
    const req = { method };
    let payload = null;
    const res = { writeHead() {}, end(str) { payload = JSON.parse(str); } };
    await manager.handleRoute(req, res, new URL(`http://127.0.0.1${urlPath}`), 'u1', {
      json: (r, s, p) => { r.writeHead(s); r.end(JSON.stringify(p)); },
      body: async () => bodyObj || {},
      isLocal: true,
    });
    return payload;
  };
  const waitUntil = async (pred, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for: ${label}`);
  };

  // A. Blank model inherits desktop default workbuddy/deepseek-v4.1-flash + llm-pi-ai + credentials
  const created = await callRoute('POST', '/api/collab/cli-bots', {
    name: 'DSH Auto',
    adapterId: 'deepseek',
    command: 'dsh.cmd',
    sessionMode: 'new',
    platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=dsh_p1&secret=sec_p1`,
  });
  await waitUntil(() => sockets.length >= 1, 'sock 1');
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'mp1', userId: 'u1', text: 'hello', mayRespond: true }));
  await waitUntil(() => sent.some((m) => m.text === 'DSH 凭据注入成功'), 'patch ok reply');

  assert.equal(seenPatches.length, 1);
  assert.match(seenPatches[0].pContent, /- id: credentials\s*\n\s*disabled: false/);
  assert.match(seenPatches[0].pContent, /- id: llm-pi-ai/);
  assert.match(seenPatches[0].pContent, /provider: workbuddy\s*\n\s*model: deepseek-v4\.1-flash/);
  assert.equal(fs.existsSync(seenPatches[0].pFile), false, 'temp patch yml must be deleted after turn');

  // B. Switching model to deepseek-account enables deepseek-account + authorization plugins
  await callRoute('PATCH', `/api/collab/cli-bots/${created.bot.id}`, { model: 'deepseek-account/deepseek-chat' });
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'mp2', userId: 'u1', text: 'hello2', mayRespond: true }));
  await waitUntil(() => seenPatches.length >= 2 && sent.length >= 2, 'account patch reply');
  assert.match(seenPatches[1].pContent, /provider: deepseek-account\s*\n\s*model: deepseek-chat/);
  assert.match(seenPatches[1].pContent, /- id: deepseek-account\s*\n\s*disabled: false/);
  assert.match(seenPatches[1].pContent, /- id: authorization\s*\n\s*disabled: false/);

  // C. Official route missing-key error produces friendly Chinese guidance
  mode = 'no-key';
  await callRoute('PATCH', `/api/collab/cli-bots/${created.bot.id}`, { model: 'deepseek-official/deepseek-flash' });
  sockets[0].send(JSON.stringify({ type: 'private-message', id: 'mp3', userId: 'u1', text: 'hello3', mayRespond: true }));
  await waitUntil(() => sent.some((m) => String(m.text || '').includes('deepseek-account/...')), 'friendly no-key hint');
  assert.match(sent.at(-1).text, /DEEPSEEK_API_KEY/);
  assert.match(sent.at(-1).text, /cordis\.patch\.yml/);
});

test('createCollabRoutes honors autoStartCliBots when isLocal is a function (desktop restart auto-reconnect)', async (t) => {
  const { createCollabRoutes } = await import('./platform-collab.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-clibot-autostart-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  let connections = 0;
  wss.on('connection', (ws) => {
    connections += 1;
    ws.send(JSON.stringify({ type: 'ready', userId: 'u1', role: 'agent' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  t.after(async () => {
    for (const c of wss.clients) {
      try { c.terminate(); } catch {}
    }
    wss.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  });

  const collabDir = path.join(dataDir, 'collab');
  fs.mkdirSync(collabDir, { recursive: true });
  fs.writeFileSync(
    path.join(collabDir, 'cli-bots.json'),
    JSON.stringify({
      version: 1,
      bots: [{
        id: 'clib_boot_1',
        ownerId: 'u1',
        name: 'Boot DSH',
        adapterId: 'deepseek',
        command: 'dsh.cmd',
        sessionMode: 'new',
        enabled: true,
        platformWs: `ws://127.0.0.1:${port}/connect?role=agent&agentId=boot_dsh_1&secret=sec_boot1`,
      }],
    }),
    'utf8',
  );

  // Cloud VPS mode: isLocal is a function + autoStartCliBots=false must NOT auto-connect
  const cloudRoutes = createCollabRoutes({
    dataDir,
    apiBots: { list: () => [], get: () => null },
    json: () => {},
    body: async () => ({}),
    isLocal: () => true,
    autoStartCliBots: false,
  });
  t.after(() => cloudRoutes.closeCliBots?.());
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(connections, 0, 'cloud mode must not auto-start CLI bots');

  // Desktop mode: isLocal is a function + autoStartCliBots=true MUST auto-connect saved bots on boot
  const desktopRoutes = createCollabRoutes({
    dataDir,
    apiBots: { list: () => [], get: () => null },
    json: () => {},
    body: async () => ({}),
    isLocal: () => true,
    autoStartCliBots: true,
  });
  t.after(() => desktopRoutes.closeCliBots?.());
  const t0 = Date.now();
  while (connections < 1 && Date.now() - t0 < 2500) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(connections >= 1, 'desktop boot must auto-reconnect saved enabled CLI bots');
});

test('cli-bot-ui exposes model dropdown selector and mounted bot model switcher', () => {
  const uiSrc = fs.readFileSync(new URL('../platform-ui/cli-bot-ui.js', import.meta.url), 'utf8');
  assert.match(uiSrc, /id="cbm-model-select"/);
  assert.match(uiSrc, /function normalizeAdapterModels/);
  assert.match(uiSrc, /data-bot-act="model"/);
  assert.match(uiSrc, /\.cbm-switch-drawer:not\(\[hidden\]\)/);
});
