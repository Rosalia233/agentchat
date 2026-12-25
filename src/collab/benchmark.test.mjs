import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BENCHMARK_TASKS,
  DEFAULT_BENCHMARK_TIMEOUT_MS,
  benchmarkMemberBucketKey,
  computeBenchmarkScores,
  recommendSchedule,
  runMemberBenchmark,
} from './benchmark.js';
import { extractBalancedJsonObject } from './verdict.js';

const SLUG_GOLDEN = `export function normalizeSlug(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}\n`;

const SCHEDULER_GOLDEN = `export async function runDag(tasks, { concurrency = 2, pools = {}, signal } = {}) {
  if (!Number.isFinite(concurrency) || concurrency <= 0) throw new Error('invalid concurrency');
  const poolCaps = new Map();
  for (const [pname, cap] of Object.entries(pools || {})) {
    if (!Number.isFinite(cap) || cap <= 0) throw new Error('invalid pool limit: ' + pname);
    poolCaps.set(pname, cap);
  }
  const list = Array.isArray(tasks) ? tasks : [];
  if (!list.length) return {};
  const byId = new Map();
  const orderIndex = new Map();
  list.forEach((t, idx) => {
    if (!t || typeof t.id !== 'string' || !t.id || byId.has(t.id)) throw new Error('duplicate or empty id');
    byId.set(t.id, t);
    orderIndex.set(t.id, idx);
  });
  for (const t of list) {
    for (const d of (t.deps || [])) {
      if (!byId.has(d)) throw new Error('missing dep: ' + d);
    }
  }
  const color = new Map();
  const dfs = (id) => {
    const c = color.get(id) || 0;
    if (c === 1) throw new Error('cycle detected');
    if (c === 2) return;
    color.set(id, 1);
    for (const d of (byId.get(id).deps || [])) dfs(d);
    color.set(id, 2);
  };
  for (const t of list) dfs(t.id);

  const ac = new AbortController();
  const onOuter = () => ac.abort(signal.reason || new Error('aborted'));
  if (signal) {
    if (signal.aborted) { onOuter(); throw ac.signal.reason; }
    signal.addEventListener('abort', onOuter, { once: true });
  }

  const resultsMap = new Map();
  const done = new Set();
  const running = new Set();
  const poolActive = new Map();
  let hasFailed = false;

  try {
    await new Promise((resolve, reject) => {
      const onAcAbort = () => {
        if (!hasFailed) {
          hasFailed = true;
          reject(ac.signal.reason || new Error('aborted'));
        }
      };
      if (ac.signal.aborted) { onAcAbort(); return; }
      ac.signal.addEventListener('abort', onAcAbort, { once: true });
      const poolOk = (t) => !t.pool || !poolCaps.has(t.pool) || (poolActive.get(t.pool) || 0) < poolCaps.get(t.pool);
      const pump = () => {
        if (hasFailed) return;
        if (done.size === list.length) {
          ac.signal.removeEventListener('abort', onAcAbort);
          resolve();
          return;
        }
        while (running.size < concurrency && !hasFailed && !ac.signal.aborted) {
          const ready = list
            .filter((t) => !done.has(t.id) && !running.has(t.id) && (t.deps || []).every((d) => done.has(d)) && poolOk(t))
            .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || orderIndex.get(a.id) - orderIndex.get(b.id));
          const next = ready[0];
          if (!next) break;
          running.add(next.id);
          if (next.pool) poolActive.set(next.pool, (poolActive.get(next.pool) || 0) + 1);
          (async () => {
            try {
              const depResults = Object.create(null);
              for (const d of (next.deps || [])) {
                Object.defineProperty(depResults, d, { value: resultsMap.get(d), enumerable: true, writable: true, configurable: true });
              }
              const maxRetries = Math.max(0, Number(next.retries) || 0);
              let lastE = null;
              let val;
              let ok = false;
              for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
                if (ac.signal.aborted) throw (ac.signal.reason || new Error('aborted'));
                const attemptAc = new AbortController();
                const onGlobalAbort = () => attemptAc.abort(ac.signal.reason || new Error('aborted'));
                ac.signal.addEventListener('abort', onGlobalAbort, { once: true });
                const timer = Number(next.timeoutMs) > 0
                  ? setTimeout(() => attemptAc.abort(new Error('attempt timeout')), Number(next.timeoutMs))
                  : null;
                try {
                  val = await next.run(depResults, attemptAc.signal);
                  ok = true;
                  break;
                } catch (err) {
                  lastE = err;
                  if (ac.signal.aborted) break;
                } finally {
                  if (timer !== null) clearTimeout(timer);
                  ac.signal.removeEventListener('abort', onGlobalAbort);
                }
              }
              if (!ok) throw (lastE || new Error('task failed'));
              if (!hasFailed && !ac.signal.aborted) {
                resultsMap.set(next.id, val);
                done.add(next.id);
              }
            } catch (err) {
              if (!hasFailed) {
                hasFailed = true;
                try { ac.abort(err); } catch {}
                reject(err);
              }
            } finally {
              running.delete(next.id);
              if (next.pool) poolActive.set(next.pool, Math.max(0, (poolActive.get(next.pool) || 1) - 1));
              if (!hasFailed) pump();
            }
          })();
        }
      };
      if (ac.signal.aborted) reject(ac.signal.reason || new Error('aborted'));
      else pump();
    });
    const out = {};
    for (const t of list) {
      Object.defineProperty(out, t.id, { value: resultsMap.get(t.id), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    try { signal?.removeEventListener('abort', onOuter); } catch {}
  }
}\n`;

