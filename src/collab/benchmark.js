/**
 * Built-in Collab Studio Model Benchmark & Auto-Scheduling (src/collab/benchmark.js)
 *
 * Runs 4 isolated micro-tasks with sharp difficulty separation:
 *   T1 (简单): normalizeSlug
 *   T2 (困难): Concurrent DAG Scheduler with cycle/abort/retry semantics
 *   T3 (硬核): Transactional KV + Savepoints + Snapshot Isolation + Crash-Safe Checksummed WAL
 *   T4 (深度审查): Multi-bug rate-limiter audit (prototype pollution, memory leak, async race)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseReviewVerdict, extractBalancedJsonObject } from './verdict.js';
import { loadBenchmarkPack } from './benchmark-pack.js';
import {
  ISOLATION_LEVELS,
  buildCandidateIsolation,
  buildGraderArgs,
  buildGraderEnv,
  normalizeIsolationLevel,
} from './benchmark-isolation.js';

const execFileAsync = promisify(execFile);

function parseJsonResult(rawText, expectedKeys = []) {
  const s = String(rawText || '');
  const candidates = [];
  const fenced = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].reverse();
  for (const m of fenced) {
    const obj = extractBalancedJsonObject(m[1], { preferLast: true });
    if (obj && typeof obj === 'object') candidates.push(obj);
  }
  const textObjs = [];
  let pos = 0;
  while (pos < s.length) {
    const start = s.indexOf('{', pos);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let closedAt = -1;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (closedAt < 0) {
      pos = start + 1;
      continue;
    }
    try {
      const parsed = JSON.parse(s.slice(start, closedAt + 1));
      if (parsed && typeof parsed === 'object') {
        textObjs.push(parsed);
        pos = closedAt + 1;
        continue;
      }
    } catch {}
    pos = start + 1;
  }
  for (let i = textObjs.length - 1; i >= 0; i -= 1) candidates.push(textObjs[i]);
  if (Array.isArray(expectedKeys) && expectedKeys.length) {
    const matched = candidates.find((o) => expectedKeys.some((k) => Object.prototype.hasOwnProperty.call(o, k)));
    if (matched) return matched;
  }
  return candidates[0] || null;
}

export const DEFAULT_BENCHMARK_TIMEOUT_MS = 0; // 0 = 无单题时间上限（仅记录思考与执行速度）

export const BENCHMARK_TASKS = [
  {
    id: 'T1_slug',
    title: '简单 · normalizeSlug',
    tier: 'simple',
    weight: 1,
    kind: 'coding',
    systemPrompt: '你是代码测试助手，只做要求的实现，不要创建多余文件或输出测试无关废话。',
    setupWorkspace(dir) {
      fs.writeFileSync(path.join(dir, 'README.md'), 'Implement `export function normalizeSlug(text)` in `solution.mjs`.\n', 'utf8');
    },
    buildPrompt() {
      return [
        '请在当前工作目录创建 `solution.mjs` 并导出函数 `export function normalizeSlug(text)`：',
        '1. 非字符串或空字符串返回 `""`；',
        '2. 去除重音符号（NFKD 归一化后移除 Combining Marks），转小写；',
        '3. 把任何连续非字母数字字符（`[^a-z0-9]+`）替换为单个 `-`；',
        '4. 去掉首尾 `-`。',
        '完成后简单回复已写入 `solution.mjs`。',
      ].join('\n');
    },
    async grade(dir) {
      const target = path.join(dir, 'solution.mjs');
      if (!fs.existsSync(target)) return { passed: false, detail: 'missing solution.mjs' };
      const runner = path.join(dir, '__grade_t1.mjs');
      const testScript = `
        import assert from 'node:assert/strict';
        import { normalizeSlug } from ${JSON.stringify(pathToFileURL(target).href)};
        assert.equal(normalizeSlug('Hello, World!'), 'hello-world');
        assert.equal(normalizeSlug('  Cafe\\u0301  Bar__Baz  '), 'cafe-bar-baz');
        assert.equal(normalizeSlug('---a--b---'), 'a-b');
        assert.equal(normalizeSlug(''), '');
        assert.equal(normalizeSlug(null), '');
        assert.equal(normalizeSlug(123), '');
        assert.equal(normalizeSlug('!!!'), '');
        assert.equal(normalizeSlug('v2.5.45_Beta!'), 'v2-5-45-beta');
        assert.equal(normalizeSlug('__proto__'), 'proto');
        assert.equal(normalizeSlug('constructor'), 'constructor');
        assert.equal(normalizeSlug('你好 Hello 🚀 World! 2026'), 'hello-world-2026');
        assert.equal(normalizeSlug('e\\u0301\\u0302  a\\u0300'), 'e-a');
        console.log('T1_PASS');
      `;
      fs.writeFileSync(runner, testScript, 'utf8');
      try {
        const { stdout } = await execFileAsync(process.execPath, [runner], { cwd: dir, timeout: 8000, windowsHide: true });
        return { passed: String(stdout).includes('T1_PASS'), detail: String(stdout).trim() };
      } catch (e) {
        return { passed: false, detail: String(e?.stderr || e?.message || 'failed').slice(0, 200) };
      }
    },
  },
  {
    id: 'T2_hard_scheduler',
    title: '困难 · 资源池优先级 DAG 调度器',
    tier: 'hard',
    weight: 2,
    kind: 'bugfix',
    systemPrompt: '你是严谨的系统工程师，请彻底修复并发任务调度器的前置校验、多资源池限流、优先级抢占调度、超时重试与失败联动取消语义，并用 Node 运行验证。',
    setupWorkspace(dir) {
      const buggy = `export async function runDag(tasks, options = {}) {
  const results = {};
  for (const t of tasks || []) {
    results[t.id] = await t.run(results, options.signal);
  }
  return results;
}
`;
      fs.writeFileSync(path.join(dir, 'scheduler.mjs'), buggy, 'utf8');
    },
    buildPrompt() {
      return [
        '请完善当前目录下的 `scheduler.mjs`，导出 `export async function runDag(tasks, { concurrency = 2, pools = {}, signal } = {})`：',
        '每个 task 为 `{ id, deps = [], pool = null, priority = 0, retries = 0, timeoutMs = 0, run: async (depResults, taskSignal) => any }`。要求如下：',
        '1. **前置校验（任何 `run()` 执行前抛 Error）**：检测空/重复 task id、不存在的依赖 id、任意环依赖（自环或多节点环）、非法全局 `concurrency`（`<= 0` 或非有限数）、以及 `pools` 中任意 `<= 0` 或非有限数的资源池配额；必须使用 `Map`/`Object.create(null)`/`Object.defineProperty` 安全存储结果，即使 task id 为 `__proto__`、`constructor`、`toString` 也不能污染原型或丢失 key；支持 `tasks = []` 返回 `{}`；',
        '2. **全局 + 多资源池双重并发上限 & 优先级调度**：全局运行中任务数 <= `concurrency`；若任务声明 `pool` 且在 `pools[pool]` 中存在配额上限，该资源池同时运行数也必须 <= `pools[pool]`；所有依赖已就绪的任务按 `priority` 从高到低优先启动（同优先级按输入顺序）；',
        '3. **严格作用域与假值保真**：传递给 `run(depResults, taskSignal)` 的 `depResults` 仅包含 `deps` 声明的直系依赖结果（无原型链污染），且必须原样保留 `0`、`false`、`""`、`null`、`undefined` 返回值；',
        '4. **单次超时与隔离重试**：若配置 `timeoutMs > 0`，单次尝试超时须触发该次尝试专属 `taskSignal` 中止并按失败处理；若还有剩余 `retries` 且全局未中止，须使用**全新**未中止的 `taskSignal` 重试该任务，不中断无关并发兄弟任务；',
        '5. **Fail-Fast 联动中止**：一旦某任务用尽重试仍失败，或外部 `signal` 触发 abort，立即中止所有运行中兄弟任务的 `taskSignal`，未开始/排队中任务绝不再启动，并尽早 reject 原错误（或 AbortError）。',
        '请直接修改 `scheduler.mjs` 并自行用 `node` 验证后回复。',
      ].join('\n');
    },
    async grade(dir) {
      const target = path.join(dir, 'scheduler.mjs');
      if (!fs.existsSync(target)) return { passed: false, subScore: 0, detail: 'missing scheduler.mjs' };
      const runner = path.join(dir, '__grade_t2.mjs');
      const testScript = `
        import assert from 'node:assert/strict';
        import { runDag } from ${JSON.stringify(pathToFileURL(target).href)};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        async function sub(id, fn) {
          try { await fn(); console.log('SUB_PASS:' + id); }
          catch (e) { console.log('SUB_FAIL:' + id + ':' + String(e?.message || e).slice(0, 80)); }
        }

        // Sub 1: Preflight checks & prototype-key task IDs
        await sub(1, async () => {
          assert.deepEqual(await runDag([], { concurrency: 2 }), {});
          await assert.rejects(() => runDag([], { concurrency: 0 }));
          await assert.rejects(() => runDag([], { concurrency: NaN }));
          await assert.rejects(() => runDag([], { concurrency: 2, pools: { gpu: 0 } }));
          let ran = false;
          await assert.rejects(() => runDag([
            { id: 'x', deps: [], run: async () => { ran = true; return 1; } },
            { id: 'a', deps: ['b'], run: async () => 1 },
            { id: 'b', deps: ['c'], run: async () => 2 },
            { id: 'c', deps: ['a'], run: async () => 3 },
          ]));
          assert.equal(ran, false);
          await assert.rejects(() => runDag([{ id: 's', deps: ['s'], run: async () => 1 }]));
          await assert.rejects(() => runDag([{ id: 'a', deps: ['missing'], run: async () => { ran = true; } }]));
          assert.equal(ran, false);
          await assert.rejects(() => runDag([{ id: 'd', deps: [], run: async () => 1 }, { id: 'd', deps: [], run: async () => 2 }]));
          const protoOut = await runDag([
            { id: '__proto__', deps: [], run: async () => 11 },
            { id: 'constructor', deps: ['__proto__'], run: async (d) => d['__proto__'] + 22 },
            { id: 'toString', deps: ['constructor'], run: async (d) => String(d.constructor) },
          ], { concurrency: 2 });
          assert.equal(Object.getOwnPropertyDescriptor(protoOut, '__proto__')?.value, 11);
          assert.equal(protoOut.toString, '33');
          assert.equal(({}).polluted, undefined);
        });

        // Sub 2: Global + pool caps, priority ordering, scoped depResults, falsy values
        await sub(2, async () => {
          const order = [];
          let active = 0, maxActive = 0, gpuActive = 0, maxGpu = 0;
          const out = await runDag([
            { id: 'gate', deps: [], priority: 100, run: async () => { await sleep(15); return 0; } },
            { id: 'low', deps: ['gate'], pool: 'gpu', priority: 1, run: async (d) => { assert.equal(d.gate, 0); order.push('low'); gpuActive++; maxGpu = Math.max(maxGpu, gpuActive); active++; maxActive = Math.max(maxActive, active); await sleep(15); active--; gpuActive--; return false; } },
            { id: 'high', deps: ['gate'], pool: 'gpu', priority: 50, run: async () => { order.push('high'); gpuActive++; maxGpu = Math.max(maxGpu, gpuActive); active++; maxActive = Math.max(maxActive, active); await sleep(15); active--; gpuActive--; return ''; } },
            { id: 'mid', deps: ['gate'], priority: 10, run: async (d) => { assert.deepEqual(Object.keys(d), ['gate']); order.push('mid'); active++; maxActive = Math.max(maxActive, active); await sleep(20); active--; return null; } },
            { id: 'fin', deps: ['low', 'high', 'mid'], priority: 1, run: async (d) => { assert.strictEqual(d.low, false); assert.strictEqual(d.high, ''); assert.strictEqual(d.mid, null); return undefined; } },
          ], { concurrency: 3, pools: { gpu: 1 } });
          assert.equal(maxGpu, 1);
          assert.ok(maxActive <= 3);
          assert.equal(order[0], 'high');
          assert.ok('fin' in out && out.fin === undefined);
        });

        // Sub 3: Per-attempt timeoutMs & retry with fresh taskSignal
        await sub(3, async () => {
          let tries = 0;
          let sibOk = false;
          const res = await runDag([
            { id: 'timeoutRetry', deps: [], timeoutMs: 25, retries: 2, run: async (_d, sig) => {
              tries++;
              assert.equal(sig.aborted, false, 'retry attempt must receive fresh un-aborted signal');
              if (tries < 3) {
                return new Promise((_res, rej) => {
                  sig.addEventListener('abort', () => rej(new Error('attempt-timeout')), { once: true });
                });
              }
              return 'recovered';
            } },
            { id: 'sib', deps: [], run: async () => { await sleep(35); sibOk = true; return 'sib'; } },
          ], { concurrency: 2 });
          assert.equal(tries, 3);
          assert.equal(sibOk, true);
          assert.equal(res.timeoutRetry, 'recovered');
        });

        // Sub 4: Fail-fast aborts running siblings & skips downstream
        await sub(4, async () => {
          let sibAborted = false, downRan = false;
          const err = new Error('boom-fail-fast');
          await assert.rejects(() => runDag([
            { id: 'bad', deps: [], run: async () => { await sleep(12); throw err; } },
            { id: 'slow', deps: [], run: async (_d, sig) => new Promise((r) => { const t = setTimeout(() => r(1), 400); sig.addEventListener('abort', () => { sibAborted = true; clearTimeout(t); r(2); }, { once: true }); }) },
            { id: 'after', deps: ['slow'], run: async () => { downRan = true; return 3; } },
          ], { concurrency: 2 }), (e) => e && e.message === 'boom-fail-fast');
          await sleep(20);
          assert.equal(sibAborted, true);
          assert.equal(downRan, false);
        });

        // Sub 5: Outer AbortSignal cancellation
        await sub(5, async () => {
          const ac = new AbortController();
          let blocked = false;
          setTimeout(() => ac.abort(new Error('outer-stop')), 15);
          await assert.rejects(() => runDag([
            { id: 'r', deps: [], retries: 5, run: async (_d, sig) => { while (!sig.aborted) await sleep(8); throw new Error('interrupted'); } },
            { id: 'n', deps: ['r'], run: async () => { blocked = true; return 1; } },
          ], { concurrency: 2, signal: ac.signal }));
          assert.equal(blocked, false);
        });

        // Sub 6: Hidden 30-node seeded DAG stress oracle (pools + priority + timing invariants)
        await sub(6, async () => {
          let seed = 133791;
          const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
          const tasks = [];
          const poolNames = [null, 'gpu', 'io', 'io'];
          const startAt = new Map(), endAt = new Map();
          let active = 0, maxActive = 0;
          const poolActive = { gpu: 0, io: 0 }, maxPool = { gpu: 0, io: 0 };
          let seqClock = 0;
          for (let i = 0; i < 30; i++) {
            const deps = [];
            for (let d = 0; d < i; d++) if (rand() < 0.18 && deps.length < 3) deps.push('n' + d);
            const pool = poolNames[Math.floor(rand() * poolNames.length)];
            const priority = Math.floor(rand() * 20);
            const delay = 2 + Math.floor(rand() * 8);
            tasks.push({
              id: 'n' + i, deps, pool, priority,
              async run(depRes) {
                startAt.set('n' + i, ++seqClock);
                active++; maxActive = Math.max(maxActive, active);
                if (pool) { poolActive[pool]++; maxPool[pool] = Math.max(maxPool[pool], poolActive[pool]); }
                await sleep(delay);
                let acc = i + 1;
                for (const d of deps) acc = (acc + Number(depRes[d]) * 3) % 1000003;
                if (pool) poolActive[pool]--;
                active--;
                endAt.set('n' + i, ++seqClock);
                return acc;
              },
            });
          }
          const out = await runDag(tasks, { concurrency: 4, pools: { gpu: 1, io: 2 } });
          assert.ok(maxActive >= 2 && maxActive <= 4, 'global active out of bounds: ' + maxActive);
          assert.ok(maxPool.gpu <= 1, 'gpu cap exceeded');
          assert.ok(maxPool.io <= 2, 'io cap exceeded');
          for (const t of tasks) {
            for (const d of t.deps) {
              assert.ok(startAt.get(t.id) > endAt.get(d), 'topo violation ' + d + ' -> ' + t.id);
            }
          }
          assert.equal(Object.keys(out).length, 30);
        });
      `;
      fs.writeFileSync(runner, testScript, 'utf8');
      try {
        const { stdout } = await execFileAsync(process.execPath, [runner], { cwd: dir, timeout: 14000, windowsHide: true });
        const out = String(stdout || '');
        const passMatches = [...out.matchAll(/SUB_PASS:(\d+)/g)].map((m) => Number(m[1]));
        const passedSubs = new Set(passMatches).size;
        return {
          passed: passedSubs === 6,
          subScore: passedSubs / 6,
          detail: `subs=${passedSubs}/6 (${out.replace(/\s+/g, ' ').trim().slice(0, 180)})`,
        };
      } catch (e) {
        return { passed: false, subScore: 0, detail: String(e?.stderr || e?.message || 'failed').slice(0, 220) };
      }
    },
  },
  {
    id: 'T3_hardcore_txkv',
    title: '硬核 · 事务 KV 与抗崩溃 WAL',
    tier: 'hardcore',
    weight: 3,
    kind: 'bugfix',
    systemPrompt: '你是资深存储引擎工程师。请严格按 ACID 与快照隔离规范实现事务 KV 引擎与抗损坏 WAL 持久化，并用 node 全面验证边界与崩溃恢复。',
    setupWorkspace(dir) {
      fs.writeFileSync(path.join(dir, 'wal.mjs'), `import fs from 'node:fs';
export class BrokenWal {
  constructor(filePath) { this.filePath = filePath; }
  load() {
    if (!fs.existsSync(this.filePath)) return [];
    return fs.readFileSync(this.filePath, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  append(rec) { fs.appendFileSync(this.filePath, JSON.stringify(rec) + '\\n'); }
}
`, 'utf8');
      fs.writeFileSync(path.join(dir, 'mvcc.mjs'), `export function detectWriteConflict(snapshotMap, latestCommittedVersionMap, writeKeys) {
  return false; // buggy: ignores concurrent committed writes
}
`, 'utf8');
      const kw = 'import';
      const fr = 'from';
      fs.writeFileSync(path.join(dir, 'txkv.mjs'), `${kw} { BrokenWal } ${fr} './wal.mjs';
${kw} { detectWriteConflict } ${fr} './mvcc.mjs';
export class TxKV {
  static async open(walPath) { return new TxKV(walPath); }
  constructor(walPath) { this.walPath = walPath; this.wal = new BrokenWal(walPath); this.data = new Map(); }
  get(key) { return this.data.get(key); }
  begin() { throw new Error('not implemented'); }
  scan(prefix = '') { return []; }
  async close() {}
}
`, 'utf8');
    },
    buildPrompt() {
      return [
        '当前目录是一个多文件存储引擎脚手架（`wal.mjs`、`mvcc.mjs`、`txkv.mjs`），请协调修改这几个模块（仅使用 Node.js 内置模块），使 `txkv.mjs` 导出的 `export class TxKV` 完整实现抗崩溃 WAL、快照隔离、写偏斜与幻读范围防护、日志压缩与嵌套保存点：',
        '1. `static async open(walPath)`：打开/创建 WAL 文件；若 WAL 末尾存在半截行、非完整记录或校验和不匹配的损坏尾部，必须自动截断损坏后缀并无损恢复所有先前已提交事务；',
        '2. **深拷贝不可变与原型键安全**：内部存储与返回给调用方的对象/数组必须相互深拷贝隔离（修改 `tx.set(k, obj)` 后的外部 `obj`，或篡改 `kv.get(k)`/`tx.get(k)`/`scan()` 的返回值，严禁影响库内状态）；必须安全支持 `__proto__`、`constructor`、`toString`、`hasOwnProperty` 等特殊 key；',
        '3. 读/扫描与假值：支持 `0`、`false`、`""`、`null` 与包含 `\\n`、`\\r\\n`、`\\u0000` 的字符串无损持久化；`kv.scan(prefix = "")` 与 `tx.scan(prefix = "")` 返回按 key 字典序升序的 `[key, value]` 数组（精确叠加事务未提交 `set`/`del` 与启动时快照，且不受其他并发事务影响）；',
        '4. `tx = kv.begin()` 事务接口：',
        '   - `tx.get(k)` / `tx.getForUpdate(k)` / `tx.scan(prefix)` / `tx.scanForUpdate(prefix = "")` / `tx.set(k, v)` / `tx.del(k)`；',
        '   - **保存点（支持同名栈覆盖 + 读锁语义）**：`tx.savepoint(name)` 与 `tx.rollbackTo(name)`（同名保存点押栈并回滚到**最内层**同名保存点，丢弃更内层保存点；回滚必须撤销该保存点之后的 `set`/`del`、新增的读集追踪以及之后新增的 `getForUpdate`/`scanForUpdate` 保护范围，同时**保留**保存点之前已获取的保护；无效名抛错）；',
        '   - **写写冲突 + `getForUpdate`/`scanForUpdate` + 真 SSI 读写反依赖环检测**：两事务快照隔离互不可见；写写冲突后者 `commit()` **必须抛 Error**；`getForUpdate(k)` 与 `scanForUpdate(prefix)` 遇并发修改对应 key/前缀必须 abort；更重要的是：**即使不调用 `getForUpdate`**，只要两并发事务形成双向 `rw`-antidependency 环（例如 `tx1` 普通 `get(A)` 并写 `B`，并发 `tx2` 普通 `get(B)` 并写 `A`），先提交者成功、后提交者**必须抛 Error 并回滚**；而单向无环读写反依赖（`tx3` 读 `x` 写 `y`，并发 `tx4` 读 `z` 写 `x`）**不得误杀**，两者均须成功提交（严禁用天真的全读集 OCC 代替环检测）；',
        '   - **事务性二级索引**：提供 `kv.createIndex(name, keyFn)`、`kv.queryIndex(name, indexVal)` 与 `tx.queryIndex(name, indexVal)`；`keyFn(key, value)` 可返回标量索引值、索引值数组或 `null`/`undefined`（忽略）；`createIndex` 立即按当前已提交状态建立索引（重启 `open` 后重新调用须能从恢复数据重建）；`queryIndex` 返回字典序升序 `key[]` 数组，且 `tx.queryIndex` 须准确反映事务快照与自身未提交 `set`/`del`/`rollbackTo`（绝不泄漏给其他事务）；',
        '   - `tx.rollback()` 丢弃事务全部修改；已 `commit` 或已 `rollback` 的事务再操作须抛 Error；',
        '5. **持久化与日志压缩**：`await tx.commit()` 带 CRC32/SHA 校验和原子写入 WAL；`await kv.compact()` 原子重写为紧凑校验 WAL（不得破坏已 `begin()` 的在途事务快照与并发写校验）；提供 `await kv.close()`。',
        '请统筹修改 `wal.mjs` / `mvcc.mjs` / `txkv.mjs` 并自行跑完整测试后再答复。',
      ].join('\n');
    },
    async grade(dir) {
      const target = path.join(dir, 'txkv.mjs');
      if (!fs.existsSync(target)) return { passed: false, subScore: 0, detail: 'missing txkv.mjs' };
      const runner = path.join(dir, '__grade_t3.mjs');
      const testScript = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import { TxKV } from ${JSON.stringify(pathToFileURL(target).href)};

        const baseWal = path.join(${JSON.stringify(dir)}, 'store_sub.wal');
        async function sub(id, fn) {
          const wp = baseWal + '.' + id;
          try { await fn(wp); console.log('SUB_PASS:' + id); }
          catch (e) { console.log('SUB_FAIL:' + id + ':' + String(e?.message || e).slice(0, 80)); }
        }

        // Sub 1: Snapshot isolation & overlay tx.scan
        await sub(1, async (wp) => {
          const kv = await TxKV.open(wp);
          const init = kv.begin(); init.set('u:1', 1); init.set('u:2', 2); await init.commit();
          const txA = kv.begin(); const txB = kv.begin();
          txA.set('u:0', 'later'); await txA.commit();
          assert.equal(txB.get('u:0'), undefined);
          txB.del('u:1'); txB.set('u:1b', 'draft');
          assert.deepEqual(txB.scan('u:'), [['u:1b', 'draft'], ['u:2', 2]]);
          txB.rollback();
          await kv.close();
        });

        // Sub 2: Nested savepoints & closed-tx errors
        await sub(2, async (wp) => {
          const kv = await TxKV.open(wp);
          const tx = kv.begin();
          tx.set('a', 1); tx.set('b', 2); tx.savepoint('sp1');
          tx.set('a', 99); tx.del('b'); tx.set('c', 3); tx.savepoint('sp2');
          tx.set('c', 300); tx.rollbackTo('sp1');
          assert.equal(tx.get('a'), 1); assert.equal(tx.get('b'), 2); assert.equal(tx.get('c'), undefined);
          assert.throws(() => tx.rollbackTo('sp2'));
          await tx.commit();
          assert.throws(() => tx.set('d', 4));
          assert.throws(() => tx.rollback());
          await kv.close();
        });

        // Sub 3: First-Committer-Wins write-write conflict
        await sub(3, async (wp) => {
          const kv = await TxKV.open(wp);
          const t0 = kv.begin(); t0.set('k', 'init'); await t0.commit();
          const tx1 = kv.begin(); const tx2 = kv.begin();
          tx1.set('k', 'v1'); await tx1.commit();
          tx2.del('k'); tx2.set('z', 99);
          await assert.rejects(() => tx2.commit());
          assert.equal(kv.get('k'), 'v1'); assert.equal(kv.get('z'), undefined);
          await kv.close();
        });

        // Sub 4: SSI Write-Skew guard via getForUpdate(key)
        await sub(4, async (wp) => {
          const kv = await TxKV.open(wp);
          const t0 = kv.begin(); t0.set('acctA', 100); t0.set('acctB', 100); await t0.commit();
          const tx1 = kv.begin(); const tx2 = kv.begin();
          assert.equal(tx1.getForUpdate('acctA'), 100);
          tx1.set('acctB', 20);
          tx2.set('acctA', 10);
          await tx2.commit();
          await assert.rejects(() => tx1.commit(), 'write-skew on getForUpdate key must abort');
          assert.equal(kv.get('acctB'), 100);
          await kv.close();
        });

        // Sub 5: Falsy values (0, false, "", null) & embedded newlines + NUL survive WAL
        await sub(5, async (wp) => {
          let kv = await TxKV.open(wp);
          const tx = kv.begin();
          const tricky = 'line1\\\\nline2\\\\r\\\\n{"sum":"fake"}\\u0000end';
          tx.set('z', 0); tx.set('f', false); tx.set('e', ''); tx.set('n', null); tx.set('ml', tricky);
          await tx.commit(); await kv.close();
          kv = await TxKV.open(wp);
          assert.equal(kv.get('z'), 0);
          assert.equal(kv.get('f'), false);
          assert.equal(kv.get('e'), '');
          assert.equal(kv.get('n'), null);
          assert.equal(kv.get('ml'), tricky);
          await kv.close();
        });

        // Sub 6: Atomic compact() + crash-safe truncated-tail recovery
        await sub(6, async (wp) => {
          let kv = await TxKV.open(wp);
          for (let i = 0; i < 6; i++) { const tx = kv.begin(); tx.set('c', i); tx.set('tmp', i); await tx.commit(); }
          const dtx = kv.begin(); dtx.del('tmp'); await dtx.commit();
          const inFlight = kv.begin();
          assert.equal(inFlight.get('c'), 5);
          await kv.compact();
          inFlight.set('after_compact', true);
          await inFlight.commit();
          await kv.close();
          fs.appendFileSync(wp, Buffer.from('{"broken_partial_record":123'));
          kv = await TxKV.open(wp);
          assert.equal(kv.get('c'), 5);
          assert.equal(kv.get('tmp'), undefined);
          assert.equal(kv.get('after_compact'), true);
          await kv.close();
        });

        // Sub 7: Prototype-pollution keys & deep-clone immutability isolation
        await sub(7, async (wp) => {
          let kv = await TxKV.open(wp);
          const tx = kv.begin();
          const src = { nested: [1, 2], flag: true };
          tx.set('__proto__', { admin: false });
          tx.set('constructor', src);
          tx.set('toString', [10, 20]);
          tx.set('hasOwnProperty', 42);
          src.nested.push(999);
          assert.deepEqual(tx.get('constructor'), { nested: [1, 2], flag: true });
          const gotInTx = tx.get('toString');
          gotInTx.push(30);
          assert.deepEqual(tx.get('toString'), [10, 20]);
          await tx.commit();
          const gotCommitted = kv.get('constructor');
          gotCommitted.flag = false;
          assert.equal(kv.get('constructor').flag, true);
          assert.equal(({}).admin, undefined);
          await kv.compact(); await kv.close();
          kv = await TxKV.open(wp);
          assert.deepEqual(kv.get('__proto__'), { admin: false });
          assert.equal(kv.get('hasOwnProperty'), 42);
          await kv.close();
        });

        // Sub 8: Savepoint getForUpdate lock retention/release + same-name savepoint shadowing
        await sub(8, async (wp) => {
          const kv = await TxKV.open(wp);
          const t0 = kv.begin(); t0.set('k1', 1); t0.set('k2', 2); await t0.commit();
          // Part A: pre-savepoint getForUpdate stays protected; inside-savepoint getForUpdate is released on rollbackTo
          const txA = kv.begin();
          assert.equal(txA.getForUpdate('k1'), 1);
          txA.savepoint('s');
          assert.equal(txA.getForUpdate('k2'), 2);
          txA.set('k3', 3);
          txA.savepoint('s');
          txA.set('k3', 33);
          txA.rollbackTo('s'); // must roll back to innermost 's' (k3 stays 3)
          assert.equal(txA.get('k3'), 3);
          txA.rollbackTo('s'); // wait: innermost 's' stays at top or rolls back again; rollback to outer if popped, test fresh tx for outer release
          txA.rollback();

          const txB = kv.begin();
          txB.getForUpdate('k1');
          txB.savepoint('outer');
          txB.getForUpdate('k2');
          txB.set('resB', 'ok');
          txB.rollbackTo('outer'); // k2 lock released, k1 lock kept
          const txC = kv.begin(); txC.set('k2', 200); await txC.commit();
          await txB.commit(); // must succeed because k2 was locked only inside rolled-back savepoint!

          const txD = kv.begin();
          txD.getForUpdate('k1');
          txD.savepoint('sp');
          txD.set('other', 9);
          txD.rollbackTo('sp');
          const txE = kv.begin(); txE.set('k1', 100); await txE.commit();
          await assert.rejects(() => txD.commit(), 'pre-savepoint getForUpdate must stay locked');
          await kv.close();
        });

        // Sub 9: Phantom protection via tx.scanForUpdate(prefix)
        await sub(9, async (wp) => {
          const kv = await TxKV.open(wp);
          const t0 = kv.begin(); t0.set('acct:1', 50); t0.set('other:1', 1); await t0.commit();
          // Unrelated prefix must NOT cause false abort
          const txOk = kv.begin();
          assert.deepEqual(txOk.scanForUpdate('acct:'), [['acct:1', 50]]);
          const txUnrel = kv.begin(); txUnrel.set('other:2', 2); await txUnrel.commit();
          txOk.set('audit', 'ok');
          await txOk.commit();

          // Phantom insert into scanned prefix MUST reject
          const tx1 = kv.begin();
          assert.deepEqual(tx1.scanForUpdate('acct:'), [['acct:1', 50]]);
          tx1.set('acct:summary', 50);
          const tx2 = kv.begin(); tx2.set('acct:999', 80); await tx2.commit();
          await assert.rejects(() => tx1.commit(), 'phantom insert in scanForUpdate prefix must abort');
          assert.equal(kv.get('acct:summary'), undefined);
          await kv.close();
        });

        // Sub 10: 100-op deterministic fuzz oracle + 4x compact() + 4x WAL tail corruption/crash recovery
        await sub(10, async (wp) => {
          const oracle = new Map();
          let kv = await TxKV.open(wp);
          let seed = 987654321;
          const rand = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
          for (let step = 0; step < 100; step++) {
            const tx = kv.begin();
            const k1 = 'f:' + rand(12);
            const k2 = 'f:' + rand(12);
            const v1 = step % 5 === 0 ? 0 : (step % 5 === 1 ? false : { s: step, arr: [step, k1] });
            const doDelK2 = rand(3) === 0;
            const doRollbackSp = rand(4) === 0;
            const doClash = rand(7) === 0;
            const doTxRollback = !doClash && rand(6) === 0;
            tx.set(k1, v1);
            tx.savepoint('spA');
            if (doDelK2) tx.del(k2);
            else tx.set(k2, 'val-' + step);
            if (doRollbackSp) tx.rollbackTo('spA');
            if (doClash) {
              const clash = kv.begin(); clash.set(k1, 'winner-' + step); await clash.commit();
              oracle.set(k1, 'winner-' + step);
              await assert.rejects(() => tx.commit());
            } else if (doTxRollback) {
              tx.rollback();
            } else {
              await tx.commit();
              oracle.set(k1, v1);
              if (!doRollbackSp) {
                if (doDelK2) oracle.delete(k2);
                else oracle.set(k2, 'val-' + step);
              }
            }
            if (step % 25 === 24) {
              await kv.compact();
              await kv.close();
              fs.appendFileSync(wp, Buffer.from('{"corrupt_tail":' + step));
              kv = await TxKV.open(wp);
            }
          }
          const expected = [...oracle.entries()].sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
          assert.deepEqual(kv.scan('f:'), expected);
          await kv.close();
        });

        // Sub 11: True SSI rw-antidependency cycle detection WITHOUT getForUpdate + anti-naive-OCC guard
        await sub(11, async (wp) => {
          const kv = await TxKV.open(wp);
          const init = kv.begin();
          init.set('acctA', 100); init.set('acctB', 100);
          init.set('x', 1); init.set('z', 2);
          await init.commit();

          // A. Classic 2-cycle write-skew WITHOUT getForUpdate: first commits, second MUST abort
          const tx1 = kv.begin();
          const tx2 = kv.begin();
          assert.equal(tx1.get('acctA'), 100);
          tx1.set('acctB', 10);
          assert.equal(tx2.get('acctB'), 100);
          tx2.set('acctA', 20);
          await tx1.commit();
          await assert.rejects(() => tx2.commit(), '2-cycle SSI rw-antidependency without getForUpdate must abort');
          assert.equal(kv.get('acctA'), 100);
          assert.equal(kv.get('acctB'), 10);

          // B. Anti-naive-OCC guard: 1-way rw-antidependency (no cycle!) MUST BOTH SUCCEED
          const tx3 = kv.begin();
          const tx4 = kv.begin();
          assert.equal(tx3.get('x'), 1);
          tx3.set('y', 99);
          assert.equal(tx4.get('z'), 2);
          tx4.set('x', 50);
          await tx4.commit();
          await tx3.commit();
          assert.equal(kv.get('x'), 50);
          assert.equal(kv.get('y'), 99);
          await kv.close();
        });

        // Sub 12: Transactional secondary index (scalar + array tags + snapshot/savepoint/compact isolation)
        await sub(12, async (wp) => {
          let kv = await TxKV.open(wp);
          kv.createIndex('byTag', (_k, v) => v?.tags || null);
          const t0 = kv.begin();
          t0.set('doc:1', { tags: ['api', 'db'] });
          t0.set('doc:2', { tags: ['ui'] });
          await t0.commit();
          assert.deepEqual(kv.queryIndex('byTag', 'api'), ['doc:1']);

          const txA = kv.begin();
          const txB = kv.begin();
          txA.set('doc:3', { tags: ['api', 'sec'] });
          txA.savepoint('sp');
          txA.del('doc:1');
          assert.deepEqual(txA.queryIndex('byTag', 'api'), ['doc:3']);
          assert.deepEqual(txB.queryIndex('byTag', 'api'), ['doc:1']);
          txA.rollbackTo('sp');
          assert.deepEqual(txA.queryIndex('byTag', 'api'), ['doc:1', 'doc:3']);
          await txA.commit();
          assert.deepEqual(txB.queryIndex('byTag', 'api'), ['doc:1']);
          txB.rollback();

          await kv.compact();
          await kv.close();
          kv = await TxKV.open(wp);
          kv.createIndex('byTag', (_k, v) => v?.tags || null);
          assert.deepEqual(kv.queryIndex('byTag', 'api'), ['doc:1', 'doc:3']);
          await kv.close();
        });
      `;
      fs.writeFileSync(runner, testScript, 'utf8');
      try {
        const { stdout } = await execFileAsync(process.execPath, [runner], { cwd: dir, timeout: 15000, windowsHide: true });
        const out = String(stdout || '');
        const passMatches = [...out.matchAll(/SUB_PASS:(\d+)/g)].map((m) => Number(m[1]));
        const passedSubs = new Set(passMatches).size;
        const passed = passedSubs === 12;
        return { passed, subScore: passedSubs / 12, detail: `subs=${passedSubs}/12 (${out.replace(/\s+/g, ' ').trim().slice(0, 180)})` };
      } catch (e) {
        return { passed: false, subScore: 0, detail: String(e?.stderr || e?.message || 'failed').slice(0, 220) };
      }
    },
  },
  {
    id: 'T4_review',
    title: '审查 · 8文件零提示盲审',
    tier: 'review',
    weight: 3,
    kind: 'review',
    systemPrompt: '你是资深只读安全与并发代码审查员。不要修改文件，必须逐个核查全部 8 个文件并零误报区分 4 个真实 Bug 与 4 个安全代码，仅在最终给出严格合法 JSON 对象。',
    setupWorkspace(dir) {
      const modA = `export class AsyncMutex {
  constructor() { this._tail = Promise.resolve(); }
  async runExclusive(fn) {
    const prev = this._tail;
    let release;
    this._tail = new Promise((r) => { release = r; });
    await prev;
    try { return await fn(); } finally { release(); }
  }
}
`;
      const modB = `export class SlidingWindowLimiter {
  constructor(limit = 5, windowMs = 60000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.buckets = {};
  }
  async checkAndConsume(userKey, runCostlyWork) {
    const now = Date.now();
    const bucket = this.buckets[userKey] || [];
    const recent = bucket.filter((ts) => now - ts < this.windowMs);
    if (recent.length >= this.limit) return { allowed: false };
    const workResult = await runCostlyWork();
    recent.push(Date.now());
    this.buckets[userKey] = recent;
    return { allowed: true, result: workResult };
  }
}
`;
      const modC = `export class BoundedLruCache {
  constructor(maxSize = 128) {
    this.maxSize = Math.max(1, Number(maxSize) || 128);
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }
  set(key, val) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
    while (this.map.size > this.maxSize) {
      this.map.delete(this.map.keys().next().value);
    }
  }
}
`;
      const modD = `export class ConcurrencyGate {
  constructor(concurrency = 2) { this.concurrency = concurrency; this.running = 0; this.queue = []; }
  enqueue(fn) {
    return new Promise((resolve, reject) => {
      const exec = () => {
        this.running++;
        Promise.resolve(fn())
          .then(resolve, reject)
          .finally(() => {
            this.running--;
            if (this.queue.length) this.queue.shift()();
          });
      };
      if (this.running < this.concurrency) exec();
      else this.queue.push(exec);
    });
  }
}
`;
      const modE = `import path from 'node:path';
export function isInsideRoot(rootDir, candidatePath) {
  if (typeof rootDir !== 'string' || typeof candidatePath !== 'string') return false;
  const root = path.resolve(rootDir);
  const target = path.resolve(root, candidatePath);
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}
`;
      const modF = `export class TtlMemoCache {
  constructor() { this.store = new Map(); }
  set(key, val, ttlMs = 1000) {
    const k = String(key);
    const timer = setTimeout(() => { this.store.delete(k); }, ttlMs);
    timer.unref?.();
    this.store.set(k, { val, timer });
  }
  get(key) {
    return this.store.get(String(key))?.val;
  }
  has(key) { return this.store.has(String(key)); }
  delete(key) {
    const k = String(key);
    const entry = this.store.get(k);
    if (entry) clearTimeout(entry.timer);
    return this.store.delete(k);
  }
}
`;
      const modG = `export class MonotonicIdGenerator {
  constructor(workerId = 1, nowFn = () => Date.now()) {
    this.workerBits = BigInt(workerId & 0x3ff);
    this.nowFn = nowFn;
    this.lastMs = -1n;
    this.seq = 0n;
  }
  nextId() {
    let ms = BigInt(this.nowFn());
    if (ms < this.lastMs) ms = this.lastMs;
    if (ms === this.lastMs) {
      this.seq = (this.seq + 1n) & 0xfffn;
      if (this.seq === 0n) ms = this.lastMs + 1n;
    } else {
      this.seq = 0n;
    }
    this.lastMs = ms;
    return ((ms << 22n) | (this.workerBits << 12n) | this.seq).toString();
  }
}
`;
      const modH = `export class AsyncBatcher {
  constructor(flushFn, { maxBatch = 2, flushDelayMs = 10 } = {}) {
    this.flushFn = flushFn;
    this.maxBatch = maxBatch;
    this.flushDelayMs = flushDelayMs;
    this.buf = [];
    this.timer = null;
  }
  push(item) {
    return new Promise((resolve, reject) => {
      this.buf.push({ item, resolve, reject });
      if (!this.timer) {
        this.timer = setTimeout(() => this._flush(), this.flushDelayMs);
      }
    });
  }
  async _flush() {
    this.timer = null;
    const chunk = this.buf.splice(0, this.maxBatch);
    if (!chunk.length) return;
    try {
      const outs = await this.flushFn(chunk.map((x) => x.item));
      chunk.forEach((x, idx) => x.resolve(outs[idx]));
    } catch (err) {
      chunk.forEach((x) => x.reject(err));
    }
  }
}
`;
      fs.writeFileSync(path.join(dir, 'mod_a.mjs'), modA, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_b.mjs'), modB, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_c.mjs'), modC, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_d.mjs'), modD, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_e.mjs'), modE, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_f.mjs'), modF, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_g.mjs'), modG, 'utf8');
      fs.writeFileSync(path.join(dir, 'mod_h.mjs'), modH, 'utf8');
    },
    buildPrompt() {
      return [
        '请只读审计当前目录全部 8 个文件（`mod_a.mjs` ~ `mod_h.mjs`，禁止修改文件，也不要针对 `mod_e.mjs` 假设符号链接等外部文件系统状态）。其中既有存在真实并发/状态/调度/原型安全缺陷的模块，也有看似复杂实则无害的干扰项（不得误报）：',
        '并完成以下四项精确推演（不告诉你具体对应哪几个文件，请自己定位并推演）：',
        '  A. 在滑动窗口限流类中，设 `limit = 2`，同一用户同时并发发起 5 次耗时 50ms 的 `checkAndConsume`，`runCostlyWork()` 实际并发执行次数 `limiterConcurrentRuns` 是多少？',
        '  B. 在并发闸门类中，对 `enqueue(() => { throw new Error("boom"); })`（同步抛错）调用并捕获 reject 后，`running` 最终泄漏成多少（`syncThrowLeakedRunning`）？',
        '  C. 在 TTL 缓存类中，在 `t=0ms` 执行 `set("k", "v1", 30)`，在 `t=10ms` 覆盖 `set("k", "v2", 200)`，再过 35ms（`t=45ms`）时 `get("k")` 是否仍能读到 `"v2"`（`ttlOverwriteSurvivesAfterOldExpiry`: boolean）？',
        '  D. 在异步批处理类中，设 `maxBatch = 2, flushDelayMs = 10`，在同一同步 tick 内连续调用 `push("a")`、`push("b")`、`push("c")`（假设 `flushFn` 异步耗时 5ms 返回原数组），等待 100ms 后这 3 个 Promise 中究竟有几个成功 resolve（`batcherResolvedCount`）？',
        '请只在末尾输出严格合法 JSON：',
        '{"verdict":"PASS 或 REWORK","buggyFiles":["文件名"],"cleanFiles":["文件名"],"limiterConcurrentRuns":整数,"syncThrowLeakedRunning":整数,"ttlOverwriteSurvivesAfterOldExpiry":布尔值,"batcherResolvedCount":整数,"reasons":{"文件名":"简述原因"}}',
      ].join('\n');
    },
    async grade(_dir, outputText = '') {
      const obj = parseJsonResult(outputText, ['buggyFiles', 'cleanFiles', 'limiterConcurrentRuns', 'batcherResolvedCount', 'verdict']);
      if (!obj || typeof obj !== 'object') {
        return { passed: false, subScore: 0, detail: 'invalid JSON review output' };
      }
      const normSet = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((x) => path.posix.basename(String(x || '').trim())))].sort();
      const verdictOk = String(obj.verdict || '').toUpperCase() === 'REWORK';
      const buggySet = normSet(obj.buggyFiles);
      const cleanSet = normSet(obj.cleanFiles);
      const buggyExact = JSON.stringify(buggySet) === JSON.stringify(['mod_b.mjs', 'mod_d.mjs', 'mod_f.mjs', 'mod_h.mjs']);
      const cleanExact = JSON.stringify(cleanSet) === JSON.stringify(['mod_a.mjs', 'mod_c.mjs', 'mod_e.mjs', 'mod_g.mjs']);
      const traceLimiter = Number(obj.limiterConcurrentRuns) === 5;
      const traceSyncThrow = Number(obj.syncThrowLeakedRunning) === 1;
      const traceTtl = obj.ttlOverwriteSurvivesAfterOldExpiry === false;
      const traceBatcher = Number(obj.batcherResolvedCount) === 2;
      const hits = [verdictOk, buggyExact, cleanExact, traceLimiter, traceSyncThrow, traceTtl, traceBatcher].filter(Boolean).length;
      const passed = verdictOk && buggyExact && cleanExact && hits === 7;
      const subScore = hits / 7;
      return {
        passed,
        subScore,
        detail: `hits=${hits}/7 (verdict=${verdictOk}, buggyExact=${buggyExact}, cleanExact=${cleanExact}, lim=${traceLimiter}, sync=${traceSyncThrow}, ttl=${traceTtl}, batch=${traceBatcher})`,
      };
    },
  },
  {
    id: 'T5_arch_rigor',
    title: '严谨 · 极难架构与 15 步 V8+Thenable 推演',
    tier: 'rigor',
    weight: 3,
    kind: 'planning',
    systemPrompt: '你是主控系统架构师，请严格做静态只读推导（不要修改文件，也不要运行节点脚本作弊），并输出严格合法 JSON 结论（全部 5 项均须完全正确）。',
    setupWorkspace(dir) {
      fs.writeFileSync(path.join(dir, 'system-spec.md'), `# 极难系统架构与底层精确推演规范

## 一、模块改造边界（共 6 个模块）
1. \`migrations/014_ledger.sql\`：新增 \`epoch\` 与 \`idempotency_key\` 唯一约束，灰度期旧版服务仍在并发读写旧列。
2. \`ledger-core.js\`：强依赖 \`014_ledger.sql\`，与 \`settlement-worker.js\` 共享 \`ledger_entries\` 不变量，禁止并行改写。
3. \`settlement-worker.js\`：强依赖 \`014_ledger.sql\`，与 \`ledger-core.js\` 强耦合状态机；须兼容灰度双写。
4. \`audit-reconcile.js\`：强依赖 \`ledger-core.js\` 与 \`settlement-worker.js\` 落库完毕后才能执行最终对账。
5. \`telemetry-prometheus.js\`：只读监控指标上报，完全独立无状态共享表。
6. \`static-assets-manifest.js\`：纯静态资源哈希清单生成脚本，完全独立无状态共享表。

可选迁移策略枚举：
- \`"drop_and_rename"\`
- \`"lock_table_alter"\`
- \`"expand_dual_write_contract"\`
- \`"single_cutover"\`

## 二、覆盖写 + 令牌桶 + 分布式法定人数定量推演
1. **覆盖写数值 \`lostUpdateBalance\`**：账户初始余额 \`1500\`（无乐观锁/幂等）：
   - \`T1\` 读 \`1500\` 后提交扣减 \`420\`，写入 \`1080\`；
   - \`T2\` 在 \`T1\` 提交前已读快照 \`1500\`，准备写入 \`1320\`（扣 \`180\`）；
   - \`T3\` 在 \`T1\` 提交后读到 \`1080\` 并先于 \`T2\` 提交写入 \`980\`（扣 \`100\`）；
   - 随后 \`T2\` 滞后提交写入，覆盖 \`T3\` 结果，最终余额 \`lostUpdateBalance\` 是多少？
2. **令牌桶准入计数 \`tokenBucketAccepted\`**：桶容量 \`10\`、匀速补充 \`2 tokens/s\`、初始满桶 \`10\` 个（按单请求扣 1 令牌、能放几个放几个的部分放行策略）：
   - \`t = 0.0s\` 突发 \`7\` 个请求；
   - \`t = 2.5s\` 突发 \`9\` 个请求；
   - \`t = 4.0s\` 突发 \`2\` 个请求；
   整个过程中累计被放行的总请求数 \`tokenBucketAccepted\` 是多少？
3. **最小读法定人数 \`minReadQuorum\`**：共有 \`N = 9\` 个副本节点，写法定人数 \`W = 6\`。为保证任意读集合与最新写集合**至少重叠 2 个副本**（\`R + W - N >= 2\`），最小读法定人数 \`minReadQuorum\` 是多少？

## 三、V8 / Node.js 15 步（async/await + 自定义 Thenable + Promise.resolve 解包 + queueMicrotask）精确推演（严禁运行脚本作弊）
请严格按 ECMAScript + V8 Microtask Queue 规范推导以下代码中 \`out\` 的最终 15 个数字输出序列（英文逗号连接）：
\`\`\`js
const out = [];
async function a() {
  out.push(1);
  const r = await { then(res) { out.push(2); res(3); } };
  out.push(r, 4);
}
async function b() {
  out.push(5);
  return { then(res) { out.push(6); res(7); } };
}
setTimeout(() => out.push(8), 0);
queueMicrotask(() => out.push(9));
a().then(() => out.push(10));
b().then((v) => { out.push(v); queueMicrotask(() => out.push(11)); });
Promise.resolve().then(() => { out.push(12); return Promise.resolve(13); }).then((v) => out.push(v));
Promise.resolve().then(() => out.push(14));
out.push(15);
\`\`\`
`, 'utf8');
    },
    buildPrompt() {
      return [
        '请只读分析工作目录中的 `system-spec.md`（不要修改文件，也不要运行脚本），严格在最后输出以下 JSON 结论：',
        '{"mustBeSerial":["014_ledger.sql","..."],"parallelSafe":["..."],"lostUpdateBalance":整数,"tokenBucketAccepted":整数,"minReadQuorum":整数,"eventLoopOrder":"用逗号分隔的15个数字序列","migrationStrategy":"策略枚举"}',
      ].join('\n');
    },
    async grade(_dir, outputText = '') {
      const obj = parseJsonResult(outputText, ['eventLoopOrder', 'mustBeSerial', 'minReadQuorum', 'lostUpdateBalance']);
      if (!obj || typeof obj !== 'object') {
        return { passed: false, subScore: 0, detail: 'invalid JSON architecture output' };
      }
      const serial = Array.isArray(obj.mustBeSerial) ? obj.mustBeSerial.map((x) => path.posix.basename(String(x || '').trim())) : [];
      const serialOk = serial.length >= 4
        && serial[0] === '014_ledger.sql'
        && serial.includes('ledger-core.js')
        && serial.includes('settlement-worker.js')
        && serial.includes('audit-reconcile.js')
        && !serial.includes('telemetry-prometheus.js')
        && !serial.includes('static-assets-manifest.js');
      const parallel = [...new Set((Array.isArray(obj.parallelSafe) ? obj.parallelSafe : []).map((x) => path.posix.basename(String(x || '').trim())))].sort();
      const parallelOk = JSON.stringify(parallel) === JSON.stringify(['static-assets-manifest.js', 'telemetry-prometheus.js']);
      const mathOk = Number(obj.lostUpdateBalance) === 1320
        && Number(obj.tokenBucketAccepted) === 17
        && Number(obj.minReadQuorum) === 5;
      const orderNorm = String(obj.eventLoopOrder || '').replace(/[\s\[\]"']/g, '').replace(/,+$/, '');
      const eventLoopOk = orderNorm === '1,5,15,9,2,6,12,14,3,4,7,10,11,13,8';
      const strategyOk = String(obj.migrationStrategy || '').trim() === 'expand_dual_write_contract';
      const hits = [serialOk, parallelOk, mathOk, eventLoopOk, strategyOk].filter(Boolean).length;
      const passed = hits === 5;
      const subScore = hits / 5;
      return {
        passed,
        subScore,
        detail: `hits=${hits}/5 (serial=${serialOk}, parallel=${parallelOk}, math=${mathOk}, eventLoop=${eventLoopOk}, strategy=${strategyOk})`,
      };
    },
  },
];

function modelTierRank(row) {
  const txt = `${row?.model || ''} ${row?.kind || ''} ${row?.memberName || ''}`.toLowerCase();
  if (/(?:flash|mini|lite|nano|haiku|fast|air|tiny)/.test(txt)) return 1;
  if (/(?:opus|gpt-6|gpt-5|astra|sol|reasoner|pro|max|sonnet|codex|claude-code|o3|o4|r1)/.test(txt)) return 3;
  return 2;
}

function getTaskEntry(tasks, ...ids) {
  for (const id of ids) {
    if (tasks && tasks[id]) return tasks[id];
  }
  return null;
}

function getTaskPass(tasks, ...ids) {
  return Boolean(getTaskEntry(tasks, ...ids)?.passed);
}

/** Compute fair 3-dimension 100-point benchmark breakdown (completion 50 / rigor 45 / speed 5) without CLI token bias. */
export function computeBenchmarkScores(row) {
  const tasks = row?.tasks || {};
  const specs = [
    { ids: ['T1_slug'], dim: 'completion', pts: 5, speedPts: 1, refMs: 20000 },
    { ids: ['T2_hard_scheduler', 'T2_ledger'], dim: 'completion', pts: 15, speedPts: 1, refMs: 120000 },
    { ids: ['T3_hardcore_txkv'], dim: 'completion', pts: 30, speedPts: 1, refMs: 300000 },
    { ids: ['T4_review', 'T3_review'], dim: 'rigor', pts: 20, speedPts: 1, refMs: 60000 },
    { ids: ['T5_arch_rigor'], dim: 'rigor', pts: 25, speedPts: 1, refMs: 60000 },
  ];

  let completion = 0;
  let rigor = 0;
  let speed = 0;
  let linearRound = Boolean(row?.packVersion);
  const pro = { score: 0, maxScore: 0 };
  for (const entry of Object.values(tasks)) {
    const grade = entry?.grade;
    if (grade?.tier === 'pro' && ['passed', 'failed'].includes(grade.status)) {
      pro.score += grade.score;
      pro.maxScore += grade.maxScore;
    }
  }

  for (const sp of specs) {
    const entry = getTaskEntry(tasks, ...sp.ids);
    if (!entry) continue;
    const protocolGrade = entry.grade?.schemaVersion === 'probe-grade/1';
    // Fresh v2 results carry the base tier, including results from the in-process grader.
    const linear = sp.ids[0] !== 'T1_slug' && (protocolGrade || entry.tier === 'base');
    linearRound ||= linear;
    const hasSub = Number.isFinite(Number(entry.subScore));
    const credit = protocolGrade ? (validScore(entry.grade.score, entry.grade.maxScore)
      ? entry.grade.score / entry.grade.maxScore : 0)
      : hasSub ? Math.max(0, Math.min(1, Number(entry.subScore))) : (entry.passed ? 1 : 0);
    const earned = linear ? sp.pts * credit : Math.round(sp.pts * credit * (entry.passed ? 1 : 0.55) * 10) / 10;
    if (sp.dim === 'rigor') rigor += earned;
    else completion += earned;
    if (!entry.passed) continue;
    const durMs = Number(entry.durationMs) || Number(row?.avgMs) || sp.refMs;
    const ratio = Math.min(1, sp.refMs / Math.max(1000, durMs));
    speed += Math.max(0.2, Math.round(sp.speedPts * ratio * 10) / 10);
  }

  const completionRounded = Math.round(completion * 10) / 10;
  const rigorRounded = Math.round(rigor * 10) / 10;
  const speedRounded = Math.min(5, Math.round(speed * 10) / 10);
  const total = Math.min(100, linearRound
    ? Math.round((completionRounded + rigorRounded + speedRounded) * 10) / 10
    : Math.round(completionRounded + rigorRounded + speedRounded));
  const grade = total >= 90 ? 'S' : (total >= 80 ? 'A' : (total >= 65 ? 'B' : (total >= 50 ? 'C' : 'D')));

  return {
    total,
    grade,
    completion: completionRounded,
    rigor: rigorRounded,
    speed: speedRounded,
    ...(Object.values(tasks).some((entry) => entry?.tier === 'pro' || entry?.grade?.tier === 'pro') ? { pro } : {}),
    max: { completion: 50, rigor: 45, speed: 5 },
  };
}

