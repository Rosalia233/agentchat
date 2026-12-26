/**
 * Collab Studio 安全护栏、权限降级与增量事件序号模块（platform-collab-security.js）
 *
 * 保障好友副指挥接入、共享协作组与跨工作流对表时的 4 条底线：
 *   1. 敏感路径黑名单与读取命令拦截
 *   2. 公共流输出密钥/Token 自动脱敏
 *   3. 非机主触发强制降级为工作区沙箱，校验暂停开关与每日额度
 *   4. 房间事件递增序号与增量重放缓冲
 */

import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

const SENSITIVE_SEGMENT_NAMES = new Set([
  '.ssh',
  '.codex',
  '.gemini',
  '.dsh',
  '.gnupg',
  '.aws',
  '.kube',
]);

const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  'secrets.json',
  'accounts.json',
  'credentials.json',
  '.credentials.yaml',
  '.credentials.yml',
  '.web-bot-token',
  '.collab-local-token',
  'platform-session.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.pypirc',
  '.netrc',
]);

const SENSITIVE_EXT_RE = /\.(?:key|pem|p12|pfx|keystore|jks|kdbx)$/i;

/**
 * 判断目标路径是否命中敏感凭证/密钥黑名单。
 */
export function isSensitivePath(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_SEGMENT_NAMES.has(lower)) return true;
  }
  const base = path.posix.basename(normalized).toLowerCase();
  if (!base || base === '.' || base === '..') return false;
  if (ALLOWED_ENV_TEMPLATES.has(base)) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (SENSITIVE_FILE_NAMES.has(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  return false;
}

const SENSITIVE_CMD_PATH_RE = /(?:^|[\s'"`=/\\])(?:\.env(?:\.(?!example\b|sample\b|template\b)[a-z0-9_.-]+)?|\.ssh|\.codex|\.gemini|\.dsh|secrets\.json|accounts\.json|credentials\.json|\.credentials\.ya?ml|\.web-bot-token|\.collab-local-token|platform-session\.json|id_rsa|id_ed25519|[a-z0-9_.-]+\.(?:key|pem|p12|pfx|keystore))(?:$|[\s'"`/\\:;,|&)])/i;

const ENV_DUMP_CMD_RE = /(?:^|[;&|]\s*)(?:env|printenv|set|export\s+-p|gci\s+env:|get-childitem\s+env:|dir\s+env:)\s*(?:$|[;&|])|\$env:[a-z0-9_]+|process\.env\b|os\.environ\b/i;

const OUTSIDE_HOME_VAR_RE = /(?:~\/|~\\|\$HOME\b|\$\{HOME\}|%USERPROFILE%|%APPDATA%|\$env:USERPROFILE|\$env:APPDATA)/i;

/**
 * 严格沙箱下拦截试图读取敏感文件、导出环境变量或跳转用户主目录的命令。
 */
export function isSensitiveReadCommand(command) {
  const s = String(command || '').trim();
  if (!s) return false;
  if (SENSITIVE_CMD_PATH_RE.test(s)) return true;
  if (ENV_DUMP_CMD_RE.test(s)) return true;
  if (OUTSIDE_HOME_VAR_RE.test(s)) return true;
  return false;
}

/**
 * 对公共流文本或工具输出中的常见私钥、API Key 与 Bearer Token 自动打码脱敏。
 */
export function redactSecrets(text) {
  let out = String(text ?? '');
  if (!out) return out;
  out = out.replace(
    /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 _-]*PRIVATE KEY-----/g,
    '[私钥已脱敏]'
  );
  out = out.replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, '[已脱敏]');
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[已脱敏]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[已脱敏]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[已脱敏]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi, 'Bearer [已脱敏]');
  out = out.replace(
    /(\b(?:api[_-]?key|client[_-]?secret|app[_-]?secret|secret|token|password|passwd|access[_-]?key|private[_-]?key|auth[_-]?token)\b\s*[:=]\s*["']?)([^\s"'`,;]{12,})(["']?)/gi,
    '$1[已脱敏]$3'
  );
  return out;
}

