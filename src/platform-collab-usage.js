/**
 * Collab Studio 上下文统计、Token/额度消耗追踪与订阅额度快照（platform-collab-usage.js）
 *
 * 将 API 直连模型（按 input/output/total tokens 统计）与本机订阅 CLI 模型
 * （Codex / Antigravity / Claude Code / DeepSeek Harness，按额度与 5 小时窗口统计）
 * 统一封装为安全、零外部依赖的本地读数与聚合器。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const SUBSCRIPTION_KINDS = new Set([
  'codex-cli',
  'agy-cli',
  'claude-cli',
  'deepseek-cli',
  'workbuddy-cli',
  'qoder-cli',
  'zcode-cli',
]);
const KIND_TO_VENDOR = {
  'codex-cli': 'codex',
  'agy-cli': 'antigravity',
  'claude-cli': 'claude',
  'deepseek-cli': 'deepseek',
  'workbuddy-cli': 'workbuddy',
  'qoder-cli': 'qoder',
  'zcode-cli': 'zcode',
};

export function isSubscriptionKind(kind) {
  return SUBSCRIPTION_KINDS.has(String(kind || '').trim().toLowerCase());
}

export function vendorForKind(kind) {
  return KIND_TO_VENDOR[String(kind || '').trim().toLowerCase()] || '';
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(String(text), 'utf8') / 2.6);
}

export function formatCompactTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${Math.round(num / 100) / 10}K`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(Math.round(num));
}

function readTailUtf8(filePath, maxBytes = 512 * 1024) {
  const st = fs.statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  if (len <= 0) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function listRecentFiles(rootDir, { ext = '', maxDepth = 4, limit = 60, maxAgeMs = 0 } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const cutoff = maxAgeMs > 0 ? Date.now() - maxAgeMs : 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (ext && !ent.name.endsWith(ext)) continue;
        try {
          const st = fs.statSync(full);
          if (cutoff > 0 && st.mtimeMs < cutoff) continue;
          out.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* ignore */ }
      }
    }
  };
  walk(rootDir, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, limit);
}

export function computeRoomContextStats(room, discovered, resolveMemberContextWindowFn) {
  if (!room) {
    return {
      activeContextTokens: 0,
      totalRoomTokens: 0,
      blackboardTokens: 0,
      deliverableTokens: 0,
      allMessagesTokens: 0,
      recentChatTokens: 0,
      minMemberWindow: 0,
      maxMemberWindow: 0,
      messageCount: 0,
      members: [],
      usageTotals: { apiPromptTokens: 0, apiCompletionTokens: 0, apiTotalTokens: 0, subscriptionCalls: 0 },
    };
  }

  const bb = room.blackboard || {};
  const handoff = bb.handoff || null;
  const handoffText = String(handoff?.text || '');
  const blackboardTokens = estimateTokens(
    [bb.goal ? `核心目标：${bb.goal}` : '', bb.notes || '', handoffText ? handoffText : (bb.lastSummary || '')].filter(Boolean).join('\n\n')
  );
  const delContent = String(room.deliverable?.content || '');
  const deliverableTokens = estimateTokens(delContent);
  const delVersion = Number(room.deliverable?.version) || 0;
  const skipOldDeliverable = Boolean(handoff && delVersion <= (Number(handoff.fromVersion) || 0));
  const deliverableInjectedTokens = skipOldDeliverable ? 0 : Math.min(deliverableTokens, estimateTokens(delContent.slice(0, 1400)));

  const contentMsgs = (room.messages || []).filter((m) => m && m.type !== 'usage-summary');
  let allMessagesTokens = 0;
  for (const m of contentMsgs) {
    allMessagesTokens += estimateTokens(m.text || '');
  }

  let activePool = contentMsgs;
  if (handoff?.boundaryMsgId) {
    const idx = contentMsgs.findIndex((m) => m.id === handoff.boundaryMsgId);
    if (idx >= 0) activePool = contentMsgs.slice(idx + 1);
  }
  const recentSlice = activePool
    .slice(-6)
    .filter((m) => m.type === 'user' || m.type === 'agent')
    .map((m) => `[${m.senderName || ''}]: ${String(m.text || '').slice(0, 600)}`)
    .join('\n\n');
  const recentChatTokens = estimateTokens(recentSlice);

  const activeContextTokens = blackboardTokens + recentChatTokens + deliverableInjectedTokens;
  const totalRoomTokens = blackboardTokens + allMessagesTokens + deliverableTokens;

  const roomCap = Number(room.contextCapTokens) >= 4096 ? Math.round(Number(room.contextCapTokens)) : 0;
  const bots = discovered?.apiBots || [];
  const members = (room.members || [])
    .filter((m) => m.enabled !== false)
    .map((m) => {
      const apiBotObj = m.kind === 'apibot' ? bots.find((b) => b.id === m.botId) : null;
      const modelWin = typeof resolveMemberContextWindowFn === 'function'
        ? resolveMemberContextWindowFn(m, discovered, apiBotObj)
        : (Number(m.contextWindow) || 64000);
      const win = roomCap > 0 ? Math.min(modelWin, roomCap) : modelWin;
      const ratio = win > 0 ? Math.min(9.99, Math.round((activeContextTokens / win) * 1000) / 1000) : 0;
      return {
        id: m.id,
        name: m.name,
        role: m.role || 'worker',
        kind: m.kind || 'apibot',
        model: String(m.model || apiBotObj?.model || m.kind || '').trim(),
        billingType: isSubscriptionKind(m.kind) ? 'subscription' : 'api',
        contextWindow: win,
        modelContextWindow: modelWin,
        activeRatio: ratio,
      };
    });

  const nonBackup = members.filter((m) => m.role !== 'backup');
  const pool = nonBackup.length ? nonBackup : members;
  const windows = pool.map((m) => m.contextWindow).filter((w) => w > 0);
  const minMemberWindow = windows.length ? Math.min(...windows) : 0;
  const maxMemberWindow = windows.length ? Math.max(...windows) : 0;

  const ut = room.usageTotals || {};
  return {
    activeContextTokens,
    totalRoomTokens,
    blackboardTokens,
    deliverableTokens,
    allMessagesTokens,
    recentChatTokens,
    contextCapTokens: roomCap,
    handoffActive: Boolean(handoffText),
    minMemberWindow,
    maxMemberWindow,
    messageCount: contentMsgs.length,
    members,
    usageTotals: {
      apiPromptTokens: Number(ut.apiPromptTokens) || 0,
      apiCompletionTokens: Number(ut.apiCompletionTokens) || 0,
      apiTotalTokens: Number(ut.apiTotalTokens) || 0,
      subscriptionCalls: Number(ut.subscriptionCalls) || 0,
    },
  };
}

function readCodexActiveAccount(codexRoot) {
  const authPath = path.join(codexRoot, 'auth.json');
  try {
    if (!fs.existsSync(authPath)) return null;
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const idToken = String(raw?.tokens?.id_token || '');
    let email = '';
    let planType = '';
    const parts = idToken.split('.');
    if (parts.length >= 2) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        email = String(payload?.email || '').trim();
        planType = String(payload?.['https://api.openai.com/auth']?.chatgpt_plan_type || '').trim();
      } catch { /* ignore invalid jwt */ }
    }
    const lastRefresh = raw?.last_refresh ? Date.parse(raw.last_refresh) || 0 : 0;
    return { email, planType, lastRefresh };
  } catch {
    return null;
  }
}

