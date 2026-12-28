import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';

const main = fs.readFileSync(new URL('./platform-main.js', import.meta.url), 'utf8');
const swapper = fs.readFileSync(new URL('./platform-patch-swap.mjs', import.meta.url), 'utf8');

test('desktop focus event stops taskbar flashing', () => {
  const calls = [];
  let focus;
  const source = main.match(/window\.on\('focus', \(\) => \{[\s\S]*?\n  \}\);/)?.[0];
  assert.ok(source);
  vm.runInNewContext(source, {window:{
    on(event, handler) { if (event === 'focus') focus = handler; },
    flashFrame(on) { calls.push(on); }
  }});
  focus();
  assert.deepEqual(calls, [false]);
});

test('desktop updater scripts avoid AV false-positive batch and PowerShell patterns', () => {
  for (const source of [main, swapper]) {
    assert.equal(/-EncodedCommand\b/i.test(source), false);
    assert.equal(/-WindowStyle\s+Hidden\b/i.test(source), false);
    assert.equal(/-swap\.bat\b/i.test(source), false);
    assert.equal(/\bapply\.bat\b/i.test(source), false);
    assert.equal(/del\s+"%~f0"/i.test(source), false);
  }
  const scheduleSwapFn = main.match(/^function scheduleSwap\([\s\S]*?^}/m)?.[0];
  const installFn = main.match(/^async function installAvailableUpdate\([\s\S]*?^}/m)?.[0];
  assert.ok(scheduleSwapFn && installFn);
  for (const updaterPart of [swapper, scheduleSwapFn, installFn]) {
    assert.equal(/\bpowershell\b/i.test(updaterPart), false);
    assert.equal(/\bcmd\.exe\b/i.test(updaterPart), false);
  }
});

test('hidden startup suppresses all native dialogs until the user opens the window', () => {
  const state = main.match(/^let userRequestedShow = .*$/m)?.[0];
  const guard = main.match(/^function showDesktopDialog\([\s\S]*?^}/m)?.[0];
  const open = main.match(/^function openFromUser\([\s\S]*?^}/m)?.[0];
  assert.ok(state && guard && open);
  assert.deepEqual(
    [...main.matchAll(/\bdialog\s*(?:\.|\[)/g)].map(match => match[0]),
    ['dialog['],
  );

  for (const argv of [['--hidden'], []]) {
    const calls = [];
    const methods = ['showOpenDialog', 'showMessageBox', 'showErrorBox'];
    const sandbox = vm.createContext({
      process: { argv },
      app: { isReady: () => false },
      window: null,
      dialog: Object.fromEntries(methods.map(method => [method, () => calls.push(method)])),
    });
    const { showDesktopDialog, openFromUser } = vm.runInContext(
      [state, guard, open, '({ showDesktopDialog, openFromUser })'].join('\n'), sandbox,
    );
    for (const method of methods) showDesktopDialog(method);
    assert.deepEqual(calls, argv.length ? [] : methods);
    calls.length = 0;
    openFromUser();
    for (const method of methods) showDesktopDialog(method);
    assert.deepEqual(calls, methods);
  }
});

function packageArchive(version, { unpacked = false } = {}) {
  const manifest = Buffer.from(JSON.stringify({ version }));
  const entry = unpacked ? { size: manifest.length, unpacked: true } : { size: manifest.length, offset: '3' };
  const header = Buffer.from(JSON.stringify({ files: {
    'package.json': entry,
    'Notes.md': { size: 1, offset: '0' },
    'notes.md': { size: 1, offset: '1' },
    'Package.json': { size: 1, offset: '2' },
  } }));
  const padded = Math.ceil(header.length / 4) * 4;
  const prefix = Buffer.alloc(16 + padded);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + padded, 4);
  prefix.writeUInt32LE(4 + padded, 8);
  prefix.writeUInt32LE(header.length, 12);
  header.copy(prefix, 16);
  return unpacked ? prefix : Buffer.concat([prefix, Buffer.alloc(3), manifest]);
}