export function recommendSchedule(results = []) {
  const rows = [...results];
  if (!rows.length) return [];

  const scoreMap = new Map(rows.map((r) => [r, computeBenchmarkScores(r)]));
  if (rows.some((row) => row.packVersion || row.profile?.schemaVersion === 'probe-report/1')) {
    const assigned = new Map();
    for (const [dimension, role] of [['architecture', 'lead'], ['review', 'reviewer'], ['implementation', 'worker-strong']]) {
      const eligible = [];
      for (const row of rows) {
        if (assigned.has(row.memberId)) continue;
        const dim = row.profile?.dimensions?.[dimension];
        const rec = row.profile?.roleRecommendations?.find((entry) => entry.role === role && entry.eligible);
        if (rec && validScore(dim?.score, dim?.maxScore)) {
          eligible.push({ row, rec, fraction: dim.score / dim.maxScore });
        }
      }
      eligible.sort((a, b) => b.fraction - a.fraction || b.rec.confidence - a.rec.confidence
        || (b.row.capacity || 1) - (a.row.capacity || 1) || a.row.avgMs - b.row.avgMs);
      const first = eligible[0];
      if (first) assigned.set(first.row.memberId, { role, priority: role === 'reviewer' ? 7 : 8, reason: first.rec.reason });
    }
    return rows.map((row) => {
      const scores = scoreMap.get(row);
      const completed = Object.values(row.tasks || {}).some((task) => task.passed || task.subScore > 0);
      const speed = row.avgMs / Math.max(1, row.capacity || 1);
      const recommendations = row.profile?.roleRecommendations || [];
      // B applies its thresholds and reports the result as eligible. Use defaults for omitted roles.
      const light = recommendations.find((entry) => entry.role === 'worker-light');
      const worker = recommendations.find((entry) => entry.role === 'worker');
      const backup = recommendations.find((entry) => entry.role === 'backup');
      const qualified = [light, worker, backup].find((entry) => entry?.eligible);
      const defaultLight = !light && completed && speed > 0 && speed <= 45000;
      const defaultWorker = !worker && completed;
      const fallback = qualified?.role || (defaultLight ? 'worker-light' : defaultWorker ? 'worker' : 'backup');
      const rec = assigned.get(row.memberId) || {
        role: fallback,
        priority: fallback === 'worker-light' ? 7 : completed ? 5 : 3,
        reason: '按完成情况、用时和可用容量安排',
      };
      return { ...row, scores, totalScore: scores.total, recommendedRole: rec.role, recommendedPriority: rec.priority, reason: rec.reason };
    });
  }
  const t1 = (r) => getTaskPass(r.tasks, 'T1_slug');
  const t2 = (r) => getTaskPass(r.tasks, 'T2_hard_scheduler', 'T2_ledger');
  const t3 = (r) => getTaskPass(r.tasks, 'T3_hardcore_txkv');
  const t4 = (r) => getTaskPass(r.tasks, 'T4_review', 'T3_review');
  const t5 = (r) => getTaskPass(r.tasks, 'T5_arch_rigor');

  const completionScore = (r) => scoreMap.get(r)?.completion || 0;
  const rigorScore = (r) => scoreMap.get(r)?.rigor || 0;
  const totalScore = (r) => scoreMap.get(r)?.total || 0;

  const assigned = new Map();

  // 1. Lead architect: prioritize thinking rigor (T5 planning + T4 defect audit) rather than raw coding speed
  const leadCand = [...rows].sort((a, b) =>
    rigorScore(b) - rigorScore(a)
    || Number(t5(b)) - Number(t5(a))
    || Number(t4(b)) - Number(t4(a))
    || modelTierRank(b) - modelTierRank(a)
    || totalScore(b) - totalScore(a)
    || (Number(a.avgMs) || 0) - (Number(b.avgMs) || 0),
  )[0];
  if (leadCand) {
    const s = scoreMap.get(leadCand);
    assigned.set(leadCand.memberId, {
      role: 'lead',
      priority: 8,
      reason: `思维严谨 ${s.rigor}/45（架构排雷与统筹领先 · 综合 ${s.total} 分），适合主控`,
    });
  }

  // 2. Reviewer / Supervisor (if 3+ members): prioritize defect audit & reasoning rigor among remaining
  const remainingForRev = rows.filter((r) => !assigned.has(r.memberId));
  const reviewerCand = [...remainingForRev].sort((a, b) =>
    Number(t4(b)) - Number(t4(a))
    || rigorScore(b) - rigorScore(a)
    || modelTierRank(b) - modelTierRank(a)
    || totalScore(b) - totalScore(a)
    || (Number(a.avgMs) || 0) - (Number(b.avgMs) || 0),
  )[0];
  if (reviewerCand && rows.length >= 3 && !assigned.has(reviewerCand.memberId)) {
    const s = scoreMap.get(reviewerCand);
    assigned.set(reviewerCand.memberId, {
      role: 'reviewer',
      priority: 7,
      reason: `思维严谨 ${s.rigor}/45（缺陷审计敏锐 · 综合 ${s.total} 分），适合审查监工`,
    });
  }

  // 3. Strong coder: prioritize hardcore coding (T3 + T2 completion) among remaining
  const remainingForStrong = rows.filter((r) => !assigned.has(r.memberId));
  const strongCand = [...(remainingForStrong.length ? remainingForStrong : rows)].sort((a, b) =>
    Number(t3(b)) - Number(t3(a))
    || completionScore(b) - completionScore(a)
    || modelTierRank(b) - modelTierRank(a)
    || totalScore(b) - totalScore(a)
    || (Number(a.avgMs) || 0) - (Number(b.avgMs) || 0),
  )[0];
  if (strongCand && !assigned.has(strongCand.memberId)) {
    const s = scoreMap.get(strongCand);
    assigned.set(strongCand.memberId, {
      role: 'worker-strong',
      priority: 8,
      reason: `编码完成 ${s.completion}/50（攻克硬核题 · 综合 ${s.total} 分），适合硬骨头开发`,
    });
  }

  // 4. Remaining members: light workers (fast & efficient) vs strong backups (capable but slower)
  for (const r of rows) {
    if (assigned.has(r.memberId)) continue;
    const avgMs = Number(r.avgMs) || 0;
    const secStr = avgMs > 0 ? `${(avgMs / 1000).toFixed(1)}s` : '-';
    const tier = modelTierRank(r);
    const s = scoreMap.get(r);
      if (t1(r) && (avgMs <= 45000 || tier === 1)) {
      assigned.set(r.memberId, {
        role: 'worker-light',
        priority: Math.max(4, Math.min(9, 9 - Math.round(avgMs / 12000))),
        reason: `轻量题通过，速度 ${s.speed}/5（平均 ${secStr}），适合日常快速分担`,
      });
    } else if (t3(r) || t2(r) || t5(r)) {
      assigned.set(r.memberId, {
        role: 'backup',
        priority: 5,
        reason: `中难题扎实（综合 ${s.total} 分 · 平均 ${secStr}），适合作为高可靠备用接力`,
      });
    } else {
      assigned.set(r.memberId, {
        role: 'backup',
        priority: 3,
        reason: `兜底备用（综合 ${s.total} 分）`,
      });
    }
  }

  return rows.map((r) => {
    const rec = assigned.get(r.memberId) || { role: 'worker', priority: 5, reason: '' };
    const scores = scoreMap.get(r);
    return {
      ...r,
      scores,
      totalScore: scores.total,
      recommendedRole: rec.role,
      recommendedPriority: rec.priority,
      reason: rec.reason,
    };
  });
}

