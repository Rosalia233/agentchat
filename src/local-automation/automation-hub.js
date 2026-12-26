import fs from 'fs';
import path from 'path';
import net from 'net';
import dns from 'dns/promises';
import crypto from 'crypto';
import { validateAuthorizedRoot, isLoopbackUrl } from '../local-knowledge/knowledge-hub.js';

const MAX_WORKFLOWS = 24;
const MAX_STEPS = 8;
const MAX_RUN_HISTORY = 30;
const DEFAULT_RUN_TIMEOUT_MS = 90_000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const TEMP_FILE_RE = /(?:^~\$|\.(?:tmp|part|crdownload|swp)$)/i;

export const AUTOMATION_TEMPLATES = [
  {
    id: 'tpl_daily_rss',
    name: '每日技术 / 社区 RSS 摘要',
    description: '定时抓取公开 RSS 源，交由本机大模型提炼中文要点并保存为 Markdown 日报',
    trigger: { type: 'cron', cron: '30 8 * * *' },
    steps: [
      { id: 's1', type: 'rss_fetch', name: '抓取 RSS 订阅', url: 'https://hnrss.org/frontpage', limit: 8 },
      { id: 's2', type: 'local_llm', name: '本机模型总结要点', endpointUrl: 'http://127.0.0.1:18088/v1', model: 'local', prompt: '请用简洁中文整理以下最新技术资讯的 5 条核心看点：\n\n{{prev}}' },
      { id: 's3', type: 'write_file', name: '写入本地日报', outputDir: '', fileNameTemplate: 'daily-rss-{{date}}.md' },
    ],
  },
  {
    id: 'tpl_folder_archive',
    name: '本机目录新文件自动总结归档',
    description: '监听授权目录新增文档（严格隔离输入与输出目录防死循环），自动用本机模型生成摘要笔记',
    trigger: { type: 'folder_watch', watchDir: '' },
    steps: [
      { id: 's1', type: 'read_folder', name: '读取新增文件内容', dir: '', maxFiles: 3 },
      { id: 's2', type: 'local_llm', name: '本机模型提炼摘要', endpointUrl: 'http://127.0.0.1:18088/v1', model: 'local', prompt: '请为以下本机新文档生成结构化摘要与关键词标签：\n\n{{prev}}' },
      { id: 's3', type: 'write_file', name: '写入归档目录', outputDir: '', fileNameTemplate: 'summary-{{date}}.md' },
    ],
  },
  {
    id: 'tpl_kb_digest',
    name: '本机私密知识库定时巡检问答',
    description: '从本机知识库检索指定主题并生成本地整理报告（全程自动标记 local_private 隔离，绝不联网外泄）',
    trigger: { type: 'cron', cron: '0 9 * * *' },
    steps: [
      { id: 's1', type: 'kb_search', name: '检索本机知识库', kbIds: [], query: '待办 计划 重点', topK: 5 },
      { id: 's2', type: 'local_llm', name: '本机模型整理简报', endpointUrl: 'http://127.0.0.1:18088/v1', model: 'local', prompt: '请基于以下本机私有资料整理今日重点清单：\n\n{{prev}}' },
      { id: 's3', type: 'write_file', name: '保存本地简报', outputDir: '', fileNameTemplate: 'kb-digest-{{date}}.md' },
    ],
  },
];

function safeId(prefix = 'wf') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Check if an IP address is private / loopback / link-local / metadata / reserved (SSRF guard, 龙妈 P0).
 */
