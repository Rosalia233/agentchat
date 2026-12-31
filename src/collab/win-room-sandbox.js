/**
 * Windows OS-level per-room filesystem isolation via Guard-SID Explicit DENY ACLs + Restricted Tokens.
 *
 * For creative ComfyUI Collab rooms (`room.comfyStudioEnabled === true`), each room receives a
 * deterministic synthetic Guard SID `S-1-5-21-<u32_0>-<u32_1>-<u32_2>-<u32_3>` derived from its roomId:
 *   1. `lockCreativeRoomWorkspace(roomId, wsDir)` strips broad groups (Everyone, Users,
 *      Authenticated Users, Interactive, Restricted, ALL APPLICATION PACKAGES) + stale synthetic SIDs
 *      from `wsDir`, keeps owner/SYSTEM/Administrators `FullControl`, and attaches an explicit
 *      `DENY FullControl (OI|CI)` ACE for `<guardSid(roomId)>`. Because normal processes (Node, ComfyUI,
 *      Explorer, and this room's own CLIs) never carry `<guardSid(roomId)>`, they retain normal access.
 *   2. `wrapSpawnForCreativeRoom(...)` runs CLI harnesses & `run_command` children under a Windows
 *      Restricted Token containing `CurrentUser`, well-known logon/user SIDs, and `GuardSid(peer)`
 *      for every OTHER creative room (`denyRoomIds`) + a sentinel guard SID. CLIs keep full read/exec
 *      access to user home auth configs (`%USERPROFILE%\.gemini`/`.claude`/`.codex`) and their own
 *      room workspace, while the Windows kernel immediately denies access (`EPERM`/`ERROR_ACCESS_DENIED`)
 *      whenever Room A attempts to touch Room B's `.api.json`, `.summary.json`, or `outputs/`.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CS_PATH = path.join(__dirname, 'win-room-sandbox.cs');
const DEFAULT_CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

export function deriveRoomSidString(roomId = '') {
  const buf = crypto.createHash('sha256').update(`AgentChat.ComfyRoom.Guard.v2:${String(roomId || '')}`).digest();
  return `S-1-5-21-${buf.readUInt32LE(0)}-${buf.readUInt32LE(4)}-${buf.readUInt32LE(8)}-${buf.readUInt32LE(12)}`;
}

export const deriveRoomGuardSidString = deriveRoomSidString;

function isProtectedNonLockableDir(dirPath) {
  const resolved = path.resolve(String(dirPath || '').trim());
  if (!resolved) return true;
  const parsed = path.parse(resolved);
  if (resolved.toLowerCase() === parsed.root.toLowerCase()) return true;
  const norm = resolved.toLowerCase();
  const home = path.resolve(os.homedir()).toLowerCase();
  const sysTmp = path.resolve(os.tmpdir()).toLowerCase();
  const userRoot = (process.env.SystemDrive ? `${process.env.SystemDrive}\\users` : 'c:\\users').toLowerCase();
  if (norm === home || norm === sysTmp || norm === userRoot) return true;
  if (/^[a-z]:\\(?:windows|program files|program files \(x86\)|programdata)(?:\\|$)/i.test(norm)) return true;
  return false;
}

export function createWinRoomSandbox({
  dataDir = '',
  csSourcePath = DEFAULT_CS_PATH,
  cscPath = DEFAULT_CSC_PATH,
  validateWorkspacePath = null,
} = {}) {
  const isWin = process.platform === 'win32';
  const lockedCache = new Map(); // canonicalWsDir -> { roomId, sid, lockedAt }
  let compiledExePath = '';
  let compiledSourceHash = '';

  function ensureHelperExe() {
    if (!isWin) return '';
    if (!fs.existsSync(csSourcePath)) {
      throw new Error(`安全沙箱源码缺失：${csSourcePath}`);
    }
    const csBuf = fs.readFileSync(csSourcePath);
    const hash8 = crypto.createHash('sha256').update(csBuf).digest('hex').slice(0, 12);
    if (compiledExePath && compiledSourceHash === hash8 && fs.existsSync(compiledExePath)) {
      return compiledExePath;
    }
    if (!fs.existsSync(cscPath)) {
      throw new Error(`本机缺少 .NET Framework 编译器 (${cscPath})，无法启用 Windows 创作室沙箱隔离`);
    }
    const binDir = dataDir ? path.join(dataDir, 'collab', 'bin') : path.join(os.tmpdir(), 'agentchat-collab-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const outExe = path.join(binDir, `win-room-sandbox-${hash8}.exe`);
    if (!fs.existsSync(outExe)) {
      const tmpExe = `${outExe}.${process.pid}.tmp.exe`;
      // Packaged Electron apps store win-room-sandbox.cs inside app.asar, which native csc.exe cannot read directly.
      // Always materialize csBuf to a real temp .cs file on disk before invoking csc.exe.
      const tmpCs = path.join(binDir, `win-room-sandbox-${hash8}.${process.pid}.tmp.cs`);
      try {
        fs.writeFileSync(tmpCs, csBuf);
        execFileSync(cscPath, ['/nologo', '/optimize', `/out:${tmpExe}`, tmpCs], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 30_000,
        });
        try {
          fs.renameSync(tmpExe, outExe);
        } catch (renErr) {
          if (!fs.existsSync(outExe)) throw renErr;
          try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch {}
        }
      } catch (err) {
        try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch {}
        throw new Error(`编译创作室沙箱执行器失败：${err?.stderr || err?.message || err}`);
      } finally {
        try { if (fs.existsSync(tmpCs)) fs.unlinkSync(tmpCs); } catch {}
      }
    }
    compiledExePath = outExe;
    compiledSourceHash = hash8;
    return outExe;
  }

  function validateLockTarget(workspaceDir) {
    const raw = String(workspaceDir || '').trim();
    if (!raw) throw new Error('创作室工作区路径为空，拒绝配置沙箱 ACL');
    if (typeof validateWorkspacePath === 'function') {
      const res = validateWorkspacePath(raw);
      if (!res.ok) throw new Error(res.error || '创作室工作区路径校验未通过');
    }
    const resolved = path.resolve(raw);
    if (isProtectedNonLockableDir(resolved)) {
      throw new Error(`安全限制：禁止对系统目录或用户主目录（${resolved}）修改 NTFS ACL`);
    }
    return resolved;
  }

  function ensureRoomTmpDir(wsResolved) {
    const tmpDir = path.join(wsResolved, '.collab-room-tmp');
    try {
      if (fs.existsSync(tmpDir)) {
        const lst = fs.lstatSync(tmpDir);
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          throw new Error(`工作区临时目录存在非目录或符号链接风险：${tmpDir}`);
        }
      } else {
        fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      }
    } catch (err) {
      throw new Error(`准备创作室隔离临时目录失败：${err?.message || err}`);
    }
    return tmpDir;
  }

  function lockCreativeRoomWorkspace(roomId, workspaceDir, { force = false, checkOnly = false } = {}) {
    const cleanRoomId = String(roomId || '').trim();
    if (!cleanRoomId) throw new Error('roomId 不能为空');
    const wsResolved = validateLockTarget(workspaceDir);
    if (!fs.existsSync(wsResolved)) {
      if (checkOnly) throw new Error('其他创作室的工作区无法访问，请先检查该房间的目录设置。');
      fs.mkdirSync(wsResolved, { recursive: true, mode: 0o700 });
    }
    const st = fs.lstatSync(wsResolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`安全限制：创作室工作区不能是符号链接或文件：${wsResolved}`);
    }
    const realWs = fs.realpathSync(wsResolved);
    if (isProtectedNonLockableDir(realWs)) throw new Error('不能将系统目录或用户主目录设为创作室工作区');
    if (!isWin) {
      const tmpDir = ensureRoomTmpDir(realWs);
      try { fs.chmodSync(realWs, 0o700); } catch {}
      try { fs.chmodSync(tmpDir, 0o700); } catch {}
      return { ok: true, sid: deriveRoomSidString(cleanRoomId), workspaceDir: realWs, tmpDir, platform: process.platform };
    }

    const cacheKey = realWs.toLowerCase();
    const cached = lockedCache.get(cacheKey);
    if (!force && cached && cached.roomId === cleanRoomId && cached.ino === st.ino && cached.dev === st.dev) {
      return { ok: true, sid: cached.sid, workspaceDir: realWs, tmpDir: checkOnly ? null : ensureRoomTmpDir(realWs), cached: true };
    }
    lockedCache.delete(cacheKey);
    const sid = deriveRoomSidString(cleanRoomId);
    try {
      const exe = ensureHelperExe();
      const stdout = execFileSync(exe, [checkOnly ? '--check' : '--lock', cleanRoomId, realWs], {
        windowsHide: true, encoding: 'utf8', timeout: 5000,
      });
      if (String(stdout || '').trim() !== sid) throw new Error('无效的创作室标识');
    } catch (err) {
      if (checkOnly) throw new Error('其他创作室的目录隔离未就绪，请先为该房间绑定独立空文件夹。');
      if (String(err?.stderr || '').includes('ERR_WORKSPACE_NOT_EMPTY')) {
        throw new Error('此目录已有文件，未修改权限。请在协作室设置中选择新的空文件夹，不要选择 ComfyUI 安装目录。');
      }
      throw new Error('无法确认创作室目录隔离，请检查文件夹权限及 Windows 沙箱工具后重试。');
    }
    const tmpDir = checkOnly ? null : ensureRoomTmpDir(realWs);
    lockedCache.set(cacheKey, { roomId: cleanRoomId, sid, ino: st.ino, dev: st.dev });
    return { ok: true, sid, workspaceDir: realWs, tmpDir, cached: false };
  }

  function wrapSpawnForCreativeRoom({
    roomId = '',
    workspaceDir = '',
    denyRoomIds = [],
    bin = '',
    args = [],
    env = process.env,
    verbatim = false,
  } = {}) {
    const cleanSelfId = String(roomId || '').trim();
    const lockInfo = lockCreativeRoomWorkspace(cleanSelfId, workspaceDir);
    const nextEnv = { ...(env || process.env) };
    if (lockInfo.tmpDir) {
      nextEnv.TEMP = lockInfo.tmpDir;
      nextEnv.TMP = lockInfo.tmpDir;
      nextEnv.TMPDIR = lockInfo.tmpDir;
    }
    if (!isWin) {
      return {
        bin,
        args: Array.isArray(args) ? [...args] : [],
        env: nextEnv,
        cwd: lockInfo.workspaceDir,
        verbatim: Boolean(verbatim),
        sid: lockInfo.sid,
      };
    }

    const exe = ensureHelperExe();
    const peerDenyIds = [];
    const seenPeers = new Set();
    for (const rawPeer of Array.isArray(denyRoomIds) ? denyRoomIds : []) {
      const pid = String(rawPeer || '').trim();
      if (!pid || pid === cleanSelfId || seenPeers.has(pid)) continue;
      seenPeers.add(pid);
      peerDenyIds.push(pid);
    }
    const denyFlags = peerDenyIds.flatMap((pid) => ['--deny-room', pid]);
    const runArgs = [
      '--run',
      cleanSelfId,
      lockInfo.workspaceDir,
      ...denyFlags,
      ...(verbatim ? ['--verbatim'] : []),
      '--',
      String(bin || ''),
      ...(Array.isArray(args) ? args.map((x) => String(x ?? '')) : []),
    ];
    return {
      bin: exe,
      args: runArgs,
      env: nextEnv,
      cwd: lockInfo.workspaceDir,
      verbatim: false,
      sid: lockInfo.sid,
      sandboxed: true,
    };
  }

  return {
    deriveRoomSidString,
    deriveRoomGuardSidString,
    lockCreativeRoomWorkspace,
    wrapSpawnForCreativeRoom,
    ensureHelperExe,
  };
}