/**
 * 判定用户是否为该协作室/工作流的机主。
 */
export function isRoomHost(room, userId) {
  if (!room || !userId) return false;
  const hostId = String(room.hostUserId || room.ownerId || '').trim();
  return Boolean(hostId && hostId === String(userId).trim());
}

/**
 * 查找处于生效状态的副指挥成员记录。
 */
export function findActiveCollaborator(room, userId) {
  if (!room || !userId) return null;
  const uid = String(userId).trim();
  const list = Array.isArray(room.collaborators) ? room.collaborators : [];
  return list.find((c) => c && String(c.userId) === uid && c.status === 'active') || null;
}

export const VALID_PERMISSION_MODES = ['readonly', 'plan', 'workspace', 'full'];

export function normalizePermissionMode(mode, fallback = 'workspace') {
  const m = String(mode || '').trim();
  return VALID_PERMISSION_MODES.includes(m) ? m : fallback;
}

export function resolveCoPermissionMode(room, col) {
  if (VALID_PERMISSION_MODES.includes(col?.permissionMode)) return col.permissionMode;
  return normalizePermissionMode(room?.coDefaultPermissionMode, 'workspace');
}

/**
 * 按触发者身份解析实际生效权限与安全护栏开关：
 * 权限阶梯为 readonly < plan < workspace < full；
 * 默认副指挥上限为「工作区内修改」并开启沙箱；机主可在副指挥权限里单独设为「仅查看 / 规划审阅 / 工作区内 / 完全权限」。
 */
export function resolveEffectivePermissionMode(room, triggeredBy = null) {
  const rawMode = normalizePermissionMode(room?.permissionMode, 'workspace');
  const isCoCommander = Boolean(triggeredBy && triggeredBy.role && triggeredBy.role !== 'owner');
  const isSharedRoom = Boolean(
    Array.isArray(room?.collaborators) && room.collaborators.some((c) => c && c.status !== 'removed')
  );
  if (isCoCommander) {
    const col = findActiveCollaborator(room, triggeredBy?.userId);
    const coPerm = VALID_PERMISSION_MODES[
      Math.min(VALID_PERMISSION_MODES.indexOf(rawMode), VALID_PERMISSION_MODES.indexOf(resolveCoPermissionMode(room, col)))
    ];
    if (coPerm === 'readonly') {
      return {
        permissionMode: 'readonly',
        strictSandbox: true,
        redactOutput: true,
        allowRestart: false,
        allowOutside: false,
        isCoCommander: true,
        coPermissionMode: 'readonly',
      };
    }
    if (coPerm === 'plan') {
      return {
        permissionMode: 'plan',
        strictSandbox: true,
        redactOutput: true,
        allowRestart: false,
        allowOutside: false,
        isCoCommander: true,
        coPermissionMode: 'plan',
      };
    }
    if (coPerm === 'full') {
      return {
        permissionMode: 'full',
        strictSandbox: false,
        redactOutput: true,
        allowRestart: true,
        allowOutside: true,
        isCoCommander: true,
        coPermissionMode: 'full',
        trustedCoCommander: true,
      };
    }
    return {
      permissionMode: 'workspace',
      strictSandbox: true,
      redactOutput: true,
      allowRestart: false,
      allowOutside: false,
      isCoCommander: true,
      coPermissionMode: 'workspace',
    };
  }
  return {
    permissionMode: rawMode,
    strictSandbox: false,
    redactOutput: isSharedRoom,
    allowRestart: rawMode !== 'readonly' && rawMode !== 'plan',
    allowOutside: rawMode === 'full',
    isCoCommander: false,
  };
}

function localDayKey(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 严格解析副指挥每日派活上限（0=不限，最大 500；空值/null/undefined/NaN 回退 fallback）。
 */
export function parseDailyRunLimit(value, fallback = 10) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(500, Math.round(n))) : fallback;
}

/**
 * 校验并扣减副指挥当日派活额度。
 */