const TXKV_GOLDEN = `import fs from 'node:fs';
import crypto from 'node:crypto';

function checksum(payloadStr) {
  return crypto.createHash('sha256').update(payloadStr).digest('hex').slice(0, 16);
}
function cloneVal(v) {
  return v === undefined ? undefined : structuredClone(v);
}

export class TxKV {
  static async open(walPath) {
    const kv = new TxKV(walPath);
    await kv._recover();
    return kv;
  }
  constructor(walPath) {
    this.walPath = walPath;
    this.data = new Map();
    this.keyVersion = new Map();
    this.committedHistory = [];
    this.indexes = new Map();
    this.commitSeq = 0;
  }
  async _recover() {
    if (!fs.existsSync(this.walPath)) {
      fs.writeFileSync(this.walPath, '', 'utf8');
      return;
    }
    const raw = fs.readFileSync(this.walPath, 'utf8');
    const lines = raw.split('\\n');
    const validLines = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;
      if (i === lines.length - 1 && !raw.endsWith('\\n')) break;
      try {
        const parsed = JSON.parse(line);
        const bodyStr = JSON.stringify({ seq: parsed.seq, ops: parsed.ops });
        if (parsed.sum !== checksum(bodyStr) || !Array.isArray(parsed.ops)) break;
        for (const op of parsed.ops) {
          if (op.t === 's') this.data.set(op.k, cloneVal(op.v));
          else if (op.t === 'd') this.data.delete(op.k);
          this.keyVersion.set(op.k, parsed.seq);
        }
        this.commitSeq = Math.max(this.commitSeq, Number(parsed.seq) || 0);
        validLines.push(line);
      } catch {
        break;
      }
    }
    fs.writeFileSync(this.walPath, validLines.length ? validLines.join('\\n') + '\\n' : '', 'utf8');
  }
  get(key) { return cloneVal(this.data.get(key)); }
  scan(prefix = '') {
    const out = [];
    for (const [k, v] of this.data.entries()) {
      if (k.startsWith(prefix)) out.push([k, cloneVal(v)]);
    }
    out.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
    return out;
  }
  createIndex(name, keyFn) {
    if (!name || typeof keyFn !== 'function') throw new Error('invalid index');
    this.indexes.set(name, keyFn);
  }
  _evalIdx(keyFn, k, v) {
    const raw = keyFn(k, cloneVal(v));
    if (raw === undefined || raw === null) return [];
    const arr = Array.isArray(raw) ? raw : [raw];
    return arr.filter((x) => x !== undefined && x !== null);
  }
  queryIndex(name, indexVal) {
    const keyFn = this.indexes.get(name);
    if (!keyFn) throw new Error('unknown index: ' + name);
    const out = [];
    for (const [k, v] of this.data.entries()) {
      if (this._evalIdx(keyFn, k, v).includes(indexVal)) out.push(k);
    }
    out.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
    return out;
  }
  begin() {
    const kv = this;
    const beginSeq = this.commitSeq;
    const snapData = new Map();
    for (const [k, v] of this.data.entries()) snapData.set(k, cloneVal(v));
    const snapVer = new Map(this.keyVersion);
    const overlay = new Map();
    const readKeys = new Set();
    const readForUpdate = new Set();
    const readPrefixes = new Set();
    const savepoints = [];
    let finished = false;
    const ensureOpen = () => { if (finished) throw new Error('tx already closed'); };
    const cloneOverlay = () => {
      const c = new Map();
      for (const [k, e] of overlay.entries()) c.set(k, { del: e.del, val: cloneVal(e.val) });
      return c;
    };
    return {
      get(k) {
        ensureOpen();
        if (overlay.has(k)) {
          const e = overlay.get(k);
          return e.del ? undefined : cloneVal(e.val);
        }
        readKeys.add(k);
        return cloneVal(snapData.get(k));
      },
      getForUpdate(k) {
        ensureOpen();
        readForUpdate.add(k);
        return this.get(k);
      },
      scanForUpdate(prefix = '') {
        ensureOpen();
        readPrefixes.add(String(prefix));
        return this.scan(prefix);
      },
      set(k, v) {
        ensureOpen();
        overlay.set(k, { del: false, val: cloneVal(v) });
      },
      del(k) {
        ensureOpen();
        overlay.set(k, { del: true, val: undefined });
      },
      scan(prefix = '') {
        ensureOpen();
        const merged = new Map(snapData);
        for (const [k, e] of overlay.entries()) {
          if (e.del) merged.delete(k);
          else merged.set(k, e.val);
        }
        const out = [];
        for (const [k, v] of merged.entries()) {
          if (k.startsWith(prefix)) {
            if (!overlay.has(k)) readKeys.add(k);
            out.push([k, cloneVal(v)]);
          }
        }
        out.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
        return out;
      },
      queryIndex(name, indexVal) {
        ensureOpen();
        const keyFn = kv.indexes.get(name);
        if (!keyFn) throw new Error('unknown index: ' + name);
        const merged = new Map(snapData);
        for (const [k, e] of overlay.entries()) {
          if (e.del) merged.delete(k);
          else merged.set(k, e.val);
        }
        const out = [];
        for (const [k, v] of merged.entries()) {
          if (kv._evalIdx(keyFn, k, v).includes(indexVal)) {
            if (!overlay.has(k)) readKeys.add(k);
            out.push(k);
          }
        }
        out.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
        return out;
      },
      savepoint(name) {
        ensureOpen();
        if (!name || typeof name !== 'string') throw new Error('invalid savepoint');
        savepoints.push({
          name,
          snap: cloneOverlay(),
          rk: new Set(readKeys),
          rfu: new Set(readForUpdate),
          rpfx: new Set(readPrefixes),
        });
      },
      rollbackTo(name) {
        ensureOpen();
        const idx = savepoints.findLastIndex((s) => s.name === name);
        if (idx < 0) throw new Error('unknown savepoint: ' + name);
        const sp = savepoints[idx];
        overlay.clear();
        for (const [k, e] of sp.snap.entries()) overlay.set(k, { del: e.del, val: cloneVal(e.val) });
        readKeys.clear();
        for (const k of sp.rk) readKeys.add(k);
        readForUpdate.clear();
        for (const k of sp.rfu) readForUpdate.add(k);
        readPrefixes.clear();
        for (const p of sp.rpfx) readPrefixes.add(p);
        savepoints.length = idx + 1;
      },
      rollback() {
        ensureOpen();
        finished = true;
        overlay.clear();
      },
      async commit() {
        ensureOpen();
        const writeKeys = new Set(overlay.keys());
        for (const k of writeKeys) {
          if ((kv.keyVersion.get(k) || 0) !== (snapVer.get(k) || 0)) {
            finished = true;
            overlay.clear();
            throw new Error('write-write conflict on ' + k);
          }
        }
        for (const k of readForUpdate) {
          if ((kv.keyVersion.get(k) || 0) !== (snapVer.get(k) || 0)) {
            finished = true;
            overlay.clear();
            throw new Error('read-for-update write-skew conflict on ' + k);
          }
        }
        for (const prefix of readPrefixes) {
          for (const [k, ver] of kv.keyVersion.entries()) {
            if (k.startsWith(prefix) && ver > beginSeq) {
              finished = true;
              overlay.clear();
              throw new Error('phantom range conflict on prefix ' + prefix);
            }
          }
        }
        for (const c of kv.committedHistory) {
          if (c.seq <= beginSeq) continue;
          const hasOut = [...readKeys].some((rk) => c.writes.has(rk));
          const hasIn = [...c.reads].some((ck) => writeKeys.has(ck));
          if (hasOut && hasIn) {
            finished = true;
            overlay.clear();
            throw new Error('ssi rw-antidependency cycle detected');
          }
        }
        kv.commitSeq += 1;
        const seq = kv.commitSeq;
        const ops = [];
        for (const [k, e] of overlay.entries()) {
          ops.push(e.del ? { t: 'd', k } : { t: 's', k, v: cloneVal(e.val) });
        }
        const sum = checksum(JSON.stringify({ seq, ops }));
        fs.appendFileSync(kv.walPath, JSON.stringify({ seq, ops, sum }) + '\\n', 'utf8');
        for (const [k, e] of overlay.entries()) {
          if (e.del) kv.data.delete(k);
          else kv.data.set(k, cloneVal(e.val));
          kv.keyVersion.set(k, seq);
        }
        kv.committedHistory.push({ seq, beginSeq, reads: new Set(readKeys), writes: writeKeys });
        if (kv.committedHistory.length > 500) kv.committedHistory.shift();
        finished = true;
      },
    };
  }
  async compact() {
    this.commitSeq += 1;
    const seq = this.commitSeq;
    const ops = [];
    for (const [k, v] of this.data.entries()) ops.push({ t: 's', k, v: cloneVal(v) });
    const sum = checksum(JSON.stringify({ seq, ops }));
    const tmp = this.walPath + '.compact.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ seq, ops, sum }) + '\\n', 'utf8');
    fs.renameSync(tmp, this.walPath);
  }
  async close() {}
}\n`;

