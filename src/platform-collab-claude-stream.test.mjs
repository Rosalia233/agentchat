import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCollabRoutes } from './platform-collab.js';

function writeMockClaudeCli(filePath, logPath, wsDir) {
  const script = `
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const wsDir = ${JSON.stringify(wsDir)};
const promptText = await new Promise((resolve) => {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { buf += c; });
  process.stdin.on('end', () => resolve(buf));
});

const modeMatch = promptText.match(/__MODE__:([a-z0-9_-]+)/i);
const mode = modeMatch ? modeMatch[1] : 'happy-stream';

fs.appendFileSync(logPath, JSON.stringify({ argv, mode }) + '\\n', 'utf8');

if (mode === 'legacy-fallback') {
  const idx = argv.indexOf('--output-format');
  const fmt = idx >= 0 ? argv[idx + 1] : '';
  if (fmt === 'stream-json' || argv.includes('--output-format=stream-json')) {
    process.stderr.write("error: unknown option '--output-format' stream-json\\n");
    process.exit(1);
  }
  process.stdout.write('纯文本兜底成功\\n');
  process.exit(0);
}

if (mode === 'result-is-error') {
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: 'opus' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API error: invalid_api_key' }) + '\\n');
  process.exit(0);
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', model: 'opus' });
emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'planning' }] } });
emit({
  type: 'assistant',
  message: {
    content: [{
      type: 'tool_use',
      id: 'toolu_w1',
      name: 'Write',
      input: { file_path: path.join(wsDir, 'preview.html'), content: '<h1>hi</h1>' },
    }],
  },
});
fs.writeFileSync(path.join(wsDir, 'preview.html'), '<h1>hi</h1>', 'utf8');
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_w1', content: 'wrote preview.html', is_error: false }] } });
emit({
  type: 'assistant',
  message: {
    content: [{
      type: 'tool_use',
      id: 'toolu_b1',
      name: 'Bash',
      input: { command: process.execPath + ' --test ok.test.mjs' },
    }],
  },
});
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b1', content: 'all pass', is_error: false }] } });
emit({ type: 'assistant', message: { content: [{ type: 'text', text: '已完成预览创建与检查。' }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: '已完成预览创建与检查。' });
`;
  fs.writeFileSync(filePath, script.trimStart(), 'utf8');
}

test('claude-cli stream-json 流式解析、实时工具进度与旧版 CLI text 兜底降级', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-claude-stream-data-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-claude-stream-ws-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const mockCliPath = path.join(dataDir, 'mock-claude.mjs');
  const logPath = path.join(dataDir, 'invocations.jsonl');
  fs.writeFileSync(path.join(wsDir, 'ok.test.mjs'), '', 'utf8');
  writeMockClaudeCli(mockCliPath, logPath, wsDir);

  const route = createCollabRoutes({
    dataDir,
    apiBots: { list: () => [], get: () => null },
    isLocal: true,
    body: async (req) => req.input,
    json: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });
  const owner = { id: 'owner-1', displayName: 'Owner' };

  async function request(method, pathname, input) {
    const res = {
      writeHead(code) { this.statusCode = code; },
      end(text) { this.payload = JSON.parse(text); },
    };
    const req = { method, headers: {}, socket: { remoteAddress: '127.0.0.1' }, input };
    assert.equal(await route(req, res, new URL(pathname, 'http://127.0.0.1'), owner), true);
    return res;
  }

  async function waitIdle(roomId, prevLeadMsgCount) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const r = await request('GET', `/api/collab/rooms/${roomId}`);
      const room = r.payload?.room;
      const leadMsgs = (room?.messages || []).filter((m) => m.senderId === 'lead');
      const last = leadMsgs[leadMsgs.length - 1];
      if (
        leadMsgs.length > prevLeadMsgCount
        && !room?.running
        && !room?.supervisorState?.running
        && (last?.status === 'done' || last?.status === 'error')
      ) {
        return room;
      }
      await new Promise((rsl) => setTimeout(rsl, 80));
    }
    throw new Error('Timed out waiting for room completion');
  }

  // 1) 历史遗留 argsTemplate ('--output-format text') 自动升级为 stream-json --verbose
  const createRes = await request('POST', '/api/collab/rooms', {
    workspaceDir: wsDir,
    name: 'ClaudeStreamRoom',
    enableReview: false,
    useWorktree: false,
    members: [
      {
        id: 'lead',
        name: 'LeadClaude',
        role: 'lead',
        kind: 'claude-cli',
        command: mockCliPath,
        argsTemplate: '-p --output-format text --dangerously-skip-permissions',
        promptMode: 'stdin',
        model: 'opus',
        maxRetries: 0,
      },
    ],
  });
  assert.equal(createRes.statusCode < 400, true, JSON.stringify(createRes.payload));
  const roomId = createRes.payload.room.id;

  const cmdStr = `${process.execPath} --test ok.test.mjs`;
  await request('POST', `/api/collab/rooms/${roomId}/run`, {
    prompt: `@LeadClaude 请执行 __MODE__:happy-stream 并运行 \`${cmdStr}\``,
  });
  const room1 = await waitIdle(roomId, 0);
  const leadMsgs1 = (room1.messages || []).filter((m) => m.senderId === 'lead');
  const lastMsg1 = leadMsgs1[leadMsgs1.length - 1];
  assert.equal(lastMsg1.status, 'done');
  assert.equal(lastMsg1.text.trim(), '已完成预览创建与检查。');
  assert.equal(room1.supervisorState.alert || '', '', 'passed test in stream-json Bash tool_result satisfies test gate');
  assert.equal(fs.existsSync(path.join(wsDir, 'preview.html')), true);

  let logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logs.length, 1);
  assert.ok(logs[0].argv.includes('--output-format') && logs[0].argv.includes('stream-json'));
  assert.ok(logs[0].argv.includes('--verbose'));
  assert.equal(logs[0].argv.includes('text'), false);

  // 2) 不支持 stream-json 的旧版 CLI 自动降级为 --output-format text 并重试成功
  await request('POST', `/api/collab/rooms/${roomId}/run`, {
    prompt: '@LeadClaude __MODE__:legacy-fallback',
  });
  const room2 = await waitIdle(roomId, leadMsgs1.length);
  const leadMsgs2 = (room2.messages || []).filter((m) => m.senderId === 'lead');
  const lastMsg2 = leadMsgs2[leadMsgs2.length - 1];
  assert.equal(lastMsg2.status, 'done');
  assert.equal(lastMsg2.text.trim(), '纯文本兜底成功');

  logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logs.length, 3);
  assert.equal(logs[2].argv.includes('--output-format=text') || (logs[2].argv.includes('--output-format') && logs[2].argv.includes('text')), true);
  assert.equal(logs[2].argv.includes('--verbose'), false);

  // 3) result 事件 is_error:true 时（即使 exit 0）也必须判定失败并透传错误信息
  await request('POST', `/api/collab/rooms/${roomId}/run`, {
    prompt: '@LeadClaude __MODE__:result-is-error',
  });
  const room3 = await waitIdle(roomId, leadMsgs2.length);
  const leadMsgs3 = (room3.messages || []).filter((m) => m.senderId === 'lead');
  const lastMsg3 = leadMsgs3[leadMsgs3.length - 1];
  assert.equal(lastMsg3.status, 'error');
  assert.match(lastMsg3.text, /invalid_api_key/);
});
