/**
 * AgentChat 协作组共享 Git 仓库协同模块（collab/shared-repo.js）
 *
 * 安全红线：
 *   1. 仅保存仓库远程地址、基准分支、协作分支前缀与备注，严禁在 URL 或元数据中存放账号密码 / PAT；
 *   2. 所有 git CLI 均通过 execFile 传参（禁用 shell）并关闭交互提示（GIT_TERMINAL_PROMPT=0）；
 *   3. commit 自动拦截 .env / secrets.json / 私钥等敏感文件；
 *   4. pull 仅允许清洁工作区下的 --ff-only；push 禁止 --force，且默认拦截直推基准分支。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isSensitivePath, redactSecrets } from '../platform-collab-security.js';
import { isCollabInternalPath } from './worktree.js';

const execFileAsync = promisify(execFile);

const REMOTE_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const REF_NAME_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const SCP_GIT_URL_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~/@+-]+$/;
const UNSAFE_URL_CHAR_RE = /[\s\0\r\n;|&$`'"<>\\]/;

function gitExec(cwd, args, timeoutMs = 15000) {
  return execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

function gitExecBuf(cwd, args, timeoutMs = 15000) {
  return execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'buffer',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

/**
 * 仅当远程 URL 与 AgentChat 服务器同源时，在内存命令参数中注入 Basic 认证头；
 * 绝不落盘到 .git/config，也绝不向 GitHub 等第三方域名发送。
 */
export function buildGitNetworkArgs(args, targetUrl, auth = null) {
  const baseArgs = Array.isArray(args) ? [...args] : [];
  const token = String(auth?.token || '').trim();
  const authOriginRaw = String(auth?.origin || '').trim();
  const urlRaw = String(targetUrl || '').trim();
  if (!token || !authOriginRaw || !/^https?:\/\//i.test(urlRaw)) return baseArgs;
  try {
    const targetOrigin = new URL(urlRaw).origin;
    const expectedOrigin = new URL(authOriginRaw).origin;
    if (targetOrigin !== expectedOrigin) return baseArgs;
  } catch {
    return baseArgs;
  }
  const basicB64 = Buffer.from(`git:${token}`, 'utf8').toString('base64');
  return ['-c', `http.extraHeader=Authorization: Basic ${basicB64}`, ...baseArgs];
}

function ensureCollabSharedExcluded(workspaceDir) {
  try {
    const excludeFile = path.join(workspaceDir, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const prev = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!/(^|\r?\n)\.collab-shared\/?(\r?\n|$)/.test(prev)) {
      const sep = prev && !prev.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(excludeFile, `${prev}${sep}.collab-shared/\n`, 'utf8');
    }
  } catch { /* ignore non-fatal exclude error */ }
}

async function ensureLocalGitIdentity(workspaceDir, actorName = '') {
  let hasName = false;
  let hasEmail = false;
  try {
    const { stdout } = await gitExec(workspaceDir, ['config', '--get', 'user.name'], 4000);
    hasName = Boolean(String(stdout || '').trim());
  } catch { /* unset */ }
  try {
    const { stdout } = await gitExec(workspaceDir, ['config', '--get', 'user.email'], 4000);
    hasEmail = Boolean(String(stdout || '').trim());
  } catch { /* unset */ }
  const cleanActor = String(actorName || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 60) || 'AgentChat User';
  const safeLocalPart = cleanActor.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'collab';
  if (!hasName) {
    try { await gitExec(workspaceDir, ['config', '--local', 'user.name', cleanActor], 4000); } catch { /* ignore */ }
  }
  if (!hasEmail) {
    try { await gitExec(workspaceDir, ['config', '--local', 'user.email', `${safeLocalPart}@agentchat.local`], 4000); } catch { /* ignore */ }
  }
}

function deriveSafeBranchLeaf(actorName, workspaceDir) {
  const fromActor = String(actorName || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[-_]+$/g, '');
  if (fromActor) return fromActor.slice(0, 24);
  const baseName = path.basename(String(workspaceDir || '')).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[-_]+$/g, '');
  if (baseName) return baseName.slice(0, 24);
  return 'work';
}

export function validateGitRefName(name, { allowEmpty = false, label = '分支名' } = {}) {
  const s = String(name || '').trim();
  if (!s) {
    if (allowEmpty) return '';
    throw Object.assign(new Error(`${label}不能为空`), { status: 400 });
  }
  if (!REF_NAME_RE.test(s)
      || s.startsWith('-')
      || s.startsWith('/')
      || s.endsWith('/')
      || s.endsWith('.')
      || s.endsWith('.lock')
      || s.includes('..')
      || s.includes('@{')
      || s.includes('//')) {
    throw Object.assign(new Error(`${label}格式不合法：${s}`), { status: 400 });
  }
  return s;
}

export function validateBranchPrefix(prefix) {
  const raw = String(prefix ?? 'collab/').trim();
  if (!raw) return 'collab/';
  const noTrail = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  validateGitRefName(noTrail, { label: '协作分支前缀' });
  return raw.endsWith('/') ? raw : `${raw}/`;
}

export function sanitizeRemoteUrlForDisplay(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || /^ssh:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.password) u.password = '***';
      if (/^https?:$/i.test(u.protocol) && u.username) {
        u.username = '';
        u.password = '';
      }
      return u.toString();
    } catch {
      return redactSecrets(s);
    }
  }
  return s;
}

export function normalizeGitRemoteUrl(url) {
  const s = sanitizeRemoteUrlForDisplay(url).trim().replace(/\/+$/, '');
  if (!s) return '';
  if (SCP_GIT_URL_RE.test(s)) {
    const colonIdx = s.indexOf(':');
    const hostPart = s.slice(0, colonIdx).toLowerCase();
    const repoPart = s.slice(colonIdx + 1).replace(/\.git$/i, '');
    return `${hostPart}:${repoPart}`;
  }
  try {
    const u = new URL(s);
    u.hostname = u.hostname.toLowerCase();
    u.pathname = u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
    return u.toString();
  } catch {
    return s.replace(/\.git$/i, '');
  }
}

