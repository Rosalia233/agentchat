import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REQUIRED_ENTRIES = [
  'electron/platform-main.js',
  'electron/platform-preload.js',
  'src/platform-server.js',
  'scripts/platform-daemon.js'
];

const REQUIRED_PRELOAD_METHODS = [
  'collabBridge',
  'localBotsStatus',
  'localBotRequest',
  'localBotStreamStart',
  'localBotCancel',
  'onLocalBotStream',
  'attention',
  'setBadge',
  'nativeGroupsSession',
  'qqaConnect'
];
const textExtensions = new Set(['.js', '.mjs', '.cjs']);
const normalize = value => String(value).replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function fail(message) { throw new Error(`更新包校验失败: ${message}`); }

/** Disable Electron ASAR virtual-directory interception while inspecting or mutating package files on disk. */
function withNoAsar(fn) {
  const prev = process.noAsar;
  process.noAsar = true;
  try { return fn(); } finally { process.noAsar = prev; }
}

/** Parse the Chromium pickle header without assuming a fixed 16-byte prefix. */
export function parseAsar(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) fail('ASAR 头部不完整');
  const pickleSize = buffer.readUInt32LE(4);
  if (pickleSize < 12 || pickleSize > buffer.length - 8 || !Number.isSafeInteger(pickleSize)) fail('ASAR 头部长度越界');
  const jsonSize = buffer.readUInt32LE(12);
  if (buffer.readUInt32LE(0) !== 4 || buffer.readUInt32LE(8) + 4 !== pickleSize || 8 + pickleSize > buffer.length) fail('ASAR Pickle 长度不一致');
  if (jsonSize < 2 || 16 + jsonSize > 8 + pickleSize || 16 + jsonSize > buffer.length) fail('ASAR JSON 长度越界');
  let header;
  const zero = buffer.indexOf(0, 16);
  const end = zero >= 16 && zero < 16 + jsonSize ? zero : 16 + jsonSize;
  try { header = JSON.parse(buffer.subarray(16, end).toString('utf8')); }
  catch { fail('ASAR JSON 头部损坏'); }
  if (!header || !header.files || typeof header.files !== 'object' || Array.isArray(header)) fail('ASAR 文件表缺失');
  return { header, dataOffset: 8 + pickleSize, files: flatten(header.files) };
}

function flatten(files, prefix = '', output = new Map()) {
  for (const [name, raw] of Object.entries(files)) {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) fail('ASAR 含非法文件名');
    const rel = prefix ? `${prefix}/${name}` : name;
    if (!raw || typeof raw !== 'object') fail(`文件表损坏: ${rel}`);
    if (raw.files) flatten(raw.files, rel, output);
    else {
      // electron-builder 的 node_modules/.bin 命令通常是 ASAR link，不是文件内容。
      // link 没有 offset/size，不能误判为损坏；运行入口及其 JS 依赖仍逐项强校验。
      if (typeof raw.link === 'string') continue;
      const offset = Number(raw.offset);
      const size = Number(raw.size);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 0) fail(`文件偏移无效: ${rel}`);
      if (raw.unpacked === true) fail(`不支持 unpacked 文件: ${rel}`);
      output.set(rel, { offset, size, executable: raw.executable === true, integrity: raw.integrity });
    }
  }
  return output;
}

function verifyIntegrity(rel, data, integrity) {
  // electron-packager 可为旧包文件省略 integrity；仍严格校验 ASAR 尺寸和代码闭包。
  // 对带哈希的条目逐块验证，不能用「旧包无哈希」掩盖任何已有哈希的错误。
  if (!integrity) return;
  if (String(integrity.algorithm).toUpperCase() !== 'SHA256') fail(`不支持的完整性算法: ${rel}`);
  const blockSize = Number(integrity.blockSize);
  if (!Number.isSafeInteger(blockSize) || blockSize <= 0 || !Array.isArray(integrity.blocks)) fail(`完整性字段无效: ${rel}`);
  const blocks = [];
  for (let offset = 0; offset < data.length || offset === 0; offset += blockSize) {
    blocks.push(sha256(data.subarray(offset, Math.min(offset + blockSize, data.length))));
    if (data.length === 0) break;
  }
  if (blocks.length !== integrity.blocks.length || blocks.some((hash, index) => hash !== integrity.blocks[index])) {
    fail(`完整性哈希不匹配: ${rel}`);
  }
  if (integrity.hash && integrity.hash !== sha256(data)) fail(`文件哈希不匹配: ${rel}`);
}

export function readAsarEntries(buffer, { integrity = true } = {}) {
  const archive = parseAsar(buffer);
  const result = new Map();
  for (const [rel, entry] of archive.files) {
    const start = archive.dataOffset + entry.offset;
    const end = start + entry.size;
    if (start < archive.dataOffset || end > buffer.length || end < start) fail(`文件内容越界: ${rel}`);
    const data = buffer.subarray(start, end);
    if (integrity) verifyIntegrity(rel, data, entry.integrity);
    result.set(rel, data);
  }
  return result;
}

