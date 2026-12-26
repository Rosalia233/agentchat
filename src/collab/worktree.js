import { registerAttempt, releaseAttempt } from './attempt-leases.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const worktreeBaseShaByDir = new Map();
const ownedWorktrees = new Set();
const ownedScratchDirs = new Set();
const ownedScratchParents = new Set();
const workspaceGitLocks = new Map();

export function withWorkspaceGitLock(workspaceDir, fn) {
  const key = path.resolve(String(workspaceDir || '.'));
  const prev = workspaceGitLocks.get(key) || Promise.resolve();
  let next;
  next = prev.catch(() => {}).then(fn).finally(() => {
    if (workspaceGitLocks.get(key) === next) workspaceGitLocks.delete(key);
  });
  workspaceGitLocks.set(key, next);
  return next;
}

function uid(prefix = 'wt') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function isCollabInternalPath(rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return norm === '.collab-attachments'
    || norm.startsWith('.collab-attachments/')
    || norm === '.collab-scratch'
    || norm.startsWith('.collab-scratch/')
    || norm === '.collab-worktrees'
    || norm.startsWith('.collab-worktrees/')
    || norm === '.collab-shared'
    || norm.startsWith('.collab-shared/');
}

function isTextBuffer(buf) {
  return Buffer.isBuffer(buf) && !buf.includes(0);
}

function normalizeTextLf(buf) {
  if (!isTextBuffer(buf)) return buf;
  return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
}

function restoreLineEndings(mergedBuf, referenceBuf) {
  if (!isTextBuffer(mergedBuf) || !isTextBuffer(referenceBuf)) return mergedBuf;
  const hasCrlf = referenceBuf.toString('utf8').includes('\r\n');
  if (!hasCrlf) return mergedBuf;
  return Buffer.from(mergedBuf.toString('utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
}

function parsePatchFilePaths(patchBuf) {
  const txt = Buffer.isBuffer(patchBuf) ? patchBuf.toString('utf8') : String(patchBuf || '');
  const seen = new Set();
  const out = [];
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (!m) continue;
    const rel = m[2].replace(/^"(.*)"$/, '$1').replace(/\\/g, '/');
    if (rel && !seen.has(rel) && !isCollabInternalPath(rel)) {
      seen.add(rel);
      out.push({ status: 'M', relPath: rel });
    }
  }
  return out;
}

function parseNameStatusZ(buf) {
  const parts = Buffer.from(buf || '').toString('utf8').split('\0');
  const out = [];
  let i = 0;
  while (i < parts.length) {
    const code = String(parts[i++] || '').trim();
    if (!code) continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = String(parts[i++] || '').replace(/\\/g, '/');
      const newPath = String(parts[i++] || '').replace(/\\/g, '/');
      if (code.startsWith('R') && oldPath && !isCollabInternalPath(oldPath)) {
        out.push({ status: 'D', relPath: oldPath });
      }
      if (newPath && !isCollabInternalPath(newPath)) {
        out.push({ status: 'A', relPath: newPath });
      }
    } else {
      const relPath = String(parts[i++] || '').replace(/\\/g, '/');
      if (relPath && !isCollabInternalPath(relPath)) {
        out.push({ status: code[0], relPath });
      }
    }
  }
  return out;
}

