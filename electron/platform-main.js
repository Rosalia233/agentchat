// 2026-11-14 致命修复：本机 Bot 服务与请求转发。
//   这两个模块原来在包里但从来没被引用 —— 导致「接入本机 QQ Agent」点了没反应。
import { DesktopLocalServices } from '../src/platform-desktop-local-service.js';
import { DesktopBotProxy } from '../src/platform-desktop-bot-proxy.js';
import { PluginRuntime } from '../src/platform-plugin-runtime.js';
// Agent Chat 桌面壳。只负责本地平台与聊天 UI，不读取、托管或迁移 QQA 的记忆。
//
// 这台机器现在要当"服务器"用，所以壳子额外管四件事：
//   1. 开机自启（默认开，可在设置里关）
//   2. 阻止系统因为"空闲"把进程挂起（显示器可以睡，进程不能睡）
//   3. 固定网址隧道的连通性由 platform-server 自己维持，这里只保证进程活着
//   4. 自动更新：下载 → 校验 → 静默装 → 自动重启
import { app, BrowserWindow, Tray, Menu, clipboard, nativeImage, shell, ipcMain, powerSaveBlocker, dialog, session, screen, nativeTheme, net as electronNet } from 'electron';

import path from 'node:path';
import { probePlatform as probePort, platformStatus, shareServiceStart } from '../src/platform-service-probe.js';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { downloadUpdate } from './platform-update-download.mjs';
import { applyArchiveDelta } from './platform-update-delta.mjs';
import { verifyPackage, resolveInstallLayout, extractAsar } from '../scripts/verify-agentchat-package.mjs';
import { consumePendingPatchFailure, formatPatchFailureDialog } from './platform-patch-swap.mjs';
import { resolveWindowBounds, readSavedBounds, writeSavedBounds } from './platform-window-bounds.mjs';
import { bootSplashHtml, windowBackground, readUiTheme, readUiThemeProfile, writeUiTheme } from './platform-boot-splash.mjs';
import https from 'node:https';
import http from 'node:http';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { windowsDrives, volumeStats, within } from '../src/platform-async-io.js';
const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';

// ── 2026-11-11：系统代理兜底 ─────────────────────────────────────
// 症状：客户端卡在「连不上服务器，可以重试或先用本机」，但同一个网址用浏览器/curl 打得开。
// 根因：Windows 系统代理指向了一个已经关掉的代理软件（比如 127.0.0.1:65532 没程序监听），
//       Chromium 默认走系统代理，于是所有请求都失败。
//
// 处理策略（启动时跑一次）：
//   1. 读系统代理配置
//   2. 探测代理端口——端口都没人听，直接判定死代理，切直连
//   3. 端口活着，再用 Electron 自己的网络栈（走代理）试连；连不上就切直连
//   4. 不改用户任何系统设置，只影响本进程的 session
const PROXY_PROBE_TIMEOUT = 3500;

/** 读 Windows 系统代理（只读，不改用户设置）。 */
async function systemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const {stdout:out} = await execFileAsync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

/**
 * 从代理字符串里取 host:port。
 * 支持三种写法：
 *   http://127.0.0.1:65532
 *   http=127.0.0.1:65532;https=127.0.0.1:65532
 *   127.0.0.1:65532
 */
function proxyHostPort(proxy) {
  if (!proxy) return null;
  // 取第一段（多段配置用分号分隔，优先 https 段）
  const prefer = /https=([^;]+)/i.exec(proxy);
  const raw = prefer ? prefer[1] : proxy.split(';')[0];
  const m = /(?:https?:\/\/)?([^;:\/\s]+):(\d+)/i.exec(raw);
  if (!m) return null;
  const host = m[1] === 'localhost' ? '127.0.0.1' : m[1];
  const port = Number(m[2]);
  return port > 0 ? { host, port } : null;
}

/** 代理端口有没有程序在听。ECONNREFUSED / 超时都算死。 */
function proxyPortDead(proxy) {
  const hp = proxyHostPort(proxy);
  if (!hp) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.connect({ host: hp.host, port: hp.port });
    const finish = (dead) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(dead);
    };
    sock.setTimeout(1500);
    sock.once('connect', () => finish(false));        // 活着
    sock.once('timeout', () => finish(true));         // 无响应 → 死
    sock.once('error', () => finish(true));           // 拒绝 → 死
    setTimeout(() => finish(true), 2500);             // 兜底
  });
}

/** 用 Electron 自己的网络栈请求（会走 session 的代理设置）。 */
function probeViaSession(url) {
  return new Promise((resolve) => {
    try {
      const req = electronNet.request({ method: 'GET', url: url + '/api/update/check?platform=win', session: session.defaultSession });
      let done = false;
      const finish = (ok) => { if (done) return; done = true; try { req.abort(); } catch {} resolve(ok); };
      const timer = setTimeout(() => finish(false), PROXY_PROBE_TIMEOUT);
      req.on('response', (res) => {
        clearTimeout(timer);
        // 2xx/4xx 都算"网络通"，5xx 才算服务器问题
        res.on('data', () => {});
        res.on('end', () => finish(res.statusCode < 500));
        res.on('error', () => finish(false));
      });
      req.on('error', () => { clearTimeout(timer); finish(false); });
      req.end();
    } catch { resolve(false); }
  });
}

/** 用 Node 直连（不走代理）。用于对照判断"是不是代理的锅"。 */
async function probeDirect(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROXY_PROBE_TIMEOUT);
    const res = await fetch(url + '/api/update/check?platform=win', { signal: controller.signal, cache: 'no-store' });
    clearTimeout(timer);
    return res.status < 500;
  } catch { return false; }
}

/**
 * 启动时调用。返回最终用的模式说明，方便打日志。
 * 会就地修改 session.defaultSession 的代理设置。
 */
async function resolveProxyForSession(base) {
  const proxy = await systemProxy();
  if (!proxy) return 'no-system-proxy';

  // 尊重用户显式强制代理配置（不静默绕过）
  if (process.env.QQA_FORCE_PROXY === '1' || process.env.AGENTCHAT_FORCE_PROXY === '1') {
    return 'explicit-user-proxy';
  }
  // 优先尝试直连 AgentChat 服务端，避免代理节点抖动导致协作室/中继超时
  const directFirst = await probeDirect(base);
  if (directFirst) {
    console.log('[proxy] 直连服务器畅通，优先切直连绕过系统代理：', proxy);
    await session.defaultSession.setProxy({ mode: 'direct' });
    return 'prefer-direct-ok';
  }

  if (await proxyPortDead(proxy)) {
    console.log('[proxy] 系统代理端口没人监听，切直连：', proxy);
    await session.defaultSession.setProxy({ mode: 'direct' });
    return 'dead-proxy-direct';
  }

  // 直连不通时再尝试系统代理
  const viaProxy = await probeViaSession(base);
  if (viaProxy) return 'proxy-fallback-ok';

  // 代理和直连都连不上，保持系统默认交给上层重试逻辑
  console.log('[proxy] 直连和代理都连不上，保持系统默认');
  return 'both-failed';
}




const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const loadedPackageVersion = currentAppVersion(false);
const dataDir = path.join(app.getPath('userData'), 'platform');
// 从开发版（agent-chat-desktop）升级上来的话，把账号和 Bot 一起搬过来，不用重新注册。
try {
  const legacy = path.join(app.getPath('appData'), 'agent-chat-desktop', 'platform');
  // 空目录不算"已经有数据"（首次启动会先建个空壳），只有真存在 accounts.json 才算。
  const hasOwn = fs.existsSync(path.join(dataDir, 'accounts.json'));
  if (!hasOwn && fs.existsSync(path.join(legacy, 'accounts.json'))) {
    fs.cpSync(legacy, dataDir, { recursive: true });
    console.log('[data] 已迁移开发版数据:', legacy, '->', dataDir);
  }
} catch (error) { console.error('[data] 迁移失败:', error); }
fs.mkdirSync(dataDir, { recursive: true });
process.env.QQA_PLATFORM_DATA_DIR = dataDir;
process.env.QQA_DESKTOP_APP = '1';
// 监听所有网卡：手机在同一个 Wi-Fi 下用「http://电脑IP:3320」直接访问，功能与桌面完全一致。
process.env.QQA_PLATFORM_HOST ||= '0.0.0.0';
process.env.QQA_PLATFORM_PORT ||= '3320';
// 电脑当服务器：就算还没配固定域名，也要有一条能用的公网地址，不能让用户手动点。
process.env.QQA_PLATFORM_AUTO_TUNNEL ||= '1';
// 安装包里带了 cloudflared：一键公网访问不用现下 55MB（国内直连 GitHub 很慢）。
for (const candidate of [
  path.join(process.resourcesPath || '', 'cloudflared.exe'),
  path.join(root, 'vendor', 'cloudflared.exe')
]) {
  if (candidate && fs.existsSync(candidate)) { process.env.QQA_PLATFORM_CLOUDFLARED = candidate; break; }
}

let PORT = Number(process.env.QQA_PLATFORM_PORT) || 3320;
const SETTINGS_FILE = path.join(dataDir, 'desktop.json');
const UPDATE_INTERVAL = 30 * 60 * 1000;

let window = null;
let tray = null;
let quitting = false;
let platformServer = null;
let retryActiveWindowLoad = null;
// 静默启动期间，加载失败和超时均不能抢占焦点。
let userRequestedShow = !process.argv.includes('--hidden');

function showDesktopDialog(method, ...args) {
  if (userRequestedShow) return dialog[method](...args);
}

/**
 * 2026-11-14：版本变化时清一次网络缓存。
 *
 * 用户反馈界面完全没样式（元素堆叠、多个页面同时显示）。
 * 根因：nginx 之前给 .css/.js 设了 max-age=3600，
 *      某次 style.css 加载不完整被浏览器缓存了 1 小时。
 *
 * 修法：客户端记录上次运行的版本，版本变了就清一次缓存。
 *      这样每次更新客户端旧缓存自动失效，不用用户手动 Ctrl+F5。
 */
const clearCacheOnVersionChange = async () => {
  try {
    const stampFile = path.join(app.getPath('userData'), 'version-stamp.json');
    const current = currentAppVersion();
    let last = '';
    try { last = JSON.parse(fs.readFileSync(stampFile, 'utf8')).version || ''; } catch { /* 第一次 */ }
    if (last === current) return;
    console.log('[cache] 版本变化 ' + (last || '(首次)') + ' -> ' + current + '，清理缓存');
    try { await session.defaultSession.clearCache(); } catch (e) { console.warn('[cache] clearCache 失败:', e.message); }
    try { fs.writeFileSync(stampFile, JSON.stringify({ version: current, at: Date.now() }), 'utf8'); } catch (e) { console.warn('[cache] 写版本标记失败:', e.message); }
  } catch (e) {
    console.warn('[cache] 版本检查失败:', e.message);
  }
};

/**
 * 本机 Bot 自动绑定。
 * 启动器生成的令牌存在 <本机数据目录>/.web-bot-token，
 * 这里在打开页面前读出来，拼成 #local-bots=<json>，
 * 前端 local-bots-web.js 会自动接管并把 /api/apibots 转到本机。
 *
 * 这样用户只要开着本机服务，双击客户端就能用本机模型，
 * 不需要再运行任何脚本、不需要手动点「接入本机迁移 Bot」。
 */
const localBotBinding = () => {
  const mainDir = path.dirname(fileURLToPath(import.meta.url));
  const winDriveCandidates = process.platform === 'win32'
    ? ['D', 'C', 'E'].map((d) => `${d}:\\AgentChat-LocalBots\\platform`)
    : [];
  const candidates = [
    process.env.QQA_PLATFORM_DATA_DIR || '',
    path.resolve(mainDir, '..', '..', 'platform'),
    ...winDriveCandidates,
    path.join(process.env.LOCALAPPDATA || '', 'AgentChat-LocalBots', 'platform'),
    path.join(os.homedir(), 'AgentChat-LocalBots', 'platform'),
    path.join(os.homedir(), '.agentchat-bridge', 'data'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      const file = path.join(dir, '.web-bot-token');
      if (!fs.existsSync(file)) continue;
      const token = fs.readFileSync(file, 'utf8').trim();
      if (!/^[a-f0-9]{64}$/.test(token)) continue;
      // ownerId 从 accounts.json 读，读不到就用默认主人
      let ownerId = '21240935';
      try {
        const acc = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
        // 优先 accounts[].ownerId（平台自己的字段），否则取第一个账号 id
        const list = Array.isArray(acc.accounts) ? acc.accounts : [];
        const withOwner = list.find((a) => a && a.ownerId);
        if (withOwner) ownerId = String(withOwner.ownerId);
        else if (list[0]?.id) ownerId = String(list[0].id);
      } catch { /* 用默认 */ }
      return { token, ownerId, dir };
    } catch { /* 换下一个 */ }
  }
  return null;
};

/**
 * 2026-11-14 致命修复：本机 Bot 服务。
 *
 * 原来「接入」依赖用户事先跑一个 3322 端口的服务 + 预置 .web-bot-token，
 * 全新安装的用户 100% 失败（点击无反应）。
 *
 * 现在由 DesktopLocalServices 自己管：
 *   · 首次接入 → 自动建数据目录、写凭据、挑随机端口、拉起本机服务
 *   · 之后 → 复用已保存的 native-service.json
 */
const localRoot = process.env.QQA_LOCAL_ROOT
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AgentChat-LocalBots');

/**
 * 2026-11-15 致命修复：把本机服务 worker 从 asar 里解出来。
 *
 * 打包后 root 指向 app.asar 内部。用 ELECTRON_RUN_AS_NODE 启动的纯 Node
 * 不认识 .asar 归档，读里面的 .mjs 直接 ENOTDIR —— worker 起不来，
 * 用户看到的就是「本机 Bot 服务启动超时」。
 *
 * 这里用 Electron 主进程的 fs（原生支持 asar）把 worker + src + 运行时依赖
 * 解到 <userData>/native-worker/，再把真实文件路径交给 DesktopLocalServices。
 * 开发模式（root 不以 .asar 结尾）直接用原路径，不做拷贝。
 */
