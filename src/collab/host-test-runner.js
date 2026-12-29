/**
 * 异步宿主测试验证引擎与路径规范化辅助（Node + Python/pytest，零事件循环阻塞）。
 * - Node 项目：支持安全白名单 `node --test` 与 `package.json` 的 `scripts.test`
 * - Python 项目：安全定位受信任 Python 解释器（工作区 venv / VIRTUAL_ENV / 受验证路径 / PATH），
 *   对既有相关 `.py` 测试运行 `python -m pytest -q --maxfail=8`（45s 硬超时 + 输出字节上限），
 *   无相关测试时退回 `py_compile`（仅标记 `syntaxOnly: true`，绝不当作全量测试通过）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { discoverRelatedRepoTests } from './delivery-gate.js';

const MAX_HOST_TEST_OUTPUT_BYTES = 256 * 1024;
const SHELL_META_RE = /[;&|`$<>()\r\n]/;
const PYTHON_BASENAME_RE = /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i;

/** Canonicalize a directory path (resolving symlinks and Windows case differences). */
export function canonicalizeDirPath(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    }
  } catch { /* fallback to path.resolve */ }
  const norm = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/** Return true iff two directory paths refer to the same canonical directory. */
export function isSameCanonicalDir(dirA, dirB) {
  const a = canonicalizeDirPath(dirA);
  const b = canonicalizeDirPath(dirB);
  if (!a || !b) return false;
  return a === b;
}

function isTrustedPythonExecutable(filePath, workspaceDir = '') {
  const p = String(filePath || '').trim();
  if (!p || !path.isAbsolute(p) || SHELL_META_RE.test(p)) return false;
  if (!PYTHON_BASENAME_RE.test(path.basename(p))) return false;
  try {
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
  } catch {
    return false;
  }
  const binDir = path.dirname(p);
  const parentDir = path.dirname(binDir);
  // 1. Verified virtual environment (pyvenv.cfg next to Scripts/ or bin/)
  if (fs.existsSync(path.join(parentDir, 'pyvenv.cfg')) || fs.existsSync(path.join(binDir, 'pyvenv.cfg'))) {
    return true;
  }
  // 2. Standard Python stdlib layout (Lib/os.py on Windows, lib/python*/os.py on Unix)
  if (fs.existsSync(path.join(binDir, 'Lib', 'os.py')) || fs.existsSync(path.join(parentDir, 'Lib', 'os.py'))) {
    return true;
  }
  try {
    const unixLib = path.join(parentDir, 'lib');
    if (fs.existsSync(unixLib)) {
      for (const ent of fs.readdirSync(unixLib)) {
        if (/^python3/i.test(ent) && fs.existsSync(path.join(unixLib, ent, 'os.py'))) return true;
      }
    }
  } catch {}
  // 3. Conda environment (conda-meta)
  if (fs.existsSync(path.join(binDir, 'conda-meta')) || fs.existsSync(path.join(parentDir, 'conda-meta'))) {
    return true;
  }
  return false;
}

