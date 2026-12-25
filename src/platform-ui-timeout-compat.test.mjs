// 旧内核登录超时报错的兼容修复验收测试
// 场景：老手机浏览器有 AbortSignal 但没有 AbortSignal.timeout，导致 authenticate/login
// 在发请求前就抛 TypeError。我们在入口 HTML <head> 里补一段兼容代码，这里加载真实入口片段
// + 真实 app.js 的 authenticate/api，模拟“无 timeout”环境跑一遍。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const ENTRY_TAG = /<script id="abort-timeout-compat">([\s\S]*?)<\/script>/;

function readHtml(relPath) {
  return fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
}
function extractEntry(html) {
  const m = html.match(ENTRY_TAG);
  assert.ok(m, '入口片段 <script id="abort-timeout-compat"> 未找到');
  return m[1];
}
function extractFunction(source, name) {
  const m = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(m, `未能在 app.js 中找到函数 ${name}`);
  return m[0];
}

// 造一个可控的 AbortController/AbortSignal 环境；withTimeout=false 模拟“老内核缺 timeout”。
function makeAbortEnv({ withTimeout }) {
  const controllers = [];
  function FakeAbortController() {
    const listeners = [];
    this.signal = {
      aborted: false,
      onabort: null,
      addEventListener(type, fn) { if (type === 'abort') listeners.push(fn); },
      removeEventListener() {},
    };
    this.abort = () => {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      try { if (typeof this.signal.onabort === 'function') this.signal.onabort(); } catch { /* 忽略 */ }
      listeners.slice().forEach((fn) => { try { fn(); } catch { /* 忽略 */ } });
    };
    controllers.push(this);
  }
  const AbortSignal = {};
  if (withTimeout) {
    AbortSignal.timeout = function () { return { __nativeSentinel: true, aborted: false }; };
  }
  return { AbortSignal, AbortController: FakeAbortController, controllers };
}

// 把入口片段放进指定环境里执行（会就地给 AbortSignal 补 timeout）。
function runEntry(env, entry) {
  const sandbox = { AbortSignal: env.AbortSignal, AbortController: env.AbortController, setTimeout, clearTimeout };
  runInNewContext(entry, sandbox);
  return sandbox;
}

// 加载真实入口 + 真实 app.js，拼出一个能跑 authenticate('login') 的沙箱。
function buildLoginSandbox() {
  const html = readHtml('../platform-ui/index.html');
  const appSource = fs.readFileSync(new URL('../platform-ui/app.js', import.meta.url), 'utf8');
  const entry = extractEntry(html);
  const apiFn = extractFunction(appSource, 'api');
  const authFn = extractFunction(appSource, 'auth');
  const authenticateFn = extractFunction(appSource, 'authenticate');

  const env = makeAbortEnv({ withTimeout: false }); // 关键：模拟没有原生 timeout 的旧内核
  const fetchCalls = [];
  const initCalls = [];
  const elements = {
    account: { value: 'alice' },
    password: { value: 'password123' },
    name: { value: '' },
    qq: { value: '' },
    'auth-submit': { disabled: false },
    'auth-status': { textContent: '' },
  };
  const sandbox = {
    AbortSignal: env.AbortSignal,
    AbortController: env.AbortController,
    setTimeout,
    clearTimeout,
    console,
    state: { token: '' },
    friendlyFetchError: (error) => (error && error.message) || '请求失败',
    localStorage: { setItem() {}, getItem() { return null; }, removeItem() {} },
    vaultUpsert() {},
    init: async (account) => { initCalls.push(account); },
    fetch: async (path, opts) => {
      fetchCalls.push({ path, opts });
      return {
        ok: true,
        status: 200,
        async json() { return { account: { id: 'u1', token: 'tok', publicId: 'p1', displayName: 'U' } }; },
      };
    },
  };
  sandbox.$ = (id) => elements[id] || { value: '', textContent: '', disabled: false };
  sandbox.show = (id, text) => { const el = elements[id]; if (el) el.textContent = text; };

  // app.js 里 authenticate 依赖其前的 `let authenticating`，这里补上同款声明。
  runInNewContext(
    `${entry}\nlet authenticating = false;\n${apiFn}\n${authFn}\n${authenticateFn}\nglobalThis.__authenticate = authenticate;`,
    sandbox,
  );
  return { sandbox, env, fetchCalls, initCalls };
}

test('模拟无 AbortSignal.timeout 的旧内核：真实 authenticate("login") 只发一次 POST /api/login 并进入 init', async () => {
  const { sandbox, fetchCalls, initCalls } = buildLoginSandbox();
  assert.equal(typeof sandbox.AbortSignal.timeout, 'function', '入口片段应给缺 timeout 的 AbortSignal 补上方法');

  await sandbox.__authenticate('login');

  assert.equal(fetchCalls.length, 1, '登录只应发一次请求');
  const call = fetchCalls[0];
  assert.equal(call.path, '/api/login');
  assert.equal(call.opts.method, 'POST');
  assert.ok(call.opts.signal, '请求应带上真实的 signal（不是 undefined）');
  assert.equal(typeof call.opts.signal.aborted, 'boolean');
  assert.deepEqual(JSON.parse(call.opts.body), { id: 'alice', password: 'password123' });

  assert.equal(initCalls.length, 1, '登录成功应进入 init(account)');
  assert.equal(initCalls[0].id, 'u1');
  assert.equal(sandbox.state.token, 'tok');
});

