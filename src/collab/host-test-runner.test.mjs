import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalizeDirPath,
  classifyHostVerifyFailure,
  isSameCanonicalDir,
  parseHostVerifySummary,
  resolveHostPythonBin,
  runHostRepoTestAsync,
} from './host-test-runner.js';

test('isSameCanonicalDir handles case-insensitivity on Windows and distinguishes worktrees from workspace root', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-canon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wt = path.join(root, '.collab-wt-1');
  fs.mkdirSync(wt, { recursive: true });

  assert.equal(isSameCanonicalDir(root, path.join(root, '.')), true);
  if (process.platform === 'win32') {
    assert.equal(isSameCanonicalDir(root.toUpperCase(), root.toLowerCase()), true);
  }
  assert.equal(isSameCanonicalDir(root, wt), false);
  assert.notEqual(canonicalizeDirPath(root), canonicalizeDirPath(wt));
});

test('resolveHostPythonBin prefers workspace venv, validates prompt venv path, and rejects untrusted arbitrary python.exe', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pybin-'));
  const extVenv = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-extvenv-'));
  const shadyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-shady-'));
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(extVenv, { recursive: true, force: true });
    fs.rmSync(shadyDir, { recursive: true, force: true });
  });

  // Untrusted fake python.exe without pyvenv.cfg or stdlib must be rejected
  const shadyExe = path.join(shadyDir, process.platform === 'win32' ? 'python.exe' : 'python3');
  fs.writeFileSync(shadyExe, 'not-python', 'utf8');
  const fromShady = resolveHostPythonBin(ws, `Use ${shadyExe} to run tests`, {});
  assert.notEqual(fromShady, shadyExe);

  // Verified external venv (with pyvenv.cfg) mentioned in prompt is accepted
  fs.writeFileSync(path.join(extVenv, 'pyvenv.cfg'), 'home = /usr/bin\n', 'utf8');
  const extPy = path.join(extVenv, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
  fs.mkdirSync(path.dirname(extPy), { recursive: true });
  fs.writeFileSync(extPy, 'stub', 'utf8');
  assert.equal(resolveHostPythonBin(ws, `Python executable: ${extPy}`, {}), extPy);

  // Untrusted fake python.exe inside workspace without pyvenv.cfg/stdlib must ALSO be rejected
  const wsFakePy = path.join(ws, process.platform === 'win32' ? 'python.exe' : 'python3');
  fs.writeFileSync(wsFakePy, 'trojan', 'utf8');
  assert.notEqual(resolveHostPythonBin(ws, `Use ${wsFakePy}`, {}), wsFakePy);

  // Workspace .venv (with pyvenv.cfg) takes priority over prompt path
  const wsVenv = path.join(ws, '.venv');
  fs.mkdirSync(wsVenv, { recursive: true });
  fs.writeFileSync(path.join(wsVenv, 'pyvenv.cfg'), 'home = /usr/bin\n', 'utf8');
  const wsPy = path.join(wsVenv, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
  fs.mkdirSync(path.dirname(wsPy), { recursive: true });
  fs.writeFileSync(wsPy, 'stub', 'utf8');
  assert.equal(resolveHostPythonBin(ws, `Python executable: ${extPy}`, {}), wsPy);
});

test('runHostRepoTestAsync runs Python py_compile fallback as syntaxOnly (never countsAsStandardPass) and catches SyntaxError', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pycompile-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'good.py'), 'def add(a, b):\n    return a + b\n', 'utf8');

  const okRes = await runHostRepoTestAsync(ws, [], { changedFiles: ['good.py'], timeoutMs: 15000 });
  if (!okRes.envMissing) {
    assert.equal(okRes.executed, true);
    assert.equal(okRes.kind, 'py-compile');
    assert.equal(okRes.syntaxOnly, true);
    assert.equal(okRes.countsAsStandardPass, false);
    assert.equal(okRes.exitCode, 0);

    fs.writeFileSync(path.join(ws, 'bad.py'), 'def broken(:\n    pass\n', 'utf8');
    const badRes = await runHostRepoTestAsync(ws, [], { changedFiles: ['bad.py'], timeoutMs: 15000 });
    assert.equal(badRes.executed, true);
    assert.equal(badRes.syntaxOnly, true);
    assert.equal(badRes.countsAsStandardPass, false);
    assert.notEqual(badRes.exitCode, 0);
  }
});

