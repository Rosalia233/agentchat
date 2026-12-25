import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  classifyStreamFallback,
  configureCliStreamArgs,
  createCliStreamParser,
  detectCliModelFallback,
} from './collab/cli-stream.js';
import { createCollabRoutes } from './platform-collab.js';

function createReqResHarness(route, owner) {
  return async function request(method, pathname, input) {
    const res = {
      writeHead(code) { this.statusCode = code; },
      end(text) { this.payload = JSON.parse(text); },
    };
    const req = { method, headers: {}, socket: { remoteAddress: '127.0.0.1' }, input };
    assert.equal(await route(req, res, new URL(pathname, 'http://127.0.0.1'), owner), true);
    return res;
  };
}

async function waitRoomIdle(request, roomId, memberId, prevMsgCount) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const r = await request('GET', `/api/collab/rooms/${roomId}`);
    const room = r.payload?.room;
    const msgs = (room?.messages || []).filter((m) => m.senderId === memberId);
    const last = msgs[msgs.length - 1];
    if (
      msgs.length > prevMsgCount
      && !room?.running
      && !room?.supervisorState?.running
      && (last?.status === 'done' || last?.status === 'error')
    ) {
      return { room, msgs, last };
    }
    await new Promise((rsl) => setTimeout(rsl, 60));
  }
  throw new Error(`Timed out waiting for member ${memberId} completion`);
}

test('configureCliStreamArgs 与 classifyStreamFallback 覆盖所有 CLI 家族及兼容性降级', () => {
  // 1) claude-cli / workbuddy-cli: legacy text -> stream-json --verbose --include-partial-messages
  for (const kind of ['claude-cli', 'workbuddy-cli']) {
    const args = ['-p', '--output-format', 'text', '-y'];
    const spec = configureCliStreamArgs({ kind, cmd: 'claude.exe', args, streamMode: 'full' });
    assert.equal(spec.protocol, 'claude-stream');
    assert.deepEqual(args, ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '-y']);

    const basicArgs = [...args];
    configureCliStreamArgs({ kind, cmd: 'claude.exe', args: basicArgs, streamMode: 'basic' });
    assert.equal(basicArgs.includes('--verbose'), true);
    assert.equal(basicArgs.includes('--include-partial-messages'), false);

    const offArgs = [...args];
    const offSpec = configureCliStreamArgs({ kind, cmd: 'claude.exe', args: offArgs, streamMode: 'off' });
    assert.equal(offSpec.protocol, null);
    assert.equal(offArgs.includes('text'), true);
    assert.equal(offArgs.includes('--verbose'), false);
    assert.equal(offArgs.includes('--include-partial-messages'), false);

    // Explicitly user-chosen --output-format json is preserved untouched
    const jsonArgs = ['-p', '--output-format', 'json'];
    assert.equal(configureCliStreamArgs({ kind, cmd: 'claude.exe', args: jsonArgs, streamMode: 'full' }).protocol, null);
    assert.deepEqual(jsonArgs, ['-p', '--output-format', 'json']);
  }

  // Two-step fallback vs direct stream-json fallback
  assert.equal(
    classifyStreamFallback({
      kind: 'claude-cli',
      streamMode: 'full',
      stderrText: "error: unknown option '--include-partial-messages'",
      sawJsonEvent: false,
    })?.nextMode,
    'basic',
  );
  assert.equal(
    classifyStreamFallback({
      kind: 'claude-cli',
      streamMode: 'full',
      stderrText: "error: unknown option '--output-format' stream-json",
      sawJsonEvent: false,
    })?.nextMode,
    'off',
  );

  // 2) codex-cli: always injects --json after exec
  const codexArgs = ['exec', '--skip-git-repo-check', '-'];
  const codexSpec = configureCliStreamArgs({ kind: 'codex-cli', cmd: 'codex.exe', args: codexArgs, streamMode: 'full' });
  assert.equal(codexSpec.protocol, 'codex-jsonl');
  assert.equal(codexArgs[1], '--json');
  const codexOff = [...codexArgs];
  configureCliStreamArgs({ kind: 'codex-cli', cmd: 'codex.exe', args: codexOff, streamMode: 'off' });
  assert.equal(codexOff.includes('--json'), false);

  // 3) agy-cli: agy.exe omits --verbose; gemini keeps stream-json
  const agyArgs = ['--output-format', 'text', '--dangerously-skip-permissions', '-p', 'hi'];
  const agySpec = configureCliStreamArgs({ kind: 'agy-cli', cmd: 'C:\\Users\\a\\AppData\\Local\\agy\\bin\\agy.exe', args: agyArgs, streamMode: 'full' });
  assert.equal(agySpec.protocol, 'agy-stream');
  assert.equal(agyArgs.includes('stream-json'), true);
  assert.equal(agyArgs.includes('--verbose'), false);

  const gemArgs = ['-p'];
  const gemSpec = configureCliStreamArgs({ kind: 'agy-cli', cmd: 'C:\\npm\\gemini.cmd', args: gemArgs, streamMode: 'full' });
  assert.equal(gemSpec.protocol, 'gemini-stream');
  assert.equal(gemArgs.includes('--output-format') && gemArgs.includes('stream-json'), true);
  assert.equal(gemArgs.includes('--verbose'), false);

  // 4) deepseek-cli: dsh inserts --json before '-', never before --profile <name>; opencode normalizes run --format json
  const dshArgs = ['--profile', 'headless', '--approval-policy', 'never', '--sandbox', 'workspace-write', '-'];
  const dshSpec = configureCliStreamArgs({ kind: 'deepseek-cli', cmd: 'D:\\DSH\\dsh.cmd', args: dshArgs, streamMode: 'full' });
  assert.equal(dshSpec.protocol, 'dsh-jsonl');
  assert.deepEqual(dshArgs, ['--profile', 'headless', '--approval-policy', 'never', '--sandbox', 'workspace-write', '--json', '-']);

  const ocArgs = ['run', 'hello'];
  const ocSpec = configureCliStreamArgs({ kind: 'deepseek-cli', cmd: '/usr/local/bin/opencode', args: ocArgs, streamMode: 'full' });
  assert.equal(ocSpec.protocol, 'opencode-jsonl');
  assert.deepEqual(ocArgs, ['run', '--format', 'json', 'hello']);

  // 5) qoder-cli & grok-cli
  const qArgs = ['-p', 'hi', '--output-format', 'text'];
  assert.equal(configureCliStreamArgs({ kind: 'qoder-cli', cmd: 'qodercli.exe', args: qArgs, streamMode: 'full' }).protocol, 'generic-stream-json');
  assert.equal(qArgs.includes('stream-json'), true);

  const gArgs = ['--no-auto-update', '--output-format', 'plain', '-p', 'hi'];
  assert.equal(configureCliStreamArgs({ kind: 'grok-cli', cmd: 'grok.exe', args: gArgs, streamMode: 'full' }).protocol, 'generic-stream-json');
  assert.equal(gArgs.includes('stream-json'), true);
  assert.equal(
    classifyStreamFallback({
      kind: 'grok-cli',
      streamMode: 'full',
      stderrText: "error: invalid value 'stream-json' [possible values: plain, json, streaming-json]",
      sawJsonEvent: false,
    })?.nextMode,
    'basic',
  );
  const gBasic = ['--no-auto-update', '--output-format', 'stream-json', '-p', 'hi'];
  configureCliStreamArgs({ kind: 'grok-cli', cmd: 'grok.exe', args: gBasic, streamMode: 'basic' });
  assert.equal(gBasic.includes('streaming-json'), true);
});