export function validateSharedRepoConfig(input = {}) {
  const rawUrl = String(input?.remoteUrl || '').trim();
  const remoteName = String(input?.remoteName || 'origin').trim() || 'origin';
  if (!REMOTE_NAME_RE.test(remoteName) || remoteName.startsWith('-')) {
    throw Object.assign(new Error('远程仓库别名（如 origin）格式不合法'), { status: 400 });
  }
  const baseBranch = validateGitRefName(input?.baseBranch || 'main', { label: '基准分支' });
  const branchPrefix = validateBranchPrefix(input?.branchPrefix ?? 'collab/');
  const notes = redactSecrets(String(input?.notes || '').trim().slice(0, 400));

  if (!rawUrl) {
    return {
      remoteUrl: '',
      remoteName,
      baseBranch,
      branchPrefix,
      notes,
    };
  }
  if (rawUrl.length > 400 || rawUrl.startsWith('-') || UNSAFE_URL_CHAR_RE.test(rawUrl)) {
    throw Object.assign(new Error('远程仓库地址格式不合法或包含非法字符'), { status: 400 });
  }
  if (/^(?:https?|ssh|file):\/\//i.test(rawUrl)) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw Object.assign(new Error('远程仓库 URL 无法解析'), { status: 400 });
    }
    if (/^https?:$/i.test(parsed.protocol) && (parsed.username || parsed.password)) {
      throw Object.assign(new Error('禁止在共享仓库 URL 中嵌入账号或 PAT 令牌，请在各自电脑使用本地 Git 凭据 / SSH'), { status: 400 });
    }
  } else if (!SCP_GIT_URL_RE.test(rawUrl)) {
    throw Object.assign(new Error('仅支持 https://、ssh://、git@host:path 或 file:// 格式的 Git 仓库地址'), { status: 400 });
  }

  return {
    remoteUrl: rawUrl,
    remoteName,
    baseBranch,
    branchPrefix,
    notes,
  };
}

function parsePorcelainStatusZ(buf) {
  const entries = [];
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  const parts = raw.split('\0');
  let i = 0;
  while (i < parts.length) {
    const rec = parts[i++];
    if (!rec) continue;
    const xy = rec.slice(0, 2);
    const filePath = rec.slice(3).replace(/\\/g, '/');
    if ((xy[0] === 'R' || xy[0] === 'C') && i < parts.length) {
      i += 1; // skip original path in -z output
    }
    if (!filePath || isCollabInternalPath(filePath)) continue;
    entries.push({ xy, relPath: filePath });
  }
  return entries;
}

export async function getWorkspaceGitStatus(workspaceDir, sharedRepo = null) {
  const dir = String(workspaceDir || '').trim();
  if (!dir || !fs.existsSync(dir)) {
    return { isGitRepo: false, reason: '工作区目录不存在' };
  }
  try {
    await gitExec(dir, ['rev-parse', '--is-inside-work-tree'], 6000);
  } catch {
    return { isGitRepo: false, reason: '当前工作区未初始化 Git 仓库' };
  }

  const remoteName = REMOTE_NAME_RE.test(String(sharedRepo?.remoteName || 'origin').trim())
    ? String(sharedRepo?.remoteName || 'origin').trim()
    : 'origin';
  const baseBranch = (() => {
    try {
      return validateGitRefName(sharedRepo?.baseBranch || 'main');
    } catch {
      return 'main';
    }
  })();

  let branch = '';
  let detached = false;
  try {
    const { stdout } = await gitExec(dir, ['branch', '--show-current'], 6000);
    branch = String(stdout || '').trim();
  } catch { /* ignore */ }
  if (!branch) {
    try {
      const { stdout } = await gitExec(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], 6000);
      const abbrev = String(stdout || '').trim();
      if (abbrev === 'HEAD') {
        detached = true;
        branch = '';
      } else {
        branch = abbrev;
      }
    } catch { /* unborn */ }
  }

  let headSha = '';
  try {
    const { stdout } = await gitExec(dir, ['rev-parse', '--short', 'HEAD'], 6000);
    headSha = String(stdout || '').trim();
  } catch { /* unborn repo */ }

  let statusEntries = [];
  try {
    const { stdout } = await gitExecBuf(dir, ['status', '--porcelain=v1', '-z'], 8000);
    statusEntries = parsePorcelainStatusZ(stdout);
  } catch { /* ignore */ }

  let dirtyCount = 0;
  let untrackedCount = 0;
  let stagedCount = 0;
  for (const e of statusEntries) {
    if (e.xy === '??') {
      untrackedCount += 1;
      continue;
    }
    if (e.xy[0] && e.xy[0] !== ' ') stagedCount += 1;
    if (e.xy[1] && e.xy[1] !== ' ') dirtyCount += 1;
  }

  let localRemoteUrl = '';
  try {
    const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
    localRemoteUrl = sanitizeRemoteUrlForDisplay(stdout);
  } catch { /* remote not configured */ }

  const configuredUrl = String(sharedRepo?.remoteUrl || '').trim();
  const remoteMatched = Boolean(
    configuredUrl
    && localRemoteUrl
    && normalizeGitRemoteUrl(configuredUrl) === normalizeGitRemoteUrl(localRemoteUrl)
  );

  let ahead = 0;
  let behind = 0;
  const compareTarget = branch ? `${remoteName}/${branch}` : `${remoteName}/${baseBranch}`;
  for (const candidate of [compareTarget, `${remoteName}/${baseBranch}`]) {
    if (!headSha) break;
    try {
      const { stdout } = await gitExec(dir, ['rev-list', '--left-right', '--count', `${candidate}...HEAD`], 6000);
      const m = String(stdout || '').trim().match(/^(\d+)\s+(\d+)$/);
      if (m) {
        behind = Number(m[1]) || 0;
        ahead = Number(m[2]) || 0;
        break;
      }
    } catch { /* remote branch may not exist yet */ }
  }

  return {
    isGitRepo: true,
    branch,
    detached,
    headSha,
    dirtyCount,
    stagedCount,
    untrackedCount,
    totalChanges: statusEntries.length,
    modifiedFiles: statusEntries.slice(0, 15).map((e) => `${e.xy} ${e.relPath}`),
    remoteName,
    remoteUrl: localRemoteUrl,
    remoteMatched,
    ahead,
    behind,
    baseBranch,
  };
}

