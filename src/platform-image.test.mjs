import { containerMedia } from './platform-voice-attachments.js';
// 头像缩略图 / 图片格式识别（platform-image.js）+ 服务器端生成函数（platform-server.js 的 makeAvatarThumb / writeAvatarThumbFile）。
// 背景：2026-12-18 头像加载慢——128px 缩略图固定编码成 PNG（20~50KB）。现在 squareThumb 可以把裁剪缩放好的
// 像素交给调用方（raw），由 sharp 编成 WebP（约 2~6KB）；缩略图文件名仍是 -t128.png，所以要按文件内容识别格式。
// 2026-12-18 第二版（独立验收后）：删掉了两条永远成立的断言；用真实的服务器函数覆盖「像素交接 / 失败退回 /
// 拒绝坏文件 / 并发合并 / 原子写入」，这些环节都真实出过问题。
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const realSharp = (() => { try { return require('sharp'); } catch { return createRequire(new URL('./qqc-sticker-market/package.json', import.meta.url))('sharp'); } })();
const validWebp = await realSharp({ create: { width: 128, height: 128, channels: 3, background: '#456789' } }).webp().toBuffer();
import { squareThumb, imageBufferType, decodeAvatarThumbType } from './platform-image.js';

// fill(buffer, offset, row) 负责写一行像素，offset 指向这一行第一个像素（滤波类型字节之后）。
function makePng(size, fill) {
  const stride = size * 4 + 1; // 每行开头 1 个滤波类型字节（0 = None）+ size*4 个像素字节
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) { raw[y * stride] = 0; fill(raw, y * stride + 1, y, size); }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), body]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return crc ^ 0xffffffff; }
const solid = (r, g, b, a = 255) => (buf, o, y, size) => { for (let x = 0; x < size; x++) { buf[o + x * 4] = r; buf[o + x * 4 + 1] = g; buf[o + x * 4 + 2] = b; buf[o + x * 4 + 3] = a; } };
// 把一张 128×128 RGBA PNG 解回像素（标准 PNG：8 位 RGBA、非隔行、无滤波以外的假设不成立时返回 null），用于比对像素。
function decodeRgbaPng(buf) {
  let p = 8, w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0; const idat = [];
  while (p + 12 <= buf.length) { const len = buf.readUInt32BE(p); const type = buf.toString('ascii', p + 4, p + 8); const body = buf.subarray(p + 8, p + 8 + len); if (type === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); bitDepth = body[8]; colorType = body[9]; interlace = body[12]; } else if (type === 'IDAT') idat.push(body); p += 12 + len; if (type === 'IEND') break; }
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = w * 4 + 1; const out = Buffer.alloc(w * h * 4); let prev = Buffer.alloc(w * 4); let cur = Buffer.alloc(w * 4);
  for (let y = 0; y < h; y++) { const ft = raw[y * stride]; raw.copy(cur, 0, y * stride + 1, (y + 1) * stride);
    for (let i = 0; i < cur.length; i++) { const a = i >= 4 ? cur[i - 4] : 0, b = prev[i], cc = i >= 4 ? prev[i - 4] : 0; let v = cur[i]; if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1; else if (ft === 4) { const pa = Math.abs(b - cc), pb = Math.abs(a - cc), pc = Math.abs(a + b - 2 * cc); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : cc; } cur[i] = v & 255; }
    cur.copy(out, y * w * 4); [prev, cur] = [cur, prev]; }
  return out;
}
// ---- 从真实的服务器文件里取出 makeAvatarThumb / writeAvatarThumbFile / validAvatarThumbBytes（按花括号配对，不靠背下来的文本）----
// 按花括号配对取出整个函数。函数体的 '{' 要从「参数列表的右括号」之后开始找——否则参数里的解构默认值 { autoCrop = true } 会被误当成函数体开头。
function extractFn(src, sigRe) {
  const m = new RegExp(sigRe).exec(src); if (!m) throw new Error('not found in platform-server.js: ' + sigRe);
  const parenEnd = src.indexOf(')', m.index); const open = src.indexOf('{', parenEnd); let depth = 0, i = open;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) break; } }
  return src.slice(m.index, i + 1);
}
const serverSrc = fs.readFileSync(fileURLToPath(new URL('./platform-server.js', import.meta.url)), 'utf8');
// fake sharp：记录收到的输入，按预设返回结果。用来覆盖「成功 / 抛错 / 空结果 / 坏文件头」等情况。
// 真实的调用链是 sharp(rgba, { raw }) .webp(opts) .toBuffer()，这里按同样的结构来模拟。
function makeFakeSharp(reply) {
  const calls = [];
  const fn = function (input, opts) {
    if (!opts?.raw) return realSharp(input, opts);
    calls.push({ input, opts });
    const encoder = {
      webp() {
        return { toBuffer: async () => (typeof reply === 'function' ? reply(input, opts) : reply) };
      },
    };
    return encoder;
  };
  fn.calls = calls;
  return fn;
}
const WEBP_HEAD = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(12)]); // 28 字节，只有文件头，不是可解码的图片
async function build({ sharp } = {}) {
  const srcValid = extractFn(serverSrc, 'async function readAvatarThumb');
  const srcThumb = extractFn(serverSrc, 'async function makeAvatarThumb\\(data, \\{ autoCrop = true \\} = \\{\\}\\)\\s*\\{');
  const srcWriter = extractFn(serverSrc, 'async function writeAvatarThumbFile\\(dst, data, options\\)\\s*\\{');
  const jobs = new Map(); let loads = 0;
  const loadSharpModule = async () => { loads++; return sharp; }; // 传入什么就用什么：null / 替身工厂 / 会抛错的函数
  // 用一个异步函数把三段源码包起来再返回：async 函数声明在普通函数体里也可以，名字保持原样，
  // 这样 writeAvatarThumbFile 内部调用 makeAvatarThumb 能找到它。
  const AsyncFunction = (async () => {}).constructor;
  const body = srcValid + '\n' + srcThumb + '\n' + srcWriter + '\nreturn { readAvatarThumb, makeAvatarThumb, writeAvatarThumbFile };';
  const api = await new AsyncFunction('squareThumb', 'imageBufferType', 'fs', 'path', 'avatarThumbJobs', 'loadSharpModule', 'decodeAvatarThumbType', 'responseCache', body)(squareThumb, imageBufferType, fs, path, jobs, loadSharpModule, decodeAvatarThumbType, new Map());
  return { ...api, jobs, loads: () => loads };
}

