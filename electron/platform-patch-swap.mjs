import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendLog(logPath, line) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\r\n`, 'utf8');
  } catch { /* logging failure must not abort swap */ }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForParentExit(env) {
  const parentPid = Number(env.AC_PARENT_PID || 0);
  const timeoutMs = Number(env.AC_SWAP_WAIT_PARENT_MS) > 0 ? Number(env.AC_SWAP_WAIT_PARENT_MS) : 15000;
  const hasExplicitGrace = env.AC_SWAP_GRACE_MS !== undefined && env.AC_SWAP_GRACE_MS !== '';
  const graceMs = hasExplicitGrace ? Math.max(0, Number(env.AC_SWAP_GRACE_MS) || 0) : 400;

  if (Number.isSafeInteger(parentPid) && parentPid > 0 && parentPid !== process.pid) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isPidAlive(parentPid)) {
      await sleep(150);
    }
  }
  if (graceMs > 0) await sleep(graceMs);
}

async function retryFs(fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return fn();
    } catch (err) {
      if (!RETRY_CODES.has(err?.code) || Date.now() >= deadline) throw err;
      await sleep(250);
    }
  }
}

function movePath(src, dst, isDir) {
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (isDir) {
      fs.cpSync(src, dst, { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      const origSize = fs.statSync(src).size;
      fs.copyFileSync(src, dst);
      if (fs.statSync(dst).size !== origSize) {
        throw new Error(`cross-volume move size mismatch: ${src} -> ${dst}`);
      }
      fs.rmSync(src, { force: true });
    }
  }
}

function cleanChildEnv(baseEnv, overrides = {}) {
  const out = { ...baseEnv };
  delete out.ELECTRON_RUN_AS_NODE;
  delete out.AC_PARENT_PID;
  delete out.AC_SWAP_MODE;
  delete out.AC_INSTALLER;
  for (const [key, val] of Object.entries(overrides)) {
    if (val === undefined) delete out[key];
    else out[key] = val;
  }
  return out;
}

function parseArgs(env) {
  const raw = String(env.AC_ARGS_JSON || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

async function launchDetached(exe, args, env) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    let timer;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ err: err || null, pid: Number(child?.pid) || 0 });
    };
    try {
      child = spawn(exe, args, { detached: true, stdio: 'ignore', env });
    } catch (err) {
      finish(err);
      return;
    }
    child.once('error', finish);
    child.once('spawn', () => {
      try { child.unref(); } catch { /* ignore */ }
      finish(null);
    });
    timer = setTimeout(() => {
      try { child.unref(); } catch { /* ignore */ }
      finish(null);
    }, 300);
    timer.unref();
  });
}

function markerConfirmed(markerPath, targetVersion) {
  if (!markerPath || !targetVersion) return false;
  try {
    if (!fs.existsSync(markerPath)) return false;
    const content = fs.readFileSync(markerPath, 'utf8');
    return content.split(/\r?\n/).some((line) => line === targetVersion);
  } catch {
    return false;
  }
}

/** Format user-facing rollback/failure dialog copy from a persisted failure report. */
export function formatPatchFailureDialog(report = {}) {
  const failure = String(report.failure || 'restore');
  let reason;
  switch (failure) {
    case 'backup':
      reason = '无法备份原安装或备份校验失败。';
      break;
    case 'replace':
      reason = '替换失败，已恢复旧版。';
      break;
    case 'startup':
      reason = '未收到目标版本的启动确认，已恢复旧版。';
      break;
    default:
      reason = '恢复失败，请查看更新日志。';
      break;
  }
  const version = failure === 'restore'
    ? '无法确认，请在客户端设置中查看。'
    : String(report.oldVersion || '');
  const lines = [
    `目标版本：${String(report.targetVersion || '')}`,
    `当前版本：${version}`,
    reason,
    `日志：${String(report.logPath || '')}`,
  ];
  return {
    title: 'Agent Chat 更新失败',
    message: lines.join('\n'),
  };
}

/** Read and remove any pending update failure report passed from the previous swap attempt. */
export function consumePendingPatchFailure(env = process.env) {
  const file = String(env?.AC_PATCH_FAILURE_FILE || '').trim();
  if (!file || !fs.existsSync(file)) return null;
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.failure) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Perform atomic backup, package replacement, startup confirmation, and rollback without batch scripts. */
export async function runPatchSwap(env = process.env) {
  const prevNoAsar = process.noAsar;
  process.noAsar = true;
  try {
    return await executePatchSwap(env);
  } finally {
    process.noAsar = prevNoAsar;
  }
}

async function executePatchSwap(env = process.env) {
  const logPath = String(env.AC_LOG || path.join(os.tmpdir(), 'agent-chat-patch.log')).trim();

  if (env.AC_SWAP_MODE === 'installer' && env.AC_INSTALLER) {
    const installer = String(env.AC_INSTALLER);
    appendLog(logPath, `installer handoff start: ${installer}`);
    await waitForParentExit(env);
    const childEnv = cleanChildEnv(env);
    const launched = await launchDetached(installer, [], childEnv);
    if (launched.err) {
      appendLog(logPath, `direct installer launch failed (${launched.err.code || launched.err.message}), falling back to explorer.exe`);
      const fallbackLaunched = await launchDetached('explorer.exe', [installer], childEnv);
      if (fallbackLaunched.err) {
        appendLog(logPath, `installer handoff failed: ${fallbackLaunched.err.message}`);
        return { ok: false, mode: 'installer', error: fallbackLaunched.err.message };
      }
    }
    appendLog(logPath, 'installer handoff finished');
    return { ok: true, mode: 'installer' };
  }

  const asarPath = String(env.AC_ASAR || '');
  const backupPath = String(env.AC_BACKUP || '');
  const stagedPath = String(env.AC_STAGED || '');
  const expectedSize = Number(env.AC_STAGED_SIZE || 0);
  const crossVolume = env.AC_CROSS_VOL === '1';
  const layout = env.AC_LAYOUT || 'asar';
  const markerPath = String(env.AC_PATCH_MARKER || '');
  const targetVersion = String(env.AC_PATCH_VERSION || '');
  const oldVersion = String(env.AC_OLD_VERSION || '');
  const failureFile = String(env.AC_PATCH_FAILURE_FILE || '');
  const exe = String(env.AC_EXE || '');
  const args = parseArgs(env);

  const retryMs = Number(env.AC_SWAP_RETRY_MS) > 0 ? Number(env.AC_SWAP_RETRY_MS) : 12000;
  const pollMs = Number(env.AC_SWAP_POLL_MS) > 0 ? Number(env.AC_SWAP_POLL_MS) : 2000;
  const pollAttempts = Number(env.AC_SWAP_POLL_ATTEMPTS) > 0 ? Number(env.AC_SWAP_POLL_ATTEMPTS) : 30;

  appendLog(logPath, `start update target=${targetVersion} layout=${layout} crossVolume=${crossVolume ? 1 : 0}`);
  await waitForParentExit(env);

  let failure = 'backup';
  let needRestore = false;
  let candidatePid = 0;

  try {
    if (!asarPath || !fs.existsSync(asarPath)) {
      throw new Error(`active install missing: ${asarPath}`);
    }
    if (!backupPath) {
      throw new Error('backup path missing');
    }

    if (layout === 'asar') {
      const origSize = fs.statSync(asarPath).size;
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      await retryFs(() => fs.copyFileSync(asarPath, backupPath), retryMs);
      const bakSize = fs.statSync(backupPath).size;
      if (bakSize !== origSize) {
        throw new Error(`backup size mismatch: orig=${origSize} back=${bakSize}`);
      }
      if (crossVolume) {
        needRestore = true;
        await retryFs(() => fs.rmSync(asarPath, { force: true }), retryMs);
      }
    } else {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      needRestore = true;
      await retryFs(() => {
        if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { recursive: true, force: true });
        movePath(asarPath, backupPath, true);
      }, retryMs);
      if (!fs.existsSync(backupPath)) {
        throw new Error(`directory backup missing: ${backupPath}`);
      }
    }

    failure = 'replace';
    needRestore = true;
    if (!stagedPath || !fs.existsSync(stagedPath)) {
      throw new Error(`staged update missing: ${stagedPath}`);
    }

    if (layout === 'asar') {
      await retryFs(() => fs.copyFileSync(stagedPath, asarPath), retryMs);
      const newSize = fs.statSync(asarPath).size;
      if (expectedSize > 0 && newSize !== expectedSize) {
        appendLog(logPath, `copied size mismatch NEW=${newSize} EXPECTED=${expectedSize}`);
        throw new Error(`copied size mismatch NEW=${newSize}`);
      }
      if (crossVolume) {
        try { fs.rmSync(stagedPath, { force: true }); } catch { /* ignore */ }
      }
      appendLog(logPath, 'file replaced, starting new version');
    } else {
      await retryFs(() => {
        fs.rmSync(asarPath, { recursive: true, force: true });
        fs.cpSync(stagedPath, asarPath, { recursive: true, force: true });
      }, retryMs);
      appendLog(logPath, 'directory replaced, starting new version');
    }

    failure = 'startup';
    if (!exe) throw new Error('executable path missing');
    const candidateEnv = cleanChildEnv(env, { AC_PATCH_FAILURE_FILE: undefined });
    const candidateLaunch = await launchDetached(exe, args, candidateEnv);
    candidatePid = candidateLaunch.pid || 0;
    if (candidateLaunch.err) {
      throw new Error(`candidate launch failed: ${candidateLaunch.err.message}`);
    }

    for (let i = 0; i < pollAttempts; i += 1) {
      await sleep(pollMs);
      if (markerConfirmed(markerPath, targetVersion)) {
        try { fs.rmSync(markerPath, { force: true }); } catch { /* ignore */ }
        appendLog(logPath, `update confirmed target=${targetVersion}`);
        return { ok: true, confirmed: true };
      }
    }

    appendLog(logPath, 'new version did not confirm startup, rolling back');
    throw new Error('startup confirmation timeout');
  } catch (err) {
    appendLog(logPath, `swap failed at phase=${failure}: ${err?.message || err}`);

    if (failure === 'startup' && candidatePid > 0 && isPidAlive(candidatePid)) {
      appendLog(logPath, `terminating unconfirmed candidate pid=${candidatePid} before rollback`);
      try { process.kill(candidatePid); } catch { /* ignore */ }
      const killDeadline = Date.now() + 3000;
      while (Date.now() < killDeadline && isPidAlive(candidatePid)) {
        await sleep(150);
      }
    }

    if (needRestore) {
      try {
        if (!backupPath || !fs.existsSync(backupPath)) {
          throw new Error(`backup missing during restore: ${backupPath}`);
        }
        if (layout === 'asar') {
          const bakSize = fs.statSync(backupPath).size;
          await retryFs(() => fs.copyFileSync(backupPath, asarPath), retryMs);
          const restoredSize = fs.statSync(asarPath).size;
          if (restoredSize !== bakSize) {
            throw new Error(`restored size mismatch: back=${bakSize} restored=${restoredSize}`);
          }
          if (crossVolume) {
            try { fs.rmSync(backupPath, { force: true }); } catch { /* ignore */ }
          }
        } else {
          await retryFs(() => fs.rmSync(asarPath, { recursive: true, force: true }), retryMs);
          if (fs.existsSync(asarPath)) {
            throw new Error(`failed to clear failed directory layout: ${asarPath}`);
          }
          await retryFs(() => movePath(backupPath, asarPath, true), retryMs);
        }
        appendLog(logPath, 'rolled back, restarting old version');
      } catch (restoreErr) {
        failure = 'restore';
        appendLog(logPath, `restore failed: ${restoreErr?.message || restoreErr}`);
      }
    }

    if (failureFile) {
      try {
        fs.mkdirSync(path.dirname(failureFile), { recursive: true });
        fs.writeFileSync(failureFile, JSON.stringify({
          failure,
          targetVersion,
          oldVersion,
          logPath,
          at: Date.now(),
        }), 'utf8');
      } catch (writeErr) {
        appendLog(logPath, `failed to write failure report: ${writeErr?.message || writeErr}`);
      }
    }

    if (exe) {
      const relaunchEnv = cleanChildEnv(env, {
        AC_PATCH_MARKER: undefined,
        AC_PATCH_FAILURE_FILE: failureFile || undefined,
      });
      await launchDetached(exe, args, relaunchEnv);
    }

    try { fs.rmSync(markerPath, { force: true }); } catch { /* ignore */ }
    appendLog(logPath, `update failed: ${failure}`);
    return { ok: false, failure };
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  runPatchSwap(process.env)
    .then(() => process.exit(0))
    .catch((err) => {
      try {
        appendLog(process.env.AC_LOG || path.join(os.tmpdir(), 'agent-chat-patch.log'), `uncaught swap error: ${err?.stack || err}`);
      } catch { /* ignore */ }
      process.exit(1);
    });
}
