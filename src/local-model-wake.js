import { localPaths } from './platform-local-paths.js';
import path from 'node:path';
/**
 * 本地模型冷启动（src/local-model-wake.js）
 *
 * 2026-12-19：本地 Gemma 不再常驻（空闲 5 分钟自动关闭）。需要用它的地方
 * （聊天 bot、智能精修的看图审图）在连接被拒时调用这里，把它拉起来。
 *
 * 并发安全：同时有多个调用只触发一次拉起（共享一个 Promise）。
 * 以隐藏、独立进程启动，沿用 Windows 开发机的 start 启动方式。
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';

export const LOCAL_MODEL_URL = 'http://127.0.0.1:18088';
export const LOCAL_MODEL_HOLDER = path.join(localPaths.scratch, 'hold-llama.mjs');
const LOCAL_MODEL_LOCK = path.join(localPaths.scratch, 'hold-llama.lock');

let wakePromise = null;

export async function isLocalModelUp() {
  try {
    const r = await fetch(`${LOCAL_MODEL_URL}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

/**
 * 确保本地模型在运行。已经在跑就直接返回 true；否则拉起并等到端口就绪。
 * 返回 false 表示等了 timeoutMs 还没起来（显存不够 / 启动脚本坏了）。
 */
export async function wakeLocalModel({ timeoutMs = 120000 } = {}) {
  if (wakePromise) return wakePromise;
  wakePromise = (async () => {
    try {
      if (await isLocalModelUp()) return true;
      if (!fs.existsSync(LOCAL_MODEL_HOLDER)) return false;

      // 陈旧锁会让 holder 直接退出，先清掉（只在持锁进程确实不在了才删）
      try {
        if (fs.existsSync(LOCAL_MODEL_LOCK)) {
          const holderPid = Number(String(fs.readFileSync(LOCAL_MODEL_LOCK, 'utf8')).trim());
          let alive = false;
          if (Number.isInteger(holderPid) && holderPid > 0) {
            try { process.kill(holderPid, 0); alive = true; } catch { alive = false; }
          }
          if (!alive) {
            fs.unlinkSync(LOCAL_MODEL_LOCK);
            console.log('[local-model] 清除过期锁文件');
          }
        }
      } catch { /* best effort */ }

      const useStart = process.platform === 'win32' && !process.versions.electron &&
        !/[&|<>^%!"()]/.test(process.execPath + LOCAL_MODEL_HOLDER);
      const holder = spawn(useStart ? 'cmd.exe' : process.execPath,
        useStart ? ['/d', '/c', 'start', '""', '/b', process.execPath, LOCAL_MODEL_HOLDER] : [LOCAL_MODEL_HOLDER], {
        detached: true, windowsHide: true, stdio: 'ignore',
        env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
      });
      const started = await new Promise(resolve => {
        holder.once('error', () => resolve(false));
        holder.once('spawn', () => resolve(true));
      });
      if (!started) return false;
      holder.unref();

      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        await new Promise((r) => setTimeout(r, 2000));
        if (await isLocalModelUp()) {
          console.log(`[local-model] 冷启动完成，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          return true;
        }
      }
      return false;
    } finally {
      wakePromise = null;
    }
  })();
  return wakePromise;
}
