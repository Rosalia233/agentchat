/**
 * One-Click ComfyUI Portable Downloader & Deployer (`src/comfy-studio/comfy-installer.js`).
 *
 * - Fetches official ComfyUI Windows Portable `.7z` release asset (`Comfy-Org/ComfyUI`).
 * - Supports domestic GitHub mirror acceleration or direct GitHub download.
 * - Pre-flight disk space check (>= 12 GB free), streaming progress, cancellation, and
 *   shell-free extraction via installed `7z.exe` or Windows 11 built-in `tar.exe`.
 * - Auto-detects extracted `ComfyUI` root and hands off to `onInstalled({ comfyDir })`.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fetchWithApiProxy } from '../platform-http-proxy.js';

const execFileAsync = promisify(execFile);
const USER_AGENT = 'AgentChat-ComfyInstaller/1.0';
const GITHUB_RELEASES_API = 'https://api.github.com/repos/Comfy-Org/ComfyUI/releases/latest';
const MIN_FREE_BYTES = 12 * 1024 * 1024 * 1024; // 12 GiB

const MIRROR_PREFIXES = {
  ghproxy: 'https://gh-proxy.com/',
  github: '',
};

const SAFE_7Z_CANDIDATES = [
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
];

async function findExtractor() {
  if (process.platform === 'win32') {
    for (const p of SAFE_7Z_CANDIDATES) {
      try {
        await fs.promises.access(p);
        return { kind: '7z', bin: p };
      } catch {}
    }
    try {
      await execFileAsync('7z', ['--help'], { timeout: 3000, windowsHide: true });
      return { kind: '7z', bin: '7z' };
    } catch {}
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    try {
      await fs.promises.access(sysTar);
      return { kind: 'tar', bin: sysTar };
    } catch {}
  }
  return { kind: '7z', bin: '7z' };
}

async function detectRecommendedInstallDir() {
  if (process.platform !== 'win32') {
    return path.join(os.homedir(), 'ComfyUI');
  }
  const letters = ['D', 'E', 'F', 'G', 'C'];
  let best = { dir: 'D:\\ComfyUI', free: 0 };
  for (const ch of letters) {
    const root = `${ch}:\\`;
    try {
      const sf = await fs.promises.statfs(root);
      const free = Number(sf.bavail) * Number(sf.bsize);
      if (Number.isFinite(free) && free > best.free) {
        best = { dir: `${ch}:\\ComfyUI`, free };
        // Prefer first non-C drive with >= 25 GB free
        if (ch !== 'C' && free >= 25 * 1024 * 1024 * 1024) {
          return `${ch}:\\ComfyUI`;
        }
      }
    } catch {}
  }
  return best.dir;
}

async function locateExtractedComfyDir(installDir) {
  const candidates = [
    path.join(installDir, 'ComfyUI_windows_portable', 'ComfyUI'),
    path.join(installDir, 'ComfyUI'),
    installDir,
  ];
  for (const c of candidates) {
    try {
      await fs.promises.access(path.join(c, 'main.py'));
      return c;
    } catch {}
  }
  try {
    const ents = await fs.promises.readdir(installDir, { withFileTypes: true });
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const sub1 = path.join(installDir, e.name, 'ComfyUI');
      const sub2 = path.join(installDir, e.name);
      for (const s of [sub1, sub2]) {
        try {
          await fs.promises.access(path.join(s, 'main.py'));
          return s;
        } catch {}
      }
    }
  } catch {}
  return '';
}

export function pickPortableReleaseAsset(assets = [], variant = 'nvidia') {
  const list = Array.isArray(assets) ? assets : [];
  const wantCpu = variant === 'cpu';
  const match = list.find((a) => {
    const name = String(a?.name || '').toLowerCase();
    if (!name.endsWith('.7z') || !name.includes('comfyui_windows_portable')) return false;
    if (wantCpu) return name.includes('cpu');
    return name.includes('nvidia') && !name.includes('cu118');
  }) || list.find((a) => {
    const name = String(a?.name || '').toLowerCase();
    return name.endsWith('.7z') && name.includes('comfyui_windows_portable') && (wantCpu ? name.includes('cpu') : name.includes('nvidia'));
  });
  if (!match || !match.browser_download_url) return null;
  return {
    name: String(match.name),
    url: String(match.browser_download_url),
    size: Number(match.size) || 0,
  };
}

export function createComfyInstaller({
  fetchFn = (url, init) => fetchWithApiProxy(url, init),
  getHardware = null,
  onInstalled = null,
} = {}) {
  let activeJob = null;
  let activeAbort = null;

  function snapshotJob() {
    return activeJob ? { ...activeJob } : null;
  }

  async function getStatus() {
    const hw = typeof getHardware === 'function' ? await Promise.resolve(getHardware()).catch(() => null) : null;
    const hasNvidia = Boolean(
      (hw?.gpus || []).some((g) => /nvidia|rtx|gtx|geforce|quadro/i.test(String(g?.name || g?.vendor || '')))
      || /nvidia|rtx|gtx|geforce/i.test(String(hw?.gpuName || '')),
    );
    const defaultDir = await detectRecommendedInstallDir();
    return {
      job: snapshotJob(),
      recommendedVariant: hasNvidia ? 'nvidia' : 'cpu',
      defaultDir,
      platformSupported: process.platform === 'win32',
    };
  }

  function cancelInstall() {
    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
    }
    if (activeJob && ['resolving', 'downloading', 'extracting', 'configuring'].includes(activeJob.status)) {
      activeJob.status = 'cancelled';
      activeJob.message = '已取消安装';
      activeJob.updatedAt = Date.now();
    }
    return snapshotJob();
  }

  async function startInstall({
    installDir = '',
    variant = 'nvidia',
    mirror = 'ghproxy',
  } = {}) {
    if (process.platform !== 'win32') {
      throw new Error('一键便携包部署目前仅支持 Windows 系统');
    }
    if (activeJob && ['resolving', 'downloading', 'extracting', 'configuring'].includes(activeJob.status)) {
      return snapshotJob();
    }

    const rawDir = String(installDir || '').trim();
    if (!rawDir || /[\0\r\n]/.test(rawDir) || !path.isAbsolute(rawDir)) {
      throw new Error('请输入有效的绝对安装路径，例如 D:\\ComfyUI');
    }
    const targetDir = path.resolve(rawDir);
    const cleanVariant = variant === 'cpu' ? 'cpu' : 'nvidia';
    const cleanMirror = mirror === 'github' ? 'github' : 'ghproxy';

    // Pre-flight disk space check on target drive root
    const driveRoot = path.parse(targetDir).root || targetDir;
    try {
      const sf = await fs.promises.statfs(driveRoot);
      const freeBytes = Number(sf.bavail) * Number(sf.bsize);
      if (Number.isFinite(freeBytes) && freeBytes < MIN_FREE_BYTES) {
        const freeGB = (freeBytes / (1024 ** 3)).toFixed(1);
        throw new Error(`目标磁盘 ${driveRoot} 剩余空间不足（当前仅剩 ${freeGB} GB，建议预留至少 12 GB）`);
      }
    } catch (err) {
      if (err?.message?.includes('剩余空间不足')) throw err;
    }

    const ac = new AbortController();
    activeAbort = ac;
    activeJob = {
      id: `comfy_inst_${Date.now().toString(36)}`,
      status: 'resolving',
      installDir: targetDir,
      comfyDir: '',
      variant: cleanVariant,
      mirror: cleanMirror,
      releaseTag: '',
      assetName: '',
      percent: 0,
      bytesDownloaded: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      message: '正在获取 ComfyUI 最新官方便携版信息…',
      error: '',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };

    (async () => {
      let archivePath = '';
      try {
        // 1. Fetch latest GitHub release metadata
        const relResp = await fetchFn(GITHUB_RELEASES_API, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' },
          signal: AbortSignal.any([ac.signal, AbortSignal.timeout(20_000)]),
        });
        if (!relResp.ok) {
          throw new Error(`获取 ComfyUI 版本列表失败 (HTTP ${relResp.status})`);
        }
        const rel = await relResp.json();
        const asset = pickPortableReleaseAsset(rel?.assets || [], cleanVariant);
        if (!asset) {
          throw new Error('未在最新官方发布中找到对应的 Windows 便携包 (.7z)');
        }
        activeJob.releaseTag = String(rel?.tag_name || '');
        activeJob.assetName = asset.name;
        activeJob.totalBytes = asset.size;
        activeJob.status = 'downloading';
        activeJob.message = `正在下载 ${asset.name} (${cleanMirror === 'ghproxy' ? '国内加速镜像' : 'GitHub 官方'})…`;
        activeJob.updatedAt = Date.now();

        await fs.promises.mkdir(targetDir, { recursive: true });
        archivePath = path.join(targetDir, `${asset.name}.part`);
        const finalArchivePath = path.join(targetDir, asset.name);

        // 2. Download with mirror fallback to direct GitHub if mirror fails
        const mirrorPrefix = MIRROR_PREFIXES[cleanMirror] || '';
        const primaryUrl = mirrorPrefix ? `${mirrorPrefix}${asset.url}` : asset.url;
        let dlResp = null;
        try {
          dlResp = await fetchFn(primaryUrl, {
            headers: { 'User-Agent': USER_AGENT },
            redirect: 'follow',
            signal: ac.signal,
          });
          if (!dlResp.ok && mirrorPrefix) {
            dlResp = null;
          }
        } catch (err) {
          if (ac.signal.aborted) throw err;
          if (!mirrorPrefix) throw err;
        }
        if (!dlResp) {
          activeJob.mirror = 'github';
          activeJob.message = `镜像暂不可用，自动切换 GitHub 官方源下载 ${asset.name}…`;
          dlResp = await fetchFn(asset.url, {
            headers: { 'User-Agent': USER_AGENT },
            redirect: 'follow',
            signal: ac.signal,
          });
        }
        if (!dlResp.ok || !dlResp.body) {
          throw new Error(`下载便携包失败 (HTTP ${dlResp.status})`);
        }
        const cl = Number(dlResp.headers.get('content-length') || 0);
        if (cl > 0) activeJob.totalBytes = cl;

        const ws = fs.createWriteStream(archivePath);
        const reader = dlResp.body.getReader();
        let written = 0;
        let lastTickAt = Date.now();
        let lastTickBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (ac.signal.aborted) throw new Error('ABORTED');
            if (!ws.write(value)) {
              await new Promise((r) => ws.once('drain', r));
            }
            written += value.byteLength;
            const now = Date.now();
            if (now - lastTickAt >= 500) {
              const dt = Math.max(0.1, (now - lastTickAt) / 1000);
              activeJob.bytesDownloaded = written;
              activeJob.speedBytesPerSec = Math.round((written - lastTickBytes) / dt);
              activeJob.percent = activeJob.totalBytes > 0
                ? Math.min(99, Math.round((written / activeJob.totalBytes) * 100))
                : 0;
              activeJob.updatedAt = now;
              lastTickAt = now;
              lastTickBytes = written;
            }
          }
          await new Promise((resolve, reject) => {
            ws.end((err) => (err ? reject(err) : resolve()));
          });
        } catch (err) {
          try { ws.destroy(); } catch {}
          throw err;
        }

        await fs.promises.rename(archivePath, finalArchivePath);
        archivePath = finalArchivePath;

        // 3. Extract `.7z` using 7z.exe or Windows built-in tar.exe
        activeJob.status = 'extracting';
        activeJob.percent = 100;
        activeJob.speedBytesPerSec = 0;
        activeJob.message = '下载完成，正在自动解压便携包（约需 1~3 分钟，请勿关闭）…';
        activeJob.updatedAt = Date.now();

        const ext = await findExtractor();
        const extArgs = ext.kind === '7z'
          ? ['x', '-y', `-o${targetDir}`, finalArchivePath]
          : ['-xf', finalArchivePath, '-C', targetDir];
        await execFileAsync(ext.bin, extArgs, {
          timeout: 15 * 60_000,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
          signal: ac.signal,
        });

        // 4. Locate extracted ComfyUI directory and auto-configure
        activeJob.status = 'configuring';
        activeJob.message = '解压完成，正在自动关联 ComfyUI 目录…';
        activeJob.updatedAt = Date.now();

        const comfyDir = await locateExtractedComfyDir(targetDir);
        if (!comfyDir) {
          throw new Error(`解压完成但未在 ${targetDir} 中找到 ComfyUI/main.py，请检查解压目录`);
        }

        try { await fs.promises.unlink(finalArchivePath); } catch {}
        activeJob.comfyDir = comfyDir;

        if (typeof onInstalled === 'function') {
          await onInstalled({ comfyDir, installDir: targetDir });
        }

        activeJob.status = 'completed';
        activeJob.message = `ComfyUI ${activeJob.releaseTag || ''} 部署完成！已自动关联目录，可直接启动并下载模型。`;
        activeJob.updatedAt = Date.now();
      } catch (err) {
        if (archivePath) {
          try { await fs.promises.unlink(archivePath); } catch {}
        }
        if (ac.signal.aborted || err?.name === 'AbortError' || err?.message === 'ABORTED') {
          if (activeJob) {
            activeJob.status = 'cancelled';
            activeJob.message = '已取消 ComfyUI 部署';
            activeJob.updatedAt = Date.now();
          }
          return;
        }
        if (activeJob) {
          activeJob.status = 'failed';
          activeJob.error = err?.message || String(err);
          activeJob.message = `部署失败：${activeJob.error}`;
          activeJob.updatedAt = Date.now();
        }
      } finally {
        if (activeAbort === ac) activeAbort = null;
      }
    })();

    return snapshotJob();
  }

  return {
    getStatus,
    startInstall,
    cancelInstall,
    snapshotJob,
  };
}
