// 纯 Node PNG 解码 + 缩放 + 编码（服务端用，无第三方依赖）
// 支持 8 位 RGB/RGBA PNG，非隔行。够头像使用了。

import zlib from 'node:zlib';

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// 解码上限（2026-11-04，群友审计）：
// 原来完全没有尺寸检查，一个 50000x50000 的 PNG 会让 Buffer.alloc 尝试分配 10GB。
const MAX_DIMENSION = 8192;              // 单边最大 8192 像素
const MAX_PIXELS = 16 * 1024 * 1024;     // 总共最多 1600 万像素（约 4096x4096）
const MAX_RAW_BYTES = 64 * 1024 * 1024;  // inflate 解压后最多 64MB

export function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('不是 PNG');
  if (buf.length > 40 * 1024 * 1024) throw new Error('图片太大了（超过 40MB）');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let palette = null, trns = null;

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  if (bitDepth !== 8) throw new Error('只支持 8 位 PNG');
  if (interlace !== 0) throw new Error('不支持隔行 PNG');

  // 尺寸检查必须在 inflate 和 Buffer.alloc 之前 —— 否则恶意 PNG 能直接把内存打爆
  if (!width || !height) throw new Error('PNG 尺寸无效');
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error(`图片边长不能超过 ${MAX_DIMENSION} 像素（当前 ${width}x${height}）`);
  }
  if (width * height > MAX_PIXELS) {
    throw new Error(`图片像素太多（${width}x${height}），请先缩小`);
  }

  // 解压时限制输出大小，防 zip bomb 式的 PNG
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: MAX_RAW_BYTES });
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0;
  if (!channels) throw new Error('不支持的 PNG 颜色类型 ' + colorType);

  const bpp = channels;
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);

  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const line = raw.subarray(rp, rp + stride);
    rp += stride;
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    const cur = out.subarray(y * stride, (y + 1) * stride);

    for (let x = 0; x < stride; x++) {
      const rawByte = line[x];
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = (prev && x >= bpp) ? prev[x - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = rawByte; break;
        case 1: v = rawByte + a; break;
        case 2: v = rawByte + b; break;
        case 3: v = rawByte + ((a + b) >> 1); break;
        case 4: v = rawByte + paeth(a, b, c); break;
        default: throw new Error('PNG filter ' + filter);
      }
      cur[x] = v & 0xff;
    }
  }

  // 统一成 RGBA
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * bpp;
    const d = i * 4;
    if (colorType === 6) {
      rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = out[s + 3];
    } else if (colorType === 2) {
      rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = 255;
    } else if (colorType === 0) {
      const g = out[s];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
    } else if (colorType === 4) {
      const g = out[s];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = out[s + 1];
    }
  }

  return { width, height, data: rgba };
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** 中心裁成正方形 + 高质量缩放（面积平均） */
export function squareThumb(pngBuf, size = 128, { autoCrop = true, encode = null, raw = false } = {}) {
  const { width, height, data } = decodePng(pngBuf);
  // 先识别"有内容"的区域：很多头像原图带大面积白边，
  // 从固定比例裁会把脸裁掉。按主体范围裁正方形，保留整张头像。
  let minX = width, minY = height, maxX = -1, maxY = -1;
  const sample = Math.max(1, Math.floor(Math.min(width, height) / 180));
  const corners = [];
  for (const [cx, cy] of [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]]) {
    const i = (cy * width + cx) * 4;
    corners.push([data[i], data[i + 1], data[i + 2]]);
  }
  const bg = corners.reduce((acc, c) => {
    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
    return acc;
  }, [0, 0, 0]).map((v) => v / corners.length);
  for (let y = 0; y < height; y += sample) {
    for (let x = 0; x < width; x += sample) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      if (a < 24) continue;
      const diff = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
      if (diff < 45) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  let side, ox, oy;
  if (autoCrop && maxX >= 0) {
    const contentW = maxX - minX + 1;
    const contentH = maxY - minY + 1;
    // 圆形头像按宽度取外接正方形，不按整张图的人物高度拉裁。
    // 这样不会被上方空白和底部文字影响，也不会把头裁成椭圆。
    side = Math.min(Math.max(width, height), Math.ceil(contentW * 1.12));
    ox = Math.max(0, Math.min(width - side, Math.round(minX + contentW / 2 - side / 2)));
    // 上方空白明显时，从主体上沿略上方开始取，保留完整圆形。
    let top = Math.round(minY + contentH / 2 - side / 2);
    if (minY > height * 0.12) {
      top = Math.round(minY - (side - contentH) * 0.2);
    }
    oy = Math.max(0, Math.min(height - side, top));
    side = Math.min(side, width - ox, height - oy);
  } else {
    side = Math.min(width, height);
    ox = Math.floor((width - side) / 2);
    oy = Math.floor((height - side) / 2);
  }

  const out = Buffer.alloc(size * size * 4);
  const scale = side / size;

  for (let y = 0; y < size; y++) {
    const sy0 = oy + Math.floor(y * scale);
    const sy1 = Math.max(sy0 + 1, oy + Math.floor((y + 1) * scale));
    for (let x = 0; x < size; x++) {
      const sx0 = ox + Math.floor(x * scale);
      const sx1 = Math.max(sx0 + 1, ox + Math.floor((x + 1) * scale));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = sy0; sy < sy1 && sy < oy + side; sy++) {
        for (let sx = sx0; sx < sx1 && sx < ox + side; sx++) {
          const i = (sy * width + sx) * 4;
          const alpha = data[i + 3];
          r += data[i] * alpha;
          g += data[i + 1] * alpha;
          b += data[i + 2] * alpha;
          a += alpha;
          n++;
        }
      }
      const d = (y * size + x) * 4;
      if (a > 0) {
        out[d] = Math.round(r / a);
        out[d + 1] = Math.round(g / a);
        out[d + 2] = Math.round(b / a);
        out[d + 3] = Math.round(a / n);
      }
    }
  }
  // 2026-12-18：默认仍编码为 PNG（零依赖，行为不变）。两个可选出口：
  //   raw: true      -> 直接返回裁剪缩放好的 RGBA 像素（128*128*4 的 Buffer），由调用方交给 sharp 等编码器；
  //   encode(px,w,h) -> 同步编码，必须返回非空 Buffer，否则仍退回 PNG。
  if (raw) return out;
  if (typeof encode === 'function') {
    const encoded = encode(out, size, size);
    if (Buffer.isBuffer(encoded) && encoded.length > 0) return encoded;
  }
  return encodePng(size, size, out);
}

/** 头像缩略图的真实格式（按文件头判断，不看扩展名——缩略图文件名固定为 -t128.png，内容可能是 WebP）。 */
// Decode once when generating a thumbnail or reading an uncached file.
export async function decodeAvatarThumbType(buf, sharp) {
  const type = imageBufferType(buf);
  if (!['image/webp', 'image/png'].includes(type) || buf.length > 2 * 1024 * 1024) return '';
  try {
    if (type === 'image/webp') {
      if (buf.length < 20 || buf.readUInt32LE(4) + 8 !== buf.length || !sharp) return '';
    } else {
      if (buf.length < 45 || buf.readUInt32BE(16) !== 128 || buf.readUInt32BE(20) !== 128
          || buf.toString('ascii', buf.length - 8, buf.length - 4) !== 'IEND') return '';
      if (!sharp) return decodePng(buf).data.length === 128 * 128 * 4 ? type : '';
    }
    const { info, data } = await sharp(buf, { failOn: 'warning', limitInputPixels: 128 * 128 })
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return info.width === 128 && info.height === 128 && data.length === 128 * 128 * 4 ? type : '';
  } catch { return ''; }
}

export function imageBufferType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return '';
}
