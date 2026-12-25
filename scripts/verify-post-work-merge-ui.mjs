// 战后合拢前端纯逻辑夹具（不依赖浏览器、不占用 3323）
// 运行：& 'D:\AgentChat-LocalBots\runtime\node.exe' scripts/verify-post-work-merge-ui.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const UI = path.resolve(HERE, '..', 'platform-ui', 'collab-studio.js');
const src = fs.readFileSync(UI, 'utf8');
assert(src.includes("groupApiJson('/post-work-merge/apply'"), 'apply 端点未接');
assert(src.includes("groupApiJson('/post-work-merge/reject'"), 'reject 端点未接');
assert(!src.includes('groupApiJson(`/post-work-merge/${action ==='), '动态旧端点未清理');
const stubEl = () => ({
  addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {},
  querySelector() { return null; }, querySelectorAll() { return []; },
  dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  style: {}, textContent: '', value: '', innerHTML: '',
});
const sandbox = {
  window: { addEventListener() {}, removeEventListener() {} },
  document: {
    readyState: 'loading', addEventListener() {}, removeEventListener() {},
    getElementById() { return null; }, querySelector() { return null; },
    querySelectorAll() { return []; }, createElement() { return stubEl(); },
    body: stubEl(),
  },
  location: { href: '', origin: '', pathname: '', search: '' },
  fetch: async () => ({ ok: false, json: async () => ({}) }),
  setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
  console,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: UI });
const t = sandbox.window.__collabPostWorkMergeTest;
assert(t, '未找到 __collabPostWorkMergeTest，前端导出缺失');

// 1) revision 取新：高 revision 心跳覆盖低 revision 成功结果
const staleReady = { revision: 2, status: 'ready', summary: 'old', files: ['a.js'], checks: {} };
const freshNeg = { revision: 3, status: 'negotiating', round: 1, summary: 'new' };
assert.equal(t.mergePostWorkMerge(staleReady, freshNeg).revision, 3);
assert.equal(t.mergePostWorkMerge(staleReady, freshNeg).status, 'negotiating');

// 2) 同 revision 状态/轮数取新，旧心跳不能回覆盖
const neg1 = { revision: 4, status: 'negotiating', round: 1 };
const neg2 = { revision: 4, status: 'negotiating', round: 2 };
assert.equal(t.mergePostWorkMerge(neg1, neg2).round, 2);
assert.equal(t.mergePostWorkMerge(neg2, neg1).round, 2);
const human = { revision: 4, status: 'needs_human', round: 2 };
assert.equal(t.mergePostWorkMerge(neg2, human).status, 'needs_human');

// 3) 字段别名：files/changedFiles、checks/verification、round 别名
const aliased = {
  revision: 5,
  status: 'ready',
  changedFiles: ['src/a.js', { path: 'src/b.js' }],
  verification: { syntax: true, tests: { ok: false, detail: '2 failed' } },
  negotiationRounds: 0,
};
assert.deepEqual(t.postMergeFiles(aliased), ['src/a.js', 'src/b.js']);
assert.equal(t.postMergeRounds(aliased), 0);
const checks = t.postMergeChecks(aliased);
assert.equal(checks.find((c) => c.name === 'tests').ok, false);

// 4) 零轮 ready：成功文案 + 0 轮标识 + 三个按钮
const zero = t.renderPostWorkMergeCard({
  revision: 7, status: 'ready', round: 0,
  summary: '无冲突直接合拢', files: ['src/a.js'], checks: { syntax: true },
}, { isHost: true });
assert(zero.includes('🎉 双线合并验收成果'));
assert(zero.includes('0 轮（无冲突直接合拢）'));
assert(zero.includes('data-pm-action="diff"'));
assert(zero.includes('data-pm-action="apply"'));
assert(zero.includes('data-pm-action="reject"'));
assert(zero.includes('data-pm-rev="7"'));

// 5) 两轮超限 needs_human：不显示成功文案 / 不显示三个按钮
const humanHtml = t.renderPostWorkMergeCard({
  revision: 8, status: 'needs_human', round: 2,
  files: ['src/conflict.js'], reason: '字段不一致',
  summary: '自动协商未收敛', failedChecks: ['node --check'], checks: { syntax: false },
}, { isHost: true });
assert(humanHtml.includes('待人工裁决'));
assert(humanHtml.includes('待裁决文件'));
assert(humanHtml.includes('失败检查'));
assert(!humanHtml.includes('🎉 双线合并验收成果'));
assert(!humanHtml.includes('data-pm-action="apply"'));

// 6) 协商中：显示当前轮次，房主也不显示操作按钮
const negotiating = t.renderPostWorkMergeCard({ revision: 9, status: 'negotiating', round: 1 }, { isHost: true });
assert(negotiating.includes('第 1 轮'));
assert(!negotiating.includes('data-pm-action="apply"'));

// 7) 普通成员只读：不出现房主三按钮
const guest = t.renderPostWorkMergeCard({ revision: 7, status: 'ready', round: 0 }, { isHost: false });
assert(guest.includes('仅房主可执行应用操作'));
assert(!guest.includes('data-pm-action="apply"'));

console.log('post-work-merge UI fixtures: PASS');