export async function createTempWorktree(workspaceDir, runId, memberId, collabDir = '') {
  return withWorkspaceGitLock(workspaceDir, async () => {
    const worktreesRoot = path.join(workspaceDir, '.collab-worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    if (!fs.lstatSync(worktreesRoot).isDirectory()
        || fs.realpathSync(worktreesRoot) !== path.join(fs.realpathSync(workspaceDir), '.collab-worktrees')) {
      throw new Error('Worktree 临时目录边界无效');
    }
    const safeMemberKey = String(memberId || 'worker').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'worker';
    let wtDir = path.join(worktreesRoot, `${runId}-${safeMemberKey}`);
    if (path.dirname(wtDir) !== worktreesRoot) throw new Error('Worktree 路径无效');
    if (collabDir && fs.existsSync(wtDir)) wtDir += '-' + uid('retry');
    await execFileAsync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], {
      cwd: workspaceDir,
      timeout: 10000,
      windowsHide: true,
    });
    ownedWorktrees.add(wtDir);
    let basePatchPath = '';
    try {
      const { stdout: dirtyBuf } = await execFileAsync('git', ['diff', '--binary', 'HEAD'], {
        cwd: workspaceDir,
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'buffer',
      });
      const patchBuf = Buffer.isBuffer(dirtyBuf) ? dirtyBuf : Buffer.from(dirtyBuf || '');
      if (patchBuf.length > 0) {
        basePatchPath = path.join(os.tmpdir(), `agentchat-wt-base-${uid('base')}.patch`);
        fs.writeFileSync(basePatchPath, patchBuf, { flag: 'wx' });
        await execFileAsync('git', ['apply', '--binary', basePatchPath], {
          cwd: wtDir,
          timeout: 15000,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        });
        await execFileAsync(
          'git',
          [
            '-c', 'user.name=AgentChat',
            '-c', 'user.email=collab@agent-chat.local',
            '-c', 'commit.gpgsign=false',
            'commit', '-a', '--no-verify', '-m', 'collab: base snapshot',
          ],
          { cwd: wtDir, timeout: 10000, windowsHide: true },
        );
        const { stdout: shaOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: wtDir,
          timeout: 5000,
          windowsHide: true,
        });
        const baseSha = String(shaOut || '').trim();
        if (baseSha) worktreeBaseShaByDir.set(wtDir, baseSha);
      }
    } catch (baseErr) {
      console.warn(`[collab-worktree] 继承主区未提交基线失败，将清理并回退基于 HEAD：${baseErr?.message || baseErr}`);
      // R5 fix: never leave partially applied baseline edits inside wtDir when commit fails (e.g. gpgsign)
      try { await execFileAsync('git', ['checkout', '--', '.'], { cwd: wtDir, timeout: 8000, windowsHide: true }); } catch {}
      try { await execFileAsync('git', ['clean', '-fd'], { cwd: wtDir, timeout: 8000, windowsHide: true }); } catch {}
    } finally {
      if (basePatchPath) try { fs.unlinkSync(basePatchPath); } catch {}
    }
    if (collabDir) {
      try {
        const head = worktreeBaseShaByDir.get(wtDir) || (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: wtDir, timeout: 5000, windowsHide: true })).stdout.trim();
        registerAttempt(collabDir, workspaceDir, wtDir, 'worktree', head);
      } catch (err) {
        await execFileAsync('git', ['worktree', 'remove', wtDir], { cwd: workspaceDir, timeout: 8000, windowsHide: true }).catch(() => {});
        worktreeBaseShaByDir.delete(wtDir);
        ownedWorktrees.delete(wtDir);
        throw err;
      }
    }
    return wtDir;
  });
}

export async function collectWorktreeSummary(wtDir) {
  try {
    const baseRef = worktreeBaseShaByDir.get(wtDir) || 'HEAD';
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--short'], { cwd: wtDir, timeout: 5000, windowsHide: true });
    const { stdout: diffStat } = await execFileAsync('git', ['diff', baseRef, '--stat'], { cwd: wtDir, timeout: 5000, windowsHide: true });
    const { stdout: nameStatusBuf } = await execFileAsync('git', ['diff', '--name-status', '-z', baseRef], {
      cwd: wtDir,
      timeout: 5000,
      windowsHide: true,
      encoding: 'buffer',
    });
    const { stdout: diffBuf } = await execFileAsync('git', ['diff', '--binary', baseRef], {
      cwd: wtDir,
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'buffer',
    });
    const { stdout: untrackedOut } = await execFileAsync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: wtDir,
      timeout: 5000,
      windowsHide: true,
      encoding: 'buffer',
    });
    const patchBuf = Buffer.isBuffer(diffBuf) ? diffBuf : Buffer.from(diffBuf || '');
    return {
      status: String(statusOut || '').trim(),
      stat: String(diffStat || '').trim(),
      diff: patchBuf.toString('utf8').slice(0, 6000),
      patch: patchBuf,
      baseRef,
      modifiedFiles: parseNameStatusZ(nameStatusBuf),
      untracked: Buffer.from(untrackedOut || '').toString('utf8').split('\0').filter((rel) => rel && !isCollabInternalPath(rel)),
    };
  } catch (error) {
    throw new Error(`读取 Worktree 改动失败：${error.message}`);
  }
}

