// 常驻服务守护进程：真正对外提供聊天平台的是它，不是 GUI。
//
// 为什么必须拆出来：GUI 每次更新都要重启，重启期间端口没人监听，Cloudflare 就 502。
// 但「更新界面」和「停止服务」本来就是两件事 —— 把服务放在独立进程里，GUI 随便重启，
// 聊天、网站、Bot 连接全都不断。
//
// 用法（由 GUI 自动拉起，也可以手动跑）：
//   node scripts/platform-daemon.js
// 环境变量：
//   QQA_DAEMON_PORT      对外端口，默认 3320
//   QQA_DAEMON_PIDFILE   pid 文件，默认 <dataDir>/daemon.pid
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { probePlatform } from '../src/platform-service-probe.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.QQA_PLATFORM_DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'Agent Chat', 'platform');
const PORT = Number(process.env.QQA_DAEMON_PORT || process.env.QQA_PLATFORM_PORT) || 3320;
const PID_FILE = process.env.QQA_DAEMON_PIDFILE || path.join(DATA_DIR, 'daemon.pid');

fs.mkdirSync(DATA_DIR, { recursive: true });

// PID 可能已被 Windows 复用。只探测服务，不凭历史 PID 终止进程。
async function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch { return false; }
  return probePlatform(PORT);
}

const existing = (() => {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch { return 0; }
})();

if (Number(process.env.QQA_DAEMON_CHILD) !== 1 && await alive(existing)) {
  // 已有守护进程在跑而且端口通：什么都不做，让它继续服务。
  console.log(`[daemon] 已在运行 pid=${existing}`);
  process.exit(0);
}
if (Number(process.env.QQA_DAEMON_CHILD) === 1) {
  process.env.QQA_PLATFORM_DATA_DIR ||= DATA_DIR;
  process.env.QQA_PLATFORM_PORT ||= String(PORT);
  // 子进程模式：直接加载真正的服务。
  const { startPlatformServer } = await import('../src/platform-server.js');
  await startPlatformServer();
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  const cleanup = () => { try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.rmSync(PID_FILE, { force: true }); } catch { /* 忽略 */ } };
  process.on('exit', cleanup);
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
} else {
  // 第一次调用：把自己以 detached 的方式再启一份，然后立刻返回。
  // 这样 GUI 重启、命令行窗口关掉，都不影响服务。
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, QQA_DAEMON_CHILD: '1', QQA_DAEMON_PORT: String(PORT), QQA_DAEMON_PIDFILE: PID_FILE, QQA_PLATFORM_PORT: String(PORT) }
  });
  child.unref();
  console.log(`[daemon] 已拉起 pid=${child.pid} port=${PORT}`);
  process.exit(0);
}
