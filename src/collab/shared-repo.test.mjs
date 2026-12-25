import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  getWorkspaceGitStatus,
  runWorkspaceGitAction,
  validateGitRefName,
  validateSharedRepoConfig,
} from './shared-repo.js';
import { isCollabInternalPath } from './worktree.js';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

test('validateSharedRepoConfig: 校验 URL/分支并严禁写入凭证或注入参数', () => {
  const okHttps = validateSharedRepoConfig({
    remoteUrl: 'https://github.com/example-org/agent-chat.git',
    remoteName: 'origin',
    baseBranch: 'main',
    branchPrefix: 'collab/',
    notes: '双线协作用',
  });
  assert.equal(okHttps.remoteUrl, 'https://github.com/example-org/agent-chat.git');
  assert.equal(okHttps.baseBranch, 'main');
  assert.equal(okHttps.branchPrefix, 'collab/');

  const okSsh = validateSharedRepoConfig({ remoteUrl: 'git@github.com:org/repo.git' });
  assert.equal(okSsh.remoteUrl, 'git@github.com:org/repo.git');

  const cleared = validateSharedRepoConfig({ remoteUrl: '' });
  assert.equal(cleared.remoteUrl, '');

  assert.throws(
    () => validateSharedRepoConfig({ remoteUrl: 'https://user:ghp_secretToken123456@github.com/org/repo.git' }),
    /禁止在共享仓库 URL 中嵌入账号或 PAT/
  );
  assert.throws(
    () => validateSharedRepoConfig({ remoteUrl: '-u=ext::sh -c id' }),
    /不合法/
  );
  assert.throws(() => validateGitRefName('../escape'), /不合法/);
  assert.throws(() => validateGitRefName('feat.lock'), /不合法/);
  assert.throws(() => validateGitRefName('has space'), /不合法/);
});