export async function runWorkspaceGitAction(
  workspaceDir,
  sharedRepo,
  { action = 'status', branch = '', commitMessage = '', replaceRemote = false, allowBaseBranchPush = false, auth = null, actorName = '' } = {}
) {
  const act = String(action || 'status').trim();
  const cfg = validateSharedRepoConfig(sharedRepo || {});
  const dir = String(workspaceDir || '').trim();
  if (!dir || !fs.existsSync(dir)) {
    throw Object.assign(new Error('工作区目录不存在，无法执行 Git 操作'), { status: 400 });
  }
  const remoteName = cfg.remoteName;

  if (act === 'init-and-bind') {
    if (!cfg.remoteUrl) {
      throw Object.assign(new Error('协作组尚未开启或配置共享仓库'), { status: 400 });
    }
    const beforeCur = await getWorkspaceGitStatus(dir, cfg);
    if (!beforeCur.isGitRepo) {
      try {
        await gitExec(dir, ['init', '-b', cfg.baseBranch], 10000);
      } catch {
        await gitExec(dir, ['init'], 10000);
        await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${cfg.baseBranch}`], 6000);
      }
    }
    ensureCollabSharedExcluded(dir);
    await ensureLocalGitIdentity(dir, actorName);

    let existingUrl = '';
    try {
      const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
      existingUrl = String(stdout || '').trim();
    } catch { /* remote not present */ }

    if (!existingUrl) {
      await gitExec(dir, ['remote', 'add', '--', remoteName, cfg.remoteUrl], 8000);
    } else if (normalizeGitRemoteUrl(existingUrl) !== normalizeGitRemoteUrl(cfg.remoteUrl)) {
      if (!replaceRemote) {
        throw Object.assign(
          new Error(`本地远程 ${remoteName} 已指向其他地址（${sanitizeRemoteUrlForDisplay(existingUrl)}），如需替换请确认覆盖`),
          { status: 409, code: 'REMOTE_CONFLICT' }
        );
      }
      await gitExec(dir, ['remote', 'set-url', '--', remoteName, cfg.remoteUrl], 8000);
    }

    try {
      const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
      const effectiveUrl = String(stdout || '').trim() || cfg.remoteUrl;
      await gitExec(dir, buildGitNetworkArgs(['fetch', '--prune', '--', remoteName], effectiveUrl, auth), 30000);
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      throw Object.assign(
        new Error(`连接共享仓库失败：${redactSecrets(raw.split(/\r?\n/)[0] || '请检查网络或重新登录 AgentChat')}`),
        { status: 409 }
      );
    }

    let keptExistingFiles = false;
    const afterFetch = await getWorkspaceGitStatus(dir, cfg);
    const leaf = deriveSafeBranchLeaf(actorName, dir);
    const personalBranch = validateGitRefName(`${cfg.branchPrefix}member-${leaf}`, { label: '协作分支' });

    if (!afterFetch.headSha) {
      let remoteHasBase = false;
      try {
        await gitExec(dir, ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteName}/${cfg.baseBranch}`], 5000);
        remoteHasBase = true;
      } catch { /* empty remote */ }

      if (remoteHasBase) {
        try {
          await gitExec(dir, ['checkout', '-b', personalBranch, '--track', `${remoteName}/${cfg.baseBranch}`], 15000);
        } catch {
          // 若本地目录已有同名未跟踪文件，保留原有文件不强行覆盖，仅切到安全协作分支头
          keptExistingFiles = true;
          try { await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${personalBranch}`], 6000); } catch { /* ignore */ }
        }
      } else {
        try { await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${personalBranch}`], 6000); } catch { /* ignore */ }
      }
    }

    const status = await getWorkspaceGitStatus(dir, cfg);
    const summary = keptExistingFiles
      ? `已接入共享仓库并拉取远端索引（已保留目录里原有文件未覆盖），分支 ${status.branch || personalBranch}`
      : `已一键接入共享仓库（${status.branch || personalBranch}，免手配密码）`;
    return { ok: true, action: act, keptExistingFiles, summary, status };
  }

  if (act === 'share-folder') {
    if (!cfg.remoteUrl) {
      throw Object.assign(new Error('请先点右上角「✨ 开启代码共享」'), { status: 400 });
    }
    const beforeCur = await getWorkspaceGitStatus(dir, cfg);
    if (!beforeCur.isGitRepo) {
      try {
        await gitExec(dir, ['init', '-b', cfg.baseBranch], 10000);
      } catch {
        await gitExec(dir, ['init'], 10000);
        await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${cfg.baseBranch}`], 6000);
      }
    }
    ensureCollabSharedExcluded(dir);
    await ensureLocalGitIdentity(dir, actorName);

    let existingUrl = '';
    try {
      const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
      existingUrl = String(stdout || '').trim();
    } catch { /* remote not present */ }

    if (!existingUrl) {
      await gitExec(dir, ['remote', 'add', '--', remoteName, cfg.remoteUrl], 8000);
    } else if (normalizeGitRemoteUrl(existingUrl) !== normalizeGitRemoteUrl(cfg.remoteUrl)) {
      if (!replaceRemote) {
        throw Object.assign(
          new Error(`这个文件夹之前连过另一个代码库（${sanitizeRemoteUrlForDisplay(existingUrl)}），是否改连当前共享项目？`),
          { status: 409, code: 'REMOTE_CONFLICT' }
        );
      }
      await gitExec(dir, ['remote', 'set-url', '--', remoteName, cfg.remoteUrl], 8000);
    }

    const effectiveUrl = cfg.remoteUrl;
    let lsOut = '';
    try {
      const { stdout } = await gitExec(
        dir,
        buildGitNetworkArgs(['ls-remote', '--heads', '--', remoteName], effectiveUrl, auth),
        20000
      );
      lsOut = String(stdout || '');
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      throw Object.assign(
        new Error(`连接云端共享项目失败：${redactSecrets(raw.split(/\r?\n/)[0] || '请检查网络或重新登录 AgentChat')}`),
        { status: 409 }
      );
    }
    const remoteIsEmpty = !lsOut.trim();
    const { stdout: stBuf } = await gitExecBuf(dir, ['status', '--porcelain=v1', '-z'], 8000);
    const entries = parsePorcelainStatusZ(stBuf);
    for (const e of entries) {
      if (isSensitivePath(e.relPath)) {
        throw Object.assign(new Error(`安全拦截：检测到隐私/密钥文件（${e.relPath}），已取消上传`), { status: 403 });
      }
    }

    const midCur = await getWorkspaceGitStatus(dir, cfg);
    if (remoteIsEmpty) {
      if (!midCur.headSha) {
        if (midCur.branch !== cfg.baseBranch) {
          try { await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${cfg.baseBranch}`], 6000); } catch { /* ignore */ }
        }
      } else if (midCur.branch !== cfg.baseBranch) {
        try { await gitExec(dir, ['checkout', '-B', cfg.baseBranch], 12000); } catch { /* stay */ }
      }
    } else {
      try {
        await gitExec(dir, buildGitNetworkArgs(['fetch', '--prune', '--', remoteName], effectiveUrl, auth), 30000);
      } catch { /* non-fatal */ }
      if (!midCur.branch || midCur.branch === cfg.baseBranch || midCur.branch === 'main' || midCur.branch === 'master') {
        const leaf = deriveSafeBranchLeaf(actorName, dir);
        const baseCandidate = validateGitRefName(`${cfg.branchPrefix}${leaf}`, { label: '个人草稿' });
        let chosenBranch = baseCandidate;
        let localExists = false;
        try {
          await gitExec(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${chosenBranch}`], 5000);
          localExists = true;
        } catch { /* absent */ }
        if (localExists) {
          chosenBranch = validateGitRefName(`${baseCandidate}-${Date.now().toString(36).slice(-4)}`, { label: '个人草稿' });
        }
        if (!midCur.headSha) {
          try { await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${chosenBranch}`], 6000); } catch { /* ignore */ }
        } else {
          await gitExec(dir, ['checkout', '-b', chosenBranch], 12000);
        }
      }
    }

    let committedCount = 0;
    if (entries.length > 0) {
      const cleanMsg = redactSecrets(String(commitMessage || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 200))
        || (remoteIsEmpty ? '上传共享项目初始代码' : '更新项目代码');
      const paths = entries.map((e) => e.relPath);
      for (let i = 0; i < paths.length; i += 40) {
        await gitExec(dir, ['add', '--', ...paths.slice(i, i + 40)], 15000);
      }
      await gitExec(dir, ['commit', '-m', cleanMsg], 20000);
      committedCount = paths.length;
    }

    const afterCommit = await getWorkspaceGitStatus(dir, cfg);
    if (!afterCommit.headSha) {
      throw Object.assign(new Error('当前文件夹里还没有可上传的代码文件'), { status: 400 });
    }

    try {
      await gitExec(dir, buildGitNetworkArgs(['push', '-u', '--', remoteName, 'HEAD'], effectiveUrl, auth), 45000);
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      throw Object.assign(new Error(`上传云端失败：${redactSecrets(raw.split(/\r?\n/)[0] || '未知错误')}`), { status: 409 });
    }

    const finalStatus = await getWorkspaceGitStatus(dir, cfg);
    return {
      ok: true,
      action: act,
      remoteWasEmpty: remoteIsEmpty,
      committedCount,
      summary: remoteIsEmpty
        ? '已把当前文件夹代码上传到云端，队友现在可以一键下载了'
        : '已把当前目录改动同步到个人草稿区',
      status: finalStatus,
    };
  }

  const cur = await getWorkspaceGitStatus(dir, cfg);
  if (!cur.isGitRepo) {
    throw Object.assign(new Error(cur.reason || '当前工作区不是有效的 Git 仓库'), { status: 400 });
  }

  if (act === 'status') {
    return { ok: true, action: 'status', summary: '已读取 Git 状态', status: cur };
  }

  const ensureRemoteConfigured = async () => {
    try {
      const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
      return String(stdout || '').trim();
    } catch {
      throw Object.assign(new Error(`当前工作区尚未绑定远程仓库（${remoteName}），请先点击「🔗 一键连上仓库」`), { status: 400 });
    }
  };

  if (act === 'bind-remote') {
    if (!cfg.remoteUrl) {
      throw Object.assign(new Error('协作组尚未配置共享远程仓库地址'), { status: 400 });
    }
    let existingUrl = '';
    try {
      const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
      existingUrl = String(stdout || '').trim();
    } catch { /* not present */ }

    if (!existingUrl) {
      await gitExec(dir, ['remote', 'add', '--', remoteName, cfg.remoteUrl], 8000);
      const status = await getWorkspaceGitStatus(dir, cfg);
      return { ok: true, action: act, summary: `已绑定远程 ${remoteName}`, status };
    }
    if (normalizeGitRemoteUrl(existingUrl) === normalizeGitRemoteUrl(cfg.remoteUrl)) {
      return { ok: true, action: act, alreadyBound: true, summary: `远程 ${remoteName} 已对齐，无需重复绑定`, status: cur };
    }
    if (!replaceRemote) {
      throw Object.assign(
        new Error(`本地远程 ${remoteName} 已指向其他地址（${sanitizeRemoteUrlForDisplay(existingUrl)}），如需替换请确认覆盖`),
        { status: 409, code: 'REMOTE_CONFLICT' }
      );
    }
    await gitExec(dir, ['remote', 'set-url', '--', remoteName, cfg.remoteUrl], 8000);
    const status = await getWorkspaceGitStatus(dir, cfg);
    return { ok: true, action: act, summary: `已更新远程 ${remoteName} 指向共享仓库`, status };
  }

  if (act === 'fetch') {
    const targetUrl = await ensureRemoteConfigured();
    await gitExec(dir, buildGitNetworkArgs(['fetch', '--prune', '--', remoteName], targetUrl, auth), 30000);
    const status = await getWorkspaceGitStatus(dir, cfg);
    return { ok: true, action: act, summary: `已从云端检查并同步分支索引`, status };
  }

  if (act === 'checkout-branch') {
    const targetBranch = validateGitRefName(branch, { label: '目标分支' });
    let hasLocal = false;
    let hasRemote = false;
    try {
      await gitExec(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], 5000);
      hasLocal = true;
    } catch { /* no local */ }
    try {
      await gitExec(dir, ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteName}/${targetBranch}`], 5000);
      hasRemote = true;
    } catch { /* no remote */ }

    if (cur.branch === targetBranch) {
      return { ok: true, action: act, summary: `当前已在分支 ${targetBranch}`, status: cur };
    }

    if ((hasLocal || hasRemote) && (cur.dirtyCount > 0 || cur.stagedCount > 0)) {
      throw Object.assign(new Error('工作区存在未提交改动，请先保存本地改动后再切换到已有分支'), { status: 409 });
    }

    if (hasLocal) {
      await gitExec(dir, ['checkout', targetBranch], 12000);
    } else if (hasRemote) {
      await gitExec(dir, ['checkout', '-b', targetBranch, '--track', `${remoteName}/${targetBranch}`], 12000);
    } else {
      await gitExec(dir, ['checkout', '-b', targetBranch], 12000);
    }
    const status = await getWorkspaceGitStatus(dir, cfg);
    return { ok: true, action: act, summary: `已切换到分支 ${targetBranch}`, status };
  }

  if (act === 'pull') {
    const targetUrl = await ensureRemoteConfigured();
    if (cur.dirtyCount > 0 || cur.stagedCount > 0) {
      throw Object.assign(new Error('工作区有未保存改动，已拦截拉取以防覆盖本地代码（请先点「保存并上传」）'), { status: 409 });
    }
    const targetBranch = branch ? validateGitRefName(branch, { label: '拉取分支' }) : (cur.branch || cfg.baseBranch);
    await gitExec(dir, buildGitNetworkArgs(['fetch', '--', remoteName], targetUrl, auth), 30000);
    try {
      await gitExec(dir, buildGitNetworkArgs(['pull', '--ff-only', '--', remoteName, targetBranch], targetUrl, auth), 30000);
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      if (/Not possible to fast-forward|diverging branches/i.test(raw)) {
        throw Object.assign(new Error('拉取失败：本地与远程存在分叉，已按快进保护拦截，请先切出独立协作分支再合入'), { status: 409 });
      }
      throw Object.assign(new Error(`获取最新代码失败：${redactSecrets(raw.split(/\r?\n/)[0] || '未知错误')}`), { status: 409 });
    }
    const status = await getWorkspaceGitStatus(dir, cfg);
    return { ok: true, action: act, summary: `已获取最新代码 (${remoteName}/${targetBranch})`, status };
  }

  if (act === 'commit') {
    const cleanMsg = redactSecrets(String(commitMessage || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 200));
    if (!cleanMsg) {
      throw Object.assign(new Error('请输入提交说明'), { status: 400 });
    }
    ensureCollabSharedExcluded(dir);
    await ensureLocalGitIdentity(dir, actorName);
    const { stdout } = await gitExecBuf(dir, ['status', '--porcelain=v1', '-z'], 8000);
    const entries = parsePorcelainStatusZ(stdout);
    if (!entries.length) {
      throw Object.assign(new Error('工作区暂无可提交的文件改动'), { status: 400 });
    }
    for (const e of entries) {
      if (isSensitivePath(e.relPath)) {
        throw Object.assign(new Error(`安全拦截：检测到敏感文件变更（${e.relPath}），已中止提交`), { status: 403 });
      }
    }
    const paths = entries.map((e) => e.relPath);
    for (let i = 0; i < paths.length; i += 40) {
      await gitExec(dir, ['add', '--', ...paths.slice(i, i + 40)], 15000);
    }
    await gitExec(dir, ['commit', '-m', cleanMsg], 15000);
    const status = await getWorkspaceGitStatus(dir, cfg);
    return { ok: true, action: act, summary: `已安全保存 ${paths.length} 个文件（${status.headSha || 'HEAD'}）`, status };
  }

  if (act === 'push') {
    const targetUrl = await ensureRemoteConfigured();
    if (!cur.branch || cur.detached) {
      throw Object.assign(new Error('当前处于游离 HEAD 状态，请先切到具名协作分支再推送'), { status: 400 });
    }
    const isProtectedBase = cur.branch === cfg.baseBranch || ((cur.branch === 'main' || cur.branch === 'master') && !allowBaseBranchPush);
    if (isProtectedBase && !allowBaseBranchPush) {
      throw Object.assign(
        new Error(`安全保护：禁止直接向基准分支 ${cur.branch} 推送，请先切出协作分支（如 ${cfg.branchPrefix}feature-x）再推送`),
        { status: 409, code: 'BASE_BRANCH_PROTECTED' }
      );
    }
    try {
      await gitExec(dir, buildGitNetworkArgs(['push', '-u', '--', remoteName, 'HEAD'], targetUrl, auth), 45000);
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      throw Object.assign(new Error(`上传云端失败：${redactSecrets(raw.split(/\r?\n/)[0] || '未知错误')}`), { status: 409 });
    }
    const status = await getWorkspaceGitStatus(dir, cfg);
    return { ok: true, action: act, summary: `已安全上传分支 ${cur.branch} 到 ${remoteName}`, status };
  }

  if (act === 'commit-and-push') {
    const targetUrl = await ensureRemoteConfigured();
    if (cur.detached) {
      throw Object.assign(new Error('当前处于游离 HEAD 状态，请先切到具名协作分支'), { status: 400 });
    }
    ensureCollabSharedExcluded(dir);
    await ensureLocalGitIdentity(dir, actorName);

    let activeBranch = cur.branch;
    const isProtectedBase = !activeBranch || activeBranch === cfg.baseBranch || ((activeBranch === 'main' || activeBranch === 'master') && !allowBaseBranchPush);
    if (isProtectedBase && !allowBaseBranchPush) {
      const leaf = deriveSafeBranchLeaf(actorName, dir);
      const baseCandidate = validateGitRefName(`${cfg.branchPrefix}${leaf}`, { label: '协作分支' });
      let chosenBranch = baseCandidate;
      let localExists = false;
      try {
        await gitExec(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${chosenBranch}`], 5000);
        localExists = true;
      } catch { /* not present */ }
      if (localExists) {
        chosenBranch = validateGitRefName(`${baseCandidate}-${Date.now().toString(36).slice(-4)}`, { label: '协作分支' });
      }
      if (!cur.headSha) {
        await gitExec(dir, ['symbolic-ref', 'HEAD', `refs/heads/${chosenBranch}`], 6000);
      } else {
        await gitExec(dir, ['checkout', '-b', chosenBranch], 12000);
      }
      activeBranch = chosenBranch;
    }

    const { stdout } = await gitExecBuf(dir, ['status', '--porcelain=v1', '-z'], 8000);
    const entries = parsePorcelainStatusZ(stdout);
    let committedCount = 0;
    if (entries.length > 0) {
      for (const e of entries) {
        if (isSensitivePath(e.relPath)) {
          throw Object.assign(new Error(`安全拦截：检测到敏感文件变更（${e.relPath}），已中止上传`), { status: 403 });
        }
      }
      const cleanMsg = redactSecrets(String(commitMessage || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 200)) || '更新协作代码';
      const paths = entries.map((e) => e.relPath);
      for (let i = 0; i < paths.length; i += 40) {
        await gitExec(dir, ['add', '--', ...paths.slice(i, i + 40)], 15000);
      }
      await gitExec(dir, ['commit', '-m', cleanMsg], 15000);
      committedCount = paths.length;
    } else if (!cur.headSha) {
      throw Object.assign(new Error('当前没有可上传的文件改动'), { status: 400 });
    }

    try {
      await gitExec(dir, buildGitNetworkArgs(['push', '-u', '--', remoteName, 'HEAD'], targetUrl, auth), 45000);
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      throw Object.assign(new Error(`上传云端失败：${redactSecrets(raw.split(/\r?\n/)[0] || '未知错误')}`), { status: 409 });
    }

    const status = await getWorkspaceGitStatus(dir, cfg);
    const summary = committedCount > 0
      ? `已保存 ${committedCount} 个文件并上传到云端（分支 ${status.branch || activeBranch}）`
      : `已将本地提交上传到云端（分支 ${status.branch || activeBranch}）`;
    return { ok: true, action: act, committedCount, summary, status };
  }

  throw Object.assign(new Error(`不支持的 Git 协同操作：${act}`), { status: 400 });
}

