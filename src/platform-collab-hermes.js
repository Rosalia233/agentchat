/**
 * Hermes-inspired capabilities for AgentChat Collab Studio (platform-collab-hermes.js):
 * 1. Safety Checkpoints & /rollback
 * 2. Workspace context & persistent guardrails (AGENTS.md / USER.md / MEMORY.md)
 * 3. Progressive Disclosure Skills (SKILL.md registry + load_skill / save_skill)
 * 4. @file: / @dir / @diff prompt context expansion
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';

const SENSITIVE_PATH_RE = /(?:^|[\\/])(?:\.env(?:\..*)?|secrets\.json|\.web-bot-token|\.collab-local-token|accounts\.json|platform-session\.json|\.ssh|node_modules|\.git)(?:$|[\\/])/i;
const SENSITIVE_EXT_RE = /\.(?:key|pem|p12|pfx|keystore)$/i;

const codebaseMapCache = new Map();
const codebaseIgnored = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'tests', 'coverage']);
const codebaseShared = new Set(['utils', 'helper', 'lib', 'common', 'shared', 'service', 'component', 'hook', 'core', 'model', 'schema', 'api']);
const codebasePatterns = {
  js: /^(?:export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([$\w]+)|(?:module\.)?exports\.([$\w]+)\s*=|export\s*\{([^}\n]+)\})/gm,
  py: /^(?:(?:async\s+)?def\s+([A-Za-z]\w*)|class\s+([A-Za-z]\w*)|([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=)/gm,
  go: /^(?:func\s+([A-Z]\w*)\s*[\[(]|(?:type|const|var)\s+([A-Z]\w*)\b)/gm,
  rs: /^pub\s+(?:(?:async|unsafe|const)\s+)*(?:fn|struct|enum|trait|const|static|type)\s+([A-Za-z]\w*)/gm,
  java: /^(?:public\s+)?(?:(?:abstract|final|sealed|non-sealed)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/gm,
  rb: /^(?:(?:class|module)\s+([A-Z]\w*(?:::[A-Z]\w*)*)|def\s+([a-z_]\w*[!?=]?)|([A-Z][A-Z0-9_]*)\s*=)/gm,
};

function codebasePattern(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const language = /^[cm]?[jt]sx?$/.test(ext) ? 'js' : ext;
  return Object.hasOwn(codebasePatterns, language) ? codebasePatterns[language] : null;
}

function includeCodebaseFile(file) {
  return !isSensitivePath(file) && !file.split('/').some((part) => codebaseIgnored.has(part.toLowerCase()))
    && !/\.(?:min|test)\./i.test(file) && Boolean(codebasePattern(file));
}

async function listCodebaseFiles(root) {
  try {
    const files = await new Promise((resolve, reject) => {
      execFile('git', ['ls-files', '-z', '--', '.'], {
        cwd: root, timeout: 3000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    return files.split('\0').filter(includeCodebaseFile);
  } catch {
    const dirs = [{ dir: '.', depth: 0 }];
    const files = [];
    let remaining = 2500;
    for (const { dir, depth } of dirs) {
      let entries;
      try { entries = await fs.promises.opendir(path.join(root, dir)); }
      catch (error) { if (dir === '.') throw error; continue; }
      for await (const entry of entries) {
        if (--remaining < 0) return files;
        const rel = dir === '.' ? entry.name : dir + '/' + entry.name;
        if (codebaseIgnored.has(entry.name.toLowerCase()) || isSensitivePath(rel)) continue;
        if (entry.isDirectory() && depth < 6) dirs.push({ dir: rel, depth: depth + 1 });
        if (entry.isFile() && includeCodebaseFile(rel)) files.push(rel);
      }
    }
    return files;
  }
}

function codebasePriority(file) {
  return file.split('/').slice(0, -1).some((part) => codebaseShared.has(part.toLowerCase().replace(/s$/, ''))
    || codebaseShared.has(part.toLowerCase())) ? 0 : 1;
}

async function scanCodebaseMap(root) {
  const realRoot = await fs.promises.realpath(root);
  const files = await listCodebaseFiles(realRoot);
  files.sort((a, b) => codebasePriority(a) - codebasePriority(b) || (a < b ? -1 : Number(a > b)));
  const groups = new Map();
  for (const file of files.slice(0, 160)) {
    const full = path.resolve(realRoot, file);
    const rel = path.relative(realRoot, full);
    if (rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
    const dir = path.posix.dirname(file);
    if (groups.get(dir)?.size >= 16) continue;
    try {
      if (!(await fs.promises.lstat(full)).isFile() || path.relative(full, await fs.promises.realpath(full))) continue;
      const handle = await fs.promises.open(full, 'r');
      let source;
      try {
        const buffer = Buffer.alloc(16 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        source = buffer.toString('utf8', 0, bytesRead);
      } finally {
        await handle.close();
      }
      const symbols = groups.get(dir) || new Set();
      for (const match of source.matchAll(codebasePattern(file))) {
        const names = /\.([cm]?[jt]sx?)$/i.test(file) && match[3]
          ? match[3].split(',').map((part) => part.trim().split(/\s+/).at(-1))
          : [match.slice(1).find(Boolean)];
        for (const name of names) {
          if (name && name.length <= 80 && /^[$\w:!?=]+$/.test(name)) symbols.add(name);
          if (symbols.size >= 16) break;
        }
        if (symbols.size >= 16) break;
      }
      if (symbols.size) groups.set(dir, symbols);
    } catch { /* A tracked file may have disappeared or become unreadable. */ }
  }
  return groups;
}

