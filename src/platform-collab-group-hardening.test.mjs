import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isCollabEnvBlockedText, parseReviewVerdict } from './collab/verdict.js';
import { extractReadonlyWorkspaceSummary } from './platform-collab-groups.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('isCollabEnvBlockedText & parseReviewVerdict classify CreateProcessWithLogonW and dsh --sandbox failures as envBlocked', () => {
  for (const sample of [
    '执行失败：CreateProcessWithLogonW failed: 2',
    'DeepSeek Harness CLI 不支持 --sandbox 沙箱参数，严格沙箱模式下拒绝降级裸跑',
    '工具层阻塞：无法创建进程，也无法打开资源管理器',
    '无法启动 PowerShell 子进程',
  ]) {
    assert.equal(isCollabEnvBlockedText(sample), true, `expected envBlocked for: ${sample}`);
    const verdict = parseReviewVerdict(`VERDICT: BLOCKED\n${sample}`);
    assert.equal(verdict.passed, false);
    assert.equal(verdict.envBlocked, true);
  }
});

test('extractReadonlyWorkspaceSummary ignores attachment/backup/media noise and surfaces code directories via BFS', () => {
  const ws = makeTempDir('collab-summary-bfs-');
  try {
    // Noise directories & binary assets that used to crowd out source directories
    fs.mkdirSync(path.join(ws, '.collab-attachments', 'room_1'), { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(ws, '.collab-attachments', 'room_1', `shot_${i}.png`), 'png');
    }
    fs.mkdirSync(path.join(ws, '_backup_before_airy_20261127'), { recursive: true });
    fs.writeFileSync(path.join(ws, '_backup_before_airy_20261127', 'legacy.js'), 'export function oldBackup() {}');
    fs.mkdirSync(path.join(ws, '_agent-mail'), { recursive: true });
    fs.writeFileSync(path.join(ws, '_agent-mail', 'run.log'), 'log');
    fs.mkdirSync(path.join(ws, '_apkcheck'), { recursive: true });
    fs.writeFileSync(path.join(ws, '_apkcheck', 'AndroidManifest.xml'), '<manifest/>');
    fs.writeFileSync(path.join(ws, 'app.min.js'), 'console.log(1);');
    fs.writeFileSync(path.join(ws, 'app.js.bak-20261201'), 'export function staleBak() {}');
    fs.writeFileSync(path.join(ws, 'cover.jpg'), 'jpg');

    // Real source files (nested inside normal folders & Chinese folders)
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'export function bootstrapApp() { return true; }\n');
    fs.mkdirSync(path.join(ws, '开发', '摸底测题'), { recursive: true });
    fs.writeFileSync(path.join(ws, '开发', '摸底测题', 'grade.mjs'), 'export async function gradeSubmission() {}\n');

    const summary = extractReadonlyWorkspaceSummary(ws, 1800);
    assert.match(summary, /src\/app\.js/);
    assert.match(summary, /开发\/摸底测题\/grade\.mjs/);
    assert.match(summary, /bootstrapApp/);
    assert.match(summary, /gradeSubmission/);
    assert.doesNotMatch(summary, /\.collab-attachments/);
    assert.doesNotMatch(summary, /_backup_before_airy/);
    assert.doesNotMatch(summary, /_agent-mail/);
    assert.doesNotMatch(summary, /_apkcheck/);
    assert.doesNotMatch(summary, /app\.min\.js/);
    assert.doesNotMatch(summary, /\.bak-20261201/);
    assert.doesNotMatch(summary, /cover\.jpg/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('platform-collab, groups, and relay encode all 8 audit fixes without breaking legacy contracts', () => {
  const appRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const collabSrc = fs.readFileSync(path.join(appRoot, 'src', 'platform-collab.js'), 'utf8');
  const groupsSrc = fs.readFileSync(path.join(appRoot, 'src', 'platform-collab-groups.js'), 'utf8');
  const relaySrc = fs.readFileSync(path.join(appRoot, 'src', 'platform-collab-relay.js'), 'utf8');

  // 1. dsh --sandbox fallback permits workspace/full while blocking readonly strictSandbox
  assert.match(collabSrc, /if \(strictSandbox && permMode === 'readonly'\) \{\s*return reject\(Object\.assign\(new Error\('DeepSeek Harness CLI 不支持 --sandbox 沙箱参数，严格沙箱模式下拒绝降级裸跑'\)/);
  assert.match(collabSrc, /!\(dshSandboxUnsupported && !\(strictSandbox && permMode === 'readonly'\)\)/);

  // 2 & 3. Env-block short-circuit, Windows CreateProcessWithLogonW fast-fail + tip, and reviewerCrashed halt
  assert.match(collabSrc, /const allDoersEnvBlocked =/);
  assert.match(collabSrc, /CreateProcessWithLogonW/);
  assert.match(collabSrc, /const reviewerCrashed = revTask\.status === 'error'/);

  // 4. Stale pausedRun cleared on startLocalWorkflowRun
  const startFnMatch = collabSrc.match(/async function startLocalWorkflowRun\([\s\S]{0,1200}if \(room\.pausedRun\)/);
  assert.ok(startFnMatch, 'startLocalWorkflowRun must clear stale room.pausedRun');

  // 5. Explicit empty-task greeting plan bypasses 容错单派
  assert.match(collabSrc, /const explicitEmptyPlanText =/);
  assert.match(collabSrc, /主控助理已直接回复（本轮无需派工）/);

  // 6. Deliverable headings distinguish testGate / envBlocked from review failure while keeping 未通过审查
  assert.match(collabSrc, /环境\/沙箱受阻（未完成 v\$\{nextVersion\}）/);
  assert.match(collabSrc, /测试门禁未全绿（草稿 v\$\{nextVersion\}）/);
  assert.match(collabSrc, /⚠️ \*\*未通过审查（草稿 v\$\{nextVersion\}）\*\*/);

  // 8. Dual-lead sync & contract launch prompts explain built-in artifact zone & post-work merge
  assert.match(groupsSrc, /本平台已内置「协作组公共产物区」与「战后自动合拢」功能/);
  assert.match(relaySrc, /本平台已内置「协作组公共产物区」与「战后自动合拢」功能/);
});