test('原生 AbortSignal.timeout 已存在时，入口片段不覆盖原实现', () => {
  const env = makeAbortEnv({ withTimeout: true });
  const native = env.AbortSignal.timeout;
  const entry = extractEntry(readHtml('../platform-ui/index.html'));
  runEntry(env, entry);
  assert.equal(env.AbortSignal.timeout, native, '已有原生 timeout 时必须保持引用不变');
  assert.equal(env.AbortSignal.timeout().__nativeSentinel, true);
});

test('缺失 timeout 时，兼容实现到期会 abort，且并发信号互相独立', async () => {
  const env = makeAbortEnv({ withTimeout: false });
  const entry = extractEntry(readHtml('../platform-ui/index.html'));
  assert.equal(typeof env.AbortSignal.timeout, 'undefined', '修复前应复现老内核缺少 timeout 的问题');
  runEntry(env, entry);
  assert.equal(typeof env.AbortSignal.timeout, 'function');

  const slow = env.AbortSignal.timeout(1500);
  const fast = env.AbortSignal.timeout(20);
  assert.notEqual(slow, fast, '每次调用应返回独立的 signal');
  assert.equal(slow.aborted, false);
  assert.equal(fast.aborted, false);

  await new Promise((resolve) => setTimeout(resolve, 90));

  assert.equal(fast.aborted, true, '到期的信号应被 abort');
  assert.equal(slow.aborted, false, '未到期的并发信号不受影响');
});

test('同一入口片段同样覆盖会话恢复与登录后的 /api/me、/api/social 调用', async () => {
  const env = makeAbortEnv({ withTimeout: false });
  const entry = extractEntry(readHtml('../platform-ui/index.html'));
  const appSource = fs.readFileSync(new URL('../platform-ui/app.js', import.meta.url), 'utf8');
  const apiFn = extractFunction(appSource, 'api');
  const authFn = extractFunction(appSource, 'auth');

  const fetchCalls = [];
  const sandbox = {
    AbortSignal: env.AbortSignal,
    AbortController: env.AbortController,
    setTimeout,
    clearTimeout,
    console,
    state: { token: 'restored-token' },
    friendlyFetchError: (error) => (error && error.message) || '请求失败',
    localStorage: { setItem() {}, getItem() { return null; }, removeItem() {} },
    location: { reload() {} },
    fetch: async (path, opts) => {
      fetchCalls.push({ path, opts });
      return { ok: true, status: 200, async json() { return { ok: true, user: { id: 'u1' } }; } };
    },
  };
  runInNewContext(`${entry}\n${authFn}\n${apiFn}\nglobalThis.__api = api;`, sandbox);

  const me = await sandbox.__api('/api/me', { signal: env.AbortSignal.timeout(15000) });
  const social = await sandbox.__api('/api/social', { signal: env.AbortSignal.timeout(8000) });

  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].path, '/api/me');
  assert.equal(fetchCalls[1].path, '/api/social');
  assert.ok(fetchCalls[0].opts.signal && typeof fetchCalls[0].opts.signal.aborted === 'boolean');
  assert.ok(fetchCalls[1].opts.signal && typeof fetchCalls[1].opts.signal.aborted === 'boolean');
  assert.equal(me.ok, true);
  assert.equal(social.ok, true);
});

function firstExisting(paths) {
  for (const p of paths) {
    try { return { path: p, html: readHtml(p) }; } catch { /* 试下一个 */ }
  }
  return null;
}

test('三份入口 HTML 都含入口片段，且都排在 app 业务脚本之前加载', () => {
  // 三份镜像在不同目录深度，给每份多列几个候选相对路径，命中哪个查哪个。
  const targets = [
    ['主开发源', ['../platform-ui/index.html']],
    ['UI 覆写镜像', ['../../platform/ui-override/index.html']],
    ['BugFix 镜像', ['../../../AgentChat-BugFix/platform-ui/index.html', '../../AgentChat-BugFix/platform-ui/index.html']],
  ];
  let checked = 0;
  for (const [label, paths] of targets) {
    const hit = firstExisting(paths);
    if (!hit) continue; // 当前环境没有这份镜像则跳过
    checked += 1;
    const { path: rel, html } = hit;
    assert.ok(ENTRY_TAG.test(html), `${label} ${rel} 缺少 timeout 兼容入口片段`);
    const entryAt = html.indexOf('id="abort-timeout-compat"');
    const appAt = html.indexOf('/app.min.js');
    assert.ok(entryAt >= 0, `${label} ${rel} 未找到入口片段`);
    assert.ok(appAt >= 0, `${label} ${rel} 未找到 app.min.js`);
    assert.ok(entryAt < appAt, `${label} ${rel} 的兼容片段必须在 app 业务脚本之前`);
  }
  assert.ok(checked >= 1, '至少要检查到一份入口 HTML');
});
