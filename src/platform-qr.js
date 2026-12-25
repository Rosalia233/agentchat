// 极简 QR 码生成器（字节模式，纠错级别 M，版本 1-10 自动选）。
// 只为了把服务器地址变成手机能扫的一张图，不引第三方依赖 —— 这套代码要打进 app.asar，
// 多一个包就多一份体积和一条供应链。
//
// 实现按 ISO/IEC 18004：数据编码 → Reed-Solomon 纠错（GF(256)）→ 交织 → 布图 →
// 8 种掩码里挑惩罚分最低的那个。GF 运算用 exp/log 表做，别拿 Math.pow 硬算 —— 那是错的。

// GF(256) 的指数/对数表，本原多项式 x^8+x^4+x^3+x^2+1 (0x11D)
const GF_EXP = new Array(512);
const GF_LOG = new Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

// 纠错级别 M：每个版本的（总码字数, 每块数据码字数, 块数, 每块纠错码字数）
const VERSIONS = {
  1: { total: 26, dataPerBlock: 16, blocks: 1 },
  2: { total: 44, dataPerBlock: 28, blocks: 1 },
  3: { total: 70, dataPerBlock: 44, blocks: 1 },
  4: { total: 100, dataPerBlock: 32, blocks: 2 },
  5: { total: 134, dataPerBlock: 43, blocks: 2 },
  6: { total: 172, dataPerBlock: 27, blocks: 4 },
  7: { total: 196, dataPerBlock: 31, blocks: 4 },
  8: { total: 242, dataPerBlock: 38, blocks: 2 },
  9: { total: 292, dataPerBlock: 36, blocks: 4 },
  10: { total: 346, dataPerBlock: 43, blocks: 4 }
};

const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
};

/** 生成 (x - α^0)(x - α^1)…(x - α^(degree-1)) 的系数，最高次项固定为 1。 */
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const alpha = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], alpha);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, eccLength) {
  const gen = rsGenerator(eccLength);
  const result = new Array(eccLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.shift();
    result.push(0);
    for (let i = 0; i < eccLength; i += 1) result[i] ^= gfMul(gen[i + 1], factor);
  }
  return result;
}

function encodeData(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  let version = 0;
  for (const v of Object.keys(VERSIONS).map(Number)) {
    const centerBits = VERSIONS[v].dataPerBlock * VERSIONS[v].blocks * 8;
    // 模式 4bit + 字符计数（v1-9 是 8bit，v10 是 16bit）+ 数据
    const needed = 4 + (v <= 9 ? 8 : 16) + bytes.length * 8;
    if (needed <= centerBits) { version = v; break; }
  }
  if (!version) throw new Error('内容太长，二维码放不下');
  const spec = VERSIONS[version];
  const capacity = spec.dataPerBlock * spec.blocks;
  const bits = [];
  const push = (value, length) => { for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  const maxBits = capacity * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j];
    data.push(value);
  }
  let pad = 0;
  while (data.length < capacity) { data.push(pad % 2 === 0 ? 0xec : 0x11); pad += 1; }
  const eccPerBlock = Math.floor((spec.total - capacity) / spec.blocks);
  const blocks = [];
  for (let i = 0; i < spec.blocks; i += 1) {
    const chunk = data.slice(i * spec.dataPerBlock, (i + 1) * spec.dataPerBlock);
    blocks.push({ data: chunk, ecc: rsEncode(chunk, eccPerBlock) });
  }
  const out = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxData; i += 1) for (const block of blocks) if (i < block.data.length) out.push(block.data[i]);
  for (let i = 0; i < eccPerBlock; i += 1) for (const block of blocks) out.push(block.ecc[i]);
  return { version, codewords: out, size: 17 + version * 4 };
}

function makeMatrix(version, codewords) {
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Array(size).fill(0));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    grid[y][x] = dark ? 1 : 0;
    reserved[y][x] = true;
  };

  const finder = (ox, oy) => {
    for (let y = -1; y <= 7; y += 1) {
      for (let x = -1; x <= 7; x += 1) {
        const dark = (x >= 0 && x <= 6 && (y === 0 || y === 6))
          || (y >= 0 && y <= 6 && (x === 0 || x === 6))
          || (x >= 2 && x <= 4 && y >= 2 && y <= 4);
        set(ox + x, oy + y, dark);
      }
    }
  };
  finder(0, 0); finder(size - 7, 0); finder(0, size - 7);

  for (let i = 8; i < size - 8; i += 1) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  const centers = ALIGN[version] || [];
  for (const cy of centers) {
    for (const cx of centers) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
      for (let y = -2; y <= 2; y += 1) {
        for (let x = -2; x <= 2; x += 1) {
          set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
        }
      }
    }
  }
  // 格式信息区的占位（内容稍后由 drawFormat 填）
  for (let i = 0; i <= 8; i += 1) { if (!reserved[8][i]) set(i, 8, false); if (!reserved[i][8]) set(8, i, false); }
  for (let i = 0; i < 8; i += 1) {
    if (!reserved[8][size - 1 - i]) set(size - 1 - i, 8, false);
    if (!reserved[size - 1 - i][8]) set(8, size - 1 - i, false);
  }
  set(8, size - 8, true);
  // 版本信息只有 v7 及以上才有
  if (version >= 7) {
    const vbits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = (vbits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      set(size - 11 + b, a, bit === 1);
      set(a, size - 11 + b, bit === 1);
    }
  }

  const bits = [];
  for (const byte of codewords) for (let i = 7; i >= 0; i -= 1) bits.push((byte >> i) & 1);
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (!reserved[y][x]) {
          grid[y][x] = bitIndex < bits.length ? bits[bitIndex] : 0;
          bitIndex += 1;
        }
      }
    }
  }
  return { grid, reserved, size };
}

