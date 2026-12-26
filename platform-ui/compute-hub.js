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
    activeTab: 'overview', // 'overview' | 'engines' | 'orchestrator'
    busyAction: false,
    error: '',
    overview: null,
    pollTimer: null,
    bridgeHost: '',
    bridgeToken: '',
    benchByKey: {},
    powerDraftByGpu: {},
    storeExpanded: false,
    storeMode: 'curated', // 'curated' | 'hf'
    storeSort: 'popular', // 'popular' | 'fit'
    storeCat: 'all',
    storeQuery: '',
    llamaAdvExpanded: false,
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
    el.textContent = String(msg || '');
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
    const r = 42;
    const circ = 2 * Math.PI * r;
    const arcLen = circ * (240 / 360);
    const dashOffset = arcLen * (1 - pct / 100);
    const color = gaugeColor(num, kind);
    const displayVal = num === null ? '--' : `${Math.round(num)}`;

    return `
      <div class="ch-gauge-box">
        <svg class="ch-gauge-svg" viewBox="0 0 112 88" aria-label="${esc(label)}">
          <g transform="translate(56, 54) rotate(150)">
            <circle class="ch-gauge-track" r="${r}" cx="0" cy="0"
              stroke-dasharray="${arcLen.toFixed(1)} ${circ.toFixed(1)}" />
            <circle class="ch-gauge-arc" r="${r}" cx="0" cy="0"
              stroke="${color}"
              stroke-dasharray="${arcLen.toFixed(1)} ${circ.toFixed(1)}"
              stroke-dashoffset="${dashOffset.toFixed(1)}" />
          </g>
          <text class="ch-gauge-val" x="56" y="54" text-anchor="middle">${esc(displayVal)}</text>
          <text class="ch-gauge-unit" x="56" y="69" text-anchor="middle">${esc(unit)}</text>
        </svg>
        <div class="ch-gauge-label">${esc(label)}${subLabel ? ` · ${esc(subLabel)}` : ''}</div>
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

  function renderGpuCard(gpu, breakdown, history, powerRange) {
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
      <article class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">GPU ${gpu.index}</span>
            <span class="ch-gpu-name" title="${esc(gpu.name)}">${esc(gpu.name)}</span>
          </div>
          <div class="ch-gpu-meta">
            <span>功耗 <b>${esc(powerText)}</b></span>
            <span>风扇 <b>${esc(fanText)}</b></span>
          </div>
        </div>
        <div class="ch-gauges">
          ${renderArcGauge({ value: gpu.utilPct, max: 100, unit: '%', label: '核心负载', kind: 'pct' })}
          ${renderArcGauge({ value: gpu.tempC, max: 100, unit: '°C', label: '核心温度', kind: 'temp' })}
          ${renderArcGauge({ value: gpu.vramPct, max: 100, unit: '%', label: '显存占用', subLabel: `${fmtGB(gpu.memUsedMB)} / ${fmtGB(gpu.memTotalMB)}`, kind: 'pct' })}
        </div>
        <div class="ch-vram-block">
          <div class="ch-vram-top">
            <span>引擎级显存分布</span>
            <span>已用 <b>${esc(fmtGB(bd.usedMB))}</b> / 总计 ${esc(fmtGB(bd.totalMB))}</span>
          </div>
          <div class="ch-vram-bar">${segsHtml}</div>
          <div class="ch-vram-legend">
            ${legendItems}
            <span class="ch-leg-item"><i class="ch-leg-dot seg-free"></i>空闲可用 <b>${esc(fmtGB(bd.freeMB))}</b></span>
          </div>
        </div>
        ${powerSliderHtml}
        <div class="ch-spark-row">
          ${renderSparkline(history, 'maxGpuUtilPct', '#46bf72', 100)}
        </div>
      </article>
    `;
  }

  function renderOverviewTab(ov) {
    const hw = ov?.hardware;
    const engines = ov?.engines;
    const profiles = ov?.profiles || [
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
    const cpuPct = hw?.cpu?.utilPct ?? null;
    const ramPct = hw?.ram?.usedPct ?? null;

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
      ${alerts.length ? `<div class="ch-alert-banner">${alerts.map((a) => `<div>⚠️ ${esc(a.message)}</div>`).join('')}</div>` : ''}

      <section>
        <div class="ch-sec-head" style="margin-bottom:10px;">
          <span class="ch-sec-title">情景调度模式 · PERFORMANCE PROFILE</span>
        </div>
        <div class="ch-profile-bar">
          ${profiles.map((p) => `
            <button type="button" class="ch-profile-btn ${activeProfile === p.id ? 'active' : ''}" data-ch-profile="${esc(p.id)}" ${state.busyAction || !ov ? 'disabled' : ''}>
              <span class="ch-profile-head"><span>${esc(p.name)}</span><i class="ch-profile-ind"></i></span>
              <span class="ch-profile-desc">${esc(p.tagline)}</span>
            </button>
          `).join('')}
        </div>
      </section>

      <section>
        <div class="ch-sec-head" style="margin-bottom:10px;">
          <span class="ch-sec-title">GPU 硬件遥测与功耗调谐 · GRAPHICS PROCESSORS</span>
        </div>
        ${gpus.length
          ? `<div class="ch-gpu-grid">${gpus.map((g, i) => renderGpuCard(g, breakdowns[i], history, powerRanges[g.index])).join('')}</div>`
          : `<div class="ch-empty">${state.error ? '暂无法读取本机显卡信息（请确认客户端本机协作引擎在线）' : '未检测到 NVIDIA 独立显卡，已自动切换为 CPU 与内存监控模式。'}</div>`}
      </section>

      ${gpuProcs.length ? `
        <section class="ch-card" style="gap:10px;">
          <div class="ch-sec-head" style="margin-bottom:0;">
            <span class="ch-sec-title">GPU 活跃进程透视 · ACTIVE GPU PROCESSES (${gpuProcs.length})</span>
          </div>
          <div class="ch-proc-grid">
            ${gpuProcs.map((p) => `
              <span class="ch-proc-chip cat-${esc(p.category)}">
                <span class="ch-proc-tag">${esc(catLabel(p.category))}</span>
                <span>${esc(p.name)}</span>
                ${p.count > 1 ? `<span style="color:var(--muted-text,#949494);">×${p.count}</span>` : ''}
                ${p.vramMB > 0 ? `<b>${esc(fmtGB(p.vramMB))}</b>` : ''}
              </span>
            `).join('')}
          </div>
        </section>
      ` : ''}

      <section class="ch-sys-grid">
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
        </div>
      </section>

      <section>
        <div class="ch-sec-head" style="margin-bottom:10px;">
          <span class="ch-sec-title">本机 AI 引擎总控 · LOCAL ENGINES</span>
        </div>
        <div class="ch-engine-grid">
          <article class="ch-engine-card">
            <div class="ch-engine-head">
              <span class="ch-engine-name">ComfyUI 创作引擎</span>
              <span class="ch-status-chip ${comfy.online ? 'online' : ''}">${comfy.online ? '在线' : '离线'}</span>
            </div>
            <div class="ch-engine-body">
              <div>Torch 显存：<b>${esc(fmtGB(comfy.vramMB))}</b></div>
              <div>当前队列：<b>${comfy.queueKnown === false ? '探测中' : `${comfy.queueRunning || 0} 运行中 · ${comfy.queuePending || 0} 排队`}</b></div>
              ${comfy.version ? `<div>版本：<b>v${esc(comfy.version)}</b></div>` : ''}
            </div>
            <div class="ch-engine-foot">
              <button type="button" class="ch-btn sm" data-ch-release="comfy" ${!comfy.online || state.busyAction ? 'disabled' : ''}>释放显存</button>
              <button type="button" class="ch-btn sm" id="ch-goto-comfy">打开创作台</button>
            </div>
          </article>

          <article class="ch-engine-card">
            <div class="ch-engine-head">
              <span class="ch-engine-name">Ollama 本地模型</span>
              <span class="ch-status-chip ${ollama.online ? 'online' : ''}">${ollama.online ? '在线' : '未运行'}</span>
            </div>
            <div class="ch-engine-body">
              <div>驻留显存：<b>${esc(fmtGB(ollama.vramMB))}</b></div>
              <div>已安装模型：<b>${ollama.installedCount || 0} 个</b></div>
              <div>${ollama.loadedModels?.length ? `运行中：<b>${esc(ollama.loadedModels.map((m) => m.name).join(', '))}</b>` : '当前无模型常驻显存'}</div>
            </div>
            <div class="ch-engine-foot">
              <button type="button" class="ch-btn sm" data-ch-tab-jump="engines">管理模型</button>
              <button type="button" class="ch-btn sm" data-ch-release="ollama" ${!ollama.online || !(ollama.loadedModels?.length) || state.busyAction ? 'disabled' : ''}>卸载显存</button>
            </div>
          </article>

          <article class="ch-engine-card">
            <div class="ch-engine-head">
              <span class="ch-engine-name">llama-server</span>
              <span class="ch-status-chip ${llama.online ? 'online' : ''}">${llama.online ? '在线' : (llama.managedRunning ? '启动中' : '未运行')}</span>
            </div>
            <div class="ch-engine-body">
              <div>监听地址：<b>${esc(llama.url || 'http://127.0.0.1:8080')}</b></div>
              <div>当前模型：<b>${esc(llama.activeModel || '未加载')}</b></div>
            </div>
            <div class="ch-engine-foot">
              <button type="button" class="ch-btn sm" data-ch-tab-jump="engines">GGUF 启动器</button>
              ${llama.managedRunning ? `<button type="button" class="ch-btn sm" id="ch-quick-stop-llama" ${state.busyAction ? 'disabled' : ''}>停止</button>` : ''}
            </div>
          </article>

          <article class="ch-engine-card">
            <div class="ch-engine-head">
              <span class="ch-engine-name">Strata 引擎</span>
              <span class="ch-status-chip ${strata.online ? 'online' : ''}">${strata.online ? '在线' : (strata.managedRunning ? '启动中' : '未运行')}</span>
            </div>
            <div class="ch-engine-body">
              <div>监听地址：<b>${esc(strata.url || 'http://127.0.0.1:8081')}</b></div>
              <div>当前模型：<b>${esc(strata.activeModel || '未加载')}</b></div>
              <div>各代显卡特调计算内核 · 支持完整自定义参数</div>
            </div>
            <div class="ch-engine-foot">
              <button type="button" class="ch-btn sm" data-ch-tab-jump="engines">Strata 启动器</button>
              ${strata.managedRunning ? `<button type="button" class="ch-btn sm" id="ch-quick-stop-strata" ${state.busyAction ? 'disabled' : ''}>停止</button>` : ''}
            </div>
          </article>
        </div>
      </section>

      <section class="ch-log-card">
        <div class="ch-sec-head" style="margin-bottom:0;">
          <span class="ch-sec-title">本机 AI 端口与服务健康矩阵 · PORT MATRIX</span>
        </div>
        <div class="ch-port-grid" style="margin-top:10px;">
          ${(Array.isArray(ov?.portMatrix) ? ov.portMatrix : []).map((pm) => `
            <div class="ch-port-item ${pm.online ? 'online' : ''}">
              <div style="min-width:0;overflow:hidden;">
                <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(pm.name)}</div>
                <div style="font-size:11px;color:var(--muted-text,#949494);">${esc(pm.url)}</div>
              </div>
              <span class="ch-status-chip ${pm.online ? 'online' : ''}">${pm.online ? `${pm.latencyMs || 1}ms` : '离线'}</span>
            </div>
          `).join('')}
        </div>
      </section>

      <section class="ch-log-card">
        <div class="ch-sec-head" style="margin-bottom:0;">
          <span class="ch-sec-title">显存调度日志 · ORCHESTRATOR LOG</span>
        </div>
        <div class="ch-log-list">
          ${logs.length
            ? logs.map((l) => `<div class="ch-log-item"><span class="ch-log-ts">${esc(fmtTime(l.ts))}</span><span>${esc(l.message)}</span></div>`).join('')
            : '<div class="ch-log-item"><span class="ch-log-ts">--:--:--</span><span>算力中枢已就绪，等待情景切换或显存调度指令。</span></div>'}
        </div>
      </section>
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

  function renderEnginesTab(ov) {
    const ollama = ov?.engines?.ollama || { online: false, url: 'http://127.0.0.1:11434', openaiUrl: 'http://127.0.0.1:11434/v1', models: [] };
    const llama = ov?.engines?.llama || { online: false, url: 'http://127.0.0.1:8080', openaiUrl: 'http://127.0.0.1:8080/v1', managedRunning: false, activeModel: '' };
    const strata = ov?.engines?.strata || { online: false, url: 'http://127.0.0.1:8081', openaiUrl: 'http://127.0.0.1:8081/v1', managedRunning: false, activeModel: '' };
    const lc = ov?.llamaConfig || { binPath: '', modelsDir: '', selectedModel: '', mmprojPath: '', port: 8080, ngl: 99, ctxSize: 8192, disableThinking: false, flashAttn: '', cacheTypeK: '', cacheTypeV: '', batchSize: 0, ubatchSize: 0, parallel: 0, threads: 0, nCpuMoe: 0, splitMode: '', tensorSplit: '', mainGpu: '', jinja: false, mlock: false, noMmap: false, extraArgs: '', envVars: '', presets: [] };
    const sc = ov?.strataConfig || { binPath: '', modelsDir: '', selectedModel: '', port: 8081, ctxSize: 16384, extraArgs: '', envVars: '', presets: [] };
    const hfMirror = ov?.hfMirrorUrl || 'https://huggingface.co';
    const ggufs = Array.isArray(ov?.ggufModels) ? ov.ggufModels : [];
    const strataModels = Array.isArray(ov?.strataModels) ? ov.strataModels : [];
    const llamaLogs = Array.isArray(ov?.llamaLogs) ? ov.llamaLogs : [];
    const strataLogs = Array.isArray(ov?.strataLogs) ? ov.strataLogs : [];
    const curated = Array.isArray(ov?.curatedOllamaModels) ? ov.curatedOllamaModels : [];
    const pullJob = ov?.ollamaPullJob || null;
    const dlJob = ov?.ggufDownloadJob || null;
    const installedSet = new Set((ollama.models || []).map((m) => m.name));
    const llamaBench = state.benchByKey['llama'];
    const strataBench = state.benchByKey['strata'];
    const sb = state.sandbox;
    const sbDefaultModel = sb.model || (sb.engine === 'strata' ? strata.activeModel : (sb.engine === 'llama' ? llama.activeModel : ollama.models?.[0]?.name)) || '';
    const lcPresets = Array.isArray(lc.presets) ? lc.presets : [];
    const scPresets = Array.isArray(sc.presets) ? sc.presets : [];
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
          return `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:2px;">
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${cats.map(([k, lbl]) => `<button type="button" class="ch-btn sm ${state.storeCat === k ? 'primary' : ''}" data-ch-store-cat="${k}">${esc(lbl)}</button>`).join('')}
              </div>
              <input type="text" class="ch-input" id="ch-store-search" style="width:200px;height:28px;" value="${esc(state.storeQuery || '')}" placeholder="筛选模型（如 qwen4 / 魔改）…" />
            </div>
            <div class="ch-store-grid">
              ${scored.length ? scored.map((c) => {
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
              }).join('') : '<div class="ch-empty" style="grid-column:1/-1;">没有匹配的预设模型，切到「🌐 全网实时搜 HuggingFace GGUF」可搜全网 10 万+ 魔改模型！</div>'}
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
          <label class="ch-field full">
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
            <span class="ch-status-chip ${llama.online ? 'online' : ''}">${llama.online ? `在线 · ${esc(llama.activeModel || '运行中')}` : (llama.managedRunning ? '启动中…' : '未运行')}</span>
            ${llamaBench ? `<span class="ch-status-chip online">⚡ ${llamaBench.tokensPerSec} tok/s · ${llamaBench.ttftMs}ms</span>` : ''}
          </div>
          <div class="ch-engine-foot">
            ${llama.online ? `<button type="button" class="ch-btn sm" id="ch-llama-bench" ${state.busyAction ? 'disabled' : ''}>⚡ 测速</button>` : ''}
            ${llama.online ? `<button type="button" class="ch-btn sm primary" data-ch-inject-bot="${esc(llama.openaiUrl || 'http://127.0.0.1:8080/v1')}" data-ch-inject-model="${esc(llama.activeModel || 'local')}">一键建 Bot</button>` : ''}
            ${llama.online ? `<button type="button" class="ch-btn sm" data-ch-copy-endpoint="${esc(llama.openaiUrl || 'http://127.0.0.1:8080/v1')}" data-ch-copy-model="${esc(llama.activeModel || 'local')}">复制配置</button>` : ''}
          </div>
        </div>

        <div class="ch-preset-bar">
          <select class="ch-select" id="ch-lc-preset-sel" style="height:28px;min-width:170px;">
            <option value="">-- 启动参数预设 (${lcPresets.length}) --</option>
            ${lcPresets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
          </select>
          <button type="button" class="ch-btn sm" id="ch-lc-preset-load" ${!lcPresets.length ? 'disabled' : ''}>载入预设</button>
          <button type="button" class="ch-btn sm" id="ch-lc-preset-del" ${!lcPresets.length ? 'disabled' : ''}>删除</button>
          <input type="text" class="ch-input" id="ch-lc-preset-name" style="height:28px;width:160px;margin-left:auto;" placeholder="新预设名（如 双卡MoE）" />
          <button type="button" class="ch-btn sm" id="ch-lc-preset-save" ${state.busyAction ? 'disabled' : ''}>+ 存为预设</button>
        </div>

        <div class="ch-form-grid">
          <label class="ch-field full">
            <span>llama-server 可执行文件路径</span>
            <input type="text" class="ch-input" id="ch-lc-bin" value="${esc(lc.binPath || '')}" placeholder="例如 D:\\llama.cpp\\llama-server.exe" />
          </label>
          <label class="ch-field full">
            <span>GGUF 模型目录（保存后自动扫描 .gguf，也是商店直下默认目录）</span>
            <input type="text" class="ch-input" id="ch-lc-dir" value="${esc(lc.modelsDir || '')}" placeholder="例如 D:\\Models\\GGUF" />
          </label>
          <label class="ch-field full">
            <span>选择 GGUF 模型（已发现 ${ggufs.length} 个）</span>
            <select class="ch-select" id="ch-lc-model">
              <option value="">-- 请选择 .gguf 模型 --</option>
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
            <input type="text" class="ch-input" id="ch-lc-mmproj" value="${esc(lc.mmprojPath || '')}" placeholder="相对模型目录名或绝对路径" />
          </label>
          <div class="ch-field full" style="flex-direction:row;gap:18px;flex-wrap:wrap;align-items:center;">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);"><input type="checkbox" id="ch-lc-jinja" ${lc.jinja ? 'checked' : ''} /><span>--jinja (模板引擎)</span></label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);"><input type="checkbox" id="ch-lc-mlock" ${lc.mlock ? 'checked' : ''} /><span>--mlock (锁内存)</span></label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text,#ededed);"><input type="checkbox" id="ch-lc-nommap" ${lc.noMmap ? 'checked' : ''} /><span>--no-mmap</span></label>
          </div>
          <label class="ch-field full">
            <span>自由附加 CLI 参数（支持引号，如 --temp 0.7 --top-p 0.9 --cache-reuse 256）</span>
            <input type="text" class="ch-input" id="ch-lc-extra" value="${esc(lc.extraArgs || '')}" placeholder="任意 llama-server 原生启动参数，按空格/引号安全解析" />
          </label>
          <label class="ch-field full">
            <span>自定义环境变量（KEY=VALUE 空格或换行分隔，如 CUDA_VISIBLE_DEVICES=0,1）</span>
            <input type="text" class="ch-input" id="ch-lc-env" value="${esc(lc.envVars || '')}" placeholder="例如 CUDA_VISIBLE_DEVICES=0 GGML_CUDA_ENABLE_UNIFIED_MEMORY=1" />
          </label>
        </div>

        <div class="ch-cmd-preview">
          <code id="ch-lc-cmd-text">${esc(ov?.llamaCmdPreview || 'llama-server ...')}</code>
          <button type="button" class="ch-btn sm" data-ch-copy-text="${esc(ov?.llamaCmdPreview || '')}">📋 复制命令</button>
        </div>

        <div class="ch-engine-foot">
          <button type="button" class="ch-btn" id="ch-lc-save" ${state.busyAction ? 'disabled' : ''}>保存配置并扫描 GGUF</button>
          <button type="button" class="ch-btn primary" id="ch-lc-start" ${state.busyAction || llama.managedRunning ? 'disabled' : ''}>▶ 启动 llama-server</button>
          <button type="button" class="ch-btn" id="ch-lc-stop" ${state.busyAction || !llama.managedRunning ? 'disabled' : ''}>■ 停止</button>
        </div>

        ${llamaLogs.length ? `<div class="ch-console">${esc(llamaLogs.join('\n'))}</div>` : ''}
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
          <input type="text" class="ch-input" id="ch-sc-preset-name" style="height:28px;width:160px;margin-left:auto;" placeholder="新预设名（如 5090特调）" />
          <button type="button" class="ch-btn sm" id="ch-sc-preset-save" ${state.busyAction ? 'disabled' : ''}>+ 存为预设</button>
        </div>

        <div class="ch-form-grid">
          <label class="ch-field full">
            <span>Strata 可执行文件路径</span>
            <input type="text" class="ch-input" id="ch-sc-bin" value="${esc(sc.binPath || '')}" placeholder="例如 D:\\Strata\\strata.exe" />
          </label>
          <label class="ch-field full">
            <span>Strata 模型目录（留空则自动共享 llama-server 的 GGUF 目录）</span>
            <input type="text" class="ch-input" id="ch-sc-dir" value="${esc(sc.modelsDir || '')}" placeholder="留空共享上方 GGUF 目录，或填写独立模型目录" />
          </label>
          <label class="ch-field full">
            <span>选择模型（已发现 ${strataModels.length} 个 .gguf / .strata）</span>
            <select class="ch-select" id="ch-sc-model">
              <option value="">-- 请选择模型（或通过下方自由参数指定） --</option>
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
          <label class="ch-field full">
            <span>自由附加 CLI 参数（完整释放 Strata 原生启动参数与特调内核选项）</span>
            <input type="text" class="ch-input" id="ch-sc-extra" value="${esc(sc.extraArgs || '')}" placeholder="例如 --gpu-layers 99 --flash-attn 或任意 Strata CLI 选项" />
          </label>
          <label class="ch-field full">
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

        ${strataLogs.length ? `<div class="ch-console">${esc(strataLogs.join('\n'))}</div>` : ''}
      </section>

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

  function renderOrchestratorTab(ov) {
    const vp = ov?.vramPolicy || { autoYieldOnComfyRun: true, autoFreeComfyOnIdle: false, autoRestoreLlamaAfterComfy: true, minFreeVramMB: 3072 };
    const hg = ov?.hardwareGuard || { enabled: true, maxTempC: 85, maxVramPct: 95, autoFreeOnVramSpike: true };
    const st = ov?.storage || { totalAiGB: 0, categories: [], drives: [] };
    const orch = ov?.orchestrator || { ollamaModels: [], llamaWasRunning: false, yieldedAt: 0 };
    const logs = Array.isArray(ov?.logs) ? ov.logs : [];

    return `
      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">STORAGE</span>
            <span class="ch-gpu-name">AI 模型硬盘存储大管家</span>
            <span class="ch-status-chip online">AI 模型总占用 ${st.totalAiGB || 0} GB</span>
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
          <input type="text" class="ch-input" id="ch-cdir-path" style="flex:1;min-width:220px;" placeholder="输入任意盘符下的本地模型文件夹路径，例如 E:\\AI-Models" />
          <button type="button" class="ch-btn primary" id="ch-cdir-add" ${state.busyAction ? 'disabled' : ''}>+ 添加模型目录</button>
        </div>
      </section>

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

  function render() {
    if (!state.root) return;
    const prevShell = state.root.querySelector('.ch-shell');
    const prevScrollTop = prevShell ? prevShell.scrollTop : 0;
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
    if (state.activeTab === 'engines') bodyHtml = renderEnginesTab(ov);
    else if (state.activeTab === 'orchestrator') bodyHtml = renderOrchestratorTab(ov);
    else if (state.activeTab === 'ledger') bodyHtml = renderLedgerTab(ov);
    else bodyHtml = renderOverviewTab(ov);

    state.root.innerHTML = `
      <div class="ch-shell">
        <header class="ch-hero">
          <div class="ch-hero-left">
            <div class="ch-title-row">
              <h1 class="ch-title">算力中枢</h1>
              <span class="ch-code-tag">COMPUTE HUB</span>
              <span class="ch-health-pill ${healthCls}"><i class="ch-dot"></i>${esc(health.label || '运行健康')}</span>
            </div>
            <p class="ch-sub">
              ${state.error
                ? `连接失败：${esc(state.error)}`
                : (ov ? `2s 实时硬件遥测 · 上次采样 ${esc(fmtTime(ov.sampledAt))}${gpus.length ? ` · 检测到 ${gpus.length} 张独立 GPU` : ' · CPU/内存模式'}` : '正在连接本机算力守护引擎…')}
            </p>
          </div>
          <div class="ch-hero-actions">
            <div class="ch-tabs" role="tablist">
              <button type="button" class="ch-tab-btn ${state.activeTab === 'overview' ? 'active' : ''}" data-ch-tab="overview">总览仪表</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'engines' ? 'active' : ''}" data-ch-tab="engines">模型引擎</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'orchestrator' ? 'active' : ''}" data-ch-tab="orchestrator">存储与调度</button>
              <button type="button" class="ch-tab-btn ${state.activeTab === 'ledger' ? 'active' : ''}" data-ch-tab="ledger">算力账本</button>
            </div>
            <button type="button" class="ch-btn" id="ch-refresh-btn" ${state.busyAction ? 'disabled' : ''}>刷新</button>
            <button type="button" class="ch-btn primary" id="ch-release-all-btn" ${state.busyAction || !ov ? 'disabled' : ''}>⚡ 一键清显存</button>
          </div>
        </header>

        <section class="ch-kpi-strip">
          <div class="ch-kpi-card">
            <span class="ch-kpi-label">整机 GPU 功耗</span>
            <span class="ch-kpi-val">${gpus.length ? `${totalPowerW.toFixed(1)} W` : '--'}</span>
            <span class="ch-kpi-sub">${totalLimitW ? `功耗墙 ${Math.round(totalLimitW)} W` : '无独显'}</span>
          </div>
          <div class="ch-kpi-card">
            <span class="ch-kpi-label">GPU 最高温度</span>
            <span class="ch-kpi-val">${maxTempC !== null ? `${maxTempC} °C` : '--'}</span>
            <span class="ch-kpi-sub">告警线 ${ov?.hardwareGuard?.maxTempC || 85} °C</span>
          </div>
          <div class="ch-kpi-card">
            <span class="ch-kpi-label">总显存占用</span>
            <span class="ch-kpi-val">${totalVramMB ? fmtGB(totalVramUsedMB) : '--'}</span>
            <span class="ch-kpi-sub">${totalVramMB ? `共 ${fmtGB(totalVramMB)}` : '未检测'}</span>
          </div>
          <div class="ch-kpi-card">
            <span class="ch-kpi-label">AI 模型磁盘占用</span>
            <span class="ch-kpi-val">${ov?.storage ? `${ov.storage.totalAiGB} GB` : '--'}</span>
            <span class="ch-kpi-sub">${ov?.storage?.categories?.length || 0} 类模型库</span>
          </div>
          <div class="ch-kpi-card">
            <span class="ch-kpi-label">本机服务在线</span>
            <span class="ch-kpi-val">${portMatrix.length ? `${onlinePorts} / ${portMatrix.length}` : '--'}</span>
            <span class="ch-kpi-sub">当前模式：${esc(ov?.profileMeta?.name || '平衡调度')}</span>
          </div>
        </section>

        ${bodyHtml}
      </div>
    `;

    const nextShell = state.root.querySelector('.ch-shell');
    if (nextShell && prevScrollTop > 0) {
      nextShell.scrollTop = prevScrollTop;
    }
    bindEvents();
  }

  function readLlamaForm() {
    if (!state.root) return {};
    return {
      binPath: state.root.querySelector('#ch-lc-bin')?.value?.trim() || '',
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
          state.activeTab = next;
          if (next === 'ledger' && !state.ledger.data) loadLedger();
          else render();
        }
      });
    });
    state.root.querySelector('#ch-storage-rescan')?.addEventListener('click', () => {
      runAction(() => computeApi('/api/collab/comfy/compute/storage/scan', { method: 'POST', body: '{}' }), '磁盘模型库扫描完成');
    });
    state.root.querySelector('#ch-ee-save')?.addEventListener('click', () => {
      const ttsUrl = state.root.querySelector('#ch-ee-tts')?.value?.trim() || 'http://127.0.0.1:9880';
      const whisperUrl = state.root.querySelector('#ch-ee-whisper')?.value?.trim() || 'http://127.0.0.1:8000';
      runAction(() => computeApi('/api/collab/comfy/compute/config', {
        method: 'POST',
        body: JSON.stringify({ extraEngines: { ttsUrl, whisperUrl } }),
      }), '本地语音引擎端点已保存');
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
    state.root.querySelectorAll('[data-ch-gguf-pick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const repo = btn.getAttribute('data-ch-gguf-pick') || '';
        if (!repo) return;
        state.ggufPicker = { repo, loading: true, error: '', files: [], mirror: state.overview?.hfMirrorUrl || '' };
        render();
        try {
          const res = await computeApi(`/api/collab/comfy/compute/models/files?repo=${encodeURIComponent(repo)}`);
          state.ggufPicker = { repo: res.repo || repo, loading: false, error: '', files: Array.isArray(res.files) ? res.files : [], mirror: res.mirror || '' };
        } catch (err) {
          state.ggufPicker = { repo, loading: false, error: err?.message || '获取仓库文件列表失败', files: [], mirror: '' };
        }
        render();
      });
    });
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
    state.root.querySelectorAll('[data-ch-ollama-pull]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const model = btn.getAttribute('data-ch-ollama-pull');
        runAction(() => computeApi('/api/collab/comfy/compute/ollama/pull', {
          method: 'POST',
          body: JSON.stringify({ model }),
        }), `已开始后台拉取 ${model}`);
      });
    });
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
        const botName = `本地 ${model}`.slice(0, 32);
        runAction(async () => {
          const resp = await fetch('/api/apibots', {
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

    // Phase 2: llama-server controls (including advanced toggle & presets)
    state.root.querySelector('#ch-lc-adv-toggle')?.addEventListener('click', () => {
      state.llamaAdvExpanded = !state.llamaAdvExpanded;
      render();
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
    state.root.querySelector('#ch-lc-start')?.addEventListener('click', () => {
      const llamaConfig = readLlamaForm();
      runAction(() => computeApi('/api/collab/comfy/compute/llama/start', {
        method: 'POST',
        body: JSON.stringify(llamaConfig),
      }), '已启动托管 llama-server');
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

    // Strata managed launcher controls & presets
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
    state.root.querySelector('#ch-store-search')?.addEventListener('input', (e) => {
      state.storeQuery = e.target.value || '';
      const pos = e.target.selectionStart;
      render();
      const inp = state.root.querySelector('#ch-store-search');
      if (inp) { inp.focus(); inp.setSelectionRange(pos, pos); }
    });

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

  async function loadOverview(force = false, forceRender = false) {
    if (!state.open || state.busyAction || (overviewLoading && !force)) return;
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
    if (!editingForm()) render();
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
        state.root = sec;
        state.open = true;
        render();
        loadOverview(true, true);
        startPolling();
      },
      show(sec) {
        state.root = sec;
        state.open = true;
        if (!overviewLoading) loadOverview(true, true);
        startPolling();
      },
      hide() {
        state.open = false;
        overviewEpoch++;
        overviewLoading = false;
        stopPolling();
      },
    });
    return true;
  }

  window.AgentChatComputeHub = {
    open: () => window.AiryShell?.open?.('compute'),
    close: () => window.AiryShell?.close?.(),
    refresh: () => loadOverview(true, true),
  };

  if (!registerWithShell()) {
    window.addEventListener('airy-shell-ready', () => {
      registerWithShell();
    }, { once: true });
  }
})();
