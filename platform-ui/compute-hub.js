/* Agent Chat 算力中枢前端 · platform-ui/compute-hub.js
 * 奥创 / ProArt 风格本机 AI 算力总控台
 * Phase 1: 多卡精密遥测 + 引擎级显存分段条 + 情景模式 + 一键清显存
 * Phase 2: Ollama 模型管理/测速 + llama-server GGUF 可视化启动器与日志
 * Phase 3: 全自动显存协调管家（VRAM Orchestrator）策略开关
 */
(() => {
  'use strict';
  if (window.__agentChatComputeHubLoaded) return;
  window.__agentChatComputeHubLoaded = true;

  const POLL_INTERVAL_MS = 2000;
  const LOCAL_HOST_KEY = 'agent-chat-collab-local-host';
  const LOCAL_TOKEN_KEY = 'agent-chat-collab-local-token';

  const state = {
    open: false,
    root: null,
    activeTab: 'overview', // overview | fleet | settings | engines (model library) | ledger
    busyAction: false,
    error: '',
    overview: null,
    pollTimer: null,
    bridgeHost: '',
    bridgeToken: '',
    benchByKey: {},
    powerDraftByGpu: {},
    storeExpanded: false,
    poolLimit: 24,
    storeMode: 'curated', // 'curated' | 'hf'
    storeSort: 'popular', // 'popular' | 'fit'
    storeCat: 'all',
    storeQuery: '',
    llamaAdvExpanded: false,
    llamaImportOpen: false,
    llamaImportText: '',
    llamaCliWarnings: [],
    llamaIniEditor: { open: false, path: '', content: '', loading: false, saving: false, error: '' },
    strataImportOpen: false,
    strataImportText: '',
    fleetEditor: null, // null | { isNew, ...slotFields }
    fleetOpenLogs: {}, // slotId -> boolean
    activeGroupId: '', // '' = 独立/全部, or group/squad id for group-switched DIY
    isDraggingUi: false, // pauses polling re-renders during card fusion / ComfyUI drag
    pipeOpen: false,
    pipeDraft: null, // { id, name, groupId, nodes, edges }
    pipeConnectFrom: null, // { nodeId, port, wireType }
    pipeSelectedEdgeId: '',
    pipeLastEdgeClick: { id: '', ts: 0 },
    pipeTestPrompt: '帮我看看这张图里有什么，并按正常语气回复我。',
    pipeTestHasImage: true,
    pipeTestHasVideo: false,
    pipeTestHasAudio: false,
    pipeTrace: null,
    ggufPicker: { repo: '', loading: false, error: '', files: [], mirror: '' },
    hfSearch: { query: 'abliterated', sort: 'downloads', quant: 'Q4_K_M', loading: false, error: '', results: [] },
    sandbox: { engine: 'ollama', model: '', prompt: '用一句话介绍一下你自己。', lastResult: null },
    ledger: { range: '30d', data: null, chatBots: null, loading: false, error: '' },
    toastTimer: null,
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  const CH_SVG = {
    eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.8"/>',
    film: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14M17 5v14M3 10h4M17 10h4M3 14h4M17 14h4"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/>',
    text: '<path d="M4 6h16M4 12h12M4 18h8"/>',
    play: '<polygon points="6,4 20,12 6,20" fill="currentColor" stroke="none"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M20 11a8 8 0 1 0 2 5.3"/><polyline points="20 4 20 11 13 11"/>',
    bolt: '<polygon points="13 2 4 14 11 14 10 22 20 10 13 10 13 2"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.1 0l2.8-2.8a5 5 0 0 0-7.1-7.1L11 4.9"/><path d="M14 11a5 5 0 0 0-7.1 0L4.1 13.8a5 5 0 0 0 7.1 7.1L13 19.1"/>',
    layers: '<polygon points="12 3 21 8 12 13 3 8 12 3"/><polyline points="3 12.5 12 17.5 21 12.5"/><polyline points="3 17 12 22 21 17"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
    radar: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/><path d="M12 4v3M12 12l5-5"/>',
    shield: '<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/>',
    route: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.5 6H14a3 3 0 0 1 3 3v6.5"/>',
    grip: '<circle cx="9" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
  };
  const chIcon = (name, size = 13) => `<svg class="ch-ico" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${CH_SVG[name] || ''}</svg>`;
  const chPickBtn = (mode, target, title, filter = '') => window.AgentChatPickPath?.btnHtml?.({
    mode,
    target,
    title,
    filter,
    label: '选择',
    cls: 'ch-btn sm ch-pick-btn',
  }) || '';

  const CH_KNOWN_KV_TYPES = new Set(['f16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl']);
  function diagnoseCliCommandPitfallsUi(raw = '', { engine = 'llama', fromIni = false } = {}) {
    const warnings = [];
    if (fromIni || engine !== 'llama') return warnings;
    const text = String(raw || '').trim();
    if (!text) return warnings;
    if (/(?:^|\s)--(?:load-on-startup|load-mode)(?:=|\s|$)/i.test(text)) {
      warnings.push({
        code: 'ini_only_flag',
        message: '检测到 --load-on-startup / --load-mode（部分版本仅支持写入 models.ini，放命令行会报错），建议改用上方 models.ini 模式或移除。',
      });
    }
    if (/(?:^|\s)--(?:mmproj-offload|jinja|mlock|no-mmap|kv-unified|moe-cache-fit|cache-idle-slots)\s+(?:true|false)(?=\s|$)/i.test(text)) {
      warnings.push({
        code: 'bool_literal_on_switch',
        message: '检测到开关参数后带了 true/false（如 --mmproj-offload true），llama-server 命令行开关不能加 true/false，可点下方按钮一键修正。',
      });
    }
    if (/(?:^|\s)--reasoning(?=\s+--)/i.test(text)) {
      warnings.push({
        code: 'bare_reasoning_flag',
        message: '检测到 --reasoning 后面直接跟了下一个 -- 参数，它会把下一个参数吞成自己的值而报错，应写为 --reasoning on 或 --reasoning off。',
      });
    }
    return warnings;
  }
  function cleanCliPitfallsTextUi(raw = '') {
    let s = String(raw || '').trim();
    s = s.replace(/(^|\s)--((?:mmproj-offload|jinja|mlock|no-mmap|kv-unified|moe-cache-fit|cache-idle-slots))\s+true(?=\s|$)/gi, '$1--$2');
    s = s.replace(/(^|\s)--(?:mmproj-offload|jinja|mlock|no-mmap|kv-unified|moe-cache-fit|cache-idle-slots)\s+false(?=\s|$)/gi, ' ');
    s = s.replace(/(^|\s)--reasoning(?=\s+--)/gi, '$1--reasoning on');
    s = s.replace(/(^|\s)--(?:load-on-startup|load-mode)(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?![-])(?:"[^"]*"|'[^']*'|\S+))?/gi, ' ');
    return s.replace(/\s+/g, ' ').trim();
  }
  function tokenizeCliUi(raw) {
    const s = String(raw || '').trim();
    if (!s) return [];
    const out = [];
    let cur = '';
    let quote = '';
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) quote = '';
        else if (ch === '\\' && quote === '"' && i + 1 < s.length && s[i + 1] === '"') { i += 1; cur += s[i]; }
        else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (cur) { out.push(cur); cur = ''; }
      } else {
        cur += ch;
      }
    }
    if (quote) throw new Error('命令中存在未闭合的引号');
    if (cur) out.push(cur);
    return out.slice(0, 120);
  }
  function parseEngineCliCommandUi(raw, engine = 'llama') {
    const input = String(raw || '').trim();
    if (!input) throw new Error('请先粘贴完整启动命令或 models.ini 片段');
    const rawLines = input.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const nonCommentLines = rawLines.filter((l) => !l.startsWith('#') && !l.startsWith(';') && !(l.startsWith('[') && l.endsWith(']')));
    const iniKvCount = nonCommentLines.filter((l) => /^[a-zA-Z0-9_-]+\s*=\s*.+$/.test(l)).length;
    const looksLikeIni = iniKvCount >= 2 && !/^(?:["']?[^"'\s]*(?:llama-server|strata)(?:\.exe)?["']?\s+)?-/i.test(nonCommentLines[0] || '');

    let tokens = [];
    if (looksLikeIni) {
      for (const line of nonCommentLines) {
        const m = /^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/.exec(line);
        if (!m) continue;
        const key = m[1].trim().toLowerCase();
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
        if (val.toLowerCase() === 'true') {
          if (key === 'flash-attn' || key === 'fa') tokens.push('--flash-attn', 'on');
          else if (key === 'reasoning') tokens.push('--reasoning', 'on');
          else tokens.push(`--${key}`);
        } else if (val.toLowerCase() === 'false') {
          if (key === 'flash-attn' || key === 'fa') tokens.push('--flash-attn', 'off');
          else if (key === 'reasoning') tokens.push('--reasoning', 'off');
        } else {
          tokens.push(`--${key}`, val);
        }
      }
    } else {
      const joined = input.replace(/\s*[\\^`]\s*\r?\n\s*/g, ' ').replace(/\r?\n+/g, ' ').trim();
      tokens = tokenizeCliUi(joined);
    }
    if (!tokens.length) throw new Error('未能解析出任何有效启动参数');

    const envPairs = [];
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      envPairs.push(tokens[idx]);
      idx += 1;
    }
    let binPath;
    if (idx < tokens.length && !tokens[idx].startsWith('-')) {
      const first = tokens[idx];
      if (/(?:llama-server|strata)(?:\.exe)?$/i.test(first) || /[\\/]/.test(first)) {
        if (/[\\/]/.test(first)) binPath = first;
        idx += 1;
      }
    }
    const expanded = [];
    for (; idx < tokens.length; idx += 1) {
      const t = tokens[idx];
      if (/^--?[a-zA-Z0-9_-]+=/.test(t)) {
        const eq = t.indexOf('=');
        expanded.push(t.slice(0, eq), t.slice(eq + 1));
      } else {
        expanded.push(t);
      }
    }
    const splitModelPath = (val) => {
      const s = String(val || '').trim();
      const sep = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
      return sep > 0 ? { dir: s.slice(0, sep), file: s.slice(sep + 1) } : { dir: '', file: s };
    };
    const quoteArg = (a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
    const extraTokens = [];

    if (engine === 'strata') {
      const patch = {
        port: 8081,
        ctxSize: 0,
        extraArgs: '',
        ...(envPairs.length ? { envVars: envPairs.join(' ') } : {}),
        ...(binPath ? { binPath } : {}),
      };
      let mappedCount = binPath ? 1 : 0;
      for (let i = 0; i < expanded.length; i += 1) {
        const flag = expanded[i];
        const next = i + 1 < expanded.length ? expanded[i + 1] : '';
        const hasVal = next !== '' && !next.startsWith('-');
        if ((flag === '-m' || flag === '--model') && hasVal) {
          const sp = splitModelPath(next);
          if (sp.dir) patch.modelsDir = sp.dir;
          if (sp.file) patch.selectedModel = sp.file;
          mappedCount += 1; i += 1;
        } else if (flag === '--port' && hasVal && Number.isFinite(Number(next))) {
          patch.port = Math.max(1024, Math.min(65535, Math.round(Number(next))));
          mappedCount += 1; i += 1;
        } else if ((flag === '-c' || flag === '--ctx-size') && hasVal && Number.isFinite(Number(next))) {
          patch.ctxSize = Math.max(0, Math.min(262144, Math.round(Number(next))));
          mappedCount += 1; i += 1;
        } else if (flag === '--host' && hasVal && /^(?:127\.0\.0\.1|localhost)$/i.test(next)) {
          i += 1;
        } else {
          extraTokens.push(quoteArg(flag));
        }
      }
      patch.extraArgs = extraTokens.join(' ').slice(0, 2000);
      return { patch, mappedCount, extraCount: extraTokens.length, fromIni: looksLikeIni };
    }

    const patch = {
      modelsPresetPath: '',
      mmprojPath: '',
      port: 8080,
      ngl: 99,
      ctxSize: 8192,
      disableThinking: false,
      flashAttn: '',
      cacheTypeK: '',
      cacheTypeV: '',
      batchSize: 0,
      ubatchSize: 0,
      parallel: 0,
      threads: 0,
      nCpuMoe: 0,
      splitMode: '',
      tensorSplit: '',
      mainGpu: '',
      jinja: false,
      mlock: false,
      noMmap: false,
      extraArgs: '',
      ...(envPairs.length ? { envVars: envPairs.join(' ') } : {}),
      ...(binPath ? { binPath } : {}),
    };
    let mappedCount = binPath ? 1 : 0;
    for (let i = 0; i < expanded.length; i += 1) {
      const flag = expanded[i];
      const next = i + 1 < expanded.length ? expanded[i + 1] : '';
      const hasVal = next !== '' && !next.startsWith('-');
      if (flag === '--models-preset' && hasVal) {
        patch.modelsPresetPath = next; mappedCount += 1; i += 1;
      } else if ((flag === '-m' || flag === '--model') && hasVal) {
        const sp = splitModelPath(next);
        if (sp.dir) patch.modelsDir = sp.dir;
        if (sp.file) patch.selectedModel = sp.file;
        mappedCount += 1; i += 1;
      } else if ((flag === '--mmproj' || flag === '-mm') && hasVal) {
        patch.mmprojPath = next; mappedCount += 1; i += 1;
      } else if (flag === '--port' && hasVal && Number.isFinite(Number(next))) {
        patch.port = Math.max(1024, Math.min(65535, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-ngl' || flag === '--gpu-layers' || flag === '--n-gpu-layers') && hasVal && Number.isFinite(Number(next))) {
        patch.ngl = Math.max(0, Math.min(999, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-c' || flag === '--ctx-size') && hasVal && Number.isFinite(Number(next))) {
        patch.ctxSize = Math.max(512, Math.min(262144, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if (flag === '-fa' || flag === '--flash-attn') {
        if (hasVal && /^(?:on|off|auto|1|0|true|false)$/i.test(next)) {
          const v = next.toLowerCase();
          patch.flashAttn = (v === '1' || v === 'true') ? 'on' : ((v === '0' || v === 'false') ? 'off' : v);
          i += 1;
        } else {
          patch.flashAttn = 'on';
        }
        mappedCount += 1;
      } else if ((flag === '-ctk' || flag === '--cache-type-k') && hasVal && CH_KNOWN_KV_TYPES.has(next.toLowerCase())) {
        patch.cacheTypeK = next.toLowerCase(); mappedCount += 1; i += 1;
      } else if ((flag === '-ctv' || flag === '--cache-type-v') && hasVal && CH_KNOWN_KV_TYPES.has(next.toLowerCase())) {
        patch.cacheTypeV = next.toLowerCase(); mappedCount += 1; i += 1;
      } else if ((flag === '-b' || flag === '--batch-size') && hasVal && Number.isFinite(Number(next))) {
        patch.batchSize = Math.max(0, Math.min(32768, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-ub' || flag === '--ubatch-size') && hasVal && Number.isFinite(Number(next))) {
        patch.ubatchSize = Math.max(0, Math.min(32768, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-np' || flag === '--parallel') && hasVal && Number.isFinite(Number(next))) {
        patch.parallel = Math.max(0, Math.min(64, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-t' || flag === '--threads') && hasVal && Number.isFinite(Number(next))) {
        patch.threads = Math.max(0, Math.min(256, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if (flag === '--n-cpu-moe' && hasVal && Number.isFinite(Number(next))) {
        patch.nCpuMoe = Math.max(0, Math.min(256, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-sm' || flag === '--split-mode') && hasVal && ['layer', 'row', 'none'].includes(next.toLowerCase())) {
        patch.splitMode = next.toLowerCase(); mappedCount += 1; i += 1;
      } else if ((flag === '-ts' || flag === '--tensor-split') && hasVal) {
        patch.tensorSplit = next; mappedCount += 1; i += 1;
      } else if ((flag === '-mg' || flag === '--main-gpu') && hasVal && Number.isFinite(Number(next))) {
        patch.mainGpu = String(Math.round(Number(next))); mappedCount += 1; i += 1;
      } else if (flag === '--jinja') {
        patch.jinja = true; mappedCount += 1;
      } else if (flag === '--mlock') {
        patch.mlock = true; mappedCount += 1;
      } else if (flag === '--no-mmap') {
        patch.noMmap = true; mappedCount += 1;
      } else if (flag === '--reasoning-budget' && hasVal && Number(next) === 0) {
        patch.disableThinking = true; mappedCount += 1; i += 1;
      } else if (flag === '--host' && hasVal && /^(?:127\.0\.0\.1|localhost)$/i.test(next)) {
        i += 1;
      } else {
        extraTokens.push(quoteArg(flag));
      }
    }
    patch.extraArgs = extraTokens.join(' ').slice(0, 2000);
    return {
      patch,
      mappedCount,
      extraCount: extraTokens.length,
      fromIni: looksLikeIni,
      warnings: diagnoseCliCommandPitfallsUi(input, { engine, fromIni: looksLikeIni }),
    };
  }

  function fmtGB(mb) {
    const n = Number(mb);
    if (!Number.isFinite(n) || n <= 0) return '0.0 GB';
    return `${(n / 1024).toFixed(1)} GB`;
  }

  function fmtTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    const p = (v) => String(v).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function showToast(msg, isErr = false) {
    const old = document.getElementById('ch-floating-toast');
    if (old) old.remove();
    if (state.toastTimer) clearTimeout(state.toastTimer);
    const el = document.createElement('div');
    el.id = 'ch-floating-toast';
    el.className = `ch-toast${isErr ? ' is-err' : ''}`;
    el.textContent = isErr ? window.AgentChatUX?.explain(msg,'compute') || msg : String(msg || '');
    document.body.appendChild(el);
    state.toastTimer = setTimeout(() => el.remove(), 3200);
  }

  function getAuthToken() {
    try {
      return localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    } catch {
      return '';
    }
  }

  function localBridgeUrl(raw) {
    try {
      const url = new URL(raw);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
      return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.origin : '';
    } catch { return ''; }
  }

  async function resolveBridge(forceRefresh = false) {
    if (!forceRefresh && state.bridgeHost && state.bridgeToken) {
      return { host: state.bridgeHost, token: state.bridgeToken };
    }
    if (window.AgentChatCollabBridge?.ensureDesktopCollabBridge) {
      try { await window.AgentChatCollabBridge.ensureDesktopCollabBridge(); } catch {}
    }
    if (window.AgentChatDesktop?.collabBridge) {
      try {
        const b = await window.AgentChatDesktop.collabBridge();
        const rawUrl = localBridgeUrl(b?.baseUrl || b?.url);
        const rawTok = String(b?.token || b?.localToken || '');
        if (rawUrl && rawTok) {
          state.bridgeHost = rawUrl;
          state.bridgeToken = rawTok;
          try {
            localStorage.setItem(LOCAL_HOST_KEY, state.bridgeHost);
            localStorage.setItem(LOCAL_TOKEN_KEY, state.bridgeToken);
          } catch {}
          return { host: state.bridgeHost, token: state.bridgeToken };
        }
      } catch {}
    }
    try {
      const savedHost = localBridgeUrl(localStorage.getItem(LOCAL_HOST_KEY));
      const savedToken = localStorage.getItem(LOCAL_TOKEN_KEY) || '';
      if (savedHost && savedToken) {
        state.bridgeHost = savedHost;
        state.bridgeToken = savedToken;
        return { host: savedHost, token: savedToken };
      }
    } catch {}
    return { host: '', token: '' };
  }

  async function computeApi(path, opts = {}, retryAuth = true) {
    const reqOpts = {
      ...opts,
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
      cache: 'no-store',
      signal: opts.signal || AbortSignal.timeout(path.endsWith('/overview') || path.includes('/overview?') ? 20000 : 180000),
    };

    const bridge = await resolveBridge(false);
    let resp;
    if (bridge.host && bridge.token) {
      resp = await fetch(`${bridge.host}${path}`, {
        ...reqOpts,
        credentials: 'omit',
        redirect: 'error',
        targetAddressSpace: 'loopback',
        headers: {
          ...reqOpts.headers,
          Authorization: `Bearer ${bridge.token}`,
        },
      });
    } else if (window.AgentChatCollabBridge?.collabFetch) {
      const out = await window.AgentChatCollabBridge.collabFetch(path, reqOpts);
      resp = out?.resp || out;
    } else {
      const userToken = getAuthToken();
      resp = await fetch(path, {
        ...reqOpts,
        headers: {
          ...reqOpts.headers,
          ...(userToken ? { Authorization: `Bearer ${userToken}` } : {}),
        },
      });
    }

    if (resp.status === 401 && retryAuth && window.AgentChatDesktop?.collabBridge) {
      state.bridgeHost = '';
      state.bridgeToken = '';
      await resolveBridge(true);
      return computeApi(path, opts, false);
    }

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      throw new Error(data?.error || `请求失败 (${resp.status})`);
    }
    return data;
  }

  function gaugeColor(val, kind) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '#666b73';
    if (kind === 'temp') {
      if (val >= 85) return '#e05a5a';
      if (val >= 74) return '#e5a93c';
      return '#46bf72';
    }
    if (val >= 92) return '#e05a5a';
    if (val >= 80) return '#e5a93c';
    return '#46bf72';
  }

  function renderArcGauge({ value, max = 100, unit = '%', label = '', subLabel = '', kind = 'pct' }) {
    const num = Number.isFinite(Number(value)) ? Number(value) : null;
    const pct = num === null ? 0 : Math.max(0, Math.min(100, (num / max) * 100));
    const r = 40;
    const circ = 2 * Math.PI * r;
    const arcLen = circ * (240 / 360);
    const dashOffset = arcLen * (1 - pct / 100);
    const color = gaugeColor(num, kind);
    const displayVal = num === null ? '--' : `${Math.round(num)}`;

    return `
      <div class="ch-gauge-box ch-gauge-row">
        <svg class="ch-gauge-svg" viewBox="0 0 104 82" aria-label="${esc(label)}">
          <g transform="translate(52, 50) rotate(150)">
            <circle class="ch-gauge-track" r="${r}" cx="0" cy="0"
              stroke-dasharray="${arcLen.toFixed(1)} ${circ.toFixed(1)}" />
            <circle class="ch-gauge-arc" r="${r}" cx="0" cy="0"
              stroke="${color}"
              stroke-dasharray="${arcLen.toFixed(1)} ${circ.toFixed(1)}"
              stroke-dashoffset="${dashOffset.toFixed(1)}" />
          </g>
          <text class="ch-gauge-val" x="52" y="51" text-anchor="middle">${esc(displayVal)}</text>
          <text class="ch-gauge-unit" x="52" y="65" text-anchor="middle">${esc(unit)}</text>
        </svg>
        <div class="ch-gauge-info">
          <div class="ch-gauge-label">${esc(label)}</div>
          <div class="ch-gauge-big" style="color:${color};">${esc(displayVal)}<span>${esc(unit)}</span></div>
          <div class="ch-gauge-sub">${esc(subLabel || (kind === 'temp' ? '温控正常' : '实时采样'))}</div>
        </div>
      </div>
    `;
  }

  function renderSparkline(points, key, color, maxVal = 100) {
    const vals = (Array.isArray(points) ? points : [])
      .map((p) => Number(p?.[key]))
      .filter((v) => Number.isFinite(v));
    if (vals.length < 2) {
      return `<svg class="ch-spark-svg" viewBox="0 0 240 40"><line x1="0" y1="36" x2="240" y2="36" stroke="rgba(255,255,255,0.08)" stroke-width="1"/></svg>`;
    }
    const w = 240;
    const h = 40;
    const step = w / Math.max(1, vals.length - 1);
    const coords = vals.map((v, i) => {
      const x = (i * step).toFixed(1);
      const y = (h - 4 - (Math.max(0, Math.min(maxVal, v)) / maxVal) * (h - 10)).toFixed(1);
      return `${x},${y}`;
    });
    const linePts = coords.join(' ');
    const areaPts = `0,${h} ${linePts} ${w},${h}`;
    return `
      <svg class="ch-spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <polygon points="${areaPts}" fill="${color}" fill-opacity="0.12" />
        <polyline points="${linePts}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" />
      </svg>
    `;
  }

  function buildGpuLiveParts(gpu, breakdown) {
    const bd = breakdown || { totalMB: gpu.memTotalMB || 0, usedMB: gpu.memUsedMB || 0, freeMB: Math.max(0, (gpu.memTotalMB || 0) - (gpu.memUsedMB || 0)), segments: [] };
    const totalMB = Math.max(1, bd.totalMB || gpu.memTotalMB || 1);
    const segsHtml = (bd.segments || [])
      .filter((s) => s.mb > 0)
      .map((s) => {
        const w = Math.max(1.2, (s.mb / totalMB) * 100);
        return `<div class="ch-vram-seg seg-${esc(s.key)}" style="width:${w.toFixed(2)}%" title="${esc(s.label)}: ${esc(fmtGB(s.mb))}"></div>`;
      })
      .join('');

    const legendItems = (bd.segments || [])
      .filter((s) => s.mb > 0 || s.key === 'comfy' || s.key === 'ollama')
      .map((s) => `<span class="ch-leg-item"><i class="ch-leg-dot seg-${esc(s.key)}"></i>${esc(s.label)} <b>${esc(fmtGB(s.mb))}</b></span>`)
      .join('');

    const powerText = gpu.powerDrawW !== null
      ? `${gpu.powerDrawW}W${gpu.powerLimitW ? ` / ${Math.round(gpu.powerLimitW)}W` : ''}`
      : '--';
    const fanText = gpu.fanPct !== null ? `${gpu.fanPct}%` : '--';

    const metaHtml = `<span>功耗 <b>${esc(powerText)}</b></span><span>风扇 <b>${esc(fanText)}</b></span>`;
    const gaugesHtml = `
      ${renderArcGauge({ value: gpu.utilPct, max: 100, unit: '%', label: '核心负载', subLabel: `功耗 ${powerText}`, kind: 'pct' })}
      ${renderArcGauge({ value: gpu.tempC, max: 100, unit: '°C', label: '核心温度', subLabel: `风扇 ${fanText}`, kind: 'temp' })}
      ${renderArcGauge({ value: gpu.vramPct, max: 100, unit: '%', label: '显存占用', subLabel: `${fmtGB(gpu.memUsedMB)} / ${fmtGB(gpu.memTotalMB)}`, kind: 'pct' })}
    `;
    const vramHtml = `
      <div class="ch-vram-top">
        <span>引擎级显存分布</span>
        <span>已用 <b>${esc(fmtGB(bd.usedMB))}</b> / 总计 ${esc(fmtGB(bd.totalMB))}</span>
      </div>
      <div class="ch-vram-bar">${segsHtml}</div>
      <div class="ch-vram-legend">
        ${legendItems}
        <span class="ch-leg-item"><i class="ch-leg-dot seg-free"></i>空闲可用 <b>${esc(fmtGB(bd.freeMB))}</b></span>
      </div>
    `;
    return { powerText, fanText, metaHtml, gaugesHtml, vramHtml };
  }

  function renderGpuCard(gpu, breakdown, history, powerRange) {
    const liveParts = buildGpuLiveParts(gpu, breakdown);

    const minW = powerRange?.minW || null;
    const maxW = powerRange?.maxW || null;
    const defW = powerRange?.defaultW || (gpu.powerLimitW ? Math.round(gpu.powerLimitW) : null);
    const curLimW = powerRange?.limitW || (gpu.powerLimitW ? Math.round(gpu.powerLimitW) : null);
    const draftW = state.powerDraftByGpu[gpu.index] ?? curLimW ?? defW;
    const isDirty = curLimW !== null && draftW !== curLimW;
    const quietW = (minW && maxW) ? Math.round(minW + (maxW - minW) * 0.22) : null;

    const powerSliderHtml = (minW && maxW && maxW > minW) ? `
      <div class="ch-pl-box">
        <div class="ch-pl-head">
          <span>GPU 功耗墙调谐 (改完点「保存并应用」才生效)</span>
          <span>
            当前 <b>${esc(curLimW)}W</b> → 目标 <b id="ch-pl-val-${gpu.index}">${esc(draftW)}W</b>
            ${isDirty ? '<span class="ch-status-chip" style="color:#f0b84b;border-color:rgba(229,169,60,0.45);margin-left:4px;">草稿未保存</span>' : ''}
          </span>
        </div>
        <div class="ch-pl-row">
          <input type="range" class="ch-range" data-ch-pl-slider="${gpu.index}" min="${minW}" max="${maxW}" step="5" value="${esc(draftW)}" />
          ${isDirty ? `<button type="button" class="ch-btn sm" data-ch-pl-reset="${gpu.index}" ${state.busyAction ? 'disabled' : ''}>重置</button>` : ''}
          <button type="button" class="ch-btn sm primary" data-ch-pl-apply="${gpu.index}" data-ch-pl-def="${defW || curLimW || maxW}" ${state.busyAction || !isDirty ? 'disabled' : ''}>保存并应用</button>
        </div>
        <div class="ch-pl-presets">
          ${quietW ? `<button type="button" class="ch-btn sm" data-ch-pl-preset="${gpu.index}:${quietW}">预设：静音 ${quietW}W</button>` : ''}
          ${defW ? `<button type="button" class="ch-btn sm" data-ch-pl-preset="${gpu.index}:${defW}">预设：默认 ${defW}W</button>` : ''}
          <button type="button" class="ch-btn sm" data-ch-pl-preset="${gpu.index}:${maxW}">预设：满血 ${maxW}W</button>
          <span style="font-size:11px;color:var(--muted-text,#949494);margin-left:auto;">硬件范围 ${minW}W ~ ${maxW}W</span>
        </div>
      </div>
    ` : '';

    return `
      <article class="ch-card ch-gpu-card" data-gpu-index="${gpu.index}">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">GPU ${gpu.index}</span>
            <span class="ch-gpu-name" title="${esc(gpu.name)}">${esc(gpu.name)}</span>
          </div>
          <div class="ch-gpu-meta">${liveParts.metaHtml}</div>
        </div>
        <div class="ch-gauges">${liveParts.gaugesHtml}</div>
        <div class="ch-vram-block">${liveParts.vramHtml}</div>
        ${powerSliderHtml}
        <div class="ch-spark-row">
          ${renderSparkline(history, 'maxGpuUtilPct', '#46bf72', 100)}
        </div>
      </article>
    `;
  }

  function renderSystemMetrics(hw) {
    const history = Array.isArray(hw?.history) ? hw.history : [];
    const cpuPct = hw?.cpu?.utilPct ?? null;
    const ramPct = hw?.ram?.usedPct ?? null;
    return `
            <div class="ch-sys-card">
              <div class="ch-sys-top">
                <span class="ch-sys-label">处理器 · CPU</span>
                <span class="ch-sys-val">${cpuPct !== null ? `${cpuPct}%` : '--'}</span>
              </div>
              <div class="ch-sys-sub" title="${esc(hw?.cpu?.model || '')}">${esc(hw?.cpu?.model || '采集中…')}${hw?.cpu?.cores ? ` · ${hw.cpu.cores} 线程` : ''}</div>
              <div class="ch-bar-track"><div class="ch-bar-fill" style="width:${cpuPct !== null ? Math.min(100, cpuPct) : 0}%"></div></div>
              ${renderSparkline(history, 'cpuPct', '#46bf72', 100)}
            </div>
            <div class="ch-sys-card">
              <div class="ch-sys-top">
                <span class="ch-sys-label">系统内存 · RAM</span>
                <span class="ch-sys-val">${ramPct !== null ? `${ramPct}%` : '--'}</span>
              </div>
              <div class="ch-sys-sub">${hw?.ram ? `已用 ${hw.ram.usedGB} GB / 共 ${hw.ram.totalGB} GB` : '采集中…'}</div>
              <div class="ch-bar-track"><div class="ch-bar-fill" style="width:${ramPct !== null ? Math.min(100, ramPct) : 0}%;background:#5b9cf6;"></div></div>
              ${renderSparkline(history, 'ramPct', '#5b9cf6', 100)}
    `;
  }

  function renderOverviewTab(ov) {
    const hw = ov?.hardware;
    const engines = ov?.engines;
    const profiles = ov?.profiles?.length ? ov.profiles : [
      { id: 'balanced', name: '平衡调度', tagline: '聊天与生图按需自动让位显存' },
      { id: 'chat', name: '对话优先', tagline: '本机 LLM 常驻显存，ComfyUI 空闲释放' },
      { id: 'creative', name: '创作优先', tagline: 'ComfyUI 常驻显存，出图前自动卸载 LLM' },
      { id: 'standby', name: '节能清场', tagline: '释放全部本地 AI 显存，显卡回归低温待机' },
    ];
    const activeProfile = ov?.profile || 'balanced';
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus.filter(Boolean) : [];
    const breakdowns = Array.isArray(ov?.vramBreakdown) ? ov.vramBreakdown : [];
    const powerRanges = ov?.gpuPowerRanges || {};
    const gpuProcs = Array.isArray(ov?.gpuProcesses) ? ov.gpuProcesses : [];
    const alerts = Array.isArray(ov?.alerts) ? ov.alerts : [];
    const history = Array.isArray(hw?.history) ? hw.history : [];

    const comfy = engines?.comfy || { online: false, vramMB: 0, queueRunning: 0, queuePending: 0, version: '' };
    const ollama = engines?.ollama || { online: false, vramMB: 0, loadedModels: [], installedCount: 0 };
    const llama = engines?.llama || { online: false, activeModel: '', managedRunning: false };
    const strata = engines?.strata || { online: false, activeModel: '', managedRunning: false, url: 'http://127.0.0.1:8081' };
    const logs = Array.isArray(ov?.logs) ? ov.logs : [];

    const catLabel = (c) => ({
      'ai-comfy': 'AI 引擎',
      'ai-ollama': 'Ollama',
      'ai-llama': 'llama.cpp',
      'ai-strata': 'Strata',
      agentchat: 'Agent Chat',
      browser: '浏览器',
      system: '系统',
      other: '其他',
    }[c] || '进程');

    return `
      ${alerts.length ? `<div class="ch-alert-banner">${alerts.map((a) => `<div>${esc(a.message)}</div>`).join('')}</div>` : ''}

      <div class="ch-ux-label">显存模式 <span>按当前用途选择，让聊天和创作共用显卡</span></div>
      <section class="ch-profile-bar">
        ${profiles.map((p) => `
          <button type="button" class="ch-profile-btn ${activeProfile === p.id ? 'active' : ''}" data-ch-profile="${esc(p.id)}" ${state.busyAction || !ov ? 'disabled' : ''}>
            <span class="ch-profile-head"><span>${esc(p.name)}</span><i class="ch-profile-ind"></i></span>
            <span class="ch-profile-desc" title="${esc(p.tagline)}">${esc(({balanced:'聊天和出图按需分配',chat:'优先保留聊天模型',creative:'为出图腾出显存',standby:'释放闲置显存，降低功耗'})[p.id]||p.tagline)}</span>
          </button>
        `).join('')}
      </section>

      <div class="ch-overview-bento">
        <div class="ch-bento-col">
          <section>
            <div class="ch-sec-head" style="margin-bottom:7px;">
              <span class="ch-sec-title">显卡状态与功耗设置</span>
            </div>
            ${gpus.length
              ? `<div class="ch-gpu-grid">${gpus.map((g, i) => renderGpuCard(g, breakdowns[i], history, powerRanges[g.index])).join('')}</div>`
              : `<div class="ch-empty">${state.error ? '暂无法读取本机显卡信息（请确认客户端本机协作引擎在线）' : '未检测到 NVIDIA 独立显卡，已自动切换为 CPU 与内存监控模式。'}</div>`}
          </section>

          ${gpuProcs.length ? `
            <details class="ch-card ch-collapse-card" data-ux-pref="compute.gpu.processes">
              <summary class="ch-collapse-sum">
                <span class="ch-sec-title">GPU 活跃进程透视 · ACTIVE GPU PROCESSES (${gpuProcs.length})</span>
                <span class="ch-status-chip">展开查看</span>
              </summary>
              <div class="ch-proc-grid" style="margin-top:8px;">
                ${gpuProcs.map((p) => `
                  <span class="ch-proc-chip cat-${esc(p.category)}">
                    <span class="ch-proc-tag">${esc(catLabel(p.category))}</span>
                    <span>${esc(p.name)}</span>
                    ${p.count > 1 ? `<span style="color:var(--muted-text,#949494);">×${p.count}</span>` : ''}
                    ${p.vramMB > 0 ? `<b>${esc(fmtGB(p.vramMB))}</b>` : ''}
                  </span>
                `).join('')}
              </div>
            </details>
          ` : ''}

          <details class="ch-log-card ch-collapse-card" data-ux-pref="compute.overview.logs">
            <summary class="ch-collapse-sum">
              <span class="ch-sec-title">显存调度日志 · ORCHESTRATOR LOG (${logs.length})</span>
              <span class="ch-status-chip">展开日志</span>
            </summary>
            <div class="ch-log-list" style="margin-top:8px;">
              ${logs.length
                ? logs.slice(0, 8).map((l) => `<div class="ch-log-item"><span class="ch-log-ts">${esc(fmtTime(l.ts))}</span><span>${esc(l.message)}</span></div>`).join('')
                : '<div class="ch-log-item"><span class="ch-log-ts">--:--:--</span><span>算力中枢已就绪，等待情景切换或显存调度指令。</span></div>'}
            </div>
          </details>
        </div>

        <div class="ch-bento-col">
          <section class="ch-sys-grid">
            ${renderSystemMetrics(hw)}
            </div>
          </section>

          <section>
            <div class="ch-sec-head" style="margin-bottom:7px;">
              <span class="ch-sec-title">本机 AI 引擎总控 · LOCAL ENGINES</span>
            </div>
            <div class="ch-engine-grid ch-engine-grid-2">
              <article class="ch-engine-card">
                <div class="ch-engine-head">
                  <span class="ch-engine-name">ComfyUI 创作引擎</span>
                  <span class="ch-status-chip ${comfy.online ? 'online' : ''}">${comfy.online ? '在线' : '离线'}</span>
                </div>
                <div class="ch-engine-body">
                  <div>显存 <b>${esc(fmtGB(comfy.vramMB))}</b> · 队列 <b>${comfy.queueKnown === false ? '探测中' : `${comfy.queueRunning || 0} 运行 · ${comfy.queuePending || 0} 排队`}</b></div>
                </div>
                <div class="ch-engine-foot">
                  <button type="button" class="ch-btn xs" data-ch-release="comfy" ${!comfy.online || state.busyAction ? 'disabled' : ''}>释放显存</button>
                  <button type="button" class="ch-btn xs" id="ch-goto-comfy">打开创作台</button>
                </div>
              </article>

              <article class="ch-engine-card">
                <div class="ch-engine-head">
                  <span class="ch-engine-name">Ollama 本地模型</span>
                  <span class="ch-status-chip ${ollama.online ? 'online' : ''}">${ollama.online ? '在线' : '未运行'}</span>
                </div>
                <div class="ch-engine-body">
                  <div>显存 <b>${esc(fmtGB(ollama.vramMB))}</b> · 已安装 <b>${ollama.installedCount || 0} 个</b></div>
                  <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${ollama.loadedModels?.length ? `运行中：<b>${esc(ollama.loadedModels.map((m) => m.name).join(', '))}</b>` : '当前无驻留模型'}</div>
                </div>
                <div class="ch-engine-foot">
                  <button type="button" class="ch-btn xs" data-ch-tab-jump="engines">管理模型</button>
                  <button type="button" class="ch-btn xs" data-ch-release="ollama" ${!ollama.online || !(ollama.loadedModels?.length) || state.busyAction ? 'disabled' : ''}>卸载显存</button>
                </div>
              </article>

              <article class="ch-engine-card">
                <div class="ch-engine-head">
                  <span class="ch-engine-name">llama-server</span>
                  <span class="ch-status-chip ${llama.online ? 'online' : ''}">${llama.online ? '在线' : llama.failure ? '启动失败' : (llama.managedRunning || llama.status === 'starting') ? '加载中…' : '未运行'}</span>
                </div>
                <div class="ch-engine-body">
                  <div>地址 <b>${esc(llama.url || 'http://127.0.0.1:8080')}</b></div>
                  <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">模型 <b>${esc(llama.activeModel || '未加载')}</b></div>
                </div>
                <div class="ch-engine-foot">
                  <button type="button" class="ch-btn xs" data-ch-tab-jump="settings">GGUF 启动器</button>
                  ${llama.managedRunning ? `<button type="button" class="ch-btn xs" id="ch-quick-stop-llama" ${state.busyAction ? 'disabled' : ''}>停止</button>` : ''}
                </div>
              </article>

              <article class="ch-engine-card">
                <div class="ch-engine-head">
                  <span class="ch-engine-name">Strata 引擎</span>
                  <span class="ch-status-chip ${strata.online ? 'online' : ''}">${strata.online ? '在线' : (strata.managedRunning ? '启动中' : '未运行')}</span>
                </div>
                <div class="ch-engine-body">
                  <div>地址 <b>${esc(strata.url || 'http://127.0.0.1:8081')}</b></div>
                  <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">模型 <b>${esc(strata.activeModel || '未加载')}</b></div>
                </div>
                <div class="ch-engine-foot">
                  <button type="button" class="ch-btn xs" data-ch-tab-jump="settings">Strata 启动器</button>
                  ${strata.managedRunning ? `<button type="button" class="ch-btn xs" id="ch-quick-stop-strata" ${state.busyAction ? 'disabled' : ''}>停止</button>` : ''}
                </div>
              </article>
            </div>
          </section>

          <details class="ch-log-card ch-collapse-card" data-ux-pref="compute.console.logs">
            <summary class="ch-collapse-sum">
              <span class="ch-sec-title">本机 AI 端口与服务健康矩阵 · PORT MATRIX</span>
              <span class="ch-status-chip online">${(Array.isArray(ov?.portMatrix) ? ov.portMatrix.filter((x) => x.online).length : 0)} / ${(Array.isArray(ov?.portMatrix) ? ov.portMatrix.length : 0)} 在线</span>
            </summary>
            <div class="ch-port-grid ch-port-grid-compact" style="margin-top:8px;">
              ${(Array.isArray(ov?.portMatrix) ? ov.portMatrix : []).map((pm) => `
                <div class="ch-port-item ${pm.online ? 'online' : ''}">
                  <div style="min-width:0;overflow:hidden;">
                    <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(pm.name)}</div>
                    <div style="font-size:10.5px;color:var(--muted-text,#949494);">${esc(pm.url)}</div>
                  </div>
                  <span class="ch-status-chip ${pm.online ? 'online' : ''}">${pm.online ? `${pm.latencyMs || 1}ms` : '离线'}</span>
                </div>
              `).join('')}
            </div>
          </details>
        </div>
      </div>
    `;
  }

  function estimateModelSizeGB(nameOrId = '') {
    const s = String(nameOrId || '');
    const m = s.match(/(\d+(?:\.\d+)?)\s*b\b/i);
    if (!m) return 8;
    const b = Number(m[1]);
    if (!Number.isFinite(b) || b <= 0) return 8;
    // Q4_K_M rough footprint ~0.62 GB per billion params + KV cache
    return Math.round(b * 0.62 * 10) / 10;
  }

  function scoreModelForDevice(model, hw) {
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus.filter(Boolean) : [];
    const totalVramGB = gpus.reduce((s, g) => s + ((Number(g.memTotalMB) || 0) / 1024), 0);
    const ramGB = Number(hw?.ram?.totalGB) || 16;
    const reqGB = Number(model?.vramGB) || estimateModelSizeGB(model?.id || model?.repo || model?.name);
    const isMoe = Boolean(model?.isMoe || /-a\d+b|moe|flash-next|scout/i.test(`${model?.id || ''} ${model?.name || ''}`));
    const strataReady = Boolean(model?.strataReady || (isMoe && reqGB >= 14));

    if (totalVramGB > 0 && reqGB <= totalVramGB * 0.85) {
      const bonus = reqGB >= totalVramGB * 0.4 ? 3 : 0;
      return { score: Math.min(99, 95 + bonus), tier: 'ideal', label: '满血直跑', color: '#46bf72', reqGB, strataReady };
    }
    if (totalVramGB > 0 && reqGB <= totalVramGB * 1.05) {
      return { score: 86, tier: 'tight', label: '显存贴合', color: '#63d28b', reqGB, strataReady };
    }
    if (strataReady && totalVramGB >= 8 && (totalVramGB + ramGB * 0.7) >= reqGB * 0.85) {
      return { score: 82, tier: 'strata', label: '⚡ Strata / MoE 推荐', color: '#5b9cf6', reqGB, strataReady: true };
    }
    if ((totalVramGB + ramGB * 0.55) >= reqGB) {
      return { score: isMoe ? 76 : 68, tier: 'hybrid', label: isMoe ? 'MoE 混合卸载' : 'GPU+内存混跑', color: '#e5a93c', reqGB, strataReady };
    }
    return { score: 42, tier: 'heavy', label: '硬件吃紧', color: '#949494', reqGB, strataReady };
  }

  function renderCuratedStoreCardsHtml(ov) {
    const hw = ov?.hardware;
    const ollama = ov?.engines?.ollama || { online: false, models: [] };
    const curated = Array.isArray(ov?.curatedOllamaModels) ? ov.curatedOllamaModels : [];
    const pullJob = ov?.ollamaPullJob || null;
    const installedSet = new Set((ollama.models || []).map((m) => m.name));
    const q = String(state.storeQuery || '').trim().toLowerCase();
    const scored = curated
      .map((c) => ({ ...c, fit: scoreModelForDevice(c, hw) }))
      .filter((c) => {
        if (state.storeCat === 'strata' && !c.strataReady) return false;
        if (state.storeCat !== 'all' && state.storeCat !== 'strata' && c.cat !== state.storeCat) return false;
        if (q && !`${c.id} ${c.name} ${c.tag} ${c.desc}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (state.storeSort === 'fit') {
          return (b.fit.score - a.fit.score) || ((b.downloads || 0) - (a.downloads || 0));
        }
        return ((b.downloads || 0) - (a.downloads || 0)) || (b.fit.score - a.fit.score);
      });
    return scored.length ? scored.map((c) => {
      const has = installedSet.has(c.id);
      const hfRepo = /^hf\.co\//i.test(c.id) ? c.id.replace(/^hf\.co\//i, '').split(':')[0] : '';
      return `
        <div class="ch-store-card">
          <div>
            <div class="ch-engine-head" style="margin-bottom:5px;">
              <b style="font-size:13px;">${esc(c.name)}</b>
              <span class="ch-status-chip" style="color:${c.fit.color};border-color:${c.fit.color}55;background:${c.fit.color}16;">${c.fit.score}分 · ${esc(c.fit.label)}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:5px;">
              <span class="ch-proc-tag">${esc(c.vramHint)}</span>
              <span class="ch-proc-tag">${esc(c.tag)}</span>
            </div>
            <div class="ch-store-desc">${esc(c.desc)}</div>
          </div>
          <div class="ch-engine-foot" style="justify-content:space-between;flex-wrap:wrap;">
            <code style="font-size:10.5px;color:var(--muted-text,#949494);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:130px;" title="${esc(c.id)}">${esc(c.id)}</code>
            <div style="display:inline-flex;gap:5px;">
              ${hfRepo ? `<button type="button" class="ch-btn sm primary" data-ch-gguf-pick="${esc(hfRepo)}">⬇ 直下 GGUF</button>` : ''}
              <button type="button" class="ch-btn sm ${!hfRepo && !has ? 'primary' : ''}" data-ch-ollama-pull="${esc(c.id)}" ${!ollama.online || state.busyAction || pullJob?.active ? 'disabled' : ''}>${has ? 'Ollama 重拉' : 'Ollama 拉取'}</button>
            </div>
          </div>
        </div>
      `;
    }).join('') : '<div class="ch-empty" style="grid-column:1/-1;">没有匹配的预设模型，切到「🌐 全网实时搜 HuggingFace GGUF」可搜全网 10 万+ 魔改模型！</div>';
  }

  function renderStore(ov) {
    const lc = ov?.llamaConfig || {};
    const sc = ov?.strataConfig || {};
    const ollama = ov?.engines?.ollama || { online: false, url: 'http://127.0.0.1:11434', openaiUrl: 'http://127.0.0.1:11434/v1', models: [] };
    const hfMirror = ov?.hfMirrorUrl || 'https://huggingface.co';
    const curated = Array.isArray(ov?.curatedOllamaModels) ? ov.curatedOllamaModels : [];
    const pullJob = ov?.ollamaPullJob || null;
    const dlJob = ov?.ggufDownloadJob || null;
    const installedSet = new Set((ollama.models || []).map((m) => m.name));
    const gp = state.ggufPicker;

    const renderGgufPicker = () => {
      if (!gp.repo) return '';
      return `
        <div class="ch-gguf-picker">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div>
              <b>⬇ 直下模型文件（无需 Ollama）：${esc(gp.repo)}</b>
              <div style="font-size:11px;color:var(--muted-text,#949494);">将保存到：${esc(lc.modelsDir || sc.modelsDir || '默认 GGUF 目录')} · 下载源：${esc(gp.mirror || hfMirror)}</div>
            </div>
            <button type="button" class="ch-btn sm" id="ch-gguf-picker-close">关闭列表</button>
          </div>
          ${gp.loading ? '<div class="ch-empty">正在读取仓库内的 .gguf / .strata 文件列表…</div>'
            : (gp.error ? `<div class="ch-empty">${esc(gp.error)}</div>`
              : (gp.files.length ? `
                <div class="ch-gguf-list">
                  ${gp.files.map((f) => `
                    <div class="ch-gguf-row">
                      <div style="min-width:0;overflow:hidden;">
                        <div style="font-size:12px;font-weight:600;word-break:break-all;">${esc(f.name)}</div>
                        <div style="display:flex;gap:6px;margin-top:3px;flex-wrap:wrap;">
                          ${f.quant ? `<span class="ch-proc-tag">${esc(f.quant)}</span>` : ''}
                          ${f.isMmproj ? '<span class="ch-proc-tag" style="color:#c084fc;">视觉投影 mmproj</span>' : ''}
                          ${f.sizeGB ? `<span class="ch-proc-tag">${f.sizeGB} GB</span>` : ''}
                        </div>
                      </div>
                      <button type="button" class="ch-btn sm primary" data-ch-gguf-dl="${esc(gp.repo)}|${esc(f.path)}" ${state.busyAction || dlJob?.active ? 'disabled' : ''}>⬇ 直下</button>
                    </div>
                  `).join('')}
                </div>
              ` : '<div class="ch-empty">该仓库未发现 .gguf 或 .strata 文件。</div>'))}
        </div>
      `;
    };

    return `
      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">MODEL HUB</span>
            <span class="ch-gpu-name">本地模型商店（GGUF 直下 + Ollama 管理）</span>
            <span class="ch-status-chip ${ollama.online ? 'online' : ''}">${ollama.online ? `Ollama 在线 · ${ollama.models?.length || 0} 个` : '支持免 Ollama 直下 GGUF'}</span>
          </div>
          <div class="ch-gpu-meta">
            <span>OpenAI 兼容地址 <b>${esc(ollama.openaiUrl || 'http://127.0.0.1:11434/v1')}</b></span>
          </div>
        </div>
        ${dlJob ? `
          <div class="ch-pull-bar" style="border-color:rgba(91,156,246,0.42);">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <span>⬇ 直下 GGUF：<b>${esc(dlJob.filename)}</b> · ${esc(dlJob.status || '')}${dlJob.speedMBs ? ` (${dlJob.speedMBs} MB/s)` : ''}${dlJob.error ? `（${esc(dlJob.error)}）` : ''}</span>
              <div style="display:inline-flex;align-items:center;gap:8px;">
                <b>${dlJob.pct}%${dlJob.totalMB ? ` (${fmtGB(dlJob.downloadedMB)} / ${fmtGB(dlJob.totalMB)})` : (dlJob.downloadedMB ? ` (${fmtGB(dlJob.downloadedMB)})` : '')}</b>
                ${dlJob.active ? '<button type="button" class="ch-btn sm" id="ch-gguf-dl-cancel">取消</button>' : ''}
              </div>
            </div>
            <div class="ch-bar-track"><div class="ch-bar-fill" style="width:${dlJob.pct}%;background:#5b9cf6;"></div></div>
            <div style="font-size:11px;color:var(--muted-text,#949494);">保存路径：${esc(dlJob.finalPath || dlJob.destDir || '')}</div>
          </div>
        ` : ''}
        ${pullJob ? `
          <div class="ch-pull-bar">
            <div style="display:flex;justify-content:space-between;gap:8px;">
              <span>Ollama 拉取：<b>${esc(pullJob.model)}</b> · ${esc(pullJob.status || '')}${pullJob.error ? `（${esc(pullJob.error)}）` : ''}</span>
              <b>${pullJob.pct}%${pullJob.totalMB ? ` (${fmtGB(pullJob.completedMB)} / ${fmtGB(pullJob.totalMB)})` : ''}</b>
            </div>
            <div class="ch-bar-track"><div class="ch-bar-fill" style="width:${pullJob.pct}%"></div></div>
          </div>
        ` : ''}
        ${ollama.online && ollama.models?.length
          ? `<div class="ch-model-list">${ollama.models.map((m) => {
            const bench = state.benchByKey[`ollama:${m.name}`];
            return `
              <div class="ch-model-row ${m.loaded ? 'is-loaded' : ''}">
                <div class="ch-model-info">
                  <div class="ch-model-name">
                    <span>${esc(m.name)}</span>
                    ${m.loaded ? `<span class="ch-status-chip online">显存驻留 ${esc(fmtGB(m.vramMB))}</span>` : ''}
                    ${bench ? `<span class="ch-status-chip online">⚡ ${bench.tokensPerSec} tok/s · ${bench.ttftMs}ms</span>` : ''}
                  </div>
                  <div class="ch-model-meta">体积 ${esc(fmtGB(m.sizeMB))}${m.parameterSize ? ` · ${esc(m.parameterSize)}` : ''}${m.quantization ? ` · ${esc(m.quantization)}` : ''}${m.family ? ` · ${esc(m.family)}` : ''}</div>
                </div>
                <div class="ch-model-actions">
                  ${m.loaded
                    ? `<button type="button" class="ch-btn sm" data-ch-ollama-unload="${esc(m.name)}" ${state.busyAction ? 'disabled' : ''}>卸载显存</button>`
                    : `<button type="button" class="ch-btn sm" data-ch-ollama-load="${esc(m.name)}" ${state.busyAction ? 'disabled' : ''}>预热加载</button>`}
                  <button type="button" class="ch-btn sm" data-ch-ollama-bench="${esc(m.name)}" ${state.busyAction ? 'disabled' : ''}>⚡ 测速</button>
                  <button type="button" class="ch-btn sm primary" data-ch-inject-bot="${esc(ollama.openaiUrl || 'http://127.0.0.1:11434/v1')}" data-ch-inject-model="${esc(m.name)}">一键建 Bot</button>
                  <button type="button" class="ch-btn sm" data-ch-copy-endpoint="${esc(ollama.openaiUrl || 'http://127.0.0.1:11434/v1')}" data-ch-copy-model="${esc(m.name)}">复制配置</button>
                  <button type="button" class="ch-btn sm" data-ch-ollama-delete="${esc(m.name)}" ${state.busyAction ? 'disabled' : ''}>删除</button>
                </div>
              </div>
            `;
          }).join('')}</div>`
          : `<div class="ch-empty">${ollama.online ? 'Ollama 已在线，但尚未拉取模型。展开下方商店可直接直下 .gguf 文件给 llama.cpp / Strata，或通过 Ollama 拉取。' : '未运行 Ollama 也能直接用！展开下方模型商店，点「⬇ 直下 GGUF」即可直接下载 .gguf 模型到本地给 llama.cpp / Strata 运行。'}</div>`}

        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:6px;border-top:1px solid var(--line,rgba(255,255,255,0.07));">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <b style="font-size:13px;">本地模型商店（精选 ${curated.length} 款 · 支持免 Ollama 直下 .gguf & HF 镜像源）</b>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <select class="ch-select" id="ch-hf-mirror-sel" style="height:28px;font-size:12px;" title="HuggingFace 搜索与 GGUF 直下镜像源">
              <option value="https://huggingface.co" ${hfMirror === 'https://huggingface.co' ? 'selected' : ''}>源：huggingface.co</option>
              <option value="https://hf-mirror.com" ${hfMirror === 'https://hf-mirror.com' ? 'selected' : ''}>源：hf-mirror.com (国内镜像)</option>
            </select>
            <input type="text" class="ch-input" id="ch-ollama-pull-input" style="width:210px;height:28px;" placeholder="Ollama 拉取名 / hf.co…" />
            <button type="button" class="ch-btn sm" id="ch-ollama-pull-btn" ${!ollama.online || state.busyAction || pullJob?.active ? 'disabled' : ''}>Ollama 拉取</button>
            <button type="button" class="ch-btn sm primary" id="ch-store-toggle">${state.storeExpanded ? '收起商店 ▴' : '展开商店 ▾'}</button>
          </div>
        </div>

        ${state.storeExpanded ? (() => {
          const hw = ov?.hardware;
          const gpus = Array.isArray(hw?.gpus) ? hw.gpus.filter(Boolean) : [];
          const totalVramGB = gpus.reduce((s, g) => s + ((Number(g.memTotalMB) || 0) / 1024), 0);
          const ramGB = Number(hw?.ram?.totalGB) || 0;
          const gpuName = gpus[0]?.name ? gpus[0].name.replace(/^NVIDIA\s+GeForce\s+/i, '') : 'CPU 模式';
          return `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 12px;border-radius:9px;background:rgba(70,191,114,0.07);border:1px solid rgba(70,191,114,0.24);font-size:12px;">
          <span>🖥️ 已识别本机算力：<b>${esc(gpuName)} (${totalVramGB.toFixed(1)} GB 显存)</b> + <b>${ramGB.toFixed(0)} GB 内存</b> · 全显存直跑建议 ≤ ${Math.max(4, Math.floor(totalVramGB * 1.15))}B，使用 <b>llama.cpp (--n-cpu-moe) / Strata 特调内核</b> 可流畅跑 35B~125B MoE！</span>
        </div>
        ${renderGgufPicker()}
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <div class="ch-tabs">
            <button type="button" class="ch-tab-btn ${state.storeMode === 'curated' ? 'active' : ''}" data-ch-store-mode="curated">🔥 精选魔改 & 热门 (${curated.length})</button>
            <button type="button" class="ch-tab-btn ${state.storeMode === 'hf' ? 'active' : ''}" data-ch-store-mode="hf">🌐 全网实时搜 HuggingFace GGUF (10万+)</button>
          </div>
          ${state.storeMode === 'curated' ? `
            <div style="display:flex;gap:6px;align-items:center;">
              <button type="button" class="ch-btn sm ${state.storeSort === 'popular' ? 'primary' : ''}" data-ch-store-sort="popular">🔥 按热门排序</button>
              <button type="button" class="ch-btn sm ${state.storeSort === 'fit' ? 'primary' : ''}" data-ch-store-sort="fit">⭐ 按本机设备评分推荐</button>
            </div>
          ` : ''}
        </div>

        ${state.storeMode === 'curated' ? (() => {
          const cats = [
            ['all', `全部 (${curated.length})`],
            ['mod', '🔥 社区魔改/解限'],
            ['rp', '🎭 酒馆 RP/写作'],
            ['strata', '⚡ Strata / MoE 推荐'],
            ['general', '全能主力'],
            ['reasoning', '深度推理'],
            ['coding', '代码编程'],
            ['vision', '视觉多模态'],
            ['fast', '轻量极速'],
            ['embed', '向量嵌入'],
          ];
          return `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:2px;">
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${cats.map(([k, lbl]) => `<button type="button" class="ch-btn sm ${state.storeCat === k ? 'primary' : ''}" data-ch-store-cat="${k}">${esc(lbl)}</button>`).join('')}
              </div>
              <input type="text" class="ch-input" id="ch-store-search" style="width:200px;height:28px;" value="${esc(state.storeQuery || '')}" placeholder="筛选模型（如 qwen4 / 魔改）…" />
            </div>
            <div class="ch-store-grid" id="ch-curated-store-grid">
              ${renderCuratedStoreCardsHtml(ov)}
            </div>
          `;
        })() : (() => {
          const hs = state.hfSearch;
          const hotChips = [
            ['', '全网总榜'],
            ['Strata', '⚡ Strata 专版'],
            ['DeepSeek-V4', 'DeepSeek-V4'],
            ['abliterated', '去审查魔改'],
            ['uncensored', '解限版'],
            ['roleplay', '酒馆 RP'],
            ['Qwen4', 'Qwen4'],
            ['Qwen3.8-Flash-Next', '125B Flash-Next'],
            ['GLM-4.5', 'GLM-4.5 MoE'],
            ['gemma-4', 'Gemma 4'],
            ['TheDrummer', 'TheDrummer'],
            ['huihui-ai', 'huihui-ai'],
            ['unsloth', 'Unsloth'],
            ['coder', '编程专用'],
          ];
          const fmtDl = (n) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
          return `
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <input type="text" class="ch-input" id="ch-hf-q" style="flex:1;min-width:200px;height:32px;" value="${esc(hs.query)}" placeholder="搜索全网 HuggingFace GGUF 模型（作者 / 架构 / 魔改关键词）…" />
              <select class="ch-select" id="ch-hf-sort" style="height:32px;">
                <option value="downloads" ${hs.sort === 'downloads' ? 'selected' : ''}>按下载量最高</option>
                <option value="trendingScore" ${hs.sort === 'trendingScore' ? 'selected' : ''}>按近期最火</option>
                <option value="likes" ${hs.sort === 'likes' ? 'selected' : ''}>按点赞最多</option>
              </select>
              <select class="ch-select" id="ch-hf-quant" style="height:32px;" title="Ollama 拉取 HuggingFace GGUF 时默认选用的量化精度">
                ${['Q4_K_M', 'Q5_K_M', 'Q6_K', 'Q8_0', 'UD-Q4_K_XL'].map((q) => `<option value="${q}" ${hs.quant === q ? 'selected' : ''}>Ollama量化: ${q}</option>`).join('')}
              </select>
              <button type="button" class="ch-btn sm primary" id="ch-hf-go" ${hs.loading ? 'disabled' : ''}>${hs.loading ? '搜索中…' : '🔍 实时搜索'}</button>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${hotChips.map(([kw, lbl]) => `<button type="button" class="ch-btn sm ${hs.query === kw ? 'primary' : ''}" data-ch-hf-chip="${esc(kw)}">${esc(lbl)}</button>`).join('')}
            </div>
            ${hs.error ? `<div class="ch-empty">${esc(hs.error)}</div>` : (hs.loading ? '<div class="ch-empty">正在实时检索 HuggingFace 全球 GGUF 模型库…</div>' : (hs.results.length ? `
              <div class="ch-store-grid">
                ${hs.results.map((m) => {
                  const pullTag = `hf.co/${m.id}:${hs.quant}`;
                  const fit = scoreModelForDevice(m, hw);
                  return `
                    <div class="ch-store-card">
                      <div>
                        <div class="ch-engine-head" style="margin-bottom:5px;">
                          <b style="font-size:12.5px;word-break:break-all;">${esc(m.repo)}</b>
                          <span class="ch-status-chip" style="color:${fit.color};border-color:${fit.color}55;background:${fit.color}16;">${fit.score}分 · ${esc(fit.label)}</span>
                        </div>
                        <div class="ch-store-desc">⬇ ${esc(fmtDl(m.downloads))} · 作者 <b>${esc(m.author)}</b> · ♥ ${m.likes}</div>
                      </div>
                      <div class="ch-engine-foot" style="justify-content:space-between;flex-wrap:wrap;">
                        <a href="${esc(m.hfUrl)}" target="_blank" rel="noopener" class="ch-btn sm" style="text-decoration:none;">HF ↗</a>
                        <div style="display:inline-flex;gap:5px;">
                          <button type="button" class="ch-btn sm primary" data-ch-gguf-pick="${esc(m.id)}">⬇ 直下 GGUF</button>
                          <button type="button" class="ch-btn sm" data-ch-ollama-pull="${esc(pullTag)}" ${!ollama.online || state.busyAction || pullJob?.active ? 'disabled' : ''}>Ollama</button>
                        </div>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            ` : '<div class="ch-empty">点上方热门标签或输入关键词，实时搜索 HuggingFace 全网 10 万+ GGUF 魔改模型。</div>'))}
          `;
        })()}
        `;
        })() : ''}
      </section>

    `;
  }

  function renderFrameworkSettings(ov) {
    const ollama = ov?.engines?.ollama || { online: false, url: 'http://127.0.0.1:11434', openaiUrl: 'http://127.0.0.1:11434/v1', models: [] };
    const llama = ov?.engines?.llama || { online: false, url: 'http://127.0.0.1:8080', openaiUrl: 'http://127.0.0.1:8080/v1', managedRunning: false, activeModel: '' };
    const strata = ov?.engines?.strata || { online: false, url: 'http://127.0.0.1:8081', openaiUrl: 'http://127.0.0.1:8081/v1', managedRunning: false, activeModel: '' };
    const lc = ov?.llamaConfig || { binPath: '', modelsDir: '', selectedModel: '', mmprojPath: '', port: 8080, ngl: 99, ctxSize: 8192, disableThinking: false, flashAttn: '', cacheTypeK: '', cacheTypeV: '', batchSize: 0, ubatchSize: 0, parallel: 0, threads: 0, nCpuMoe: 0, splitMode: '', tensorSplit: '', mainGpu: '', jinja: false, mlock: false, noMmap: false, extraArgs: '', envVars: '', presets: [] };
    const sc = ov?.strataConfig || { binPath: '', modelsDir: '', selectedModel: '', port: 8081, ctxSize: 16384, extraArgs: '', envVars: '', presets: [] };
    const ggufs = Array.isArray(ov?.ggufModels) ? ov.ggufModels : [];
    const strataModels = Array.isArray(ov?.strataModels) ? ov.strataModels : [];
    const strataLogs = Array.isArray(ov?.strataLogs) ? ov.strataLogs : [];
    const llamaBench = state.benchByKey['llama'];
    const strataBench = state.benchByKey['strata'];
    const sb = state.sandbox;
    const sbDefaultModel = sb.model || (sb.engine === 'strata' ? strata.activeModel : (sb.engine === 'llama' ? llama.activeModel : ollama.models?.[0]?.name)) || '';
    const lcPresets = Array.isArray(lc.presets) ? lc.presets : [];
    const scPresets = Array.isArray(sc.presets) ? sc.presets : [];
    return `
      <details class="ch-card ch-collapse-card" data-ux-pref="compute.framework" open>
        <summary class="ch-collapse-sum">
          <span class="ch-sec-title">底层引擎路径与高级配置 · llama-server / Strata（多实例请去「模型控制台」启动）</span>
          <span class="ch-status-chip">展开 / 收起</span>
        </summary>
        <div style="display:flex;flex-direction:column;gap:12px;margin-top:10px;">
      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">SANDBOX</span>
            <span class="ch-gpu-name">本地模型秒测对话沙盒</span>
          </div>
          <span class="ch-status-chip">实测首字延迟 TTFT · tok/s · 显存增量</span>
        </div>
        <div class="ch-form-grid">
          <label class="ch-field">
            <span>测试引擎</span>
            <select class="ch-select" id="ch-sb-engine">
              <option value="ollama" ${sb.engine === 'ollama' ? 'selected' : ''}>Ollama (${ollama.online ? '在线' : '离线'})</option>
              <option value="llama" ${sb.engine === 'llama' ? 'selected' : ''}>llama-server (${llama.online ? '在线' : '离线'})</option>
              <option value="strata" ${sb.engine === 'strata' ? 'selected' : ''}>Strata (${strata.online ? '在线' : '离线'})</option>
            </select>
          </label>
          <label class="ch-field">
            <span>目标模型名</span>
            <input type="text" class="ch-input" id="ch-sb-model" value="${esc(sbDefaultModel)}" placeholder="例如 qwen3:8b 或留空使用当前加载模型" />
          </label>
          <label class="ch-field ch-field-wide">
            <span>测试问题</span>
            <div style="display:flex;gap:8px;">
              <input type="text" class="ch-input" id="ch-sb-prompt" style="flex:1;" value="${esc(sb.prompt || '')}" placeholder="输入一句话测试本地推理速度与显存占用…" />
              <button type="button" class="ch-btn primary" id="ch-sb-send" ${state.busyAction ? 'disabled' : ''}>▶ 发送实测</button>
            </div>
          </label>
        </div>
        ${sb.lastResult ? `
          <div class="ch-sandbox-reply">
            <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:8px;font-size:11.5px;color:#63d28b;font-family:ui-monospace,Consolas,monospace;">
              <span>⚡ ${sb.lastResult.tokensPerSec} tok/s</span>
              <span>首字 ${sb.lastResult.ttftMs} ms</span>
              <span>输出 ${sb.lastResult.evalCount} tokens</span>
              <span>显存变化 ${sb.lastResult.vramDeltaMB >= 0 ? '+' : ''}${sb.lastResult.vramDeltaMB} MB</span>
            </div>
            <div>${esc(sb.lastResult.reply || '（无文字回复）')}</div>
          </div>
        ` : ''}
      </section>

      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">LLAMA.CPP</span>
            <span class="ch-gpu-name">llama-server 硬核启动器（全参数 & 多卡/MoE 调优）</span>
            <span id="ch-lc-state" class="ch-status-chip" role="status"></span>
            ${llamaBench ? `<span class="ch-status-chip online">⚡ ${llamaBench.tokensPerSec} tok/s · ${llamaBench.ttftMs}ms</span>` : ''}
          </div>
          <div class="ch-engine-foot">
            <button hidden type="button" class="ch-btn sm" id="ch-llama-bench">⚡ 测速</button>
            <button hidden type="button" class="ch-btn sm primary" id="ch-lc-bot" data-ch-inject-bot="">一键建 Bot</button>
            <button hidden type="button" class="ch-btn sm" id="ch-lc-copy" data-ch-copy-endpoint="">复制配置</button>
          </div>
        </div>

        <div class="ch-preset-bar">
          <select class="ch-select" id="ch-lc-preset-sel" style="height:28px;min-width:170px;">
            <option value="">-- 启动参数预设 (${lcPresets.length}) --</option>
            ${lcPresets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
          </select>
          <button type="button" class="ch-btn sm" id="ch-lc-preset-load" ${!lcPresets.length ? 'disabled' : ''}>载入预设</button>
          <button type="button" class="ch-btn sm" id="ch-lc-preset-del" ${!lcPresets.length ? 'disabled' : ''}>删除</button>
          <button type="button" class="ch-btn sm primary" id="ch-lc-import-toggle">${state.llamaImportOpen ? '收起导入' : '📋 粘贴命令 / INI 导入'}</button>
          <input type="text" class="ch-input" id="ch-lc-preset-name" style="height:28px;width:160px;margin-left:auto;" placeholder="新预设名（如 双卡MoE）" />
          <button type="button" class="ch-btn sm" id="ch-lc-preset-save" ${state.busyAction ? 'disabled' : ''}>+ 存为预设</button>
        </div>

        ${state.llamaImportOpen ? `
          <div style="display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid rgba(70,191,114,0.35);background:rgba(70,191,114,0.06);">
            <div style="font-size:12px;color:var(--text,#ededed);line-height:1.5;">
              <b>一键粘贴导入</b>：直接贴整条 <code>llama-server ...</code> 命令（支持多行）或 <code>models.ini</code> 配置片段，自动拆填下方各栏，表单外的所有魔改/自定义参数会<b>原样无损保留</b>到「自由附加 CLI 参数」。
            </div>
            <textarea id="ch-lc-import-text" class="ch-input" rows="4" style="height:auto;padding:8px 10px;font-family:ui-monospace,Consolas,monospace;font-size:12px;resize:vertical;" placeholder="例如：llama-server.exe -m D:\\AI\\models\\gemma.gguf --port 9950 -ngl 99 -c 8192 -fa on --moe-cache-fit ...&#10;或直接粘贴 models.ini 里的 key = value 段落">${esc(state.llamaImportText || '')}</textarea>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
              <button type="button" class="ch-btn sm" id="ch-lc-import-cancel">取消</button>
              <button type="button" class="ch-btn sm primary" id="ch-lc-import-apply" ${state.busyAction ? 'disabled' : ''}>✨ 解析并保存配置</button>
            </div>
          </div>
        ` : ''}

        <div class="ch-form-grid">
          <label class="ch-field ch-field-wide">
            <span>llama-server 可执行文件路径</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-lc-bin" value="${esc(lc.binPath || '')}" placeholder="例如 D:\\llama.cpp\\llama-server.exe" />
              ${chPickBtn('file', 'ch-lc-bin', '选择 llama-server 可执行文件', 'exe')}
            </div>
          </label>
          <label class="ch-field ch-field-wide">
            <span>models.ini 预设文件（选填，选后直接 <code>--models-preset</code> 启动，无需逐格填模型与单参数）</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-lc-preset-file" value="${esc(lc.modelsPresetPath || '')}" placeholder="例如 D:\\AI\\models.ini（留空则使用下方单模型模式）" />
              ${chPickBtn('file', 'ch-lc-preset-file', '选择 models.ini 预设文件', 'ini')}
              ${lc.modelsPresetPath ? '<button type="button" class="ch-btn sm ch-pick-btn" id="ch-lc-preset-edit">📝 编辑 INI</button><button type="button" class="ch-btn sm ch-pick-btn" id="ch-lc-preset-clear">清除</button>' : ''}
            </div>
            ${lc.modelsPresetPath ? '<span style="font-size:11.5px;color:#5fd38d;">✓ 已启用 --models-preset 模式：启动时将直接加载该 INI 文件 + 端口 + 附加 CLI 参数</span>' : ''}
          </label>
          ${state.llamaIniEditor.open ? `
            <div id="ch-lc-ini-editor" class="ch-field ch-field-wide" style="margin-top:4px;padding:10px 12px;border-radius:10px;border:1px solid rgba(91,156,246,0.35);background:rgba(91,156,246,0.06);display:flex;flex-direction:column;gap:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;">
                <b>📝 编辑 presets INI：<code>${esc(state.llamaIniEditor.path || lc.modelsPresetPath)}</code></b>
                <span class="ch-muted" style="font-size:11px;">直接修改保存后重启 llama-server 生效</span>
              </div>
              ${state.llamaIniEditor.loading ? '<div class="ch-muted" style="font-size:12px;">正在读取 INI 文件…</div>' : ''}
              ${state.llamaIniEditor.error ? `<div style="font-size:12px;color:#ff9aa5;">${esc(state.llamaIniEditor.error)}</div>` : ''}
              <textarea id="ch-lc-ini-content" class="ch-input" rows="12" style="height:auto;padding:8px 10px;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.45;resize:vertical;" ${state.llamaIniEditor.loading ? 'disabled' : ''}>${esc(state.llamaIniEditor.content || '')}</textarea>
              <div style="display:flex;gap:8px;justify-content:flex-end;">
                <button type="button" class="ch-btn sm" id="ch-lc-ini-close">关闭</button>
                <button type="button" class="ch-btn sm primary" id="ch-lc-ini-save" ${state.llamaIniEditor.loading || state.llamaIniEditor.saving ? 'disabled' : ''}>${state.llamaIniEditor.saving ? '保存中…' : '保存 INI'}</button>
              </div>
            </div>
          ` : ''}
          <label class="ch-field ch-field-wide">
            <span>GGUF 模型目录（保存后自动扫描 .gguf，也是商店直下默认目录）</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-lc-dir" value="${esc(lc.modelsDir || '')}" placeholder="例如 D:\\Models\\GGUF" />
              ${chPickBtn('folder', 'ch-lc-dir', '选择 GGUF 模型目录')}
            </div>
          </label>
          <label class="ch-field ch-field-wide">
            <span>选择 GGUF 模型（已发现 ${ggufs.length} 个）</span>
            <select class="ch-select" id="ch-lc-model">
              <option value="">-- 请选择 .gguf 模型 --</option>
              ${lc.selectedModel && !ggufs.some((g) => g.relPath === lc.selectedModel) ? `<option value="${esc(lc.selectedModel)}" selected>${esc(lc.selectedModel)} (已指定)</option>` : ''}
              ${ggufs.map((g) => `<option value="${esc(g.relPath)}" ${lc.selectedModel === g.relPath ? 'selected' : ''}>${esc(g.relPath)} (${esc(fmtGB(g.sizeMB))})</option>`).join('')}
            </select>
          </label>
          <label class="ch-field">
            <span>监听端口 (--port)</span>
            <input type="number" class="ch-input" id="ch-lc-port" value="${esc(lc.port || 8080)}" min="1024" max="65535" />
          </label>
          <label class="ch-field">
            <span>GPU 卸载层数 (-ngl，99 = 全量进显存)</span>
            <input type="number" class="ch-input" id="ch-lc-ngl" value="${esc(lc.ngl ?? 99)}" min="0" max="999" />
          </label>
          <label class="ch-field">
            <span>上下文长度 (-c)</span>
            <input type="number" class="ch-input" id="ch-lc-ctx" value="${esc(lc.ctxSize || 8192)}" min="512" max="262144" step="512" />
          </label>
          <div class="ch-field" style="justify-content:flex-end;">
            <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;height:34px;color:var(--text,#ededed);">
              <input type="checkbox" id="ch-lc-nothink" ${lc.disableThinking ? 'checked' : ''} />
              <span>关闭思考输出 (--reasoning-budget 0)</span>
            </label>
          </div>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px;border-top:1px solid var(--line,rgba(255,255,255,0.06));">
          <span style="font-size:12px;color:var(--muted-text,#949494);">高级参数：Flash Attention (-fa)、KV Cache 量化 (-ctk/-ctv)、MoE 卸载 (--n-cpu-moe)、多卡切分 (-sm/-ts)、mmproj、自定义 CLI & 环境变量</span>
          <button type="button" class="ch-btn sm" id="ch-lc-adv-toggle">${state.llamaAdvExpanded ? '收起高级参数 ▴' : '展开高级参数 ▾'}</button>
        </div>

        <div class="ch-form-grid" style="${state.llamaAdvExpanded ? '' : 'display:none;'}">
          <label class="ch-field">
            <span>Flash Attention (-fa)</span>
            <select class="ch-select" id="ch-lc-fa">
              <option value="" ${!lc.flashAttn ? 'selected' : ''}>默认</option>
              <option value="auto" ${lc.flashAttn === 'auto' ? 'selected' : ''}>auto</option>
              <option value="on" ${lc.flashAttn === 'on' ? 'selected' : ''}>on (强制开启)</option>
              <option value="off" ${lc.flashAttn === 'off' ? 'selected' : ''}>off</option>
            </select>
          </label>
          <label class="ch-field">
            <span>KV Cache K 量化 (-ctk)</span>
            <select class="ch-select" id="ch-lc-ctk">
              ${['', 'f16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl'].map((v) => `<option value="${v}" ${lc.cacheTypeK === v ? 'selected' : ''}>${v || '默认 (f16)'}</option>`).join('')}
            </select>
          </label>
          <label class="ch-field">
            <span>KV Cache V 量化 (-ctv)</span>
            <select class="ch-select" id="ch-lc-ctv">
              ${['', 'f16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl'].map((v) => `<option value="${v}" ${lc.cacheTypeV === v ? 'selected' : ''}>${v || '默认 (f16)'}</option>`).join('')}
            </select>
          </label>
          <label class="ch-field">
            <span>MoE CPU 卸载层数 (--n-cpu-moe，0=关闭)</span>
            <input type="number" class="ch-input" id="ch-lc-ncpumoe" value="${esc(lc.nCpuMoe || 0)}" min="0" max="256" />
          </label>
          <label class="ch-field">
            <span>Batch (-b，0=默认)</span>
            <input type="number" class="ch-input" id="ch-lc-b" value="${esc(lc.batchSize || 0)}" min="0" max="32768" step="128" />
          </label>
          <label class="ch-field">
            <span>uBatch (-ub，0=默认)</span>
            <input type="number" class="ch-input" id="ch-lc-ub" value="${esc(lc.ubatchSize || 0)}" min="0" max="32768" step="128" />
          </label>
          <label class="ch-field">
            <span>并发槽数 (-np，0=默认)</span>
            <input type="number" class="ch-input" id="ch-lc-np" value="${esc(lc.parallel || 0)}" min="0" max="64" />
          </label>
          <label class="ch-field">
            <span>CPU 线程数 (-t，0=自动)</span>
            <input type="number" class="ch-input" id="ch-lc-t" value="${esc(lc.threads || 0)}" min="0" max="256" />
          </label>
          <label class="ch-field">
            <span>多卡切分模式 (-sm)</span>
            <select class="ch-select" id="ch-lc-sm">
              <option value="" ${!lc.splitMode ? 'selected' : ''}>默认</option>
              <option value="layer" ${lc.splitMode === 'layer' ? 'selected' : ''}>layer (按层切分)</option>
              <option value="row" ${lc.splitMode === 'row' ? 'selected' : ''}>row (张量并行)</option>
              <option value="none" ${lc.splitMode === 'none' ? 'selected' : ''}>none (单卡)</option>
            </select>
          </label>
          <label class="ch-field">
            <span>多卡显存比例 (-ts，如 12,12)</span>
            <input type="text" class="ch-input" id="ch-lc-ts" value="${esc(lc.tensorSplit || '')}" placeholder="例如 24,12 或留空" />
          </label>
          <label class="ch-field">
            <span>主卡索引 (-mg，留空=默认)</span>
            <input type="text" class="ch-input" id="ch-lc-mg" value="${esc(lc.mainGpu || '')}" placeholder="0 / 1" />
          </label>
          <label class="ch-field">
            <span>视觉投影文件 (--mmproj，多模态识图)</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-lc-mmproj" value="${esc(lc.mmprojPath || '')}" placeholder="相对模型目录名或绝对路径" />
              ${chPickBtn('file', 'ch-lc-mmproj', '选择视觉投影文件 (.gguf)', 'gguf')}
            </div>
          </label>
          <div class="ch-field ch-field-wide" style="flex-direction:row;gap:18px;flex-wrap:wrap;align-items:center;">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);"><input type="checkbox" id="ch-lc-jinja" ${lc.jinja ? 'checked' : ''} /><span>--jinja (模板引擎)</span></label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);"><input type="checkbox" id="ch-lc-mlock" ${lc.mlock ? 'checked' : ''} /><span>--mlock (锁内存)</span></label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);"><input type="checkbox" id="ch-lc-nommap" ${lc.noMmap ? 'checked' : ''} /><span>--no-mmap</span></label>
          </div>
          <label class="ch-field ch-field-wide">
            <span>自由附加 CLI 参数（支持引号，如 --temp 0.7 --top-p 0.9 --cache-reuse 256）</span>
            <input type="text" class="ch-input" id="ch-lc-extra" value="${esc(lc.extraArgs || '')}" placeholder="任意 llama-server 原生启动参数，按空格/引号安全解析" />
          </label>
          <label class="ch-field ch-field-wide">
            <span>自定义环境变量（KEY=VALUE 空格或换行分隔，如 CUDA_VISIBLE_DEVICES=0,1）</span>
            <input type="text" class="ch-input" id="ch-lc-env" value="${esc(lc.envVars || '')}" placeholder="例如 CUDA_VISIBLE_DEVICES=0 GGML_CUDA_ENABLE_UNIFIED_MEMORY=1" />
          </label>
        </div>

        <div class="ch-cmd-preview">
          <code id="ch-lc-cmd-text">${esc(ov?.llamaCmdPreview || 'llama-server ...')}</code>
          <button type="button" class="ch-btn sm" data-ch-copy-text="${esc(ov?.llamaCmdPreview || '')}">📋 复制命令</button>
        </div>
        ${(() => {
          const liveWarn = diagnoseCliCommandPitfallsUi(lc.extraArgs || '', { engine: 'llama', fromIni: false });
          const seen = new Set();
          const allWarn = [...(state.llamaCliWarnings || []), ...liveWarn].filter((w) => {
            if (!w?.message || seen.has(w.code || w.message)) return false;
            seen.add(w.code || w.message);
            return true;
          });
          if (!allWarn.length) return '';
          return `
            <div id="ch-lc-pitfalls-box" style="padding:9px 12px;border-radius:9px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.08);font-size:12px;line-height:1.5;display:flex;flex-direction:column;gap:6px;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <b style="color:#fbbf24;">⚠ 启动参数常见坑提醒</b>
                <button type="button" class="ch-btn sm primary" id="ch-lc-fix-pitfalls" ${state.busyAction ? 'disabled' : ''}>✨ 一键自动清理修复</button>
              </div>
              ${allWarn.map((w) => `<div style="color:var(--text,#ededed);">• ${esc(w.message)}</div>`).join('')}
            </div>
          `;
        })()}

        <div class="ch-engine-foot">
          <button type="button" class="ch-btn" id="ch-lc-save" ${state.busyAction ? 'disabled' : ''}>保存配置并扫描 GGUF</button>
          <button type="button" class="ch-btn primary" id="ch-lc-start" ${state.busyAction || llama.managedRunning ? 'disabled' : ''}>▶ 启动 llama-server</button>
          <button type="button" class="ch-btn" id="ch-lc-stop" ${state.busyAction || !llama.managedRunning ? 'disabled' : ''}>■ 停止</button>
        </div>

        <div class="ch-muted" role="status"><span id="ch-lc-hint"></span>
          <button type="button" class="ch-btn sm" id="ch-lc-smaller" hidden>先试 8192</button>
        </div>
        <div class="ch-console" id="ch-lc-log" hidden></div>
      </section>

      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx" style="background:rgba(91,156,246,0.16);border-color:rgba(91,156,246,0.42);color:#7cb3ff;">STRATA ENGINE</span>
            <span class="ch-gpu-name">Strata 托管启动器（各代显卡特调内核）</span>
            <span class="ch-status-chip ${strata.online ? 'online' : ''}">${strata.online ? `在线 · ${esc(strata.activeModel || '运行中')}` : (strata.managedRunning ? '启动中…' : '未运行')}</span>
            ${strataBench ? `<span class="ch-status-chip online">⚡ ${strataBench.tokensPerSec} tok/s · ${strataBench.ttftMs}ms</span>` : ''}
          </div>
          <div class="ch-engine-foot">
            <a href="https://github.com/Niko1221/Strata" target="_blank" rel="noopener" class="ch-btn sm" style="text-decoration:none;">GitHub ↗</a>
            ${strata.online ? `<button type="button" class="ch-btn sm" id="ch-strata-bench" ${state.busyAction ? 'disabled' : ''}>⚡ 测速</button>` : ''}
            ${strata.online ? `<button type="button" class="ch-btn sm primary" data-ch-inject-bot="${esc(strata.openaiUrl || 'http://127.0.0.1:8081/v1')}" data-ch-inject-model="${esc(strata.activeModel || 'strata')}">一键建 Bot</button>` : ''}
            ${strata.online ? `<button type="button" class="ch-btn sm" data-ch-copy-endpoint="${esc(strata.openaiUrl || 'http://127.0.0.1:8081/v1')}" data-ch-copy-model="${esc(strata.activeModel || 'strata')}">复制配置</button>` : ''}
          </div>
        </div>
        <div class="ch-store-desc" style="font-size:12.5px;line-height:1.6;">
          <b>Strata 核心优势：</b>针对 <b>Turing (20系) / Ampere (30系) / Ada (40系) / Blackwell (50系)</b> 各代显卡深度特调的计算内核与高效 MoE 推理（专家路由常驻显存高速执行），与 llama-server 同等提供完整可执行路径、自定义 CLI 参数、环境变量与预设管理。
        </div>

        <div class="ch-preset-bar">
          <select class="ch-select" id="ch-sc-preset-sel" style="height:28px;min-width:170px;">
            <option value="">-- Strata 参数预设 (${scPresets.length}) --</option>
            ${scPresets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
          </select>
          <button type="button" class="ch-btn sm" id="ch-sc-preset-load" ${!scPresets.length ? 'disabled' : ''}>载入预设</button>
          <button type="button" class="ch-btn sm" id="ch-sc-preset-del" ${!scPresets.length ? 'disabled' : ''}>删除</button>
          <button type="button" class="ch-btn sm primary" id="ch-sc-import-toggle">${state.strataImportOpen ? '收起导入' : '📋 粘贴命令导入'}</button>
          <input type="text" class="ch-input" id="ch-sc-preset-name" style="height:28px;width:160px;margin-left:auto;" placeholder="新预设名（如 5090特调）" />
          <button type="button" class="ch-btn sm" id="ch-sc-preset-save" ${state.busyAction ? 'disabled' : ''}>+ 存为预设</button>
        </div>

        ${state.strataImportOpen ? `
          <div style="display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid rgba(91,156,246,0.35);background:rgba(91,156,246,0.06);">
            <div style="font-size:12px;color:var(--text,#ededed);line-height:1.5;">
              <b>一键粘贴 Strata 启动命令</b>：自动识别程序路径、模型、端口、上下文，其余全部参数无损填入「自由附加 CLI 参数」。
            </div>
            <textarea id="ch-sc-import-text" class="ch-input" rows="3" style="height:auto;padding:8px 10px;font-family:ui-monospace,Consolas,monospace;font-size:12px;resize:vertical;" placeholder="例如：strata.exe --model D:\\Models\\xxx.gguf --port 8081 --ctx-size 16384 ...">${esc(state.strataImportText || '')}</textarea>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
              <button type="button" class="ch-btn sm" id="ch-sc-import-cancel">取消</button>
              <button type="button" class="ch-btn sm primary" id="ch-sc-import-apply" ${state.busyAction ? 'disabled' : ''}>✨ 解析并保存配置</button>
            </div>
          </div>
        ` : ''}

        <div class="ch-form-grid">
          <label class="ch-field ch-field-wide">
            <span>Strata 可执行文件路径</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-sc-bin" value="${esc(sc.binPath || '')}" placeholder="例如 D:\\Strata\\strata.exe" />
              ${chPickBtn('file', 'ch-sc-bin', '选择 Strata 可执行文件', 'exe')}
            </div>
          </label>
          <label class="ch-field ch-field-wide">
            <span>Strata 模型目录（留空则自动共享 llama-server 的 GGUF 目录）</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-sc-dir" value="${esc(sc.modelsDir || '')}" placeholder="留空共享上方 GGUF 目录，或填写独立模型目录" />
              ${chPickBtn('folder', 'ch-sc-dir', '选择 Strata 模型目录')}
            </div>
          </label>
          <label class="ch-field ch-field-wide">
            <span>选择模型（已发现 ${strataModels.length} 个 .gguf / .strata）</span>
            <select class="ch-select" id="ch-sc-model">
              <option value="">-- 请选择模型（或通过下方自由参数指定） --</option>
              ${sc.selectedModel && !strataModels.some((g) => g.relPath === sc.selectedModel) ? `<option value="${esc(sc.selectedModel)}" selected>${esc(sc.selectedModel)} (已指定)</option>` : ''}
              ${strataModels.map((g) => `<option value="${esc(g.relPath)}" ${sc.selectedModel === g.relPath ? 'selected' : ''}>${esc(g.relPath)} (${esc(fmtGB(g.sizeMB))})</option>`).join('')}
            </select>
          </label>
          <label class="ch-field">
            <span>监听端口 (--port)</span>
            <input type="number" class="ch-input" id="ch-sc-port" value="${esc(sc.port || 8081)}" min="1024" max="65535" />
          </label>
          <label class="ch-field">
            <span>上下文长度 (--ctx-size，0=默认)</span>
            <input type="number" class="ch-input" id="ch-sc-ctx" value="${esc(sc.ctxSize ?? 16384)}" min="0" max="262144" step="512" />
          </label>
          <label class="ch-field ch-field-wide">
            <span>自由附加 CLI 参数（完整释放 Strata 原生启动参数与特调内核选项）</span>
            <input type="text" class="ch-input" id="ch-sc-extra" value="${esc(sc.extraArgs || '')}" placeholder="例如 --gpu-layers 99 --flash-attn 或任意 Strata CLI 选项" />
          </label>
          <label class="ch-field ch-field-wide">
            <span>自定义环境变量（KEY=VALUE，如 CUDA_VISIBLE_DEVICES=0）</span>
            <input type="text" class="ch-input" id="ch-sc-env" value="${esc(sc.envVars || '')}" placeholder="例如 CUDA_VISIBLE_DEVICES=0,1" />
          </label>
        </div>

        <div class="ch-cmd-preview">
          <code id="ch-sc-cmd-text">${esc(ov?.strataCmdPreview || 'strata ...')}</code>
          <button type="button" class="ch-btn sm" data-ch-copy-text="${esc(ov?.strataCmdPreview || '')}">📋 复制命令</button>
        </div>

        <div class="ch-engine-foot">
          <button type="button" class="ch-btn" id="ch-sc-save" ${state.busyAction ? 'disabled' : ''}>保存 Strata 配置</button>
          <button type="button" class="ch-btn primary" id="ch-sc-start" ${state.busyAction || strata.managedRunning ? 'disabled' : ''}>▶ 启动 Strata</button>
          <button type="button" class="ch-btn" id="ch-sc-stop" ${state.busyAction || !strata.managedRunning ? 'disabled' : ''}>■ 停止</button>
        </div>

        ${strataLogs.length ? `<div class="ch-console" id="ch-sc-log">${esc(strataLogs.join('\n'))}</div>` : '<div class="ch-console" id="ch-sc-log" hidden style="display:none;"></div>'}
      </section>
        </div>
      </details>

      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">VOICE / ASR</span>
            <span class="ch-gpu-name">本地语音与多模态端点健康监测</span>
          </div>
        </div>
        <div class="ch-form-grid">
          <label class="ch-field">
            <span>本地 TTS 地址（GPT-SoVITS / Fish Speech）</span>
            <input type="text" class="ch-input" id="ch-ee-tts" value="${esc(ov?.extraEngines?.ttsUrl || 'http://127.0.0.1:9880')}" />
          </label>
          <label class="ch-field">
            <span>本地 Whisper ASR 地址</span>
            <input type="text" class="ch-input" id="ch-ee-whisper" value="${esc(ov?.extraEngines?.whisperUrl || 'http://127.0.0.1:8000')}" />
          </label>
        </div>
        <div class="ch-engine-foot">
          <button type="button" class="ch-btn sm primary" id="ch-ee-save" ${state.busyAction ? 'disabled' : ''}>保存语音端点</button>
        </div>
      </section>
    `;
  }

  function renderStorage(ov) {
    const st = ov?.storage || { totalAiGB: 0, categories: [], drives: [] };
    return `
      <section class="ch-card" id="ch-storage">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">STORAGE</span>
            <span class="ch-gpu-name">AI 模型硬盘存储大管家</span>
            <span class="ch-status-chip online">${st.scanning && !st.scannedAt ? '扫描中…' : `AI 模型总占用 ${st.totalAiGB || 0} GB`}</span>
          </div>
          <button type="button" class="ch-btn sm" id="ch-storage-rescan" ${state.busyAction ? 'disabled' : ''}>重新扫描磁盘</button>
        </div>

        ${st.drives?.length ? `
          <div class="ch-drive-grid">
            ${st.drives.map((d) => `
              <div class="ch-drive-card ${d.level === 'critical' ? 'is-critical' : (d.level === 'warn' ? 'is-warn' : '')}">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <b>磁盘 ${esc(d.label)}</b>
                  <span style="color:${d.level === 'critical' ? '#f07474' : (d.level === 'warn' ? '#f0b84b' : '#63d28b')};">剩 ${d.freeGB} GB</span>
                </div>
                <div class="ch-bar-track"><div class="ch-bar-fill" style="width:${d.usedPct}%;background:${d.level === 'critical' ? '#e05a5a' : (d.level === 'warn' ? '#e5a93c' : '#46bf72')};"></div></div>
                <div style="font-size:11px;color:var(--muted-text,#949494);">已用 ${d.usedPct}% · 总容量 ${d.totalGB} GB</div>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${st.categories?.length ? `
          <div class="ch-storage-cats">
            ${st.categories.map((c) => `
              <div class="ch-storage-cat" title="${esc(c.dirPath || '')}">
                <div style="min-width:0;overflow:hidden;">
                  <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.label)} <small style="color:var(--muted-text,#949494);">(${c.files} 文件)</small></div>
                  ${c.dirPath ? `<div style="font-size:10.5px;color:var(--muted-text,#949494);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.dirPath)}</div>` : ''}
                </div>
                <div style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0;">
                  <b>${c.sizeGB} GB</b>
                  ${c.isCustom ? `<button type="button" class="ch-btn sm" data-ch-cdir-del="${esc(c.customId)}" ${state.busyAction ? 'disabled' : ''}>移除</button>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        ` : '<div class="ch-empty">暂未扫描到 ComfyUI / Ollama / LM Studio / HuggingFace 模型文件，可在下方手动添加你的模型文件夹。</div>'}

        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:6px;border-top:1px solid var(--line,rgba(255,255,255,0.07));">
          <input type="text" class="ch-input" id="ch-cdir-label" style="width:160px;" placeholder="目录备注（如 SD 大模型）" />
          <div class="ch-input-row" style="flex:1;min-width:220px;width:auto;">
            <input type="text" class="ch-input" id="ch-cdir-path" placeholder="输入任意盘符下的本地模型文件夹路径，例如 E:\\AI-Models" />
            ${chPickBtn('folder', 'ch-cdir-path', '选择本地模型文件夹')}
          </div>
          <button type="button" class="ch-btn primary" id="ch-cdir-add" ${state.busyAction ? 'disabled' : ''}>+ 添加模型目录</button>
        </div>
      </section>

    `;
  }

  function renderProtection(ov) {
    const vp = ov?.vramPolicy || { autoYieldOnComfyRun: true, autoFreeComfyOnIdle: false, autoRestoreLlamaAfterComfy: true, minFreeVramMB: 3072 };
    const hg = ov?.hardwareGuard || { enabled: true, maxTempC: 85, maxVramPct: 95, autoFreeOnVramSpike: true };
    const orch = ov?.orchestrator || { ollamaModels: [], llamaWasRunning: false, yieldedAt: 0 };
    const logs = Array.isArray(ov?.logs) ? ov.logs : [];
    return `
      <div class="ch-card ch-switch-row">
        <div class="ch-switch-text"><b>视觉副模型按需启动</b><span>开启后，模型组仅在有图片时启动视觉副模型。手动常驻的模型不受影响。</span></div>
        <button type="button" class="ch-toggle ${ov?.visionHelperOnDemand !== false ? 'on' : ''}" id="ch-vision-demand" aria-label="视觉副模型按需启动" aria-pressed="${ov?.visionHelperOnDemand !== false}"></button>
      </div>
      <details class="ch-card ch-collapse-card" data-ux-pref="compute.guards">
        <summary class="ch-collapse-sum">
          <span class="ch-sec-title">高温保护与显存调度</span>
          <span class="ch-status-chip">${hg.enabled ? '保护已开启' : '保护已关闭'}</span>
        </summary>
      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">HARDWARE GUARD</span>
            <span class="ch-gpu-name">高温与爆显存自动保护规则</span>
          </div>
          <span class="ch-status-chip ${hg.enabled ? 'online' : ''}">${hg.enabled ? '保护守护中' : '已关闭'}</span>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>启用硬件温控与显存警戒保护</b>
            <span>显卡温度超过 ${hg.maxTempC}°C 或显存占用超过 ${hg.maxVramPct}% 时自动弹出顶部告警条。</span>
          </div>
          <button type="button" class="ch-toggle ${hg.enabled ? 'on' : ''}" data-ch-guard-toggle="enabled" aria-pressed="${hg.enabled}"></button>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>显存触及警戒线时自动预防性清缓存</b>
            <span>当显存占比达到 ${hg.maxVramPct}% 时自动执行一次安全清理（60 秒冷却，绝不打断正在出图的队列）。</span>
          </div>
          <button type="button" class="ch-toggle ${hg.autoFreeOnVramSpike ? 'on' : ''}" data-ch-guard-toggle="autoFreeOnVramSpike" aria-pressed="${hg.autoFreeOnVramSpike}"></button>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>高温告警阈值 (°C) / 爆显存告警阈值 (%)</b>
            <span>可根据显卡散热能力微调，推荐温度 82~88°C、显存 92~96%。</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <input type="number" class="ch-input" id="ch-hg-temp" style="width:76px;" value="${esc(hg.maxTempC)}" min="60" max="98" />
            <span style="font-size:12px;color:var(--muted-text,#949494);">°C</span>
            <input type="number" class="ch-input" id="ch-hg-vram" style="width:76px;" value="${esc(hg.maxVramPct)}" min="70" max="99" />
            <span style="font-size:12px;color:var(--muted-text,#949494);">%</span>
            <button type="button" class="ch-btn sm" id="ch-hg-save" ${state.busyAction ? 'disabled' : ''}>应用</button>
          </div>
        </div>
      </section>

      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">ORCHESTRATOR</span>
            <span class="ch-gpu-name">全自动显存协调策略</span>
          </div>
          <span class="ch-status-chip ${vp.autoYieldOnComfyRun ? 'online' : ''}">${vp.autoYieldOnComfyRun ? '自动防 OOM 已启用' : '手动模式'}</span>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>ComfyUI 出图前自动让位本机 LLM 显存</b>
            <span>当创作台提交任务且剩余显存低于阈值（或处于「创作优先」模式）时，自动卸载 Ollama 驻留模型并安全挂起托管的 llama-server，防止爆显存。</span>
          </div>
          <button type="button" class="ch-toggle ${vp.autoYieldOnComfyRun ? 'on' : ''}" data-ch-policy-toggle="autoYieldOnComfyRun" aria-pressed="${vp.autoYieldOnComfyRun}"></button>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>ComfyUI 队列全部空闲后自动释放显存</b>
            <span>出图任务全部结束且无排队时，自动调用 ComfyUI /free 归还显存给本地大模型或日常应用（绝不打断运行中的任务）。</span>
          </div>
          <button type="button" class="ch-toggle ${vp.autoFreeComfyOnIdle ? 'on' : ''}" data-ch-policy-toggle="autoFreeComfyOnIdle" aria-pressed="${vp.autoFreeComfyOnIdle}"></button>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>出图结束后自动拉起此前让位的 llama-server</b>
            <span>如果本次出图前自动挂起了本机托管的 llama-server，出图全部完成后自动重新启动，无缝接回聊天与协作室。</span>
          </div>
          <button type="button" class="ch-toggle ${vp.autoRestoreLlamaAfterComfy ? 'on' : ''}" data-ch-policy-toggle="autoRestoreLlamaAfterComfy" aria-pressed="${vp.autoRestoreLlamaAfterComfy}"></button>
        </div>

        <div class="ch-switch-row">
          <div class="ch-switch-text">
            <b>触发自动让位的最低空闲显存阈值 (MB)</b>
            <span>平衡调度模式下，主显卡空闲显存低于该值时自动触发让位（推荐 3072 ~ 6144 MB）。</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <input type="number" class="ch-input" id="ch-vp-minfree" style="width:110px;" value="${esc(vp.minFreeVramMB || 3072)}" min="512" max="49152" step="512" />
            <button type="button" class="ch-btn sm" id="ch-vp-save-minfree" ${state.busyAction ? 'disabled' : ''}>应用</button>
          </div>
        </div>
      </section>

      <section class="ch-log-card">
        <div class="ch-sec-head" style="margin-bottom:0;">
          <span class="ch-sec-title">当前协调状态与历史日志 · LIVE ORCHESTRATOR</span>
          <span class="ch-status-chip">${(orch.ollamaModels?.length || orch.llamaWasRunning || orch.strataWasRunning) ? '存在挂起待恢复引擎' : '全部引擎就绪'}</span>
        </div>
        <div class="ch-log-list">
          ${logs.length
            ? logs.map((l) => `<div class="ch-log-item"><span class="ch-log-ts">${esc(fmtTime(l.ts))}</span><span>${esc(l.message)}</span></div>`).join('')
            : '<div class="ch-log-item"><span class="ch-log-ts">--:--:--</span><span>暂无显存协调记录。</span></div>'}
        </div>
      </section>
      </details>
    `;
  }

  function fmtTok(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(Math.round(num));
  }

  function renderLedgerTab(ov) {
    const ld = state.ledger;
    const summary = ld.data;
    const selfTot = summary?.scopeTotals?.self || { calls: 0, totalTokens: 0 };
    const kpis = summary?.kpis || {};
    const daily = Array.isArray(summary?.dailyByTool) ? summary.dailyByTool : [];
    const memberRanking = Array.isArray(summary?.memberRanking) ? summary.memberRanking : [];
    const roomBreakdown = Array.isArray(summary?.roomBreakdown) ? summary.roomBreakdown : [];

    // Aggregate per-tool / CLI tokens across the selected range
    const toolTotals = [
      { key: 'claude', label: 'Claude Code CLI', tokens: 0, color: '#e5a93c' },
      { key: 'codex', label: 'Codex CLI', tokens: 0, color: '#46bf72' },
      { key: 'deepseek', label: 'DeepSeek / Harness', tokens: 0, color: '#5b9cf6' },
      { key: 'gemini', label: 'Gemini CLI', tokens: 0, color: '#c084fc' },
      { key: 'other', label: '其他 CLI / 本地模型 Bot', tokens: 0, color: '#94a3b8' },
    ];
    let rangeTokens = 0;
    let rangeCalls = 0;
    for (const d of daily) {
      rangeTokens += Number(d?.totalTokens) || 0;
      rangeCalls += Number(d?.calls) || 0;
      for (const tt of toolTotals) {
        tt.tokens += Number(d?.[tt.key]) || 0;
      }
    }
    const displayTokens = rangeTokens > 0 ? rangeTokens : Number(selfTot.totalTokens || 0);
    const displayCalls = rangeCalls > 0 ? rangeCalls : Number(selfTot.calls || 0);
    const maxToolTok = Math.max(1, ...toolTotals.map((t) => t.tokens));

    return `
      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">LEDGER</span>
            <span class="ch-gpu-name">协作室 & CLI 算力账本（融合原「用量」面板）</span>
          </div>
          <div class="ch-engine-foot">
            ${['1d', '7d', '30d'].map((r) => `<button type="button" class="ch-btn sm ${ld.range === r ? 'primary' : ''}" data-ch-ledger-range="${r}">${r === '1d' ? '今日' : (r === '7d' ? '近 7 天' : '近 30 天')}</button>`).join('')}
            <button type="button" class="ch-btn sm" id="ch-ledger-refresh">刷新账本</button>
          </div>
        </div>
        ${ld.loading ? '<div class="ch-empty">正在读取本机协作室与 CLI 算力账本…</div>'
          : (ld.error ? `<div class="ch-empty">${esc(ld.error)}</div>`
            : `
              <div class="ch-kpi-strip" style="grid-template-columns:repeat(4,minmax(0,1fr));">
                <div class="ch-kpi-card">
                  <span class="ch-kpi-label">周期累计 Token</span>
                  <span class="ch-kpi-val">${esc(fmtTok(displayTokens))}</span>
                  <span class="ch-kpi-sub">总账本 ${esc(fmtTok(selfTot.totalTokens || 0))}</span>
                </div>
                <div class="ch-kpi-card">
                  <span class="ch-kpi-label">周期推理调用次数</span>
                  <span class="ch-kpi-val">${displayCalls.toLocaleString()}</span>
                  <span class="ch-kpi-sub">今日 ${Number(kpis.todayCalls || 0)} 次 · 近 7 天 ${Number(kpis.weekRuns || 0)} 轮协作</span>
                </div>
                <div class="ch-kpi-card">
                  <span class="ch-kpi-label">Codex 5h 剩余额度</span>
                  <span class="ch-kpi-val">${kpis.codex5hRemaining != null ? `${kpis.codex5hRemaining}%` : '--'}</span>
                  <span class="ch-kpi-sub">周剩余 ${kpis.codexWeekRemaining != null ? `${kpis.codexWeekRemaining}%` : '--'}</span>
                </div>
                <div class="ch-kpi-card">
                  <span class="ch-kpi-label">覆盖范围</span>
                  <span class="ch-kpi-val">协作室 + CLI</span>
                  <span class="ch-kpi-sub">含本机 CLI 接入协作室的所有成员消耗</span>
                </div>
              </div>

              <div class="ch-sec-head" style="margin-top:4px;margin-bottom:0;">
                <span class="ch-sec-title">按 CLI 工具与模型引擎消耗分布</span>
              </div>
              <div class="ch-model-list">
                ${toolTotals.map((t) => {
                  const pct = Math.round((t.tokens / maxToolTok) * 100);
                  return `
                    <div class="ch-storage-cat" style="flex-direction:column;align-items:stretch;gap:6px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;">
                        <span><b>${esc(t.label)}</b></span>
                        <b>${esc(fmtTok(t.tokens))} tok</b>
                      </div>
                      <div class="ch-bar-track"><div class="ch-bar-fill" style="width:${t.tokens > 0 ? Math.max(2, pct) : 0}%;background:${t.color};"></div></div>
                    </div>
                  `;
                }).join('')}
              </div>

              ${memberRanking.length ? `
                <div class="ch-sec-head" style="margin-top:6px;margin-bottom:0;">
                  <span class="ch-sec-title">协作室成员 / CLI Bot 消耗排行</span>
                </div>
                <div class="ch-storage-cats">
                  ${memberRanking.slice(0, 10).map((m) => `
                    <div class="ch-storage-cat">
                      <span><b>${esc(m.name || m.memberName || m.role || '成员')}</b> <small style="color:var(--muted-text,#949494);">(${esc(m.tool || m.provider || '')} · ${Number(m.calls || 0)} 次)</small></span>
                      <b>${esc(fmtTok(m.totalTokens || m.tokens || 0))} tok</b>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              ${roomBreakdown.length ? `
                <div class="ch-sec-head" style="margin-top:6px;margin-bottom:0;">
                  <span class="ch-sec-title">协作室房间消耗明细</span>
                </div>
                <div class="ch-storage-cats">
                  ${roomBreakdown.slice(0, 10).map((r) => `
                    <div class="ch-storage-cat">
                      <span><b>${esc(r.name || r.roomName || r.roomId || '协作室')}</b> <small style="color:var(--muted-text,#949494);">(${Number(r.calls || 0)} 次)</small></span>
                      <b>${esc(fmtTok(r.totalTokens || r.tokens || 0))} tok</b>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              ${Array.isArray(ld.chatBots) && ld.chatBots.length ? `
                <div class="ch-sec-head" style="margin-top:6px;margin-bottom:0;">
                  <span class="ch-sec-title">聊天 API Bot / CLI 挂载 Bot 列表</span>
                </div>
                <div class="ch-storage-cats">
                  ${ld.chatBots.slice(0, 10).map((b) => `
                    <div class="ch-storage-cat">
                      <span><b>${esc(b.name || b.id)}</b> <small style="color:var(--muted-text,#949494);">(${esc(b.model || b.provider || 'Bot')})</small></span>
                      <b>${b.totalTokens ? `${esc(fmtTok(b.totalTokens))} tok` : `${Number(b.messageCount || b.calls || 0)} 条`}</b>
                    </div>
                  `).join('')}
                </div>
              ` : ''}
            `)}
      </section>
    `;
  }

  async function loadLedger() {
    state.ledger.loading = true;
    state.ledger.error = '';
    render();
    try {
      let data;
      try {
        data = await computeApi(`/api/collab/usage/summary?range=${encodeURIComponent(state.ledger.range)}`);
      } catch (localErr) {
        const userToken = getAuthToken();
        if (!userToken) throw localErr;
        const r = await fetch(`/api/collab-relay/usage-summary?range=${encodeURIComponent(state.ledger.range)}`, {
          headers: { Authorization: `Bearer ${userToken}` },
          cache: 'no-store',
        });
        const rj = await r.json().catch(() => ({}));
        if (!r.ok || rj?.ok === false) throw localErr;
        data = rj;
      }
      state.ledger.data = data;
      const userToken = getAuthToken();
      if (userToken) {
        try {
          const r = await fetch('/api/apibots', { headers: { Authorization: `Bearer ${userToken}` }, cache: 'no-store' });
          if (r.ok) {
            const bj = await r.json().catch(() => null);
            state.ledger.chatBots = Array.isArray(bj?.bots) ? bj.bots : (Array.isArray(bj) ? bj : []);
          }
        } catch {}
      }
    } catch (err) {
      state.ledger.error = err?.message || '暂未获取到用量账本数据';
    } finally {
      state.ledger.loading = false;
      render();
    }
  }

  function fmtUptime(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    if (!n) return '未运行';
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = n % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function renderModelLibrary(ov) {
    const ggufs = Array.isArray(ov?.ggufModels) ? ov.ggufModels : [];
    const ollamaModels = Array.isArray(ov?.engines?.ollama?.models) ? ov.engines.ollama.models : [];
    // Combine all local models on disk for quick 1-click spawn (excluding mmproj vision projectors)
    const localPool = [
      ...ggufs.filter((g) => !/(?:^|[\\/])mmproj/i.test(String(g.relPath || ''))).map((g) => ({ engine: 'llama', name: g.relPath, sizeLabel: fmtGB(g.sizeMB) })),
      ...ollamaModels.map((m) => ({ engine: 'ollama', name: m.name, sizeLabel: fmtGB(m.sizeMB) })),
    ];
    return `
        <div class="ch-card" style="padding:12px 14px;gap:10px;">
          <div class="ch-sec-head" style="margin-bottom:0;">
            <span class="ch-sec-title">本机已就绪模型池 · LOCAL MODELS (${localPool.length})</span>
            <button type="button" class="ch-btn xs" data-ch-tab-jump="settings">设置框架路径</button>
          </div>
          ${ov?.modelsScanning && !localPool.length ? '<div class="ch-empty">正在查找本机模型…</div>' : localPool.length ? `
            <div class="ch-fleet-pool">
              ${localPool.slice(0, state.poolLimit).map((m) => `
                <div class="ch-fleet-pool-row">
                  <div style="min-width:0;overflow:hidden;">
                    <div style="font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(m.name)}">${esc(m.name)}</div>
                    <div style="font-size:10.5px;color:var(--muted-text,#949494);">${esc(m.engine.toUpperCase())} · ${esc(m.sizeLabel)}</div>
                  </div>
                  <button type="button" class="ch-btn xs primary" data-ch-fl-quick-add="${esc(m.engine)}|${esc(m.name)}" ${state.busyAction ? 'disabled' : ''}>+ 建实例</button>
                </div>
              `).join('')}
              ${localPool.length > state.poolLimit ? `<button type="button" class="ch-btn sm" id="ch-more-models">加载更多（还有 ${localPool.length-state.poolLimit} 个）</button>` : ''}
            </div>
          ` : '<div class="ch-empty" style="padding:14px;">还没有找到本地模型。<button type="button" class="ch-btn sm primary" id="ch-open-store">去模型商店下载</button> <button type="button" class="ch-btn sm" data-ch-tab-jump="engines" data-ch-section="storage">添加已有目录</button></div>'}
        </div>
      ${renderStore(ov)}
      ${renderStorage(ov)}
    `;
  }

  function renderFleetTab(ov) {
    const fleet = Array.isArray(ov?.modelFleet) ? ov.modelFleet : [];
    const discovered = Array.isArray(ov?.fleetDiscovered) ? ov.fleetDiscovered : [];
    const squads = Array.isArray(ov?.fleetSquads) ? ov.fleetSquads : [];
    const ggufs = Array.isArray(ov?.ggufModels) ? ov.ggufModels : [];
    const strataModels = Array.isArray(ov?.strataModels) ? ov.strataModels : [];
    const ollamaModels = Array.isArray(ov?.engines?.ollama?.models) ? ov.engines.ollama.models : [];
    const onlineCount = fleet.filter((s) => s.online).length;
    const totalFleetVram = fleet.reduce((sum, s) => sum + (Number(s.vramMB) || 0), 0);

    const legacyRoleName = (r) => ({
      chat: '对话', judge: '判官', vision: '视觉', embed: '向量', collab: '协作', custom: '',
    }[r] ?? String(r || '').trim());

    const modelOptionsFor = (slot) => {
      if (slot.engine === 'ollama') {
        return ollamaModels.map((m) => ({ val: m.name, lbl: `${m.name} (${fmtGB(m.sizeMB)})` }));
      }
      if (slot.engine === 'strata') {
        return strataModels.map((m) => ({ val: m.relPath, lbl: `${m.relPath} (${fmtGB(m.sizeMB)})` }));
      }
      return ggufs.map((m) => ({ val: m.relPath, lbl: `${m.relPath} (${fmtGB(m.sizeMB)})` }));
    };

    const ed = state.fleetEditor;
    const editorHtml = ed ? `
      <section class="ch-card ch-fleet-editor">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">${ed.isNew ? 'NEW' : 'EDIT'}</span>
            <span class="ch-gpu-name">${ed.isNew ? '新增本地模型实例' : `编辑：${esc(ed.name)}`}</span>
          </div>
          <button type="button" class="ch-btn sm" id="ch-fl-ed-cancel">取消</button>
        </div>
        <div class="ch-form-grid ch-form-compact">
          <label class="ch-field">
            <span>实例名称</span>
            <input type="text" class="ch-input" id="ch-fl-ed-name" value="${esc(ed.name || '')}" placeholder="自由命名（如 Qwen3.5 / 视觉识图 / 轻量路由）" />
          </label>
          <label class="ch-field">
            <span>自定义标签（完全自由，可留空）</span>
            <input type="text" class="ch-input" id="ch-fl-ed-role" value="${esc(legacyRoleName(ed.role))}" placeholder="任意 DIY 用途标签，如 主力 / 判官 / 识图 / 写码" />
          </label>
          <label class="ch-field">
            <span>引擎类型</span>
            <select class="ch-select" id="ch-fl-ed-engine">
              <option value="llama" ${ed.engine === 'llama' ? 'selected' : ''}>llama-server (GGUF 托管)</option>
              <option value="strata" ${ed.engine === 'strata' ? 'selected' : ''}>Strata (特调内核托管)</option>
              <option value="ollama" ${ed.engine === 'ollama' ? 'selected' : ''}>Ollama (预热/卸载)</option>
              <option value="external" ${ed.engine === 'external' ? 'selected' : ''}>外部本地端口接入</option>
            </select>
          </label>
          <label class="ch-field">
            <span>监听端口 (--port)</span>
            <input type="number" class="ch-input" id="ch-fl-ed-port" value="${esc(ed.port || 8080)}" min="1024" max="65535" />
          </label>
          <label class="ch-field ch-field-wide">
            <span>模型文件 / 名称</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-fl-ed-model" list="ch-fl-model-datalist" value="${esc(ed.selectedModel || '')}" placeholder="下拉选择或手填 .gguf / .strata / Ollama 模型名" />
              ${chPickBtn('file', 'ch-fl-ed-model', '选择本地模型文件', 'gguf')}
            </div>
            <datalist id="ch-fl-model-datalist">
              ${[...ggufs.map((g) => g.relPath), ...ollamaModels.map((m) => m.name)].map((v) => `<option value="${esc(v)}"></option>`).join('')}
            </datalist>
          </label>
          <label class="ch-field">
            <span>上下文 (-c)</span>
            <input type="number" class="ch-input" id="ch-fl-ed-ctx" value="${esc(ed.ctxSize || 8192)}" min="512" max="262144" step="512" />
          </label>
          <label class="ch-field">
            <span>GPU 层数 (-ngl，0=CPU)</span>
            <input type="number" class="ch-input" id="ch-fl-ed-ngl" value="${esc(ed.ngl ?? 99)}" min="0" max="999" />
          </label>
          <label class="ch-field">
            <span>视觉投影 (--mmproj，可选)</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-fl-ed-mmproj" value="${esc(ed.mmprojPath || '')}" placeholder="多模态识图选填" />
              ${chPickBtn('file', 'ch-fl-ed-mmproj', '选择视觉投影文件 (.gguf)', 'gguf')}
            </div>
          </label>
          <label class="ch-field">
            <span>空闲休眠 (分，0=常驻)</span>
            <input type="number" class="ch-input" id="ch-fl-ed-sleep" value="${esc(ed.idleSleepMin || 0)}" min="0" max="240" />
          </label>
          <label class="ch-field">
            <span>外部地址（仅外部引擎）</span>
            <input type="text" class="ch-input" id="ch-fl-ed-url" value="${esc(ed.url || '')}" placeholder="http://127.0.0.1:18088" />
          </label>
          <label class="ch-field">
            <span>独立程序路径（留空复用默认）</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-fl-ed-bin" value="${esc(ed.binPath || '')}" placeholder="留空共享引擎配置" />
              ${chPickBtn('file', 'ch-fl-ed-bin', '选择引擎可执行文件', 'exe')}
            </div>
          </label>
          <label class="ch-field ch-field-wide">
            <span>独立模型目录（留空复用默认）</span>
            <div class="ch-input-row">
              <input type="text" class="ch-input" id="ch-fl-ed-dir" value="${esc(ed.modelsDir || '')}" placeholder="留空共享 GGUF 目录" />
              ${chPickBtn('folder', 'ch-fl-ed-dir', '选择独立模型目录')}
            </div>
          </label>
          <label class="ch-field ch-field-wide">
            <span>自由 CLI 参数 & 环境变量</span>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <input type="text" class="ch-input" id="ch-fl-ed-extra" style="flex:1;min-width:180px;" value="${esc(ed.extraArgs || '')}" placeholder="任意 CLI 参数，如 -fa on -ctk q8_0 --embeddings" />
              <input type="text" class="ch-input" id="ch-fl-ed-env" style="flex:1;min-width:160px;" value="${esc(ed.envVars || '')}" placeholder="环境变量，如 CUDA_VISIBLE_DEVICES=0" />
            </div>
          </label>
          <div class="ch-field ch-field-wide" style="flex-direction:row;align-items:center;gap:14px;">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);">
              <input type="checkbox" id="ch-fl-ed-nothink" ${ed.disableThinking ? 'checked' : ''} />
              <span>关闭思考输出 (--reasoning-budget 0)</span>
            </label>
          </div>
        </div>
        <div class="ch-engine-foot">
          <button type="button" class="ch-btn sm primary" id="ch-fl-ed-save" ${state.busyAction ? 'disabled' : ''}>保存实例</button>
          <button type="button" class="ch-btn sm" id="ch-fl-ed-cancel-2">取消</button>
        </div>
      </section>
    ` : '';

    const recentFleetLogs = fleet
      .flatMap((s) => (s.logs || []).slice(-6).map((line) => `[${s.name}] ${line}`))
      .slice(-18);

    const savedPipes = Array.isArray(ov?.fleetPipelines) ? ov.fleetPipelines : [];
    const slotById = new Map(fleet.map((s) => [s.id, s]));
    const activeGroup = state.activeGroupId ? squads.find((g) => g.id === state.activeGroupId) || null : null;
    if (state.activeGroupId && !activeGroup) state.activeGroupId = '';

    const buildDraftForGroup = (grp) => {
      if (grp) {
        const saved = savedPipes.find((p) => p.groupId === grp.id);
        const memberSlots = (grp.slotIds || []).map((sid) => slotById.get(sid)).filter(Boolean);
        if (saved) {
          const copy = JSON.parse(JSON.stringify(saved));
          copy.groupId = grp.id;
          memberSlots.forEach((s) => {
            if (!copy.nodes.some((n) => n.kind === 'slot' && n.slotId === s.id)) {
              const cnt = copy.nodes.length;
              copy.nodes.push({ id: `n_${s.id}`, kind: 'slot', slotId: s.id, label: s.name, x: Math.min(680, 220 + ((cnt - 1) % 3) * 230), y: Math.min(200, 24 + Math.floor((cnt - 1) / 3) * 108) });
            }
          });
          return copy;
        }
        const nodes = [{ id: 'n_entry', kind: 'entry', slotId: '', label: '用户输入', x: 24, y: 112 }];
        memberSlots.forEach((s, i) => {
          nodes.push({ id: `n_${s.id}`, kind: 'slot', slotId: s.id, label: s.name, x: i === 0 ? 220 : 490, y: i === 0 ? 92 : (20 + (i - 1) * 112) });
        });
        const edges = memberSlots.length
          ? [{ id: `e_init_${grp.id}`, fromNode: 'n_entry', fromPort: 'out', toNode: `n_${memberSlots[0].id}`, toPort: 'in', wireType: 'main', aspect: '主对话', mode: 'passthrough' }]
          : [];
        return { id: `pipe_${grp.id}`, name: grp.name, groupId: grp.id, nodes, edges };
      }
      const ungroupedSaved = savedPipes.find((p) => !p.groupId) || savedPipes[0];
      if (ungroupedSaved) return JSON.parse(JSON.stringify(ungroupedSaved));
      const initNodes = [{ id: 'n_entry', kind: 'entry', slotId: '', label: '用户输入', x: 24, y: 112 }];
      fleet.slice(0, 4).forEach((s, i) => {
        initNodes.push({ id: `n_${s.id}`, kind: 'slot', slotId: s.id, label: s.name, x: i === 0 ? 220 : 490, y: i === 0 ? 92 : (20 + (i - 1) * 112) });
      });
      return { id: `pipe_${Date.now().toString(36)}`, name: '自定义模型连线', groupId: '', nodes: initNodes, edges: [] };
    };

    if (!state.pipeDraft || (activeGroup && state.pipeDraft.groupId !== activeGroup.id)) {
      state.pipeDraft = buildDraftForGroup(activeGroup);
    }
    const pipe = state.pipeDraft;
    const nodeById = new Map((pipe.nodes || []).map((n) => [n.id, n]));
    const pinPos = (node, port, isInput) => {
      if (!node) return { x: 0, y: 0 };
      const w = node.kind === 'entry' ? 136 : 196;
      if (isInput) return { x: node.x, y: node.y + 34 };
      const yOff = (port === 'delegate_vision' || port === 'entry_image')
        ? 56
        : ((port === 'observer' || port === 'entry_video') ? 80 : (port === 'entry_audio' ? 104 : 32));
      return { x: node.x + w, y: node.y + yOff };
    };
    const wireColor = (t) => (t === 'delegate' ? '#c084fc' : (t === 'observer' ? '#f0b84b' : '#46bf72'));
    const wireLabel = (e) => {
      const prefix = e.wireType === 'delegate' ? '委派' : (e.wireType === 'observer' ? (e.mode === 'route' ? '第三者路由' : (e.mode === 'watch' ? '第三者旁听' : '第三者把关')) : '主流');
      return e.aspect ? `${prefix}·${e.aspect}` : prefix;
    };
    const selEdge = (pipe.edges || []).find((e) => e.id === state.pipeSelectedEdgeId) || null;
    const svgPaths = (pipe.edges || []).map((e) => {
      const n1 = nodeById.get(e.fromNode);
      const n2 = nodeById.get(e.toNode);
      if (!n1 || !n2) return '';
      const p1 = pinPos(n1, e.fromPort, false);
      const p2 = pinPos(n2, e.toPort, true);
      const dx = Math.max(46, Math.abs(p2.x - p1.x) * 0.48);
      const d = `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`;
      const col = wireColor(e.wireType);
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2 - 6;
      const isSel = e.id === state.pipeSelectedEdgeId;
      return `
        <g class="ch-pipe-edge ${isSel ? 'is-selected' : ''}" data-pipe-edge="${esc(e.id)}">
          <path class="ch-edge-hit" d="${d}" fill="none" stroke="transparent" stroke-width="14" style="cursor:pointer;" />
          <path class="ch-edge-vis" d="${d}" fill="none" stroke="${col}" stroke-width="${isSel ? 3 : 2.2}" ${e.wireType === 'observer' ? 'stroke-dasharray="6 4"' : ''} style="cursor:pointer;" />
          <rect class="ch-edge-bg" x="${midX - 46}" y="${midY - 9}" width="92" height="17" rx="5" fill="#181818" stroke="${col}" stroke-opacity="0.6" stroke-width="1" style="cursor:pointer;" />
          <text class="ch-edge-txt" x="${midX}" y="${midY + 3}" text-anchor="middle" fill="${col}" font-size="10" style="pointer-events:none;">${esc(wireLabel(e).slice(0, 12))}</text>
        </g>
      `;
    }).join('');
    const candidateSlots = activeGroup
      ? (activeGroup.slotIds || []).map((sid) => slotById.get(sid)).filter(Boolean)
      : fleet;
    const unplacedSlots = candidateSlots.filter((s) => !(pipe.nodes || []).some((n) => n.kind === 'slot' && n.slotId === s.id));

    const groupedSlotIds = new Set(squads.flatMap((g) => g.slotIds || []));
    const standaloneSlots = fleet.filter((s) => !groupedSlotIds.has(s.id));

    const renderSlotCard = (s, inGroupId = '') => {
      const tagText = legacyRoleName(s.role);
      const opts = modelOptionsFor(s);
      const showLog = Boolean(state.fleetOpenLogs[s.id]);
      const isRunning = Boolean(s.managedRunning || s.online);
      const statusText = s.online
        ? `在线${s.latencyMs ? ` ${s.latencyMs}ms` : ''}`
        : (s.status === 'starting' ? '启动中' : (s.status === 'standby' ? '待机' : '已停止'));
      const capIconsHtml = [
        s.capabilities?.vision ? `<span class="ch-cap-i" title="视觉">${chIcon('eye', 11)}视觉</span>` : '',
        s.capabilities?.video ? `<span class="ch-cap-i" title="视频">${chIcon('film', 11)}视频</span>` : '',
        s.capabilities?.audio ? `<span class="ch-cap-i" title="语音">${chIcon('mic', 11)}语音</span>` : '',
      ].filter(Boolean).join('') || `<span class="ch-cap-i">${chIcon('text', 11)}纯文本</span>`;
      return `
        <article class="ch-fleet-card ${s.online ? 'is-online' : ''}" data-ch-fl-card="${esc(s.id)}" data-ch-fl-ingroup="${esc(inGroupId)}" title="长按卡片拖动：组内排序 / 拖出分离 / 碰撞融合">
          <div class="ch-fleet-head">
            <div class="ch-fleet-title-wrap">
              <span class="ch-fl-grip" title="长按拖拽融合">${chIcon('grip', 12)}</span>
              ${tagText ? `<span class="ch-fleet-role">${esc(tagText)}</span>` : ''}
              <b class="ch-fleet-name" title="${esc(s.name)}">${esc(s.name)}</b>
            </div>
            <span class="ch-status-chip ${s.online ? 'online' : ''}" style="flex-shrink:0;">${esc(statusText)}</span>
          </div>

          <div class="ch-fleet-meta-line">
            <span class="ch-fleet-port">:${esc(s.port)}</span>
            <span class="ch-proc-tag">${esc(s.engine.toUpperCase())}</span>
            <span class="ch-proc-tag ch-cap-tag" title="自动检测自本地模型权重/mmproj/引擎属性" style="${(s.capabilities?.vision || s.capabilities?.video || s.capabilities?.audio) ? 'color:#d8b4fe;border-color:rgba(192,132,252,0.4);' : ''}">${capIconsHtml}</span>
            <span>显存 <b>${s.vramMB > 0 ? esc(fmtGB(s.vramMB)) : (s.online ? '低/CPU' : '--')}</b></span>
            <span>运行 <b>${s.uptimeSec > 0 ? esc(fmtUptime(s.uptimeSec)) : (s.online ? '外部' : '--')}</b></span>
            <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-left:auto;" title="${esc(s.modeLabel)}">${esc(s.modeLabel)}</span>
          </div>

          ${s.engine !== 'external' ? `
            <div class="ch-fleet-inline">
              ${opts.length ? `
                <select class="ch-select ch-fl-compact-sel" data-fl-model="${esc(s.id)}" title="切换模型">
                  <option value="">-- 选择模型 --</option>
                  ${s.selectedModel && !opts.some((o) => o.val === s.selectedModel) ? `<option value="${esc(s.selectedModel)}" selected>${esc(s.selectedModel)}</option>` : ''}
                  ${opts.map((o) => `<option value="${esc(o.val)}" ${s.selectedModel === o.val ? 'selected' : ''}>${esc(o.lbl)}</option>`).join('')}
                </select>
              ` : `<div class="ch-input-row" style="flex:1;min-width:120px;"><input type="text" class="ch-input ch-fl-compact-sel" data-fl-model="${esc(s.id)}" value="${esc(s.selectedModel || '')}" placeholder="模型文件名 / 路径" />${s.engine !== 'ollama' ? chPickBtn('file', '', '选择本地模型文件', 'gguf') : ''}</div>`}
              ${s.engine !== 'ollama' ? `
                <input type="number" class="ch-input ch-fl-num" data-fl-ctx="${esc(s.id)}" value="${esc(s.ctxSize || 8192)}" min="512" max="262144" step="512" title="上下文长度 (-c)" />
                ${s.engine === 'llama' ? `
                  <input type="number" class="ch-input ch-fl-num-sm" data-fl-ngl="${esc(s.id)}" value="${esc(s.ngl ?? 99)}" min="0" max="999" title="GPU 层数 (-ngl)" />
                  <label class="ch-fl-chk" title="关闭思考输出"><input type="checkbox" data-fl-nothink="${esc(s.id)}" ${s.disableThinking ? 'checked' : ''} /><span>关思考</span></label>
                ` : ''}
              ` : ''}
            </div>
          ` : `
            <div class="ch-fleet-ext-line">${esc(s.openaiUrl)} · ${esc(s.activeModel || s.selectedModel || '未加载')}</div>
          `}

          <div class="ch-fleet-foot">
            <div style="display:inline-flex;gap:5px;flex-wrap:wrap;">
              ${s.engine !== 'external' ? (
                isRunning
                  ? `<button type="button" class="ch-btn xs" data-ch-fl-stop="${esc(s.id)}" ${state.busyAction ? 'disabled' : ''}>${chIcon('stop', 10)} 停止</button>
                     <button type="button" class="ch-btn xs primary" data-ch-fl-restart="${esc(s.id)}" ${state.busyAction ? 'disabled' : ''}>${chIcon('refresh', 11)} 热重启</button>`
                  : `<button type="button" class="ch-btn xs primary" data-ch-fl-start="${esc(s.id)}" ${state.busyAction ? 'disabled' : ''}>${chIcon('play', 10)} 启动</button>
                     <button type="button" class="ch-btn xs" data-ch-fl-save-inline="${esc(s.id)}" ${state.busyAction ? 'disabled' : ''}>保存</button>`
              ) : ''}
              ${s.online ? `<button type="button" class="ch-btn xs" data-ch-inject-bot="${esc(s.openaiUrl)}" data-ch-inject-model="${esc(s.activeModel || s.selectedModel || s.name)}">创建 Bot</button>` : ''}
              <button type="button" class="ch-btn xs" data-ch-copy-endpoint="${esc(s.openaiUrl)}" data-ch-copy-model="${esc(s.activeModel || s.selectedModel || 'local')}">复制</button>
            </div>
            <div style="display:inline-flex;gap:5px;">
              ${inGroupId ? `<button type="button" class="ch-btn xs" data-ch-fl-ungroup="${esc(inGroupId)}|${esc(s.id)}" title="移出当前模型组">移出组</button>` : ''}
              ${s.logs?.length ? `<button type="button" class="ch-btn xs" data-ch-fl-log="${esc(s.id)}">${showLog ? '收起日志' : '日志'}</button>` : ''}
              <button type="button" class="ch-btn xs" data-ch-fl-edit="${esc(s.id)}">编辑</button>
              <button type="button" class="ch-btn xs" data-ch-fl-del="${esc(s.id)}" ${state.busyAction ? 'disabled' : ''}>删除</button>
            </div>
          </div>

          ${showLog && s.logs?.length ? `<div class="ch-console" style="max-height:110px;">${esc(s.logs.join('\n'))}</div>` : ''}
        </article>
      `;
    };

    return `
      <section class="ch-fleet-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="ch-gpu-idx">CONSOLE</span>
          <b style="font-size:13.5px;">本地模型控制台</b>
          <span class="ch-status-chip ${onlineCount > 0 ? 'online' : ''}">在线 ${onlineCount} / ${fleet.length} · ${esc(fmtGB(totalFleetVram))}</span>
          <span style="font-size:11px;color:var(--muted-text,#949494);">长按模型卡片拖动：碰撞融合为组 · 组内排序 · 拖出分离</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto;">
          <button type="button" class="ch-btn sm primary" id="ch-fl-add-btn" ${state.busyAction ? 'disabled' : ''}>+ 新增实例</button>
        </div>
      </section>

      ${discovered.length ? `
        <div class="ch-fleet-discovered">
          <span style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#7cb3ff;">${chIcon('radar', 13)} 发现运行中的外部本地服务：</span>
          ${discovered.map((d) => `
            <span class="ch-fleet-disc-chip">
              <b>${esc(d.label)}</b> · ${esc(d.activeModel)} (${d.latencyMs}ms)
              <button type="button" class="ch-btn sm primary" style="height:22px;padding:0 7px;font-size:11px;" data-ch-fl-adopt="${esc(d.port)}|${esc(d.label)}|${esc(d.activeModel)}">+ 纳管</button>
            </span>
          `).join('')}
        </div>
      ` : ''}

      ${editorHtml}

      ${fleet.length ? `
        <section class="ch-fleet-board">
          ${squads.map((g) => {
            const members = (g.slotIds || []).map((sid) => slotById.get(sid)).filter(Boolean);
            const gOnline = members.filter((m) => m.online).length;
            const gVram = members.reduce((acc, m) => acc + (Number(m.vramMB) || 0), 0);
            const isActiveGrp = state.activeGroupId === g.id;
            const ve = g.vramEstimate || null;
            const veStyle = ve?.status === 'over'
              ? 'color:#f87171;border-color:rgba(248,113,113,0.45);background:rgba(248,113,113,0.1);'
              : (ve?.status === 'tight' ? 'color:#fbbf24;border-color:rgba(251,191,36,0.45);background:rgba(251,191,36,0.1);' : '');
            return `
              <div class="ch-fleet-group ${isActiveGrp ? 'is-active-group' : ''}" data-ch-fl-group="${esc(g.id)}">
                <div class="ch-fleet-group-head">
                  <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;cursor:pointer;" data-ch-grp-select="${esc(g.id)}">
                    <span class="ch-gpu-idx" style="display:inline-flex;align-items:center;gap:4px;color:#c084fc;border-color:rgba(192,132,252,0.4);background:rgba(192,132,252,0.14);">${chIcon('layers', 11)} 组 · ${members.length}</span>
                    <b style="font-size:13px;">${esc(g.name)}</b>
                    <span class="ch-status-chip ${gOnline > 0 ? 'online' : ''}">在线 ${gOnline}/${members.length} · ${esc(fmtGB(gVram))}</span>
                    ${ve && ve.estimatedMB > 0 ? `<span class="ch-status-chip" style="${veStyle}" title="基于本地模型权重、上下文长度与 GPU 层数估算">预估 ${esc(fmtGB(ve.estimatedMB))}${ve.gpuTotalMB ? ` / ${esc(fmtGB(ve.gpuTotalMB))}` : ''} · ${esc(ve.label)}</span>` : ''}
                  </div>
                  <div style="display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;">
                    <button type="button" class="ch-btn xs primary" data-ch-grp-apply="${esc(g.id)}" ${state.busyAction ? 'disabled' : ''}>${chIcon('bolt', 11)} 启动整组</button>
                    <button type="button" class="ch-btn xs ${isActiveGrp && state.pipeOpen ? 'primary' : ''}" data-ch-grp-open-pipe="${esc(g.id)}">${chIcon('link', 11)} ${isActiveGrp && state.pipeOpen ? '编排中' : '编排'}</button>
                    <details class="ch-more-menu">
                      <summary class="ch-btn xs" title="更多组操作">⋯</summary>
                      <div class="ch-more-pop">
                        <button type="button" class="ch-more-item" data-ch-grp-copy="${esc(g.id)}|${esc(g.name)}">复制网关接口</button>
                        <button type="button" class="ch-more-item" data-ch-grp-bot="${esc(g.id)}|${esc(g.name)}">创建聊天 Bot</button>
                        <button type="button" class="ch-more-item" data-ch-grp-rename="${esc(g.id)}">重命名该组</button>
                        <button type="button" class="ch-more-item is-danger" data-ch-grp-del="${esc(g.id)}" ${state.busyAction ? 'disabled' : ''}>解散模型组</button>
                      </div>
                    </details>
                  </div>
                </div>
                <div class="ch-fleet-group-grid">
                  ${members.map((s) => renderSlotCard(s, g.id)).join('')}
                </div>
              </div>
            `;
          }).join('')}
          ${standaloneSlots.map((s) => renderSlotCard(s, '')).join('')}
        </section>
      ` : `
        <div class="ch-empty" style="padding:18px 16px;">
          暂无模型实例。点右上角 <b>「+ 新增实例」</b> 或去<button type="button" class="ch-btn xs" data-ch-tab-jump="engines">模型库</button>点 <b>「+ 建实例」</b>，长按卡片拖拽到另一个模型上即可融合为一组。
        </div>
      `}

      <section class="ch-card" style="padding:11px 13px;gap:9px;">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx" style="color:#c084fc;border-color:rgba(192,132,252,0.38);background:rgba(192,132,252,0.12);">DIY WIRE</span>
            <span class="ch-gpu-name" style="font-size:13.5px;">DIY 模型连线编排（按组切换 · 拖拽接线）</span>
          </div>
          <div style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${activeGroup ? `<button type="button" class="ch-btn xs primary" data-ch-grp-apply="${esc(activeGroup.id)}" ${state.busyAction ? 'disabled' : ''}>${chIcon('bolt', 11)} 启动本组</button>` : ''}
            <button type="button" class="ch-btn xs primary" id="ch-pipe-save" ${state.busyAction ? 'disabled' : ''}>保存连线</button>
            <button type="button" class="ch-btn xs" id="ch-pipe-toggle">${state.pipeOpen ? '收起' : '展开'}</button>
          </div>
        </div>

        <div class="ch-pipe-group-tabs">
          <span style="font-size:11px;color:var(--muted-text,#949494);margin-right:2px;">按组切换：</span>
          ${squads.map((g) => `
            <button type="button" class="ch-pipe-group-pill ${state.activeGroupId === g.id ? 'is-active' : ''}" data-ch-grp-select="${esc(g.id)}">
              ${chIcon('layers', 11)} ${esc(g.name)} <span>(${(g.slotIds || []).length})</span>
            </button>
          `).join('')}
          <button type="button" class="ch-pipe-group-pill ${!state.activeGroupId ? 'is-active' : ''}" data-ch-grp-select="">
            独立 / 全部模型 <span>(${fleet.length})</span>
          </button>
          <span style="font-size:11px;color:var(--muted-text,#949494);margin-left:auto;">按住右侧圆点拖到目标接线 · 双击连线直接断开</span>
        </div>

        ${state.pipeOpen ? `
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--muted-text,#949494);">
            <span><i style="color:#46bf72;">━━</i> 主数据流</span>
            <span><i style="color:#c084fc;">━━</i> 多模态 / 能力委派</span>
            <span><i style="color:#f0b84b;">┄┄</i> 第三者旁路（不截断主流，按规则管某方面）</span>
            ${unplacedSlots.length ? `
              <div style="display:inline-flex;align-items:center;gap:5px;margin-left:auto;">
                <select class="ch-select" id="ch-pipe-add-slot-sel" style="height:24px;font-size:11px;">
                  ${unplacedSlots.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} (:${s.port})</option>`).join('')}
                </select>
                <button type="button" class="ch-btn xs primary" id="ch-pipe-add-slot-btn">+ 加入画布</button>
              </div>
            ` : ''}
          </div>

          <div class="ch-pipe-canvas" id="ch-pipe-canvas">
            <svg class="ch-pipe-svg" id="ch-pipe-svg" viewBox="0 0 920 310" preserveAspectRatio="none">
              <g id="ch-pipe-edges-layer">${svgPaths}</g>
              <path id="ch-pipe-live-wire" d="" fill="none" stroke="#c084fc" stroke-width="2.6" stroke-linecap="round" style="display:none;pointer-events:none;" />
            </svg>
            ${(pipe.nodes || []).map((n) => {
              const slot = n.kind === 'slot' ? slotById.get(n.slotId) : null;
              const title = n.kind === 'entry' ? (n.label || '用户输入') : (slot?.name || n.label || '已删槽位');
              const isFrom = (port) => state.pipeConnectFrom && state.pipeConnectFrom.nodeId === n.id && state.pipeConnectFrom.port === port;
              const nodeHeadIcon = n.kind === 'entry'
                ? chIcon('user', 12)
                : (slot?.capabilities?.vision ? chIcon('eye', 12) : (slot?.capabilities?.audio ? chIcon('mic', 12) : chIcon('text', 12)));
              return `
                <div class="ch-pipe-node ${n.kind === 'entry' ? 'is-entry' : ''} ${slot?.online ? 'is-online' : ''}" data-pipe-node="${esc(n.id)}" data-pipe-kind="${esc(n.kind)}" style="left:${n.x}px;top:${n.y}px;">
                  <div class="ch-pipe-node-head" data-pipe-drag="${esc(n.id)}">
                    <span class="ch-pipe-node-title">${nodeHeadIcon}<span>${esc(title)}</span></span>
                    ${n.kind === 'slot' ? `<button type="button" class="ch-pipe-x" data-pipe-rm-node="${esc(n.id)}" title="移出画布">×</button>` : ''}
                  </div>
                  <div class="ch-pipe-pins">
                    ${n.kind === 'slot' ? `<button type="button" class="ch-pin pin-in" data-pipe-in="${esc(n.id)}">● 接收</button>` : '<span></span>'}
                    <div class="ch-pin-outs">
                      <button type="button" class="ch-pin pin-main ${isFrom('out') ? 'is-active' : ''}" data-pipe-out="${esc(n.id)}|out|main" title="按住拖到目标节点接线">${n.kind === 'entry' ? '文本主流 ●' : '输出/主流 ●'}</button>
                      ${n.kind === 'entry' ? `
                        <button type="button" class="ch-pin pin-del ${isFrom('entry_image') ? 'is-active' : ''}" data-pipe-out="${esc(n.id)}|entry_image|delegate" title="把图片连到视觉描述模型，再把输出连回主模型接收">图片输入 ●</button>
                        <button type="button" class="ch-pin pin-del ${isFrom('entry_video') ? 'is-active' : ''}" data-pipe-out="${esc(n.id)}|entry_video|delegate" title="把视频连到视频描述模型，再把输出连回主模型接收">视频输入 ●</button>
                        <button type="button" class="ch-pin pin-del ${isFrom('entry_audio') ? 'is-active' : ''}" data-pipe-out="${esc(n.id)}|entry_audio|delegate" title="把语音连到语音识别模型，再把输出连回主模型接收">语音输入 ●</button>
                      ` : `
                        <button type="button" class="ch-pin pin-del ${isFrom('delegate_vision') ? 'is-active' : ''}" data-pipe-out="${esc(n.id)}|delegate_vision|delegate" title="按住拖到目标节点接线">能力委派 ●</button>
                        <button type="button" class="ch-pin pin-obs ${isFrom('observer') ? 'is-active' : ''}" data-pipe-out="${esc(n.id)}|observer|observer" title="按住拖到目标节点接线">第三者旁路 ●</button>
                      `}
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          ${selEdge ? `
            <div class="ch-pipe-edge-editor">
              <b>连线规则：</b>
              <select class="ch-select" id="ch-pe-type" style="height:25px;font-size:11.5px;">
                <option value="main" ${selEdge.wireType === 'main' ? 'selected' : ''}>主数据流</option>
                <option value="delegate" ${selEdge.wireType === 'delegate' ? 'selected' : ''}>能力委派 / 多模态回路</option>
                <option value="observer" ${selEdge.wireType === 'observer' ? 'selected' : ''}>第三者旁路监管</option>
              </select>
              ${selEdge.wireType === 'observer' ? `
                <select class="ch-select" id="ch-pe-mode" style="height:25px;font-size:11.5px;">
                  <option value="review" ${selEdge.mode === 'review' ? 'selected' : ''}>输出复核把关</option>
                  <option value="route" ${selEdge.mode === 'route' ? 'selected' : ''}>前置路由判断</option>
                  <option value="watch" ${selEdge.mode === 'watch' ? 'selected' : ''}>后台旁听提取</option>
                </select>
              ` : ''}
              <input type="text" class="ch-input" id="ch-pe-aspect" style="height:25px;flex:1;min-width:160px;font-size:11.5px;" value="${esc(selEdge.aspect || '')}" placeholder="自由填写管哪方面（如 图像描述 / 语气防OOC / 记忆提取）" />
              <button type="button" class="ch-btn xs primary" id="ch-pe-apply">应用</button>
              <button type="button" class="ch-btn xs" id="ch-pe-del">断线</button>
            </div>
          ` : ''}

          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <input type="text" class="ch-input" id="ch-pipe-test-prompt" style="flex:1;min-width:180px;height:27px;font-size:12px;" value="${esc(state.pipeTestPrompt)}" placeholder="输入一句测试话，演练或实测当前 DIY 连线链路…" />
            <label class="ch-fl-chk"><input type="checkbox" id="ch-pipe-test-img" ${state.pipeTestHasImage ? 'checked' : ''} /><span>附图片</span></label>
            <label class="ch-fl-chk"><input type="checkbox" id="ch-pipe-test-vid" ${state.pipeTestHasVideo ? 'checked' : ''} /><span>附视频</span></label>
            <label class="ch-fl-chk"><input type="checkbox" id="ch-pipe-test-aud" ${state.pipeTestHasAudio ? 'checked' : ''} /><span>附语音</span></label>
            <button type="button" class="ch-btn xs primary" id="ch-pipe-test-run" ${state.busyAction ? 'disabled' : ''}>${chIcon('play', 10)} 试跑连线</button>
          </div>

          ${Array.isArray(state.pipeTrace) && state.pipeTrace.length ? (() => {
            const totalMs = state.pipeTrace.reduce((acc, t) => acc + Math.max(1, Number(t.latencyMs) || 0), 0);
            const liveTotalMs = state.pipeTrace.reduce((acc, t) => acc + (Number(t.latencyMs) || 0), 0);
            const mainStep = state.pipeTrace.find((t) => t.step === 'main') || state.pipeTrace[state.pipeTrace.length - 1];
            return `
              <div class="ch-pipe-trace">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <span style="color:var(--text,#ededed);"><b>试跑结果：</b>${esc((mainStep?.reply || '').slice(0, 120))}</span>
                  <span class="ch-status-chip ${liveTotalMs > 0 ? 'online' : ''}">${liveTotalMs > 0 ? `${liveTotalMs}ms · ${state.pipeTrace.length} 环节` : `拓扑演练 · ${state.pipeTrace.length} 环节`}</span>
                </div>
                <details class="ch-diag-details">
                  <summary style="cursor:pointer;font-size:11px;color:var(--muted-text,#949494);">展开诊断明细与耗时瀑布条</summary>
                  <div class="ch-waterfall-wrap" style="margin-top:6px;">
                    <div class="ch-waterfall-bar">
                      ${state.pipeTrace.map((t) => {
                        const pct = Math.max(8, Math.round((Math.max(1, Number(t.latencyMs) || 0) / totalMs) * 100));
                        const cls = t.wireType === 'delegate' ? 'wf-del' : (t.wireType === 'observer' ? 'wf-obs' : 'wf-main');
                        return `<span class="ch-wf-seg ${cls}" style="flex:${pct} 1 0;" title="${esc(t.label)} (${t.latencyMs || 0}ms${t.tokensPerSec ? ` · ${t.tokensPerSec} tok/s` : ''})">${esc(t.aspect || t.label)} ${t.latencyMs ? `${t.latencyMs}ms` : ''}</span>`;
                      }).join('')}
                    </div>
                  </div>
                  ${state.pipeTrace.map((t, i) => `
                    <div class="ch-pipe-trace-row type-${esc(t.wireType || 'main')}">
                      <b>${i + 1}. ${esc(t.label)}</b>
                      <span class="ch-proc-tag">${esc(t.aspect || '')}</span>
                      <span class="ch-status-chip ${t.live ? 'online' : ''}">${t.live ? `实测 ${t.latencyMs}ms${t.tokensPerSec ? ` · ${t.tokensPerSec} tok/s` : ''}` : '拓扑演练'}</span>
                      <span style="color:var(--text,#ededed);">${esc(t.reply || '')}</span>
                    </div>
                  `).join('')}
                </details>
              </div>
            `;
          })() : ''}
        ` : ''}
      </section>

        <div class="ch-card" style="padding:12px 14px;gap:10px;">
          <div class="ch-sec-head" style="margin-bottom:0;">
            <span class="ch-sec-title">控制台实时日志 · CONSOLE OUTPUT</span>
            <span style="font-size:11px;color:var(--muted-text,#949494);">聚合全部托管实例输出</span>
          </div>
          <div class="ch-console" style="min-height:130px;max-height:220px;">${recentFleetLogs.length ? esc(recentFleetLogs.join('\n')) : '等待启动本地模型实例… 启动后各实例日志、端口与状态变化会实时汇总于此。'}</div>
        </div>
      ${renderProtection(ov)}
    `;
  }

  function renderShortcuts(ov) {
    const fleet = Array.isArray(ov?.modelFleet) ? ov.modelFleet.filter(s=>s?.id) : [];
    const ready = fleet.filter(s=>s.online && s.openaiUrl);
    const idle = fleet.filter(s=>s.engine!=='external' && !s.online && !s.managedRunning && s.status!=='starting' && s.selectedModel);
    const start = idle.length===1 ? idle[0] : null;
    const bot = ready.length===1 ? ready[0] : null;
    const model = bot?.activeModel || bot?.selectedModel || bot?.name;
    const disabled = state.busyAction || state.error || !ov ? 'disabled' : '';
    return `<section class="ch-shortcuts" aria-label="本机快捷操作">
      <div><strong>本地模型</strong>
      <span>${esc(bot?'可对话 · '+model:start?'待启动 · '+start.selectedModel:ready.length?'选择一个在线模型来聊天':fleet.length?'在控制台选好模型再启动':'先在模型库扫描或下载模型')}</span></div>
      ${start ? `<button type="button" class="ux-action" data-ch-fl-start="${esc(start.id)}" title="启动 ${esc(start.selectedModel)}" ${disabled}>启动${bot?' '+esc(start.name || start.selectedModel):'本地模型'}</button>`
        : `<button type="button" class="${bot?'ux-secondary':'ux-action'}" data-ch-tab-jump="${fleet.length?'fleet':'engines'}">${fleet.length?'管理模型':'查找模型'}</button>`}
      ${bot ? `<button type="button" class="ux-action" data-ch-inject-bot="${esc(bot.openaiUrl)}" data-ch-inject-model="${esc(model)}" ${disabled}>建聊天 Bot</button>`
        : ready.length ? '<button type="button" class="ux-secondary" data-ch-tab-jump="fleet">选模型建 Bot</button>' : ''}
      <button type="button" class="ux-secondary" data-ch-tab-jump="engines" data-ch-section="storage">本机磁盘</button>
    </section>`;
  }

  function syncLlamaLive(ov, previousTop) {
    const get = id => state.root.querySelector('#ch-lc-' + id);
    const chip = get('state');
    if (!chip) return;
    const engine = ov?.engines?.llama || {};
    const online = !!engine.online;
    const loading = !online && !engine.failure && (engine.status === 'starting' || engine.managedRunning);
    const active = engine.activeModel || '';
    const label = active.split(/[\\/]/).pop();
    chip.classList.toggle('online',online);
    chip.title = engine.failure || active;
    chip.style.maxWidth = '100%';
    chip.style.overflow = 'hidden';
    chip.style.textOverflow = 'ellipsis';
    chip.textContent = online ? '在线 · ' + (label || '运行中') : loading ? '加载中…' : engine.failure ? '启动失败' : '未运行';
    get('start').disabled = !!(state.busyAction || engine.managedRunning || loading);
    get('stop').disabled = !!state.busyAction || !engine.managedRunning;
    const longContext = Number(get('ctx').value) >= 131072;
    const busy = loading || online;
    get('hint').textContent = loading ? '模型正在加载，显示在线后再开始对话。' :
      engine.failure || (!online && longContext ? '上下文较长，占用更多内存和显存。如果启动失败，可先调小再试。' : '');
    const display = (el, show) => { el.hidden = !show; el.style.display = show ? '' : 'none'; };
    display(get('smaller'),!busy && longContext);
    const bot = get('bot'), copy = get('copy');
    const endpoint = engine.openaiUrl || (engine.url ? engine.url + '/v1' : '');
    for (const el of [bot,copy,state.root.querySelector('#ch-llama-bench')]) {
      display(el,online && !!endpoint);
      el.disabled = !online || !!state.busyAction;
    }
    bot.dataset.chInjectBot = copy.dataset.chCopyEndpoint = endpoint;
    bot.dataset.chInjectModel = copy.dataset.chCopyModel = active || 'local';
    const log = get('log');
    const text = (ov?.llamaLogs || []).join('\n');
    display(log,!!text);
    if (log.textContent !== text) {
      const top = previousTop ?? (log.scrollHeight-log.clientHeight-log.scrollTop < 4 ? Infinity : log.scrollTop);
      log.textContent = text;
      log.scrollTop = Math.min(top,log.scrollHeight);
    }
  }

  function render() {
    if (!state.root) return;
    const prevScrollTop = state.root.scrollTop;
    const oldLog = state.root.querySelector('#ch-lc-log');
    const logTop = oldLog && oldLog.scrollHeight-oldLog.clientHeight-oldLog.scrollTop >= 4 ? oldLog.scrollTop : Infinity;
    const pool = state.root.querySelector('.ch-fleet-pool');
    const poolTop = pool?.scrollTop || 0;
    // A toggle event is queued by the browser and may arrive after a refresh.
    const expanded = new Map([...state.root.querySelectorAll('details[data-ux-pref]')]
      .map(el => [el.dataset.uxPref, el.open]));
    const ov = state.overview;
    const hw = ov?.hardware;
    const health = hw?.health || { level: 'offline', label: state.error ? '未连接本机引擎' : '采集中' };
    const healthCls = health.level === 'critical'
      ? 'is-critical'
      : (health.level === 'warm' ? 'is-warm' : (hw ? '' : 'is-offline'));
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus.filter(Boolean) : [];
    const totalPowerW = gpus.reduce((s, g) => s + (Number(g.powerDrawW) || 0), 0);
    const totalLimitW = gpus.reduce((s, g) => s + (Number(g.powerLimitW) || 0), 0);
    const maxTempC = gpus.reduce((m, g) => (g.tempC !== null && (m === null || g.tempC > m) ? g.tempC : m), null);
    const totalVramUsedMB = gpus.reduce((s, g) => s + (Number(g.memUsedMB) || 0), 0);
    const totalVramMB = gpus.reduce((s, g) => s + (Number(g.memTotalMB) || 0), 0);
    const portMatrix = Array.isArray(ov?.portMatrix) ? ov.portMatrix : [];
    const onlinePorts = portMatrix.filter((p) => p.online).length;

    let bodyHtml = '';
    if (state.activeTab === 'fleet') bodyHtml = renderFleetTab(ov);
    else if (state.activeTab === 'settings') bodyHtml = renderFrameworkSettings(ov);
    else if (state.activeTab === 'engines') bodyHtml = renderModelLibrary(ov);
    else if (state.activeTab === 'ledger') bodyHtml = renderLedgerTab(ov);
    else bodyHtml = renderOverviewTab(ov);

    state.root.innerHTML = `
      <div class="ch-shell">
        <header class="ch-hero">
          <div class="ch-hero-left">
            <div class="ch-title-row">
              <h1 class="ch-title">算力中枢</h1><button type="button" class="ux-guide" data-ux-guide="compute" title="新手指南" aria-label="新手指南"><b aria-hidden="true">?</b><span>新手指南</span></button>
              <span class="ch-code-tag">COMPUTE HUB</span>
              <span class="ch-health-pill ${healthCls}"><i class="ch-dot"></i>${esc(health.label || '运行健康')}</span>
            </div>
            <p class="ch-sub">
              ${state.error
                ? esc(window.AgentChatUX?.explain(state.error,'compute') || state.error)
                : (ov ? `<span id="ch-stamp">上次刷新 ${esc(fmtTime(ov.sampledAt))}</span>${ov.scanning ? ' · 扫描中…' : ''}${gpus.length ? ` · 检测到 ${gpus.length} 张独立 GPU` : ' · CPU/内存模式'}` : '正在读取这台电脑的运行状态…')}
            </p>
          </div>
          <div class="ch-hero-actions">
            <div class="ch-tabs" role="tablist">
              <button type="button" class="ch-tab-btn ${state.activeTab === 'overview' ? 'active' : ''}" data-ch-tab="overview" title="总览仪表">总览</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'fleet' ? 'active' : ''}" data-ch-tab="fleet" title="模型控制台">控制台</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'settings' ? 'active' : ''}" data-ch-tab="settings">框架设置</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'engines' ? 'active' : ''}" data-ch-tab="engines">模型库</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'ledger' ? 'active' : ''}" data-ch-tab="ledger" title="算力账本">账本</button>
            </div>
            <button type="button" class="ch-btn" id="ch-refresh-btn" ${state.busyAction ? 'disabled' : ''}>刷新</button>
            <button type="button" class="ch-btn" id="ch-release-all-btn" ${state.busyAction || !ov ? 'disabled' : ''}>${chIcon('bolt', 13)} 一键清显存</button>
          </div>
        </header>

        ${state.activeTab==='overview' ? renderShortcuts(ov) : ''}
        <section class="ch-kpi-strip ch-kpi-strip-3">
          <div class="ch-kpi-card">
            <div class="ch-kpi-row">
              <div class="ch-kpi-left">
                <span class="ch-kpi-label">总显存占用</span>
                <span class="ch-kpi-sub" data-ch-kpi="vram-sub">${totalVramMB ? `共 ${fmtGB(totalVramMB)}` : '未检测'}${maxTempC !== null ? ` · ${maxTempC}°C` : ''}</span>
              </div>
              <span class="ch-kpi-val" data-ch-kpi="vram-val">${totalVramMB ? fmtGB(totalVramUsedMB) : '--'}</span>
            </div>
            <div class="ch-kpi-bar"><i data-ch-kpi="vram-bar" style="width:${totalVramMB ? Math.min(100, Math.round((totalVramUsedMB / totalVramMB) * 100)) : 0}%;background:#5b9cf6;"></i></div>
          </div>
          <div class="ch-kpi-card">
            <div class="ch-kpi-row">
              <div class="ch-kpi-left">
                <span class="ch-kpi-label">运行实例 & 负载</span>
                <span class="ch-kpi-sub" data-ch-kpi="power-sub">${gpus.length ? `功耗 ${totalPowerW.toFixed(0)}W / ${Math.round(totalLimitW || 0)}W` : 'CPU 模式'} · ${esc(ov?.profileMeta?.name || '平衡调度')}</span>
              </div>
              <span class="ch-kpi-val">${portMatrix.length ? `${onlinePorts} / ${portMatrix.length} 在线` : '--'}</span>
            </div>
            <div class="ch-kpi-bar"><i style="width:${portMatrix.length ? Math.round((onlinePorts / portMatrix.length) * 100) : 0}%;background:#46bf72;"></i></div>
          </div>
          <div class="ch-kpi-card">
            <div class="ch-kpi-row">
              <div class="ch-kpi-left">
                <span class="ch-kpi-label">AI 模型磁盘占用</span>
                <span class="ch-kpi-sub">${ov?.storage?.categories?.length || 0} 类模型库</span>
              </div>
              <span class="ch-kpi-val">${ov?.storage?.scanning && !ov.storage.scannedAt ? '扫描中…' : ov?.storage ? `${ov.storage.totalAiGB} GB` : '--'}</span>
            </div>
            <div class="ch-kpi-bar"><i style="width:${ov?.storage?.totalAiGB ? Math.min(100, Math.max(12, Math.round((ov.storage.totalAiGB / 256) * 100))) : 0}%;background:#c084fc;"></i></div>
          </div>
        </section>

        ${bodyHtml}
      </div>
    `;

    window.AgentChatUX?.restore(state.root);
    for (const el of state.root.querySelectorAll('details[data-ux-pref]')) {
      if (expanded.has(el.dataset.uxPref)) el.open = expanded.get(el.dataset.uxPref);
    }
    const nextPool = state.root.querySelector('.ch-fleet-pool');
    if (nextPool && poolTop) nextPool.scrollTop = poolTop;
    if (state.activeTab === 'settings') syncLlamaLive(ov,logTop);
    state.root.scrollTop = prevScrollTop;
    renderedOverview = overviewSignature(ov);
    bindEvents();
  }

  function readLlamaForm() {
    if (!state.root) return {};
    return {
      binPath: state.root.querySelector('#ch-lc-bin')?.value?.trim() || '',
      modelsPresetPath: state.root.querySelector('#ch-lc-preset-file')?.value?.trim() || '',
      modelsDir: state.root.querySelector('#ch-lc-dir')?.value?.trim() || '',
      selectedModel: state.root.querySelector('#ch-lc-model')?.value?.trim() || '',
      mmprojPath: state.root.querySelector('#ch-lc-mmproj')?.value?.trim() || '',
      port: Number(state.root.querySelector('#ch-lc-port')?.value) || 8080,
      ngl: Number(state.root.querySelector('#ch-lc-ngl')?.value ?? 99),
      ctxSize: Number(state.root.querySelector('#ch-lc-ctx')?.value) || 8192,
      disableThinking: Boolean(state.root.querySelector('#ch-lc-nothink')?.checked),
      flashAttn: state.root.querySelector('#ch-lc-fa')?.value || '',
      cacheTypeK: state.root.querySelector('#ch-lc-ctk')?.value || '',
      cacheTypeV: state.root.querySelector('#ch-lc-ctv')?.value || '',
      nCpuMoe: Number(state.root.querySelector('#ch-lc-ncpumoe')?.value) || 0,
      batchSize: Number(state.root.querySelector('#ch-lc-b')?.value) || 0,
      ubatchSize: Number(state.root.querySelector('#ch-lc-ub')?.value) || 0,
      parallel: Number(state.root.querySelector('#ch-lc-np')?.value) || 0,
      threads: Number(state.root.querySelector('#ch-lc-t')?.value) || 0,
      splitMode: state.root.querySelector('#ch-lc-sm')?.value || '',
      tensorSplit: state.root.querySelector('#ch-lc-ts')?.value?.trim() || '',
      mainGpu: state.root.querySelector('#ch-lc-mg')?.value?.trim() || '',
      jinja: Boolean(state.root.querySelector('#ch-lc-jinja')?.checked),
      mlock: Boolean(state.root.querySelector('#ch-lc-mlock')?.checked),
      noMmap: Boolean(state.root.querySelector('#ch-lc-nommap')?.checked),
      extraArgs: state.root.querySelector('#ch-lc-extra')?.value?.trim() || '',
      envVars: state.root.querySelector('#ch-lc-env')?.value?.trim() || '',
    };
  }

  function readStrataForm() {
    if (!state.root) return {};
    return {
      binPath: state.root.querySelector('#ch-sc-bin')?.value?.trim() || '',
      modelsDir: state.root.querySelector('#ch-sc-dir')?.value?.trim() || '',
      selectedModel: state.root.querySelector('#ch-sc-model')?.value?.trim() || '',
      port: Number(state.root.querySelector('#ch-sc-port')?.value) || 8081,
      ctxSize: Number(state.root.querySelector('#ch-sc-ctx')?.value) || 0,
      extraArgs: state.root.querySelector('#ch-sc-extra')?.value?.trim() || '',
      envVars: state.root.querySelector('#ch-sc-env')?.value?.trim() || '',
    };
  }

  async function runAction(fn, okMsg = '') {
    if (state.busyAction) return;
    overviewEpoch++;
    overviewLoading = false;
    state.busyAction = true;
    render();
    try {
      const res = await fn();
      if (res?.overview) state.overview = res.overview;
      state.error = '';
      if (okMsg) showToast(okMsg);
      return res;
    } catch (err) {
      const msg = err?.message || '操作失败';
      showToast(msg, true);
    } finally {
      state.busyAction = false;
      render();
    }
  }

  function createComputeBot(baseUrl, options) {
    const local = ['127.0.0.1','localhost','[::1]'];
    if (!local.includes(location.hostname)) {
      if (!local.includes(new URL(baseUrl).hostname) || !window.AgentChatLocalBots?.createLocalModel)
        throw Error('请更新电脑客户端，在本机算力页创建助手');
      return window.AgentChatLocalBots.createLocalModel(options);
    }
    return fetch('/api/apibots',options);
  }

  function bindEvents() {
    if (!state.root) return;
    state.root.querySelector('#ch-refresh-btn')?.addEventListener('click', () => loadOverview(true, true));
    state.root.querySelector('#ch-release-all-btn')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/release-vram', {
        method: 'POST',
        body: JSON.stringify({ target: 'all' }),
      }), '已执行一键显存释放');
    });
    state.root.querySelector('#ch-goto-comfy')?.addEventListener('click', () => {
      window.AiryShell?.close?.({ silent: true });
      window.AgentChatComfyStudio?.open?.();
    });
    state.root.querySelectorAll('[data-ch-tab], [data-ch-tab-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-ch-tab') || btn.getAttribute('data-ch-tab-jump');
        if (next && next !== state.activeTab) {
          if (!btn.hasAttribute('data-guide-jump')) window.AgentChatUX?.write('compute.tab', next);
          state.root.scrollTop = 0;
          state.activeTab = next;
          if (next === 'ledger' && !state.ledger.data) loadLedger();
          else render();
        }
        if (btn.dataset.chSection === 'storage') state.root.querySelector('#ch-storage')?.scrollIntoView({block:'start'});
      });
    });
    state.root.querySelector('#ch-storage-rescan')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/storage/scan', { method: 'POST', body: '{}' }), '已启动扫描，结果会自动更新');
    });
    state.root.querySelector('#ch-ee-save')?.addEventListener('click', () => {
      const ttsUrl = state.root.querySelector('#ch-ee-tts')?.value?.trim() || 'http://127.0.0.1:9880';
      const whisperUrl = state.root.querySelector('#ch-ee-whisper')?.value?.trim() || 'http://127.0.0.1:8000';
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ extraEngines: { ttsUrl, whisperUrl } }),
      }), '本地语音引擎端点已保存');
    });
    state.root.querySelector('#ch-vision-demand')?.addEventListener('click', () => {
      const visionHelperOnDemand = state.overview?.visionHelperOnDemand === false;
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST', body: JSON.stringify({ visionHelperOnDemand }),
      }), visionHelperOnDemand ? '有图片时才启动视觉副模型' : '已恢复整组启动');
    });
    state.root.querySelector('#ch-quick-stop-strata')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/strata/stop', { method: 'POST', body: '{}' }), '已停止 Strata 引擎');
    });
    state.root.querySelectorAll('[data-ch-copy-text]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const text = btn.getAttribute('data-ch-copy-text') || '';
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          showToast('已复制完整启动命令');
        } catch {
          showToast(text);
        }
      });
    });
    state.root.querySelector('#ch-hf-mirror-sel')?.addEventListener('change', (e) => {
      const hfMirrorUrl = e.target.value || 'https://huggingface.co';
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ hfMirrorUrl }),
      }), `已切换下载源：${hfMirrorUrl}`);
    });
    state.root.querySelector('#ch-gguf-dl-cancel')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/models/download-cancel', { method: 'POST', body: '{}' }), '已取消 GGUF 下载');
    });
    state.root.querySelector('#ch-gguf-picker-close')?.addEventListener('click', () => {
      state.ggufPicker = { repo: '', loading: false, error: '', files: [], mirror: '' };
      render();
    });
    const bindStoreActionButtons = (scopeEl) => {
      if (!scopeEl) return;
      scopeEl.querySelectorAll('[data-ch-gguf-pick]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const repo = btn.getAttribute('data-ch-gguf-pick') || '';
          if (!repo) return;
          const request = state.ggufPicker = { repo, loading: true, error: '', files: [], mirror: state.overview?.hfMirrorUrl || '' };
          render();
          state.root.querySelector('.ch-gguf-picker')?.scrollIntoView({block:'nearest'});
          try {
            const res = await computeApi(`/api/collab/comfy/compute/models/files?repo=${encodeURIComponent(repo)}`);
            if (state.ggufPicker !== request) return;
            state.ggufPicker = { repo: res.repo || repo, loading: false, error: '', files: Array.isArray(res.files) ? res.files : [], mirror: res.mirror || '' };
          } catch (err) {
            if (state.ggufPicker !== request) return;
            state.ggufPicker = { repo, loading: false, error: err?.message || '获取仓库文件列表失败', files: [], mirror: '' };
          }
          if (state.open && state.activeTab === 'engines') render();
        });
      });
      scopeEl.querySelectorAll('[data-ch-ollama-pull]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const model = btn.getAttribute('data-ch-ollama-pull');
          runAction(() => computeApi('/api/collab/comfy/compute/ollama/pull', {
            method: 'POST',
            body: JSON.stringify({ model }),
          }), `已开始后台拉取 ${model}`);
        });
      });
    };
    bindStoreActionButtons(state.root);
    state.root.querySelectorAll('[data-ch-gguf-dl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = btn.getAttribute('data-ch-gguf-dl') || '';
        const sep = raw.indexOf('|');
        if (sep < 0) return;
        const repo = raw.slice(0, sep);
        const filename = raw.slice(sep + 1);
        runAction(() => computeApi('/api/collab/comfy/compute/models/download-gguf', {
          method: 'POST',
          body: JSON.stringify({ repo, filename }),
        }), `已开始后台直下 ${filename}`);
      });
    });
    state.root.querySelectorAll('[data-ch-ledger-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.ledger.range = btn.getAttribute('data-ch-ledger-range') || '7d';
        loadLedger();
      });
    });
    state.root.querySelector('#ch-ledger-refresh')?.addEventListener('click', () => loadLedger());
    state.root.querySelectorAll('[data-ch-profile]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-profile');
        runAction(() => computeApi('/api/collab/comfy/compute/profile', {
          method: 'POST',
          body: JSON.stringify({ profile: id }),
        }), '情景模式已切换');
      });
    });
    state.root.querySelectorAll('[data-ch-release]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-ch-release');
        runAction(() => computeApi('/api/collab/comfy/compute/release-vram', {
          method: 'POST',
          body: JSON.stringify({ target }),
        }), `已释放 ${target} 显存`);
      });
    });
    state.root.querySelector('#ch-quick-stop-llama')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/llama/stop', { method: 'POST', body: '{}' }), '已停止 llama-server');
    });

    // Phase 2: Ollama controls
    state.root.querySelectorAll('[data-ch-ollama-load]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const model = btn.getAttribute('data-ch-ollama-load');
        runAction(() => computeApi('/api/collab/comfy/compute/ollama/load', {
          method: 'POST',
          body: JSON.stringify({ model }),
        }), `已预热加载 ${model}`);
      });
    });
    state.root.querySelectorAll('[data-ch-ollama-unload]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const model = btn.getAttribute('data-ch-ollama-unload');
        runAction(() => computeApi('/api/collab/comfy/compute/ollama/unload', {
          method: 'POST',
          body: JSON.stringify({ model }),
        }), `已卸载 ${model} 释放显存`);
      });
    });
    state.root.querySelectorAll('[data-ch-ollama-bench]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const model = btn.getAttribute('data-ch-ollama-bench');
        const res = await runAction(() => computeApi('/api/collab/comfy/compute/ollama/benchmark', {
          method: 'POST',
          body: JSON.stringify({ model }),
        }));
        if (res?.benchmark) {
          state.benchByKey[`ollama:${model}`] = res.benchmark;
          showToast(`⚡ ${model}：${res.benchmark.tokensPerSec} tok/s（首字 ${res.benchmark.ttftMs}ms）`);
          render();
        }
      });
    });
    state.root.querySelectorAll('[data-ch-copy-endpoint]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const endpoint = btn.getAttribute('data-ch-copy-endpoint') || '';
        const model = btn.getAttribute('data-ch-copy-model') || '';
        const text = `接口地址 (Base URL): ${endpoint}\n模型名 (Model): ${model}\nAPI Key: local (任意非空字符)`;
        try {
          await navigator.clipboard.writeText(text);
          showToast(`已复制 ${model} 接入配置，可直接粘贴进 Bot / 协作室`);
        } catch {
          showToast(`${endpoint} · ${model}`);
        }
      });
    });

    // Module 2: Ollama pull / delete & Quick Chat Sandbox
    state.root.querySelector('#ch-ollama-pull-btn')?.addEventListener('click', () => {
      const model = state.root.querySelector('#ch-ollama-pull-input')?.value?.trim() || '';
      if (!model) { showToast('请输入模型名（如 qwen3:8b）', true); return; }
      runAction(() => computeApi('/api/collab/comfy/compute/ollama/pull', {
        method: 'POST',
        body: JSON.stringify({ model }),
      }), `已开始后台拉取 ${model}`);
    });
    state.root.querySelectorAll('[data-ch-ollama-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const model = btn.getAttribute('data-ch-ollama-delete');
        if (!confirm(`确定要从本地磁盘永久删除 Ollama 模型「${model}」吗？`)) return;
        runAction(() => computeApi('/api/collab/comfy/compute/ollama/delete', {
          method: 'POST',
          body: JSON.stringify({ model }),
        }), `已删除 ${model}`);
      });
    });
    state.root.querySelector('#ch-sb-send')?.addEventListener('click', async () => {
      const engine = state.root.querySelector('#ch-sb-engine')?.value || 'ollama';
      const model = state.root.querySelector('#ch-sb-model')?.value?.trim() || '';
      const prompt = state.root.querySelector('#ch-sb-prompt')?.value?.trim() || '';
      state.sandbox = { ...state.sandbox, engine, model, prompt };
      const res = await runAction(() => computeApi('/api/collab/comfy/compute/sandbox/chat', {
        method: 'POST',
        body: JSON.stringify({ engine, model, prompt }),
      }));
      if (res?.chat) {
        state.sandbox.lastResult = res.chat;
        showToast(`⚡ ${res.chat.tokensPerSec} tok/s · 首字 ${res.chat.ttftMs}ms`);
        render();
      }
    });

    // Module 3: One-click inject local model as Agent Chat API Bot
    state.root.querySelectorAll('[data-ch-inject-bot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const baseUrl = btn.getAttribute('data-ch-inject-bot') || '';
        const model = btn.getAttribute('data-ch-inject-model') || '';
        const userToken = getAuthToken();
        if (!userToken) {
          try { await navigator.clipboard.writeText(`${baseUrl} | ${model}`); } catch {}
          showToast('当前为免登录预览模式：已复制接入参数，在正式客户端内点此按钮将直接创建聊天 Bot！');
          return;
        }
        const botName = `本地 ${model.split(/[\\/]/).pop()}`.slice(0, 32);
        runAction(async () => {
          const resp = await createComputeBot(baseUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({
              name: botName,
              provider: 'openai',
              baseUrl,
              apiKey: 'local',
              model,
              systemPrompt: `你是运行在用户本机显卡上的本地 AI 助手（${model}），回复简洁高效。`,
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || data?.ok === false) throw new Error(data?.error || `创建 Bot 失败 (${resp.status})`);
          return {};
        }, `✅ 已一键创建聊天 Bot「${botName}」，可直接去消息列表或 AI 指挥舱对话！`);
      });
    });

    // Local Model Fleet Console events
    const readInlineSlot = (id) => {
      const patch = {};
      const mEl = state.root.querySelector(`[data-fl-model="${id}"]`);
      if (mEl) patch.selectedModel = mEl.value?.trim() || '';
      const cEl = state.root.querySelector(`[data-fl-ctx="${id}"]`);
      if (cEl) patch.ctxSize = Number(cEl.value) || 8192;
      const nEl = state.root.querySelector(`[data-fl-ngl="${id}"]`);
      if (nEl) patch.ngl = Number(nEl.value ?? 99);
      const tEl = state.root.querySelector(`[data-fl-nothink="${id}"]`);
      if (tEl) patch.disableThinking = Boolean(tEl.checked);
      return patch;
    };
    state.root.querySelectorAll('[data-ch-grp-open-pipe]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const gid = el.getAttribute('data-ch-grp-open-pipe') || '';
        const same = state.activeGroupId === gid && state.pipeOpen;
        state.activeGroupId = gid;
        state.pipeOpen = !same;
        if (!same) {
          state.pipeDraft = null;
          state.pipeSelectedEdgeId = '';
          state.pipeConnectFrom = null;
          state.pipeTrace = null;
        }
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-grp-copy]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const [gid, gname] = String(btn.getAttribute('data-ch-grp-copy') || '').split('|');
        const host = state.bridgeHost || 'http://127.0.0.1:3323';
        const baseUrl = `${host}/api/collab/comfy/compute/fleet/v1`;
        const modelId = `group:${gid}`;
        const text = `接口地址 (Base URL): ${baseUrl}\n模型名 (Model): ${modelId}\n名称: ${gname}\n认证: Bearer <本机协作令牌>`;
        try {
          await navigator.clipboard.writeText(text);
          showToast(`已复制模型组「${gname}」OpenAI 兼容接口配置`);
        } catch {
          showToast(`${baseUrl} · ${modelId}`);
        }
      });
    });
    state.root.querySelectorAll('[data-ch-grp-bot]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const [gid, gname] = String(btn.getAttribute('data-ch-grp-bot') || '').split('|');
        const host = state.bridgeHost || 'http://127.0.0.1:3323';
        const baseUrl = `${host}/api/collab/comfy/compute/fleet/v1`;
        const modelId = `group:${gid}`;
        const userToken = getAuthToken();
        if (!userToken) {
          try { await navigator.clipboard.writeText(`${baseUrl} | ${modelId}`); } catch {}
          showToast('当前为免登录预览模式：已复制组网关地址，在正式客户端内点此按钮将直接创建群聊 Bot');
          return;
        }
        const botName = `DIY组·${gname}`.slice(0, 32);
        runAction(async () => {
          const resp = await createComputeBot(baseUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({
              name: botName,
              provider: 'openai',
              baseUrl,
              apiKey: state.bridgeToken || 'local',
              model: modelId,
              systemPrompt: `你是由本机 DIY 模型组「${gname}」驱动的多模型协作助手。`,
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || data?.ok === false) throw new Error(data?.error || `创建 Bot 失败 (${resp.status})`);
          return {};
        }, `已一键创建 DIY 模型组聊天 Bot「${botName}」`);
      });
    });
    state.root.querySelectorAll('[data-ch-grp-export]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const gid = btn.getAttribute('data-ch-grp-export') || '';
        if (!gid) return;
        try {
          const res = await computeApi(`/api/collab/comfy/compute/fleet/recipe/export?id=${encodeURIComponent(gid)}`);
          const jsonStr = JSON.stringify(res?.recipe || {}, null, 2);
          try {
            await navigator.clipboard.writeText(jsonStr);
            showToast('已复制便携 DIY 配方 JSON 到剪贴板（已自动剔除本机路径），可直接发给群友导入');
          } catch {
            prompt('请复制以下 DIY 配方 JSON：', jsonStr);
          }
        } catch (err) {
          showToast(err?.message || '导出配方失败', true);
        }
      });
    });
    state.root.querySelector('#ch-fl-add-btn')?.addEventListener('click', () => {
      const usedPorts = new Set((state.overview?.modelFleet || []).map((s) => Number(s.port)));
      let nextPort = 8080;
      while (usedPorts.has(nextPort) && nextPort < 8200) nextPort += 1;
      state.fleetEditor = { isNew: true, name: '', role: '', engine: 'llama', port: nextPort, ctxSize: 8192, ngl: 99, disableThinking: false, idleSleepMin: 0 };
      render();
    });
    state.root.querySelectorAll('[data-ch-fl-quick-add]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = btn.getAttribute('data-ch-fl-quick-add') || '';
        const sep = raw.indexOf('|');
        const engine = sep > 0 ? raw.slice(0, sep) : 'llama';
        const modelName = sep > 0 ? raw.slice(sep + 1) : raw;
        const custom = engine === 'llama' && state.overview?.ggufModels?.find(m=>m.fullPath===modelName);
        const usedPorts = new Set((state.overview?.modelFleet || []).map((s) => Number(s.port)));
        let nextPort = engine === 'ollama' ? 11434 : 8080;
        if (engine !== 'ollama') {
          while (usedPorts.has(nextPort) && nextPort < 8200) nextPort += 1;
        }
        const shortName = modelName.replace(/\.gguf$/i, '').split(/[\\/]/).pop().slice(0, 32);
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/upsert', {
          method: 'POST',
          body: JSON.stringify({ name: shortName, role: '', engine, port: nextPort, selectedModel: custom?.modelPath || modelName,
            ...(custom?.modelsDir ? {modelsDir:custom.modelsDir} : {}), ctxSize: 8192, ngl: 99 }),
        }), `已添加实例「${shortName}」(:${nextPort})，去「控制台」启动`);
      });
    });
    state.root.querySelectorAll('#ch-fl-ed-cancel, #ch-fl-ed-cancel-2').forEach((btn) => {
      btn.addEventListener('click', () => { state.fleetEditor = null; render(); });
    });
    state.root.querySelector('#ch-fl-ed-save')?.addEventListener('click', () => {
      const payload = {
        ...(state.fleetEditor?.id ? { id: state.fleetEditor.id } : {}),
        name: state.root.querySelector('#ch-fl-ed-name')?.value?.trim() || '本地模型槽位',
        role: state.root.querySelector('#ch-fl-ed-role')?.value || 'chat',
        engine: state.root.querySelector('#ch-fl-ed-engine')?.value || 'llama',
        port: Number(state.root.querySelector('#ch-fl-ed-port')?.value) || 8080,
        selectedModel: state.root.querySelector('#ch-fl-ed-model')?.value?.trim() || '',
        ctxSize: Number(state.root.querySelector('#ch-fl-ed-ctx')?.value) || 8192,
        ngl: Number(state.root.querySelector('#ch-fl-ed-ngl')?.value ?? 99),
        mmprojPath: state.root.querySelector('#ch-fl-ed-mmproj')?.value?.trim() || '',
        idleSleepMin: Number(state.root.querySelector('#ch-fl-ed-sleep')?.value) || 0,
        url: state.root.querySelector('#ch-fl-ed-url')?.value?.trim() || '',
        binPath: state.root.querySelector('#ch-fl-ed-bin')?.value?.trim() || '',
        modelsDir: state.root.querySelector('#ch-fl-ed-dir')?.value?.trim() || '',
        extraArgs: state.root.querySelector('#ch-fl-ed-extra')?.value?.trim() || '',
        envVars: state.root.querySelector('#ch-fl-ed-env')?.value?.trim() || '',
        disableThinking: Boolean(state.root.querySelector('#ch-fl-ed-nothink')?.checked),
      };
      runAction(async () => {
        const res = await computeApi('/api/collab/comfy/compute/fleet/upsert', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.fleetEditor = null;
        return res;
      }, `已保存槽位「${payload.name}」`);
    });
    state.root.querySelectorAll('[data-ch-fl-adopt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [portStr, label, model] = String(btn.getAttribute('data-ch-fl-adopt') || '').split('|');
        const port = Number(portStr) || 18088;
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/upsert', {
          method: 'POST',
          body: JSON.stringify({ name: label || `外部模型 :${port}`, role: 'chat', engine: 'external', port, url: `http://127.0.0.1:${port}`, selectedModel: model || '' }),
        }), `已将 ${label || `:${port}`} 纳管到模型控制台`);
      });
    });
    state.root.querySelectorAll('[data-ch-fl-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-edit');
        const hit = (state.overview?.modelFleet || []).find((s) => s.id === id);
        if (!hit) return;
        state.fleetEditor = { isNew: false, ...hit };
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-fl-log]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-log');
        state.fleetOpenLogs[id] = !state.fleetOpenLogs[id];
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-fl-save-inline]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-save-inline');
        const patch = readInlineSlot(id);
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/upsert', {
          method: 'POST',
          body: JSON.stringify({ id, ...patch }),
        }), '槽位参数已保存');
      });
    });
    state.root.querySelectorAll('[data-ch-fl-start]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-start');
        const override = readInlineSlot(id);
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/start', {
          method: 'POST',
          body: JSON.stringify({ id, override }),
        }), '已启动模型槽位');
      });
    });
    state.root.querySelectorAll('[data-ch-fl-stop]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-stop');
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/stop', {
          method: 'POST',
          body: JSON.stringify({ id }),
        }), '已停止模型槽位');
      });
    });
    state.root.querySelectorAll('[data-ch-fl-restart]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-restart');
        const override = readInlineSlot(id);
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/restart', {
          method: 'POST',
          body: JSON.stringify({ id, override }),
        }), '已应用新参数并热重启该槽位');
      });
    });
    state.root.querySelectorAll('[data-ch-fl-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-fl-del');
        if (!confirm('确定要删除这个模型槽位吗？（运行中会自动先停止）')) return;
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/delete', {
          method: 'POST',
          body: JSON.stringify({ id }),
        }), '已删除模型槽位');
      });
    });
    // Group switching, management & Long-Press Drag-to-Fuse
    state.root.querySelectorAll('[data-ch-grp-select]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const gid = el.getAttribute('data-ch-grp-select') || '';
        state.activeGroupId = gid;
        state.pipeDraft = null;
        state.pipeSelectedEdgeId = '';
        state.pipeConnectFrom = null;
        state.pipeTrace = null;
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-grp-apply]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-ch-grp-apply') || '';
        if (!id) return;
        runAction(() => computeApi('/api/collab/comfy/compute/fleet/squad', {
          method: 'POST',
          body: JSON.stringify({ action: 'apply', id }),
        }), '已切换并启动该模型组');
      });
    });
    state.root.querySelectorAll('[data-ch-grp-rename]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-ch-grp-rename') || '';
        const grp = (state.overview?.fleetSquads || []).find((g) => g.id === id);
        if (!grp) return;
        const nextName = prompt('请输入新的模型组名称：', grp.name || '');
        if (!nextName || !nextName.trim()) return;
        runAction(async () => {
          const res = await computeApi('/api/collab/comfy/compute/fleet/squad', {
            method: 'POST',
            body: JSON.stringify({ action: 'rename', id, name: nextName.trim() }),
          });
          if (state.pipeDraft?.groupId === id) state.pipeDraft.name = nextName.trim();
          return res;
        }, `已重命名为「${nextName.trim()}」`);
      });
    });
    state.root.querySelectorAll('[data-ch-grp-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-ch-grp-del') || '';
        if (!id || !confirm('确定解散该模型组吗？（不会删除里面的模型实例）')) return;
        runAction(async () => {
          const res = await computeApi('/api/collab/comfy/compute/fleet/squad', {
            method: 'POST',
            body: JSON.stringify({ action: 'delete', id }),
          });
          if (state.activeGroupId === id) { state.activeGroupId = ''; state.pipeDraft = null; }
          return res;
        }, '已解散模型组');
      });
    });
    state.root.querySelectorAll('[data-ch-fl-ungroup]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const [gid, sid] = String(btn.getAttribute('data-ch-fl-ungroup') || '').split('|');
        if (!gid || !sid) return;
        runAction(async () => {
          const res = await computeApi('/api/collab/comfy/compute/fleet/squad', {
            method: 'POST',
            body: JSON.stringify({ action: 'remove_member', id: gid, slotId: sid }),
          });
          if (res?.dissolved && state.activeGroupId === gid) {
            state.activeGroupId = '';
            state.pipeDraft = null;
          }
          return res;
        }, '已将模型移出当前组');
      });
    });

    // Long-press on any model card -> drag to fuse with adjacent model or group
    state.root.querySelectorAll('.ch-fleet-card[data-ch-fl-card]').forEach((card) => {
      card.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('button, input, select, option, label, a, textarea')) return;
        const sourceSlotId = card.getAttribute('data-ch-fl-card') || '';
        const sourceGroupId = card.getAttribute('data-ch-fl-ingroup') || '';
        if (!sourceSlotId) return;

        const startX = e.clientX;
        const startY = e.clientY;
        let dragging = false;
        let ghost = null;
        let currentTargetEl = null;
        let currentReorderCls = '';
        let detachGroupEl = null;
        let dropIntent = null; // { kind: 'fuse'|'reorder'|'detach', ... }

        card.classList.add('is-hold-arming');
        const holdTimer = setTimeout(() => {
          dragging = true;
          state.isDraggingUi = true;
          card.classList.remove('is-hold-arming');
          card.classList.add('is-dragging-src');

          const rect = card.getBoundingClientRect();
          ghost = document.createElement('div');
          ghost.id = 'ch-fleet-drag-ghost';
          ghost.className = 'ch-fleet-drag-ghost';
          const slotName = card.querySelector('.ch-fleet-name')?.textContent || '模型实例';
          ghost.innerHTML = `<div class="ch-ghost-title">${chIcon('layers', 12)} <span>${esc(slotName)}</span></div><div class="ch-ghost-hint">${sourceGroupId ? '组内左右拖动排序 · 拖出框外分离组' : '拖到相邻模型或组上松手融合'}</div>`;
          ghost.style.width = `${Math.min(280, Math.max(200, Math.round(rect.width * 0.78)))}px`;
          ghost.style.transform = `translate3d(${Math.round(startX - 110)}px, ${Math.round(startY - 26)}px, 0)`;
          document.body.appendChild(ghost);
        }, 280);

        const clearDragVisuals = () => {
          if (currentTargetEl) {
            currentTargetEl.classList.remove('is-fuse-target', 'is-reorder-before', 'is-reorder-after');
            currentTargetEl = null;
            currentReorderCls = '';
          }
          if (detachGroupEl) {
            detachGroupEl.classList.remove('is-detach-pending');
            detachGroupEl = null;
          }
          dropIntent = null;
        };

        const onMove = (ev) => {
          if (!dragging) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 10) {
              cleanup(false);
            }
            return;
          }
          ev.preventDefault();
          if (ghost) {
            ghost.style.transform = `translate3d(${Math.round(ev.clientX - 110)}px, ${Math.round(ev.clientY - 26)}px, 0)`;
          }
          const px = ev.clientX;
          const py = ev.clientY;
          const pad = 10;
          const hintEl = ghost?.querySelector('.ch-ghost-hint');
          const ownGroupEl = sourceGroupId
            ? state.root?.querySelector(`.ch-fleet-group[data-ch-fl-group="${sourceGroupId}"]`)
            : null;
          const ownRect = ownGroupEl ? ownGroupEl.getBoundingClientRect() : null;
          const insideOwnGroup = Boolean(
            ownRect
            && px >= ownRect.left - 12 && px <= ownRect.right + 12
            && py >= ownRect.top - 12 && py <= ownRect.bottom + 12,
          );

          // Case 1: Dragging inside own group -> reorder siblings
          if (sourceGroupId && insideOwnGroup && ownGroupEl) {
            const siblings = [...ownGroupEl.querySelectorAll('.ch-fleet-card[data-ch-fl-card]')];
            let hitSib = null;
            let hitCls = '';
            let targetIndex = -1;
            const otherIds = siblings.map((s) => s.getAttribute('data-ch-fl-card')).filter((id) => id && id !== sourceSlotId);
            for (const sib of siblings) {
              const sid = sib.getAttribute('data-ch-fl-card');
              if (!sid || sid === sourceSlotId) continue;
              const sr = sib.getBoundingClientRect();
              if (px >= sr.left - 8 && px <= sr.right + 8 && py >= sr.top - 8 && py <= sr.bottom + 8) {
                const after = px > (sr.left + sr.width / 2);
                const baseIdx = otherIds.indexOf(sid);
                hitSib = sib;
                hitCls = after ? 'is-reorder-after' : 'is-reorder-before';
                targetIndex = after ? baseIdx + 1 : baseIdx;
                break;
              }
            }
            if (hitSib !== currentTargetEl || hitCls !== currentReorderCls || detachGroupEl) {
              clearDragVisuals();
              if (hitSib && targetIndex >= 0) {
                currentTargetEl = hitSib;
                currentReorderCls = hitCls;
                currentTargetEl.classList.add(hitCls);
                dropIntent = { kind: 'reorder', groupId: sourceGroupId, targetIndex };
                if (hintEl) hintEl.textContent = '↔ 松手调整组内顺序';
              } else if (hintEl) {
                hintEl.textContent = '组内左右拖动排序 · 拖出框外分离组';
              }
            }
            return;
          }

          // Case 2: Check fuse targets (other model cards or other groups)
          let foundEl = null;
          let foundMeta = null;
          const cards = state.root?.querySelectorAll('.ch-fleet-card[data-ch-fl-card]') || [];
          for (const c of cards) {
            const cid = c.getAttribute('data-ch-fl-card');
            if (!cid || cid === sourceSlotId) continue;
            const cg = c.getAttribute('data-ch-fl-ingroup') || '';
            if (sourceGroupId && cg === sourceGroupId) continue;
            const r = c.getBoundingClientRect();
            if (px >= r.left - pad && px <= r.right + pad && py >= r.top - pad && py <= r.bottom + pad) {
              foundEl = c;
              foundMeta = { targetSlotId: cid, targetGroupId: cg };
              break;
            }
          }
          if (!foundEl) {
            const groups = state.root?.querySelectorAll('.ch-fleet-group[data-ch-fl-group]') || [];
            for (const g of groups) {
              const gid = g.getAttribute('data-ch-fl-group');
              if (!gid || gid === sourceGroupId) continue;
              const r = g.getBoundingClientRect();
              if (px >= r.left - pad && px <= r.right + pad && py >= r.top - pad && py <= r.bottom + pad) {
                foundEl = g;
                foundMeta = { targetSlotId: '', targetGroupId: gid };
                break;
              }
            }
          }

          if (foundEl) {
            if (foundEl !== currentTargetEl || currentReorderCls || detachGroupEl) {
              clearDragVisuals();
              currentTargetEl = foundEl;
              currentTargetEl.classList.add('is-fuse-target');
              dropIntent = { kind: 'fuse', ...foundMeta };
              if (hintEl) hintEl.textContent = foundMeta.targetGroupId ? '松手加入该模型组' : '松手融合为新模型组';
            }
            return;
          }

          // Case 3: Dragged outside own group into open space -> detach from group!
          if (sourceGroupId && ownGroupEl && !insideOwnGroup) {
            if (detachGroupEl !== ownGroupEl || currentTargetEl) {
              clearDragVisuals();
              detachGroupEl = ownGroupEl;
              detachGroupEl.classList.add('is-detach-pending');
              dropIntent = { kind: 'detach', groupId: sourceGroupId };
              if (hintEl) hintEl.textContent = '松手移出当前模型组';
            }
            return;
          }

          if (currentTargetEl || detachGroupEl) {
            clearDragVisuals();
            if (hintEl) hintEl.textContent = '拖到相邻模型或组上松手融合';
          }
        };

        const cleanup = (doAction) => {
          clearTimeout(holdTimer);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          card.classList.remove('is-hold-arming', 'is-dragging-src');
          const intent = doAction ? dropIntent : null;
          clearDragVisuals();
          if (ghost) { ghost.remove(); ghost = null; }
          if (dragging) {
            dragging = false;
            state.isDraggingUi = false;
          }
          if (!intent) return;
          if (intent.kind === 'reorder') {
            runAction(() => computeApi('/api/collab/comfy/compute/fleet/squad', {
              method: 'POST',
              body: JSON.stringify({ action: 'reorder_member', id: intent.groupId, slotId: sourceSlotId, targetIndex: intent.targetIndex }),
            }), '↔ 已调整组内模型顺序');
          } else if (intent.kind === 'detach') {
            runAction(async () => {
              const res = await computeApi('/api/collab/comfy/compute/fleet/squad', {
                method: 'POST',
                body: JSON.stringify({ action: 'remove_member', id: intent.groupId, slotId: sourceSlotId }),
              });
              if (res?.dissolved && state.activeGroupId === intent.groupId) {
                state.activeGroupId = '';
                state.pipeDraft = null;
              }
              return res;
            }, '✂️ 已将该模型从组内分离');
          } else if (intent.kind === 'fuse') {
            runAction(async () => {
              const res = await computeApi('/api/collab/comfy/compute/fleet/squad', {
                method: 'POST',
                body: JSON.stringify({
                  action: 'fuse',
                  sourceSlotId,
                  targetSlotId: intent.targetSlotId || '',
                  targetGroupId: intent.targetGroupId || '',
                }),
              });
              if (res?.group?.id) {
                state.activeGroupId = res.group.id;
                state.pipeDraft = null;
                state.pipeSelectedEdgeId = '';
                state.pipeTrace = null;
              }
              return res;
            }, '✨ 已融合为一组，下方 DIY 连线已自动切换至该组');
          }
        };

        const onUp = () => cleanup(true);
        const onCancel = () => cleanup(false);
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
      });
    });

    // DIY Node-and-Wire Pipeline Canvas events (ComfyUI-style smooth 60fps drag-to-wire & node drag)
    const pipePinPos = (node, port, isInput) => {
      if (!node) return { x: 0, y: 0 };
      const w = node.kind === 'entry' ? 136 : 196;
      if (isInput) return { x: node.x, y: node.y + 34 };
      const yOff = (port === 'delegate_vision' || port === 'entry_image')
        ? 56
        : ((port === 'observer' || port === 'entry_video') ? 80 : (port === 'entry_audio' ? 104 : 32));
      return { x: node.x + w, y: node.y + yOff };
    };
    const updateSvgEdgesLive = () => {
      const pipe = state.pipeDraft;
      if (!pipe || !state.root) return;
      const nMap = new Map((pipe.nodes || []).map((n) => [n.id, n]));
      for (const ed of pipe.edges || []) {
        const g = state.root.querySelector(`[data-pipe-edge="${ed.id}"]`);
        if (!g) continue;
        const n1 = nMap.get(ed.fromNode);
        const n2 = nMap.get(ed.toNode);
        if (!n1 || !n2) continue;
        const p1 = pipePinPos(n1, ed.fromPort, false);
        const p2 = pipePinPos(n2, ed.toPort, true);
        const dx = Math.max(46, Math.abs(p2.x - p1.x) * 0.48);
        const d = `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`;
        g.querySelector('.ch-edge-hit')?.setAttribute('d', d);
        g.querySelector('.ch-edge-vis')?.setAttribute('d', d);
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2 - 6;
        const bg = g.querySelector('.ch-edge-bg');
        if (bg) { bg.setAttribute('x', String(midX - 46)); bg.setAttribute('y', String(midY - 9)); }
        const txt = g.querySelector('.ch-edge-txt');
        if (txt) { txt.setAttribute('x', String(midX)); txt.setAttribute('y', String(midY + 3)); }
      }
    };
    const commitPipeEdge = (from, toNode) => {
      if (!from || !toNode || !state.pipeDraft || from.nodeId === toNode) return;
      const edgeId = `e_${Date.now().toString(36)}`;
      const defaultAspect = from.wireType === 'delegate' ? '视觉/专长委派' : (from.wireType === 'observer' ? '第三者监管' : '主对话');
      const defaultMode = from.wireType === 'delegate' ? 'delegate' : (from.wireType === 'observer' ? 'review' : 'passthrough');
      state.pipeDraft.edges = state.pipeDraft.edges.filter((ed) => !(ed.fromNode === from.nodeId && ed.fromPort === from.port && ed.toNode === toNode));
      state.pipeDraft.edges.push({
        id: edgeId,
        fromNode: from.nodeId,
        fromPort: from.port,
        toNode,
        toPort: 'in',
        wireType: from.wireType,
        aspect: defaultAspect,
        mode: defaultMode,
      });
      state.pipeConnectFrom = null;
      state.pipeSelectedEdgeId = edgeId;
      render();
    };

    state.root.querySelector('#ch-pipe-toggle')?.addEventListener('click', () => {
      state.pipeOpen = !state.pipeOpen;
      render();
    });
    state.root.querySelector('#ch-pipe-save')?.addEventListener('click', () => {
      if (!state.pipeDraft) return;
      if (state.activeGroupId) {
        const grp = (state.overview?.fleetSquads || []).find((g) => g.id === state.activeGroupId);
        state.pipeDraft.groupId = state.activeGroupId;
        if (grp?.name) state.pipeDraft.name = grp.name;
      }
      runAction(() => computeApi('/api/collab/comfy/compute/fleet/pipeline/save', {
        method: 'POST',
        body: JSON.stringify(state.pipeDraft),
      }), `已保存「${state.pipeDraft.name}」连线编排`);
    });
    state.root.querySelector('#ch-pipe-add-slot-btn')?.addEventListener('click', () => {
      const sid = state.root.querySelector('#ch-pipe-add-slot-sel')?.value || '';
      const slot = (state.overview?.modelFleet || []).find((s) => s.id === sid);
      if (!slot || !state.pipeDraft) return;
      const count = (state.pipeDraft.nodes || []).length;
      state.pipeDraft.nodes.push({
        id: `n_${slot.id}`,
        kind: 'slot',
        slotId: slot.id,
        label: slot.name,
        x: Math.min(680, 180 + (count % 3) * 220),
        y: Math.min(200, 24 + Math.floor(count / 3) * 108),
      });
      render();
    });
    state.root.querySelectorAll('[data-pipe-rm-node]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nid = btn.getAttribute('data-pipe-rm-node');
        if (!state.pipeDraft) return;
        state.pipeDraft.nodes = state.pipeDraft.nodes.filter((n) => n.id !== nid);
        state.pipeDraft.edges = state.pipeDraft.edges.filter((ed) => ed.fromNode !== nid && ed.toNode !== nid);
        render();
      });
    });
    // ComfyUI-style press-and-drag rubber-band wiring from any output port (with click-to-connect fallback)
    state.root.querySelectorAll('[data-pipe-out]').forEach((btn) => {
      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        const [nodeId, port, wireType] = String(btn.getAttribute('data-pipe-out') || '').split('|');
        const fromNode = (state.pipeDraft?.nodes || []).find((n) => n.id === nodeId);
        const canvas = state.root?.querySelector('#ch-pipe-canvas');
        const liveWire = state.root?.querySelector('#ch-pipe-live-wire');
        if (!fromNode || !canvas || !liveWire) return;

        const startClientX = e.clientX;
        const startClientY = e.clientY;
        const p1 = pipePinPos(fromNode, port, false);
        const wireCol = wireType === 'delegate' ? '#c084fc' : (wireType === 'observer' ? '#f0b84b' : '#46bf72');
        let dragged = false;
        let snappedNodeId = '';
        let snappedEl = null;

        const clearSnap = () => {
          if (snappedEl) {
            snappedEl.classList.remove('is-wire-snap');
            snappedEl.querySelector('.pin-in')?.classList.remove('is-wire-snap');
            snappedEl = null;
          }
          snappedNodeId = '';
        };

        const onMove = (ev) => {
          if (!dragged && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) > 5) {
            dragged = true;
            state.isDraggingUi = true;
            btn.classList.add('is-active');
            liveWire.setAttribute('stroke', wireCol);
            if (wireType === 'observer') liveWire.setAttribute('stroke-dasharray', '6 4');
            else liveWire.removeAttribute('stroke-dasharray');
            liveWire.style.display = '';
          }
          if (!dragged) return;
          ev.preventDefault();

          const rect = canvas.getBoundingClientRect();
          let tx = ev.clientX - rect.left + canvas.scrollLeft;
          let ty = ev.clientY - rect.top + canvas.scrollTop;

          // Magnetic hit-test against target slot nodes
          let hitEl = null;
          let hitNid = '';
          const nodeEls = canvas.querySelectorAll('.ch-pipe-node[data-pipe-kind="slot"]');
          for (const nel of nodeEls) {
            const nid = nel.getAttribute('data-pipe-node');
            if (!nid || nid === nodeId) continue;
            const nr = nel.getBoundingClientRect();
            if (ev.clientX >= nr.left - 14 && ev.clientX <= nr.right + 8 && ev.clientY >= nr.top - 10 && ev.clientY <= nr.bottom + 10) {
              hitEl = nel;
              hitNid = nid;
              break;
            }
          }
          if (hitEl !== snappedEl) {
            clearSnap();
            if (hitEl) {
              snappedEl = hitEl;
              snappedNodeId = hitNid;
              snappedEl.classList.add('is-wire-snap');
              snappedEl.querySelector('.pin-in')?.classList.add('is-wire-snap');
            }
          }
          if (snappedNodeId) {
            const targetNode = (state.pipeDraft?.nodes || []).find((n) => n.id === snappedNodeId);
            if (targetNode) {
              const p2 = pipePinPos(targetNode, 'in', true);
              tx = p2.x;
              ty = p2.y;
            }
          }
          const dx = Math.max(46, Math.abs(tx - p1.x) * 0.48);
          liveWire.setAttribute('d', `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${tx - dx} ${ty}, ${tx} ${ty}`);
        };

        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          liveWire.style.display = 'none';
          liveWire.setAttribute('d', '');
          btn.classList.remove('is-active');
          const targetId = snappedNodeId;
          clearSnap();
          if (dragged) {
            state.isDraggingUi = false;
            if (targetId) {
              commitPipeEdge({ nodeId, port, wireType }, targetId);
            }
            return;
          }
          // Click fallback: toggle click-to-connect
          if (state.pipeConnectFrom?.nodeId === nodeId && state.pipeConnectFrom?.port === port) {
            state.pipeConnectFrom = null;
          } else {
            state.pipeConnectFrom = { nodeId, port, wireType };
            showToast(`已选中起点「${wireType === 'delegate' ? '能力委派' : (wireType === 'observer' ? '第三者旁路' : '主数据流')}」，可直接拖拽或点击目标「● 接收」`);
          }
          render();
        };

        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    });
    state.root.querySelectorAll('[data-pipe-in]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const toNode = btn.getAttribute('data-pipe-in');
        const from = state.pipeConnectFrom;
        if (!from || !state.pipeDraft) {
          showToast('按住源节点右侧圆点拖到这里松手即可连线（或先点击源圆点再点这里）', true);
          return;
        }
        if (from.nodeId === toNode) {
          showToast('不能连向自己', true);
          return;
        }
        commitPipeEdge(from, toNode);
      });
    });
    state.root.querySelectorAll('[data-pipe-edge]').forEach((el) => {
      const disconnectEdge = (eid) => {
        if (!eid || !state.pipeDraft) return;
        state.pipeDraft.edges = (state.pipeDraft.edges || []).filter((x) => x.id !== eid);
        if (state.pipeSelectedEdgeId === eid) state.pipeSelectedEdgeId = '';
        state.pipeLastEdgeClick = { id: '', ts: 0 };
        showToast('已断开连线');
        render();
      };
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const eid = el.getAttribute('data-pipe-edge') || '';
        const now = Date.now();
        if (eid && state.pipeLastEdgeClick.id === eid && (now - state.pipeLastEdgeClick.ts) < 380) {
          disconnectEdge(eid);
          return;
        }
        state.pipeLastEdgeClick = { id: eid, ts: now };
        state.pipeSelectedEdgeId = eid;
        render();
      });
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        e.preventDefault();
        disconnectEdge(el.getAttribute('data-pipe-edge') || '');
      });
    });
    state.root.querySelector('#ch-pe-type')?.addEventListener('change', (e) => {
      const ed = (state.pipeDraft?.edges || []).find((x) => x.id === state.pipeSelectedEdgeId);
      if (!ed) return;
      ed.wireType = e.target.value;
      if (ed.wireType === 'observer' && !['review', 'route', 'watch'].includes(ed.mode)) ed.mode = 'review';
      render();
    });
    state.root.querySelector('#ch-pe-apply')?.addEventListener('click', () => {
      const ed = (state.pipeDraft?.edges || []).find((x) => x.id === state.pipeSelectedEdgeId);
      if (!ed) return;
      ed.wireType = state.root.querySelector('#ch-pe-type')?.value || ed.wireType;
      const modeEl = state.root.querySelector('#ch-pe-mode');
      if (modeEl) ed.mode = modeEl.value;
      ed.aspect = state.root.querySelector('#ch-pe-aspect')?.value?.trim() || '';
      showToast('连线规则已更新（别忘了点「保存连线」）');
      render();
    });
    state.root.querySelector('#ch-pe-del')?.addEventListener('click', () => {
      if (!state.pipeDraft) return;
      state.pipeDraft.edges = state.pipeDraft.edges.filter((x) => x.id !== state.pipeSelectedEdgeId);
      state.pipeSelectedEdgeId = '';
      render();
    });
    state.root.querySelectorAll('[data-pipe-drag]').forEach((head) => {
      head.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button')) return;
        e.preventDefault();
        const nid = head.getAttribute('data-pipe-drag');
        const node = (state.pipeDraft?.nodes || []).find((n) => n.id === nid);
        if (!node) return;
        state.isDraggingUi = true;
        const startX = e.clientX;
        const startY = e.clientY;
        const origX = node.x;
        const origY = node.y;
        const el = state.root?.querySelector(`[data-pipe-node="${nid}"]`);
        el?.classList.add('is-dragging-node');
        const onMove = (ev) => {
          ev.preventDefault();
          node.x = Math.max(8, Math.min(710, Math.round(origX + (ev.clientX - startX))));
          node.y = Math.max(8, Math.min(205, Math.round(origY + (ev.clientY - startY))));
          if (el) { el.style.left = `${node.x}px`; el.style.top = `${node.y}px`; }
          updateSvgEdgesLive();
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          el?.classList.remove('is-dragging-node');
          state.isDraggingUi = false;
          render();
        };
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    });
    state.root.querySelector('#ch-pipe-test-run')?.addEventListener('click', async () => {
      if (!state.pipeDraft) return;
      state.pipeTestPrompt = state.root.querySelector('#ch-pipe-test-prompt')?.value?.trim() || state.pipeTestPrompt;
      state.pipeTestHasImage = Boolean(state.root.querySelector('#ch-pipe-test-img')?.checked);
      state.pipeTestHasVideo = Boolean(state.root.querySelector('#ch-pipe-test-vid')?.checked);
      state.pipeTestHasAudio = Boolean(state.root.querySelector('#ch-pipe-test-aud')?.checked);
      const res = await runAction(() => computeApi('/api/collab/comfy/compute/fleet/pipeline/test', {
        method: 'POST',
        body: JSON.stringify({
          pipeline: state.pipeDraft,
          prompt: state.pipeTestPrompt,
          hasImage: state.pipeTestHasImage,
          hasVideo: state.pipeTestHasVideo,
          hasAudio: state.pipeTestHasAudio,
        }),
      }));
      if (res?.trace) {
        state.pipeTrace = res.trace;
        showToast(`✅ DIY 连线试跑完成（经过 ${res.trace.length} 个环节）`);
        render();
      }
    });

    // Phase 2: llama-server controls (including advanced toggle, CLI/INI import & presets)
    state.root.querySelector('#ch-lc-adv-toggle')?.addEventListener('click', () => {
      state.llamaAdvExpanded = !state.llamaAdvExpanded;
      render();
    });
    state.root.querySelector('#ch-lc-import-toggle')?.addEventListener('click', () => {
      state.llamaImportOpen = !state.llamaImportOpen;
      render();
    });
    state.root.querySelector('#ch-lc-import-cancel')?.addEventListener('click', () => {
      state.llamaImportOpen = false;
      render();
    });
    state.root.querySelector('#ch-lc-import-apply')?.addEventListener('click', () => {
      const raw = state.root.querySelector('#ch-lc-import-text')?.value || '';
      state.llamaImportText = raw;
      try {
        const parsed = parseEngineCliCommandUi(raw, 'llama');
        const current = readLlamaForm();
        const merged = {
          ...current,
          ...parsed.patch,
          binPath: parsed.patch.binPath || current.binPath || '',
          modelsDir: parsed.patch.modelsDir || current.modelsDir || '',
        };
        state.llamaImportOpen = false;
        state.llamaImportText = '';
        state.llamaCliWarnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
        if (parsed.patch.extraArgs || parsed.patch.mmprojPath || parsed.patch.flashAttn || parsed.patch.nCpuMoe || parsed.patch.ubatchSize) {
          state.llamaAdvExpanded = true;
        }
        const tip = parsed.patch.modelsPresetPath
          ? `✅ 已导入 --models-preset 预设配置（附加参数 ${parsed.extraCount} 项）`
          : `✅ 已从${parsed.fromIni ? ' INI 片段' : '启动命令'}拆填 ${parsed.mappedCount} 项参数，其余 ${parsed.extraCount} 项无损保留至附加 CLI 参数${state.llamaCliWarnings.length ? `（发现 ${state.llamaCliWarnings.length} 条参数避坑提示）` : ''}`;
        runAction(() => computeApi('/api/collab/comfy/compute/config', {
          method: 'POST',
          body: JSON.stringify({ llamaConfig: merged }),
        }), tip);
      } catch (err) {
        showToast(err?.message || '解析命令失败', true);
      }
    });
    state.root.querySelector('#ch-lc-fix-pitfalls')?.addEventListener('click', () => {
      const curCfg = readLlamaForm();
      const cleaned = cleanCliPitfallsTextUi(curCfg.extraArgs || '');
      state.llamaCliWarnings = [];
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ llamaConfig: { ...curCfg, extraArgs: cleaned } }),
      }), '✨ 已一键修复命令行冲突参数并保存');
    });
    state.root.querySelector('#ch-lc-preset-edit')?.addEventListener('click', async () => {
      const p = state.root.querySelector('#ch-lc-preset-file')?.value?.trim() || state.overview?.llamaConfig?.modelsPresetPath || '';
      if (!p) { showToast('请先选择或填写 models.ini 文件路径', true); return; }
      if (state.llamaIniEditor.open && state.llamaIniEditor.path === p) {
        state.llamaIniEditor.open = false;
        render();
        return;
      }
      state.llamaIniEditor = { open: true, path: p, content: '', loading: true, saving: false, error: '' };
      render();
      try {
        const res = await computeApi('/api/collab/comfy/compute/llama/preset-ini/read', {
          method: 'POST',
          body: JSON.stringify({ path: p }),
        });
        state.llamaIniEditor = { open: true, path: res.path || p, content: res.content || '', loading: false, saving: false, error: '' };
      } catch (err) {
        state.llamaIniEditor = { open: true, path: p, content: '', loading: false, saving: false, error: err?.message || '读取 INI 失败' };
      }
      render();
    });
    state.root.querySelector('#ch-lc-ini-close')?.addEventListener('click', () => {
      state.llamaIniEditor.open = false;
      render();
    });
    state.root.querySelector('#ch-lc-ini-save')?.addEventListener('click', async () => {
      const p = state.llamaIniEditor.path || state.root.querySelector('#ch-lc-preset-file')?.value?.trim() || '';
      const content = state.root.querySelector('#ch-lc-ini-content')?.value ?? '';
      if (!p) { showToast('缺少 INI 文件路径', true); return; }
      state.llamaIniEditor.content = content;
      state.llamaIniEditor.saving = true;
      state.llamaIniEditor.error = '';
      render();
      try {
        const res = await computeApi('/api/collab/comfy/compute/llama/preset-ini/write', {
          method: 'POST',
          body: JSON.stringify({ path: p, content }),
        });
        state.llamaIniEditor.saving = false;
        showToast(`✅ 已保存 INI (${res.bytes ?? content.length} 字节)，重启 llama-server 后生效`);
      } catch (err) {
        state.llamaIniEditor.saving = false;
        state.llamaIniEditor.error = err?.message || '保存 INI 失败';
        showToast(state.llamaIniEditor.error, true);
      }
      render();
    });
    state.root.querySelector('#ch-lc-preset-clear')?.addEventListener('click', () => {
      const inp = state.root.querySelector('#ch-lc-preset-file');
      if (inp) inp.value = '';
      const llamaConfig = { ...readLlamaForm(), modelsPresetPath: '' };
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ llamaConfig }),
      }), '已清除 models.ini 预设，切回单模型模式');
    });
    state.root.querySelector('#ch-lc-preset-save')?.addEventListener('click', () => {
      const name = state.root.querySelector('#ch-lc-preset-name')?.value?.trim() || '';
      if (!name) { showToast('请输入预设名称', true); return; }
      const curCfg = readLlamaForm();
      const existing = Array.isArray(state.overview?.llamaConfig?.presets) ? state.overview.llamaConfig.presets : [];
      const presets = [...existing.filter((p) => p.name !== name), { id: `lc_${Date.now().toString(36)}`, name, config: curCfg }];
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ llamaConfig: { ...curCfg, presets } }),
      }), `已保存 llama-server 预设「${name}」`);
    });
    state.root.querySelector('#ch-lc-preset-load')?.addEventListener('click', () => {
      const id = state.root.querySelector('#ch-lc-preset-sel')?.value || '';
      const presets = Array.isArray(state.overview?.llamaConfig?.presets) ? state.overview.llamaConfig.presets : [];
      const hit = presets.find((p) => p.id === id);
      if (!hit) { showToast('请先选择一个预设', true); return; }
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ llamaConfig: hit.config }),
      }), `已载入预设「${hit.name}」`);
    });
    state.root.querySelector('#ch-lc-preset-del')?.addEventListener('click', () => {
      const id = state.root.querySelector('#ch-lc-preset-sel')?.value || '';
      if (!id) { showToast('请先选择要删除的预设', true); return; }
      const presets = (Array.isArray(state.overview?.llamaConfig?.presets) ? state.overview.llamaConfig.presets : []).filter((p) => p.id !== id);
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ llamaConfig: { presets } }),
      }), '已删除预设');
    });
    state.root.querySelector('#ch-lc-save')?.addEventListener('click', () => {
      const llamaConfig = readLlamaForm();
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ llamaConfig }),
      }), '配置已保存并完成 GGUF 扫描');
    });
    state.root.querySelector('#ch-lc-ctx')?.addEventListener('input',()=>syncLlamaLive(state.overview));
    state.root.querySelector('#ch-lc-smaller')?.addEventListener('click',()=>{
      const ctx=state.root.querySelector('#ch-lc-ctx');
      ctx.value='8192';
      ctx.dispatchEvent(new Event('input',{bubbles:true}));
      showToast('上下文已调到 8192，点启动后生效');
    });
    state.root.querySelector('#ch-lc-start')?.addEventListener('click', async () => {
      const llamaConfig = readLlamaForm();
      const result = await runAction(() => computeApi('/api/collab/comfy/compute/llama/start', {
        method: 'POST',
        body: JSON.stringify(llamaConfig),
      }));
      const engine = result?.overview?.engines?.llama;
      if (engine) showToast(engine.failure || (engine.online ? '模型已在线' : '已提交启动，请等模型在线后再对话'), !!engine.failure);
    });
    state.root.querySelector('#ch-lc-stop')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/llama/stop', {
        method: 'POST',
        body: '{}',
      }), '已停止托管 llama-server');
    });
    state.root.querySelector('#ch-llama-bench')?.addEventListener('click', async () => {
      const res = await runAction(() => computeApi('/api/collab/comfy/compute/llama/benchmark', {
        method: 'POST',
        body: '{}',
      }));
      if (res?.benchmark) {
        state.benchByKey['llama'] = res.benchmark;
        showToast(`⚡ llama-server：${res.benchmark.tokensPerSec} tok/s（首字 ${res.benchmark.ttftMs}ms）`);
        render();
      }
    });

    // Strata managed launcher controls, CLI import & presets
    state.root.querySelector('#ch-sc-import-toggle')?.addEventListener('click', () => {
      state.strataImportOpen = !state.strataImportOpen;
      render();
    });
    state.root.querySelector('#ch-sc-import-cancel')?.addEventListener('click', () => {
      state.strataImportOpen = false;
      render();
    });
    state.root.querySelector('#ch-sc-import-apply')?.addEventListener('click', () => {
      const raw = state.root.querySelector('#ch-sc-import-text')?.value || '';
      state.strataImportText = raw;
      try {
        const parsed = parseEngineCliCommandUi(raw, 'strata');
        const current = readStrataForm();
        const merged = {
          ...current,
          ...parsed.patch,
          binPath: parsed.patch.binPath || current.binPath || '',
          modelsDir: parsed.patch.modelsDir || current.modelsDir || '',
        };
        state.strataImportOpen = false;
        state.strataImportText = '';
        runAction(() => computeApi('/api/collab/comfy/compute/config', {
          method: 'POST',
          body: JSON.stringify({ strataConfig: merged }),
        }), `✅ 已导入 Strata 命令（映射 ${parsed.mappedCount} 项，附加参数 ${parsed.extraCount} 项）`);
      } catch (err) {
        showToast(err?.message || '解析 Strata 命令失败', true);
      }
    });
    state.root.querySelector('#ch-sc-preset-save')?.addEventListener('click', () => {
      const name = state.root.querySelector('#ch-sc-preset-name')?.value?.trim() || '';
      if (!name) { showToast('请输入 Strata 预设名称', true); return; }
      const curCfg = readStrataForm();
      const existing = Array.isArray(state.overview?.strataConfig?.presets) ? state.overview.strataConfig.presets : [];
      const presets = [...existing.filter((p) => p.name !== name), { id: `sc_${Date.now().toString(36)}`, name, config: curCfg }];
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ strataConfig: { ...curCfg, presets } }),
      }), `已保存 Strata 预设「${name}」`);
    });
    state.root.querySelector('#ch-sc-preset-load')?.addEventListener('click', () => {
      const id = state.root.querySelector('#ch-sc-preset-sel')?.value || '';
      const presets = Array.isArray(state.overview?.strataConfig?.presets) ? state.overview.strataConfig.presets : [];
      const hit = presets.find((p) => p.id === id);
      if (!hit) { showToast('请先选择一个 Strata 预设', true); return; }
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ strataConfig: hit.config }),
      }), `已载入 Strata 预设「${hit.name}」`);
    });
    state.root.querySelector('#ch-sc-preset-del')?.addEventListener('click', () => {
      const id = state.root.querySelector('#ch-sc-preset-sel')?.value || '';
      if (!id) { showToast('请先选择要删除的预设', true); return; }
      const presets = (Array.isArray(state.overview?.strataConfig?.presets) ? state.overview.strataConfig.presets : []).filter((p) => p.id !== id);
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ strataConfig: { presets } }),
      }), '已删除 Strata 预设');
    });
    state.root.querySelector('#ch-sc-save')?.addEventListener('click', () => {
      const strataConfig = readStrataForm();
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ strataConfig }),
      }), 'Strata 配置已保存');
    });
    state.root.querySelector('#ch-sc-start')?.addEventListener('click', () => {
      const strataConfig = readStrataForm();
      runAction(() => computeApi('/api/collab/comfy/compute/strata/start', {
        method: 'POST',
        body: JSON.stringify(strataConfig),
      }), '已启动托管 Strata 引擎');
    });
    state.root.querySelector('#ch-sc-stop')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/strata/stop', {
        method: 'POST',
        body: '{}',
      }), '已停止托管 Strata 引擎');
    });
    state.root.querySelector('#ch-strata-bench')?.addEventListener('click', async () => {
      const res = await runAction(() => computeApi('/api/collab/comfy/compute/strata/benchmark', {
        method: 'POST',
        body: '{}',
      }));
      if (res?.benchmark) {
        state.benchByKey['strata'] = res.benchmark;
        showToast(`⚡ Strata：${res.benchmark.tokensPerSec} tok/s（首字 ${res.benchmark.ttftMs}ms）`);
        render();
      }
    });

    // Phase 3: VRAM Orchestrator policy switches
    state.root.querySelectorAll('[data-ch-policy-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-ch-policy-toggle');
        const cur = Boolean(state.overview?.vramPolicy?.[key]);
        runAction(() => computeApi('/api/collab/comfy/compute/config', {
          method: 'POST',
          body: JSON.stringify({ vramPolicy: { [key]: !cur } }),
        }), '显存协调策略已更新');
      });
    });
    state.root.querySelector('#ch-vp-save-minfree')?.addEventListener('click', () => {
      const val = Math.max(512, Math.min(49152, Number(state.root.querySelector('#ch-vp-minfree')?.value) || 3072));
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ vramPolicy: { minFreeVramMB: val } }),
      }), `显存让位阈值已设为 ${val} MB`);
    });

    // Module 1: GPU Power Limit slider & presets (draft-only until explicit Save & Apply!)
    state.root.querySelectorAll('[data-ch-pl-slider]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.getAttribute('data-ch-pl-slider'));
        const w = Math.round(Number(inp.value));
        state.powerDraftByGpu[idx] = w;
        const lbl = state.root.querySelector(`#ch-pl-val-${idx}`);
        if (lbl) lbl.textContent = `${w}W`;
      });
      inp.addEventListener('change', () => render());
    });
    state.root.querySelectorAll('[data-ch-pl-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [idxStr, wStr] = String(btn.getAttribute('data-ch-pl-preset') || '').split(':');
        const idx = Number(idxStr);
        const watts = Math.round(Number(wStr));
        state.powerDraftByGpu[idx] = watts;
        showToast(`已填入草稿功耗 ${watts}W，请点击「保存并应用」才会生效`);
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-pl-reset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-ch-pl-reset'));
        delete state.powerDraftByGpu[idx];
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-pl-apply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-ch-pl-apply'));
        const defW = Number(btn.getAttribute('data-ch-pl-def')) || 0;
        const watts = state.powerDraftByGpu[idx];
        if (!Number.isSafeInteger(idx) || !Number.isSafeInteger(watts)) return;
        if (!confirm(`确认将 GPU #${idx} 功耗墙修改为 ${watts}W？${defW ? '（默认 ' + defW + 'W）' : ''}`)) return;
        runAction(async () => {
          const r = await computeApi('/api/collab/comfy/compute/gpu/power-limit', {
            method: 'POST',
            body: JSON.stringify({ gpuIndex: idx, watts, confirmed: true }),
          });
          delete state.powerDraftByGpu[idx];
          return r;
        }, `GPU #${idx} 功耗墙已保存并生效 (${watts}W)`);
      });
    });

    // Store mode, category filter, search & live HuggingFace GGUF search
    const runHfSearch = async () => {
      state.hfSearch.loading = true;
      state.hfSearch.error = '';
      render();
      try {
        const qs = new URLSearchParams({
          q: state.hfSearch.query || '',
          sort: state.hfSearch.sort || 'downloads',
          limit: '24',
        });
        const res = await computeApi(`/api/collab/comfy/compute/models/search?${qs.toString()}`);
        state.hfSearch.results = Array.isArray(res?.models) ? res.models : [];
      } catch (err) {
        state.hfSearch.error = err?.message || '搜索 HuggingFace 模型库失败（请检查网络/代理）';
      } finally {
        state.hfSearch.loading = false;
        render();
      }
    };
    state.root.querySelector('#ch-more-models')?.addEventListener('click', () => {
      state.poolLimit += 48;
      render();
    });
    state.root.querySelector('#ch-open-store')?.addEventListener('click', () => {
      state.storeExpanded = true;
      render();
      state.root.querySelector('#ch-store-toggle')?.scrollIntoView({block:'start'});
    });
    state.root.querySelector('#ch-store-toggle')?.addEventListener('click', () => {
      state.storeExpanded = !state.storeExpanded;
      render();
    });
    state.root.querySelectorAll('[data-ch-store-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-ch-store-mode') || 'curated';
        state.storeMode = next;
        if (next === 'hf' && !state.hfSearch.results.length && !state.hfSearch.loading) {
          runHfSearch();
        } else {
          render();
        }
      });
    });
    state.root.querySelector('#ch-hf-go')?.addEventListener('click', () => {
      state.hfSearch.query = state.root.querySelector('#ch-hf-q')?.value?.trim() ?? '';
      state.hfSearch.sort = state.root.querySelector('#ch-hf-sort')?.value || 'downloads';
      state.hfSearch.quant = state.root.querySelector('#ch-hf-quant')?.value || 'Q4_K_M';
      runHfSearch();
    });
    state.root.querySelector('#ch-hf-q')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.hfSearch.query = e.target.value.trim();
        runHfSearch();
      }
    });
    state.root.querySelector('#ch-hf-sort')?.addEventListener('change', (e) => {
      state.hfSearch.sort = e.target.value;
      runHfSearch();
    });
    state.root.querySelector('#ch-hf-quant')?.addEventListener('change', (e) => {
      state.hfSearch.quant = e.target.value;
      render();
    });
    state.root.querySelectorAll('[data-ch-hf-chip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.hfSearch.query = btn.getAttribute('data-ch-hf-chip') || '';
        runHfSearch();
      });
    });
    state.root.querySelectorAll('[data-ch-store-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.storeSort = btn.getAttribute('data-ch-store-sort') || 'popular';
        render();
      });
    });
    state.root.querySelectorAll('[data-ch-store-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.storeCat = btn.getAttribute('data-ch-store-cat') || 'all';
        render();
      });
    });
    const storeSearchEl = state.root.querySelector('#ch-store-search');
    if (storeSearchEl) {
      let storeComposing = false;
      const applyStoreSearch = () => {
        state.storeQuery = storeSearchEl.value || '';
        const gridEl = state.root.querySelector('#ch-curated-store-grid');
        if (gridEl) {
          gridEl.innerHTML = renderCuratedStoreCardsHtml(state.overview);
          bindStoreActionButtons(gridEl);
        } else {
          render();
          const inp = state.root.querySelector('#ch-store-search');
          if (inp) inp.focus();
        }
      };
      storeSearchEl.addEventListener('compositionstart', () => { storeComposing = true; });
      storeSearchEl.addEventListener('compositionend', () => {
        storeComposing = false;
        applyStoreSearch();
      });
      storeSearchEl.addEventListener('input', (e) => {
        if (e.isComposing || storeComposing) return;
        applyStoreSearch();
      });
    }

    // Custom model directories add / remove
    state.root.querySelector('#ch-cdir-add')?.addEventListener('click', () => {
      const label = state.root.querySelector('#ch-cdir-label')?.value?.trim() || '';
      const dirPath = state.root.querySelector('#ch-cdir-path')?.value?.trim() || '';
      if (!dirPath) { showToast('请输入本地模型文件夹路径', true); return; }
      runAction(() => computeApi('/api/collab/comfy/compute/storage/custom-dirs', {
        method: 'POST',
        body: JSON.stringify({ action: 'add', label, path: dirPath }),
      }), '已添加自定义模型目录并完成扫描');
    });
    state.root.querySelectorAll('[data-ch-cdir-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ch-cdir-del');
        runAction(() => computeApi('/api/collab/comfy/compute/storage/custom-dirs', {
          method: 'POST',
          body: JSON.stringify({ action: 'remove', id }),
        }), '已移除自定义模型目录');
      });
    });
    state.root.querySelectorAll('[data-ch-guard-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-ch-guard-toggle');
        const cur = Boolean(state.overview?.hardwareGuard?.[key]);
        runAction(() => computeApi('/api/collab/comfy/compute/config', {
          method: 'POST',
          body: JSON.stringify({ hardwareGuard: { [key]: !cur } }),
        }), '硬件保护规则已更新');
      });
    });
    state.root.querySelector('#ch-hg-save')?.addEventListener('click', () => {
      const maxTempC = Math.max(60, Math.min(98, Number(state.root.querySelector('#ch-hg-temp')?.value) || 85));
      const maxVramPct = Math.max(70, Math.min(99, Number(state.root.querySelector('#ch-hg-vram')?.value) || 95));
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ hardwareGuard: { maxTempC, maxVramPct } }),
      }), `硬件保护阈值已更新 (${maxTempC}°C / ${maxVramPct}%)`);
    });
  }

  let overviewEpoch = 0;
  let overviewLoading = false;
  let renderedOverview = '';
  function editingForm() {
    const focus = document.activeElement;
    if (state.root?.contains(focus) && (focus.matches('input,select,textarea') || focus.isContentEditable)) return true;
    return [...(state.root?.querySelectorAll('input:not([type=range]),textarea,select') || [])].some(el => {
      if (el.matches('select')) {
        const saved = [...el.options].findIndex(o => o.defaultSelected);
        return el.selectedIndex >= 0 && el.selectedIndex !== Math.max(0, saved);
      }
      return el.matches('[type=checkbox],[type=radio]') ? el.checked !== el.defaultChecked : el.value !== el.defaultValue;
    });
  }

  function overviewSignature(ov) {
    const hw = ov?.hardware;
    // Keep sampling timestamps and live numeric telemetry out of the structural DOM key.
    return JSON.stringify([state.error, state.activeTab, ov && {
      ...ov,
      sampledAt: undefined,
      llamaLogs: undefined,
      strataLogs: undefined,
      vramBreakdown: undefined,
      fleet: Array.isArray(ov.fleet)
        ? ov.fleet.map((inst) => (inst ? { ...inst, uptimeSec: undefined } : inst))
        : ov.fleet,
      hardware: hw && {
        ...hw,
        sampledAt: undefined,
        cpu: undefined,
        history: undefined,
        ram: { totalGB: hw.ram?.totalGB },
        gpus: Array.isArray(hw.gpus)
          ? hw.gpus.map((g) => (g ? { index: g.index, name: g.name, memTotalMB: g.memTotalMB, powerLimitW: g.powerLimitW } : g))
          : hw.gpus,
      },
    }]);
  }

  function updateLiveMetrics(ov, previous) {
    if (state.activeTab === 'settings') {
      syncLlamaLive(ov);
      const scLog = state.root.querySelector('#ch-sc-log');
      if (scLog) {
        const scText = (ov?.strataLogs || []).join('\n');
        const showSc = Boolean(scText);
        scLog.hidden = !showSc;
        scLog.style.display = showSc ? '' : 'none';
        if (scLog.textContent !== scText) {
          const stickBottom = scLog.scrollHeight - scLog.clientHeight - scLog.scrollTop < 4;
          scLog.textContent = scText;
          if (stickBottom) scLog.scrollTop = scLog.scrollHeight;
        }
      }
    }
    const stamp = state.root.querySelector('#ch-stamp');
    if (stamp && ov) stamp.textContent = '上次刷新 ' + fmtTime(ov.sampledAt);
    const hw = ov?.hardware;
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus.filter(Boolean) : [];
    const totalPowerW = gpus.reduce((s, g) => s + (Number(g.powerDrawW) || 0), 0);
    const totalLimitW = gpus.reduce((s, g) => s + (Number(g.powerLimitW) || 0), 0);
    const maxTempC = gpus.reduce((m, g) => (g.tempC !== null && (m === null || g.tempC > m) ? g.tempC : m), null);
    const totalVramUsedMB = gpus.reduce((s, g) => s + (Number(g.memUsedMB) || 0), 0);
    const totalVramMB = gpus.reduce((s, g) => s + (Number(g.memTotalMB) || 0), 0);
    const vramSubEl = state.root.querySelector('[data-ch-kpi="vram-sub"]');
    if (vramSubEl) vramSubEl.textContent = `${totalVramMB ? `共 ${fmtGB(totalVramMB)}` : '未检测'}${maxTempC !== null ? ` · ${maxTempC}°C` : ''}`;
    const vramValEl = state.root.querySelector('[data-ch-kpi="vram-val"]');
    if (vramValEl) vramValEl.textContent = totalVramMB ? fmtGB(totalVramUsedMB) : '--';
    const vramBarEl = state.root.querySelector('[data-ch-kpi="vram-bar"]');
    if (vramBarEl) vramBarEl.style.width = `${totalVramMB ? Math.min(100, Math.round((totalVramUsedMB / totalVramMB) * 100)) : 0}%`;
    const powerSubEl = state.root.querySelector('[data-ch-kpi="power-sub"]');
    if (powerSubEl) powerSubEl.textContent = `${gpus.length ? `功耗 ${totalPowerW.toFixed(0)}W / ${Math.round(totalLimitW || 0)}W` : 'CPU 模式'} · ${ov?.profileMeta?.name || '平衡调度'}`;
    if (state.activeTab !== 'overview') return;
    const metrics = (h) => JSON.stringify([h?.cpu, h?.ram, h?.history]);
    if (metrics(hw) !== metrics(previous?.hardware)) {
      const grid = state.root.querySelector('.ch-sys-grid');
      if (grid) grid.innerHTML = renderSystemMetrics(hw);
      const history = Array.isArray(hw?.history) ? hw.history : [];
      for (const row of state.root.querySelectorAll('.ch-spark-row')) {
        row.innerHTML = renderSparkline(history, 'maxGpuUtilPct', '#46bf72', 100);
      }
    }
    const gpuMetrics = (o) => JSON.stringify([o?.hardware?.gpus, o?.vramBreakdown]);
    if (gpuMetrics(ov) !== gpuMetrics(previous) && gpus.length) {
      const breakdowns = Array.isArray(ov?.vramBreakdown) ? ov.vramBreakdown : [];
      gpus.forEach((gpu, i) => {
        const card = state.root.querySelector(`.ch-gpu-card[data-gpu-index="${gpu.index}"]`);
        if (!card) return;
        const oldGpu = previous?.hardware?.gpus?.find(g=>g?.index===gpu.index);
        const oldBreakdown = previous?.vramBreakdown?.[i];
        if (oldGpu && JSON.stringify([oldGpu,oldBreakdown])===JSON.stringify([gpu,breakdowns[i]])) return;
        const parts = buildGpuLiveParts(gpu, breakdowns[i]);
        const metaEl = card.querySelector('.ch-gpu-meta');
        if (metaEl && metaEl._liveHtml!==parts.metaHtml) metaEl.innerHTML = metaEl._liveHtml = parts.metaHtml;
        const gaugesEl = card.querySelector('.ch-gauges');
        if (gaugesEl && gaugesEl._liveHtml!==parts.gaugesHtml) gaugesEl.innerHTML = gaugesEl._liveHtml = parts.gaugesHtml;
        const vramEl = card.querySelector('.ch-vram-block');
        if (vramEl && vramEl._liveHtml!==parts.vramHtml) vramEl.innerHTML = vramEl._liveHtml = parts.vramHtml;
      });
    }
  }

  async function loadOverview(force = false, initial = false) {
    const previous = state.overview;
    if (!state.open || state.busyAction || (overviewLoading && !force) || (!initial && document.hidden)) return;
    const epoch = ++overviewEpoch;
    overviewLoading = true;
    try {
      const data = await computeApi(`/api/collab/comfy/compute/overview${force ? '?force=1' : ''}`);
      if (epoch !== overviewEpoch || !state.open) return;
      state.overview = data.overview;
      state.error = '';
    } catch (err) {
      if (epoch !== overviewEpoch || !state.open) return;
      state.error = err?.message || '无法连接本机算力服务';
    } finally {
      if (epoch === overviewEpoch) overviewLoading = false;
    }
    if (editingForm() || state.isDraggingUi || window.__agentChatPathPickerOpen || state.llamaIniEditor.open) {
      updateLiveMetrics(state.overview, previous);
      return;
    }
    if (!state.root?.querySelector('.ch-shell') || renderedOverview !== overviewSignature(state.overview)) render();
    else updateLiveMetrics(state.overview, previous);
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (state.open && document.visibilityState === 'visible' && !state.busyAction) {
        loadOverview(false, false);
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function registerWithShell() {
    if (!window.AiryShell?.register) return false;
    window.AiryShell.register('compute', {
      label: '算力中枢',
      mount(sec) {
        const tab = window.AgentChatUX?.read('compute.tab');
        if (tab === 'orchestrator') state.activeTab='engines';
        else if (['overview','fleet','engines','settings','ledger'].includes(tab)) state.activeTab=tab;
        state.root = sec;
        state.open = true;
        if (state.activeTab==='ledger' && !state.ledger.data) loadLedger();
        else render();
        loadOverview(false, true);
        startPolling();
      },
      show(sec) {
        state.root = sec;
        state.open = true;
        if (!overviewLoading) loadOverview(false, true);
        startPolling();
      },
      hide() {
        state.open = false;
        overviewEpoch++;
        renderedOverview = '';
        overviewLoading = false;
        stopPolling();
      },
    });
    return true;
  }

  window.AgentChatComputeHub = {
    open: () => window.AiryShell?.open?.('compute'),
    openSettings: async () => {
      await window.AiryShell?.open?.('compute');
      state.root?.querySelector('[data-ch-tab="settings"]')?.click();
      state.root?.querySelector('#ch-lc-state')?.scrollIntoView({block:'start'});
    },
    close: () => window.AiryShell?.close?.(),
    refresh: () => loadOverview(false, true),
  };

  if (!registerWithShell()) {
    window.addEventListener('airy-shell-ready', () => {
      registerWithShell();
    }, { once: true });
  }
})();