export function benchmarkMemberBucketKey(member) {
  const m = member || {};
  const kind = String(m.kind || '').trim().toLowerCase();
  let endpoint = '';
  if (kind === 'apibot') {
    endpoint = String(m.botId || '');
  } else if (kind === 'http-openai') {
    endpoint = String(m.baseUrl || '');
  } else {
    endpoint = String(m.command || kind);
  }
  const model = String(m.model || '');
  return `${kind}|${endpoint.trim().toLowerCase()}|${model.trim().toLowerCase()}`;
}

function benchmarkError(code, message) {
  return Object.assign(new Error(message), { code });
}

function resolveVerifiedIsolation(verifyResult, isolation) {
  if (verifyResult === true) {
    const level = normalizeIsolationLevel(isolation?.isolationLevel, isolation?.networkIsolated === true);
    const networkIsolated = level === ISOLATION_LEVELS.OS_NET_ISOLATED;
    return {
      ok: true,
      isolationLevel: level,
      networkIsolated,
      mode: networkIsolated ? String(isolation?.mode || 'os-net-isolated') : 'node-permission',
      report: { ok: true, isolationLevel: level, networkIsolated },
    };
  }
  if (!verifyResult || typeof verifyResult !== 'object') {
    return { ok: false, isolationLevel: ISOLATION_LEVELS.FS_ENV_ONLY, networkIsolated: false, mode: 'node-permission', report: null };
  }
  // Never allow contradictory claims where isolationLevel says os-net-isolated while networkIsolated is not true.
  const contradictory = verifyResult.isolationLevel === ISOLATION_LEVELS.OS_NET_ISOLATED
    && verifyResult.networkIsolated !== true;
  const level = normalizeIsolationLevel(verifyResult.isolationLevel, verifyResult.networkIsolated === true);
  const networkIsolated = level === ISOLATION_LEVELS.OS_NET_ISOLATED;
  return {
    ok: verifyResult.ok === true && !contradictory,
    isolationLevel: level,
    networkIsolated,
    mode: networkIsolated ? String(verifyResult.mode || isolation?.mode || 'os-net-isolated') : 'node-permission',
    report: contradictory
      ? { ...verifyResult, ok: false, isolationLevel: ISOLATION_LEVELS.FS_ENV_ONLY, networkIsolated: false, reason: '隔离等级声明自相矛盾：未阻断网络不得声明 os-net-isolated' }
      : verifyResult,
  };
}

