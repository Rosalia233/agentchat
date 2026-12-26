import http from 'node:http';

// 端口可连接不代表本机 Agent Chat 已就绪。只读探测，不发送登录信息，不跟随跳转。
export function probePlatform(port, timeoutMs = 900) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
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
    const deadline = setTimeout(() => finish(false), timeoutMs);
    req = http.get({ host: '127.0.0.1', port, path: '/api/ui/version', agent: false }, res => {
      res.on('error', () => finish(false));
      if (res.statusCode !== 200) return finish(false);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) finish(false);
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          finish(data?.ok === true && typeof data.version === 'string' &&
            (data.service === 'agentchat' || typeof data.dir === 'string'));
        } catch { finish(false); }
      });
    });
    req.on('error', () => finish(false));
  });
}