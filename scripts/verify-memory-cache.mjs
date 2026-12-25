import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appDir = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesFile = path.join(appDir, 'scripts', 'memory-pilot-fixtures.json');
const backupDir = 'D:/deepseek/_backup-memory-pilot-20261105-001954';
const frozenFile = path.join(backupDir, 'xiaoyou-memory.json');
const oldSourceFile = path.join(backupDir, 'platform-apibot.js');
const fixtures = JSON.parse(fs.readFileSync(fixturesFile, 'utf8'));
const frozenBytes = fs.readFileSync(frozenFile);
const frozenHash = crypto.createHash('sha256').update(frozenBytes).digest('hex');
if (frozenHash !== fixtures.sha256) throw new Error('冻结记忆 SHA-256 与夹具不符');
const frozenEntries = JSON.parse(frozenBytes.toString('utf8')).entries;
const oldSource = fs.readFileSync(oldSourceFile, 'utf8');
if (!oldSource.includes('let memories = this.memory(ownerId,id).filter(m=>m.text && !m.test);')) {
  throw new Error('旧源码不包含预期的 chat 召回实现');
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-memory-cache-'));
const botId = 'ab_memorycachetest';
const otherBotId = 'ab_memorycacheother';
const ownerId = 'memory-cache-owner';
const root = path.join(temp, 'apibots');
const botDir = path.join(root, botId);
const otherDir = path.join(root, otherBotId);
const memoryFile = path.join(botDir, 'memory.json');
const protectedPaths = ['D:/deepseek/_cmd-payload.json', 'D:/deepseek/_last-payload.json'];
const protectedHashes = new Map(protectedPaths.map((file) => [file, fs.existsSync(file)
  ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  : null]));
const originalReadFileSync = fs.readFileSync;
const originalOpenSync = fs.openSync;
const originalCloseSync = fs.closeSync;
const originalWriteFileSync = fs.writeFileSync;
const trackedDescriptors = new Map();
let debugWriteAttempts = 0;
fs.openSync = function(file, ...args) {
  const fd = originalOpenSync.call(this, file, ...args);
  if (typeof file === 'string') trackedDescriptors.set(fd, path.resolve(file));
  return fd;
};
fs.closeSync = function(fd) { trackedDescriptors.delete(fd); return originalCloseSync.call(this, fd); };
fs.writeFileSync = function(file, ...args) {
  if (typeof file === 'string' && protectedPaths.some((target) => path.resolve(target) === path.resolve(file))) {
    debugWriteAttempts += 1;
    throw new Error('Test blocked a write to a real debug artifact');
  }
  return originalWriteFileSync.call(this, file, ...args);
};
let memoryReads = 0;
let otherMemoryReads = 0;
fs.readFileSync = function(file, ...args) {
  const resolved = typeof file === 'number' ? trackedDescriptors.get(file) : typeof file === 'string' ? path.resolve(file) : null;
  if (resolved === path.resolve(memoryFile)) memoryReads += 1;
  if (resolved === path.resolve(otherDir, 'memory.json')) otherMemoryReads += 1;
  return originalReadFileSync.call(this, file, ...args);
};
const priorDebugEnv = process.env.QQA_DEBUG_MODEL;
delete process.env.QQA_DEBUG_MODEL;
let failed = 0;
const check = (name, condition, detail = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? ` ${detail}` : ''}`);
  if (!condition) failed += 1;
};
const hashesUnchanged = () => protectedPaths.every((file) => {
  const before = protectedHashes.get(file);
  const after = fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
  return before === after;
});

try {
  fs.mkdirSync(botDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(botDir, 'config.json'), JSON.stringify({
    id: botId, ownerId, name: '小柚', baseUrl: 'http://127.0.0.1:1', model: 'mock',
    temperature: 0, maxTokens: 32, localProfile: 'isolated-fixture',
  }));
  fs.writeFileSync(path.join(otherDir, 'config.json'), JSON.stringify({
    id: otherBotId, ownerId, name: 'Uncached fixture', baseUrl: 'http://127.0.0.1:1', model: 'mock',
    temperature: 0, maxTokens: 32, localProfile: 'isolated-fixture',
  }));
  fs.writeFileSync(memoryFile, frozenBytes);
  fs.writeFileSync(path.join(otherDir, 'memory.json'), JSON.stringify({ entries: [{ id: 'other', text: 'other bot private entry', tags: [], createdAt: 1 }] }));

  const { ApiBotStore } = await import(pathToFileURL(path.join(appDir, 'src', 'platform-apibot.js')).href);
  const store = new ApiBotStore(temp, { memoryCacheBotIds: [botId], memoryTiming: false });
  const beforeInitialReads = memoryReads;
  const initial = store.memory(ownerId, botId);
  const afterInitialReads = memoryReads;
  const again = store.memory(ownerId, botId);
  check('configured Bot parses once and hits cache on next read', afterInitialReads - beforeInitialReads >= 1 && memoryReads === afterInitialReads);
  check('frozen full memory loads in original order', initial.length === frozenEntries.length && initial.every((x, i) => x.id === frozenEntries[i].id && x.text === frozenEntries[i].text));
  check('public memory reads return deep copies', initial !== again && initial[0] !== again[0]);
  const originalFirstText = again[0]?.text;
  initial[0].text = 'external mutation must not contaminate cache';
  initial[0].tags?.push('pollution');
  const afterMutation = store.memory(ownerId, botId);
  check('caller mutation cannot pollute cached memory', afterMutation[0]?.text === originalFirstText && !afterMutation[0]?.tags?.includes('pollution'));
  const otherBefore = otherMemoryReads;
  const otherFirst = store.memory(ownerId, otherBotId);
  const otherSecond = store.memory(ownerId, otherBotId);
  check('unconfigured Bot stays on disk-backed path', otherFirst[0]?.text === 'other bot private entry' && otherSecond[0]?.id === 'other' && otherMemoryReads - otherBefore === 2);
  check('Bot memory snapshots do not leak into each other', !again.some((entry) => entry.id === 'other'));
  check('owner isolation still applies', (() => { try { store.memory('wrong-owner', botId); return false; } catch { return true; } })());

  const added = store.addMemory(ownerId, botId, { text: 'cache write invalidation marker', tags: ['test'] });
  check('addMemory refreshes cache', store.memory(ownerId, botId)[0]?.id === added.id);
  store.updateMemory(ownerId, botId, added.id, { text: 'cache updated marker' });
  check('updateMemory refreshes cache', store.memory(ownerId, botId).some((entry) => entry.id === added.id && entry.text === 'cache updated marker'));
  store.removeMemory(ownerId, botId, added.id);
  check('removeMemory refreshes cache', !store.memory(ownerId, botId).some((entry) => entry.id === added.id));

  const replacement = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
  replacement.entries.unshift({ id: 'external-replacement', text: 'external atomic replacement marker', tags: [], createdAt: Date.now() });
  const replacementTemp = memoryFile + '.replacement';
  fs.writeFileSync(replacementTemp, JSON.stringify(replacement));
  fs.renameSync(replacementTemp, memoryFile);
  check('atomic external file replacement refreshes cache', store.memory(ownerId, botId)[0]?.id === 'external-replacement');

  const validBytes = fs.readFileSync(memoryFile);
  const invalidBytes = Buffer.from('{ broken json');
  fs.writeFileSync(memoryFile, invalidBytes);
  let malformedThrows = false;
  try { store.memory(ownerId, botId); } catch { malformedThrows = true; }
  check('corrupt JSON read fails instead of returning empty memory', malformedThrows);
  check('corrupt JSON bytes remain untouched', fs.readFileSync(memoryFile).equals(invalidBytes));
  let corruptWriteThrows = false;
  try { store.addMemory(ownerId, botId, { text: 'must not replace broken JSON' }); } catch { corruptWriteThrows = true; }
  check('API mutation cannot overwrite corrupt JSON with an empty library', corruptWriteThrows && fs.readFileSync(memoryFile).equals(invalidBytes));
  fs.writeFileSync(memoryFile, validBytes);
  check('valid memory recovers after file is repaired', store.memory(ownerId, botId)[0]?.id === 'external-replacement');
  const sameSizeBefore = fs.statSync(memoryFile);
  const sameSizeBytes = Buffer.from(validBytes.toString('utf8').replace('external atomic replacement marker', 'external atomic replacement MARKER'));
  check('replacement test keeps exact byte size', sameSizeBytes.length === validBytes.length);
  fs.writeFileSync(replacementTemp, sameSizeBytes);
  fs.utimesSync(replacementTemp, sameSizeBefore.atime, sameSizeBefore.mtime);
  fs.renameSync(replacementTemp, memoryFile);
  check('same-size and restored-mtime replacement refreshes cache', store.memory(ownerId, botId)[0]?.text.endsWith('MARKER'));

  const originalFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, init = {}) => {
    const payload = JSON.parse(init.body);
    payloads.push(payload);
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'mock response' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const marker = 'CACHE_WRITE_ROUNDTRIP_20261105';
    const writeResult = await store.chat(ownerId, botId, null, `请记住这个唯一标记 ${marker}`, {});
    const firstPayload = payloads.at(-1);
    const injectedBeforeWrite = firstPayload.messages[0].content;
    const addedAutoMemory = store.memory(ownerId, botId).find((entry) => entry.text.includes(marker));
    check('normal chat persisted its automatic memory in isolated data', Boolean(addedAutoMemory && writeResult.text === 'mock response'));
    const readsBeforeNextChat = memoryReads;
    const nextResult = await store.chat(ownerId, botId, null, `你记得 ${marker} 吗？`, {});
    const nextSystem = payloads.at(-1).messages[0].content;
    check('next real chat sees newly written memory through cache', Boolean(addedAutoMemory && nextSystem.includes(addedAutoMemory.text) && nextResult.text === 'mock response'));
    check('mock requests contain full memory before and after write', Boolean(injectedBeforeWrite.includes('【你记得的事】') && nextSystem.includes('【你记得的事】')));
    check('normal chat write-through keeps next round on hot cache', memoryReads === readsBeforeNextChat);
    const beforeTestBytes = fs.readFileSync(memoryFile);
    await store.chat(ownerId, botId, null, '这是不会写入记忆的测试消息', { test: true });
    check('test:true real chat leaves memory bytes unchanged', fs.readFileSync(memoryFile).equals(beforeTestBytes));
    const testSession = store.createSession(ownerId, botId, 'test session persistence');
    await store.chat(ownerId, botId, testSession.id, '测试会话第一轮', { test: true });
    await store.chat(ownerId, botId, testSession.id, '测试会话后续轮', {});
    check('persisted test session never writes automatic memory', fs.readFileSync(memoryFile).equals(beforeTestBytes));
    check('chat invoked only intercepted model calls', payloads.length === 5);
  } finally {
    globalThis.fetch = originalFetch;
  }

  check('test code never writes real debug artifacts', debugWriteAttempts === 0);
} finally {
  fs.readFileSync = originalReadFileSync;
  fs.openSync = originalOpenSync;
  fs.closeSync = originalCloseSync;
  fs.writeFileSync = originalWriteFileSync;
  if (priorDebugEnv !== undefined) process.env.QQA_DEBUG_MODEL = priorDebugEnv;
  else delete process.env.QQA_DEBUG_MODEL;
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}

check('frozen backup remains byte-identical', crypto.createHash('sha256').update(fs.readFileSync(frozenFile)).digest('hex') === frozenHash);
console.log(failed === 0 ? '\nMemory cache verification passed.' : `\nMemory cache verification failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);