// ───────── platform-image.js ─────────
test('squareThumb default output is still a PNG whose pixels match the raw pixels (no behaviour change)', () => {
  const png = makePng(64, solid(200, 50, 90));
  const out = squareThumb(png, 16);
  assert.equal(imageBufferType(out), 'image/png');
  assert.equal(decodeRgbaPng(out).length, 16 * 16 * 4, 'a 16x16 RGBA PNG');
  const px = squareThumb(png, 16, { raw: true });
  assert.deepEqual(decodeRgbaPng(out), px, 'the PNG encodes exactly the raw pixels');
});

test('squareThumb raw mode hands back exactly size*size*4 bytes and keeps the colours', () => {
  const px = squareThumb(makePng(64, solid(10, 200, 30, 255)), 16, { raw: true });
  assert.ok(Buffer.isBuffer(px));
  assert.equal(px.length, 16 * 16 * 4);
  assert.deepEqual([...px.subarray(0, 4)], [10, 200, 30, 255]);
  // quarter-opaque pixel keeps its own colour (alpha-weighted averaging must not darken it)
  const mixed = squareThumb(makePng(4, (b, o, y, size) => { for (let x = 0; x < size; x++) { b[o + x * 4] = 255; b[o + x * 4 + 1] = 0; b[o + x * 4 + 2] = 0; b[o + x * 4 + 3] = (x + y) % 2 ? 255 : 0; } }), 1, { raw: true });
  assert.deepEqual([...mixed], [255, 0, 0, 128], 'transparent pixels do not pollute the colour, alpha is halved');
});

