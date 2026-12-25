// headless 入口：node src/server.js（不带 Electron 窗口，浏览器访问控制台）
// 多实例：QQ_AGENT_PROFILE=2 node src/server.js —— 数据目录/端口自动错开，可与主实例同时跑。
import { createApp } from './app.js';
import { acquireInstanceLock, releaseInstanceLock, describeInstance } from './instance-lock.js';

process.on('unhandledRejection', (error) => console.error('[未处理异常]', error));
process.on('uncaughtException', (error) => console.error('[未捕获异常]', error));

// 同一数据目录只允许一个进程接管，否则同一个 QQ 号的消息会被处理两遍
const lock = acquireInstanceLock();
if (!lock.ok) {
  console.error(`[启动失败] ${lock.profile} 已在运行（pid=${lock.pid}），本进程退出。`);
  console.error(`         若确认没有其它实例，删除 ${lock.lockFile} 后重试。`);
  process.exit(1);
}

const app = createApp();
console.log(`[启动] ${describeInstance()}，数据目录：${lock.dir}`);
app.start().catch((error) => {
  console.error('[启动失败]', error);
  releaseInstanceLock();
  process.exit(1);
});

process.on('SIGINT', async () => {
  console.log('退出中…');
  await app.stop();
  releaseInstanceLock();
  process.exit(0);
});

process.on('exit', releaseInstanceLock);
