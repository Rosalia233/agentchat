// 反馈 #83：聊天记录检索单元测试。只读临时目录，不碰真实数据。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HistoryStore } from './platform-history.js';

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-search-'));
  const file = path.join(dir, 'history.json');
  return { file, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const msg = (id, text, extra = {}) => ({ id, ts: 1700000000000 + Number(String(id).replace(/\D/g, '') || 0), text, senderId: 'u1', senderName: '张三', ...extra });

test('当前会话检索：中文关键词、类型筛选', () => {
  const s = store(); try {
    const h = new HistoryStore(s.file);
    h.chats['u1\u0000friend:a'] = [msg(1, '你好世界'), msg(2, 'hello'), msg(3, '看这个 https://x.io'), msg(4, '图片', { attachment: { kind: 'image', url: '/files/a.png' } })];
    // /files/ 前缀的附件统一归为「文件」，这是既有分类约定。
    assert.deepEqual(h.search('u1', 'friend:a', { keyword: '你好' }).messages.map(m => m.id), [1]);
    assert.equal(h.search('u1', 'friend:a', { type: 'link' }).total, 1);
    assert.equal(h.search('u1', 'friend:a', { type: 'image' }).total, 0);
    assert.equal(h.search('u1', 'friend:a', { type: 'file' }).total, 1);
    assert.equal(h.search('u1', 'friend:a', { type: 'text' }).total, 2);
    assert.equal(h.search('u1', 'friend:a', { keyword: '张三' }).total, 4, '按发送者名也能搜到');
  } finally { s.clean(); }
});

test('特殊字符关键词不当正则、不出错、能精确命中', () => {
  const s = store(); try {
    const h = new HistoryStore(s.file);
    h.chats['u1\u0000friend:a'] = [msg(1, 'a.c [x] (y) .*? 价格 100% C++ <b>&amp;</b>'), msg(2, 'abc'), msg(3, 'emoji 😀 日本語')];
    for (const q of ['[x]', '(', '.*?', '100%', 'C++', '&amp;', '😀', '日本語']) assert.equal(h.search('u1', 'friend:a', { keyword: q }).total, 1, q);
    assert.equal(h.search('u1', 'friend:a', { keyword: 'a.c' }).total, 1, '. 不应被当作通配符');
  } finally { s.clean(); }
});

test('无结果：返回空数组与 total 0', () => {
  const s = store(); try {
    const h = new HistoryStore(s.file);
    h.chats['u1\u0000friend:a'] = [msg(1, '甲')];
    const r = h.search('u1', 'friend:a', { keyword: '不存在' });
    assert.deepEqual(r, { messages: [], total: 0 });
  } finally { s.clean(); }
});

test('分页：超过 200 条稳定翻页、不重复不遗漏、offset 超出为空', () => {
  const s = store(); try {
    const h = new HistoryStore(s.file);
    h.chats['u1\u0000friend:a'] = Array.from({ length: 451 }, (_, i) => msg(i, '第' + i + '条'));
    assert.equal(h.search('u1', 'friend:a', {}).total, 451);
    const seen = [];
    for (let offset = 0; offset < 451; offset += 50) seen.push(...h.search('u1', 'friend:a', { limit: 50, offset }).messages.map(m => m.id));
    assert.equal(seen.length, 451); assert.equal(new Set(seen).size, 451, '无重复');
    assert.deepEqual(seen.slice(0, 3), [450, 449, 448], '新消息在前');
    assert.deepEqual(h.search('u1', 'friend:a', { limit: 50, offset: 999 }).messages, []);
    assert.equal(h.search('u1', 'friend:a', { limit: -5, offset: 'abc' }).messages.length, 1, '非法参数兜底');
  } finally { s.clean(); }
});

test('跨会话检索：返回 chat 标识，撤回消息不出现，also 合并旧频道', () => {
  const s = store(); try {
    const h = new HistoryStore(s.file);
    h.chats['u1\u0000friend:a'] = [msg(1, '项目计划'), msg(2, '项目已撤回', { revoked: true })];
    h.chats['u1\u0000group:g_1:c1'] = [msg(3, '项目讨论')];
    h.chats['u1\u0000group:g_1'] = [msg(4, '项目旧频道')];
    const r = h.search('u1', '', { keyword: '项目' });
    assert.equal(r.total, 3);
    assert.ok(r.messages.some(m => m.chat === 'friend:a' && m.id === 1), '其它会话命中带 chat 标识');
    assert.equal(h.search('u1', 'group:g_1:c1', { also: ['group:g_1'] }).total, 2);
  } finally { s.clean(); }
});

test('账户隔离：其他账户同名会话的关键词不可见', () => {
  const s = store(); try {
    const h = new HistoryStore(s.file);
    h.chats['u1\u0000friend:a'] = [msg(1, '我的机密')];
    h.chats['u2\u0000friend:a'] = [msg(2, '别人的机密')];
    assert.deepEqual(h.search('u1', '', { keyword: '机密' }).messages.map(m => m.id), [1]);
    assert.deepEqual(h.search('u1', 'friend:a', { keyword: '机密' }).messages.map(m => m.id), [1]);
    assert.deepEqual(h.search('u2', '', { keyword: '机密' }).messages.map(m => m.id), [2]);
  } finally { s.clean(); }
});
