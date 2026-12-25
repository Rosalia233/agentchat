import fs from 'node:fs';

// Only visit container metadata. Skip clusters and mdat even when moov follows the media.
function tracks(ext, size, read) {
  let audio = false, video = false, budget = 2048;
  function mp4(start, end, parents) {
    for (let p = start; p < end;) {
      if (--budget < 0 || end - p < 8) throw Error();
      const h = read(p, Math.min(20, end - p));
      const type = h.toString('latin1', 4, 8);
      let length = h.readUInt32BE(), header = 8;
      if (length === 1) { length = Number(h.readBigUInt64BE(8)); header = 16; }
      else if (!length) length = end - p;
      if (length < header || length > end - p) throw Error();
      if (type === parents[0]) mp4(p + header, p + length, parents.slice(1));
      if (!parents.length && type === 'hdlr' && length >= header + 12) {
        const handler = read(p + header + 8, 4).toString('latin1');
        audio ||= handler === 'soun';
        video ||= handler === 'vide';
      }
      p += length;
    }
  }
  function webm(start, end, parents) {
    for (let p = start; p < end;) {
      if (--budget < 0) throw Error();
      const h = read(p, Math.min(12, end - p));
      const n = Math.clz32(h[0]) - 23;
      if (n > 4 || n >= h.length) throw Error();
      const id = h.readUIntBE(0, n);
      if (id === 0x1f43b675) break;
      const m = Math.clz32(h[n]) - 23;
      if (m > 8 || n + m > h.length) throw Error();
      const mask = 255 >> m;
      let len = h[n] & mask, unknown = len === mask;
      for (let i=1; i<m; i++) {
        len = len * 256 + h[n+i];
        unknown &&= h[n+i] === 255;
      }
      p += n + m;
      if (unknown && id === 0x18538067) len = end - p;
      else if (unknown || len > end - p) throw Error();
      if (id === parents[0]) webm(p, p + len, parents.slice(1));
      if (!parents.length && id === 0x83 && len >= 1 && len <= 4) {
        const type = read(p, len).readUIntBE(0, len);
        audio ||= type === 2;
        video ||= type === 1;
      }
      p += len;
    }
  }
  try {
    if (ext === '.webm') webm(0, size, [0x18538067, 0x1654ae6b, 0xae]);
    else mp4(0, size, ['moov','trak','mdia']);
  } catch { return null; }
  if (!video && !audio) return null;
  const kind = video ? 'video' : 'audio';
  const contentType = ext === '.mov' && video ? 'video/quicktime' : kind + (ext === '.webm' ? '/webm' : '/mp4');
  return {kind, contentType};
}

export function containerMedia(ext, source) {
  if (!['.webm','.mp4','.m4a','.mov'].includes(ext)) return null;
  if (Buffer.isBuffer(source)) return tracks(ext, source.length, (p,n) => source.subarray(p,p+n));
  let fd;
  try {
    fd = fs.openSync(source, 'r');
    const size = fs.fstatSync(fd).size;
    let start = -1, block, remaining = 32;
    return tracks(ext, size, (p,n) => {
      if (!block || p < start || p+n > start+block.length) {
        if (!remaining--) throw Error();
        start = p;
        block = Buffer.allocUnsafe(Math.min(8192, size-p));
        if (fs.readSync(fd, block, 0, block.length, p) !== block.length) throw Error();
      }
      return block.subarray(p-start,p-start+n);
    });
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
