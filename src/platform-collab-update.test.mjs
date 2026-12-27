import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createCollabUpdateManager } from './platform-collab-update.js';

const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const UI = ['collab-studio.js', 'collab-studio.css'];
function put(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function makeFixture(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-update-test-'));
  const root = fs.realpathSync(tempRoot);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const data = path.join(root, 'data');
  const mirror = path.join(root, 'mirror');
  const appUi = path.join(app, 'platform-ui');
  const targets = [path.join(root, 'u1'), path.join(root, 'u2')];
  for (const dir of [appUi, ...targets]) fs.mkdirSync(dir, { recursive: true });
  for (const file of UI) {
    put(path.join(appUi, file), `base-${file}`);
    for (const target of targets) put(path.join(target, file), `base-${file}`);
  }
  for (const target of targets) put(path.join(target, 'index.html'), UI.map(file => `<script src="/${file}?v=base"></script>`).join('\n'));
  fs.mkdirSync(mirror, { recursive: true });
  execFileSync('git', ['init'], { cwd: mirror, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'fixture@local'], { cwd: mirror, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: mirror, stdio: 'ignore' });
  for (const file of UI) put(path.join(mirror, 'platform-ui', file), `base-${file}`);
  put(path.join(mirror, 'src/platform-collab-memory-ui.test.mjs'), 'test(\'fixture\',()=>{});');
  put(path.join(mirror, 'src/platform-collab-memory.test.mjs'), 'test(\'fixture\',()=>{});');
  put(path.join(mirror, 'src/platform-collab-workflow.test.mjs'), 'test(\'fixture\',()=>{});');
  execFileSync('git', ['add', '-A'], { cwd: mirror, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: mirror, stdio: 'ignore' });
  return { root, app, data, mirror, targets };
}
function mockFetch(targets, corruptOnVersion = '') {
  return async url => {
    const value = String(url);
    const isFirst = value.includes(':3320');
    const root = isFirst ? targets[0] : targets[1];
    if (value.includes('/api/local-bot-status') || value.includes('/api/collab-health') || value === 'http://127.0.0.1:3322/') return new Response('ok', { status: 200 });
    if (value.includes('/app/')) return new Response(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { status: 200 });
    const name = path.basename(value.split('?')[0]);
    if (['collab-studio.js', 'collab-studio.css'].includes(name)) {
      const bytes = fs.readFileSync(path.join(root, name));
      if (corruptOnVersion && value.includes(`?v=${corruptOnVersion}`)) return new Response('wrong asset', { status: 200 });
      return new Response(bytes, { status: 200 });
    }
    return new Response('missing', { status: 404 });
  };
}

test('auto UI updater defaults off and requires review, completed tasks, and clean UI-only change set', async t => {
  const f = makeFixture(t);
  const manager = createCollabUpdateManager({ appRoot: f.app, runtimeRoot: f.data, mirrorRoot: f.mirror, uiTargets: f.targets, runTests: async () => ({ ok: true }), fetchImpl: mockFetch(f.targets), allowAnyMirrorRoot: true });
  const snapshot = await manager.captureWorkspaceSnapshot({ id: 'r', workspaceDir: f.mirror });
  put(path.join(f.mirror, 'platform-ui/collab-studio.js'), 'ui-next');
  assert.equal((await manager.applyLocalUi({ room: { id: 'r', autoApplyLocalUi: false }, beforeSnapshot: snapshot, reviewPassed: true })).reason, 'AUTO_UPDATE_DISABLED');
  assert.equal((await manager.applyLocalUi({ room: { id: 'r', autoApplyLocalUi: true, enableReview: true, tasks: [] }, beforeSnapshot: snapshot, reviewPassed: false })).reason, 'REVIEW_NOT_PASSED');
  const enabledRoom = { id: 'r', workspaceDir: f.mirror, autoApplyLocalUi: true, enableReview: true, tasks: [{ status: 'done' }], autoApplyLocalUiBaseline: manager.captureUiBaseline() };
  const result = await manager.applyLocalUi({ room: enabledRoom, beforeSnapshot: snapshot, reviewPassed: true });
  assert.equal(result.applied, true, JSON.stringify(result));
  for (const root of [f.app]) assert.equal(fs.readFileSync(path.join(root, 'platform-ui/collab-studio.js'), 'utf8'), 'ui-next');
  for (const root of f.targets) assert.equal(fs.readFileSync(path.join(root, 'collab-studio.js'), 'utf8'), 'ui-next');
  assert.ok(fs.existsSync(result.backupRoot));
});

test('non-UI modifications and baseline drift block automatic updates', async t => {
  const f = makeFixture(t);
  const manager = createCollabUpdateManager({ appRoot: f.app, runtimeRoot: f.data, mirrorRoot: f.mirror, uiTargets: f.targets, runTests: async () => ({ ok: true }), fetchImpl: mockFetch(f.targets), allowAnyMirrorRoot: true });
  const before = await manager.captureWorkspaceSnapshot({ id: 'r', workspaceDir: f.mirror });
  put(path.join(f.mirror, 'platform-ui/collab-studio.js'), 'ui-next');
  put(path.join(f.mirror, 'src/platform-collab.js'), 'backend changed');
  const room = { id: 'r', workspaceDir: f.mirror, autoApplyLocalUi: true, enableReview: true, tasks: [{ status: 'done' }] };
  const nonUiResult = await manager.applyLocalUi({ room, beforeSnapshot: before, reviewPassed: true });
  assert.equal(nonUiResult.applied, false);
  assert.equal(nonUiResult.skipped, true);
  assert.equal(nonUiResult.rolledBack, false);
  assert.equal(nonUiResult.reason, 'NON_UI_CHANGES_IN_RUN');
  assert.ok(nonUiResult.files?.includes('src/platform-collab.js'));

  const f2 = makeFixture(t);
  const manager2 = createCollabUpdateManager({ appRoot: f2.app, runtimeRoot: f2.data, mirrorRoot: f2.mirror, uiTargets: f2.targets, runTests: async () => ({ ok: true }), fetchImpl: mockFetch(f2.targets), allowAnyMirrorRoot: true });
  const before2 = await manager2.captureWorkspaceSnapshot({ id: 'r', workspaceDir: f2.mirror });
  put(path.join(f2.mirror, 'platform-ui/collab-studio.js'), 'ui-next');
  const room2 = { id: 'r', workspaceDir: f2.mirror, autoApplyLocalUi: true, enableReview: true, tasks: [{ status: 'done' }], autoApplyLocalUiBaseline: manager2.captureUiBaseline() };
  fs.writeFileSync(path.join(f2.targets[0], 'collab-studio.js'), 'user changed');
  const driftResult = await manager2.applyLocalUi({ room: room2, beforeSnapshot: before2, reviewPassed: true });
  assert.equal(driftResult.applied, false);
  assert.equal(driftResult.skipped, false);
  assert.equal(driftResult.rolledBack, false);
  assert.equal(driftResult.reason, 'INSTALLED_BASELINE_MISMATCH');
});

test('failed served hash validation rolls back app, overrides, and index tags', async t => {
  const f = makeFixture(t);
  const manager = createCollabUpdateManager({ appRoot: f.app, runtimeRoot: f.data, mirrorRoot: f.mirror, uiTargets: f.targets, runTests: async () => ({ ok: true }), fetchImpl: mockFetch(f.targets, 'h' + digest(Buffer.from('ui-next')).slice(0, 8)) });
  const before = await manager.captureWorkspaceSnapshot({ id: 'r', workspaceDir: f.mirror });
  put(path.join(f.mirror, 'platform-ui/collab-studio.js'), 'ui-next');
  const room = { id: 'r', workspaceDir: f.mirror, autoApplyLocalUi: true, enableReview: true, tasks: [{ status: 'done' }], autoApplyLocalUiBaseline: manager.captureUiBaseline() };
  const result = await manager.applyLocalUi({ room, beforeSnapshot: before, reviewPassed: true });
  assert.equal(result.applied, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.reason, 'ASSET_HASH_MISMATCH');
  assert.equal(fs.readFileSync(path.join(f.app, 'platform-ui/collab-studio.js'), 'utf8'), 'base-collab-studio.js');
  for (const root of f.targets) {
    assert.equal(fs.readFileSync(path.join(root, 'collab-studio.js'), 'utf8'), 'base-collab-studio.js');
  }
  for (const root of f.targets) assert.match(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), /v=base/);
});

