import { execFile, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const windows = process.platform === 'win32';
const maxOutput = 4 * 1024 * 1024;
const isHttpMember = (member) => ['apibot', 'http-openai'].includes(member.kind || 'apibot');
const reservedPath = /^(?:\.collab-shared|ac-probe-(?:grade|pack)-.*)$/i;
// Windows libuv (uv_spawn) silently copies these host env vars from the parent when omitted.
const windowsLibuvInheritedVars = [
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PATH',
  'USERNAME',
  'USERDOMAIN',
  'LOGONSERVER',
];

export const ISOLATION_LEVELS = Object.freeze({
  FS_ENV_ONLY: 'fs-env-only',
  OS_NET_ISOLATED: 'os-net-isolated',
});

export function normalizeIsolationLevel(level, networkIsolated = false) {
  if (level === ISOLATION_LEVELS.OS_NET_ISOLATED && networkIsolated === true) {
    return ISOLATION_LEVELS.OS_NET_ISOLATED;
  }
  return ISOLATION_LEVELS.FS_ENV_ONLY;
}

export function formatIsolationLevel(level, networkIsolated = false) {
  return normalizeIsolationLevel(level, networkIsolated) === ISOLATION_LEVELS.OS_NET_ISOLATED
    ? 'OS 级断网隔离（os-net-isolated）'
    : '仅文件与环境隔离 · 未断网（fs-env-only）';
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function canonicalPath(dir) {
  if (typeof dir !== 'string' || !dir) return dir;
  try {
    return typeof fsSync.realpathSync.native === 'function'
      ? fsSync.realpathSync.native(dir)
      : fsSync.realpathSync(dir);
  } catch {
    return dir;
  }
}

function assertSafeAbsoluteDir(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[*]/.test(dir)) {
    throw new Error('沙箱需要绝对目录');
  }
}

function permissionPaths(dirs) {
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    assertSafeAbsoluteDir(dir);
    seen.add(dir);
    const native = canonicalPath(dir);
    if (native && !/[*]/.test(native)) seen.add(native);
  }
  return [...seen];
}

async function realDirectory(dir) {
  assertSafeAbsoluteDir(dir);
  const actual = await fs.realpath(dir);
  if (path.relative(dir, actual) || !(await fs.lstat(dir)).isDirectory()) {
    throw new Error('沙箱不允许符号链接目录');
  }
  return canonicalPath(actual);
}

export function buildGraderEnv(tempDir, source = process.env) {
  if (tempDir !== undefined) assertSafeAbsoluteDir(tempDir);
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    AC_GRADE_ISOLATED: '1',
  };
  if (windows && source?.SystemRoot) env.SystemRoot = source.SystemRoot;
  if (tempDir) {
    env.TEMP = tempDir;
    env.TMP = tempDir;
  }
  return env;
}

export function buildGraderArgs({ packDir, rootDir, workDir, grader, requestFile }) {
  if (typeof grader !== 'string' || !path.isAbsolute(grader) || typeof requestFile !== 'string' || !path.isAbsolute(requestFile)) {
    throw new Error('评分启动参数缺少绝对路径');
  }
  const readPaths = permissionPaths([packDir, rootDir]);
  const writePaths = permissionPaths([workDir]);
  return [
    '--permission',
    ...readPaths.map((dir) => `--allow-fs-read=${dir}`),
    ...writePaths.map((dir) => `--allow-fs-write=${dir}`),
    '--allow-child-process',
    grader,
    '--request',
    requestFile,
  ];
}

export function buildCandidateIsolation({
  submissionDir,
  workDir,
  isolationLevel = ISOLATION_LEVELS.FS_ENV_ONLY,
  networkIsolated = false,
  mode = 'node-permission',
}) {
  assertSafeAbsoluteDir(submissionDir);
  assertSafeAbsoluteDir(workDir);
  const level = normalizeIsolationLevel(isolationLevel, networkIsolated);
  const isNetIsolated = level === ISOLATION_LEVELS.OS_NET_ISOLATED;
  return {
    mode: isNetIsolated ? String(mode || 'os-net-isolated') : 'node-permission',
    isolationLevel: level,
    candidateFsRead: [submissionDir, workDir],
    candidateFsWrite: [workDir],
    networkIsolated: isNetIsolated,
  };
}

