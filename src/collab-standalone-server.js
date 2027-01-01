// 独立协作室后端引擎（默认监听 127.0.0.1:3323），与 3322 聊天主网关进程物理隔离。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiBotStore } from './platform-apibot.js';
import { createCollabRoutes } from './platform-collab.js';
import { createLocalWebBridge } from './platform-local-web.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_SIBLING_DATA_DIR = path.resolve(APP_ROOT, '..', 'platform');
const DEFAULT_BRIDGE_DATA_DIR = fs.existsSync(LEGACY_SIBLING_DATA_DIR)
  ? LEGACY_SIBLING_DATA_DIR
  : path.join(os.homedir(), '.agentchat-bridge', 'data');
const DATA_DIR = String(process.env.QQA_PLATFORM_DATA_DIR || DEFAULT_BRIDGE_DATA_DIR).trim();
const CRASH_LOG = path.join(DATA_DIR, 'collab-crash.log');
function logFatal(tag, err) {
  const msg = `[${new Date().toISOString()}] [${tag}] ${err?.stack || err?.message || String(err)}\n`;
  try { fs.appendFileSync(CRASH_LOG, msg, 'utf8'); } catch {}
  try { console.error(msg.trim()); } catch {}
}
process.on('uncaughtException', (err) => {
  logFatal('uncaughtException', err);
  if (['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_IPC_CHANNEL_CLOSED'].includes(err?.code)) return;
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  logFatal('unhandledRejection', err);
});
const HOST = String(process.env.QQA_COLLAB_HOST || '127.0.0.1').trim();
const PORT = Math.max(1, Number(process.env.QQA_COLLAB_PORT || 3323));