function extractPromptPythonCandidates(promptText = '') {
  const text = String(promptText || '');
  if (!text) return [];
  const found = [];
  const winRe = /([A-Za-z]:\\[^\r\n"'`<>|*?]+?\\python(?:3(?:\.\d+)?)?\.exe)\b/gi;
  const posixRe = /(\/(?:[^\s"'`<>|*?]+\/)+python(?:3(?:\.\d+)?)?)\b/g;
  for (const re of [winRe, posixRe]) {
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) found.push(m[1].trim());
      if (found.length >= 4) break;
    }
  }
  return [...new Set(found)];
}

/**
 * Safely resolve a trustworthy Python interpreter for host-side verification.
 * Priority: workspace `.venv`/`venv` -> `VIRTUAL_ENV` -> verified prompt venv path -> PATH `python`/`python3`.
 */
export function resolveHostPythonBin(workspaceDir, promptText = '', env = process.env) {
  const candidates = [];
  if (workspaceDir && fs.existsSync(workspaceDir)) {
    for (const vname of ['.venv', 'venv', 'env']) {
      candidates.push(path.join(workspaceDir, vname, 'Scripts', 'python.exe'));
      candidates.push(path.join(workspaceDir, vname, 'bin', 'python'));
      candidates.push(path.join(workspaceDir, vname, 'bin', 'python3'));
    }
  }
  const venvEnv = String(env?.VIRTUAL_ENV || '').trim();
  if (venvEnv) {
    candidates.push(path.join(venvEnv, 'Scripts', 'python.exe'));
    candidates.push(path.join(venvEnv, 'bin', 'python'));
    candidates.push(path.join(venvEnv, 'bin', 'python3'));
  }
  for (const p of extractPromptPythonCandidates(promptText)) {
    candidates.push(p);
  }
  for (const c of candidates) {
    if (isTrustedPythonExecutable(c, workspaceDir)) return c;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function killProcessTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32' && pid) {
    try {
      const tk = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => {});
      tk.unref?.();
      return;
    } catch {}
  }
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 1500).unref?.();
}

function runBoundedSpawnAsync(bin, args, { cwd, env, timeoutMs = 45000, signal = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = '';
    let stderr = '';
    let outBytes = 0;

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ exitCode: 1, timedOut: false, aborted: false, spawnError: err, stdout: '', stderr: err?.message || '' });
      return;
    }

    const appendCap = (cur, chunk) => {
      const str = chunk.toString('utf8');
      if (outBytes >= MAX_HOST_TEST_OUTPUT_BYTES) return cur;
      outBytes += Buffer.byteLength(str, 'utf8');
      const next = cur + str;
      return next.length > MAX_HOST_TEST_OUTPUT_BYTES ? next.slice(next.length - MAX_HOST_TEST_OUTPUT_BYTES) : next;
    };
    child.stdout?.on('data', (d) => { stdout = appendCap(stdout, d); });
    child.stderr?.on('data', (d) => { stderr = appendCap(stderr, d); });

    let killGraceTimer = null;
    const done = (code, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: typeof code === 'number' ? code : 1,
        timedOut,
        aborted,
        spawnError,
        stdout,
        stderr,
      });
    };

    const stopAndAwaitExit = () => {
      killProcessTree(child);
      if (child.exitCode !== null) {
        done(1);
        return;
      }
      killGraceTimer = setTimeout(() => done(1), 1500);
      killGraceTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopAndAwaitExit();
    }, Math.max(1000, Number(timeoutMs) || 45000));
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      stopAndAwaitExit();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => done(1, err));
    child.on('close', (code) => done(code));
  });
}

function resolveSafePytestCommandArgs(workspaceDir, rawCmd) {
  const clean = String(rawCmd || '').trim();
  if (!clean || SHELL_META_RE.test(clean)) return null;
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  let rest = null;
  if (/^pytest$/i.test(tokens[0])) {
    rest = tokens.slice(1);
  } else if (PYTHON_BASENAME_RE.test(path.basename(tokens[0])) && tokens[1] === '-m' && /^pytest$/i.test(tokens[2] || '')) {
    rest = tokens.slice(3);
  }
  if (!rest) return null;
  const safeArgs = [];
  for (const tok of rest) {
    if (tok.startsWith('-')) {
      if (!/^-(?:q|v|x|s|k|m|o|W|r[a-zA-Z]*|-maxfail=\d+|-tb=(?:short|line|no|auto)|-collect-only|-no-header|-disable-warnings)$/.test(tok)) {
        return null;
      }
      safeArgs.push(tok);
    } else {
      if (path.isAbsolute(tok) || tok.includes('..')) return null;
      const targetPath = tok.split('::')[0];
      const abs = path.resolve(workspaceDir, targetPath);
      if (!canonicalizeDirPath(abs).startsWith(canonicalizeDirPath(workspaceDir))) return null;
      safeArgs.push(tok);
    }
  }
  return safeArgs;
}

function isPythonRepo(workspaceDir, changedFiles = []) {
  if (['pyproject.toml', 'pytest.ini', 'setup.cfg', 'setup.py', 'tox.ini'].some((f) => fs.existsSync(path.join(workspaceDir, f)))) {
    return true;
  }
  return (Array.isArray(changedFiles) ? changedFiles : []).some((f) => /\.py$/i.test(String(f || '')));
}

