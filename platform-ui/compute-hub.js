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
        const rawUrl = String(b?.baseUrl || b?.url || '').replace(/\/$/, '');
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
    const reqOpts = {
      ...opts,
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
      cache: 'no-store',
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
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus : [];
    const breakdowns = Array.isArray(ov?.vramBreakdown) ? ov.vramBreakdown : [];
    const history = Array.isArray(hw?.history) ? hw.history : [];
    const cpuPct = hw?.cpu?.utilPct ?? null;
    const ramPct = hw?.ram?.usedPct ?? null;

    const comfy = engines?.comfy || { online: false, vramMB: 0, queueRunning: 0, queuePending: 0, version: '' };
    const ollama = engines?.ollama || { online: false, vramMB: 0, loadedModels: [], installedCount: 0 };
    const llama = engines?.llama || { online: false, activeModel: '', managedRunning: false };
    const logs = Array.isArray(ov?.logs) ? ov.logs : [];

    return `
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
    `;
  }

  function renderEnginesTab(ov) {
    const ollama = ov?.engines?.ollama || { online: false, url: 'http://127.0.0.1:11434', openaiUrl: 'http://127.0.0.1:11434/v1', models: [] };
    const llama = ov?.engines?.llama || { online: false, url: 'http://127.0.0.1:8080', openaiUrl: 'http://127.0.0.1:8080/v1', managedRunning: false, activeModel: '' };
    const lc = ov?.llamaConfig || { binPath: '', modelsDir: '', selectedModel: '', port: 8080, ngl: 99, ctxSize: 8192, disableThinking: false };
    const ggufs = Array.isArray(ov?.ggufModels) ? ov.ggufModels : [];
    const llamaLogs = Array.isArray(ov?.llamaLogs) ? ov.llamaLogs : [];
    const llamaBench = state.benchByKey['llama'];

    return `
      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">OLLAMA</span>
            <span class="ch-gpu-name">Ollama 本地模型库</span>
            <span class="ch-status-chip ${ollama.online ? 'online' : ''}">${ollama.online ? `在线 · ${ollama.models?.length || 0} 个模型` : '未检测到服务'}</span>
          </div>
          <div class="ch-gpu-meta">
            <span>OpenAI 兼容地址 <b>${esc(ollama.openaiUrl || 'http://127.0.0.1:11434/v1')}</b></span>
          </div>
        </div>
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
                  <button type="button" class="ch-btn sm" data-ch-copy-endpoint="${esc(ollama.openaiUrl || 'http://127.0.0.1:11434/v1')}" data-ch-copy-model="${esc(m.name)}">复制接入配置</button>
                </div>
              </div>
            `;
          }).join('')}</div>`
          : `<div class="ch-empty">${ollama.online ? 'Ollama 已在线，但本机尚未拉取任何模型（可在终端执行 ollama pull qwen3:8b）。' : `未检测到本机 Ollama（默认 ${esc(ollama.url)}），启动 Ollama 后将自动发现全部模型。`}</div>`}
      </section>

      <section class="ch-card">
        <div class="ch-gpu-head">
          <div class="ch-gpu-name-wrap">
            <span class="ch-gpu-idx">LLAMA.CPP</span>
            <span class="ch-gpu-name">llama-server 可视化启动器</span>
            <span class="ch-status-chip ${llama.online ? 'online' : ''}">${llama.online ? `在线 · ${esc(llama.activeModel || '运行中')}` : (llama.managedRunning ? '启动中…' : '未运行')}</span>
            ${llamaBench ? `<span class="ch-status-chip online">⚡ ${llamaBench.tokensPerSec} tok/s · ${llamaBench.ttftMs}ms</span>` : ''}
          </div>
          <div class="ch-engine-foot">
            ${llama.online ? `<button type="button" class="ch-btn sm" id="ch-llama-bench" ${state.busyAction ? 'disabled' : ''}>⚡ 测速</button>` : ''}
            ${llama.online ? `<button type="button" class="ch-btn sm" data-ch-copy-endpoint="${esc(llama.openaiUrl || 'http://127.0.0.1:8080/v1')}" data-ch-copy-model="${esc(llama.activeModel || 'local')}">复制接入配置</button>` : ''}
          </div>
        </div>

        <div class="ch-form-grid">
          <label class="ch-field full">
            <span>llama-server 可执行文件路径</span>
            <input type="text" class="ch-input" id="ch-lc-bin" value="${esc(lc.binPath || '')}" placeholder="例如 D:\\llama.cpp\\llama-server.exe" />
          </label>
          <label class="ch-field full">
            <span>GGUF 模型目录（保存后自动扫描 .gguf）</span>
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
              <span>关闭思考输出 (--reasoning-budget 0，适合 Qwen3/R1 进协作室)</span>
            </label>
          </div>
        </div>

        <div class="ch-engine-foot">
          <button type="button" class="ch-btn" id="ch-lc-save" ${state.busyAction ? 'disabled' : ''}>保存配置并扫描 GGUF</button>
          <button type="button" class="ch-btn primary" id="ch-lc-start" ${state.busyAction || llama.managedRunning ? 'disabled' : ''}>▶ 启动 llama-server</button>
          <button type="button" class="ch-btn" id="ch-lc-stop" ${state.busyAction || !llama.managedRunning ? 'disabled' : ''}>■ 停止</button>
        </div>

        ${llamaLogs.length ? `<div class="ch-console">${esc(llamaLogs.join('\n'))}</div>` : ''}
      </section>
    `;
  }

  function renderOrchestratorTab(ov) {
    const vp = ov?.vramPolicy || { autoYieldOnComfyRun: true, autoFreeComfyOnIdle: false, autoRestoreLlamaAfterComfy: true, minFreeVramMB: 3072 };
    const orch = ov?.orchestrator || { ollamaModels: [], llamaWasRunning: false, yieldedAt: 0 };
    const logs = Array.isArray(ov?.logs) ? ov.logs : [];

    return `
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
          <span class="ch-status-chip">${(orch.ollamaModels?.length || orch.llamaWasRunning) ? '存在挂起待恢复引擎' : '全部引擎就绪'}</span>
        </div>
        <div class="ch-log-list">
          ${logs.length
            ? logs.map((l) => `<div class="ch-log-item"><span class="ch-log-ts">${esc(fmtTime(l.ts))}</span><span>${esc(l.message)}</span></div>`).join('')
            : '<div class="ch-log-item"><span class="ch-log-ts">--:--:--</span><span>暂无显存协调记录。</span></div>'}
        </div>
      </section>
    `;
  }

  function render() {
    if (!state.root) return;
    const ov = state.overview;
    const hw = ov?.hardware;
    const health = hw?.health || { level: 'offline', label: state.error ? '未连接本机引擎' : '采集中' };
    const healthCls = health.level === 'critical'
      ? 'is-critical'
      : (health.level === 'warm' ? 'is-warm' : (hw ? '' : 'is-offline'));
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus : [];

    let bodyHtml = '';
    if (state.activeTab === 'engines') bodyHtml = renderEnginesTab(ov);
    else if (state.activeTab === 'orchestrator') bodyHtml = renderOrchestratorTab(ov);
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
              <button type="button" class="ch-tab-btn ${state.activeTab === 'orchestrator' ? 'active' : ''}" data-ch-tab="orchestrator">显存协调</button>
            </div>
            <button type="button" class="ch-btn" id="ch-refresh-btn" ${state.busyAction ? 'disabled' : ''}>刷新</button>
            <button type="button" class="ch-btn primary" id="ch-release-all-btn" ${state.busyAction || !ov ? 'disabled' : ''}>⚡ 一键清显存</button>
          </div>
        </header>
        ${bodyHtml}
      </div>
    `;

    bindEvents();
  }

  function readLlamaForm() {
    if (!state.root) return {};
    return {
      binPath: state.root.querySelector('#ch-lc-bin')?.value?.trim() || '',
      modelsDir: state.root.querySelector('#ch-lc-dir')?.value?.trim() || '',
      selectedModel: state.root.querySelector('#ch-lc-model')?.value?.trim() || '',
      port: Number(state.root.querySelector('#ch-lc-port')?.value) || 8080,
      ngl: Number(state.root.querySelector('#ch-lc-ngl')?.value ?? 99),
      ctxSize: Number(state.root.querySelector('#ch-lc-ctx')?.value) || 8192,
      disableThinking: Boolean(state.root.querySelector('#ch-lc-nothink')?.checked),
    };
  }

  async function runAction(fn, okMsg = '') {
    if (state.busyAction) return;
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
          render();
        }
      });
    });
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

    // Phase 2: llama-server controls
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
  }

  async function loadOverview(force = false, forceRender = false) {
    if (!state.open) return;
    try {
      const data = await computeApi(`/api/collab/comfy/compute/overview${force ? '?force=1' : ''}`);
      state.overview = data.overview;
      state.error = '';
    } catch (err) {
      state.error = err?.message || '无法连接本机算力服务';
    }
    // Avoid clobbering form inputs while user is editing in engines/orchestrator tabs
    const activeTag = document.activeElement?.tagName;
    const userTyping = (activeTag === 'INPUT' || activeTag === 'SELECT' || activeTag === 'TEXTAREA') && state.root?.contains(document.activeElement);
    if (forceRender || state.activeTab === 'overview' || !userTyping) {
      render();
    }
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
        loadOverview(true, true);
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
    refresh: () => loadOverview(true, true),
  };

  if (!registerWithShell()) {
    window.addEventListener('airy-shell-ready', () => {
      registerWithShell();
    }, { once: true });
  }
})();
