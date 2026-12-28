import http from 'node:http';

// 端口可连接不代表本机 Agent Chat 已就绪。只读探测，不发送登录信息，不跟随跳转。
export async function probePlatform(port, timeoutMs = 900) {
  return (await platformStatus(port, timeoutMs))?.ready === true;
}

export function platformStatus(port, timeoutMs = 900) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(null);
  return new Promise(resolve => {
    let req;
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      req?.destroy();
      resolve(value);
    };
    let connected = false;
    const deadline = setTimeout(() => finish(connected ? { ready: false, pending: true } : null), timeoutMs);
    req = http.get({ host: '127.0.0.1', port, path: '/api/ui/version', agent: false }, res => {
      res.on('error', () => finish(null));
      if (res.statusCode !== 200) return finish(null);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) finish(null);
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const ready = data?.ok === true && typeof data.version === 'string' &&
            (data.service === 'agentchat' || typeof data.dir === 'string');
          finish(ready ? { ready: true, busy: data.busy === true } : null);
        } catch { finish(null); }
      });
    });
    req.on('socket', socket => socket.once('connect', () => { connected = true; }));
    req.on('error', () => finish(null));
  });
}
// Multiple renderer requests can arrive while the local service is booting.
export function shareServiceStart(launch) {
  let pending;
  return (...args) => {
    if (!pending) pending = Promise.resolve().then(() => launch(...args)).finally(() => { pending = null; });
    return pending;
  };
}