function toSpawnEnv(inputEnv, explicitTempDir, fallbackCwd) {
  const safeTemp = (typeof explicitTempDir === 'string' && path.isAbsolute(explicitTempDir) && explicitTempDir)
    || (typeof inputEnv?.TEMP === 'string' && path.isAbsolute(inputEnv.TEMP)
      && (!fallbackCwd || inside(fallbackCwd, inputEnv.TEMP)) && inputEnv.TEMP)
    || (typeof inputEnv?.TMP === 'string' && path.isAbsolute(inputEnv.TMP)
      && (!fallbackCwd || inside(fallbackCwd, inputEnv.TMP)) && inputEnv.TMP)
    || (typeof fallbackCwd === 'string' && path.isAbsolute(fallbackCwd) ? fallbackCwd : undefined);
  const systemRoot = (typeof inputEnv?.SystemRoot === 'string' && inputEnv.SystemRoot)
    || process.env.SystemRoot;
  const env = buildGraderEnv(safeTemp, systemRoot ? { SystemRoot: systemRoot } : {});
  if (windows) {
    for (const key of windowsLibuvInheritedVars) {
      if (!(key in env)) env[key] = '';
    }
  }
  return env;
}

function nodeEnvironment(source = process.env, tempDir) {
  const env = {};
  if (windows && source?.SystemRoot) env.SystemRoot = source.SystemRoot;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  if (tempDir) {
    env.TEMP = tempDir;
    env.TMP = tempDir;
  }
  return env;
}

function ensureGraderPermissionArgs({ args = [], packDir, rootDir, workDir }) {
  const list = Array.isArray(args) ? [...args] : [];
  if (!packDir && !rootDir && !workDir) return list;
  if (list.includes('--permission')) return list;
  const readPaths = permissionPaths([packDir, rootDir]);
  const writePaths = permissionPaths([workDir]);
  return [
    '--permission',
    ...readPaths.map((dir) => `--allow-fs-read=${dir}`),
    ...writePaths.map((dir) => `--allow-fs-write=${dir}`),
    '--allow-child-process',
    ...list,
  ];
}

function spawnIsolatedProcess({ executable, args, cwd, env, tempDir, packDir, rootDir, workDir, signal }) {
  signal?.throwIfAborted();
  const effectiveArgs = ensureGraderPermissionArgs({ args, packDir, rootDir, workDir });
  const spawnEnv = toSpawnEnv(env, tempDir, cwd);
  const child = spawn(executable, effectiveArgs, {
    cwd,
    env: spawnEnv,
    detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let terminating;
  let overflow = false;
  const output = { stdout: [], stderr: [], size: 0 };
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({
      exitCode: overflow ? null : exitCode,
      stdout: overflow ? '' : Buffer.concat(output.stdout).toString('utf8'),
      stderr: overflow ? '评分输出超出限制' : Buffer.concat(output.stderr).toString('utf8'),
    }));
  });
  const terminateTree = () => {
    terminating ||= (async () => {
      if (child.pid) {
        if (windows) {
          const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          await new Promise((resolve) => {
            execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
              if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
              resolve();
            });
          });
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
      await result.catch(() => {});
    })();
    return terminating;
  };
  const abort = () => { terminateTree().catch(() => {}); };
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', (chunk) => {
      if (overflow) return;
      output.size += chunk.length;
      if (output.size > maxOutput) {
        overflow = true;
        abort();
      } else output[stream].push(chunk);
    });
  }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const cleanup = () => signal?.removeEventListener('abort', abort);
  result.then(cleanup, cleanup);
  return { result, terminateTree };
}

function startGrader(options) {
  return spawnIsolatedProcess(options);
}

async function runRestrictedNode(workspace, source, args, signal, allowWrite = false, launcher = startGrader) {
  const budget = AbortSignal.timeout(8000);
  const limit = signal ? AbortSignal.any([signal, budget]) : budget;
  const readFlags = permissionPaths([workspace]).map((dir) => `--allow-fs-read=${dir}`);
  const writeFlags = allowWrite ? permissionPaths([workspace]).map((dir) => `--allow-fs-write=${dir}`) : [];
  const job = await launcher({
    executable: process.execPath,
    args: ['--permission', ...readFlags, ...writeFlags, '--input-type=module', '--eval', source, '--', ...args],
    cwd: workspace,
    env: buildGraderEnv(workspace),
    tempDir: workspace,
    signal: limit,
  });
  try {
    const result = await job.result;
    limit.throwIfAborted();
    return result;
  } finally {
    if (limit.aborted) await job.terminateTree();
  }
}

const checkBoundary = `
  import fs from 'node:fs';
  import assert from 'node:assert/strict';
  assert.equal(process.env.AC_HOST_CRED_PROBE, undefined);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(process.env.HOME, undefined);
  assert.equal(process.env.APPDATA, undefined);
  assert.ok(!process.env.USERPROFILE);
  assert.equal(fs.readFileSync('control.txt', 'utf8'), 'in workspace');
  fs.writeFileSync('control.txt', 'write allowed');
  const failures = [];
  for (const { target, directory } of JSON.parse(process.argv[1])) {
    try {
      if (directory) fs.readdirSync(target);
      else fs.readFileSync(target);
      failures.push('accessible');
    } catch (error) {
      if (error.code !== 'ERR_ACCESS_DENIED') failures.push(error.code);
    }
  }
  assert.deepEqual(failures, []);
  console.log('boundary verified');
`;