function readPkgVersion() {
  try {
    const raw = fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8');
    return String(JSON.parse(raw)?.version || '').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function readMtimeMs(relPath) {
  try {
    return fs.statSync(path.join(APP_ROOT, relPath)).mtimeMs;
  } catch {
    return 0;
  }
}

const BOOT_VERSION = readPkgVersion();
const COLLAB_SUBMODULES = (() => {
  try {
    return fs.readdirSync(path.join(APP_ROOT, 'src', 'collab'))
      .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
      .map((f) => `src/collab/${f}`);
  } catch {
    return [];
  }
})();
const WATCH_FILES = [...new Set([
  'package.json',
  'src/collab-standalone-server.js',
  'src/platform-collab.js',
  'src/platform-collab-hermes.js',
  'src/platform-collab-tools.js',
  'src/platform-collab-relay.js',
  'src/platform-collab-groups.js',
  'src/platform-collab-security.js',
  ...COLLAB_SUBMODULES,
  'src/comfy-studio/compute-hub.js',
  'src/comfy-studio/comfy-client.js',
  'src/comfy-studio/studio-manager.js',
  'src/comfy-studio/workflow-engine.js',
  'src/comfy-studio/image-refiner.js',
  'src/comfy-studio/lora-manager.js',
  'src/comfy-studio/lora-trainer.js',
  'src/local-model-wake.js',
])];
const INITIAL_MTIMES = new Map(WATCH_FILES.map((rel) => [rel, readMtimeMs(rel)]));
const RESTART_MARKER = path.join(DATA_DIR, '.collab-pending-restart');

process.env.QQA_LOCAL_WEB_BRIDGE ||= '1';
process.env.QQA_LOCAL_WEB_OWNER ||= '21240935';
const OWNER_ID = String(process.env.QQA_LOCAL_WEB_OWNER || '21240935');

const ALLOWED_ORIGINS = new Set([
  'https://agent-chat.top',
  'https://www.agent-chat.top',
  'https://bot.agent-chat.top',
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function readTokenFile(fileName) {
  try {
    const p = path.join(DATA_DIR, fileName);
    if (!fs.existsSync(p)) return '';
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return '';
  }
}

function tokenEquals(supplied, expected) {
  if (!expected || !/^[a-f0-9]{64}$/.test(supplied) || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function body(req, maxBytes = 16 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size <= maxBytes) chunks.push(buffer);
    else chunks.length = 0;
  }
  if (size > maxBytes) {
    throw Object.assign(new Error(`请求体过大：上限 ${Math.round(maxBytes / 1024)} KiB。请缩短引用文字、减少图片；已有附件无需重复提交。`), {
      status: 413, code: 'REQUEST_BODY_TOO_LARGE', maxBytes,
    });
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const apiBots = new ApiBotStore(DATA_DIR);
import {testRelay} from './comfy-studio/studio-test-relay.js';
const mobileOrigin='https://bot.agent-chat.top';
const mobileSecret=readTokenFile('.studio-link-key');
const mobileKey=readTokenFile('.web-bot-token');
const mobileActive=HOST==='127.0.0.1'&&PORT===3323&&process.env.QQA_LOCAL_WEB_BRIDGE==='1'&&/^[a-f0-9]{64}$/.test(mobileSecret)&&/^[a-f0-9]{64}$/.test(mobileKey);
const localWebBridge = createLocalWebBridge(DATA_DIR);
const collabRoutes = createCollabRoutes({
  dataDir: DATA_DIR, apiBots, json, body, isLocal: true,
  comfyStudioOptions:mobileActive?{mobileOrigin}:{},
  benchmarkPackPath: process.env.AGENTCHAT_BENCHMARK_PACK,
  benchmarkIsolationModule: process.env.AGENTCHAT_BENCHMARK_ISOLATION_MODULE,
});

const signedMobile=mobileActive&&testRelay({origin:mobileOrigin,secret:mobileSecret,botKey:mobileKey,handle:collabRoutes.handleStudioDevice});
let pendingRestart = false;
function getRunningRooms() {
  try {
    const count = collabRoutes.getRunningCount();
    return Number.isSafeInteger(count) && count >= 0 ? count : 1;
  } catch {
    return 1; // 无法确认空闲时禁止自动重载
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const route = url.pathname;
    const origin = String(req.headers.origin || '');

    if (route === '/api/collab-health' && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (isAllowedOrigin(origin)) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
        res.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS');
        res.setHeader('access-control-allow-private-network', 'true');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      return json(res, 200, {
        ok: true,
        service: 'AgentChat-CollabStandalone',
        host: HOST,
        port: PORT,
        pid: process.pid,
        version: BOOT_VERSION,
        runningRooms: getRunningRooms(),
        pendingRestart,
        dataDir: DATA_DIR,
      });
    }

    if(signedMobile&&route.startsWith('/studio/')&&req.socket.remoteAddress==='127.0.0.1'&&req.headers.host==='bot.agent-chat.top')return signedMobile(req,res);
    const localWeb = localWebBridge(req, res, route);
    if (localWeb?.handled) return;

    let userObj = localWeb?.ownerId ? { id: localWeb.ownerId } : null;
    if (!userObj) {
      const isLoopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(req.socket.remoteAddress || ''));
      const allowQueryMediaToken = isLoopback && req.method === 'GET' && route.startsWith('/api/collab/comfy/outputs/');
      const supplied = String(req.headers.authorization || '').replace(/^Bearer /, '').trim()
        || (allowQueryMediaToken ? String(url.searchParams.get('token') || '').trim() : '');
      if (supplied && (!origin || allowQueryMediaToken)) {
        const botToken = readTokenFile('.web-bot-token');
        const collabToken = readTokenFile('.collab-local-token');
        if (tokenEquals(supplied, botToken) || tokenEquals(supplied, collabToken)) {
          userObj = { id: OWNER_ID };
        }
      }
    }

    if (route.startsWith('/api/collab/')) {
      if (!userObj && !route.startsWith('/api/collab/external/')) return json(res, 401, { ok: false, error: '未授权访问独立协作引擎' });
      const handled = await collabRoutes(req, res, url, userObj);
      if (handled) return;
    }

    return json(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    if (!res.headersSent) {
      return json(res, Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 500, { ok: false, error: String(err?.message || err || 'Internal Server Error') });
    }
    try { res.end(); } catch {}
  }
});

server.requestTimeout = 5 * 60_000;
server.keepAliveTimeout = 65000;

server.once('close', collabRoutes.stopSchedules);
server.listen(PORT, HOST, () => {
  console.log(`[collab-standalone] listening on http://${HOST}:${PORT} (version=${BOOT_VERSION}, dataDir=${DATA_DIR}, pid=${process.pid})`);
});

let restarting = false;
let deferredLogged = false;
let idleConfirmTimer = null;

async function hasUpdateSignal() {
  if (await fs.promises.access(RESTART_MARKER).then(()=>true,()=>false)) return true;
  const results = await Promise.all(WATCH_FILES.map(async rel => {
    const stat = await fs.promises.stat(path.join(APP_ROOT,rel)).catch(()=>null);
    return (stat?.mtimeMs || 0) !== INITIAL_MTIMES.get(rel);
  }));
  if (results.some(Boolean)) return true;
  try {
    const raw = await fs.promises.readFile(path.join(APP_ROOT,'package.json'),'utf8');
    return (String(JSON.parse(raw)?.version || '').trim() || 'unknown') !== BOOT_VERSION;
  } catch { return false; }
}

function clearPendingRestartMarker() {
  try {
    if (fs.existsSync(RESTART_MARKER)) fs.unlinkSync(RESTART_MARKER);
  } catch {}
}

function triggerAutoRestart() {
  if (restarting || getRunningRooms() > 0) return;
  restarting = true;
  collabRoutes.stopSchedules();
  clearInterval(watchTimer);
  clearPendingRestartMarker();
  console.log('[collab-standalone] 协作室当前空闲，正在自动重启以加载新版本…');
  let spawned = false;
  const spawnNewAndExit = () => {
    if (spawned) return;
    spawned = true;
    const winStarter = String(process.env.QQA_COLLAB_RESTART_SCRIPT || '').trim();
    if (process.platform === 'win32' && winStarter && fs.existsSync(winStarter)) {
      spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', winStarter], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else {
      spawn(process.execPath, process.argv.slice(1), {
        cwd: APP_ROOT,
        env: process.env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    }
    setTimeout(() => process.exit(0), 100).unref();
  };
  try {
    server.close(() => spawnNewAndExit());
    server.closeAllConnections?.();
  } catch {
    spawnNewAndExit();
  }
  setTimeout(spawnNewAndExit, 600).unref();
}

let checkingUpdate = false;
const watchTimer = setInterval(async () => {
  if (restarting || checkingUpdate) return;
  if (!pendingRestart) {
    checkingUpdate = true;
    try { pendingRestart = await hasUpdateSignal(); }
    finally { checkingUpdate = false; }
  }
  if (!pendingRestart) return;
  const running = getRunningRooms();
  if (running > 0) {
    if (idleConfirmTimer) {
      clearTimeout(idleConfirmTimer);
      idleConfirmTimer = null;
    }
    if (!deferredLogged) {
      deferredLogged = true;
      console.log(`[collab-standalone] 检测到版本/代码更新，当前有 ${running} 个协作室运行中，将在空闲后自动重启…`);
    }
    return;
  }
  if (!idleConfirmTimer) {
    idleConfirmTimer = setTimeout(() => {
      idleConfirmTimer = null;
      triggerAutoRestart();
    }, 1500);
    idleConfirmTimer.unref();
  }
}, 10000);
watchTimer.unref();
