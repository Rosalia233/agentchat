// memory-audit —— 记忆/知识库写入审计（09 包 memes.js 依赖，原本属于 08 包）
// ─────────────────────────────────────────────────────────────────────────────
// 09 包的 memes.js 里有一句 `import { logMemoryChange } from './memory-audit.js'`，
// 而本工程没有这个文件（它在 08-people-memory 那一包里）。这里按它的**用途与落盘约定**
// 补一个最小实现：追加 JSONL 到 data/memory/audit.jsonl，写失败绝不影响主流程。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const DIR = path.join(DATA_DIR, 'memory');
const FILE = path.join(DIR, 'audit.jsonl');
const MAX_LINES = 5000;

/**
 * 记一条记忆变更。
 * @param {{type:string, source?:string, text?:string, kind?:string, [k:string]:any}} entry
 */
export function logMemoryChange(entry = {}) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const line = JSON.stringify({
      at: Date.now(),
      type: String(entry.type || 'unknown'),
      source: String(entry.source || ''),
      kind: String(entry.kind || ''),
      text: String(entry.text || '').slice(0, 200)
    });
    fs.appendFileSync(FILE, line + '\n', 'utf8');
    // 防无限增长：行数超上限时保留最后 MAX_LINES 行（异步做，不拖慢调用方）
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
    if (lines.length > MAX_LINES) {
      fs.writeFileSync(FILE, lines.slice(-MAX_LINES).join('\n') + '\n', 'utf8');
    }
    return true;
  } catch {
    return false;   // 审计是旁路，失败不抛
  }
}

/** 读最近 N 条（面板/接口用）。 */
export function readMemoryAudit({ limit = 100 } = {}) {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-Math.max(1, limit)).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch { return []; }
}

export function auditStats() {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
    return { lines: lines.length, file: FILE };
  } catch { return { lines: 0, file: FILE }; }
}