function inspectPackageTestScript(workspaceDir) {
  try {
    const pkgPath = path.join(workspaceDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const scriptCmd = String(scripts.test || '').trim();
    const hasLifecycleHooks = Boolean(String(scripts.pretest || '').trim() || String(scripts.posttest || '').trim());
    const hasShellChain = /[;&|<>\`\r\n]/.test(scriptCmd);
    return { scriptCmd, hasLifecycleHooks, hasShellChain };
  } catch {
    return null;
  }
}

/**
 * Non-blocking host-side test runner supporting Node (`node --test`) and Python (`pytest` / `py_compile`).
 */
export async function runHostRepoTestAsync(workspaceDir, requiredCommands = [], {
  timeoutMs = 45000,
  changedFiles = [],
  promptText = '',
  signal = null,
  resolveNodeArgs = null,
  env = process.env,
} = {}) {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return { executed: false };
  const candidates = [...new Set((Array.isArray(requiredCommands) ? requiredCommands : []).filter(Boolean))];

  // 1. Node.js tests (preserve exact existing behavior, executed asynchronously)
  {
    let matchedCommand = '';
    let nodeArgs = null;
    let resolvedFromPackageTestScript = false;
    const pkgInfo = inspectPackageTestScript(workspaceDir);
    if (typeof resolveNodeArgs === 'function') {
      for (const cmd of candidates) {
        const isNpmCmd = /^npm\s+(?:run\s+)?test\b/i.test(String(cmd || '').trim());
        if (isNpmCmd && (!pkgInfo || !pkgInfo.scriptCmd || pkgInfo.hasLifecycleHooks || pkgInfo.hasShellChain)) {
          continue;
        }
        const resolved = resolveNodeArgs(workspaceDir, cmd);
        if (resolved) {
          matchedCommand = cmd;
          nodeArgs = resolved;
          resolvedFromPackageTestScript = isNpmCmd;
          break;
        }
      }
      if (!nodeArgs && pkgInfo?.scriptCmd && !pkgInfo.hasLifecycleHooks && !pkgInfo.hasShellChain) {
        const resolved = resolveNodeArgs(workspaceDir, pkgInfo.scriptCmd, true);
        if (resolved) {
          matchedCommand = pkgInfo.scriptCmd;
          nodeArgs = resolved;
          resolvedFromPackageTestScript = true;
        }
      }
    }
    if (!nodeArgs && fs.existsSync(path.join(workspaceDir, 'package.json'))) {
      let hasThirdPartyTestRunner = false;
      try {
        const pkgRaw = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'package.json'), 'utf8'));
        const allDeps = { ...(pkgRaw?.dependencies || {}), ...(pkgRaw?.devDependencies || {}) };
        hasThirdPartyTestRunner = ['jest', 'vitest', 'mocha', 'ava', 'tap', '@playwright/test'].some((k) => Boolean(allDeps[k]));
      } catch {}
      const discoveredNodeTests = [];
      const scanDirs = hasThirdPartyTestRunner ? [] : ['test', 'tests', '__tests__'];
      const testFileRe = /\.(?:test|spec)\.(?:mjs|js|cjs)$/i;
      const collectDir = (relDir, depth = 0) => {
        if (depth > 3 || discoveredNodeTests.length >= 20) return;
        const abs = path.join(workspaceDir, relDir);
        if (!fs.existsSync(abs)) return;
        let entries = [];
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (discoveredNodeTests.length >= 20) break;
          if (ent.name === 'node_modules' || ent.name.startsWith('.collab-')) continue;
          const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
          if (ent.isDirectory()) collectDir(relPath, depth + 1);
          else if (ent.isFile() && testFileRe.test(ent.name)) discoveredNodeTests.push(relPath);
        }
      };
      for (const sd of scanDirs) collectDir(sd, 0);
      // Repo-local tests beside changed sources (e.g. src/foo.test.mjs).
      // Do not walk the whole tree, follow symlinks, or guess arbitrary commands.
      if (!hasThirdPartyTestRunner && !pkgInfo?.scriptCmd && typeof resolveNodeArgs === 'function') {
        for (const file of changedFiles || []) {
          if (discoveredNodeTests.length >= 20) break;
          const rel = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
          if (!rel.startsWith('src/') || !testFileRe.test(rel) || discoveredNodeTests.includes(rel)) continue;
          const args = resolveNodeArgs(workspaceDir, 'node --test ' + rel);
          if (args?.length === 2 && args[0] === '--test' && args[1] === rel) discoveredNodeTests.push(rel);
        }
      }
      if (discoveredNodeTests.length > 0) {
        const autoCmd = `node --test ${discoveredNodeTests.join(' ')}`;
        const resolved = typeof resolveNodeArgs === 'function' ? resolveNodeArgs(workspaceDir, autoCmd, true) : null;
        matchedCommand = autoCmd;
        nodeArgs = resolved || ['--test', ...discoveredNodeTests];
        resolvedFromPackageTestScript = false;
      }
    }
    if (nodeArgs) {
      const childEnv = { ...env };
      delete childEnv.NODE_TEST_CONTEXT;
      const res = await runBoundedSpawnAsync(process.execPath, nodeArgs, { cwd: workspaceDir, env: childEnv, timeoutMs, signal });
      return {
        executed: true,
        kind: 'node-test',
        syntaxOnly: false,
        resolvedFromPackageTestScript,
        countsAsStandardPass: !res.timedOut && !res.aborted && res.exitCode === 0,
        command: matchedCommand,
        exitCode: res.exitCode,
        timedOut: Boolean(res.timedOut),
        aborted: Boolean(res.aborted),
        outputSnippet: `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-2400),
        at: Date.now(),
      };
    }
  }

  // 2. Python / pytest tests
  if (!isPythonRepo(workspaceDir, changedFiles)) {
    return { executed: false };
  }
  const pyBin = resolveHostPythonBin(workspaceDir, promptText, env);
  const pyEnv = {
    ...env,
    PYTHONPATH: env?.PYTHONPATH ? `${workspaceDir}${path.delimiter}${env.PYTHONPATH}` : workspaceDir,
    PYTHONDONTWRITEBYTECODE: '1',
  };

  // 2a. Explicit safe pytest command in requiredCommands
  for (const cmd of candidates) {
    const safePyArgs = resolveSafePytestCommandArgs(workspaceDir, cmd);
    if (!safePyArgs) continue;
    const finalArgs = ['-m', 'pytest', ...(safePyArgs.some((a) => a.startsWith('--maxfail=')) ? [] : ['--maxfail=8']), ...safePyArgs];
    const res = await runBoundedSpawnAsync(pyBin, finalArgs, { cwd: workspaceDir, env: pyEnv, timeoutMs, signal });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    if (res.spawnError || /No module named pytest/i.test(combined)) {
      return { executed: false, kind: 'pytest', envMissing: true, reason: 'pytest_unavailable', outputSnippet: combined.slice(-600), at: Date.now() };
    }
    const noTestsCollected = res.exitCode === 5 || /collected 0 items|no tests ran/i.test(combined);
    return {
      executed: true,
      kind: 'pytest',
      syntaxOnly: false,
      noTestsCollected,
      countsAsStandardPass: !res.timedOut && !res.aborted && !noTestsCollected && res.exitCode === 0,
      command: cmd,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      aborted: Boolean(res.aborted),
      outputSnippet: combined.slice(-2400),
      at: Date.now(),
    };
  }

  // 2b. Auto-discovered existing related Python tests in the repo
  const changedNorm = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => String(f || '').replace(/\\/g, '/').trim())
    .filter(Boolean);
  const related = discoverRelatedRepoTests(workspaceDir, changedNorm, { maxResults: 8 });
  const relatedPyTests = (related.highConfidence.length ? related.highConfidence : related.all)
    .filter((f) => /\.py$/i.test(f))
    .slice(0, 6);

  if (relatedPyTests.length > 0) {
    const args = ['-m', 'pytest', '-q', '--maxfail=10', ...relatedPyTests];
    const cmdLabel = `pytest -q --maxfail=10 ${relatedPyTests.join(' ')}`;
    const res = await runBoundedSpawnAsync(pyBin, args, { cwd: workspaceDir, env: pyEnv, timeoutMs, signal });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    if (res.spawnError || /No module named pytest/i.test(combined)) {
      return { executed: false, kind: 'pytest', envMissing: true, reason: 'pytest_unavailable', outputSnippet: combined.slice(-600), at: Date.now() };
    }
    const noTestsCollected = res.exitCode === 5 || /collected 0 items|no tests ran/i.test(combined);
    return {
      executed: true,
      kind: 'pytest',
      autoDiscovered: true,
      syntaxOnly: false,
      noTestsCollected,
      countsAsStandardPass: !res.timedOut && !res.aborted && !noTestsCollected && res.exitCode === 0,
      command: cmdLabel,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      aborted: Boolean(res.aborted),
      outputSnippet: combined.slice(-2400),
      at: Date.now(),
    };
  }

  // 2c. Fallback syntax check via py_compile on modified .py files (NEVER counts as full test pass!)
  const changedPyFiles = changedNorm
    .filter((f) => /\.py$/i.test(f) && fs.existsSync(path.join(workspaceDir, f)))
    .slice(0, 20);
  if (changedPyFiles.length > 0) {
    const res = await runBoundedSpawnAsync(pyBin, ['-m', 'py_compile', ...changedPyFiles], { cwd: workspaceDir, env: pyEnv, timeoutMs: Math.min(timeoutMs, 15000), signal });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    if (res.spawnError) {
      return { executed: false, kind: 'py-compile', envMissing: true, reason: 'python_unavailable', outputSnippet: combined.slice(-600), at: Date.now() };
    }
    return {
      executed: true,
      kind: 'py-compile',
      syntaxOnly: true,
      countsAsStandardPass: false,
      command: `python -m py_compile (${changedPyFiles.length} files)`,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      aborted: Boolean(res.aborted),
      outputSnippet: combined.slice(-2400),
      at: Date.now(),
    };
  }

  return { executed: false };
}

