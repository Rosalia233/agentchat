// Safe, zero-dependency file text extraction for AgentChat API Bot file attachments.
// Supports: UTF-8 / GB18030 text & code files, DOCX/XLSX/PPTX (pure-Node ZIP+XML),
// and PDF (pdftotext when available on host, plus pure-Node FlateDecode BT/ET fallback).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const inflateRaw = promisify(zlib.inflateRaw);
const inflate = promisify(zlib.inflate);

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_CHARS_PER_FILE = 12000;
const MAX_TOTAL_CHARS = 24000;

const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.ini', '.conf', '.cfg', '.env', '.log', '.rtf',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.go', '.rs',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.rb', '.swift', '.kt', '.sql',
  '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1', '.css', '.scss', '.less', '.vue', '.svelte',
]);

let pdfProbe;
function hasPdfToText() {
  return pdfProbe ??= execFileAsync('pdftotext', ['-v'], { timeout: 3000, windowsHide: true })
    .then(() => true, () => false);
}

function decodeTextBuffer(buf) {
  let utf8 = buf.toString('utf8').replace(/^\uFEFF/, '');
  // If UTF-8 produced lots of replacement chars, try GB18030 (common on Chinese Windows .txt/.csv)
  const badCount = (utf8.match(/\uFFFD/g) || []).length;
  if (badCount > 2 && badCount / Math.max(1, utf8.length) > 0.01) {
    try {
      const dec = new TextDecoder('gb18030');
      const gb = dec.decode(buf).replace(/^\uFEFF/, '');
      const gbBad = (gb.match(/\uFFFD/g) || []).length;
      if (gbBad < badCount) utf8 = gb;
    } catch { /* ignore if ICU lacks gb18030 */ }
  }
  return utf8.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
}

/** Pure-Node ZIP central directory reader (supports stored=0 and deflate=8 entries). */
async function readZipEntries(buf, wantedFilter) {
  const out = new Map();
  if (!Buffer.isBuffer(buf) || buf.length < 22) return out;
  // Locate End of Central Directory (0x06054b50) scanning backwards from end (max 65KB comment)
  const minOffset = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return out;
  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let pos = cdOffset;
  let remaining = MAX_FILE_BYTES * 2;
  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!wantedFilter(name)) continue;
    if (uncompSize > Math.min(remaining, 10 * 1024 * 1024) || localHeaderOff + 30 > buf.length || !remaining) continue;
    if (buf.readUInt32LE(localHeaderOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;
    const slice = buf.subarray(dataStart, dataEnd);
    try {
      const bytes = method === 0 ? slice : method === 8
        ? await inflateRaw(slice, { maxOutputLength: Math.min(remaining, 10 * 1024 * 1024) }) : null;
      if (!bytes || bytes.length !== uncompSize) continue;
      remaining -= bytes.length;
      out.set(name, bytes);
    } catch { /* ignore corrupt entry */ }
  }
  return out;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

async function extractOfficeXmlText(buf, ext) {
  if (ext === '.docx') {
    const entries = await readZipEntries(buf, (n) => n === 'word/document.xml' || /^word\/header\d+\.xml$/.test(n));
    const doc = entries.get('word/document.xml');
    if (!doc) return '';
    const xml = doc.toString('utf8')
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<[^>]+>/g, '');
    return decodeXmlEntities(xml).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (ext === '.xlsx') {
    const entries = await readZipEntries(buf, (n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const shared = [];
    const ssBuf = entries.get('xl/sharedStrings.xml');
    if (ssBuf) {
      const ssXml = ssBuf.toString('utf8');
      for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
        shared.push(decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')));
      }
    }
    const sheets = [...entries.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort();
    const lines = [];
    for (const sk of sheets.slice(0, 6)) {
      const xml = entries.get(sk).toString('utf8');
      for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells = [];
        for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
          const attrs = cm[1] || '';
          const body = cm[2] || '';
          const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
          const tMatch = body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/);
          if (/\bt="s"/.test(attrs) && vMatch) {
            cells.push(shared[Number(vMatch[1])] ?? '');
          } else if (tMatch) {
            cells.push(decodeXmlEntities(tMatch[1]));
          } else if (vMatch) {
            cells.push(decodeXmlEntities(vMatch[1]));
          }
        }
        const rowLine = cells.join(' | ').trim();
        if (rowLine) lines.push(rowLine);
        if (lines.length >= 400) break;
      }
    }
    return lines.join('\n').trim();
  }
  if (ext === '.pptx') {
    const entries = await readZipEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    const slides = [...entries.keys()].sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/)?.[1] || 0);
      const nb = Number(b.match(/slide(\d+)\.xml/)?.[1] || 0);
      return na - nb;
    });
    const parts = [];
    for (const sk of slides.slice(0, 40)) {
      const xml = entries.get(sk).toString('utf8').replace(/<\/a:p>/g, '\n').replace(/<[^>]+>/g, '');
      const text = decodeXmlEntities(xml).replace(/\n{3,}/g, '\n\n').trim();
      if (text) parts.push(text);
    }
    return parts.join('\n---\n').trim();
  }
  return '';
}

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') { out += '\n'; i += 1; }
      else if (next === 'r') { out += '\r'; i += 1; }
      else if (next === 't') { out += '\t'; i += 1; }
      else if (next === '(' || next === ')' || next === '\\') { out += next; i += 1; }
      else if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        out += String.fromCharCode(parseInt(oct, 8));
        i += oct.length;
      } else { out += next; i += 1; }
    } else {
      out += ch;
    }
  }
  return out;
}