test('createCliStreamParser 精确解析 agy / claude token delta / dsh / opencode / codex 流事件', () => {
  // agy-stream happy & error
  const agyChunks = [];
  const agyTests = [];
  const agyParser = createCliStreamParser({
    protocol: 'agy-stream',
    cliKind: 'agy-cli',
    onChunk: (_d, full) => { if (typeof full === 'string') agyChunks.push(full); },
    onTestEvent: (ev) => agyTests.push(ev),
    isCollabTestCommand: (c) => /--test/.test(c),
  });
  agyParser.feed(`${JSON.stringify({ event: 'init', conversation_id: 'c1', init: { cwd: '.' } })}\n`);
  agyParser.feed(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } })}\n`);
  agyParser.feed(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', tool_info: { command: 'node --test a.test.mjs' }, state: 'DONE' } })}\n`);
  agyParser.feed(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'response', delta: '流式' } })}\n`);
  agyParser.feed(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '流式完成结果' } })}\n`);
  agyParser.flush();
  const agyState = agyParser.getState();
  assert.equal(agyState.text, '流式完成结果');
  assert.equal(agyState.hasCompletedOutput, true);
  assert.equal(agyTests.some((e) => e.command === 'node --test a.test.mjs' && e.exitCode === 0), true);
  assert.ok(agyChunks.some((c) => c.includes('agy-cli 实时进度')));
  assert.ok(agyChunks.some((c) => c === '流式完成结果'));

  // agy-stream ERROR result
  const agyErr = createCliStreamParser({ protocol: 'agy-stream', cliKind: 'agy-cli' });
  agyErr.feed(`${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'invalid model selection' } })}\n`);
  assert.match(agyErr.getState().resultError, /invalid model selection/);

  // claude-stream token-level delta deduplication across stream_event -> assistant -> result
  const claudeChunks = [];
  const claudeParser = createCliStreamParser({
    protocol: 'claude-stream',
    cliKind: 'claude-cli',
    onChunk: (_d, full) => { if (typeof full === 'string') claudeChunks.push(full); },
  });
  claudeParser.feed(`${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } })}\n`);
  claudeParser.feed(`${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '第一段' } } })}\n`);
  claudeParser.feed(`${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '完成。' } } })}\n`);
  claudeParser.feed(`${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Read' } } })}\n`);
  claudeParser.feed(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '第一段完成。' }] } })}\n`);
  assert.equal(claudeParser.getState().text, '第一段完成。');
  assert.ok(claudeChunks.some((c) => c === '第一段'));
});

test('所有 CLI 类型端到端集成测试：流式实时推流 + 工具门禁 + 旧版多级兜底降级', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-all-cli-stream-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-all-cli-stream-ws-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(wsDir, 'ok.test.mjs'), '', 'utf8');

  const logPath = path.join(dataDir, 'calls.jsonl');

  // Shared mock runner script driven by __CLI__ tag inside member args or prompt
  const runnerPath = path.join(dataDir, 'universal-mock-cli.mjs');
  fs.writeFileSync(runnerPath, `