export function isPrivateOrReservedIp(ip) {
  const clean = String(ip || '').trim().toLowerCase();
  if (!clean) return true;
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::1' || clean === '::' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (clean.startsWith('::ffff:')) return isPrivateOrReservedIp(clean.slice(7));
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl, { lookupFn = (h) => dns.lookup(h, { all: true }) } = {}) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { throw new Error('URL 格式无效'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('SSRF 防护仅允许 http/https 公开地址');
  }
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`SSRF 防护禁止访问本机或内网域名：${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error(`SSRF 防护禁止访问私网/环回 IP：${host}`);
    return u.toString();
  }
  const addrs = await lookupFn(host);
  if (!Array.isArray(addrs) || !addrs.length) throw new Error(`无法解析域名：${host}`);
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a.address)) {
      throw new Error(`SSRF 防护拦截：域名 ${host} 解析到私网/环回地址 (${a.address})`);
    }
  }
  return u.toString();
}

/**
 * Standard 5-field cron matcher (min hour dom mon dow).
 */
export function matchCronField(expr, val, min, max) {
  const raw = String(expr || '*').trim();
  if (raw === '*') return true;
  for (const part of raw.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const stepParts = p.split('/');
    const step = stepParts.length === 2 ? Math.max(1, Number(stepParts[1]) || 1) : 1;
    const range = stepParts[0];
    if (range === '*') {
      if ((val - min) % step === 0) return true;
      continue;
    }
    if (range.includes('-')) {
      const [s, e] = range.split('-').map(Number);
      if (Number.isFinite(s) && Number.isFinite(e) && val >= s && val <= e && (val - s) % step === 0) return true;
      continue;
    }
    const num = Number(range);
    if (Number.isFinite(num) && num >= min && num <= max && val === num) return true;
  }
  return false;
}

export function cronMatchesDate(cronExpr, date) {
  const fields = String(cronExpr || '').trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return (
    matchCronField(fields[0], date.getMinutes(), 0, 59) &&
    matchCronField(fields[1], date.getHours(), 0, 23) &&
    matchCronField(fields[2], date.getDate(), 1, 31) &&
    matchCronField(fields[3], date.getMonth() + 1, 1, 12) &&
    matchCronField(fields[4], date.getDay(), 0, 6)
  );
}

export function minuteKeyOf(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function isSameOrSubDir(childReal, parentReal) {
  const rel = path.relative(parentReal, childReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseRssItems(xmlText, limit = 8) {
  const items = [];
  const itemRe = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let m;
  while ((m = itemRe.exec(xmlText)) && items.length < limit) {
    const block = m[1];
    const pick = (tag) => {
      const tm = block.match(new RegExp(`<${tag}\\b[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i'));
      return tm ? tm[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    };
    const title = pick('title');
    const link = pick('link') || (block.match(/<link[^>]+href=["']([^"']+)["']/i)?.[1] || '');
    const desc = pick('description') || pick('summary');
    if (title) items.push(`- ${title}${link ? ` (${link})` : ''}${desc ? `\n  ${desc.slice(0, 180)}` : ''}`);
  }
  return items.join('\n');
}

function renderTemplateVars(str, vars = {}) {
  return String(str || '').replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key) => {
    return vars[key] !== undefined ? String(vars[key]) : '';
  });
}

