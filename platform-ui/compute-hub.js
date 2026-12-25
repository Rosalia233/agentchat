/* Agent Chat 算力中枢前端 · platform-ui/compute-hub.js
 * 奥创 / ProArt 风格本机 AI 算力总控台（Phase 1：精密多卡遥测 + 引擎级显存分段条 + 情景模式 + 一键清显存）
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
    loading: false,
    busyAction: false,
    error: '',
    overview: null,
    pollTimer: null,
    bridgeHost: '',
    bridgeToken: '',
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

  function getAuthToken() {
    try {
      return localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    } catch {
      return '';
    }
  }

  async function resolveBridge(forceRefresh = false) {
    if (!forceRefresh && state.bridgeHost && state.bridgeToken) {
      return { host: state.bridgeHost, token: state.bridgeToken };
    }
    if (window.AgentChatDesktop?.collabBridge) {
      try {
        const b = await window.AgentChatDesktop.collabBridge();
        if (b && b.url && b.localToken) {
          state.bridgeHost = String(b.url).replace(/\/$/, '');
          state.bridgeToken = String(b.localToken);
          try {
            localStorage.setItem(LOCAL_HOST_KEY, state.bridgeHost);
            localStorage.setItem(LOCAL_TOKEN_KEY, state.bridgeToken);
          } catch {}
          return { host: state.bridgeHost, token: state.bridgeToken };
        }
      } catch {}
    }
    try {
      const savedHost = (localStorage.getItem(LOCAL_HOST_KEY) || '').replace(/\/$/, '');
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
    const bridge = await resolveBridge(false);
    const url = bridge.host ? `${bridge.host}${path}` : path;
    const headers = {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    };
    const userToken = getAuthToken();
    if (userToken) headers.Authorization = `Bearer ${userToken}`;
    if (bridge.token) headers['x-local-bot-token'] = bridge.token;

    const resp = await fetch(url, {
      ...opts,
      headers,
      cache: 'no-store',
    });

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
    // 240 deg arc out of 360 deg
    const circ = 2 * Math.PI * r;
    const arcLen = circ * (240 / 360);
    const dashOffset = arcLen * (1 - pct / 100);
    const color = gaugeColor(num, kind);
    const displayVal = num === null ? '--' : (kind === 'temp' ? `${Math.round(num)}` : `${Math.round(num)}`);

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

  function renderGpuCard(gpu, breakdown, history) {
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
        <div class="ch-spark-row">
          ${renderSparkline(history, 'maxGpuUtilPct', '#46bf72', 100)}
        </div>
      </article>
    `;
  }

  function render() {
    if (!state.root) return;
    const ov = state.overview;
    const hw = ov?.hardware;
    const engines = ov?.engines;
    const health = hw?.health || { level: 'offline', label: state.error ? '未连接本机引擎' : '采集中' };
    const healthCls = health.level === 'critical'
      ? 'is-critical'
      : (health.level === 'warm' ? 'is-warm' : (hw ? '' : 'is-offline'));

    const profiles = ov?.profiles || [
      { id: 'balanced', name: '平衡调度', tagline: '聊天与生图按需自动让位显存' },
      { id: 'chat', name: '对话优先', tagline: '本机 LLM 常驻显存，ComfyUI 空闲释放' },
      { id: 'creative', name: '创作优先', tagline: 'ComfyUI 常驻显存，出图前自动卸载 LLM' },
      { id: 'standby', name: '节能清场', tagline: '释放全部本地 AI 显存，显卡回归低温待机' },
    ];
    const activeProfile = ov?.profile || 'balanced';
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus : [];
    const breakdowns = Array.isArray(ov?.vramBreakdown) ? ov.vramBreakdown : [];
    const history = Array.isArray(hw?.history) ? hw.history : [];

    const cpuPct = hw?.cpu?.utilPct ?? null;
    const ramPct = hw?.ram?.usedPct ?? null;

    const comfy = engines?.comfy || { online: false, vramMB: 0, queueRunning: 0, queuePending: 0, version: '' };
    const ollama = engines?.ollama || { online: false, vramMB: 0, loadedModels: [], installedCount: 0 };
    const llama = engines?.llama || { online: false, activeModel: '' };
    const logs = Array.isArray(ov?.logs) ? ov.logs : [];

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
            <button type="button" class="ch-btn" id="ch-refresh-btn" ${state.busyAction ? 'disabled' : ''}>刷新遥测</button>
            <button type="button" class="ch-btn primary" id="ch-release-all-btn" ${state.busyAction || !ov ? 'disabled' : ''}>⚡ 一键清显存</button>
          </div>
        </header>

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
            <span class="ch-sec-title">GPU 硬件遥测与显存分布 · GRAPHICS PROCESSORS</span>
          </div>
          ${gpus.length
            ? `<div class="ch-gpu-grid">${gpus.map((g, i) => renderGpuCard(g, breakdowns[i], history)).join('')}</div>`
            : `<div class="ch-empty">${state.error ? '暂无法读取本机显卡信息（请确认客户端本机协作引擎在线）' : '未检测到 NVIDIA 独立显卡，已自动切换为 CPU 与内存监控模式。'}</div>`}
        </section>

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
                <div>当前队列：<b>${comfy.queueRunning} 运行中 · ${comfy.queuePending} 排队</b></div>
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
                <button type="button" class="ch-btn sm" data-ch-release="ollama" ${!ollama.online || !(ollama.loadedModels?.length) || state.busyAction ? 'disabled' : ''}>卸载显存模型</button>
              </div>
            </article>

            <article class="ch-engine-card">
              <div class="ch-engine-head">
                <span class="ch-engine-name">llama-server</span>
                <span class="ch-status-chip ${llama.online ? 'online' : ''}">${llama.online ? '在线' : '未运行'}</span>
              </div>
              <div class="ch-engine-body">
                <div>监听地址：<b>${esc(llama.url || 'http://127.0.0.1:8080')}</b></div>
                <div>当前模型：<b>${esc(llama.activeModel || '等待 Phase 2 启动器接入')}</b></div>
              </div>
              <div class="ch-engine-foot">
                <span class="ch-status-chip">Phase 2 支持 GGUF 可视化启停</span>
              </div>
            </article>

            <article class="ch-engine-card">
              <div class="ch-engine-head">
                <span class="ch-engine-name">语音引擎 (TTS / ASR)</span>
                <span class="ch-status-chip">扩展槽位</span>
              </div>
              <div class="ch-engine-body">
                <div>预留接入：<b>GPT-SoVITS / Fish Speech / Faster-Whisper</b></div>
                <div>将与显存协调管家统一排班，避免多模态显存冲突。</div>
              </div>
              <div class="ch-engine-foot">
                <span class="ch-status-chip">Phase 4 接入</span>
              </div>
            </article>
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
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    if (!state.root) return;
    state.root.querySelector('#ch-refresh-btn')?.addEventListener('click', () => loadOverview(true));
    state.root.querySelector('#ch-release-all-btn')?.addEventListener('click', () => triggerRelease('all'));
    state.root.querySelector('#ch-goto-comfy')?.addEventListener('click', () => {
      window.AiryShell?.close?.({ silent: true });
      window.AgentChatComfyStudio?.open?.();
    });
    state.root.querySelectorAll('[data-ch-profile]').forEach((btn) => {
      btn.addEventListener('click', () => switchProfile(btn.getAttribute('data-ch-profile')));
    });
    state.root.querySelectorAll('[data-ch-release]').forEach((btn) => {
      btn.addEventListener('click', () => triggerRelease(btn.getAttribute('data-ch-release')));
    });
  }

  async function loadOverview(force = false) {
    if (!state.open) return;
    try {
      const data = await computeApi(`/api/collab/comfy/compute/overview${force ? '?force=1' : ''}`);
      state.overview = data.overview;
      state.error = '';
    } catch (err) {
      state.error = err?.message || '无法连接本机算力服务';
    }
    render();
  }

  async function switchProfile(profileId) {
    if (!profileId || state.busyAction) return;
    state.busyAction = true;
    render();
    try {
      const data = await computeApi('/api/collab/comfy/compute/profile', {
        method: 'POST',
        body: JSON.stringify({ profile: profileId }),
      });
      if (data.overview) state.overview = data.overview;
      state.error = '';
    } catch (err) {
      state.error = err?.message || '切换情景模式失败';
    } finally {
      state.busyAction = false;
      render();
    }
  }

  async function triggerRelease(target = 'all') {
    if (state.busyAction) return;
    state.busyAction = true;
    render();
    try {
      const data = await computeApi('/api/collab/comfy/compute/release-vram', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      if (data.overview) state.overview = data.overview;
      state.error = '';
    } catch (err) {
      state.error = err?.message || '显存释放失败';
    } finally {
      state.busyAction = false;
      render();
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (state.open && document.visibilityState === 'visible' && !state.busyAction) {
        loadOverview(false);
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
        loadOverview(true);
        startPolling();
      },
      show(sec) {
        state.root = sec;
        state.open = true;
        loadOverview(true);
        startPolling();
      },
      hide() {
        state.open = false;
        stopPolling();
      },
    });
    return true;
  }

  window.AgentChatComputeHub = {
    open: () => window.AiryShell?.open?.('compute'),
    close: () => window.AiryShell?.close?.(),
    refresh: () => loadOverview(true),
  };

  if (!registerWithShell()) {
    window.addEventListener('airy-shell-ready', () => {
      registerWithShell();
    }, { once: true });
  }
})();
