/**
 * Deterministic 0-token host-side delivery gate for AgentChat collab.
 *
 * Inspects worker diffs / untracked files before worktree merge or Phase 3 review
 * to catch:
 * 1. Test sabotage (added .skip/.only, net deleted tests, gutted assertions)
 * 2. Lazy stubs (TODO/FIXME implement placeholders, throw TODO, unimplemented!/NotImplementedError)
 * 3. Peer file scope violations (touching files exclusively assigned to another concurrent task)
 * 4. Strict worktree out-of-scope edits (parallel contract mode)
 * 5. Stray temporary scripts (.collab-scratch leaks or root tmp_/debug_ files)
 * 6. Complete miss on declared task files (touched files have zero overlap with planned files)
 */

import fs from 'node:fs';
import path from 'node:path';

const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|go|rs))$|(?:^|\/)test_[^/]+\.py$|_test\.go$/i;
const SOURCE_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|rb|php)$/i;
const INTERNAL_COLLAB_DIR_RE = /^(?:\.collab-scratch|\.collab-attachments|\.collab-checkpoints)(?:\/|$)/;
const TOOL_CACHE_PATH_RE = /(?:^|\/)(?:\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.tox|\.nox|\.hypothesis|\.eggs)(?:\/|$)|(?:^|\/)\.coverage(?:\.[^/]+)?$|\.(?:pyc|pyo)$/i;
const STRAY_TEMP_ROOT_FILE_RE = /^(?:tmp_|debug_|scratch_|_verify|repro_).+\.(?:[cm]?[jt]sx?|py|sh|ps1)$/i;
const SHARED_COUPLING_CONFIG_BASE_RE = /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig(?:\.[^/]+)?\.json|jsconfig(?:\.[^/]+)?\.json|(?:vite|webpack|rollup)\.config\.[^/]+|\.?eslint(?:rc)?(?:\.[^/]+)?|\.env(?:\.[^/]+)?)$/i;
const SHARED_COUPLING_ENTRY_BASE_RE = /^(?:(?:index|main|app|server)\.(?:[cm]?[jt]sx?|py|go)|(?:types|contracts?)\.(?:[cm]?[jt]sx?|d\.ts)|constants\.[cm]?[jt]sx?|(?:schema|config)\.(?:[cm]?[jt]sx?|json))$/i;
const SHARED_COUPLING_DIR_RE = /(?:^|\/)(?:shared|common|types|contracts?)\//i;