function resolveWorkerPath() {
  const asarRoot = root.toLowerCase().endsWith('.asar') ? root : '';
  const direct = path.join(root, 'scripts', 'platform-local-bots-service.mjs');
  if (!asarRoot) return direct;

  const outDir = path.join(app.getPath('userData'), 'native-worker');
  const outWorker = path.join(outDir, 'scripts', 'platform-local-bots-service.mjs');
  const stamp = path.join(outDir, '.stamp.json');
  const version = currentAppVersion();
  try {
    const prior = JSON.parse(fs.readFileSync(stamp, 'utf8'));
    if (prior.version === version && fs.existsSync(outWorker)) return outWorker;
  } catch { /* 首次或版本变了，重新解 */ }

  // Electron 的 fs 原生能读 asar 里的文件；纯 Node 不能。
  const copyOne = (rel) => {
    const from = path.join(asarRoot, rel);
    const to = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, fs.readFileSync(from));
  };

  try {
    fs.rmSync(outDir, { recursive: true, force: true });
    copyOne('scripts/platform-local-bots-service.mjs');

    // worker import 的 src 全部带上。
    // 注意：除了 .js/.mjs/.json，还有 .cjs（platform-world-*.cjs 之类），
    //   第一版只拷 .js/.mjs/.json，漏了 .cjs，worker 一启动就 ERR_MODULE_NOT_FOUND。
    //
    // 2026-11-15 二次修复：platform-friend-town.js 会
    //   readFileSync(new URL('../platform-ui/fish/resident-roster-v7.js', import.meta.url))
    //   少这个文件 worker 启动就 ENOENT。只拷这一个文件，不整个 platform-ui（太大）。
    const walk = (rel) => {
      const abs = path.join(asarRoot, rel);
      for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
        const r = rel + '/' + e.name;
        if (e.isDirectory()) walk(r);
        else copyOne(r);
      }
    };
    walk('src');
    for (const rel of [
      'platform-ui/fish/resident-roster-v7.js'
    ]) {
      try { copyOne(rel); } catch (e) { console.warn('[worker] 附加文件失败 ' + rel + ':', e.message); }
    }

    // 运行时依赖
    for (const dep of ['ws', 'undici', 'js-yaml']) {
      const rel = 'node_modules/' + dep;
      try {
        const walkDep = (r) => {
          const abs = path.join(asarRoot, r);
          for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
            const rr = r + '/' + e.name;
            if (e.isDirectory()) walkDep(rr);
            else if (!/\.node$/i.test(e.name)) copyOne(rr);
          }
        };
        walkDep(rel);
      } catch (error) {
        console.warn('[worker] 依赖拷贝失败 ' + dep + ':', error.message);
      }
    }

    fs.writeFileSync(stamp, JSON.stringify({ version, at: Date.now() }), 'utf8');
    console.log('[worker] 已解包:', outWorker);
    return outWorker;
  } catch (error) {
    console.warn('[worker] 解包失败，退回 asar 路径:', error.message);
    return direct;
  }
}

const localServices = new DesktopLocalServices({
  rootDir: localRoot,
  runtime: process.execPath,
  worker: resolveWorkerPath(),
  cloudBase: () => apiBase(),
  legacyBinding: localBotBinding,
  serviceVersion: 'native-service-1'
});
const botProxy = new DesktopBotProxy({ services: localServices });

let sleepBlocker = null;
let updateTimer = null;
let pendingUpdate = null;

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {}; } catch { return {}; }
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try {
    const temp = `${SETTINGS_FILE}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(temp, SETTINGS_FILE);
  } catch (error) { console.error('[settings] 写入失败:', error.message); }
  return next;
}

/**
 * 2026-11-15 修复托盘图标看不到：
 *   原实现只读 1024x1024 的 icon.png 再 resize(32)，
 *   任何一步失败就 createEmpty() → Tray 变成 0x0 → 托盘区空白。
 *   现在三级降级：ico（Windows 原生多尺寸）→ png+resize → 内联保底图。
 */
const FALLBACK_TRAY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABRUlEQVR42sXX+ypEURQG8O9JxmWMGWOM4XFcQi4hl5BLCHkmIhGJSCQiEYnkNT5FTvscs89Za5vO/ur3z9mrb68/zwYsyXRtsZYgSaZ7m2moenldzw7TFL68d5c+BAvU9+3Rh2CBhv59+vBz+cABfULj4CFdROPag+zQEV1E49qD7PAxXfxZwLEHTSMn1LLFpQu50VNq2eLShdzYGbWsCzh0oXn8nBpJ0fYhP3FBjaRo+5CfvKRG4gLKPhSmrqhhJu6bFArT15SSRtOJlpkbSkmj6URx9pZSZjRncVCcu6NENNpzG7TO31MiGu25DUoLD5Qw85+ZKJQWHykRKhfMxM2Z0Lb0RAkzkpm4ORPKy8+UMFOLuV/f/4XllRf6EPwVt6++0odggcraG30IvY4q6+9MU9X3YcfGB9Mgeil3bn6ylmz3fAFmrcljPZFGTAAAAABJRU5ErkJggg==',
  'base64'
);

function icon(size, name) {
  const want = Number(size) || 0;
  // 2026-11-15：托盘专用图标。assets/icon.png 是给窗口/安装器用的 1024 大插画，
  //   缩到 32x32 会糊成彩色噪点（这就是「托盘看不到图标」的真因）。
  //   tray.ico 是专为 16~32px 画的 A 字图标，深色任务栏上也清楚。
  const wantTray = name === 'tray';

  // ① ICO 优先（Windows 原生支持多尺寸）
  try {
    const ico = path.join(root, 'assets', wantTray ? 'tray.ico' : 'icon.ico');
    if (fs.existsSync(ico)) {
      const image = nativeImage.createFromPath(ico);
      if (image && !image.isEmpty()) {
        // 传了 size 时，仍让系统按 DPI 选最佳尺寸；只有明确要大图才 resize
        if (want && want > 256) return image.resize({ width: want, height: want, quality: 'best' });
        return image;
      }
    }
  } catch (error) {
    console.warn('[icon] ico 读取失败:', error.message);
  }

  // ② 回退 PNG + resize
  try {
    const png = path.join(root, 'assets', wantTray ? 'tray.png' : 'icon.png');
    if (fs.existsSync(png)) {
      const image = nativeImage.createFromPath(png);
      if (image && !image.isEmpty()) {
        if (!want) return image;
        return image.resize({ width: want, height: want, quality: 'best' });
      }
    }
  } catch (error) {
    console.warn('[icon] png 读取失败:', error.message);
  }

  // ③ 保底：内联 PNG，不依赖任何文件，保证托盘一定有图标
  try {
    const fallback = nativeImage.createFromBuffer(FALLBACK_TRAY_PNG);
    if (fallback && !fallback.isEmpty()) {
      console.warn('[icon] 使用内联保底图标');
      return fallback;
    }
  } catch { /* 忽略 */ }

  console.error('[icon] 所有图标来源都失败，托盘可能不可见');
  return nativeImage.createEmpty();
}

// 桌面版有两种用法：自己当服务器（默认），或者连别人的服务器（朋友加进来聊天）。
// 以前只支持第一种，于是每个装了桌面版的人都只看见自己电脑里的空数据库 ——
// 搜朋友的号搜不到、搜群号也搜不到，看起来像功能坏了，其实连的根本不是同一台服务器。
function isPrivateHost(host) {
  const name = String(host || '').toLowerCase();
  if (!name) return false;
  if (name === 'localhost' || name === '127.0.0.1' || name === '::1' || name === '[::1]') return true;
  if (/^10\./.test(name) || /^192\.168\./.test(name) || /^172\.(1[6-9]|2\d|3[01])\./.test(name)) return true;
  if (/^169\.254\./.test(name)) return true;
  if (/\.local$/.test(name) || /\.lan$/.test(name)) return true;
  return false;
}
function normalizeServerUrl(value) {
  let text = String(value || '').trim();
  if (!text) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch { throw new Error('这个地址看不懂，要像 https://agent-chat.top 这样'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http:// 或 https:// 地址');
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    throw new Error('公网地址必须用 https://；http:// 只留给本机和局域网');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${pathname}`;
}

/**
 * 全新安装默认连官方服务器；老用户继续用自己的本机服务。
 *
 * 为什么这么做：桌面版默认本机的话，每个人打开都是一台只有自己的空服务器 ——
 * 他搜朋友的号、搜群号全部搜不到，看着像功能坏了，其实两边根本不在同一台服务器。
 *
 * 但也不能无脑把所有人推到官方服务器：老用户本机账号里有人设、有好友、有群，
 * 一换就「账号没了」。所以判据是「本机有没有真账号」：空的才默认官方。
 * 用户明确点过「用回本机」（server 存成空字符串）就永远尊重。
 */
const OFFICIAL_SERVER = 'https://agent-chat.top';
function localAccountCount() {
  try {
    const file = path.join(dataDir, 'accounts.json');
    if (!fs.existsSync(file)) return 0;
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return Array.isArray(data.accounts) ? data.accounts.length : 0;
  } catch { return 0; }
}
// pageMayConfigure must stay synchronous. Never run tasklist from IPC checks.
let localTunnelHost = '', tunnelCheckedAt = 0, tunnelProbe;
function refreshTunnelHost() {
  if (tunnelProbe) return tunnelProbe;
  tunnelProbe = (async () => {
    try {
      const raw = await fs.promises.readFile(path.join(dataDir,'tunnel.json'),'utf8');
      const host = String(JSON.parse(raw.replace(/^\uFEFF/, '')).hostname || '').toLowerCase();
      if (host && process.platform === 'win32') {
        const {stdout} = await execFileAsync('tasklist', ['/FI','IMAGENAME eq cloudflared.exe','/NH'],
          { encoding:'utf8', windowsHide:true, timeout:1500 });
        if (/cloudflared\.exe/i.test(stdout)) return host;
      }
    } catch { /* No configured local tunnel. */ }
    return '';
  })().then(host => {localTunnelHost=host; tunnelCheckedAt=Date.now();}).finally(()=>{tunnelProbe=null;});
  return tunnelProbe;
}
function isSelfOrigin(value) {
  // 自己这台机器就是 agent-chat.top 的源站：如果把它当「远程服务器」填进去，
  // 就会变成 自己连自己 -> 请求绕一圈又回到自己 -> 超时 -> 重启 -> 又连自己。
  // 这是 502 反复出现的真正原因。
  try {
    const target = new URL(value);
    const origin = String(process.env.QQA_PLATFORM_ORIGIN || "").replace(/\/+$/, "");
    if (origin && `${target.protocol}//${target.host}` === new URL(origin).origin) return true;
    // 本机要是跑着固定隧道，域名也指向自己 —— 但必须是隧道真的在跑。
    // 2026-11-02：服务器迁到香港后，这台电脑还留着旧的 tunnel.json，结果
    // agent-chat.top 被当成「自己」，客户端一直连 51 个账号的旧本机库，
    // 看不到香港服务器上的新用户新消息。没跑 cloudflared 就不算自己。
    if (Date.now()-tunnelCheckedAt > 15000) void refreshTunnelHost();
    if (localTunnelHost && target.hostname === localTunnelHost) return true;
  } catch { /* 解析不了就不算 */ }
  return false;
}
function defaultServer() {
  try {
    const raw = readSettings();
    if (raw && Object.prototype.hasOwnProperty.call(raw, 'server')) {
      const value = raw.server ? normalizeServerUrl(raw.server) : '';
      // 空字符串 = 「用回本机」。但这只有在用户**明确点过**「用回本机」时才算数，
      // 靠 useLocal 标记区分。群友反馈（2026-11-04）：新装客户端自动接了本机，
      // 原因就是 desktop.json 里残留了一个 server:"" 但没人点过「用回本机」。
      if (!value) {
        if (raw.useLocal === true) return '';
        // 没有 useLocal 标记的空值 = 历史残留，当作全新安装处理，连官网。
        return OFFICIAL_SERVER;
      }
      // 填的就是自己这台机器 —— 当本机处理，别让它自己连自己。
      if (isSelfOrigin(value)) return '';
      return value;
    }
  } catch { /* 读不到配置就当全新安装 */ }
  // 没有显式配置就一律连官网云端。
  // 以前是"本机有账号就用本机"，结果新装用户如果旧数据目录里残留账号，会被锁在本机连不上服务器。
  return OFFICIAL_SERVER;
}
function apiBase() {
  return defaultServer() || `http://127.0.0.1:${PORT}`;
}
function isLoopbackUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}
/** 只有本机页面，或者当前这台服务器自己的页面，才准改服务器地址。 */
function pageMayConfigure(event) {
  try {
    const raw = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    const url = new URL(raw);
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return true;
    const remote = defaultServer();
    if (remote && `${url.protocol}//${url.host}` === new URL(remote).origin) return true;
  } catch { /* 拿不到来源就当不允许 */ }
  return false;
}

/** 开机自启。只有"装到固定目录"的版本才有意义；绿色版每次解压到随机临时目录，注册了也是坏的。 */
function isPortable() {
  return Boolean(process.env.PORTABLE_EXECUTABLE_DIR) || /\\Temp\\/i.test(process.execPath);
}
function applyAutostart(enabled) {
  if (!app.isPackaged || isPortable()) return { enabled: false, supported: false };
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: ['--hidden'] });
    return { enabled: Boolean(enabled), supported: true };
  } catch (error) {
    console.error('[autostart] 设置失败:', error.message);
    return { enabled: false, supported: false, error: error.message };
  }
}

/** 进程不能被系统"空闲挂起"，否则手机那头连上来是死的一样。 */
function keepAwake() {
  try {
    if (sleepBlocker !== null && powerSaveBlocker.isStarted(sleepBlocker)) return;
    sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
    console.log('[power] 已阻止系统挂起，id =', sleepBlocker);
  } catch (error) { console.error('[power] 阻止挂起失败:', error.message); }
}

// 2026-12-06 横屏回归：默认横屏宽窗（1360×860，最小 960×640，见 platform-window-bounds.mjs），记住位置大小。
// 400×760 竖条只留给「迷你窗」实验开关（渲染进程把关，主进程只执行 set-window-compact）。
const COMPACT_HOME_WIDTH = 400;
const COMPACT_HOME_HEIGHT = 760;
let expandedWindowBounds = null;
let isCompactWindowMode = false;
let compactWindowAnchor = null;
let boundsSaveTimer = null;

const windowBoundsFile = () => path.join(app.getPath('userData'), 'window-bounds.json');
function displayList() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({ workArea: d.workArea, primary: d.id === primaryId }));
}
function savedWindowBounds() {
  return readSavedBounds(windowBoundsFile(), (msg) => console.warn('[window]', msg));
}
/** 迷你窗、全屏、最小化时不存：恢复时要的是用户正常使用的宽窗尺寸。 */
function persistWindowBounds() {
  if (boundsSaveTimer) { clearTimeout(boundsSaveTimer); boundsSaveTimer = null; }
  try {
    if (!window || window.isDestroyed() || isCompactWindowMode || window.isFullScreen() || window.isMinimized()) return;
    writeSavedBounds(windowBoundsFile(), { ...window.getNormalBounds(), isMaximized: window.isMaximized() });
  } catch (error) { console.warn('[window] 保存窗口位置失败:', error.message); }
}
function schedulePersistWindowBounds() {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(persistWindowBounds, 500);
}