export function readCodexQuotaSnapshot() {
  const codexRoot = path.join(os.homedir(), '.codex');
  const sessRoot = path.join(codexRoot, 'sessions');
  const installed = fs.existsSync(codexRoot);
  const activeAcct = installed ? readCodexActiveAccount(codexRoot) : null;
  const emailSuffix = activeAcct?.email ? ` (${activeAcct.email})` : '';
  const acctPlanCap = activeAcct?.planType
    ? `ChatGPT ${activeAcct.planType.charAt(0).toUpperCase() + activeAcct.planType.slice(1)}`
    : '';
  const base = {
    vendor: 'codex',
    kind: 'codex-cli',
    brand: 'gpt',
    title: 'OpenAI Codex',
    planLabel: installed ? `${acctPlanCap || 'Codex 订阅'}${emailSuffix}` : '未检测到 ~/.codex',
    installed,
    available: false,
    updatedAt: activeAcct?.lastRefresh || 0,
    window5h: { supported: true, mode: 'official-percent', usedPercent: null, remainingPercent: null, windowMinutes: 300, resetsAt: 0, resetPassed: false },
    overall: { label: '7 天周期额度', usedPercent: null, remainingPercent: null, windowMinutes: 10080, resetsAt: 0, resetPassed: false },
    credits: null,
    latestSessionTokens: null,
    note: '',
  };
  if (!fs.existsSync(sessRoot)) {
    base.note = installed ? '尚无 Codex 会话日志，调用一次后自动读取 5h/7d 额度' : '本机尚未登录 Codex CLI';
    return base;
  }

  const files = listRecentFiles(sessRoot, { ext: '.jsonl', maxDepth: 4, limit: 8 });
  for (const f of files) {
    for (const chunkBytes of [512 * 1024, 1536 * 1024]) {
      let tail = '';
      try {
        tail = readTailUtf8(f.full, chunkBytes);
      } catch {
        continue;
      }
      const lines = tail.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.includes('rate_limits')) continue;
        try {
          const obj = JSON.parse(line);
          const rl = obj?.payload?.rate_limits || obj?.rate_limits;
          if (!rl || (!rl.primary && !rl.secondary)) continue;
          const now = Date.now();
          const planType = String(rl.plan_type || activeAcct?.planType || '').trim();
          const pUsed = Number(rl.primary?.used_percent);
          const pReset = Number(rl.primary?.resets_at) ? Number(rl.primary.resets_at) * 1000 : 0;
          const pPassed = pReset > 0 && pReset <= now;
          const sUsed = Number(rl.secondary?.used_percent);
          const sReset = Number(rl.secondary?.resets_at) ? Number(rl.secondary.resets_at) * 1000 : 0;
          const sPassed = sReset > 0 && sReset <= now;
          const tokInfo = obj?.payload?.info?.total_token_usage || null;
          return {
            ...base,
            available: true,
            planLabel: `${planType ? `ChatGPT ${planType.charAt(0).toUpperCase() + planType.slice(1)}` : 'ChatGPT 订阅'}${emailSuffix}`,
            updatedAt: f.mtimeMs,
            window5h: {
              supported: true,
              mode: 'official-percent',
              usedPercent: Number.isFinite(pUsed) ? Math.round(pUsed * 10) / 10 : null,
              remainingPercent: Number.isFinite(pUsed) ? Math.max(0, Math.round((100 - pUsed) * 10) / 10) : null,
              windowMinutes: Number(rl.primary?.window_minutes) || 300,
              resetsAt: pReset,
              resetPassed: pPassed,
            },
            overall: {
              label: `${Math.round((Number(rl.secondary?.window_minutes) || 10080) / 1440)} 天周期额度`,
              usedPercent: Number.isFinite(sUsed) ? Math.round(sUsed * 10) / 10 : null,
              remainingPercent: Number.isFinite(sUsed) ? Math.max(0, Math.round((100 - sUsed) * 10) / 10) : null,
              windowMinutes: Number(rl.secondary?.window_minutes) || 10080,
              resetsAt: sReset,
              resetPassed: sPassed,
            },
            credits: rl.credits || null,
            latestSessionTokens: tokInfo
              ? {
                  input: Number(tokInfo.input_tokens) || 0,
                  cached: Number(tokInfo.cached_input_tokens) || 0,
                  output: Number(tokInfo.output_tokens) || 0,
                  total: Number(tokInfo.total_tokens) || 0,
                }
              : null,
            note: pPassed ? '5 小时重置时间已到，下次调用后刷新最新周期占比' : '来自本机 Codex 会话实时 rate_limits 回执',
          };
        } catch { /* ignore truncated line */ }
      }
      if (f.size <= chunkBytes) break;
    }
  }

  base.note = '近期 Codex 会话中未包含 rate_limits 记录';
  return base;
}