function decodePdfHexString(hex) {
  const clean = String(hex || '').replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    let s = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes.readUInt16BE(i));
    return s;
  }
  return bytes.toString('latin1');
}

function extractPdfTextFromContentStream(streamStr) {
  const chunks = [];
  for (const bt of streamStr.matchAll(/BT\b([\s\S]*?)ET\b/g)) {
    const block = bt[1];
    const lineParts = [];
    // Literal strings (...)Tj or [...]TJ or hex <...>Tj
    for (const m of block.matchAll(/\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")|<([0-9a-fA-F\s]+)>\s*(?:Tj|'|")|\[([\s\S]*?)\]\s*TJ/g)) {
      if (m[1] !== undefined) lineParts.push(decodePdfLiteralString(m[1]));
      else if (m[2] !== undefined) lineParts.push(decodePdfHexString(m[2]));
      else if (m[3] !== undefined) {
        let joined = '';
        for (const inner of m[3].matchAll(/\(((?:\\.|[^\\)])*)\)|<([0-9a-fA-F\s]+)>/g)) {
          if (inner[1] !== undefined) joined += decodePdfLiteralString(inner[1]);
          else if (inner[2] !== undefined) joined += decodePdfHexString(inner[2]);
        }
        lineParts.push(joined);
      }
    }
    const text = lineParts.join('').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ').trim();
    if (text) chunks.push(text);
  }
  return chunks.join('\n');
}

async function extractPdfTextPureNode(buf) {
  const raw = buf.toString('latin1');
  const pieces = [];
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    const start = m.index + m[0].indexOf('\n') + 1;
    const end = m.index + m[0].lastIndexOf('endstream');
    if (end <= start) continue;
    const rawSlice = buf.subarray(start, end);
    let content = '';
    try {
      content = (await inflate(rawSlice, { maxOutputLength: MAX_FILE_BYTES })).toString('latin1');
    } catch {
      try {
        content = (await inflateRaw(rawSlice, { maxOutputLength: MAX_FILE_BYTES })).toString('latin1');
      } catch {
        content = rawSlice.toString('latin1');
      }
    }
    if (content.includes('BT') && (content.includes('Tj') || content.includes('TJ'))) {
      const extracted = extractPdfTextFromContentStream(content);
      if (extracted) pieces.push(extracted);
    }
    if (pieces.join('\n').length > MAX_CHARS_PER_FILE * 2) break;
  }
  return pieces.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function extractPdfText(filePath, buf) {
  if (await hasPdfToText()) {
    try {
      const { stdout: out } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', '-nopgbrk', filePath, '-'], {
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      const clean = String(out || '').replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
      if (clean) return clean;
    } catch { /* fall through to pure-Node */ }
  }
  return extractPdfTextPureNode(buf);
}

