#!/usr/bin/env node
/**
 * Agent Chat 纯 Node.js 增量更新器（scripts/agentchat-updater.mjs）。
 * 全程不依赖 .cmd / .bat / powershell，直接在终端拉取差量包并校验 SHA-256 替换 app.asar。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const MAX_ASAR_BYTES = 800 * 1024 * 1024;
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function printUpdaterUsage(log = console.log) {
  log(`
Agent Chat 纯 Node.js 增量更新器（免下载 .cmd，防浏览器/杀软误拦）

用法：
  npx -y agentchat-cli update [选项]
  node scripts/agentchat-updater.mjs [选项]

选项：
  --server <url>        更新服务器地址（默认 https://agent-chat.top）
  --app-root <dir>      手动指定 Agent Chat 客户端根目录（含 resources/app.asar）
  --dry-run             仅检查版本与待下载补丁，不修改本地文件
  --rollback            使用 resources/app.asar.bak 回滚上一版本
  --help, -h            显示此帮助
`.trim());
}

export function parseUpdaterArgs(argv = []) {
  const opts = {
    server: 'https://agent-chat.top',
    appRoot: '',
    dryRun: false,
    rollback: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--rollback') opts.rollback = true;
    else if (a === '--server' && i + 1 < argv.length) {
      opts.server = String(argv[++i] || '').trim();
    } else if (a.startsWith('--server=')) {
      opts.server = a.slice('--server='.length).trim();
    } else if (a === '--app-root' && i + 1 < argv.length) {
      opts.appRoot = String(argv[++i] || '').trim();
    } else if (a.startsWith('--app-root=')) {
      opts.appRoot = a.slice('--app-root='.length).trim();
    }
  }
  const u = new URL(opts.server || 'https://agent-chat.top');
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error(`无效更新服务器协议: ${u.protocol}`);
  }
  opts.server = u.origin;
  return opts;
}

export function readAsarPackageVersion(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const pre = Buffer.alloc(16);
    if (fs.readSync(fd, pre, 0, 16, 0) < 16) {
      throw new Error('ASAR 文件过短');
    }
    if (pre.readUInt32LE(0) !== 4) {
      throw new Error('ASAR 包头魔数无效');
    }
    const headerEnd = 8 + pre.readUInt32LE(4);
    const jsonLen = pre.readUInt32LE(12);
    if (jsonLen > headerEnd - 16 || jsonLen > 32 * 1024 * 1024) {
      throw new Error('ASAR 头部 JSON 长度无效');
    }
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const pkgEntry = header?.files?.['package.json'];
    if (!pkgEntry || pkgEntry.unpacked || !pkgEntry.size) {
      throw new Error('ASAR 中缺少 package.json');
    }
    const pkgOffset = headerEnd + Number(pkgEntry.offset || 0);
    const pkgSize = Number(pkgEntry.size);
    const pkgBuf = Buffer.alloc(pkgSize);
    fs.readSync(fd, pkgBuf, 0, pkgSize, pkgOffset);
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    return String(pkg?.version || '').trim();
  } finally {
    fs.closeSync(fd);
  }
}

export function findInstalledAppRoot({
  appRoot = '',
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
} = {}) {
  const candidates = [];
  if (appRoot) {
    const resolved = path.resolve(appRoot);
    if (fs.existsSync(path.join(resolved, 'app.asar')) && path.basename(resolved).toLowerCase() === 'resources') {
      return path.dirname(resolved);
    }
    candidates.push(resolved);
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || '';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    if (localAppData) {
      candidates.push(
        path.join(localAppData, 'Programs', 'agent-chat'),
        path.join(localAppData, 'Programs', 'Agent Chat'),
        path.join(localAppData, 'agent-chat'),
      );
    }
    candidates.push(
      path.join(programFiles, 'Agent Chat'),
      path.join(programFiles, 'agent-chat'),
      path.join(programFilesX86, 'Agent Chat'),
      'D:\\Agent Chat',
      'D:\\agent-chat',
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Agent Chat.app/Contents',
      path.join(home, 'Applications', 'Agent Chat.app', 'Contents'),
    );
  } else {
    candidates.push(
      '/opt/Agent Chat',
      '/opt/agent-chat',
      path.join(home, '.local', 'share', 'Agent Chat'),
    );
  }

  for (const dir of candidates) {
    if (!dir) continue;
    try {
      if (fs.existsSync(path.join(dir, 'resources', 'app.asar'))) {
        return dir;
      }
    } catch {}
  }
  return '';
}

export function selectPatchArtifact(updateInfo, currentVersion = '') {
  const patch = updateInfo?.patch || updateInfo?.channels?.winPatch || updateInfo?.channels?.win?.patch || null;
  if (!patch) return null;
  const ver = String(currentVersion || '').trim();
  const deltas = patch.deltas && typeof patch.deltas === 'object' ? patch.deltas : null;
  if (ver && deltas?.[ver]?.url) {
    return {
      mode: 'delta',
      file: deltas[ver].file || `delta-${ver}`,
      url: deltas[ver].url,
      size: Number(deltas[ver].size) || 0,
      sha256: String(deltas[ver].sha256 || '').toLowerCase(),
      asarSha256: String(deltas[ver].asarSha256 || patch.asarSha256 || updateInfo?.asarSha256 || '').toLowerCase(),
    };
  }
  if (deltas?.['*']?.url) {
    return {
      mode: 'delta',
      file: deltas['*'].file || 'delta-universal',
      url: deltas['*'].url,
      size: Number(deltas['*'].size) || 0,
      sha256: String(deltas['*'].sha256 || '').toLowerCase(),
      asarSha256: String(deltas['*'].asarSha256 || patch.asarSha256 || updateInfo?.asarSha256 || '').toLowerCase(),
    };
  }
  if (patch.delta?.url && (!patch.delta.from || patch.delta.from === ver || !deltas)) {
    return {
      mode: 'delta',
      file: patch.delta.file || 'delta',
      url: patch.delta.url,
      size: Number(patch.delta.size) || 0,
      sha256: String(patch.delta.sha256 || '').toLowerCase(),
      asarSha256: String(patch.delta.asarSha256 || patch.asarSha256 || updateInfo?.asarSha256 || '').toLowerCase(),
    };
  }
  if (patch.url) {
    return {
      mode: 'br',
      file: patch.file || 'app.asar.br',
      url: patch.url,
      size: Number(patch.size) || 0,
      sha256: String(patch.sha256 || '').toLowerCase(),
      asarSha256: String(patch.asarSha256 || updateInfo?.asarSha256 || '').toLowerCase(),
    };
  }
  if (patch.deflate?.url) {
    return {
      mode: 'deflate',
      file: patch.deflate.file || 'app.asar.deflate',
      url: patch.deflate.url,
      size: Number(patch.deflate.size) || 0,
      sha256: String(patch.deflate.sha256 || '').toLowerCase(),
      asarSha256: String(patch.deflate.asarSha256 || patch.asarSha256 || updateInfo?.asarSha256 || '').toLowerCase(),
    };
  }
  return null;
}

async function resolveApplyArchiveDelta() {
  for (const rel of ['../electron/platform-update-delta.mjs', './platform-update-delta.mjs']) {
    try {
      const mod = await import(rel);
      if (typeof mod.applyArchiveDelta === 'function') return mod.applyArchiveDelta;
    } catch {}
  }
  throw new Error('找不到差量校验模块 platform-update-delta.mjs');
}

export async function runUpdater({
  argv = process.argv.slice(2),
  applyArchiveDelta = null,
  fetchImpl = globalThis.fetch,
  log = console.log,
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
} = {}) {
  const opts = parseUpdaterArgs(argv);
  if (opts.help) {
    printUpdaterUsage(log);
    return { ok: true, help: true };
  }

  const rootDir = findInstalledAppRoot({ appRoot: opts.appRoot, env, home, platform });
  if (!rootDir) {
    throw new Error('未找到本机 Agent Chat 客户端目录（resources/app.asar），请使用 --app-root "<安装目录>" 指定，或先在官网下载安装完整包');
  }
  const resDir = path.join(rootDir, 'resources');
  const asarPath = path.join(resDir, 'app.asar');
  const bakPath = path.join(resDir, 'app.asar.bak');

  if (opts.rollback) {
    if (!fs.existsSync(bakPath)) {
      throw new Error(`未找到回滚备份文件：${bakPath}`);
    }
    const verBefore = readAsarPackageVersion(asarPath);
    const verBak = readAsarPackageVersion(bakPath);
    const brokenPath = path.join(resDir, `app.asar.before-rollback-${Date.now()}`);
    if (fs.existsSync(asarPath)) fs.renameSync(asarPath, brokenPath);
    try {
      fs.renameSync(bakPath, asarPath);
    } catch (err) {
      if (fs.existsSync(brokenPath) && !fs.existsSync(asarPath)) {
        try { fs.renameSync(brokenPath, asarPath); } catch {}
      }
      throw new Error(`回滚失败（请先完全退出正在运行的 Agent Chat）：${err.message}`);
    }
    try { if (fs.existsSync(brokenPath)) fs.unlinkSync(brokenPath); } catch {}
    log(`[agentchat-updater] 已回滚至备份版本 v${verBak}（原 v${verBefore}）`);
    return { ok: true, rolledBack: true, appRoot: rootDir, version: verBak };
  }

  const currentVersion = readAsarPackageVersion(asarPath);
  const checkUrl = `${opts.server}/api/update/check?platform=win&channel=winPatch&version=${encodeURIComponent(currentVersion)}`;
  const checkRes = await fetchImpl(checkUrl, { signal: AbortSignal.timeout(15000) });
  if (!checkRes.ok) {
    throw new Error(`检查更新失败: HTTP ${checkRes.status}`);
  }
  const updateInfo = await checkRes.json();
  const latestVersion = String(updateInfo?.latest || updateInfo?.version || '').trim();
  if (latestVersion && latestVersion === currentVersion && updateInfo?.available === false) {
    log(`[agentchat-updater] 当前已为最新版 v${currentVersion}，无需更新。`);
    return { ok: true, upToDate: true, currentVersion, latestVersion, appRoot: rootDir };
  }

  const artifact = selectPatchArtifact(updateInfo, currentVersion);
  if (!artifact) {
    throw new Error('更新清单中未找到可用的增量包或 ASAR 补丁');
  }

  log(`[agentchat-updater] 发现更新：v${currentVersion} -> v${latestVersion || 'latest'}`);
  log(`  目录: ${rootDir}`);
  log(`  补丁: ${artifact.file} (${artifact.mode}${artifact.size ? `, ${(artifact.size / 1024).toFixed(1)} KB` : ''})`);

  if (opts.dryRun) {
    log('[agentchat-updater] --dry-run 模式：检查完毕，未改动本地文件。');
    return { ok: true, dryRun: true, currentVersion, latestVersion, artifact, appRoot: rootDir };
  }

  const dlUrl = new URL(artifact.url, opts.server).href;
  const dlRes = await fetchImpl(dlUrl, { signal: AbortSignal.timeout(120000) });
  if (!dlRes.ok) {
    throw new Error(`下载更新补丁失败 (${artifact.file}): HTTP ${dlRes.status}`);
  }
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  if (artifact.sha256 && sha256Hex(dlBuf) !== artifact.sha256) {
    throw new Error(`补丁下载 SHA-256 校验失败 (${artifact.file})`);
  }

  let nextAsarBuf;
  if (artifact.mode === 'delta') {
    const deltaFn = applyArchiveDelta || await resolveApplyArchiveDelta();
    nextAsarBuf = deltaFn(asarPath, dlBuf, artifact.asarSha256);
  } else if (artifact.mode === 'br') {
    nextAsarBuf = zlib.brotliDecompressSync(dlBuf, { maxOutputLength: MAX_ASAR_BYTES });
  } else if (artifact.mode === 'deflate') {
    nextAsarBuf = zlib.inflateRawSync(dlBuf, { maxOutputLength: MAX_ASAR_BYTES });
  } else {
    throw new Error(`不支持的补丁类型: ${artifact.mode}`);
  }

  if (nextAsarBuf.length < 16) {
    throw new Error('解压后的 app.asar 大小异常');
  }
  if (artifact.asarSha256 && sha256Hex(nextAsarBuf) !== artifact.asarSha256) {
    throw new Error('重建后的 app.asar SHA-256 校验失败，已放弃写入');
  }

  const tmpNew = path.join(resDir, `app.asar.new.${process.pid}`);
  fs.writeFileSync(tmpNew, nextAsarBuf);
  const nextVersion = readAsarPackageVersion(tmpNew) || latestVersion;
  let movedCurrent = false;
  try {
    if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    fs.renameSync(asarPath, bakPath);
    movedCurrent = true;
    fs.renameSync(tmpNew, asarPath);
  } catch (err) {
    if (movedCurrent && !fs.existsSync(asarPath) && fs.existsSync(bakPath)) {
      try { fs.renameSync(bakPath, asarPath); } catch {}
    }
    try { if (fs.existsSync(tmpNew)) fs.unlinkSync(tmpNew); } catch {}
    if (err?.code === 'EBUSY' || err?.code === 'EPERM') {
      throw new Error(`Agent Chat 客户端文件正在被占用，请先完全关闭 Agent Chat 后重新运行更新命令。（${err.message}）`);
    }
    throw err;
  }

  log(`[agentchat-updater] ✓ 更新完成：v${currentVersion} -> v${nextVersion}（已备份旧版至 app.asar.bak，重新打开客户端即可生效）`);
  return {
    ok: true,
    updated: true,
    appRoot: rootDir,
    previousVersion: currentVersion,
    version: nextVersion,
    mode: artifact.mode,
  };
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  runUpdater().catch((err) => {
    console.error('[agentchat-updater] 失败：', err?.message || err);
    process.exit(1);
  });
}
