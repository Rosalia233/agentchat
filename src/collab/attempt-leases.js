import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const git = promisify(execFile);
// Match realpathSync used at registration, including Windows 8.3 TEMP aliases.
const leasePath = promisify(fs.realpath);
const active = new Map();
const identity = dir => {
  const st = fs.lstatSync(dir, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink() || !st.ino) throw new Error('Invalid attempt directory');
  return [st.dev, st.ino, st.birthtimeNs].join('/');
};

export function registerAttempt(collabDir, workspaceDir, dir, kind, head = '') {
  if (!collabDir) return;
  const root = fs.realpathSync(workspaceDir);
  const target = fs.realpathSync(dir);
  const parent = kind === 'scratch' ? '.collab-scratch' : '.collab-worktrees';
  if (path.dirname(target) !== path.join(root, parent)) throw new Error('临时工作区边界已改变');
  const folder = path.join(collabDir, 'attempt-leases');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, randomUUID() + '.json');
  fs.writeFileSync(file, JSON.stringify({ root, kind, target, head, pid: process.pid, id: identity(target) }), { flag: 'wx', mode: 0o600 });
  active.set(path.resolve(dir), file);
}

export function releaseAttempt(dir) {
  const key = path.resolve(dir);
  const file = active.get(key);
  active.delete(key);
  if (file) try { fs.unlinkSync(file); } catch {}
}

// Reap only registered attempts from a dead process. Never force-remove an
// unmerged worktree or delete files simply because their names look temporary.
export async function recoverAttempts(collabDir, workspaces) {
  const folder = path.join(collabDir, 'attempt-leases');
  const names = await fs.promises.readdir(folder).catch(() => []);
  if (!names.length) return [];
  const roots = new Set();
  for (const dir of workspaces) {
    if (dir) try { roots.add(await leasePath(dir)); } catch {}
  }
  const records = [];
  for (const name of names.filter(n => /^[a-f0-9-]{36}\.json$/.test(n))) {
    const file = path.join(folder, name);
    try {
      const { root, pid, kind, target, id, head } = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid < 1 || !['scratch', 'worktree'].includes(kind)) continue;
      try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; }
      if (!fs.existsSync(target)) { await fs.promises.unlink(file); continue; }
      const parent = kind === 'scratch' ? '.collab-scratch' : '.collab-worktrees';
      if (path.dirname(target) !== path.join(root, parent) || identity(target) !== id || fs.realpathSync(target) !== target) continue;
      if (!roots.has(root) && !(kind === 'scratch' && roots.has(path.dirname(path.dirname(root))) &&
          path.basename(path.dirname(root)) === '.collab-worktrees')) continue;
      if (kind === 'scratch') {
        if (!/^attempt-[a-z0-9]{6}$/i.test(path.basename(target))) continue;
        await fs.promises.rm(target, { recursive: true, force: false, maxRetries: 3 });
      } else {
        const options = { cwd: target, timeout: 6000, windowsHide: true };
        const current = (await git('git', ['rev-parse', 'HEAD'], options)).stdout.trim();
        const status = (await git('git', ['status', '--porcelain', '--ignored'], options)).stdout.trim();
        if (!head || current !== head || status) {
          records.push({ root, target, preserved: true });
          continue;
        }
        await git('git', ['worktree', 'remove', target], { ...options, cwd: root });
      }
      await fs.promises.unlink(file);
      records.push({ root, target, preserved: false });
    } catch { /* keep the record for retry if another process or Windows has the directory open */ }
  }
  return records;
}
