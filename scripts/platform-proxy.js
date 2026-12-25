// 常驻前置代理：对外听 3320，把流量转给内部真正的服务进程（默认 3321）。
//
// 为什么需要它：这台电脑要当服务器，可每次更新程序都得重启后台服务。
// 重启的那十几秒端口没人监听，Cloudflare 立刻报 502 Bad Gateway，正在聊天的人全断。
// 有了这层代理，代理本身永远不重启，后台服务随便换；换的间隙代理先接住请求，
// 等服务回来再转发，用户最多多等半秒，不会看到任何错误页。
//
// 只做一层转发，不解析业务：HTTP 原样透传，WebSocket 原样升级。
// 用法：node scripts/platform-proxy.js  （环境变量 QQA_PROXY_PORT / QQA_PROXY_TARGET）
import http from 'node:http';
import net from 'node:net';

const LISTEN_PORT = Number(process.env.QQA_PROXY_PORT) || 3320;
const LISTEN_HOST = process.env.QQA_PROXY_HOST || '0.0.0.0';
const TARGET_PORT = Number(process.env.QQA_PROXY_TARGET) || 3321;
const TARGET_HOST = '127.0.0.1';

// 后台服务正在重启时，最多帮客户端等这么久（毫秒）。超过就回一个会自己刷新的提示页。
const WAIT_MS = 15000;

function upstreamReady() {
  return new Promise((resolve) => {
    const socket = net.connect({ port: TARGET_PORT, host: TARGET_HOST });
    const done = (ok) => { try { socket.destroy(); } catch { /* 已关 */ } resolve(ok); };
    socket.setTimeout(600);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitUpstream() {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await upstreamReady()) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

const HOLD_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Chat 正在更新</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6f9;
font:15px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#182230}
.box{max-width:380px;padding:32px 28px;background:#fff;border-radius:16px;text-align:center;
box-shadow:0 18px 60px #22304a14}h1{font-size:18px;margin:0 0 10px}p{margin:0;color:#7b8798;font-size:13px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#f0a841;margin-right:7px;
animation:p 1s infinite}@keyframes p{50%{opacity:.3}}</style></head><body><div class="box">
<h1><span class="dot"></span>正在更新，马上就好</h1>
<p>后台服务重启中，通常十几秒。这个页面会自己刷新，不用关。</p></div>
<script>setTimeout(function(){location.reload()},2500)</script></body></html>`;

const server = http.createServer((req, res) => {
  const forward = () => {
    const proxy = http.request(
      { host: TARGET_HOST, port: TARGET_PORT, path: req.url, method: req.method, headers: req.headers },
      (upstream) => {
        res.writeHead(upstream.statusCode || 502, upstream.headers);
        upstream.pipe(res);
      }
    );
    proxy.on('error', () => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(HOLD_PAGE);
    });
    req.pipe(proxy);
  };

  upstreamReady().then((ok) => {
    if (ok) return forward();
    waitUpstream().then((ready) => {
      if (ready) return forward();
      if (res.headersSent) return;
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5' });
      res.end(HOLD_PAGE);
    });
  });
});

// WebSocket 和普通 HTTP 走同一条路：把原始 TCP 直接接过去，升级握手不拆包。
server.on('upgrade', async (req, socket, head) => {
  if (!(await waitUpstream())) {
    try { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); } catch { /* 已断 */ }
    return;
  }
  const upstream = net.connect({ port: TARGET_PORT, host: TARGET_HOST }, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => { try { socket.destroy(); } catch { /* 已断 */ } });
  socket.on('error', () => { try { upstream.destroy(); } catch { /* 已断 */ } });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[proxy] ${LISTEN_HOST}:${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT}`);
});

process.on('uncaughtException', (error) => console.error('[proxy] uncaught', error));
process.on('unhandledRejection', (error) => console.error('[proxy] reject', error));