test('pre-write failures report accurate reason without false rollback and mirrorRoots allowlist supports multiple repos', async t => {
  const f1 = makeFixture(t);
  const f2 = makeFixture(t);
  const f3 = makeFixture(t);
  const manager = createCollabUpdateManager({
    appRoot: f1.app,
    runtimeRoot: f1.data,
    mirrorRoots: [f1.mirror, f2.mirror],
    uiTargets: f1.targets,
    runTests: async () => ({ ok: true }),
    fetchImpl: mockFetch(f1.targets),
    allowAnyMirrorRoot: false,
  });
  const missingSnapResult = await manager.applyLocalUi({
    room: { id: 'r', workspaceDir: f1.mirror, autoApplyLocalUi: true, enableReview: true, tasks: [{ status: 'done' }] },
    beforeSnapshot: null,
    beforeSnapshotError: 'UNTRUSTED_MIRROR',
    reviewPassed: true,
  });
  assert.equal(missingSnapResult.applied, false);
  assert.equal(missingSnapResult.skipped, true);
  assert.equal(missingSnapResult.rolledBack, false);
  assert.equal(missingSnapResult.reason, 'UNTRUSTED_MIRROR');

  const snap1 = await manager.captureWorkspaceSnapshot({ id: 'r1', workspaceDir: f1.mirror });
  const snap2 = await manager.captureWorkspaceSnapshot({ id: 'r2', workspaceDir: f2.mirror });
  assert.equal(snap1.root, path.resolve(f1.mirror));
  assert.equal(snap2.root, path.resolve(f2.mirror));
  await assert.rejects(() => manager.captureWorkspaceSnapshot({ id: 'r3', workspaceDir: f3.mirror }), /UNTRUSTED_MIRROR/);
});