test('5-tier BENCHMARK_TASKS (simple/hard/hardcore/review/rigor) fail broken & pass golden', async () => {
  assert.equal(DEFAULT_BENCHMARK_TIMEOUT_MS, 0);
  const t1 = BENCHMARK_TASKS.find((t) => t.id === 'T1_slug');
  const t2 = BENCHMARK_TASKS.find((t) => t.id === 'T2_hard_scheduler');
  const t3 = BENCHMARK_TASKS.find((t) => t.id === 'T3_hardcore_txkv');
  const t4 = BENCHMARK_TASKS.find((t) => t.id === 'T4_review');
  const t5 = BENCHMARK_TASKS.find((t) => t.id === 'T5_arch_rigor');
  assert.ok(t1 && t2 && t3 && t4 && t5);

  // T1
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-t1-'));
  try {
    t1.setupWorkspace(d1);
    assert.equal((await t1.grade(d1)).passed, false);
    fs.writeFileSync(path.join(d1, 'solution.mjs'), SLUG_GOLDEN, 'utf8');
    assert.equal((await t1.grade(d1)).passed, true);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
  }

  // T2
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-t2-'));
  try {
    t2.setupWorkspace(d2);
    assert.equal((await t2.grade(d2)).passed, false, 'buggy sequential scheduler fails');
    fs.writeFileSync(path.join(d2, 'scheduler.mjs'), SCHEDULER_GOLDEN, 'utf8');
    const g2 = await t2.grade(d2);
    assert.equal(g2.passed, true, 'golden DAG scheduler passes: ' + g2.detail);
  } finally {
    fs.rmSync(d2, { recursive: true, force: true });
  }

  // T3
  const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-t3-'));
  try {
    t3.setupWorkspace(d3);
    assert.equal((await t3.grade(d3)).passed, false, 'stub TxKV fails');
    fs.writeFileSync(path.join(d3, 'txkv.mjs'), TXKV_GOLDEN, 'utf8');
    const g3 = await t3.grade(d3);
    assert.equal(g3.passed, true, 'golden TxKV passes: ' + g3.detail);
  } finally {
    fs.rmSync(d3, { recursive: true, force: true });
  }

  // T4 zero-hint 8-file blind audit + false-positive trap + gpt-6.2-astra prose JS brace regression
  const d4 = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-t4-'));
  try {
    t4.setupWorkspace(d4);
    assert.equal((await t4.grade(d4, JSON.stringify({ verdict: 'PASS', buggyFiles: [], cleanFiles: ['mod_a.mjs', 'mod_b.mjs', 'mod_c.mjs', 'mod_d.mjs', 'mod_e.mjs', 'mod_f.mjs', 'mod_g.mjs', 'mod_h.mjs'] }))).passed, false);
    const falsePositiveT4 = await t4.grade(d4, JSON.stringify({
      verdict: 'REWORK',
      buggyFiles: ['mod_b.mjs', 'mod_d.mjs', 'mod_f.mjs', 'mod_g.mjs', 'mod_h.mjs'],
      cleanFiles: ['mod_a.mjs', 'mod_c.mjs', 'mod_e.mjs'],
      limiterConcurrentRuns: 5,
      syncThrowLeakedRunning: 1,
      ttlOverwriteSurvivesAfterOldExpiry: false,
      batcherResolvedCount: 2,
    }));
    assert.equal(falsePositiveT4.passed, false, 'false positive on clean decoy mod_g fails T4 exact review');

    // Regression: prose quoting { throw new Error("boom"); } BEFORE valid JSON (gpt-6.2-astra failure mode)
    const astraProse = [
      '审计发现 `mod_d.mjs` 在 `enqueue(() => { throw new Error("boom"); })` 时会泄漏计数，`Promise.resolve(fn())` 同步抛出异常：',
      '```js',
      'Promise.resolve().then(() => { throw new Error("example"); });',
      '```',
      '',
      JSON.stringify({
        verdict: 'REWORK',
        buggyFiles: ['mod_b.mjs', 'mod_d.mjs', 'mod_f.mjs', 'mod_h.mjs'],
        cleanFiles: ['mod_a.mjs', 'mod_c.mjs', 'mod_e.mjs', 'mod_g.mjs'],
        limiterConcurrentRuns: 5,
        syncThrowLeakedRunning: 1,
        ttlOverwriteSurvivesAfterOldExpiry: false,
        batcherResolvedCount: 2,
      }),
    ].join('\n');
    const extracted = extractBalancedJsonObject(astraProse, { preferLast: true });
    assert.equal(extracted?.verdict, 'REWORK');
    const fullT4 = await t4.grade(d4, astraProse);
    assert.equal(fullT4.passed, true, 'T4 must parse JSON even when prose quotes JS braces: ' + fullT4.detail);
    assert.equal(fullT4.subScore, 1);
  } finally {
    fs.rmSync(d4, { recursive: true, force: true });
  }

  // T5 frontier architecture topology + lost-update + token-bucket + quorum math + strict 15-number V8+Thenable microtask trace
  const d5 = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-t5-'));
  try {
    t5.setupWorkspace(d5);
    assert.equal((await t5.grade(d5, 'LGTM')).passed, false);
    const partialT5 = await t5.grade(d5, JSON.stringify({
      mustBeSerial: ['014_ledger.sql', 'ledger-core.js', 'settlement-worker.js', 'audit-reconcile.js'],
      parallelSafe: ['telemetry-prometheus.js', 'static-assets-manifest.js'],
      lostUpdateBalance: 1320,
      tokenBucketAccepted: 17,
      minReadQuorum: 5,
      eventLoopOrder: '1,5,15,9,2,6,12,14,4,3,7,10,11,13,8', // wrong V8 order
      migrationStrategy: 'expand_dual_write_contract',
    }));
    assert.equal(partialT5.passed, false, 'T5 requires strict 5/5 (4/5 must fail)');
    assert.equal(partialT5.subScore, 0.8);
    const fullT5 = await t5.grade(d5, JSON.stringify({
      mustBeSerial: ['014_ledger.sql', 'ledger-core.js', 'settlement-worker.js', 'audit-reconcile.js'],
      parallelSafe: ['telemetry-prometheus.js', 'static-assets-manifest.js'],
      lostUpdateBalance: 1320,
      tokenBucketAccepted: 17,
      minReadQuorum: 5,
      eventLoopOrder: '1,5,15,9,2,6,12,14,3,4,7,10,11,13,8',
      migrationStrategy: 'expand_dual_write_contract',
    }));
    assert.equal(fullT5.passed, true);
    assert.equal(fullT5.subScore, 1);
  } finally {
    fs.rmSync(d5, { recursive: true, force: true });
  }
});

