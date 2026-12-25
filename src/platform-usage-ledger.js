/**
 * AgentChat 3.0 用量账本模块（src/platform-usage-ledger.js）
 *
 * - 只追加写入本机 `<dataDir>/usage-ledger/YYYY-MM.jsonl`
 * - 严格字段白名单：绝不落盘提示词、模型输出或本地文件路径
 * - 额度快照按 vendor 节流（默认每 10 分钟最多 1 条）
 * - 支持 180 天按月过期清理、首次启动 14 天本地 CLI 日志回填，以及中继脱敏摘要构建
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vendorForKind } from './platform-collab-usage.js';

const DAY_MS = 24 * 3600 * 1000;
const MONTH_FILE_RE = /^(\d{4})-(\d{2})\.jsonl$/;

export function normalizeLedgerVendor(kind = '', model = '', explicitVendor = '') {
  const exp = String(explicitVendor || '').trim().toLowerCase();
  if (exp === 'claude' || exp === 'codex' || exp === 'deepseek' || exp === 'gemini') return exp;
  if (exp === 'antigravity') return 'gemini';

  const mapped = String(vendorForKind(kind) || '').trim().toLowerCase();
  if (mapped === 'claude' || mapped === 'codex' || mapped === 'deepseek') return mapped;
  if (mapped === 'antigravity') return 'gemini';

  const hint = `${String(kind || '')} ${String(model || '')}`.toLowerCase();
  if (/claude|sonnet|opus|haiku/.test(hint)) return 'claude';
  if (/codex|\bgpt\b|gpt-|\bo[134](?:-|$)/.test(hint)) return 'codex';
  if (/deepseek/.test(hint)) return 'deepseek';
  if (/gemini|antigravity|\bagy\b/.test(hint)) return 'gemini';
  if (mapped) return mapped;
  const cleanKind = String(kind || '').trim().toLowerCase();
  return cleanKind === 'apibot' || cleanKind === 'http-openai' ? 'other' : (cleanKind || 'other');
}

function localDayKey(ts) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localDayLabel(dayKey) {
  const parts = String(dayKey || '').split('-');
  return parts.length === 3 ? `${parts[1]}/${parts[2]}` : dayKey;
}

function localHourMinuteLabel(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function monthKeyOf(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function parseRangeDays(range = '7d') {
  const m = String(range || '7d').trim().match(/^(\d+)d$/i);
  const days = m ? Number(m[1]) : 7;
  if (!Number.isFinite(days) || days < 1) return 7;
  return Math.min(180, Math.round(days));
}
export { parseRangeDays, localDayKey, localDayLabel };

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n * 10) / 10)) : null;
}

// #5（12-07）：工作流归属。旧账没有 studioScope，一律按 self 兼容（旧账都记在本机自己的协作室里）。
export const USAGE_SCOPES = ['self', 'friend', 'group'];
export function usageScopeOf(row) {
  const s = String(row?.studioScope || '');
  return USAGE_SCOPES.includes(s) ? s : 'self';
}
// 「对方」：好友工作室看宿主；自己工作室里好友触发的看发起人。
export function usagePartyOf(row) {
  if (usageScopeOf(row) === 'self') return null;
  const ownerId = String(row?.studioOwnerId || '');
  const initiatorId = String(row?.initiatorId || '');
  const selfOwned = row?.studioSelfOwned === true;
  const id = selfOwned ? (initiatorId || ownerId) : (ownerId || initiatorId);
  const name = selfOwned ? (row?.initiatorName || row?.studioOwnerName || id) : (row?.studioOwnerName || id);
  return id ? { id, name: String(name || id) } : null;
}
/** scope: self（默认）| all | friend（好友 + 协作组）| owner（配合 owner=<id 或名称>） */
export function matchUsageScope(row, scope = 'self', owner = '') {
  const sc = String(scope || 'self');
  if (sc === 'all') return true;
  const rs = usageScopeOf(row);
  if (sc === 'self') return rs === 'self';
  if (sc === 'friend') return rs !== 'self';
  if (sc === 'owner') {
    const party = usagePartyOf(row);
    const key = String(owner || '').trim();
    return Boolean(party && key && (party.id === key || party.name === key));
  }
  return rs === 'self';
}
function normalizeScopeArg(scope) {
  return ['self', 'all', 'friend', 'owner'].includes(String(scope || '')) ? String(scope) : 'self';
}

function readTailLines(filePath, maxBytes = 1024 * 1024) {
  const st = fs.statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  if (len <= 0) return [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, read).toString('utf8').split(/\r?\n/);
  } finally {
    fs.closeSync(fd);
  }
}