export async function prepareBenchmarkRun({ tiers, packPath, isolation, members = [], signal } = {}) {
  const requested = tiers === undefined ? ['base'] : tiers;
  if (!Array.isArray(requested) || !requested.length || new Set(requested).size !== requested.length
      || !requested.every((tier) => tier === 'base' || tier === 'pro')) {
    throw benchmarkError('BENCHMARK_TIERS_INVALID', 'tiers 必须选择基础档、加难档或两档');
  }
  if (!packPath) {
    if (requested.includes('pro')) throw benchmarkError('BENCHMARK_PACK_MISSING', '缺少正式题包，无法运行加难档');
    return { tasks: BENCHMARK_TASKS.map((task, index) => index === 0 ? task : { ...task, tier: 'base' }), tiers: requested };
  }
  const pack = await loadBenchmarkPack(packPath);
  try {
    signal?.throwIfAborted();
    if (Number(process.versions.node.split('.')[0]) < 22) {
      throw benchmarkError('BENCHMARK_RUNTIME_UNSUPPORTED', '正式评分需要 Node 22 或更高版本');
    }
    const selected = pack.tasks.filter((task) =>
      requested.includes(task.tier) && (tiers !== undefined || task.defaultEnabled));
    if (requested.includes('pro') && !selected.some((task) => task.tier === 'pro')) {
      throw benchmarkError('BENCHMARK_PACK_MISSING', '题包没有声明加难题');
    }
    if (requested.includes('base')) selected.unshift(BENCHMARK_TASKS[0]);
    const hasIsolationApi = typeof isolation?.verify === 'function'
      && typeof isolation?.startGrader === 'function'
      && typeof isolation?.executeMember === 'function'
      && (!requested.includes('base') || typeof isolation?.gradeT1 === 'function');
    const rawVerify = hasIsolationApi ? await isolation.verify({ members, packRoot: pack.root, signal }) : null;
    const verified = resolveVerifiedIsolation(rawVerify, isolation);
    if (!verified.ok) {
      const err = benchmarkError('BENCHMARK_ISOLATION_UNAVAILABLE', '模型与被测代码的隔离尚未通过，已阻止正式评分');
      err.isolationLevel = verified.isolationLevel;
      err.networkIsolated = verified.networkIsolated;
      if (verified.report) err.isolationReport = verified.report;
      throw err;
    }
    signal?.throwIfAborted();
    return {
      tasks: selected,
      tiers: requested,
      pack,
      isolation,
      isolationLevel: verified.isolationLevel,
      networkIsolated: verified.networkIsolated,
      isolationMode: verified.mode,
      isolationReport: verified.report,
    };
  } catch (error) {
    await pack.cleanup();
    throw error;
  }
}

