/**
 * AgentChat 多工作流协作组 + 双主控战前对表 + 公共产物区模块（platform-collab-groups.js）
 *
 * 核心原则：
 *   1. 每条工作流（Workflow/Room）拥有完全独立的上下文、记忆、工作目录与密钥，绝不串台；
 *   2. 协作组仅保存轻量元信息、公共产物卡片（绝不存大文件）与双线接口契约；
 *   3. 双主控战前对表室纯只读运行、严格限制 2~3 轮收敛并产出《双线接口契约》，需真人确认后才开工。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isSensitivePath, redactSecrets } from './platform-collab-security.js';
import {
  captureCollabBaseline,
  generateDeltaPatch,
  createMergeWorktree,
  applyPatchToWorktree,
  buildTreeFromSandbox,
  generateFinalDiff,
  applyMergeResultToWorkspace,
} from './collab/worktree.js';
import { validateSharedRepoConfig } from './collab/shared-repo.js';
import { createGroupDiscussionHandlers, sanitizeDiscussionSession } from './collab/discussion-room.js';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.collab-worktrees', '.collab-attachments', '.collab-scratch', '.collab-backups', '.collab-shared',
  '.work', 'fish', 'builtin-stickers', 'stickers', 'icons', 'coverage', '.vscode', '.idea', 'logs', 'tmp', 'temp',
  '.next', 'dist', 'build', '__pycache__', '.cache',
]);
const SKIP_DIR_RE = /^(?:_backup|_apkcheck|_agent-mail|_digital-life|\.collab-)|\.bak(?:$|[-_.])/i;
const SKIP_FILE_RE = /\.bak(?:$|[-_.])|\.min\.(?:js|css)$|\.(?:png|jpe?g|gif|webp|ico|bmp|svg|mp3|mp4|wav|ogg|woff2?|ttf|eot|zip|tar|gz|7z|asar|br|delta|exe|dll|pdf|log|lock)$/i;
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.cs']);
const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024; // 100MB 轻量中继上限
const MAX_STORED_ARTIFACT_BYTES = 20 * 1024 * 1024; // 20MB 共享文件夹单文件直接上传上限
const MAX_GROUP_STORED_BYTES = 100 * 1024 * 1024; // 100MB 每组共享文件夹累计上限
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 120 * 1000; // 2 分钟无心跳判离线

function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 解析《双线接口契约》Markdown 段落，同时兼容 ## 与 ### 标题及可选第 0 节真人简明摘要。
 */
