/**
 * 本地模型冷启动（src/local-model-wake.js）
 *
 * 2026-12-19：本地 Gemma 不再常驻（空闲 5 分钟自动关闭）。需要用它的地方
 * （聊天 bot、智能精修的看图审图）在连接被拒时调用这里，把它拉起来。
 *
 * 并发安全：同时有多个调用只触发一次拉起（共享一个 Promise）。
 * 启动方式：cmd /c start "" /b —— 从代理会话直接 spawn 的长驻进程会在
 * 20~40 秒内被系统收走，必须脱离父进程启动。
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';

export const LOCAL_MODEL_URL = 'http://127.0.0.1:18088';
export const LOCAL_MODEL_HOLDER = 'D:/deepseek/_scratch/hold-llama.mjs';
const LOCAL_MODEL_LOCK = 'D:/deepseek/_scratch/hold-llama.lock';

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

      spawn('cmd.exe', ['/c', 'start', '""', '/b', process.execPath, LOCAL_MODEL_HOLDER], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      }).unref();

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
