// 公网访问：优先用「固定网址」（Cloudflare Named Tunnel + 自己的域名），
// 没配就退回到 trycloudflare 临时隧道 —— 临时地址每次重启都会变，只适合临时测试。
//
// 固定网址的配置放在数据目录的 tunnel.json：
//   { "mode": "named", "hostname": "chat.example.com", "tunnel": "agent-chat", "credentials": "C:\\...\\xxx.json" }
// 也可以直接用环境变量 QQA_PLATFORM_ORIGIN=https://chat.example.com 指向别的反代。
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { createWriteStream } from 'node:fs';

const execFileAsync = promisify(execFile);
const DOWNLOADS = {
  'win32-x64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
  'win32-ia32': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-386.exe',
  'linux-x64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
  'linux-arm64': 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64'
};
const MIRROR_DOWNLOADS = {
  'win32-x64': 'https://agent-chat.top/downloads/cloudflared-windows-amd64.exe'
};
const URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const CONFIG_NAME = 'tunnel.json';

export class PlatformTunnel {
  constructor({ port, dataDir, onState = () => {} }) {
    this.port = port;
    this.dataDir = dataDir;
    this.onState = onState;
    this.state = { status: 'idle', url: '', error: '', progress: 0 };
    this.child = null;
    this.buffer = '';
    this.fixed = this.readFixed();
    this.generation = 0;
  }

  async listProcesses() {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='cloudflared.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const rows = JSON.parse(stdout.trim() || '[]');
    return Array.isArray(rows) ? rows : [rows];
  }