test('squareThumb uses an encode() result only when it is a non-empty Buffer', () => {
  const png = makePng(8, solid(1, 2, 3));
  const viaEncode = squareThumb(png, 4, { encode: () => Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0]) });
  assert.equal(imageBufferType(viaEncode), 'image/webp');
  for (const bad of [null, undefined, 'RIFF', Buffer.alloc(0), { __rgba: Buffer.alloc(64) }, 123]) {
    assert.equal(imageBufferType(squareThumb(png, 4, { encode: () => bad })), 'image/png', 'falls back to PNG for ' + JSON.stringify(bad));
  }
});

test('imageBufferType identifies formats from the file signature, not the file name', () => {
  assert.equal(imageBufferType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])), 'image/webp');
  assert.equal(imageBufferType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'image/png');
  assert.equal(imageBufferType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(imageBufferType(Buffer.from('GIF89a' + '\0'.repeat(7))), 'image/gif');
  assert.equal(imageBufferType(Buffer.alloc(11)), '');
  assert.equal(imageBufferType(Buffer.from('RIFF0000WAVE')), '');
  assert.equal(imageBufferType(null), '');
  assert.equal(imageBufferType('RIFF0000WEBP'), '');
});

// ───────── 服务器端：makeAvatarThumb ─────────
test('makeAvatarThumb hands the 128x128 RGBA pixels to sharp and returns its WebP when sharp works', async () => {
  const sharp = makeFakeSharp(() => validWebp);
  const { makeAvatarThumb } = await build({ sharp });
  const png = makePng(256, solid(200, 50, 90));
  const out = await makeAvatarThumb(png);
  assert.equal(imageBufferType(out), 'image/webp', 'sharp output is used');
  assert.equal(sharp.calls.length, 1);
  assert.equal(sharp.calls[0].opts.raw.width, 128); assert.equal(sharp.calls[0].opts.raw.height, 128); assert.equal(sharp.calls[0].opts.raw.channels, 4);
  assert.equal(sharp.calls[0].input.length, 128 * 128 * 4, 'sharp receives exactly the raw pixels (this is the hand-off that once silently fell back to PNG)');
});

test('makeAvatarThumb falls back to a valid PNG when sharp is missing, throws, returns nothing or returns a non-WebP buffer', async () => {
  const png = makePng(256, solid(200, 50, 90));
  const expected = squareThumb(png, 128);
  for (const [label, sharp] of [['missing', null], ['throws', () => { throw new Error('boom'); }], ['empty Buffer', () => Buffer.alloc(0)], ['wrong format', () => makePng(4, solid(1, 2, 3))], ['string', () => 'RIFF']]) {
    const out = await (await build({ sharp })).makeAvatarThumb(png);
    assert.equal(imageBufferType(out), 'image/png', label);
    assert.deepEqual(out, expected, label + ': byte-identical to the old PNG thumbnail');
  }
});

test('makeAvatarThumb with autoCrop:false still crops the same way as before (avatar composition is kept)', () => {
  const png = makePng(64, (buf, offset, y, size) => {
    solid(255, 255, 255)(buf, offset, y, size);
    if (y >= 16 && y < 32) buf.fill(Buffer.from([255, 0, 0, 255]), offset + 32, offset + 96);
  });
  const pixels = squareThumb(png, 16, { autoCrop: false, raw: true });
  const at = (x, y) => [...pixels.subarray((y * 16 + x) * 4, (y * 16 + x + 1) * 4)];
  assert.deepEqual(at(2, 4), [255, 0, 0, 255]);
  assert.deepEqual(at(1, 4), [255, 255, 255, 255]);
  assert.deepEqual(at(6, 7), [255, 255, 255, 255]);
  assert.notDeepEqual(pixels, squareThumb(png, 16, { autoCrop: true, raw: true }));
});

