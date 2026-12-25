// 更新分发：把新版本放进 data/releases，写一份 latest.json，所有客户端都能看到。
// 平台只管"发"和"告诉别人有新版本"，真正下载/替换由桌面壳自己做。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { patchVersionOf, makePatch, patchInfo } from './platform-patch.js';

const MANIFEST = 'latest.json';

/** 1.0.10 > 1.0.9，不是字符串比较。允许 1.0.2-beta 这种后缀，按主版本算。 */
export function compareVersion(a, b) {
  const split = (value) => String(value || '0').trim().replace(/^v/i, '').split(/[.+-]/)
    .map((part) => Number.parseInt(part, 10))
    .map((num) => (Number.isFinite(num) ? num : 0));
  const left = split(a);
  const right = split(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// 同一份安装包反复发布很常见（改个说明重发），哈希按 文件大小+修改时间 缓存一下。
const HASH_CACHE = new Map();

/**
 * 网盘分的是一份「人点开就能拿」的链接，不是给程序下载的地址。
 * 只收 http(s)，最多留四个 —— 这种东西宁缺毋滥，界面上一排丑链接比没有还糟。
 */
function normalizeMirrors(input) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const url = String(typeof item === 'string' ? item : item.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const name = String((typeof item === 'string' ? '' : item.name) || '').trim().slice(0, 20);
    const note = String((typeof item === 'string' ? '' : item.note) || '').trim().slice(0, 80);
    if (out.some((entry) => entry.url === url)) continue;
    out.push({ name: name || '网盘下载', url, note });
    if (out.length >= 4) break;
  }
  return out;
}

export class UpdateService {
  constructor({ dataDir, appVersion = '0.0.0' }) {
    this.dir = path.join(dataDir, 'releases');
    this.appVersion = appVersion;
    this._cachedManifest = null;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* 目录建不了后面会报 */ }
  }

  manifestPath() { return path.join(this.dir, MANIFEST); }

  read() {
    try {
      const mPath = this.manifestPath();
      const stat = fs.statSync(mPath);
      if (this._cachedManifest && this._cachedManifest.size === stat.size && this._cachedManifest.mtimeMs === stat.mtimeMs) {
        return this._cachedManifest.data;
      }
      // PowerShell 5.1 的 Set-Content -Encoding UTF8 会带 BOM，JSON.parse 会直接炸。
      const raw = fs.readFileSync(mPath, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !data.version) return null;
      // 手工写的 manifest 可能没算 url/大小；补全一次，省得每次都要人肉对字段。
      const channels = data.channels && typeof data.channels === 'object' ? data.channels : {};
      for (const [slot, item] of Object.entries(channels)) {
        if (!item || typeof item !== 'object' || !item.file) continue;
        if (!item.size) {
          try { item.size = fs.statSync(path.join(this.dir, path.basename(item.file))).size; } catch { /* 文件不在就留着 */ }
        }
        if (!item.url) item.url = `/downloads/${encodeURIComponent(path.basename(item.file))}`;
        if (slot === 'win' && item.zip && typeof item.zip === 'object' && item.zip.file && !item.zip.url) {
          item.zip.url = `/downloads/${encodeURIComponent(path.basename(item.zip.file))}`;
        }
        if (slot === 'win' && item.patch && typeof item.patch === 'object' && item.patch.file && !item.patch.url) {
          item.patch.url = `/downloads/${encodeURIComponent(path.basename(item.patch.file))}`;
        }
      }
      this._cachedManifest = { size: stat.size, mtimeMs: stat.mtimeMs, data };
      return data;
    } catch { return null; }
  }

  write(manifest) {
    const temp = `${this.manifestPath()}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(temp, this.manifestPath());
    this._cachedManifest = null;
    return manifest;
  }

  /** 目录里所有能当安装包的文件，按版本号从新到旧。 */
  scan() {
    const found = [];
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return found; }
    for (const name of names) {
      // exe 给新用户下载：优先"安装版"（路径固定，才能开机自启和原地更新），
      // 绿色版保留一份备用；zip 是给已经装了的人做静默替换用的。
      const setup = /^Agent-Chat-(\d+(?:\.\d+){0,3})(?:-Setup)?\.exe$/i.exec(name);
      const portable = /^Agent-Chat-(\d+(?:\.\d+){0,3})-Portable\.exe$/i.exec(name);
      const zip = /^Agent-Chat-(\d+(?:\.\d+){0,3})-win\.zip$/i.exec(name);
      const apk = /^Agent-Chat-Android-(\d+(?:\.\d+){0,3})\.apk$/i.exec(name);
      // 增量包：整份 app.asar 的 brotli 压缩。装过的机器只要换掉这一个文件就升级完了。
      const patch = patchVersionOf(name) ? [name, patchVersionOf(name)] : null;
      const match = setup || portable || zip || apk || patch;
      if (!match) continue;
      const file = path.join(this.dir, name);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (!stat.isFile() || stat.size < 1024) continue;
      // 带 -Portable 后缀的一定是绿色版，别被 setup 的正则抢走。
      const platform = portable ? 'winPortable' : setup ? 'win' : zip ? 'winZip' : patch ? 'winPatch' : 'android';
      found.push({ platform, version: match[1], name, file, size: stat.size, mtime: stat.mtimeMs });
    }
    // 同版本时安装版排在绿色版前面，免得渠道被 portable 抢了。
    const rank = { win: 0, winZip: 1, winPortable: 2, winPatch: 3, android: 4 };
    return found.sort((a, b) => compareVersion(b.version, a.version) || (rank[a.platform] - rank[b.platform]));
  }

  async digest(item) {
    const key = `${item.file}:${item.size}:${item.mtime}`;
    if (HASH_CACHE.has(key)) return HASH_CACHE.get(key);
    const sha256 = await sha256File(item.file);
    HASH_CACHE.set(key, sha256);
    return sha256;
  }

  /** 把目录里最新的 exe/apk 发布出去。没传版本号就取两者里最高的那个。 */
  async publish({ version = '', notes = '', force = false, mirrors } = {}) {
    const scanned = this.scan();
    if (!scanned.length) throw new Error('releases 目录里没有 Agent-Chat-<版本>.exe 或 Agent-Chat-Android-<版本>.apk');
    const target = String(version || '').trim() || scanned[0].version;
    const channels = {};
    for (const item of scanned) {
      if (compareVersion(item.version, target) !== 0) continue;
      // winZip 是"附属包"，挂在 win 下面给已装用户做原地替换，不单独占渠道。
      if (item.platform === 'winZip') continue;
      // 安装版和绿色版各占一个槽位：新用户点官网拿到安装版，用绿色版的老用户
      // 也要能收到自己的更新（以前绿色版被折叠进 win，portable 用户永远查不到新版本）。
      const slot = item.platform;
      if (channels[slot]) continue;
      channels[slot] = {
        file: item.name,
        size: item.size,
        sha256: await this.digest(item),
        kind: item.platform,
        // 每个渠道单独记版本：安卓包和桌面包不一定同版，不能拿 manifest.version 硬套。
        version: item.version
      };
    }
    // 只有绿色版、没有安装版时，绿色版兜底顶上 win 槽位，官网下载不能是死链。
    if (!channels.win && channels.winPortable) {
      channels.win = { ...channels.winPortable, kind: 'winPortable', fallback: true };
    }
    if (!Object.keys(channels).length) throw new Error(`releases 目录里找不到 ${target} 版本的安装包`);
    for (const channel of Object.values(channels)) channel.url = `/downloads/${encodeURIComponent(channel.file)}`;
    // 桌面端更新包：优先用 zip（能让已装好的程序原地替换，不用重新走安装流程）。
    const winZip = scanned.find((item) => item.platform === 'winZip' && compareVersion(item.version, target) === 0);
    if (winZip && channels.win) {
      channels.win.zip = {
        file: winZip.name,
        size: winZip.size,
        sha256: await this.digest(winZip),
        url: `/downloads/${encodeURIComponent(winZip.name)}`
      };
    }
    // 增量包：比 zip 又小一百多倍。有就挂上去，客户端优先用它。
    const winPatch = scanned.find((item) => item.platform === 'winPatch' && compareVersion(item.version, target) === 0);
    if (winPatch && channels.win) {
      // 解压后的哈希要一起发：客户端换文件之前拿它比对，比"补丁本身没坏"更重要 ——
      // 补丁能解开但内容不对（发错版本、压错文件）才是真正会装坏的那种。
      let asarSha256 = '';
      try { asarSha256 = (await patchInfo(winPatch.file)).asarSha256; } catch { /* 解不开就当没有小包 */ }
      if (asarSha256) {
        channels.win.patch = {
          file: winPatch.name,
          size: winPatch.size,
          sha256: await this.digest(winPatch),
          asarSha256,
          url: `/downloads/${encodeURIComponent(winPatch.name)}`
        };
        // 1.0.4 / 1.0.5 里没有 brotli 解压器（Electron 主进程里能 require zlib，但当年的
        // 代码根本没写增量逻辑）。那些客户端只能靠外置的 AgentChat-Patch.ps1 升级，
        // 而 PowerShell 5.1 只有 DeflateStream。同版本再挂一份 deflate 包给它们用。
        const deflateName = winPatch.name.replace(/\.asar\.br$/i, '.asar.deflate');
        const deflateFile = path.join(path.dirname(winPatch.file), deflateName);
        if (fs.existsSync(deflateFile)) {
          channels.win.patch.deflate = {
            file: deflateName,
            size: fs.statSync(deflateFile).size,
            sha256: await sha256File(deflateFile),
            asarSha256,
            url: `/downloads/${encodeURIComponent(deflateName)}`
          };
        }
      }
    }
    const manifest = {
      version: target,
      notes: String(notes || '').slice(0, 4000),
      force: Boolean(force),
      publishedAt: Date.now(),
      channels,
      // 网盘分流：官网直连慢的时候给人多条路。链接跟着清单走，换链接不用重新打包客户端。
      // 发布时没传 mirrors 就沿用上一版，别因为发一版新安装包把网盘入口弄没了。
      mirrors: mirrors === undefined ? normalizeMirrors(this.read()?.mirrors) : normalizeMirrors(mirrors)
    };
    return this.write(manifest);
  }

  /**
   * 只改网盘链接，不动版本号、不动安装包。
   * 网盘链接是最容易过期的东西（分享会被取消、会被限流），单独给一条路改它，
   * 免得为了换个链接把整版重发一遍、把所有客户端的「有新版本」重新点亮一次。
   */
  setMirrors(mirrors) {
    const manifest = this.read();
    if (!manifest) throw new Error('还没有发布过版本，先在发布更新里发一版');
    manifest.mirrors = normalizeMirrors(mirrors);
    return this.write(manifest);
  }

  /** 客户端检查更新。current 传自己现在的版本号。 */
  check(platform, current) {
    const manifest = this.read();
    const channel = manifest?.channels?.[platform];
    // 没有这个平台的渠道就别拿总版本号冒充"最新版"：安卓会看到"当前 1.0.4 / 最新 1.0.11"这种鬼话。
    if (!manifest || !channel) return { available: false, current: String(current || ''), latest: '' };
    // 每个渠道有自己的版本号；老 manifest 没有就用总版本兜底。
    const version = channel.version || manifest.version;
    const available = forceAvailable({ ...manifest, version }, current);
    return {
      available,
      current: String(current || ''),
      latest: version,
      // 桌面和安卓不一定同版；渠道自己的更新说明优先，没有再用总说明。
      notes: channel.notes || manifest.notes || '',
      force: Boolean(manifest.force),
      publishedAt: manifest.publishedAt || 0,
      size: channel.size,
      sha256: channel.sha256,
      url: channel.url,
      file: channel.file,
      // 桌面端能拿到 zip 就优先走"原地替换"，拿不到就退回 exe（下载完手动装）。
      zip: channel.zip || null,
      // 更小的整包替换：客户端有它就先下它，1 MB 对 137 MB。
      patch: channel.patch || null,
      // 官网下载慢时的网盘分流；客户端设置页也给一条，别让人为了 130 MB 干等。
      mirrors: manifest.mirrors || []
    };
  }

  /** 从一份 app.asar 生成增量包放进 releases。版本号默认用服务自己的。 */
  async buildPatch({ asarPath, version = '' } = {}) {
    const target = String(version || '').trim() || this.appVersion;
    if (!target || target === '0.0.0') throw new Error('没有版本号，没法命名增量包');
    const source = String(asarPath || '');
    if (!source || !fs.existsSync(source)) throw new Error(`找不到 app.asar：${source || '(空)'}`);
    const out = path.join(this.dir, `Agent-Chat-${target}.asar.br`);
    const info = await makePatch(source, out);
    return { ...info, version: target, name: path.basename(out) };
  }

  /** 下载：只允许 releases 目录里的文件，杜绝 ../../ 穿越。 */
  resolveDownload(name) {
    const base = path.basename(String(name || ''));
    if (!base) return null;
    const full = path.join(this.dir, base);
    if (path.relative(this.dir, full).startsWith('..')) return null;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return null;
      return { file: full, size: stat.size, name: base, mtime: stat.mtimeMs };
    } catch { return null; }
  }

  /** 官网下载按钮用：拿最新版的对应平台文件。 */
  latestFile(platform) {
    const manifest = this.read();
    const channel = manifest?.channels?.[platform];
    if (!channel) {
      // 还没发布过就看目录；这样刚做好安装包、忘了点发布，官网也不会是死链接。
      const scanned = this.scan().filter((item) => item.platform === platform);
      return scanned[0] || null;
    }
    const resolved = this.resolveDownload(channel.file);
    return resolved ? { ...resolved, version: channel.version || manifest.version } : null;
  }

  summary() {
    const manifest = this.read();
    const files = this.scan();
    return {
      version: manifest?.version || '',
      notes: manifest?.notes || '',
      publishedAt: manifest?.publishedAt || 0,
      channels: manifest?.channels || {},
      mirrors: manifest?.mirrors || [],
      staged: files.map(({ platform, version, name, size, mtime }) => ({ platform, version, name, size, mtime }))
    };
  }
}

function forceAvailable(manifest, current) {
  const delta = compareVersion(manifest.version, current);
  if (delta > 0) return true;
  // 版本号没变但强制重装（换签名、修安装包）时也能推一次。
  return Boolean(manifest.force) && delta === 0 && Boolean(current);
}