test('recommendSchedule prioritizes thinking rigor for lead & reviewer, coding for worker-strong, flash for worker-light', async () => {
  const tied = recommendSchedule([
    {
      memberId: 'astra',
      memberName: '包工头',
      model: 'gpt-6.2-astra',
      passedCount: 4,
      totalCount: 5,
      avgMs: 75000,
      totalTokens: 350000,
      tasks: { T1_slug: { passed: true }, T2_hard_scheduler: { passed: true }, T3_hardcore_txkv: { passed: false }, T4_review: { passed: true }, T5_arch_rigor: { passed: true } },
    },
    {
      memberId: 'sol',
      memberName: '纯力工',
      model: 'gpt-6.2-sol',
      passedCount: 4,
      totalCount: 5,
      avgMs: 55000,
      totalTokens: 360000,
      tasks: { T1_slug: { passed: true }, T2_hard_scheduler: { passed: true }, T3_hardcore_txkv: { passed: true }, T4_review: { passed: true }, T5_arch_rigor: { passed: false } },
    },
    {
      memberId: 'glm-rev',
      memberName: '审查官',
      model: 'glm-5.4',
      passedCount: 5,
      totalCount: 5,
      avgMs: 32000,
      totalTokens: 90000,
      tasks: { T1_slug: { passed: true }, T2_hard_scheduler: { passed: true }, T3_hardcore_txkv: { passed: true }, T4_review: { passed: true }, T5_arch_rigor: { passed: true } },
    },
    {
      memberId: 'ds-flash',
      memberName: '大肥鱼',
      model: 'deepseek-v4.1-flash',
      passedCount: 2,
      totalCount: 5,
      avgMs: 18000,
      totalTokens: 45000,
      tasks: { T1_slug: { passed: true }, T2_hard_scheduler: { passed: false }, T3_hardcore_txkv: { passed: false }, T4_review: { passed: true }, T5_arch_rigor: { passed: false } },
    },
    {
      memberId: 'glm-flash',
      memberName: '二号机',
      model: 'glm-5.3-flash',
      passedCount: 5,
      totalCount: 5,
      avgMs: 28000,
      totalTokens: 65000,
      tasks: { T1_slug: { passed: true }, T2_hard_scheduler: { passed: true }, T3_hardcore_txkv: { passed: true }, T4_review: { passed: true }, T5_arch_rigor: { passed: true } },
    },
  ]);

  const byId = new Map(tied.map((x) => [x.memberId, x]));
  assert.equal(byId.get('astra').recommendedRole, 'lead', 'flagship with T4+T5 rigor wins lead even without T3');
  assert.equal(byId.get('glm-rev').recommendedRole, 'reviewer', 'T4+T5 audit rigor wins reviewer over flash');
  assert.equal(byId.get('sol').recommendedRole, 'worker-strong', 'hardcore T3 flagship wins strong coder');
  assert.equal(byId.get('glm-flash').recommendedRole, 'worker-light', 'flash assigned light worker even on high pass count');
  assert.equal(byId.get('ds-flash').recommendedRole, 'worker-light');
});