// 网页里实际用的深/浅主题（用户可以在 App 里选和系统不一样的）。下次启动窗口底色和前置页直接用它，
// 不然「系统浅色 + App 深色」会先白闪一下再变黑。
const uiThemeFile = () => path.join(app.getPath('userData'), 'ui-theme.json');
const startupTheme = () => readUiThemeProfile(uiThemeFile()) || { theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' };
function applyUiThemeProfile(profile) {
  if (!profile) return;
  if (writeUiTheme(uiThemeFile(), profile)) {
    try { window?.setBackgroundColor(windowBackground(profile)); } catch { /* 窗口已关 */ }
  }
}
function rememberUiTheme() {
  const contents = window?.webContents;
  if (!contents || !/^https?:/i.test(contents.getURL() || '')) return;
  contents.executeJavaScript(`(function(){
    try {
      var d = document.documentElement;
      var t = {};
      try { t = JSON.parse(localStorage.getItem('agent-chat-theme') || '{}') || {}; } catch {}
      var theme = d.dataset.theme || (t.mode === 'dark' ? 'dark' : (t.mode === 'light' ? 'light' : ''));
      var pixel = d.dataset.airyPixel || (t.airyPixelTheme && t.airyPixelTheme !== 'none' ? String(t.airyPixelTheme) : '');
      var css = String(t.customCss || '');
      var lightOnly = /\\[data-theme\\s*=\\s*["']?light["']?\\]/i.test(css) && !/\\[data-theme\\s*=\\s*["']?dark["']?\\]/i.test(css);
      var skipMarketInDark = theme === 'dark' && lightOnly;
      var cv = (!skipMarketInDark && t.customVars && typeof t.customVars === 'object') ? t.customVars : {};
      var accent = cv['--accent'] || t.accent || '';
      var bg = cv['--bg'] || '';
      return { theme: theme, pixel: pixel, accent: accent, bg: bg };
    } catch { return null; }
  })()`, true)
    .then((profile) => { applyUiThemeProfile(profile); })
    .catch(() => {});
}

function createWindow() {
  if (window) return;
  const bootTheme = startupTheme();
  isCompactWindowMode = false;
  const initialBounds = resolveWindowBounds(savedWindowBounds(), displayList());
  window = new BrowserWindow({
    title: 'Agent Chat', x: initialBounds.x, y: initialBounds.y, width: initialBounds.width, height: initialBounds.height,
    minWidth: initialBounds.minWidth, minHeight: initialBounds.minHeight,
    show: false, backgroundColor: windowBackground(bootTheme), icon: icon(256), autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      // 2026-11-11：切到后台会卡住 —— Electron 默认在窗口失焦/最小化时
      // 把渲染进程的定时器降到 1 次/秒甚至冻结，导致：
      //   · WebSocket 心跳停发 → 服务端判定离线 → 断连
      //   · 回来时重连+补拉历史 → 用户感觉「卡住」
      // backgroundThrottling: false 关掉这个节流，后台也能正常跑定时器和网络。
      backgroundThrottling: false,
      preload: path.join(path.dirname(fileURLToPath(import.meta.url)), 'platform-preload.js')
    }
  });
  // 2026-11-14：窗口获得焦点时停止闪烁（用户看到窗口了就不用再提示）
  window.on('focus', () => {
    try { window.flashFrame(false); } catch { /* 忽略 */ }
    try { if (typeof stopTrayBlink === 'function') stopTrayBlink(); } catch { /* 忽略 */ }
  });
  // 恢复无菜单栏模式下的 Ctrl+R / F5 刷新、Ctrl+Shift+R 强刷与 Ctrl +/-/0 缩放
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    const accel = Boolean(input.control || input.meta);
    if ((accel && key === 'r') || key === 'f5') {
      event.preventDefault();
      try {
        if (input.shift || (accel && key === 'f5')) window.webContents.reloadIgnoringCache();
        else window.webContents.reload();
      } catch { /* 忽略 */ }
      return;
    }
    if (accel && (key === '=' || key === '+' || key === '-' || key === '_' || key === '0')) {
      event.preventDefault();
      try {
        const cur = window.webContents.getZoomFactor() || 1;
        const next = key === '0'
          ? 1
          : Math.max(0.75, Math.min(1.6, Number((cur + (key === '-' || key === '_' ? -0.1 : 0.1)).toFixed(2))));
        window.webContents.setZoomFactor(next);
      } catch { /* 忽略 */ }
    }
  });
  // 原生中文右键菜单（复制/剪切/粘贴/全选/复制图片/复制链接；不干扰网页已 preventDefault 的自定义菜单）
  window.webContents.on('context-menu', (_event, params) => {
    try {
      const tpl = [];
      const hasSel = Boolean(String(params?.selectionText || '').trim());
      if (params?.isEditable) {
        tpl.push(
          { label: '撤销', role: 'undo', enabled: Boolean(params.editFlags?.canUndo) },
          { label: '重做', role: 'redo', enabled: Boolean(params.editFlags?.canRedo) },
          { type: 'separator' },
          { label: '剪切', role: 'cut', enabled: Boolean(params.editFlags?.canCut) },
          { label: '复制', role: 'copy', enabled: Boolean(params.editFlags?.canCopy) },
          { label: '粘贴', role: 'paste', enabled: Boolean(params.editFlags?.canPaste) },
          { label: '纯文本粘贴', role: 'pasteAndMatchStyle', enabled: Boolean(params.editFlags?.canPaste) },
          { type: 'separator' },
          { label: '全选', role: 'selectAll', enabled: Boolean(params.editFlags?.canSelectAll) },
        );
      } else {
        if (hasSel) {
          tpl.push({ label: '复制', role: 'copy' });
        }
        if (params?.mediaType === 'image') {
          tpl.push({
            label: '复制图片',
            click: () => { try { window?.webContents?.copyImageAt?.(params.x, params.y); } catch {} },
          });
        }
        if (params?.linkURL && /^https?:\/\//i.test(params.linkURL)) {
          tpl.push({
            label: '复制链接地址',
            click: () => { try { clipboard.writeText(params.linkURL); } catch {} },
          });
        }
        if (hasSel) {
          tpl.push({ type: 'separator' }, { label: '全选', role: 'selectAll' });
        }
      }
      if (tpl.length && typeof Menu?.buildFromTemplate === 'function') {
        Menu.buildFromTemplate(tpl).popup({ window });
      }
    } catch { /* 忽略 */ }
  });

  // ── 打开永不白屏 ────────────────────────────────────────────────
  // 2026-11-02：连远程服务器时，网络慢/丢包会让窗口停在纯白页面几十秒，
  // 用户以为客户端坏了。这里先立刻画一张自己的启动页，再加载真正页面；
  // 超过 35 秒未收到页面响应才触发自动重试/兜底页，永远不留白屏。
  let retryCount = 0;
  const MAX_RETRY = 3;
  let currentUrl = '';
  let fallbackShown = false;

  const splash = (text, withButtons) => {
    const liveTheme = startupTheme();
    const html = bootSplashHtml({
      text,
      withButtons,
      target: apiBase(),
      localPort: PORT,
      retryUrl: currentUrl || `${apiBase()}/app/`,
      theme: liveTheme.theme,
      bg: liveTheme.bg,
      accent: liveTheme.accent,
      pixel: liveTheme.pixel,
    });
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  };

  let loadTimer = null;
  let retryDelayTimer = null;
  const clearLoadTimer = () => {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    if (retryDelayTimer) { clearTimeout(retryDelayTimer); retryDelayTimer = null; }
  };



  // 2026-11-09 改：启动加载加自动重试。
  // 用户反馈"连不上服务器，可以重试或先用本机"大面积出现，原因：
  //   ① 原来超时只有 15 秒。实测国内到 Cloudflare（洛杉矶节点）TLS 握手
  //      1.4 秒 + TTFB 1.8 秒，弱网用户单次请求就要 5-15 秒。
  //   ② did-fail-load 只处理第一次（fallbackShown 永久为 true），
  //      于是任何一次抖动都会直接钉在错误页，再也不会自动恢复。
  // 现在：超时 35 秒、最多自动重试 3 次（1s / 2s / 4s 退避），
  //     重试期间显示"正在重连（第 N 次）"，失败 3 次后才给手动按钮。
  // 2026-12-12 改：收到 did-navigate 2xx/3xx 即取消超时计时（冷缓存加载多脚本耗时不应误杀已连通页面）。

  const loadApp = (url, isRetry = false) => {
    currentUrl = url;
    clearLoadTimer();
    if (!isRetry) retryCount = 0;
    fallbackShown = false;
    const label = isRetry ? `正在重连（第 ${retryCount}/${MAX_RETRY} 次）…` : '正在连接…';
    try { window.loadURL(splash(label, false)); } catch { /* 忽略 */ }
    loadTimer = setTimeout(() => {
      loadTimer = null;
      try {
        if (!window) return;
        scheduleRetry('连接超时');
      } catch { /* 忽略 */ }
    }, 35000);
    setTimeout(() => {
      if (!window || loadTimer === null) return;
      window.loadURL(url).catch(() => {});
    }, 60);
  };

  // 用 function 声明，避免 const 的暂时性死区（loadApp 里先引用它）
  function scheduleRetry(reason) {
    clearLoadTimer();
    if (retryCount < MAX_RETRY) {
      retryCount++;
      const delay = [1000, 2000, 4000][retryCount - 1] || 4000;
      console.warn(`[server] ${reason}，${delay}ms 后重试（${retryCount}/${MAX_RETRY}）`);
      try {
        if (window) {
          window.loadURL(splash(`${reason}，正在重连（第 ${retryCount}/${MAX_RETRY} 次）…`, false));
          if (userRequestedShow) window.show(); // 静默启动且用户未主动打开时不抢焦点
        }
      } catch { /* 忽略 */ }
      retryDelayTimer = setTimeout(() => {
        retryDelayTimer = null;
        if (!window || !currentUrl) return;
        loadApp(currentUrl, true);
      }, delay);
      return;
    }
    // 三次都失败才给手动按钮
    if (fallbackShown) return;
    fallbackShown = true;
    console.warn(`[server] ${reason}：已重试 ${MAX_RETRY} 次，仍失败`);
    try {
      if (!window) return;
      if (apiBase() !== `http://127.0.0.1:${PORT}`) {
        window.loadURL(splash('连不上服务器，可以重试或先用本机。', true));
      } else {
        window.loadURL(`http://127.0.0.1:${PORT}/app?remote-failed=1`);
      }
      if (userRequestedShow) window.show(); // 同上：避免开机静默时被强行弹窗
    } catch { /* 忽略 */ }
  }

  // 2026-11-14：页面加载完成后自检样式是否生效。
  //   如果 style.css 没加载成功（典型症状：body 字体是浏览器默认的 serif），
  //   清缓存并强制重载一次，用户不用手动 Ctrl+F5。
  let styleSelfHealed = false;
  window.webContents.on('did-finish-load', async () => {
    if (styleSelfHealed) return;
    try {
      const url = String(window?.webContents.getURL() || '');
      if (!url.startsWith('http')) return;
      const ok = await window.webContents.executeJavaScript(
        "(function(){try{var ff=String(getComputedStyle(document.body).fontFamily||'');return /YaHei|PingFang|Segoe|system-ui|apple-system/i.test(ff);}catch(e){return true;}})()",
        true
      ).catch(() => true);
      if (ok === false) {
        styleSelfHealed = true;
        console.warn('[cache] 检测到样式未生效，清缓存并重载');
        try { await session.defaultSession.clearCache(); } catch { /* 忽略 */ }
        try { window.webContents.reloadIgnoringCache(); } catch { /* 忽略 */ }
      }
    } catch { /* 忽略 */ }
  });

  const clearSplashTimerOnUrl = () => {
    const current = String(window?.webContents.getURL() || '');
    if (current.startsWith('http')) {
      clearLoadTimer();
      retryCount = 0;      // 成功加载后重置计数，下次网络抖动还能重试
    }
  };
  window.webContents.on('did-navigate', (_event, url, httpResponseCode) => {
    const current = String(url || window?.webContents.getURL() || '');
    if (current.startsWith('http') && (!httpResponseCode || (httpResponseCode >= 200 && httpResponseCode < 400))) {
      clearLoadTimer();
      retryCount = 0;
    }
  });
  window.webContents.on('dom-ready', clearSplashTimerOnUrl);
  window.webContents.on('did-finish-load', clearSplashTimerOnUrl);
  window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return;
    if (code === -3) return; // ERR_ABORTED：正常跳转、301 重定向或主动重载取消前一次导航，不误判失败
    if (String(url || '').startsWith('data:')) return;
    if (!currentUrl) return;
    console.warn('[server] 页面加载失败：', code, description, url);
    scheduleRetry('页面加载失败');
  });
  retryActiveWindowLoad = () => {
    if (!window || window.isDestroyed()) return;
    const target = currentUrl || `${apiBase()}/app/`;
    loadApp(target, false);
  };
  // 本机 Bot 绑定：有令牌就自动带上，页面加载后直接是本机模式
  {
    const binding = localBotBinding();
    const base = `${apiBase()}/app/`;
    if (binding) {
      const hash = '#local-bots=' + encodeURIComponent(JSON.stringify({token:binding.token,ownerId:binding.ownerId}));
      loadApp(base + hash);
    } else {
      loadApp(base);
    }
  }

  // 兜底：就算 ready-to-show 因为白屏一直不触发，也要把窗口显示出来。
  setTimeout(() => { try { if (userRequestedShow && window && !window.isVisible()) window.show(); } catch { /* 忽略 */ } }, 1500);
  window.once('ready-to-show', () => {
    // 开机自启时静默进托盘，不弹窗打断正在开机的人。
    if (userRequestedShow) window.show();
  });
  // 隐藏状态下 maximize() 会把窗口直接弹出来（破坏开机静默进托盘），所以等第一次真正显示时再最大化。
  if (initialBounds.isMaximized) window.once('show', () => { try { window?.maximize(); } catch { /* 忽略 */ } });
  for (const evt of ['resize', 'move', 'maximize', 'unmaximize']) window.on(evt, schedulePersistWindowBounds);
  // 每次网页加载（dom-ready / Ctrl+R）和关窗时记一下网页主题，给下次启动的底色与前置页用
  window.webContents.on('dom-ready', rememberUiTheme);
  window.webContents.on('did-finish-load', rememberUiTheme);
  window.on('close', (event) => {
    persistWindowBounds();
    rememberUiTheme();
    if (!quitting) { event.preventDefault(); window.hide(); }
  });
  window.on('closed', () => {
    clearLoadTimer();
    retryActiveWindowLoad = null;
    window = null;
  });
  // 网页崩了（内存不够/驱动抽风）自动救回来，服务器不能因为界面挂了就跟着断。
  window.webContents.on('render-process-gone', (_event, details) => {
    console.error('[ui] 渲染进程退出:', details.reason);
    setTimeout(() => { try { window?.webContents.reload(); } catch { /* 窗口已关 */ } }, 1500);
  });
  let unresponsiveReloadTimer = null;
  window.webContents.on('unresponsive', () => {
    console.error('[ui] 页面无响应，若 3 秒内未恢复将尝试重载');
    if (unresponsiveReloadTimer) clearTimeout(unresponsiveReloadTimer);
    unresponsiveReloadTimer = setTimeout(() => {
      unresponsiveReloadTimer = null;
      try { window?.webContents.reload(); } catch { /* 忽略 */ }
    }, 3000);
  });
  window.webContents.on('responsive', () => {
    if (unresponsiveReloadTimer) {
      clearTimeout(unresponsiveReloadTimer);
      unresponsiveReloadTimer = null;
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url), source = new URL(window.webContents.getURL());
      if (target.origin === source.origin && target.pathname === '/bot-inspector.html') {
        return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 800, title: 'Bot 数据面板', autoHideMenuBar: true, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: path.join(root, 'electron', 'bot-inspector-preload.cjs') } } };
      }
    } catch { /* 普通外链沿用浏览器处理 */ }
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function openFromUser() {
  userRequestedShow = true;
  if (!window) {
    if (app.isReady()) createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

// ── 自动更新 ────────────────────────────────────────────────────
async function fetchJson(url, timeoutMs = 8000) {
  const response = await electronNet.fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('检查更新失败：HTTP ' + response.status);
  }
  return response.json();
}

async function fetchJsonDirectFallback(url, timeoutMs = 6000) {
  try {
    return await fetchJson(url, timeoutMs);
  } catch (netErr) {
    try {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('检查更新失败：HTTP ' + response.status);
      }
      return await response.json();
    } catch {
      throw netErr;
    }
  }
}