/** 版本信息：BCH(18,6)，生成多项式 0x1F25。 */
function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
  return (version << 12) | rem;
}

function maskFn(index, x, y) {
  switch (index) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return false;
  }
}

function penalty(grid, size) {
  let score = 0;
  for (let y = 0; y < size; y += 1) {
    let run = 1;
    for (let x = 1; x < size; x += 1) {
      if (grid[y][x] === grid[y][x - 1]) run += 1;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let x = 0; x < size; x += 1) {
    let run = 1;
    for (let y = 1; y < size; y += 1) {
      if (grid[y][x] === grid[y - 1][x]) run += 1;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const v = grid[y][x];
      if (v === grid[y][x + 1] && v === grid[y + 1][x] && v === grid[y + 1][x + 1]) score += 3;
    }
  }
  const pattern = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patternRev = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const scanLine = (get) => {
    for (let i = 0; i <= size - 11; i += 1) {
      let ok1 = true;
      let ok2 = true;
      for (let j = 0; j < 11; j += 1) {
        if (get(i + j) !== pattern[j]) ok1 = false;
        if (get(i + j) !== patternRev[j]) ok2 = false;
      }
      if (ok1 || ok2) score += 40;
    }
  };
  for (let y = 0; y < size; y += 1) scanLine((i) => grid[y][i]);
  for (let x = 0; x < size; x += 1) scanLine((i) => grid[i][x]);
  let dark = 0;
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) dark += grid[y][x] ? 1 : 0;
  const percent = (dark / (size * size)) * 100;
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

const FORMAT_BITS = (() => {
  // 纠错级别 M 的指示符是 00；BCH(15,5)，生成多项式 0x537，最后异或 0x5412。
  const table = {};
  for (let mask = 0; mask < 8; mask += 1) {
    const data = (0b00 << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    table[mask] = ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
  }
  return table;
})();

function drawFormat(grid, reserved, size, mask) {
  const bits = FORMAT_BITS[mask];
  const bit = (i) => ((bits >> i) & 1) === 1;
  // 第 1 份：左上。横向 (8,0)…(8,5) 放 bit14…bit9，(8,7)=bit8，(8,8)=bit7；
  // 纵向 (7,8)=bit6，(5,8)…(0,8) 放 bit5…bit0。注意高位在前，别写反。
  for (let i = 0; i <= 5; i += 1) { grid[8][i] = bit(14 - i) ? 1 : 0; reserved[8][i] = true; }
  grid[8][7] = bit(8) ? 1 : 0; reserved[8][7] = true;
  grid[8][8] = bit(7) ? 1 : 0; reserved[8][8] = true;
  grid[7][8] = bit(6) ? 1 : 0; reserved[7][8] = true;
  for (let i = 0; i <= 5; i += 1) { grid[i][8] = bit(i) ? 1 : 0; reserved[i][8] = true; }
  // 第 2 份：右上竖排 (size-1,8)…(size-7,8) = bit14…bit8；横向 (8,size-8)…(8,size-1) = bit7…bit0。
  for (let i = 0; i < 7; i += 1) { grid[size - 1 - i][8] = bit(14 - i) ? 1 : 0; reserved[size - 1 - i][8] = true; }
  for (let i = 0; i < 8; i += 1) { grid[8][size - 8 + i] = bit(7 - i) ? 1 : 0; reserved[8][size - 8 + i] = true; }
  // 固定深色模块：第 (size-8) 行、第 8 列。注意是「行」在下面，不是第 8 行。
  grid[size - 8][8] = 1;
}

/** 生成二维码矩阵：返回 0/1 二维数组。 */
export function qrMatrix(text) {
  const { version, codewords, size } = encodeData(text);
  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const built = makeMatrix(version, codewords);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!built.reserved[y][x] && maskFn(mask, x, y)) built.grid[y][x] ^= 1;
      }
    }
    drawFormat(built.grid, built.reserved, size, mask);
    const score = penalty(built.grid, size);
    if (!best || score < best.score) best = { score, grid: built.grid };
  }
  return best.grid;
}

/** 生成 SVG 字符串（矢量，手机扫得清，也不用装图片库）。 */
export function qrSvg(text, { scale = 6, margin = 4, dark = '#11161f', light = '#ffffff' } = {}) {
  const grid = qrMatrix(text);
  const size = grid.length;
  const total = (size + margin * 2) * scale;
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">`];
  parts.push(`<rect width="${total}" height="${total}" fill="${light}"/>`);
  let path = '';
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (grid[y][x]) path += `M${(x + margin) * scale},${(y + margin) * scale}h${scale}v${scale}h-${scale}z`;
    }
  }
  parts.push(`<path d="${path}" fill="${dark}"/>`);
  parts.push('</svg>');
  return parts.join('');
}