export function checkAndConsumeCoCommanderQuota(room, userId, now = Date.now(), { dryRun = false } = {}) {
  if (!room) return { ok: false, error: '协作室不存在' };
  if (room.pauseCoCommanders === true) {
    return { ok: false, error: '机主已暂停接收副指挥派活，请联系机主恢复后再试' };
  }
  const uid = String(userId || '').trim();
  const list = Array.isArray(room.collaborators) ? room.collaborators : [];
  const collab = list.find((c) => c && String(c.userId) === uid);
  if (!collab) {
    return { ok: false, error: '你不是该协作室的副指挥成员' };
  }
  if (collab.status === 'paused') {
    return { ok: false, error: '你在该协作室的派活权限已被机主暂停' };
  }
  if (collab.status !== 'active') {
    return { ok: false, error: '副指挥身份尚未生效' };
  }

  const today = localDayKey(now);
  if (collab.runsDate !== today) {
    if (!dryRun) {
      collab.runsDate = today;
      collab.runsToday = 0;
    }
  }
  const currentUsed = collab.runsDate === today ? (Number(collab.runsToday) || 0) : 0;
  const defaultLimit = parseDailyRunLimit(room.defaultCoCommanderDailyLimit, 10);
  const limit = parseDailyRunLimit(collab.dailyRunLimit, defaultLimit);

  if (limit > 0 && currentUsed >= limit) {
    return {
      ok: false,
      error: `今日副指挥派活次数已达上限（${currentUsed}/${limit} 轮），请联系机主调高限额或明日再试`,
      used: currentUsed,
      limit,
      remaining: 0,
    };
  }

  const nextUsed = dryRun ? currentUsed : currentUsed + 1;
  if (!dryRun) {
    collab.runsDate = today;
    collab.runsToday = nextUsed;
    collab.lastRunAt = now;
  }
  return {
    ok: true,
    used: nextUsed,
    limit,
    remaining: limit > 0 ? Math.max(0, limit - nextUsed) : null,
  };
}

export function resolveCoWorkspaceUploadAllowed(room, col = null) {
  if (typeof col?.allowWorkspaceUpload === 'boolean') return col.allowWorkspaceUpload;
  return room?.allowCoWorkspaceUpload === true;
}

export function resolveCoWorkspaceReadAllowed(room, col = null) {
  if (typeof col?.allowWorkspaceRead === 'boolean') return col.allowWorkspaceRead;
  return room?.allowCoWorkspaceRead === true;
}

function authorizeWorkspaceActor(room, userId, { isHost = false, viaGroupAuthorized = false } = {}) {
  if (!room) {
    return { allowed: false, status: 404, code: 'ROOM_NOT_FOUND', error: '协作室不存在' };
  }
  const roomPerm = normalizePermissionMode(room.permissionMode, 'workspace');
  if (isHost || isRoomHost(room, userId)) {
    return { allowed: true, role: 'owner', permissionMode: roomPerm, collaborator: null, isOwner: true };
  }
  if (room.pauseCoCommanders === true) {
    return { allowed: false, status: 403, code: 'CO_PAUSED', error: '机主已暂停接收副指挥操作，请联系机主恢复后再试' };
  }
  const uid = String(userId || '').trim();
  const list = Array.isArray(room.collaborators) ? room.collaborators : [];
  const rawCol = list.find((c) => c && String(c.userId) === uid) || null;
  if (rawCol) {
    if (rawCol.status === 'paused') {
      return { allowed: false, status: 403, code: 'COLLABORATOR_PAUSED', error: '你的副指挥权限已被机主暂停' };
    }
    if (rawCol.status !== 'active') {
      return { allowed: false, status: 403, code: 'NOT_COLLABORATOR', error: '副指挥身份尚未生效或已被移除' };
    }
  } else if (!viaGroupAuthorized) {
    return { allowed: false, status: 403, code: 'NOT_COLLABORATOR', error: '你不是该协作室的生效副指挥成员' };
  }

  const eff = resolveEffectivePermissionMode(room, { userId: uid, role: 'co-commander' });
  return {
    allowed: true,
    role: 'co-commander',
    permissionMode: eff.permissionMode,
    collaborator: rawCol,
    isOwner: false,
  };
}