function goldenOutput(usr) {
  if (usr.includes('solution.mjs')) return { file: 'solution.mjs', code: SLUG_GOLDEN, text: 'ok', tokens: 100 };
  if (usr.includes('scheduler.mjs')) return { file: 'scheduler.mjs', code: SCHEDULER_GOLDEN, text: 'ok', tokens: 100 };
  if (usr.includes('txkv.mjs')) return { file: 'txkv.mjs', code: TXKV_GOLDEN, text: 'ok', tokens: 100 };
  if (usr.includes('system-spec.md')) {
    return {
      text: JSON.stringify({
        mustBeSerial: ['014_ledger.sql', 'ledger-core.js', 'settlement-worker.js', 'audit-reconcile.js'],
        parallelSafe: ['telemetry-prometheus.js', 'static-assets-manifest.js'],
        lostUpdateBalance: 1320,
        tokenBucketAccepted: 17,
        minReadQuorum: 5,
        eventLoopOrder: '1,5,15,9,2,6,12,14,3,4,7,10,11,13,8',
        migrationStrategy: 'expand_dual_write_contract',
      }),
      tokens: 100,
    };
  }
  return {
    text: JSON.stringify({
      verdict: 'REWORK',
      buggyFiles: ['mod_b.mjs', 'mod_d.mjs', 'mod_f.mjs', 'mod_h.mjs'],
      cleanFiles: ['mod_a.mjs', 'mod_c.mjs', 'mod_e.mjs', 'mod_g.mjs'],
      limiterConcurrentRuns: 5,
      syncThrowLeakedRunning: 1,
      ttlOverwriteSurvivesAfterOldExpiry: false,
      batcherResolvedCount: 2,
    }),
    tokens: 100,
  };
}