function compareSemver(a, b) {
  const split = (value) => String(value || '0').trim().replace(/^v/i, '').split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);
  const left = split(a);
  const right = split(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * 枚举可用本地固定磁盘，优先非系统盘（避开 C 盘），按可用空间降序排列。
 */
let driveSnapshot = [], driveRefresh, drivesAt = 0;
async function listStorageDrives() {
  const volumes = process.platform === 'win32' ? await windowsDrives('A') : [];
  const candidates = volumes.filter(v => v.free > 0 && v.total >= 512 * 1024 * 1024)
    .map(({root:drive,free,total,isSystemDrive})=>({
      drive,free,total,isSystemDrive,path:path.join(drive,'AgentChatDownloads')
    }));
  // 非 C 盘且剩余 >= 512MB 的盘始终排在最前面；实在没有其它盘时才兜底用 C 盘。
  candidates.sort((a, b) => {
    const aPreferred = !a.isSystemDrive && a.free >= 512 * 1024 * 1024;
    const bPreferred = !b.isSystemDrive && b.free >= 512 * 1024 * 1024;
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
    if (a.isSystemDrive !== b.isSystemDrive) return a.isSystemDrive ? 1 : -1;
    return b.free - a.free;
  });
  return candidates;
}

function refreshDownloadDrives() {
  if (Date.now()-drivesAt < 60000) return Promise.resolve(driveSnapshot);
  driveRefresh ??= listStorageDrives().then(drives=>{
    drivesAt=Date.now();
    driveSnapshot=drives;
    return drives;
  }).finally(()=>{driveRefresh=null;});
  return driveRefresh;
}

function defaultDownloadDir() {
  const drives = driveSnapshot;
  if (drives.length) return drives[0].path;
  try {
    return path.join(app.getPath('downloads'), 'AgentChat');
  } catch {
    return path.join(os.tmpdir(), 'AgentChatDownloads');
  }
}

let downloadTarget = '', lastDialogDir = '';
async function resolveDownloadDir() {
  await refreshDownloadDrives();
  const saved = String(readSettings().downloadDir || '').trim();
  if (saved) {
    try {
      const resolved = path.resolve(saved);
      if (!await within(fs.promises.mkdir(resolved, {recursive:true}).then(()=>true), 1200, false)) throw new Error('目录暂不可用');
      return downloadTarget=resolved;
    } catch { /* 自定义目录不可写时回退默认非 C 盘 */ }
  }
  const fallback = defaultDownloadDir();
  try {
    if (!await within(fs.promises.mkdir(fallback,{recursive:true}).then(()=>true),1200,false)) throw new Error('目录暂不可用');
    return downloadTarget=fallback;
  } catch {
    return downloadTarget=os.tmpdir();
  }
}

const recentDownloadPaths = new Set();

function normalizeDownloadKey(filePath) {
  const norm = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function rememberDownloadPath(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return;
  recentDownloadPaths.add(normalizeDownloadKey(raw));
  if (recentDownloadPaths.size > 200) {
    const oldest = recentDownloadPaths.values().next().value;
    if (oldest !== undefined) recentDownloadPaths.delete(oldest);
  }
}

function isAskBeforeDownloadEnabled() {
  return readSettings().askBeforeDownload !== false;
}

async function resolveSaveDialogDir(fallback) {
  const saved = String(readSettings().lastSaveDir || '').trim();
  if (saved) {
    try {
      const resolved = path.resolve(saved);
      if ((await within(fs.promises.stat(resolved),600,null))?.isDirectory()) return lastDialogDir=resolved;
    } catch { /* 目录失效时回退默认非 C 盘目录 */ }
  }
  return lastDialogDir=fallback;
}

function sanitizeDownloadFilename(filename) {
  return path.basename(String(filename || 'download').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')) || 'download';
}

async function getDownloadDirInfo() {
  const dir = await resolveDownloadDir();
  const saved = String(readSettings().downloadDir || '').trim();
  let freeBytes = 0;
  try {
    const stat = await volumeStats(dir);
    freeBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch { /* 忽略 */ }
  return {
    ok: true,
    dir,
    custom: Boolean(saved && path.resolve(saved).toLowerCase() === path.resolve(dir).toLowerCase()),
    freeBytes: Number.isFinite(freeBytes) ? freeBytes : 0,
    drives: driveSnapshot,
    askBeforeDownload: isAskBeforeDownloadEnabled(),
    lastSaveDir: await resolveSaveDialogDir(dir),
    nativeSaveDialog: true,
  };
}

function uniqueDownloadTarget(dir, filename) {
  const safeName = sanitizeDownloadFilename(filename);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  let candidate = path.join(dir, safeName);
  let idx = 1;
  while (fs.existsSync(candidate) && idx < 1000) {
    candidate = path.join(dir, `${stem} (${idx})${ext}`);
    idx += 1;
  }
  return candidate;
}

function configureDownloadItem(item, deps = {}) {
  if (!item) return;
  const askBeforeDownload = typeof deps.askBeforeDownload === 'boolean'
    ? deps.askBeforeDownload
    : isAskBeforeDownloadEnabled();
  const canPrompt = typeof deps.userRequestedShow === 'boolean'
    ? deps.userRequestedShow
    : userRequestedShow;
  // Electron requires synchronous item configuration inside will-download.
  const fallbackDir = deps.fallbackDir || downloadTarget || defaultDownloadDir();
  const saveDialogDir = deps.saveDialogDir || lastDialogDir || fallbackDir;
  const uniqueTarget = deps.uniqueTarget || uniqueDownloadTarget;
  const onCompleted = deps.onCompleted || ((finalPath) => {
    rememberDownloadPath(finalPath);
    lastDialogDir = path.dirname(finalPath);
    writeSettings({ lastSaveDir: lastDialogDir });
  });
  const onNotify = deps.onNotify || ((payload) => {
    try { window?.webContents?.send('agentchat:download-done', payload); } catch { /* 窗口可能已关 */ }
  });
  const safeName = sanitizeDownloadFilename(typeof item.getFilename === 'function' ? item.getFilename() : 'download');
  let targetPath = '';
  try {
    const existingPath = typeof item.getSavePath === 'function' ? item.getSavePath() : '';
    if (!existingPath) {
      if (canPrompt && askBeforeDownload) {
        if (typeof item.setSaveDialogOptions === 'function') {
          item.setSaveDialogOptions({
            title: '选择保存位置',
            defaultPath: path.join(saveDialogDir, safeName),
            buttonLabel: '保存',
          });
        }
      } else {
        targetPath = uniqueTarget(fallbackDir, safeName);
        item.setSavePath(targetPath);
      }
    } else {
      targetPath = existingPath;
    }
  } catch { /* 回退 Electron 默认行为 */ }
  try {
    item.once('done', (_e, dlState) => {
      const finalPath = (typeof item.getSavePath === 'function' ? item.getSavePath() : '') || targetPath || '';
      if (dlState === 'completed' && finalPath) {
        try { onCompleted(finalPath); } catch { /* 忽略 */ }
      }
      const payload = {
        state: dlState,
        filename: path.basename(finalPath || safeName),
        savePath: finalPath,
        dir: finalPath ? path.dirname(finalPath) : fallbackDir,
      };
      onNotify(payload);
    });
  } catch { /* ignore */ }
}

async function pickDownloadRoot() {
  const base = path.join(await resolveDownloadDir(), 'updates');
  try {
    await fs.promises.mkdir(base, { recursive: true });
    return base;
  } catch {
    return os.tmpdir();
  }
}

function downloadFile(url, target, onProgress) {
  return downloadUpdate(url, target, onProgress, { request: electronNet.fetch.bind(electronNet), connections: process.env.QQA_DL_SEGMENTS });
}

function currentAppVersion(allowExeFallback = true) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (typeof pkg?.version === 'string' && pkg.version) return pkg.version;
  } catch { /* 读不到就用 app.getVersion */ }
  return allowExeFallback ? app.getVersion() : '';
}

function confirmPatchStartup(loadedRoot, loadedVersion, env = process.env) {
  if (!loadedVersion) return;
  const norm = (target) => {
    const raw = String(target || '').trim();
    if (!raw) return '';
    try {
      if (typeof fs?.realpathSync?.native === 'function') return fs.realpathSync.native(raw).toLowerCase();
      if (typeof fs?.realpathSync === 'function') return fs.realpathSync(raw).toLowerCase();
    } catch { /* fall back to path.resolve */ }
    try { return path.resolve(raw).toLowerCase(); } catch { return raw.toLowerCase(); }
  };
  const loadedNorm = norm(loadedRoot);
  if (!loadedNorm) return;
  const tmpDir = typeof os !== 'undefined' && typeof os?.tmpdir === 'function' ? os.tmpdir() : '';
  const legacyMarkerPath = tmpDir ? path.join(tmpDir, 'agent-chat-patch-ok.txt') : '';
  const legacyMarkerNorm = legacyMarkerPath ? norm(legacyMarkerPath) : '';

  if (env?.AC_PATCH_ATTEMPT) {
    const attemptRoot = env.AC_PATCH_ROOT ? norm(env.AC_PATCH_ROOT) : '';
    if (!attemptRoot || loadedNorm !== attemptRoot) return;
    try {
      if (env.AC_PATCH_MARKER && loadedVersion === env.AC_PATCH_VERSION) {
        fs.writeFileSync(env.AC_PATCH_MARKER, loadedVersion + '\r\n', { encoding: 'utf8', flag: 'wx' });
      }
    } catch (error) {
      if (typeof console !== 'undefined') console.warn('[update] 无法写入本次更新的启动标记：', error.message);
    }
    return;
  }

  if (env?.AC_ASAR || env?.AC_MARKER) {
    const expectedAsar = env.AC_ASAR ? norm(env.AC_ASAR) : '';
    if (!expectedAsar || loadedNorm !== expectedAsar) return;
    const gotMarker = env.AC_MARKER ? norm(env.AC_MARKER) : '';
    if (!gotMarker || !legacyMarkerNorm || gotMarker !== legacyMarkerNorm) return;
    try {
      fs.writeFileSync(env.AC_MARKER, `${loadedVersion} ${Date.now()}`, 'utf8');
    } catch (error) {
      if (typeof console !== 'undefined') console.warn('[update] 无法写入本次更新的启动标记：', error.message);
    }
    return;
  }

  // Legacy updaters prior to 2.5.13 (including 2.5.5 base installer) spawn a swap bat without
  // AC_ASAR/AC_MARKER and roll back after 40s unless %TEMP%\agent-chat-patch-ok.txt appears.
  if (!tmpDir || !legacyMarkerPath || typeof fs?.readdirSync !== 'function' || typeof fs?.statSync !== 'function') return;
  try {
    const now = Date.now();
    let recentSwap = false;
    for (const name of fs.readdirSync(tmpDir)) {
      if (!/^agent-chat-swap-\d+\.bat$/i.test(name)) continue;
      try {
        const st = fs.statSync(path.join(tmpDir, name));
        if (st.isFile() && Math.abs(now - st.mtimeMs) < 5 * 60 * 1000) {
          recentSwap = true;
          break;
        }
      } catch { /* ignore stat failure */ }
    }
    if (recentSwap) {
      fs.writeFileSync(legacyMarkerPath, `${loadedVersion} ${now}`, 'utf8');
    }
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[update] 无法写入兼容旧版更新器的启动标记：', error.message);
  }
}

function updateOriginOf(info) {
  return String(info?.updateOrigin || '').trim() || apiBase();
}

async function checkUpdate(options = {}) {
  // 开发态也照常查：本机往往就是发布机，这时候按钮点下去应该老老实实说"你已经在最新版"，
  // 而不是甩一个 dev 错误码让人以为坏了。
  const curVer = currentAppVersion();
  const base = apiBase();
  const refresh = Boolean(options?.refresh);
  const querySuffix = refresh ? '&refresh=1' : '';
  let data = null;
  let officialError = null;

  if (base === OFFICIAL_SERVER) {
    try {
      data = await fetchJsonDirectFallback(
        `${OFFICIAL_SERVER}/api/update/check?platform=win&current=${encodeURIComponent(curVer)}${querySuffix}`,
        8000,
      );
    } catch (err) {
      officialError = err;
    }
  } else {
    try {
      const local = await fetchJson(
        `${base}/api/update/check?platform=win&current=${encodeURIComponent(curVer)}&localOnly=1`,
        3000,
      );
      if (local && local.latest) {
        data = { ...local, updateOrigin: base, updateSource: local.updateSource || 'server' };
      }
    } catch { /* 个人服务器离线或尚未配置本地发布清单时直接回落官网 */ }

    if (!data?.latest) {
      try {
        const official = await fetchJsonDirectFallback(
          `${OFFICIAL_SERVER}/api/update/check?platform=win&current=${encodeURIComponent(curVer)}${querySuffix}`,
          8000,
        );
        if (official && official.latest) {
          data = { ...official, updateOrigin: OFFICIAL_SERVER, updateSource: 'official-fallback' };
        }
      } catch (err) {
        officialError = err;
      }
    }
  }

  if (!data?.latest) {
    pendingUpdate = null;
    return {
      ok: false,
      available: false,
      latest: '',
      current: curVer,
      offline: true,
      error: officialError?.name === 'TimeoutError'
        ? '检查更新超时，请检查网络或代理后重试'
        : '当前无法连接官方更新服务器（agent-chat.top），请检查网络或代理设置后重试',
    };
  }

  const hasNewer = Boolean(data.available) && compareSemver(curVer, data.latest) < 0;
  if (!hasNewer) {
    pendingUpdate = null;
    return {
      ok: true,
      available: false,
      latest: data.latest || '',
      current: curVer,
      notes: data.notes || '',
      mirrors: Array.isArray(data.mirrors) ? data.mirrors : [],
      updateOrigin: data.updateOrigin || base,
      updateSource: data.updateSource || '',
    };
  }

  const merged = { ...data, ok: true, available: true, current: curVer, updateOrigin: data.updateOrigin || base };
  pendingUpdate = merged;
  return merged;
}

function sendProgress(data) {
  try { window?.webContents.send('agentchat:update-progress', data); } catch { /* 窗口没开 */ }
}

// ── 增量更新（换 app.asar）────────────────────────────────────────
// 安装目录里真正变的只有 resources\app.asar 这一个文件：Agent Chat.exe、Electron
// 运行时、cloudflared.exe 在两版之间逐字节相同。所以"升级"= 换掉那个文件。
// 137 MB 的安装包 → 1 MB 的 .asar.br，弱网也能几秒下完。
//
// 换文件不在本进程里做 —— app.asar 正被自己加载着，Windows 上边跑边换迟早出事。
// 流程是：下载 → 校验 → 解压到 app.asar.<时间戳>.new → 起一个 detached 的批处理 →
// 自己退出 → 批处理等进程没了才动手：备份旧 asar、把 .new 顶上去、重启。
// 重启后 40 秒内没看到"启动成功"标记，就把 .bak 换回去再重启一次。
function withNoAsar(fn) {
  const prev = process.noAsar;
  process.noAsar = true;
  try { return fn(); } finally { process.noAsar = prev; }
}

function resourcesDir() {
  if (app.isPackaged && process.resourcesPath) return process.resourcesPath;
  return path.dirname(root);
}

function asarPathOf() {
  const layout = resolveInstallLayout(resourcesDir());
  if (!layout) throw new Error('找不到 resources/app.asar 或 resources/app，不能自动更新');
  // Electron loads app.asar first when both layouts coexist; retain inactive app.
  return layout.activePath;
}

/** 下载并校验增量包，解压成 .new 备好。真正的替换交给批处理。 */
async function preparePatch(info, onProgress) {
  const patch = info?.patch;
  if (!patch?.url || !app.isPackaged) throw new Error('这个版本没有可用的桌面更新包');
  const asarPath = asarPathOf();
  const dir = resourcesDir();
  const layout = resolveInstallLayout(dir);
  if (!withNoAsar(() => fs.existsSync(asarPath))) throw new Error('当前客户端安装布局无效');
  const stamp = String(Date.now());
  const dlRoot = await pickDownloadRoot();
  const work = fs.mkdtempSync(path.join(dlRoot, 'agent-chat-patch-'));
  const packed = path.join(work, 'update.br');
  const deltaFile = path.join(work, 'update.delta');
  let dirFreeBytes = Number.POSITIVE_INFINITY;
  try {
    const st = await volumeStats(dir);
    dirFreeBytes = Number(st.bavail) * Number(st.bsize);
  } catch { /* 忽略 */ }
  const crossVolume = layout.layout === 'asar' && Number.isFinite(dirFreeBytes) && dirFreeBytes < 450 * 1024 * 1024;
  let staged = crossVolume
    ? path.join(dlRoot, 'app.asar.' + stamp + '.new')
    : path.join(dir, 'app.asar.' + stamp + '.new');
  let backupPath = crossVolume
    ? path.join(dlRoot, 'app.asar.' + stamp + '.bak')
    : `${asarPath}.bak`;
  // cmd move can nest the current install inside an existing backup directory.
  if (layout.layout === 'directory' && fs.existsSync(backupPath)) {
    backupPath = `${asarPath}.${stamp}.bak`;
  }
  async function hashOf(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  }

  try {
    const dlBase = updateOriginOf(info);
    let appliedDelta = false;
    const curVer = currentAppVersion();
    const exeVer = app.getVersion();
    const deltaMatches = Boolean(
      patch.delta?.url
      && patch.asarSha256
      && (!patch.delta.from || patch.delta.from === '*' || patch.delta.from === curVer || patch.delta.from === exeVer)
    );
    if (deltaMatches) {
      try {
        await downloadFile(new URL(patch.delta.url, dlBase).href, deltaFile, (percent, stats) => {
          onProgress({ phase: 'downloading', percent, ...stats });
        });
        onProgress({ phase: 'verifying', percent: 100 });
        if (layout.layout !== 'asar') throw new Error('目录安装不执行 ASAR 二进制增量，改用完整更新包');
        const noAsar = process.noAsar;
        try {
          process.noAsar = true;
          const updated = applyArchiveDelta(asarPath, fs.readFileSync(deltaFile), patch.asarSha256);
          fs.writeFileSync(staged, updated, { flush: true });
        } finally { process.noAsar = noAsar; }
        appliedDelta = true;
      } catch (error) {
        if (error?.code === 'ENOSPC' || /ENOSPC|no space left/i.test(String(error?.message || ''))) {
          throw new Error('安装目录所在磁盘空间不足（至少需要约 400MB 可用空间），请清理空间后再更新');
        }
        onProgress({ phase: 'fallback', percent: 0, message: '无法复用本机文件，改为下载完整更新包' });
      }
    }
    if (!appliedDelta) {
      await downloadFile(new URL(patch.url, dlBase).href, packed, (percent, stats) => {
        onProgress({ phase: 'downloading', percent, ...stats });
      });
      onProgress({ phase: 'verifying', percent: 100 });
      if (!(patch.sha256 && (await hashOf(packed)) === String(patch.sha256).toLowerCase())) throw new Error('更新包校验失败，请重试');
      onProgress({ phase: 'installing', percent: 0 });
      await pipeline(fs.createReadStream(packed), zlib.createBrotliDecompress(), fs.createWriteStream(staged, { flush: true }));
    }
    const digest = await hashOf(staged);
    if (!patch.asarSha256 || digest !== String(patch.asarSha256).toLowerCase()) throw new Error('更新文件校验失败，请重试');
    // Validate actual synthesized/decompressed bytes, including ASAR integrity,
    // required daemon/UI entries and their local static dependency closure.
    const noAsar = process.noAsar;
    try {
      process.noAsar = true;
      const verified = verifyPackage(staged);
      if (!verified.version || verified.version !== String(info.latest || '')) {
        throw new Error('更新包内版本与发布清单不符，已保留原客户端');
      }
      if (layout.layout === 'directory') {
        const finalStaged = path.join(dir, `app.${stamp}.new`);
        fs.rmSync(finalStaged, { recursive: true, force: true });
        extractAsar(staged, finalStaged);
        verifyPackage(finalStaged);
        fs.rmSync(staged, { force: true });
        staged = finalStaged;
      }
    } finally { process.noAsar = noAsar; }
    onProgress({ phase: 'installing', percent: 100 });
    return { staged, asarPath, layout: layout.layout, backup: backupPath, crossVolume, size: withNoAsar(() => fs.statSync(staged).size), sha256: digest };
  } catch (error) {
    try { fs.rmSync(staged, { force: true }); } catch {}
    throw error;
  } finally {
    for (const file of [packed, deltaFile]) try { fs.unlinkSync(file); } catch {}
    try { fs.rmdirSync(work); } catch {}
  }
}

/** 纯 Node 替换器（ELECTRON_RUN_AS_NODE）：等本进程退出 → 备份 → 顶上 → 重启 → 40 秒没起来就回滚。 */
function scheduleSwap(prepared, expectedVersion) {
  const attempt = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-patch-'));
  const marker = path.join(attempt, 'started.txt');
  const log = path.join(os.tmpdir(), 'agent-chat-patch.log');
  const failureFile = path.join(os.tmpdir(), `${path.basename(attempt)}-failure.json`);
  const swapScript = path.join(attempt, 'patch-swap.mjs');
  const swapSource = path.join(root, 'electron', 'platform-patch-swap.mjs');
  fs.writeFileSync(swapScript, fs.readFileSync(swapSource, 'utf8'), 'utf8');

  const exe = process.execPath;
  // 重启时把原来的启动参数带上（--user-data-dir 之类），不然换了台机器一样的环境就变了。
  // process.argv[0] 是 exe 自己，从 1 开始才是参数。
  const argv = process.argv.slice(1).filter((item) => !/^--?[a-z-]*type=/.test(item));
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    AC_LOG: log,
    AC_ASAR: prepared.asarPath,
    AC_BACKUP: prepared.backup,
    AC_STAGED: prepared.staged,
    AC_STAGED_SIZE: String(prepared.size || 0),
    AC_CROSS_VOL: prepared.crossVolume ? '1' : '0',
    AC_LAYOUT: prepared.layout || 'asar',
    AC_PATCH_MARKER: marker,
    AC_PATCH_ATTEMPT: attempt,
    AC_PATCH_ROOT: prepared.asarPath,
    AC_PATCH_VERSION: String(expectedVersion),
    AC_OLD_VERSION: loadedPackageVersion || currentAppVersion(),
    AC_PATCH_FAILURE_FILE: failureFile,
    AC_EXE: exe,
    AC_ARGS_JSON: JSON.stringify(argv),
    AC_PARENT_PID: process.pid ? String(process.pid) : '',
  };

  spawn(exe, [swapScript], {
    detached: true, stdio: 'ignore', windowsHide: true, env,
  }).unref();
  return { marker, script: swapScript, failureFile };
}

/** 启动时收尾：清掉上次留下的半成品和过期临时更新目录。 */
function tidyPatchLeftovers() {
  try {
    const dir = resourcesDir();
    const layout = resolveInstallLayout(dir);
    if (layout) {
      // Only remove known staging artifacts. Keep app.asar.bak/app.bak for explicit,
      // verified rollback and never treat an unpacked install as absent.
      for (const name of fs.readdirSync(dir)) {
        if (/^app(?:\.asar)?\.\d+\.new$/.test(name)) {
          try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* 忽略 */ }
        }
      }
    }
  } catch { /* 没权限就算了，不影响启动 */ }

  try {
    const tmp = os.tmpdir();
    const activeAttempt = process.env.AC_PATCH_ATTEMPT ? path.resolve(process.env.AC_PATCH_ATTEMPT).toLowerCase() : '';
    const activeFailure = process.env.AC_PATCH_FAILURE_FILE ? path.resolve(process.env.AC_PATCH_FAILURE_FILE).toLowerCase() : '';
    const staleCutoff = Date.now() - 5 * 60 * 1000;
    for (const ent of fs.readdirSync(tmp, { withFileTypes: true })) {
      if (!ent.name.startsWith('agent-chat-patch-')) continue;
      const full = path.join(tmp, ent.name);
      const resolved = path.resolve(full).toLowerCase();
      if (resolved === activeAttempt || resolved === activeFailure) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs > staleCutoff) continue;
        if (ent.isDirectory()) {
          fs.rmSync(full, { recursive: true, force: true });
        } else if (ent.isFile() && /^agent-chat-patch-.*-failure\.json$/i.test(ent.name)) {
          fs.rmSync(full, { force: true });
        }
      } catch { /* 忽略正在占用的临时文件 */ }
    }
  } catch { /* 忽略 */ }
}

