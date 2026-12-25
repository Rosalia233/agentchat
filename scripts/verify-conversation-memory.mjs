// 07-conversation-memory 安装闸门。
//   node scripts/verify-conversation-memory.mjs [appDir]
// 关键一项：用**本工程格式（裸数组存档）**造数据跑 巩固→检索 闭环 —— 07 包原本只认 {messages:[...]}，
// 不兼容的话这一步会 0 命中。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = process.argv[2] || path.resolve(here, '..');
let failed = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failed += 1;
};

const modDir = path.join(appDir, 'src', 'conversation-memory');
check('模块目录已安装 src/conversation-memory/', fs.existsSync(modDir));
check('桥接层 bridge.js 已安装', fs.existsSync(path.join(modDir, 'bridge.js')));
check('插件壳已安装 plugins/conversation-memory/', fs.existsSync(path.join(appDir, 'plugins', 'conversation-memory', 'index.js')));
if (!fs.existsSync(modDir)) process.exit(1);
const mods = fs.readdirSync(modDir).filter((f) => f.endsWith('.js'));
check('16 个模块 + bridge 都在', mods.length >= 17, `${mods.length} 个`);
check('CLI 脚本已装（consolidate/search/forget）',
  ['consolidate.mjs', 'search.mjs', 'forget.mjs'].every((f) => fs.existsSync(path.join(appDir, 'plugins', 'conversation-memory', 'scripts', f))));

/* ── ① 用本工程格式（裸数组）跑闭环 ── */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-cm-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
{
  fs.mkdirSync(path.join(tmp, 'messages'), { recursive: true });
  const now = Date.now();
  const msgs = [];
  for (let i = 0; i < 30; i++) {
    msgs.push({
      id: i + 1, mid: 1000 + i, ts: now - (30 - i) * 60000,
      senderId: '3292181367', senderName: '小柚',
      text: i % 5 === 0 ? '周六一起去吃火锅吧，就那家新开的' : (i % 5 === 1 ? '好耶，那我订位子' : '今天猫猫又拆家了'),
      self: i % 3 === 0, read: true, reply: null, media: []
    });
  }
  // ⚠️ 本工程格式：裸数组（不是 {messages:[...]}）
  fs.writeFileSync(path.join(tmp, 'messages', 'group_1073975400.json'), JSON.stringify(msgs), 'utf8');

  const bridge = await import(pathToFileURL(path.join(modDir, 'bridge.js')).href);
  const r = bridge.consolidateNow({ force: true });
  check('巩固：从裸数组存档里读出了内容', r.added > 0 && r.stats.chunks > 0, `added=${r.added} chunks=${r.stats.chunks}`);

  const hits = bridge.searchMemory('火锅 订位子', { limit: 5, maxSnippets: 3 });
  check('检索：命中刚巩固的对话', hits.length > 0, `hits=${hits.length}`);
  const text = (hits[0]?.snippets || []).map((s) => s.text).join(' ');
  check('检索：碎片内容对得上（含「火锅」）', /火锅|订位子/.test(text), text.slice(0, 60));

  const byChat = bridge.searchMemory('火锅', { chatKey: 'group:1073975400', limit: 3 });
  check('检索：可按会话限定', byChat.length > 0);
  check('检索：限定不存在的会话 → 0 命中', bridge.searchMemory('火锅', { chatKey: 'group:999999999', limit: 3 }).length === 0);
}

/* ── ② 工具定义与结果结构（本工程约定 {content: string}） ── */
{
  const bridge = await import(pathToFileURL(path.join(modDir, 'bridge.js')).href);
  const defs = bridge.getConversationMemoryTools();
  const names = defs.map((d) => d.name);
  check('工具：memory_search / memory_archive / memory_status 三个都在',
    ['memory_search', 'memory_archive', 'memory_status'].every((n) => names.includes(n)), names.join(','));
  const search = defs.find((d) => d.name === 'memory_search');
  const res = await search.execute({ chatKey: 'group:1073975400' }, { query: '火锅', limit: 3 });
  check('工具：结果结构符合本工程约定（content 是字符串）', typeof res.content === 'string' && !res.isError, JSON.stringify(res).slice(0, 80));
  check('工具：返回体是合规 JSON 且带 hits', (() => { try { const j = JSON.parse(res.content); return Array.isArray(j.hits); } catch { return false; } })());
  const miss = await search.execute({ chatKey: 'group:1073975400' }, { query: '完全不相干的词zzz', limit: 2 });
  check('工具：没命中时给人话（别编）', /没有命中/.test(miss.content), miss.content.slice(0, 40));

  const toolsSrc = fs.readFileSync(path.join(appDir, 'src', 'tools.js'), 'utf8');
  check('tools.js 已接线（import + 挂工具）',
    toolsSrc.includes('WIRE:07-conversation-memory:cm-import') && toolsSrc.includes('WIRE:07-conversation-memory:cm-tools'));
  const toolsMod = await import(pathToFileURL(path.join(appDir, 'src', 'tools.js')).href);
  const all = toolsMod.buildToolDefs().map((d) => d.name);
  check('buildToolDefs 里真的多了这三个工具', ['memory_search', 'memory_archive', 'memory_status'].every((n) => all.includes(n)), `${all.length} 个`);
  check('原有工具没丢、finish 仍不在', all.includes('hd2_wiki') && all.includes('set_member_alias') && !all.includes('finish'), `${all.length} 个`);
}

