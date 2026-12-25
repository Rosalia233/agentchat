// 运行标记：同一个数据目录（= 同一个 QQ 号 + 同一份配置）只允许一个 QQ Agent 进程在跑。
// 为什么需要：两个进程同时连同一个 OneBot，群消息会被处理两次、回复也会发两遍。
// 多实例的正确姿势是每个实例独立数据目录（QQ_AGENT_PROFILE / QQ_AGENT_DATA_DIR），
// 那样各自的 instance.lock 互不干扰，可以同时运行。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PROFILE_ID } from './config.js';

const LOCK_FILE = path.join(DATA_DIR, 'instance.lock');

function readLockPid() {
  try {
    return Number(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim()) || 0;
  } catch {
    return 0;
  }
}

/** 进程是否还活着（signal 0 只做存在性探测；EPERM 表示存在但不属于我们）。 */
function isAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * 占住当前数据目录。返回 { ok:true } 表示可以继续启动；
 * { ok:false, pid } 表示已有同数据目录的实例在跑，调用方应当退出。
 */
export function acquireInstanceLock() {
  const info = { lockFile: LOCK_FILE, profile: PROFILE_ID || '默认', dir: DATA_DIR };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const pid = readLockPid();
    if (isAlive(pid)) return { ...info, ok: false, pid };
    try {
      // O_EXCL：两条进程同时启动时，只有一个能创建成功，避免"都判断没人占→互相覆盖"
      fs.writeFileSync(LOCK_FILE, String(process.pid), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // 有人在我们写入的同一瞬间抢占：对方还活着就让位；只是残留文件就覆盖
      const other = readLockPid();
      if (isAlive(other)) return { ...info, ok: false, pid: other };
      fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf8');
    }
    return { ...info, ok: true, pid: process.pid };
  } catch (error) {
    // 锁只是保险丝：数据目录写不进去时不要拦住启动
    return { ...info, ok: true, degraded: true, error: error?.message ?? String(error) };
  }
}

/** 退出时释放（只删自己写的那份，避免误删别的实例的标记）。 */
export function releaseInstanceLock() {
  try {
    if (readLockPid() === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* ignore */ }
}

/** 给日志/界面用的一句话说明。 */
export function describeInstance() {
  return PROFILE_ID ? `实例 ${PROFILE_ID}` : '主实例';
}