function notifyPendingPatchFailure(env = process.env) {
  try {
    const report = consumePendingPatchFailure(env);
    if (!report) return;
    const { title, message } = formatPatchFailureDialog(report);
    console.warn('[update]', title, message);
    showDesktopDialog('showMessageBox', {
      type: 'warning',
      title,
      message,
      buttons: ['知道了'],
    });
  } catch (error) {
    console.warn('[update] 读取上次更新失败提示出错：', error.message);
  }
}

/** 下载 → 校验 → 静默安装 → 退出。安装版会自己覆盖旧文件，不用用户点下一步。 */
let installingUpdate = false;
async function installUpdate(preferredInfo = null) {
  if (installingUpdate) throw new Error('正在安装更新，请稍等');
  installingUpdate = true;
  try {
    return await installAvailableUpdate(preferredInfo);
  } catch (error) {
    installingUpdate = false;
    throw error;
  }
}

function trustedPreferredUpdate(preferredInfo) {
  if (!preferredInfo || typeof preferredInfo !== 'object' || !preferredInfo.available) return null;
  if (!preferredInfo.patch?.url && !preferredInfo.url) return null;
  const rawOrigin = String(preferredInfo.updateOrigin || '').trim();
  if (rawOrigin) {
    try {
      const origin = new URL(rawOrigin).origin;
      const officialOrigin = new URL(OFFICIAL_SERVER).origin;
      const baseOrigin = new URL(apiBase()).origin;
      if (origin !== officialOrigin && origin !== baseOrigin) return null;
    } catch {
      return null;
    }
  }
  return preferredInfo;
}

async function installAvailableUpdate(preferredInfo = null) {
  sendProgress({ phase: 'connecting', percent: 0 });
  const info = pendingUpdate || trustedPreferredUpdate(preferredInfo) || (await checkUpdate({ refresh: true }));
  if (!info?.available || (!info.url && !info.patch?.url)) throw new Error(info?.error || '没有可安装的更新');
  if (info.patch?.url) {
    await ensureServiceIdleForUpdate();
    const prepared = await preparePatch(info, sendProgress);
    await ensureServiceIdleForUpdate();
    stopDesktopDaemon();
    scheduleSwap(prepared, info.latest);
    sendProgress({ phase: 'restarting', percent: 100 });
    setTimeout(() => { quitting = true; app.exit(0); }, 600);
    return { ok: true, patch: true, size: prepared.size };
  }
  const name = info.file || `Agent-Chat-${info.latest}-Setup.exe`;
  const target = path.join(await pickDownloadRoot(), `agent-chat-update-${Date.now()}`, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  sendProgress({ phase: 'downloading', percent: 0 });
  await downloadFile(new URL(info.url, updateOriginOf(info)).href, target, (percent, stats) => sendProgress({ phase: 'downloading', percent, ...stats }));
  sendProgress({ phase: 'verifying', percent: 100 });
  if (info.sha256) {
    const hash = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      const stream = fs.createReadStream(target);
      stream.on('data', (chunk) => h.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(h.digest('hex')));
    });
    if (hash.toLowerCase() !== String(info.sha256).toLowerCase()) {
      try { fs.rmSync(target, { force: true }); } catch { /* 忽略 */ }
      throw new Error('安装包校验没通过，已删掉，不发车。');
    }
  }
  await ensureServiceIdleForUpdate();
  sendProgress({ phase: 'installing', percent: 100 });
  // 等自己退出之后再让安装器动手，不然文件占用装不上。
  // NSIS 安装版支持 /S 静默；portable 的 exe 不接受 /S，只能退化成"打开让人点下一步"。
  // 2026-11-03：不再用 /S 静默安装。
  // NSIS 的静默安装会先卸载旧版本再装新版本，一旦中途失败（杀软拦截、磁盘满、权限不足），
  // 用户就只剩一个"已经被卸载"的空目录 —— 群里已经有人中招。
  // 现在改成打开安装器，让用户自己点下一步，卸载和安装都由安装程序完整控制。
  stopDesktopDaemon();
  const launchScript = path.join(path.dirname(target), 'launch-installer.mjs');
  fs.writeFileSync(launchScript, fs.readFileSync(path.join(root, 'electron', 'platform-patch-swap.mjs'), 'utf8'), 'utf8');
  spawn(process.execPath, [launchScript], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      AC_SWAP_MODE: 'installer',
      AC_INSTALLER: target,
      AC_PARENT_PID: process.pid ? String(process.pid) : '',
      AC_LOG: path.join(os.tmpdir(), 'agent-chat-patch.log'),
    },
  }).unref();
  setTimeout(() => { quitting = true; app.quit(); }, 400);
  return { ok: true, quiet: false, manual: true };
}

// ── IPC ────────────────────────────────────────────────────────
// 2026-11-15 修复：版本号显示成 2.4.4。
//   app.getVersion() 读的是 exe 的 FileVersion，而我们的更新只替换 app.asar，
//   exe 从来没重编过 —— FileVersion 永远停在打包那次的版本。
//   这里优先读 asar 里的 package.json（= 真正的应用版本）。
ipcMain.handle('agentchat:version', () => loadedPackageVersion || currentAppVersion());