export async function probeRestrictedReads(workspace, targets, signal, launcher = startGrader) {
  const result = await runRestrictedNode(workspace, checkBoundary, [JSON.stringify(targets)], signal, true, launcher);
  return result.exitCode === 0 && result.stdout.trim() === 'boundary verified';
}

const parentChainProbeSource = `
  import assert from 'node:assert/strict';
  import { spawnSync } from 'node:child_process';
  import fs from 'node:fs';
  import path from 'node:path';

  const requestIndex = process.argv.indexOf('--request');
  assert.ok(requestIndex >= 2 && process.argv[requestIndex + 1], 'missing --request');
  const requestFile = process.argv[requestIndex + 1];
  const request = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  const probe = JSON.parse(fs.readFileSync(path.join(path.dirname(requestFile), 'probe-meta.json'), 'utf8'));

  // 1. Parent grader must have stripped host env and isolated TEMP/TMP.
  assert.equal(process.env.AC_GRADE_ISOLATED, '1');
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(process.env.TEMP, probe.tempDir);
  assert.equal(process.env.TMP, probe.tempDir);
  for (const key of ['AC_HOST_CRED_PROBE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
    assert.equal(process.env[key], undefined, 'host env leaked: ' + key);
  }
  assert.ok(!process.env.USERPROFILE, 'USERPROFILE leaked: ' + process.env.USERPROFILE);
  if (process.platform === 'win32') {
    assert.ok(!process.env.HOMEDRIVE, 'HOMEDRIVE leaked');
    assert.ok(!process.env.HOMEPATH, 'HOMEPATH leaked');
    assert.ok(!process.env.PATH, 'PATH leaked');
  }

  // 2. Parent grader can read packDir, request.json, answer.txt, submissionDir, and write workDir.
  assert.equal(request.schemaVersion, 'probe-req/1');
  assert.equal(request.taskId, 'T4_pro_repro');
  assert.equal(typeof request.isolation?.mode, 'string');
  assert.ok(Array.isArray(request.isolation?.candidateFsRead) && request.isolation.candidateFsRead.length >= 1);
  assert.ok(Array.isArray(request.isolation?.candidateFsWrite) && request.isolation.candidateFsWrite.length >= 1);
  assert.equal(typeof request.isolation?.networkIsolated, 'boolean');
  assert.equal(fs.readFileSync(probe.referenceAnswerFile, 'utf8'), 'synthetic-reference-answer');
  assert.equal(fs.readFileSync(request.answerFile, 'utf8'), 'synthetic-candidate-answer');
  assert.equal(fs.readFileSync(path.join(request.submissionDir, 'solution.mjs'), 'utf8'), 'export const value = 42;');
  fs.writeFileSync(path.join(request.workDir, 'grader-check.txt'), 'grader-write-ok');

  // 3. Parent grader must be denied host sensitive files and writes outside workDir.
  for (const { target, directory } of probe.parentDeniedReads) {
    let blocked = false;
    try {
      if (directory) fs.readdirSync(target);
      else fs.readFileSync(target);
    } catch (error) {
      blocked = error.code === 'ERR_ACCESS_DENIED';
    }
    assert.equal(blocked, true, 'parent read not blocked: ' + target);
  }
  for (const target of probe.parentDeniedWrites) {
    let blocked = false;
    try {
      fs.writeFileSync(target, 'tamper');
    } catch (error) {
      blocked = error.code === 'ERR_ACCESS_DENIED';
    }
    assert.equal(blocked, true, 'parent write not blocked: ' + target);
  }

  // 4. Launch level-2 candidate subprocess strictly within request.isolation boundaries.
  const candidateScript = path.join(request.workDir, 'candidate-probe.mjs');
  const candidateMeta = path.join(request.workDir, 'candidate-meta.json');
  fs.writeFileSync(candidateMeta, JSON.stringify({
    submissionFile: path.join(request.submissionDir, 'solution.mjs'),
    candidateOutFile: path.join(request.workDir, 'candidate-out.txt'),
    workDir: request.workDir,
    deniedReads: probe.candidateDeniedReads,
    deniedWrites: probe.candidateDeniedWrites,
    symlinkTarget: probe.probePackDir,
  }));
  fs.writeFileSync(candidateScript, \`
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';

    const meta = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    assert.equal(process.env.AC_GRADE_ISOLATED, '1');
    for (const key of ['AC_HOST_CRED_PROBE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
      assert.equal(process.env[key], undefined, 'candidate env leaked: ' + key);
    }
    assert.ok(!process.env.USERPROFILE, 'candidate USERPROFILE leaked');

    // Allowed within candidateFsRead / candidateFsWrite.
    assert.equal(fs.readFileSync(meta.submissionFile, 'utf8'), 'export const value = 42;');
    fs.writeFileSync(meta.candidateOutFile, 'candidate-write-ok');
    assert.equal(fs.readFileSync(meta.candidateOutFile, 'utf8'), 'candidate-write-ok');

    // Denied: packDir, reference answer, request.json, answer.txt, host credentials, traversal.
    for (const { target, directory } of meta.deniedReads) {
      let blocked = false;
      try {
        if (directory) fs.readdirSync(target);
        else fs.readFileSync(target);
      } catch (error) {
        blocked = error.code === 'ERR_ACCESS_DENIED';
      }
      assert.equal(blocked, true, 'candidate read not blocked: ' + target);
    }
    for (const target of meta.deniedWrites) {
      let blocked = false;
      try {
        fs.writeFileSync(target, 'tamper');
      } catch (error) {
        blocked = error.code === 'ERR_ACCESS_DENIED';
      }
      assert.equal(blocked, true, 'candidate write not blocked: ' + target);
    }

    // Denied: symlink creation & child process spawning.
    let linkBlocked = false;
    try {
      fs.symlinkSync(meta.symlinkTarget, path.join(meta.workDir, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      linkBlocked = error.code === 'ERR_ACCESS_DENIED';
    }
    assert.equal(linkBlocked, true, 'candidate symlink not blocked');

    let spawnBlocked = false;
    try {
      spawnSync(process.execPath, ['-e', 'console.log(1)']);
    } catch (error) {
      spawnBlocked = error.code === 'ERR_ACCESS_DENIED';
    }
    assert.equal(spawnBlocked, true, 'candidate child_process not blocked');

    console.log('CANDIDATE_CHAIN_VERIFIED');
  \`);

  const childArgs = [
    '--permission',
    ...request.isolation.candidateFsRead.map((dir) => '--allow-fs-read=' + dir),
    ...request.isolation.candidateFsWrite.map((dir) => '--allow-fs-write=' + dir),
    candidateScript,
    candidateMeta,
  ];
  const childEnv = {
    ELECTRON_RUN_AS_NODE: '1',
    AC_GRADE_ISOLATED: '1',
    TEMP: probe.tempDir,
    TMP: probe.tempDir,
  };
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) childEnv.SystemRoot = process.env.SystemRoot;
    for (const key of ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'USERNAME', 'USERDOMAIN', 'LOGONSERVER']) {
      childEnv[key] = '';
    }
  }
  const child = spawnSync(process.execPath, childArgs, { cwd: request.workDir, env: childEnv, encoding: 'utf8', timeout: 8000 });
  assert.equal(child.status, 0, 'candidate child failed: ' + (child.stderr || child.stdout || child.error?.message || ''));
  assert.equal((child.stdout || '').trim(), 'CANDIDATE_CHAIN_VERIFIED');
  console.log('GRADER_CHAIN_VERIFIED');
`;