import fs from 'node:fs';
const argv = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const kindIdx = argv.indexOf('--mock-kind');
const mockKind = kindIdx >= 0 ? argv[kindIdx + 1] : '';

let stdinText = '';
if (mockKind !== 'gemini' && mockKind !== 'opencode' && mockKind !== 'qoder' && mockKind !== 'grok') {
  stdinText = await new Promise((resolve) => {
    let b = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { b += c; });
    process.stdin.on('end', () => resolve(b));
  });
}
const combined = stdinText + '\\n' + argv.join(' ');
const caseMatch = combined.match(/__CASE__:([a-z0-9_-]+)/i);
const testCase = caseMatch ? caseMatch[1] : 'happy';

fs.appendFileSync(logPath, JSON.stringify({ mockKind, testCase, argv }) + '\\n', 'utf8');
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (mockKind === 'codex') {
  if (testCase === 'fallback' && argv.includes('--json')) {
    process.stderr.write("error: unexpected argument '--json' found\\n");
    process.exit(1);
  }
  if (!argv.includes('--json')) {
    process.stdout.write('codex-plain-fallback-ok\\n');
    process.exit(0);
  }
  if (testCase === 'fail') {
    emit({ type: 'turn.failed', error: { message: 'codex sandbox crash' } });
    process.exit(0);
  }
  emit({ type: 'thread.started', thread_id: 'th1' });
  emit({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: '正在执行 Cod' } });
  await sleep(110);
  emit({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: process.execPath + ' --test ok.test.mjs' } });
  emit({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: process.execPath + ' --test ok.test.mjs', exit_code: 0, aggregated_output: '1 pass' } });
  emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Codex 流式执行完成' } });
  emit({ type: 'turn.completed' });
  process.exit(0);
}

if (mockKind === 'workbuddy') {
  if (testCase === 'two-step-fallback' && argv.includes('--include-partial-messages')) {
    process.stderr.write("error: unknown option '--include-partial-messages'\\n");
    process.exit(1);
  }
  emit({ type: 'system', subtype: 'init', model: 'glm-work' });
  if (argv.includes('--include-partial-messages')) {
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'WB流式' } } });
    await sleep(110);
  }
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'WorkBuddy流式通过' }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'WorkBuddy流式通过' });
  process.exit(0);
}

if (mockKind === 'gemini') {
  if (testCase === 'fallback' && argv.includes('stream-json')) {
    process.stderr.write("Unknown argument: output-format stream-json\\n");
    process.exit(1);
  }
  if (!argv.includes('stream-json')) {
    process.stdout.write('gemini-fallback-ok\\n');
    process.exit(0);
  }
  emit({ type: 'init', session_id: 'g1', model: 'gemini-2.5' });
  emit({ type: 'message', role: 'assistant', content: 'Gemini前段 ', delta: true });
  await sleep(110);
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'gt1', parameters: { command: process.execPath + ' --test ok.test.mjs' } });
  emit({ type: 'tool_result', tool_id: 'gt1', status: 'success', output: 'ok' });
  emit({ type: 'message', role: 'assistant', content: 'Gemini流式完成', delta: true });
  emit({ type: 'result', status: 'success' });
  process.exit(0);
}