export async function applyWorktreeChanges(workspaceDir, wtDir, summary) {
  const filteredUntracked = Array.isArray(summary?.untracked)
    ? summary.untracked.filter((rel) => !isCollabInternalPath(rel))
    : [];
  const modifiedList = Array.isArray(summary?.modifiedFiles)
    ? summary.modifiedFiles.filter((x) => x?.relPath && !isCollabInternalPath(x.relPath))
    : [];
  if (!summary || (!summary.patch?.length && !modifiedList.length && !filteredUntracked.length)) return;

  return withWorkspaceGitLock(workspaceDir, async () => {
    const workspace = fs.realpathSync(workspaceDir);
    const wtRoot = fs.realpathSync(wtDir);
    const paths = [];
    for (const rel of filteredUntracked) {
      const abs = path.resolve(wtRoot, rel);
      const inside = path.relative(wtRoot, abs);
      if (!inside || inside === '..' || inside.startsWith('..' + path.sep) || path.isAbsolute(inside)) {
        throw new Error(`Worktree 新文件越界，拒绝合并：${rel}`);
      }
      const destination = path.resolve(workspace, rel);
      const destRel = path.relative(workspace, destination);
      if (!destRel || destRel === '..' || destRel.startsWith('..' + path.sep) || path.isAbsolute(destRel)) {
        throw new Error(`Worktree 新文件不在工作区内：${rel}`);
      }
      if (fs.existsSync(destination)) {
        const same = normalizeTextLf(fs.readFileSync(abs)).equals(normalizeTextLf(fs.readFileSync(destination)));
        if (same) continue;
        throw new Error(`Worktree 新文件与主工作区冲突，未覆盖：${rel}`);
      }
      paths.push({ abs, destination });
    }

    let patchPath = '';
    let mergeTmpDir = '';
    try {
      if (summary.patch?.length || modifiedList.length) {
        let appliedFast = false;
        if (summary.patch?.length) {
          patchPath = path.join(os.tmpdir(), `agentchat-wt-${uid('merge')}.patch`);
          fs.writeFileSync(patchPath, summary.patch, { flag: 'wx' });
          try {
            await execFileAsync('git', ['apply', '--check', '--binary', patchPath], { cwd: workspace, timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
            await execFileAsync('git', ['apply', '--binary', patchPath], { cwd: workspace, timeout: 30000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
            appliedFast = true;
          } catch {
            appliedFast = false;
          }
        }
        if (!appliedFast) {
          // Index-free per-file merge using git merge-file -p: never modifies git index or leaves conflict markers.
          const targetFiles = modifiedList.length ? modifiedList : parsePatchFilePaths(summary.patch);
          if (!targetFiles.length) {
            throw new Error('无法解析 Worktree 改动文件清单，合并中止');
          }
          const baseRef = String(summary?.baseRef || 'HEAD').trim() || 'HEAD';
          mergeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-wt-merge3-'));
          const queuedOps = [];
          for (let idx = 0; idx < targetFiles.length; idx += 1) {
            const rel = String(targetFiles[idx]?.relPath || '').replace(/\\/g, '/');
            const wtAbs = path.resolve(wtRoot, rel);
            const wtInside = path.relative(wtRoot, wtAbs);
            if (!wtInside || wtInside === '..' || wtInside.startsWith('..' + path.sep) || path.isAbsolute(wtInside)) {
              throw new Error(`Worktree 改动路径越界：${rel}`);
            }
            const mainAbs = path.resolve(workspace, rel);
            const mainInside = path.relative(workspace, mainAbs);
            if (!mainInside || mainInside === '..' || mainInside.startsWith('..' + path.sep) || path.isAbsolute(mainInside)) {
              throw new Error(`Worktree 改动路径不在主工作区内：${rel}`);
            }

            let baseBuf = null;
            for (const refCandidate of [baseRef, ...(baseRef !== 'HEAD' ? ['HEAD'] : [])]) {
              try {
                const { stdout } = await execFileAsync('git', ['show', `${refCandidate}:${rel}`], {
                  cwd: wtRoot,
                  timeout: 5000,
                  windowsHide: true,
                  encoding: 'buffer',
                  maxBuffer: 16 * 1024 * 1024,
                });
                baseBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
                break;
              } catch { /* try next ref */ }
            }

            if (!fs.existsSync(wtAbs)) {
              if (!fs.existsSync(mainAbs)) continue;
              const mainBuf = fs.readFileSync(mainAbs);
              if (baseBuf !== null && normalizeTextLf(mainBuf).equals(normalizeTextLf(baseBuf))) {
                queuedOps.push({ action: 'delete', dest: mainAbs });
                continue;
              }
              throw new Error(`${rel}: 主工作区已修改，无法自动删除`);
            }

            const wtBuf = fs.readFileSync(wtAbs);
            if (!fs.existsSync(mainAbs)) {
              queuedOps.push({ action: 'write', dest: mainAbs, data: wtBuf });
              continue;
            }
            const mainBuf = fs.readFileSync(mainAbs);
            if (normalizeTextLf(mainBuf).equals(normalizeTextLf(wtBuf))) {
              continue;
            }
            if (baseBuf !== null && normalizeTextLf(mainBuf).equals(normalizeTextLf(baseBuf))) {
              queuedOps.push({ action: 'write', dest: mainAbs, data: restoreLineEndings(normalizeTextLf(wtBuf), mainBuf) });
              continue;
            }
            if (!isTextBuffer(mainBuf) || !isTextBuffer(wtBuf) || (baseBuf !== null && !isTextBuffer(baseBuf))) {
              throw new Error(`${rel}: 二进制文件存在并发修改，无法三方合并`);
            }
            const mFile = path.join(mergeTmpDir, `m_${idx}.txt`);
            const bFile = path.join(mergeTmpDir, `b_${idx}.txt`);
            const wFile = path.join(mergeTmpDir, `w_${idx}.txt`);
            fs.writeFileSync(mFile, normalizeTextLf(mainBuf));
            fs.writeFileSync(bFile, baseBuf !== null ? normalizeTextLf(baseBuf) : Buffer.alloc(0));
            fs.writeFileSync(wFile, normalizeTextLf(wtBuf));
            try {
              const { stdout: mergedOut } = await execFileAsync('git', ['merge-file', '-p', mFile, bFile, wFile], {
                cwd: mergeTmpDir,
                timeout: 10000,
                windowsHide: true,
                encoding: 'buffer',
                maxBuffer: 16 * 1024 * 1024,
              });
              const mergedBuf = Buffer.isBuffer(mergedOut) ? mergedOut : Buffer.from(mergedOut || '');
              queuedOps.push({ action: 'write', dest: mainAbs, data: restoreLineEndings(mergedBuf, mainBuf) });
            } catch {
              throw new Error(`${rel}: 与主工作区同一代码块存在冲突`);
            }
          }
          for (const op of queuedOps) {
            if (op.action === 'delete') {
              try { fs.unlinkSync(op.dest); } catch {}
            } else {
              fs.mkdirSync(path.dirname(op.dest), { recursive: true });
              fs.writeFileSync(op.dest, op.data);
            }
          }
        }
      }
      for (const item of paths) {
        fs.mkdirSync(path.dirname(item.destination), { recursive: true });
        fs.copyFileSync(item.abs, item.destination, fs.constants.COPYFILE_EXCL);
      }
    } catch (error) {
      throw new Error(`Worktree 改动合并失败（可能与其他任务冲突，主工作区未覆盖）：${error.message}`);
    } finally {
      if (patchPath) try { fs.unlinkSync(patchPath); } catch {}
      if (mergeTmpDir) try { fs.rmSync(mergeTmpDir, { recursive: true, force: true }); } catch {}
    }
  });
}

async function removeEmptyDirWithRetry(dirPath, maxRetries = 5, retryDelayMs = 150) {
  if (!dirPath) return true;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    try {
      if (!fs.existsSync(dirPath)) return true;
      if (!fs.lstatSync(dirPath).isDirectory()) return false;
      if (fs.readdirSync(dirPath).length > 0) return false;
      await fs.promises.rmdir(dirPath);
      if (!fs.existsSync(dirPath)) return true;
    } catch {}
    if (attempt < maxRetries - 1) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return !fs.existsSync(dirPath);
}

export async function pruneEmptyCollabWorktreesRoot(workspaceDir) {
  if (!workspaceDir) return true;
  return removeEmptyDirWithRetry(path.join(workspaceDir, '.collab-worktrees'));
}

export async function removeTempWorktree(workspaceDir, wtDir) {
  if (!ownedWorktrees.has(wtDir)
      || path.dirname(path.resolve(wtDir)) !== path.resolve(workspaceDir, '.collab-worktrees')) return;
  return withWorkspaceGitLock(workspaceDir, async () => {
    if (!ownedWorktrees.has(wtDir)) return;
    if (fs.existsSync(wtDir)) {
      if (!fs.lstatSync(wtDir).isDirectory()
          || fs.realpathSync(wtDir) !== path.join(fs.realpathSync(workspaceDir), '.collab-worktrees', path.basename(wtDir))) {
        throw new Error('Worktree 路径边界已变化');
      }
    }
    let removeErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await execFileAsync('git', ['worktree', 'remove', '--force', wtDir], { cwd: workspaceDir, timeout: 8000, windowsHide: true });
        removeErr = null;
        break;
      } catch (err) {
        removeErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (removeErr || fs.existsSync(wtDir)) {
      await fs.promises.rm(wtDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
      await execFileAsync('git', ['worktree', 'prune'], { cwd: workspaceDir, timeout: 8000, windowsHide: true }).catch(() => {});
    }
    worktreeBaseShaByDir.delete(wtDir);
    ownedWorktrees.delete(wtDir);
    releaseAttempt(wtDir);
    await removeEmptyDirWithRetry(path.join(workspaceDir, '.collab-worktrees'));
  });
}

export function createAttemptScratch(workspace, collabDir = '') {
  const parent = path.join(fs.realpathSync(workspace), '.collab-scratch');
  try {
    fs.mkdirSync(parent, { mode: 0o700 });
    ownedScratchParents.add(parent);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!fs.lstatSync(parent).isDirectory() || fs.realpathSync(parent) !== parent) throw new Error('临时目录不可用');
  const scratch = fs.mkdtempSync(path.join(parent, 'attempt-'));
  try { registerAttempt(collabDir, workspace, scratch, 'scratch'); }
  catch (err) { fs.rmdirSync(scratch); throw err; }
  ownedScratchDirs.add(scratch);
  return scratch;
}

export async function removeAttemptScratch(scratch) {
  if (!ownedScratchDirs.has(scratch)) return;
  const parent = path.dirname(scratch);
  if (fs.realpathSync(parent) !== parent) throw new Error('临时目录边界已变化');
  await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  ownedScratchDirs.delete(scratch);
  releaseAttempt(scratch);
  if (ownedScratchParents.has(parent)) {
    try {
      fs.rmdirSync(parent);
      ownedScratchParents.delete(parent);
    } catch { /* another attempt or pre-existing material is still present */ }
  }
}


// ---------------------------------------------------------------------------
// 战后自动合拢（Post-Work Dual-Lead Auto-Merge）Git 底层原语
// 目标：在不触碰房主主工作目录的前提下，用纯 Git 树对象在临时沙盒里
// 试合并“房主工作流实际增量 + 远端增量补丁”，并生成相对房主当前内容的最终 Diff。
// VPS 只做信令/加密中转：可持久化的仅是 tree OID、文件清单与摘要哈希，
// 永不写入源码字节、原始诊断或主控生成的修订内容。
// ponytail: 基线用 tree OID + 文件哈希指纹，不存源码；升级点=若需跨仓库/子模块
//   精确对比，再扩展 baseTreeOid 的跨仓库映射。
// ---------------------------------------------------------------------------

const ownedMergeWorktrees = new Set();
const ownedMergeParents = new Set();

function collabGitEnv(extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extra };
  delete env.GIT_INDEX_FILE;
  return env;
}

async function runGit(cwd, args, opts = {}) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: collabGitEnv(opts.env),
    timeout: opts.timeout || 60000,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    encoding: 'buffer',
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

function parseTreeListing(text) {
  const files = [];
  for (const line of text.split('\u0000')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const meta = line.slice(0, tab).split(' ');
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    const relPath = line.slice(tab + 1);
    if (type === 'blob') files.push({ relPath, oid, mode });
  }
  return files;
}

async function listTreeEntries(workspace, treeOid) {
  const out = await runGit(workspace, ['ls-tree', '-r', '-z', treeOid]);
  return parseTreeListing(out.toString('utf8'));
}

function hashFileList(files) {
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))) {
    h.update(`${f.relPath}\u0000${f.oid}\u0000${f.mode || '100644'}\n`);
  }
  return h.digest('hex');
}

// 把任意目录（真实仓库工作区或沙盒）的当前内容（含未跟踪/未提交）写成主机 object 库中的一棵树。
// 用 GIT_DIR + GIT_WORK_TREE + 临时索引实现：既能锚定真实仓库工作区，也能锚定无 .git 的沙盒目录。
async function buildTreeFromDir(workspace, dir) {
  const gitDir = path.join(workspace, '.git');
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-idx-'));
  const indexFile = path.join(indexDir, 'index');
  const env = collabGitEnv({ GIT_DIR: gitDir, GIT_WORK_TREE: dir, GIT_INDEX_FILE: indexFile });
  try {
    await execFileAsync('git', ['add', '-A', '--', '.'], {
      cwd: dir, env, timeout: 120000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer',
    });
    const treeOid = (await execFileAsync('git', ['write-tree'], {
      cwd: dir, env, timeout: 60000, windowsHide: true, encoding: 'buffer',
    })).stdout.toString('utf8').trim();
    return treeOid;
  } finally {
    try { fs.rmSync(indexDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// 把一棵树的内容铺开到目标目录（沙盒起点/终点）。
async function restoreTreeIntoDir(workspace, treeOid, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const gitDir = path.join(workspace, '.git');
  const env = collabGitEnv({ GIT_DIR: gitDir, GIT_WORK_TREE: dir });
  // 先清空目录，确保是纯树内容（避免残留）。
  for (const name of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  await execFileAsync('git', ['checkout', treeOid, '--', '.'], {
    cwd: dir, env, timeout: 120000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer',
  });
}

// 采集“协同基线”：可复验、含未提交与未跟踪内容。
export async function captureCollabBaseline(workspace) {
  const baseTreeOid = await buildTreeFromDir(workspace, workspace);
  const files = await listTreeEntries(workspace, baseTreeOid);
  return {
    baseTreeOid,
    filesHash: hashFileList(files),
    files: files.map((f) => ({ relPath: f.relPath, mode: f.mode, oid: f.oid })),
    fileCount: files.length,
    capturedAt: Date.now(),
  };
}

// 复验基线：工作区当前内容是否仍与记录的 tree 一致。旧契约缺基线/不可复验 -> false。
export async function verifyCollabBaseline(workspace, baseline) {
  if (!baseline || !baseline.baseTreeOid) return false;
  try {
    const treeOid = await buildTreeFromDir(workspace, workspace);
    if (treeOid !== baseline.baseTreeOid) return false;
    const files = await listTreeEntries(workspace, treeOid);
    if (baseline.filesHash && hashFileList(files) !== baseline.filesHash) return false;
    return true;
  } catch {
    return false;
  }
}

// 相对基线树，生成工作区当前内容的增量补丁 + 文件清单 + 摘要校验值。
export async function generateDeltaPatch(workspace, baseline) {
  const baseTreeOid = baseline && baseline.baseTreeOid;
  if (!baseTreeOid) throw Object.assign(new Error('缺少协同基线，无法生成增量补丁'), { code: 'BASELINE_MISSING' });
  const treeOid = await buildTreeFromDir(workspace, workspace);
  const patchBuf = await runGit(workspace, ['diff', '--binary', '--no-color', '--no-ext-diff', baseTreeOid, treeOid]);
  const files = await listTreeEntries(workspace, treeOid);
  const baseFiles = await listTreeEntries(workspace, baseTreeOid);
  const baseByPath = new Map(baseFiles.map((f) => [f.relPath, f]));
  const curByPath = new Map(files.map((f) => [f.relPath, f]));
  const manifest = [];
  for (const relPath of [...new Set([...baseByPath.keys(), ...curByPath.keys()])].sort()) {
    const before = baseByPath.get(relPath);
    const after = curByPath.get(relPath);
    if (before && after && before.oid === after.oid) continue;
    const status = !before ? 'A' : !after ? 'D' : 'M';
    manifest.push({ relPath, status, beforeOid: before ? before.oid : null, afterOid: after ? after.oid : null });
  }
  const sha256 = crypto.createHash('sha256').update(patchBuf).digest('hex');
  return {
    baseTreeOid, treeOid, patchBytes: patchBuf, sha256, size: patchBuf.length,
    files: manifest.map((m) => m.relPath), manifest,
  };
}

// 在隔离沙盒目录里应用补丁字节（git apply 可在无 .git 的目录工作，按 cwd 相对路径落地）。
export async function applyPatchToWorktree(wtDir, patchBytes) {
  const buf = Buffer.from(patchBytes || Buffer.alloc(0));
  if (!buf.length) return { ok: true, conflicts: [], diagnostics: '' };
  const patchPath = path.join(wtDir, `.collab-merge-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.patch`);
  fs.writeFileSync(patchPath, buf);
  try {
    try {
      await execFileAsync('git', ['apply', '--binary', '--whitespace=nowarn', patchPath], {
        cwd: wtDir, timeout: 120000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer',
      });
      return { ok: true, conflicts: [], diagnostics: '' };
    } catch (err) {
      const msg = `${err.stdout ? err.stdout.toString() : ''}${err.stderr ? err.stderr.toString() : ''}`.trim();
      const conflicts = [];
      const re = /error: patch failed: ([^\n:]+):?/g;
      let m;
      while ((m = re.exec(msg))) conflicts.push({ relPath: m[1].trim(), reason: 'git-apply-failed' });
      return { ok: false, conflicts, diagnostics: msg.slice(0, 8000) };
    }
  } finally {
    try { fs.rmSync(patchPath, { force: true }); } catch { /* ignore */ }
  }
}

// 相对“房主当前内容”生成最终 Diff（用户在预览里看到 = 实际应用落盘的改动）。
export async function generateFinalDiff(workspace, fromTreeOid, toTreeOid) {
  const patchBuf = await runGit(workspace, ['diff', '--binary', '--no-color', '--no-ext-diff', fromTreeOid, toTreeOid]);
  const toFiles = await listTreeEntries(workspace, toTreeOid);
  const fromFiles = await listTreeEntries(workspace, fromTreeOid);
  const fromByPath = new Map(fromFiles.map((f) => [f.relPath, f]));
  const toByPath = new Map(toFiles.map((f) => [f.relPath, f]));
  const changed = [];
  for (const relPath of [...new Set([...fromByPath.keys(), ...toByPath.keys()])]) {
    const a = fromByPath.get(relPath);
    const b = toByPath.get(relPath);
    if ((a ? a.oid : null) !== (b ? b.oid : null)) {
      changed.push({ relPath, status: !a ? 'A' : !b ? 'D' : 'M' });
    }
  }
  return { patchBytes: patchBuf, files: changed.map((c) => c.relPath), manifest: changed, size: patchBuf.length };
}

// 创建主目录之外的临时候选 Worktree 沙盒（以 hostTreeOid 为起点）。返回清理句柄。
export async function createMergeWorktree(hostWorkspace, hostTreeOid) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-merge-'));
  const wtDir = path.join(parent, 'wt');
  await restoreTreeIntoDir(hostWorkspace, hostTreeOid, wtDir);
  ownedMergeWorktrees.add(wtDir);
  ownedMergeParents.add(parent);
  return { wtDir, parent, cleanup: () => removeMergeWorktree(wtDir) };
}

export async function removeMergeWorktree(wtDir) {
  if (!wtDir) return;
  const parent = path.dirname(wtDir);
  try { fs.rmSync(wtDir, { recursive: true, force: true }); } catch { /* ignore */ }
  if (ownedMergeParents.has(parent)) {
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* ignore */ }
    ownedMergeParents.delete(parent);
  }
  ownedMergeWorktrees.delete(wtDir);
}

// 沙盒目录 -> 树 OID（供合并后计算终点树，用主机 object 库）。
export async function buildTreeFromSandbox(hostWorkspace, wtDir) {
  return buildTreeFromDir(hostWorkspace, wtDir);
}


// ---------------------------------------------------------------------------
// 应用落盘 / 改前快照 / 回滚 原语
// 为“一键应用到项目”服务：先对受影响路径做改前快照，确认完整后再落盘；
// 任一步失败都要完全回退，绝不留下半套结果；支持 /rollback 判定与执行。
// ---------------------------------------------------------------------------

// 计算给定路径（相对工作区）的当前内容哈希（不存在则 null），用于并发变更检测。
export function fileHashesForPaths(workspace, relPaths) {
  const out = {};
  for (const rel of relPaths) {
    const abs = path.join(workspace, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      } else {
        out[rel] = null;
      }
    } catch {
      out[rel] = null;
    }
  }
  return out;
}

// 在目标目录/工作区应用补丁字节（git apply --binary，按 cwd 相对路径落地）。
export async function applyPatchToWorkspace(dir, patchBytes) {
  const buf = Buffer.from(patchBytes || Buffer.alloc(0));
  if (!buf.length) return { ok: true, diagnostics: '' };
  const patchPath = path.join(os.tmpdir(), `collab-apply-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.patch`);
  fs.writeFileSync(patchPath, buf);
  try {
    await execFileAsync('git', ['apply', '--binary', '--whitespace=nowarn', patchPath], {
      cwd: dir, timeout: 120000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer',
    });
    return { ok: true, diagnostics: '' };
  } catch (err) {
    const msg = `${err.stdout ? err.stdout.toString() : ''}${err.stderr ? err.stderr.toString() : ''}`.trim();
    return { ok: false, diagnostics: msg.slice(0, 8000) };
  } finally {
    try { fs.rmSync(patchPath, { force: true }); } catch { /* ignore */ }
  }
}

// 为指定路径生成改前快照（字节级；不存在的路径记 absent）。返回 { snapshotDir, entries }。
export function snapshotWorkspaceFiles(workspace, relPaths) {
  const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-snap-'));
  const entries = [];
  // 每个文件必须有独立备份名：路径里的分隔符被替换成 _ 后可能撞名
  // （例如 src/a.js 与 src_a.js 都会被压成 src_a.js），撞名会导致回滚时串档覆盖。
  const usedNames = new Set();
  for (const rel of relPaths) {
    const abs = path.join(workspace, rel);
    const base = rel.replace(/[\\/:*?"<>|]/g, '_');
    let safe = base;
    let n = 0;
    while (usedNames.has(safe)) safe = `${base}__${++n}`;
    usedNames.add(safe);
    const rec = { relPath: rel, existed: false, backupPath: null, mode: null };
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const stat = fs.statSync(abs);
        const backupPath = path.join(snapshotDir, safe);
        fs.mkdirSync(path.dirname(backupPath), { recursive: true });
        fs.copyFileSync(abs, backupPath);
        rec.existed = true;
        rec.backupPath = backupPath;
        rec.mode = stat.mode;
      }
    } catch (err) {
      // 快照失败 -> 抛出，交给上层中止（不得落盘）
      throw Object.assign(new Error(`快照失败：${rel} (${err.code || err.message})`), { code: 'SNAPSHOT_FAILED' });
    }
    entries.push(rec);
  }
  return { snapshotDir, entries };
}

// 用快照把工作区恢复到改前状态（存在则回写字节，原本不存在则删除）。
// 安全约束：只有“原本确实不存在”才允许删除当前文件；原本存在但备份缺失/复制失败时，
// 绝不能删掉现文件冒充“回滚成功”——必须保留现状并抛错，交上层决定补救。
export function restoreWorkspaceSnapshot(workspace, snapshot) {
  const failures = [];
  for (const rec of snapshot.entries || []) {
    const abs = path.join(workspace, rec.relPath);
    try {
      if (rec.existed) {
        if (!rec.backupPath || !fs.existsSync(rec.backupPath)) {
          // 备份没了：保留当前文件并报错，绝不删掉现文件当成功
          throw new Error('备份缺失，拒绝删除现文件');
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.copyFileSync(rec.backupPath, abs);
      } else {
        // 原本就不存在 -> 删掉这次落盘新增的文件，回到 absent
        fs.rmSync(abs, { force: true });
      }
    } catch (err) {
      failures.push({ relPath: rec.relPath, message: err.code || err.message || String(err) });
    }
  }
  if (failures.length) {
    throw Object.assign(
      new Error(`快照回滚未完全成功（${failures.length} 项）：${failures.map((f) => f.relPath).join(', ')}`),
      { code: 'RESTORE_INCOMPLETE', failures },
    );
  }
  return { ok: true, restored: (snapshot.entries || []).length };
}

export function discardWorkspaceSnapshot(snapshot) {
  if (!snapshot || !snapshot.snapshotDir) return;
  try { fs.rmSync(snapshot.snapshotDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function tryRestoreSnapshot(workspace, snapshot) {
  try { restoreWorkspaceSnapshot(workspace, snapshot); return true; } catch { return false; }
}

// 把合并终态应用到房主主工作目录：
// 1) 先按受影响路径做改前快照；2) 应用补丁；3) 复验落地树是否等于期望终点树；
// 任一步失败 -> 用快照完全回退，返回 { ok:false }。
export async function applyMergeResultToWorkspace(workspace, patchBytes, expectedTreeOid, relPaths) {
  const snapshot = snapshotWorkspaceFiles(workspace, relPaths);
  // 统一回退：回滚成功则清掉快照；回滚没完全成功则保留快照目录并报出位置，绝不丢证据。
  const rollback = (reason) => {
    try {
      restoreWorkspaceSnapshot(workspace, snapshot);
      discardWorkspaceSnapshot(snapshot);
      return { ok: false, diagnostics: reason, snapshot: null, rolledBack: true };
    } catch (restoreErr) {
      return {
        ok: false,
        diagnostics: `${reason}；回滚未完全成功：${restoreErr.code || restoreErr.message}`,
        snapshot,
        rolledBack: false,
        restoreFailures: restoreErr.failures || [],
      };
    }
  };
  try {
    const applied = await applyPatchToWorkspace(workspace, patchBytes);
    if (!applied.ok) {
      return rollback(applied.diagnostics || '应用补丁失败');
    }
    // 复验落地树：只要给了期望终点树，就必须真的读到实际树再比对；
    // 读不到实际树 == 无法确认落地正确，按失败回退，绝不默认成功。
    if (expectedTreeOid) {
      let actualTree = null;
      let treeErr = null;
      try { actualTree = await buildTreeFromDir(workspace, workspace); } catch (err) { treeErr = err; }
      if (!actualTree) {
        return rollback(`应用后树校验失败：无法读取实际树 (${treeErr?.message || 'unknown'})`);
      }
      if (actualTree !== expectedTreeOid) {
        return rollback('应用后树校验不一致，已回退');
      }
    }
    return { ok: true, diagnostics: '', snapshot };
  } catch (err) {
    return rollback(err.code || err.message || String(err));
  }
}
