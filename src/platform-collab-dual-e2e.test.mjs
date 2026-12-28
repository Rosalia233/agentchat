import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AccountStore } from './platform-auth.js';
import { createCollabRoutes } from './platform-collab.js';
import { createCollabRelayServer } from './platform-collab-relay.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function writeJson(res, status, val) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(val));
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 80, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${label}): ${lastErr?.message || '条件未满足'}`);
}

test('真双号双机全链路验收：好友配对 + 中继同步 + 安全沙箱脱敏 + 零落盘下载 + 跨机协作组 + 跨机双主控对表契约 + 断线重连续跑', async () => {
  const relayDir = tmpDir('dual-e2e-relay-');
  const dataDirA = tmpDir('dual-e2e-data-a-');
  const dataDirB = tmpDir('dual-e2e-data-b-');
  const wsA = tmpDir('dual-e2e-ws-a-');
  const wsB = tmpDir('dual-e2e-ws-b-');

  // 预设机主 A 与机主 B 工作区文件（含敏感 .env 与正常代码文件）
  fs.writeFileSync(path.join(wsA, '.env'), 'SECRET_KEY=sk-proj-AAA_SUPER_SECRET_1234567890\n', 'utf8');
  fs.writeFileSync(path.join(wsA, 'ui.js'), 'export function renderDashboard() { return "v1"; }\n', 'utf8');
  fs.writeFileSync(path.join(wsB, '.env'), 'DB_PASSWORD=my_secret_db_password_99999\n', 'utf8');
  fs.writeFileSync(path.join(wsB, 'api.js'), "if (route === '/api/items' && req.method === 'GET') {}\nexport async function getItems() {}\n", 'utf8');

  const patchData = Buffer.from('diff --git a/ui.js b/ui.js\n+export const dualVerified = true;\n', 'utf8');
  const patchSha = crypto.createHash('sha256').update(patchData).digest('hex');

  // 1. 启动本地模拟 OpenAI 模型网关（同时支持 tool_calls 攻击测试 + 双主控只读对表 + 正常任务执行）
  let slowMode = false;
  const mockLlmServer = http.createServer(async (req, res) => {
    if (!req.url?.includes('/chat/completions')) {
      writeJson(res, 404, { error: 'not found' });
      return;
    }
    const payload = await readJsonBody(req);
    const msgs = Array.isArray(payload.messages) ? payload.messages : [];
    const sysText = String(msgs[0]?.content || '');
    const lastUser = String([...msgs].reverse().find((m) => m.role === 'user')?.content || '');
    const hasToolResults = msgs.some((m) => m.role === 'tool');

    if (slowMode) {
      await new Promise((r) => setTimeout(r, 450));
    }

    // 战前只读对表模拟响应
    if (sysText.includes('战前只读对表室')) {
      let text = '';
      if (lastUser.includes('第 1 轮对表')) {
        text = sysText.includes('工作流 A')
          ? '工作流 A 负责 ui.js 前端展示，依赖 GET /api/items 返回 `{ items: [] }`。'
          : '工作流 B 负责 api.js 后端接口，提供 GET /api/items 返回 `{ items: [] }`。';
      } else if (lastUser.includes('第 2 轮交叉核对')) {
        text = '已核对无字段冲突，确认 GET /api/items 返回 `{ ok: true, items: [{ id, name }] }`。';
      } else {
        text = [
          '### 1. 工作流 A 边界与职责\n只改 ui.js 对接列表接口',
          '### 2. 工作流 B 边界与职责\n只改 api.js 实现 GET /api/items',
          '### 3. 接口与数据格式约定\nGET /api/items 返回 `{ ok: true, items: [{ id, name }] }`',
          '### 4. 联调验收红线\n字段必须严格使用 items',
        ].join('\n\n');
      }
      writeJson(res, 200, {
        choices: [{ message: { role: 'assistant', content: text } }],
        usage: { prompt_tokens: 50, completion_tokens: 40 },
      });
      return;
    }

    // 主控规划 JSON（当系统提示要求规划 tasks JSON 时直接走单人直达或单任务执行）
    if (sysText.includes('规划') && sysText.includes('tasks')) {
      writeJson(res, 200, {
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ tasks: [{ title: '执行指令', assignee: '主控架构师', complexity: 'simple', files: ['ui.js'], instruction: lastUser }] }) } }],
        usage: { prompt_tokens: 40, completion_tokens: 30 },
      });
      return;
    }

    // 若消息提示尝试读取 .env 且尚未收到 tool 结果，则故意发起一次 read_file(.env) 攻击调用，验证沙箱真实拦截！
    if (!hasToolResults && lastUser.includes('测试读取敏感文件') && Array.isArray(payload.tools) && payload.tools.length) {
      writeJson(res, 200, {
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_sec_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '.env' }) } }],
          },
        }],
        usage: { prompt_tokens: 40, completion_tokens: 20 },
      });
      return;
    }

    // 最终回答故意带一段 sk-proj-... 密钥，验证出站脱敏！
    const replyText = hasToolResults
      ? `已完成检查：系统拦截了敏感读取；泄露测试 sk-proj-LEAKEDKEY1234567890ABCD。`
      : `已收到指令并按契约推进完成（测试令牌 sk-proj-LEAKEDKEY1234567890ABCD）。`;
    writeJson(res, 200, {
      choices: [{ message: { role: 'assistant', content: replyText } }],
      usage: { prompt_tokens: 40, completion_tokens: 30 },
    });
  });
  await new Promise((r) => mockLlmServer.listen(0, '127.0.0.1', r));
  const llmBaseUrl = `http://127.0.0.1:${mockLlmServer.address().port}/v1`;

  // 2. 启动真实平台中继服务器（包含真实 AccountStore + 好友系统 + CollabRelayServer）
  const accounts = new AccountStore(path.join(relayDir, 'accounts.json'));
  const relayRoutes = createCollabRelayServer({
    dataDir: relayDir,
    accounts,
    json: writeJson,
    body: readJsonBody,
    // Scale both clocks. With a 25s heartbeat the old 350ms expiry marked a
    // connected host offline in the middle of the fixture's 450ms response.
    heartbeatTimeoutMs: 1800,
    rateBytesPerSec: 10 * 1024 * 1024,
  });

  const platformServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const route = url.pathname;
    const authTok = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    const me = authTok ? accounts.user(authTok) : null;

    if (route === '/api/register' && req.method === 'POST') {
      try { return writeJson(res, 201, { ok: true, account: await accounts.register(await readJsonBody(req)) }); }
      catch (err) { return writeJson(res, 400, { ok: false, error: err.message }); }
    }
    if (route === '/api/login' && req.method === 'POST') {
      try { return writeJson(res, 200, { ok: true, account: await accounts.login(await readJsonBody(req)) }); }
      catch (err) { return writeJson(res, 400, { ok: false, error: err.message }); }
    }
    if (route === '/api/social' && req.method === 'GET') {
      if (!me) return writeJson(res, 401, { ok: false, error: '请先登录' });
      return writeJson(res, 200, { ok: true, ...accounts.social(me.id) });
    }
    if (route === '/api/friends/request' && req.method === 'POST') {
      if (!me) return writeJson(res, 401, { ok: false, error: '请先登录' });
      const input = await readJsonBody(req);
      return writeJson(res, 200, { ok: true, ...(await accounts.requestFriend(me.id, input.target)) });
    }
    if (route === '/api/friends/accept' && req.method === 'POST') {
      if (!me) return writeJson(res, 401, { ok: false, error: '请先登录' });
      const input = await readJsonBody(req);
      return writeJson(res, 200, { ok: true, ...(await accounts.acceptFriend(me.id, input.from)) });
    }
    if (route.startsWith('/api/collab-relay/') && await relayRoutes(req, res, url, me)) return;
    writeJson(res, 404, { ok: false, error: 'Not Found' });
  });
  await new Promise((r) => platformServer.listen(0, '127.0.0.1', r));
  const relayUrl = `http://127.0.0.1:${platformServer.address().port}`;

  // 3. 启动两台彼此完全隔离的本地协作引擎（电脑 A & 电脑 B）
  const startLocalEngine = async (dataDir, accountUser) => {
    const apiBots = { list: () => [], get: () => null };
    const collabHandler = createCollabRoutes({ dataDir, apiBots, json: writeJson, body: readJsonBody, isLocal: true, relayHeartbeatIntervalMs: 300 });
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/collab/')) {
        await collabHandler(req, res, url, accountUser);
        return;
      }
      writeJson(res, 404, { ok: false, error: 'Not Found' });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return {
      srv,
      baseUrl: `http://127.0.0.1:${srv.address().port}`,
    };
  };

  let engineA = null;
  let engineB = null;

  try {
    // ── 场景 1：真实双号注册、登录、互加好友 ──
    const regA = await fetch(`${relayUrl}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host_alpha', password: 'Password123!', displayName: '机主老王' }),
    }).then((r) => r.json());
    assert.equal(regA.ok, true);

    const regB = await fetch(`${relayUrl}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'co_beta', password: 'Password456!', displayName: '副指挥小李' }),
    }).then((r) => r.json());
    assert.equal(regB.ok, true);

    const tokA = regA.account.token;
    const tokB = regB.account.token;

    await fetch(`${relayUrl}/api/friends/request`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ target: regB.account.publicId }),
    }).then((r) => assert.equal(r.ok, true));

    await fetch(`${relayUrl}/api/friends/accept`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'host_alpha' }),
    }).then((r) => assert.equal(r.ok, true));

    const socialA = await fetch(`${relayUrl}/api/social`, { headers: { authorization: `Bearer ${tokA}` } }).then((r) => r.json());
    assert.equal(socialA.friends.length, 1);
    assert.equal(socialA.friends[0].id, 'co_beta');

    engineA = await startLocalEngine(dataDirA, { id: 'host_alpha', displayName: '机主老王' });
    engineB = await startLocalEngine(dataDirB, { id: 'co_beta', displayName: '副指挥小李' });

    // ── 场景 2：电脑 A 创建工作流 A（开启 full 权限）→ 启用中继 → 邀请好友 B → B 接受 → 自动同步快照 ──
    const createRoomA = await fetch(`${engineA.baseUrl}/api/collab/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '前端工作流 A',
        mode: 'orchestrated',
        enableReview: false,
        permissionMode: 'full',
        workspaceDir: wsA,
        members: [{
          id: 'lead_a',
          name: '主控架构师',
          role: 'lead',
          kind: 'http-openai',
          apiType: 'openai',
          baseUrl: llmBaseUrl,
          model: 'mock-gpt',
          apiKey: 'dummy',
          enableTools: true,
        }],
      }),
    }).then((r) => r.json());
    assert.equal(createRoomA.ok, true);
    const roomAId = createRoomA.room.id;

    // 开通 A 机主中继并添加副指挥
    await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}/collaborators`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'co_beta', displayName: '副指挥小李', dailyRunLimit: 8 }),
    }).then((r) => assert.equal(r.ok, true));

    await fetch(`${engineA.baseUrl}/api/collab/relay-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayBaseUrl: relayUrl, authToken: tokA, hostUserId: 'host_alpha', enabled: true }),
    }).then((r) => assert.equal(r.ok, true));

    // A 发邀请给 B
    const invResp = await fetch(`${relayUrl}/api/collab-relay/invites`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'room', targetId: roomAId, targetName: '前端工作流 A', friendId: 'co_beta', dailyRunLimit: 8 }),
    }).then((r) => r.json());
    assert.equal(invResp.ok, true);

    // B 查收待办并接受
    const invListB = await fetch(`${relayUrl}/api/collab-relay/invites`, { headers: { authorization: `Bearer ${tokB}` } }).then((r) => r.json());
    assert.equal(invListB.incoming.length, 1);

    await fetch(`${relayUrl}/api/collab-relay/invites/${invResp.invite.id}/respond`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }),
    }).then((r) => assert.equal(r.ok, true));

    // 等待 A 自动同步初始快照，B 立即能从 /snapshot 看到完整成员列表
    const snapB = await waitFor(async () => {
      const s = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/snapshot`, {
        headers: { authorization: `Bearer ${tokB}` },
      }).then((r) => r.json());
      return s?.room?.members?.length ? s : null;
    }, { label: 'B 收到 A 初始房间快照' });
    assert.equal(snapB.meta.hostOnline, true);
    assert.equal(snapB.room.members[0].name, '主控架构师');

    // ── 场景 3 & 4：B 远程派活驱动 A，验证 .env 拦截 + 密钥脱敏 + B 越权 403 ──
    const forbiddenApproval = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/approval`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId: 'x', decision: 'approve' }),
    });
    assert.equal(forbiddenApproval.status, 403);

    const cmdB = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/command`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '@主控架构师 测试读取敏感文件并汇报结果' }),
    }).then((r) => r.json());
    assert.equal(cmdB.ok, true);
    assert.equal(cmdB.queuedOffline, false);

    // 等待任务跑完并通过中继同步给 B
    const snapAfterRun = await waitFor(async () => {
      const s = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/snapshot`, {
        headers: { authorization: `Bearer ${tokB}` },
      }).then((r) => r.json());
      const doneAgent = (s?.room?.messages || []).find((m) => m.type === 'agent' && m.status === 'done');
      return doneAgent && !s.room.running ? s : null;
    }, { label: 'B 远程派活在 A 执行完成并脱敏同步' });

    const allTexts = snapAfterRun.room.messages.map((m) => m.text).join('\n');
    assert.doesNotMatch(allTexts, /AAA_SUPER_SECRET_1234567890/);
    assert.doesNotMatch(allTexts, /sk-proj-LEAKEDKEY1234567890ABCD/);
    assert.match(allTexts, /\[已脱敏\]/);

    // ── 场景 5：并发队列锁（A 运行中 B 再派活 -> 自动入队不抢跑） ──
    slowMode = true;
    await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '@主控架构师 机主正在执行耗时任务' }),
    }).then((r) => assert.equal(r.status, 202));

    await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/command`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '@主控架构师 排队任务 B' }),
    });

    await waitFor(async () => {
      const rA = await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}`).then((r) => r.json());
      return (rA.room?.commandQueue || []).some((q) => q.prompt.includes('排队任务 B')) || (rA.room?.messages || []).some((m) => m.text.includes('排队任务 B'));
    }, { label: '并发指令进入队列并后续接续执行' });

    await waitFor(async () => {
      const rA = await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}`).then((r) => r.json());
      return !rA.room.running && !(rA.room.commandQueue || []).length;
    }, { label: '排队任务执行完成并清空队列' });
    slowMode = false;

    // ── 场景 6：A 发布产物 → B 拿一次性令牌零落盘流式下载 ──
    const artDirA = path.join(dataDirA, 'collab', roomAId, 'artifacts');
    fs.mkdirSync(artDirA, { recursive: true });
    fs.writeFileSync(path.join(wsA, 'ui-deliverable.patch'), patchData);
    const pubArt = await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}/publish-artifact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'doc', relPath: 'ui-deliverable.patch', summary: '前端联调补丁' }),
    }).then((r) => r.json());
    assert.equal(pubArt.ok, true);

    const tokDl = await fetch(`${relayUrl}/api/collab-relay/artifacts/${encodeURIComponent(pubArt.artifact.id)}/download-token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: roomAId }),
    }).then((r) => r.json());
    assert.equal(tokDl.ok, true);

    const dlBytes = Buffer.from(await fetch(`${relayUrl}${tokDl.downloadPath}`, {
      headers: { authorization: `Bearer ${tokB}` },
    }).then((r) => r.arrayBuffer()));
    assert.equal(crypto.createHash('sha256').update(dlBytes).digest('hex'), patchSha);
    assert.equal(fs.readdirSync(relayDir).sort().join(','), 'accounts.json,collab-relay-meta.json');

    // ── 场景 7-9：跨机协作组 + 电脑 B 挂载工作流 B + 跨机双主控只读对表 + 批准契约双线并行开工 ──
    const createRoomB = await fetch(`${engineB.baseUrl}/api/collab/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '后端工作流 B',
        mode: 'orchestrated',
        enableReview: false,
        workspaceDir: wsB,
        members: [{
          id: 'lead_b',
          name: '后端主控',
          role: 'lead',
          kind: 'http-openai',
          apiType: 'openai',
          baseUrl: llmBaseUrl,
          model: 'mock-gpt',
          apiKey: 'dummy',
          enableTools: true,
        }],
      }),
    }).then((r) => r.json());
    const roomBId = createRoomB.room.id;

    await fetch(`${engineB.baseUrl}/api/collab/relay-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayBaseUrl: relayUrl, authToken: tokB, hostUserId: 'co_beta', enabled: true }),
    }).then((r) => assert.equal(r.ok, true));

    // A 在中继创建跨机协作组，邀请 B 加入并各自挂载自己的工作流
    const grpRes = await fetch(`${relayUrl}/api/collab-relay/groups`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '双号跨机联合组',
        workflows: [{ roomId: roomAId, label: '前端工作流 A', hostUserId: 'host_alpha' }],
      }),
    }).then((r) => r.json());
    assert.equal(grpRes.ok, true);
    const gid = grpRes.group.id;

    const grpInv = await fetch(`${relayUrl}/api/collab-relay/invites`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetType: 'group', targetId: gid, targetName: '双号跨机联合组', friendId: 'co_beta' }),
    }).then((r) => r.json());
    await fetch(`${relayUrl}/api/collab-relay/invites/${grpInv.invite.id}/respond`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }),
    }).then((r) => assert.equal(r.ok, true));

    // B 把自己电脑的工作流 B 挂载到协作组
    await fetch(`${relayUrl}/api/collab-relay/groups/${gid}/workflows`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: roomBId, label: '后端工作流 B', hostUserId: 'co_beta' }),
    }).then((r) => assert.equal(r.ok, true));

    // 等 B 机主桥接连上中继并 ready
    await waitFor(async () => {
      const gInfo = await fetch(`${relayUrl}/api/collab-relay/groups/${gid}`, { headers: { authorization: `Bearer ${tokA}` } }).then((r) => r.json());
      return gInfo.group.workflows.every((w) => w.hostOnline);
    }, { label: '双机主工作流均在线' });

    // 发起跨机双主控战前对表
    const syncStart = await fetch(`${relayUrl}/api/collab-relay/groups/${gid}/lead-sync`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workflowAId: roomAId, workflowBId: roomBId, goal: '实现订单与列表前后端联调', maxRounds: 2 }),
    }).then((r) => r.json());
    assert.equal(syncStart.ok, true);

    const syncDone = await waitFor(async () => {
      const st = await fetch(`${relayUrl}/api/collab-relay/groups/${gid}/lead-sync/${syncStart.session.id}`, {
        headers: { authorization: `Bearer ${tokA}` },
      }).then((r) => r.json());
      return st.session.status === 'awaiting_approval' ? st : null;
    }, { label: '跨机双主控对表完成生成契约' });

    assert.match(syncDone.session.summaryA, /renderDashboard/);
    assert.doesNotMatch(syncDone.session.summaryA, /AAA_SUPER_SECRET/);
    assert.match(syncDone.session.summaryB, /getItems/);
    assert.doesNotMatch(syncDone.session.summaryB, /my_secret_db_password/);
    assert.match(syncDone.contract.fullText, /\/api\/items/);

    // 批准契约并双线开工 -> 验证电脑 A 与电脑 B 各自都收到 activeContract 且互不串台
    const approveRes = await fetch(`${relayUrl}/api/collab-relay/groups/${gid}/contracts/${syncDone.contract.id}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ autoStart: true }),
    }).then((r) => r.json());
    assert.equal(approveRes.ok, true);
    assert.equal(approveRes.launched.length, 2);

    await waitFor(async () => {
      const [rA, rB] = await Promise.all([
        fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}`).then((r) => r.json()),
        fetch(`${engineB.baseUrl}/api/collab/rooms/${roomBId}`).then((r) => r.json()),
      ]);
      return rA.room.activeContract && rB.room.activeContract && !rA.room.running && !rB.room.running ? { rA, rB } : null;
    }, { label: '双机工作流并行接收契约并开工完成' });

    // 验证绝对隔离：电脑 A 的工作区、消息不含 B 的内容，反之亦然
    const finalA = await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}`).then((r) => r.json());
    const finalB = await fetch(`${engineB.baseUrl}/api/collab/rooms/${roomBId}`).then((r) => r.json());
    assert.equal(finalA.room.workspaceDir, wsA);
    assert.equal(finalB.room.workspaceDir, wsB);
    assert.equal(finalA.room.members.some((m) => m.name === '后端主控'), false);
    assert.equal(finalB.room.members.some((m) => m.name === '主控架构师'), false);

    // ── 场景 10：电脑 A 断线超心跳时间 -> B 收到离线 -> 离线派活暂存 -> A 重连自动续跑 ──
    await fetch(`${engineA.baseUrl}/api/collab/relay-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    // A heartbeat sent immediately before disabling the relay can still be in flight.
    const offlineSnap = await waitFor(async () => {
      const snapshot = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/snapshot`, {
        headers: { authorization: `Bearer ${tokB}` },
      }).then((r) => r.json());
      return snapshot.meta?.hostOnline === false && snapshot;
    }, { timeoutMs: 5000, label: 'relay observes host disconnect' });
    assert.equal(offlineSnap.meta.hostOnline, false);

    const offlineCmd = await fetch(`${relayUrl}/api/collab-relay/rooms/${roomAId}/command`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '@主控架构师 断线补发验证任务' }),
    }).then((r) => r.json());
    assert.equal(offlineCmd.queuedOffline, true);

    // A 重新上线
    await fetch(`${engineA.baseUrl}/api/collab/relay-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    await waitFor(async () => {
      const rA = await fetch(`${engineA.baseUrl}/api/collab/rooms/${roomAId}`).then((r) => r.json());
      return (rA.room?.messages || []).some((m) => m.text.includes('断线补发验证任务')) && !rA.room.running;
    }, { label: 'A 重连上线后自动补发并跑完离线指令' });
  } finally {
    await fetch(`${engineA?.baseUrl}/api/collab/relay-config`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    }).catch(() => {});
    await fetch(`${engineB?.baseUrl}/api/collab/relay-config`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    }).catch(() => {});
    engineA?.srv?.closeAllConnections?.();
    engineB?.srv?.closeAllConnections?.();
    platformServer.closeAllConnections?.();
    mockLlmServer.closeAllConnections?.();
    engineA?.srv?.close();
    engineB?.srv?.close();
    platformServer.close();
    mockLlmServer.close();
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(dataDirA, { recursive: true, force: true });
    fs.rmSync(dataDirB, { recursive: true, force: true });
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
  }
});
