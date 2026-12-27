import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { inflateSync } from 'node:zlib';

const MAX = 5 * 1024 * 1024;
function installedConverter() {
  const name = process.platform === 'win32' ? 'pdftotext.exe' : 'pdftotext';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) continue;
    try {
      const p = fs.realpathSync(path.join(dir, name));
      if (/^[\\/]{2}/.test(p) || (process.platform === 'win32' && !/\.exe$/i.test(p))) continue;
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return '';
}

// No shell, no input paths on the command line and no converter diagnostics in logs.
function convert(bin, bytes, signal) {
  return new Promise(resolve => {
    const child = spawn(bin, ['-enc', 'UTF-8', '-', '-'], {
      windowsHide: true, shell: false, stdio: ['pipe','pipe','ignore'], timeout: 6000, signal,
    });
    const chunks = [];
    let failed = false, size = 0;
    child.on('error', () => { failed = true; });
    child.stdin.on('error', () => {});
    child.stdout.on('data', data => {
      size += data.length;
      if (size > MAX) { failed = true; child.kill(); }
      else chunks.push(data);
    });
    child.on('close', code => resolve(!failed && code === 0 ? Buffer.concat(chunks).toString('utf8').trim() : ''));
    child.stdin.end(bytes);
  });
}

function decode(raw) {
  const buf = Buffer.from(raw, 'latin1');
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  const utf8 = buf.toString('utf8');
  return utf8.includes('\uFFFD') ? new TextDecoder('windows-1252').decode(buf) : utf8;
}

// Scan text operators linearly. Never treat arbitrary metadata, image streams,
// object dictionaries or plain parenthesized strings as document text.
function textObjects(s) {
  const out = [];
  let active = false, pending = '', array = false;
  for (let i = 0; i < s.length;) {
    const c = s[i++];
    if (/\s/.test(c)) continue;
    if (c === '%') { while (i < s.length && !/[\r\n]/.test(s[i])) i++; continue; }
    if (c === '(') {
      let depth = 1, raw = '';
      while (i < s.length && depth) {
        const ch = s[i++];
        if (ch === '\\') {
          let e = s[i++];
          if (e === '\r' || e === '\n') { if (e === '\r' && s[i] === '\n') i++; continue; }
          if (/[0-7]/.test(e)) {
            while (e.length < 3 && /[0-7]/.test(s[i])) e += s[i++];
            raw += String.fromCharCode(parseInt(e,8) & 255);
          } else raw += ({ n:'\n', t:'\t', r:'\r', f:'\f', b:'\b' })[e] ?? (e || '');
        } else if (ch === ')' && --depth === 0) break;
        else { if (ch === '(') depth++; raw += ch; }
      }
      if (active && !depth) pending = (array ? pending : '') + decode(raw);
      continue;
    }
    if (c === '<') {
      if (s[i] === '<') { i++; continue; }
      const end = s.indexOf('>', i);
      if (end < 0) break;
      let h = s.slice(i, end).replace(/\s/g,'');
      if (h.length % 2) h += '0';
      if (active && /^[\da-f]+$/i.test(h)) pending = (array ? pending : '') + decode(Buffer.from(h,'hex').toString('latin1'));
      i = end + 1;
      continue;
    }
    if (c === '[') { array = true; pending = ''; continue; }
    if (c === ']') { array = false; continue; }
    let j = i;
    while (i < s.length && !/[\s()[\]<>/%]/.test(s[i])) i++;
    const op = s.slice(j - 1, i);
    if (op === 'BT' || op === 'ET') { active = op === 'BT'; pending = ''; array = false; }
    else if (active && /^(Tj|TJ|'|")$/.test(op)) {
      if (pending) out.push(pending);
      pending = '';
    } else if (!array) pending = '';
  }
  return out.join('\n');
}

export async function extractPdf(bytes, { useConverter = true, signal } = {}) {
  if (!bytes.length || bytes.length > MAX || !bytes.subarray(0,8).toString().startsWith('%PDF-')) return { skipped: 'PDF 无效或过大' };
  const src = bytes.toString('latin1');
  if (/\/Encrypt\b/.test(src)) return { skipped: '加密 PDF' };
  const bin = useConverter && installedConverter();
  if (bin) {
    const text = await convert(bin, bytes, signal).catch(() => '');
    if (text) return { text, engine: 'pdftotext' };
  }
  const parts = [];
  let remaining = MAX * 3;
  const re = /\bstream[ \t]*(?:\r\n?|\n)/g;
  for (let m; (m = re.exec(src));) {
    signal?.throwIfAborted();
    const end = src.indexOf('endstream',re.lastIndex);
    if (end < 0) break;
    const header = src.slice(Math.max(0,m.index-4096),m.index);
    const dict = header.slice(header.lastIndexOf('<<'));
    let data = bytes.subarray(re.lastIndex,end);
    re.lastIndex = end + 9;
    if (/\/(?:Image|FontFile\w*)\b/.test(dict)) continue;
    if (/\/Filter\b/.test(dict)) {
      if (!/\/(?:FlateDecode|Fl)\b/.test(dict)) continue;
      try { data = inflateSync(data,{ maxOutputLength:remaining }); } catch { continue; }
    }
    remaining -= data.length;
    if (remaining <= 0) return { skipped:'PDF 解压后超过上限' };
    if (data.includes('BT')) parts.push(textObjects(data.toString('latin1')));
  }
  const text = parts.join('\n').replace(/\x00/g,'').trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return { skipped:'纯扫描或无可提取文本的 PDF' };
  if (Buffer.byteLength(text) > MAX) return { skipped:'PDF 提取文本超过 5 MB' };
  return { text, engine:'js' };
}