export function createAutomationHub({
  dataDir,
  getKnowledgeHub = () => null,
  getMcpHub = () => null,
  fetchImpl = globalThis.fetch,
  lookupFn = (h) => dns.lookup(h, { all: true }),
  nowFn = () => Date.now(),
  enableScheduler = true,
} = {}) {
  if (!dataDir) throw new Error('createAutomationHub requires dataDir');
  const rootDir = path.join(dataDir, 'local-automation');
  const statePath = path.join(rootDir, 'automation-hub.json');
  fs.mkdirSync(rootDir, { recursive: true });

  const runningControllers = new Map(); // workflowId -> AbortController
  const watchers = new Map();           // workflowId -> fs.FSWatcher
  const watchDebounce = new Map();      // workflowId -> timeout
  const selfWrittenFiles = new Map();   // normalizedPath -> expireTs
  let cronTimer = null;

  function loadState() {
    try {
      if (!fs.existsSync(statePath)) return { version: 1, workflows: [], runs: [] };
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        version: 1,
        workflows: Array.isArray(raw?.workflows) ? raw.workflows : [],
        runs: Array.isArray(raw?.runs) ? raw.runs.slice(-MAX_RUN_HISTORY) : [],
      };
    } catch {
      return { version: 1, workflows: [], runs: [] };
    }
  }

  let state = loadState();
  function saveState() {
    state.runs = state.runs.slice(-MAX_RUN_HISTORY);
    atomicWriteJson(statePath, state);
  }

  function validateWorkflowDirs(wf) {
    const watchDir = wf.trigger?.type === 'folder_watch' && wf.trigger.watchDir ? validateAuthorizedRoot(wf.trigger.watchDir) : '';
    for (const step of wf.steps || []) {
      if (step.type === 'write_file' && step.outputDir) {
        const outReal = validateAuthorizedRoot(step.outputDir);
        if (watchDir && isSameOrSubDir(outReal, watchDir)) {
          throw new Error('防死循环拦截：输出目录不能与监听目录相同或是其子目录');
        }
      }
    }
  }

  function sanitizeWorkflow(raw = {}, existing = null) {
    const name = String(raw.name ?? existing?.name ?? '').trim().slice(0, 64);
    if (!name) throw new Error('工作流名称不能为空');
    const triggerRaw = raw.trigger && typeof raw.trigger === 'object' ? raw.trigger : (existing?.trigger || { type: 'manual' });
    const trigType = ['manual', 'cron', 'interval', 'folder_watch'].includes(triggerRaw.type) ? triggerRaw.type : 'manual';
    const trigger = {
      type: trigType,
      cron: trigType === 'cron' ? String(triggerRaw.cron || '0 9 * * *').trim().slice(0, 48) : '',
      intervalMin: trigType === 'interval' ? Math.max(5, Math.min(1440, Math.round(Number(triggerRaw.intervalMin) || 60))) : 0,
      watchDir: trigType === 'folder_watch' ? String(triggerRaw.watchDir || '').trim().slice(0, 320) : '',
    };
    const stepsRaw = Array.isArray(raw.steps) ? raw.steps : (existing?.steps || []);
    if (!stepsRaw.length || stepsRaw.length > MAX_STEPS) {
      throw new Error(`工作流步骤数需在 1 ~ ${MAX_STEPS} 之间`);
    }
    const validStepTypes = new Set(['fetch_url', 'rss_fetch', 'read_folder', 'kb_search', 'mcp_tool', 'local_llm', 'write_file']);
    const steps = stepsRaw.map((s, idx) => {
      const type = validStepTypes.has(s?.type) ? s.type : 'local_llm';
      return {
        ...s,
        id: String(s?.id || `s${idx + 1}`).slice(0, 32),
        type,
        name: String(s?.name || type).trim().slice(0, 64),
      };
    });

    const wf = {
      id: existing?.id || safeId('wf'),
      name,
      description: String(raw.description ?? existing?.description ?? '').trim().slice(0, 200),
      enabled: Boolean(raw.enabled ?? existing?.enabled ?? false),
      trigger,
      steps,
      lastTriggeredMinuteKey: existing?.lastTriggeredMinuteKey || '',
      lastRunAt: existing?.lastRunAt || 0,
      createdAt: existing?.createdAt || nowFn(),
      updatedAt: nowFn(),
    };
    if (wf.enabled) validateWorkflowDirs(wf);
    return wf;
  }

  function refreshWatchers() {
    for (const [id, w] of watchers.entries()) {
      try { w.close(); } catch {}
      watchers.delete(id);
    }
    if (!enableScheduler) return;
    for (const wf of state.workflows) {
      if (!wf.enabled || wf.trigger?.type !== 'folder_watch' || !wf.trigger.watchDir) continue;
      try {
        const realWatch = validateAuthorizedRoot(wf.trigger.watchDir);
        const watcher = fs.watch(realWatch, { persistent: false }, (_eventType, filename) => {
          const fname = String(filename || '').trim();
          if (!fname || TEMP_FILE_RE.test(fname)) return;
          const full = path.join(realWatch, fname).toLowerCase();
          const exp = selfWrittenFiles.get(full);
          if (exp && exp > nowFn()) return; // Ignore self-written output
          clearTimeout(watchDebounce.get(wf.id));
          const t = setTimeout(() => {
            watchDebounce.delete(wf.id);
            runWorkflow(wf.id, { unattended: true, triggerPayload: { file: fname, dir: realWatch } }).catch(() => {});
          }, 1500);
          t.unref?.();
          watchDebounce.set(wf.id, t);
        });
        watchers.set(wf.id, watcher);
      } catch {}
    }
  }

  function getOverview() {
    return {
      ok: true,
      workflows: state.workflows.map((wf) => ({
        ...wf,
        running: runningControllers.has(wf.id),
      })),
      runs: state.runs.slice(-20).reverse(),
      templates: AUTOMATION_TEMPLATES,
    };
  }

  function upsertWorkflow(raw = {}) {
    const incomingId = String(raw?.id || '').trim();
    const idx = incomingId ? state.workflows.findIndex((w) => w.id === incomingId) : -1;
    if (idx < 0 && state.workflows.length >= MAX_WORKFLOWS) {
      throw new Error(`最多支持创建 ${MAX_WORKFLOWS} 条本地自动化工作流`);
    }
    const existing = idx >= 0 ? state.workflows[idx] : null;
    const clean = sanitizeWorkflow(raw, existing);
    if (idx >= 0) state.workflows[idx] = clean;
    else state.workflows.push(clean);
    saveState();
    refreshWatchers();
    return { ok: true, workflow: clean };
  }

  function deleteWorkflow(id) {
    const cleanId = String(id || '').trim();
    const idx = state.workflows.findIndex((w) => w.id === cleanId);
    if (idx < 0) throw new Error('找不到目标工作流');
    cancelWorkflow(cleanId);
    state.workflows.splice(idx, 1);
    saveState();
    refreshWatchers();
    return { ok: true, id: cleanId };
  }

  function cancelWorkflow(id) {
    const ctrl = runningControllers.get(id);
    if (ctrl) {
      ctrl.abort();
      runningControllers.delete(id);
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false };
  }

  async function executeStep(step, ctx, signal) {
    const prev = ctx.prevOutput || '';
    const dateStr = new Date(nowFn()).toISOString().slice(0, 10);
    const vars = {
      prev,
      date: dateStr,
      'trigger.file': ctx.triggerPayload?.file || '',
      'trigger.dir': ctx.triggerPayload?.dir || '',
    };

    if (step.type === 'fetch_url' || step.type === 'rss_fetch') {
      // Irreversible local_private isolation (龙妈 P0)
      if (ctx.taintedPrivate) {
        throw new Error('隐私隔离拦截：当前工作流已读取本机私密数据 (local_private)，禁止执行联网抓取');
      }
      const targetUrl = renderTemplateVars(step.url, vars);
      const safeUrl = await assertSafePublicUrl(targetUrl, { lookupFn });
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const resp = await fetchImpl(safeUrl, { method: 'GET', redirect: 'error', signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const rawText = await resp.text();
        const clipped = rawText.slice(0, MAX_FETCH_BYTES);
        if (step.type === 'rss_fetch') {
          return parseRssItems(clipped, Math.max(1, Math.min(20, Number(step.limit) || 8))) || '(RSS 未解析到条目)';
        }
        return clipped.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 6000);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    }

    if (step.type === 'read_folder') {
      const targetDir = step.dir || ctx.triggerPayload?.dir || '';
      const realDir = validateAuthorizedRoot(targetDir);
      // Reading local user folder marks context as local_private irreversibly
      ctx.taintedPrivate = true;
      const entries = fs.readdirSync(realDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !TEMP_FILE_RE.test(e.name))
        .map((e) => {
          const full = path.join(realDir, e.name);
          const st = fs.statSync(full);
          return { name: e.name, full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, Math.max(1, Math.min(5, Number(step.maxFiles) || 3)));
      const parts = [];
      for (const f of entries) {
        if (f.size > 512 * 1024) continue;
        const txt = fs.readFileSync(f.full, 'utf8').slice(0, 2000);
        parts.push(`### ${f.name}\n${txt}`);
      }
      return parts.join('\n\n') || '(目录内无可读取的文本文档)';
    }

    if (step.type === 'kb_search') {
      const kbHub = typeof getKnowledgeHub === 'function' ? getKnowledgeHub() : null;
      if (!kbHub) throw new Error('本地知识库服务未就绪');
      // Irreversible local_private taint (龙妈 P0)
      ctx.taintedPrivate = true;
      const q = renderTemplateVars(step.query || prev, vars);
      const res = kbHub.search({
        query: q,
        kbIds: Array.isArray(step.kbIds) && step.kbIds.length ? step.kbIds : null,
        topK: Math.max(1, Math.min(8, Number(step.topK) || 5)),
      });
      if (!res?.hits?.length) return '(本地知识库未命中相关片段)';
      return kbHub.formatRagInjectionBlock(res.hits, { maxChars: 2400 });
    }

    if (step.type === 'mcp_tool') {
      const mcpHub = typeof getMcpHub === 'function' ? getMcpHub() : null;
      if (!mcpHub) throw new Error('本地 MCP 服务未就绪');
      const argsObj = {};
      if (step.args && typeof step.args === 'object') {
        for (const [k, v] of Object.entries(step.args)) {
          argsObj[k] = typeof v === 'string' ? renderTemplateVars(v, vars) : v;
        }
      }
      const res = await mcpHub.callTool({
        serverId: step.serverId,
        toolName: step.toolName,
        args: argsObj,
        unattended: ctx.unattended,
        taintedPrivate: ctx.taintedPrivate,
        signal,
      });
      return res.output || '';
    }

    if (step.type === 'local_llm') {
      const endpoint = String(step.endpointUrl || 'http://127.0.0.1:18088/v1').replace(/\/+$/, '');
      if (ctx.taintedPrivate && !isLoopbackUrl(endpoint)) {
        throw new Error('隐私隔离拦截：含本机私密数据的工作流严禁发送到非本机 (non-loopback) 模型端点');
      }
      const prompt = renderTemplateVars(step.prompt || '{{prev}}', vars);
      const resp = await fetchImpl(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: step.model || 'local',
          messages: [
            { role: 'system', content: '你是运行在用户本机的自动化助手，回复清晰简洁。' },
            { role: 'user', content: prompt },
          ],
          max_tokens: Math.max(64, Math.min(4096, Number(step.maxTokens) || 1024)),
          stream: false,
        }),
        redirect: 'error',
        signal,
      });
      if (!resp.ok) throw new Error(`本机模型 HTTP ${resp.status}`);
      const d = await resp.json();
      return String(d?.choices?.[0]?.message?.content || '').trim();
    }

    if (step.type === 'write_file') {
      const outDir = validateAuthorizedRoot(step.outputDir);
      if (ctx.watchDirReal && isSameOrSubDir(outDir, ctx.watchDirReal)) {
        throw new Error('防死循环拦截：输出目录不能位于监听目录内');
      }
      const rawName = renderTemplateVars(step.fileNameTemplate || `report-${dateStr}.md`, vars);
      const cleanName = path.basename(rawName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || `report-${dateStr}.md`;
      const fullOut = path.join(outDir, cleanName);
      selfWrittenFiles.set(fullOut.toLowerCase(), nowFn() + 10_000);
      fs.writeFileSync(fullOut, String(prev || ''), 'utf8');
      return `已安全写入：${fullOut}`;
    }

    throw new Error(`不支持的步骤类型：${step.type}`);
  }

  async function runWorkflow(workflowId, { unattended = false, triggerPayload = {} } = {}) {
    const wf = state.workflows.find((w) => w.id === workflowId);
    if (!wf) throw new Error('找不到目标工作流');
    if (runningControllers.has(wf.id)) {
      throw new Error(`工作流「${wf.name}」正在运行中，已防止重复触发`);
    }

    const ctrl = new AbortController();
    runningControllers.set(wf.id, ctrl);
    const runTimer = setTimeout(() => ctrl.abort(), DEFAULT_RUN_TIMEOUT_MS);
    runTimer.unref?.();

    const runId = safeId('run');
    const startedAt = nowFn();
    const stepLogs = [];
    const ctx = {
      taintedPrivate: false,
      unattended: Boolean(unattended),
      triggerPayload,
      prevOutput: '',
      watchDirReal: wf.trigger?.type === 'folder_watch' && wf.trigger.watchDir ? (() => { try { return validateAuthorizedRoot(wf.trigger.watchDir); } catch { return ''; } })() : '',
    };

    let status = 'ok';
    let errorMsg = '';
    try {
      for (const step of wf.steps) {
        if (ctrl.signal.aborted) throw new Error('工作流已超时或被取消');
        const st0 = nowFn();
        const out = await executeStep(step, ctx, ctrl.signal);
        ctx.prevOutput = out;
        stepLogs.push({
          stepId: step.id,
          name: step.name,
          type: step.type,
          ok: true,
          taintedPrivate: ctx.taintedPrivate,
          latencyMs: Math.max(1, nowFn() - st0),
          // Privacy redaction: do not persist raw private text in run history
          preview: ctx.taintedPrivate ? `[local_private 已脱敏 · ${String(out).length} 字符]` : String(out || '').slice(0, 200),
        });
      }
    } catch (err) {
      status = 'error';
      const rawErr = String(err?.message || err);
      // Redact exception messages under local_private unless they are known safe policy guard errors (龙妈 P0)
      errorMsg = (ctx.taintedPrivate && !/^(隐私隔离拦截|权限拦截|无人值守暂停|防死循环拦截|SSRF|工作流已超时)/.test(rawErr))
        ? '执行异常（local_private 模式已脱敏错误详情）'
        : rawErr.slice(0, 200);
      stepLogs.push({ stepId: 'error', name: '执行中断', type: 'error', ok: false, error: errorMsg });
    } finally {
      clearTimeout(runTimer);
      runningControllers.delete(wf.id);
    }

    const runRecord = {
      id: runId,
      workflowId: wf.id,
      workflowName: wf.name,
      status,
      error: errorMsg,
      taintedPrivate: ctx.taintedPrivate,
      unattended: ctx.unattended,
      startedAt,
      finishedAt: nowFn(),
      steps: stepLogs,
    };
    wf.lastRunAt = startedAt;
    state.runs.push(runRecord);
    saveState();
    return { ok: status === 'ok', run: runRecord };
  }

  function tickScheduler(date = new Date(nowFn())) {
    const mKey = minuteKeyOf(date);
    const nowMs = date.getTime();
    const dueIds = [];
    for (const wf of state.workflows) {
      if (!wf.enabled || runningControllers.has(wf.id)) continue;
      if (wf.trigger?.type === 'cron') {
        if (wf.lastTriggeredMinuteKey === mKey) continue; // Cross-restart deduplication (龙妈 P0)
        if (cronMatchesDate(wf.trigger.cron, date)) {
          wf.lastTriggeredMinuteKey = mKey;
          dueIds.push(wf.id);
        }
      } else if (wf.trigger?.type === 'interval') {
        const ms = Math.max(5, Number(wf.trigger.intervalMin) || 60) * 60_000;
        if (!wf.lastRunAt || (nowMs - wf.lastRunAt) >= ms) {
          wf.lastTriggeredMinuteKey = mKey;
          dueIds.push(wf.id);
        }
      }
    }
    if (dueIds.length) {
      saveState();
      for (const id of dueIds) {
        runWorkflow(id, { unattended: true }).catch(() => {});
      }
    }
    return dueIds;
  }

  if (enableScheduler) {
    cronTimer = setInterval(() => { tickScheduler(); }, 30_000);
    cronTimer.unref?.();
    refreshWatchers();
  }

  function dispose() {
    if (cronTimer) { clearInterval(cronTimer); cronTimer = null; }
    for (const t of watchDebounce.values()) clearTimeout(t);
    watchDebounce.clear();
    for (const w of watchers.values()) { try { w.close(); } catch {} }
    watchers.clear();
    for (const ctrl of runningControllers.values()) { try { ctrl.abort(); } catch {} }
    runningControllers.clear();
  }

  return {
    getOverview,
    upsertWorkflow,
    deleteWorkflow,
    runWorkflow,
    cancelWorkflow,
    tickScheduler,
    dispose,
  };
}