test('dual same-basename ui-override targets back up inside runtimeRoot without collision', async t => {
  const f = makeFixture(t);
  const targets = [path.join(f.root, 'clientA', 'ui-override'), path.join(f.root, 'clientB', 'ui-override')];
  for (const dir of targets) {
    for (const file of UI) put(path.join(dir, file), `base-${file}`);
    put(path.join(dir, 'index.html'), UI.map(file => `<script src="/${file}?v=base"></script>`).join('\n'));
  }
  const manager = createCollabUpdateManager({ appRoot: f.app, runtimeRoot: f.data, mirrorRoot: f.mirror, uiTargets: targets, runTests: async () => ({ ok: true }), fetchImpl: mockFetch(targets), allowAnyMirrorRoot: true });
  const before = await manager.captureWorkspaceSnapshot({ id: 'r', workspaceDir: f.mirror });
  put(path.join(f.mirror, 'platform-ui/collab-studio.js'), 'ui-dual-next');
  const room = { id: 'r', workspaceDir: f.mirror, autoApplyLocalUi: true, enableReview: true, tasks: [{ status: 'done' }], autoApplyLocalUiBaseline: manager.captureUiBaseline() };
  const result = await manager.applyLocalUi({ room, beforeSnapshot: before, reviewPassed: true });
  assert.equal(result.applied, true);
  assert.ok(path.resolve(result.backupRoot).startsWith(path.resolve(f.data)));
  for (const dir of targets) assert.equal(fs.readFileSync(path.join(dir, 'collab-studio.js'), 'utf8'), 'ui-dual-next');
});

test('explicit memory apply plan blocks wrong phrase and stale scheduler/tools conflicts', async t => {
  const f = makeFixture(t);
  const phaseFiles = [
    'README.md',
    'src/platform-collab-memory.js',
    'src/platform-collab-memory.test.mjs',
    'src/platform-collab.js',
    'src/platform-collab-tools.js',
    'src/platform-collab-memory-ui.test.mjs',
  ];
  for (const rel of phaseFiles) {
    put(path.join(f.app, rel), rel === 'src/platform-collab-tools.js' ? "const tool = { name: 'restart_service' };" : `installed-${rel}`);
    put(path.join(f.mirror, rel), `mirror-old-${rel}`);
  }
  execFileSync('git', ['add', '-A'], { cwd: f.mirror, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'phase1'], { cwd: f.mirror, stdio: 'ignore' });
  const manager = createCollabUpdateManager({ appRoot: f.app, runtimeRoot: f.data, mirrorRoot: f.mirror, uiTargets: f.targets, allowAnyMirrorRoot: true });
  const room = { id: 'r', ownerId: 'owner1', running: false, workspaceDir: f.mirror };
  const plan = await manager.createExplicitMemoryApplyPlan({ room, ownerId: 'owner1' });
  assert.ok(plan.conflicts.some(c => c.path === 'src/platform-collab-tools.js'));
  await assert.rejects(() => manager.applyExplicitMemoryPlan({ room, ownerId: 'owner1', planId: plan.id, confirmation: 'WRONG' }), /EXPLICIT_CONFIRMATION_REQUIRED/);
  await assert.rejects(() => manager.applyExplicitMemoryPlan({ room, ownerId: 'owner1', planId: plan.id, confirmation: 'APPLY MEMORY PHASE 1 TO THIS DEVICE' }), /MEMORY_FILES_CONFLICT/);
});