/* ── ③ 插件壳：钩子 + 路由 ── */
{
  const { PluginHost } = await import(pathToFileURL(path.join(appDir, 'src', 'plugins', 'runtime.js')).href);
  const appConfig = await import(pathToFileURL(path.join(appDir, 'src', 'config.js')).href);
  const sent = [];
  const ctx = {
    config: { get: () => appConfig.getConfig(), patch: (p) => appConfig.updateConfig(p || {}), dataDir: tmp, root: tmp },
    sender: { sendTextBatch: async (k, t) => { sent.push(t[0]); return { sent: [], failed: [] }; } },
    onebot: { selfId: '999', call: async () => ({}) },
    orchestrator: {}, memory: {}, store: {}, stickers: {}, sessions: {}, busy: new Set(),
    emit: () => {}, log: () => {}, warn: () => {}
  };
  const host = new PluginHost({ dir: path.join(appDir, 'plugins'), ctx, log: () => {} });
  await host.loadAll(null);
  const st = host.status().find((p) => p.id === 'conversation-memory');
  check('插件加载成功且无错', !!st && !st.error, JSON.stringify(st?.error || ''));
  check('注册了 message 钩子', st?.hooks?.message === 1);
  const handled = await host.dispatch('message', { chatKey: 'group:1073975400', kind: 'group', id: 1073975400, senderId: '1', senderName: '甲', selfId: '999', messageId: '1', isAtMe: false, text: '今天猫猫怎么样' });
  check('消息钩子永不吞消息（返回 false，聊天照常）', handled === false);

  const routes = host.routes.map((r) => ({ src: r.pattern.source, handler: r.handler, method: r.method }));
  for (const name of ['status', 'search', 'consolidate', 'panel']) {
    check(`注册了 ${name} 路由`, routes.some((r) => r.src.includes(`conversation-memory\\/${name}`)));
  }
  const fakeRes = () => { const o = {}; return { writeHead: (c) => { o.code = c; }, end: (b) => { o.body = String(b); }, o }; };
  const routeOf = (n) => routes.find((r) => r.src.includes(`conversation-memory\\/${n}`));
  const r1 = fakeRes();
  routeOf('status').handler({}, {}, r1);
  const stObj = JSON.parse(r1.o.body);
  check('HTTP status 返回索引状态', stObj.ok === true && stObj.memory && stObj.memory.chunks > 0, JSON.stringify(stObj.memory));
  const r2 = fakeRes();
  routeOf('search').handler({}, {}, r2, new URL('http://x/?q=' + encodeURIComponent('火锅')));
  const searchObj = JSON.parse(r2.o.body);
  check('HTTP search 返回命中与人话文本', searchObj.ok === true && searchObj.hits.length > 0 && /score=/.test(searchObj.text), (searchObj.text || '').split('\n')[0]);
  const r3 = fakeRes();
  routeOf('search').handler({}, {}, r3, new URL('http://x/'));
  check('HTTP search 缺 q → 400', r3.o.code === 400);
  const r4 = fakeRes();
  await routeOf('consolidate').handler({}, {}, r4, null, {});
  check('HTTP consolidate 可用', JSON.parse(r4.o.body).ok === true);
  const r5 = fakeRes();
  routeOf('panel').handler({}, {}, r5);
  check('面板返回 HTML', r5.o.code === 200 && /会话记忆/.test(r5.o.body) && /conversation-memory\//.test(r5.o.body), `len=${r5.o.body?.length}`);
  await host.unloadAll();
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(failed === 0 ? '\n自检通过：分层记忆已就位（本工程格式下闭环可用，工具与插件都通）。' : `\n自检失败 ${failed} 项`);
process.exit(failed === 0 ? 0 : 1);