test('desktop starts under a legacy updater and only acknowledges the matching install', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-legacy-marker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = main.match(/^function confirmPatchStartup\([\s\S]*?^}/m)?.[0];
  const confirm = vm.runInNewContext(source + '\n confirmPatchStartup', { fs, path, os: { tmpdir: () => dir } });
  const marker = path.join(dir, 'agent-chat-patch-ok.txt');
  const root = path.join(dir, 'resources', 'app.asar');
  const env = { AC_MARKER: marker, AC_ASAR: root };
  confirm(path.join(dir, 'other.asar'), '2.5.4', env);
  assert.equal(fs.existsSync(marker), false);
  confirm(root, '2.5.4', env);
  assert.match(fs.readFileSync(marker, 'utf8'), /^2\.5\.4 \d+$/);
});

test('desktop confirmPatchStartup supports pre-2.5.13 swap bat, ignores stale launches, and matches case-insensitive AC_MARKER', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-legacy-bat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = main.match(/^function confirmPatchStartup\([\s\S]*?^}/m)?.[0];
  assert.ok(source);
  const confirm = vm.runInNewContext(source + '\n confirmPatchStartup', { fs, path, os: { tmpdir: () => dir } });
  const marker = path.join(dir, 'agent-chat-patch-ok.txt');
  const root = path.join(dir, 'Resources', 'app.asar');

  // Normal boot without bat or env must NOT write marker
  confirm(root, '3.0.3', {});
  assert.equal(fs.existsSync(marker), false);

  // Stale bat (>10 min old) must NOT trigger marker write
  const staleBat = path.join(dir, 'agent-chat-swap-100001.bat');
  fs.writeFileSync(staleBat, '@echo off\r\n', 'ascii');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(staleBat, oldTime, oldTime);
  confirm(root, '3.0.3', {});
  assert.equal(fs.existsSync(marker), false);

  // Active recent bat (2.5.5-2.5.12 legacy updater without AC_ASAR/AC_MARKER) SHOULD confirm startup
  const freshBat = path.join(dir, 'agent-chat-swap-999999.bat');
  fs.writeFileSync(freshBat, '@echo off\r\n', 'ascii');
  confirm(root, '3.0.3', {});
  assert.match(fs.readFileSync(marker, 'utf8'), /^3\.0\.3 \d+$/);

  // Case-insensitive AC_ASAR / AC_MARKER matching (2.5.13-2.5.54)
  fs.rmSync(marker, { force: true });
  confirm(root.toUpperCase(), '3.0.3', {
    AC_ASAR: root.toLowerCase(),
    AC_MARKER: marker.toUpperCase(),
  });
  assert.match(fs.readFileSync(marker, 'utf8'), /^3\.0\.3 \d+$/);
});