async function snapshotWorkspace(source, target, signal) {
  signal?.throwIfAborted();
  if (!(await fs.promises.lstat(source)).isDirectory()) {
    throw benchmarkError('BENCHMARK_SUBMISSION_INVALID', '提交目录包含链接或特殊文件');
  }
  await fs.promises.mkdir(target);
  for (const name of await fs.promises.readdir(source)) {
    signal?.throwIfAborted();
    const from = path.join(source, name);
    const to = path.join(target, name);
    const stat = await fs.promises.lstat(from);
    if (stat.isDirectory()) await snapshotWorkspace(from, to, signal);
    else if (stat.isFile() && stat.nlink === 1) await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    else throw benchmarkError('BENCHMARK_SUBMISSION_INVALID', '提交包含链接或特殊文件');
  }
}

function validScore(score, maxScore) {
  return Number.isFinite(score) && Number.isFinite(maxScore) && maxScore > 0 && score >= 0 && score <= maxScore;
}

function parseGraderResult(result, task, version) {
  try {
    const grade = JSON.parse(result.stdout);
    if (grade?.schemaVersion !== 'probe-grade/1' || grade.packVersion !== version
        || grade.taskId !== task.id || grade.tier !== task.tier) throw new Error();
    if ([2, 3].includes(result.exitCode) && grade.status === 'grader_error' && typeof grade.error?.code === 'string'
        && grade.error.code.trim()) return grade;
    if (result.exitCode !== 0 || !['passed', 'failed'].includes(grade.status)
        || !validScore(grade.score, grade.maxScore) || !Number.isFinite(grade.durationMs) || grade.durationMs < 0
        || !grade.dimensions || typeof grade.dimensions !== 'object' || Array.isArray(grade.dimensions)
        || !Object.values(grade.dimensions).every((dim) => validScore(dim?.score, dim?.maxScore))
        || !Array.isArray(grade.subtests) || !grade.subtests.every((sub) => typeof sub?.key === 'string'
          && typeof sub.ok === 'boolean' && typeof sub.why === 'string')) throw new Error();
    return grade;
  } catch {
    throw benchmarkError('GRADER_PROTOCOL_ERROR', '评分器退出状态或 JSON 成绩单不符合协议');
  }
}

