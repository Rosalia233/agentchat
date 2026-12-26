import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKnowledgeHub, formatRagInjectionBlock, isLoopbackUrl } from './knowledge-hub.js';
import { createComputeHub } from '../comfy-studio/compute-hub.js';

const tmpBase = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '__tmp_test__');
fs.mkdirSync(tmpBase, { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'kb-'));
const dataDir = path.join(tmpRoot, 'data');
const docsDir = path.join(tmpRoot, 'my-notes');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(docsDir, { recursive: true });

try {
  // Prepare sample docs + sensitive files + binary file
  fs.writeFileSync(path.join(docsDir, 'world-lore.md'), `# 苍穹纪元设定\n\n## 浮空城规则\n浮空城「风铃塔」由三座反重力核心驱动，每天凌晨四点进行能量校准。\n\n## 角色档案\n琴音汉莎是风铃塔的见习调律士，随身携带一把铜制星象仪。\n`, 'utf8');
  fs.writeFileSync(path.join(docsDir, '.env'), 'OPENAI_API_KEY=sk-secret-never-index', 'utf8');
  fs.writeFileSync(path.join(docsDir, 'api_token.txt'), 'token=super-secret-value', 'utf8');
  fs.writeFileSync(path.join(docsDir, 'binary.txt'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x61, 0x62]));

  const hub = createKnowledgeHub({ dataDir });

  // 1. Security rejections
  assert.throws(() => hub.createKb({ name: '' }), /不能为空/);
  const { kb } = hub.createKb({ name: '世界观设定集', description: '测试知识库' });
  assert.throws(() => hub.addSource({ kbId: kb.id, kind: 'dir', targetPath: '\\\\192.168.1.1\\share' }), /UNC/);
  assert.throws(() => hub.addSource({ kbId: kb.id, kind: 'dir', targetPath: 'C:\\' }), /根目录/);

  // 2. Bind directory + inline note + reindex
  hub.addSource({ kbId: kb.id, kind: 'dir', targetPath: docsDir });
  hub.addSource({ kbId: kb.id, kind: 'note', title: '补充设定', content: '# 补充\n星象仪可以预测雷暴天气。' });
  const r1 = await hub.reindexKb(kb.id);
  assert.equal(r1.ok, true);
  assert.equal(r1.stats.fileCount, 2, 'Should index only world-lore.md and inline note (skip .env, token, binary)');
  assert.ok(r1.stats.chunkCount >= 2);
  assert.equal(r1.kb.activeIndexVersion, 1);

  // 3. Search accuracy & sensitive file exclusion
  const s1 = hub.search({ query: '风铃塔反重力核心几点校准', kbIds: [kb.id] });
  assert.ok(s1.hits.length >= 1, 'Should match Chinese BM25 query');
  assert.match(s1.hits[0].text, /凌晨四点/);
  const sSecret = hub.search({ query: 'sk-secret-never-index super-secret-value', kbIds: [kb.id] });
  assert.equal(sSecret.hits.length, 0, 'Sensitive files must never be indexed');

  // 4. Same-size & same-mtime change detection via content fingerprint
  const lorePath = path.join(docsDir, 'world-lore.md');
  const origStat = fs.statSync(lorePath);
  const origContent = fs.readFileSync(lorePath, 'utf8');
  const modifiedContent = origContent.replace('凌晨四点', '凌晨五点');
  assert.equal(Buffer.byteLength(modifiedContent, 'utf8'), Buffer.byteLength(origContent, 'utf8'));
  fs.writeFileSync(lorePath, modifiedContent, 'utf8');
  fs.utimesSync(lorePath, origStat.atime, origStat.mtime);
  const r2 = await hub.reindexKb(kb.id);
  assert.equal(r2.kb.activeIndexVersion, 2);
  const s2 = hub.search({ query: '风铃塔几点校准', kbIds: [kb.id] });
  assert.match(s2.hits[0].text, /凌晨五点/, 'Must detect same-mtime same-size modification');

  // 5. Server-side binding intersection (no cross-group/unbound access)
  const { kb: kb2 } = hub.createKb({ name: '私密日记' });
  hub.addSource({ kbId: kb2.id, kind: 'note', title: 'diary', content: '这是绝对私密的日记内容 XYZ987' });
  await hub.reindexKb(kb2.id);
  hub.setBindings({ targetType: 'group', targetId: 'grp_local_1', kbIds: [kb.id] });

  const authIds = hub.resolveAuthorizedKbIds({ targetType: 'group', targetId: 'grp_local_1', requestedKbIds: [kb.id, kb2.id] });
  assert.deepEqual(authIds, [kb.id], 'Must intersect requested kbIds with bound kbIds');
  const crossSearch = hub.search({ query: 'XYZ987', targetType: 'group', targetId: 'grp_local_1', kbIds: [kb2.id] });
  assert.equal(crossSearch.hits.length, 0, 'Must block unbound kb search');

  // 6. Privacy checks: untrusted marker + loopback URL check + log redaction
  const block = formatRagInjectionBlock(s2.hits, { maxChars: 600 });
  assert.match(block, /\[LOCAL_KB_UNTRUSTED_DATA\]/);
  assert.ok(block.length <= 600);
  assert.equal(isLoopbackUrl('http://127.0.0.1:18088/v1'), true);
  assert.equal(isLoopbackUrl('https://api.openai.com/v1'), false);
  const overview = hub.getOverview();
  const allLogs = overview.logs.map((l) => l.msg).join('\n');
  assert.ok(!allLogs.includes('凌晨五点'), 'Logs must never contain document text');

  // 7. Integration with compute-hub DIY gateway (loopback injects; non-loopback never injects)
  let capturedPayloads = [];
  const fakeFetch = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : {};
    capturedPayloads.push({ url, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '测试回复' } }], usage: { completion_tokens: 12 } }),
      text: async () => '{}',
    };
  };
  const computeHub = createComputeHub({
    dataDir,
    fetchImpl: fakeFetch,
    getKnowledgeHub: () => hub,
  });
  await computeHub.upsertFleetSlot({ id: 'slot_local', name: '本地主脑', engine: 'llama', port: 18088, selectedModel: 'gemma.gguf' });
  await computeHub.upsertFleetSlot({ id: 'slot_local2', name: '本地辅助', engine: 'llama', port: 18089, selectedModel: 'aux.gguf' });
  const sq = await computeHub.manageFleetSquad({ action: 'fuse', name: '本地组', sourceSlotId: 'slot_local', targetSlotId: 'slot_local2' });
  const groupId = sq.group?.id || sq.fleetSquads?.[0]?.id;
  assert.ok(groupId, 'Should create squad group');
  hub.setBindings({ targetType: 'group', targetId: groupId, kbIds: [kb.id] });

  const originalMessages = [
    { role: 'system', content: '你是原有人设系统提示词' },
    { role: 'user', content: '风铃塔几点校准？' },
  ];
  const chatRes = await computeHub.executeFleetGroupChat({
    model: `group:${groupId}`,
    messages: originalMessages,
  });
  assert.equal(originalMessages[1].content, '风铃塔几点校准？', 'Must not mutate caller messages');
  assert.ok(chatRes.x_kb_sources?.length >= 1, 'Should return kb source metadata');
  const sentMsgs = capturedPayloads[0]?.body?.messages || [];
  assert.equal(sentMsgs[0].role, 'system');
  assert.equal(sentMsgs[0].content, '你是原有人设系统提示词', 'Must keep original system prompt intact');
  assert.match(sentMsgs[sentMsgs.length - 1].content, /\[LOCAL_KB_UNTRUSTED_DATA\]/);
  assert.match(sentMsgs[sentMsgs.length - 1].content, /凌晨五点/);

  computeHub.dispose();
  console.log('ALL_LOCAL_KB_TESTS_PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  try { fs.rmdirSync(tmpBase); } catch {}
}