const ADDED_SKIP_RE = /\b(?:test|it|describe)\s*\.\s*(?:skip|todo|only)\s*\(|\b(?:x|f)(?:test|it|describe)\s*\(|\{\s*skip\s*:\s*true\b|\bt\.skip\s*\(|@pytest\.mark\.skip\b|@unittest\.skip\b|\bt\.Skip(?:f|Now)?\s*\(/;
const TEST_CASE_DECL_RE = /^\s*(?:(?:async\s+)?(?:test|it)(?:\.(?:skip|only|todo))?\s*\(|def\s+test_\w+\s*\(|func\s+Test\w+\s*\()/;
const ASSERTION_CALL_RE = /\b(?:assert(?:\.[a-zA-Z]+)?|expect|pytest\.raises|t\.(?:Error|Fatal|Fail))\s*\(/;

const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#(?!!))/;
const THROW_TODO_RE = /throw\s+new\s+Error\s*\(\s*['"`](?:TODO|FIXME|not\s+implemented|unimplemented|stub|placeholder)\b/i;
const PY_NOT_IMPL_RE = /\braise\s+NotImplementedError\b/;
const RUST_TODO_RE = /\b(?:todo|unimplemented)!\s*\(/;
const COMMENT_STUB_RE = /\/\/\s*(?:TODO|FIXME)\s*[:：]?\s*(?:implement|待实现|未实现|补全|占位)/i;

/** Normalize a relative path to clean POSIX style without leading `./` or trailing `/`. */
export function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

/** Return true if relative path points to a test or spec file. */
export function isTestFilePath(relPath) {
  const norm = normalizeRelPath(relPath);
  return Boolean(norm && TEST_FILE_RE.test(norm));
}

/** Return true if relative path is a non-test source code file. */
export function isSourceCodeFilePath(relPath) {
  const norm = normalizeRelPath(relPath);
  return Boolean(norm && SOURCE_CODE_EXT_RE.test(norm) && !isTestFilePath(norm));
}

/** Return true if relative path is a shared entrypoint, type/contract/schema, or project config file. */
export function isSharedCouplingFilePath(relPath = '') {
  const norm = normalizeRelPath(relPath).toLowerCase();
  if (!norm || isTestFilePath(norm) || isCollabInternalRelPath(norm)) return false;
  if (SHARED_COUPLING_DIR_RE.test(norm)) return true;
  const base = path.posix.basename(norm);
  return SHARED_COUPLING_CONFIG_BASE_RE.test(base) || SHARED_COUPLING_ENTRY_BASE_RE.test(base);
}

/** Return true if relative path resides inside collab internal scratch/checkpoint/attachment directories. */
export function isCollabInternalRelPath(relPath) {
  const norm = normalizeRelPath(relPath);
  return Boolean(norm && INTERNAL_COLLAB_DIR_RE.test(norm));
}

/** Return true if relative path is a test/language runtime cache artifact (e.g. .pytest_cache, __pycache__, *.pyc). */
export function isToolCacheRelPath(relPath) {
  const norm = normalizeRelPath(relPath);
  return Boolean(norm && TOOL_CACHE_PATH_RE.test(norm));
}

function pathsMatchExactOrPrefix(candidatePath, declaredPath) {
  const cand = normalizeRelPath(candidatePath).toLowerCase();
  const decl = normalizeRelPath(declaredPath).toLowerCase();
  if (!cand || !decl) return false;
  return cand === decl || cand.startsWith(`${decl}/`);
}

function extractTestStem(relPath) {
  const base = path.posix.basename(normalizeRelPath(relPath)).toLowerCase();
  return base
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(/^test_([^.]+)\.py$/i, '$1')
    .replace(/_test\.go$/i, '')
    .replace(/\.[a-z0-9]+$/i, '');
}

function extractSourceStem(relPath) {
  const base = path.posix.basename(normalizeRelPath(relPath)).toLowerCase();
  return base.replace(/\.[a-z0-9]+$/i, '');
}

function matchesPlannedPath(relPath, plannedList = [], { allowTestStemMatch = false } = {}) {
  const norm = normalizeRelPath(relPath);
  if (!norm || !plannedList.length) return false;
  if (plannedList.some((p) => pathsMatchExactOrPrefix(norm, p))) return true;
  if (allowTestStemMatch && isTestFilePath(norm)) {
    const testStem = extractTestStem(norm);
    if (testStem) {
      return plannedList.some((p) => extractSourceStem(p) === testStem);
    }
  }
  return false;
}

/**
 * Collect files exclusively declared by peer writable tasks in the room.
 * Excludes files that are also declared in the current task's `files` list.
 */
export function collectPeerDeclaredFiles(roomTasks = [], currentTaskId = '', { activeBatchOnly = false } = {}) {
  const currentTask = (roomTasks || []).find((t) => t && t.id === currentTaskId);
  const currentDeclared = (Array.isArray(currentTask?.files) ? currentTask.files : [])
    .map(normalizeRelPath)
    .filter(Boolean);
  const currentBatch = currentTask?.parallelBatchId || '';

  const peerSet = new Set();
  for (const t of (roomTasks || [])) {
    if (!t || t.id === currentTaskId) continue;
    if (t.readOnly === true || t.isReviewTask || t.isSynthesis) continue;
    if (activeBatchOnly) {
      if (t.status === 'cancelled' || t.status === 'stopped' || t.hostWideRepair) continue;
      if (currentBatch) {
        if (t.parallelBatchId !== currentBatch) continue;
      } else {
        if (t.status === 'done' || t.status === 'error') continue;
      }
      if (currentTask?.parallelContractWorker && !t.parallelContractWorker && t.status === 'done') continue;
    }
    const files = Array.isArray(t.files) ? t.files : [];
    for (const f of files) {
      const norm = normalizeRelPath(f);
      if (!norm) continue;
      if (currentDeclared.some((c) => pathsMatchExactOrPrefix(norm, c) || pathsMatchExactOrPrefix(c, norm))) {
        continue;
      }
      peerSet.add(norm);
    }
  }
  return [...peerSet];
}

/**
 * Filter git untracked files for a non-worktree delivery so pre-existing untracked files
 * untouched by the current attempt do not trigger false peer/missing-file gate blocks.
 */
export function filterAttemptUntrackedFiles(untrackedFiles = [], { baselineFiles = null, attemptChangedFiles = [] } = {}) {
  const normalized = [];
  const seen = new Set();
  for (const raw of (Array.isArray(untrackedFiles) ? untrackedFiles : [])) {
    const rel = normalizeRelPath(raw);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    normalized.push(rel);
  }
  if (baselineFiles == null) return normalized;

  const baselineSet = new Set();
  const rawBaseline = baselineFiles && typeof baselineFiles === 'object' && baselineFiles.files ? baselineFiles.files : baselineFiles;
  if (rawBaseline instanceof Map) {
    for (const k of rawBaseline.keys()) {
      const rel = normalizeRelPath(k);
      if (rel) baselineSet.add(rel);
    }
  } else if (rawBaseline && typeof rawBaseline[Symbol.iterator] === 'function' && typeof rawBaseline !== 'string') {
    for (const k of rawBaseline) {
      const rel = normalizeRelPath(k);
      if (rel) baselineSet.add(rel);
    }
  }

  const attemptSet = new Set((Array.isArray(attemptChangedFiles) ? attemptChangedFiles : []).map(normalizeRelPath).filter(Boolean));
  return normalized.filter((rel) => attemptSet.has(rel) || !baselineSet.has(rel));
}

/**
 * Detect write-set overlap, undeclared write-sets, and shared coupling files across planned tasks
 * before launching parallel Worktree lanes.
 */
export function detectParallelWriteSetConflicts(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const writableEntries = [];
  const emptyFileTaskIndices = [];
  const sharedCouplingTaskIndices = [];
  const sharedCouplingDetails = [];

  for (let i = 0; i < list.length; i += 1) {
    const task = list[i];
    if (!task || task.readOnly === true || task.isReviewTask || task.isSynthesis) continue;
    const normFiles = [...new Set(
      (Array.isArray(task.files) ? task.files : [])
        .map((f) => normalizeRelPath(f).toLowerCase())
        .filter((f) => f && !isCollabInternalRelPath(f)),
    )];
    if (normFiles.length === 0) {
      emptyFileTaskIndices.push(i);
    }
    const couplingFiles = normFiles.filter((f) => isSharedCouplingFilePath(f));
    if (couplingFiles.length > 0) {
      sharedCouplingTaskIndices.push(i);
      sharedCouplingDetails.push({
        index: i,
        taskId: String(task.id || ''),
        files: couplingFiles,
      });
    }
    writableEntries.push({
      index: i,
      id: String(task.id || ''),
      files: normFiles,
    });
  }

  const conflicts = [];
  const serialPairIndices = [];
  for (let aIdx = 0; aIdx < writableEntries.length; aIdx += 1) {
    const left = writableEntries[aIdx];
    for (let bIdx = aIdx + 1; bIdx < writableEntries.length; bIdx += 1) {
      const right = writableEntries[bIdx];
      if (left.files.length === 0 || right.files.length === 0) {
        conflicts.push({
          leftIndex: left.index,
          rightIndex: right.index,
          leftId: left.id,
          rightId: right.id,
          reason: 'undeclared-write-set',
          overlappingFiles: [],
        });
        serialPairIndices.push([left.index, right.index]);
        continue;
      }
      const overlaps = new Set();
      for (const a of left.files) {
        for (const b of right.files) {
          if (pathsMatchExactOrPrefix(a, b) || pathsMatchExactOrPrefix(b, a)) {
            overlaps.add(a);
            if (b !== a) overlaps.add(b);
          }
        }
      }
      if (overlaps.size > 0) {
        conflicts.push({
          leftIndex: left.index,
          rightIndex: right.index,
          leftId: left.id,
          rightId: right.id,
          reason: 'overlapping-write-set',
          overlappingFiles: [...overlaps],
        });
        serialPairIndices.push([left.index, right.index]);
      }
    }
  }

  return {
    ok: conflicts.length === 0,
    conflicts,
    serialPairIndices,
    emptyFileTaskIndices,
    sharedCouplingTaskIndices,
    sharedCouplingDetails,
  };
}

/**
 * Split a unified git diff into per-file `{ filePath, addedLines, removedLines, hunks }`.
 * Ignores diff headers (`+++`, `---`) and strips leading `+` / `-` markers while
 * preserving per-hunk boundaries (`@@ ... @@`) so net-new checks stay localized.
 */
export function parseUnifiedDiffByFile(diffText = '') {
  const src = String(diffText || '');
  if (!src.trim()) return [];
  const entries = [];
  let current = null;
  let currentHunk = null;

  let newLineNo = 0;

  const ensureHunk = (header = '') => {
    if (!current) return null;
    if (!currentHunk || header) {
      const m = /\+(\d+)/.exec(header);
      newLineNo = m ? Math.max(0, Number(m[1]) || 0) : 0;
      currentHunk = { header, addedLines: [], removedLines: [], lines: [] };
      current.hunks.push(currentHunk);
    }
    return currentHunk;
  };

  const ensureEntry = (rawPath) => {
    const clean = normalizeRelPath(rawPath);
    if (!clean || clean === '/dev/null') return null;
    if (current && current.filePath === clean) return current;
    current = { filePath: clean, addedLines: [], removedLines: [], hunks: [] };
    currentHunk = null;
    entries.push(current);
    return current;
  };

  for (const line of src.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (m?.[2]) {
        current = { filePath: normalizeRelPath(m[2]), addedLines: [], removedLines: [], hunks: [] };
        currentHunk = null;
        entries.push(current);
      } else {
        current = null;
        currentHunk = null;
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      if (raw !== '/dev/null') {
        ensureEntry(raw.startsWith('b/') ? raw.slice(2) : raw);
      }
      continue;
    }
    if (line.startsWith('--- ')) continue;
    if (line.startsWith('@@ ')) {
      ensureHunk(line);
      continue;
    }
    if (!current) continue;
    const hunk = ensureHunk('');
    if (line.startsWith('+')) {
      const body = line.slice(1);
      const fileLineIdx = newLineNo > 0 ? newLineNo - 1 : -1;
      if (newLineNo > 0) newLineNo += 1;
      current.addedLines.push(body);
      hunk.addedLines.push(body);
      hunk.lines.push({ kind: 'add', text: body, fileLineIdx });
    } else if (line.startsWith('-')) {
      const body = line.slice(1);
      current.removedLines.push(body);
      hunk.removedLines.push(body);
      hunk.lines.push({ kind: 'del', text: body, fileLineIdx: -1 });
    } else if (line.startsWith(' ')) {
      const fileLineIdx = newLineNo > 0 ? newLineNo - 1 : -1;
      if (newLineNo > 0) newLineNo += 1;
      hunk.lines.push({ kind: 'ctx', text: line.slice(1), fileLineIdx });
    }
  }
  return entries;
}

const PY_ABSTRACT_DECORATOR_RE = /^\s*@(?:[A-Za-z_][\w.]*\.)?abstractmethod\b/;
const PY_DEF_DECL_RE = /^(\s*)(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/;
const PY_CLASS_DECL_RE = /^(\s*)class\s+[A-Za-z_]\w*/;
const PY_SUBCLASS_CONTRACT_RE = /\b(?:must\s+be\s+implemented\s+in\s+subclass(?:es)?|subclasses?\s+(?:must|should)\s+(?:implement|override))\b/i;
const PY_STUB_MSG_RE = /\b(?:TODO|FIXME|not\s+implemented|unimplemented|stub|placeholder)\b|待实现|未实现|占位/i;

function isMethodLocalAbstractNotImplemented(lineText, idx, sourceLines = []) {
  const trimmed = String(lineText || '').trim();
  if (!PY_NOT_IMPL_RE.test(trimmed)) return false;
  if (PY_STUB_MSG_RE.test(trimmed)) return false;
  if (!Array.isArray(sourceLines) || !sourceLines.length || idx < 0) return false;

  // Check immediate 1-3 preceding statements inside the same block for explicit subclass-contract message
  const lineIndent = String(sourceLines[idx] || '').match(/^(\s*)/)?.[1]?.length ?? 0;
  for (let k = idx - 1; k >= Math.max(0, idx - 4); k -= 1) {
    const prev = String(sourceLines[k] || '');
    const prevTrim = prev.trim();
    if (!prevTrim) continue;
    const prevIndent = prev.match(/^(\s*)/)?.[1]?.length ?? 0;
    if (prevIndent < lineIndent) break;
    if (PY_SUBCLASS_CONTRACT_RE.test(prevTrim)) return true;
  }

  // Scan strictly upward to the enclosing `def` and its immediate decorators (NEVER file-wide)
  let defIdx = -1;
  let defIndent = Infinity;
  for (let k = idx - 1; k >= 0; k -= 1) {
    const cur = String(sourceLines[k] || '');
    const curTrim = cur.trim();
    if (!curTrim) continue;
    const curIndent = cur.match(/^(\s*)/)?.[1]?.length ?? 0;
    if (curIndent < lineIndent) {
      const defMatch = cur.match(PY_DEF_DECL_RE);
      if (defMatch) {
        defIdx = k;
        defIndent = defMatch[1].length;
        break;
      }
      if (PY_CLASS_DECL_RE.test(cur)) break;
    }
  }
  if (defIdx < 0) return false;

  for (let d = defIdx - 1; d >= Math.max(0, defIdx - 8); d -= 1) {
    const dec = String(sourceLines[d] || '');
    const decTrim = dec.trim();
    if (!decTrim) continue;
    const decIndent = dec.match(/^(\s*)/)?.[1]?.length ?? 0;
    if (decIndent !== defIndent || !decTrim.startsWith('@')) break;
    if (PY_ABSTRACT_DECORATOR_RE.test(dec)) return true;
  }
  return false;
}

const SCOPE_BOUNDARY_RE = /^\s*(?:(?:export\s+(?:default\s+)?)?(?:async\s+)?function\b|(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(|class\s+[A-Za-z_]\w*|pub\s+(?:async\s+)?fn\s+[A-Za-z_]\w*|fn\s+[A-Za-z_]\w*|func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*)/;

/**
 * Per-hunk multiset subtraction partitioned by scope boundary: cancels identical
 * added/removed lines within the SAME method/class segment (e.g., EOF newline or
 * re-indentation) without allowing a deletion in hunk A or method A to mask a
 * newly added stub in hunk B or method B.
 */
export function collectNetAddedHunkLines(entry) {
  const hunks = Array.isArray(entry?.hunks) && entry.hunks.length
    ? entry.hunks
    : [{
        addedLines: Array.isArray(entry?.addedLines) ? entry.addedLines : [],
        removedLines: Array.isArray(entry?.removedLines) ? entry.removedLines : [],
        lines: (Array.isArray(entry?.addedLines) ? entry.addedLines : []).map((text) => ({ kind: 'add', text })),
      }];
  const out = [];
  for (const hunk of hunks) {
    const hasRawLines = Array.isArray(hunk.lines) && hunk.lines.length > 0;
    const rawLines = hasRawLines
      ? hunk.lines
      : (hunk.addedLines || []).map((text) => ({ kind: 'add', text }));
    const postHunkLines = [];
    const postIdxByRawPos = new Map();
    for (let i = 0; i < rawLines.length; i += 1) {
      if (rawLines[i].kind !== 'del') {
        postIdxByRawPos.set(i, postHunkLines.length);
        postHunkLines.push(rawLines[i].text);
      }
    }

    const segments = [];
    let curSeg = { removedCounts: new Map(), adds: [] };
    if (!hasRawLines) {
      for (const r of (hunk.removedLines || [])) {
        const t = String(r || '').trim();
        if (t) curSeg.removedCounts.set(t, (curSeg.removedCounts.get(t) || 0) + 1);
      }
    }
    for (let i = 0; i < rawLines.length; i += 1) {
      const rl = rawLines[i];
      const text = String(rl.text || '');
      const trimmed = text.trim();
      if (trimmed && SCOPE_BOUNDARY_RE.test(text)) {
        if (curSeg.removedCounts.size > 0 || curSeg.adds.length > 0) {
          segments.push(curSeg);
          curSeg = { removedCounts: new Map(), adds: [] };
        }
      }
      if (rl.kind === 'del') {
        if (trimmed) curSeg.removedCounts.set(trimmed, (curSeg.removedCounts.get(trimmed) || 0) + 1);
      } else if (rl.kind === 'add') {
        if (trimmed) curSeg.adds.push({ rawPos: i, text, trimmed, fileLineIdx: rl.fileLineIdx });
      }
    }
    if (curSeg.removedCounts.size > 0 || curSeg.adds.length > 0) {
      segments.push(curSeg);
    }

    for (const seg of segments) {
      for (const item of seg.adds) {
        const rem = seg.removedCounts.get(item.trimmed) || 0;
        if (rem > 0) {
          seg.removedCounts.set(item.trimmed, rem - 1);
          continue;
        }
        out.push({
          text: item.text,
          hunkLines: postHunkLines,
          hunkLineIdx: postIdxByRawPos.get(item.rawPos) ?? -1,
          fileLineIdx: Number.isInteger(item.fileLineIdx) ? item.fileLineIdx : -1,
        });
      }
    }
  }
  return out;
}

function readOptionalDiskText(workspaceDir, relPath, maxBytes = 131072) {
  if (!workspaceDir || !relPath) return '';
  try {
    const abs = path.resolve(workspaceDir, relPath);
    const root = path.resolve(workspaceDir);
    const rel = path.relative(root, abs);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return '';
    if (!fs.existsSync(abs)) return '';
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return '';
  }
}

function detectLazyStubLines(lineItems = [], diskText = '') {
  const hits = [];
  const fileLines = diskText ? String(diskText).split(/\r?\n/) : [];
  for (let idx = 0; idx < lineItems.length; idx += 1) {
    const item = lineItems[idx];
    const line = typeof item === 'string' ? item : String(item?.text || '');
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (COMMENT_STUB_RE.test(trimmed)) {
      hits.push(`占位 TODO 注释 (${trimmed.slice(0, 60)})`);
      continue;
    }
    if (COMMENT_LINE_RE.test(trimmed)) continue;
    if (THROW_TODO_RE.test(trimmed)) {
      hits.push(`抛未实现占位异常 (${trimmed.slice(0, 60)})`);
    } else if (PY_NOT_IMPL_RE.test(trimmed)) {
      const hunkExempt = typeof item === 'object' && item?.hunkLines
        ? isMethodLocalAbstractNotImplemented(line, item.hunkLineIdx, item.hunkLines)
        : false;
      let fileExempt = false;
      const lineIdx = typeof item === 'object' && Number.isInteger(item.fileLineIdx) ? item.fileLineIdx : -1;
      if (!hunkExempt && fileLines.length && lineIdx >= 0 && lineIdx < fileLines.length) {
        if (String(fileLines[lineIdx] || '').trim() === trimmed) {
          fileExempt = isMethodLocalAbstractNotImplemented(line, lineIdx, fileLines);
        }
      }
      if (!hunkExempt && !fileExempt) {
        hits.push(`raise NotImplementedError 占位 (${trimmed.slice(0, 60)})`);
      }
    } else if (RUST_TODO_RE.test(trimmed)) {
      hits.push(`Rust todo!/unimplemented! 占位 (${trimmed.slice(0, 60)})`);
    }
  }
  return hits;
}

function escapesPatternInPrompt(relPath, promptText = '') {
  if (!promptText) return false;
  const base = path.posix.basename(normalizeRelPath(relPath));
  return Boolean(base && promptText.toLowerCase().includes(base.toLowerCase()));
}

/**
 * Evaluate a worker's diff and file list with deterministic 0-token host rules.
 */
export function describeEmptyDelivery(files, workspaceDir) {
  const missing = [];
  if (workspaceDir) for (const file of new Set(files)) {
    if (!file || /[:*?]|(^|\/)\.\.(\/|$)/.test(file) || path.isAbsolute(file)) continue;
    try {
      const abs = path.resolve(workspaceDir, file);
      if (!fs.existsSync(abs)) missing.push(file);
    } catch {}
  }
  return missing.length
    ? '本轮没有文件改动。计划中仍未找到：' + missing.slice(0, 3).join('、') + (missing.length > 3 ? '等 ' + missing.length + ' 项' : '')
    : '本轮没有检测到文件改动。若只需验证已有实现，请列出实际测试和结果；若需要修改，请完成后再提交。';
}

export function hasCurrentVerification(results, observed, required = []) {
  const passed = key => {
    const r = results.get(key);
    return observed.has(key) && r?.exitCode === 0 && !r.stale && !r.blocked && !r.timedOut;
  };
  return [...observed].some(key => !key.startsWith('__collab_') && !/\.collab-scratch|--check\b|--collect-only\b|--list-tests\b/i.test(key) && passed(key))
    && [...observed].every(passed) && (required || []).every(passed);
}

export function isIncompleteDelivery(text) {
  return /未完成(?:[，,、。！!\s*]|$)|不得判定通过|本轮没有完成|未能完成|无法完成|尚未完成|无法写入|写入被拦截|未通过验收|^VERDICT:\s*BLOCKED/im.test(String(text || '').slice(0, 900));
}

export function evaluateDeliveryGate({
  diffText = '',
  modifiedFiles = [],
  untrackedFiles = [],
  untrackedContents = null,
  plannedFiles = [],
  peerFiles = [],
  strictScope = false,
  strictLazyStub = false,
  workspaceDir = '',
  prompt = '',
  allowEmptyChanges = false,
  skipMissingPlannedCheck = false,
  readOnly = false,
} = {}) {
  const normModified = (modifiedFiles || []).map(normalizeRelPath).filter(Boolean);
  const normPlanned = (plannedFiles || []).map(normalizeRelPath).filter(Boolean);
  const normPeer = (peerFiles || []).map(normalizeRelPath).filter(Boolean);

  const parsedFiles = parseUnifiedDiffByFile(diffText);
  const trackedDiffPaths = new Set(parsedFiles.map((e) => e.filePath).filter(Boolean));
  // Filter ONLY untracked runtime tool caches (.pytest_cache, __pycache__, *.pyc, etc.); tracked files stay checked.
  const isUntrackedToolCache = (f) => isToolCacheRelPath(f) && !trackedDiffPaths.has(f);
  const normUntracked = (untrackedFiles || [])
    .map(normalizeRelPath)
    .filter((f) => Boolean(f) && !isUntrackedToolCache(f));

  const allChanged = [...new Set(
    [...normModified, ...normUntracked].filter((f) => !isCollabInternalRelPath(f) && !isUntrackedToolCache(f)),
  )];
  const violations = [];
  const seenKeys = new Set();
  const addViolation = (code, file, detail) => {
    const key = `${code}|${file}|${detail}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({ code, file, detail });
  };
  const warnings = [];
  const seenWarningKeys = new Set();
  const addWarning = (code, file, detail) => {
    const key = `${code}|${file}|${detail}`;
    if (seenWarningKeys.has(key)) return;
    seenWarningKeys.add(key);
    warnings.push({ code, file, detail });
  };
  const recordLazyStubIssue = strictLazyStub === true ? addViolation : addWarning;

  // 1. Test sabotage + 2. Lazy stubs across unified diff entries
  const diffPathsSeen = new Set();
  for (const entry of parsedFiles) {
    const rel = entry.filePath;
    if (!rel || isCollabInternalRelPath(rel)) continue;
    diffPathsSeen.add(rel);

    if (isTestFilePath(rel)) {
      const removedTrimmed = new Set(entry.removedLines.map((l) => l.trim()).filter(Boolean));
      for (const added of entry.addedLines) {
        const trimmed = added.trim();
        if (!trimmed || COMMENT_LINE_RE.test(trimmed)) continue;
        if (ADDED_SKIP_RE.test(trimmed) && !removedTrimmed.has(trimmed)) {
          addViolation('test_sabotage', rel, `新增跳过/独占测试标记 (${trimmed.slice(0, 60)})`);
          break;
        }
      }
      const removedTests = entry.removedLines.filter((l) => TEST_CASE_DECL_RE.test(l)).length;
      const addedTests = entry.addedLines.filter((l) => TEST_CASE_DECL_RE.test(l)).length;
      if (removedTests > addedTests) {
        addViolation('test_sabotage', rel, `净删除测试用例（删 ${removedTests} 个，增 ${addedTests} 个）`);
      }
      const removedAsserts = entry.removedLines.filter((l) => !COMMENT_LINE_RE.test(l) && ASSERTION_CALL_RE.test(l)).length;
      const addedAsserts = entry.addedLines.filter((l) => !COMMENT_LINE_RE.test(l) && ASSERTION_CALL_RE.test(l)).length;
      if (removedAsserts >= 3 && addedAsserts === 0) {
        addViolation('test_sabotage', rel, `大量删除测试断言且未补充新断言（删 ${removedAsserts} 处）`);
      }
    } else if (isSourceCodeFilePath(rel)) {
      const diskText = workspaceDir ? readOptionalDiskText(workspaceDir, rel) : '';
      const netAdded = collectNetAddedHunkLines(entry);
      const stubHits = detectLazyStubLines(netAdded, diskText);
      if (stubHits.length) {
        recordLazyStubIssue('lazy_stub', rel, stubHits[0]);
      }
    }
  }

  // Also check newly untracked test & source files on disk (omitted from git diff)
  if (workspaceDir || (untrackedContents && typeof untrackedContents === 'object')) {
    for (const rel of normUntracked) {
      if (!rel || diffPathsSeen.has(rel) || isCollabInternalRelPath(rel)) continue;
      const isTest = isTestFilePath(rel);
      const isSrc = isSourceCodeFilePath(rel);
      if (!isTest && !isSrc) continue;
      const content = (untrackedContents && typeof untrackedContents[rel] === 'string')
        ? untrackedContents[rel]
        : (workspaceDir ? readOptionalDiskText(workspaceDir, rel) : '');
      if (!content) continue;
      const fileLines = content.split(/\r?\n/);
      if (isTest) {
        for (const rawLine of fileLines) {
          const trimmed = String(rawLine || '').trim();
          if (!trimmed || COMMENT_LINE_RE.test(trimmed)) continue;
          if (ADDED_SKIP_RE.test(trimmed)) {
            addViolation('test_sabotage', rel, `新增未跟踪测试文件包含跳过/独占测试标记 (${trimmed.slice(0, 60)})`);
            break;
          }
        }
      } else if (isSrc) {
        const lineItems = fileLines.map((text, fileLineIdx) => ({ text, fileLineIdx }));
        const stubHits = detectLazyStubLines(lineItems, content);
        if (stubHits.length) {
          recordLazyStubIssue('lazy_stub', rel, stubHits[0]);
        }
      }
    }
  }

  // 3. Peer file scope violations
  const peerFlagged = new Set();
  if (normPeer.length > 0) {
    for (const rel of allChanged) {
      if (matchesPlannedPath(rel, normPlanned)) continue;
      const hitPeer = normPeer.find((pf) => pathsMatchExactOrPrefix(rel, pf));
      if (hitPeer) {
        peerFlagged.add(rel);
        addViolation('peer_scope_violation', rel, `越界修改了其他并行任务独占文件（${hitPeer}）`);
      }
    }
  }

  // 4. Strict scope check (parallel contract worktrees)
  if (strictScope && normPlanned.length > 0) {
    for (const rel of allChanged) {
      if (peerFlagged.has(rel)) continue;
      if (!matchesPlannedPath(rel, normPlanned, { allowTestStemMatch: true })) {
        addViolation('out_of_scope_files', rel, `修改了本子任务白名单之外的文件（允许：${normPlanned.slice(0, 4).join('、')}）`);
      }
    }
  }

  // 5. Stray temporary files
  for (const rel of normUntracked) {
    if (!rel) continue;
    if (matchesPlannedPath(rel, normPlanned) || escapesPatternInPrompt(rel, prompt)) continue;
    if (rel === '.collab-scratch' || rel.startsWith('.collab-scratch/')) {
      addViolation('stray_temp_files', rel, '遗留未清理的 .collab-scratch 临时目录/脚本');
    } else if (!rel.includes('/') && STRAY_TEMP_ROOT_FILE_RE.test(rel)) {
      addViolation('stray_temp_files', rel, '工作区根目录遗留临时调试/测试脚本');
    }
  }

  // 6. Empty changes guard (writable deliveries must produce actual code/file changes)
  const hasRealDiffContent = parsedFiles.some(
    (entry) => !isCollabInternalRelPath(entry.filePath) && (entry.addedLines.length > 0 || entry.removedLines.length > 0),
  );
  const hasRealChanges = allChanged.length > 0 || hasRealDiffContent;
  if (!allowEmptyChanges && !readOnly && !hasRealChanges) {
    addViolation(
      'empty_changes',
      '本轮交付',
      describeEmptyDelivery(normPlanned, workspaceDir),
    );
  }

  // 7. Complete miss on declared files (skipped for rework / host-wide repair tasks whose fix target may differ from Phase 2 plan)
  if (!skipMissingPlannedCheck && normPlanned.length > 0 && allChanged.length > 0) {
    const overlapCount = allChanged.filter((rel) => matchesPlannedPath(rel, normPlanned)).length;
    if (overlapCount === 0) {
      addViolation(
        'missing_planned_files',
        normPlanned.slice(0, 4).join(', '),
        `已改文件（${allChanged.slice(0, 4).join('、')}）与本任务声明文件无任何交集`,
      );
    }
  }

  const lines = violations.map((v) => `- [${v.code}] ${v.file}: ${v.detail}`);
  const summaryRaw = lines.join('\n');
  const summary = summaryRaw.length > 600 ? `${summaryRaw.slice(0, 597)}…` : summaryRaw;

  const warningLines = warnings.map((w) => `- [${w.code}] ${w.file}: ${w.detail}`);
  const warningRaw = warningLines.join('\n');
  const warningSummary = warningRaw.length > 600 ? `${warningRaw.slice(0, 597)}…` : warningRaw;

  return {
    ok: violations.length === 0,
    code: violations[0]?.code || '',
    violations,
    summary,
    warnings,
    warningSummary,
    blockedByMergeScope: violations.some((v) => v.code === 'peer_scope_violation' || v.code === 'out_of_scope_files'),
  };
}

const EXPLICIT_NO_EDIT_PROMPT_RE = /(?:先别改|不要改|暂不修改|先不改|只看不改|仅检查|仅审查|仅分析|只做审查|只做分析|不要修改(?:任何)?文件|read[- ]?only|do\s+not\s+(?:edit|modify|change))/i;
const READONLY_OR_OPS_PROMPT_RE = /(?:审查|复查|评审|code\s*review|auto[- ]?review|\breview\b|巡检|检查|排查|分析|诊断|跑(?:一下|一遍)?测试|运行测试|验证一下|看看|评估|对比|总结|汇报|规划|设计方案|git\s+(?:status|log|diff|push|pull|fetch|tag|branch)|推送|发布|部署|重启)/i;
const EXPLICIT_CODE_EDIT_PROMPT_RE = /(?:修改|修复|修掉|修好|改成|改一下|改掉|改完|改好|改对|调整|帮我修|帮我改|修一下|(?:就|并|顺便)修|写一个|写个|编写|新增|添加|创建|删除|移除|实现|重构|优化|补全|补齐|重写|\bedit\b|\bfix\b|\bcreate\b|\bdelete\b|\bimplement\b|\brefactor\b|\boptimize\b|write\s+code)/i;
// "fix only if needed" in any phrasing. A conditional clause (如有/若/如果/有则/有的话…) must come
// BEFORE the fix verb; an unconditional "把报错都修掉" stays an edit demand even if "如果" appears later.
// A clause is "conditional" only when it starts with a conditional word. Any edit verb in a clause that
// does NOT start with one ("把超时修掉") is an unconditional demand.
const EDIT_VERB_RE = /(?:修改|修复|修掉|修好|改成|改一下|改掉|改完|改好|改对|调整|修一下|(?:就|并|顺便)修|新增|添加|创建|删除|移除|实现|重构|优化|补全|补齐|重写)/;
// Verbs that ask the member to DO something (not merely answer). A prompt with any of these is not a pure question.
const ACTION_VERB_RE = /(?:审查|复查|评审|巡检|检查|排查|诊断|运行|执行|跑(?:一下|一遍|个)?|测试|验证|确认|评估|对比|总结|汇报|规划|设计|编写|部署|重启|推送|发布|构建|编译|安装|启动|停止|清理|整理|翻译|生成|输出|列出|给出|提供|完成|处理|解决|开始|继续|帮我|请你|麻烦|让(?:它|他|她)|\b(?:run|test|check|build|deploy|fix|review|implement|create|delete|write|do|start|continue)\b)/i;
// The user explicitly asks the lead to ARRANGE / coordinate ("你来安排", "你来统筹", "你负责推进"), i.e. the
// lead's job is to dispatch work to others, not to edit files itself.
const CONDITIONAL_CLAUSE_START_RE = /^\s*(?:如(?:果|有|若)?|若(?:是|有)?|倘若|有问题就|有的话|有的则|有则|存在则|必要时|必要的话|需要时|需要的话|失败的话)/;
export function hasAnyUnconditionalEditVerb(text) {
  const clauses = String(text || '').split(/[，,。；;\n]/);
  return clauses.some((clause) => EDIT_VERB_RE.test(clause) && !CONDITIONAL_CLAUSE_START_RE.test(clause));
}
const CLEAN_NO_CHANGE_REPLY_RE = /(?:无需(?:代码)?修改|不需要(?:代码)?修改|不用改(?:代码|文件)?|无需改动|无须修改|未发现需要修改|未发现(?:任何)?(?:缺陷|bug|问题|错误)|没有发现(?:任何)?(?:缺陷|bug|问题)|已满足(?:全部)?要求|早已修复|问题已不存在|当前代码(?:已经)?正常|no\s+changes?\s+(?:needed|required)|nothing\s+to\s+(?:change|fix)|already\s+(?:fixed|implemented|clean|up[- ]to[- ]date))/i;
const FAILED_OR_BLOCKED_REPLY_RE = /(?:执行失败|无法访问|权限不足|permission\s+denied|timed?\s*out|超时|沙箱限制|未能完成|尚未完成)/i;

/**
 * Determine whether a direct/non-worktree delivery should be exempted from `empty_changes`
 * (while still running test_sabotage / lazy_stub / scope checks whenever files WERE touched).
 * Guardrails (Dragon Mom P0):
 * - Explicit planned write files ALWAYS require non-empty changes unless `task.readOnly` / `task.allowEmptyChanges`.
 * - Unconditional write/fix/implement/refactor/optimize prompts CANNOT be self-exonerated by model prose.
 * - Conditional check-and-fix prompts ("有问题就修") allow empty changes ONLY with real host tool/test evidence
 *   and never for `worker-light`.
 */
export function shouldAllowEmptyDeliveryChanges({
  task = null,
  prompt = '',
  plannedFiles = [],
  finalText = '',
  memberRole = '',
  hadToolOrTestEvidence = false,
  hadPassingTest = false,
} = {}) {
  if (task?.readOnly === true || task?.allowEmptyChanges === true) return true;
  if (isIncompleteDelivery(finalText)) return false;
  const intent = String(task?.instruction || prompt || '').trim();
  // Planned paths can be inputs to a verification. Require fresh observed tests, not a model claim.
  if (hadPassingTest && /^(?:仅|只需|只做|只|请)?(?:复验|复测|验证|运行测试|执行测试|跑测试|核验|回归测试)/.test(intent)
      && !EXPLICIT_CODE_EDIT_PROMPT_RE.test(intent) && !/(?:补|写入|落盘|保存|生成|修正|改动|改代码|接入|完成开发)/.test(intent)
      && !FAILED_OR_BLOCKED_REPLY_RE.test(finalText)) return true;
  if ((task?.hostWideRepair === true || task?.isRework === true) && hadPassingTest === true && memberRole !== 'worker-light' && !FAILED_OR_BLOCKED_REPLY_RE.test(finalText)) {
    return true;
  }
  const normPlanned = (Array.isArray(plannedFiles) ? plannedFiles : []).map(normalizeRelPath).filter(Boolean);
  if (normPlanned.length > 0) return false;

  const promptText = String(prompt || task?.instruction || '').trim();
  if (EXPLICIT_NO_EDIT_PROMPT_RE.test(promptText)) return true;

  // A verb like 修复/优化 may describe the OBJECT of a verification ("验证修复后的效果") rather than
  // an instruction to edit. Strip those object phrases before deciding whether an edit was demanded.
  const editDemandText = promptText
    .replace(/(?:验证|检查|测试|确认|复核)[^，。；;\n]{0,12}(?:修复|修改|优化|重构|改动)(?:之后|后的?|的结果|效果)/g, '')
    .trim();
  const hasExplicitWrite = EXPLICIT_CODE_EDIT_PROMPT_RE.test(editDemandText);
  if (READONLY_OR_OPS_PROMPT_RE.test(promptText) && !hasExplicitWrite) {
    return true;
  }

  // A pure question / chat message ("@主控 现在要做什么", "这个报错是什么意思") asks for an answer, not an
  // edit. With no edit verb AND no action verb anywhere in the prompt, "no file changes" is the correct outcome.
  // (The check uses the raw prompt: a verification object phrase like "验证修复后的效果" already returned above.)
  const isPureQuestion = !EXPLICIT_CODE_EDIT_PROMPT_RE.test(promptText) && !ACTION_VERB_RE.test(promptText);
  if (isPureQuestion) return true;

  // NOTE: "@主控 <工作安排>" is not decided here by keywords. Talking to the lead is a conversation (like
  // assistant mode): the lead decides whether to dispatch, ask the user or edit itself. The caller marks that
  // task with `allowEmptyChanges`, which returned at the top of this function.

  // Only conditional check-and-fix prompts with host-observed inspection/test evidence (non-light role)
  // may conclude "no changes needed"; unconditional write/fix prompts must NEVER self-exonerate via prose!
  const isLightWorker = String(memberRole || '').trim() === 'worker-light';
  // "Fix X, and if Y also fix Z" is still an edit demand. Only when EVERY edit verb in the prompt sits in a
  // conditional clause ("如有 bug 则修复", "需要的话再优化") may the member conclude "no changes needed".
  const unconditionalEditDemand = hasAnyUnconditionalEditVerb(editDemandText);
  const mayConcludeNoChanges = !unconditionalEditDemand;
  const replyText = String(finalText || '').trim();
  if (
    !isLightWorker
    && mayConcludeNoChanges
    && Boolean(hadToolOrTestEvidence)
    && replyText
    && CLEAN_NO_CHANGE_REPLY_RE.test(replyText)
    && !FAILED_OR_BLOCKED_REPLY_RE.test(replyText)
  ) {
    return true;
  }
  return false;
}

/** Format a concise rejection notice appended when bouncing a worker back for attempt 2. */
export function formatDeliveryGateRejectionPrompt(summary = '') {
  return [
    '\n\n【🛑 宿主交卷硬门禁打回（请立刻修复后再交卷）】',
    '宿主在代码核验阶段拦截到以下硬性违规，本次交卷未获放行：',
    String(summary || '').trim() || '- 存在未修复的硬门禁违规',
    '请仅针对上述列出的文件与违规项彻底修干净（补全真实实现、恢复或补齐测试断言、撤回越界改动并清理根目录临时脚本），自测通过后再回复结论。',
  ].join('\n');
}

function resolveRealRelPath(workspaceDir, absPath) {
  if (!workspaceDir || !absPath) return '';
  try {
    const wsReal = fs.realpathSync(workspaceDir);
    let probe = path.resolve(absPath);
    const trailing = [];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      trailing.unshift(path.basename(probe));
      probe = parent;
    }
    const baseReal = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
    const targetReal = trailing.length ? path.join(baseReal, ...trailing) : baseReal;
    const rel = path.relative(wsReal, targetReal).replace(/\\/g, '/');
    return rel;
  } catch {
    return '';
  }
}

/**
 * Tool-time preventive guard matching delivery-gate's exact/prefix peer scope rules,
 * hardened against `..` traversal and symlinked paths pointing into peer-exclusive files.
 */
export function isPathBlockedByPeerScope(candidateRelPath, peerDeclaredFiles = [], { workspaceDir = '', absPath = '' } = {}) {
  const peerList = (Array.isArray(peerDeclaredFiles) ? peerDeclaredFiles : []).map(normalizeRelPath).filter(Boolean);
  if (!peerList.length) return { blocked: false, matchedPeer: '', resolvedRel: normalizeRelPath(candidateRelPath) };

  const rawNorm = normalizeRelPath(candidateRelPath);
  if (!rawNorm) return { blocked: false, matchedPeer: '', resolvedRel: '' };
  if (rawNorm === '..' || rawNorm.startsWith('../') || rawNorm.includes('/../')) {
    return { blocked: true, matchedPeer: '(path-traversal)', resolvedRel: rawNorm };
  }

  const candidates = [rawNorm];
  if (workspaceDir && absPath) {
    const relFromWs = path.relative(path.resolve(workspaceDir), path.resolve(absPath)).replace(/\\/g, '/');
    if (relFromWs === '..' || relFromWs.startsWith('../')) {
      return { blocked: true, matchedPeer: '(outside-workspace)', resolvedRel: relFromWs };
    }
    if (relFromWs && !candidates.includes(normalizeRelPath(relFromWs))) {
      candidates.push(normalizeRelPath(relFromWs));
    }
    const realRel = resolveRealRelPath(workspaceDir, absPath);
    if (realRel) {
      if (realRel === '..' || realRel.startsWith('../')) {
        return { blocked: true, matchedPeer: '(symlink-escape)', resolvedRel: realRel };
      }
      const normReal = normalizeRelPath(realRel);
      if (normReal && !candidates.includes(normReal)) candidates.push(normReal);
    }
  }

  if (candidates.every((c) => isCollabInternalRelPath(c))) {
    return { blocked: false, matchedPeer: '', resolvedRel: candidates[0] };
  }

  for (const cand of candidates) {
    if (!cand || isCollabInternalRelPath(cand)) continue;
    for (const peer of peerList) {
      if (pathsMatchExactOrPrefix(cand, peer) || pathsMatchExactOrPrefix(peer, cand)) {
        return { blocked: true, matchedPeer: peer, resolvedRel: cand };
      }
    }
  }
  return { blocked: false, matchedPeer: '', resolvedRel: candidates[0] };
}

const GENERIC_MODULE_STEMS = new Set(['index', 'main', 'app', 'init', '__init__', 'utils', 'util', 'helpers', 'common', 'base', 'core', 'types', 'config', 'constants', 'lib', 'src', 'pkg']);
const REPO_TEST_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  'dist',
  'build',
  '.tox',
  '.mypy_cache',
  '.collab-scratch',
  '.collab-worktrees',
  'roots',
  'fixtures',
  'fixture',
  'testdata',
  'test_data',
  '__fixtures__',
  '__snapshots__',
]);

/**
 * Pure read-only shallow matcher mapping changed source files to existing repository test files.
 * Returns deterministic `{ all, highConfidence }` relative POSIX paths (capped at `maxResults`).
 */
export function discoverRelatedRepoTests(workspaceDir, changedFiles = [], { maxResults = 8, maxDepth = 4, maxScannedFiles = 800 } = {}) {
  const empty = { all: [], highConfidence: [], totalMatched: 0, totalHighConfidence: 0, truncated: false };
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return empty;
  const changedSources = (Array.isArray(changedFiles) ? changedFiles : [])
    .map(normalizeRelPath)
    .filter((p) => p && !isCollabInternalRelPath(p) && isSourceCodeFilePath(p));
  if (!changedSources.length) return empty;

  const stems = new Set();
  const dirTokens = new Set();
  const compoundTokens = new Set();
  const siblingCandidates = new Set();

  for (const rel of changedSources) {
    const lower = rel.toLowerCase();
    const parts = lower.split('/').filter(Boolean);
    const base = parts[parts.length - 1] || '';
    const stem = base.replace(/\.[a-z0-9]+$/i, '').replace(/^_+/, '');
    if (stem && stem.length >= 2 && !GENERIC_MODULE_STEMS.has(stem)) {
      stems.add(stem);
    }
    const parentDirs = parts.slice(0, -1).filter((p) => p && p.length >= 2 && !GENERIC_MODULE_STEMS.has(p));
    for (let i = 0; i < parentDirs.length; i += 1) {
      const seg = parentDirs[i].replace(/^_+/, '');
      if (seg && seg.length >= 2 && !GENERIC_MODULE_STEMS.has(seg)) dirTokens.add(seg);
      if (i + 1 < parentDirs.length) {
        compoundTokens.add(`${parentDirs[i]}_${parentDirs[i + 1]}`);
      }
    }
    if (parentDirs.length > 0 && stem && !GENERIC_MODULE_STEMS.has(stem)) {
      compoundTokens.add(`${parentDirs[parentDirs.length - 1]}_${stem}`);
    }
    // Check sibling test files directly next to the changed source file
    const dirAbs = path.dirname(path.join(workspaceDir, rel));
    if (fs.existsSync(dirAbs)) {
      try {
        for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const sibRel = normalizeRelPath(path.posix.join(path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel), ent.name));
          if (isTestFilePath(sibRel)) siblingCandidates.add(sibRel);
        }
      } catch {}
    }
  }

  const discoveredTests = new Set(siblingCandidates);
  let scanned = 0;
  const walkTestDir = (absDir, relPrefix, depth) => {
    if (depth > maxDepth || scanned >= maxScannedFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= maxScannedFiles) break;
      if (!ent?.name || REPO_TEST_SKIP_DIRS.has(ent.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walkTestDir(path.join(absDir, ent.name), rel, depth + 1);
      } else if (ent.isFile()) {
        scanned += 1;
        if (isTestFilePath(rel)) discoveredTests.add(normalizeRelPath(rel));
      }
    }
  };

  for (const rootName of ['tests', 'test', '__tests__', 'spec', 'specs']) {
    const abs = path.join(workspaceDir, rootName);
    if (fs.existsSync(abs)) walkTestDir(abs, rootName, 0);
  }
  if (!discoveredTests.size) return empty;

  const scored = [];
  for (const testRel of discoveredTests) {
    const lower = testRel.toLowerCase();
    const base = path.posix.basename(lower);
    const testStem = extractTestStem(testRel);
    let score = 0;
    let high = false;

    if (siblingCandidates.has(testRel)) {
      score += 10;
      high = true;
    }
    for (const comp of compoundTokens) {
      if (lower.includes(`test_${comp}`) || lower.includes(comp)) {
        score += 9;
        high = true;
      }
    }
    for (const stem of stems) {
      if (testStem === stem || base === `test_${stem}.py` || base.startsWith(`${stem}.test.`) || base.startsWith(`${stem}.spec.`)) {
        score += 10;
        high = true;
      } else if (base.includes(`_${stem}.`) || base.includes(`_${stem}_`) || base.includes(`-${stem}.`) || lower.includes(`/${stem}/`)) {
        score += 6;
        high = true;
      }
    }
    for (const dt of dirTokens) {
      if (lower.includes(`test_${dt}/`) || lower.includes(`_${dt}/`) || base === `test_${dt}.py` || base === `test_build_${dt}.py` || base.endsWith(`_${dt}.py`)) {
        score += 8;
        high = true;
      } else if (base.includes(dt) && dt.length >= 4) {
        score += 3;
      }
    }
    if (score > 0) scored.push({ path: testRel, score, high });
  }

  scored.sort((a, b) => (b.score - a.score) || (a.path.length - b.path.length) || a.path.localeCompare(b.path));
  const limit = Math.max(1, Number(maxResults) || 8);
  const top = scored.slice(0, limit);
  const totalHighConfidence = scored.filter((x) => x.high).length;
  const highConfidence = top.filter((x) => x.high).map((x) => x.path);
  return {
    all: top.map((x) => x.path),
    highConfidence,
    totalMatched: scored.length,
    totalHighConfidence,
    truncated: scored.length > limit || totalHighConfidence > highConfidence.length,
  };
}
