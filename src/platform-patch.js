// 增量更新包：整个 app.asar 压成 brotli，1.2 MB 左右，代替 137 MB 的安装包。
//
// 为什么能这么干：安装目录里除了 resources/app.asar，别的文件（Agent Chat.exe、
// Electron 运行时、cloudflared.exe）在两个版本之间是逐字节相同的，只有 asar 变。
// 所以"升级"其实就等于换掉那一个文件。137 MB → 1.2 MB，快一百倍。
//
// 为什么不是二进制 diff：文件级 diff 只能压到 100 KB，但要在客户端里实现 asar
// 读写、偏移重排、完整性哈希重算，任何一步错了就是装坏。整包 brotli 只需要
// 一个 zlib 调用，任何版本都能升，稳得多。差那 1 MB 不值得拿可靠性换。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

/** Agent-Chat-1.0.6.asar.br */
export function patchNameFor(version) {
  return `Agent-Chat-${String(version || '').trim()}.asar.br`;
}

/** Agent-Chat-1.0.6.asar.deflate —— 给还没有内置增量功能的老客户端（PowerShell 5.1 只认 deflate）。 */
export function deflateNameFor(version) {
  return `Agent-Chat-${String(version || '').trim()}.asar.deflate`;
}

/** 从文件名认出补丁属于哪个版本；不是补丁返回 null。 */
export function patchVersionOf(name) {
  const match = /^Agent-Chat-(\d+(?:\.\d+){0,3})\.asar\.br$/i.exec(String(name || ''));
  return match ? match[1] : null;
}

/** 老客户端用的 deflate 包（raw deflate，PowerShell 的 DeflateStream 直接吃）。 */
export function deflateVersionOf(name) {
  const match = /^Agent-Chat-(\d+(?:\.\d+){0,3})\.asar\.deflate$/i.exec(String(name || ''));
  return match ? match[1] : null;
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 把 app.asar 压成 .asar.br（原子写：先写 .tmp 再改名，中途断电不会留半个文件）。
 *  同时出一份 .asar.deflate，给 1.0.4/1.0.5 那种还没内置增量功能的老客户端。 */
export async function makePatch(asarPath, outPath) {
  // 在 Electron 里 app.asar 会被当成"目录"拦截，读它本身要临时关掉这层虚拟化。
  const noAsar = process.noAsar;
  process.noAsar = true;
  let raw;
  try { raw = fs.readFileSync(asarPath); }
  finally { process.noAsar = noAsar; }
  const packed = zlib.brotliCompressSync(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24
    }
  });
  const temp = `${outPath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, packed);
  fs.renameSync(temp, outPath);
  const info = {
    file: outPath,
    size: packed.length,
    rawSize: raw.length,
    sha256: await sha256File(outPath),
    asarSha256: await sha256File(asarPath)
  };
  // 顺带出 deflate 版。老客户端下不了 brotli（PowerShell 5.1 没有 BrotliStream）。
  try {
    const deflatePath = outPath.replace(/\.br$/i, '.deflate');
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const defTemp = `${deflatePath}.${process.pid}.tmp`;
    fs.writeFileSync(defTemp, deflated);
    fs.renameSync(defTemp, deflatePath);
    info.deflate = {
      file: deflatePath,
      size: deflated.length,
      sha256: await sha256File(deflatePath),
      asarSha256: info.asarSha256
    };
  } catch { /* 出不来 deflate 不影响主流程 */ }
  return info;
}

/** 解开补丁，返回 Buffer。 */
export function readPatch(file) {
  return zlib.brotliDecompressSync(fs.readFileSync(file));
}

/** 一个补丁文件的全部信息：压缩后大小/哈希 + 解开后的 asar 大小/哈希。 */
export async function patchInfo(file) {
  const raw = readPatch(file);
  return {
    size: fs.statSync(file).size,
    sha256: await sha256File(file),
    rawSize: raw.length,
    asarSha256: crypto.createHash('sha256').update(raw).digest('hex')
  };
}