// ───────── 服务器端：writeAvatarThumbFile ─────────
test('writeAvatarThumbFile writes a complete file and reports whether it had to generate it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-thumb-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dst = path.join(dir, 'a-t128.png');
  const { writeAvatarThumbFile } = await build({ sharp: makeFakeSharp(() => validWebp) });
  const first = await writeAvatarThumbFile(dst, makePng(64, solid(1, 2, 3)));
  assert.equal(first.existed, false); assert.ok(fs.statSync(dst).size > 64); assert.equal(imageBufferType(fs.readFileSync(dst)), 'image/webp');
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0, 'no temp file is left behind');
  const second = await writeAvatarThumbFile(dst, makePng(64, solid(9, 9, 9)));
  assert.equal(second.existed, true, 'an existing valid thumbnail is reused, not regenerated');
  assert.deepEqual(fs.readFileSync(dst), first.buf);
});

test('writeAvatarThumbFile coalesces concurrent requests for the same thumbnail into one generation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-thumb-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dst = path.join(dir, 'b-t128.png');
  let started = 0; let release; const gate = new Promise((r) => { release = r; });
  const sharp = makeFakeSharp(() => { started++; return gate.then(() => validWebp); });
  const { writeAvatarThumbFile } = await build({ sharp });
  const data = makePng(64, solid(4, 5, 6));
  let reads = 0;
  const jobs = Array.from({ length: 12 }, () => writeAvatarThumbFile(dst, () => { reads++; return data; }));
  release();
  const res = await Promise.all(jobs);
  assert.equal(started, 1, 'sharp ran once');
  assert.equal(reads, 1);
  // 并发合并：三个请求等的是同一个结果，所以返回值完全相同（都由那一次生成产生）。
  assert.ok(res.every((r) => r.existed === false && r.buf && res[0].buf.equals(r.buf)), 'all three requests share the single generated result');
  assert.ok(fs.statSync(dst).size > 64);
});

test('writeAvatarThumbFile never writes a corrupt thumbnail: a broken encoder result falls back to a valid PNG instead', async (t) => {
  // sharp 返回空 / 只有文件头 / 非图片时，makeAvatarThumb 会退回 PNG（保证头像总有图可显示）。
  // 这里要保证的是：落盘的一定是「完整有效的图片」，绝不能是空文件或只有文件头的假图。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-thumb-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = makePng(64, solid(200, 50, 90));
  const expectedPng = squareThumb(src, 128);
  for (const [label, reply] of [['empty', () => Buffer.alloc(0)], ['header-only WebP', () => WEBP_HEAD], ['non-image', () => Buffer.alloc(200, 0x7f)]]) {
    // 每个用例用各自独立的子目录，避免读到上一个用例留下的文件。
    const sub = fs.mkdtempSync(path.join(dir, label.replace(/\W+/g, '-') + '-')); t.after(() => fs.rmSync(sub, { recursive: true, force: true }));
    const dst = path.join(sub, 'a-t128.png');
    const { writeAvatarThumbFile } = await build({ sharp: makeFakeSharp(reply) });
    const res = await writeAvatarThumbFile(dst, src);
    assert.equal(res.existed, false, label);
    const onDisk = fs.readFileSync(dst);
    assert.equal(imageBufferType(onDisk), 'image/png', label + ': a real PNG is stored');
    assert.deepEqual(onDisk, expectedPng, label + ': identical to the standard PNG thumbnail');
    assert.ok(onDisk.length >= 64, label + ': not an empty or truncated file');
  }
  const fake = Buffer.concat([WEBP_HEAD, Buffer.alloc(80, 1)]);
  fake.writeUInt32LE(fake.length - 8, 4);
  assert.equal(await decodeAvatarThumbType(fake, realSharp), '');
  const api = await build({ sharp: makeFakeSharp(() => fake) });
  assert.deepEqual(await api.makeAvatarThumb(src), expectedPng);
});