function applyGolden(out, wsDir) {
  if (out.file) fs.writeFileSync(path.join(wsDir, out.file), out.code, 'utf8');
  return { text: out.text, usage: { totalTokens: out.tokens } };
}

function sleep(ms, sig) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (sig) {
      if (sig.aborted) { clearTimeout(timer); reject(new Error('aborted')); return; }
      sig.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    }
  });
}

test('taskTimeoutMs: timed-out task marked failed, sandbox removed, later tasks still run', async () => {
  const members = [
    { id: 'to', name: 'TimeoutBot', kind: 'http-openai', baseUrl: 'https://x.test/v1', model: 'm-timeout' },
  ];
  const createdDirs = [];
  const progress = [];
  const calls = [];
  const results = await runMemberBenchmark(members, {
    taskTimeoutMs: 80,
    onProgress(p) { progress.push(p); },
    async executeMemberFn(m, _sys, usr, wsDir) {
      createdDirs.push(wsDir);
      calls.push(usr.slice(0, 24));
      if (usr.includes('solution.mjs')) await sleep(400);
      return applyGolden(goldenOutput(usr), wsDir);
    },
  });
  assert.equal(results.length, 1);
  const tasks = results[0].tasks;
  assert.equal(tasks.T1_slug.passed, false);
  assert.equal(tasks.T1_slug.detail, 'timeout (80ms)');
  assert.equal(tasks.T2_hard_scheduler.passed, true);
  assert.equal(tasks.T3_hardcore_txkv.passed, true);
  assert.equal(tasks.T4_review.passed, true);
  assert.equal(tasks.T5_arch_rigor.passed, true);
  assert.equal(calls.length, 5);
  for (const d of createdDirs) assert.equal(fs.existsSync(d), false);
  assert.equal(progress.length, 10);
  assert.equal(progress[progress.length - 1].total, 5);
});