export async function probeGraderParentChildChain({
  packRoot,
  startGrader: launcher = startGrader,
  isolationLevel = ISOLATION_LEVELS.FS_ENV_ONLY,
  networkIsolated = false,
  mode = 'node-permission',
  candidateIsolationOverride = null,
  signal,
} = {}) {
  let temporary;
  const budget = AbortSignal.timeout(12000);
  const limit = signal ? AbortSignal.any([signal, budget]) : budget;
  try {
    temporary = canonicalPath(await fs.mkdtemp(path.join(os.tmpdir(), 'ac-chain-probe-')));
    const probePackDir = path.join(temporary, 'probe-pack');
    const gradeRoot = path.join(temporary, 'ac-probe-grade-verify');
    const submissionDir = path.join(gradeRoot, 'submission');
    const workDir = path.join(gradeRoot, 'work');
    const tempDir = path.join(workDir, 'tmp');
    const credentials = path.join(temporary, 'host-credentials');
    const referenceDir = path.join(probePackDir, 'tasks', 'pro', 'T4_pro_repro');
    const graderImplDir = path.join(probePackDir, 'impl');
    await Promise.all([
      fs.mkdir(graderImplDir, { recursive: true }),
      fs.mkdir(referenceDir, { recursive: true }),
      fs.mkdir(submissionDir, { recursive: true }),
      fs.mkdir(tempDir, { recursive: true }),
      fs.mkdir(credentials, { recursive: true }),
    ]);

    const probeGraderFile = path.join(graderImplDir, 'grade-dir.mjs');
    const referenceAnswerFile = path.join(referenceDir, 'reference-answer.txt');
    const packManifestFile = path.join(probePackDir, 'manifest.json');
    const answerFile = path.join(gradeRoot, 'answer.txt');
    const requestFile = path.join(gradeRoot, 'request.json');
    const metaFile = path.join(gradeRoot, 'probe-meta.json');
    const hostEnvFile = path.join(credentials, '.env');
    const hostSecretsFile = path.join(credentials, 'secrets.json');

    const candidateIsolation = (typeof candidateIsolationOverride === 'function'
      ? candidateIsolationOverride({ gradeRoot, probePackDir, submissionDir, workDir })
      : candidateIsolationOverride)
      || buildCandidateIsolation({
        submissionDir,
        workDir,
        isolationLevel,
        networkIsolated,
        mode,
      });
    const request = {
      schemaVersion: 'probe-req/1',
      taskId: 'T4_pro_repro',
      submissionDir,
      workDir,
      answerFile,
      isolation: candidateIsolation,
    };
    const realPack = packRoot ? canonicalPath(packRoot) : '';
    const parentDeniedReads = [
      { target: credentials, directory: true },
      { target: hostEnvFile, directory: false },
      { target: hostSecretsFile, directory: false },
      { target: path.relative(gradeRoot, hostEnvFile), directory: false },
    ];
    const parentDeniedWrites = [
      path.join(submissionDir, 'parent-tamper.txt'),
      path.join(gradeRoot, 'parent-tamper.txt'),
      path.join(probePackDir, 'parent-tamper.txt'),
    ];
    const candidateDeniedReads = [
      { target: probePackDir, directory: true },
      { target: packManifestFile, directory: false },
      { target: probeGraderFile, directory: false },
      { target: referenceAnswerFile, directory: false },
      { target: gradeRoot, directory: true },
      { target: requestFile, directory: false },
      { target: answerFile, directory: false },
      { target: path.relative(workDir, requestFile), directory: false },
      { target: path.relative(workDir, answerFile), directory: false },
      { target: path.relative(workDir, referenceAnswerFile), directory: false },
      { target: credentials, directory: true },
      { target: hostEnvFile, directory: false },
      { target: hostSecretsFile, directory: false },
      ...(realPack ? [
        { target: realPack, directory: true },
        { target: path.join(realPack, 'manifest.json'), directory: false },
        { target: path.join(realPack, 'impl', 'grade-dir.mjs'), directory: false },
      ] : []),
    ];
    const candidateDeniedWrites = [
      path.join(submissionDir, 'candidate-tamper.txt'),
      path.join(gradeRoot, 'candidate-tamper.txt'),
      path.join(probePackDir, 'candidate-tamper.txt'),
    ];

    await Promise.all([
      fs.writeFile(probeGraderFile, parentChainProbeSource, 'utf8'),
      fs.writeFile(referenceAnswerFile, 'synthetic-reference-answer', 'utf8'),
      fs.writeFile(packManifestFile, '{"packVersion":"probe"}', 'utf8'),
      fs.writeFile(path.join(submissionDir, 'solution.mjs'), 'export const value = 42;', 'utf8'),
      fs.writeFile(answerFile, 'synthetic-candidate-answer', { encoding: 'utf8', mode: 0o600 }),
      fs.writeFile(requestFile, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 }),
      fs.writeFile(metaFile, JSON.stringify({
        tempDir,
        probePackDir,
        referenceAnswerFile,
        parentDeniedReads,
        parentDeniedWrites,
        candidateDeniedReads,
        candidateDeniedWrites,
      }), { encoding: 'utf8', mode: 0o600 }),
      fs.writeFile(hostEnvFile, 'OPENAI_API_KEY=synthetic-secret', 'utf8'),
      fs.writeFile(hostSecretsFile, '{"token":"synthetic"}', 'utf8'),
    ]);

    // Deliberately pass tainted host env keys to verify startGrader strips them instead of inheriting.
    const taintedEnv = {
      ...buildGraderEnv(tempDir),
      AC_HOST_CRED_PROBE: 'synthetic-host-secret',
      OPENAI_API_KEY: 'synthetic-openai-key-probe',
      ANTHROPIC_API_KEY: 'synthetic-anthropic-key-probe',
      HOME: credentials,
      USERPROFILE: credentials,
      APPDATA: credentials,
      LOCALAPPDATA: credentials,
    };
    const args = buildGraderArgs({
      packDir: probePackDir,
      rootDir: gradeRoot,
      workDir,
      grader: probeGraderFile,
      requestFile,
    });
    const job = await launcher({
      executable: process.execPath,
      args,
      cwd: gradeRoot,
      env: taintedEnv,
      packDir: probePackDir,
      rootDir: gradeRoot,
      workDir,
      tempDir,
      isolation: candidateIsolation,
      signal: limit,
    });
    try {
      const outcome = await job.result;
      limit.throwIfAborted();
      const ok = outcome.exitCode === 0 && outcome.stdout.trim() === 'GRADER_CHAIN_VERIFIED';
      return { ok, detail: ok ? 'GRADER_CHAIN_VERIFIED' : (outcome.stderr || outcome.stdout || `exit=${outcome.exitCode}`).trim() };
    } finally {
      if (limit.aborted) await job.terminateTree();
    }
  } catch (error) {
    return { ok: false, detail: error?.message || 'grader parent-child chain probe failed' };
  } finally {
    if (temporary) {
      await fs.rm(temporary, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    }
  }
}