test('writeAvatarThumbFile replaces an existing EMPTY thumbnail file instead of reusing it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-thumb-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dst = path.join(dir, 'c-t128.png');
  fs.writeFileSync(dst, Buffer.alloc(0));
  const { writeAvatarThumbFile } = await build({ sharp: makeFakeSharp(() => validWebp) });
  const res = await writeAvatarThumbFile(dst, makePng(64, solid(1, 2, 3)));
  assert.equal(res.existed, false);
  assert.equal(imageBufferType(fs.readFileSync(dst)), 'image/webp');
});

// Run each real route with in-memory storage so scope errors and wrong byte sources fail here.
for (const mode of ['chat', 'avatar', 'agent']) {
  test('POST media route stores and reports the actual bytes: ' + mode, async () => {
    const route = mode === 'agent' ? '/api/agent-media' : '/api/media';
    const start = serverSrc.indexOf("if (route === '" + route + "' && req.method === 'POST') {");
    const end = serverSrc.indexOf('\n  }', start);
    assert.ok(start >= 0 && end > start);
    const original = makePng(256, (buf, offset, y, size) => {
      for (let i = 0; i < size; i++) buf.writeUInt32BE((Math.imul(2654435761, i + size * y) | 255) >>> 0, offset + 4 * i);
    });
    assert.ok(original.length > 96 * 1024);
    const small = makePng(32, solid(9, 8, 7));
    let saved, thumbnail, owner, warmed;
    const save = (data, ext) => { saved = data; return { name: 'abc' + ext, reused: false }; };
    const deps = {
      route, path, req: { method: 'POST', headers: { 'content-type': 'image/png' } }, res: {},
      url: new URL('http://localhost' + route + (mode === 'avatar' ? '?avatarCrop=1' : '')),
      json: (_, status, body) => ({ status, body }), user: () => ({ id: 'user' }),
      accounts: { agent: () => ({ userId: 'agent-owner' }) }, rawBody: async () => original,
      sniffMediaExt: () => '.png', RelayMetrics: { diskUsedPercent: () => null },
      DATA_DIR: '', MEDIA_DIR: '', storeMediaAsync: save, imageBufferType, containerMedia,
      mediaType: new Function(extractFn(serverSrc, 'function mediaType')+'\nreturn mediaType;')(),
      mediaKindOf: () => 'image', rememberMediaOwner: (_, id) => { owner = id; },
      loadSharpModule: async () => () => ({
        rotate() { return this; }, resize() { return this; }, png() { return this; }, toBuffer: async () => small,
      }),
      writeAvatarThumbFile: async (_, data) => { thumbnail = data; },
      prewarmChatPreviewWebp: name => { warmed = name; },
    };
    const AsyncFunction = (async () => {}).constructor;
    const handle = new AsyncFunction(...Object.keys(deps), serverSrc.slice(start, end + 4));
    const { status, body } = await handle(...Object.values(deps));
    assert.equal(status, 201);
    assert.equal(saved, mode === 'avatar' ? small : original);
    assert.equal(owner, mode === 'agent' ? 'agent-owner' : 'user');
    assert.equal(body.size, saved.length);
    assert.equal(body.contentType, imageBufferType(saved));
    assert.equal(thumbnail, mode === 'avatar' ? saved : undefined);
    assert.equal(body.thumb || '', mode === 'avatar' ? '/media/abc-t128.png' : '');
    assert.equal(warmed, mode === 'chat' ? 'abc.png' : undefined);
  });
}