/**
 * 权威校验指定用户是否被允许向协作室工作区上传文件。
 * 机主端必须独立调用此校验，不得仅信任中继侧预检结果。
 */
export function canCoCommanderUploadToWorkspace(room, userId, opts = {}) {
  const base = authorizeWorkspaceActor(room, userId, opts);
  if (!base.allowed) return base;
  if (base.permissionMode === 'readonly') {
    return {
      allowed: false,
      status: 403,
      code: 'READONLY_FORBIDDEN',
      error: base.isOwner
        ? '当前协作室处于「仅查看」模式，禁止向工作区写入文件'
        : '当前权限为「仅查看」，禁止向工作区上传写入文件',
    };
  }
  if (!base.isOwner && !resolveCoWorkspaceUploadAllowed(room, base.collaborator)) {
    return { allowed: false, status: 403, code: 'UPLOAD_NOT_AUTHORIZED', error: '机主尚未开启「允许副指挥上传文件到工作区」授权' };
  }
  return {
    allowed: true,
    role: base.role,
    permissionMode: base.permissionMode,
    collaborator: base.collaborator,
  };
}

/**
 * 权威校验指定用户是否被允许浏览与读取协作室工作区文件。
 * 机主（含机主本人手机端）始终允许读取；副指挥需经机主显式授权且未暂停/移除。
 */
export function canCoCommanderReadWorkspace(room, userId, opts = {}) {
  const base = authorizeWorkspaceActor(room, userId, opts);
  if (!base.allowed) return base;
  if (!base.isOwner && !resolveCoWorkspaceReadAllowed(room, base.collaborator)) {
    return { allowed: false, status: 403, code: 'READ_NOT_AUTHORIZED', error: '机主尚未开启「允许副指挥读取工作区文件」授权' };
  }
  return {
    allowed: true,
    role: base.role,
    permissionMode: base.permissionMode,
    collaborator: base.collaborator,
  };
}

const FORBIDDEN_WORKSPACE_UPLOAD_SEGMENTS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.collab-worktrees',
  '.collab-scratch',
  '.collab-attachments',
  '.gitmodules',
  '.gitconfig',
]);

export function isForbiddenWorkspaceSegment(seg) {
  return FORBIDDEN_WORKSPACE_UPLOAD_SEGMENTS.has(String(seg || '').trim().toLowerCase());
}

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const INVALID_SEGMENT_CHAR_RE = /[<>:"|?*\x00-\x1f\x7f]/;

function isInsideRealDir(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return Boolean(rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)));
}

function checkRawAbsoluteOrControl(val) {
  if (!val) return null;
  if (/[\x00-\x1f\x7f]/.test(val)) {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: '文件路径包含非法控制字符' };
  }
  if (/^(?:[A-Za-z]:|\/|\\|~|\$)/.test(val)) {
    return { ok: false, status: 400, code: 'PATH_TRAVERSAL', error: '禁止使用绝对路径或工作区外路径' };
  }
  return null;
}

/**
 * 校验工作区子目录浏览相对路径，拒绝穿越、绝对路径、受保护目录与敏感路径。
 */
