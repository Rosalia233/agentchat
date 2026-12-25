/**
 * 润色对话记录（2026-12-18）
 *
 * 把每次「提示词润色」的输入与输出追加保存到本机文件，方便之后分析模型在多轮对话里的表现。
 *
 * 设计要点：
 *   - 一个用户一个文件：`<dataDir>/comfy-studio/polisher-log-<用户ID>.jsonl`，每轮一行 JSON。
 *   - 成功和失败的轮次都记录（失败时 error 字段有内容）。
 *   - 记录失败绝不影响润色本身：任何异常都吞掉，只写一行 warn 日志。
 *   - 自动清理：只保留最近 POLISHER_LOG_RETENTION_DAYS 天的记录；超过上限的行在追加时顺带删除。
 *   - 不保存任何密钥；单条文本过长时截断，避免文件被异常输入撑大。
 *
 * 接入方式（在 studio-manager.js 调用 promptPolisher.polishPrompt 的地方）：
 *   const turn = beginPolisherLogTurn({ dataDir, ownerId, workflow: wf, input });
 *   try {
 *     const polishRes = await promptPolisher.polishPrompt({ ... });
 *     turn.success(polishRes, { historyCount: ... });
 *     ...
 *   } catch (err) {
 *     turn.failure(err);
 *     throw err;
 *   }
 */
import fs from 'node:fs';
import path from 'node:path';

const RETENTION_DAYS = 90;
const MAX_FIELD_CHARS = 20000; // 单个文本字段的最大长度
const MAX_SAFE_USER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function clip(value, max = MAX_FIELD_CHARS) {
  const s = typeof value === 'string' ? value : (value == null ? '' : JSON.stringify(value));
  return s.length > max ? `${s.slice(0, max)}…[截断，原长 ${s.length}]` : s;
}

/** 文件路径。用户 ID 只允许安全字符，避免路径穿越。 */
export function polisherLogFilePath(dataDir, ownerId) {
  const dir = String(dataDir || '').trim();
  const id = String(ownerId || 'owner');
  const safe = MAX_SAFE_USER_ID_RE.test(id) ? id : 'owner';
  return path.join(dir, 'comfy-studio', `polisher-log-${safe}.jsonl`);
}

/** 把一行写进文件（同步追加；每轮只有一行，体积极小，不会阻塞）。 */
function appendLine(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/** 删除超过保留期的行。读取失败时什么都不做（文件损坏也不影响追加）。 */
export function prunePolisherLog(file, now = Date.now()) {
  try {
    if (!fs.existsSync(file)) return { removed: 0, kept: 0 };
    const cutoff = now - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const kept = [];
    let removed = 0;
    for (const l of lines) {
      let ts = 0;
      try { ts = Number(JSON.parse(l).ts) || 0; } catch { /* 坏行直接丢弃 */ removed += 1; continue; }
      if (ts >= cutoff) kept.push(l);
      else removed += 1;
    }
    // 只有确实有需要删除的行时才重写文件（先写临时文件再改名）。
    if (removed === 0) return { removed: 0, kept: kept.length };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return { removed, kept: kept.length };
  } catch {
    return { removed: 0, kept: 0 };
  }
}

/**
 * 开始记录一轮润色。返回的对象带 success() / failure()，在润色结束（成功或抛错）时各调用一次。
 * 只有调用 success() 或 failure() 才会真正写入，所以中途中断的轮次不会被记录成「成功」。
 */
export function beginPolisherLogTurn({ dataDir, ownerId, workflow = null, input = {} } = {}) {
  const file = polisherLogFilePath(dataDir, ownerId);
  const startedAt = Date.now();
  const base = {
    ts: startedAt,
    ownerId: String(ownerId || ''),
    workflowId: String(workflow?.id || input?.workflowId || ''),
    workflowName: clip(workflow?.name || '', 200),
    user: clip(input?.prompt || ''),
    // 当时随请求带上的历史条数（前端最多带最近 6 条）
    historyCount: Array.isArray(input?.history) ? input.history.length : 0,
    device: clip(input?.device || '', 20),
    useCurrentPositive: input?.useCurrentPositive === true,
    overwriteNegative: input?.overwriteNegative === true,
  };
  let done = false;
  const write = (extra) => {
    if (done) return;
    done = true;
    try {
      appendLine(file, { ...base, ...extra, elapsedMs: Date.now() - startedAt });
      prunePolisherLog(file, startedAt);
    } catch (err) {
      try { console.warn(`[comfy-studio] 润色对话记录失败：${err?.message || err}`); } catch { /* 静默 */ }
    }
  };
  return {
    file,
    success: (res = {}, extra = {}) => write({
      ok: true,
      positive: clip(res.positive || ''),
      negative: clip(res.negative || ''),
      // 这里是「润色给出的负面词」，和最终写进工作流的负面词可能不同（后者还会与已有负面词合并）
      modelUsed: clip(res.modelUsed || '', 200),
      deviceUsed: clip(res.device || '', 20),
      modelElapsedMs: Number(res.elapsedMs) || 0,
      ...extra,
    }),
    failure: (err) => write({ ok: false, error: clip(err?.message || String(err), 2000) }),
  };
}
