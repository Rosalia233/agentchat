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
import { spawn, execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.QQA_PLATFORM_DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'Agent Chat', 'platform');
const PORT = Number(process.env.QQA_DAEMON_PORT || process.env.QQA_PLATFORM_PORT) || 3320;
const PID_FILE = process.env.QQA_DAEMON_PIDFILE || path.join(DATA_DIR, 'daemon.pid');

fs.mkdirSync(DATA_DIR, { recursive: true });

/**
 * 这个 pid 真的还活着、而且**端口确实在监听**？
 *
 * 只查进程在不在是不够的：之前踩过一次 —— 进程活着但端口没绑上，
 * 于是「复用」判断把它当真，结果本地和公网全是 502/连不上，谁也不知道为什么。
 * 判活的唯一标准是「端口能连上」。
 */
async function alive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try { process.kill(pid, 0); } catch { return false; }
  // 端口通了才算真的在服务
  for (let i = 0; i < 6; i += 1) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 900);
      const res = await fetch(`http://127.0.0.1:${PORT}/api/release`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) return true;
    } catch { /* 继续试 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

const existing = (() => {
  try { return Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch { return 0; }
})();

if (Number(process.env.QQA_DAEMON_CHILD) !== 1 && await alive(existing)) {
  // 已有守护进程在跑而且端口通：什么都不做，让它继续服务。
  console.log(`[daemon] 已在运行 pid=${existing}`);
  process.exit(0);
}
if (Number(process.env.QQA_DAEMON_CHILD) !== 1 && existing) {
  // 进程在、端口不通 —— 这种「僵尸守护」必须先清掉，否则端口永远绑不上。
  console.log(`[daemon] 发现端口不通的旧进程 pid=${existing}，清掉重来`);
  try { execFileSync('taskkill', ['/PID', String(existing), '/F'], { windowsHide: true }); } catch { /* 已退 */ }
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* 忽略 */ }
}
if (Number(process.env.QQA_DAEMON_CHILD) === 1) {
  process.env.QQA_PLATFORM_DATA_DIR ||= DATA_DIR;
  process.env.QQA_PLATFORM_PORT ||= String(PORT);
  // 子进程模式：直接加载真正的服务。
  const { startPlatformServer } = await import('../src/platform-server.js');
  fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  const cleanup = () => { try { fs.rmSync(PID_FILE, { force: true }); } catch { /* 忽略 */ } };
  process.on('exit', cleanup);
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  await startPlatformServer();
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
  fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');
  console.log(`[daemon] 已拉起 pid=${child.pid} port=${PORT}`);
  process.exit(0);
}