export function parseContractSections(text, wfA, wfB, goal) {
  const raw = String(text || '').trim();
  const grab = (headingRe) => {
    const m = raw.match(headingRe);
    return m ? m[1].trim() : '';
  };
  const labelA = wfA?.label || '工作流 A';
  const labelB = wfB?.label || '工作流 B';
  const humanSummary = redactSecrets(grab(/(?:^|\n)#{2,3}\s*0\.[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*1\.|$)/i)).slice(0, 400);
  const scopeA = grab(/(?:^|\n)#{2,3}\s*1\.\s*(?:工作流\s*A)?[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*2\.|$)/i) || `负责 ${labelA} 职责范围`;
  const scopeB = grab(/(?:^|\n)#{2,3}\s*2\.\s*(?:工作流\s*B)?[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*3\.|$)/i) || `负责 ${labelB} 职责范围`;
  const apiSpec = grab(/(?:^|\n)#{2,3}\s*3\.[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*4\.|$)/i) || raw.slice(0, 1200);
  const acceptanceCriteria = grab(/(?:^|\n)#{2,3}\s*4\.[^\n]*\n([\s\S]*)$/i) || '两边代码与接口字段必须严格按本契约实现并互测通过';
  return {
    title: `《双线接口契约》${labelA} × ${labelB}`,
    goal,
    humanSummary,
    scopeA,
    scopeB,
    apiSpec,
    acceptanceCriteria,
    fullText: redactSecrets(raw),
  };
}

export function sanitizeSharedFolder(folder) {
  const raw = String(folder || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw) return '';
  const parts = raw.split('/').map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..');
  const joined = parts.join('/').replace(/[\0\r\n]/g, '').slice(0, 80);
  if (!joined) return '';
  if (isSensitivePath(joined)) {
    throw Object.assign(new Error('安全拦截：共享目录名命中敏感路径规则'), { status: 403 });
  }
  return joined;
}

export function sanitizeSharedFileName(name) {
  const clean = path.basename(String(name || '').trim()).replace(/[\0\r\n\\/:*?"<>|]/g, '_').slice(0, 120);
  if (!clean || clean === '.' || clean === '..') {
    throw Object.assign(new Error('共享文件名不能为空或不合法'), { status: 400 });
  }
  if (isSensitivePath(clean)) {
    throw Object.assign(new Error('安全拦截：禁止上传或发布敏感凭证/密钥文件'), { status: 403 });
  }
  return clean;
}

/**
 * 读取限定大小内的原始二进制请求体；超出上限立即释放缓冲并在流排空后返回 413。
 */
export async function readBoundedRawBody(req, maxBytes = MAX_STORED_ARTIFACT_BYTES) {
  if (Buffer.isBuffer(req?.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      throw Object.assign(new Error(`直接上传单文件上限为 ${Math.round(maxBytes / 1024 / 1024)}MB（更大文件请在工作区按需流式分享）`), { status: 413 });
    }
    return req.rawBody;
  }
  const chunks = [];
  let total = 0;
  let overflowed = false;
  const abortCap = maxBytes + 16 * 1024 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      overflowed = true;
      chunks.length = 0;
      if (total > abortCap) {
        try { req.destroy?.(); } catch {}
        break;
      }
      continue;
    }
    if (!overflowed) chunks.push(buf);
  }
  if (overflowed) {
    throw Object.assign(new Error(`直接上传单文件上限为 ${Math.round(maxBytes / 1024 / 1024)}MB（更大文件请在工作区按需流式分享）`), { status: 413 });
  }
  return Buffer.concat(chunks, total);
}

/**
 * 纯只读提取工作目录的精简结构与接口摘要（严格 <= maxChars，自动跳过并脱敏敏感路径）。
 */
export function extractReadonlyWorkspaceSummary(workspaceDir, maxChars = 1500) {
  const cap = Math.max(300, Math.min(3000, Number(maxChars) || 1500));
  const dir = String(workspaceDir || '').trim();
  if (!dir || !fs.existsSync(dir)) {
    return '（该工作流暂未绑定本地目录，无代码结构摘要）';
  }
  let stat;
  try { stat = fs.statSync(dir); } catch { return '（工作目录不可读）'; }
  if (!stat.isDirectory()) return '（工作目录路径非文件夹）';

  const dirs = [];
  const files = [];
  const codeFiles = [];

  const rankName = (name, isDir) => {
    if (name.startsWith('.') || name.startsWith('_')) return 2;
    if (!isDir && CODE_EXTS.has(path.extname(name).toLowerCase())) return 0;
    return 1;
  };
  const queue = [{ cur: dir, depth: 1 }];
  while (queue.length && files.length < 80) {
    const { cur, depth } = queue.shift();
    if (depth > 3) continue;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => {
        const ra = rankName(a.name, a.isDirectory());
        const rb = rankName(b.name, b.isDirectory());
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      });
    } catch { continue; }
    for (const ent of entries) {
      if (files.length >= 80) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (isSensitivePath(ent.name) || isSensitivePath(rel)) continue;
      if (ent.isDirectory()) {
        if (SKIP_DIR_RE.test(ent.name)) continue;
        if (dirs.length < 30) dirs.push(`${rel}/`);
        if (depth < 3) queue.push({ cur: full, depth: depth + 1 });
      } else {
        if (SKIP_FILE_RE.test(ent.name)) continue;
        files.push(rel);
        const ext = path.extname(ent.name).toLowerCase();
        if (CODE_EXTS.has(ext) && codeFiles.length < 24) {
          codeFiles.push({ full, rel, ext });
        }
      }
    }
  }

  const signatures = [];
  for (const cf of codeFiles) {
    if (signatures.length >= 40) break;
    try {
      const st = fs.statSync(cf.full);
      if (st.size > 512 * 1024) continue;
      const buf = fs.readFileSync(cf.full);
      if (buf.subarray(0, 512).includes(0)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      const fileHits = [];
      for (const line of lines) {
        if (fileHits.length >= 6) break;
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
        if (
          /^export\s+(?:async\s+)?(?:function|class|const)\s+[A-Za-z0-9_$]+/.test(trimmed)
          || /(?:route\s*===\s*|app\.(?:get|post|put|delete|patch)\(|router\.(?:get|post|put|delete|patch)\()/.test(trimmed)
          || /^(?:async\s+)?def\s+[A-Za-z0-9_]+\s*\(|^class\s+[A-Za-z0-9_]+/.test(trimmed)
          || /^pub\s+(?:async\s+)?fn\s+[A-Za-z0-9_]+|^func\s+[A-Za-z0-9_]+/.test(trimmed)
        ) {
          fileHits.push(trimmed.slice(0, 110));
        }
      }
      if (fileHits.length) {
        signatures.push(`- ${cf.rel}: ${fileHits.join(' | ')}`);
      }
    } catch { /* ignore unreadable file */ }
  }

  const sections = [
    `目录名：${path.basename(dir)}`,
    files.length ? `核心文件（共扫描 ${files.length} 个）：${files.slice(0, 28).join(', ')}${files.length > 28 ? ' ...' : ''}` : '核心文件：暂无',
  ];
  if (signatures.length) {
    sections.push(`导出接口与路由签名：\n${signatures.join('\n')}`);
  }
  const raw = redactSecrets(sections.join('\n\n'));
  return raw.length > cap ? `${raw.slice(0, cap - 12)}\n…(摘要已截断)` : raw;
}

export function createCollabGroupManager({
  collabDir,
  getRooms = () => [],
  getRoomById = null,
  isRoomHost = null,
  callRoomLead = null,
  startLocalWorkflowRun = null,
  dispatchRemoteWorkflowCommand = null,
  browseRemoteWorkspace = null,
  readRemoteWorkspacePreview = null,
  pullRemoteWorkspaceSummary = null,
  captureRemoteBaseline = null,
  pullRemoteDeltaPatch = null,
  registerRoomCheckpoint = null,
  runSandboxChecks = null,
  maxPostWorkNegotiateRounds = 2,
  emitGroupEvent = null,
  heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
} = {}) {
  const groupsFile = path.join(collabDir, 'groups.json');
  let groups = [];
  const postWorkMergeCandidates = new Map(); // groupId -> candidate sandbox & patch in RAM only (never persisted on VPS)

  function ensureDir() {
    fs.mkdirSync(collabDir, { recursive: true });
  }

  function load() {
    try {
      if (fs.existsSync(groupsFile)) {
        const parsed = JSON.parse(fs.readFileSync(groupsFile, 'utf8'));
        if (Array.isArray(parsed)) groups = parsed;
      }
    } catch (err) {
      console.error('[collab-groups] 读取 groups.json 失败:', err.message);
      groups = [];
    }
  }

  function save() {
    ensureDir();
    const tmp = `${groupsFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(groups, null, 2), 'utf8');
    fs.renameSync(tmp, groupsFile);
  }

  load();

  function resolveRoom(roomId) {
    if (typeof getRoomById === 'function') return getRoomById(roomId);
    return (getRooms() || []).find((r) => r && r.id === roomId) || null;
  }

  function isMember(group, userId) {
    if (!group || !userId) return false;
    const uidStr = String(userId).trim();
    if (String(group.ownerId) === uidStr) return true;
    return (group.members || []).some((m) => m && String(m.userId) === uidStr && m.status !== 'removed');
  }

  function requireGroup(groupId, userId) {
    const g = groups.find((item) => item && item.id === groupId);
    if (!g) throw Object.assign(new Error('协作组不存在'), { status: 404 });
    if (!isMember(g, userId)) throw Object.assign(new Error('你没有权限访问该协作组'), { status: 403 });
    return g;
  }

  function emit(groupId, event, payload) {
    try {
      emitGroupEvent?.(groupId, event, payload);
    } catch { /* ignore */ }
  }

  function enrichWorkflowForClient(wf, now = Date.now()) {
    const localRoom = wf.roomId ? resolveRoom(wf.roomId) : null;
    const isLocal = Boolean(localRoom);
    const lastBeat = Number(wf.lastHeartbeatAt) || 0;
    const online = isLocal
      ? true
      : (wf.hostOnline === true && (!lastBeat || now - lastBeat <= heartbeatTimeoutMs));
    return {
      id: wf.id,
      roomId: wf.roomId,
      label: wf.label || localRoom?.name || '未命名工作流',
      roleSummary: wf.roleSummary || '',
      mode: wf.mode || localRoom?.mode || 'orchestrated',
      hostUserId: wf.hostUserId || localRoom?.hostUserId || localRoom?.ownerId || '',
      hostName: wf.hostName || '',
      isLocal,
      hostOnline: online,
      lastHeartbeatAt: lastBeat || wf.updatedAt || 0,
      lastPhase: wf.lastPhase || '',
      running: Boolean(wf.running),
      workspaceDirName: localRoom?.workspaceDir ? path.basename(localRoom.workspaceDir) : (wf.workspaceDirName || ''),
      hasActiveContract: Boolean(localRoom?.activeContract || wf.activeContractId),
      addedAt: wf.addedAt || 0,
    };
  }

  function sanitizeGroupForClient(group) {
    if (!group) return null;
    const now = Date.now();
    const enrichedWfs = (group.workflows || []).map((wf) => ({
      ...enrichWorkflowForClient(wf, now),
      blocked: Boolean(wf.blocked),
      blockedAt: Number(wf.blockedAt) || 0,
      blockedBy: String(wf.blockedBy || ''),
    }));
    return {
      id: group.id,
      name: group.name,
      description: group.description || '',
      ownerId: group.ownerId,
      ownerName: group.ownerName || group.ownerId,
      members: (group.members || []).map((m) => ({
        userId: m.userId,
        displayName: m.displayName || m.userId,
        role: m.role || 'co-commander',
        status: m.status || 'active',
        joinedAt: m.joinedAt || 0,
      })),
      workflows: enrichedWfs.filter((wf) => !wf.blocked),
      blockedWorkflows: enrichedWfs.filter((wf) => wf.blocked),
      sharedRepo: group.sharedRepo || null,
      sharedArtifacts: (group.sharedArtifacts || []).map((art) => {
        const { localPath, storedRelPath, ...pub } = art;
        return {
          ...pub,
          storageMode: pub.storageMode || 'host-stream',
          folder: pub.folder || '',
          mime: pub.mime || 'application/octet-stream',
        };
      }),
      contracts: (group.contracts || []).slice(-12),
      leadSyncSessions: (group.leadSyncSessions || []).slice(-10),
      discussionSessions: (Array.isArray(group.discussionSessions) ? group.discussionSessions : []).slice(-12).map((s) => sanitizeDiscussionSession(s)),
      postWorkMerge: group.postWorkMerge ? sanitizePostWorkMergeMeta(group.postWorkMerge) : null,
      createdAt: group.createdAt || 0,
      updatedAt: group.updatedAt || 0,
    };
  }

  function sanitizePostWorkMergeMeta(pm) {
    if (!pm || typeof pm !== 'object') return null;
    return {
      revision: Number(pm.revision) || 0,
      contractId: String(pm.contractId || ''),
      status: ['idle', 'negotiating', 'ready', 'needs_human', 'applied'].includes(pm.status) ? pm.status : 'idle',
      round: Math.max(0, Number(pm.round) || 0),
      maxRounds: Math.max(1, Math.min(2, Number(pm.maxRounds) || 2)),
      summary: redactSecrets(String(pm.summary || '').slice(0, 1200)),
      files: Array.isArray(pm.files) ? pm.files.map((x) => String(x || '')).filter(Boolean).slice(0, 200) : [],
      checks: Array.isArray(pm.checks) ? pm.checks.slice(0, 20).map((c) => ({
        name: String(c?.name || ''),
        ok: Boolean(c?.ok),
        detail: redactSecrets(String(c?.detail || '').slice(0, 240)),
      })) : [],
      reasons: Array.isArray(pm.reasons) ? pm.reasons.map((r) => redactSecrets(String(r || '').slice(0, 240))).filter(Boolean) : [],
      failedChecks: Array.isArray(pm.failedChecks) ? pm.failedChecks.map((r) => String(r || '').slice(0, 160)).filter(Boolean) : [],
      conflictSummary: redactSecrets(String(pm.conflictSummary || '').slice(0, 4000)),
      applied: Boolean(pm.applied),
      appliedAt: Number(pm.appliedAt) || 0,
      startedAt: Number(pm.startedAt) || 0,
      updatedAt: Number(pm.updatedAt) || 0,
      finishedAt: Number(pm.finishedAt) || 0,
    };
  }

  function listGroupsForUser(userId) {
    return groups
      .filter((g) => isMember(g, userId))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(sanitizeGroupForClient);
  }

  function getGroup(groupId, userId) {
    const g = requireGroup(groupId, userId);
    return sanitizeGroupForClient(g);
  }

  function createGroup({ ownerId, ownerName = '', name, description = '', initialRoomIds = [] }) {
    const cleanName = String(name || '').trim().slice(0, 80);
    if (!cleanName) throw Object.assign(new Error('协作组名称不能为空'), { status: 400 });
    const oid = String(ownerId || '').trim();
    if (!oid) throw Object.assign(new Error('缺少创建人身份'), { status: 400 });

    const group = {
      id: uid('grp'),
      name: cleanName,
      description: String(description || '').trim().slice(0, 400),
      ownerId: oid,
      ownerName: String(ownerName || oid).slice(0, 60),
      members: [
        { userId: oid, displayName: String(ownerName || '总指挥').slice(0, 60), role: 'commander', status: 'active', joinedAt: Date.now() },
      ],
      workflows: [],
      sharedRepo: null,
      sharedArtifacts: [],
      contracts: [],
      leadSyncSessions: [],
      discussionSessions: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    for (const rid of Array.isArray(initialRoomIds) ? initialRoomIds : []) {
      const r = resolveRoom(rid);
      if (r && (typeof isRoomHost === 'function' ? isRoomHost(r, oid) : String(r.ownerId) === oid)) {
        r.groupId = group.id;
        group.workflows.push({
          id: uid('wf'),
          roomId: r.id,
          label: r.name || '工作流',
          roleSummary: '',
          mode: r.mode || 'orchestrated',
          hostUserId: oid,
          hostName: String(ownerName || '主指挥'),
          hostOnline: true,
          lastHeartbeatAt: Date.now(),
          addedAt: Date.now(),
        });
      }
    }

    groups.push(group);
    save();
    return sanitizeGroupForClient(group);
  }

  function updateGroup(groupId, userId, patch = {}) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有协作组创建人可以修改组配置'), { status: 403 });
    }
    if (typeof patch.name === 'string' && patch.name.trim()) g.name = patch.name.trim().slice(0, 80);
    if (typeof patch.description === 'string') g.description = patch.description.trim().slice(0, 400);
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'group-updated', { group: sanitizeGroupForClient(g) });
    return sanitizeGroupForClient(g);
  }

  function deleteGroup(groupId, userId) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有协作组创建人可以解散协作组'), { status: 403 });
    }
    for (const wf of g.workflows || []) {
      const r = resolveRoom(wf.roomId);
      if (r && r.groupId === g.id) delete r.groupId;
    }
    groups = groups.filter((x) => x.id !== groupId);
    save();
    return { ok: true };
  }

  function addMember(groupId, actorId, member = {}) {
    const g = requireGroup(groupId, actorId);
    if (String(g.ownerId) !== String(actorId)) {
      throw Object.assign(new Error('只有协作组创建人可以邀请或添加成员'), { status: 403 });
    }
    const targetId = String(member.userId || '').trim();
    if (!targetId) throw Object.assign(new Error('缺少成员 userId'), { status: 400 });
    g.members ||= [];
    const existing = g.members.find((m) => String(m.userId) === targetId);
    if (existing) {
      existing.status = member.status || 'active';
      existing.displayName = String(member.displayName || existing.displayName || targetId).slice(0, 60);
      existing.role = member.role === 'commander' ? 'commander' : 'co-commander';
    } else {
      g.members.push({
        userId: targetId,
        displayName: String(member.displayName || targetId).slice(0, 60),
        role: member.role === 'commander' ? 'commander' : 'co-commander',
        status: member.status || 'active',
        joinedAt: Date.now(),
      });
    }
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'group-updated', { group: sanitizeGroupForClient(g) });
    return sanitizeGroupForClient(g);
  }

  function updateMember(groupId, actorId, targetUserId, patch = {}) {
    const g = requireGroup(groupId, actorId);
    if (String(g.ownerId) !== String(actorId)) {
      throw Object.assign(new Error('只有协作组创建人可以调整成员权限'), { status: 403 });
    }
    const target = (g.members || []).find((m) => String(m.userId) === String(targetUserId));
    if (!target) throw Object.assign(new Error('未找到该成员'), { status: 404 });
    if (['active', 'paused'].includes(patch.status)) target.status = patch.status;
    if (typeof patch.displayName === 'string' && patch.displayName.trim()) target.displayName = patch.displayName.trim().slice(0, 60);
    g.updatedAt = Date.now();
    save();
    return sanitizeGroupForClient(g);
  }

  function removeMember(groupId, actorId, targetUserId) {
    const g = requireGroup(groupId, actorId);
    if (String(g.ownerId) !== String(actorId)) {
      throw Object.assign(new Error('只有协作组创建人可以移除成员'), { status: 403 });
    }
    if (String(targetUserId) === String(g.ownerId)) {
      throw Object.assign(new Error('不能移除协作组创建人'), { status: 400 });
    }
    g.members = (g.members || []).filter((m) => String(m.userId) !== String(targetUserId));
    g.updatedAt = Date.now();
    save();
    return sanitizeGroupForClient(g);
  }

  function attachWorkflow(groupId, userId, wfInput = {}) {
    const g = requireGroup(groupId, userId);
    const roomId = String(wfInput.roomId || '').trim();
    if (!roomId) throw Object.assign(new Error('缺少工作流 roomId'), { status: 400 });
    const localRoom = resolveRoom(roomId);
    if (localRoom) {
      const owns = typeof isRoomHost === 'function' ? isRoomHost(localRoom, userId) : String(localRoom.ownerId) === String(userId);
      if (!owns) throw Object.assign(new Error('只能挂载自己担任机主的工作流'), { status: 403 });
      localRoom.groupId = g.id;
    }

    g.workflows ||= [];
    const existing = g.workflows.find((w) => w.roomId === roomId);
    if (existing) {
      if (typeof wfInput.label === 'string' && wfInput.label.trim()) existing.label = wfInput.label.trim().slice(0, 80);
      if (typeof wfInput.roleSummary === 'string') existing.roleSummary = wfInput.roleSummary.trim().slice(0, 240);
      existing.hostOnline = true;
      existing.lastHeartbeatAt = Date.now();
      existing.updatedAt = Date.now();
    } else {
      g.workflows.push({
        id: uid('wf'),
        roomId,
        label: String(wfInput.label || localRoom?.name || '独立工作流').trim().slice(0, 80),
        roleSummary: String(wfInput.roleSummary || '').trim().slice(0, 240),
        mode: String(wfInput.mode || localRoom?.mode || 'orchestrated'),
        hostUserId: String(wfInput.hostUserId || localRoom?.hostUserId || localRoom?.ownerId || userId),
        hostName: String(wfInput.hostName || (g.members.find((m) => String(m.userId) === String(userId))?.displayName) || userId).slice(0, 60),
        workspaceDirName: localRoom?.workspaceDir ? path.basename(localRoom.workspaceDir) : String(wfInput.workspaceDirName || ''),
        hostOnline: true,
        lastHeartbeatAt: Date.now(),
        addedAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'group-updated', { group: sanitizeGroupForClient(g) });
    return sanitizeGroupForClient(g);
  }

  function detachWorkflow(groupId, userId, workflowId) {
    const g = requireGroup(groupId, userId);
    const wf = (g.workflows || []).find((w) => w.id === workflowId || w.roomId === workflowId);
    if (!wf) throw Object.assign(new Error('未找到该工作流'), { status: 404 });
    if (String(g.ownerId) !== String(userId) && String(wf.hostUserId) !== String(userId)) {
      throw Object.assign(new Error('只有组长或该工作流机主可以解绑工作流'), { status: 403 });
    }
    const localRoom = resolveRoom(wf.roomId);
    if (localRoom && localRoom.groupId === g.id) delete localRoom.groupId;
    g.workflows = (g.workflows || []).filter((w) => w.id !== wf.id);
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'group-updated', { group: sanitizeGroupForClient(g) });
    return sanitizeGroupForClient(g);
  }

  function setWorkflowBlocked(groupId, userId, workflowId, blocked = true) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有协作组组长可以屏蔽或恢复工作流'), { status: 403 });
    }
    const wf = (g.workflows || []).find((w) => w.id === workflowId || w.roomId === workflowId);
    if (!wf) throw Object.assign(new Error('未找到该工作流'), { status: 404 });
    wf.blocked = Boolean(blocked);
    wf.blockedAt = wf.blocked ? Date.now() : 0;
    wf.blockedBy = wf.blocked ? String(userId) : '';
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'group-updated', { group: sanitizeGroupForClient(g) });
    return sanitizeGroupForClient(g);
  }

  function updateWorkflowHeartbeat(groupId, roomId, patch = {}) {
    const g = groups.find((item) => item && item.id === groupId);
    if (!g) return null;
    const wf = (g.workflows || []).find((w) => w.roomId === roomId);
    if (!wf) return null;
    wf.lastHeartbeatAt = Date.now();
    if (typeof patch.hostOnline === 'boolean') wf.hostOnline = patch.hostOnline;
    if (typeof patch.running === 'boolean') wf.running = patch.running;
    if (typeof patch.lastPhase === 'string') wf.lastPhase = patch.lastPhase.slice(0, 120);
    wf.updatedAt = Date.now();
    save();
    return enrichWorkflowForClient(wf);
  }

  function updateSharedRepo(groupId, userId, repoPatch = {}) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有协作组创建人可以配置共享 Git 仓库'), { status: 403 });
    }
    const clean = validateSharedRepoConfig(repoPatch || {});
    g.sharedRepo = clean.remoteUrl
      ? { ...clean, updatedBy: String(userId), updatedAt: Date.now() }
      : null;
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'group-updated', { group: sanitizeGroupForClient(g) });
    return sanitizeGroupForClient(g);
  }

  function publishArtifact(groupId, userId, artifactMeta = {}) {
    const g = requireGroup(groupId, userId);
    const size = Math.max(0, Number(artifactMeta.size) || 0);
    if (size > MAX_ARTIFACT_BYTES) {
      throw Object.assign(
        new Error('文件超过 100MB 轻量中继上限，为避免拖垮服务器带宽，请改用网盘或外部下载链接分享'),
        { status: 413, code: 'ARTIFACT_TOO_LARGE' }
      );
    }
    const name = sanitizeSharedFileName(artifactMeta.name || '');
    const folder = sanitizeSharedFolder(artifactMeta.folder || '');
    if (isSensitivePath(name) || isSensitivePath(artifactMeta.relPath || '') || isSensitivePath(artifactMeta.localPath || '')) {
      throw Object.assign(new Error('安全拦截：禁止发布敏感凭证或密钥文件到公共产物区'), { status: 403 });
    }

    const fromRoomId = String(artifactMeta.fromRoomId || '').trim();
    const wf = (g.workflows || []).find((w) => w.roomId === fromRoomId);
    const art = {
      id: artifactMeta.id || uid('art'),
      groupId: g.id,
      fromRoomId,
      fromWorkflowLabel: wf?.label || String(artifactMeta.fromWorkflowLabel || (fromRoomId ? '独立工作流' : '协作组共享文件夹')),
      hostUserId: String(artifactMeta.hostUserId || wf?.hostUserId || userId),
      hostName: String(artifactMeta.hostName || wf?.hostName || userId),
      name,
      folder,
      relPath: String(artifactMeta.relPath || (folder ? `${folder}/${name}` : name)).slice(0, 260),
      localPath: String(artifactMeta.localPath || ''),
      storageMode: artifactMeta.storageMode === 'relay-stored' ? 'relay-stored' : 'host-stream',
      mime: String(artifactMeta.mime || 'application/octet-stream').slice(0, 120),
      size,
      sha256: String(artifactMeta.sha256 || '').slice(0, 64),
      kind: ['patch', 'doc', 'bundle', 'deliverable'].includes(artifactMeta.kind) ? artifactMeta.kind : 'patch',
      summary: redactSecrets(String(artifactMeta.summary || '').slice(0, 400)),
      annotations: Array.isArray(artifactMeta.annotations) ? artifactMeta.annotations : [],
      createdAt: Number(artifactMeta.createdAt) || Date.now(),
    };
    g.sharedArtifacts ||= [];
    const dupIdx = g.sharedArtifacts.findIndex((a) => a && a.id === art.id);
    if (dupIdx >= 0) {
      art.annotations = g.sharedArtifacts[dupIdx].annotations || art.annotations;
      g.sharedArtifacts[dupIdx] = art;
    } else {
      g.sharedArtifacts.push(art);
    }
    if (g.sharedArtifacts.length > 80) {
      g.sharedArtifacts.splice(0, g.sharedArtifacts.length - 80);
    }
    g.updatedAt = Date.now();
    save();
    const { localPath, ...pub } = art;
    emit(g.id, 'artifact-published', { groupId: g.id, artifact: pub });
    return pub;
  }

  function storeUploadedArtifact(groupId, userId, {
    name,
    folder = '',
    kind = 'bundle',
    summary = '',
    fromRoomId = '',
    hostName = '',
    mime = 'application/octet-stream',
    buffer,
  } = {}) {
    const g = requireGroup(groupId, userId);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw Object.assign(new Error('上传文件内容不能为空'), { status: 400 });
    }
    if (buffer.length > MAX_STORED_ARTIFACT_BYTES) {
      throw Object.assign(new Error('直接上传单文件上限为 20MB（更大文件请在工作区通过「分享本机工作区文件」按需流式分享）'), { status: 413 });
    }
    const cleanName = sanitizeSharedFileName(name);
    const cleanFolder = sanitizeSharedFolder(folder);
    const existingBytes = (g.sharedArtifacts || [])
      .filter((a) => a && a.storageMode === 'relay-stored')
      .reduce((sum, a) => sum + (Number(a.size) || 0), 0);
    if (existingBytes + buffer.length > MAX_GROUP_STORED_BYTES) {
      throw Object.assign(new Error('本协作组共享文件夹已达 100MB 存储上限，请先清理旧文件后再上传'), { status: 413 });
    }

    const artId = uid('art');
    const dir = path.join(collabDir, 'group-files', g.id);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${artId}-${cleanName}`);
    const relCheck = path.relative(path.resolve(dir), path.resolve(filePath));
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw Object.assign(new Error('共享文件存储路径越界'), { status: 400 });
    }
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, filePath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    return publishArtifact(groupId, userId, {
      id: artId,
      fromRoomId,
      hostUserId: userId,
      hostName: hostName || (g.members || []).find((m) => String(m.userId) === String(userId))?.displayName || userId,
      name: cleanName,
      folder: cleanFolder,
      relPath: cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName,
      localPath: filePath,
      storageMode: 'relay-stored',
      mime,
      size: buffer.length,
      sha256,
      kind,
      summary: summary || `共享文件夹上传（${Math.max(1, Math.ceil(buffer.length / 1024))} KB）`,
    });
  }

  function deleteArtifact(groupId, artifactId, userId) {
    const g = requireGroup(groupId, userId);
    const idx = (g.sharedArtifacts || []).findIndex((a) => a && a.id === artifactId);
    if (idx < 0) throw Object.assign(new Error('公共产物不存在'), { status: 404 });
    const art = g.sharedArtifacts[idx];
    const uidStr = String(userId);
    if (String(g.ownerId) !== uidStr && String(art.hostUserId) !== uidStr) {
      throw Object.assign(new Error('只有协作组创建人或该文件上传者可以删除此共享文件'), { status: 403 });
    }
    g.sharedArtifacts.splice(idx, 1);
    if (art.storageMode === 'relay-stored' && art.localPath) {
      const safeDir = path.resolve(collabDir, 'group-files', g.id);
      const target = path.resolve(art.localPath);
      const rel = path.relative(safeDir, target);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        try { fs.rmSync(target, { force: true }); } catch {}
      }
    }
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'artifact-deleted', { groupId: g.id, artifactId });
    return { ok: true, artifactId };
  }

  function getArtifactInternal(groupId, artifactId, userId) {
    const g = requireGroup(groupId, userId);
    const art = (g.sharedArtifacts || []).find((a) => a && a.id === artifactId);
    if (!art) throw Object.assign(new Error('公共产物不存在'), { status: 404 });
    return art;
  }

  function addArtifactAnnotation(groupId, artifactId, { userId, displayName = '', excerpt = '', comment = '' }) {
    const g = requireGroup(groupId, userId);
    const art = (g.sharedArtifacts || []).find((a) => a && a.id === artifactId);
    if (!art) throw Object.assign(new Error('公共产物不存在'), { status: 404 });
    const cleanComment = String(comment || '').trim();
    if (!cleanComment) throw Object.assign(new Error('批注意见不能为空'), { status: 400 });

    const note = {
      id: uid('ann'),
      userId: String(userId),
      displayName: String(displayName || userId).slice(0, 60),
      excerpt: redactSecrets(String(excerpt || '').trim().slice(0, 300)),
      comment: redactSecrets(cleanComment.slice(0, 800)),
      status: 'open',
      createdAt: Date.now(),
    };
    art.annotations ||= [];
    art.annotations.push(note);
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'artifact-annotated', { groupId: g.id, artifactId: art.id, annotation: note });
    return note;
  }

  async function requestArtifactRework(groupId, artifactId, { userId, displayName = '', annotationId = '', note = '' }) {
    const g = requireGroup(groupId, userId);
    const art = (g.sharedArtifacts || []).find((a) => a && a.id === artifactId);
    if (!art) throw Object.assign(new Error('公共产物不存在'), { status: 404 });
    const ann = annotationId ? (art.annotations || []).find((a) => a.id === annotationId) : null;
    const reworkReason = String(note || ann?.comment || '').trim();
    if (!reworkReason) throw Object.assign(new Error('请填写打回返工的具体修改意见'), { status: 400 });

    const promptLines = [
      `【公共产物区打回返工】来源产物：「${art.name}」（${art.relPath}）`,
      ann?.excerpt ? `【划词引用片段】\n> ${ann.excerpt}` : '',
      `【${String(displayName || userId)} 的返工意见】\n${reworkReason}`,
      '请根据以上意见修复对应问题，重新自测并产出更新后的补丁或文件。',
    ].filter(Boolean).join('\n\n');

    if (ann) ann.status = 'reworking';
    g.updatedAt = Date.now();
    save();

    const localRoom = art.fromRoomId ? resolveRoom(art.fromRoomId) : null;
    if (localRoom && typeof startLocalWorkflowRun === 'function') {
      const res = await startLocalWorkflowRun(localRoom, promptLines, {
        userId,
        displayName,
        role: (typeof isRoomHost === 'function' ? isRoomHost(localRoom, userId) : String(localRoom.ownerId) === String(userId)) ? 'owner' : 'co-commander',
      });
      return { ok: true, mode: 'local', ...res };
    }
    if (typeof dispatchRemoteWorkflowCommand === 'function') {
      const res = await dispatchRemoteWorkflowCommand({
        groupId: g.id,
        roomId: art.fromRoomId,
        hostUserId: art.hostUserId,
        userId,
        displayName,
        prompt: promptLines,
      });
      return { ok: true, mode: 'remote', ...res };
    }
    throw Object.assign(new Error('目标工作流未连接执行引擎，无法下发返工'), { status: 409 });
  }

  async function runLeadSyncWorkflow(group, session, { wfA, wfB, summaryA, summaryB, maxRounds }) {
    const emitSession = () => {
      save();
      emit(group.id, 'lead-sync-update', { groupId: group.id, session: { ...session } });
    };

    try {
      session.status = 'syncing';
      session.rounds = [];
      emitSession();

      if (typeof callRoomLead !== 'function') {
        throw new Error('未配置主控调用器');
      }

      const repoInfo = group.sharedRepo?.remoteUrl
        ? `；共享 Git 仓库：${group.sharedRepo.remoteUrl}（基准分支 ${group.sharedRepo.baseBranch || 'main'}，协作分支前缀 ${group.sharedRepo.branchPrefix || 'collab/'}）`
        : '';
      const sharedInfo = (group.sharedArtifacts || []).length
        ? `；公共产物区/共享文件夹现有 ${group.sharedArtifacts.length} 份文件，成员可在面板拉入各自 .collab-shared/ 目录`
        : '';
      const builtinGuide = `说明：本平台已内置「协作组共享文件夹 / 公共产物区」与「战后自动合拢」功能，双方改动与交付包只需落盘在各自本地工作区，完成后由真人通过协作组面板一键上传或发起战后合拢，无需等待或约定外部 URL/FTP 地址${repoInfo}${sharedInfo}。`;
      const sysBaseA = `你是工作流 A「${wfA.label}」（负责方向：${wfA.roleSummary || '主线 A'}）的主控架构师。当前处于【战前只读对表室】，严禁写文件或改代码，只用简练大白话中文对齐边界与接口。\n${builtinGuide}`;
      const sysBaseB = `你是工作流 B「${wfB.label}」（负责方向：${wfB.roleSummary || '主线 B'}）的主控架构师。当前处于【战前只读对表室】，严禁写文件或改代码，只用简练大白话中文对齐边界与接口。\n${builtinGuide}`;

      // 第 1 轮：各自亮出边界与接口需求
      const r1PromptA = [
        `【大项目总目标】\n${session.goal}`,
        `【工作流 A 目录与接口摘要】\n${summaryA}`,
        `【工作流 B 目录与接口摘要】\n${summaryB}`,
        '请进行第 1 轮对表（控制在 400 字内）：\n1. 工作流 A 负责修改的文件与模块边界；\n2. A 对外提供的接口/数据结构；\n3. A 依赖工作流 B 提供的接口与字段约定。',
      ].join('\n\n');
      const r1PromptB = [
        `【大项目总目标】\n${session.goal}`,
        `【工作流 B 目录与接口摘要】\n${summaryB}`,
        `【工作流 A 目录与接口摘要】\n${summaryA}`,
        '请进行第 1 轮对表（控制在 400 字内）：\n1. 工作流 B 负责修改的文件与模块边界；\n2. B 对外提供的接口/数据结构；\n3. B 依赖工作流 A 提供的接口与字段约定。',
      ].join('\n\n');

      const [r1A, r1B] = await Promise.all([
        callRoomLead(wfA.roomId, { systemPrompt: sysBaseA, userPrompt: r1PromptA, allowTools: false, permissionMode: 'readonly' }),
        callRoomLead(wfB.roomId, { systemPrompt: sysBaseB, userPrompt: r1PromptB, allowTools: false, permissionMode: 'readonly' }),
      ]);
      const r1AText = redactSecrets(String(r1A?.text || r1A || '').trim());
      const r1BText = redactSecrets(String(r1B?.text || r1B || '').trim());
      session.rounds.push({ round: 1, label: '第 1 轮 · 亮边界与接口需求', leadA: r1AText, leadB: r1BText, at: Date.now() });
      emitSession();

      // 第 2 轮：交叉排雷与收敛定稿
      const r2PromptB = [
        `【大项目总目标】\n${session.goal}`,
        `【主控 A 第 1 轮提案】\n${r1AText}`,
        `【你（主控 B）第 1 轮提案】\n${r1BText}`,
        '请进行第 2 轮交叉核对（控制在 400 字内）：\n1. 指出两边路径、接口名、字段名、返回格式或时序上的任何冲突/遗漏；\n2. 给出 B 侧对齐后的确定接口方案（若仍有未解分歧请明确写「存在分歧：...」）。',
      ].join('\n\n');
      const r2B = await callRoomLead(wfB.roomId, { systemPrompt: sysBaseB, userPrompt: r2PromptB, allowTools: false, permissionMode: 'readonly' });
      const r2BText = redactSecrets(String(r2B?.text || r2B || '').trim());

      const r2PromptA = [
        `【大项目总目标】\n${session.goal}`,
        `【你（主控 A）第 1 轮提案】\n${r1AText}`,
        `【主控 B 第 2 轮核对意见】\n${r2BText}`,
        '请进行第 2 轮收敛，直接按以下固定结构输出最终《双线接口契约》草案（严禁客套，控制在 800 字内）：\n### 0. 给真人的简明摘要（≤120字大白话：A做什么、B做什么、怎么交接，不写代码路径和字段名）\n...\n### 1. 工作流 A 边界与职责\n...\n### 2. 工作流 B 边界与职责\n...\n### 3. 接口与数据格式约定\n...\n### 4. 联调验收红线\n...',
      ].join('\n\n');
      const r2A = await callRoomLead(wfA.roomId, { systemPrompt: sysBaseA, userPrompt: r2PromptA, allowTools: false, permissionMode: 'readonly' });
      let finalDraft = redactSecrets(String(r2A?.text || r2A || '').trim());
      session.rounds.push({ round: 2, label: '第 2 轮 · 冲突排查与契约收敛', leadA: finalDraft, leadB: r2BText, at: Date.now() });
      emitSession();

      // 可选第 3 轮：仅当明确存在未决分歧且允许第 3 轮时做最终收口
      if (maxRounds >= 3 && /(?:存在分歧|待确认|未对齐)/i.test(`${r2BText}\n${finalDraft}`)) {
        const r3PromptB = [
          `【主控 A 契约草案】\n${finalDraft}`,
          '请做最终确认：只确认剩余分歧的最终拍板方案（控制在 250 字内）。',
        ].join('\n\n');
        const r3B = await callRoomLead(wfB.roomId, { systemPrompt: sysBaseB, userPrompt: r3PromptB, allowTools: false, permissionMode: 'readonly' });
        const r3BText = redactSecrets(String(r3B?.text || r3B || '').trim());

        const r3PromptA = [
          `【前序契约草案】\n${finalDraft}`,
          `【主控 B 第 3 轮最终拍板】\n${r3BText}`,
          '请输出最终定稿版《双线接口契约》（必须包含 `### 0. 给真人的简明摘要（≤120字大白话：A做什么、B做什么、怎么交接，不写代码路径和字段名）`、`### 1. 工作流 A 边界与职责`、`### 2. 工作流 B 边界与职责`、`### 3. 接口与数据格式约定`、`### 4. 联调验收红线`）。',
        ].join('\n\n');
        const r3A = await callRoomLead(wfA.roomId, { systemPrompt: sysBaseA, userPrompt: r3PromptA, allowTools: false, permissionMode: 'readonly' });
        finalDraft = redactSecrets(String(r3A?.text || r3A || '').trim()) || finalDraft;
        session.rounds.push({ round: 3, label: '第 3 轮 · 强制收口定稿', leadA: finalDraft, leadB: r3BText, at: Date.now() });
        emitSession();
      }

      const parsed = parseContractSections(finalDraft, wfA, wfB, session.goal);
      const contract = {
        id: uid('ctr'),
        groupId: group.id,
        sessionId: session.id,
        workflowAId: wfA.id,
        workflowARoomId: wfA.roomId,
        workflowALabel: wfA.label,
        workflowBId: wfB.id,
        workflowBRoomId: wfB.roomId,
        workflowBLabel: wfB.label,
        ...parsed,
        status: 'awaiting_approval',
        createdBy: session.startedBy,
        createdAt: Date.now(),
      };
      group.contracts ||= [];
      group.contracts.push(contract);
      session.contractId = contract.id;
      session.status = 'awaiting_approval';
      session.finishedAt = Date.now();
      group.updatedAt = Date.now();
      save();
      emit(group.id, 'lead-sync-ready', { groupId: group.id, session: { ...session }, contract });
    } catch (err) {
      session.status = 'error';
      session.error = err.message || '双主控对表失败';
      session.finishedAt = Date.now();
      save();
      emit(group.id, 'lead-sync-error', { groupId: group.id, session: { ...session }, error: session.error });
    }
  }

  function startLeadSync(groupId, userId, { goal, workflowAId, workflowBId, maxRounds = 3, remoteSummaryA = '', remoteSummaryB = '' } = {}) {
    const g = requireGroup(groupId, userId);
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw Object.assign(new Error('请输入本次双线协作的总目标'), { status: 400 });

    const wfA = (g.workflows || []).find((w) => w.id === workflowAId || w.roomId === workflowAId);
    const wfB = (g.workflows || []).find((w) => w.id === workflowBId || w.roomId === workflowBId);
    if (!wfA || !wfB) throw Object.assign(new Error('请选择协作组内的两条有效工作流'), { status: 400 });
    if (wfA.roomId === wfB.roomId) throw Object.assign(new Error('请选择两条不同的工作流进行对表'), { status: 400 });

    const roomA = resolveRoom(wfA.roomId);
    const roomB = resolveRoom(wfB.roomId);
    const summaryA = roomA?.workspaceDir
      ? extractReadonlyWorkspaceSummary(roomA.workspaceDir, 1500)
      : (redactSecrets(String(remoteSummaryA || '').slice(0, 1500)) || '（工作流 A 暂无本地目录摘要）');
    const summaryB = roomB?.workspaceDir
      ? extractReadonlyWorkspaceSummary(roomB.workspaceDir, 1500)
      : (redactSecrets(String(remoteSummaryB || '').slice(0, 1500)) || '（工作流 B 暂无本地目录摘要）');

    const cappedRounds = Math.max(2, Math.min(3, Math.round(Number(maxRounds) || 3)));
    const session = {
      id: uid('sync'),
      groupId: g.id,
      goal: cleanGoal.slice(0, 2000),
      workflowA: { id: wfA.id, roomId: wfA.roomId, label: wfA.label },
      workflowB: { id: wfB.id, roomId: wfB.roomId, label: wfB.label },
      summaryA,
      summaryB,
      maxRounds: cappedRounds,
      status: 'summarizing',
      rounds: [],
      contractId: '',
      startedBy: String(userId),
      startedAt: Date.now(),
    };
    g.leadSyncSessions ||= [];
    g.leadSyncSessions.push(session);
    if (g.leadSyncSessions.length > 20) g.leadSyncSessions.splice(0, g.leadSyncSessions.length - 20);
    g.updatedAt = Date.now();
    save();

    const promise = runLeadSyncWorkflow(g, session, { wfA, wfB, summaryA, summaryB, maxRounds: cappedRounds });
    return { session, promise };
  }

  function getLeadSyncSession(groupId, sessionId, userId) {
    const g = requireGroup(groupId, userId);
    const s = (g.leadSyncSessions || []).find((x) => x.id === sessionId);
    if (!s) throw Object.assign(new Error('对表会话不存在'), { status: 404 });
    const contract = s.contractId ? (g.contracts || []).find((c) => c.id === s.contractId) || null : null;
    return { session: s, contract };
  }

  async function approveContractAndLaunch(groupId, contractId, { userId, displayName = '', autoStart = true } = {}) {
    const g = requireGroup(groupId, userId);
    const contract = (g.contracts || []).find((c) => c && c.id === contractId);
    if (!contract) throw Object.assign(new Error('未找到对应的双线接口契约'), { status: 404 });

    for (const c of g.contracts || []) {
      if (c && c.id !== contract.id && c.status === 'approved') {
        c.status = 'superseded';
      }
    }
    contract.status = 'approved';
    contract.approvedBy = String(userId);
    contract.approvedByName = String(displayName || userId);
    contract.approvedAt = Date.now();

    const wfA = (g.workflows || []).find((w) => w.roomId === contract.workflowARoomId);
    const wfB = (g.workflows || []).find((w) => w.roomId === contract.workflowBRoomId);
    if (wfA) wfA.activeContractId = contract.id;
    if (wfB) wfB.activeContractId = contract.id;

    const injectLocal = (roomId, sideLabel) => {
      const r = resolveRoom(roomId);
      if (!r) return null;
      r.activeContract = {
        id: contract.id,
        groupId: g.id,
        title: contract.title,
        side: sideLabel,
        fullText: contract.fullText,
        approvedAt: contract.approvedAt,
      };
      return r;
    };

    const roomA = injectLocal(contract.workflowARoomId, 'A');
    const roomB = injectLocal(contract.workflowBRoomId, 'B');
    // 启动双线前锁定双方协同基线树 OID（非 Git 仓自动跳过，不阻塞开工）。
    const tryCaptureWorkflowBaseline = async (wf, localRoom) => {
      try {
        if (localRoom?.workspaceDir && fs.existsSync(path.join(localRoom.workspaceDir, '.git'))) {
          const b = await captureCollabBaseline(localRoom.workspaceDir);
          return { baseTreeOid: b.baseTreeOid, filesHash: b.filesHash, fileCount: b.fileCount, capturedAt: b.capturedAt };
        }
        if (wf && !localRoom && typeof captureRemoteBaseline === 'function') {
          const b = await captureRemoteBaseline({ groupId: g.id, roomId: wf.roomId, hostUserId: wf.hostUserId });
          if (b?.baseTreeOid) return { baseTreeOid: b.baseTreeOid, filesHash: b.filesHash || '', fileCount: b.fileCount || 0, capturedAt: b.capturedAt || Date.now() };
        }
      } catch { /* non-fatal baseline capture failure */ }
      return null;
    };
    const [baseA, baseB] = await Promise.all([
      tryCaptureWorkflowBaseline(wfA, roomA),
      tryCaptureWorkflowBaseline(wfB, roomB),
    ]);
    if (baseA || baseB) {
      contract.baselines = {
        ...(baseA ? { [contract.workflowARoomId]: baseA } : {}),
        ...(baseB ? { [contract.workflowBRoomId]: baseB } : {}),
      };
    }
    g.updatedAt = Date.now();
    save();
    emit(g.id, 'contract-approved', { groupId: g.id, contract });

    const launched = [];
    if (autoStart) {
      const repoPromptLine = g.sharedRepo?.remoteUrl
        ? `【共享 Git 仓库协同配置】远程地址：${g.sharedRepo.remoteUrl}｜基准分支：${g.sharedRepo.baseBranch || 'main'}｜建议协作分支前缀：${g.sharedRepo.branchPrefix || 'collab/'}${g.sharedRepo.notes ? `｜备注：${g.sharedRepo.notes}` : ''}`
        : '';
      const sharedFilesLine = (g.sharedArtifacts || []).length
        ? `【协作组共享文件夹（公共产物区 ${g.sharedArtifacts.length} 份）】可用文件：${g.sharedArtifacts.slice(-10).map((a) => `${a.folder ? a.folder + '/' : ''}${a.name}`).join('、')}`
        : '';
      const dispatchSide = async (roomId, wf, localRoom, sideName, ownScope) => {
        const promptText = [
          `【双线契约开工指令 · 你负责 ${sideName}（${wf?.label || sideName}）】`,
          `总目标：${contract.goal}`,
          `本线职责范围：\n${ownScope}`,
          `已批准的《双线接口契约》（不可擅自更改契约字段与路径，质量审查官将按此契约严格验收）：\n${contract.fullText}`,
          repoPromptLine,
          sharedFilesLine,
          '内置交付通道提示：本平台已内置「协作组共享文件夹 / 公共产物区」与「战后自动合拢」功能，双方改动与交付包只需落盘在各自本地工作区，完成后由真人通过协作组面板一键上传或发起战后合拢，无需等待或约定外部 URL/FTP 地址。',
          '请立即指挥你的团队按契约完成本线开发与自测！',
        ].filter(Boolean).join('\n\n');
        if (localRoom && typeof startLocalWorkflowRun === 'function') {
          const isHost = typeof isRoomHost === 'function' ? isRoomHost(localRoom, userId) : String(localRoom.ownerId) === String(userId);
          const res = await startLocalWorkflowRun(localRoom, promptText, {
            userId,
            displayName,
            role: isHost ? 'owner' : 'co-commander',
          });
          launched.push({ roomId, mode: 'local', ...res });
        } else if (typeof dispatchRemoteWorkflowCommand === 'function') {
          const res = await dispatchRemoteWorkflowCommand({
            groupId: g.id,
            roomId,
            hostUserId: wf?.hostUserId || '',
            userId,
            displayName,
            prompt: promptText,
            contract,
          });
          launched.push({ roomId, mode: 'remote', ...res });
        }
      };

      await Promise.all([
        dispatchSide(contract.workflowARoomId, wfA, roomA, '工作流 A', contract.scopeA),
        dispatchSide(contract.workflowBRoomId, wfB, roomB, '工作流 B', contract.scopeB),
      ]);
    }

    return { ok: true, contract, launched };
  }

  async function resolveGitBaselineFallback(workspaceDir, savedBaseline) {
    if (savedBaseline?.baseTreeOid) return savedBaseline;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD^{tree}'], {
        cwd: workspaceDir,
        timeout: 8000,
        windowsHide: true,
      });
      const baseTreeOid = String(stdout || '').trim();
      if (baseTreeOid) return { baseTreeOid };
    } catch { /* empty or no HEAD */ }
    throw Object.assign(new Error('无法确定仓库协同基线，请确保项目已初始化 Git 且有初始提交'), { status: 400, code: 'BASELINE_MISSING' });
  }

  async function verifySandboxSyntax(wtDir, relPaths = []) {
    if (typeof runSandboxChecks === 'function') {
      const custom = await runSandboxChecks(wtDir, relPaths);
      if (Array.isArray(custom) && custom.length) return custom;
    }
    const jsFiles = (relPaths || []).filter((f) => /\.(?:[cm]?js)$/i.test(String(f || '')) && fs.existsSync(path.join(wtDir, f)));
    if (!jsFiles.length) {
      return [{ name: '基础文件检查', ok: true, detail: relPaths.length ? `已核验 ${relPaths.length} 个文件` : '无 JS 文件需语法校验' }];
    }
    const failed = [];
    for (const rel of jsFiles.slice(0, 40)) {
      const abs = path.join(wtDir, rel);
      try {
        await execFileAsync(process.execPath, ['--check', abs], { timeout: 10000, windowsHide: true });
      } catch (err) {
        failed.push(`${rel}: ${String(err?.stderr || err?.message || '语法错误').split(/\r?\n/)[0]}`);
      }
    }
    return [{
      name: `node --check (${jsFiles.length} 个文件)`,
      ok: failed.length === 0,
      detail: failed.length ? failed.slice(0, 3).join('；') : '语法全绿',
    }];
  }

  function extractNegotiatedSandboxPatch(text) {
    const raw = String(text || '').trim();
    const diffMatch = raw.match(/```diff\s*\r?\n([\s\S]*?)```/i);
    const jsonMatch = raw.match(/```json\s*\r?\n([\s\S]*?)```/i);
    let files = null;
    try {
      const candidate = jsonMatch ? jsonMatch[1] : (raw.startsWith('{') ? raw : '');
      if (candidate) {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed?.files)) files = parsed.files;
      }
    } catch { /* ignore */ }
    return {
      diffText: diffMatch ? `${diffMatch[1].trim()}\n` : '',
      files,
    };
  }

  function readSandboxConflictContext(wtDir, relPaths = []) {
    const snippets = [];
    for (const rel of relPaths.slice(0, 6)) {
      const abs = path.resolve(wtDir, rel);
      const inside = path.relative(wtDir, abs);
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue;
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      try {
        const content = fs.readFileSync(abs, 'utf8');
        snippets.push(`--- 房主沙盒当前文件 ${rel} ---\n${content.slice(0, 3500)}`);
      } catch { /* ignore */ }
    }
    return redactSecrets(snippets.join('\n\n').slice(0, 8000));
  }

  function applyFilesIntoSandbox(wtDir, files = []) {
    const written = [];
    for (const item of files || []) {
      const rel = String(item?.relPath || item?.path || '').trim().replace(/\\/g, '/');
      if (!rel || isSensitivePath(rel)) continue;
      const abs = path.resolve(wtDir, rel);
      const inside = path.relative(path.resolve(wtDir), abs);
      if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) continue;
      if (item?.delete === true) {
        try { fs.rmSync(abs, { force: true }); } catch {}
        written.push(rel);
      } else if (typeof item?.content === 'string') {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, item.content, 'utf8');
        written.push(rel);
      }
    }
    return written;
  }

  async function cleanupMergeCandidate(groupId) {
    const old = postWorkMergeCandidates.get(groupId);
    if (old) {
      postWorkMergeCandidates.delete(groupId);
      try { await old.cleanup?.(); } catch {}
    }
  }

  function emitPostWorkMergeUpdate(group) {
    save();
    const pm = sanitizePostWorkMergeMeta(group.postWorkMerge);
    emit(group.id, 'post-work-merge-update', { groupId: group.id, postWorkMerge: pm });
    emit(group.id, 'group-updated', { group: sanitizeGroupForClient(group) });
    return pm;
  }

  async function startPostWorkMerge(groupId, userId, { note = '', remotePatchBase64 = '', remoteFiles = null } = {}) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有房主（协作组创建人）可以发起战后自动合拢'), { status: 403 });
    }
    const wfs = (Array.isArray(g.workflows) ? g.workflows : []).filter((w) => w && !w.blocked);
    if (wfs.length < 2) {
      throw Object.assign(new Error('需要至少 2 条工作流才能发起战后合拢'), { status: 400 });
    }

    const latestContract = [...(g.contracts || [])].reverse().find((c) => c && c.status === 'approved')
      || [...(g.contracts || [])].reverse()[0]
      || null;
    const candidateWfs = latestContract
      ? [
          wfs.find((w) => w.roomId === latestContract.workflowARoomId),
          wfs.find((w) => w.roomId === latestContract.workflowBRoomId),
        ].filter(Boolean)
      : [];
    const pair = candidateWfs.length >= 2 ? candidateWfs : wfs.slice(0, 2);
    const wfHost = pair.find((w) => {
      const r = resolveRoom(w.roomId);
      return Boolean(r?.workspaceDir && fs.existsSync(path.join(r.workspaceDir, '.git')));
    });
    if (!wfHost) {
      throw Object.assign(new Error('房主侧工作流未绑定有效的 Git 仓库目录，无法在沙盒中试合并'), { status: 400 });
    }
    const wfPeer = pair.find((w) => w.roomId !== wfHost.roomId) || pair[1];
    const hostRoom = resolveRoom(wfHost.roomId);
    const hostWs = hostRoom.workspaceDir;

    await cleanupMergeCandidate(g.id);
    const revision = Math.max(0, Number(g.postWorkMerge?.revision) || 0) + 1;
    const maxRounds = Math.max(1, Math.min(2, Number(maxPostWorkNegotiateRounds) || 2));

    g.postWorkMerge = sanitizePostWorkMergeMeta({
      revision,
      contractId: latestContract?.id || '',
      status: 'negotiating',
      round: 0,
      maxRounds,
      summary: '正在拉取对端增量补丁并在房主沙盒试合并…',
      files: [],
      checks: [],
      reasons: [],
      failedChecks: [],
      conflictSummary: '',
      applied: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: 0,
    });
    emitPostWorkMergeUpdate(g);

    const done = (async () => {
      let sandbox = null;
      let keepSandbox = false;
      try {
        // 1. 按需获取对端增量补丁（仅传 diff 字节，绝不在 VPS 存源码）
        let peerPatchBuf = Buffer.alloc(0);
        let peerFiles = [];
        const peerLocalRoom = resolveRoom(wfPeer.roomId);
        if (remotePatchBase64) {
          peerPatchBuf = Buffer.from(String(remotePatchBase64), 'base64');
          peerFiles = Array.isArray(remoteFiles) ? remoteFiles : [];
        } else if (peerLocalRoom?.workspaceDir) {
          if (!fs.existsSync(path.join(peerLocalRoom.workspaceDir, '.git'))) {
            throw Object.assign(new Error(`工作流「${wfPeer.label}」未绑定 Git 仓库，无法生成增量补丁`), { status: 400 });
          }
          const baseObj = await resolveGitBaselineFallback(peerLocalRoom.workspaceDir, latestContract?.baselines?.[wfPeer.roomId]);
          const delta = await generateDeltaPatch(peerLocalRoom.workspaceDir, baseObj);
          peerPatchBuf = delta.patchBytes;
          peerFiles = delta.files || [];
        } else if (typeof pullRemoteDeltaPatch === 'function') {
          const pulled = await pullRemoteDeltaPatch({
            groupId: g.id,
            roomId: wfPeer.roomId,
            hostUserId: wfPeer.hostUserId,
            baseline: latestContract?.baselines?.[wfPeer.roomId] || null,
          });
          peerPatchBuf = Buffer.from(String(pulled?.patchBase64 || ''), 'base64');
          peerFiles = Array.isArray(pulled?.files) ? pulled.files : [];
        } else {
          throw Object.assign(new Error('无法连接队友工作流拉取增量补丁，请确认对方在线'), { status: 503 });
        }

        // 2. 在房主主机建立临时隔离沙盒（绝不碰主目录）
        const hostCurrent = await captureCollabBaseline(hostWs);
        const hostCurrentTreeOid = hostCurrent.baseTreeOid;
        sandbox = await createMergeWorktree(hostWs, hostCurrentTreeOid);
        const wtDir = sandbox.wtDir;

        let applyRes = await applyPatchToWorktree(wtDir, peerPatchBuf);
        let checks = applyRes.ok ? await verifySandboxSyntax(wtDir, peerFiles) : [];
        let checksOk = applyRes.ok && checks.every((c) => c.ok);
        let roundUsed = 0;

        // 3. 若有冲突/校验失败或房主退回重商，触发双主控战后自动协商（严格最多 2 轮）
        const mustNegotiate = !checksOk || Boolean(String(note || '').trim());
        if (mustNegotiate && typeof callRoomLead === 'function') {
          const peerPatchText = redactSecrets(peerPatchBuf.toString('utf8').slice(0, 12000));
          const contractText = latestContract?.fullText || g.contracts?.[g.contracts.length - 1]?.fullText || '（无前置契约）';
          for (let r = 1; r <= maxRounds; r += 1) {
            roundUsed = r;
            g.postWorkMerge = sanitizePostWorkMergeMeta({
              ...g.postWorkMerge,
              status: 'negotiating',
              round: r,
              summary: `第 ${r}/${maxRounds} 轮：双主控正在就冲突与接口边界自动协商解决…`,
              updatedAt: Date.now(),
            });
            emitPostWorkMergeUpdate(g);

            // 第 2 轮起重置沙盒再重放，避免上轮未收敛改动残留；若对端补丁原本可净应用，先重放之。
            if (r > 1) {
              await sandbox.cleanup?.();
              sandbox = await createMergeWorktree(hostWs, hostCurrentTreeOid);
              if (peerPatchBuf.length && !applyRes.conflicts?.length) {
                await applyPatchToWorktree(sandbox.wtDir, peerPatchBuf);
              }
            }
            const curWt = sandbox.wtDir;

            const conflictFiles = [
              ...(applyRes.conflicts || []).map((c) => c.relPath),
              ...peerFiles,
            ].filter(Boolean);
            const diagText = [
              applyRes.diagnostics ? `补丁合并失败：\n${applyRes.diagnostics}` : '',
              checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('\n'),
              note ? `总指挥指定焦点：\n${note}` : '',
            ].filter(Boolean).join('\n\n');

            const peerPrompt = [
              `【双主控战后协商 · 第 ${r}/${maxRounds} 轮】`,
              `已批准契约：\n${contractText}`,
              `待解决冲突/校验失败信息：\n${diagText || '需结合总指挥要求重整接口一致性'}`,
              `你的原始增量补丁：\n\`\`\`diff\n${peerPatchText}\n\`\`\``,
              '请简短说明你在不违背契约前提下的协调修改方案，列出应采纳的字段/逻辑（400 字内）。',
            ].join('\n\n');

            const peerAdviceRaw = await callRoomLead(wfPeer.roomId, {
              groupId: g.id,
              hostUserId: wfPeer.hostUserId,
              systemPrompt: `你是工作流「${wfPeer.label}」的主控架构师。当前处于战后协商阶段，仅在只读模式下给出合并协调方案。`,
              userPrompt: peerPrompt,
              allowTools: false,
              permissionMode: 'readonly',
            }).catch((err) => ({ text: `对端主控协商异常：${err.message}` }));
            const peerAdvice = redactSecrets(String(peerAdviceRaw?.text || peerAdviceRaw || '').trim());

            const sandboxSnapshot = readSandboxConflictContext(curWt, conflictFiles);
            const hostPrompt = [
              `【双主控战后合拢 · 第 ${r}/${maxRounds} 轮拍板实施】`,
              `已批准契约：\n${contractText}`,
              `沙盒现状与冲突文件：\n${sandboxSnapshot || '（见下方补丁）'}`,
              `队友主控「${wfPeer.label}」的改动补丁：\n\`\`\`diff\n${peerPatchText}\n\`\`\``,
              `队友主控本轮协调意见：\n${peerAdvice}`,
              `当前合并/校验问题：\n${diagText || '请将两端改动按契约合拢'}`,
              '请直接在当前沙盒工作目录修复并合并两端改动，或输出 ```diff 统一补丁 / JSON `{"files":[{"relPath":"...","content":"..."}]}`，确保语法和契约完全一致。',
            ].join('\n\n');

            const hostFixRaw = await callRoomLead(wfHost.roomId, {
              groupId: g.id,
              hostUserId: wfHost.hostUserId,
              cwd: curWt,
              systemPrompt: `你是房主工作流「${wfHost.label}」的主控架构师。你现在只在隔离临时沙盒工作目录内合并两端代码，绝对不要访问沙盒以外目录。`,
              userPrompt: hostPrompt,
              allowTools: true,
              permissionMode: 'workspace',
            });
            const hostFixText = String(hostFixRaw?.text || hostFixRaw || '').trim();
            const extracted = extractNegotiatedSandboxPatch(hostFixText);
            let roundApplied = false;
            if (extracted.files && extracted.files.length) {
              const written = applyFilesIntoSandbox(curWt, extracted.files);
              roundApplied = written.length > 0;
              peerFiles = [...new Set([...peerFiles, ...written])];
            } else if (extracted.diffText) {
              const dr = await applyPatchToWorktree(curWt, Buffer.from(extracted.diffText, 'utf8'));
              roundApplied = dr.ok;
              applyRes = dr;
            } else {
              // 主控可能通过本地文件工具直接修改了 curWt 沙盒目录
              const postTree = await buildTreeFromSandbox(hostWs, curWt);
              roundApplied = postTree !== hostCurrentTreeOid;
            }

            if (roundApplied) {
              const postDiff = await generateFinalDiff(hostWs, hostCurrentTreeOid, await buildTreeFromSandbox(hostWs, curWt));
              checks = await verifySandboxSyntax(curWt, postDiff.files.length ? postDiff.files : peerFiles);
              checksOk = checks.every((c) => c.ok);
              if (checksOk) {
                applyRes = { ok: true, conflicts: [], diagnostics: '' };
                break;
              }
            }
          }
        }

        if (!checksOk) {
          const failedChecks = checks.filter((c) => !c.ok).map((c) => c.name);
          const reasons = [];
          if (!applyRes.ok) reasons.push(`自动合并补丁冲突${roundUsed ? `（已协商 ${roundUsed} 轮仍未收敛）` : ''}`);
          if (failedChecks.length) reasons.push(`校验未通过：${failedChecks.join('、')}`);
          g.postWorkMerge = sanitizePostWorkMergeMeta({
            revision,
            contractId: latestContract?.id || '',
            status: 'needs_human',
            round: roundUsed,
            maxRounds,
            summary: `自动协商 ${roundUsed} 轮未收敛，已拦截落盘，请人工裁决。`,
            files: peerFiles,
            checks,
            reasons,
            failedChecks,
            conflictSummary: applyRes.diagnostics || checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('\n'),
            applied: false,
            startedAt: g.postWorkMerge.startedAt,
            updatedAt: Date.now(),
            finishedAt: Date.now(),
          });
          return emitPostWorkMergeUpdate(g);
        }

        // 4. 沙盒合并与校验通过 -> 计算相对房主当前目录的最终 Diff 并暂存候选
        const expectedTreeOid = await buildTreeFromSandbox(hostWs, sandbox.wtDir);
        const finalDiff = await generateFinalDiff(hostWs, hostCurrentTreeOid, expectedTreeOid);
        keepSandbox = true;
        postWorkMergeCandidates.set(g.id, {
          revision,
          hostRoomId: hostRoom.id,
          hostWorkspace: hostWs,
          hostCurrentTreeOid,
          expectedTreeOid,
          patchBytes: finalDiff.patchBytes,
          relPaths: finalDiff.files,
          wtDir: sandbox.wtDir,
          cleanup: sandbox.cleanup,
        });

        g.postWorkMerge = sanitizePostWorkMergeMeta({
          revision,
          contractId: latestContract?.id || '',
          status: 'ready',
          round: roundUsed,
          maxRounds,
          summary: roundUsed === 0
            ? `零冲突直接合并成功，涉及 ${finalDiff.files.length} 个文件，沙盒语法校验全部通过。`
            : `双主控经 ${roundUsed} 轮协商成功收敛，涉及 ${finalDiff.files.length} 个文件，沙盒校验全部通过。`,
          files: finalDiff.files,
          checks,
          reasons: [],
          failedChecks: [],
          conflictSummary: '',
          applied: false,
          startedAt: g.postWorkMerge.startedAt,
          updatedAt: Date.now(),
          finishedAt: Date.now(),
        });
        return emitPostWorkMergeUpdate(g);
      } catch (err) {
        g.postWorkMerge = sanitizePostWorkMergeMeta({
          revision,
          contractId: latestContract?.id || '',
          status: 'needs_human',
          round: Number(g.postWorkMerge?.round) || 0,
          maxRounds,
          summary: err?.message || '战后自动合拢失败',
          files: [],
          checks: [],
          reasons: [err?.message || '合拢过程发生异常'],
          failedChecks: [],
          conflictSummary: String(err?.message || ''),
          applied: false,
          startedAt: g.postWorkMerge?.startedAt || Date.now(),
          updatedAt: Date.now(),
          finishedAt: Date.now(),
        });
        return emitPostWorkMergeUpdate(g);
      } finally {
        if (!keepSandbox && sandbox) {
          try { await sandbox.cleanup?.(); } catch {}
        }
      }
    })();

    return { ok: true, postWorkMerge: sanitizePostWorkMergeMeta(g.postWorkMerge), done };
  }

  function getPostWorkMergeDiff(groupId, userId, { revision = 0 } = {}) {
    requireGroup(groupId, userId);
    const cand = postWorkMergeCandidates.get(groupId);
    if (!cand) {
      throw Object.assign(new Error('当前没有可预览的沙盒合并 Diff（可能尚未发起或已应用）'), { status: 404 });
    }
    const reqRev = Number(revision) || 0;
    if (reqRev > 0 && cand.revision !== reqRev) {
      throw Object.assign(new Error('当前合并 Diff 版本已过期，请刷新看板'), { status: 409 });
    }
    return {
      ok: true,
      revision: cand.revision,
      diff: cand.patchBytes.toString('utf8'),
      files: cand.relPaths,
      size: cand.patchBytes.length,
    };
  }

  async function applyPostWorkMerge(groupId, userId, { revision = 0 } = {}) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有房主（协作组创建人）可以把合并结果应用到项目'), { status: 403 });
    }
    const reqRev = Number(revision) || 0;
    if (g.postWorkMerge?.applied && (!reqRev || Number(g.postWorkMerge.revision) === reqRev)) {
      return { ok: true, alreadyApplied: true, postWorkMerge: sanitizePostWorkMergeMeta(g.postWorkMerge) };
    }
    if (g.postWorkMerge?.status !== 'ready') {
      throw Object.assign(new Error('当前合并结果尚未验收就绪，禁止应用落盘'), { status: 409 });
    }
    const cand = postWorkMergeCandidates.get(groupId);
    if (!cand || (reqRev > 0 && cand.revision !== reqRev)) {
      throw Object.assign(new Error('沙盒合并候选已失效或版本不匹配，请重新发起战后合拢'), { status: 409 });
    }

    const res = await applyMergeResultToWorkspace(cand.hostWorkspace, cand.patchBytes, cand.expectedTreeOid, cand.relPaths);
    if (!res.ok) {
      g.postWorkMerge = sanitizePostWorkMergeMeta({
        ...g.postWorkMerge,
        status: 'needs_human',
        reasons: ['应用到主工作区失败（已自动回滚保护主目录）'],
        conflictSummary: res.diagnostics || '应用合并结果失败',
        updatedAt: Date.now(),
      });
      emitPostWorkMergeUpdate(g);
      throw Object.assign(new Error(res.diagnostics || '应用合并结果失败，已回滚主工作区'), { status: 409 });
    }

    if (typeof registerRoomCheckpoint === 'function' && res.snapshot) {
      try {
        await registerRoomCheckpoint(cand.hostRoomId, {
          title: `双线合并前快照 (rev ${cand.revision})`,
          snapshot: res.snapshot,
          relPaths: cand.relPaths,
        });
      } catch { /* non-fatal checkpoint metadata registration */ }
    }

    await cleanupMergeCandidate(groupId);
    g.postWorkMerge = sanitizePostWorkMergeMeta({
      ...g.postWorkMerge,
      status: 'applied',
      applied: true,
      appliedAt: Date.now(),
      updatedAt: Date.now(),
    });
    const pm = emitPostWorkMergeUpdate(g);
    return { ok: true, postWorkMerge: pm, files: cand.relPaths };
  }

  async function rejectPostWorkMerge(groupId, userId, { revision = 0, note = '' } = {}) {
    const g = requireGroup(groupId, userId);
    if (String(g.ownerId) !== String(userId)) {
      throw Object.assign(new Error('只有房主可以退回重商'), { status: 403 });
    }
    const cleanNote = String(note || '').trim();
    if (!cleanNote) {
      throw Object.assign(new Error('退回重商必须填写具体修改或焦点意见'), { status: 400 });
    }
    await cleanupMergeCandidate(groupId);
    return startPostWorkMerge(groupId, userId, { note: cleanNote });
  }

  function syncGroupSnapshot(relayGroup) {
    if (!relayGroup || !relayGroup.id) return null;
    const mergeRelayWorkflows = (rg) => ([
      ...(Array.isArray(rg.workflows) ? rg.workflows : []),
      ...(Array.isArray(rg.blockedWorkflows) ? rg.blockedWorkflows.map((w) => ({ ...w, blocked: true })) : []),
    ]);
    const existing = groups.find((x) => x && x.id === relayGroup.id);
    if (existing) {
      existing.name = String(relayGroup.name || existing.name).slice(0, 80);
      existing.description = String(relayGroup.description || existing.description || '').slice(0, 400);
      existing.ownerId = String(relayGroup.ownerId || existing.ownerId);
      existing.ownerName = String(relayGroup.ownerName || existing.ownerName || '');
      if (Array.isArray(relayGroup.members) && relayGroup.members.length) existing.members = relayGroup.members;
      if (Array.isArray(relayGroup.workflows)) existing.workflows = mergeRelayWorkflows(relayGroup);
      if (relayGroup.sharedRepo !== undefined) existing.sharedRepo = relayGroup.sharedRepo || null;
      if (Array.isArray(relayGroup.sharedArtifacts)) {
        const localMap = new Map((existing.sharedArtifacts || []).map((a) => [a.id, a]));
        existing.sharedArtifacts = relayGroup.sharedArtifacts.map((ra) => {
          const prev = localMap.get(ra.id);
          return prev?.localPath ? { ...ra, localPath: prev.localPath } : ra;
        });
      }
      if (Array.isArray(relayGroup.contracts) && relayGroup.contracts.length) {
        const curIds = new Map((existing.contracts || []).map((c) => [c.id, c]));
        for (const rc of relayGroup.contracts) {
          const prev = curIds.get(rc.id);
          curIds.set(rc.id, prev?.baselines ? { ...rc, baselines: prev.baselines } : rc);
        }
        existing.contracts = [...curIds.values()];
      }
      if (Array.isArray(relayGroup.discussionSessions)) {
        existing.discussionSessions = mergeDiscussionSessionLists(existing.discussionSessions, relayGroup.discussionSessions);
      }
      save();
      return existing;
    }
    const created = {
      id: String(relayGroup.id),
      name: String(relayGroup.name || '协作组').slice(0, 80),
      description: String(relayGroup.description || '').slice(0, 400),
      ownerId: String(relayGroup.ownerId || ''),
      ownerName: String(relayGroup.ownerName || ''),
      members: Array.isArray(relayGroup.members) ? relayGroup.members : [],
      workflows: Array.isArray(relayGroup.workflows) ? mergeRelayWorkflows(relayGroup) : [],
      sharedRepo: relayGroup.sharedRepo || null,
      sharedArtifacts: Array.isArray(relayGroup.sharedArtifacts) ? relayGroup.sharedArtifacts : [],
      contracts: Array.isArray(relayGroup.contracts) ? relayGroup.contracts : [],
      leadSyncSessions: Array.isArray(relayGroup.leadSyncSessions) ? relayGroup.leadSyncSessions : [],
      discussionSessions: Array.isArray(relayGroup.discussionSessions)
        ? relayGroup.discussionSessions.slice(-12).map((s) => sanitizeDiscussionSession(s))
        : [],
      postWorkMerge: relayGroup.postWorkMerge ? sanitizePostWorkMergeMeta(relayGroup.postWorkMerge) : null,
      createdAt: Number(relayGroup.createdAt) || Date.now(),
      updatedAt: Number(relayGroup.updatedAt) || Date.now(),
    };
    groups.push(created);
    save();
    return created;
  }

  function mergeDiscussionSessionLists(localList = [], relayList = []) {
    const byId = new Map();
    for (const ls of Array.isArray(localList) ? localList : []) {
      if (ls?.id) byId.set(ls.id, ls);
    }
    for (const rs of Array.isArray(relayList) ? relayList : []) {
      if (!rs?.id) continue;
      const prev = byId.get(rs.id);
      if (!prev) {
        byId.set(rs.id, sanitizeDiscussionSession(rs));
        continue;
      }
      if (prev.busy && !rs.busy) continue;
      if ((Number(rs.updatedAt) || 0) >= (Number(prev.updatedAt) || 0) || rs.busy) {
        byId.set(rs.id, sanitizeDiscussionSession(rs));
      }
    }
    return [...byId.values()].slice(-12);
  }

  function resolveGroupWorkflowMeta(group, wfOrPart) {
    const wfId = String(wfOrPart?.workflowId || wfOrPart?.id || '').trim();
    const roomId = String(wfOrPart?.roomId || '').trim();
    return (group?.workflows || []).find((w) => (wfId && w.id === wfId) || (roomId && w.roomId === roomId)) || wfOrPart;
  }

  const discussionHandlers = createGroupDiscussionHandlers({
    save,
    emit: (groupId, event, payload) => {
      emit(groupId, event, payload);
      const grp = groups.find((x) => x && x.id === groupId);
      if (grp) emit(groupId, 'group-updated', { group: sanitizeGroupForClient(grp) });
    },
    askLead: async (group, participant, { systemPrompt, userPrompt, roleLabel, streamingHint }) => {
      if (typeof callRoomLead !== 'function') {
        throw Object.assign(new Error('未配置主控调用器'), { status: 501 });
      }
      const fullWf = resolveGroupWorkflowMeta(group, participant);
      return await callRoomLead(fullWf.roomId, {
        groupId: group.id,
        hostUserId: fullWf.hostUserId || '',
        systemPrompt,
        userPrompt,
        allowTools: false,
        permissionMode: 'readonly',
        includeRoomContext: true,
        roleLabel: roleLabel || '议事讨论室',
        streamingHint: streamingHint || '',
      });
    },
    pullSummary: async (group, wf, actor) => {
      const fullWf = resolveGroupWorkflowMeta(group, wf);
      if (typeof pullRemoteWorkspaceSummary === 'function') {
        return await pullRemoteWorkspaceSummary(group, fullWf, actor);
      }
      return { summary: '' };
    },
    browseWorkspace: async (group, wf, { dir, userId, displayName }) => {
      const fullWf = resolveGroupWorkflowMeta(group, wf);
      if (typeof browseRemoteWorkspace === 'function') {
        return await browseRemoteWorkspace(group, fullWf, { dir, userId, displayName });
      }
      throw Object.assign(new Error('当前环境不支持只读工作区目录浏览'), { status: 501 });
    },
    readWorkspacePreview: async (group, wf, { relPath, userId, displayName }) => {
      const fullWf = resolveGroupWorkflowMeta(group, wf);
      if (typeof readRemoteWorkspacePreview === 'function') {
        return await readRemoteWorkspacePreview(group, fullWf, { relPath, userId, displayName });
      }
      throw Object.assign(new Error('当前环境不支持只读源码预览挂载'), { status: 501 });
    },
    dispatchWorkflow: async (group, wf, { userId, displayName, prompt, discussionBrief }) => {
      const fullWf = resolveGroupWorkflowMeta(group, wf);
      const roomId = fullWf.roomId;
      const localRoom = resolveRoom(roomId);
      if (localRoom && typeof startLocalWorkflowRun === 'function') {
        const isHost = typeof isRoomHost === 'function' ? isRoomHost(localRoom, userId) : String(localRoom.ownerId) === String(userId);
        const res = await startLocalWorkflowRun(localRoom, prompt, {
          userId,
          displayName,
          role: isHost ? 'owner' : 'co-commander',
          discussionBrief,
        }, { localExecution: true, discussionBrief });
        return { mode: 'local', ...(res || {}) };
      }
      if (typeof dispatchRemoteWorkflowCommand === 'function') {
        const res = await dispatchRemoteWorkflowCommand({
          groupId: group.id,
          roomId,
          hostUserId: fullWf?.hostUserId || '',
          userId,
          displayName,
          prompt,
          discussionBrief,
        });
        return { mode: 'remote', ...(res || {}) };
      }
      throw Object.assign(new Error(`工作流「${fullWf?.label || roomId}」当前无法在本机或远程派发`), { status: 501 });
    },
  });

  async function createDiscussionSession(groupId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return await discussionHandlers.createSession(g, { ...(input || {}), userId });
  }

  function getDiscussionSession(groupId, sessionId, userId) {
    const g = requireGroup(groupId, userId);
    return discussionHandlers.getSession(g, sessionId);
  }

  function updateDiscussionSession(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return discussionHandlers.updateSession(g, sessionId, input || {});
  }

  async function browseDiscussionContext(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return await discussionHandlers.browseContext(g, sessionId, { ...(input || {}), userId });
  }

  async function updateDiscussionContext(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return await discussionHandlers.updateContext(g, sessionId, { ...(input || {}), userId });
  }

  function postDiscussionMessage(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return discussionHandlers.postMessage(g, sessionId, { ...(input || {}), userId });
  }

  function synthesizeDiscussionPlan(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return discussionHandlers.synthesizePlan(g, sessionId, { ...(input || {}), userId });
  }

  function updateDiscussionPlan(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return discussionHandlers.updatePlan(g, sessionId, input || {});
  }

  async function dispatchDiscussionPlan(groupId, sessionId, userId, input = {}) {
    const g = requireGroup(groupId, userId);
    return await discussionHandlers.dispatchPlan(g, sessionId, { ...(input || {}), userId });
  }

  return {
    listGroupsForUser,
    getGroup,
    createGroup,
    updateGroup,
    updateSharedRepo,
    deleteGroup,
    addMember,
    updateMember,
    removeMember,
    attachWorkflow,
    detachWorkflow,
    setWorkflowBlocked,
    updateWorkflowHeartbeat,
    publishArtifact,
    storeUploadedArtifact,
    deleteArtifact,
    getArtifactInternal,
    addArtifactAnnotation,
    requestArtifactRework,
    startLeadSync,
    getLeadSyncSession,
    approveContractAndLaunch,
    createDiscussionSession,
    getDiscussionSession,
    updateDiscussionSession,
    browseDiscussionContext,
    updateDiscussionContext,
    postDiscussionMessage,
    synthesizeDiscussionPlan,
    updateDiscussionPlan,
    dispatchDiscussionPlan,
    startPostWorkMerge,
    getPostWorkMergeDiff,
    applyPostWorkMerge,
    rejectPostWorkMerge,
    syncGroupSnapshot,
    sanitizeGroupForClient,
  };
}
