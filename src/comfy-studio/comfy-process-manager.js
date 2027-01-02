/**
 * Local ComfyUI Process Lifecycle & Idle Manager (`src/comfy-studio/comfy-process-manager.js`).
 *
 * Security & Reliability Guarantees (Dragon Mom Stage 1 P0):
 * - Windows Named Job Object WITHOUT `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so reloading `:3323`
 *   cleanly hands off and re-adopts the managed ComfyUI process via `managed-comfy.json`.
 * - Cross-process file lock (`managed-comfy.lock`) serializes start/stop races.
 * - Multi-factor ownership verification (PID + process CreationTime + image path + port listener + `/queue` idle)
 *   before any stop; never force-kills on idle timeout and refuses to stop externally-started ComfyUI.
 * - Strictly loopback (`127.0.0.1` / `localhost` / `::1`) bind and shell-free argv launch.
 */

import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readExtraModelPathsBaseDirs,
  resolvePrimaryModelsRoot,
  validateComfyUrl,
} from './comfy-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CS_PATH = path.join(__dirname, 'win-comfy-job.cs');
const DEFAULT_CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const SAFE_PYTHON_BIN_RE = /^(?:python(?:3(?:\.\d+)?)?)(?:\.exe)?$/i;
const LOCK_STALE_MS = 180_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function canonicalCmp(p = '') {
  const raw = String(p || '').trim();
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPidAliveRaw(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function readLogTail(logPath, maxLines = 25) {
  try {
    if (!logPath) return [];
    const st = await fs.promises.stat(logPath);
    const readSize = Math.min(st.size, 32 * 1024);
    if (readSize <= 0) return [];
    const fd = await fs.promises.open(logPath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      await fd.read(buf, 0, readSize, st.size - readSize);
      return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).slice(-maxLines);
    } finally {
      await fd.close();
    }
  } catch {
    return [];
  }
}

export function validateExplicitPythonPath(rawPath = '', { platform = process.platform } = {}) {
  const raw = String(rawPath || '').trim();
  if (!raw) return { ok: true, value: '' };
  if (/[\0\r\n<>|;&$`]/.test(raw) || raw.startsWith('\\\\')) {
    return { ok: false, error: 'Python 路径包含非法字符或不支持的网络共享路径' };
  }
  if (!path.isAbsolute(raw)) {
    return { ok: false, error: 'Python 路径必须是完整的绝对路径' };
  }
  const resolved = path.resolve(raw);
  const base = path.basename(resolved);
  if (!SAFE_PYTHON_BIN_RE.test(base)) {
    return { ok: false, error: '安全限制：可执行文件名必须为 python / python3 / python.exe' };
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `指定的 Python 不存在：${resolved}` };
  }
  try {
    const lst = fs.lstatSync(resolved);
    if (platform === 'win32' && lst.isSymbolicLink()) {
      return { ok: false, error: '安全限制：Windows 下不允许将符号链接指向 Python 可执行文件' };
    }
    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      return { ok: false, error: `指定路径不是常规可执行文件：${resolved}` };
    }
  } catch (err) {
    return { ok: false, error: err?.message || 'Python 路径不可访问' };
  }
  return { ok: true, value: resolved };
}

export function detectComfyPython(comfyDir = '', configuredPath = '', { platform = process.platform } = {}) {
  const cleanConfigured = String(configuredPath || '').trim();
  if (cleanConfigured) {
    return validateExplicitPythonPath(cleanConfigured, { platform });
  }

  const baseDir = String(comfyDir || '').trim() ? path.resolve(String(comfyDir).trim()) : '';
  const candidates = [];
  if (platform === 'win32') {
    if (baseDir) {
      candidates.push(
        path.join(baseDir, 'python_embeded', 'python.exe'),
        path.join(baseDir, 'python_embedded', 'python.exe'),
        path.join(path.dirname(baseDir), 'python_embeded', 'python.exe'),
        path.join(path.dirname(baseDir), 'python_embedded', 'python.exe'),
        path.join(baseDir, '.venv', 'Scripts', 'python.exe'),
        path.join(baseDir, 'venv', 'Scripts', 'python.exe'),
      );
    }
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      'D:\\Program Files\\Python311\\python.exe',
      'C:\\Python311\\python.exe',
      'C:\\Program Files\\Python311\\python.exe',
      'D:\\Program Files\\Python312\\python.exe',
      'C:\\Python312\\python.exe',
      'C:\\Program Files\\Python312\\python.exe',
      ...(localApp ? [
        path.join(localApp, 'Programs', 'Python', 'Python311', 'python.exe'),
        path.join(localApp, 'Programs', 'Python', 'Python312', 'python.exe'),
      ] : []),
    );
  } else {
    if (baseDir) {
      candidates.push(
        path.join(baseDir, '.venv', 'bin', 'python3'),
        path.join(baseDir, '.venv', 'bin', 'python'),
        path.join(baseDir, 'venv', 'bin', 'python3'),
        path.join(baseDir, 'venv', 'bin', 'python'),
      );
    }
    candidates.push('/usr/local/bin/python3', '/usr/bin/python3');
  }

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand) continue;
    const key = platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    const check = validateExplicitPythonPath(cand, { platform });
    if (check.ok && check.value) return { ok: true, value: check.value, autoDetected: true };
  }
  return { ok: false, value: '', error: '未自动探测到 Python 环境，请在设置中填写 ComfyUI 所用的 python.exe 路径' };
}

export function createComfyProcessManager({
  dataDir,
  getConfig,
  getLaunchHardware = () => null,
  getClient,
  isJobQueueBusy = () => false,
  platform = process.platform,
  csSourcePath = DEFAULT_CS_PATH,
  cscPath = DEFAULT_CSC_PATH,
  startTimeoutMs = 90_000,
  gracefulTimeoutMs = 5_000,
  idleCheckIntervalMs = 30_000,
  idleStopSettleMs = 150,
  nowFn = () => Date.now(),
  spawnFn = spawn,
  inspectProcessFn = null,
  portOwnerFn = null,
  gracefulStopFn = null,
  terminateJobFn = null,
} = {}) {
  const rootDir = path.join(dataDir, 'comfy-studio');
  const binDir = path.join(rootDir, 'bin');
  const statePath = path.join(rootDir, 'managed-comfy.json');
  const lockPath = path.join(rootDir, 'managed-comfy.lock');
  const logPath = path.join(rootDir, 'comfy-runtime.log');
  fs.mkdirSync(rootDir, { recursive: true });

  let compiledExePath = '';
  let compiledHash = '';
  let startPromise = null;
  let stopInFlight = false;
  let lastActivityAt = 0;
  let idleHandledForAt = 0;
  let disposed = false;

  let preparingHelper;
  function ensureHelperExe() {
    preparingHelper ??= prepareHelper().finally(()=>{preparingHelper=null;});
    return preparingHelper;
  }

  async function prepareHelper() {
    if (platform !== 'win32') return '';
    if (!fs.existsSync(csSourcePath)) {
      throw new Error(`缺失 Windows ComfyUI 托管进程管理器源码：${csSourcePath}`);
    }
    const csBuf = await fs.promises.readFile(csSourcePath);
    const hash12 = crypto.createHash('sha256').update(csBuf).digest('hex').slice(0, 12);
    if (compiledExePath && compiledHash === hash12 && fs.existsSync(compiledExePath)) {
      return compiledExePath;
    }
    if (!fs.existsSync(cscPath)) {
      throw new Error(`本机缺少 .NET Framework 编译器 (${cscPath})，无法启用安全 Job Object 托管`);
    }
    fs.mkdirSync(binDir, { recursive: true });
    const outExe = path.join(binDir, `win-comfy-job-${hash12}.exe`);
    if (!fs.existsSync(outExe)) {
      const tmpExe = `${outExe}.${process.pid}.tmp.exe`;
      // Packaged Electron apps store win-comfy-job.cs inside app.asar, which native csc.exe cannot read directly.
      const tmpCs = path.join(binDir, `win-comfy-job-${hash12}.${process.pid}.tmp.cs`);
      try {
        await fs.promises.writeFile(tmpCs, csBuf);
        await execFileAsync(cscPath, ['/nologo', '/optimize', `/out:${tmpExe}`, tmpCs], {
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
        throw new Error(`编译 Windows ComfyUI 托管器失败：${err?.stderr || err?.message || err}`);
      } finally {
        try { if (fs.existsSync(tmpCs)) fs.unlinkSync(tmpCs); } catch {}
      }
    }
    compiledExePath = outExe;
    compiledHash = hash12;
    return outExe;
  }

  async function withCrossProcessLock(fn) {
    const deadline = nowFn() + 8_000;
    let fd = -1;
    while (true) {
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: nowFn() }));
        fs.closeSync(fd);
        fd = -1;
        break;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        const lockInfo = readJsonSafe(lockPath, {});
        const lockAge = nowFn() - Number(lockInfo?.createdAt || 0);
        const ownerDead = lockInfo?.pid && !isPidAliveRaw(lockInfo.pid);
        if ((ownerDead && lockAge > 2_000) || lockAge > LOCK_STALE_MS) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
        if (nowFn() >= deadline) {
          throw new Error('ComfyUI 托管锁繁忙，请稍后再试');
        }
        await sleep(50);
      }
    }
    try {
      return await fn();
    } finally {
      try {
        const cur = readJsonSafe(lockPath, {});
        if (!cur?.pid || cur.pid === process.pid) fs.unlinkSync(lockPath);
      } catch {}
    }
  }

  async function defaultInspectProcess(pid) {
    const num = Number(pid);
    if (!Number.isInteger(num) || num <= 0) return { alive: false, pid: num };
    if (platform === 'win32') {
      try {
        const exe = await ensureHelperExe();
        const {stdout:out} = await execFileAsync(exe, ['--inspect', String(num)], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 5_000,
        });
        return JSON.parse(String(out || '').trim() || '{"alive":false}');
      } catch {
        return { alive: isPidAliveRaw(num), pid: num, createTime: '', imagePath: '' };
      }
    }
    if (!isPidAliveRaw(num)) return { alive: false, pid: num };
    let createTime = '';
    let imagePath = '';
    try {
      if (fs.existsSync(`/proc/${num}/stat`)) {
        const statStr = fs.readFileSync(`/proc/${num}/stat`, 'utf8');
        const rparen = statStr.lastIndexOf(')');
        if (rparen > 0) {
          const rest = statStr.slice(rparen + 2).trim().split(/\s+/);
          if (rest[19]) createTime = String(rest[19]);
        }
      }
      if (fs.existsSync(`/proc/${num}/cmdline`)) {
        imagePath = fs.readFileSync(`/proc/${num}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      }
    } catch {}
    return { alive: true, pid: num, createTime, imagePath };
  }

  function inspectProcess(pid) {
    if (typeof inspectProcessFn === 'function') return inspectProcessFn(pid);
    return defaultInspectProcess(pid);
  }

  async function defaultGetPortOwners(port) {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0) return [];
    if (platform === 'win32') {
      try {
        const ps = `Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`;
        const {stdout:out} = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 5_000,
        });
        return String(out || '')
          .split(/\r?\n/)
          .map((x) => Number(x.trim()))
          .filter((x) => Number.isInteger(x) && x > 0);
      } catch {
        return [];
      }
    }
    return [];
  }

  function getPortOwners(port) {
    if (typeof portOwnerFn === 'function') return portOwnerFn(port);
    return defaultGetPortOwners(port);
  }

  async function isPidInJob(jobName, pid) {
    if (platform !== 'win32' || !jobName || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
    try {
      const exe = await ensureHelperExe();
      const {stdout:out} = await execFileAsync(exe, ['--in-job', String(jobName), String(pid)], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5_000,
      });
      const parsed = JSON.parse(String(out || '').trim() || '{"inJob":false}');
      return parsed?.inJob === true;
    } catch {
      return false;
    }
  }

  function clearManagedRecord() {
    try {
      if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
    } catch {}
  }

  function validateConfigForLaunch(cfg) {
    let origin;
    try {
      origin = validateComfyUrl(cfg?.comfyUrl || 'http://127.0.0.1:8188');
    } catch (err) {
      return { ok: false, error: err?.message || 'ComfyUI 地址无效' };
    }
    const u = new URL(origin);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return { ok: false, error: `ComfyUI 端口无效或处于受保护范围（${port}）` };
    }
    const listenHost = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname.replace(/^\[|\]$/g, '');
    const comfyDirRaw = String(cfg?.comfyDir || '').trim();
    if (!comfyDirRaw) {
      return { ok: false, error: '未配置本地 ComfyUI 目录，请先在设置中填写（例如 D:\\deepseek\\comfyui）' };
    }
    const comfyDir = path.resolve(comfyDirRaw);
    try {
      const dirLst = fs.lstatSync(comfyDir);
      if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
        return { ok: false, error: '安全限制：ComfyUI 安装目录不存在或为符号链接' };
      }
    } catch {
      return { ok: false, error: `ComfyUI 目录不存在：${comfyDir}` };
    }
    const mainPy = path.join(comfyDir, 'main.py');
    try {
      const pyLst = fs.lstatSync(mainPy);
      if (pyLst.isSymbolicLink() || !pyLst.isFile()) {
        return { ok: false, error: '安全限制：main.py 不存在或为符号链接' };
      }
    } catch {
      return { ok: false, error: `ComfyUI 目录内缺少 main.py：${mainPy}` };
    }

    const pyCheck = detectComfyPython(comfyDir, cfg?.comfyPythonPath || '', { platform });
    if (!pyCheck.ok) return pyCheck;

    return { ok: true, origin, port, listenHost, comfyDir, pythonPath: pyCheck.value };
  }

  async function verifyManagedOwnership(rec, { checkPort = true } = {}) {
    if (!rec || !rec.pid) return { valid: false, reason: 'no_record' };
    // Ownership is immutable launch identity (PID + CreationTime + imagePath + Job Object + rec.port).
    // Config changes (port / comfyDir / comfyModelsDir) are surfaced as `needsRestartForConfig: true`
    // in getStatus() while keeping `managedByUs: true` so the user can ALWAYS Stop the old managed process!

    const meta = await inspectProcess(rec.pid);
    if (!meta?.alive) return { valid: false, reason: 'dead' };
    if (rec.processCreateTime && String(meta.createTime || '') !== String(rec.processCreateTime)) {
      return { valid: false, reason: 'pid_reused' };
    }
    if (rec.imagePath && meta.imagePath) {
      if (canonicalCmp(meta.imagePath) !== canonicalCmp(rec.imagePath)) {
        return { valid: false, reason: 'image_mismatch' };
      }
    } else if (meta.imagePath && !/(?:python|comfy|node)/i.test(meta.imagePath)) {
      return { valid: false, reason: 'image_mismatch' };
    }
    if (platform === 'win32' && !inspectProcessFn && !portOwnerFn && rec.jobName) {
      if (!await isPidInJob(rec.jobName, rec.pid)) {
        return { valid: false, reason: 'not_in_job' };
      }
    }

    if (checkPort && rec.port) {
      const owners = await getPortOwners(rec.port);
      if (Array.isArray(owners) && owners.length > 0 && !owners.includes(Number(rec.pid))) {
        let ownedInJob = false;
        if (platform === 'win32' && !portOwnerFn && rec.jobName) {
          for (const ownerPid of owners) {
            if (await isPidInJob(rec.jobName, ownerPid)) { ownedInJob = true; break; }
          }
        }
        if (!ownedInJob) {
          return { valid: false, reason: 'port_owned_by_other', portOwners: owners };
        }
      }
    }
    return { valid: true, record: rec, meta };
  }

  async function getActiveManagedRecord() {
    const rec = readJsonSafe(statePath, null);
    if (!rec) return null;
    const verified = await verifyManagedOwnership(rec, { checkPort: false });
    if (!verified.valid) {
      if (['dead', 'pid_reused'].includes(verified.reason)) {
        const current = readJsonSafe(statePath, null);
        if (current?.pid === rec.pid && current.processCreateTime === rec.processCreateTime) clearManagedRecord();
      }
      return null;
    }
    return rec;
  }

  function canStartManaged() {
    const cfg = getConfig?.() || {};
    return validateConfigForLaunch(cfg);
  }

  async function getStatus({ health = null } = {}) {
    const cfg = getConfig?.() || {};
    const rec = await getActiveManagedRecord();
    const launchCheck = validateConfigForLaunch(cfg);
    const online = health ? Boolean(health.online) : false;
    let needsRestartForConfig = false;
    let configMismatchReason = '';
    if (rec && online) {
      let curPort = 0;
      try {
        curPort = Number(new URL(validateComfyUrl(cfg.comfyUrl || 'http://127.0.0.1:8188')).port || 8188);
      } catch {}
      const portMismatch = Boolean(curPort && rec.port && Number(rec.port) !== curPort);
      const curDirCanon = cfg.comfyDir ? canonicalCmp(cfg.comfyDir) : '';
      const recDirCanon = rec.comfyDir ? canonicalCmp(rec.comfyDir) : '';
      const dirMismatch = Boolean(curDirCanon && recDirCanon && curDirCanon !== recDirCanon);

      const configuredModels = String(cfg.comfyModelsDir || '').trim();
      const resolvedCfgModels = configuredModels
        ? resolvePrimaryModelsRoot({ comfyDir: cfg.comfyDir, comfyModelsDir: configuredModels })
        : null;
      const curModelsCanon = resolvedCfgModels?.ok ? canonicalCmp(resolvedCfgModels.modelsDir) : '';
      const recModelsCanon = rec.comfyModelsDir ? canonicalCmp(rec.comfyModelsDir) : '';
      const modelsMismatch = curModelsCanon !== recModelsCanon;

      if (portMismatch || dirMismatch) {
        needsRestartForConfig = true;
        configMismatchReason = portMismatch
          ? `已修改 ComfyUI 端口（运行中 :${rec.port} ≠ 当前配置 :${curPort}），请先点「停止」关闭旧实例再重新启动`
          : '已切换到不同的 ComfyUI 程序目录，请先点「停止」关闭旧实例再「一键启动」新实例';
      } else if (modelsMismatch) {
        needsRestartForConfig = true;
        configMismatchReason = configuredModels
          ? '独立模型目录已更新，请重启 ComfyUI 使新模型目录生效'
          : '已取消独立模型目录，请重启 ComfyUI 恢复默认模型目录';
      }
    }
    return {
      online,
      starting: Boolean(startPromise),
      stopping: stopInFlight,
      managedByUs: Boolean(rec),
      managedProfileId: rec?.profileId || '',
      externallyManaged: Boolean(online && !rec),
      needsRestartForConfig,
      configMismatchReason,
      canStart: launchCheck.ok,
      cannotStartReason: launchCheck.ok ? '' : launchCheck.error,
      pid: rec?.pid || 0,
      holderPid: rec?.holderPid || 0,
      jobName: rec?.jobName || '',
      port: rec?.port || (launchCheck.ok ? launchCheck.port : 0),
      pythonPath: launchCheck.ok ? launchCheck.pythonPath : '',
      idlePolicy: cfg.idlePolicy || 'none',
      idleTimeoutSec: Number(cfg.idleTimeoutSec) || 600,
      lastActivityAt,
      logTail: await readLogTail(logPath, 20),
    };
  }

  function markActivity() {
    lastActivityAt = nowFn();
    idleHandledForAt = 0;
  }

  async function spawnManagedProcess(launchSpec) {
    const cfg = getConfig?.() || {};
    const argv = [
      'main.py',
      '--port', String(launchSpec.port),
      '--listen', launchSpec.listenHost,
      '--dont-print-server',
      '--preview-method', 'none',
    ];
    // If user configured a separate shared models directory (e.g. ComfyUI-Desktop/ComfyUI-Shared/models),
    // generate a per-port extra_model_paths.yaml and pass --extra-model-paths-config so the launched ComfyUI sees all models.
    const rawModelsDir = String(cfg.comfyModelsDir || '').trim();
    let activeModelsDirCanon = '';
    let extraModelPathsFile = '';
    if (rawModelsDir) {
      const resolvedModels = resolvePrimaryModelsRoot({ comfyDir: launchSpec.comfyDir, comfyModelsDir: rawModelsDir });
      if (!resolvedModels.ok || !resolvedModels.modelsDir) {
        throw new Error(resolvedModels.error || `独立模型目录无效：${rawModelsDir}`);
      }
      activeModelsDirCanon = resolvedModels.modelsDir;
      const normalizedTarget = canonicalCmp(activeModelsDirCanon);
      const existingBaseDirs = readExtraModelPathsBaseDirs(launchSpec.comfyDir);
      const alreadyInComfyYaml = existingBaseDirs.some((d) => {
        try {
          const r = resolvePrimaryModelsRoot({ comfyModelsDir: d });
          return r.ok && canonicalCmp(r.modelsDir) === normalizedTarget;
        } catch {
          return false;
        }
      });
      if (!alreadyInComfyYaml) {
        const posixBase = activeModelsDirCanon.replace(/\\/g, '/');
        if (/[\0\r\n]/.test(posixBase)) {
          throw new Error('独立模型目录路径包含非法换行或控制字符');
        }
        const yamlLines = [
          'agentchat_shared_models:',
          `  base_path: ${JSON.stringify(posixBase)}`,
          '  checkpoints: checkpoints',
          '  diffusion_models: diffusion_models',
          '  unet: unet',
          '  loras: loras',
          '  vae: vae',
          '  clip: clip',
          '  text_encoders: text_encoders',
          '  controlnet: controlnet',
          '  upscale_models: upscale_models',
          '  embeddings: embeddings',
          '  clip_vision: clip_vision',
          '  style_models: style_models',
          '  latent_upscale_models: latent_upscale_models',
          '',
        ];
        const yamlPath = path.resolve(rootDir, `agentchat-extra-model-paths-${launchSpec.port}.yaml`);
        const tmpYaml = `${yamlPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        fs.mkdirSync(rootDir, { recursive: true });
        fs.writeFileSync(tmpYaml, yamlLines.join('\n'), 'utf8');
        fs.renameSync(tmpYaml, yamlPath);
        extraModelPathsFile = yamlPath;
        argv.push('--extra-model-paths-config', yamlPath);
      }
    }
    // Reserve modest VRAM headroom on Windows so GGUF MoE High->Low transitions never hit 400MB CUDA OOM -> access violation
    const reserveGb = Number.isFinite(Number(cfg.comfyReserveVramGB))
      ? Math.max(0, Math.min(8, Number(cfg.comfyReserveVramGB)))
      : (platform === 'win32' ? 1.2 : 0);
    if (reserveGb > 0) {
      argv.push('--reserve-vram', String(reserveGb));
    }
    // Ignore stale RTX options after a GPU or profile switch. Keep the saved profile intact.
    const accelRequested = cfg.comfyLaunchSageAttention || cfg.comfyLaunchFastFp16 || cfg.comfyLaunchFastFp8;
    const hw = accelRequested ? await getLaunchHardware() : null;
    const amd = hw?.gpuVendor === 'amd' || hw?.arch?.family === 'amd';
    if (!amd && cfg.comfyLaunchSageAttention === true) {
      argv.push('--use-sage-attention');
    }
    const fastModes = [];
    if (!amd && cfg.comfyLaunchFastFp16 === true) fastModes.push('fp16_accumulation');
    if (!amd && cfg.comfyLaunchFastFp8 === true) fastModes.push('fp8_matrix_mult');
    if (fastModes.length) {
      argv.push('--fast', ...fastModes);
    }
    if (platform === 'win32' && !inspectProcessFn && spawnFn === spawn) {
      try {
        const exe = await ensureHelperExe();
        const jobName = `AgentChatComfy_${launchSpec.port}_${crypto.randomBytes(4).toString('hex')}`;
        const metaOut = path.join(rootDir, `launch-${crypto.randomBytes(4).toString('hex')}.meta.json`);
        const child = spawn(
          exe,
          ['--launch', jobName, launchSpec.comfyDir, logPath, metaOut, '--', launchSpec.pythonPath, ...argv],
          { cwd: launchSpec.comfyDir, detached: true, stdio: 'ignore', windowsHide: true },
        );
        child.unref();

        const metaDeadline = nowFn() + 8_000;
        let launchMeta = null;
        while (nowFn() < metaDeadline) {
          if (fs.existsSync(metaOut)) {
            launchMeta = readJsonSafe(metaOut, null);
            if (launchMeta) break;
          }
          await sleep(80);
        }
        try { if (fs.existsSync(metaOut)) fs.unlinkSync(metaOut); } catch {}
        if (!launchMeta || !launchMeta.ok || !launchMeta.pid) {
          throw new Error(launchMeta?.error || 'Windows Job Object 启动 ComfyUI 失败');
        }
        return {
          pid: Number(launchMeta.pid),
          holderPid: Number(launchMeta.holderPid || 0),
          port: launchSpec.port,
          host: launchSpec.listenHost,
          comfyDir: launchSpec.comfyDir,
          comfyModelsDir: activeModelsDirCanon,
          extraModelPathsFile,
          profileId: String(cfg.activeComfyProfileId || 'default'),
          pythonPath: launchSpec.pythonPath,
          imagePath: String(launchMeta.imagePath || launchSpec.pythonPath || ''),
          processCreateTime: String(launchMeta.createTime || ''),
          jobName: String(launchMeta.jobName || `Local\\${jobName}`),
          startedAt: nowFn(),
        };
      } catch (helperErr) {
        // 缺少 .NET 编译器或 Windows Defender/杀毒软件拦截未签名托管器 exe 时，自动降级为直接拉起 Python 子进程
        try { console.warn('[comfy-process-manager] win-comfy-job helper unavailable, falling back to direct spawn:', helperErr?.message || helperErr); } catch {}
      }
    }

    // POSIX or injected test spawnFn
    const outFd = fs.openSync(logPath, 'a', 0o600);
    let child;
    try {
      child = spawnFn(launchSpec.pythonPath, argv, {
        cwd: launchSpec.comfyDir,
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, outFd],
      });
    } finally {
      try { fs.closeSync(outFd); } catch {}
    }
    child.unref?.();
    if (!child.pid) {
      throw new Error('启动 ComfyUI 子进程失败，未获取到有效 PID');
    }
    await sleep(60);
    const meta = await inspectProcess(child.pid);
    return {
      pid: Number(child.pid),
      holderPid: 0,
      port: launchSpec.port,
      host: launchSpec.listenHost,
      comfyDir: launchSpec.comfyDir,
      comfyModelsDir: activeModelsDirCanon,
      extraModelPathsFile,
      profileId: String(cfg.activeComfyProfileId || 'default'),
      pythonPath: launchSpec.pythonPath,
      imagePath: String(meta?.imagePath || launchSpec.pythonPath || ''),
      processCreateTime: String(meta?.createTime || ''),
      jobName: `posix_pgid_${child.pid}`,
      startedAt: nowFn(),
    };
  }

  async function doStart({ onProgress = null } = {}) {
    return withCrossProcessLock(async () => {
      const client = getClient();
      const firstHealth = await client.health().catch(() => ({ online: false }));
      if (firstHealth.online) {
        const rec = await getActiveManagedRecord();
        markActivity();
        return { ok: true, alreadyOnline: true, managedByUs: Boolean(rec), status: await getStatus({ health: firstHealth }) };
      }

      const launchSpec = validateConfigForLaunch(getConfig?.() || {});
      if (!launchSpec.ok) {
        throw Object.assign(new Error(launchSpec.error || '无法启动本机 ComfyUI'), { status: 400 });
      }

      onProgress?.({ stage: 'spawning', message: '正在启动本地 ComfyUI 进程…' });
      const record = await spawnManagedProcess(launchSpec);
      atomicWriteJson(statePath, record);

      onProgress?.({ stage: 'waiting_ready', message: '正在等待 ComfyUI 加载节点与模型接口…' });
      const deadline = nowFn() + Math.max(2_000, Number(startTimeoutMs) || 90_000);
      while (nowFn() < deadline) {
        if (disposed) {
          throw Object.assign(new Error('ComfyUI 托管进程管理器已停止等待'), { status: 499 });
        }
        const h = await client.health().catch(() => ({ online: false }));
        if (h.online) {
          markActivity();
          return { ok: true, alreadyOnline: false, managedByUs: true, status: await getStatus({ health: h }) };
        }
        const meta = await inspectProcess(record.pid);
        if (!meta?.alive) {
          clearManagedRecord();
          const tail = await readLogTail(logPath, 15);
          const hint = tail.length ? `\n最近日志：\n${tail.join('\n')}` : '';
          throw Object.assign(new Error(`ComfyUI 进程在就绪前意外退出（PID ${record.pid}）${hint}`), {
            status: 500,
            logTail: tail,
          });
        }
        await sleep(700);
      }

      const tail = await readLogTail(logPath, 15);
      throw Object.assign(new Error('等待 ComfyUI 启动就绪超时，请检查日志'), {
        status: 504,
        logTail: tail,
      });
    });
  }

  async function ensureStarted({ onProgress = null } = {}) {
    if (startPromise) return startPromise;
    const run = doStart({ onProgress }).finally(() => {
      if (startPromise === run) startPromise = null;
    });
    startPromise = run;
    return run;
  }

  async function defaultGracefulStop(rec) {
    if (platform === 'win32') {
      const exe = await ensureHelperExe();
      try {
        await execFileAsync(exe, ['--graceful', String(rec.pid), String(rec.processCreateTime || ''), String(gracefulTimeoutMs)], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: Math.max(8_000, gracefulTimeoutMs + 3_000),
        });
        return true;
      } catch {
        return false;
      }
    }
    try {
      process.kill(rec.pid, 'SIGTERM');
    } catch {
      return !isPidAliveRaw(rec.pid);
    }
    const deadline = nowFn() + gracefulTimeoutMs;
    while (nowFn() < deadline) {
      if (!isPidAliveRaw(rec.pid)) return true;
      await sleep(150);
    }
    return !isPidAliveRaw(rec.pid);
  }

  async function defaultTerminateJob(rec) {
    if (platform === 'win32') {
      const exe = await ensureHelperExe();
      await execFileAsync(exe, ['--terminate-job', String(rec.jobName || ''), String(rec.pid), String(rec.processCreateTime || '')], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10_000,
      });
      return true;
    }
    try { process.kill(-rec.pid, 'SIGKILL'); } catch {
      try { process.kill(rec.pid, 'SIGKILL'); } catch {}
    }
    return true;
  }

  async function checkQueueIdle(client) {
    try {
      const q = await client.getQueue();
      if (!q || typeof q !== 'object' || (!Array.isArray(q.queue_running) && !Array.isArray(q.queue_pending))) {
        return { idle: false, unknown: true, count: -1 };
      }
      const running = Array.isArray(q.queue_running) ? q.queue_running.length : 0;
      const pending = Array.isArray(q.queue_pending) ? q.queue_pending.length : 0;
      return { idle: running + pending === 0, unknown: false, count: running + pending };
    } catch {
      return { idle: false, unknown: true, count: -1 };
    }
  }

  async function stop({ force = false, reason = 'manual' } = {}) {
    if (startPromise) {
      throw Object.assign(new Error('ComfyUI 正在启动中，请稍候完成后再停止'), { status: 409 });
    }
    stopInFlight = true;
    try {
      return await withCrossProcessLock(async () => {
        const client = getClient();
        const rawRec = readJsonSafe(statePath, null);
        if (!rawRec) {
          const h = await client.health().catch(() => ({ online: false }));
          if (h.online) {
            return {
              ok: false,
              stopped: false,
              status: 409,
              error: '当前 ComfyUI 是由外部手动或其它脚本启动的，出于安全原则不会代为关闭',
            };
          }
          return { ok: true, stopped: false, alreadyStopped: true };
        }

        const verified = await verifyManagedOwnership(rawRec, { checkPort: true });
        if (!verified.valid) {
          if (['dead', 'pid_reused'].includes(verified.reason)) {
            clearManagedRecord();
            return { ok: true, stopped: false, alreadyStopped: true };
          }
          return {
            ok: false,
            stopped: false,
            status: 409,
            error: `托管进程归属校验未通过（${verified.reason}），已拒绝停止`,
          };
        }

        if (!force) {
          if (isJobQueueBusy()) {
            return { ok: false, stopped: false, busy: true, status: 409, reason: 'local_queue_busy', error: '当前仍有生成任务正在运行或排队，已取消停机' };
          }
          const qCheck = await checkQueueIdle(client);
          if (!qCheck.idle) {
            return {
              ok: false,
              stopped: false,
              busy: true,
              status: 409,
              reason: qCheck.unknown ? 'queue_unknown' : 'queue_busy',
              error: qCheck.unknown
                ? '无法查询 ComfyUI 队列状态，为避免打断外部任务已取消停机'
                : `ComfyUI 当前队列仍有 ${qCheck.count} 个外部任务在运行/排队，已保留进程`,
            };
          }
          if (reason === 'idle_timeout' && idleStopSettleMs > 0) {
            await sleep(idleStopSettleMs);
            if (isJobQueueBusy()) {
              return { ok: false, stopped: false, busy: true, status: 409, reason: 'queue_became_busy', error: '自动停机前检测到本机生成队列变为繁忙，已取消停机' };
            }
            const qRecheck = await checkQueueIdle(client);
            if (!qRecheck.idle) {
              markActivity();
              return {
                ok: false,
                stopped: false,
                busy: true,
                status: 409,
                reason: qRecheck.unknown ? 'queue_unknown' : 'queue_became_busy',
                error: qRecheck.unknown
                  ? '停机前二次队列复核失败，已安全取消自动停机'
                  : `停机确认窗口期间检测到外部新增 ${qRecheck.count} 个队列任务，已取消自动停机`,
              };
            }
          }
        }

        const gracefulOk = typeof gracefulStopFn === 'function'
          ? await gracefulStopFn(rawRec, { timeoutMs: gracefulTimeoutMs, reason })
          : await defaultGracefulStop(rawRec);

        const afterGraceful = await inspectProcess(rawRec.pid);
        if (!afterGraceful?.alive || gracefulOk === true && !(await inspectProcess(rawRec.pid))?.alive) {
          clearManagedRecord();
          return { ok: true, stopped: true, forced: false, pid: rawRec.pid };
        }

        if (!force) {
          // Dragon Mom P0 #1: retain process if graceful stop fails; require explicit owner confirmation for force kill.
          return {
            ok: false,
            stopped: false,
            requiresForceConfirm: true,
            status: 409,
            error: 'ComfyUI 未在优雅超时内退出，为防损毁状态已保留进程；如需强行停止请再次确认',
          };
        }

        // Re-verify right before forced Job termination
        const recheck = await verifyManagedOwnership(rawRec, { checkPort: false });
        if (!recheck.valid) {
          return { ok: false, stopped: false, status: 409, error: `强制停止前归属复核失败（${recheck.reason}）` };
        }
        if (typeof terminateJobFn === 'function') {
          await terminateJobFn(rawRec);
        } else {
          await defaultTerminateJob(rawRec);
        }
        const postForce = await inspectProcess(rawRec.pid);
        if (!postForce?.alive) {
          clearManagedRecord();
          return { ok: true, stopped: true, forced: true, pid: rawRec.pid };
        }
        return { ok: false, stopped: false, status: 500, error: '尝试终止 ComfyUI 进程树后进程仍未退出' };
      });
    } finally {
      stopInFlight = false;
    }
  }

  async function runIdleCheckNow() {
    if (disposed) return { skipped: true, reason: 'disposed' };
    const cfg = getConfig?.() || {};
    const policy = String(cfg.idlePolicy || 'none');
    if (!['free_vram', 'stop_managed'].includes(policy)) return { skipped: true, reason: 'policy_none' };
    if (startPromise || stopInFlight || isJobQueueBusy()) return { skipped: true, reason: 'busy' };
    const timeoutMs = Math.max(60, Math.min(7200, Number(cfg.idleTimeoutSec) || 600)) * 1000;
    if (!lastActivityAt || idleHandledForAt === lastActivityAt || (nowFn() - lastActivityAt) < timeoutMs) {
      return { skipped: true, reason: 'not_expired' };
    }

    const client = getClient();
    const h = await client.health().catch(() => ({ online: false }));
    if (!h.online) {
      idleHandledForAt = lastActivityAt;
      return { skipped: true, reason: 'offline' };
    }
    const qCheck = await checkQueueIdle(client);
    if (qCheck.unknown) {
      return { skipped: true, reason: 'queue_unknown' };
    }
    if (!qCheck.idle) {
      markActivity();
      return { skipped: true, reason: 'external_queue_busy' };
    }

    if (policy === 'free_vram') {
      idleHandledForAt = lastActivityAt;
      const freed = await client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: true });
      return { ok: true, action: 'free_vram', freed };
    }

    const rec = await getActiveManagedRecord();
    if (!rec) {
      idleHandledForAt = lastActivityAt;
      return { skipped: true, reason: 'unmanaged_external' };
    }
    idleHandledForAt = lastActivityAt;
    const res = await stop({ force: false, reason: 'idle_timeout' });
    return { ok: Boolean(res.stopped), action: 'stop_managed', result: res };
  }

  const idleTimer = idleCheckIntervalMs > 0
    ? setInterval(() => { runIdleCheckNow().catch(() => {}); }, idleCheckIntervalMs)
    : null;
  idleTimer?.unref?.();

  function dispose() {
    disposed = true;
    if (idleTimer) clearInterval(idleTimer);
  }

  function sanitizeRuntimeForViewer(status, isLocal) {
    if (!status) return null;
    if (isLocal) return status;
    return {
      online: Boolean(status.online),
      starting: Boolean(status.starting),
      stopping: Boolean(status.stopping),
      managedByUs: Boolean(status.managedByUs),
      externallyManaged: Boolean(status.externallyManaged),
      canStart: false,
      cannotStartReason: '',
      pid: 0,
      holderPid: 0,
      jobName: '',
      port: 0,
      pythonPath: '',
      idlePolicy: status.idlePolicy || 'none',
      idleTimeoutSec: Number(status.idleTimeoutSec) || 600,
      lastActivityAt: Number(status.lastActivityAt) || 0,
      logTail: [],
    };
  }

  return {
    getStatus,
    canStartManaged,
    ensureStarted,
    stop,
    markActivity,
    runIdleCheckNow,
    sanitizeRuntimeForViewer,
    dispose,
  };
}