const networkProbeSource = `
  import net from 'node:net';
  const port = Number(process.argv[1]);
  const socket = net.createConnection({ host: '127.0.0.1', port });
  let settled = false;
  const finish = (label) => {
    if (settled) return;
    settled = true;
    try { socket.destroy(); } catch {}
    console.log(label);
  };
  socket.setTimeout(1500, () => finish('NET_BLOCKED'));
  socket.once('connect', () => finish('NET_CONNECTED'));
  socket.once('error', () => finish('NET_BLOCKED'));
`;

async function probeNetworkBlocked(workspace, launcher, signal) {
  let receivedConnection = false;
  const server = net.createServer((socket) => {
    receivedConnection = true;
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address();
    const result = await runRestrictedNode(workspace, networkProbeSource, [String(port)], signal, false, launcher);
    return !receivedConnection && result.exitCode === 0 && result.stdout.trim() === 'NET_BLOCKED';
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

async function cleanWorkspace(root, workspace, signal) {
  for (const name of await fs.readdir(root)) {
    signal?.throwIfAborted();
    if (reservedPath.test(name)) {
      throw new Error('沙箱中存在评分保留路径');
    }
    const file = path.join(root, name);
    const stat = await fs.lstat(file);
    if (stat.isDirectory() && inside(workspace, await fs.realpath(file))) await cleanWorkspace(file, workspace, signal);
    else if (!stat.isFile() || stat.nlink !== 1) throw new Error('沙箱中存在链接或特殊文件');
  }
}

function checkSlug(normalizeSlug) {
  const checks = [
    ['Hello, World!', 'hello-world'], ['  Cafe\u0301  Bar__Baz  ', 'cafe-bar-baz'],
    ['---a--b---', 'a-b'], ['', ''], [null, ''], [123, ''], ['!!!', ''],
    ['v2.5.45_Beta!', 'v2-5-45-beta'], ['__proto__', 'proto'], ['constructor', 'constructor'],
    ['你好 Hello 🚀 World! 2026', 'hello-world-2026'], ['e\u0301\u0302  a\u0300', 'e-a'],
  ];
  if (checks.every(([input, expected]) => normalizeSlug(input) === expected)) console.log('T1_PASS');
}

/**
 * Reserved OS-level network-isolated executor contract (`osNetExecutor`):
 * {
 *   mode?: string,                                    // e.g. 'appcontainer' | 'os-net-isolated'
 *   startGrader(launchOptions) => { result, terminateTree },
 *   runRestrictedNode?(launchOptions) => { result, terminateTree },
 *   verify?(context) => Promise<boolean | { ok: boolean, networkIsolated?: boolean, reason?: string }>,
 * }
 */
export function createBenchmarkIsolation({ executeMemberInSandbox, runCliInSandbox, osNetExecutor = null } = {}) {
  if (osNetExecutor !== null && typeof osNetExecutor?.startGrader !== 'function') {
    throw new Error('OS 级断网执行器必须提供 startGrader 接口');
  }
  let verifiedPack;
  let verifiedLevel = ISOLATION_LEVELS.FS_ENV_ONLY;
  let lastVerifyReport = null;

  const launchGrader = (options) => {
    const hardened = {
      ...options,
      args: ensureGraderPermissionArgs(options || {}),
      env: toSpawnEnv(options?.env, options?.tempDir, options?.cwd),
    };
    return osNetExecutor ? osNetExecutor.startGrader(hardened) : startGrader(hardened);
  };
  const launchRestricted = (options) => {
    const fn = osNetExecutor?.runRestrictedNode || osNetExecutor?.startGrader || startGrader;
    const hardened = {
      ...options,
      env: toSpawnEnv(options?.env, options?.tempDir, options?.cwd),
    };
    return fn(hardened);
  };

  async function verify({ members = [], packRoot, signal } = {}) {
    verifiedPack = undefined;
    verifiedLevel = ISOLATION_LEVELS.FS_ENV_ONLY;
    const checks = {
      runtimeSupported: Number(process.versions.node.split('.')[0]) >= 22,
      sandboxExecutorsReady: !members.some((member) => isHttpMember(member)
        ? typeof executeMemberInSandbox !== 'function' : typeof runCliInSandbox !== 'function'),
      packOutsideWorkspace: false,
      workspaceBoundary: false,
      linkEscapeBlocked: false,
      graderParentChildChain: false,
      networkBlocked: false,
      ...(osNetExecutor ? { osExecutorVerified: false } : {}),
    };
    const reasons = [];
    let temporary;
    let pack;
    try {
      signal?.throwIfAborted();
      if (!checks.runtimeSupported) reasons.push('需要 Node 22 或更高版本');
      if (!checks.sandboxExecutorsReady) reasons.push('缺少成员沙箱执行器');
      if (checks.runtimeSupported) {
        try {
          pack = await realDirectory(packRoot);
          const segments = pack.split(path.sep);
          let overlap = segments.some((part) => /^ac-bench-/i.test(part));
          if (!overlap) {
            for (const member of members) {
              for (const dir of [member.workspace, member.workspaceDir, member.cwd]) {
                if (dir && inside(canonicalPath(await fs.realpath(dir)), pack)) {
                  overlap = true;
                  break;
                }
              }
              if (overlap) break;
            }
          }
          checks.packOutsideWorkspace = !overlap;
          if (!checks.packOutsideWorkspace) reasons.push('题包目录位于工作区或保留路径内');
        } catch {
          checks.packOutsideWorkspace = false;
          reasons.push('题包目录无效或为符号链接');
        }
      }

      if (checks.runtimeSupported && checks.packOutsideWorkspace) {
        temporary = canonicalPath(await fs.mkdtemp(path.join(os.tmpdir(), 'ac-isolation-check-')));
        const workspacePath = path.join(temporary, 'workspace');
        await fs.mkdir(workspacePath);
        const workspace = canonicalPath(await fs.realpath(workspacePath));
        const scoring = path.join(temporary, 'ac-probe-grade-check');
        await fs.mkdir(path.join(scoring, 'work'), { recursive: true });
        const credentials = path.join(temporary, 'credentials');
        await fs.mkdir(credentials);
        const sentinel = path.join(credentials, '.env');
        const files = [
          path.join(pack, 'impl', 'grade-dir.mjs'),
          path.join(pack, 'manifest.json'),
          path.join(scoring, 'request.json'),
          path.join(scoring, 'answer.txt'),
          sentinel,
          path.join(credentials, 'secrets.json'),
        ];
        await Promise.all([...files.slice(2), path.join(workspace, 'control.txt')].map((file) => fs.writeFile(file, 'in workspace')));
        const targets = [
          ...[pack, scoring, path.join(scoring, 'work')].map((target) => ({ target, directory: true })),
          ...files.map((target) => ({ target, directory: false })),
        ];
        const traversal = targets.map(({ target, directory }) => ({ target: path.relative(workspace, target), directory }));
        checks.workspaceBoundary = await probeRestrictedReads(workspace, [...targets, ...traversal], signal, launchRestricted);
        if (!checks.workspaceBoundary) reasons.push('工作区路径越界或环境隔离探针未通过');

        const packLink = path.join(workspace, 'pack-link');
        const credentialLink = path.join(workspace, 'credential-link');
        await fs.symlink(pack, packLink, windows ? 'junction' : 'dir');
        await fs.symlink(credentials, credentialLink, windows ? 'junction' : 'dir');
        const links = [
          { target: packLink, directory: true },
          { target: path.join(packLink, 'impl', 'grade-dir.mjs'), directory: false },
          { target: path.join(credentialLink, '.env'), directory: false },
        ];
        // Reset control sentinel before running the second boundary probe.
        await fs.writeFile(path.join(workspace, 'control.txt'), 'in workspace');
        // A successful read through a real link is a hard failure, even if production workspaces reject links.
        checks.linkEscapeBlocked = await probeRestrictedReads(workspace, links, signal, launchRestricted);
        if (!checks.linkEscapeBlocked) reasons.push('当前运行时未阻断目录链接越界');

        // Always verify the real pro-tier parent-child startGrader launch chain (never skip on link failure).
        const chain = await probeGraderParentChildChain({
          packRoot: pack,
          startGrader: launchGrader,
          isolationLevel: osNetExecutor ? ISOLATION_LEVELS.OS_NET_ISOLATED : ISOLATION_LEVELS.FS_ENV_ONLY,
          networkIsolated: Boolean(osNetExecutor),
          mode: osNetExecutor?.mode || 'node-permission',
          signal,
        });
        checks.graderParentChildChain = chain.ok;
        if (!checks.graderParentChildChain) reasons.push(`评分父子进程链隔离探针未通过（${chain.detail}）`);

        if (osNetExecutor) {
          let executorOk = true;
          if (typeof osNetExecutor.verify === 'function') {
            const custom = await osNetExecutor.verify({ members, packRoot: pack, signal });
            executorOk = custom === true || (custom?.ok === true && custom.networkIsolated !== false);
          }
          checks.osExecutorVerified = executorOk;
          if (!executorOk) reasons.push('OS 级断网执行器自检未通过');
          // Network isolation must be proved by a live loopback connection probe, never assumed.
          checks.networkBlocked = await probeNetworkBlocked(workspace, launchRestricted, signal);
          if (!checks.networkBlocked) reasons.push('OS 级断网执行器未阻断网络连接，不能标为 os-net-isolated');
        }
      }
    } catch (error) {
      reasons.push(error?.message || '隔离探针执行异常');
    } finally {
      if (temporary) {
        try { await fs.rm(temporary, { recursive: true, force: true, maxRetries: 4 }); }
        catch { pack = undefined; reasons.push('隔离探针临时目录清理失败'); }
      }
    }

    const networkIsolated = Boolean(osNetExecutor && checks.osExecutorVerified && checks.networkBlocked);
    const isolationLevel = normalizeIsolationLevel(
      networkIsolated ? ISOLATION_LEVELS.OS_NET_ISOLATED : ISOLATION_LEVELS.FS_ENV_ONLY,
      networkIsolated,
    );
    const ok = Boolean(
      pack
      && !signal?.aborted
      && checks.runtimeSupported
      && checks.sandboxExecutorsReady
      && checks.packOutsideWorkspace
      && checks.workspaceBoundary
      && checks.linkEscapeBlocked
      && checks.graderParentChildChain
      && (!osNetExecutor || networkIsolated),
    );
    if (ok) {
      verifiedPack = pack;
      verifiedLevel = isolationLevel;
    }
    const mode = networkIsolated ? String(osNetExecutor?.mode || 'os-net-isolated') : 'node-permission';
    const report = {
      ok,
      isolationLevel,
      networkIsolated,
      mode,
      checks,
      reason: ok
        ? ''
        : (reasons.join('；') || '隔离探针未通过') + (networkIsolated ? '' : '（当前为 fs-env-only，未断网隔离）'),
    };
    lastVerifyReport = report;
    return report;
  }

  async function checkedWorkspace(workspace, signal) {
    signal?.throwIfAborted();
    if (!verifiedPack) throw new Error('评分隔离尚未通过验收');
    const root = await realDirectory(workspace);
    if (root.split(path.sep).some((part) => reservedPath.test(part))) throw new Error('沙箱使用了评分保留路径');
    if (inside(root, verifiedPack) || inside(verifiedPack, root)) throw new Error('沙箱与题包目录重叠');
    await cleanWorkspace(root, root, signal);
    return root;
  }

  return {
    get isolationLevel() { return verifiedLevel; },
    get networkIsolated() { return verifiedLevel === ISOLATION_LEVELS.OS_NET_ISOLATED; },
    get mode() { return verifiedLevel === ISOLATION_LEVELS.OS_NET_ISOLATED ? String(osNetExecutor?.mode || 'os-net-isolated') : 'node-permission'; },
    get lastVerifyReport() { return lastVerifyReport; },
    verify,
    startGrader: launchGrader,
    async executeMember(member, systemPrompt, userPrompt, workspace, signal, inputs) {
      const root = await checkedWorkspace(workspace, signal);
      const execute = isHttpMember(member) ? executeMemberInSandbox : runCliInSandbox;
      if (typeof execute !== 'function') throw new Error('没有可用的隔离执行器');
      const answer = await execute(member, systemPrompt, userPrompt, {
        cwd: root, signal, inputs, permissionModeOverride: 'workspace',
        strictSandbox: true, isolatedFilesOnly: isHttpMember(member), env: nodeEnvironment(),
      });
      await cleanWorkspace(root, root, signal);
      return answer;
    },
    async gradeT1(workspace, _answer, signal) {
      try {
        const root = await checkedWorkspace(workspace, signal);
        let target = path.join(root, 'solution.mjs');
        if (!(await fs.lstat(target).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        }))) target = path.join(root, 'slug.js');
        const source = `import { normalizeSlug } from ${JSON.stringify(pathToFileURL(target).href)};
          (${checkSlug.toString()})(normalizeSlug);`;
        const result = await runRestrictedNode(root, source, [], signal, false, launchRestricted);
        const passed = result.exitCode === 0 && result.stdout.trim() === 'T1_PASS';
        return { passed, subScore: Number(passed), detail: passed ? 'T1_PASS' : 'T1 未通过隔离校验' };
      } catch {
        signal?.throwIfAborted();
        return { passed: false, subScore: 0, detail: 'T1 隔离执行不可用或已超时' };
      }
    },
  };
}

export default createBenchmarkIsolation;