/**
 * Parse structured pass/fail/error counts and primary error signature from pytest/node test output.
 * Uses explicit numeric boundaries so e.g. `10 passed` is never misread as `0 passed`.
 */
export function parseHostVerifySummary(outputSnippet = '') {
  const text = String(outputSnippet || '');
  let passed = null;
  let failed = 0;
  let errors = 0;
  const passM = text.match(/(?:^|[\s,=])(\d+)\s+passed\b/i) || text.match(/\bpass\s+(\d+)\b/i);
  if (passM) passed = Number(passM[1]);
  const failM = text.match(/(?:^|[\s,=])(\d+)\s+failed\b/i) || text.match(/\bfail\s+(\d+)\b/i);
  if (failM) failed = Number(failM[1]);
  const errM = text.match(/(?:^|[\s,=])(\d+)\s+errors?\b/i);
  if (errM) errors = Number(errM[1]);
  const normNoise = (line) => String(line || '')
    .replace(/[A-Za-z]:\\[^\s:]+\\([^\\/\s:]+)/g, '<path>/$1')
    .replace(/\/tmp\/[^\s:]+/g, '<tmp>')
    .replace(/\bin\s+\d+(?:\.\d+)?s\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sigLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(?:FAILED|ERROR|E\s+(?:NameError|ImportError|ModuleNotFoundError|AttributeError|NotImplementedError|SyntaxError|AssertionError|TypeError))/.test(l))
    .slice(0, 3)
    .map(normNoise);
  const signature = sigLines.join(' | ').slice(0, 260);
  return {
    passed,
    failed,
    errors,
    totalIssues: failed + errors,
    signature,
  };
}

