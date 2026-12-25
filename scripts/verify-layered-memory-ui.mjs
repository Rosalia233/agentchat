import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const file = new URL('../platform-ui/brain-network.js', import.meta.url);
const source = fs.readFileSync(file, 'utf8');
const layered = source.slice(source.indexOf('function mountLayeredMemoryView('));
new vm.Script(source, { filename: file.pathname });
assert(!layered.includes('innerHTML'), 'new panel must render only as text');
assert(!layered.includes("method: 'DELETE'"), 'new panel must not delete');
const original = fs.readFileSync('D:/deepseek/_backup-memory-pilot-20261105-001954/brain-network.js', 'utf8');
const legacyStart = 'function createApiBotBrainView(';
assert.equal(source.slice(source.indexOf(legacyStart), source.indexOf('// Cards are an index')).trim(), original.slice(original.indexOf(legacyStart)).trim(), 'legacy renderer must remain unchanged');

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.parent = null; this.ownText = ''; this.value = ''; this.attributes = {}; this.disabled = false; }
  set textContent(value) { this.ownText = String(value); this.children.forEach(child => child.parent = null); this.children = []; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  replaceChildren(...children) { this.textContent = ''; this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  get isConnected() { return this.connected || !!this.parent?.isConnected; }
}
const all = root => [root, ...root.children.flatMap(all)];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const card = (id = 'm/1', summary = '<img src=x onerror=alert(1)>') => ({ id, summary, summary_kind: 'excerpt', topic_ids: ['topic A'], source_tags: ['private:123'], status: 'hot', protected: false, retention: { H: 1, R: 0.7 }, stability_days: 2 });
const response = (cards = [card()], extra = {}) => ({ ok: true, enabled: true, mode: 'shadow', cards, total: 101, offset: 0, limit: 50, trace: { selected: [] }, shadow: { counts: { hot: 1 } }, ...extra });
function harness() {
  const body = new Element('body'); body.connected = true;
  const calls = [], tasks = new Map(); let taskId = 0;
  const env = { document: { createElement: tag => new Element(tag) }, URLSearchParams, console, window: { prompt: () => '纠正文本' }, setTimeout(fn, delay) { const id = ++taskId; tasks.set(id, { fn, delay }); return id; }, clearTimeout(id) { tasks.delete(id); } };
  env.api = async (path, options = {}) => { calls.push({ path, options }); return env.respond(path, options); };
  const context = vm.createContext(env); vm.runInContext(source, context);
  return { body, calls, tasks, env, context, nodes: () => all(body), button: label => all(body).find(el => el.tagName === 'button' && el.textContent === label), list: () => all(body).find(el => el.className === 'brain-result-list') };
}

{
  const h = harness(); h.env.respond = () => response();
  await h.context.mountApiBotBrain(h.body, { id: 'bot/x', name: '<script>' });
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/api/apibots/bot%2Fx/memory-view?offset=0&limit=50');
  assert(h.body.textContent.includes('摘录非事实')); assert(h.body.textContent.includes('影子遗忘不会实际降权')); assert(h.body.textContent.includes('未估算') === false);
  assert.equal(h.nodes().filter(el => el.tagName === 'img').length, 0);
  assert(h.body.textContent.includes('<img src=x onerror=alert(1)>'));
  const item = h.nodes().find(el => el.className === 'brain-result');
  h.env.respond = () => ({ ok: true, text: '甲'.repeat(2000), offset: 0, totalChars: 2003, hasMore: true });
  item.onclick(); await flush();
  assert.equal(h.calls.at(-1).path, '/api/apibots/bot%2Fx/memory-read/m%2F1?offset=0&limit=2000');
  h.env.respond = () => ({ ok: true, text: '末尾文', offset: 2000, totalChars: 2003, hasMore: false });
  h.button('展开下一页原文').onclick(); await flush();
  assert(h.calls.at(-1).path.endsWith('?offset=2000&limit=2000')); assert(!h.button('展开下一页原文'));
  h.env.respond = path => path.includes('memory-state') ? { ok: true } : response();
  h.button('按需（warm）').onclick(); await flush();
  assert.equal(h.calls.at(-2).options.method, 'PATCH'); assert.equal(h.calls.at(-2).options.body, '{"status":"warm"}'); assert(h.calls.at(-1).path.includes('/memory-view?'));
  h.nodes().find(el => el.className === 'brain-result').onclick(); await flush();
  const shareInput = h.nodes().find(el => el.tagName === 'input' && el.attributes['aria-label'] === '明确共享到的群号，逗号分隔');
  assert(shareInput); shareInput.value = '123,456'; h.button('保存群共享').onclick(); await flush();
  assert.equal(h.calls.at(-2).options.method, 'PATCH'); assert.equal(h.calls.at(-2).options.body, '{"shared_chat_ids":["group:123","group:456"]}');
  const search = h.nodes().find(el => el.tagName === 'input'); search.value = 'hello & world'; search.oninput();
  assert.equal([...h.tasks.values()][0].delay, 250);
  const job = [...h.tasks.values()][0]; h.tasks.clear(); job.fn(); await flush(); assert(h.calls.at(-1).path.includes('q=hello+%26+world'));
  h.env.respond = () => response([card('p2', '第二页')], { offset: 50 }); h.button('下一页').onclick(); await flush(); assert(h.calls.at(-1).path.includes('offset=50'));
}

for (const failure of [new Error('500'), new Error('网络中断'), { ok: false, error: '坏响应', enabled: false }]) {
  const h = harness(); h.env.respond = () => { if (failure instanceof Error) throw failure; return failure; };
  await h.context.mountApiBotBrain(h.body, { id: 'b' }); assert.equal(h.calls.length, 1); assert(h.body.textContent.includes('读取失败'));
}
for (const disabled of [false, '404']) {
  const h = harness(); vm.runInContext('mountApiBotBrainLegacy = async () => { globalThis.legacyCalled = true; };', h.context);
  h.env.respond = () => { if (disabled === '404') throw new Error('404'); return { ok: true, enabled: false }; };
  await h.context.mountApiBotBrain(h.body, { id: 'b' }); assert(h.context.legacyCalled);
}
for (const [trace, expected] of [
  [{ selected: [{ id: 's1', reason: 'selected reason', chars: 12 }] }, 'id：s1'],
  [{ selected: 1, matches: [{ id: 'm1', reason: 'lexical-match', chars: 22, summary_chars: 22 }] }, 'id：m1'],
  [{ selected: 3 }, '本轮召回 3 条；详细条目暂无。'],
  [{ selected: 0, matches: [] }, '尚未有实验召回记录'],
  [{ selected: [], shadow: { scope: 'owner-private-only', candidates: 3, selected: 1, legacyScopeSelectedCount: 1, legacyTotalSelectedCount: 2, overlap: 1, shadowOnlyCount: 0, shadowMs: 2.5, matches: [{ id: 'safe-id', comparison: 'also-selected-by-legacy', proposed_status: 'warm', chars: 9, score: 2, matchedTerms: ['风筝', '<img>'] }], note: '只读影子检索' } }, '主人私有范围 · 影子搜索（不进入提示词）'],  
]) {
  const h = harness();
  h.env.respond = () => response([card()], { trace });
  h.context.mountLayeredMemoryView(h.body, { id: 'trace-bot' }, response([card()], { trace }));
  assert(h.body.textContent.includes(expected), `trace rendering should include: ${expected}`);
  if (Array.isArray(trace.selected) && trace.selected.length || Array.isArray(trace.matches) && trace.matches.length) assert(h.body.textContent.includes('estimatedTokens：null（未估算）'), 'trace must not invent token estimates');
  if (trace.shadow?.matches?.[0]?.matchedTerms) {
    assert(h.body.textContent.includes('命中词：["风筝","<img>"]'), 'matched terms must be visible as escaped text');
    assert.equal(h.nodes().filter(el => el.tagName === 'img').length, 0, 'matched-term text must not become markup');
  }
}
{
  const trace = {
    mode: 'layered-recall', status: 'selected', selected: [{ id: 'memory/1', cardId: 'card/1', reason: '<img> selected by graph', chars: 120 }],
    chars: 120, estimatedTokens: null, actualInputTokens: 411,
    layered: {
      matches: [{ id: 'memory/1', cardId: 'card/1', reason: 'topic-neighbor', chars: 120, score: 0.8 }],
      excluded: [{ id: 'memory/2', cardId: 'cold/2', reason: 'char-budget-exceeded', chars: 900 }],
      budget: { unit: 'chars', limit: 600, used: 120, remaining: 480 },
    },
    expanded: [{ tool: 'memory_read', cardId: 'card/1', offset: 0, chars: 2000 }, { tool: 'memory_search', cardIds: ['cold/2', '<script>'], offset: 2000, chars: 17 }],
    modelRequests: [
      { status: 'completed', stream: true, messages: 5, inputChars: 1520, promptTokens: 321, completionTokens: 25, cachedTokens: 300 },
      { status: 'failed', stream: false, messages: 6, inputChars: 1820, promptTokens: null, completionTokens: null, cachedTokens: null },
      { status: 'completed', stream: false, messages: 7, inputChars: 1920, promptTokens: 411, completionTokens: 30, cachedTokens: 0 },
      { status: 'pending' },
    ], note: '<img onerror=boom> trace note',
  };
  const data = response([card()], { mode: 'layered-recall', trace });
  const h = harness(); h.env.respond = () => data;
  await h.context.mountApiBotBrain(h.body, { id: 'p2' });
  for (const expected of [
    '星网实际召回已启用；遗忘只影子', '已选择表示召回结果，不代表发送成功', 'status：selected', '已选择：1',
    'cardId：card/1', 'reason：<img> selected by graph', 'chars：120', 'topic-neighbor', 'cardId：cold/2', 'char-budget-exceeded',
    '字符预算（非 token 预算）', 'unit：chars · limit：600 · used：120', '"remaining":480',
    'estimatedTokens：null（不按字符推算 token）', 'actualInputTokens（最近请求 usage prompt tokens）：411',
    '原文补读（模型工具记录，非面板阅读）', 'tool：memory_read · cardId：card/1', 'cardIds：["cold/2","<script>"] · offset：2000 · chars：17',
    '各模型请求 · 真实 token（usage）', '请求 1 · status：completed · stream：true · messages：5 · inputChars：1520 · promptTokens：321 · completionTokens：25 · cachedTokens：300',
    '请求 2 · status：failed · stream：false · messages：6 · inputChars：1820 · promptTokens：null（未提供） · completionTokens：null（未提供） · cachedTokens：null（未提供）',
    'promptTokens：411 · completionTokens：30 · cachedTokens：0', 'note：<img onerror=boom> trace note',
    '请求 4 · status：pending · stream：null（未提供） · messages：null（未提供） · inputChars：null（未提供） · promptTokens：null（未提供） · completionTokens：null（未提供） · cachedTokens：null（未提供）',
  ]) assert(h.body.textContent.includes(expected), `layered trace should include: ${expected}`);
  assert(!h.body.textContent.includes('影子 H/R 元数据计数'), 'P2 must not be labeled shadow');
  assert(!h.body.textContent.includes('本轮实际输入'), 'latest request usage must not be called round totals');
  assert.equal(h.nodes().filter(el => ['img', 'script'].includes(el.tagName)).length, 0, 'all P2 trace fields must be rendered as text');
  h.env.respond = () => ({ ok: true, text: '冷记忆可找回的原文', offset: 0, totalChars: 10, hasMore: false });
  h.nodes().find(el => el.className === 'brain-result').onclick(); await flush();
  assert(h.body.textContent.includes('保护、状态和纠错写入 overlay，并影响当前分层召回的阅读视图'));
  assert(h.body.textContent.includes('冷记忆仍可精确找回，不删除原记忆'));
  for (const [label, changes] of [['保护', { protected: true }], ['纠错', { correction: '纠正文本' }], ['归档（cold）', { status: 'cold' }]]) {
    if (!h.button(label)) { h.env.respond = () => ({ ok: true, text: '原文', hasMore: false }); h.nodes().find(el => el.className === 'brain-result').onclick(); await flush(); }
    h.env.respond = path => path.includes('memory-state') ? { ok: true } : data;
    h.button(label).onclick(); await flush();
    assert.equal(h.calls.at(-2).options.method, 'PATCH'); assert.deepEqual(JSON.parse(h.calls.at(-2).options.body), changes);
    assert(h.body.textContent.includes('分层记忆阅读视图已保存')); assert(!h.body.textContent.includes('当前聊天排序未改变'));
  }
  h.env.respond = () => response([], { trace: { selected: [] }, total: 0 });
  h.button('下一页').onclick(); await flush();
  assert(h.body.textContent.includes('影子实验：')); assert(!h.body.textContent.includes('星网实际召回已启用'));
}
for (const trace of [null, { mode: 'layered-recall', status: 'idle' }, { mode: 'layered-recall', selected: [], chars: 0, actualInputTokens: 0, layered: { matches: [], excluded: [], budget: { unit: 'chars', limit: 0, used: 0 } }, expanded: [], modelRequests: [] }]) {
  const h = harness(); h.context.mountLayeredMemoryView(h.body, { id: 'empty-p2' }, response([], { mode: 'layered-recall', trace, total: 0 }));
  assert(h.body.textContent.includes('暂无已选择卡片记录'));
  assert(h.body.textContent.includes('estimatedTokens：null（不按字符推算 token）'));
  assert(h.body.textContent.includes('modelRequests：' + (trace?.modelRequests ? '[]' : 'null（未提供）')));
  assert(h.body.textContent.includes('actualInputTokens（最近请求 usage prompt tokens）：' + (trace?.actualInputTokens === 0 ? '0' : 'null（未提供）')));
  assert(!h.body.textContent.includes('promptTokens：0'), 'missing model usage must not become zero');
  if (trace?.layered) assert(h.body.textContent.includes('unit：chars · limit：0 · used：0'), 'real zero budgets must be preserved');
  else assert(h.body.textContent.includes('unit：null（未提供） · limit：null（未提供） · used：null（未提供）'));
}
{
  const h = harness();
  h.context.mountLayeredMemoryView(h.body, { id: 'prior-shadow' }, response([], { mode: 'layered-recall', trace: { mode: 'shadow', selected: 3 } }));
  assert(h.body.textContent.includes('星网实际召回已启用')); assert(h.body.textContent.includes('本轮召回 3 条；详细条目暂无。'), 'prior shadow trace remains readable after mode change');
  assert(!h.body.textContent.includes('本轮读取 · 星网实际召回'), 'historical shadow trace must not be mislabeled');
}
{
  const h = harness(); const pending = [];
  h.env.respond = () => new Promise(resolve => pending.push(resolve));
  const dispose = h.context.mountLayeredMemoryView(h.body, { id: 'b' }, response());
  const search = h.nodes().find(el => el.tagName === 'input');
  for (const value of ['old', 'new']) { search.value = value; search.oninput(); const job = [...h.tasks.values()][0]; h.tasks.clear(); job.fn(); }
  pending[1](response([card('new', '最新结果')])); await flush(); pending[0](response([card('old', '过时结果')])); await flush();
  assert(h.list().textContent.includes('最新结果')); assert(!h.list().textContent.includes('过时结果'));
  search.value = 'detached'; search.oninput(); const job = [...h.tasks.values()][0]; h.tasks.clear(); job.fn();
  h.body.connected = false; pending[2](response([card('late', '卸载结果')])); await flush(); assert(!h.body.textContent.includes('卸载结果'));
  dispose();
}
console.log('layered-memory-ui: PASS (entry/fallback/errors/XSS/paging/detail/PATCH/debounce/races/disconnect/legacy unchanged/layered-recall trace/usage/null/mode transitions)');