export function validateWorkspaceBrowseDir(dirPath = '') {
  const raw = String(dirPath || '').trim();
  if (!raw || raw === '.') {
    return { ok: true, dirSegments: [], relDir: '' };
  }
  const bad = checkRawAbsoluteOrControl(raw);
  if (bad) return bad;

  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized === '.') {
    return { ok: true, dirSegments: [], relDir: '' };
  }
  if (normalized.length > 240) {
    return { ok: false, status: 400, code: 'PATH_TOO_LONG', error: '目标目录相对路径过长（最多 240 字符）' };
  }

  const rawSegments = normalized.split('/');
  const dirSegments = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, status: 400, code: 'PATH_TRAVERSAL', error: '路径包含非法穿越段（. 或 ..），已拦截' };
    }
    if (seg.length > 120) {
      return { ok: false, status: 400, code: 'SEGMENT_TOO_LONG', error: '单级目录名超过 120 字符' };
    }
    if (INVALID_SEGMENT_CHAR_RE.test(seg) || /[. ]$/.test(seg)) {
      return { ok: false, status: 400, code: 'INVALID_PATH', error: `路径包含非法字符或非法结尾：${seg}` };
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      return { ok: false, status: 400, code: 'INVALID_PATH', error: `禁止访问系统保留名称：${seg}` };
    }
    if (isForbiddenWorkspaceSegment(seg)) {
      return { ok: false, status: 403, code: 'FORBIDDEN_PATH', error: `安全拦截：禁止浏览受保护目录（${seg}）` };
    }
    if (isSensitivePath(seg)) {
      return { ok: false, status: 403, code: 'SENSITIVE_PATH', error: `安全拦截：禁止访问敏感凭证目录（${seg}）` };
    }
    dirSegments.push(seg);
  }
  if (dirSegments.length > 12) {
    return { ok: false, status: 400, code: 'PATH_TOO_DEEP', error: '目标目录层级过深（最多 12 级）' };
  }

  const relDir = dirSegments.join('/');
  if (isSensitivePath(relDir)) {
    return { ok: false, status: 403, code: 'SENSITIVE_PATH', error: `安全拦截：禁止访问敏感路径（${relDir}）` };
  }
  return { ok: true, dirSegments, relDir };
}

function resolveRealWorkspaceRoot(workspaceDir) {
  const ws = String(workspaceDir || '').trim();
  if (!ws || !fs.existsSync(ws)) {
    return { ok: false, status: 400, code: 'NO_WORKSPACE', error: '该协作室未绑定有效的本地工作区目录' };
  }
  try {
    const wsStat = fs.statSync(ws);
    if (!wsStat.isDirectory()) {
      return { ok: false, status: 400, code: 'NO_WORKSPACE', error: '工作区路径不是有效目录' };
    }
    return { ok: true, workspaceReal: fs.realpathSync(ws) };
  } catch {
    return { ok: false, status: 400, code: 'NO_WORKSPACE', error: '无法解析本地工作区目录' };
  }
}

function walkSafeExistingDirs(workspaceReal, dirSegments, { notFoundCode = 'DIR_NOT_FOUND', notFoundError = '目标路径不存在', symlinkAction = '' } = {}) {
  let curDir = workspaceReal;
  for (const seg of dirSegments) {
    curDir = path.join(curDir, seg);
    let st;
    try {
      st = fs.lstatSync(curDir);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: false, status: 404, code: notFoundCode, error: notFoundError };
      }
      return { ok: false, status: 500, code: 'FS_ERROR', error: `检查目标目录失败：${err?.message || '未知错误'}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: `安全拦截：禁止穿过符号链接目录（${seg}）${symlinkAction}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, status: 400, code: 'NOT_A_DIR', error: `目标父路径不是目录：${seg}` };
    }
    let segReal;
    try {
      segReal = fs.realpathSync(curDir);
    } catch {
      return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: '无法解析目标目录真实路径' };
    }
    if (!isInsideRealDir(workspaceReal, segReal)) {
      return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: '安全拦截：目标目录真实路径逃逸出工作区' };
    }
  }
  return { ok: true, dirAbs: curDir };
}

/**
 * 解析并安全校验工作区待浏览目录（拒绝不存在、符号链接与逃逸出工作区边界）。
 */
export function resolveSafeWorkspaceBrowseDir(workspaceDir, dirPath = '') {
  const rootRes = resolveRealWorkspaceRoot(workspaceDir);
  if (!rootRes.ok) return rootRes;
  const { workspaceReal } = rootRes;

  const check = validateWorkspaceBrowseDir(dirPath);
  if (!check.ok) return check;

  const walked = walkSafeExistingDirs(workspaceReal, check.dirSegments, {
    notFoundCode: 'DIR_NOT_FOUND',
    notFoundError: `工作区目录不存在：${check.relDir}`,
  });
  if (!walked.ok) return walked;

  return {
    ok: true,
    workspaceReal,
    targetAbs: walked.dirAbs,
    relDir: check.relDir,
    dirSegments: check.dirSegments,
  };
}