/**
 * 4-tier classification of a host test verification result:
 * - `passed`: countsAsStandardPass === true (eligible for direct delivery)
 * - `required_failed`: explicit required test command failed (must rework / BLOCKED)
 * - `runtime_or_assertion_failed`: auto-discovered related test failed due to missing runtime symbol,
 *   stub NotImplementedError, collection/import error, or failing test assertions (must rework / BLOCKED)
 * - `env_blocked`: timeout, missing pytest/third-party dependency, external service unreachable,
 *   syntaxOnly-only, or 0 tests collected (forbid direct delivery, do not blindly force code rework)
 */
export function classifyHostVerifyFailure(hostVerify, workspaceDir = '') {
  if (!hostVerify || !hostVerify.executed) {
    return { tier: 'not_executed', mustOverridePass: false, allowDirectDeliver: false, reason: '未执行宿主测试' };
  }
  if (hostVerify.countsAsStandardPass === true && hostVerify.exitCode === 0 && !hostVerify.timedOut && !hostVerify.aborted) {
    return { tier: 'passed', mustOverridePass: false, allowDirectDeliver: true, reason: '宿主测试通过' };
  }
  if (hostVerify.timedOut || hostVerify.aborted || hostVerify.envMissing || hostVerify.noTestsCollected) {
    const why = hostVerify.timedOut ? '宿主测试超时' : (hostVerify.noTestsCollected ? '未收集到可执行用例' : '测试环境不可用');
    return { tier: 'env_blocked', mustOverridePass: false, allowDirectDeliver: false, reason: why };
  }
  if (hostVerify.syntaxOnly && hostVerify.exitCode === 0) {
    return { tier: 'env_blocked', mustOverridePass: false, allowDirectDeliver: false, reason: '仅完成语法校验，缺少功能测试' };
  }
  const snippet = String(hostVerify.outputSnippet || '');
  const summary = parseHostVerifySummary(snippet);

  // Explicit required test command failure is always blocking
  if (!hostVerify.autoDiscovered) {
    return {
      tier: 'required_failed',
      mustOverridePass: true,
      allowDirectDeliver: false,
      summary,
      reason: `必测命令未通过（exit=${hostVerify.exitCode}，failed=${summary.failed}，errors=${summary.errors}）`,
    };
  }

  const hasInternalRuntimeCrash = /\b(?:NameError|ImportError|AttributeError|NotImplementedError|SyntaxError|IndentationError|ReferenceError)\b/.test(snippet)
    || /Interrupted:\s*\d+\s*errors?\s+during\s+collection|ERROR collecting/i.test(snippet);
  // Check if ModuleNotFoundError refers to a missing external third-party package (not a repo-local module).
  // Never let a missing external package swallow a real internal runtime crash present in the same run!
  const modMissingM = snippet.match(/ModuleNotFoundError:\s*No module named ['"]([A-Za-z0-9_.-]+)['"]/i);
  let externalEnvNote = '';
  if (modMissingM && workspaceDir) {
    const topPkg = modMissingM[1].split('.')[0];
    const isRepoLocal = fs.existsSync(path.join(workspaceDir, topPkg))
      || fs.existsSync(path.join(workspaceDir, `${topPkg}.py`))
      || fs.existsSync(path.join(workspaceDir, 'src', topPkg));
    if (!isRepoLocal) {
      if (!hasInternalRuntimeCrash) {
        return {
          tier: 'env_blocked',
          mustOverridePass: false,
          allowDirectDeliver: false,
          summary,
          reason: `缺少第三方依赖包 "${topPkg}"，属环境依赖阻塞（禁止直交，不盲目改码）`,
        };
      }
      externalEnvNote = `（同时检测到第三方包 "${topPkg}" 缺失）`;
    }
  }
  const hasExternalServiceErr = /\b(?:ConnectionRefusedError|ECONNREFUSED|ENOTFOUND|URLError|socket\.gaierror|OperationalError:\s*could not connect)\b/i.test(snippet);
  if (hasExternalServiceErr && !hasInternalRuntimeCrash) {
    return {
      tier: 'env_blocked',
      mustOverridePass: false,
      allowDirectDeliver: false,
      summary,
      reason: '外部服务/网络依赖不可达，属环境阻塞（禁止直交，不盲目改码）',
    };
  }

  if (hasInternalRuntimeCrash || summary.failed > 0 || summary.errors > 0 || hostVerify.exitCode !== 0) {
    return {
      tier: 'runtime_or_assertion_failed',
      mustOverridePass: true,
      allowDirectDeliver: false,
      summary,
      ...(externalEnvNote ? { externalEnvNote } : {}),
      reason: hasInternalRuntimeCrash
        ? `相关既有测试命中仓内运行时缺符号/桩异常（${summary.signature || `exit=${hostVerify.exitCode}`}）${externalEnvNote}`
        : `相关既有测试存在未通过用例（failed=${summary.failed}，errors=${summary.errors}）`,
    };
  }

  return { tier: 'env_blocked', mustOverridePass: false, allowDirectDeliver: false, summary, reason: '宿主测试状态未确认' };
}