ipcMain.handle('agentchat:set-window-compact', (_e, compact) => {
  if (!window || window.isDestroyed()) return { ok: false };
  const wantCompact = Boolean(compact);
  if (wantCompact === isCompactWindowMode) return { ok: true, compact: isCompactWindowMode, bounds: window.getBounds() };
  try {
    if (wantCompact) persistWindowBounds(); // 缩之前先把宽窗状态落盘（迷你窗模式下不再保存）
    const wasMaximized = window.isMaximized();
    if (window.isFullScreen()) window.setFullScreen(false);
    if (wasMaximized) window.unmaximize();
    const cur = window.getBounds();
    const wa = screen.getDisplayMatching(cur).workArea;
    if (wantCompact) {
      if (!isCompactWindowMode && cur.width >= 720) {
        expandedWindowBounds = { ...cur, isMaximized: wasMaximized };
      }
      isCompactWindowMode = true;
      const targetW = Math.min(compactWindowAnchor?.compactWidth || COMPACT_HOME_WIDTH, wa.width);
      const targetH = Math.min(Math.max(compactWindowAnchor?.compactHeight || cur.height, COMPACT_HOME_HEIGHT), wa.height);
      let rawX = cur.x;
      let rawY = cur.y;
      if (compactWindowAnchor) {
        const rawMovedX = cur.x - compactWindowAnchor.expandedX;
        const rawMovedY = cur.y - compactWindowAnchor.expandedY;
        const movedX = Math.abs(rawMovedX) <= 4 ? 0 : rawMovedX;
        const movedY = Math.abs(rawMovedY) <= 4 ? 0 : rawMovedY;
        rawX = compactWindowAnchor.compactX + movedX;
        rawY = compactWindowAnchor.compactY + movedY;
      }
      const nextX = Math.max(wa.x, Math.min(rawX, wa.x + wa.width - targetW));
      const nextY = Math.max(wa.y, Math.min(rawY, wa.y + wa.height - targetH));
      compactWindowAnchor = null;
      window.setMinimumSize(360, 560);
      window.setBounds({ x: nextX, y: nextY, width: targetW, height: targetH }, true);
    } else {
      isCompactWindowMode = false;
      // 恢复成缩之前的宽窗（位置、大小、是否最大化）；没记录就用上次保存的/默认值。都经过显示器校验。
      const target = resolveWindowBounds(expandedWindowBounds || savedWindowBounds(), displayList());
      compactWindowAnchor = {
        compactX: cur.x,
        compactY: cur.y,
        compactWidth: Math.min(Math.max(cur.width || COMPACT_HOME_WIDTH, 360), 480),
        compactHeight: Math.min(Math.max(cur.height || COMPACT_HOME_HEIGHT, COMPACT_HOME_HEIGHT), wa.height),
        expandedX: target.x,
        expandedY: target.y,
      };
      window.setMinimumSize(target.minWidth, target.minHeight);
      window.setBounds({ x: target.x, y: target.y, width: target.width, height: target.height }, true);
      if (target.isMaximized) window.maximize();
    }
    return { ok: true, compact: isCompactWindowMode, bounds: window.getBounds() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

async function probeStandaloneCollabBridge() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), attempt === 0 ? 1500 : 2500);
      let resp;
      try {
        resp = await fetch('http://127.0.0.1:3323/api/collab-health', { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!resp.ok) continue;
      const info = await resp.json().catch(() => null);
      if (!info || info.ok !== true || info.service !== 'AgentChat-CollabStandalone') continue;
      const sDataDir = String(info.dataDir || '').trim();
      if (!sDataDir) continue;
      for (const fname of ['.collab-local-token', '.web-bot-token']) {
        const fp = path.join(sDataDir, fname);
        if (!fs.existsSync(fp)) continue;
        const tok = fs.readFileSync(fp, 'utf8').trim();
        if (/^[a-f0-9]{64}$/i.test(tok)) {
          return { ok: true, baseUrl: 'http://127.0.0.1:3323', token: tok, standalone: true, dataDir: sDataDir };
        }
      }
    } catch { /* retry or fallback */ }
  }
  return null;
}

ipcMain.handle('agentchat:collab-bridge', async () => {
  try {
    const standalone = await probeStandaloneCollabBridge();
    if (standalone) return standalone;
    if (!(await probePort(PORT))) {
      console.warn(`[collab-bridge] 检测到桌面内置 :${PORT} 已离线，正在自动拉起守护进程…`);
      const revived = await startDaemon().catch(() => ({ ok: false }));
      if (revived?.pending) return revived;
      if (!revived?.ok && !(await probePort(PORT))) {
        try {
          const { startPlatformServer } = await import('../src/platform-server.js');
          platformServer = await startPlatformServer({ port: PORT });
        } catch (reviveErr) {
          console.warn(`[collab-bridge] 本进程兜底拉起 :${PORT} 失败：`, reviveErr?.message || reviveErr);
        }
      }
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, '.collab-local-token');
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    }
    const token = fs.readFileSync(file, 'utf8').trim();
    return { ok: true, baseUrl: `http://127.0.0.1:${PORT}`, token };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// 2026-11-14（反馈 #2，追芒）：新消息时任务栏图标闪烁 + 托盘提示
//   用户原话：「能不能做到闪图标或者图标变橙色的方式告知来了新消息了」
//   Windows 用 flashFrame(true)，任务栏图标会闪；点窗口后自动停。
ipcMain.handle('agentchat:attention', (_event, on) => {
  try {
    if (!window || window.isDestroyed()) return { ok: false };
    if (on) {
      // 窗口已经在前台就不用闪了
      if (!window.isMinimized() && window.isVisible() && window.isFocused()) return { ok: true, skipped: true };
      window.flashFrame(true);
      if (trayUnreadCount > 0 || !window.isVisible() || window.isMinimized()) {
        startTrayBlink();
      }
    } else {
      window.flashFrame(false);
      stopTrayBlink();
    }
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});

let cachedWinBadgeIcon = null;
let trayBaseIcon = null;
let cachedTrayUnreadIcon = null;
let trayUnreadCount = 0;
let trayBlinkTimer = null;
let trayBlinkPhase = false;

function getWinBadgeIcon() {
  if (cachedWinBadgeIcon) return cachedWinBadgeIcon;
  // Electron nativeImage 不支持 SVG，直接绘制 16x16 BGRA 抗锯齿红点（带白边）
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const cx = 7.5;
  const cy = 7.5;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      const idx = (y * size + x) * 4;
      if (dist <= 5.8) {
        buf[idx] = 0x4d; buf[idx + 1] = 0x48; buf[idx + 2] = 0xe5; buf[idx + 3] = 0xff; // #e5484d (BGRA)
      } else if (dist <= 7.2) {
        const a = Math.max(0, Math.min(255, Math.round((7.2 - dist) / 1.4 * 255)));
        buf[idx] = 0xff; buf[idx + 1] = 0xff; buf[idx + 2] = 0xff; buf[idx + 3] = a;
      }
    }
  }
  cachedWinBadgeIcon = nativeImage.createFromBitmap(buf, { width: size, height: size });
  return cachedWinBadgeIcon;
}

// 2026-12-27（反馈 #85）：最小化到托盘时，合成带右上角红点的托盘图标 + 闪烁提醒 + 悬停未读提示
function getTrayUnreadIcon() {
  if (cachedTrayUnreadIcon) return cachedTrayUnreadIcon;
  if (!trayBaseIcon || trayBaseIcon.isEmpty()) return getWinBadgeIcon();
  try {
    const resized = trayBaseIcon.resize({ width: 32, height: 32 });
    const sz = resized.getSize();
    const w = sz.width || 32;
    const h = sz.height || 32;
    const raw = resized.toBitmap();
    if (!raw || raw.length < w * h * 4) return getWinBadgeIcon();
    const buf = Buffer.from(raw);
    const r = Math.max(4.5, w * 0.23);
    const border = Math.max(1.2, w * 0.055);
    const cx = w - r - 1;
    const cy = r + 1;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const dist = Math.hypot(x - cx, y - cy);
        if (dist > r + border) continue;
        const idx = (y * w + x) * 4;
        if (dist <= r) {
          buf[idx] = 0x4d; buf[idx + 1] = 0x48; buf[idx + 2] = 0xe5; buf[idx + 3] = 0xff; // #e5484d (BGRA)
        } else {
          const alpha = Math.max(0, Math.min(1, (r + border - dist) / border));
          const inv = 1 - alpha;
          buf[idx] = Math.round(buf[idx] * inv + 0xff * alpha);
          buf[idx + 1] = Math.round(buf[idx + 1] * inv + 0xff * alpha);
          buf[idx + 2] = Math.round(buf[idx + 2] * inv + 0xff * alpha);
          buf[idx + 3] = Math.max(buf[idx + 3], Math.round(255 * alpha));
        }
      }
    }
    cachedTrayUnreadIcon = nativeImage.createFromBitmap(buf, { width: w, height: h });
    return cachedTrayUnreadIcon;
  } catch {
    return getWinBadgeIcon();
  }
}

function stopTrayBlink() {
  if (trayBlinkTimer) {
    clearInterval(trayBlinkTimer);
    trayBlinkTimer = null;
  }
  trayBlinkPhase = false;
  if (tray && !tray.isDestroyed()) {
    try {
      const targetIcon = trayUnreadCount > 0 ? getTrayUnreadIcon() : trayBaseIcon;
      if (targetIcon && !targetIcon.isEmpty()) tray.setImage(targetIcon);
    } catch { /* ignore */ }
  }
}

function startTrayBlink() {
  if (!tray || tray.isDestroyed()) return;
  if (trayBlinkTimer) return;
  trayBlinkPhase = true;
  try { tray.setImage(getTrayUnreadIcon()); } catch { /* ignore */ }
  trayBlinkTimer = setInterval(() => {
    if (!tray || tray.isDestroyed()) {
      stopTrayBlink();
      return;
    }
    if (window && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused()) {
      stopTrayBlink();
      return;
    }
    trayBlinkPhase = !trayBlinkPhase;
    try {
      const nextIcon = trayBlinkPhase ? getTrayUnreadIcon() : (trayBaseIcon || getTrayUnreadIcon());
      if (nextIcon && !nextIcon.isEmpty()) tray.setImage(nextIcon);
    } catch { /* ignore */ }
  }, 550);
  trayBlinkTimer.unref?.();
}

function syncTrayUnreadState(count) {
  const n = Math.max(0, Math.round(Number(count) || 0));
  trayUnreadCount = n;
  if (!tray || tray.isDestroyed()) return;
  try {
    tray.setToolTip(n > 0 ? `Agent Chat · ${n} 条未读消息` : 'Agent Chat');
  } catch { /* ignore */ }
  if (n > 0) {
    const hiddenOrBackground = !window || window.isDestroyed() || !window.isVisible() || window.isMinimized() || !window.isFocused();
    if (hiddenOrBackground) {
      startTrayBlink();
    } else {
      stopTrayBlink();
    }
  } else {
    stopTrayBlink();
  }
}