function listRecentJsonl(rootDir, { maxDepth = 4, limit = 100, cutoffMs = 0 } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (cutoffMs > 0 && st.mtimeMs < cutoffMs) continue;
          out.push({ full, mtimeMs: st.mtimeMs });
        } catch { /* ignore */ }
      }
    }
  };
  walk(rootDir, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, limit);
}

/**
 * 严格白名单脱敏：构建/校验用于中继与副指挥/手机端的用量摘要。
 * 绝不透出 roomId、房间名、模型参数、提示词、输出或单次调用明细。
 */
export function sanitizeRelayUsageSummary(summary, { nowMs = Date.now() } = {}) {
  const raw = summary && typeof summary === 'object' ? summary : {};
  const asOf = Math.max(0, Number(raw.asOf) || 0);
  const k = raw.kpis && typeof raw.kpis === 'object' ? raw.kpis : {};
  const rangeStr = ['7d', '14d', '30d'].includes(String(raw.range || '')) ? String(raw.range) : '14d';

  const dailyByTool = (Array.isArray(raw.dailyByTool) ? raw.dailyByTool : [])
    .slice(-90)
    .map((row) => ({
      date: String(row?.date || '').slice(0, 16),
      label: String(row?.label || localDayLabel(row?.date)).slice(0, 16),
      claude: Math.max(0, Math.round(Number(row?.claude) || 0)),
      codex: Math.max(0, Math.round(Number(row?.codex) || 0)),
      deepseek: Math.max(0, Math.round(Number(row?.deepseek) || 0)),
      gemini: Math.max(0, Math.round(Number(row?.gemini) || 0)),
      other: Math.max(0, Math.round(Number(row?.other) || 0)),
      calls: Math.max(0, Math.round(Number(row?.calls) || 0)),
      totalTokens: Math.max(0, Math.round(Number(row?.totalTokens) || 0)),
    }))
    .filter((row) => row.date);

  const quotaCurve = (Array.isArray(raw.quotaCurve) ? raw.quotaCurve : [])
    .slice(-168)
    .map((pt) => ({
      at: Math.max(0, Number(pt?.at) || 0),
      label: String(pt?.label || '').slice(0, 24),
      vendor: String(pt?.vendor || 'codex').slice(0, 24),
      weekRemaining: numOrNull(pt?.weekRemaining),
      window5hRemaining: numOrNull(pt?.window5hRemaining),
    }))
    .filter((pt) => pt.at > 0);

  const memberRanking = (Array.isArray(raw.memberRanking) ? raw.memberRanking : [])
    .slice(0, 20)
    .map((m) => ({
      role: String(m?.role || 'worker').slice(0, 48),
      calls: Math.max(0, Math.round(Number(m?.calls) || 0)),
      totalTokens: Math.max(0, Math.round(Number(m?.totalTokens) || 0)),
    }));

  const stale = asOf <= 0 || (nowMs - asOf) > 30 * 60 * 1000;

  return {
    view: 'relay-summary',
    range: rangeStr,
    asOf,
    stale,
    kpis: {
      codex5hRemaining: numOrNull(k.codex5hRemaining),
      codexWeekRemaining: numOrNull(k.codexWeekRemaining),
      todayCalls: Math.max(0, Math.round(Number(k.todayCalls) || 0)),
      weekRuns: Math.max(0, Math.round(Number(k.weekRuns) || 0)),
    },
    dailyByTool,
    quotaCurve,
    memberRanking,
  };
}