  matchesProcess(row, fixed = this.fixed) {
    const args = String(row?.CommandLine || '').replace(/"/g, '').split(/\s+/);
    const url = args.indexOf('--url');
    const run = args.indexOf('run');
    if (url < 0 || args[url + 1] !== `http://127.0.0.1:${this.port}`) return false;
    return fixed?.tunnel ? run >= 0 && args[run + 1] === fixed.tunnel : run < 0;
  }

  /** 读固定网址配置；文件坏了就当没配，别让整个平台起不来。 */
  readFixed() {
    try {
      const file = path.join(this.dataDir, CONFIG_NAME);
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const hostname = String(raw.hostname || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
      const tunnel = String(raw.tunnel || '').trim();
      if (!hostname || !tunnel) return null;
      return {
        hostname,
        tunnel,
        credentials: String(raw.credentials || '').trim(),
        origin: `https://${hostname}`
      };
    } catch { return null; }
  }

  saveFixed(input) {
    const file = path.join(this.dataDir, CONFIG_NAME);
    if (!input) {
      try { fs.rmSync(file, { force: true }); } catch { /* 忽略 */ }
      this.fixed = null;
      return null;
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(input, null, 2), 'utf8');
    this.fixed = this.readFixed();
    return this.fixed;
  }

  snapshot() {
    const fixed = this.fixed;
    if (fixed) {
      return {
        status: this.state.status === 'running' ? 'running' : this.state.status === 'starting' ? 'starting' : 'fixed',
        url: fixed.origin,
        error: this.state.error || '',
        progress: 0,
        available: Boolean(this.binaryPath()),
        fixed: true,
        hostname: fixed.hostname,
        tunnelName: fixed.tunnel
      };
    }
    return { ...this.state, available: Boolean(this.binaryPath()), fixed: false };
  }

  binaryPath() {
    const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    // 优先级：环境变量（安装包里自带的那份）> 用户数据目录（之前下过）。
    // 国内直连 GitHub 只有 40KB/s 左右，55MB 要下二十分钟 —— 所以安装包里直接带一份。
    const bundled = String(process.env.QQA_PLATFORM_CLOUDFLARED || '').trim();
    if (bundled && fs.existsSync(bundled)) return bundled;
    const local = path.join(this.dataDir, 'tools', name);
    return fs.existsSync(local) ? local : '';
  }

  downloadUrls() {
    const key = `${process.platform}-${process.arch}`;
    const custom = key === 'win32-x64' ? String(process.env.QQA_CLOUDFLARED_URL || '').trim() : '';
    const mirror = MIRROR_DOWNLOADS[key] || '';
    const official = DOWNLOADS[key] || '';
    return [...new Set([custom, mirror, official].filter(Boolean))];
  }

  downloadUrl() { return this.downloadUrls()[0] || ''; }

  set(patch) {
    this.state = { ...this.state, ...patch };
    try { this.onState(this.snapshot()); } catch { /* 忽略 */ }
  }

  /** 第一次点才下载，优先走国内/香港镜像并校验大小，失败再退回 GitHub，下完记住之后秒开。 */
  async ensureBinary() {
    const existing = this.binaryPath();
    if (existing) return existing;
    const urls = this.downloadUrls();
    if (!urls.length) throw new Error(`这个系统（${process.platform}/${process.arch}）暂时不支持一键公网访问，请手动装 cloudflared。`);
    const dir = path.join(this.dataDir, 'tools');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    const temp = `${target}.download`;
    this.set({ status: 'downloading', progress: 0, error: '' });
    let lastError = null;
    for (const url of urls) {
      try {
        try { fs.rmSync(temp, { force: true }); } catch { /* 忽略 */ }
        await this.fetch(url, temp, (progress) => this.set({ progress }));
        const size = fs.statSync(temp).size;
        if (size < 1_000_000) throw new Error(`下载产物异常（仅 ${size} 字节）`);
        fs.renameSync(temp, target);
        if (process.platform !== 'win32') fs.chmodSync(target, 0o755);
        this.set({ progress: 100 });
        return target;
      } catch (err) {
        lastError = err;
        try { fs.rmSync(temp, { force: true }); } catch { /* 忽略 */ }
      }
    }
    throw lastError || new Error('cloudflared 下载失败');
  }

  fetch(url, target, onProgress) {
    return new Promise((resolve, reject) => {
      const go = (current, redirects = 0) => {
        if (redirects > 5) return reject(new Error('下载跳转次数过多'));
        https.get(current, { headers: { 'user-agent': 'Agent-Chat' } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return go(new URL(res.headers.location, current).toString(), redirects + 1);
          }
          if (res.statusCode !== 200) { res.resume(); return reject(new Error(`下载失败：HTTP ${res.statusCode}`)); }
          const total = Number(res.headers['content-length']) || 0;
          let received = 0;
          const out = createWriteStream(target);
          res.on('data', (chunk) => {
            received += chunk.length;
            if (total) onProgress(Math.min(99, Math.round((received / total) * 100)));
          });
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve()));
          out.on('error', reject);
          res.on('error', reject);
        }).on('error', reject);
      };
      go(url);
    });
  }

  /**
   * cloudflared 的传输方式。
   * 默认走 http2（TCP 7844）而不是 QUIC（UDP 7844）：很多校园网、公司网、部分家用宽带
   * 会把 UDP 7844 整段丢掉，表现就是 "Register tunnel error ... context deadline exceeded"，
   * 日志里连一个包都没出去。QUIC 快一点，但连不上等于零，所以默认用能连通的那个。
   * 网络特别好、想省一点延迟的，可以在环境变量里改回 quic。
   */
  transportArgs() {
    const protocol = String(process.env.QQA_TUNNEL_PROTOCOL || 'http2').trim().toLowerCase();
    const edgeIp = String(process.env.QQA_TUNNEL_EDGE_IP || '4').trim();
    const args = [];
    if (protocol === 'quic' || protocol === 'http2') args.push('--protocol', protocol);
    // 强制 IPv4：有些网络 IPv6 是「有地址没出口」，cloudflared 会先试 v6 再超时。
    if (edgeIp === '4' || edgeIp === '6') args.push('--edge-ip-version', edgeIp);
    return args;
  }

  /** 固定网址模式：cloudflared 用 token/凭据跑 named tunnel，地址永远是自己的域名。 */
  fixedArgs(credentialsFile) {
    const args = ['--no-autoupdate', ...this.transportArgs(), 'tunnel'];
    if (credentialsFile) args.push('--credentials-file', credentialsFile);
    args.push('--url', `http://127.0.0.1:${this.port}`, 'run', this.fixed.tunnel);
    return args;
  }

  /**
   * 上一次运行留下的 cloudflared 还在不在？
   *
   * 只在**它确实还在正常服务**时才复用：必须同时满足
   *   1) 进程命令行是同一个 tunnel、同一个源站端口；
   *   2) 它指向的那个源站端口现在真的能连上。
   * 之前只看了第 1 条，结果复用了一条指向死端口的隧道，公网全 502 —— 这个坑记在这里。
   */
  async reuseExisting() {
    if (process.platform !== 'win32') return false;
    const generation = this.generation;
    const fixed = this.fixed;
    try {
      // 先确认自己的源站端口是通的（守护进程自己刚起来时可能还没绑上，这里给一点时间）。
      let sourceUp = false;
      for (let i = 0; i < 12; i += 1) {
        try {
          const res = await fetch(`http://127.0.0.1:${this.port}/api/release`, { signal: AbortSignal.timeout(800) });
          if (res.ok) { sourceUp = true; break; }
        } catch { /* 继续等 */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!sourceUp) return false;
      const rows = await this.listProcesses();
      if (generation !== this.generation || fixed !== this.fixed) return false;
      const mine = rows.some(row => this.matchesProcess(row, fixed));
      if (!mine) return false;
      this.set({ status: 'running', url: this.fixed?.origin || this.state.url || '', error: '' });
      return true;
    } catch { return false; }
  }
  /**
   * 心跳检查：隧道进程还在不在。
   * 不在就把状态改回 idle，让外面的 90 秒重连逻辑（或下一次调用）重新拉起。
   */
  async verifyAlive() {
    if (!this.fixed) return;
    if (!['running', 'starting'].includes(this.state.status)) return;
    if (process.platform !== 'win32') return;
    const { fixed, state } = this;
    try {
      this.checkPending ??= this.listProcesses().finally(() => { this.checkPending = null; });
      const rows = await this.checkPending;
      if (state !== this.state || fixed !== this.fixed) return;
      const mine = rows.some(row => this.matchesProcess(row, fixed));
      if (!mine) {
        console.log('[tunnel] 心跳发现隧道进程不在了，标记为 idle 准备重连');
        this.set({ status: 'idle', url: '', error: '隧道进程不在了' });
      }
    } catch { /* 查不到就当它还在，下一轮再查 */ }
  }
  async start() {
    if (this.stopPending) await this.stopPending;
    if (this.startPending) return this.startPending;
    const pending = this.startOnce(this.generation);
    this.startPending = pending;
    try { return await pending; }
    finally { if (pending === this.startPending) this.startPending = null; }
  }

  async startOnce(generation) {
    if (this.state.status === 'running' || this.state.status === 'starting') return this.snapshot();
    // 已经有隧道进程在跑（上一次主程序启动留下的 detached 进程）就直接复用，
    // 别再起第二条 —— 同一个 tunnel 起两条会互相踢，表现就是两个都连不稳。
    if (!this.child && await this.reuseExisting()) return this.snapshot();
    try {
      if (generation !== this.generation) return this.snapshot();
      const binary = await this.ensureBinary();
      if (generation !== this.generation) return this.snapshot();
      this.set({ status: 'starting', url: this.fixed?.origin || '', error: '' });
      const credentials = this.fixed?.credentials || '';
      if (this.fixed && credentials && !fs.existsSync(credentials)) {
        this.set({ status: 'error', url: '', error: `找不到隧道凭据文件：${credentials}` });
        return this.snapshot();
      }
      const args = this.fixed
        ? this.fixedArgs(credentials)
        : ['--no-autoupdate', ...this.transportArgs(), 'tunnel', '--url', `http://127.0.0.1:${this.port}`];
      // 关键：detached —— 让 cloudflared 脱离本进程，成为一个独立的系统进程。
      //
      // 为什么必须这样：以前它是我们的子进程，主程序一退出（更新、重启），隧道立刻断，
      // Cloudflare 马上报 502，重连还要二三十秒。而「更新程序」这件事永远要重启主程序，
      // 于是每次更新就等于网站挂一次。detached 之后，主程序重启不影响隧道，
      // 它自己继续连着 Cloudflare，新进程起来直接复用（reuseExisting 里会先探活）。
      const child = spawn(binary, args, { windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.unref();
      this.child = child;
      this.buffer = '';
      let ready = false;
      const succeed = (url) => { if (!ready) { ready = true; this.set({ status: 'running', url, error: '' }); } };
      const onData = (chunk) => {
        if (this.child !== child) return;
        const text = String(chunk);
        // cloudflared 把地址打在 stderr 上，而且会掺 ANSI 颜色码。
        this.buffer = (this.buffer + text.replace(/\x1b\[[0-9;]*m/g, '')).slice(-8000);
        if (this.fixed) {
          // named tunnel 不会打印公网地址，看到"registered"/"connection" 就算连上了。
          if (/Registered tunnel connection|Connection .* registered/i.test(this.buffer)) succeed(this.fixed.origin);
        } else {
          const found = URL_PATTERN.exec(this.buffer);
          if (found) succeed(found[0]);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', (code) => {
        if (this.child !== child) return;
        this.child = null;
        if (this.state.status !== 'idle') this.set({ status: code === 0 ? 'idle' : 'error', url: '', error: code === 0 ? '' : `cloudflared 退出了（代码 ${code}）` });
      });
      child.on('error', (error) => { if (this.child !== child) return; this.child = null; this.set({ status: 'error', url: '', error: error.message }); });
      // 心跳：detached 进程被系统/安全软件杀掉时，exit 事件不一定送得到这里，
      // state 会一直停在 'running'，可公网早就 502 了。每 45 秒自己核一次。
      if (this.watchTimer) clearInterval(this.watchTimer);
      this.watchTimer = setInterval(() => { this.verifyAlive().catch(() => {}); }, 45_000);
      if (this.watchTimer.unref) this.watchTimer.unref();
      // 最多等 25 秒；有些网络下 cloudflared 建连很慢。
      for (let i = 0; i < 100; i++) {
        if (generation !== this.generation) return this.snapshot();
        if (this.state.status === 'running' || this.state.status === 'error') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (generation !== this.generation) return this.snapshot();
      if (this.state.status === 'starting') {
        this.stop();
        this.set({ status: 'error', url: '', error: this.fixed ? '固定网址隧道没连上。检查 tunnel.json 和 Cloudflare 那边隧道的 Public Hostname 配置。' : '隧道启动超时了。检查网络能不能访问 github.com / cloudflare.com。' });
      }
      return this.snapshot();
    } catch (error) {
      if (generation === this.generation) this.set({ status: 'error', url: '', error: error.message });
      return this.snapshot();
    }
  }

  stop() {
    // 注意：这里故意不 kill cloudflared。
    // 它是 detached 的独立进程，主程序退出、更新、重启都跟它无关 —— 杀掉它网站就断了。
    // 真要停公网访问，走 stopHard()（只有用户明确点「关闭公网访问」时才调）。
    this.generation++;
    this.startPending = null;
    clearInterval(this.watchTimer);
    this.watchTimer = null;
    this.child = null;
    this.set({ status: 'idle', url: '', error: '', progress: 0 });
    return this.snapshot();
  }

  /** 真的把隧道进程杀掉 —— 用户点「关闭公网访问」时才用。 */
  async stopHard() {
    if (this.stopPending) return this.stopPending;
    const { child, fixed } = this;
    this.stop();
    if (child) { try { child.kill(); } catch { /* 已经退出 */ } }
    if (process.platform !== 'win32') return this.snapshot();
    this.stopPending = this.stopDetached(fixed);
    try { return await this.stopPending; }
    finally { this.stopPending = null; }
  }

  async stopDetached(fixed) {
    try {
      for (const row of await this.listProcesses()) {
        if (!this.matchesProcess(row, fixed) || !Number.isSafeInteger(row.ProcessId) || row.ProcessId <= 0) continue;
        try {
          await execFileAsync('taskkill', ['/PID', String(row.ProcessId), '/F'], { windowsHide: true, timeout: 5000 });
        } catch { /* 已退 */ }
      }
    } catch { /* 找不到就算了 */ }
    return this.snapshot();
  }

  close() { this.stop(); }
}
