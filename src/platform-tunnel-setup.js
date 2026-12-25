// 固定网址向导：把一个自己买的域名，一次性接到这台电脑上。
//
// 全流程四步，只有第一步需要人动手（在 Cloudflare 页面点一下"授权"）：
//   1. cloudflared tunnel login   → 打开浏览器授权，本地留下 cert.pem
//   2. cloudflared tunnel create  → 建隧道，生成凭据 json
//   3. cloudflared tunnel route dns → 把 chat.example.com 这条 CNAME 自动指到隧道
//   4. 写进 tunnel.json 并启动 → 以后开机就是这个地址，不会再变
//
// 为什么要自动化：这四步手工做要敲五六条命令、还要从输出里抠一串 UUID，
// 对普通用户来说等于不可用。点两下就配好，才是这个产品该有的样子。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PHASE_TEXT = {
  idle: '还没配置',
  login: '等你授权',
  login_wait: '等你授权',
  creating: '正在创建隧道…',
  dns: '正在绑定域名…',
  starting: '正在启动…',
  done: '已配置',
  error: '出错了'
};

export class TunnelSetup {
  constructor({ binaryPath, dataDir, ensureBinary = null }) {
    // binaryPath 允许传函数：安装包自带的 cloudflared 路径是运行时才确定的。
    this.resolveBinary = typeof binaryPath === 'function' ? binaryPath : () => binaryPath;
    this.ensureBinary = ensureBinary;
    this.dataDir = dataDir;
    this.state = { phase: 'idle', message: '', url: '', hostname: '', tunnelName: '', error: '' };
    this.child = null;
    this.timer = null;
  }

  binary() {
    const file = this.resolveBinary();
    if (!file) throw new Error('还没找到 cloudflared，先点一下「一键公网访问」让它下载，或者把 cloudflared.exe 放进安装目录。');
    return file;
  }

  snapshot() { return { ...this.state, phaseText: PHASE_TEXT[this.state.phase] || this.state.phase }; }

  set(patch) { this.state = { ...this.state, ...patch }; }

  certPath() {
    return path.join(os.homedir(), '.cloudflared', 'cert.pem');
  }

  /** 找 cloudflared 打出来的授权链接。它会掺 ANSI 颜色码，先洗掉。 */
  static findUrl(text) {
    const clean = String(text).replace(/\x1b\[[0-9;]*m/g, '');
    const found = /https:\/\/dash\.cloudflare\.com\/argotunnel\?[^\s"']+/.exec(clean);
    return found ? found[0] : '';
  }

  run(args, { onLine, timeoutMs = 60_000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      let out = '';
      let settled = false;
      const feed = (chunk) => {
        const text = String(chunk);
        out += text;
        if (onLine) onLine(out.replace(/\x1b\[[0-9;]*m/g, ''));
      };
      child.stdout.on('data', feed);
      child.stderr.on('data', feed);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* 已退出 */ }
        reject(new Error('命令超时了，检查一下网络。'));
      }, timeoutMs);
      child.on('error', (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
      child.on('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.child = null;
        if (code === 0) resolve(out);
        else reject(new Error(out.split('\n').filter(Boolean).slice(-3).join(' ') || `cloudflared 退出（代码 ${code}）`));
      });
    });
  }

  /** 第一步：登录。已经有 cert.pem 就跳过 —— 重装/换域名时不用再授权一次。 */
  async begin({ hostname, tunnelName }) {
    if (this.state.phase === 'login' || this.state.phase === 'creating' || this.state.phase === 'dns' || this.state.phase === 'starting') {
      return this.snapshot();
    }
    this.set({ phase: 'login', message: '', url: '', hostname, tunnelName, error: '' });
    try {
      // 没有 cloudflared 就先弄一个（安装包一般自带；绿色版可能要下几十兆）。
      if (this.ensureBinary && !this.resolveBinary()) {
        this.set({ message: '正在准备 cloudflared，首次可能要下载几十兆…' });
        await this.ensureBinary();
      }
      if (!fs.existsSync(this.certPath())) {
        await new Promise((resolve, reject) => {
          const child = spawn(this.binary(), ['tunnel', 'login'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
          this.child = child;
          let out = '';
          let seen = false;
          const feed = (chunk) => {
            out += String(chunk);
            const url = TunnelSetup.findUrl(out);
            if (url && !seen) { seen = true; this.set({ phase: 'login', url, message: '在浏览器里选域名，点 Authorize。' }); }
          };
          child.stdout.on('data', feed);
          child.stderr.on('data', feed);
          // 等用户点完授权，最多五分钟。
          const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } reject(new Error('等了五分钟没等到授权，重新点一次吧。')); }, 300_000);
          child.on('error', (error) => { clearTimeout(timer); reject(error); });
          child.on('exit', (code) => {
            clearTimeout(timer);
            this.child = null;
            if (code === 0 && fs.existsSync(this.certPath())) resolve();
            else reject(new Error(seen ? '授权没完成，浏览器里再点一次 Authorize。' : (out.split('\n').filter(Boolean).slice(-2).join(' ') || '登录失败')));
          });
        });
      }
      await this.finish(hostname, tunnelName);
    } catch (error) {
      this.set({ phase: 'error', error: error.message, message: '' });
    }
    return this.snapshot();
  }

  async finish(hostname, tunnelName) {
    // 第二步：建隧道。同名已存在时会报错 —— 那是好事，说明之前配过。
    this.set({ phase: 'creating', message: '正在创建隧道…', url: '' });
    let creds = '';
    try {
      const out = await this.run(['tunnel', 'create', tunnelName], { timeoutMs: 60_000 });
      const m = /(?:Created tunnel|tunnel)\s+\S*\s*(?:with id\s+)?([0-9a-f-]{36})/i.exec(out) || /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(out);
      if (m) {
        const file = path.join(os.homedir(), '.cloudflared', `${m[1]}.json`);
        if (fs.existsSync(file)) creds = file;
      }
    } catch (error) {
      // 已经存在就找现成的凭据文件。
      const dir = path.join(os.homedir(), '.cloudflared');
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[0-9a-f-]{36}\.json$/i.test(f)) : [];
      if (!files.length) throw new Error(`创建隧道失败：${error.message}`);
      creds = path.join(dir, files[0]);
    }
    if (!creds) {
      const dir = path.join(os.homedir(), '.cloudflared');
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[0-9a-f-]{36}\.json$/i.test(f)) : [];
      if (files.length === 1) creds = path.join(dir, files[0]);
      else if (files.length > 1) creds = path.join(dir, files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs)[0]);
    }

    // 第三步：绑定域名（自动建 CNAME）。
    this.set({ phase: 'dns', message: `正在把 ${hostname} 指到隧道…` });
    await this.run(['tunnel', 'route', 'dns', '--overwrite-dns', tunnelName, hostname], { timeoutMs: 60_000 });

    // 第四步：写配置。
    const config = { mode: 'named', hostname, tunnel: tunnelName, credentials: creds };
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(path.join(this.dataDir, 'tunnel.json'), JSON.stringify(config, null, 2), 'utf8');
    this.set({ phase: 'done', message: `${hostname} 配好了。`, error: '' });
    return config;
  }

  cancel() {
    if (this.child) { try { this.child.kill(); } catch { /* 已退出 */ } this.child = null; }
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.set({ phase: 'idle', message: '', url: '', error: '' });
  }
}
