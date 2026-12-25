// PLUGIN-LAYER:undici-http —— fetch 兼容层：显式使用 undici（绕开 Electron 主进程的 Chromium 网络栈）
//
// 为什么需要它：Electron 主进程的全局 fetch 由 Chromium 接管，它用自己的连接池
// （长空闲复用 + HTTP/2）。中转站/LB 会静默回收空闲连接，客户端复用即 read ECONNRESET，
// 而且它不认 undici 的 setGlobalDispatcher —— 调 keep-alive 对它无效。
// 这里改成自己管的 undici Agent：空闲 2s 就丢、并发 32、连接超时 20s。
import { Agent, request } from 'undici';

const agent = new Agent({
  keepAliveTimeout: 2000,
  keepAliveMaxTimeout: 8000,
  connections: 32,
  connect: { timeout: 20000 }
});

/**
 * 与 fetch 兼容的最小实现（仅覆盖本项目用到的字段）。
 * 返回 { ok, status, headers:{get}, text(), json() }。
 */
// HEADERS-TIMEOUT（2026-10-29，实锤）：原来写死 60s。llama.cpp 在**整段 prefill 跑完之前
// 一个响应头都不发**，所以 headersTimeout 实际等于"prefill 必须在 60 秒内跑完"。实测一轮
// 22,422 token 的冷启动 prefill 用了 55.5 秒（~404 tok/s，slot 2/3 还在跑记忆整理）；
// 一旦再慢一点就直接 `Headers Timeout Error` —— 全库 5,000 个会话里有 11 个就是这么死的
// （2026-10-15~10-19，全部是 private:3292181367）。外层 llm.js 已经有 timeoutMs=180s 的
// AbortController 兜底，这里的 60s 纯粹是提前枪。改成和 bodyTimeout 一致（10 分钟），
// 真正的超时判断交回外层那一个。
export async function httpFetch(url, init = {}) {
  const res = await request(url, {
    method: init.method || 'GET',
    headers: init.headers || {},
    body: init.body,
    signal: init.signal,
    dispatcher: agent,
    headersTimeout: 600000,
    bodyTimeout: 600000
  });
  const text = await res.body.text();
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    headers: { get: (k) => res.headers[String(k).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

/** 这两个码表示"连接被对端掐断"，且都发生在收到任何响应之前 —— 可以安全重试。 */
export function isResetLike(error) {
  const code = error?.cause?.code ?? error?.code ?? '';
  const msg = String(error?.cause?.message ?? error?.message ?? error ?? '');
  return code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET'
    || /ECONNRESET|socket hang up|forcibly closed|other side closed/i.test(msg);
}
