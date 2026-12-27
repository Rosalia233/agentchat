import { localPaths } from './platform-local-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
async function readGit(args, options) {
  const { stdout } = await execFileAsync('git', args, { timeout: 10000, maxBuffer: 8 * 1024 * 1024, ...options });
  return stdout;
}
async function snapshotHash(file) {
  const digest = crypto.createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
    return digest.digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return 'missing';
    throw err;
  }
}
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const UI_FILES = Object.freeze(['platform-ui/collab-studio.js', 'platform-ui/collab-studio.css']);
const MEMORY_UI_FILES = Object.freeze(['src/platform-collab-memory.js', ...UI_FILES]);
// Fixed Phase-1 bundle. Never accept a model-supplied file list instead of this.
export const MEMORY_PHASE1_FILES = Object.freeze([
  'README.md',
  'src/platform-collab-memory.js',
  'src/platform-collab-memory.test.mjs',
  'src/platform-collab.js',
  'src/platform-collab-tools.js',
  'src/platform-collab-memory-ui.test.mjs',
  ...UI_FILES,
]);
const DEFAULT_APP = localPaths.app;
const DEFAULT_DATA = localPaths.data;
const DEFAULT_MIRRORS = Object.freeze([
  'D:/AgentChat-LocalBots/agentchat-v3-staging',
  'D:/AgentChat-BugFix',
  'D:/deepseek/agent-chat-audit/collab-memory-mirror-20261201',
]);
const AUTO_UPDATE_SKIP_REASONS = new Set([
  'NON_UI_CHANGES_IN_RUN',
  'NO_UI_CHANGES',
  'UNTRUSTED_MIRROR',
  'RUN_SNAPSHOT_MISSING',
  'MIRROR_GIT_REQUIRED',
]);
const DEFAULT_NODE = localPaths.node;
const DEFAULT_TARGETS = [localPaths.profile, localPaths.data].map(root => path.join(root, 'ui-override'));
const FIXED_TEST_FILES = Object.freeze([
  'src/platform-collab-memory-ui.test.mjs',
  'src/platform-collab-memory.test.mjs',
  'src/platform-collab-workflow.test.mjs',
]);
const MEMORY_UI_TESTS = Object.freeze([
  'src/platform-collab-memory-ui.test.mjs',
  'src/platform-collab-memory.test.mjs',
]);