test('runHostRepoTestAsync auto-discovers related Python pytest tests, reports pass/fail/timeout accurately, and respects event loop', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pytest-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ws, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'pkg', '__init__.py'), '', 'utf8');
  fs.writeFileSync(path.join(ws, 'pkg', 'calc.py'), 'def mul(a, b):\n    return a * b\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'tests', 'test_calc.py'), 'from pkg.calc import mul\n\ndef test_mul():\n    assert mul(3, 4) == 12\n', 'utf8');

  // Verify async execution does not block event loop
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 5);
  const resPass = await runHostRepoTestAsync(ws, [], { changedFiles: ['pkg/calc.py'], timeoutMs: 20000 });
  clearInterval(ticker);

  if (!resPass.envMissing) {
    assert.equal(resPass.executed, true);
    assert.equal(resPass.kind, 'pytest');
    assert.equal(resPass.exitCode, 0);
    assert.equal(resPass.countsAsStandardPass, true);
    assert.equal(resPass.timedOut, false);
    assert.ok(ticks >= 1, 'async spawn must not block event loop');

    // Break import -> must catch ImportError as exitCode != 0
    fs.writeFileSync(path.join(ws, 'pkg', 'calc.py'), 'def wrong_name(a, b):\n    return a * b\n', 'utf8');
    const resFail = await runHostRepoTestAsync(ws, [], { changedFiles: ['pkg/calc.py'], timeoutMs: 20000 });
    assert.equal(resFail.executed, true);
    assert.equal(resFail.countsAsStandardPass, false);
    assert.notEqual(resFail.exitCode, 0);
    assert.match(resFail.outputSnippet, /ImportError|cannot import/i);

    // Timeout -> timedOut=true, countsAsStandardPass=false
    fs.writeFileSync(path.join(ws, 'tests', 'test_calc.py'), 'import time\n\ndef test_slow():\n    time.sleep(5)\n', 'utf8');
    const resTimeout = await runHostRepoTestAsync(ws, [], { changedFiles: ['pkg/calc.py'], timeoutMs: 1200 });
    assert.equal(resTimeout.executed, true);
    assert.equal(resTimeout.timedOut, true);
    assert.equal(resTimeout.countsAsStandardPass, false);
  }
});