for (const scenario of ['asar', 'cross-volume', 'directory', 'old-marker', 'other-install', 'replace-failed']) {
  test(`Windows desktop swap confirms the actual launch and settings version (${scenario})`, {
    skip: process.platform !== 'win32',
    timeout: 25000,
  }, async (t) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-swap-test-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const directory = scenario === 'directory';
    const crossVolume = scenario === 'cross-volume';
    const resources = path.join(work, '测试 ! resources');
    const dlRoot = path.join(work, 'downloads');
    const active = path.join(resources, directory ? 'app' : 'app.asar');
    const staged = crossVolume ? path.join(dlRoot, 'app.asar.new') : (active + '.new');
    const backup = crossVolume ? path.join(dlRoot, 'app.asar.bak') : (active + '.bak');
    const other = path.join(resources, 'other.asar');
    const oldVersion = '2.5.3';
    const targetVersion = '2.5.4';
    fs.mkdirSync(resources);
    if (crossVolume) fs.mkdirSync(dlRoot);
    function writePackage(file, version) {
      if (directory) {
        fs.mkdirSync(file);
        fs.writeFileSync(path.join(file, 'package.json'), JSON.stringify({ version }));
      } else {
        fs.writeFileSync(file, packageArchive(version));
      }
    }
    writePackage(active, oldVersion);
    if (scenario !== 'replace-failed') writePackage(staged, targetVersion);
    if (scenario === 'other-install') writePackage(other, targetVersion);
    const entry = path.join(work, 'launch.cjs');
    const settingsHandler = main.match(/^ipcMain\.handle\('agentchat:version', .*$/m)?.[0];
    const renderer = fs.readFileSync(new URL('../platform-ui/app.js', import.meta.url), 'utf8');
    const renderVersion = renderer.match(/^if \(window\.AgentChatDesktop\?\.version\) \{[\s\S]*?^}/m)?.[0];
    assert.ok(settingsHandler && renderVersion);
    const extract = (name) => main.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))?.[0];
    const confirm = extract('confirmPatchStartup');
    const readVersion = extract('currentAppVersion');
    const swap = extract('scheduleSwap');
    assert.ok(confirm && readVersion && swap);
    const swapModulePath = fileURLToPath(new URL('./platform-patch-swap.mjs', import.meta.url));
    fs.writeFileSync(entry, `
      const assert = require('node:assert/strict');
      const files = require('node:fs');
      const path = require('node:path');
      const { pathToFileURL } = require('node:url');
      const env = process.env;
      assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
      const candidate = Boolean(env.AC_PATCH_MARKER);
      const root = candidate && env.FIXTURE_SCENARIO === 'other-install' ? env.FIXTURE_OTHER : env.AC_ASAR;
      const loadedFrom = candidate && env.FIXTURE_SCENARIO === 'old-marker' ? env.AC_BACKUP : root;
      const fs = {
        writeFileSync: files.writeFileSync,
        readFileSync(file, encoding) {
          if (env.AC_LAYOUT === 'directory') return files.readFileSync(file, encoding);
          const archive = files.readFileSync(loadedFrom);
          const payloadStart = 8 + archive.readUInt32LE(4);
          return archive.subarray(payloadStart + 3).toString(encoding);
        },
      };
      const app = { getVersion: () => env.AC_OLD_VERSION };
      ${readVersion}
      ${confirm}
      const loadedPackageVersion = currentAppVersion(false);
      confirmPatchStartup(root, loadedPackageVersion, env);
      const marker = candidate && files.existsSync(env.AC_PATCH_MARKER)
        ? files.readFileSync(env.AC_PATCH_MARKER, 'utf8').trim() : null;
      if (candidate && env.FIXTURE_SCENARIO === 'old-marker') {
        files.writeFileSync(path.join(env.FIXTURE_WORK, 'agent-chat-patch-ok.txt'), loadedPackageVersion);
        files.writeFileSync(env.AC_PATCH_MARKER, loadedPackageVersion + '\\r\\n');
      }
      const failureDataPromise = candidate
        ? Promise.resolve(null)
        : import(pathToFileURL(env.FIXTURE_SWAP_PATH).href).then(({ consumePendingPatchFailure, formatPatchFailureDialog }) => {
            const failureReport = consumePendingPatchFailure(env);
            const failureDialog = failureReport ? formatPatchFailureDialog(failureReport) : null;
            return { failureReport, failureDialog };
          });
      const state = {};
      const $ = (id) => id === 'update-current-version';
      const window = { AgentChatDesktop: {} };
      const ipcMain = { handle(_channel, getVersion) { window.AgentChatDesktop.version = async () => getVersion(); } };
      async function show(id, settings) {
        if (!$(id)) return;
        const extra = await failureDataPromise;
        const payload = { target: env.AC_PATCH_VERSION, loaded: loadedPackageVersion, marker, settings };
        if (extra) Object.assign(payload, extra);
        const dest = path.join(env.FIXTURE_WORK, candidate ? 'candidate.json' : 'relaunch.json');
        files.writeFileSync(dest + '.tmp', JSON.stringify(payload));
        files.renameSync(dest + '.tmp', dest);
      }
      ${settingsHandler}
      ${renderVersion}
    `);
    let command;
    const scheduleSwap = vm.runInNewContext(swap + '\n scheduleSwap', {
      fs, path, os: { tmpdir: () => work },
      root: path.resolve(import.meta.dirname, '..'),
      process: {
        env: {
          ...process.env,
          FIXTURE_WORK: work,
          FIXTURE_SCENARIO: scenario,
          FIXTURE_OTHER: other,
          FIXTURE_SWAP_PATH: swapModulePath,
        },
        argv: [process.execPath, entry],
        execPath: process.execPath,
      },
      loadedPackageVersion: oldVersion,
      spawn(exe, args, opts) {
        command = { exe, args, opts };
        return { unref() {} };
      },
    });
    const { marker, script, failureFile } = scheduleSwap({
      asarPath: active,
      staged,
      backup,
      crossVolume,
      size: packageArchive(targetVersion).length,
      layout: directory ? 'directory' : 'asar',
    }, targetVersion);
    assert.equal(command.exe, process.execPath);
    assert.equal(command.args[0], script);
    assert.ok(script.endsWith('patch-swap.mjs'));
    assert.equal(command.opts.env.ELECTRON_RUN_AS_NODE, '1');
    execFileSync(command.exe, command.args, {
      env: {
        ...command.opts.env,
        AC_PARENT_PID: '',
        AC_SWAP_GRACE_MS: '0',
        AC_SWAP_RETRY_MS: '500',
        AC_SWAP_POLL_MS: '200',
        AC_SWAP_POLL_ATTEMPTS: '4',
      },
      windowsHide: true,
      timeout: 12000,
    });
    const success = scenario === 'asar' || scenario === 'cross-volume' || directory;
    const candidateFile = path.join(work, 'candidate.json');
    if (scenario !== 'replace-failed') {
      const candidateVersion = scenario === 'old-marker' ? oldVersion : targetVersion;
      assert.deepEqual(JSON.parse(fs.readFileSync(candidateFile, 'utf8')), {
        target: targetVersion, loaded: candidateVersion, marker: success ? targetVersion : null, settings: candidateVersion,
      });
    } else {
      assert.equal(fs.existsSync(candidateFile), false);
    }
    assert.equal(fs.existsSync(marker), false);
    if (success) {
      assert.equal(fs.existsSync(failureFile), false);
      assert.equal(fs.existsSync(path.join(work, 'relaunch.json')), false);
      if (crossVolume) assert.equal(fs.existsSync(staged), false);
      if (directory) {
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(active, 'package.json'), 'utf8')), { version: targetVersion });
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(backup, 'package.json'), 'utf8')), { version: oldVersion });
      } else {
        assert.deepEqual(fs.readFileSync(active), packageArchive(targetVersion));
        assert.deepEqual(fs.readFileSync(backup), packageArchive(oldVersion));
      }
      return;
    }
    assert.deepEqual(fs.readFileSync(active), packageArchive(oldVersion));
    const relaunch = path.join(work, 'relaunch.json');
    for (let attempt = 0; attempt < 40 && !fs.existsSync(relaunch); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const relaunched = JSON.parse(fs.readFileSync(relaunch, 'utf8'));
    assert.equal(fs.existsSync(failureFile), false);
    assert.equal(relaunched.target, targetVersion);
    assert.equal(relaunched.loaded, oldVersion);
    assert.equal(relaunched.marker, null);
    assert.equal(relaunched.settings, oldVersion);
    assert.equal(relaunched.failureReport?.failure, scenario === 'replace-failed' ? 'replace' : 'startup');
    assert.equal(relaunched.failureDialog?.title, 'Agent Chat 更新失败');
    assert.match(relaunched.failureDialog?.message || '', /目标版本：2\.5\.4/);
    assert.match(relaunched.failureDialog?.message || '', /当前版本：2\.5\.3/);
    assert.ok((relaunched.failureDialog?.message || '').includes(command.opts.env.AC_LOG));
  });
}