if (mockKind === 'dsh') {
  if (testCase === 'fallback' && argv.includes('--json')) {
    process.stderr.write("error: unknown option '--json'\\n");
    process.exit(1);
  }
  if (!argv.includes('--json')) {
    process.stdout.write('dsh-plain-ok\\n');
    process.exit(0);
  }
  emit({ type: 'session', sessionId: 's1' });
  emit({ type: 'thinking', text: '分析需求中' });
  await sleep(110);
  emit({ type: 'tool_call', callId: 'dc1', tool: 'bash', input: { command: process.execPath + ' --test ok.test.mjs' } });
  emit({ type: 'tool_result', callId: 'dc1', status: 'completed', result: 'pass' });
  emit({ type: 'text', text: '被截断摘要...', truncated: true });
  emit({ type: 'final', sessionId: 's1', reason: 'stop', text: 'DSH完整无损结论' });
  process.exit(0);
}

if (mockKind === 'opencode') {
  if (testCase === 'fallback' && argv.includes('json')) {
    process.stderr.write("error: unknown option '--format' json\\n");
    process.exit(1);
  }
  if (!argv.includes('json')) {
    process.stdout.write('opencode-plain-ok\\n');
    process.exit(0);
  }
  emit({ type: 'step_start', part: { type: 'step-start' } });
  emit({ type: 'reasoning', part: { text: '检查测试' } });
  await sleep(110);
  emit({ type: 'tool_use', part: { tool: 'bash', state: { status: 'completed', input: { command: process.execPath + ' --test ok.test.mjs' }, output: 'pass' } } });
  emit({ type: 'text', part: { text: 'OpenCode流式完成' } });
  emit({ type: 'step_finish', part: { reason: 'stop' } });
  process.exit(0);
}

if (mockKind === 'qoder') {
  if (testCase === 'fallback' && argv.includes('stream-json')) {
    process.stderr.write("unknown option '--output-format' stream-json\\n");
    process.exit(1);
  }
  if (!argv.includes('stream-json')) {
    process.stdout.write('qoder-plain-ok\\n');
    process.exit(0);
  }
  emit({ type: 'system', subtype: 'init' });
  await sleep(110);
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Qoder流式结果' }] } });
  emit({ type: 'result', is_error: false, result: 'Qoder流式结果' });
  process.exit(0);
}