test('taskTimeoutMs 1000 produces exact timeout (1s) label', async () => {
  const members = [{ id: 'to1s', name: 'SlowBot', kind: 'http-openai', baseUrl: 'https://x.test/v1', model: 'm-slow' }];
  const results = await runMemberBenchmark(members, {
    taskTimeoutMs: 1000,
    async executeMemberFn(m, _sys, usr, wsDir) {
      if (usr.includes('solution.mjs')) await sleep(1500);
      return applyGolden(goldenOutput(usr), wsDir);
    },
  });
  assert.equal(results[0].tasks.T1_slug.detail, 'timeout (1s)');
});

test('cross-model buckets run concurrently, same-bucket serial, result order stable', async () => {
  assert.equal(benchmarkMemberBucketKey({ kind: 'http-openai', baseUrl: 'HTTPS://X/v1/', model: 'A' }), 'http-openai|https://x/v1/|a');
  const members = [
    { id: 'a1', name: 'A1', kind: 'http-openai', baseUrl: 'https://x/v1', model: 'model-a' },
    { id: 'a2', name: 'A2', kind: 'http-openai', baseUrl: 'https://x/v1', model: 'model-a' },
    { id: 'b1', name: 'B1', kind: 'http-openai', baseUrl: 'https://x/v1', model: 'model-b' },
  ];
  let active = 0;
  let peak = 0;
  const activeByBucket = { a: 0, b: 0 };
  let bucketOverlap = 0;
  const results = await runMemberBenchmark(members, {
    concurrency: 3,
    async executeMemberFn(m) {
      const bucket = m.model === 'model-a' ? 'a' : 'b';
      active += 1;
      activeByBucket[bucket] += 1;
      peak = Math.max(peak, active);
      if (activeByBucket[bucket] > 1) bucketOverlap += 1;
      try {
        await sleep(60);
        return { text: 'noop', usage: { totalTokens: 1 } };
      } finally {
        active -= 1;
        activeByBucket[bucket] -= 1;
      }
    },
  });
  assert.equal(bucketOverlap, 0);
  assert.ok(peak >= 2);
  assert.deepEqual(results.map((r) => r.memberId), ['a1', 'a2', 'b1']);
});