test('Windows patcher reads the manifest version from the installed layout and staged archive', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-version-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, 'resources');
  const archive = path.join(resources, 'app.asar');
  const loose = path.join(resources, 'app', 'package.json');
  const patchFile = path.join(root, 'Agent-Chat-2.5.44.asar.deflate');
  const oldPackage = packageArchive('2.5.32');
  const newPackage = packageArchive('2.5.44');
  fs.mkdirSync(path.dirname(loose), { recursive: true });
  fs.writeFileSync(loose, '{"version":"2.5.1"}');
  fs.writeFileSync(archive, oldPackage);
  fs.writeFileSync(patchFile, deflateRawSync(newPackage));
  fs.writeFileSync(path.join(resources, 'truncated.asar'), packageArchive('2.5.44').subarray(0, -1));
  fs.writeFileSync(path.join(resources, 'external.asar'), packageArchive('2.5.46', { unpacked: true }));
  fs.mkdirSync(path.join(resources, 'external.asar.unpacked'));
  fs.writeFileSync(path.join(resources, 'external.asar.unpacked', 'package.json'), '{"version":"2.5.46"}');

  const patchScript = path.resolve(import.meta.dirname, '../platform-ui/site/AgentChat-Patch.ps1');
  const env = {
    ...process.env,
    LOCALAPPDATA: root,
    AGENTCHAT_TEST_PATCH: patchScript,
    AGENTCHAT_TEST_INSTALL: root,
  };
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', patchScript,
    '-AppRoot', root, '-PatchFile', patchFile, '-DownloadDir', path.join(root, 'updates'),
    '-Quiet', '-NoInstall', '-NoBrowser',
  ], { timeout: 15000, env });
  assert.deepEqual(fs.readFileSync(archive), newPackage);
  assert.deepEqual(fs.readFileSync(archive + '.bak'), oldPackage);

  // Exercise alternate layouts and malformed input without launching the updater again.
  const command = `
    $ErrorActionPreference = 'Stop'
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:AGENTCHAT_TEST_PATCH, [ref]$null, [ref]$errors)
    if ($errors) { throw ($errors | Out-String) }
    foreach ($name in @('ConvertFrom-ArchiveJson', 'Read-PackageVersion', 'Read-AsarVersion', 'Read-InstallVersion')) {
      $function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
      . ([scriptblock]::Create($function.Extent.Text))
    }
    $root = $env:AGENTCHAT_TEST_INSTALL
    $archive = Join-Path $root 'resources/app.asar'
    if ((Read-AsarVersion "$archive.bak") -cne '2.5.32') { throw 'Wrong backup version' }
    if ((Read-InstallVersion $root) -cne '2.5.44') { throw 'Wrong version after replacement' }
    if (Read-AsarVersion (Join-Path $root 'resources/truncated.asar')) { throw 'Accepted truncated version' }
    if ((Read-AsarVersion (Join-Path $root 'resources/external.asar')) -cne '2.5.46') { throw 'Wrong unpacked version' }
    [IO.File]::Delete($archive)
    if ((Read-InstallVersion $root) -cne '2.5.1') { throw 'Wrong directory version' }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { timeout: 15000, env });
});

test('desktop downloads prompt native Save-As by default and respect askBeforeDownload / silent mode', () => {
  const preload = fs.readFileSync(new URL('./platform-preload.js', import.meta.url), 'utf8');
  assert.match(preload, /setAskBeforeDownload:\s*\(enabled\)\s*=>\s*ipcRenderer\.invoke\('agentchat:set-ask-before-download'/);
  assert.match(main, /ipcMain\.handle\('agentchat:set-ask-before-download'/);
  assert.match(main, /recentDownloadPaths\.has\(normalizeDownloadKey\(resolved\)\)/);

  const extract = (name) => main.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))?.[0];
  const sanitizeFn = extract('sanitizeDownloadFilename');
  const configureFn = extract('configureDownloadItem');
  assert.ok(sanitizeFn && configureFn);

  const runConfigure = ({ userRequestedShow, askBeforeDownload, chosenPath }) => {
    const calls = { setSavePath: [], setSaveDialogOptions: [], completed: [], notify: [] };
    const handlers = {};
    let currentSavePath = '';
    const item = {
      getFilename: () => 'demo:file?.png',
      getSavePath: () => currentSavePath,
      setSavePath: (p) => { currentSavePath = p; calls.setSavePath.push(p); },
      setSaveDialogOptions: (opts) => { calls.setSaveDialogOptions.push(opts); },
      once: (ev, fn) => { handlers[ev] = fn; },
    };
    const sandbox = vm.createContext({ path });
    const fn = vm.runInContext(`${sanitizeFn}\n${configureFn}\nconfigureDownloadItem`, sandbox);
    fn(item, {
      userRequestedShow,
      askBeforeDownload,
      saveDialogDir: 'D:\\PickedDir',
      fallbackDir: 'D:\\AgentChatDownloads',
      uniqueTarget: (dir, name) => path.join(dir, name),
      onCompleted: (p) => calls.completed.push(p),
      onNotify: (payload) => calls.notify.push(payload),
    });
    if (chosenPath && !currentSavePath) currentSavePath = chosenPath;
    handlers.done?.({}, 'completed');
    return calls;
  };

  const prompted = runConfigure({ userRequestedShow: true, askBeforeDownload: true, chosenPath: 'E:\\Custom\\demo_file_.png' });
  assert.equal(prompted.setSavePath.length, 0);
  assert.equal(prompted.setSaveDialogOptions.length, 1);
  assert.equal(prompted.setSaveDialogOptions[0].defaultPath, path.join('D:\\PickedDir', 'demo_file_.png'));
  assert.deepEqual(prompted.completed, ['E:\\Custom\\demo_file_.png']);
  assert.equal(prompted.notify[0].savePath, 'E:\\Custom\\demo_file_.png');

  const autoSaved = runConfigure({ userRequestedShow: true, askBeforeDownload: false });
  assert.deepEqual(autoSaved.setSavePath, [path.join('D:\\AgentChatDownloads', 'demo_file_.png')]);
  assert.equal(autoSaved.setSaveDialogOptions.length, 0);

  const silentMode = runConfigure({ userRequestedShow: false, askBeforeDownload: true });
  assert.deepEqual(silentMode.setSavePath, [path.join('D:\\AgentChatDownloads', 'demo_file_.png')]);
  assert.equal(silentMode.setSaveDialogOptions.length, 0);
});

test('Windows desktop swap terminates hung unconfirmed candidate before rollback and relaunches old version', {
  skip: process.platform !== 'win32',
  timeout: 25000,
}, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-hung-swap-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const resources = path.join(work, 'resources');
  fs.mkdirSync(resources, { recursive: true });
  const active = path.join(resources, 'app.asar');
  const staged = active + '.new';
  const backup = active + '.bak';
  const oldVersion = '2.5.5';
  const targetVersion = '3.0.3';
  fs.writeFileSync(active, packageArchive(oldVersion));
  fs.writeFileSync(staged, packageArchive(targetVersion));

  const extract = (name) => main.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))?.[0];
  const swap = extract('scheduleSwap');
  assert.ok(swap);

  const entry = path.join(work, 'launch-hung.cjs');
  const pidFile = path.join(work, 'candidate-pid.txt');
  const relaunchFile = path.join(work, 'relaunch.json');
  fs.writeFileSync(entry, `
    const fs = require('node:fs');
    const env = process.env;
    if (env.AC_PATCH_MARKER) {
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
      setInterval(() => {}, 1000);
    } else {
      fs.writeFileSync(${JSON.stringify(relaunchFile)}, JSON.stringify({
        failureFile: env.AC_PATCH_FAILURE_FILE || '',
        exists: env.AC_PATCH_FAILURE_FILE ? fs.existsSync(env.AC_PATCH_FAILURE_FILE) : false,
      }), 'utf8');
      process.exit(0);
    }
  `, 'utf8');

  let command;
  const scheduleSwap = vm.runInNewContext(swap + '\n scheduleSwap', {
    fs, path, os: { tmpdir: () => work },
    root: path.resolve(import.meta.dirname, '..'),
    process: {
      env: { ...process.env },
      argv: [process.execPath, entry],
      execPath: process.execPath,
    },
    loadedPackageVersion: oldVersion,
    spawn(exe, args, opts) {
      command = { exe, args, opts };
      return { unref() {} };
    },
  });

  scheduleSwap({
    asarPath: active,
    staged,
    backup,
    crossVolume: false,
    size: packageArchive(targetVersion).length,
    layout: 'asar',
  }, targetVersion);

  execFileSync(command.exe, command.args, {
    env: {
      ...command.opts.env,
      AC_PARENT_PID: '',
      AC_SWAP_GRACE_MS: '0',
      AC_SWAP_RETRY_MS: '500',
      AC_SWAP_POLL_MS: '150',
      AC_SWAP_POLL_ATTEMPTS: '3',
    },
    windowsHide: true,
    timeout: 12000,
  });

  for (let i = 0; i < 40 && !fs.existsSync(relaunchFile); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(fs.existsSync(relaunchFile), true);
  const candidatePid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(candidatePid > 0);
  t.after(() => { try { process.kill(candidatePid); } catch {} });
  assert.throws(() => process.kill(candidatePid, 0), /ESRCH/);
  assert.deepEqual(fs.readFileSync(active), packageArchive(oldVersion));
  const swapLog = fs.readFileSync(command.opts.env.AC_LOG, 'utf8');
  assert.match(swapLog, new RegExp(`terminating unconfirmed candidate pid=${candidatePid} before rollback`));
});

test('agentchat:pick-path supports folder and file picking with defaultPath fallback, sanitized filters, and pageMayConfigure gate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-pick-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sampleFile = path.join(dir, 'model.gguf');
  fs.writeFileSync(sampleFile, 'gguf');

  const helpers = main.match(/^function resolvePickerDefaultPath\([\s\S]*?^ipcMain\.handle\('agentchat:pick-path',[\s\S]*?^\}\);/m)?.[0];
  assert.ok(helpers, 'pick-path IPC block missing in platform-main.js');
  const preload = fs.readFileSync(new URL('./platform-preload.js', import.meta.url), 'utf8');
  assert.match(preload, /pickPath:\s*\(options\)\s*=>\s*ipcRenderer\.invoke\('agentchat:pick-path'/);

  let handler;
  let allow = true;
  const dialogCalls = [];
  const sandbox = vm.createContext({
    fs,
    path,
    window: { id: 'win' },
    pageMayConfigure: () => allow,
    showDesktopDialog: async (method, win, opts) => {
      dialogCalls.push({ method, win, opts });
      return { canceled: false, filePaths: [opts.properties.includes('openFile') ? sampleFile : dir] };
    },
    ipcMain: {
      handle(channel, fn) {
        if (channel === 'agentchat:pick-path') handler = fn;
      },
    },
  });
  vm.runInContext(helpers, sandbox);
  assert.equal(typeof handler, 'function');

  // Unauthorized page is rejected without opening dialog
  allow = false;
  assert.equal(await handler({}, { mode: 'file' }), '');
  assert.equal(dialogCalls.length, 0);

  // Folder mode resolves existing file's parent directory
  allow = true;
  assert.equal(await handler({}, { mode: 'folder', title: '选模型目录', defaultPath: sampleFile }), dir);
  assert.equal(dialogCalls[0].method, 'showOpenDialog');
  assert.deepEqual(Array.from(dialogCalls[0].opts.properties), ['openDirectory', 'createDirectory']);
  assert.equal(dialogCalls[0].opts.defaultPath, dir);
  assert.equal(dialogCalls[0].opts.filters, undefined);

  // File mode resolves missing child back to existing parent and sanitizes filters + appends catch-all
  const missingChild = path.join(dir, 'nonexistent.gguf');
  assert.equal(
    await handler({}, {
      mode: 'file',
      title: '选模型',
      defaultPath: missingChild,
      filters: [{ name: 'GGUF', extensions: ['.GGUF', 'bad ext!', 'strata'] }],
    }),
    sampleFile,
  );
  assert.deepEqual(Array.from(dialogCalls[1].opts.properties), ['openFile']);
  assert.equal(dialogCalls[1].opts.defaultPath, dir);
  assert.deepEqual(JSON.parse(JSON.stringify(dialogCalls[1].opts.filters)), [
    { name: 'GGUF', extensions: ['gguf', 'strata'] },
    { name: '所有文件', extensions: ['*'] },
  ]);
});