if (mockKind === 'grok') {
  const fmtIdx = argv.indexOf('--output-format');
  const fmt = fmtIdx >= 0 ? argv[fmtIdx + 1] : '';
  if (fmt === 'stream-json') {
    process.stderr.write("error: invalid value 'stream-json' for '--output-format' [possible values: plain, json, streaming-json]\\n");
    process.exit(1);
  }
  if (testCase === 'fallback' && fmt === 'streaming-json') {
    process.stderr.write("error: invalid value 'streaming-json' for '--output-format'\\n");
    process.exit(1);
  }
  if (fmt === 'plain') {
    process.stdout.write('grok-plain-ok\\n');
    process.exit(0);
  }
  emit({ type: 'delta', delta: 'Grok' });
  await sleep(110);
  emit({ type: 'delta', delta: '切换streaming-json成功' });
  emit({ type: 'result', result: 'Grok切换streaming-json成功' });
  process.exit(0);
}
`, 'utf8');

  // Specific filenames so detect logic works identically to real binaries
  const opencodePath = path.join(dataDir, 'opencode-cli.mjs');
  fs.copyFileSync(runnerPath, opencodePath);

  const dshWrapperPath = path.join(dataDir, 'dsh.cmd');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      dshWrapperPath,
      `@echo off\r\n"${process.execPath}" "${runnerPath}" %*\r\n`,
      'utf8',
    );
  } else {
    fs.writeFileSync(dshWrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${runnerPath}" "$@"\n`, 'utf8');
    fs.chmodSync(dshWrapperPath, 0o755);
  }

  const route = createCollabRoutes({
    dataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    body: async (req) => req.input,
    json: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });
  const owner = { id: 'owner-1', displayName: 'Owner' };
  const request = createReqResHarness(route, owner);

  const createRes = await request('POST', '/api/collab/rooms', {
    workspaceDir: wsDir,
    name: 'AllCliStreamRoom',
    enableReview: false,
    useWorktree: false,
    members: [
      { id: 'codex', name: 'CodexM', role: 'worker', kind: 'codex-cli', command: runnerPath, argsTemplate: 'exec --mock-kind codex --skip-git-repo-check -', promptMode: 'stdin', maxRetries: 0 },
      { id: 'wb', name: 'WorkBuddyM', role: 'worker', kind: 'workbuddy-cli', command: runnerPath, argsTemplate: '-p --mock-kind workbuddy --output-format text -y', promptMode: 'stdin', maxRetries: 0 },
      { id: 'gem', name: 'GeminiM', role: 'worker', kind: 'agy-cli', command: runnerPath, argsTemplate: '--mock-kind gemini -p {prompt}', promptMode: 'arg', maxRetries: 0 },
      { id: 'dsh', name: 'DshM', role: 'worker', kind: 'deepseek-cli', command: dshWrapperPath, argsTemplate: '--profile headless --mock-kind dsh --approval-policy never -', promptMode: 'stdin', maxRetries: 0 },
      { id: 'oc', name: 'OpenCodeM', role: 'worker', kind: 'deepseek-cli', command: opencodePath, argsTemplate: 'run --mock-kind opencode {prompt}', promptMode: 'arg', maxRetries: 0 },
      { id: 'qoder', name: 'QoderM', role: 'worker', kind: 'qoder-cli', command: runnerPath, argsTemplate: '-p {prompt} --mock-kind qoder --output-format text', promptMode: 'arg', maxRetries: 0 },
      { id: 'grok', name: 'GrokM', role: 'worker', kind: 'grok-cli', command: runnerPath, argsTemplate: '--no-auto-update --mock-kind grok --output-format plain -p {prompt}', promptMode: 'arg', maxRetries: 0 },
    ],
  });
  assert.equal(createRes.statusCode < 400, true, JSON.stringify(createRes.payload));
  const roomId = createRes.payload.room.id;
  const cmdStr = `${process.execPath} --test ok.test.mjs`;

  // 1) Codex stream + test gate + fail + fallback
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: `@CodexM __CASE__:happy \`${cmdStr}\`` });
  const rCodex = await waitRoomIdle(request, roomId, 'codex', 0);
  assert.equal(rCodex.last.status, 'done');
  assert.equal(rCodex.last.text.trim(), 'Codex 流式执行完成');

  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@CodexM __CASE__:fail' });
  const rCodexFail = await waitRoomIdle(request, roomId, 'codex', rCodex.msgs.length);
  assert.equal(rCodexFail.last.status, 'error');
  assert.match(rCodexFail.last.text, /codex sandbox crash/);

  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@CodexM __CASE__:fallback' });
  const rCodexFb = await waitRoomIdle(request, roomId, 'codex', rCodexFail.msgs.length);
  assert.equal(rCodexFb.last.status, 'done');
  assert.equal(rCodexFb.last.text.trim(), 'codex-plain-fallback-ok');

  // 2) WorkBuddy two-step fallback (--include-partial-messages unsupported -> basic stream-json)
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@WorkBuddyM __CASE__:two-step-fallback' });
  const rWb = await waitRoomIdle(request, roomId, 'wb', 0);
  assert.equal(rWb.last.status, 'done');
  assert.equal(rWb.last.text.trim(), 'WorkBuddy流式通过');

  // 3) Gemini stream & fallback
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: `@GeminiM __CASE__:happy \`${cmdStr}\`` });
  const rGem = await waitRoomIdle(request, roomId, 'gem', 0);
  assert.equal(rGem.last.status, 'done');
  assert.equal(rGem.last.text.trim(), 'Gemini前段\n\nGemini流式完成');
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@GeminiM __CASE__:fallback' });
  const rGemFb = await waitRoomIdle(request, roomId, 'gem', rGem.msgs.length);
  assert.equal(rGemFb.last.status, 'done');
  assert.equal(rGemFb.last.text.trim(), 'gemini-fallback-ok');

  // 4) DSH --json lossless final text + test gate + fallback
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: `@DshM __CASE__:happy \`${cmdStr}\`` });
  const rDsh = await waitRoomIdle(request, roomId, 'dsh', 0);
  assert.equal(rDsh.last.status, 'done');
  assert.equal(rDsh.last.text.trim(), 'DSH完整无损结论');
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@DshM __CASE__:fallback' });
  const rDshFb = await waitRoomIdle(request, roomId, 'dsh', rDsh.msgs.length);
  assert.equal(rDshFb.last.status, 'done');
  assert.equal(rDshFb.last.text.trim(), 'dsh-plain-ok');

  // 5) OpenCode run --format json + test gate + fallback
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: `@OpenCodeM __CASE__:happy \`${cmdStr}\`` });
  const rOc = await waitRoomIdle(request, roomId, 'oc', 0);
  assert.equal(rOc.last.status, 'done');
  assert.equal(rOc.last.text.trim(), 'OpenCode流式完成');
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@OpenCodeM __CASE__:fallback' });
  const rOcFb = await waitRoomIdle(request, roomId, 'oc', rOc.msgs.length);
  assert.equal(rOcFb.last.status, 'done');
  assert.equal(rOcFb.last.text.trim(), 'opencode-plain-ok');

  // 6) Qoder stream-json & fallback
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@QoderM __CASE__:happy' });
  const rQoder = await waitRoomIdle(request, roomId, 'qoder', 0);
  assert.equal(rQoder.last.status, 'done');
  assert.equal(rQoder.last.text.trim(), 'Qoder流式结果');
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@QoderM __CASE__:fallback' });
  const rQoderFb = await waitRoomIdle(request, roomId, 'qoder', rQoder.msgs.length);
  assert.equal(rQoderFb.last.status, 'done');
  assert.equal(rQoderFb.last.text.trim(), 'qoder-plain-ok');

  // 7) Grok stream-json -> streaming-json switch + plain fallback
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@GrokM __CASE__:happy' });
  const rGrok = await waitRoomIdle(request, roomId, 'grok', 0);
  assert.equal(rGrok.last.status, 'done');
  assert.equal(rGrok.last.text.trim(), 'Grok切换streaming-json成功');
  await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@GrokM __CASE__:fallback' });
  const rGrokFb = await waitRoomIdle(request, roomId, 'grok', rGrok.msgs.length);
  assert.equal(rGrokFb.last.status, 'done');
  assert.equal(rGrokFb.last.text.trim(), 'grok-plain-ok');

  const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const wbLogs = logs.filter((l) => l.mockKind === 'workbuddy');
  assert.equal(wbLogs.length, 2);
  assert.equal(wbLogs[0].argv.includes('--include-partial-messages'), true);
  assert.equal(wbLogs[1].argv.includes('--include-partial-messages'), false);
  assert.equal(wbLogs[1].argv.includes('stream-json'), true);

  const grokHappyLogs = logs.filter((l) => l.mockKind === 'grok' && l.testCase === 'happy');
  assert.equal(grokHappyLogs.length, 2);
  assert.equal(grokHappyLogs[0].argv.includes('stream-json'), true);
  assert.equal(grokHappyLogs[1].argv.includes('streaming-json'), true);
});

