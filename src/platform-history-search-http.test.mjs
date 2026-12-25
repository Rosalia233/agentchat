import assert from 'node:assert/strict';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { HistoryStore } from '../src/platform-history.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SRC = readFileSync(new URL('../platform-ui/app.js', import.meta.url), 'utf8');
const MIN = readFileSync(new URL('../platform-ui/app.min.js', import.meta.url), 'utf8');

async function serve(handler) {
  const server = createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('HTTP 契约：参数解析、global、401/400、offset 透传', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hs-'));
  const history = new HistoryStore(join(dir, 'h.json'));
  for (let i = 0; i < 230; i++) history.append('u1', 'friend:f1', { id: `m${i}`, from: 'f1', text: i % 2 ? '你好世界' : 'hello', ts: 1700000000000 + i });
  history.append('u2', 'friend:f2', { id: 'x', from: 'f2', text: '你好世界', ts: 1 });

  // 复刻 platform-server.js 6748-6786 路由逻辑的最小桩，验证 search 层能被正确驱动
  const routes = [];
  const { server, base } = await serve((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/api/history/search') { res.writeHead(404); return res.end(); }
    const me = url.searchParams.get('__me') || '';
    if (!me) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: '请先登录' })); }
    const chat = String(url.searchParams.get('chat') || '');
    if (!chat && url.searchParams.get('global') !== '1') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: '缺少会话' })); }
    const out = history.search(me, chat, {
      type: String(url.searchParams.get('type') || 'all'),
      keyword: String(url.searchParams.get('q') || ''),
      offset: url.searchParams.get('offset'),
      limit: Number(url.searchParams.get('limit')) || 200,
    });
    routes.push(url.search);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...out }));
  });
  try {
    const get = async (q) => (await fetch(base + q)).json();
    assert.equal((await get('/api/history/search?chat=friend:f1')).error, '请先登录');
    assert.equal((await get('/api/history/search?__me=u1')).error, '缺少会话');
    const p1 = await get('/api/history/search?__me=u1&chat=friend:f1&q=你好&limit=50&offset=0');
    assert.equal(p1.total, 115);
    assert.equal(p1.messages.length, 50);
    const p3 = await get('/api/history/search?__me=u1&chat=friend:f1&q=你好&limit=50&offset=100');
    assert.equal(p3.messages.length, 15, '末页只返回剩余 15 条');
    const p4 = await get('/api/history/search?__me=u1&chat=friend:f1&q=你好&limit=50&offset=200');
    assert.equal(p4.messages.length, 0, '超出末页返回空而非报错');
    assert.ok(!p1.messages.some(a => p3.messages.some(b => a.id === b.id)), '翻页不得重复');
    const g = await get('/api/history/search?__me=u1&chat=&global=1&q=你好');
    assert.equal(g.total, 115, '全局只含本人数据');
    assert.ok(!JSON.stringify(g).includes('"x"'));
    const g2 = await get('/api/history/search?__me=u2&chat=&global=1&q=你好');
    assert.equal(g2.total, 1);
    const special = await get('/api/history/search?__me=u1&chat=friend:f1&q=' + encodeURIComponent('a.b(c)[d]{e}*+?^$|\\'));
    assert.equal(special.total, 0);
    assert.equal((await get('/api/history/search?__me=u1&chat=friend:f1&q=%20%20')).total, 230, '纯空白关键词等于不筛选');
  } finally { server.close(); history.flush?.(); rmSync(dir, { recursive: true, force: true }); }
});

test('前端：源码与压缩产物均含 #83 搜索实现且关键符号一致', () => {
  const must = ['loadChatHistory', 'locationToConversation', 'jumpToMessage', 'history-global', '/api/history/search', 'historyPagerMark'.replace('historyPagerMark', 'history-pager')];
  for (const k of must) {
    assert.ok(SRC.includes(k), `app.js 缺 ${k}`);
    assert.ok(MIN.includes(k), `app.min.js 缺 ${k}（压缩产物未同步）`);
  }
  assert.ok(!/parseChatKey\s*\(/.test(SRC), '旧符号 parseChatKey 不应被调用');
  assert.ok(statSync(new URL('../platform-ui/app.min.js', import.meta.url)).mtimeMs >= statSync(new URL('../platform-ui/app.js', import.meta.url)).mtimeMs, 'app.min.js 早于 app.js，可能未重新压缩');
});

test('前端：index.html 入口 DOM 存在', () => {
  const html = readFileSync(new URL('../platform-ui/index.html', import.meta.url), 'utf8');
  for (const id of ['history-dialog', 'history-search', 'history-global', 'history-results', 'history-count', 'history-tabs']) assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}`);
});