function detectActiveAgyCliAccount() {
  const cliRoot = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const candidates = [];
  const mainLog = path.join(cliRoot, 'cli.log');
  if (fs.existsSync(mainLog)) {
    try {
      candidates.push({ full: mainLog, mtimeMs: fs.statSync(mainLog).mtimeMs });
    } catch { /* ignore */ }
  }
  const logDir = path.join(cliRoot, 'log');
  if (fs.existsSync(logDir)) {
    const rotated = listRecentFiles(logDir, { ext: '.log', maxDepth: 1, limit: 2 });
    candidates.push(...rotated.map((f) => ({ full: f.full, mtimeMs: f.mtimeMs })));
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const re = /applyAuthResult:\s*email=([^\s,]+)(?:,\s*authMethod=([^\s,]+))?/g;
  for (const c of candidates) {
    try {
      const tail = readTailUtf8(c.full, 256 * 1024);
      let match;
      let last = null;
      while ((match = re.exec(tail)) !== null) {
        last = { email: String(match[1] || '').trim(), authMethod: String(match[2] || '').trim(), detectedAt: c.mtimeMs };
      }
      if (last?.email) return last;
    } catch { /* ignore */ }
  }
  return null;
}

export function readAntigravityQuotaSnapshot(collabHistory = []) {
  const agyRoot = path.join(os.homedir(), '.gemini', 'antigravity');
  const agyCliRoot = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const v2Path = path.join(agyRoot, 'token_usage_archive_v2.json');
  const ledgersDir = path.join(agyRoot, 'account_ledgers');
  const installed = fs.existsSync(agyRoot) || fs.existsSync(agyCliRoot);
  const activeCli = detectActiveAgyCliAccount();
  const base = {
    vendor: 'antigravity',
    kind: 'agy-cli',
    brand: 'gemini',
    title: 'Antigravity / Gemini',
    planLabel: installed ? (activeCli?.email ? `Antigravity (${activeCli.email})` : 'Google AI 订阅') : '未检测到 ~/.gemini/antigravity',
    installed,
    available: false,
    updatedAt: activeCli?.detectedAt || 0,
    window5h: { supported: true, mode: 'rolling-ledger', calls: 0, tokens: 0, costUSD: 0, resetsAt: 0 },
    overall: { label: '月度 Prompt 额度', available: null, total: null, remainingPercent: null, flowAvailable: null, flowTotal: null },
    todayTokens: 0,
    note: '',
  };
  if (!installed) {
    base.note = '本机尚未安装或登录 Antigravity';
    return base;
  }

  let v2 = null;
  try {
    if (fs.existsSync(v2Path)) {
      v2 = JSON.parse(fs.readFileSync(v2Path, 'utf8'));
    }
  } catch { /* ignore */ }

  const ps = v2?.planStatus || null;
  const accountSwitched = Boolean(
    activeCli?.email && ps?.email && activeCli.email.toLowerCase() !== String(ps.email).trim().toLowerCase()
  );

  if (activeCli?.email) {
    base.available = true;
    base.planLabel = accountSwitched
      ? `Antigravity (${activeCli.email})`
      : [ps?.tierName || ps?.planName || 'Antigravity', `(${activeCli.email})`].filter(Boolean).join(' ');
    base.updatedAt = Math.max(base.updatedAt, activeCli.detectedAt || Date.now());
  }

  if (ps && !accountSwitched) {
    const pAvail = Number(ps.effectivePromptCredits?.available ?? ps.promptCredits?.available);
    const pMonthly = Number(ps.effectivePromptCredits?.monthly ?? ps.promptCredits?.monthly);
    const fAvail = Number(ps.effectiveFlowCredits?.available ?? ps.flowCredits?.available);
    const fMonthly = Number(ps.effectiveFlowCredits?.monthly ?? ps.flowCredits?.monthly);
    base.available = true;
    if (!activeCli?.email) {
      base.planLabel = [ps.tierName || ps.planName || 'Antigravity', ps.email ? `(${ps.email})` : ''].filter(Boolean).join(' ');
    }
    base.updatedAt = Math.max(base.updatedAt, ps.updatedAt ? Date.parse(ps.updatedAt) || Date.now() : Date.now());
    base.overall = {
      label: 'Prompt 剩余额度',
      available: Number.isFinite(pAvail) ? pAvail : null,
      total: Number.isFinite(pMonthly) ? pMonthly : null,
      remainingPercent: Number.isFinite(pAvail) && Number.isFinite(pMonthly) && pMonthly > 0
        ? Math.round((pAvail / pMonthly) * 1000) / 10
        : null,
      flowAvailable: Number.isFinite(fAvail) ? fAvail : null,
      flowTotal: Number.isFinite(fMonthly) ? fMonthly : null,
    };
  }

  // 今日用量统计（账号切换时不混入旧账号本地账本今日计数）
  if (!accountSwitched) {
    try {
      const todayKey = new Date().toISOString().slice(0, 10);
      let todayTotal = 0;
      for (const srcMap of Object.values(v2?.dailyMapBySource || {})) {
        if (srcMap && typeof srcMap === 'object' && srcMap[todayKey]?.total) {
          todayTotal += Number(srcMap[todayKey].total) || 0;
        }
      }
      base.todayTokens = todayTotal;
    } catch { /* ignore */ }
  }

  // 读取当前活跃账号的 5 小时滚动窗口账本（账号已切换时跳过旧账本）
  const cutoff5h = Date.now() - 5 * 3600 * 1000;
  if (!accountSwitched) {
    try {
      if (fs.existsSync(ledgersDir)) {
        const ledgerFiles = fs.readdirSync(ledgersDir)
          .filter((n) => n.startsWith('acct_') && n.endsWith('.json'))
          .map((n) => {
            const full = path.join(ledgersDir, n);
            const st = fs.statSync(full);
            return { n, full, mtimeMs: st.mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        let chosenStats = null;
        let newestCallTs = -1;
        for (const lf of ledgerFiles.slice(0, 4)) {
          try {
            const j = JSON.parse(fs.readFileSync(lf.full, 'utf8'));
            const calls = Object.values(j?.calls || {});
            let maxTs = 0;
            let calls5h = 0;
            let tokens5h = 0;
            let cost5h = 0;
            let oldest5h = 0;
            for (const c of calls) {
              const ts = Number(c.timestamp) || 0;
              if (ts > maxTs) maxTs = ts;
              if (ts >= cutoff5h) {
                calls5h += 1;
                tokens5h += Number(c.totalTokens) || 0;
                cost5h += Number(c.costUSD) || 0;
                if (!oldest5h || (ts > 0 && ts < oldest5h)) oldest5h = ts;
              }
            }
            if (maxTs > newestCallTs) {
              newestCallTs = maxTs;
              chosenStats = { calls5h, tokens5h, costUSD5h: Number(cost5h.toFixed(4)), oldest5h, updatedAt: lf.mtimeMs };
            }
          } catch { /* ignore */ }
        }
        if (chosenStats) {
          base.available = true;
          if (chosenStats.updatedAt > base.updatedAt) base.updatedAt = chosenStats.updatedAt;
          base.window5h = {
            supported: true,
            mode: 'rolling-ledger',
            calls: chosenStats.calls5h,
            tokens: chosenStats.tokens5h,
            costUSD: chosenStats.costUSD5h,
            resetsAt: chosenStats.oldest5h ? chosenStats.oldest5h + 5 * 3600 * 1000 : 0,
          };
        }
      }
    } catch { /* ignore */ }
  }

  // 若本地账本 5 小时内无记录或刚切换账号，则把协作室近 5 小时 agy-cli 实测消耗折算进来
  if (base.window5h.calls === 0 || accountSwitched) {
    let cliCalls5h = 0;
    let cliTokens5h = 0;
    let oldestCli5h = 0;
    let latestCli5h = 0;
    for (const h of collabHistory) {
      if (h?.kind === 'agy-cli' && (h.at || 0) >= cutoff5h) {
        cliCalls5h += 1;
        cliTokens5h += Number(h.totalTokens) || 0;
        if (h.at > latestCli5h) latestCli5h = h.at;
        if (!oldestCli5h || h.at < oldestCli5h) oldestCli5h = h.at;
      }
    }
    if (cliCalls5h > 0) {
      base.available = true;
      if (latestCli5h > base.updatedAt) base.updatedAt = latestCli5h;
      base.window5h = {
        supported: true,
        mode: 'rolling-ledger',
        calls: cliCalls5h,
        tokens: cliTokens5h,
        costUSD: 0,
        resetsAt: oldestCli5h ? oldestCli5h + 5 * 3600 * 1000 : 0,
      };
    }
  }

  if (accountSwitched) {
    base.note = `当前 CLI 活跃账号：${activeCli.email}（旧账本为 ${ps.email} 的历史缓存，已忽略避免误导）`;
  } else if (activeCli?.email && !ps) {
    base.note = `当前 CLI 活跃账号：${activeCli.email}（agy CLI 暂未返回剩余 Prompt 百分比，下方为近 5 小时本地统计）`;
  } else {
    base.note = base.available
      ? 'Prompt/Flow 来自主机订阅同步，5 小时滑窗按最近活跃账号账本统计'
      : '已发现 Antigravity 目录，等待账本同步';
  }
  return base;
}

export function readClaudeQuotaSnapshot(collabHistory = []) {
  const claudeRoot = path.join(os.homedir(), '.claude');
  const installed = fs.existsSync(claudeRoot);
  const cutoff5h = Date.now() - 5 * 3600 * 1000;
  let calls5h = 0;
  let tokens5h = 0;
  let oldest5h = 0;
  let latestAt = 0;

  if (installed) {
    const projRoot = path.join(claudeRoot, 'projects');
    const recent = listRecentFiles(projRoot, { ext: '.jsonl', maxDepth: 4, limit: 20, maxAgeMs: 5 * 3600 * 1000 });
    for (const f of recent) {
      if (f.mtimeMs > latestAt) latestAt = f.mtimeMs;
      if (!oldest5h || f.mtimeMs < oldest5h) oldest5h = f.mtimeMs;
      try {
        const tail = readTailUtf8(f.full, 256 * 1024);
        for (const line of tail.split(/\r?\n/)) {
          if (!line || !line.includes('"usage"')) continue;
          try {
            const obj = JSON.parse(line);
            const u = obj?.message?.usage || obj?.usage;
            if (!u) continue;
            const ts = obj?.timestamp ? Date.parse(obj.timestamp) : f.mtimeMs;
            if (ts && ts < cutoff5h) continue;
            calls5h += 1;
            tokens5h += (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  }

  for (const h of collabHistory) {
    if (h?.kind === 'claude-cli' && (h.at || 0) >= cutoff5h) {
      if (h.at > latestAt) latestAt = h.at;
      if (!oldest5h || h.at < oldest5h) oldest5h = h.at;
      // Only fold collab count when no local transcript tokens captured that step
      if (calls5h === 0) {
        calls5h += 1;
        tokens5h += Number(h.totalTokens) || 0;
      }
    }
  }

  return {
    vendor: 'claude',
    kind: 'claude-cli',
    brand: 'claude',
    title: 'Claude Code',
    planLabel: installed ? 'Claude 订阅 / CLI' : '本机未配置 ~/.claude',
    installed,
    available: installed && (calls5h > 0 || fs.existsSync(path.join(claudeRoot, '.credentials.json')) || fs.existsSync(path.join(claudeRoot, 'settings.json'))),
    updatedAt: latestAt,
    window5h: {
      supported: true,
      mode: 'rolling-local',
      calls: calls5h,
      tokens: tokens5h,
      resetsAt: oldest5h ? oldest5h + 5 * 3600 * 1000 : 0,
    },
    overall: {
      label: '订阅接口状态',
      statusText: installed ? (calls5h > 0 ? '活跃运行中' : '已安装待命中（官方无本地剩余%回执）') : '未登录 / 未安装',
    },
    note: installed
      ? 'Anthropic CLI 本地不返回剩余百分比，此处实时统计本机 5 小时调用与用量'
      : '若需启用，请安装并登录 Claude Code CLI',
  };
}

export function readDeepSeekHarnessQuotaSnapshot(collabHistory = []) {
  const dshRoot = path.join(os.homedir(), '.dsh');
  const installed = fs.existsSync(dshRoot);
  const hasCreds = installed && fs.existsSync(path.join(dshRoot, '.credentials.yaml'));
  const cutoff5h = Date.now() - 5 * 3600 * 1000;

  let sessions5h = 0;
  let sessions24h = 0;
  let latestAt = 0;
  let oldest5h = 0;

  if (installed) {
    const sessDir = path.join(dshRoot, 'sessions');
    const recent24 = listRecentFiles(sessDir, { maxDepth: 3, limit: 80, maxAgeMs: 24 * 3600 * 1000 });
    for (const f of recent24) {
      if (f.mtimeMs > latestAt) latestAt = f.mtimeMs;
      sessions24h += 1;
      if (f.mtimeMs >= cutoff5h) {
        sessions5h += 1;
        if (!oldest5h || f.mtimeMs < oldest5h) oldest5h = f.mtimeMs;
      }
    }
  }

  let collabCalls5h = 0;
  let collabTokens5h = 0;
  for (const h of collabHistory) {
    if (h?.kind === 'deepseek-cli' && (h.at || 0) >= cutoff5h) {
      collabCalls5h += 1;
      collabTokens5h += Number(h.totalTokens) || 0;
      if (h.at > latestAt) latestAt = h.at;
      if (!oldest5h || h.at < oldest5h) oldest5h = h.at;
    }
  }

  return {
    vendor: 'deepseek',
    kind: 'deepseek-cli',
    brand: 'deepseek',
    title: 'DeepSeek Harness',
    planLabel: hasCreds ? 'DSH 已授权网关' : (installed ? 'DSH 本地工具' : '未检测到 ~/.dsh'),
    installed,
    available: installed && hasCreds,
    updatedAt: latestAt,
    window5h: {
      supported: true,
      mode: 'rolling-local',
      calls: collabCalls5h,
      sessions5h,
      tokens: collabTokens5h,
      resetsAt: oldest5h ? oldest5h + 5 * 3600 * 1000 : 0,
    },
    overall: {
      label: '网关与会话',
      statusText: hasCreds ? `已连接（24h 活跃 ${sessions24h} 会话）` : (installed ? '未检测到凭证' : '未安装'),
    },
    note: 'DSH 使用自定义网关/订阅通道，按 5 小时活跃会话与协作室调用统计',
  };
}

export function collectAllSubscriptionQuotas({ clis = [], collabHistory = [] } = {}) {
  const readyMap = new Map((clis || []).map((c) => [c.id, Boolean(c.available)]));
  const vendors = [
    readCodexQuotaSnapshot(),
    readAntigravityQuotaSnapshot(collabHistory),
    readClaudeQuotaSnapshot(collabHistory),
    readDeepSeekHarnessQuotaSnapshot(collabHistory),
  ].map((v) => ({
    ...v,
    cliReady: Boolean(readyMap.get(v.kind)),
  }));
  return { updatedAt: Date.now(), vendors };
}

export function snapshotVendorForMember(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (k === 'codex-cli') return readCodexQuotaSnapshot();
  if (k === 'agy-cli') return readAntigravityQuotaSnapshot();
  if (k === 'claude-cli') return readClaudeQuotaSnapshot();
  if (k === 'deepseek-cli') return readDeepSeekHarnessQuotaSnapshot();
  return null;
}

export function normalizeUsageCalls(rawCalls, failedCalls = 0) {
  const failed = Math.max(0, Math.round(Number(failedCalls) || 0));
  const n = Number(rawCalls);
  if (Number.isFinite(n) && n >= 0) {
    return failed > 0 ? Math.round(n) : Math.max(1, Math.round(n));
  }
  return failed > 0 ? 0 : 1;
}

export function buildApiUsage({
  model = '',
  promptTokens,
  completionTokens,
  calls = 1,
  attemptedCalls,
  failedCalls = 0,
  toolSteps = 0,
  estimated = false,
  incomplete = false,
} = {}) {
  const p = Math.max(0, Math.round(Number(promptTokens) || 0));
  const c = Math.max(0, Math.round(Number(completionTokens) || 0));
  const t = p + c;
  const normFailed = Math.max(0, Math.round(Number(failedCalls) || 0));
  const normCalls = normalizeUsageCalls(calls, normFailed);
  const normAttempted = Math.max(normCalls + normFailed, Math.round(Number(attemptedCalls) || 0));
  const estPrefix = estimated ? '约 ' : '';
  const stepNote = toolSteps > 0 ? ` · ${toolSteps} 步工具` : '';
  const failNote = normFailed > 0 ? ` · 失败 ${normFailed}/${normAttempted} 次` : '';
  return {
    billingType: 'api',
    vendor: 'api',
    model: String(model || ''),
    promptTokens: p,
    completionTokens: c,
    totalTokens: t,
    calls: normCalls,
    ...(normAttempted > normCalls ? { attemptedCalls: normAttempted } : {}),
    ...(normFailed > 0 ? { failedCalls: normFailed } : {}),
    toolSteps: Math.max(0, Number(toolSteps) || 0),
    estimated: Boolean(estimated),
    ...(incomplete || (normFailed > 0 && normCalls === 0) ? { incomplete: true } : {}),
    summaryText: `${estPrefix}输入 ${formatCompactTokens(p)} · 输出 ${formatCompactTokens(c)} · 共 ${formatCompactTokens(t)} tokens${stepNote}${failNote}`,
  };
}

function computeCacheHitRate(promptTokens, cacheReadTokens) {
  const denom = (Number(promptTokens) || 0) + (Number(cacheReadTokens) || 0);
  if (denom <= 0 || !(Number(cacheReadTokens) > 0)) return 0;
  return Math.round((Number(cacheReadTokens) / denom) * 1000) / 1000;
}

function formatTokenBreakdownText({ isEst, isIncomplete, netTokens, grossTokens, cacheReadTokens, cacheHitRate }) {
  if (!isEst && cacheReadTokens > 0) {
    return `${formatCompactTokens(grossTokens)} tokens（净 ${formatCompactTokens(netTokens)} · 缓存 ${Math.round(cacheHitRate * 100)}%${isIncomplete ? ' · 中断部分' : ''}）`;
  }
  return `${isEst ? '约 ' : ''}${formatCompactTokens(netTokens)} tokens${isEst ? '（估算）' : (isIncomplete ? '（中断部分）' : '')}`;
}

function buildSubUsageMetrics({ hasReal, isEst, tokDelta, realPrompt, realCacheRead, realComp, realThink, realNet, realGross, estPrompt, estComp, isIncomplete, rawUsage }) {
  const promptTokens = hasReal ? realPrompt : estPrompt;
  const cacheReadTokens = hasReal ? realCacheRead : 0;
  const completionTokens = hasReal ? realComp : estComp;
  const thinkingTokens = hasReal ? realThink : 0;
  const netTokens = hasReal ? realNet : tokDelta;
  const grossTokens = hasReal ? realGross : tokDelta;
  const cacheHitRate = computeCacheHitRate(promptTokens, cacheReadTokens);
  return {
    promptTokens,
    cacheReadTokens,
    completionTokens,
    thinkingTokens,
    totalTokens: netTokens,
    netTokens,
    grossTokens,
    cacheHitRate,
    estimated: isEst,
    incomplete: Boolean(hasReal && isIncomplete),
    ...(rawUsage ? { rawUsage } : {}),
  };
}

export function buildSubscriptionUsage({ kind, model = '', beforeSnap, afterSnap, realUsage = null, promptText = '', outputText = '' } = {}) {
  const vendor = vendorForKind(kind) || 'subscription';
  const estPrompt = estimateTokens(promptText);
  const estComp = estimateTokens(outputText);
  const estTotal = estPrompt + estComp;
  const realPrompt = Math.max(0, Math.round(Number(realUsage?.promptTokens) || 0));
  const realCacheRead = Math.max(0, Math.round(Number(realUsage?.cacheReadTokens) || 0));
  const realComp = Math.max(0, Math.round(Number(realUsage?.completionTokens) || 0));
  const realThink = Math.max(0, Math.round(Number(realUsage?.thinkingTokens) || 0));
  const realNet = realPrompt + realComp;
  const realGross = Math.max(0, Math.round(Number(realUsage?.grossTokens) || (realPrompt + realCacheRead + realComp)));
  const hasReal = realGross > 0 || realNet > 0;
  const isIncomplete = Boolean(hasReal && realUsage?.incomplete);
  const rawUsage = realUsage?.rawUsage || (Array.isArray(realUsage?.rawUsages) ? realUsage.rawUsages : null);

  if (vendor === 'codex') {
    const b5 = beforeSnap?.window5h?.usedPercent;
    const a5 = afterSnap?.window5h?.usedPercent;
    const b7 = beforeSnap?.overall?.usedPercent;
    const a7 = afterSnap?.overall?.usedPercent;
    const d5 = Number.isFinite(b5) && Number.isFinite(a5) ? Math.max(0, Math.round((a5 - b5) * 10) / 10) : null;
    const d7 = Number.isFinite(b7) && Number.isFinite(a7) ? Math.max(0, Math.round((a7 - b7) * 10) / 10) : null;
    const r5 = afterSnap?.window5h?.remainingPercent ?? null;
    const r7 = afterSnap?.overall?.remainingPercent ?? null;
    const bTok = beforeSnap?.latestSessionTokens?.total;
    const aTok = afterSnap?.latestSessionTokens?.total;
    const snapDelta = Number.isFinite(bTok) && Number.isFinite(aTok) && aTok > bTok ? aTok - bTok : 0;
    const tokDelta = hasReal ? realNet : (snapDelta > 0 ? snapDelta : estTotal);
    const isEst = !hasReal && snapDelta <= 0;
    const metrics = buildSubUsageMetrics({ hasReal, isEst, tokDelta, realPrompt, realCacheRead, realComp, realThink, realNet, realGross, estPrompt, estComp, isIncomplete, rawUsage });

    const parts = [];
    if (d5 !== null && d5 > 0) parts.push(`5h 额度 -${d5}%`);
    else parts.push('5h 额度 <1%');
    if (r5 !== null) parts[0] += `（剩 ${r5}%）`;
    if (d7 !== null && d7 > 0) parts.push(`7天 -${d7}%`);
    parts.push(formatTokenBreakdownText({ isEst, isIncomplete: metrics.incomplete, ...metrics }));

    return {
      billingType: 'subscription',
      vendor,
      model: String(model || ''),
      ...metrics,
      calls: 1,
      quotaDelta: {
        delta5hPercent: d5,
        delta7dPercent: d7,
        remaining5hPercent: r5,
        remaining7dPercent: r7,
      },
      summaryText: parts.join(' · '),
    };
  }

  if (vendor === 'antigravity') {
    const bAvail = beforeSnap?.overall?.available;
    const aAvail = afterSnap?.overall?.available;
    const bFlow = beforeSnap?.overall?.flowAvailable;
    const aFlow = afterSnap?.overall?.flowAvailable;
    const dPrompt = Number.isFinite(bAvail) && Number.isFinite(aAvail) ? Math.max(0, bAvail - aAvail) : 0;
    const dFlow = Number.isFinite(bFlow) && Number.isFinite(aFlow) ? Math.max(0, bFlow - aFlow) : 0;
    const bCost = Number(beforeSnap?.window5h?.costUSD) || 0;
    const aCost = Number(afterSnap?.window5h?.costUSD) || 0;
    const dCost = aCost > bCost ? Math.round((aCost - bCost) * 10000) / 10000 : 0;
    const bTok = Number(beforeSnap?.window5h?.tokens) || 0;
    const aTok = Number(afterSnap?.window5h?.tokens) || 0;
    const tokDelta = hasReal ? realNet : (aTok > bTok ? aTok - bTok : estTotal);
    const isEst = !hasReal && aTok <= bTok;
    const metrics = buildSubUsageMetrics({ hasReal, isEst, tokDelta, realPrompt, realCacheRead, realComp, realThink, realNet, realGross, estPrompt, estComp, isIncomplete, rawUsage });

    const parts = [];
    if (dPrompt > 0) parts.push(`消耗 Prompt 额度 ${dPrompt}${Number.isFinite(aAvail) ? `（剩 ${aAvail}）` : ''}`);
    else if (Number.isFinite(aAvail)) parts.push(`Prompt 剩 ${aAvail}`);
    if (dFlow > 0) parts.push(`Flow -${dFlow}`);
    if (dCost > 0) parts.push(`折算 $${dCost.toFixed(3)}`);
    parts.push(formatTokenBreakdownText({ isEst, isIncomplete: metrics.incomplete, ...metrics }));

    return {
      billingType: 'subscription',
      vendor,
      model: String(model || ''),
      ...metrics,
      calls: 1,
      quotaDelta: {
        deltaPromptCredits: dPrompt,
        deltaFlowCredits: dFlow,
        deltaCostUSD: dCost,
        remainingPromptCredits: Number.isFinite(aAvail) ? aAvail : null,
      },
      summaryText: parts.join(' · '),
    };
  }

  const metrics = buildSubUsageMetrics({ hasReal, isEst: !hasReal, tokDelta: hasReal ? realNet : estTotal, realPrompt, realCacheRead, realComp, realThink, realNet, realGross, estPrompt, estComp, isIncomplete, rawUsage });
  return {
    billingType: 'subscription',
    vendor,
    model: String(model || ''),
    ...metrics,
    calls: 1,
    quotaDelta: {},
    summaryText: `订阅 1 次调用 · ${formatTokenBreakdownText({ isEst: !hasReal, isIncomplete: metrics.incomplete, ...metrics })}`,
  };
}

function normCwd(p) {
  try { return path.resolve(String(p || '')).toLowerCase().replace(/\\/g, '/'); } catch { return ''; }
}

const DSH_SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/;

function resolveSafeDshSessionPaths(sessionsDir, sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid.includes('..') || !DSH_SESSION_ID_RE.test(sid)) return [];
  const rootResolved = path.resolve(sessionsDir);
  const candNames = sid.startsWith('session-')
    ? [`${sid}.json`]
    : [`${sid}.json`, `session-${sid}.json`];
  const out = [];
  for (const name of candNames) {
    const abs = path.resolve(rootResolved, name);
    const rel = path.relative(rootResolved, abs);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    out.push(abs);
  }
  return out;
}

function parseDshSessionCacheFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > 4 * 1024 * 1024) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const obj = JSON.parse(raw);
    const record = obj?.record || obj;
    const totals = record?.rows?.tokenUsage?.val?.totals;
    if (!totals || typeof totals !== 'object') return null;
    const uncachedInputTokens = Number(totals.uncachedInputTokens);
    const cacheReadTokens = Number(totals.cacheReadTokens);
    const outputTokens = Number(totals.outputTokens);
    const cacheWriteTokens = Number(totals.cacheWriteTokens ?? 0);
    if (![uncachedInputTokens, cacheReadTokens, outputTokens, cacheWriteTokens].every((n) => Number.isFinite(n) && n >= 0)) {
      return null;
    }
    return {
      uncachedInputTokens,
      cacheReadTokens,
      outputTokens,
      cacheWriteTokens,
      mtimeMs: st.mtimeMs,
      cwd: String(record?.identity?.cwd || ''),
      createdAt: Number(record?.identity?.createdAt) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * Read cumulative token counters from `~/.dsh/storages/session_projcache/sessions/<sessionId>.json`.
 * Returns null if `sessionId` is unsafe, missing, or malformed.
 */
export function readDshSessionCacheTotals({ sessionId = '', homeDir = '' } = {}) {
  const home = String(homeDir || '').trim() || os.homedir();
  const sessionsDir = path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions');
  const candidates = resolveSafeDshSessionPaths(sessionsDir, sessionId);
  for (const fullPath of candidates) {
    if (!fs.existsSync(fullPath)) continue;
    const parsed = parseDshSessionCacheFile(fullPath);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Compute per-turn token delta from optional `beforeTotals` to `afterTotals`.
 * Returns null (unknown, never 0) if `afterTotals` is missing, `wasResume` lacks `beforeTotals`,
 * a counter reset occurred, or delta is zero.
 */
export function computeDshTokenDelta(beforeTotals, afterTotals, { incomplete = false, wasResume = false } = {}) {
  if (!afterTotals || typeof afterTotals !== 'object') return null;
  if (wasResume && (!beforeTotals || typeof beforeTotals !== 'object')) return null;
  const aUncached = Number(afterTotals.uncachedInputTokens);
  const aCacheRead = Number(afterTotals.cacheReadTokens);
  const aOut = Number(afterTotals.outputTokens);
  const aCacheWrite = Number(afterTotals.cacheWriteTokens ?? 0);
  if (![aUncached, aCacheRead, aOut, aCacheWrite].every((n) => Number.isFinite(n) && n >= 0)) {
    return null;
  }
  let dUncached = aUncached;
  let dCacheRead = aCacheRead;
  let dOut = aOut;
  let dCacheWrite = aCacheWrite;
  if (beforeTotals && typeof beforeTotals === 'object') {
    const bUncached = Number(beforeTotals.uncachedInputTokens);
    const bCacheRead = Number(beforeTotals.cacheReadTokens);
    const bOut = Number(beforeTotals.outputTokens);
    const bCacheWrite = Number(beforeTotals.cacheWriteTokens ?? 0);
    if (![bUncached, bCacheRead, bOut, bCacheWrite].every((n) => Number.isFinite(n) && n >= 0)) {
      return null;
    }
    // Fail closed on counter reset so we never fabricate negative or zero delta.
    if (aUncached < bUncached || aCacheRead < bCacheRead || aOut < bOut || aCacheWrite < bCacheWrite) {
      return null;
    }
    dUncached = aUncached - bUncached;
    dCacheRead = aCacheRead - bCacheRead;
    dOut = aOut - bOut;
    dCacheWrite = aCacheWrite - bCacheWrite;
  }
  const promptTokens = dUncached + dCacheWrite;
  const cacheReadTokens = dCacheRead;
  const completionTokens = dOut;
  const netTokens = promptTokens + completionTokens;
  const grossTokens = netTokens + cacheReadTokens;
  if (grossTokens <= 0 && netTokens <= 0) return null;
  return {
    promptTokens,
    cacheReadTokens,
    completionTokens,
    thinkingTokens: 0,
    totalTokens: netTokens,
    netTokens,
    grossTokens,
    incomplete: Boolean(incomplete),
    source: incomplete ? 'dsh-session-cache-partial' : 'dsh-session-cache',
    rawUsage: {
      uncachedInputTokens: dUncached,
      cacheReadTokens: dCacheRead,
      outputTokens: dOut,
      cacheWriteTokens: dCacheWrite,
    },
  };
}

/**
 * 从各 CLI 本机日志读取本次调用窗口内的真实 token 消耗（读取失败则返回 null 回退估算）。
 */
export function readCliRealTokenDelta({
  kind,
  cwd = '',
  startedAt = 0,
  finishedAt = Date.now(),
  homeDir = '',
  sessionId = '',
  beforeTotals = null,
  incomplete = false,
  wasResume = false,
} = {}) {
  const k = String(kind || '').trim().toLowerCase();
  const minMs = Math.max(0, Number(startedAt) - 5000);
  const maxMs = Math.max(Number(finishedAt) || Date.now(), minMs) + 15000;
  const targetCwd = normCwd(cwd);
  const home = String(homeDir || '').trim() || os.homedir();

  try {
    if (k === 'claude-cli') {
      const files = listRecentFiles(path.join(home, '.claude', 'projects'), { ext: '.jsonl', maxDepth: 4, limit: 25, maxAgeMs: 4 * 3600 * 1000 });
      let inTok = 0;
      let cacheTok = 0;
      let outTok = 0;
      for (const f of files) {
        if (f.mtimeMs < minMs) continue;
        const lines = readTailUtf8(f.full, 1024 * 1024).split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          const ts = obj?.timestamp ? Date.parse(obj.timestamp) : NaN;
          if (Number.isFinite(ts) && (ts < minMs || ts > maxMs)) continue;
          if (targetCwd && obj?.cwd && normCwd(obj.cwd) !== targetCwd) continue;
          const u = obj?.message?.usage || obj?.usage;
          if (!u) continue;
          inTok += (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
          cacheTok += (Number(u.cache_read_input_tokens) || 0);
          outTok += (Number(u.output_tokens) || 0);
        }
      }
      const netTokens = inTok + outTok;
      const grossTokens = netTokens + cacheTok;
      if (grossTokens > 0 || netTokens > 0) {
        return {
          promptTokens: inTok,
          cacheReadTokens: cacheTok,
          completionTokens: outTok,
          thinkingTokens: 0,
          totalTokens: netTokens,
          netTokens,
          grossTokens,
          incomplete: false,
          rawUsage: { input_tokens: inTok, cache_read_input_tokens: cacheTok, output_tokens: outTok },
        };
      }
      return null;
    }

    if (k === 'codex-cli') {
      const files = listRecentFiles(path.join(home, '.codex', 'sessions'), { ext: '.jsonl', maxDepth: 5, limit: 20, maxAgeMs: 4 * 3600 * 1000 });
      for (const f of files) {
        if (f.mtimeMs < minMs) continue;
        const lines = readTailUtf8(f.full, 1024 * 1024).split(/\r?\n/);
        let sessCwdMatched = !targetCwd;
        let lastTotal = null;
        let firstTotal = null;
        for (const line of lines) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (targetCwd && obj?.payload?.cwd) sessCwdMatched = normCwd(obj.payload.cwd) === targetCwd;
          const ts = obj?.timestamp ? Date.parse(obj.timestamp) : NaN;
          const info = obj?.payload?.info || obj?.info;
          const tu = info?.total_token_usage || info?.last_token_usage;
          if (tu && typeof tu === 'object') {
            const inp = Number(tu.input_tokens) || 0;
            const cached = Number(tu.cached_input_tokens) || 0;
            const out = Number(tu.output_tokens) || 0;
            const think = Number(tu.reasoning_output_tokens) || 0;
            const tot = Number(tu.total_tokens) || (inp + out);
            if (tot > 0 || inp > 0 || out > 0) {
              const snap = { inp, cached, out, think, tot };
              if (!Number.isFinite(ts) || ts < minMs) firstTotal = snap;
              if (!Number.isFinite(ts) || (ts >= minMs && ts <= maxMs)) lastTotal = snap;
            }
          }
        }
        if (sessCwdMatched && lastTotal) {
          const dTot = firstTotal ? Math.max(0, lastTotal.tot - firstTotal.tot) : lastTotal.tot;
          const dInpGross = firstTotal ? Math.max(0, lastTotal.inp - firstTotal.inp) : lastTotal.inp;
          const dCached = firstTotal ? Math.max(0, lastTotal.cached - firstTotal.cached) : lastTotal.cached;
          const dOut = firstTotal ? Math.max(0, lastTotal.out - firstTotal.out) : lastTotal.out;
          const dThink = firstTotal ? Math.max(0, lastTotal.think - firstTotal.think) : lastTotal.think;
          const promptTokens = Math.max(0, dInpGross - dCached);
          const cacheReadTokens = Math.max(0, dCached);
          const completionTokens = Math.max(0, dOut);
          const netTokens = promptTokens + completionTokens;
          const grossTokens = promptTokens + cacheReadTokens + completionTokens;
          if (grossTokens > 0 || netTokens > 0) {
            return {
              promptTokens,
              cacheReadTokens,
              completionTokens,
              thinkingTokens: Math.max(0, dThink),
              totalTokens: netTokens,
              netTokens,
              grossTokens,
              incomplete: false,
              rawUsage: {
                input_tokens: dInpGross,
                cached_input_tokens: dCached,
                output_tokens: dOut,
                reasoning_output_tokens: dThink,
                total_tokens: dTot,
              },
            };
          }
        }
      }
      return null;
    }

    if (k === 'deepseek-cli') {
      const sid = String(sessionId || '').trim();
      if (sid) {
        const afterTotals = readDshSessionCacheTotals({ sessionId: sid, homeDir: home });
        return computeDshTokenDelta(beforeTotals, afterTotals, { incomplete, wasResume });
      }
      const projCacheDir = path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions');
      if (fs.existsSync(projCacheDir)) {
        const files = listRecentFiles(projCacheDir, { ext: '.json', maxDepth: 1, limit: 50, maxAgeMs: 4 * 3600 * 1000 });
        const matches = [];
        for (const f of files) {
          if (f.mtimeMs < minMs || f.mtimeMs > maxMs) continue;
          const parsed = parseDshSessionCacheFile(f.full);
          if (!parsed) continue;
          if (targetCwd) {
            if (!parsed.cwd || normCwd(parsed.cwd) !== targetCwd) continue;
          }
          if (!beforeTotals && parsed.createdAt > 0 && parsed.createdAt < minMs - 5000) continue;
          matches.push(parsed);
        }
        // Refuse ambiguous concurrent same-cwd sessions (fail to unknown/null rather than cross-contaminating).
        if (matches.length !== 1) return null;
        return computeDshTokenDelta(beforeTotals, matches[0], { incomplete, wasResume });
      }
      const files = listRecentFiles(path.join(home, '.dsh', 'sessions'), { maxDepth: 4, limit: 25, maxAgeMs: 4 * 3600 * 1000 });
      let inTok = 0;
      let outTok = 0;
      for (const f of files) {
        if (f.mtimeMs < minMs || (!f.full.endsWith('.jsonl') && !f.full.endsWith('.json'))) continue;
        const raw = readTailUtf8(f.full, 1024 * 1024);
        const rows = f.full.endsWith('.json')
          ? (() => { try { const d = JSON.parse(raw); return Array.isArray(d) ? d : (d?.messages || [d]); } catch { return []; } })()
          : raw.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        for (const obj of rows) {
          if (targetCwd && obj?.cwd && normCwd(obj.cwd) !== targetCwd) continue;
          const tsRaw = obj?.timestamp ?? obj?.ts ?? obj?.createdAt ?? obj?.at;
          const ts = typeof tsRaw === 'number' ? tsRaw : Date.parse(String(tsRaw || ''));
          if (Number.isFinite(ts) && (ts < minMs || ts > maxMs)) continue;
          const u = obj?.usage || obj?.message?.usage || obj?.data?.usage;
          if (!u) continue;
          inTok += (Number(u.prompt_tokens) || Number(u.input_tokens) || 0) + (Number(u.cached_tokens) || Number(u.cache_read_input_tokens) || 0);
          outTok += (Number(u.completion_tokens) || Number(u.output_tokens) || 0);
        }
      }
      if (inTok + outTok > 0) return { promptTokens: inTok, completionTokens: outTok, totalTokens: inTok + outTok };
      return null;
    }
  } catch { /* fallback cleanly */ }
  return null;
}

/**
 * Bounded async retry wrapper around `readCliRealTokenDelta` to survive brief CLI session cache flush lag.
 */
export async function readCliRealTokenDeltaWithRetry(opts = {}) {
  const maxAttempts = Math.max(1, Math.min(6, Number(opts?.maxAttempts) || 3));
  const retryDelayMs = Math.max(1, Math.min(2000, Number(opts?.retryDelayMs) || 120));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const delta = readCliRealTokenDelta(opts);
    if (delta) return delta;
    if (attempt + 1 < maxAttempts) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  return null;
}

/**
 * Append a usage entry while deduplicating duplicate catches/retries sharing `cliCallId` or `attemptUsageId`.
 */
export function pushUsageCollectorDedup(collector, item) {
  if (!Array.isArray(collector) || !item || !item.usage) return false;
  const callId = String(item.usage?.cliCallId || '').trim();
  const attemptId = String(item.usage?.attemptUsageId || '').trim();
  if (callId || attemptId) {
    for (const existing of collector) {
      if (callId && String(existing?.usage?.cliCallId || '').trim() === callId) {
        return false;
      }
      if (attemptId && String(existing?.usage?.attemptUsageId || '').trim() === attemptId) {
        return false;
      }
    }
  }
  collector.push(item);
  return true;
}

export function aggregateRunUsage(entries = []) {
  const byMemberMap = new Map();
  let apiPromptTokens = 0;
  let apiCacheReadTokens = 0;
  let apiCompletionTokens = 0;
  let apiTotalTokens = 0;
  let apiGrossTokens = 0;
  let cliPromptTokens = 0;
  let cliCacheReadTokens = 0;
  let cliCompletionTokens = 0;
  let cliNetTokens = 0;
  let cliGrossTokens = 0;
  let subscriptionCalls = 0;
  let totalAttemptedCalls = 0;
  let totalFailedCalls = 0;

  for (const raw of entries) {
    if (!raw || !raw.usage) continue;
    const u = raw.usage;
    const key = raw.memberId || `${raw.memberName || 'agent'}:${u.model || ''}`;
    let cur = byMemberMap.get(key);
    if (!cur) {
      cur = {
        memberId: raw.memberId || '',
        memberName: raw.memberName || 'Agent',
        role: raw.memberRole || 'worker',
        kind: raw.kind || '',
        model: u.model || raw.model || '',
        billingType: u.billingType || 'api',
        vendor: u.vendor || 'api',
        isFailover: Boolean(raw.isFailover),
        promptTokens: 0,
        cacheReadTokens: 0,
        completionTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        netTokens: 0,
        grossTokens: 0,
        cacheHitRate: 0,
        calls: 0,
        attemptedCalls: 0,
        failedCalls: 0,
        toolSteps: 0,
        estimated: false,
        incomplete: false,
        quotaDelta: {},
        rawUsages: [],
        summaryText: '',
      };
      byMemberMap.set(key, cur);
    }
    if (raw.isFailover) cur.isFailover = true;
    const uPrompt = Number(u.promptTokens) || 0;
    const uCacheRead = Number(u.cacheReadTokens) || 0;
    const uComp = Number(u.completionTokens) || 0;
    const uThink = Number(u.thinkingTokens) || 0;
    const uNet = Number(u.netTokens) || Number(u.totalTokens) || (uPrompt + uComp);
    const uGross = Number(u.grossTokens) || (uNet + uCacheRead);
    const uFailed = Math.max(0, Math.round(Number(u.failedCalls) || 0));
    const uCalls = normalizeUsageCalls(u.calls, uFailed);
    const uAttempted = Math.max(uCalls + uFailed, Math.round(Number(u.attemptedCalls) || 0));

    cur.calls += uCalls;
    cur.attemptedCalls += uAttempted;
    cur.failedCalls += uFailed;
    totalAttemptedCalls += uAttempted;
    totalFailedCalls += uFailed;
    cur.toolSteps += Number(u.toolSteps) || 0;
    cur.promptTokens += uPrompt;
    cur.cacheReadTokens += uCacheRead;
    cur.completionTokens += uComp;
    cur.thinkingTokens += uThink;
    cur.totalTokens += uNet;
    cur.netTokens += uNet;
    cur.grossTokens += uGross;
    cur.cacheHitRate = computeCacheHitRate(cur.promptTokens, cur.cacheReadTokens);
    if (u.estimated) cur.estimated = true;
    if (u.incomplete || (uFailed > 0 && uCalls === 0)) cur.incomplete = true;
    if (u.rawUsage) cur.rawUsages.push(u.rawUsage);

    const failSuffix = cur.failedCalls > 0 ? ` · 失败 ${cur.failedCalls}/${cur.attemptedCalls} 次` : '';
    if (cur.billingType === 'api') {
      apiPromptTokens += uPrompt;
      apiCacheReadTokens += uCacheRead;
      apiCompletionTokens += uComp;
      apiTotalTokens += uNet;
      apiGrossTokens += uGross;
      const stepNote = cur.toolSteps > 0 ? ` · ${cur.toolSteps} 步工具` : '';
      cur.summaryText = `${cur.estimated ? '约 ' : ''}输入 ${formatCompactTokens(cur.promptTokens)} · 输出 ${formatCompactTokens(cur.completionTokens)} · 共 ${formatCompactTokens(cur.totalTokens)} tokens${stepNote}${failSuffix}`;
    } else {
      subscriptionCalls += uCalls;
      cliPromptTokens += uPrompt;
      cliCacheReadTokens += uCacheRead;
      cliCompletionTokens += uComp;
      cliNetTokens += uNet;
      cliGrossTokens += uGross;
      const q = u.quotaDelta || {};
      if (Number.isFinite(q.delta5hPercent)) cur.quotaDelta.delta5hPercent = (cur.quotaDelta.delta5hPercent || 0) + q.delta5hPercent;
      if (Number.isFinite(q.delta7dPercent)) cur.quotaDelta.delta7dPercent = (cur.quotaDelta.delta7dPercent || 0) + q.delta7dPercent;
      if (q.remaining5hPercent != null) cur.quotaDelta.remaining5hPercent = q.remaining5hPercent;
      if (q.remaining7dPercent != null) cur.quotaDelta.remaining7dPercent = q.remaining7dPercent;
      if (Number.isFinite(q.deltaPromptCredits)) cur.quotaDelta.deltaPromptCredits = (cur.quotaDelta.deltaPromptCredits || 0) + q.deltaPromptCredits;
      if (Number.isFinite(q.deltaFlowCredits)) cur.quotaDelta.deltaFlowCredits = (cur.quotaDelta.deltaFlowCredits || 0) + q.deltaFlowCredits;
      if (Number.isFinite(q.deltaCostUSD)) cur.quotaDelta.deltaCostUSD = Math.round(((cur.quotaDelta.deltaCostUSD || 0) + q.deltaCostUSD) * 10000) / 10000;
      if (q.remainingPromptCredits != null) cur.quotaDelta.remainingPromptCredits = q.remainingPromptCredits;

      const tokText = formatTokenBreakdownText({
        isEst: cur.estimated,
        isIncomplete: cur.incomplete,
        netTokens: cur.netTokens,
        grossTokens: cur.grossTokens,
        cacheReadTokens: cur.cacheReadTokens,
        cacheHitRate: cur.cacheHitRate,
      });
      if (cur.vendor === 'codex') {
        const d5 = cur.quotaDelta.delta5hPercent;
        const r5 = cur.quotaDelta.remaining5hPercent;
        const p1 = `${d5 > 0 ? `5h 额度 +${Math.round(d5 * 10) / 10}%` : '5h 额度 <1%'}${r5 != null ? `（剩 ${r5}%）` : ''}`;
        const p2 = cur.calls > 1 ? `${cur.calls} 次调用` : '';
        cur.summaryText = `${[p1, p2, tokText].filter(Boolean).join(' · ')}${failSuffix}`;
      } else if (cur.vendor === 'antigravity') {
        const parts = [];
        if (cur.quotaDelta.deltaPromptCredits > 0) parts.push(`Prompt -${cur.quotaDelta.deltaPromptCredits}`);
        if (cur.quotaDelta.remainingPromptCredits != null) parts.push(`剩 ${cur.quotaDelta.remainingPromptCredits}`);
        if (cur.quotaDelta.deltaCostUSD > 0) parts.push(`约 $${cur.quotaDelta.deltaCostUSD.toFixed(3)}`);
        parts.push(`${cur.calls} 次调用 · ${tokText}`);
        cur.summaryText = `${parts.join(' · ')}${failSuffix}`;
      } else {
        cur.summaryText = `订阅 ${cur.calls} 次调用 · ${tokText}${failSuffix}`;
      }
    }
  }

  const byMember = [...byMemberMap.values()].map((m) => {
    if (m.rawUsages.length === 1) m.rawUsage = m.rawUsages[0];
    if (m.rawUsages.length === 0) delete m.rawUsages;
    return m;
  });
  return {
    at: Date.now(),
    byMember,
    totals: {
      apiPromptTokens,
      apiCacheReadTokens,
      apiCompletionTokens,
      apiTotalTokens,
      apiGrossTokens,
      cliPromptTokens,
      cliCacheReadTokens,
      cliCompletionTokens,
      cliNetTokens,
      cliGrossTokens,
      subscriptionCalls,
      attemptedCalls: totalAttemptedCalls,
      failedCalls: totalFailedCalls,
      totalModels: byMember.length,
    },
  };
}