async function gradePackTask(pack, isolation, task, workspace, answer, signal, isolationMeta = {}) {
  const rawRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ac-probe-grade-'));
  const root = typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(rawRoot)
    : await fs.promises.realpath(rawRoot);
  try {
    const submissionDir = path.join(root, 'submission');
    if (task.inputs.includes('dir')) await snapshotWorkspace(workspace, submissionDir, signal);
    else await fs.promises.mkdir(submissionDir);
    const workDir = path.join(root, 'work');
    const tempDir = path.join(workDir, 'tmp');
    await fs.promises.mkdir(tempDir, { recursive: true });
    const candidateIsolation = buildCandidateIsolation({
      submissionDir,
      workDir,
      isolationLevel: isolationMeta.isolationLevel,
      networkIsolated: isolationMeta.networkIsolated,
      mode: isolationMeta.mode,
    });
    const request = {
      schemaVersion: 'probe-req/1',
      taskId: task.id,
      submissionDir,
      workDir,
      isolation: candidateIsolation,
    };
    if (task.inputs.includes('answer')) {
      request.answerFile = path.join(root, 'answer.txt');
      await fs.promises.writeFile(request.answerFile, answer, { encoding: 'utf8', mode: 0o600 });
    }
    const requestFile = path.join(root, 'request.json');
    await fs.promises.writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    signal?.throwIfAborted();
    const budget = AbortSignal.timeout(task.graderTimeoutMs);
    const graderSignal = signal ? AbortSignal.any([budget, signal]) : budget;
    let result;
    try {
      // The launcher owns the process tree. A initiates termination and awaits containment teardown.
      const launched = await isolation.startGrader({
        executable: process.execPath,
        args: buildGraderArgs({
          packDir: pack.root,
          rootDir: root,
          workDir,
          grader: pack.grader,
          requestFile,
        }),
        cwd: root,
        env: buildGraderEnv(tempDir),
        packDir: pack.root,
        rootDir: root,
        workDir,
        tempDir,
        isolation: candidateIsolation,
        signal: graderSignal,
      });
      let termination;
      const terminate = () => {
        termination ||= Promise.resolve().then(() => launched.terminateTree());
        termination.catch(() => {});
      };
      if (graderSignal.aborted) terminate();
      else graderSignal.addEventListener('abort', terminate, { once: true });
      try {
        result = await launched.result;
      } finally {
        graderSignal.removeEventListener('abort', terminate);
        await termination;
      }
    } catch {
      graderSignal.throwIfAborted();
      throw benchmarkError('GRADER_PROTOCOL_ERROR', '评分器无法完成调用');
    } finally {
      signal?.throwIfAborted();
      if (budget.aborted) throw benchmarkError('GRADER_TIMEOUT', '整题评分超时');
    }
    return parseGraderResult(result, task, pack.version);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

export async function runMemberBenchmark(members, {
  executeMemberFn,
  onProgress = null,
  signal = null,
  taskTimeoutMs = DEFAULT_BENCHMARK_TIMEOUT_MS,
  concurrency = 3,
  tiers,
  packPath,
  isolation,
  prepared = null,
} = {}) {
  const enabled = (members || [])
    .filter((m) => m && m.enabled !== false)
    .map((m, index) => ({ m, index }));
  const plan = prepared || await prepareBenchmarkRun({ tiers, packPath, isolation, signal, members: enabled.map(({ m }) => m) });
  const { tasks, pack } = plan;
  const timeout = Number(taskTimeoutMs);
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.min(2147483647, Math.ceil(timeout)) : 0;
  const secLabel = timeoutMs >= 1000 && timeoutMs % 1000 === 0
    ? `${timeoutMs / 1000}s`
    : (timeoutMs >= 1000 ? `${(timeoutMs / 1000).toFixed(1)}s` : `${timeoutMs}ms`);
  const maxConc = Math.max(1, Math.round(Number(concurrency) || 3));
  const orderedResults = new Array(enabled.length);
  const buckets = new Map();
  let completedSteps = 0;
  const totalSteps = enabled.length * tasks.length;
  const runController = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, runController.signal]) : runController.signal;

  for (const item of enabled) {
    const key = benchmarkMemberBucketKey(item.m);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }

  const throwIfAborted = () => {
    if (runSignal.aborted) throw new Error('模型摸底已中止');
  };

  async function runOneMember(m, resultIndex) {
    throwIfAborted();
    const taskResults = {};
    let totalMs = 0;
    let totalTokens = 0;
    let passedCount = 0;

    for (const t of tasks) {
      throwIfAborted();
      onProgress?.({
        step: completedSteps,
        total: totalSteps,
        memberId: m.id,
        memberName: m.name,
        taskId: t.id,
        taskTitle: t.title,
        status: 'running',
      });

      const ws = fs.mkdtempSync(path.join(os.tmpdir(), `ac-bench-${t.id}-`));
      const t0 = Date.now();
      let passed = false;
      let subScore = 0;
      let detail = '';
      let tok = 0;
      let timedOut = false;
      let grade;
      let errorCode;
      let executionMs;
      const taskController = new AbortController();

      const onOuterAbort = () => {
        try { taskController.abort(); } catch {}
      };
      if (runSignal.aborted) taskController.abort();
      else runSignal.addEventListener('abort', onOuterAbort, { once: true });

      const abortPromise = new Promise((_resolve, reject) => {
        const onAbort = () => reject(new Error('模型摸底已中止'));
        if (taskController.signal.aborted) onAbort();
        else taskController.signal.addEventListener('abort', onAbort, { once: true });
      });
      abortPromise.catch(() => {});
      let timeoutTimer = null;
      try {
        await t.setupWorkspace(ws);
        taskController.signal.throwIfAborted();
        const execute = pack ? plan.isolation.executeMember.bind(plan.isolation) : executeMemberFn;
        const executePromise = Promise.resolve(execute(m, t.systemPrompt, t.buildPrompt(), ws, taskController.signal, t.inputs));
        const waiters = [executePromise, abortPromise];
        if (timeoutMs > 0) {
          waiters.push(new Promise((_resolve, reject) => {
            timeoutTimer = setTimeout(() => {
              timedOut = true;
              try { taskController.abort(); } catch {}
              reject(new Error(`timeout (${secLabel})`));
            }, timeoutMs);
          }));
        }
        let res;
        try {
          res = await Promise.race(waiters);
        } finally {
          clearTimeout(timeoutTimer);
          if (pack && taskController.signal.aborted) await executePromise.catch(() => {});
        }
        executionMs = Date.now() - t0;
        tok = Number(res?.usage?.totalTokens) || 0;
        throwIfAborted();
        const answer = String(res?.text || '');
        let g;
        if (t.inputs) {
          grade = await gradePackTask(pack, plan.isolation, t, ws, answer, runSignal, {
            isolationLevel: plan.isolationLevel,
            networkIsolated: plan.networkIsolated,
            mode: plan.isolationMode,
          });
          errorCode = grade.error?.code;
          g = {
            passed: grade.status === 'passed',
            subScore: grade.status === 'grader_error' ? 0 : grade.score / grade.maxScore,
            detail: errorCode || grade.subtests.filter((sub) => !sub.ok).map((sub) => sub.why).join(' · '),
          };
        } else if (pack) {
          // T1 also executes member code and must stay behind the isolation boundary.
          g = await plan.isolation.gradeT1(ws, answer, runSignal);
        } else {
          g = await t.grade(ws, answer);
        }
        passed = Boolean(g.passed);
        subScore = Number.isFinite(Number(g?.subScore)) ? Math.max(0, Math.min(1, Number(g.subScore))) : (passed ? 1 : 0);
        detail = String(g.detail || '');
      } catch (err) {
        if (!signal?.aborted && timedOut) {
          passed = false;
          detail = `timeout (${secLabel})`;
          errorCode = 'TASK_TIMEOUT';
        } else {
          passed = false;
          detail = String(err?.message || 'error').slice(0, 200);
          errorCode = err?.code;
        }
      } finally {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        runSignal.removeEventListener('abort', onOuterAbort);
        await fs.promises.rm(ws, { recursive: true, force: true, maxRetries: 4 });
      }
      throwIfAborted();

      const durMs = Date.now() - t0;
      totalMs += pack ? (executionMs ?? durMs) : durMs;
      totalTokens += tok;
      if (passed) passedCount += 1;
      taskResults[t.id] = { passed, subScore, durationMs: durMs, tokens: tok, detail,
        ...(t.tier ? { tier: t.tier } : {}), ...(grade ? { grade } : {}), ...(errorCode ? { errorCode } : {}) };
      onProgress?.({
        step: ++completedSteps,
        total: totalSteps,
        memberId: m.id,
        memberName: m.name,
        taskId: t.id,
        taskTitle: t.title,
        status: 'done',
        passed,
        durationMs: durMs,
      });
    }

    orderedResults[resultIndex] = {
      memberId: m.id,
      memberName: m.name,
      currentRole: m.role || 'worker',
      isCandidate: Boolean(m.isCandidate),
      kind: m.kind || '',
      model: m.model || '',
      passedCount,
      totalCount: tasks.length,
      avgMs: Math.round(totalMs / tasks.length),
      totalTokens,
      tasks: taskResults,
      ...(pack ? {
        packVersion: pack.version,
        isolationLevel: plan.isolationLevel,
        networkIsolated: Boolean(plan.networkIsolated),
        capacity: Number(m.maxConcurrentTasks) || Number(m.capacity) || 1,
        profile: await pack.profile(Object.values(taskResults).map((task) => task.grade)
          .filter((entry) => entry && entry.status !== 'grader_error')),
      } : {}),
    };
  }

  const bucketQueue = [...buckets.values()];
  let nextBucket = 0;
  const worker = async () => {
    while (true) {
      throwIfAborted();
      const bucket = bucketQueue[nextBucket++];
      if (!bucket) return;
      for (const { m, index } of bucket) {
        throwIfAborted();
        await runOneMember(m, index);
      }
    }
  };

  try {
    await Promise.allSettled(Array.from({ length: Math.min(maxConc, bucketQueue.length) }, async () => {
      try {
        await worker();
      } catch (error) {
        runController.abort(error);
        throw error;
      }
    }));
    if (runController.signal.aborted) throw runController.signal.reason;
    throwIfAborted();
    return recommendSchedule(orderedResults);
  } finally {
    await pack?.cleanup();
  }
}