/**
 * 解析并安全校验工作区待读取/下载的文件路径（防穿越、防符号链接逃逸、防敏感凭证）。
 */
export function resolveSafeWorkspaceReadTarget(workspaceDir, { relPath = '' } = {}) {
  const rootRes = resolveRealWorkspaceRoot(workspaceDir);
  if (!rootRes.ok) return rootRes;
  const { workspaceReal } = rootRes;

  const pathCheck = validateWorkspaceUploadRelPath({ relPath });
  if (!pathCheck.ok) return pathCheck;

  const walked = walkSafeExistingDirs(workspaceReal, pathCheck.dirSegments, {
    notFoundCode: 'FILE_NOT_FOUND',
    notFoundError: `工作区文件不存在：${pathCheck.relPath}`,
    symlinkAction: '读取文件',
  });
  if (!walked.ok) return walked;

  const targetAbs = path.join(walked.dirAbs, pathCheck.fileName);
  const relCheck = path.relative(workspaceReal, targetAbs);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, status: 403, code: 'PATH_TRAVERSAL', error: '安全拦截：目标路径越出工作区边界' };
  }

  let targetStat;
  try {
    targetStat = fs.lstatSync(targetAbs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, status: 404, code: 'FILE_NOT_FOUND', error: `工作区文件不存在：${pathCheck.relPath}` };
    }
    return { ok: false, status: 500, code: 'FS_ERROR', error: `检查目标文件失败：${err?.message || '未知错误'}` };
  }
  if (targetStat.isSymbolicLink()) {
    return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: '安全拦截：禁止读取符号链接指向的文件' };
  }
  if (targetStat.isDirectory()) {
    return { ok: false, status: 400, code: 'TARGET_IS_DIR', error: `目标路径是目录而非文件：${pathCheck.relPath}` };
  }
  if (!targetStat.isFile()) {
    return { ok: false, status: 400, code: 'NOT_A_FILE', error: `目标路径不是普通文件：${pathCheck.relPath}` };
  }

  let targetReal;
  try {
    targetReal = fs.realpathSync(targetAbs);
  } catch {
    return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: '无法解析目标文件真实路径' };
  }
  if (!isInsideRealDir(workspaceReal, targetReal)) {
    return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: '安全拦截：目标文件真实路径逃逸出工作区' };
  }
  if (isSensitivePath(targetAbs) || isSensitivePath(pathCheck.relPath)) {
    return { ok: false, status: 403, code: 'SENSITIVE_PATH', error: `安全拦截：禁止读取敏感凭证/密钥文件（${pathCheck.relPath}）` };
  }

  return {
    ok: true,
    workspaceReal,
    targetAbs,
    relPath: pathCheck.relPath,
    fileName: pathCheck.fileName,
    dirSegments: pathCheck.dirSegments,
    stat: targetStat,
  };
}

/**
 * 纯路径字符串层的安全校验（中继预检与机主落盘共用）：
 * 拒绝路径穿越、绝对路径、盘符/UNC、Windows 保留名、敏感凭证路径与 .git 等受保护目录。
 */
