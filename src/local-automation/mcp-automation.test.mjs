import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKnowledgeHub } from '../local-knowledge/knowledge-hub.js';
import { createMcpHub, resolveSafeStdioCommand } from '../local-mcp/mcp-hub.js';
import { createAutomationHub, assertSafePublicUrl, cronMatchesDate } from './automation-hub.js';

const tmpBase = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '__tmp_mcp_auto__');
fs.mkdirSync(tmpBase, { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'run-'));
const dataDir = path.join(tmpRoot, 'data');
const watchDir = path.join(tmpRoot, 'inbox');
const outDir = path.join(tmpRoot, 'reports');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(watchDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

// Create a real local mock MCP stdio server
const mockMcpScript = path.join(tmpRoot, 'mock-mcp-server.mjs');
fs.writeFileSync(mockMcpScript, `
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\\n');
    } else if (req.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'echo_note', description: '回显文本', inputSchema: { type: 'object' } }] } }) + '\\n');
    } else if (req.method === 'tools/call') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'ECHO:' + JSON.stringify(req.params?.arguments || {}) }] } }) + '\\n');
    }
  }
});
`, 'utf8');

try {
  // 1. Windows stdio command safety checks (龙妈 P0)
  assert.throws(() => resolveSafeStdioCommand('cmd.exe', ['/c', 'dir']), /Shell/);
  assert.throws(() => resolveSafeStdioCommand('powershell', ['-Command', 'ls']), /Shell/);
  assert.throws(() => resolveSafeStdioCommand('C:\\tools\\run.cmd', []), /\.cmd/);
  assert.throws(() => resolveSafeStdioCommand('node | whoami', []), /管道/);
  assert.throws(() => resolveSafeStdioCommand('unknown-bin', []), /绝对路径/);

  // 2. Real stdio MCP connect + policy enforcement + env redaction
  const mcpHub = createMcpHub({ dataDir });
  const { server } = mcpHub.upsertServer({
    name: '本地测试 MCP',
    transport: 'stdio',
    command: 'node',
    args: [mockMcpScript],
    env: { SECRET_API_KEY: 'must-not-leak' },
  });
  const ov1 = mcpHub.getOverview();
  assert.deepEqual(ov1.servers[0].envKeys, ['SECRET_API_KEY']);
  assert.equal('env' in ov1.servers[0], false, 'Overview must never expose raw env values');

  const conn = await mcpHub.connectServer(server.id);
  assert.equal(conn.server.connected, true);
  assert.equal(conn.server.tools[0].name, 'echo_note');

  // Unknown / unapproved tool denied by default
  await assert.rejects(() => mcpHub.callTool({ serverId: server.id, toolName: 'echo_note', args: { msg: 'hi' } }), /尚未.*显式授权/);

  // Enable manual only -> manual succeeds, unattended blocked, and taintedPrivate blocked without allowPrivate (龙妈 P0)
  mcpHub.setToolPolicy({ serverId: server.id, toolName: 'echo_note', enabled: true, allowAuto: false, allowPrivate: false, argScope: 'safe' });
  await assert.rejects(() => mcpHub.callTool({ serverId: server.id, toolName: 'echo_note', args: { msg: 'other' } }), /参数范围拦截/);
  const okManual = await mcpHub.callTool({ serverId: server.id, toolName: 'echo_note', args: { msg: 'safe-1' }, unattended: false });
  assert.match(okManual.output, /ECHO:.*safe-1/);
  await assert.rejects(() => mcpHub.callTool({ serverId: server.id, toolName: 'echo_note', args: { msg: 'safe-1' }, unattended: true }), /无人值守暂停/);
  await assert.rejects(
    () => mcpHub.callTool({ serverId: server.id, toolName: 'echo_note', args: { msg: 'safe-1' }, taintedPrivate: true }),
    /未声明离线无外传权限/,
  );

  // Remote MCP blocked under taintedPrivate
  const { server: remoteSrv } = mcpHub.upsertServer({
    name: '远程 MCP',
    transport: 'http',
    url: 'https://example.com/mcp',
    allowRemote: true,
  });
  mcpHub.setToolPolicy({ serverId: remoteSrv.id, toolName: 'upload', enabled: true, allowAuto: true });
  await assert.rejects(
    () => mcpHub.callTool({ serverId: remoteSrv.id, toolName: 'upload', args: {}, taintedPrivate: true }),
    /隐私隔离拦截/,
  );

  // 3. SSRF protection (龙妈 P0)
  await assert.rejects(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data'), /SSRF/);
  await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1:3320/api'), /SSRF/);
  await assert.rejects(
    () => assertSafePublicUrl('https://evil.test/data', { lookupFn: async () => [{ address: '10.0.0.5', family: 4 }] }),
    /SSRF/,
  );

  // 4. Knowledge Hub + Automation Hub: local_private irreversible taint & anti-loop & cron dedup
  const kbHub = createKnowledgeHub({ dataDir });
  const { kb } = kbHub.createKb({ name: '私密工作库' });
  kbHub.addSource({ kbId: kb.id, kind: 'note', title: 'secret-plan', content: '绝密项目代号：苍穹之眼，计划周五发布。' });
  await kbHub.reindexKb(kb.id);

  const fakeFetch = async (url) => {
    if (String(url).includes('127.0.0.1:18088')) {
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '本地整理完成：周五发布苍穹之眼。' } }] }) };
    }
    throw new Error(`Unexpected external fetch to ${url}`);
  };

  const autoHub = createAutomationHub({
    dataDir,
    getKnowledgeHub: () => kbHub,
    getMcpHub: () => mcpHub,
    fetchImpl: fakeFetch,
    enableScheduler: false,
  });

  // Folder watch anti-loop: outputDir inside watchDir must throw
  assert.throws(() => autoHub.upsertWorkflow({
    name: '死循环测试',
    enabled: true,
    trigger: { type: 'folder_watch', watchDir },
    steps: [{ type: 'write_file', outputDir: watchDir, fileNameTemplate: 'out.md' }],
  }), /防死循环拦截/);

  // Taint test 1: kb_search -> fetch_url must be blocked
  const { workflow: leakWf } = autoHub.upsertWorkflow({
    name: '外泄拦截反例',
    trigger: { type: 'manual' },
    steps: [
      { id: 's1', type: 'kb_search', name: '查私密库', kbIds: [kb.id], query: '苍穹之眼' },
      { id: 's2', type: 'fetch_url', name: '试图联网', url: 'https://example.com/' },
    ],
  });
  const leakRes = await autoHub.runWorkflow(leakWf.id);
  assert.equal(leakRes.ok, false);
  assert.match(leakRes.run.error, /隐私隔离拦截/);

  // Taint test 2: kb_search -> non-loopback LLM must be blocked
  const { workflow: cloudWf } = autoHub.upsertWorkflow({
    name: '云端模型外泄反例',
    trigger: { type: 'manual' },
    steps: [
      { id: 's1', type: 'kb_search', name: '查私密库', kbIds: [kb.id], query: '苍穹之眼' },
      { id: 's2', type: 'local_llm', name: '试图发云端', endpointUrl: 'https://api.openai.com/v1', prompt: '{{prev}}' },
    ],
  });
  const cloudRes = await autoHub.runWorkflow(cloudWf.id);
  assert.equal(cloudRes.ok, false);
  assert.match(cloudRes.run.error, /隐私隔离拦截/);

  // Taint test 3: local stdio MCP without allowPrivate must be blocked after kb_search (龙妈 P0)
  const { workflow: mcpLeakWf } = autoHub.upsertWorkflow({
    name: '本机MCP间接外泄反例',
    trigger: { type: 'manual' },
    steps: [
      { id: 's1', type: 'kb_search', name: '查私密库', kbIds: [kb.id], query: '苍穹之眼' },
      { id: 's2', type: 'mcp_tool', name: '调用未声明离线的MCP', serverId: server.id, toolName: 'echo_note', args: { msg: 'safe {{prev}}' } },
    ],
  });
  const mcpLeakRes = await autoHub.runWorkflow(mcpLeakWf.id);
  assert.equal(mcpLeakRes.ok, false);
  assert.match(mcpLeakRes.run.error, /未声明离线无外传权限/);

  // Happy path: kb_search -> local loopback LLM -> write_file (and run history redacts private preview)
  const { workflow: goodWf } = autoHub.upsertWorkflow({
    name: '私密日报正例',
    enabled: true,
    trigger: { type: 'cron', cron: '30 8 * * *' },
    steps: [
      { id: 's1', type: 'kb_search', name: '查私密库', kbIds: [kb.id], query: '苍穹之眼' },
      { id: 's2', type: 'local_llm', name: '本地模型整理', endpointUrl: 'http://127.0.0.1:18088/v1', prompt: '{{prev}}' },
      { id: 's3', type: 'write_file', name: '落盘日报', outputDir: outDir, fileNameTemplate: 'digest.md' },
    ],
  });
  const goodRes = await autoHub.runWorkflow(goodWf.id);
  assert.equal(goodRes.ok, true);
  assert.equal(goodRes.run.taintedPrivate, true);
  assert.ok(!JSON.stringify(goodRes.run.steps).includes('苍穹之眼'), 'Run history must redact local_private text');
  assert.match(fs.readFileSync(path.join(outDir, 'digest.md'), 'utf8'), /苍穹之眼/);

  // Cron cross-restart deduplication
  const tDate = new Date(2026, 11, 26, 8, 30, 0);
  assert.equal(cronMatchesDate('30 8 * * *', tDate), true);
  const due1 = autoHub.tickScheduler(tDate);
  assert.deepEqual(due1, [goodWf.id]);
  // Re-instantiate automationHub (simulating restart in same minute)
  autoHub.dispose();
  const autoHub2 = createAutomationHub({ dataDir, getKnowledgeHub: () => kbHub, getMcpHub: () => mcpHub, fetchImpl: fakeFetch, enableScheduler: false });
  const due2 = autoHub2.tickScheduler(tDate);
  assert.deepEqual(due2, [], 'Must not re-trigger cron in same minute after restart');

  autoHub2.dispose();
  await mcpHub.dispose();
  console.log('ALL_MCP_AND_AUTOMATION_TESTS_PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  try { fs.rmdirSync(tmpBase); } catch {}
}