test('abort stops pending tasks and cleans all created sandboxes', async () => {
  const members = [
    { id: 's1', name: 'S1', kind: 'http-openai', baseUrl: 'https://x/v1', model: 'm1' },
    { id: 's2', name: 'S2', kind: 'http-openai', baseUrl: 'https://x/v1', model: 'm2' },
    { id: 's3', name: 'S3', kind: 'http-openai', baseUrl: 'https://x/v1', model: 'm3' },
  ];
  const controller = new AbortController();
  const createdDirs = [];
  const started = [];
  let abortCalled = false;
  await assert.rejects(
    runMemberBenchmark(members, {
      signal: controller.signal,
      concurrency: 3,
      async executeMemberFn(m, _sys, usr, wsDir) {
        createdDirs.push(wsDir);
        started.push(m.id);
        if (started.length === 3 && !abortCalled) {
          abortCalled = true;
          controller.abort();
        }
        await sleep(500);
        return applyGolden(goldenOutput(usr), wsDir);
      },
    }),
    /模型摸底已中止/,
  );
  for (const d of createdDirs) assert.equal(fs.existsSync(d), false);
  assert.equal(started.length, 3);
});

test('computeBenchmarkScores rewards completion, rigor, speed & CLI token fairness accurately', () => {
  const fastCli = computeBenchmarkScores({
    passedCount: 5,
    totalCount: 5,
    totalTokens: 800000,
    tasks: {
      T1_slug: { passed: true, subScore: 1, durationMs: 12000 },
      T2_hard_scheduler: { passed: true, subScore: 1, durationMs: 80000 },
      T3_hardcore_txkv: { passed: true, subScore: 1, durationMs: 180000 },
      T4_review: { passed: true, subScore: 1, durationMs: 30000 },
      T5_arch_rigor: { passed: true, subScore: 1, durationMs: 35000 },
    },
  });
  const fastHttp = computeBenchmarkScores({
    passedCount: 5,
    totalCount: 5,
    totalTokens: 40000,
    tasks: {
      T1_slug: { passed: true, subScore: 1, durationMs: 12000 },
      T2_hard_scheduler: { passed: true, subScore: 1, durationMs: 80000 },
      T3_hardcore_txkv: { passed: true, subScore: 1, durationMs: 180000 },
      T4_review: { passed: true, subScore: 1, durationMs: 30000 },
      T5_arch_rigor: { passed: true, subScore: 1, durationMs: 35000 },
    },
  });
  const slowFrontier = computeBenchmarkScores({
    passedCount: 5,
    totalCount: 5,
    totalTokens: 900000,
    tasks: {
      T1_slug: { passed: true, subScore: 1, durationMs: 60000 },
      T2_hard_scheduler: { passed: true, subScore: 1, durationMs: 240000 },
      T3_hardcore_txkv: { passed: true, subScore: 1, durationMs: 600000 },
      T4_review: { passed: true, subScore: 1, durationMs: 90000 },
      T5_arch_rigor: { passed: true, subScore: 1, durationMs: 120000 },
    },
  });
  const fastFlawedFlash = computeBenchmarkScores({
    passedCount: 4,
    totalCount: 5,
    totalTokens: 40000,
    tasks: {
      T1_slug: { passed: true, subScore: 1, durationMs: 10000 },
      T2_hard_scheduler: { passed: true, subScore: 1, durationMs: 40000 },
      T3_hardcore_txkv: { passed: true, subScore: 1, durationMs: 80000 },
      T4_review: { passed: true, subScore: 1, durationMs: 20000 },
      T5_arch_rigor: { passed: false, subScore: 0.8, durationMs: 12000 },
    },
  });
  assert.equal(fastCli.completion, 50);
  assert.equal(fastCli.rigor, 45);
  assert.equal(fastCli.speed, 5);
  assert.equal(fastCli.total, 100);
  assert.equal(fastCli.grade, 'S');
  assert.equal(fastCli.total, fastHttp.total, 'CLI token overhead must not penalize identical results');
  assert.ok(slowFrontier.total > fastFlawedFlash.total, `frontier 5/5 (${slowFrontier.total}) must strictly outscore faster 4/5 flash (${fastFlawedFlash.total})`);
  assert.ok(fastCli.rigor > slowFrontier.rigor ? false : fastCli.rigor === slowFrontier.rigor);
  assert.ok(fastCli.speed > slowFrontier.speed);
});