export function createUsageLedgerStore({
  dataDir,
  homeDir = os.homedir(),
  retentionDays = 180,
  quotaThrottleMs = 10 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  const baseDir = dataDir ? path.resolve(String(dataDir)) : path.join(os.tmpdir(), 'agentchat-usage');
  const ledgerDir = path.join(baseDir, 'usage-ledger');
  const backfillMarkerFile = path.join(ledgerDir, '.backfilled-v1');
  const roomBackfillMarkerFile = path.join(ledgerDir, '.backfilled-rooms-v1');
  const lastQuotaByVendor = new Map(); // vendor -> ts
  const recordedRunIds = new Set();
  let lastPruneAt = 0;

  function ensureDir() {
    fs.mkdirSync(ledgerDir, { recursive: true });
  }

  function appendLine(record) {
    ensureDir();
    const mKey = monthKeyOf(record.at);
    const file = path.join(ledgerDir, `${mKey}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    const curNow = now();
    if (curNow - lastPruneAt > 12 * 3600 * 1000) {
      lastPruneAt = curNow;
      pruneExpiredMonths();
    }
  }

  function listMonthFiles() {
    if (!fs.existsSync(ledgerDir)) return [];
    const out = [];
    for (const ent of fs.readdirSync(ledgerDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const m = MONTH_FILE_RE.exec(ent.name);
      if (!m) continue;
      const year = Number(m[1]);
      const month = Number(m[2]); // 1..12
      const startMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
      const endMs = Date.UTC(year, month, 1, 0, 0, 0, 0) - 1;
      out.push({ name: ent.name, full: path.join(ledgerDir, ent.name), startMs, endMs });
    }
    out.sort((a, b) => a.startMs - b.startMs);
    return out;
  }

  function readEntries(fromMs = 0, toMs = Number.MAX_SAFE_INTEGER) {
    const files = listMonthFiles();
    const out = [];
    for (const f of files) {
      if (f.endMs < fromMs || f.startMs > toMs) continue;
      let raw = '';
      try { raw = fs.readFileSync(f.full, 'utf8'); } catch { continue; }
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!parsed || typeof parsed !== 'object') continue;
        const ts = Number(parsed.at) || 0;
        if (ts < fromMs || ts > toMs) continue;
        out.push(parsed);
      }
    }
    return out;
  }

  function seedLastQuotaTimestamps() {
    const recent = readEntries(Math.max(0, now() - 24 * 3600 * 1000), Number.MAX_SAFE_INTEGER);
    for (const row of recent) {
      if (row.type === 'quota' && row.vendor) {
        const prev = lastQuotaByVendor.get(row.vendor) || 0;
        if (row.at > prev) lastQuotaByVendor.set(row.vendor, row.at);
      }
    }
  }

  function pruneExpiredMonths() {
    if (!fs.existsSync(ledgerDir)) return { removed: [] };
    const cutoffMs = now() - Math.max(1, Number(retentionDays) || 180) * DAY_MS;
    const removed = [];
    for (const f of listMonthFiles()) {
      if (f.endMs < cutoffMs) {
        try {
          fs.unlinkSync(f.full);
          removed.push(f.name);
        } catch { /* ignore */ }
      }
    }
    return { removed };
  }

  // 启动时初始化最近额度时间戳与过期月文件清理
  try {
    seedLastQuotaTimestamps();
    pruneExpiredMonths();
    lastPruneAt = now();
  } catch { /* ignore init IO errors */ }

  function normalizeLedgerCalls(rawCalls, failedCalls = 0) {
    const failed = Math.max(0, Math.round(Number(failedCalls) || 0));
    const n = Number(rawCalls);
    if (Number.isFinite(n) && n >= 0) {
      return failed > 0 ? Math.round(n) : Math.max(1, Math.round(n));
    }
    return failed > 0 ? 0 : 1;
  }

  function sanitizeCallEntry(raw = {}) {
    const ts = Number(raw.at) || now();
    const promptTokens = Math.max(0, Math.round(Number(raw.promptTokens) || 0));
    const cacheReadTokens = Math.max(0, Math.round(Number(raw.cacheReadTokens) || 0));
    const completionTokens = Math.max(0, Math.round(Number(raw.completionTokens) || 0));
    const thinkingTokens = Math.max(0, Math.round(Number(raw.thinkingTokens) || 0));
    const netTokens = promptTokens + completionTokens;
    const grossTokens = Math.max(netTokens + cacheReadTokens, Math.round(Number(raw.grossTokens) || 0));
    const kind = String(raw.kind || '').trim().slice(0, 64);
    const model = String(raw.model || '').trim().slice(0, 128);
    const vendor = normalizeLedgerVendor(kind, model, raw.vendor);
    const failedCalls = Math.max(0, Math.round(Number(raw.failedCalls) || 0));
    const calls = normalizeLedgerCalls(raw.calls, failedCalls);
    const attemptedCalls = Math.max(calls + failedCalls, Math.round(Number(raw.attemptedCalls) || 0));
    const rec = {
      type: 'call',
      at: ts,
      roomId: String(raw.roomId || '').trim().slice(0, 80),
      memberRole: String(raw.memberRole || raw.role || 'worker').trim().slice(0, 64) || 'worker',
      kind,
      vendor,
      model,
      promptTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      completionTokens,
      ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
      ...(grossTokens > netTokens ? { grossTokens } : {}),
      calls,
      ...(attemptedCalls > calls ? { attemptedCalls } : {}),
      ...(failedCalls > 0 ? { failedCalls } : {}),
      estimated: Boolean(raw.estimated),
      ...(raw.incomplete || (failedCalls > 0 && calls === 0) ? { incomplete: true } : {}),
      ...(raw.rawUsage && typeof raw.rawUsage === 'object' ? { rawUsage: raw.rawUsage } : {}),
      runId: String(raw.runId || '').trim().slice(0, 80),
    };
    if (raw.source) rec.source = String(raw.source).trim().slice(0, 32);
    // #5：只记 id 和显示名，不记房间名/提示词。缺省 self（兼容旧调用方）。
    rec.studioScope = USAGE_SCOPES.includes(String(raw.studioScope || '')) ? String(raw.studioScope) : 'self';
    const clip = (v, n) => String(v || '').trim().slice(0, n);
    if (raw.studioOwnerId) rec.studioOwnerId = clip(raw.studioOwnerId, 80);
    if (raw.studioOwnerName) rec.studioOwnerName = clip(raw.studioOwnerName, 60);
    if (raw.initiatorId) rec.initiatorId = clip(raw.initiatorId, 80);
    if (raw.initiatorName) rec.initiatorName = clip(raw.initiatorName, 60);
    if (raw.studioSelfOwned === true) rec.studioSelfOwned = true;
    return rec;
  }

  function recordCall(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const clean = sanitizeCallEntry(entry);
    appendLine(clean);
    return clean;
  }

  function recordRunUsage({ roomId = '', runId = '', byMember = [], at = now(), attribution = null } = {}) {
    if (runId) {
      if (recordedRunIds.has(runId)) return [];
      recordedRunIds.add(runId);
      if (recordedRunIds.size > 1000) {
        const oldest = recordedRunIds.values().next().value;
        if (oldest) recordedRunIds.delete(oldest);
      }
    }
    const written = [];
    for (const m of (Array.isArray(byMember) ? byMember : [])) {
      if (!m) continue;
      const failedCalls = Math.max(0, Math.round(Number(m.failedCalls) || 0));
      const calls = normalizeLedgerCalls(m.calls, failedCalls);
      const rec = recordCall({
        at,
        roomId,
        memberRole: m.role || m.memberRole || 'worker',
        kind: m.kind || '',
        vendor: m.vendor || '',
        model: m.model || '',
        promptTokens: m.promptTokens || 0,
        cacheReadTokens: m.cacheReadTokens || 0,
        completionTokens: m.completionTokens || 0,
        thinkingTokens: m.thinkingTokens || 0,
        grossTokens: m.grossTokens || ((m.promptTokens || 0) + (m.cacheReadTokens || 0) + (m.completionTokens || 0)),
        calls,
        attemptedCalls: Math.max(calls + failedCalls, Math.round(Number(m.attemptedCalls) || 0)),
        failedCalls,
        estimated: Boolean(m.estimated),
        incomplete: Boolean(m.incomplete || (failedCalls > 0 && calls === 0)),
        ...(m.rawUsage ? { rawUsage: m.rawUsage } : {}),
        runId,
        ...(attribution && typeof attribution === 'object' ? attribution : {}),
      });
      if (rec) written.push(rec);
    }
    return written;
  }

  function recordQuotaSnapshot(quotasData) {
    const vendors = Array.isArray(quotasData?.vendors) ? quotasData.vendors : [];
    const ts = Number(quotasData?.updatedAt) || now();
    const written = [];
    for (const v of vendors) {
      if (!v || !v.available) continue;
      const vendor = String(v.vendor || '').trim().toLowerCase();
      if (!vendor) continue;
      const window5hRemaining = numOrNull(v.window5h?.remainingPercent);
      const weekRemaining = numOrNull(v.overall?.remainingPercent);
      if (window5hRemaining === null && weekRemaining === null) continue;
      const prevAt = lastQuotaByVendor.get(vendor) || 0;
      if (prevAt > 0 && ts - prevAt < quotaThrottleMs) continue;
      lastQuotaByVendor.set(vendor, ts);
      const rec = {
        type: 'quota',
        at: ts,
        vendor,
        window5hRemaining,
        weekRemaining,
      };
      appendLine(rec);
      written.push(rec);
    }
    return written;
  }

  function backfillLocalLogs({ days = 14 } = {}) {
    try {
      if (fs.existsSync(backfillMarkerFile)) {
        return { skipped: true, reason: 'already-backfilled', count: 0 };
      }
      ensureDir();
      const cutoffMs = now() - Math.max(1, Number(days) || 14) * DAY_MS;
      const buckets = new Map(); // `${dayKey}|${vendor}|${model}` -> agg

      const addAgg = ({ ts, vendor, kind, model, promptTokens, completionTokens }) => {
        if (!Number.isFinite(ts) || ts < cutoffMs) return;
        const p = Math.max(0, Math.round(Number(promptTokens) || 0));
        const c = Math.max(0, Math.round(Number(completionTokens) || 0));
        if (p + c <= 0) return;
        const dayKey = localDayKey(ts);
        const key = `${dayKey}|${vendor}|${model || ''}`;
        let b = buckets.get(key);
        if (!b) {
          b = { dayKey, ts, vendor, kind, model: String(model || ''), promptTokens: 0, completionTokens: 0, calls: 0 };
          buckets.set(key, b);
        }
        if (ts > b.ts) b.ts = ts;
        b.promptTokens += p;
        b.completionTokens += c;
        b.calls += 1;
      };

      // Codex CLI sessions
      const codexRoot = path.join(homeDir, '.codex', 'sessions');
      for (const f of listRecentJsonl(codexRoot, { maxDepth: 5, limit: 80, cutoffMs })) {
        let lastTot = 0;
        let lastInp = 0;
        let lastOut = 0;
        let sessionModel = 'codex';
        for (const line of readTailLines(f.full, 512 * 1024)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj?.payload?.model) sessionModel = String(obj.payload.model);
          const tu = obj?.payload?.info?.last_token_usage || obj?.payload?.info?.total_token_usage || obj?.info?.total_token_usage;
          if (!tu || typeof tu !== 'object') continue;
          const ts = obj?.timestamp ? Date.parse(obj.timestamp) : f.mtimeMs;
          const inp = Number(tu.input_tokens) || 0;
          const out = Number(tu.output_tokens) || 0;
          const tot = Number(tu.total_tokens) || (inp + out);
          if (obj?.payload?.info?.last_token_usage) {
            addAgg({ ts, vendor: 'codex', kind: 'codex-cli', model: sessionModel, promptTokens: inp, completionTokens: out });
          } else if (tot > lastTot) {
            addAgg({ ts, vendor: 'codex', kind: 'codex-cli', model: sessionModel, promptTokens: Math.max(0, inp - lastInp), completionTokens: Math.max(0, out - lastOut) });
            lastTot = tot;
            lastInp = inp;
            lastOut = out;
          }
        }
      }

      // Claude Code sessions
      const claudeRoot = path.join(homeDir, '.claude', 'projects');
      for (const f of listRecentJsonl(claudeRoot, { maxDepth: 4, limit: 80, cutoffMs })) {
        for (const line of readTailLines(f.full, 512 * 1024)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          const u = obj?.message?.usage || obj?.usage;
          if (!u) continue;
          const ts = obj?.timestamp ? Date.parse(obj.timestamp) : f.mtimeMs;
          const p = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
          const c = Number(u.output_tokens) || 0;
          addAgg({ ts, vendor: 'claude', kind: 'claude-cli', model: obj?.message?.model || obj?.model || 'claude', promptTokens: p, completionTokens: c });
        }
      }

      let count = 0;
      for (const b of buckets.values()) {
        recordCall({
          at: b.ts,
          roomId: '',
          memberRole: 'worker',
          kind: b.kind,
          vendor: b.vendor,
          model: b.model,
          promptTokens: b.promptTokens,
          completionTokens: b.completionTokens,
          calls: b.calls,
          estimated: true,
          runId: `backfill:${b.dayKey}:${b.vendor}`,
          source: 'backfill',
        });
        count += 1;
      }
      fs.writeFileSync(backfillMarkerFile, JSON.stringify({ at: now(), days, count }), 'utf8');
      return { skipped: false, count };
    } catch {
      return { skipped: false, count: 0 };
    }
  }

  /**
   * 增量把历史协作室消息里的 usage-summary / agent.usage 补记进用量账本。
   * 幂等去重：已导入过的 message key 与已有同 runId / 同期同房间 live 记录不会重复写入。
   */
  function backfillCollabRooms(rooms = []) {
    try {
      const roomList = Array.isArray(rooms) ? rooms : [];
      if (!roomList.length) return { count: 0 };
      ensureDir();
      let imported = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(roomBackfillMarkerFile, 'utf8'));
        if (parsed && typeof parsed.imported === 'object' && parsed.imported) imported = parsed.imported;
      } catch { /* 首次运行没有标记文件 */ }

      const cutoffMs = now() - Math.max(1, Number(retentionDays) || 180) * DAY_MS;
      const existing = readEntries(cutoffMs, now() + 365 * DAY_MS).filter((e) => e && e.type === 'call');
      const existingRunIds = new Set(existing.map((e) => e.runId).filter(Boolean));
      const existingLiveByRoom = new Map();
      for (const e of existing) {
        if (!e.roomId || e.source === 'backfill') continue;
        if (!existingLiveByRoom.has(e.roomId)) existingLiveByRoom.set(e.roomId, []);
        existingLiveByRoom.get(e.roomId).push(e.at);
      }

      let count = 0;
      let dirtyMarker = false;
      for (const room of roomList) {
        if (!room || typeof room !== 'object' || !room.id) continue;
        const msgs = Array.isArray(room.messages) ? room.messages : [];
        if (!msgs.length) continue;

        const localOwner = String(room.ownerId || '');
        const studioOwnerId = String(room.hostUserId || room.ownerId || '');
        const selfOwned = !localOwner || !studioOwnerId || studioOwnerId === localOwner;
        const studioOwnerName = selfOwned ? '我' : String(room.hostName || studioOwnerId);

        const usageMsgs = msgs.filter((m) => m && m.type === 'usage-summary' && Array.isArray(m.usageSummary?.byMember) && m.usageSummary.byMember.length > 0);
        const candidates = usageMsgs.length
          ? usageMsgs
          : msgs.filter((m) => m && m.type === 'agent' && m.usage && typeof m.usage === 'object');

        for (const m of candidates) {
          const at = Number(m.at || m.createdAt || m.timestamp || m.usageSummary?.at) || 0;
          if (!Number.isFinite(at) || at < cutoffMs) continue;
          const msgKey = `${room.id}:${m.id || at}`;
          if (Object.prototype.hasOwnProperty.call(imported, msgKey)) continue;

          const stableRunId = String(m.runId || m.usageSummary?.runId || `roomMsg:${room.id}:${m.id || at}`);
          const roomLiveTimes = existingLiveByRoom.get(room.id) || [];
          const hasLiveNearby = existingRunIds.has(stableRunId) || roomLiveTimes.some((t) => Math.abs(t - at) <= 15000);
          if (hasLiveNearby) {
            imported[msgKey] = at;
            dirtyMarker = true;
            continue;
          }

          const by = m.triggeredBy || null;
          const initiatorId = String(by?.userId || studioOwnerId || localOwner || '');
          const selfInitiated = selfOwned && (!by || (initiatorId === localOwner && by.role !== 'co-commander'));
          const studioScope = selfOwned && selfInitiated ? 'self' : (room.groupId ? 'group' : 'friend');
          const initiatorName = String(by?.displayName || (selfInitiated ? '我' : initiatorId));

          const members = m.type === 'usage-summary'
            ? m.usageSummary.byMember
            : [{
                role: m.memberRole || m.role || 'worker',
                kind: m.kind || '',
                vendor: m.usage.vendor || '',
                model: m.model || m.usage.model || '',
                promptTokens: m.usage.promptTokens || 0,
                completionTokens: m.usage.completionTokens || 0,
                calls: normalizeLedgerCalls(m.usage.calls, m.usage.failedCalls),
                attemptedCalls: Number(m.usage.attemptedCalls) || 0,
                failedCalls: Number(m.usage.failedCalls) || 0,
                incomplete: Boolean(m.usage.incomplete),
                estimated: Boolean(m.usage.estimated),
              }];

          for (const bm of members) {
            if (!bm) continue;
            const failedCalls = Math.max(0, Math.round(Number(bm.failedCalls) || 0));
            const calls = normalizeLedgerCalls(bm.calls, failedCalls);
            recordCall({
              at,
              roomId: room.id,
              memberRole: bm.role || bm.memberRole || 'worker',
              kind: bm.kind || '',
              vendor: bm.vendor || '',
              model: bm.model || '',
              promptTokens: bm.promptTokens || 0,
              completionTokens: bm.completionTokens || 0,
              calls,
              attemptedCalls: Math.max(calls + failedCalls, Math.round(Number(bm.attemptedCalls) || 0)),
              failedCalls,
              incomplete: Boolean(bm.incomplete || (failedCalls > 0 && calls === 0)),
              estimated: Boolean(bm.estimated),
              runId: stableRunId,
              source: 'room-backfill',
              studioScope,
              studioOwnerId,
              studioOwnerName,
              initiatorId,
              initiatorName,
              studioSelfOwned: selfOwned,
            });
            count += 1;
          }
          existingRunIds.add(stableRunId);
          imported[msgKey] = at;
          dirtyMarker = true;
        }
      }

      if (dirtyMarker) {
        const tmp = `${roomBackfillMarkerFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ v: 1, updatedAt: now(), imported }), 'utf8');
        fs.renameSync(tmp, roomBackfillMarkerFile);
      }
      return { count };
    } catch {
      return { count: 0 };
    }
  }

  function queryLedger({ from, to, groupBy = 'day', scope = 'self', owner = '' } = {}) {
    const sc = normalizeScopeArg(scope);
    const endMs = Number.isFinite(Number(to)) && Number(to) > 0 ? Number(to) : now();
    const startMs = Number.isFinite(Number(from)) && Number(from) > 0 ? Number(from) : (endMs - 30 * DAY_MS);
    const entries = readEntries(startMs, endMs);
    const callEntries = entries.filter((e) => e.type === 'call' && matchUsageScope(e, sc, owner));
    const quotaSeries = entries.filter((e) => e.type === 'quota');

    const totals = { calls: 0, attemptedCalls: 0, failedCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const groups = new Map();
    const grp = ['day', 'tool', 'member', 'room', 'raw'].includes(String(groupBy || 'day')) ? String(groupBy || 'day') : 'day';

    for (const c of callEntries) {
      const failedCalls = Math.max(0, Math.round(Number(c.failedCalls) || 0));
      const calls = normalizeLedgerCalls(c.calls, failedCalls);
      const attemptedCalls = Math.max(calls + failedCalls, Math.round(Number(c.attemptedCalls) || 0));
      const pt = Number(c.promptTokens) || 0;
      const ct = Number(c.completionTokens) || 0;
      const tot = pt + ct;
      totals.calls += calls;
      totals.attemptedCalls += attemptedCalls;
      totals.failedCalls += failedCalls;
      totals.promptTokens += pt;
      totals.completionTokens += ct;
      totals.totalTokens += tot;
      if (grp === 'raw') continue;

      let key = '';
      if (grp === 'day') key = localDayKey(c.at);
      else if (grp === 'tool') key = c.vendor || 'other';
      else if (grp === 'member') key = c.memberRole || 'worker';
      else if (grp === 'room') key = c.roomId || '(未归属房间)';

      let agg = groups.get(key);
      if (!agg) {
        agg = { key, calls: 0, attemptedCalls: 0, failedCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        groups.set(key, agg);
      }
      agg.calls += calls;
      agg.attemptedCalls += attemptedCalls;
      agg.failedCalls += failedCalls;
      agg.promptTokens += pt;
      agg.completionTokens += ct;
      agg.totalTokens += tot;
    }

    const rows = grp === 'raw'
      ? callEntries
      : [...groups.values()].sort((a, b) => (grp === 'day' ? a.key.localeCompare(b.key) : b.calls - a.calls || b.totalTokens - a.totalTokens));

    return {
      view: 'owner-ledger',
      scope: sc,
      from: startMs,
      to: endMs,
      groupBy: grp,
      rows,
      totals,
      quotaSeries,
    };
  }

  function getSummary({ range = '7d', quotas = null, scope = 'self', owner = '' } = {}) {
    const sc = normalizeScopeArg(scope);
    const scopeTotals = { self: { calls: 0, totalTokens: 0 }, friend: { calls: 0, totalTokens: 0 }, group: { calls: 0, totalTokens: 0 } };
    const partyMap = new Map();
    const days = parseRangeDays(range);
    const nowMs = now();
    const todayStart = new Date(nowMs);
    todayStart.setHours(0, 0, 0, 0);
    const startMs = todayStart.getTime() - (days - 1) * DAY_MS;
    const weekStartMs = todayStart.getTime() - 6 * DAY_MS;

    const entries = readEntries(Math.min(startMs, weekStartMs), nowMs + 60000);
    const dayMap = new Map();
    for (let i = 0; i < days; i += 1) {
      const dk = localDayKey(startMs + i * DAY_MS);
      dayMap.set(dk, {
        date: dk,
        label: localDayLabel(dk),
        claude: 0,
        codex: 0,
        deepseek: 0,
        gemini: 0,
        other: 0,
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      });
    }

    const todayKey = localDayKey(nowMs);
    let todayCalls = 0;
    const weekRunSet = new Set();
    const memberMap = new Map();
    const roomMap = new Map();
    const quotaCurve = [];
    let latestCodexSnap = null;

    for (const row of entries) {
      if (row.type === 'quota') {
        if (row.at >= startMs && (row.vendor === 'codex' || !row.vendor)) {
          quotaCurve.push({
            at: row.at,
            label: localHourMinuteLabel(row.at),
            vendor: row.vendor || 'codex',
            weekRemaining: numOrNull(row.weekRemaining),
            window5hRemaining: numOrNull(row.window5hRemaining),
          });
        }
        if (row.vendor === 'codex' && (!latestCodexSnap || row.at >= latestCodexSnap.at)) {
          latestCodexSnap = row;
        }
        continue;
      }
      if (row.type !== 'call') continue;

      // 作用域分账：各作用域合计与「对方」清单在过滤前统计，界面才能列出所有可筛选的好友工作室。
      if (row.at >= startMs) {
        const rs = usageScopeOf(row);
        const c0 = normalizeLedgerCalls(row.calls, row.failedCalls);
        const t0 = (Number(row.promptTokens) || 0) + (Number(row.completionTokens) || 0);
        scopeTotals[rs].calls += c0;
        scopeTotals[rs].totalTokens += t0;
        const party = usagePartyOf(row);
        if (party) {
          let p = partyMap.get(party.id);
          if (!p) { p = { id: party.id, name: party.name, scope: rs, calls: 0, totalTokens: 0 }; partyMap.set(party.id, p); }
          p.calls += c0;
          p.totalTokens += t0;
        }
      }
      if (!matchUsageScope(row, sc, owner)) continue;

      const dk = localDayKey(row.at);
      const calls = normalizeLedgerCalls(row.calls, row.failedCalls);
      const pt = Number(row.promptTokens) || 0;
      const ct = Number(row.completionTokens) || 0;
      const tot = pt + ct;

      if (dk === todayKey) {
        todayCalls += calls;
      }
      if (row.at >= weekStartMs && row.runId && row.source !== 'backfill') {
        weekRunSet.add(row.runId);
      }

      const bucket = dayMap.get(dk);
      if (bucket) {
        const v = ['claude', 'codex', 'deepseek', 'gemini'].includes(row.vendor) ? row.vendor : 'other';
        bucket[v] += calls;
        bucket.calls += calls;
        bucket.promptTokens += pt;
        bucket.completionTokens += ct;
        bucket.totalTokens += tot;
      }

      if (row.at >= startMs) {
        const roleKey = row.memberRole || 'worker';
        let mAgg = memberMap.get(roleKey);
        if (!mAgg) {
          mAgg = { role: roleKey, calls: 0, totalTokens: 0 };
          memberMap.set(roleKey, mAgg);
        }
        mAgg.calls += calls;
        mAgg.totalTokens += tot;

        if (row.roomId) {
          let rAgg = roomMap.get(row.roomId);
          if (!rAgg) {
            rAgg = { roomId: row.roomId, calls: 0, totalTokens: 0, studioScope: usageScopeOf(row), studioOwnerName: row.studioOwnerName || '' };
            roomMap.set(row.roomId, rAgg);
          }
          rAgg.calls += calls;
          rAgg.totalTokens += tot;
        }
      }
    }

    // 结合实时额度快照（若比历史更新）
    const liveCodex = Array.isArray(quotas?.vendors)
      ? quotas.vendors.find((v) => v && v.vendor === 'codex' && v.available)
      : null;
    const codex5hRemaining = liveCodex?.window5h?.remainingPercent != null
      ? numOrNull(liveCodex.window5h.remainingPercent)
      : numOrNull(latestCodexSnap?.window5hRemaining);
    const codexWeekRemaining = liveCodex?.overall?.remainingPercent != null
      ? numOrNull(liveCodex.overall.remainingPercent)
      : numOrNull(latestCodexSnap?.weekRemaining);

    if (liveCodex && (codex5hRemaining !== null || codexWeekRemaining !== null)) {
      const liveAt = Number(quotas?.updatedAt) || nowMs;
      const lastPt = quotaCurve[quotaCurve.length - 1];
      if (!lastPt || liveAt - lastPt.at > 60 * 1000) {
        quotaCurve.push({
          at: liveAt,
          label: localHourMinuteLabel(liveAt),
          vendor: 'codex',
          weekRemaining: codexWeekRemaining,
          window5hRemaining: codex5hRemaining,
        });
      }
    }

    const memberRanking = [...memberMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens);
    const roomBreakdown = [...roomMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens);

    return {
      view: 'owner-ledger',
      scope: sc,
      owner: sc === 'owner' ? String(owner || '').slice(0, 80) : '',
      scopeTotals,
      parties: [...partyMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens).slice(0, 50),
      range: `${days}d`,
      asOf: nowMs,
      stale: false,
      kpis: {
        codex5hRemaining,
        codexWeekRemaining,
        todayCalls,
        weekRuns: weekRunSet.size,
      },
      dailyByTool: [...dayMap.values()],
      quotaCurve: quotaCurve.slice(-168),
      memberRanking,
      roomBreakdown,
    };
  }

  function buildRelaySummary({ range = '14d', quotas = null, scope = 'self' } = {}) {
    // 中继摘要只给 self / all 两档，不透出好友名字（白名单脱敏不变）。
    const ownerSummary = getSummary({ range, quotas, scope: scope === 'all' ? 'all' : 'self' });
    return sanitizeRelayUsageSummary(ownerSummary, { nowMs: now() });
  }

  return {
    ledgerDir,
    recordCall,
    recordRunUsage,
    recordQuotaSnapshot,
    pruneExpiredMonths,
    backfillLocalLogs,
    backfillCollabRooms,
    queryLedger,
    getSummary,
    buildRelaySummary,
  };
}