test('real /media route repairs corrupt thumbnails, reuses valid files and never caches a failed repair', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-get-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const base = '123456789abcdef123456789';
  const name = base + '-t128.png', file = path.join(dir, name);
  const orig = path.join(dir, base + '.png');
  let remote = '';
  fs.writeFileSync(orig, makePng(256, solid(12, 34, 56)));
  const api = await build({ sharp: realSharp });
  const start = serverSrc.indexOf("if (route.startsWith('/media/')) {", serverSrc.indexOf("if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405"));
  const end = serverSrc.indexOf('\n  }', start);
  assert.ok(start > 0 && end > start);
  const source = serverSrc.slice(start, end + 4);
  const request = async (method = 'GET', range = '') => {
    const headers = {};
    const deps = {
      ...api, mediaFallbackOrigin: () => remote,
      fetch: async () => ({ ok: true, arrayBuffer: async () => validWebp }), route: '/media/' + name, fs, path, MEDIA_DIR: dir, imageBufferType,
      req: { method, headers: { range } },
      res: {
        setHeader(k, v) { headers[k] = v; },
        writeHead(status, h) { this.status = status; Object.assign(headers, h); },
        end(bytes) { return { status: this.status, headers, bytes }; },
      },
      json: (_, status) => ({ status, headers }),
      sendFileRanged: (_req, _res, f, st, h) => ({ status: 206, headers: h }),
    };
    const AsyncFunction = (async () => {}).constructor;
    return new AsyncFunction(...Object.keys(deps), source)(...Object.values(deps));
  };
  const spoof = Buffer.concat([WEBP_HEAD, Buffer.alloc(80)]);
  spoof.writeUInt32LE(spoof.length - 8, 4);
  for (const bad of [Buffer.alloc(0), Buffer.alloc(90, 7), spoof, validWebp.subarray(0, 70), makePng(32, solid(1, 2, 3))]) {
    fs.writeFileSync(file, bad);
    const reply = await request();
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['content-type'], 'image/webp');
    assert.equal(await decodeAvatarThumbType(reply.bytes, realSharp), 'image/webp');
    assert.deepEqual(fs.readFileSync(file), reply.bytes);
  }
  const stamp = fs.statSync(file).mtimeMs; // A repeated fetch must reuse the file.
  const head = await request('HEAD');
  assert.equal(head.bytes, undefined);
  assert.equal(head.headers['content-type'], 'image/webp');
  assert.equal((await request('GET', 'bytes=0-5')).headers['content-type'], 'image/webp');
  assert.equal(fs.statSync(file).mtimeMs, stamp);
  const dataUrl = new Function('path', 'fs', 'MEDIA_DIR', 'imageBufferType', extractFn(serverSrc, 'async function mediaUrlToDataUrl') + '\nreturn mediaUrlToDataUrl;')(path, fs, dir, imageBufferType);
  assert.match(await dataUrl('/media/' + name), /^data:image\/webp;base64,/);
  fs.writeFileSync(orig, Buffer.alloc(0));
  fs.writeFileSync(file, spoof);
  const failed = await request();
  assert.equal(failed.status, 404);
  assert.equal(failed.headers['cache-control'], 'no-store');
  fs.unlinkSync(orig);
  remote = 'http://localhost';
  const restored = await request();
  assert.equal(restored.status, 200);
  assert.deepEqual(fs.readFileSync(file), validWebp);
});

test('real sharp decode checks dimensions, pixel data, PNG fallback and oversized WebP headers', async () => {
  const pixels = Buffer.alloc(128 * 128 * 4);
  for (let n = 0; n < pixels.length; n++) pixels[n] = (Math.imul(n + 3, n * 887 + 193) >>> 7) & 255;
  const big = await realSharp(pixels, { raw: { width: 128, height: 128, channels: 4 } }).webp({ lossless: true }).toBuffer();
  assert.equal(await decodeAvatarThumbType(big, realSharp), 'image/webp');
  assert.notEqual(await decodeAvatarThumbType(big, null), 'image/webp');
  assert.equal(await decodeAvatarThumbType(makePng(128, solid(12, 34, 56)), null), 'image/png');
  assert.equal(await decodeAvatarThumbType(makePng(32, solid(12, 34, 56)), realSharp), '');
  assert.equal(await decodeAvatarThumbType(big.subarray(0, big.length - 2), realSharp), '');
});
