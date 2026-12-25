// 润色对话记录（polisher-log.js）的行为测试。只读写系统临时目录，不碰任何真实数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beginPolisherLogTurn, polisherLogFilePath, prunePolisherLog } from './polisher-log.js';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polisher-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('成功的轮次：记录输入、输出、工作流和耗时', (t) => {
  const dir = tmpDir(t);
  const file = polisherLogFilePath(dir, '21240935');
  assert.equal(file, path.join(dir, 'comfy-studio', 'polisher-log-21240935.jsonl'));
  const turn = beginPolisherLogTurn({ dataDir: dir, ownerId: '21240935', workflow: { id: 'wf_1', name: '测试工作流' }, input: { prompt: '一个红衣女孩', history: [{ user: 'a' }, { user: 'b' }], device: 'gpu', useCurrentPositive: true } });
  turn.success({ positive: '1girl, red dress', negative: 'lowres', modelUsed: 'qwen2.5-1.5b', device: 'gpu', elapsedMs: 1200 });
  const rows = readLines(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].user, '一个红衣女孩');
  assert.equal(rows[0].positive, '1girl, red dress');
  assert.equal(rows[0].negative, 'lowres');
  assert.equal(rows[0].workflowId, 'wf_1');
  assert.equal(rows[0].workflowName, '测试工作流');
  assert.equal(rows[0].historyCount, 2);
  assert.equal(rows[0].device, 'gpu');
  assert.equal(rows[0].useCurrentPositive, true);
  assert.equal(rows[0].modelUsed, 'qwen2.5-1.5b');
  assert.equal(rows[0].modelElapsedMs, 1200);
  assert.equal(typeof rows[0].ts, 'number');
  assert.equal(typeof rows[0].elapsedMs, 'number');
});

test('失败的轮次也记录，并带上错误信息', (t) => {
  const dir = tmpDir(t);
  const file = polisherLogFilePath(dir, '21240935');
  beginPolisherLogTurn({ dataDir: dir, ownerId: '21240935', input: { prompt: '测试' } }).failure(new Error('模型加载失败'));
  const rows = readLines(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].error, '模型加载失败');
  assert.equal(rows[0].user, '测试');
});

test('没有调用 success/failure 的轮次不会被记录', (t) => {
  const dir = tmpDir(t);
  beginPolisherLogTurn({ dataDir: dir, ownerId: '21240935', input: { prompt: '被中断' } });
  assert.equal(fs.existsSync(polisherLogFilePath(dir, '21240935')), false);
});

test('同一轮只写一次；success 之后再调用 failure 不会覆盖', (t) => {
  const dir = tmpDir(t);
  const file = polisherLogFilePath(dir, 'u1');
  const turn = beginPolisherLogTurn({ dataDir: dir, ownerId: 'u1', input: { prompt: 'x' } });
  turn.success({ positive: 'ok' });
  turn.failure(new Error('迟到的错误'));
  turn.success({ positive: '第二次' });
  const rows = readLines(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].positive, 'ok');
});

test('用户 ID 中的危险字符不会进入文件路径', (t) => {
  const dir = tmpDir(t);
  const evil = '..\\..\\windows\\system32\\evil';
  const file = polisherLogFilePath(dir, evil);
  assert.ok(!file.includes('system32'));
  assert.equal(path.basename(file), 'polisher-log-owner.jsonl');
  assert.ok(fs.existsSync(dir)); // 上级目录名没有被用来拼路径
});

test('过长的文本会被截断，文件不会被异常输入撑大', (t) => {
  const dir = tmpDir(t);
  const file = polisherLogFilePath(dir, 'u1');
  const huge = 'A'.repeat(500000);
  beginPolisherLogTurn({ dataDir: dir, ownerId: 'u1', input: { prompt: huge } }).success({ positive: huge });
  const size = fs.statSync(file).size;
  assert.ok(size < 60000, `file is ${size} bytes`);
  assert.ok(size > 40000, 'the clipped text is kept, not dropped');
});

test('超过保留期的记录会被清理，近期的保留', (t) => {
  const dir = tmpDir(t);
  const file = polisherLogFilePath(dir, 'u1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const rows = [
    { ts: now - 100 * day, user: '100 天前' },
    { ts: now - 91 * day, user: '91 天前' },
    { ts: now - 89 * day, user: '89 天前' },
    { ts: now - 1 * day, user: '昨天' },
  ];
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n不是 JSON 的坏行\n`);
  const res = prunePolisherLog(file, now);
  assert.equal(res.removed, 3, '两条过期 + 一条坏行');
  assert.equal(res.kept, 2);
  assert.deepEqual(readLines(file).map((r) => r.user), ['89 天前', '昨天']);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')).length, 0, '没有残留临时文件');
});

test('不需要清理时不重写文件；文件不存在时也不报错', (t) => {
  const dir = tmpDir(t);
  const file = polisherLogFilePath(dir, 'u1');
  assert.deepEqual(prunePolisherLog(file), { removed: 0, kept: 0 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ts: Date.now() })}\n`);
  const before = fs.statSync(file).mtimeMs;
  assert.deepEqual(prunePolisherLog(file), { removed: 0, kept: 1 });
  assert.equal(fs.statSync(file).mtimeMs, before, '文件没有被重写');
});

test('记录目录无法创建时，不会向调用方抛出错误', (t) => {
  const dir = tmpDir(t);
  // 用一个「文件」占住目录名，让 mkdir 必然失败
  const blocked = path.join(dir, 'blocked');
  fs.writeFileSync(blocked, 'not a directory');
  const turn = beginPolisherLogTurn({ dataDir: blocked, ownerId: 'u1', input: { prompt: 'x' } });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (m) => warnings.push(String(m));
  try {
    assert.doesNotThrow(() => turn.success({ positive: 'ok' }));
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /润色对话记录失败/);
});