function deriveRepoFolderName(remoteUrl) {
  const clean = normalizeGitRemoteUrl(remoteUrl);
  const seg = clean.split(/[/:]/).filter(Boolean).pop() || '';
  const sanitized = seg.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return sanitized || 'shared-project';
}

export function resolveDefaultCloneDir(remoteUrl = '', baseParent = '') {
  const parent = String(baseParent || '').trim() || path.join(os.homedir(), 'AgentChat-Projects');
  const slug = deriveRepoFolderName(remoteUrl);
  return {
    parentDir: parent,
    slug,
    suggestedDir: path.join(parent, slug),
  };
}

/**
 * Ensure the parent directory of `destDir` exists and is writable without calling
 * `fs.mkdirSync` on an already-existing Windows drive root (which raises `EPERM`).
 */
export function ensureParentDirExists(destDir) {
  const parentDir = path.dirname(path.resolve(String(destDir || '')));
  if (!parentDir) return;
  if (fs.existsSync(parentDir)) {
    let st = null;
    try { st = fs.statSync(parentDir); } catch { /* ignore */ }
    if (st && !st.isDirectory()) {
      throw Object.assign(new Error(`保存位置的上级路径不是文件夹（${parentDir}），请重新选择文件夹`), { status: 400 });
    }
    return;
  }
  const rootDir = path.parse(parentDir).root;
  if (rootDir && !fs.existsSync(rootDir)) {
    throw Object.assign(new Error(`目标磁盘 ${rootDir} 不存在或未就绪，请检查盘符或重新选择文件夹`), { status: 400 });
  }
  try {
    fs.mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      throw Object.assign(new Error(`没有权限在「${parentDir}」创建目录（${err.code}），请改选其他可写文件夹（如留空使用默认项目目录）`), { status: 403 });
    }
    if (err?.code === 'ENOENT') {
      throw Object.assign(new Error(`目标路径「${parentDir}」无法创建，请检查盘符或重新选择文件夹`), { status: 400 });
    }
    throw err;
  }
}