test('#68 detectCliModelFallback 与 createCliStreamParser 心跳/回退路由解析（不伪造 lastOutputAt）', () => {
  // Chinese & English fallback notices
  const zh1 = detectCliModelFallback('模型 DeepSeek-V4.1-Flash 当前不可用，已自动回退到 auto', 'DeepSeek-V4.1-Flash');
  assert.equal(zh1?.actualModel, 'auto');
  assert.match(zh1?.reason || '', /回退到 auto/);

  const zh2 = detectCliModelFallback('\x1b[33m提示：当前模型暂不可用，自动切换至 `auto`。\x1b[0m', 'DeepSeek-V4.1-Flash');
  assert.equal(zh2?.actualModel, 'auto');

  const zh3 = detectCliModelFallback('模型配额受限，已降级为 qwen3-coder-plus', 'DeepSeek-V4.1-Flash');
  assert.equal(zh3?.actualModel, 'qwen3-coder-plus');

  const en1 = detectCliModelFallback('Warning: Model DeepSeek-V4.1-Flash is currently unavailable, falling back to auto.', 'DeepSeek-V4.1-Flash');
  assert.equal(en1?.actualModel, 'auto');

  const en2 = detectCliModelFallback('Model unsupported, routing to claude-sonnet-4-5', 'DeepSeek-V4.1-Flash');
  assert.equal(en2?.actualModel, 'claude-sonnet-4-5');

  // Non-fallback / same-model guards
  assert.equal(detectCliModelFallback('[CLI 兼容] 当前 qoder-cli 不支持结构化流式参数，已自动降级为纯文本模式重试。', 'DeepSeek-V4.1-Flash'), null);
  assert.equal(detectCliModelFallback('falling back to text mode', 'DeepSeek-V4.1-Flash'), null);
  assert.equal(detectCliModelFallback('已自动回退到 DeepSeek-V4.1-Flash', 'DeepSeek-V4.1-Flash'), null);

  // Parser heartbeat must NOT advance lastOutputAt and must NOT emit stderr/raw supervisor chunks
  const t0 = Date.now() - 15000;
  const fullChunks = [];
  const rawChunks = [];
  const fallbacks = [];
  const parser = createCliStreamParser({
    protocol: 'generic-stream-json',
    cliKind: 'qoder-cli',
    startedAt: t0,
    configuredModel: 'DeepSeek-V4.1-Flash',
    waitingOutputThresholdMs: 5000,
    onChunk: (delta, full, raw) => {
      if (typeof full === 'string') fullChunks.push(full);
      if (delta || raw) rawChunks.push(delta || raw);
    },
    onModelFallback: (fb) => fallbacks.push(fb),
  });

  parser.feed('模型 DeepSeek-V4.1-Flash 当前不可用，已自动回退到 auto\n');
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].configuredModel, 'DeepSeek-V4.1-Flash');
  assert.equal(fallbacks[0].actualModel, 'auto');

  const stateBeforeHb = parser.getState();
  const rawCountBeforeHb = rawChunks.length;
  const hbNow = stateBeforeHb.lastOutputAt + 12000;
  const hb = parser.emitHeartbeat(hbNow);
  const stateAfterHb = parser.getState();

  assert.equal(hb.runState, 'waiting_output');
  assert.equal(hb.waitingOutput, true);
  assert.equal(stateAfterHb.lastOutputAt, stateBeforeHb.lastOutputAt, '心跳不得篡改 lastOutputAt');
  assert.equal(rawChunks.length, rawCountBeforeHb, '心跳不得向监工原始输出通道发数据');
  assert.match(fullChunks.at(-1) || '', /进程仍在运行，等待输出/);
  assert.match(fullChunks.at(-1) || '', /配置 DeepSeek-V4\.1-Flash → 实际 auto/);
});