test('platform-collab guards worktree lead-persistent isolation, strong-only failover, stale-PASS invalidation, host red-light override, and non-env empty_changes rescue', () => {
  const src = fs.readFileSync(new URL('../platform-collab.js', import.meta.url), 'utf8');
  assert.match(src, /const runningInDistinctDir = Boolean\(cwd && room\.workspaceDir && !isSameCanonicalDir\(cwd, room\.workspaceDir\)\)/);
  assert.match(src, /systemRuleVersion:\s*'v2'/);
  assert.match(src, /const isStrongSynthFallback = \(m\) => Boolean\(m && \(m\.role === 'worker-strong' \|\| m\.role === 'lead'\)\)/);
  assert.match(src, /const strongSecondReworkPool = \[/);
  assert.match(src, /&& !run\.leadRepaired/);
  assert.match(src, /priorGate\?\.workspaceFingerprint && currentFp && priorGate\.workspaceFingerprint !== currentFp/);
  assert.match(src, /classifyHostVerifyFailure\(latestHostVerify, room\.workspaceDir\)/);
  assert.match(src, /hostOverrideStagnated/);
  assert.match(src, /computeUnifiedPhaseBudget/);
  // Review probes are now limited by tool calls and tokens, not twelve model turns.
  const probes = src.slice(src.indexOf('const loopTuning = isExecProbeTask'), src.indexOf(': (isReReviewTask && !isDeepReviewTask'));
  const caps = [...probes.matchAll(/maxTotalToolCalls:\s*(\d+),\s*maxTaskTokens:\s*(\d+)/g)];
  assert.deepEqual(caps.map(m=>[Number(m[1]),Number(m[2])]), [[10,70000],[16,110000]]);
  assert.equal((probes.match(/finalizeOnStepCap: true/g)||[]).length,2);
});

test('parseHostVerifySummary and classifyHostVerifyFailure handle all 4 tiers accurately without 10-passed false matches', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-classify-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ws, 'sphinx'), { recursive: true });

  // 10 passed must parse passed=10, NOT 0 passed
  const s10 = parseHostVerifySummary('10 passed in 0.42s');
  assert.equal(s10.passed, 10);
  assert.equal(s10.failed, 0);
  assert.equal(s10.totalIssues, 0);

  // Tier 1: passed
  const cPass = classifyHostVerifyFailure({ executed: true, countsAsStandardPass: true, exitCode: 0, timedOut: false, autoDiscovered: true, outputSnippet: '10 passed in 0.42s' }, ws);
  assert.equal(cPass.tier, 'passed');
  assert.equal(cPass.mustOverridePass, false);
  assert.equal(cPass.allowDirectDeliver, true);

  // Tier 2: explicit required test failed
  const cReq = classifyHostVerifyFailure({ executed: true, countsAsStandardPass: false, exitCode: 1, autoDiscovered: false, outputSnippet: '2 failed, 10 passed' }, ws);
  assert.equal(cReq.tier, 'required_failed');
  assert.equal(cReq.mustOverridePass, true);
  assert.equal(cReq.summary.passed, 10);
  assert.equal(cReq.summary.failed, 2);

  // Tier 3a: auto-discovered runtime NameError inside repo call chain (even with 49 passed!) -> must override PASS
  const cName = classifyHostVerifyFailure({
    executed: true,
    countsAsStandardPass: false,
    exitCode: 1,
    autoDiscovered: true,
    outputSnippet: "FAILED tests/test_ext_intersphinx.py::test_x\nE   NameError: name 'install_dispatcher' is not defined\n3 failed, 49 passed in 1.2s",
  }, ws);
  assert.equal(cName.tier, 'runtime_or_assertion_failed');
  assert.equal(cName.mustOverridePass, true);
  assert.equal(cName.summary.passed, 49);
  assert.equal(cName.summary.failed, 3);

  // Tier 3b: repo-local ModuleNotFoundError -> runtime_or_assertion_failed
  const cLocalMod = classifyHostVerifyFailure({
    executed: true,
    countsAsStandardPass: false,
    exitCode: 2,
    autoDiscovered: true,
    outputSnippet: "ModuleNotFoundError: No module named 'sphinx.ext.missing'\n1 error in 0.4s",
  }, ws);
  assert.equal(cLocalMod.tier, 'runtime_or_assertion_failed');
  assert.equal(cLocalMod.mustOverridePass, true);

  // Tier 4a: missing external third-party package ONLY -> env_blocked (do not force code rework, forbid direct deliver)
  const cExtMod = classifyHostVerifyFailure({
    executed: true,
    countsAsStandardPass: false,
    exitCode: 2,
    autoDiscovered: true,
    outputSnippet: "ModuleNotFoundError: No module named 'psycopg2'\n1 error in 0.4s",
  }, ws);
  assert.equal(cExtMod.tier, 'env_blocked');
  assert.equal(cExtMod.mustOverridePass, false);
  assert.equal(cExtMod.allowDirectDeliver, false);

  // Mixed failure: missing third-party pkg + internal NameError MUST NOT be swallowed as env_blocked!
  const cMixed = classifyHostVerifyFailure({
    executed: true,
    countsAsStandardPass: false,
    exitCode: 1,
    autoDiscovered: true,
    outputSnippet: "ModuleNotFoundError: No module named 'psycopg2'\nFAILED tests/test_a.py::test_1\nE   NameError: name 'foo' is not defined\n2 failed in 1.23s",
  }, ws);
  assert.equal(cMixed.tier, 'runtime_or_assertion_failed');
  assert.equal(cMixed.mustOverridePass, true);
  assert.match(cMixed.externalEnvNote || '', /psycopg2/);

  // Noise-stripped multi-line signature distinguishes progressing failures even at maxfail=10
  const sigA = parseHostVerifySummary('FAILED tests/test_a.py::test_1\nFAILED tests/test_a.py::test_2\n10 failed in 2.34s').signature;
  const sigB = parseHostVerifySummary('FAILED tests/test_a.py::test_2\nFAILED tests/test_a.py::test_3\n10 failed in 4.56s').signature;
  assert.notEqual(sigA, sigB);

  // Tier 4b: timeout / noTestsCollected / syntaxOnly -> env_blocked
  assert.equal(classifyHostVerifyFailure({ executed: true, timedOut: true, exitCode: 1 }, ws).tier, 'env_blocked');
  assert.equal(classifyHostVerifyFailure({ executed: true, noTestsCollected: true, exitCode: 5 }, ws).tier, 'env_blocked');
  assert.equal(classifyHostVerifyFailure({ executed: true, syntaxOnly: true, exitCode: 0 }, ws).tier, 'env_blocked');
});