test('shared-repo 双向协同端到端（bind / branch / commit 敏感拦截 / push 保护 / fetch / ff-only pull）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-shared-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bareDir = path.join(root, 'remote.git');
  const wfA = path.join(root, 'wfA');
  const wfB = path.join(root, 'wfB');
  fs.mkdirSync(bareDir, { recursive: true });
  git(bareDir, ['init', '--bare']);
  git(bareDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

  fs.mkdirSync(wfA, { recursive: true });
  git(wfA, ['init']);
  git(wfA, ['config', 'user.name', 'HostA']);
  git(wfA, ['config', 'user.email', 'a@local']);
  git(wfA, ['checkout', '-B', 'main']);
  fs.writeFileSync(path.join(wfA, 'README.md'), '# init\n', 'utf8');
  git(wfA, ['add', 'README.md']);
  git(wfA, ['commit', '-m', 'init main']);
  const bareUrl = `file:///${bareDir.replace(/\\/g, '/')}`;
  git(wfA, ['remote', 'add', 'origin', bareUrl]);
  git(wfA, ['push', '-u', 'origin', 'main']);

  git(root, ['clone', bareUrl, wfB]);
  git(wfB, ['config', 'user.name', 'HostB']);
  git(wfB, ['config', 'user.email', 'b@local']);

  const repoCfg = {
    remoteUrl: bareUrl,
    remoteName: 'origin',
    baseBranch: 'main',
    branchPrefix: 'collab/',
  };

  // .collab-shared/ 绝不污染工作区脏文件检测或 worktree diff
  fs.mkdirSync(path.join(wfA, '.collab-shared'), { recursive: true });
  fs.writeFileSync(path.join(wfA, '.collab-shared', 'contract.md'), 'spec', 'utf8');
  assert.equal(isCollabInternalPath('.collab-shared/contract.md'), true);
  const stClean = await getWorkspaceGitStatus(wfA, repoCfg);
  assert.equal(stClean.isGitRepo, true);
  assert.equal(stClean.totalChanges, 0);
  assert.equal(stClean.remoteMatched, true);

  // 未提交 .env 时禁止安全提交
  fs.writeFileSync(path.join(wfA, '.env'), 'SECRET_KEY=topsecret\n', 'utf8');
  await assert.rejects(
    () => runWorkspaceGitAction(wfA, repoCfg, { action: 'commit', commitMessage: 'oops env' }),
    (err) => err.status === 403 && /安全拦截/.test(err.message)
  );
  fs.rmSync(path.join(wfA, '.env'));

  // 基准分支 main 上默认拦截直推，切到协作分支后放行推送
  fs.writeFileSync(path.join(wfA, 'api.js'), 'export const ping = () => "ok";\n', 'utf8');
  const committedA = await runWorkspaceGitAction(wfA, repoCfg, { action: 'commit', commitMessage: 'add api.js' });
  assert.equal(committedA.ok, true);
  await assert.rejects(
    () => runWorkspaceGitAction(wfA, repoCfg, { action: 'push' }),
    (err) => err.status === 409 && /BASE_BRANCH_PROTECTED|基准分支/.test(`${err.code}:${err.message}`)
  );

  await runWorkspaceGitAction(wfA, repoCfg, { action: 'checkout-branch', branch: 'collab/line-a' });
  const pushedA = await runWorkspaceGitAction(wfA, repoCfg, { action: 'push' });
  assert.equal(pushedA.status.branch, 'collab/line-a');

  // B 侧先拉取并切到同名远程分支
  await runWorkspaceGitAction(wfB, repoCfg, { action: 'fetch' });
  const checkedB = await runWorkspaceGitAction(wfB, repoCfg, { action: 'checkout-branch', branch: 'collab/line-a' });
  assert.equal(checkedB.status.branch, 'collab/line-a');
  assert.equal(fs.existsSync(path.join(wfB, 'api.js')), true);

  // A 侧再推一笔提交，验证 B 侧有未提交改动时拦截 pull，清洁后快进 pull 成功
  fs.writeFileSync(path.join(wfA, 'api.js'), 'export const ping = () => "v2";\n', 'utf8');
  await runWorkspaceGitAction(wfA, repoCfg, { action: 'commit', commitMessage: 'bump api v2' });
  await runWorkspaceGitAction(wfA, repoCfg, { action: 'push' });

  fs.writeFileSync(path.join(wfB, 'api.js'), 'dirty local change', 'utf8');
  await assert.rejects(
    () => runWorkspaceGitAction(wfB, repoCfg, { action: 'pull' }),
    (err) => err.status === 409 && /未提交改动/.test(err.message)
  );
  git(wfB, ['checkout', '--', 'api.js']);

  const pulledB = await runWorkspaceGitAction(wfB, repoCfg, { action: 'pull' });
  assert.equal(pulledB.ok, true);
  assert.match(fs.readFileSync(path.join(wfB, 'api.js'), 'utf8'), /"v2"/);

  // bind-remote 冲突保护与强制替换测试
  const wfC = path.join(root, 'wfC');
  fs.mkdirSync(wfC, { recursive: true });
  git(wfC, ['init']);
  const bound1 = await runWorkspaceGitAction(wfC, repoCfg, { action: 'bind-remote' });
  assert.equal(bound1.status.remoteMatched, true);
  const bound2 = await runWorkspaceGitAction(wfC, repoCfg, { action: 'bind-remote' });
  assert.equal(bound2.alreadyBound, true);

  const altCfg = { ...repoCfg, remoteUrl: 'https://github.com/other-org/other-repo.git' };
  await assert.rejects(
    () => runWorkspaceGitAction(wfC, altCfg, { action: 'bind-remote' }),
    (err) => err.status === 409
  );
  const replaced = await runWorkspaceGitAction(wfC, altCfg, { action: 'bind-remote', replaceRemote: true });
  assert.equal(replaced.status.remoteMatched, true);
});