test('#68 端到端：Qoder CN 回退 auto 后静默期持续刷新耗时/等待输出，且心跳绝不续命 idleTimeoutMs', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-qoder-hb-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-qoder-hb-ws-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const mockQoderPath = path.join(dataDir, 'mock-qoder.mjs');
  fs.writeFileSync(mockQoderPath, `
const argv = process.argv.slice(2);
const caseIdx = argv.indexOf('--mock-case');
const testCase = caseIdx >= 0 ? argv[caseIdx + 1] : '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

if (testCase === 'silent_fallback_ok') {
  process.stderr.write('提示：模型 DeepSeek-V4.1-Flash 当前不可用，已自动回退到 auto\\n');
  await sleep(680);
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Qoder 自动路由 auto 后顺利完成' }] } });
  emit({ type: 'result', is_error: false, result: 'Qoder 自动路由 auto 后顺利完成' });
  process.exit(0);
}

if (testCase === 'silent_hang_timeout') {
  process.stderr.write('提示：模型 DeepSeek-V4.1-Flash 当前不可用，已自动回退到 auto\\n');
  await sleep(30000);
  process.exit(0);
}
process.exit(0);
`, 'utf8');

  const route = createCollabRoutes({
    dataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    body: async (req) => req.input,
    json: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
    cliHeartbeatIntervalMs: 110,
    cliWaitingOutputThresholdMs: 220,
    minCliTimeoutMs: 400,
  });
  const owner = { id: 'owner-q', displayName: '菲尔' };
  const request = createReqResHarness(route, owner);

  const createRes = await request('POST', '/api/collab/rooms', {
    workspaceDir: wsDir,
    name: 'QoderHeartbeatRoom',
    enableReview: false,
    useWorktree: false,
    members: [
      {
        id: 'qoder_ok',
        name: 'QoderCN',
        role: 'worker',
        kind: 'qoder-cli',
        model: 'DeepSeek-V4.1-Flash',
        command: mockQoderPath,
        argsTemplate: '--mock-case silent_fallback_ok -p {prompt} --output-format text',
        promptMode: 'arg',
        timeoutMs: 5000,
        maxRetries: 0,
      },
      {
        id: 'qoder_hang',
        name: 'QoderHang',
        role: 'worker',
        kind: 'qoder-cli',
        model: 'DeepSeek-V4.1-Flash',
        command: mockQoderPath,
        argsTemplate: '--mock-case silent_hang_timeout -p {prompt} --output-format text',
        promptMode: 'arg',
        timeoutMs: 650,
        maxRetries: 0,
      },
    ],
  });
  assert.equal(createRes.statusCode < 400, true, JSON.stringify(createRes.payload));
  const roomId = createRes.payload.room.id;

  // Subscribe to SSE to observe live heartbeats, waiting_output, and fallback updates in real time
  const sseEvents = [];
  const sseRes = {
    writeHead() {},
    write(chunk) {
      const text = String(chunk || '');
      const evM = text.match(/event:\s*([^\r\n]+)/);
      const dataM = text.match(/data:\s*([^\r\n]+)/);
      if (evM && dataM) {
        try { sseEvents.push({ event: evM[1].trim(), data: JSON.parse(dataM[1]) }); } catch {}
      }
    },
  };
  const closeListeners = [];
  const sseReq = {
    method: 'GET',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    on(evt, fn) { if (evt === 'close') closeListeners.push(fn); },
  };
  await route(sseReq, sseRes, new URL(`/api/collab/rooms/${roomId}/events`, 'http://127.0.0.1'), owner);

  try {
    // Case 1: silent after fallback -> heartbeat transitions to waiting_output -> finishes exit 0 with dual model info
    await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@QoderCN __CASE__:silent_fallback_ok' });
    const done1 = await waitRoomIdle(request, roomId, 'qoder_ok', 0);
    assert.equal(done1.last.status, 'done');
    assert.equal(done1.last.text.trim(), 'Qoder 自动路由 auto 后顺利完成');
    assert.equal(done1.last.meta?.configuredModel, 'DeepSeek-V4.1-Flash');
    assert.equal(done1.last.meta?.actualModel, 'auto');
    assert.equal(done1.last.meta?.runState, 'finished');
    assert.equal(done1.last.usage?.configuredModel, 'DeepSeek-V4.1-Flash');
    assert.equal(done1.last.usage?.actualModel, 'auto');
    assert.match(done1.last.usage?.summaryText || '', /配置 DeepSeek-V4\.1-Flash → 实际 auto/);

    const sawWaitingSandbox = sseEvents.some(
      (e) => e.event === 'sandbox-event' && e.data?.actorName === 'QoderCN' && e.data?.runState === 'waiting_output' && e.data?.actualModel === 'auto',
    );
    assert.equal(sawWaitingSandbox, true, '静默期后台小窗应上报 waiting_output 且带实际路由 auto');

    const sawWaitingDelta = sseEvents.some(
      (e) => e.event === 'message-delta' && typeof e.data?.text === 'string' && e.data.text.includes('进程仍在运行，等待输出') && e.data.text.includes('配置 DeepSeek-V4.1-Flash → 实际 auto'),
    );
    assert.equal(sawWaitingDelta, true, '静默期实时进度栏应持续更新并显示等待输出与回退路由');

    const finalSb1 = (done1.room.sandboxEvents || []).find((e) => e.actorName === 'QoderCN');
    assert.equal(finalSb1?.status, 'done');
    assert.equal(finalSb1?.runState, 'finished');
    assert.equal(finalSb1?.exitCode, 0);
    assert.equal(finalSb1?.configuredModel, 'DeepSeek-V4.1-Flash');
    assert.equal(finalSb1?.actualModel, 'auto');
    assert.match(finalSb1?.summary || '', /配置 DeepSeek-V4\.1-Flash → 实际 auto/);

    // Case 2: hanging process with active heartbeats MUST still be killed by idleTimeoutMs (~650ms) and marked timed_out
    const tHangStart = Date.now();
    await request('POST', `/api/collab/rooms/${roomId}/run`, { prompt: '@QoderHang __CASE__:silent_hang_timeout' });
    const done2 = await waitRoomIdle(request, roomId, 'qoder_hang', 0);
    const hangElapsed = Date.now() - tHangStart;
    assert.ok(hangElapsed < 4000, `心跳绝不能续命 idleTimeoutMs（实际耗时 ${hangElapsed}ms）`);
    assert.equal(done2.last.status, 'error');
    assert.equal(done2.last.meta?.runState, 'timed_out');
    assert.match(done2.last.text, /没有任何输出，判定卡死后已终止/);

    const hangHeartbeats = sseEvents.filter(
      (e) => e.event === 'sandbox-event' && e.data?.actorName === 'QoderHang' && e.data?.runState === 'waiting_output',
    );
    assert.ok(hangHeartbeats.length >= 1, '超时前应已触发静默心跳并进入 waiting_output');

    const finalSb2 = (done2.room.sandboxEvents || []).find((e) => e.actorName === 'QoderHang');
    assert.equal(finalSb2?.status, 'timeout');
    assert.equal(finalSb2?.runState, 'timed_out');
    assert.equal(finalSb2?.configuredModel, 'DeepSeek-V4.1-Flash');
    assert.equal(finalSb2?.actualModel, 'auto');
  } finally {
    for (const fn of closeListeners) fn();
  }
});