export async function cloneSharedRepoToDir(
  sharedRepo,
  { targetDir = '', auth = null, actorName = '', branchName = '' } = {}
) {
  const cfg = validateSharedRepoConfig(sharedRepo || {});
  if (!cfg.remoteUrl) {
    throw Object.assign(new Error('协作组尚未开启共享项目代码，请先由组长一键开通'), { status: 400 });
  }

  const { slug, suggestedDir } = resolveDefaultCloneDir(cfg.remoteUrl);
  let destDir = path.resolve(String(targetDir || '').trim() || suggestedDir);

  if (fs.existsSync(destDir)) {
    const st = fs.statSync(destDir);
    if (!st.isDirectory()) {
      throw Object.assign(new Error('所选保存位置不是文件夹，请重新选择文件夹'), { status: 400 });
    }
    const curCheck = await getWorkspaceGitStatus(destDir, cfg);
    if (curCheck.isGitRepo && curCheck.remoteMatched) {
      return {
        ok: true,
        alreadyCloned: true,
        destDir,
        branch: curCheck.branch || cfg.baseBranch,
        emptyRepo: !curCheck.headSha,
        status: curCheck,
        summary: '该文件夹里已经有这个项目代码，已直接为你连接',
      };
    }
    const entries = fs.readdirSync(destDir);
    if (entries.length > 0) {
      let picked = '';
      for (let idx = 1; idx <= 9; idx += 1) {
        const subName = idx === 1 ? slug : `${slug}-${idx}`;
        const candidate = path.join(destDir, subName);
        if (!fs.existsSync(candidate)) {
          picked = candidate;
          break;
        }
        const subSt = fs.statSync(candidate);
        if (subSt.isDirectory()) {
          const subGit = await getWorkspaceGitStatus(candidate, cfg);
          if (subGit.isGitRepo && subGit.remoteMatched) {
            return {
              ok: true,
              alreadyCloned: true,
              destDir: candidate,
              branch: subGit.branch || cfg.baseBranch,
              emptyRepo: !subGit.headSha,
              status: subGit,
              summary: '该目录子文件夹里已有这个项目代码，已直接为你连接',
            };
          }
          if (fs.readdirSync(candidate).length === 0) {
            picked = candidate;
            break;
          }
        }
      }
      if (!picked) {
        throw Object.assign(new Error('所选文件夹内已有过多同名项目目录，请改选其他空文件夹'), { status: 409 });
      }
      destDir = picked;
    }
  }

  const existedBeforeClone = fs.existsSync(destDir);
  ensureParentDirExists(destDir);
  try {
    await execFileAsync(
      'git',
      buildGitNetworkArgs(['clone', '--', cfg.remoteUrl, destDir], cfg.remoteUrl, auth),
      {
        cwd: path.dirname(destDir),
        timeout: 90000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      }
    );
  } catch (err) {
    if (!existedBeforeClone && fs.existsSync(destDir)) {
      try {
        if (fs.readdirSync(destDir).length === 0) fs.rmdirSync(destDir);
      } catch { /* ignore */ }
    }
    const raw = String(err?.stderr || err?.message || '');
    throw Object.assign(
      new Error(`下载项目代码失败：${redactSecrets(raw.split(/\r?\n/)[0] || '请检查网络或重新登录 AgentChat')}`),
      { status: 409 }
    );
  }

  ensureCollabSharedExcluded(destDir);
  await ensureLocalGitIdentity(destDir, actorName);

  const leaf = deriveSafeBranchLeaf(actorName, destDir);
  const targetBranch = branchName
    ? validateGitRefName(branchName, { label: '个人草稿分支' })
    : validateGitRefName(`${cfg.branchPrefix}${leaf}`, { label: '个人草稿分支' });

  const afterClone = await getWorkspaceGitStatus(destDir, cfg);
  if (!afterClone.headSha) {
    // 远端 bare repo 的 HEAD 可能指向不存在的 master，但基准分支 main 已有提交；优先检出实际基准分支
    let baseRef = '';
    for (const candidate of [`refs/remotes/${cfg.remoteName}/${cfg.baseBranch}`, `refs/remotes/${cfg.remoteName}/master`]) {
      try {
        await gitExec(destDir, ['show-ref', '--verify', '--quiet', candidate], 5000);
        baseRef = candidate;
        break;
      } catch { /* ref absent */ }
    }
    if (baseRef) {
      try {
        await gitExec(destDir, ['checkout', '-b', targetBranch, baseRef], 12000);
      } catch { /* fall back below */ }
    }
    const recheck = await getWorkspaceGitStatus(destDir, cfg);
    if (!recheck.headSha) {
      try { await gitExec(destDir, ['symbolic-ref', 'HEAD', `refs/heads/${targetBranch}`], 6000); } catch { /* ignore */ }
    }
  } else if (afterClone.branch !== targetBranch) {
    try {
      await gitExec(destDir, ['checkout', '-b', targetBranch], 12000);
    } catch {
      const altBranch = validateGitRefName(`${targetBranch}-${Date.now().toString(36).slice(-4)}`, { label: '个人草稿分支' });
      try { await gitExec(destDir, ['checkout', '-b', altBranch], 12000); } catch { /* stay on current */ }
    }
  }

  const finalStatus = await getWorkspaceGitStatus(destDir, cfg);
  return {
    ok: true,
    alreadyCloned: false,
    destDir,
    branch: finalStatus.branch || targetBranch,
    emptyRepo: !finalStatus.headSha,
    status: finalStatus,
    summary: finalStatus.headSha
      ? '已一键下载最新项目代码到本机，可以开始一起改了'
      : '已一键连接云端共享项目（当前代码库为空，等你上传第一份代码）',
  };
}