/** Resolve to a bounded symbol map. Cold scans use asynchronous I/O and share one in-flight scan per workspace. */
export async function buildCodebaseMap(workspaceDir, { budgetChars = 2000, ttlMs = 60000 } = {}) {
  try {
    const budget = Math.min(2000, Math.floor(Number(budgetChars)));
    if (!workspaceDir || !(budget > 0)) return '';
    const root = path.resolve(workspaceDir);
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    let entry = codebaseMapCache.get(key);
    if (!entry || (!entry.pending && Date.now() - entry.scannedAt >= Math.max(0, Number(ttlMs) || 0))) {
      entry = { pending: scanCodebaseMap(root).catch(() => new Map()) };
      codebaseMapCache.set(key, entry);
      const current = entry;
      entry.pending.then((groups) => {
        current.groups = groups;
        current.scannedAt = Date.now();
        current.pending = null;
        for (const [cachedKey, cached] of codebaseMapCache) {
          if (codebaseMapCache.size <= 32) break;
          if (!cached.pending && cached !== current) codebaseMapCache.delete(cachedKey);
        }
      });
    }
    const groups = entry.groups || await entry.pending;
    const lines = [];
    let length = 0;
    for (const [dir, symbols] of groups) {
      const label = dir.replace(/[\r\n\t]/g, ' ');
      let line = label + ': ';
      const available = budget - length - Number(lines.length > 0);
      for (const symbol of symbols) {
        const next = (line.endsWith(': ') ? '' : ', ') + symbol;
        if (line.length + next.length > available) break;
        line += next;
      }
      if (line.endsWith(': ')) continue;
      if (lines.length) length += 1;
      length += line.length;
      lines.push(line);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

export function isSensitivePath(p) {
  const s = String(p || '');
  return SENSITIVE_PATH_RE.test(s) || SENSITIVE_EXT_RE.test(s);
}

function resolveInsideDir(rootDir, relOrAbs) {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const rootReal = fs.realpathSync(rootDir);
  const candidate = path.resolve(rootReal, String(relOrAbs || '.'));
  const rel = path.relative(rootReal, candidate);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return null;
  }
  if (fs.existsSync(candidate)) {
    const candReal = fs.realpathSync(candidate);
    const relReal = path.relative(rootReal, candReal);
    if (relReal === '..' || relReal.startsWith('..' + path.sep) || path.isAbsolute(relReal)) {
      return null;
    }
    return { rootReal, targetPath: candReal, relPath: relReal.replace(/\\/g, '/') || '.' };
  }
  return { rootReal, targetPath: candidate, relPath: rel.replace(/\\/g, '/') || '.' };
}

export function createCheckpointManager(collabDir) {
  const cpRoot = path.join(collabDir, 'checkpoints');

  // Startup cleanup: purge stale _baseline_cache dirs (>24h or beyond 6 most recent repos)
  try {
    const cacheRoot = path.join(cpRoot, '_baseline_cache');
    if (fs.existsSync(cacheRoot)) {
      const dirs = fs.readdirSync(cacheRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const full = path.join(cacheRoot, d.name);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      const now = Date.now();
      dirs.forEach((d, idx) => {
        if (idx >= 6 || (now - d.mtimeMs > 24 * 60 * 60 * 1000)) {
          try { fs.rmSync(d.full, { recursive: true, force: true }); } catch {}
        }
      });
    }
  } catch { /* ignore */ }

  function roomCpDir(roomId, runId) {
    return path.join(cpRoot, String(roomId || 'room'), String(runId || 'run'));
  }

  function recordBeforeWrite(room, runId, workspaceDir, absPath) {
    if (!room || !runId || !workspaceDir || !absPath) return false;
    try {
      if (!fs.existsSync(workspaceDir)) return false;
      const rootReal = fs.realpathSync(workspaceDir);
      const target = path.resolve(String(absPath));
      const rel = path.relative(rootReal, target);
      if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        return false;
      }
      const relNorm = rel.replace(/\\/g, '/');
      if (isSensitivePath(relNorm)) return false;

      if (!Array.isArray(room.checkpoints)) room.checkpoints = [];
      let cp = room.checkpoints.find((x) => x && x.id === runId);
      if (!cp) {
        cp = { id: runId, at: Date.now(), files: [] };
        room.checkpoints.push(cp);
        while (room.checkpoints.length > 10) {
          const evicted = room.checkpoints.shift();
          if (evicted?.id) {
            try { fs.rmSync(roomCpDir(room.id, evicted.id), { recursive: true, force: true }); } catch {}
          }
        }
      }
      if (cp.files.some((f) => f.relPath === relNorm)) return true;

      const dir = roomCpDir(room.id, runId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

      const existed = fs.existsSync(target) && fs.statSync(target).isFile();
      if (existed) {
        const stat = fs.statSync(target);
        if (stat.size > 8 * 1024 * 1024) return false;
        const backupFile = `${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 16)}.bak`;
        fs.copyFileSync(target, path.join(dir, backupFile));
        cp.files.push({ relPath: relNorm, existed: true, size: stat.size, backupFile });
      } else {
        cp.files.push({ relPath: relNorm, existed: false, size: 0, backupFile: '' });
      }
      return true;
    } catch {
      return false;
    }
  }

  function rollbackCheckpoint(room, checkpointId = '') {
    if (!room?.workspaceDir || !fs.existsSync(room.workspaceDir)) {
      return { ok: false, error: '协作室未绑定有效工作目录，无法回滚' };
    }
    const list = Array.isArray(room.checkpoints) ? room.checkpoints : [];
    const targetId = String(checkpointId || '').trim();
    const idx = targetId ? list.findIndex((x) => x.id === targetId) : list.length - 1;
    if (idx < 0 || !list[idx]) {
      return { ok: false, error: targetId ? `未找到快照 ${targetId}` : '当前没有可回滚的改前快照' };
    }
    const cp = list[idx];
    const dir = roomCpDir(room.id, cp.id);
    const restored = [];
    const deleted = [];

    for (const f of [...(cp.files || [])].reverse()) {
      const checked = resolveInsideDir(room.workspaceDir, f.relPath);
      if (!checked || isSensitivePath(checked.relPath)) continue;
      if (f.existed) {
        const bak = path.join(dir, f.backupFile || '');
        if (f.backupFile && fs.existsSync(bak)) {
          fs.mkdirSync(path.dirname(checked.targetPath), { recursive: true });
          fs.copyFileSync(bak, checked.targetPath);
          restored.push(checked.relPath);
        }
      } else if (fs.existsSync(checked.targetPath) && fs.statSync(checked.targetPath).isFile()) {
        fs.unlinkSync(checked.targetPath);
        deleted.push(checked.relPath);
      }
    }

    list.splice(idx, 1);
    room.checkpoints = list;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return { ok: true, checkpointId: cp.id, restored, deleted };
  }

  const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'target', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.hypothesis', '.tox', '.nyc_output', '.venv', 'venv', '.collab-attachments', '.collab-worktrees', '.collab-scratch', 'fish']);
  const SKIP_BACKUP_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|ico|mp3|wav|ogg|mp4|webm|woff2?|ttf|otf|eot|zip|7z|rar|tar|gz|asar|exe|dll|so|dylib|pdf)$/i;
  const SKIP_BACKUP_NAME_RE = /\.bak(?:[-.]|$)/i;
  const shouldSkipBaselineDir = (name) => SKIP_SCAN_DIRS.has(name) || String(name || '').startsWith('_backup_');
  const shouldSkipBaselineFile = (relNorm, size) => SKIP_BACKUP_NAME_RE.test(relNorm) || /(?:^|\/)\.coverage(?:\.[^/]+)?$/i.test(relNorm) || (size > 256 * 1024 && SKIP_BACKUP_EXT_RE.test(relNorm));
  const WORKSPACE_SCAN_MAX_FILES = 15000;
  const MAX_BACKUP_FILES = 2000;
  const MAX_BACKUP_TOTAL_BYTES = 128 * 1024 * 1024;
  const MAX_SINGLE_FILE_BYTES = 8 * 1024 * 1024;
  const BASELINE_BATCH_SIZE = 40;
  const baselineCacheByRepo = new Map(); // rootReal -> { cacheDir, entries: Map<relNorm, { size, mtimeMs, ctimeMs, sha256, bName }> }
  const baselineLocks = new Map();

  async function withRepoBaselineLock(rootReal, fn) {
    const prev = baselineLocks.get(rootReal) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    baselineLocks.set(rootReal, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (baselineLocks.get(rootReal) === tail) {
        baselineLocks.delete(rootReal);
      }
    }
  }

  function hashFileSync(absPath) {
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  }

  async function hashFileAsync(absPath) {
    const buf = await fs.promises.readFile(absPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  }

  function getRepoBaselineCache(rootReal) {
    let rec = baselineCacheByRepo.get(rootReal);
    if (!rec) {
      const repoHash = crypto.createHash('sha256').update(rootReal).digest('hex').slice(0, 12);
      const cacheDir = path.join(cpRoot, '_baseline_cache', repoHash);
      rec = { cacheDir, entries: new Map() };
      baselineCacheByRepo.set(rootReal, rec);
    }
    if (rec.entries.size > 4000) rec.entries.clear();
    return rec;
  }

  function orderEntriesDirtyFirst(files, gitDirty) {
    return [...files.entries()].sort((a, b) => {
      const aDirty = gitDirty.has(a[0]) ? 0 : 1;
      const bDirty = gitDirty.has(b[0]) ? 0 : 1;
      return aDirty - bDirty;
    });
  }

  function buildBaselineResult({ rootReal, scan, maxFiles, capturedAt, isGit, baselineDir, backups, backedBytes, skippedLimitCount = 0, skippedErrorCount = 0 }) {
    const warnings = [];
    if (scan.truncated) {
      warnings.push(`工作区文件数达到扫描上限（${maxFiles}），已启用截断保护：未扫到的存量老文件不会被误判为本轮新建，但其后续改动也无法纳入本轮快照与 /rollback 一键回滚`);
    }
    if (skippedLimitCount > 0) {
      warnings.push(`工作区备份达到安全阈值（已备份 ${backups.size} 个 / ${(backedBytes / (1024 * 1024)).toFixed(1)} MB），另有 ${skippedLimitCount} 个文件跳过改前全量备份${isGit ? '（已优先备份 Git 脏文件）' : ''}`);
    }
    if (skippedErrorCount > 0) {
      warnings.push(`另有 ${skippedErrorCount} 个文件因读写异常跳过改前备份`);
    }
    const warning = warnings.join('；');
    if (warning) console.warn(`[collab-checkpoint] ${warning}`);

    return {
      rootReal,
      files: scan.files,
      truncated: scan.truncated,
      maxFiles,
      capturedAt,
      isGit,
      baselineDir,
      backups,
      snapshotExisting: backups.size > 0 || scan.files.size === 0,
      warning,
    };
  }

  function isGitRepoSync(rootReal) {
    try {
      const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: rootReal,
        timeout: 1500,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return String(out || '').trim() === 'true';
    } catch {
      return false;
    }
  }

  function getGitDirtyFilesSync(rootReal) {
    const dirty = new Set();
    try {
      const out = execFileSync('git', ['status', '--porcelain', '-z'], {
        cwd: rootReal,
        timeout: 2000,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const entry of String(out || '').split('\0')) {
        if (entry.length > 3) {
          const rel = entry.slice(3).replace(/\\/g, '/').trim();
          if (rel) dirty.add(rel);
        }
      }
    } catch { /* ignore */ }
    return dirty;
  }

  function isGitTrackedSync(rootReal, relNorm) {
    try {
      execFileSync('git', ['ls-files', '--error-unmatch', '--', relNorm], {
        cwd: rootReal,
        timeout: 1000,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      return true;
    } catch {
      return false;
    }
  }

  function scanWorkspaceFiles(rootReal, maxFiles = WORKSPACE_SCAN_MAX_FILES) {
    const map = new Map();
    let truncated = false;
    const walk = (rel) => {
      if (map.size >= maxFiles) {
        truncated = true;
        return;
      }
      const abs = rel ? path.join(rootReal, rel) : rootReal;
      let entries = [];
      try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (map.size >= maxFiles) {
          truncated = true;
          break;
        }
        if (ent.name === '.' || ent.name === '..') continue;
        if (ent.isDirectory()) {
          if (shouldSkipBaselineDir(ent.name)) continue;
          walk(rel ? `${rel}/${ent.name}` : ent.name);
        } else if (ent.isFile()) {
          const relNorm = (rel ? `${rel}/${ent.name}` : ent.name).replace(/\\/g, '/');
          if (isSensitivePath(relNorm)) continue;
          try {
            const st = fs.statSync(path.join(rootReal, relNorm));
            if (st.size <= MAX_SINGLE_FILE_BYTES && !shouldSkipBaselineFile(relNorm, st.size)) {
              map.set(relNorm, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs || 0, birthtimeMs: st.birthtimeMs || 0 });
            }
          } catch { /* ignore */ }
        }
      }
    };
    walk('');
    return { files: map, truncated };
  }

  async function scanWorkspaceFilesAsync(rootReal, maxFiles = WORKSPACE_SCAN_MAX_FILES) {
    const map = new Map();
    let truncated = false;
    let ops = 0;
    const yieldTick = () => new Promise((resolve) => setImmediate(resolve));
    const walk = async (rel) => {
      if (map.size >= maxFiles) {
        truncated = true;
        return;
      }
      const abs = rel ? path.join(rootReal, rel) : rootReal;
      let entries = [];
      try { entries = await fs.promises.readdir(abs, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (map.size >= maxFiles) {
          truncated = true;
          break;
        }
        if (ent.name === '.' || ent.name === '..') continue;
        ops += 1;
        if (ops % 80 === 0) await yieldTick();
        if (ent.isDirectory()) {
          if (shouldSkipBaselineDir(ent.name)) continue;
          await walk(rel ? `${rel}/${ent.name}` : ent.name);
        } else if (ent.isFile()) {
          const relNorm = (rel ? `${rel}/${ent.name}` : ent.name).replace(/\\/g, '/');
          if (isSensitivePath(relNorm)) continue;
          try {
            const st = await fs.promises.stat(path.join(rootReal, relNorm));
            if (st.size <= MAX_SINGLE_FILE_BYTES && !shouldSkipBaselineFile(relNorm, st.size)) {
              map.set(relNorm, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs || 0, birthtimeMs: st.birthtimeMs || 0 });
            }
          } catch { /* ignore */ }
        }
      }
    };
    await walk('');
    return { files: map, truncated };
  }

  function captureWorkspaceBaseline(room, runId, workspaceDir, options = {}) {
    if (!room || !runId || !workspaceDir || !fs.existsSync(workspaceDir)) return null;
    try {
      const rootReal = fs.realpathSync(workspaceDir);
      const maxFiles = Number.isFinite(Number(options?.maxFiles)) && Number(options.maxFiles) > 0
        ? Math.round(Number(options.maxFiles))
        : WORKSPACE_SCAN_MAX_FILES;
      const capturedAt = Date.now();
      const scan = scanWorkspaceFiles(rootReal, maxFiles);
      const files = scan.files;
      const baselineDir = path.join(cpRoot, `_baseline_${String(runId).replace(/[^a-zA-Z0-9_-]/g, '_')}_${capturedAt}`);
      const isGit = isGitRepoSync(rootReal);
      const gitDirty = isGit ? getGitDirtyFilesSync(rootReal) : new Set();
      const orderedEntries = orderEntriesDirtyFirst(files, gitDirty);
      const repoCache = getRepoBaselineCache(rootReal);

      const backups = new Map();
      let backedBytes = 0;
      let skippedLimitCount = 0;
      let skippedErrorCount = 0;
      if (files.size > 0) {
        fs.mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(repoCache.cacheDir, { recursive: true, mode: 0o700 });
        for (const [relNorm, meta] of orderedEntries) {
          if (backups.size >= MAX_BACKUP_FILES || (backedBytes + meta.size > MAX_BACKUP_TOTAL_BYTES && backups.size > 0)) {
            skippedLimitCount += 1;
            continue;
          }
          try {
            const bName = `${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 16)}.pre`;
            const destPath = path.join(baselineDir, bName);
            const cachePath = path.join(repoCache.cacheDir, bName);
            const srcPath = path.join(rootReal, relNorm);
            const fileHash = hashFileSync(srcPath);
            const cached = repoCache.entries.get(relNorm);
            if (
              cached
              && cached.size === meta.size
              && cached.mtimeMs === meta.mtimeMs
              && cached.ctimeMs === meta.ctimeMs
              && cached.sha256 === fileHash
              && fs.existsSync(cachePath)
            ) {
              try {
                fs.linkSync(cachePath, destPath);
              } catch {
                fs.copyFileSync(cachePath, destPath);
              }
            } else {
              const tmpCachePath = `${cachePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
              try {
                fs.copyFileSync(srcPath, tmpCachePath);
                fs.renameSync(tmpCachePath, cachePath);
              } finally {
                try { if (fs.existsSync(tmpCachePath)) fs.unlinkSync(tmpCachePath); } catch {}
              }
              try {
                fs.linkSync(cachePath, destPath);
              } catch {
                fs.copyFileSync(cachePath, destPath);
              }
              repoCache.entries.set(relNorm, {
                size: meta.size,
                mtimeMs: meta.mtimeMs,
                ctimeMs: meta.ctimeMs,
                sha256: fileHash,
                bName,
              });
            }
            backups.set(relNorm, bName);
            backedBytes += meta.size;
          } catch {
            skippedErrorCount += 1;
          }
        }
      }

      return buildBaselineResult({ rootReal, scan, maxFiles, capturedAt, isGit, baselineDir, backups, backedBytes, skippedLimitCount, skippedErrorCount });
    } catch {
      return null;
    }
  }

  async function captureWorkspaceBaselineAsync(room, runId, workspaceDir, options = {}) {
    if (!room || !runId || !workspaceDir || !fs.existsSync(workspaceDir)) return null;
    let rootReal = '';
    try {
      rootReal = await fs.promises.realpath(workspaceDir);
    } catch {
      return null;
    }
    return withRepoBaselineLock(rootReal, async () => {
      try {
        const maxFiles = Number.isFinite(Number(options?.maxFiles)) && Number(options.maxFiles) > 0
          ? Math.round(Number(options.maxFiles))
          : WORKSPACE_SCAN_MAX_FILES;
        const capturedAt = Date.now();
        const scan = await scanWorkspaceFilesAsync(rootReal, maxFiles);
        const files = scan.files;
        const baselineDir = path.join(cpRoot, `_baseline_${String(runId).replace(/[^a-zA-Z0-9_-]/g, '_')}_${capturedAt}`);
        const isGit = isGitRepoSync(rootReal);
        const gitDirty = isGit ? getGitDirtyFilesSync(rootReal) : new Set();
        const orderedEntries = orderEntriesDirtyFirst(files, gitDirty);
        const repoCache = getRepoBaselineCache(rootReal);

        const backups = new Map();
        let backedBytes = 0;
        let skippedLimitCount = 0;
        let skippedErrorCount = 0;
        if (files.size > 0) {
          await fs.promises.mkdir(baselineDir, { recursive: true, mode: 0o700 });
          await fs.promises.mkdir(repoCache.cacheDir, { recursive: true, mode: 0o700 });
          for (let i = 0; i < orderedEntries.length; i += 1) {
            const [relNorm, meta] = orderedEntries[i];
            if (backups.size >= MAX_BACKUP_FILES || (backedBytes + meta.size > MAX_BACKUP_TOTAL_BYTES && backups.size > 0)) {
              skippedLimitCount += 1;
              continue;
            }
            try {
              const bName = `${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 16)}.pre`;
              const destPath = path.join(baselineDir, bName);
              const cachePath = path.join(repoCache.cacheDir, bName);
              const srcPath = path.join(rootReal, relNorm);
              const cached = repoCache.entries.get(relNorm);
              let fileHash = '';
              if (
                cached
                && cached.size === meta.size
                && cached.mtimeMs === meta.mtimeMs
                && cached.ctimeMs === meta.ctimeMs
                && cached.sha256
                && fs.existsSync(cachePath)
              ) {
                fileHash = cached.sha256;
                try {
                  await fs.promises.link(cachePath, destPath);
                } catch {
                  await fs.promises.copyFile(cachePath, destPath);
                }
              } else {
                fileHash = await hashFileAsync(srcPath);
                const tmpCachePath = `${cachePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
                try {
                  await fs.promises.copyFile(srcPath, tmpCachePath);
                  await fs.promises.rename(tmpCachePath, cachePath);
                } finally {
                  await fs.promises.unlink(tmpCachePath).catch(() => {});
                }
                try {
                  await fs.promises.link(cachePath, destPath);
                } catch {
                  await fs.promises.copyFile(cachePath, destPath);
                }
                repoCache.entries.set(relNorm, {
                  size: meta.size,
                  mtimeMs: meta.mtimeMs,
                  ctimeMs: meta.ctimeMs,
                  sha256: fileHash,
                  bName,
                });
              }
              backups.set(relNorm, bName);
              backedBytes += meta.size;
            } catch {
              skippedErrorCount += 1;
            }
            if ((i + 1) % BASELINE_BATCH_SIZE === 0) {
              await new Promise((resolve) => setImmediate(resolve));
            }
          }
        }

        return buildBaselineResult({ rootReal, scan, maxFiles, capturedAt, isGit, baselineDir, backups, backedBytes, skippedLimitCount, skippedErrorCount });
      } catch {
        return null;
      }
    });
  }

  function commitWorkspaceDiffToCheckpoint(room, runId, workspaceDir, baseline, { revertUnauthorized = false } = {}) {
    if (!baseline || !room || !runId) return { recorded: 0, reverted: [], changedFiles: [] };
    const reverted = [];
    const changedFiles = [];
    let recorded = 0;
    try {
      const scanLimit = baseline.maxFiles || WORKSPACE_SCAN_MAX_FILES;
      const afterScan = scanWorkspaceFiles(baseline.rootReal, scanLimit);
      const after = afterScan.files;
      const isTruncated = Boolean(baseline.truncated || afterScan.truncated);
      const cpDir = roomCpDir(room.id, runId);
      const ensureCp = () => {
        if (!Array.isArray(room.checkpoints)) room.checkpoints = [];
        let cp = room.checkpoints.find((x) => x && x.id === runId);
        if (!cp) {
          cp = { id: runId, at: Date.now(), files: [] };
          room.checkpoints.push(cp);
          while (room.checkpoints.length > 10) {
            const evicted = room.checkpoints.shift();
            if (evicted?.id) {
              try { fs.rmSync(roomCpDir(room.id, evicted.id), { recursive: true, force: true }); } catch {}
            }
          }
        }
        return cp;
      };

      const backupRevertedTarget = (relNorm, targetPath) => {
        try {
          if (!fs.existsSync(targetPath)) return;
          const revDir = path.join(cpDir, '_reverted');
          fs.mkdirSync(revDir, { recursive: true, mode: 0o700 });
          const safeName = `${Date.now()}_${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 8)}_${path.basename(relNorm)}`;
          fs.copyFileSync(targetPath, path.join(revDir, safeName));
        } catch { /* ignore backup error */ }
      };

      for (const [relNorm, cur] of after) {
        const prev = baseline.files.get(relNorm);
        const absTarget = path.join(baseline.rootReal, relNorm);
        if (!prev) {
          // When scan was truncated, never treat pre-existing un-scanned old files as newly created
          if (isTruncated) {
            const birthOk = cur.birthtimeMs > 0
              ? cur.birthtimeMs >= (baseline.capturedAt || 0) - 1000
              : cur.mtimeMs >= (baseline.capturedAt || 0) - 1000;
            if (!birthOk || (baseline.isGit && isGitTrackedSync(baseline.rootReal, relNorm))) {
              continue;
            }
          }
          // Newly created file
          if (revertUnauthorized) {
            try {
              backupRevertedTarget(relNorm, absTarget);
              fs.unlinkSync(absTarget);
              reverted.push(`删除越权新建文件 ${relNorm}（已备份）`);
            } catch { /* ignore */ }
            continue;
          }
          const cp = ensureCp();
          changedFiles.push({ relPath: relNorm, action: 'created' });
          if (!cp.files.some((f) => f.relPath === relNorm)) {
            cp.files.push({ relPath: relNorm, existed: false, size: 0, backupFile: '' });
            recorded += 1;
          }
        } else if (prev.size !== cur.size || Math.abs(prev.mtimeMs - cur.mtimeMs) > 10) {
          // Modified existing file
          const preName = baseline.backups.get(relNorm);
          const prePath = preName ? path.join(baseline.baselineDir, preName) : '';
          if (revertUnauthorized) {
            if (prePath && fs.existsSync(prePath)) {
              try {
                backupRevertedTarget(relNorm, absTarget);
                fs.copyFileSync(prePath, absTarget);
                reverted.push(`还原越权修改文件 ${relNorm}（已备份）`);
              } catch { /* ignore */ }
            }
            continue;
          }
          changedFiles.push({ relPath: relNorm, action: 'modified' });
          if (prePath && fs.existsSync(prePath)) {
            const cp = ensureCp();
            if (!cp.files.some((f) => f.relPath === relNorm)) {
              fs.mkdirSync(cpDir, { recursive: true, mode: 0o700 });
              const backupFile = `${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 16)}.bak`;
              fs.copyFileSync(prePath, path.join(cpDir, backupFile));
              cp.files.push({ relPath: relNorm, existed: true, size: prev.size, backupFile });
              recorded += 1;
            }
          }
        }
      }
      // Also detect deleted existing files
      for (const [relNorm, prev] of baseline.files) {
        if (after.has(relNorm)) continue;
        // If afterScan was truncated, only treat as deleted if the file actually no longer exists on disk
        if (afterScan.truncated && fs.existsSync(path.join(baseline.rootReal, relNorm))) continue;
        const preName = baseline.backups.get(relNorm);
        const prePath = preName ? path.join(baseline.baselineDir, preName) : '';
        if (!prePath || !fs.existsSync(prePath)) continue;
        const absTarget = path.join(baseline.rootReal, relNorm);
        if (revertUnauthorized) {
          try {
            fs.mkdirSync(path.dirname(absTarget), { recursive: true });
            fs.copyFileSync(prePath, absTarget);
            reverted.push(`恢复只读越权删除文件 ${relNorm}`);
          } catch { /* ignore */ }
          continue;
        }
        const cp = ensureCp();
        changedFiles.push({ relPath: relNorm, action: 'deleted' });
        if (!cp.files.some((f) => f.relPath === relNorm)) {
          fs.mkdirSync(cpDir, { recursive: true, mode: 0o700 });
          const backupFile = `${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 16)}.bak`;
          fs.copyFileSync(prePath, path.join(cpDir, backupFile));
          cp.files.push({ relPath: relNorm, existed: true, size: prev.size, backupFile });
          recorded += 1;
        }
      }
      return { recorded, reverted, changedFiles, ...(baseline.warning ? { warning: baseline.warning } : {}) };
    } catch {
      return { recorded, reverted, changedFiles, ...(baseline.warning ? { warning: baseline.warning } : {}) };
    } finally {
      if (baseline.baselineDir) {
        try { fs.rmSync(baseline.baselineDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  function importPreWriteSnapshot(room, cpId, snapshot, title = '') {
    if (!room || !cpId || !snapshot || !Array.isArray(snapshot.entries)) return null;
    if (!Array.isArray(room.checkpoints)) room.checkpoints = [];
    const dir = roomCpDir(room.id, cpId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = [];
    for (const ent of snapshot.entries) {
      const relNorm = String(ent?.relPath || '').replace(/\\/g, '/');
      if (!relNorm || isSensitivePath(relNorm)) continue;
      if (ent.existed && ent.backupPath && fs.existsSync(ent.backupPath)) {
        const stat = fs.statSync(ent.backupPath);
        const backupFile = `${crypto.createHash('sha256').update(relNorm).digest('hex').slice(0, 16)}.bak`;
        fs.copyFileSync(ent.backupPath, path.join(dir, backupFile));
        files.push({ relPath: relNorm, existed: true, size: stat.size, backupFile });
      } else {
        files.push({ relPath: relNorm, existed: false, size: 0, backupFile: '' });
      }
    }
    const cp = { id: cpId, at: Date.now(), ...(title ? { title } : {}), files };
    room.checkpoints.push(cp);
    while (room.checkpoints.length > 10) {
      const evicted = room.checkpoints.shift();
      if (evicted?.id) {
        try { fs.rmSync(roomCpDir(room.id, evicted.id), { recursive: true, force: true }); } catch {}
      }
    }
    return cp;
  }

  return { recordBeforeWrite, rollbackCheckpoint, captureWorkspaceBaseline, captureWorkspaceBaselineAsync, commitWorkspaceDiffToCheckpoint, importPreWriteSnapshot };
}

export function ensureStarterUserMd(collabDir) {
  try {
    fs.mkdirSync(collabDir, { recursive: true });
    const userMdPath = path.join(collabDir, 'USER.md');
    if (fs.existsSync(userMdPath)) return;
    fs.writeFileSync(
      userMdPath,
      [
        '# 协作室常驻规则（USER.md）',
        '',
        '- 严禁在任务中途杀掉全部 `node.exe` 或重启 `127.0.0.1:3323`（协作室自身）。',
        '- 未经总指挥明确同意，不得擅自向线上服务器或全量用户推送更新。',
        '- 修改或新增产出文件后，请在回复中用反引号标出路径（例如 `docs/指南.md`）。',
        '- 严禁在回复、文档或日志中输出任何 API Key、Token、私钥等敏感凭据。',
        '',
      ].join('\n'),
      'utf8',
    );
  } catch { /* ignore */ }
}

export function loadWorkspaceContextBlocks(workspaceDir, collabDir) {
  const blocks = [];
  let totalChars = 0;
  const maxTotal = 6000;
  const maxEach = 2400;

  const tryRead = (label, filePath) => {
    if (totalChars >= maxTotal) return;
    try {
      if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
      if (isSensitivePath(filePath)) return;
      let text = fs.readFileSync(filePath, 'utf8').trim();
      if (!text) return;
      if (text.length > maxEach) text = `${text.slice(0, maxEach)}\n…[已截断，完整内容可用 read_file 查看]`;
      const remain = maxTotal - totalChars;
      if (text.length > remain) text = `${text.slice(0, Math.max(200, remain))}\n…[已截断]`;
      totalChars += text.length;
      blocks.push({ title: label, text });
    } catch { /* ignore */ }
  };

  if (collabDir) {
    tryRead('【长期用户偏好（USER.md）】', path.join(collabDir, 'USER.md'));
    tryRead('【协作记忆（MEMORY.md）】', path.join(collabDir, 'MEMORY.md'));
  }

  if (workspaceDir && fs.existsSync(workspaceDir)) {
    for (const fname of ['AGENTS.md', '.hermes.md', 'CLAUDE.md', 'SOUL.md', 'MEMORY.md']) {
      tryRead(`【项目规范（${fname}）】`, path.join(workspaceDir, fname));
    }
  }
  return blocks;
}

function parseSkillMeta(rawText, fallbackName) {
  const text = String(rawText || '');
  let name = fallbackName;
  let description = '';
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const n = fm[1].match(/^name\s*:\s*(.+)$/im);
    const d = fm[1].match(/^description\s*:\s*(.+)$/im);
    if (n?.[1]) name = n[1].trim().replace(/^["']|["']$/g, '');
    if (d?.[1]) description = d[1].trim().replace(/^["']|["']$/g, '');
  }
  if (!description) {
    const heading = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').split(/\r?\n/).find((l) => l.trim());
    if (heading) description = heading.replace(/^#+\s*/, '').trim().slice(0, 120);
  }
  return { name, description };
}

export function createSkillRegistry(collabDir) {
  const globalSkillsDir = path.join(collabDir, 'skills');

  function ensureStarterSkills() {
    try {
      const starters = [
        {
          dir: 'agentchat-local-deploy',
          name: 'agentchat-local-deploy',
          description: '本地修改 AgentChat 服务端或前端 ui-override 后的安全验证与重启流程（不误杀 3323）',
          body: [
            '# AgentChat 本地验证与重启规范',
            '',
            '1. 前端文件位于 `<AGENTCHAT_APP_DIR>/platform-ui/`，修改后按项目部署说明刷新静态资源版本号。',
            '2. 修改 JS 后先执行 `node --check <file>` 校验语法。',
            '3. 只可精准重启聊天主网关进程（如 3322），严禁粗暴终止所有 `node` 进程或误杀独立协作引擎（3323）。',
            '4. 未获明确授权前，禁止向远程生产服务器发布或上传变更。',
          ].join('\n'),
        },
        {
          dir: 'collab-safe-patching',
          name: 'collab-safe-patching',
          description: '多 Agent 协作修改文件防冲突、按需回滚快照与精简总结规范',
          body: [
            '# 协作室改码与交卷规范',
            '',
            '1. 大文件先用 `search_text` / `read_file(startLine, endLine)` 精确定位再改，避免全量读写。',
            '2. 写作任务如需要生成新文件，优先分段写入并在最终回复中用反引号标明文件相对路径。',
            '3. 每次写入会自动创建改前快照，如遇改动失误可提示用户通过 `/rollback` 或右侧一键回滚撤回。',
          ].join('\n'),
        },
        {
          dir: 'ponytail-review',
          name: 'ponytail-review',
          description: '按六个维度深度审查 diff 或 PR，只读出报告',
          body: [
            "# 深度变更审查",
            "",
            "先读完整 diff、任务目标、所有相关调用方和测试，理解数据流、接口契约及失败边界。审查期间只读，交付报告，不修改代码。",
            "",
            "按顺序查六类问题：正确性（旧数据、边界输入与失败路径）、安全与数据丢失（权限、校验和回滚）、并发与规模（重试、竞态与大输入）、缺失测试（关键分支与回归）、性能（热路径和资源浪费）、精简（能复用的逻辑与假抽象）。",
            "",
            "无反例不报错。每条先找出可触发的代码路径；判断代码无用前全仓搜索引用及动态入口。带有 `shortcut:` 标记且未越过任务、数据或安全边界的权宜方案不判返工。略过纯风格意见。",
            "",
            "按风险排序并统一编号。每条用四段：",
            "1. 现状：指出文件、行号和当前行为。",
            "2. 具体反例：写清输入或操作顺序、预期和实际行为。",
            "3. 最小修法：指出最小改动位置及需覆盖的验证。",
            "4. 不修后果：说明影响范围和触发条件。",
            "",
            "没有可证实的问题时直接说明，并列出关键未验证范围。",
          ].join('\n'),
        },
        {
          dir: 'ponytail-audit',
          name: 'ponytail-audit',
          description: '追踪入口、负载和数据流后按风险做全仓体检，只读出报告',
          body: [
            "# 全仓工程体检",
            "",
            "先读仓库说明、构建入口和部署配置，确认运行入口、关键业务、典型负载、数据规模与信任边界。从入口追到存储、外部调用和最终输出，检查错误恢复、并发与重试链路。只读调查，交付报告，不修改代码。",
            "",
            "沿数据流排查具体 Bug、越权和数据丢失，加上竞态与规模问题、关键缺测、慢路径，以及能证实的死代码与假抽象。检查旧数据、失败重试和部分成功。判断无引用前搜索入口、调用方、配置和动态加载。",
            "",
            "按影响、发生条件和证据排序，最多列 20 条。每项给出文件与行号、触发步骤、影响和最小修法，并标注关键未覆盖范围。缺少反例的猜测不计入问题。",
          ].join('\n'),
        },
        {
          dir: 'ponytail-debt',
          name: 'ponytail-debt',
          description: '汇总 shortcut 和 ponytail 注释，找出缺少升级触发条件的技术债',
          body: [
            "# 技术债账单",
            "",
            "搜索仓库中所有 `shortcut:` 和 `ponytail:` 标记，读上下文确认是源码注释，合并同一处的重复匹配。只读调查，交付报告，不修改代码。",
            "",
            "逐项列出文件与行号、标记类型、当前做法、已知局限、升级条件和可能影响；定位到实际受影响的调用方。没有明确且可判断的升级条件时标记 `no-trigger`，把这些条目优先列出。无法从注释确认的局限标为待确认。",
            "",
            "按影响排序并汇总两类标记与 `no-trigger` 的数量；没有匹配时说明扫描范围。",
          ].join('\n'),
        },
      ];
      for (const s of starters) {
        const sDir = path.join(globalSkillsDir, s.dir);
        const sFile = path.join(sDir, 'SKILL.md');
        if (!fs.existsSync(sFile)) {
          fs.mkdirSync(sDir, { recursive: true });
          fs.writeFileSync(sFile, `---\nname: ${s.name}\ndescription: ${s.description}\n---\n\n${s.body}\n`, { encoding: 'utf8', flag: 'wx' });
        }
      }
    } catch { /* ignore */ }
  }

  function listSkills(workspaceDir = '') {
    const roots = [globalSkillsDir];
    if (workspaceDir && fs.existsSync(workspaceDir)) {
      roots.push(path.join(workspaceDir, '.collab-skills'));
    }
    const found = new Map();
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      let dirs;
      try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const ent of dirs) {
        if (!ent.isDirectory()) continue;
        const skillFile = path.join(root, ent.name, 'SKILL.md');
        if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) continue;
        try {
          const raw = fs.readFileSync(skillFile, 'utf8');
          const meta = parseSkillMeta(raw, ent.name);
          found.set(meta.name.toLowerCase(), {
            name: meta.name,
            description: meta.description,
            filePath: skillFile,
            source: root === globalSkillsDir ? 'global' : 'workspace',
          });
        } catch { /* ignore */ }
      }
    }
    return [...found.values()];
  }

  function buildSkillIndexBlock(workspaceDir = '') {
    const items = listSkills(workspaceDir);
    if (!items.length) return null;
    const lines = items.slice(0, 20).map((s) => `- \`${s.name}\`: ${s.description || '无描述'}`);
    return {
      title: '【可用技能包目录（渐进按需加载）】需要时可调用 `load_skill` 工具读取完整步骤，经验可沉淀为 `save_skill`：',
      text: lines.join('\n'),
    };
  }

  function loadSkill(name, workspaceDir = '') {
    const q = String(name || '').trim().toLowerCase();
    if (!q) return '错误：skill name 不能为空';
    const items = listSkills(workspaceDir);
    const hit = items.find((s) => s.name.toLowerCase() === q) || items.find((s) => s.name.toLowerCase().includes(q));
    if (!hit) {
      const avail = items.map((s) => s.name).join('、') || '暂无';
      return `未找到技能 "${name}"。当前可用技能：${avail}`;
    }
    const raw = fs.readFileSync(hit.filePath, 'utf8');
    const capped = raw.length > 10000 ? `${raw.slice(0, 10000)}\n…[内容过长已截断]` : raw;
    return `### 技能：${hit.name}\n${capped}`;
  }

  function saveSkill({ name, description = '', content = '' }) {
    const slug = String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    if (!slug) throw new Error('技能名称无效');
    const cleanBody = String(content || '').trim();
    if (!cleanBody) throw new Error('技能正文不能为空');
    const desc = String(description || slug).replace(/\r?\n/g, ' ').trim().slice(0, 200);
    const dir = path.join(globalSkillsDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'SKILL.md');
    const fullText = `---\nname: ${slug}\ndescription: ${desc}\n---\n\n${cleanBody}\n`;
    fs.writeFileSync(filePath, fullText, 'utf8');
    return { name: slug, description: desc, filePath };
  }

  return { ensureStarterSkills, listSkills, buildSkillIndexBlock, loadSkill, saveSkill };
}

function execGitBrief(args, cwd, timeout = 4000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) resolve('');
      else resolve(String(stdout || '').trim());
    });
  });
}

export async function expandPromptReferences(prompt, workspaceDir) {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return [];
  const src = String(prompt || '');
  const blocks = [];
  const seen = new Set();

  for (const m of src.matchAll(/(?:^|\s)@file:([^\s`'"]+)/gi)) {
    const rawRef = String(m[1] || '').trim().replace(/[.,;:!?)]+$/, '');
    if (!rawRef || seen.has(`file:${rawRef}`)) continue;
    seen.add(`file:${rawRef}`);
    if (isSensitivePath(rawRef)) {
      blocks.push({ title: `【引用拦截 @file:${rawRef}】`, text: '该路径涉及敏感凭据或受保护目录，已安全跳过。' });
      continue;
    }
    const checked = resolveInsideDir(workspaceDir, rawRef);
    if (!checked || !fs.existsSync(checked.targetPath) || !fs.statSync(checked.targetPath).isFile()) {
      blocks.push({ title: `【引用未找到 @file:${rawRef}】`, text: '文件不存在或超出当前工作目录范围。' });
      continue;
    }
    try {
      const buf = fs.readFileSync(checked.targetPath);
      if (buf.includes(0)) continue;
      let txt = buf.toString('utf8');
      if (txt.length > 10000) txt = `${txt.slice(0, 10000)}\n…[文件超过 10KB 已截断]`;
      blocks.push({ title: `【引用文件 @file:${checked.relPath}】`, text: txt });
    } catch { /* ignore */ }
  }

  for (const m of src.matchAll(/(?:^|\s)@dir(?::([^\s`'"]+))?(?=\s|$)/gi)) {
    const rawDir = String(m[1] || '.').trim().replace(/[.,;:!?)]+$/, '');
    if (seen.has(`dir:${rawDir}`)) continue;
    seen.add(`dir:${rawDir}`);
    if (isSensitivePath(rawDir)) continue;
    const checked = resolveInsideDir(workspaceDir, rawDir);
    if (!checked || !fs.existsSync(checked.targetPath) || !fs.statSync(checked.targetPath).isDirectory()) continue;
    const rows = [];
    const walk = (cur, depth) => {
      if (rows.length >= 120 || depth > 2) return;
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (rows.length >= 120) break;
        if (['.git', 'node_modules', '.next', 'dist', 'build', '.collab-worktrees'].includes(ent.name)) continue;
        const p = path.join(cur, ent.name);
        const rel = path.relative(checked.rootReal, p).replace(/\\/g, '/');
        rows.push(ent.isDirectory() ? `${rel}/` : rel);
        if (ent.isDirectory() && depth < 2) walk(p, depth + 1);
      }
    };
    walk(checked.targetPath, 0);
    if (rows.length) {
      blocks.push({ title: `【引用目录 @dir:${checked.relPath}】`, text: rows.join('\n') });
    }
  }

  if (/(?:^|\s)@diff(?=\s|$)/i.test(src)) {
    const stat = await execGitBrief(['diff', '--stat'], workspaceDir);
    const diff = await execGitBrief(['diff'], workspaceDir);
    const body = [stat, diff].filter(Boolean).join('\n\n');
    if (body) {
      blocks.push({
        title: '【引用变更 @diff】',
        text: body.length > 10000 ? `${body.slice(0, 10000)}\n…[diff 已截断]` : body,
      });
    }
  }

  return blocks;
}