test('createCliStreamParser 捕获 agy CORTEX_STEP_TYPE_RUN_COMMAND 测试且只读命令不误标过期', () => {
  const events = [];
  const parser = createCliStreamParser({
    protocol: 'agy-stream',
    cliKind: 'agy-cli',
    isCollabTestCommand: (c) => /^node\s+--input-type=module\s+-e\b/i.test(c),
    isReadOnlyCommand: (c) => /^git\s+status\b/i.test(c),
    onTestEvent: (ev) => events.push(ev),
  });
  parser.feed(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'CORTEX_STEP_TYPE_RUN_COMMAND', run_command: { CommandLine: 'node --input-type=module -e "import assert from \'node:assert/strict\'; assert.equal(1,1);"' }, state: 'DONE' } })}\n`);
  parser.feed(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'CORTEX_STEP_TYPE_RUN_COMMAND', tool_info: { command: 'git status --short' }, state: 'DONE' } })}\n`);
  assert.equal(events.length, 1);
  assert.equal(events[0].exitCode, 0);
  assert.equal(events[0].blocked, false);

  parser.feed(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'CORTEX_STEP_TYPE_RUN_COMMAND', tool_info: { command: 'node build.mjs' }, state: 'DONE' } })}\n`);
  assert.equal(events.length, 2);
  assert.equal(events[1].workspaceMayHaveChanged, true);
});