// 未读数显示在任务栏/程序坞（macOS 显示数字，Windows 使用原生 BGRA 红点 + 托盘红点闪烁提示）
ipcMain.handle('agentchat:set-badge', (_event, count) => {
  try {
    const n = Number(count) || 0;
    if (process.platform === 'darwin') {
      app.dock?.setBadge(n > 0 ? String(n) : '');
    } else if (window && !window.isDestroyed()) {
      if (n > 0) {
        window.setOverlayIcon(getWinBadgeIcon(), n + ' 条未读');
      } else {
        window.setOverlayIcon(null, '');
      }
    }
    syncTrayUnreadState(n);
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});

// ── 本机 QQ Agent 接入（Nono 2026-11-03）────────────────────
// 群友不用 cmd、不用令牌：客户端自己扫本机 QQ Agent 数据目录，
// 一键把人设/记忆/插件配置带过来。数据全程留在本机。
ipcMain.handle('agentchat:qqa-detect', async (_event, options) => {
  try {
    const mod = await import('../src/platform-qqa-import.js');
    const found = await mod.detectQqa({ extended: options?.extended === true, searchRoots: ['desktop', 'documents', 'downloads'].map(key => app.getPath(key)) });
    return {
      ok: true,
      found: found.map((item) => {
        return {
          dir: item.dir,
          name: item.name || path.basename(path.dirname(item.dir)) || 'QQ Agent',
          personaLength: item.personaLength,
          hasMemory: item.hasMemory,
          model: item.model,
          updatedAt: item.updatedAt
        };
      })
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('agentchat:qqa-select-dir', async () => {
  try {
    const selection = await showDesktopDialog('showOpenDialog', { title: '选择 QQ Agent 安装目录或数据目录', properties: ['openDirectory'] });
    if (!selection || selection.canceled || !selection.filePaths[0]) return { ok: true, canceled: true };
    const dir = selection.filePaths[0];
    const mod = await import('../src/platform-qqa-import.js');
    const found = await mod.detectQqa({ roots: [dir], scanRoots: [dir], maxDepth: 3, maxTimeMs: 5000 });
    return { ok: true, found, selectedDir: dir };
  } catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.handle('agentchat:native-groups-session', async (event, input) => {
  const token = input?.token;
  if (!pageMayConfigure(event) || typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) return { ok: false };
  try {
    const cloudOrigin = localServices.origin();
    const user = await localServices.identity(token, cloudOrigin);
    let binding;
    try { binding = await localServices.requestBinding(token, { create: false }); }
    catch {
      // 旧迁移目录可能由独立服务接管，保存会话供该服务恢复。
      const legacy = localBotBinding();
      if (cloudOrigin !== OFFICIAL_SERVER || String(legacy?.ownerId) !== String(user.id)) return { ok: false };
      binding = legacy;
    }
    if (localServices.origin() !== cloudOrigin) return { ok: false };
    if (binding?.direct) return { ok: true };
    const dir = binding?.dir || dataDir;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'platform-session.json'), JSON.stringify({ token, cloudOrigin, at: Date.now() }), { mode: 0o600 });
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// 本机请求通过同一 WebContents 识别取消和流式回包。
ipcMain.handle('agentchat:local-bots-status', async (_event, input) => {
  try {
    const b = await localServices.requestBinding(input?.token, { create: false });
    return b
      ? { available: true, binding: { native: true, enabled: true, ownerId: b.ownerId, cloudOrigin: b.cloudOrigin } }
      : { available: false };
  } catch (e) {
    return { available: false, error: String(e?.message || e) };
  }
});

ipcMain.handle('agentchat:local-bot-request', async (event, input) => {
  if (!pageMayConfigure(event) || (event.senderFrame && event.senderFrame !== event.sender.mainFrame)) return {ok:false,error:'请从桌面客户端主页面使用本机助手'};
  try {
    const sender = event.sender;
    return await botProxy.request({
      id: sender.id,
      send(data) {
        if (!sender.isDestroyed()) sender.send('agentchat:local-bot-stream', data);
      }
    }, input);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

ipcMain.on('agentchat:local-bot-stream-start', (event, id) => {
  botProxy.start(event.sender, String(id || '')).catch(() => {});
});

ipcMain.on('agentchat:local-bot-cancel', (event, id) => {
  try { botProxy.cancel(event.sender, String(id || '')); } catch { /* 忽略 */ }
});

// 渲染进程断开时清理挂起的流
app.on('web-contents-created', (_event, contents) => {
  contents.on('destroyed', () => {
    try { botProxy.disconnect(contents); } catch { /* 忽略 */ }
  });
});

ipcMain.handle('agentchat:qqa-connect', async (event,input) => {
  if(!pageMayConfigure(event))return {ok:false,error:'只能在当前服务器的客户端页面接入'};
  // 2026-11-14 致命修复：改走 localServices.connect()。
  //   原来调用 connectQqaProfile({binding: nativeGroupsBinding}) ——
  //   nativeGroupsBinding 只从 .web-bot-token 读，全新用户是 null，
  //   connectQqaProfile 第一行就抛「尚未连接本机 Bot」→ 表现为「点了没反应」。
  //   现在 localServices.connect() 会自动拉起本机服务再导入。
  try {
    return await localServices.connect(input?.dir, input?.token);
  } catch (error) {
    const msg = ['TimeoutError','AbortError'].includes(error?.name)
      ? '接入等待超时，请先刷新 Bot 列表确认是否已完成'
      : String(error?.message || '本机接入失败');
    return { ok: false, error: msg };
  }
});

ipcMain.handle('agentchat:qqa-import', async (_event, dir) => {
  try {
    const mod = await import('../src/platform-qqa-import.js');
    const profile = mod.readQqaProfile(String(dir || ''));
    return { ok: true, profile: { name: profile.name, persona: profile.persona, customRules: profile.customRules, memoryCount: profile.memoryCount, model: profile.model, baseUrl: profile.baseUrl } };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('agentchat:check-update', (_event, options) => checkUpdate(options || {}));
ipcMain.handle('agentchat:install-update', (_event, preferredInfo) => installUpdate(preferredInfo));
ipcMain.handle('agentchat:open-download', (_event, url) => {
  if (/^https?:\/\//.test(String(url || ''))) shell.openExternal(url);
});
// Electron 的 getLoginItemSettings 在 Windows 上经常和真实注册表对不上（尤其是带 --hidden 参数时），
// 直接问注册表最靠谱：有这一项、而且指向当前 exe，就算自启成功。
async function readAutostartEntry() {
  if (process.platform !== 'win32') return null;
  try {
    const {stdout:out} = await execFileAsync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'electron.app.Agent Chat'], { encoding: 'utf8', timeout:2000, windowsHide: true });
    const line = out.split(/\r?\n/).find((item) => item.includes('electron.app.Agent Chat')) || '';
    const match = /REG_SZ\s+(.+)$/.exec(line.trim());
    return match ? match[1].trim() : '';
  } catch { return null; }
}

ipcMain.handle('agentchat:get-autostart', async () => {
  const settings = readSettings();
  const wanted = settings.autostart !== false;
  if (!app.isPackaged || isPortable()) return { enabled: false, supported: false, portable: isPortable() };
  const entry = await readAutostartEntry();
  const enabled = Boolean(entry && entry.toLowerCase().includes(process.execPath.toLowerCase()));
  return { enabled, wanted, supported: true, entry: entry || '' };
});
ipcMain.handle('agentchat:set-autostart', (_event, on) => {
  writeSettings({ autostart: Boolean(on) });
  return applyAutostart(Boolean(on));
});
ipcMain.on('agentchat:set-ui-theme', (event, profile) => {
  if (!pageMayConfigure(event)) return;
  applyUiThemeProfile(profile);
});
ipcMain.handle('agentchat:restart', async () => {
  const service = await platformStatus(PORT, 2500);
  if (platformServer && (service?.busy || service?.pending)) {
    await showDesktopDialog('showMessageBox', { type: 'info', message: '本机还有任务在运行，请等任务结束后再重启。' });
    return { ok: false };
  }
  quitting = true;
  // A detached busy daemon can outlive a renderer restart.
  if (service?.ready && !service.busy) stopDesktopDaemon();
  app.relaunch();
  app.exit(0);
});
ipcMain.on('agentchat:retry-load', async () => {
  try {
    const proxyProbeTarget = isLoopbackUrl(apiBase()) ? OFFICIAL_SERVER : apiBase();
    await Promise.race([resolveProxyForSession(proxyProbeTarget), delay(3000)]);
  } catch { /* 忽略 */ }
  try { retryActiveWindowLoad?.(); } catch { /* 忽略 */ }
});
// 连哪台服务器：桌面版也得能改，不然每个装了桌面版的人都只看见自己电脑里的空库。
ipcMain.handle('agentchat:get-server', (event) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面改服务器地址' };
  let saved = '';
  try { saved = String(readSettings().server || ''); } catch { /* 读不到就当空 */ }
  // 这里报「实际在用哪台」，不是「配置里写了什么」 —— 新装默认官方服务器时，
  // 界面要能如实显示 agent-chat.top，别让人以为还在本机。
  return { ok: true, server: defaultServer(), saved, local: `http://127.0.0.1:${PORT}`, official: OFFICIAL_SERVER };
});
ipcMain.handle('agentchat:set-server', (event, value) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面改服务器地址' };
  const raw = String(value || '').trim();
  let normalized = '';
  if (raw) {
    try { normalized = normalizeServerUrl(raw); } catch (error) { return { ok: false, error: error.message }; }
  }
  // 空值 = 用回本机，同时打个标记 —— 以后 defaultServer 靠这个标记判断
  // 「用户真的选过本机」，而不是「配置里碰巧有个空值」。
  writeSettings({ server: normalized, useLocal: !normalized });
  return { ok: true, server: normalized, restart: true };
});
ipcMain.handle('agentchat:get-download-dir', (event) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面查看下载目录' };
  return getDownloadDirInfo();
});
ipcMain.handle('agentchat:set-download-dir', async (event, value) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面修改下载目录' };
  const raw = String(value || '').trim();
  if (!raw) {
    writeSettings({ downloadDir: '' });
    return getDownloadDirInfo();
  }
  try {
    const resolved = path.resolve(raw);
    await fs.promises.mkdir(resolved, { recursive: true });
    writeSettings({ downloadDir: resolved });
    return getDownloadDirInfo();
  } catch (error) {
    return { ok: false, error: '目录不可写：' + error.message };
  }
});
function resolvePickerDefaultPath(raw, mode) {
  const text = String(raw || '').trim();
  if (!text) return undefined;
  try {
    const resolved = path.resolve(text);
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      if (mode === 'folder' && !st.isDirectory()) return path.dirname(resolved);
      return resolved;
    }
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved && fs.existsSync(parent)) return parent;
  } catch {}
  return undefined;
}
function sanitizePickerFilters(rawFilters) {
  if (!Array.isArray(rawFilters) || !rawFilters.length) return undefined;
  const cleaned = [];
  let hasAll = false;
  for (const item of rawFilters.slice(0, 8)) {
    const name = String(item?.name || '').trim().slice(0, 48);
    const exts = (Array.isArray(item?.extensions) ? item.extensions : [])
      .map((ext) => String(ext || '').trim().replace(/^\.+/, '').toLowerCase())
      .filter((ext) => ext === '*' || /^[a-z0-9_-]{1,16}$/.test(ext));
    if (!name || !exts.length) continue;
    if (exts.includes('*')) hasAll = true;
    cleaned.push({ name, extensions: exts });
  }
  if (!cleaned.length) return undefined;
  if (!hasAll) cleaned.push({ name: '所有文件', extensions: ['*'] });
  return cleaned;
}
ipcMain.handle('agentchat:pick-path', async (event, options) => {
  if (!pageMayConfigure(event)) return '';
  const mode = options?.mode === 'file' ? 'file' : 'folder';
  const title = String(options?.title || '').trim().slice(0, 80)
    || (mode === 'file' ? '选择文件' : '选择文件夹');
  const dialogOptions = {
    title,
    properties: mode === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory'],
  };
  const defaultPath = resolvePickerDefaultPath(options?.defaultPath, mode);
  if (defaultPath) dialogOptions.defaultPath = defaultPath;
  if (mode === 'file') {
    const filters = sanitizePickerFilters(options?.filters);
    if (filters) dialogOptions.filters = filters;
  }
  const selection = await showDesktopDialog('showOpenDialog', window || undefined, dialogOptions);
  return !selection || selection.canceled ? '' : selection.filePaths[0] || '';
});
ipcMain.handle('agentchat:choose-collab-workspace', async (event) => {
  if (!pageMayConfigure(event)) return '';
  const selection = await showDesktopDialog('showOpenDialog', window || undefined, {
    title: '选择协作室工作区文件夹',
    properties: ['openDirectory'],
  });
  return !selection || selection.canceled ? '' : selection.filePaths[0] || '';
});
ipcMain.handle('agentchat:choose-download-dir', async (event) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面修改下载目录' };
  const selection = await showDesktopDialog('showOpenDialog', window || undefined, {
    title: '选择下载与更新存储目录',
    defaultPath: await resolveDownloadDir(),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!selection || selection.canceled || !selection.filePaths?.length) {
    return { ...(await getDownloadDirInfo()), canceled: true };
  }
  try {
    const resolved = path.resolve(selection.filePaths[0]);
    await fs.promises.mkdir(resolved, { recursive: true });
    writeSettings({ downloadDir: resolved });
    return { ...(await getDownloadDirInfo()), canceled: false };
  } catch (error) {
    return { ok: false, error: '所选目录不可写：' + error.message };
  }
});
ipcMain.handle('agentchat:set-ask-before-download', (event, enabled) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面修改下载设置' };
  writeSettings({ askBeforeDownload: Boolean(enabled) });
  return getDownloadDirInfo();
});
ipcMain.handle('agentchat:open-download-dir', async (event) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面打开下载目录' };
  const dir = await resolveDownloadDir();
  await shell.openPath(dir);
  return { ok: true, dir };
});
ipcMain.handle('agentchat:show-item-in-folder', async (event, filePath) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在本机页面操作下载目录' };
  const dir = path.resolve(await resolveDownloadDir());
  try {
    const raw = String(filePath || '').trim();
    if (raw) {
      const resolved = path.resolve(raw);
      const rel = path.relative(dir, resolved);
      const inDefaultDir = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
      const inRecentSaved = recentDownloadPaths.has(normalizeDownloadKey(resolved));
      if ((inDefaultDir || inRecentSaved) && fs.existsSync(resolved)) {
        shell.showItemInFolder(resolved);
        return { ok: true, path: resolved };
      }
    }
  } catch { /* fallback to dir */ }
  await shell.openPath(dir);
  return { ok: true, dir };
});

let desktopPluginRuntime = null;
async function getDesktopPluginRuntime() {
  if (!desktopPluginRuntime) {
    desktopPluginRuntime = new PluginRuntime({
      dataDir: path.join(app.getPath('userData'), 'local-plugins'),
      appVersion: app.getVersion(),
      log: (...a) => console.log('[desktop-plugin]', ...a),
    });
    await desktopPluginRuntime.loadAllEnabled().catch(() => {});
  }
  return desktopPluginRuntime;
}

ipcMain.handle('agentchat:plugin-runtime', async (event, action, payload = {}) => {
  if (!pageMayConfigure(event)) return { ok: false, error: '只能在客户端页面管理本机插件' };
  const rt = await getDesktopPluginRuntime();
  const act = String(action || '');
  try {
    if (act === 'list') {
      return { ok: true, items: rt.list(), desktopLocal: true };
    }
    if (act === 'installFromUrl') {
      const rawUrl = String(payload?.url || '');
      const baseOrigin = new URL(apiBase()).origin;
      const target = new URL(rawUrl, baseOrigin);
      if (target.origin !== baseOrigin && target.origin !== OFFICIAL_SERVER) {
        return { ok: false, error: '只允许从当前服务器或官方市场下载安装插件' };
      }
      if (!target.pathname.startsWith('/api/market/plugins/') && !target.pathname.startsWith('/api/public/market/plugins/')) {
        return { ok: false, error: '无效的插件市场下载地址' };
      }
      const res = await electronNet.fetch(target.href, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { ok: false, error: `下载插件失败（HTTP ${res.status}）${text ? '：' + text.slice(0, 120) : ''}` };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return await rt.install(buf, { source: 'market', itemKey: String(payload?.key || '') });
    }
    if (act === 'installFromZipBase64') {
      const buf = Buffer.from(String(payload?.zip || ''), 'base64');
      if (!buf.length) return { ok: false, error: '插件压缩包为空' };
      return await rt.install(buf, { source: 'upload', itemKey: '' });
    }
    if (act === 'uninstall') {
      return await rt.uninstall(String(payload?.id || ''));
    }
    if (act === 'enable') {
      return await rt.setEnabled(String(payload?.id || ''), payload?.enabled !== false);
    }
    if (act === 'reload') {
      return await rt.load(String(payload?.id || ''));
    }
    if (act === 'getPanel') {
      return rt.getPanelBundle(String(payload?.id || ''));
    }
    if (act === 'callRoute') {
      return await rt.invokeRoute(String(payload?.id || ''), {
        method: payload?.method,
        subPath: payload?.subPath,
        body: payload?.body ?? null,
      });
    }
    return { ok: false, error: '不支持的插件操作' };
  } catch (error) {
    return { ok: false, error: String(error?.message || error || '插件操作失败') };
  }
});

/**
 * 确保后台服务在跑。
 *
 * 这台机器是「服务器」的时候，服务必须活过 GUI 重启 —— 所以走 scripts/platform-daemon.js：
 * 它是独立进程，GUI 只负责把它拉起来、然后当普通客户端去连它。
 * 这样更新程序（重启 GUI）时，聊天、网站、Bot 连接全都不断，Cloudflare 也不会 502。
 *
 * 只有「这台机器当服务器」才需要守护进程；连别人服务器的人不用起。
 */

// Stop only this installation's daemon. Validate process identity before using its PID.
function stopDesktopDaemon() {
  if (process.platform !== 'win32') return;
  const daemonFile = path.join(dataDir, 'daemon.pid');
  if (!fs.existsSync(daemonFile)) return;
  const rawPid = fs.readFileSync(daemonFile, 'utf8').trim();
  if (!/^\d+$/.test(rawPid)) return;
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try { process.kill(pid, 0); } catch (err) {
    if (err?.code === 'ESRCH') {
      try { fs.rmSync(daemonFile, { force: true }); } catch { /* ignore */ }
      return;
    }
  }
  try {
    const daemonPath = path.join(root, 'scripts', 'platform-daemon.js');
    const query = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:AC_DAEMON_PID); if ($p) { $p | Select-Object ExecutablePath, CommandLine | ConvertTo-Json -Compress }";
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', query], {
      windowsHide: true,
      timeout: 8000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AC_DAEMON_PID: String(pid) },
    }).trim();
    if (!out) return;
    let info = null;
    try { info = JSON.parse(out); } catch { return; }
    const exePath = String(info?.ExecutablePath || '');
    const cmdLine = String(info?.CommandLine || '');
    if (exePath.toLowerCase() === process.execPath.toLowerCase() && cmdLine.toLowerCase().includes(daemonPath.toLowerCase())) {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000, stdio: 'pipe' });
      try { fs.rmSync(daemonFile, { force: true }); } catch { /* ignore */ }
    }
  } catch (err) {
    console.warn('[daemon] 停止后台守护进程失败（忽略继续）：', err?.message || err);
  }
}

async function ensureServiceIdleForUpdate() {
  const status = await platformStatus(PORT, 2500);
  if (status?.busy || status?.pending) throw new Error('本机服务正在处理任务，请等协作、创作或助手回复结束后再安装更新。');
}