function localSpecifiers(source) {
  const specs = [];
  // 去除注释与模板文本，避免示例 import 被当成真实依赖。
  source = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
  const patterns = [
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1].startsWith('.') || match[1].startsWith('/')) specs.push(match[1]);
    }
  }
  return specs;
}

function resolveLocal(from, specifier, entries) {
  if (specifier.startsWith('/')) fail(`禁止绝对本地导入: ${from} -> ${specifier}`);
  const cleanSpecifier = specifier.replace(/[?#].*$/, '');
  const base = normalize(path.posix.normalize(path.posix.join(path.posix.dirname(from), cleanSpecifier)));
  if (base === '..' || base.startsWith('../')) fail(`导入越出应用目录: ${from} -> ${specifier}`);
  const choices = path.posix.extname(base) ? [base] : [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}/index.js`];
  const found = choices.find(item => entries.has(item));
  if (!found) fail(`本地静态依赖缺失: ${from} -> ${specifier}`);
  return found;
}

export function verifyPreloadContract(entries) {
  const preload = entries.get('electron/platform-preload.js');
  if (!preload?.length) fail('electron/platform-preload.js 缺失或为空');
  const source = preload.toString('utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const bridge = source.match(/^\s*contextBridge\.exposeInMainWorld\(\s*['"]AgentChatDesktop['"]\s*,\s*\{([\s\S]*?)^\}\);/m)?.[1] || '';
  const missing = REQUIRED_PRELOAD_METHODS.filter(name => !new RegExp(`^[ \\t]+${name}\\s*:`, 'm').test(bridge));
  if (missing.length) fail('AgentChatDesktop preload 缺少关键方法: ' + missing.join(', '));
}
export function verifyEntries(entries) {
  if (!(entries instanceof Map)) fail('内部文件表无效');
  let pkg;
  try { pkg = JSON.parse(entries.get('package.json')?.toString('utf8')); }
  catch { fail('package.json 缺失或损坏'); }
  if (!pkg || typeof pkg.main !== 'string' || !pkg.main.trim()) fail('package.json 缺少 main');
  const required = new Set(REQUIRED_ENTRIES);
  required.add(normalize(pkg.main));
  for (const rel of required) {
    const data = entries.get(rel);
    if (!data || !data.length) fail(`必需入口缺失或为空: ${rel}`);
  }
  const queue = [...required];
  const visited = new Set();
  while (queue.length) {
    const rel = normalize(queue.shift());
    if (visited.has(rel)) continue;
    visited.add(rel);
    const data = entries.get(rel);
    if (!data || !data.length) fail(`依赖文件缺失或为空: ${rel}`);
    if (!textExtensions.has(path.posix.extname(rel))) continue;
    for (const specifier of localSpecifiers(data.toString('utf8'))) queue.push(resolveLocal(rel, specifier, entries));
  }
  verifyPreloadContract(entries);
  return { version: String(pkg.version || ''), main: normalize(pkg.main), checkedFiles: visited.size, totalFiles: entries.size };
}

export function directoryEntries(root) {
  const entries = new Map();
  const walk = rel => {
    const absolute = path.join(root, rel);
    for (const item of fs.readdirSync(absolute, { withFileTypes: true })) {
      const child = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) walk(child);
      else if (item.isFile()) entries.set(normalize(child), fs.readFileSync(path.join(root, child)));
    }
  };
  walk('');
  return entries;
}

export function verifyPackage(packagePath) {
  return withNoAsar(() => {
    const stat = fs.statSync(packagePath);
    const entries = stat.isDirectory()
      ? directoryEntries(packagePath)
      : readAsarEntries(fs.readFileSync(packagePath));
    return { ...verifyEntries(entries), layout: stat.isDirectory() ? 'directory' : 'asar', path: packagePath };
  });
}

export function resolveInstallLayout(resourcesRoot) {
  return withNoAsar(() => {
    const asar = path.join(resourcesRoot, 'app.asar');
    const directory = path.join(resourcesRoot, 'app');
    const hasAsar = fs.existsSync(asar) && fs.statSync(asar).isFile();
    const hasDirectory = fs.existsSync(directory) && fs.statSync(directory).isDirectory();
    if (!hasAsar && !hasDirectory) return null;
    // Electron resolves resources/app.asar first. Keep the inactive directory intact.
    return { layout: hasAsar ? 'asar' : 'directory', activePath: hasAsar ? asar : directory, hasAsar, hasDirectory, coexisting: hasAsar && hasDirectory };
  });
}

export function extractAsar(archivePath, outputRoot) {
  return withNoAsar(() => {
    const entries = readAsarEntries(fs.readFileSync(archivePath));
    verifyEntries(entries);
    fs.mkdirSync(outputRoot, { recursive: false });
    for (const [rel, data] of entries) {
      const target = path.join(outputRoot, ...rel.split('/'));
      if (!path.resolve(target).startsWith(path.resolve(outputRoot) + path.sep)) fail('解包路径越界');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    verifyPackage(outputRoot);
  });
}

export function redactDaemonLog(value) {
  return String(value || '').replace(/[A-Za-z]:\\[^\r\n"']+/g, '<path>')
    .replace(/(token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
    .replace(/https?:\/\/[^\s/]+/gi, '<host>').slice(-4000);
}

export async function waitForDaemon({ child, probePort, timeoutMs = 12000, intervalMs = 50, onLog = () => {} } = {}) {
  let output = '', exited = false, settled = false, timeout, poll;
  let resolveResult;
  const result = new Promise(resolve => { resolveResult = resolve; });
  const capture = chunk => { output = redactDaemonLog(output + chunk.toString()); onLog(output); };
  const finish = value => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout); clearTimeout(poll);
    child.removeListener('error', onError); child.removeListener('exit', onExit);
    if (!value.ok && !exited) try { child.kill(); } catch {}
    child.stdout?.destroy(); child.stderr?.destroy();
    resolveResult(value);
  };
  const onError = error => finish({ ok: false, error: error.message, log: output });
  const onExit = (code, signal) => { exited = true; finish({ ok: false, error: '守护进程提前退出 code=' + code + ' signal=' + (signal || 'none'), log: output }); };
  child.stdout?.on('data', capture); child.stderr?.on('data', capture);
  child.once('error', onError); child.once('exit', onExit);
  timeout = setTimeout(() => finish({ ok: false, error: '守护进程就绪超时 ' + timeoutMs + 'ms', log: output }), timeoutMs);
  const check = async () => {
    try {
      if (await probePort()) return finish({ ok: true, pid: child.pid, log: output });
    } catch { /* Retry until the bounded readiness deadline. */ }
    if (!settled) poll = setTimeout(check, intervalMs);
  };
  void check();
  if (child.exitCode !== null && child.exitCode !== undefined) onExit(child.exitCode, child.signalCode);
  return result;
}

function renameWithRetry(from, to, rename, retries = 8) {
  let last;
  for (let attempt = 0; attempt < retries; attempt++) {
    try { rename(from, to); return; }
    catch (error) { last = error; if (attempt + 1 < retries) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 125); }
  }
  throw last;
}

/** Stage, validate, back up and replace. Existing user data is never touched. */
export function installVerifiedArchive({ resourcesRoot, archivePath, rename = fs.renameSync } = {}) {
  return withNoAsar(() => {
    const layout = resolveInstallLayout(resourcesRoot);
    if (!layout) fail('未找到 resources/app.asar 或 resources/app');
    const stagedArchive = verifyPackage(archivePath); // Validate downloaded/synthesized bytes before staging.
    const tag = `.agentchat-update-${process.pid}-${Date.now()}`;
    const staging = path.join(resourcesRoot, `${tag}.staging${layout.layout === 'directory' ? '/app' : '/app.asar'}`);
    const backup = layout.activePath + '.bak';
    const previousBackup = backup + `.previous-${process.pid}-${Date.now()}`;
    let originalMoved = false;
    let backupMoved = false;
    let replacementInstalled = false;
    try {
      fs.mkdirSync(path.dirname(staging), { recursive: false });
      if (layout.layout === 'directory') extractAsar(archivePath, staging);
      else {
        fs.copyFileSync(archivePath, staging);
        verifyPackage(staging);
      }
      if (fs.existsSync(backup)) {
        verifyPackage(backup);
        renameWithRetry(backup, previousBackup, rename);
        backupMoved = true;
      }
      renameWithRetry(layout.activePath, backup, rename);
      originalMoved = true;
      try { renameWithRetry(staging, layout.activePath, rename); replacementInstalled = true; }
      catch (error) {
        renameWithRetry(backup, layout.activePath, rename);
        originalMoved = false;
        throw error;
      }
      verifyPackage(layout.activePath);
      if (originalMoved) fs.rmSync(path.dirname(staging), { recursive: true, force: true });
      if (backupMoved) fs.rmSync(previousBackup, { recursive: true, force: true });
      return { ...stagedArchive, layout: layout.layout, coexisting: layout.coexisting, backup };
    } catch (error) {
      // If anything failed after the old package moved, restore it; never remove a damaged backup silently.
      if (originalMoved && replacementInstalled && fs.existsSync(layout.activePath)) {
        try { renameWithRetry(layout.activePath, staging, rename); } catch { /* Keep both packages if the failed replacement cannot be moved. */ }
      }
      if (originalMoved && !fs.existsSync(layout.activePath)) {
        try { renameWithRetry(backup, layout.activePath, rename); originalMoved = false; } catch { /* surface original and restoration state */ }
      }
      if (backupMoved && !fs.existsSync(backup) && fs.existsSync(previousBackup)) {
        try { renameWithRetry(previousBackup, backup, rename); } catch {}
      }
      fs.rmSync(path.dirname(staging), { recursive: true, force: true });
      throw new Error(`${error.message}; 原安装${!originalMoved && fs.existsSync(layout.activePath) ? '已保留或恢复' : '需要人工恢复'}`);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const target = process.argv[2];
    if (!target) throw new Error('用法: node verify-agentchat-package.mjs <app.asar|app目录>');
    const result = verifyPackage(path.resolve(target));
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