/**
 * Safely fast-forward a clean, non-diverged collab workspace to the latest shared remote
 * before an AI run starts; never mutates dirty, diverged, unmanaged, or offline workspaces.
 */
export async function autoSyncWorkspaceBeforeRun(workspaceDir, sharedRepo = null, { auth = null, timeoutMs = 12000 } = {}) {
  try {
    const dir = String(workspaceDir || '').trim();
    if (!dir || !fs.existsSync(dir)) {
      return { ok: true, updated: false, skipped: true, reason: 'not-git-repo' };
    }
    const cfg = validateSharedRepoConfig(sharedRepo || {});
    const remoteName = cfg.remoteName;
    const cur = await getWorkspaceGitStatus(dir, cfg);
    if (!cur.isGitRepo || !cur.headSha || cur.detached) {
      return { ok: true, updated: false, skipped: true, reason: 'not-git-repo' };
    }

    let rawRemoteUrl = '';
    try {
      const { stdout } = await gitExec(dir, ['remote', 'get-url', remoteName], 6000);
      rawRemoteUrl = String(stdout || '').trim();
    } catch { /* no remote */ }
    if (!rawRemoteUrl) {
      return { ok: true, updated: false, skipped: true, reason: 'no-remote' };
    }

    const cfgUrl = String(cfg.remoteUrl || '').trim();
    let isManagedRemote = Boolean(cfgUrl && normalizeGitRemoteUrl(cfgUrl) === normalizeGitRemoteUrl(rawRemoteUrl));
    if (!isManagedRemote && auth?.origin && /^https?:\/\//i.test(rawRemoteUrl)) {
      try {
        const targetU = new URL(rawRemoteUrl);
        const authU = new URL(auth.origin);
        if (targetU.origin === authU.origin && targetU.pathname.startsWith('/git/')) {
          isManagedRemote = true;
        }
      } catch { /* invalid url */ }
    }
    if (!isManagedRemote) {
      return { ok: true, updated: false, skipped: true, reason: 'unmanaged-remote' };
    }

    if (cur.dirtyCount > 0 || cur.stagedCount > 0) {
      return {
        ok: true,
        updated: false,
        skipped: true,
        reason: 'dirty',
        dirtyCount: cur.dirtyCount,
        stagedCount: cur.stagedCount,
      };
    }

    try {
      await gitExec(dir, buildGitNetworkArgs(['fetch', '--prune', '--', remoteName], rawRemoteUrl, auth), timeoutMs);
    } catch (err) {
      const raw = String(err?.stderr || err?.message || '');
      return {
        ok: true,
        updated: false,
        skipped: true,
        reason: 'network-error',
        error: redactSecrets(raw.split(/\r?\n/)[0] || '拉取超时或网络不可用'),
      };
    }

    const countAheadBehind = async (ref) => {
      try {
        await gitExec(dir, ['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`], 4000);
        const { stdout } = await gitExec(dir, ['rev-list', '--left-right', '--count', `${ref}...HEAD`], 6000);
        const m = String(stdout || '').trim().match(/^(\d+)\s+(\d+)$/);
        return m ? { behind: Number(m[1]) || 0, ahead: Number(m[2]) || 0 } : null;
      } catch {
        return null;
      }
    };

    let diverged = null;
    if (cur.branch) {
      const ownRef = `${remoteName}/${cur.branch}`;
      const ownCounts = await countAheadBehind(ownRef);
      if (ownCounts && ownCounts.behind > 0 && ownCounts.ahead === 0) {
        try {
          await gitExec(dir, ['merge', '--ff-only', '--', ownRef], 15000);
        } catch {
          return { ok: true, updated: false, skipped: true, reason: 'merge-blocked' };
        }
      } else if (cur.branch === cfg.baseBranch && ownCounts && ownCounts.behind > 0 && ownCounts.ahead > 0) {
        diverged = { behindBase: ownCounts.behind, ahead: ownCounts.ahead };
      }
    }

    if (cur.branch !== cfg.baseBranch) {
      const baseRef = `${remoteName}/${cfg.baseBranch}`;
      const baseCounts = await countAheadBehind(baseRef);
      if (baseCounts && baseCounts.behind > 0 && baseCounts.ahead === 0) {
        try {
          await gitExec(dir, ['merge', '--ff-only', '--', baseRef], 15000);
        } catch {
          return { ok: true, updated: false, skipped: true, reason: 'merge-blocked' };
        }
      } else if (baseCounts && baseCounts.behind > 0 && baseCounts.ahead > 0) {
        diverged = { behindBase: baseCounts.behind, ahead: baseCounts.ahead };
      }
    }

    const after = await getWorkspaceGitStatus(dir, cfg);
    if (after.headSha && after.headSha !== cur.headSha) {
      let pulledCommits = 1;
      try {
        const { stdout } = await gitExec(dir, ['rev-list', '--count', `${cur.headSha}..HEAD`], 5000);
        const n = Number(String(stdout || '').trim());
        if (Number.isInteger(n) && n > 0) pulledCommits = n;
      } catch { /* keep fallback count 1 */ }
      return {
        ok: true,
        updated: true,
        skipped: false,
        beforeSha: cur.headSha,
        afterSha: after.headSha,
        pulledCommits,
        branch: after.branch,
        status: after,
        summary: `已自动同步云端最新代码（更新了 ${pulledCommits} 个提交，当前 ${after.headSha}）`,
      };
    }

    if (diverged) {
      return {
        ok: true,
        updated: false,
        skipped: true,
        reason: 'diverged',
        behindBase: diverged.behindBase,
        ahead: diverged.ahead,
        branch: after.branch,
        status: after,
      };
    }

    return {
      ok: true,
      updated: false,
      skipped: true,
      reason: 'up-to-date',
      branch: after.branch,
      status: after,
    };
  } catch (err) {
    return {
      ok: true,
      updated: false,
      skipped: true,
      reason: 'error',
      error: redactSecrets(err?.message || '自动同步异常'),
    };
  }
}