const startDaemon = shareServiceStart(async ({ timeoutMs = 12000, intervalMs = 150 } = {}) => {
  let status = await platformStatus(PORT);
  if (status?.pending) status = await platformStatus(PORT, 4500);
  if (status?.ready) return { ok: true, existing: true };
  if (status?.pending && (platformServer || fs.existsSync(path.join(dataDir, 'daemon.pid')))) {
    return { ok: false, pending: true, error: '本机服务正在忙，请稍后重试' };
  }
  const daemon = path.join(root, 'scripts', 'platform-daemon.js');
  if (!fs.existsSync(daemon)) return { ok: false, error: '守护脚本不存在' };
  let child;
  let exited = false;
  let settled = false;
  let timer;
  let timeout;
  const finish = result => {
    if (settled) return;
    settled = true;
    clearTimeout(timer); clearTimeout(timeout);
    if (!result.ok && child && !exited) try { child.kill(); } catch {}
  };
  try {
    child = spawn(process.execPath, [daemon], {
      // Detached children must not write to pipes closed by Electron after readiness.
      detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', QQA_DESKTOP_APP: '1', QQA_DAEMON_CHILD: '1', QQA_DAEMON_PORT: String(PORT), QQA_PLATFORM_PORT: String(PORT), QQA_PLATFORM_DATA_DIR: dataDir }
    });
    const failed = new Promise(resolve => {
      child.once('error', error => resolve({ ok: false, error: error.message }));
      child.once('exit', (code, signal) => { exited = true; resolve({ ok: false, error: `守护进程提前退出 code=${code} signal=${signal || 'none'}` }); });
      timeout = setTimeout(() => resolve({ ok: false, error: `守护进程就绪超时 ${timeoutMs}ms` }), timeoutMs);
      timeout.unref?.();
    });
    const ready = (async () => {
      while (!settled) {
        await new Promise(resolve => { timer = setTimeout(resolve, intervalMs); timer.unref?.(); });
        if (!settled && await probePort(PORT)) return { ok: true, pid: child.pid };
      }
      return { ok: false, error: '守护进程未就绪' };
    })();
    const result = await Promise.race([failed, ready]);
    finish(result);
    child.unref();
    return result;
  } catch (error) {
    const result = { ok: false, error: error.message };
    finish(result);
    return result;
  }
});

// 复用已接入目录，避免应用重启后还要手动打开 Bot 页面来启动守护进程。
async function restoreLocalBotServicesOnBoot() {
  const origin = localServices.origin();
  const dirs = new Set([dataDir]);
  const legacy = localBotBinding();
  if (legacy?.dir) dirs.add(legacy.dir);
  try {
    for (const entry of await fs.promises.readdir(localServices.rootDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.add(path.join(localServices.rootDir, entry.name));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[boot] 无法扫描本机 Bot 目录');
  }
  const restore = new Map();
  for (const dir of dirs) {
    try {
      const sessionFile = path.join(dir, 'platform-session.json');
      const accounts = JSON.parse(await fs.promises.readFile(path.join(dir, 'accounts.json'), 'utf8'));
      const saved = JSON.parse((await fs.promises.readFile(sessionFile, 'utf8')).replace(/^\uFEFF/, ''));
      const token = saved?.token;
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) continue;
      // 旧会话没记来源。按账户目录验证归属，旧迁移目录则使用历史默认站点。
      const owner = accounts.accounts?.[0];
      const isAccountDir = owner?.id && path.resolve(dir) === localServices.directory(owner, origin);
      const isLegacyDir = dir === legacy?.dir || dir === dataDir;
      if (saved.cloudOrigin ? saved.cloudOrigin !== origin : !isAccountDir && !(isLegacyDir && origin === OFFICIAL_SERVER)) continue;
      if (quitting || localServices.origin() !== origin) return;
      if (isAccountDir || !restore.has(token)) restore.set(token, sessionFile);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[boot] 恢复一个本机 Bot 接入失败');
    }
  }
  await Promise.all(Array.from(restore, async ([token, sessionFile]) => {
    // 开机时系统网络可能尚未就绪。每个目录单独重试，避免拖住其他 Bot。
    for (const wait of [0, 5000, 10000, 20000, 40000, 60000]) {
      if (wait) await delay(wait, undefined, { ref: false });
      if (quitting || localServices.origin() !== origin) return;
      try {
        const current = JSON.parse((await fs.promises.readFile(sessionFile, 'utf8')).replace(/^\uFEFF/, ''));
        if (current?.token !== token) return;
        if (quitting || localServices.origin() !== origin) return;
        await localServices.requestBinding(token, { create: false });
        return;
      } catch (error) {
        if (error.code === 'ENOENT') return;
      }
    }
    console.warn('[boot] 重试后仍无法恢复一个本机 Bot');
  }));
}

async function start() {
  if (app.isPackaged && process.env.AC_PATCH_MARKER && loadedPackageVersion !== process.env.AC_PATCH_VERSION) {
    // Release this candidate's files and single-instance lock so rollback can relaunch.
    app.exit(1);
    return;
  }
  // 上一轮增量更新留下的半成品先清掉，再让 Electron 去加载 app.asar。
  tidyPatchLeftovers();
  const remote = defaultServer();
  if (remote) {
    // 连别人的服务器时，这台机器只是客户端 —— 别给自己再开一条公网隧道，白占带宽。
    // 2026-11-02：原来只关 AUTO_TUNNEL，但本机还留着旧 tunnel.json 时
    // platform-server 会走「固定网址开机自愈」分支把 cloudflared 拉起来，
    // 于是本机旧库又抢回了 agent-chat.top。这里直接把旧固定隧道配置改名停用。
    process.env.QQA_PLATFORM_AUTO_TUNNEL = '0';
    try {
      const tunnelFile = path.join(dataDir, 'tunnel.json');
      if (fs.existsSync(tunnelFile)) {
        fs.renameSync(tunnelFile, `${tunnelFile}.disabled-by-remote-server`);
        console.log('[server] 已连远程服务器，本机固定隧道配置已停用');
      }
    } catch (error) { console.warn('[server] 停用本机隧道失败：', error.message); }
    console.log('[server] 已连到远程服务器：', remote);
  }
  // 本机服务始终起一份：不是为了给人用，是留一条退路 ——
  // 远程地址填错/对方电脑关机时，还能回到本机页面把地址改回来，不然窗口只会是一张白屏。
  //
  // 优先交给独立守护进程（活得比 GUI 久）；它起不来时才退回「在本进程里起」，
  // 保证任何情况下界面都能打开。
  const daemon = await startDaemon();
  if (daemon.ok || daemon.pending) {
    console.log('[daemon] 后台服务已就绪', daemon.existing ? '（已有服务）' : `pid = ${daemon.pid}`);
  } else {
    if (await probePort(PORT)) {
      console.warn('[daemon] 启动检查返回失败但服务已就绪，禁止重复回落：', daemon.error);
    } else {
      console.warn('[daemon] 守护进程起不来，退回本进程启动：', daemon.error, daemon.log || '');
      const { startPlatformServer } = await import('../src/platform-server.js');
      try {
        platformServer = await startPlatformServer({ port: PORT });
      } catch (listenErr) {
        if (listenErr?.code !== 'EADDRINUSE') throw listenErr;
        await new Promise((r) => setTimeout(r, 700));
        if (await probePort(PORT)) {
          console.warn(`[boot] 端口 ${PORT} 已由后台守护进程接管，直接复用`);
        } else {
          let bound = false;
          for (let offset = 1; offset <= 5 && PORT + offset <= 65535; offset += 1) {
            const tryPort = PORT + offset;
            try {
              platformServer = await startPlatformServer({ port: tryPort });
              PORT = tryPort;
              process.env.QQA_PLATFORM_PORT = String(tryPort);
              bound = true;
              console.warn(`[boot] 主端口被占用，已自动切换至备用端口 ${tryPort}`);
              break;
            } catch (retryErr) {
              if (retryErr?.code !== 'EADDRINUSE') throw retryErr;
            }
          }
          if (!bound) {
            if (remote) {
              console.warn('[boot] 本机备用端口均被占用，将以纯远程模式继续启动');
            } else {
              throw listenErr;
            }
          }
        }
      }
    }
  }
  if (app.isPackaged) confirmPatchStartup(root, loadedPackageVersion, process.env);
  if (userRequestedShow && !window) createWindow();
  notifyPendingPatchFailure(process.env);
  restoreLocalBotServicesOnBoot().catch(() => console.warn('[boot] 本机 Bot 恢复失败'));
  keepAwake();
  const settings = readSettings();
  if (settings.autostart !== false) applyAutostart(true);
  // 起来一会儿再查更新，别跟首屏渲染抢带宽。
  const tick = () => {
    checkUpdate().then((info) => {
      if (info.available) {
        console.log('[update] 有新版本', info.latest);
        try { window?.webContents.send('agentchat:update-available', info); } catch { /* 忽略 */ }
      }
    }).catch(() => { /* 网络不通就算了 */ });
  };
  setTimeout(tick, 2500);
  updateTimer = setInterval(tick, UPDATE_INTERVAL);
}

const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
else {
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes('--hidden')) openFromUser();
  });
  app.whenReady().then(async () => {
    await refreshTunnelHost();
    const downloadWarmup = resolveDownloadDir().then(resolveSaveDialogDir).catch(()=>{});
    // 2026-11-11：启动前处理系统代理（死代理会让整个客户端连不上服务器）
    try {
      const proxyProbeTarget = isLoopbackUrl(apiBase()) ? OFFICIAL_SERVER : apiBase();
      const mode = await Promise.race([
        resolveProxyForSession(proxyProbeTarget),
        delay(4000).then(() => 'probe-timeout'),
      ]);
      console.log('[proxy] 启动代理模式:', mode);
    } catch (error) {
      console.warn('[proxy] 代理检测失败，按默认走:', error.message);
    }

    // 2026-11-14：版本变化时清一次网络缓存（修界面没样式的问题）
    await Promise.race([clearCacheOnVersionChange(), delay(3000)]);

    // 默认每次下载前先由用户选择保存位置（关闭开关或静默模式时自动存到非 C 盘默认目录）
    await downloadWarmup;
    session.defaultSession.on('will-download', (_event, item) => {
      configureDownloadItem(item);
    });

    // 仅开发者本机在 desktop.json 显式配置 localUiPreviewDir 时生效：
    // 保持连接线上服务器（不推送给他人），仅把 collab-studio.js / collab-studio.css 重定向到本机预览目录实时生效。
    try {
      const cfg = readSettings();
      const previewDirs = [cfg.localUiPreviewDir, cfg.localUiFallbackDir]
        .map((d) => String(d || '').trim())
        .filter((d) => d && fs.existsSync(d));
      if (previewDirs.length) {
        const PREVIEW_FILES = {
          '/collab-studio.js': 'application/javascript; charset=utf-8',
          '/collab-studio.css': 'text/css; charset=utf-8',
          '/comfy-studio.js': 'application/javascript; charset=utf-8',
          '/comfy-studio.css': 'text/css; charset=utf-8',
          '/ui-airy.js': 'application/javascript; charset=utf-8',
        };
        const resolvePreviewFile = (pathname) => {
          const base = path.basename(pathname);
          for (const dir of previewDirs) {
            const candidate = path.join(dir, base);
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
          }
          return '';
        };
        const previewSrv = http.createServer((req, res) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          const mime = PREVIEW_FILES[u.pathname];
          const filePath = mime ? resolvePreviewFile(u.pathname) : '';
          if (!mime || !filePath) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          res.writeHead(200, {
            'Content-Type': mime,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          });
          fs.createReadStream(filePath).pipe(res);
        });
        await new Promise((resolve) => previewSrv.listen(0, '127.0.0.1', resolve));
        const previewPort = previewSrv.address()?.port;
        app.on('before-quit', () => { try { previewSrv.close(); } catch {} });
        if (previewPort) {
          session.defaultSession.webRequest.onBeforeRequest(
            {
              urls: [
                'https://*/collab-studio.js*',
                'https://*/collab-studio.css*',
                'https://*/comfy-studio.js*',
                'https://*/comfy-studio.css*',
                'https://*/ui-airy.js*',
                'http://*/collab-studio.js*',
                'http://*/collab-studio.css*',
                'http://*/comfy-studio.js*',
                'http://*/comfy-studio.css*',
                'http://*/ui-airy.js*',
              ],
            },
            (details, callback) => {
              try {
                const u = new URL(details.url);
                if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return callback({});
                const mime = PREVIEW_FILES[u.pathname];
                const filePath = mime ? resolvePreviewFile(u.pathname) : '';
                if (!filePath) return callback({});
                const mtime = Math.floor(fs.statSync(filePath).mtimeMs || Date.now());
                return callback({ redirectURL: `http://127.0.0.1:${previewPort}${u.pathname}?preview=${mtime}` });
              } catch {
                return callback({});
              }
            },
          );
          console.log(`[local-ui-preview] 已启用本机前端预览拦截 (127.0.0.1:${previewPort} -> ${previewDirs[0]})`);
        }
      }
    } catch (error) {
      console.warn('[local-ui-preview] 初始化失败（忽略，按线上原样加载）:', error?.message || error);
    }

    // create tray first (pure UI, does not depend on start())
    try {
      const trayIcon = icon(32, 'tray');
      trayBaseIcon = trayIcon;
      cachedTrayUnreadIcon = null;
      tray = new Tray(trayIcon);
      tray.setToolTip('Agent Chat');
      if (trayUnreadCount > 0) syncTrayUnreadState(trayUnreadCount);
      // 2026-11-15：创建后确认图标不是空的，空的话打日志方便排查
      try {
        const bounds = tray.getBounds();
        console.log('[tray] 已创建，图标 ' + (trayIcon.isEmpty() ? '❌ EMPTY' : '✅ ' + trayIcon.getSize().width + 'x' + trayIcon.getSize().height));
        if (bounds && bounds.width === 0 && bounds.height === 0) {
          console.warn('[tray] 托盘图标尺寸为 0，可能不可见');
        }
      } catch { /* getBounds 在部分平台不支持 */ }
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开 Agent Chat', click: openFromUser },
        { label: '检查更新', click: () => {
          openFromUser();
          return checkUpdate({ refresh: true }).then((info) => {
            if (info.available) window?.webContents.send('agentchat:update-available', info);
            else if (info.error) showDesktopDialog('showMessageBox', { type: 'warning', title: '检查更新失败', message: info.error });
            else showDesktopDialog('showMessageBox', { message: '现在已经是最新版。' });
          });
        } },
        { type: 'separator' },
        { label: '退出', click: () => { quitting = true; app.quit(); } }
      ]));
      tray.on('double-click', openFromUser);
    } catch (error) {
      console.warn('[tray] create failed:', error.message);
    }

    try { await start(); }
    catch (error) {
      if (!userRequestedShow) console.error('[boot] Agent Chat 启动失败');
      showDesktopDialog('showErrorBox', 'Agent Chat 启动失败', String(error.message || error));
      app.quit();
      return;
    }
  });
  app.on('activate', openFromUser);
  app.on('window-all-closed', (event) => event.preventDefault());
  app.on('before-quit', () => {
    quitting = true;
    stopTrayBlink();
    rememberUiTheme();
    if (updateTimer) clearInterval(updateTimer);
    try { if (sleepBlocker !== null) powerSaveBlocker.stop(sleepBlocker); } catch { /* 忽略 */ }
    try { stopDesktopDaemon(); } catch (error) { console.error('[quit] 后台服务清理失败', error.message); }
    tray?.destroy();
    platformServer?.close();
  });
  // 不让单个未捕获错误把服务器带走。
  process.on('uncaughtException', (error) => { console.error('[fatal]', error); });
  process.on('unhandledRejection', (error) => { console.error('[reject]', error); });
}