export function validateWorkspaceUploadRelPath({ targetDir = '', fileName = '', relPath = '' } = {}) {
  const rawRel = String(relPath || '').trim();
  const rawDir = String(targetDir || '').trim();
  const rawName = String(fileName || '').trim();

  for (const candidate of [rawRel, rawDir, rawName]) {
    const bad = checkRawAbsoluteOrControl(candidate);
    if (bad) return bad;
  }

  let combined = '';
  if (rawRel) {
    combined = rawRel.replace(/\\/g, '/');
  } else {
    if (!rawName) {
      return { ok: false, status: 400, code: 'MISSING_FILENAME', error: '请提供要上传的文件名' };
    }
    if (/[\\/]/.test(rawName)) {
      return { ok: false, status: 400, code: 'INVALID_FILENAME', error: '文件名不能包含路径分隔符' };
    }
    const cleanDir = rawDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    combined = cleanDir ? `${cleanDir}/${rawName}` : rawName;
  }

  if (combined.length > 240) {
    return { ok: false, status: 400, code: 'PATH_TOO_LONG', error: '目标相对路径过长（最多 240 字符）' };
  }

  const rawSegments = combined.split('/');
  const segments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === '') {
      if (i === rawSegments.length - 1) {
        return { ok: false, status: 400, code: 'MISSING_FILENAME', error: '目标路径必须指向具体文件而非目录' };
      }
      continue;
    }
    if (seg === '.' || seg === '..') {
      return { ok: false, status: 400, code: 'PATH_TRAVERSAL', error: '路径包含非法穿越段（. 或 ..），已拦截' };
    }
    if (seg.length > 120) {
      return { ok: false, status: 400, code: 'SEGMENT_TOO_LONG', error: '单级目录或文件名超过 120 字符' };
    }
    if (INVALID_SEGMENT_CHAR_RE.test(seg) || /[. ]$/.test(seg)) {
      return { ok: false, status: 400, code: 'INVALID_PATH', error: `路径包含非法字符或非法结尾：${seg}` };
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      return { ok: false, status: 400, code: 'INVALID_PATH', error: `禁止使用系统保留文件名：${seg}` };
    }
    const lower = seg.toLowerCase();
    if (FORBIDDEN_WORKSPACE_UPLOAD_SEGMENTS.has(lower)) {
      return { ok: false, status: 403, code: 'FORBIDDEN_PATH', error: `安全拦截：禁止向受保护路径（${seg}）上传文件` };
    }
    segments.push(seg);
  }

  if (!segments.length) {
    return { ok: false, status: 400, code: 'MISSING_FILENAME', error: '请提供有效的文件名或相对路径' };
  }
  if (segments.length > 12) {
    return { ok: false, status: 400, code: 'PATH_TOO_DEEP', error: '目标目录层级过深（最多 12 级）' };
  }

  const normalizedRel = segments.join('/');
  if (isSensitivePath(normalizedRel)) {
    return { ok: false, status: 403, code: 'SENSITIVE_PATH', error: `安全拦截：禁止上传敏感凭证/密钥文件（${normalizedRel}）` };
  }

  return {
    ok: true,
    relPath: normalizedRel,
    segments,
    dirSegments: segments.slice(0, -1),
    fileName: segments[segments.length - 1],
  };
}

/**
 * 机主端落盘前的文件系统级安全解析：
 * 校验工作区存在性、逐级祖先符号链接/目录联接逃逸、目标符号链接、同名目录与覆盖保护。
 */
