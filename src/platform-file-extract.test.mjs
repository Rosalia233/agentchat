import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  extractFileTextFromDisk,
  resolveMediaFilePath,
  buildAttachmentFilesPromptBlock,
} from './platform-file-extract.js';

/** Build a tiny valid ZIP archive in memory (stored or deflate) to test DOCX/XLSX extraction. */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data, deflate = true } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const compBuf = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += 30 + nameBuf.length + compBuf.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extracts UTF-8 text, DOCX XML, and FlateDecode PDF streams cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pfe-test-'));
  try {
    // 1. Plain UTF-8 markdown
    const mdFile = path.join(tmp, 'spec.md');
    fs.writeFileSync(mdFile, '# 产品规格说明书\n- 含量：99.8%\n- 包装：25kg/桶\n', 'utf8');
    const rMd = await extractFileTextFromDisk(mdFile, 'spec.md');
    assert.equal(rMd.ok, true);
    assert.match(rMd.text, /产品规格说明书/);
    assert.match(rMd.text, /99\.8%/);

    // 2. DOCX (ZIP + word/document.xml)
    const docxFile = path.join(tmp, 'product.docx');
    const docxBuf = buildZip([{
      name: 'word/document.xml',
      data: '<w:document><w:body><w:p><w:r><w:t>英文模板 &amp; 产品卖点</w:t></w:r></w:p><w:p><w:r><w:t>GMP 认证</w:t></w:r></w:p></w:body></w:document>',
    }]);
    fs.writeFileSync(docxFile, docxBuf);
    const rDocx = await extractFileTextFromDisk(docxFile, 'product.docx');
    assert.equal(rDocx.ok, true);
    assert.match(rDocx.text, /英文模板 & 产品卖点/);
    assert.match(rDocx.text, /GMP 认证/);

    // 3. Minimal PDF with FlateDecode stream
    const pdfFile = path.join(tmp, 'spec.pdf');
    const contentStream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Product Spec v2.0 - Purity 99.9%) Tj ET', 'latin1'));
    const pdfBuf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj << /Length ' + contentStream.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
      contentStream,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    fs.writeFileSync(pdfFile, pdfBuf);
    const rPdf = await extractFileTextFromDisk(pdfFile, 'spec.pdf');
    assert.equal(rPdf.ok, true);
    assert.match(rPdf.text, /Product Spec v2\.0/);

    // 4. Image-only PDF returns graceful explanation instead of crashing
    const emptyPdf = path.join(tmp, 'scan.pdf');
    fs.writeFileSync(emptyPdf, '%PDF-1.4\n%%EOF\n', 'latin1');
    const rScan = await extractFileTextFromDisk(emptyPdf, 'scan.pdf');
    assert.equal(rScan.ok, false);
    assert.match(rScan.reason, /扫描|提取/);

    // 5. buildAttachmentFilesPromptBlock resolves /media/ safely and skips images
    const block = await buildAttachmentFilesPromptBlock([
      { kind: 'image', url: '/media/photo.png', name: 'photo.png' },
      { kind: 'file', url: 'https://agent-chat.top/media/product.docx?v=1', name: '产品规格.docx' },
      { kind: 'file', url: '/media/../../etc/passwd', name: 'passwd' },
    ], tmp);
    assert.match(block, /产品规格\.docx/);
    assert.match(block, /GMP 认证/);
    assert.equal(block.includes('photo.png'), false);
    assert.equal(resolveMediaFilePath('/media/../../etc/passwd', tmp), path.join(tmp, 'passwd'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