function fail(code, details = '') { throw Object.assign(new Error(code), { code, details }); }
function relPath(value) {
  const rel = String(value || '').replace(/\\/g, '/');
  if (!rel || path.posix.isAbsolute(rel) || rel.split('/').some(part => !part || part === '.' || part === '..')) fail('INVALID_PATH', rel);
  return rel;
}
function inside(root, rel) {
  const resolvedRoot = path.resolve(root);
  const normalized = relPath(rel);
  const target = path.resolve(resolvedRoot, ...normalized.split('/'));
  const relative = path.relative(resolvedRoot, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) fail('PATH_ESCAPE', normalized);
  let cursor = path.parse(resolvedRoot).root;
  for (const part of path.resolve(resolvedRoot).slice(cursor.length).split(path.sep).filter(Boolean).concat(normalized.split('/'))) {
    cursor = path.join(cursor, part);
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) fail('SYMLINK_BLOCKED', cursor);
  }
  return target;
}
function fileHash(file) { return hash(fs.readFileSync(file)); }
function atomicWrite(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, contents, { flag: 'wx' });
  try {
    if (process.platform === 'win32' && fs.existsSync(file)) {
      const displaced = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.old`;
      fs.renameSync(file, displaced);
      try { fs.renameSync(temp, file); fs.rmSync(displaced, { force: true }); }
      catch (error) { try { fs.renameSync(displaced, file); } catch {} throw error; }
    } else fs.renameSync(temp, file);
  } catch (error) { try { fs.rmSync(temp, { force: true }); } catch {} throw error; }
}
function listTargets(uiTargets) {
  return [...new Set(uiTargets.map(p => path.resolve(p)))].filter(p => fs.existsSync(path.join(p, 'index.html')));
}

function writeResumeTicket(dataRoot, roomId, note) {
  const file = path.join(dataRoot, 'collab', 'resume-tickets.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(file, 'utf8')) || []; } catch {}
  if (!Array.isArray(rows)) rows = [];
  const now = Date.now();
  rows = rows.filter(row => row && now - Number(row.createdAt || 0) < 30 * 60 * 1000 && row.roomId !== roomId);
  rows.push({ id: `rt_${now.toString(36)}`, roomId, member: '', note, targets: ['collab-3323'], createdAt: now });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(rows, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

export function createCollabUpdateManager({
  appRoot = DEFAULT_APP,
  dataRoot = DEFAULT_DATA,
  runtimeRoot = null,
  mirrorRoot = '',
  mirrorRoots = null,
  nodeBin = DEFAULT_NODE,
  uiTargets = DEFAULT_TARGETS,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  runTests = null,
  verifyBaseline = null,
  allowAnyMirrorRoot = false,
} = {}) {
  const app = path.resolve(appRoot);
  const readOnlyArchive = /(?:^|[\\/])app\.asar(?:[\\/]|$)/i.test(app);
  const nodeExec = (bin, args, opts) => execFileAsync(bin, args, process.versions.electron && bin === process.execPath
    ? { ...opts, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } } : opts);
  const data = path.resolve(runtimeRoot || dataRoot);
  const trustedMirrors = (Array.isArray(mirrorRoots) && mirrorRoots.length
    ? mirrorRoots
    : (mirrorRoot ? [mirrorRoot] : DEFAULT_MIRRORS)
  ).map(p => path.resolve(p));
  const normReal = (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
  const samePath = (a, b) => (process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b);
  const isTrustedMirror = (candidate) => {
    const resolved = path.resolve(String(candidate || ''));
    return trustedMirrors.some(allowed => samePath(resolved, allowed));
  };
  const updateLock = new Set();

  async function assertMirror(candidate) {
    const root = path.resolve(String(candidate || ''));
    if ((!allowAnyMirrorRoot && !isTrustedMirror(root)) || !fs.existsSync(path.join(root, '.git'))) fail('UNTRUSTED_MIRROR');
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: root, windowsHide: true, timeout: 5000 });
    const actual = normReal(root);
    const reported = normReal(path.resolve(stdout.trim()));
    if (!samePath(reported, actual)) fail('MIRROR_ROOT_MISMATCH');
    return root;
  }

  function captureBaseline() {
    const roots = [app, ...listTargets(uiTargets)];
    const baseline = {};
    for (const rel of UI_FILES) {
      baseline[rel] = Object.fromEntries(roots.flatMap(root => {
        const file = inside(root, rel.replace(/^platform-ui\//, ''));
        return fs.existsSync(file) ? [[path.resolve(root), fileHash(file)]] : [];
      }));
    }
    return baseline;
  }

  async function fixedTests(sourceRoot, changedFiles = UI_FILES) {
    const jsFiles = changedFiles.filter(file => file.endsWith('.js'));
    for (const file of jsFiles) {
      await nodeExec(nodeBin, ['--check', inside(sourceRoot, file)], { cwd: sourceRoot, windowsHide: true, timeout: 30000 });
    }
    const logs = [];
    for (const file of FIXED_TEST_FILES) {
      const testFile = inside(sourceRoot, file);
      if (!fs.existsSync(testFile)) fail('REQUIRED_TEST_MISSING', file);
      const { stdout } = await nodeExec(nodeBin, ['--test', testFile], { cwd: sourceRoot, windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      logs.push({ file, stdout: String(stdout || '').slice(-4000) });
    }
    return { syntaxFiles: jsFiles, tests: logs };
  }

  async function verifyUiAsset(base, rel, version, expectedHash) {
    const page = await fetchImpl(`${base}/app/`, { cache: 'no-store' });
    if (!page.ok) fail('PAGE_HEALTH_FAILED', `${base}/app/ ${page.status}`);
    const html = await page.text();
    const name = path.basename(rel);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = html.match(new RegExp(`${escaped}\\?v=([^"'\\s>]+)`))?.[1];
    if (found !== version) fail('ASSET_TAG_MISMATCH', `${base}/${name}`);
    const response = await fetchImpl(`${base}/${name}?v=${version}`, { cache: 'no-store' });
    if (!response.ok || hash(Buffer.from(await response.arrayBuffer())) !== expectedHash) fail('ASSET_HASH_MISMATCH', `${base}/${name}`);
    return { page: page.status, asset: response.status, file: name, version };
  }

  async function runUiTests(sourceRoot, changedFiles) {
    if (typeof runTests === 'function') return runTests(sourceRoot, changedFiles);
    return fixedTests(sourceRoot, changedFiles);
  }

  async function assertInstallBaseline(rel, targetRoots, expected) {
    for (const root of targetRoots) {
      const destination = inside(root, rel.replace(/^platform-ui\//, ''));
      if (!fs.existsSync(destination) || fileHash(destination) !== expected[path.resolve(root)]) fail('INSTALLED_BASELINE_MISMATCH', `${root}/${rel}`);
    }
    return true;
  }

  async function writeUiIndexTags(targetRoots, changed) {
    for (const root of targetRoots.filter(target => fs.existsSync(path.join(target, 'index.html')))) {
      const index = path.join(root, 'index.html');
      let html = fs.readFileSync(index, 'utf8');
      for (const item of changed) {
        const name = path.basename(item.rel).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tag = `h${item.sha256.slice(0, 8)}`;
        html = html.replace(new RegExp(`(${name})\\?v=[^"'\\s>]+`, 'g'), `$1?v=${tag}`);
      }
      atomicWrite(index, html);
    }
  }

  async function makeLocalUiManifest({ room, beforeSnapshot, beforeSnapshotError = '' }) {
    if (!beforeSnapshot || beforeSnapshot.roomId !== room.id) fail(beforeSnapshotError || 'RUN_SNAPSHOT_MISSING');
    const sourceRoot = path.resolve(room.workspaceDir || '');
    if (!allowAnyMirrorRoot && !isTrustedMirror(sourceRoot)) fail('UNTRUSTED_MIRROR');
    const worktrees = (await readGit(['worktree', 'list', '--porcelain'], { cwd: sourceRoot, windowsHide: true, timeout: 10000, encoding: 'utf8' }));
    const realSource = normReal(sourceRoot);
    const registered = worktrees.split(/\r?\n/).filter(line => line.startsWith('worktree '))
      .map(line => normReal(path.resolve(line.slice(9))));
    if (!allowAnyMirrorRoot && registered.some(worktree => !samePath(worktree, realSource))) fail('UNRESOLVED_WORKTREE_PRESENT');
    const currentSnapshot = await captureWorkspaceSnapshot(room);
    if (currentSnapshot.root !== sourceRoot || beforeSnapshot.root !== sourceRoot) fail('WORKSPACE_CHANGED');
    const changed = [];
    for (const rel of UI_FILES) {
      const current = currentSnapshot.hashes[rel];
      if (current === 'missing') {
        if (beforeSnapshot.hashes[rel] !== 'missing') fail('UI_FILE_DELETED', rel);
        continue;
      }
      if (beforeSnapshot.hashes[rel] !== current) changed.push({ rel, sha256: current, source: inside(sourceRoot, rel) });
    }
    const other = currentSnapshot.changedPaths.filter(rel => !UI_FILES.includes(rel));
    if (other.length) {
      const list = other.slice(0, 20);
      throw Object.assign(new Error('NON_UI_CHANGES_IN_RUN'), { code: 'NON_UI_CHANGES_IN_RUN', details: list.join(', '), files: list });
    }
    if (!changed.length) fail('NO_UI_CHANGES');
    const targetRoots = [app, ...listTargets(uiTargets)];
    const files = changed.map(item => ({
      ...item,
      baseline: Object.fromEntries(targetRoots.map(root => {
        const target = root === app ? inside(root, item.rel) : inside(root, item.rel.replace(/^platform-ui\//, ''));
        if (!fs.existsSync(target)) fail('UI_TARGET_MISSING', target);
        return [path.resolve(root), fileHash(target)];
      })),
    }));
    return { roomId: room.id, sourceRoot, files, targetRoots };
  }

  function backup(files, label) {
    const stamp = `${now().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const backupRoot = path.join(data, 'collab', 'update-backups', `${stamp}-${label}`);
    const saved = [];
    const rootSlots = new Map();
    for (const { root, target, rel } of files) {
      const unique = path.resolve(target);
      if (saved.some(item => item.target === unique)) continue;
      const rootKey = path.resolve(root);
      if (!rootSlots.has(rootKey)) rootSlots.set(rootKey, `${rootSlots.size}-${path.basename(rootKey)}`);
      const existed = fs.existsSync(unique);
      const copy = path.join(backupRoot, rootSlots.get(rootKey), relPath(rel));
      if (existed) { fs.mkdirSync(path.dirname(copy), { recursive: true }); fs.copyFileSync(unique, copy, fs.constants.COPYFILE_EXCL); }
      saved.push({ target: unique, copy, existed });
    }
    return { backupRoot, saved };
  }

  function restore(saved) {
    const errors = [];
    for (const item of [...saved].reverse()) {
      try {
        const srcCopy = item.copy || item.backup;
        if (item.existed) fs.copyFileSync(srcCopy, item.target);
        else fs.rmSync(item.target, { force: true });
      }
      catch (cause) { errors.push(`${item.target}: ${cause.message}`); }
    }
    return errors;
  }

  async function applyLocalUi({ room, beforeSnapshot, beforeSnapshotError = '', reviewPassed }) {
    if (readOnlyArchive) return { applied: false, skipped: true, reason: 'PACKAGED_READ_ONLY' };
    if (room?.autoApplyLocalUi !== true) return { applied: false, skipped: true, reason: 'AUTO_UPDATE_DISABLED' };
    if (!reviewPassed || room.enableReview !== true) return { applied: false, skipped: true, reason: 'REVIEW_NOT_PASSED' };
    if (!Array.isArray(room.tasks) || room.tasks.some(task => task.status !== 'done')) return { applied: false, skipped: true, reason: 'TASKS_NOT_COMPLETE' };
    const lock = 'ui:global';
    if (updateLock.has(lock)) return { applied: false, skipped: true, reason: 'UPDATE_ALREADY_RUNNING' };
    updateLock.add(lock);
    let saved = [];
    let backupRoot = '';
    try {
      const manifest = await makeLocalUiManifest({ room, beforeSnapshot, beforeSnapshotError });
      const uiTargetsPresent = listTargets(uiTargets);
      if (!uiTargetsPresent.length) fail('UI_TARGETS_MISSING');
      const allRoots = [app, ...uiTargetsPresent];
      for (const item of manifest.files) {
        const stored = room.autoApplyLocalUiBaseline?.[item.rel];
        if (!stored) fail('AUTO_UPDATE_BASELINE_MISSING', item.rel);
        for (const root of allRoots) {
          const target = root === app ? inside(root, item.rel) : inside(root, item.rel.replace(/^platform-ui\//, ''));
          if (!fs.existsSync(target) || fileHash(target) !== stored[path.resolve(root)]) fail('INSTALLED_BASELINE_MISMATCH', `${root}/${item.rel}`);
        }
      }
      await runUiTests(manifest.sourceRoot, manifest.files.map(item => item.rel));
      const saveFiles = manifest.files.flatMap(item => [
        { root: app, target: inside(app, item.rel), rel: item.rel },
        ...uiTargetsPresent.map(root => ({ root, target: inside(root, item.rel.replace(/^platform-ui\//, '')), rel: item.rel.replace(/^platform-ui\//, '') })),
      ]);
      for (const root of uiTargetsPresent) saveFiles.push({ root, target: path.join(root, 'index.html'), rel: 'index.html' });
      ({ backupRoot, saved } = backup(saveFiles, 'auto-ui'));
      for (const item of manifest.files) {
        const bytes = fs.readFileSync(item.source);
        atomicWrite(inside(app, item.rel), bytes);
        for (const root of uiTargetsPresent) atomicWrite(inside(root, item.rel.replace(/^platform-ui\//, '')), bytes);
      }
      await writeUiIndexTags(uiTargetsPresent, manifest.files);
      const probes = [];
      for (const base of ['http://127.0.0.1:3320', 'http://127.0.0.1:3322']) {
        const response = await fetchImpl(`${base}/app/`, { cache: 'no-store' });
        if (!response.ok) fail('PAGE_HEALTH_FAILED', `${base}/app/ ${response.status}`);
        const html = await response.text();
        for (const item of manifest.files) {
          const name = path.basename(item.rel);
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const version = html.match(new RegExp(`${escaped}\\?v=([^"'\\s>]+)`))?.[1];
          const expectedTag = `h${item.sha256.slice(0, 8)}`;
          if (version !== expectedTag) fail('ASSET_TAG_MISMATCH', `${base}/${name}`);
          const asset = await fetchImpl(`${base}/${name}?v=${version}`, { cache: 'no-store' });
          if (!asset.ok || hash(Buffer.from(await asset.arrayBuffer())) !== item.sha256) fail('ASSET_HASH_MISMATCH', `${base}/${name}`);
        }
        probes.push({ base, status: response.status });
      }
      for (const url of ['http://127.0.0.1:3320/api/local-bot-status', 'http://127.0.0.1:3322/', 'http://127.0.0.1:3323/api/collab-health']) {
        const response = await fetchImpl(url, { cache: 'no-store' });
        if (!response.ok) fail('SERVICE_HEALTH_FAILED', `${url} ${response.status}`);
        probes.push({ url, status: response.status });
      }
      const nextBaseline = { ...(room.autoApplyLocalUiBaseline || {}) };
      for (const item of manifest.files) {
        const perTarget = {};
        for (const root of allRoots) {
          const targetFile = root === app ? inside(root, item.rel) : inside(root, item.rel.replace(/^platform-ui\//, ''));
          perTarget[path.resolve(root)] = fileHash(targetFile);
        }
        nextBaseline[item.rel] = perTarget;
      }
      return { applied: true, target: 'local-ui-only', backupRoot, changed: manifest.files.map(({ rel, sha256 }) => ({ rel, sha256 })), probes, nextBaseline, cloud: 'not touched', verifiedAt: now().toISOString() };
    } catch (cause) {
      const reason = cause.code || cause.message;
      if (!saved.length) {
        return {
          applied: false,
          skipped: AUTO_UPDATE_SKIP_REASONS.has(reason),
          rolledBack: false,
          reason,
          ...(Array.isArray(cause.files) && cause.files.length ? { files: cause.files } : {}),
          rollbackErrors: [],
          backupRoot: '',
          cloud: 'not touched',
        };
      }
      return {
        applied: false,
        skipped: false,
        rolledBack: true,
        reason,
        rollbackErrors: restore(saved),
        backupRoot,
        cloud: 'not touched',
      };
    } finally { updateLock.delete(lock); }
  }

  function captureUiBaseline() {
    const roots = [app, ...listTargets(uiTargets)];
    const result = {};
    for (const rel of UI_FILES) {
      result[rel] = {};
      for (const root of roots) {
        const file = root === app ? inside(root, rel) : inside(root, rel.replace(/^platform-ui\//, ''));
        if (fs.existsSync(file)) result[rel][path.resolve(root)] = fileHash(file);
      }
    }
    return result;
  }

  async function captureWorkspaceSnapshot(room) {
    const root = path.resolve(String(room?.workspaceDir || ''));
    if (!allowAnyMirrorRoot && !isTrustedMirror(root)) fail('UNTRUSTED_MIRROR');
    if (!fs.existsSync(path.join(root, '.git'))) fail('MIRROR_GIT_REQUIRED');
    const tracked = (await readGit(['diff', '--name-only', '-z', 'HEAD'], { cwd: root, windowsHide: true, timeout: 10000, encoding: 'buffer' })).toString('utf8').split('\0').filter(Boolean);
    const untracked = (await readGit(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, windowsHide: true, timeout: 10000, encoding: 'buffer' })).toString('utf8').split('\0').filter(Boolean);
    const deleted = (await readGit(['ls-files', '--deleted', '-z'], { cwd: root, windowsHide: true, timeout: 10000, encoding: 'buffer' })).toString('utf8').split('\0').filter(Boolean);
    const changedPaths = [...new Set([...tracked, ...untracked, ...deleted].map(rel => rel.replace(/\\/g, '/')).filter(rel => !rel.startsWith('.collab-worktrees/')))];
    const hashes = {};
    for (const rel of [...new Set([...MEMORY_PHASE1_FILES, ...UI_FILES])]) {
      const file = inside(root, rel);
      hashes[rel] = await snapshotHash(file);
    }
    if (root !== path.resolve(String(room.workspaceDir || ''))) fail('WORKSPACE_CHANGED');
    return { roomId: room.id, root, hashes, changedPaths, capturedAt: now().toISOString() };
  }

  const preparedPlans = new Map();

  async function createExplicitMemoryApplyPlan({ room, ownerId }) {
    if (String(room?.ownerId) !== String(ownerId)) fail('ROOM_FORBIDDEN');
    if (room?.running) fail('ROOM_RUNNING');
    const root = await assertMirror(room.workspaceDir);
    const baselineCommit = (await readGit(['rev-parse', 'HEAD'], { cwd: root, windowsHide: true, encoding: 'utf8' })).trim();
    const tracked = (await readGit(['ls-tree', '-r', '--name-only', baselineCommit], { cwd: root, windowsHide: true, encoding: 'utf8' })).split(/\r?\n/).filter(Boolean);
    const trackedSet = new Set(tracked);
    const changed = [];
    const conflicts = [];
    for (const rel of MEMORY_PHASE1_FILES) {
      const source = inside(root, rel);
      if (!fs.existsSync(source)) fail('MIRROR_FILE_MISSING', rel);
      const installed = inside(app, rel);
      const installedHash = fs.existsSync(installed) ? fileHash(installed) : 'missing';
      const sourceHash = fileHash(source);
      if (installedHash === sourceHash) continue;
      const mirrorBaselineHash = trackedSet.has(rel)
        ? hash((await readGit(['show', `${baselineCommit}:${rel}`], { cwd: root, windowsHide: true, encoding: 'buffer' })))
        : 'missing';
      let semanticConflict = false;
      if (rel === 'src/platform-collab.js' && fs.existsSync(installed)) {
        const installedText = fs.readFileSync(installed, 'utf8');
        const mirrorText = fs.readFileSync(source, 'utf8');
        semanticConflict = (installedText.includes('function groupPlannedTasksForExecution') && !mirrorText.includes('function groupPlannedTasksForExecution'))
          || (installedText.includes('async function requestServiceRestart') && !mirrorText.includes('async function requestServiceRestart'));
      }
      if (rel === 'src/platform-collab-tools.js' && fs.existsSync(installed)) {
        const installedText = fs.readFileSync(installed, 'utf8');
        const mirrorText = fs.readFileSync(source, 'utf8');
        semanticConflict = (installedText.includes("name: 'restart_service'") && !mirrorText.includes("name: 'restart_service'"))
          || (installedText.includes('function stripQuotedLiterals') && !mirrorText.includes('function stripQuotedLiterals'));
      }
      if (semanticConflict || (installedHash !== mirrorBaselineHash && sourceHash !== mirrorBaselineHash)) conflicts.push({ path: rel, installedHash, currentHash: installedHash, sourceHash, mirrorBaselineHash, reason: semanticConflict ? 'mirror lacks newer installed scheduler/tool safety changes' : 'installed and mirror both diverged from the captured mirror baseline' });
      changed.push({ path: rel, sourceHash, installedHash, currentHash: installedHash, mirrorBaselineHash });
    }
    const untracked = (await readGit(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, windowsHide: true, encoding: 'buffer' })).toString('utf8').split('\0').filter(Boolean);
    const unexpected = untracked.map(rel => rel.replace(/\\/g, '/')).filter(rel => !rel.startsWith('.collab-worktrees/') && !MEMORY_PHASE1_FILES.includes(rel));
    if (unexpected.length) fail('UNAPPROVED_MIRROR_FILES', unexpected.slice(0, 20).join(', '));
    const baselineHashes = Object.fromEntries(changed.map(row => [row.path, row.mirrorBaselineHash]));
    const plan = { id: crypto.randomUUID(), roomId: room.id, ownerId: String(ownerId), sourceRoot: root, files: changed, conflicts, baselineHashes, createdAt: Date.now(), expiresAt: Date.now() + 5 * 60 * 1000 };
    plan.integrity = hash(JSON.stringify({ id: plan.id, roomId: plan.roomId, ownerId: plan.ownerId, sourceRoot: plan.sourceRoot, files: plan.files, conflicts: plan.conflicts, baselineHashes: plan.baselineHashes, expiresAt: plan.expiresAt }));
    preparedPlans.set(plan.id, plan);
    return plan;
  }

  async function applyExplicitMemoryPlan({ room, ownerId, planId = '', plan: passedPlan = null, confirmation }) {
    if (readOnlyArchive) fail('PACKAGED_READ_ONLY', '打包客户端不支持直接写入应用归档');
    if (confirmation !== 'APPLY MEMORY PHASE 1 TO THIS DEVICE') fail('EXPLICIT_CONFIRMATION_REQUIRED');
    if (String(room?.ownerId) !== String(ownerId) || room?.running) fail('ROOM_BUSY_OR_FORBIDDEN');
    const lookupId = String(planId || passedPlan?.id || '');
    const plan = preparedPlans.get(lookupId);
    if (!plan || plan.roomId !== room.id || plan.ownerId !== String(ownerId) || plan.expiresAt < Date.now()) fail('PLAN_EXPIRED');
    const expectedIntegrity = hash(JSON.stringify({ id: plan.id, roomId: plan.roomId, ownerId: plan.ownerId, sourceRoot: plan.sourceRoot, files: plan.files, conflicts: plan.conflicts, baselineHashes: plan.baselineHashes, expiresAt: plan.expiresAt }));
    if (plan.integrity !== expectedIntegrity) fail('PLAN_TAMPERED');
    if (!plan.files.length) return { applied: false, reason: 'ALREADY_CURRENT', cloud: 'not touched' };
    const root = await assertMirror(plan.sourceRoot);
    if (plan.conflicts?.length) fail('MEMORY_FILES_CONFLICT', plan.conflicts.map(item => item.path).join(', '));
    for (const row of plan.files) {
      if (!MEMORY_PHASE1_FILES.includes(row.path)) fail('FILE_NOT_ALLOWED', row.path);
      const source = inside(root, row.path), target = inside(app, row.path);
      if (!fs.existsSync(source) || fileHash(source) !== row.sourceHash) fail('MIRROR_CHANGED', row.path);
      const installedHash = fs.existsSync(target) ? fileHash(target) : 'missing';
      if (installedHash !== row.installedHash) fail('INSTALLED_BASELINE_CHANGED', row.path);
      if (row.installedHash !== 'missing' && row.mirrorBaselineHash !== 'missing' && row.installedHash !== row.mirrorBaselineHash) fail('BASELINE_NOT_REVIEWED', row.path);
    }
    for (const file of MEMORY_UI_TESTS) {
      const test = inside(root, file);
      if (!fs.existsSync(test)) fail('REQUIRED_TEST_MISSING', file);
      await nodeExec(nodeBin, ['--test', test], { cwd: root, windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
    }
    if (plan.files.some(row => /^src\//.test(row.path)) && !fs.existsSync(localPaths.helper)) {
      fail('RESTART_HELPER_MISSING', '此安装缺少本机重载助手，未改动文件');
    }
    const key = `memory:${room.id}`;
    if (updateLock.has(key)) fail('UPDATE_ALREADY_RUNNING');
    updateLock.add(key);
    const backupRoot = path.join(data, 'collab', 'update-backups', `${now().toISOString().replace(/[:.]/g, '-')}-memory-approved`);
    const saved = [];
    try {
      for (const row of plan.files) {
        const target = inside(app, row.path), source = inside(root, row.path);
        if (fs.existsSync(target)) {
          const backupPath = inside(backupRoot, row.path);
          fs.mkdirSync(path.dirname(backupPath), { recursive: true });
          fs.copyFileSync(target, backupPath, fs.constants.COPYFILE_EXCL);
          saved.push({ target, copy: backupPath, backup: backupPath, existed: true });
        } else saved.push({ target, copy: '', backup: '', existed: false });
        atomicWrite(target, fs.readFileSync(source));
      }
      const restartRequired = plan.files.some(row => ['src/platform-collab.js', 'src/platform-collab-memory.js', 'src/platform-collab-tools.js', 'src/platform-collab-update.js'].includes(row.path));
      if (restartRequired) {
        writeResumeTicket(data, room.id, `显式批准应用记忆 Phase 1 后续跑：${plan.files.map(row => row.path).join(', ')}。若续跑开始产生改动，先勿覆盖或重复合并。`);
        const helper = localPaths.helper;
        await nodeExec(nodeBin, [helper, '--target', 'collab-3323', '--room', room.id, '--note', `显式批准应用记忆 Phase 1：${plan.files.map(row => row.path).join(', ')}`], { cwd: path.dirname(helper), windowsHide: true, timeout: 150000, maxBuffer: 2 * 1024 * 1024 });
      }
      const health = await fetchImpl('http://127.0.0.1:3323/api/collab-health', { cache: 'no-store' });
      if (!health.ok) fail('COLLAB_HEALTH_FAILED', String(health.status));
      preparedPlans.delete(plan.id);
      return { applied: true, target: 'local-source-only', files: plan.files.map(row => row.path), backupRoot, restartRequired, health: health.status, cloud: 'not touched' };
    } catch (cause) {
      const rollbackErrors = restore(saved);
      if (saved.length) {
        try {
          writeResumeTicket(data, room.id, `自动回滚后恢复 3323：${cause.code || cause.message}`);
          const helper = localPaths.helper;
          await nodeExec(nodeBin, [helper, '--target', 'collab-3323', '--room', room.id, '--note', `记忆应用失败已回滚并需恢复旧服务源码：${cause.code || cause.message}`], { cwd: path.dirname(helper), windowsHide: true, timeout: 150000, maxBuffer: 2 * 1024 * 1024 });
        } catch (restartError) { rollbackErrors.push(`3323 rollback reload failed: ${restartError.message}`); }
      }
      return { applied: false, rolledBack: true, reason: cause.code || cause.message, rollbackErrors, backupRoot };
    } finally { updateLock.delete(key); }
  }

  return { applyLocalUi, captureUiBaseline, captureWorkspaceSnapshot, createExplicitMemoryApplyPlan, applyExplicitMemoryPlan };
}
