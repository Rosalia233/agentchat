/**
 * Automated end-to-end verification for AgentChat Collab Studio (platform-collab.js)
 * Tests:
 *  1) Harness auto-discovery (/api/collab/harnesses)
 *  2) Creating a 3-agent orchestrated room backed by real spawned CLI workers (Node mock CLIs)
 *  3) Running a multi-agent workflow via POST /run + streaming GET /events SSE
 *  4) Verifying Phase 1 plan -> Phase 2 parallel execution -> Phase 4 single deliverable v1
 *  5) Saving deliverable to disk via POST /save-deliverable
 *  6) Aborting an active run via POST /stop
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ApiBotStore } from '../src/platform-apibot.js';
import { createCollabRoutes } from '../src/platform-collab.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-collab-test-'));
const workspaceDir = path.join(tmpRoot, 'workspace');
fs.mkdirSync(workspaceDir, { recursive: true });

// Write mock CLI runner scripts (executed via child_process.spawn!)
const leadScript = path.join(tmpRoot, 'lead.mjs');
fs.writeFileSync(leadScript, `
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { stdin += c; });
process.stdin.on('end', () => {
  if (stdin.includes('"planSummary"')) {
    console.log(JSON.stringify({
      planSummary: '由后端与评测两条并行线分工完成，最后合成唯一交付稿',
      tasks: [
        { assigneeId: 'w1', title: '架构设计与接口定义', instruction: '写出核心 API 与数据流' },
        { assigneeId: 'w2', title: '边界用例与验证方案', instruction: '列出异常处理与验收标准' },
      ]
    }));
  } else if (stdin.includes('最终交付定稿人')) {
    console.log('# 协作室唯一最终成果\\n\\n## 1. 综合方案\\n已完成双路汇总与一致性校对。\\n\\n## 2. 验收结论\\n全部通过。');
  } else {
    console.log('Lead OK: ' + stdin.slice(0, 60));
  }
});
`, 'utf8');

const workerScript = path.join(tmpRoot, 'worker.mjs');
fs.writeFileSync(workerScript, `
const delay = Number(process.argv[2] || 20);
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { stdin += c; });
process.stdin.on('end', () => {
  setTimeout(() => {
    const role = process.env.AGENTCHAT_COLLAB_MEMBER || 'worker';
    console.log('[' + role + ' 产出] 已处理指令：' + stdin.slice(0, 50).replace(/\\s+/g, ' '));
  }, delay);
});
`, 'utf8');

const apiBots = new ApiBotStore(path.join(tmpRoot, 'apibots'));

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function body(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const collabRoutes = createCollabRoutes({
  dataDir: tmpRoot,
  apiBots,
  json,
  body,
  isLocal: () => true,
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/collab/')) {
    const handled = await collabRoutes(req, res, url, { id: 'u_test_owner' });
    if (handled) return;
  }
  json(res, 404, { error: 'not found' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const nodeExe = process.execPath;

async function reqJson(p, opts = {}) {
  const r = await fetch(base + p, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const d = await r.json();
  return { status: r.status, data: d };
}

try {
  // 1. Discovery check
  const disc = await reqJson('/api/collab/harnesses');
  assert.equal(disc.status, 200);
  assert.equal(disc.data.ok, true);
  assert.ok(Array.isArray(disc.data.clis) && disc.data.clis.length >= 4);
  console.log('1) Harness discovery OK:', disc.data.clis.map((c) => `${c.id}:${c.available}`).join(', '));

  // 2. Create 3-member orchestrated room using real spawned custom-cli nodes
  const created = await reqJson('/api/collab/rooms', {
    method: 'POST',
    body: JSON.stringify({
      name: '自动联调测试室',
      mode: 'orchestrated',
      enableReview: false,
      useWorktree: false,
      workspaceDir,
      goal: '产出一份完整的联调设计文档',
      members: [
        { id: 'lead1', name: '主控节点', role: 'lead', specialty: '拆解与定稿', kind: 'custom-cli', command: nodeExe, argsTemplate: `"${leadScript}"`, promptMode: 'stdin' },
        { id: 'w1', name: '设计节点', role: 'worker', specialty: '接口与架构', kind: 'custom-cli', command: nodeExe, argsTemplate: `"${workerScript}" 30`, promptMode: 'stdin' },
        { id: 'w2', name: '测试节点', role: 'worker', specialty: '边界与验收', kind: 'custom-cli', command: nodeExe, argsTemplate: `"${workerScript}" 40`, promptMode: 'stdin' },
      ],
    }),
  });
  assert.equal(created.status, 201);
  const roomId = created.data.room.id;
  console.log('2) Created room:', roomId);

  // 3. Test single member ping
  const ping = await reqJson(`/api/collab/rooms/${roomId}/test-member`, {
    method: 'POST',
    body: JSON.stringify({ memberId: 'w1' }),
  });
  assert.equal(ping.status, 200);
  assert.match(ping.data.reply, /w1 产出/);
  console.log('3) Single member test OK');

  // 4. Listen SSE + trigger /run
  const sseAbort = new AbortController();
  const sseTimeout = setTimeout(() => sseAbort.abort(), 20000);
  const seenEvents = [];
  const ssePromise = (async () => {
    const resp = await fetch(`${base}/api/collab/rooms/${roomId}/events`, { signal: sseAbort.signal });
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const evLine = block.split('\n').find((l) => l.startsWith('event:'));
        if (evLine) {
          const evName = evLine.slice(6).trim();
          seenEvents.push(evName);
          if (evName === 'run-end') return;
        }
      }
    }
  })();

  const runResp = await reqJson(`/api/collab/rooms/${roomId}/run`, {
    method: 'POST',
    body: JSON.stringify({ forceFullWorkflow: true, prompt: '请设计一个多 Agent 协作接口并给出验收清单' }),
  });
  assert.equal(runResp.status, 202);
  try {
    await ssePromise;
  } finally {
    clearTimeout(sseTimeout);
    sseAbort.abort();
  }

  assert.ok(seenEvents.includes('phase'));
  assert.ok(seenEvents.includes('task-update'));
  assert.ok(seenEvents.includes('deliverable'));
  assert.ok(seenEvents.includes('run-end'));
  console.log('4) SSE lifecycle events OK:', [...new Set(seenEvents)].join(' -> '));

  // 5. Inspect persisted room deliverable & tasks
  const roomData = await reqJson(`/api/collab/rooms/${roomId}`);
  const r = roomData.data.room;
  assert.equal(r.tasks.length, 2);
  assert.ok(r.tasks.every((t) => t.status === 'done'));
  assert.equal(r.deliverable.version, 1);
  assert.match(r.deliverable.content, /协作室唯一最终成果/);
  console.log('5) Single deliverable v1 verified, len =', r.deliverable.content.length);

  // 6. Save deliverable to disk
  const saveResp = await reqJson(`/api/collab/rooms/${roomId}/save-deliverable`, {
    method: 'POST',
    body: JSON.stringify({ fileName: 'final-output.md' }),
  });
  assert.equal(saveResp.status, 200);
  assert.equal(fs.existsSync(saveResp.data.savedPath), true);
  console.log('6) Saved deliverable file OK:', saveResp.data.savedPath);

  // 7. Stop test with slower worker
  await reqJson(`/api/collab/rooms/${roomId}`, {
    method: 'PUT',
    body: JSON.stringify({
      members: [
        { id: 'slow', name: '慢速执行', role: 'lead', kind: 'custom-cli', command: nodeExe, argsTemplate: `"${workerScript}" 4000`, promptMode: 'stdin' },
      ],
    }),
  });
  const slowRun = await reqJson(`/api/collab/rooms/${roomId}/run`, {
    method: 'POST',
    body: JSON.stringify({ prompt: '测试中途停止' }),
  });
  assert.equal(slowRun.status, 202);
  await new Promise((res) => setTimeout(res, 80));
  const stopResp = await reqJson(`/api/collab/rooms/${roomId}/stop`, { method: 'POST' });
  assert.equal(stopResp.status, 200);
  console.log('7) Abort/stop in-flight CLI run OK');
} finally {
  server.close();
  await new Promise((res) => setTimeout(res, 200));
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
}