export async function extractFileTextFromDisk(filePath, displayName = '') {
  try {
    if (!filePath) return { ok: false, reason: '文件不存在' };
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return { ok: false, reason: '不是普通文件' };
    if (stat.size > MAX_FILE_BYTES) {
      return { ok: false, reason: `文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB，暂不自动全文提取` };
    }
    const ext = (path.extname(displayName || filePath) || path.extname(filePath)).toLowerCase();
    const buf = await fs.promises.readFile(filePath);
    let text = '';
    if (TEXT_EXTS.has(ext)) {
      text = decodeTextBuffer(buf);
    } else if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
      text = await extractOfficeXmlText(buf, ext);
    } else if (ext === '.pdf') {
      text = await extractPdfText(filePath, buf);
      if (!text) {
        return { ok: false, reason: '该 PDF 未能自动提取出文字（可能是扫描图片版或加密 PDF，建议转成图片发给我看）' };
      }
    } else {
      // Heuristic: if mostly printable UTF-8 text without NUL bytes, read it
      const sample = buf.subarray(0, Math.min(buf.length, 4096));
      if (!sample.includes(0)) {
        const candidate = decodeTextBuffer(buf);
        const bad = (candidate.match(/\uFFFD/g) || []).length;
        if (candidate && bad / Math.max(1, candidate.length) < 0.02) text = candidate;
      }
      if (!text) return { ok: false, reason: `暂不支持直接解析 ${ext || '二进制'} 文件正文` };
    }
    if (!text) return { ok: false, reason: '文件内容为空' };
    const truncated = text.length > MAX_CHARS_PER_FILE;
    return {
      ok: true,
      text: truncated ? `${text.slice(0, MAX_CHARS_PER_FILE)}\n…（正文过长，已截取前 ${MAX_CHARS_PER_FILE} 字）` : text,
      truncated,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, reason: '文件不存在' };
    return { ok: false, reason: `读取文件失败：${err?.message || '未知错误'}` };
  }
}

export function resolveMediaFilePath(rawUrl, mediaDir) {
  if (!rawUrl || !mediaDir) return '';
  let u = String(rawUrl).trim();
  if (/^https?:\/\//i.test(u)) {
    try { u = new URL(u).pathname; } catch { return ''; }
  } else {
    u = u.split('?')[0];
  }
  if (!u.startsWith('/media/')) return '';
  const base = path.basename(decodeURIComponent(u.slice('/media/'.length)));
  if (!base || base === '.' || base === '..') return '';
  return path.join(mediaDir, base);
}

/**
 * Extract readable text blocks for all `kind === 'file'` attachments so text & multimodal API Bots
 * can actually read dragged/uploaded PDF, DOCX, XLSX, TXT, MD, CSV, JSON, and source files.
 */
export async function buildAttachmentFilesPromptBlock(attachments, mediaDir) {
  const files = (Array.isArray(attachments) ? attachments : []).filter((a) => a && a.url && a.kind === 'file');
  if (!files.length) return '';
  const sections = [];
  let totalChars = 0;
  for (let i = 0; i < files.length; i += 1) {
    const item = files[i];
    const label = String(item.name || path.basename(String(item.url).split('?')[0]) || `附件${i + 1}`).slice(0, 140);
    const diskPath = resolveMediaFilePath(item.url, mediaDir);
    if (totalChars >= MAX_TOTAL_CHARS) {
      sections.push(`--- 文件 ${i + 1}：${label} ---\n（前面附件已占满上下文配额，本文件正文省略）`);
      continue;
    }
    const res = await extractFileTextFromDisk(diskPath, label);
    if (res.ok && res.text) {
      const budgetLeft = Math.max(0, MAX_TOTAL_CHARS - totalChars);
      const body = res.text.length > budgetLeft ? `${res.text.slice(0, budgetLeft)}\n…（已截断）` : res.text;
      totalChars += body.length;
      sections.push(`--- 文件 ${i + 1}：${label} ---\n${body}`);
    } else {
      sections.push(`--- 文件 ${i + 1}：${label} ---\n（${res.reason || '无法自动读取该文件内容'}）`);
    }
  }
  return sections.join('\n\n');
}