export function resolveSafeWorkspaceUploadTarget(workspaceDir, { targetDir = '', fileName = '', relPath = '', overwrite = false } = {}) {
  const ws = String(workspaceDir || '').trim();
  if (!ws || !fs.existsSync(ws)) {
    return { ok: false, status: 400, code: 'NO_WORKSPACE', error: '该协作室未绑定有效的本地工作区目录' };
  }
  let workspaceReal;
  try {
    const wsStat = fs.statSync(ws);
    if (!wsStat.isDirectory()) {
      return { ok: false, status: 400, code: 'NO_WORKSPACE', error: '工作区路径不是有效目录' };
    }
    workspaceReal = fs.realpathSync(ws);
  } catch {
    return { ok: false, status: 400, code: 'NO_WORKSPACE', error: '无法解析本地工作区目录' };
  }

  const pathCheck = validateWorkspaceUploadRelPath({ targetDir, fileName, relPath });
  if (!pathCheck.ok) return pathCheck;

  let curDir = workspaceReal;
  for (const seg of pathCheck.dirSegments) {
    curDir = path.join(curDir, seg);
    let st = null;
    try {
      st = fs.lstatSync(curDir);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, status: 500, code: 'FS_ERROR', error: `检查目标目录失败：${err.message}` };
      }
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: `安全拦截：禁止穿过符号链接目录（${seg}）上传文件` };
      }
      if (!st.isDirectory()) {
        return { ok: false, status: 409, code: 'PARENT_NOT_DIR', error: `目标父路径已被非目录文件占用（${seg}）` };
      }
      let segReal;
      try {
        segReal = fs.realpathSync(curDir);
      } catch {
        return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: '无法解析目标目录真实路径' };
      }
      if (!isInsideRealDir(workspaceReal, segReal)) {
        return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: '安全拦截：目标目录真实路径逃逸出工作区' };
      }
    }
  }

  const parentDir = path.join(workspaceReal, ...pathCheck.dirSegments);
  const targetAbs = path.join(parentDir, pathCheck.fileName);
  const relCheck = path.relative(workspaceReal, targetAbs);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, status: 403, code: 'PATH_TRAVERSAL', error: '安全拦截：目标路径越出工作区边界' };
  }

  let existed = false;
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(targetAbs);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, status: 500, code: 'FS_ERROR', error: `检查目标文件失败：${err.message}` };
    }
  }
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: '安全拦截：禁止向符号链接路径写入或覆盖文件' };
    }
    if (targetStat.isDirectory()) {
      return { ok: false, status: 409, code: 'TARGET_IS_DIR', error: `目标路径已存在同名目录：${pathCheck.relPath}` };
    }
    if (!overwrite) {
      return { ok: false, status: 409, code: 'FILE_EXISTS', error: `工作区已存在同名文件（${pathCheck.relPath}），请开启覆盖选项或更换文件名` };
    }
    try {
      const targetReal = fs.realpathSync(targetAbs);
      if (!isInsideRealDir(workspaceReal, targetReal)) {
        return { ok: false, status: 403, code: 'SYMLINK_ESCAPE', error: '安全拦截：目标文件真实路径逃逸出工作区' };
      }
    } catch {
      return { ok: false, status: 403, code: 'SYMLINK_FORBIDDEN', error: '无法校验已有目标文件真实路径' };
    }
    existed = true;
  }

  return {
    ok: true,
    workspaceReal,
    parentDir,
    targetAbs,
    relPath: pathCheck.relPath,
    fileName: pathCheck.fileName,
    dirSegments: pathCheck.dirSegments,
    existed,
  };
}

/**
 * 为每个协作室维护单调递增事件序号与最近事件缓冲，支持断线按 afterSeq 增量补齐。
 */
export function createRoomEventSequencer(maxHistory = 200) {
  const limit = Math.max(20, Number(maxHistory) || 200);
  const streams = new Map(); // roomId -> { seq: number, events: Array }

  function ensureStream(roomId) {
    const key = String(roomId || '');
    let st = streams.get(key);
    if (!st) {
      st = { seq: 0, events: [], sizes: [], bytes: 0 };
      streams.set(key, st);
    }
    return st;
  }

  return {
    next(roomId, event, payload) {
      const st = ensureStream(roomId);
      st.seq += 1;
      const item = {
        seq: st.seq,
        event: String(event || 'message'),
        payload: payload && typeof payload === 'object' && !Array.isArray(payload)
          ? { ...payload, seq: st.seq }
          : payload,
        at: Date.now(),
      };
      const cost = Buffer.byteLength(JSON.stringify(item));
      st.events.push(item);
      st.sizes.push(cost);
      st.bytes += cost;
      while (st.events.length > limit || (st.bytes > 2 * 1024 * 1024 && st.events.length > 1)) {
        st.events.shift();
        st.bytes -= st.sizes.shift();
      }
      return item;
    },
    since(roomId, afterSeq = 0) {
      const st = streams.get(String(roomId || ''));
      if (!st) return [];
      const floor = Math.max(0, Number(afterSeq) || 0);
      return st.events.filter((e) => e.seq > floor);
    },
    latestSeq(roomId) {
      return streams.get(String(roomId || ''))?.seq || 0;
    },
    clear(roomId) {
      streams.delete(String(roomId || ''));
    },
  };
}
