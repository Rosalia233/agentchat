/**
 * AgentChat CLI Bot 接入与历史会话无缝接管弹窗（platform-ui/cli-bot-ui.js）。
 * 与独立协作引擎 :3323 (/api/collab/cli-bots/*) 及主平台 (/api/agents) 协同工作。
 */
(() => {
  const CATEGORY_META = {
    detected: '✓ 已扫描到',
    custom: '自定义模板',
    all: '查看全部支持 (22)',
    mainstream: '主流热门',
    popular: '热门新兴',
    niche: '小众开源',
  };

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatRelativeTime(ts) {
    const n = Number(ts) || 0;
    if (!n) return '时间未知';
    const diff = Date.now() - n;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    return new Date(n).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (!b) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function platformRequest(path, options = {}) {
    if (typeof window.api === 'function') {
      return await window.api(path, options);
    }
    const tok = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    const headers = new Headers(options.headers || {});
    if (tok) headers.set('authorization', `Bearer ${tok}`);
    if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data?.error || data?.message || `HTTP ${resp.status}`);
    return data;
  }

  async function collabRequest(path, options = {}) {
    if (window.AgentChatCollabBridge?.apiJson) {
      return await window.AgentChatCollabBridge.apiJson(path, options);
    }
    const candidates = [];
    try {
      const raw = localStorage.getItem('agentchat.collab.localBinding');
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.token) candidates.push({ base: 'http://127.0.0.1:3323', token: parsed.token });
    } catch {}
    if (window.AgentChatDesktop?.collabBridge) {
      try {
        const info = await window.AgentChatDesktop.collabBridge();
        if (info?.baseUrl && info?.token) candidates.push({ base: info.baseUrl.replace(/\/+$/, ''), token: info.token });
      } catch {}
    }
    const host = String(window.location.hostname || '').toLowerCase();
    const isOfficialCloud = host === 'agent-chat.top' || host === 'www.agent-chat.top' || host === 'bot.agent-chat.top';
    if (window.location.protocol.startsWith('http') && !isOfficialCloud) {
      const tok = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
      if (tok) candidates.unshift({ base: '', token: tok });
    }
    if (!candidates.length) {
      throw new Error('未连接到本机协作引擎（3323），请先启动 Agent Chat 桌面端或前往「协作室」绑定本机引擎');
    }
    let lastErr = null;
    for (const c of candidates) {
      try {
        const headers = new Headers(options.headers || {});
        if (c.token) headers.set('authorization', `Bearer ${c.token}`);
        if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
        const extra = c.base.includes('127.0.0.1') ? { targetAddressSpace: 'loopback', credentials: 'omit' } : {};
        const resp = await fetch(c.base + path, { ...options, headers, ...extra });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data?.error || data?.message || `HTTP ${resp.status}`);
        return data;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('无法连接本机 CLI 桥接服务');
  }

  async function copyClipboard(text) {
    if (typeof window.copyText === 'function') return await window.copyText(text);
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function ensureStyles() {
    if (document.getElementById('cli-bot-ui-style')) return;
    const style = document.createElement('style');
    style.id = 'cli-bot-ui-style';
    style.textContent = `
      dialog.cli-bot-dialog {
        width: min(860px, calc(100vw - 24px));
        max-height: min(88vh, 820px);
        padding: 0;
        border: 1px solid var(--border, rgba(128,128,128,.28));
        border-radius: 16px;
        background: var(--surface, var(--bg, #181a20));
        color: var(--ink, var(--text, #eef1f6));
        box-shadow: 0 24px 64px rgba(0,0,0,.45);
        overflow: hidden;
      }
      dialog.cli-bot-dialog::backdrop { background: rgba(0,0,0,.55); backdrop-filter: blur(4px); }
      .cbm-shell { display: flex; flex-direction: column; max-height: min(88vh, 820px); }
      .cbm-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 18px; border-bottom: 1px solid rgba(128,128,128,.2); }
      .cbm-head h2 { margin: 0; font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
      .cbm-tabs { display: flex; gap: 6px; padding: 10px 18px 0; border-bottom: 1px solid rgba(128,128,128,.16); }
      .cbm-tab { border: 0; background: transparent; color: inherit; opacity: .72; padding: 8px 12px; font-size: 13px; font-weight: 600; cursor: pointer; border-bottom: 2px solid transparent; border-radius: 8px 8px 0 0; }
      .cbm-tab.active { opacity: 1; border-bottom-color: var(--accent, #4f6ef7); background: rgba(79,110,247,.08); }
      .cbm-body { padding: 14px 18px 18px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 14px; }
      .cbm-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .cbm-filter-pill { border: 1px solid rgba(128,128,128,.25); background: transparent; color: inherit; border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; opacity: .82; }
      .cbm-filter-pill.active { background: var(--accent, #4f6ef7); border-color: var(--accent, #4f6ef7); color: #fff; opacity: 1; }
      .cbm-input, .cbm-select { width: 100%; box-sizing: border-box; padding: 7px 10px; border-radius: 8px; border: 1px solid rgba(128,128,128,.28); background: rgba(128,128,128,.08); color: inherit; font: inherit; font-size: 13px; }
      .cbm-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 8px; max-height: 220px; overflow-y: auto; padding-right: 4px; }
      .cbm-card { text-align: left; border: 1px solid rgba(128,128,128,.22); border-radius: 10px; padding: 9px 10px; background: rgba(128,128,128,.05); color: inherit; cursor: pointer; display: flex; flex-direction: column; gap: 4px; transition: border-color .15s, background .15s; }
      .cbm-card:hover { border-color: rgba(79,110,247,.6); }
      .cbm-card.selected { border-color: var(--accent, #4f6ef7); background: rgba(79,110,247,.14); box-shadow: 0 0 0 1px var(--accent, #4f6ef7) inset; }
      .cbm-card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 13px; font-weight: 650; }
      .cbm-badge { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; font-weight: 600; white-space: nowrap; }
      .cbm-badge.ok { background: rgba(34,197,94,.16); color: #22c55e; }
      .cbm-badge.miss { background: rgba(148,163,184,.16); color: #94a3b8; }
      .cbm-badge.warn { background: rgba(245,158,11,.18); color: #f59e0b; }
      .cbm-badge.err { background: rgba(239,68,68,.18); color: #ef4444; }
      .cbm-card-sub { font-size: 11px; opacity: .66; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cbm-panel { border: 1px solid rgba(128,128,128,.2); border-radius: 12px; padding: 12px 14px; background: rgba(128,128,128,.04); display: flex; flex-direction: column; gap: 10px; }
      .cbm-panel h3 { margin: 0; font-size: 13.5px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .cbm-sess-list { display: flex; flex-direction: column; gap: 6px; max-height: 210px; overflow-y: auto; }
      .cbm-sess-item { text-align: left; border: 1px solid rgba(128,128,128,.2); border-radius: 8px; padding: 8px 10px; background: rgba(128,128,128,.05); color: inherit; cursor: pointer; display: flex; flex-direction: column; gap: 3px; }
      .cbm-sess-item:hover { border-color: rgba(79,110,247,.55); }
      .cbm-sess-item.selected { border-color: var(--accent, #4f6ef7); background: rgba(79,110,247,.14); }
      .cbm-sess-title { font-size: 12.5px; font-weight: 600; display: flex; justify-content: space-between; gap: 8px; }
      .cbm-sess-meta { font-size: 11px; opacity: .68; display: flex; flex-wrap: wrap; gap: 8px; }
      .cbm-two { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
      .cbm-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
      .cbm-field > span { opacity: .78; font-weight: 600; }
      .cbm-btn { border: 1px solid rgba(128,128,128,.28); border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 12.5px; font-weight: 600; background: rgba(128,128,128,.12); color: inherit; cursor: pointer; }
      .cbm-btn.primary { background: var(--accent, #4f6ef7); border-color: var(--accent, #4f6ef7); color: #fff; }
      .cbm-btn.danger { background: rgba(239,68,68,.15); border-color: rgba(239,68,68,.4); color: #ef4444; }
      .cbm-btn:disabled { opacity: .5; cursor: not-allowed; }
      .cbm-bot-card { border: 1px solid rgba(128,128,128,.22); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; background: rgba(128,128,128,.04); }
      .cbm-code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; padding: 10px 12px; border-radius: 8px; background: rgba(0,0,0,.32); border: 1px solid rgba(128,128,128,.25); word-break: break-all; user-select: text; }
      .cbm-status-bar { font-size: 12px; padding: 8px 10px; border-radius: 8px; background: rgba(79,110,247,.1); border: 1px solid rgba(79,110,247,.25); }
      .cbm-status-bar.err { background: rgba(239,68,68,.12); border-color: rgba(239,68,68,.35); color: #fca5a5; }
      .cbm-head h2 { min-width:0; flex-wrap:wrap }
      #cbm-close { flex:0 0 36px; min-height:36px; align-self:flex-start }
      .cbm-body { min-height:0; overscroll-behavior:contain }
      .cbm-bot-card, .cbm-row > * { min-width:0; overflow-wrap:anywhere }
      html[data-theme="light"] .cbm-status-bar.err { color:#922132 }
      html[data-theme="light"] .cbm-badge.ok { color:#116142; background:#e5f6ee }
      html[data-theme="light"] .cbm-code { color:#243347; background:#eff3fa }
      @media (max-width:540px) {
        dialog.cli-bot-dialog { max-width:calc(100vw - 20px); max-height:90dvh }
        .cbm-shell { max-height:89dvh }
        .cbm-head, .cbm-body { padding:10px 12px }
        .cbm-tabs { gap:3px; padding:0 8px; flex:none }
        .cbm-tab { min-width:0; flex:1; padding:9px 4px; line-height:1.4; font-size:12px; text-wrap:balance; opacity:1 }
        .cbm-row input, .cbm-row select { max-width:100% }
      }
    `;
    document.head.appendChild(style);
  }

  const state = {
    tab: 'connect',
    category: 'detected',
    adapterQuery: '',
    adapters: [],
    selectedAdapterId: '',
    selectedModel: '',
    selectedModelCustom: false,
    sessionMode: 'resume',
    sessions: [],
    sessionsLoading: false,
    sessionQuery: '',
    selectedSessionId: '',
    bots: [],
    statusText: '',
    statusErr: false,
  };

  function normalizeAdapterModels(adapter) {
    const raw = Array.isArray(adapter?.models) ? adapter.models : [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof item === 'string' ? id : String(item?.label || id).trim();
      out.push({ id, label });
    }
    return out;
  }

  function formatDefaultModel(adapter) {
    const dm = adapter?.defaultModel;
    if (!dm) return '';
    if (typeof dm === 'object') {
      const p = String(dm.provider || '').trim();
      const m = String(dm.model || '').trim();
      return p && m ? `${p}/${m}` : (m || p);
    }
    return String(dm).trim();
  }

  window.openCliBotModal = async function openCliBotModal(initialTab = 'connect') {
    ensureStyles();
    document.getElementById('cli-bot-dialog')?.dismiss?.();

    const dlg = document.createElement('dialog');
    dlg.id = 'cli-bot-dialog';
    dlg.className = 'cli-bot-dialog';
    dlg.innerHTML = `
      <div class="cbm-shell">
        <div class="cbm-head">
          <h2>⚡ CLI Bot 接入中心 <span class="cbm-badge ok">22 款工具 · 无缝接管原会话</span></h2>
          <button type="button" class="icon-btn" id="cbm-close" aria-label="关闭">×</button>
        </div>
        <div class="cbm-tabs">
          <button type="button" class="cbm-tab active" data-cbm-tab="connect">⚡ 一键接入本机 CLI</button>
          <button type="button" class="cbm-tab" data-cbm-tab="mounted">🤖 已挂载 CLI Bot (<span id="cbm-mounted-count">0</span>)</button>
          <button type="button" class="cbm-tab" data-cbm-tab="remote">💻 远程终端命令行</button>
        </div>
        <div class="cbm-body" id="cbm-body"></div>
      </div>
    `;
    document.body.appendChild(dlg);

    let timer = null, loading = false;
    const active = () => dlg.isConnected && dlg.open;
    dlg.dismiss = () => {
      clearInterval(timer);
      timer = null;
      if (dlg.open) dlg.close();
      dlg.remove();
    };
    dlg.addEventListener('close', dlg.dismiss, { once: true });
    dlg.addEventListener('cancel', e => { e.preventDefault(); dlg.dismiss(); });
    dlg.querySelector('#cbm-close').onclick = dlg.dismiss;
    dlg.showModal();

    state.tab = initialTab;
    dlg.querySelectorAll('[data-cbm-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.cbmTab === initialTab));
    state.statusText = '';
    state.statusErr = false;

    dlg.querySelectorAll('[data-cbm-tab]').forEach((btn) => {
      btn.onclick = () => {
        state.tab = btn.dataset.cbmTab;
        dlg.querySelectorAll('[data-cbm-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        renderBody(dlg);
      };
    });

    await refreshAdaptersAndBots(dlg);
    if (!active()) return;
    timer = setInterval(async () => {
      if (!active()) return dlg.dismiss();
      if (state.tab !== 'mounted' || document.hidden || loading) return;
      loading = true;
      try {
        const res = await collabRequest('/api/collab/cli-bots');
        if (!active() || state.tab !== 'mounted') return;
        const bots = res.bots || [];
        if (JSON.stringify(bots) === JSON.stringify(state.bots) && !dlg.refreshDeferred) return;
        state.bots = bots;
        dlg.querySelector('#cbm-mounted-count').textContent = String(bots.length);
        const body = dlg.querySelector('#cbm-body');
        const y = body.scrollTop;
        dlg.refreshDeferred = body.contains(document.activeElement) || !!body.querySelector('.cbm-switch-drawer:not([hidden])');
        if (!dlg.refreshDeferred) {
          renderBody(dlg, { preserveFocus: true });
          body.scrollTop = y;
        }
      } catch {} finally { loading = false; }
    }, 2500);
  };

  async function refreshAdaptersAndBots(dlg, forceRefresh = false) {
    try {
      const [adRes, botRes] = await Promise.all([
        collabRequest(`/api/collab/cli-bots/adapters${forceRefresh ? '?refresh=1' : ''}`),
        collabRequest('/api/collab/cli-bots'),
      ]);
      if (!dlg.isConnected || !dlg.open) return;
      state.adapters = adRes.adapters || [];
      state.bots = botRes.bots || [];
      const cntEl = dlg.querySelector('#cbm-mounted-count');
      if (cntEl) cntEl.textContent = String(state.bots.length);
      if (!state.selectedAdapterId || !state.adapters.some((a) => a.id === state.selectedAdapterId)) {
        const firstAvail = state.adapters.find((a) => a.available && a.id !== 'custom') || state.adapters[0];
        state.selectedAdapterId = firstAvail?.id || 'agy';
      }
      renderBody(dlg);
      await loadSessionsForSelected(dlg);
    } catch (err) {
      if (!dlg.isConnected || !dlg.open) return;
      state.statusText = err.message;
      state.statusErr = true;
      renderBody(dlg);
    }
  }

  async function loadSessionsForSelected(dlg, { itemsOnly = false } = {}) {
    const adapter = state.adapters.find((a) => a.id === state.selectedAdapterId);
    if (!adapter) return;
    const request = dlg.sessionRequest = (dlg.sessionRequest || 0) + 1;
    const stale = () => !dlg.open || !dlg.isConnected || request !== dlg.sessionRequest;
    state.sessionsLoading = true;
    if (itemsOnly) renderSessionItemsOnly(dlg);
    else renderSessionListSection(dlg);
    try {
      const cmdIn = dlg.querySelector('#cbm-command')?.value?.trim() || adapter.command || '';
      const q = encodeURIComponent(state.sessionQuery || '');
      const res = await collabRequest(
        `/api/collab/cli-bots/sessions?adapter=${encodeURIComponent(adapter.id)}&command=${encodeURIComponent(cmdIn)}&q=${q}&limit=30`,
      );
      if (stale()) return;
      state.sessions = res.sessions || [];
      if (state.sessions.length && !state.selectedSessionId) {
        state.selectedSessionId = state.sessions[0].id;
        state.sessionMode = 'resume';
        syncPickedSessionFields(dlg, state.sessions[0]);
      } else if (!state.sessions.length && !state.selectedSessionId) {
        state.sessionMode = adapter.supportsLatest ? 'latest' : 'new';
      }
    } catch {
      if (stale()) return;
      state.sessions = [];
    } finally {
      if (stale()) return;
      state.sessionsLoading = false;
      if (itemsOnly) renderSessionItemsOnly(dlg);
      else renderSessionListSection(dlg);
    }
  }

  function syncPickedSessionFields(dlg, sess) {
    if (!sess) return;
    const cwdIn = dlg.querySelector('#cbm-cwd');
    if (cwdIn && sess.cwd) cwdIn.value = sess.cwd;
    const nameIn = dlg.querySelector('#cbm-name');
    if (nameIn && (!nameIn.value.trim() || nameIn.dataset.autoNamed === '1')) {
      const shortTitle = String(sess.title || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9 _.-]/g, '').trim().slice(0, 14);
      const adapter = state.adapters.find((a) => a.id === state.selectedAdapterId);
      const baseName = adapter ? adapter.name.split(' ')[0] : state.selectedAdapterId;
      nameIn.value = shortTitle ? `${baseName}·${shortTitle}` : `${baseName} Bot`;
      nameIn.dataset.autoNamed = '1';
    }
  }

  function renderBody(dlg, { preserveFocus = false } = {}) {
    const body = dlg.querySelector('#cbm-body');
    if (!body) return;
    if (preserveFocus && (
      (body.contains(document.activeElement) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName))
      || body.querySelector('.cbm-switch-drawer:not([hidden])')
    )) {
      return;
    }

    if (state.tab === 'mounted') {
      renderMountedTab(dlg, body);
      return;
    }
    if (state.tab === 'remote') {
      renderRemoteTab(dlg, body);
      return;
    }
    renderConnectTab(dlg, body);
  }

  function renderConnectTab(dlg, body) {
    const detectedCount = state.adapters.filter((a) => a.available && a.id !== 'custom').length;
    const filtered = state.adapters.filter((a) => {
      if (state.category === 'detected' && !(a.available && a.id !== 'custom')) return false;
      if (!['all', 'detected'].includes(state.category) && a.category !== state.category) return false;
      const q = state.adapterQuery.trim().toLowerCase();
      if (q) {
        return a.name.toLowerCase().includes(q)
          || a.id.toLowerCase().includes(q)
          || (a.description || '').toLowerCase().includes(q);
      }
      return true;
    });
    const selected = state.adapters.find((a) => a.id === state.selectedAdapterId) || state.adapters[0] || {};
    const adapterModels = normalizeAdapterModels(selected);
    const defaultModelStr = formatDefaultModel(selected);
    const curModelVal = String(state.selectedModel || '').trim();
    const isCustomModel = state.selectedModelCustom
      || (Boolean(curModelVal) && adapterModels.length > 0 && !adapterModels.some((m) => m.id === curModelVal));

    body.innerHTML = `
      ${state.statusText ? `<div class="cbm-status-bar ${state.statusErr ? 'err' : ''}">${escHtml(state.statusText)}</div>` : ''}
      <div class="cbm-panel">
        <h3>
          <span>1. 选择本机 CLI / Agent 软件（已检测到 ${detectedCount} 款可用）</span>
          <button type="button" class="cbm-btn" id="cbm-rescan">↻ 重新扫描</button>
        </h3>
        <div class="cbm-row">
          ${Object.entries(CATEGORY_META).map(([k, label]) => `
            <button type="button" class="cbm-filter-pill ${state.category === k ? 'active' : ''}" data-cbm-cat="${k}">
              ${k === 'detected' ? `${label} (${detectedCount})` : label}
            </button>
          `).join('')}
          <input class="cbm-input" id="cbm-adapter-search" style="flex:1;min-width:150px;" placeholder="搜索如 claude / codex / opencode / aider..." value="${escHtml(state.adapterQuery)}">
        </div>
        <div class="cbm-grid" id="cbm-adapter-grid">
          ${filtered.map((a) => {
            const badgeCls = a.available ? 'ok' : (a.detectedDesktopOnly ? 'warn' : 'miss');
            const badgeTxt = a.id === 'custom' ? '模板' : (a.available ? '已安装' : (a.detectedDesktopOnly ? '仅桌面端' : '未装'));
            return `
            <button type="button" class="cbm-card ${a.id === selected.id ? 'selected' : ''}" data-cbm-adapter="${escHtml(a.id)}" title="${escHtml(a.description || '')}">
              <div class="cbm-card-top">
                <span>${escHtml(a.name)}</span>
                <span class="cbm-badge ${badgeCls}">${badgeTxt}</span>
              </div>
              <div class="cbm-card-sub">${escHtml(a.command || (a.detectedDesktopOnly ? '需另装独立 CLI' : '') || a.description || a.id)}</div>
            </button>
          `;
          }).join('') || `<div style="grid-column:1/-1;opacity:.78;font-size:12.5px;line-height:1.55;">${state.category === 'detected' && !state.adapterQuery.trim() ? '本机暂未扫描到已安装的 CLI / Agent 工具；若装在自定义目录，可点上方「查看全部支持 (22)」或「自定义模板」手动指定路径。' : '没有匹配的适配器'}</div>`}
        </div>
        ${(!selected.available && selected.id !== 'custom' && (selected.hint || selected.installCmd)) ? `
          <div class="cbm-status-bar" style="display:flex;flex-direction:column;gap:8px;margin-top:2px;">
            <div style="line-height:1.5;">💡 ${escHtml(selected.hint || `尚未检测到 ${selected.name || selected.id} 命令行`)}</div>
            ${selected.installCmd ? `
              <div class="cbm-row" style="justify-content:space-between;">
                <code class="cbm-code" style="flex:1;padding:6px 10px;">${escHtml(selected.installCmd)}</code>
                <button type="button" class="cbm-btn" id="cbm-copy-install-cmd">📋 复制安装命令</button>
              </div>
            ` : ''}
          </div>
        ` : ''}
      </div>

      <div class="cbm-panel" id="cbm-session-panel"></div>

      <div class="cbm-panel">
        <h3><span>3. 启动配置与上线</span></h3>
        <div class="cbm-two">
          <label class="cbm-field">
            <span>Bot 显示名称</span>
            <input class="cbm-input" id="cbm-name" data-auto-named="1" value="${escHtml((selected.name || 'CLI').split(' ')[0])} Bot" placeholder="例如：桌面 Antigravity">
          </label>
          <label class="cbm-field">
            <span>工作目录 (cwd)</span>
            <div style="display:flex;gap:6px;align-items:center;">
              <input class="cbm-input" id="cbm-cwd" style="flex:1;min-width:0;" value="" placeholder="留空默认用户主目录（选历史会话会自动带出）">
              ${window.AgentChatPickPath?.btnHtml?.({ mode: 'folder', target: 'cbm-cwd', title: '选择 Bot 工作目录', label: '选择', cls: 'cbm-btn' }) || ''}
            </div>
          </label>
          <label class="cbm-field">
            <span>工具执行权限</span>
            <select class="cbm-select" id="cbm-perm">
              <option value="workspace-write" selected>workspace-write（工作区内读写代码 · 推荐）</option>
              <option value="readonly">readonly（仅只读分析/问答，不改文件）</option>
              <option value="full-auto">full-auto（完全自动执行，慎选）</option>
            </select>
          </label>
          <label class="cbm-field">
            <span>群聊触发方式</span>
            <select class="cbm-select" id="cbm-group-reply">
              <option value="mention-only" selected>仅群里 @我 时回复（防刷屏 · 推荐）</option>
              <option value="all">响应群内所有人类消息</option>
            </select>
          </label>
          <label class="cbm-field" style="grid-column:1/-1;">
            <span>模型选择（可选，留空沿用本机默认${defaultModelStr ? `：${escHtml(defaultModelStr)}` : ''}）</span>
            ${adapterModels.length ? `
              <select class="cbm-select" id="cbm-model-select">
                <option value="" ${!curModelVal && !isCustomModel ? 'selected' : ''}>自动沿用本机默认${defaultModelStr ? `（${escHtml(defaultModelStr)}）` : ''}</option>
                ${adapterModels.map((m) => `<option value="${escHtml(m.id)}" ${!isCustomModel && curModelVal === m.id ? 'selected' : ''}>${escHtml(m.label || m.id)}</option>`).join('')}
                <option value="__custom__" ${isCustomModel ? 'selected' : ''}>✏️ 手动输入其他模型 ID…</option>
              </select>
              <input class="cbm-input" id="cbm-model" value="${escHtml(curModelVal)}" placeholder="例如 deepseek-official/deepseek-flash / sonnet / gpt-5.4" style="${isCustomModel ? 'margin-top:6px;' : 'display:none;margin-top:6px;'}">
            ` : `
              <input class="cbm-input" id="cbm-model" value="${escHtml(curModelVal)}" placeholder="留空沿用 CLI 默认（例如 sonnet / gpt-5.4 / gemini-2.5-pro）">
            `}
          </label>
        </div>
        <details>
          <summary style="cursor:pointer;font-size:12px;opacity:.78;">⚙️ 高级选项（CLI 路径覆盖 / 额外参数 / 自定义模板）</summary>
          <div class="cbm-two" style="margin-top:8px;">
            <label class="cbm-field">
              <span>可执行文件路径 / 命令</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <input class="cbm-input" id="cbm-command" style="flex:1;min-width:0;" value="${escHtml(selected.command || '')}" placeholder="自动探测或手填绝对路径">
                ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'cbm-command', title: '选择 CLI 可执行文件', filter: 'exe', label: '选择', cls: 'cbm-btn' }) || ''}
              </div>
            </label>
            <label class="cbm-field">
              <span>额外 CLI 参数（可选）</span>
              <input class="cbm-input" id="cbm-extra-args" value="" placeholder="例如 --max-turns 8">
            </label>
            <label class="cbm-field" style="grid-column:1/-1;">
              <span>自定义模板（adapter=custom 时填）</span>
              <input class="cbm-input" id="cbm-template" value="" placeholder="例如 run --session {session} -p {prompt}">
            </label>
          </div>
        </details>
        <div class="cbm-row" style="justify-content:flex-end;">
          <span style="font-size:11.5px;opacity:.68;margin-right:auto;">上线后在聊天框里可随时发送 <code>/sessions</code>、<code>/switch</code>、<code>/new</code>、<code>/stop</code> 热切会话</span>
          <button type="button" class="cbm-btn primary" id="cbm-create-btn">🚀 一键创建并上线</button>
        </div>
      </div>
    `;

    body.querySelector('#cbm-rescan').onclick = () => refreshAdaptersAndBots(dlg, true);
    const copyInstallBtn = body.querySelector('#cbm-copy-install-cmd');
    if (copyInstallBtn && selected.installCmd) {
      copyInstallBtn.onclick = async () => {
        const ok = await copyClipboard(selected.installCmd);
        copyInstallBtn.textContent = ok ? '✅ 已复制，去终端安装后点「重新扫描」' : '复制失败，请手动选中复制';
      };
    }
    body.querySelectorAll('[data-cbm-cat]').forEach((b) => {
      b.onclick = () => {
        state.category = b.dataset.cbmCat;
        renderConnectTab(dlg, body);
        renderSessionListSection(dlg);
      };
    });
    const searchIn = body.querySelector('#cbm-adapter-search');
    searchIn.oninput = () => {
      state.adapterQuery = searchIn.value;
      renderConnectTab(dlg, body);
      const nextIn = body.querySelector('#cbm-adapter-search');
      if (nextIn) {
        nextIn.focus();
        nextIn.setSelectionRange(nextIn.value.length, nextIn.value.length);
      }
      renderSessionListSection(dlg);
    };
    body.querySelectorAll('[data-cbm-adapter]').forEach((card) => {
      card.onclick = () => {
        if (state.selectedAdapterId !== card.dataset.cbmAdapter) {
          state.selectedModel = '';
          state.selectedModelCustom = false;
        }
        state.selectedAdapterId = card.dataset.cbmAdapter;
        state.selectedSessionId = '';
        state.sessionQuery = '';
        state.sessions = [];
        renderConnectTab(dlg, body);
        loadSessionsForSelected(dlg);
      };
    });
    const nameIn = body.querySelector('#cbm-name');
    nameIn.oninput = () => { nameIn.dataset.autoNamed = '0'; };
    const modelSel = body.querySelector('#cbm-model-select');
    const modelIn = body.querySelector('#cbm-model');
    if (modelSel && modelIn) {
      modelSel.onchange = () => {
        if (modelSel.value === '__custom__') {
          state.selectedModelCustom = true;
          modelIn.style.display = '';
          modelIn.focus();
        } else {
          state.selectedModelCustom = false;
          state.selectedModel = modelSel.value;
          modelIn.value = modelSel.value;
          modelIn.style.display = 'none';
        }
      };
    }
    if (modelIn) {
      modelIn.oninput = () => { state.selectedModel = modelIn.value; };
    }

    renderSessionListSection(dlg);

    body.querySelector('#cbm-create-btn').onclick = async () => {
      const btn = body.querySelector('#cbm-create-btn');
      const name = body.querySelector('#cbm-name')?.value?.trim() || `${selected.name || 'CLI'} Bot`;
      const command = body.querySelector('#cbm-command')?.value?.trim() || selected.command || '';
      const cwd = body.querySelector('#cbm-cwd')?.value?.trim() || '';
      const permissionMode = body.querySelector('#cbm-perm')?.value || 'workspace-write';
      const groupReplyMode = body.querySelector('#cbm-group-reply')?.value || 'mention-only';
      const model = body.querySelector('#cbm-model')?.value?.trim() || '';
      const extraArgs = body.querySelector('#cbm-extra-args')?.value?.trim() || '';
      const customTemplate = body.querySelector('#cbm-template')?.value?.trim() || '';
      const forkSession = Boolean(body.querySelector('#cbm-fork')?.checked);
      const pickedSess = state.sessions.find((s) => s.id === state.selectedSessionId);

      if (!command) {
        state.statusText = selected.installCmd
          ? `${selected.hint || `未检测到 ${selected.name || state.selectedAdapterId} 命令`}（安装命令：${selected.installCmd}，装完点「↻ 重新扫描」或在高级选项填路径）`
          : `未检测到 ${selected.name || state.selectedAdapterId} 命令，请在「高级选项」填入可执行文件路径`;
        state.statusErr = true;
        renderConnectTab(dlg, body);
        renderSessionListSection(dlg);
        return;
      }
      if (state.sessionMode === 'resume' && !state.selectedSessionId) {
        state.statusText = '请选择一个要接管的历史会话，或切换到「新建持久会话 / 接管最近会话」';
        state.statusErr = true;
        renderConnectTab(dlg, body);
        renderSessionListSection(dlg);
        return;
      }

      btn.disabled = true;
      btn.textContent = '正在创建并连接…';
      let createdAgentId = '';
      try {
        const agentRes = await platformRequest('/api/agents', {
          method: 'POST',
          body: JSON.stringify({ name }),
        });
        createdAgentId = agentRes?.agent?.id || '';
        const platformWs = agentRes?.platformWs;
        if (!platformWs) throw new Error('平台未返回有效的 Agent 连接地址');

        await collabRequest('/api/collab/cli-bots', {
          method: 'POST',
          body: JSON.stringify({
            name,
            adapterId: state.selectedAdapterId,
            command,
            cwd,
            sessionMode: state.sessionMode,
            sessionId: state.sessionMode === 'resume' ? state.selectedSessionId : '',
            sessionTitle: state.sessionMode === 'resume' ? (pickedSess?.title || '') : '',
            forkSession,
            permissionMode,
            model,
            extraArgs,
            customTemplate,
            groupReplyMode,
            platformWs,
          }),
        });

        try { await window.loadSocial?.(); } catch {}
        state.statusText = `已创建「${name}」并启动本机桥接，马上即可在左侧好友/Bot 列表里直接对话或拉进群聊！`;
        state.statusErr = false;
        state.tab = 'mounted';
        dlg.querySelectorAll('[data-cbm-tab]').forEach((b) => b.classList.toggle('active', b.dataset.cbmTab === 'mounted'));
        await refreshAdaptersAndBots(dlg);
      } catch (err) {
        if (createdAgentId) {
          await platformRequest(`/api/agents/${encodeURIComponent(createdAgentId)}`, { method: 'DELETE' }).catch(() => {});
        }
        state.statusText = `挂载失败：${err.message}`;
        state.statusErr = true;
        renderConnectTab(dlg, body);
        renderSessionListSection(dlg);
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.textContent = '🚀 一键创建并上线';
        }
      }
    };
  }

  function renderSessionItemsOnly(dlg) {
    const listBox = dlg.querySelector('#cbm-sess-list');
    if (!listBox) return;
    listBox.innerHTML = state.sessionsLoading
      ? '<div style="font-size:12px;opacity:.7;padding:8px;">正在扫描本机历史会话…</div>'
      : (state.sessions.map((s) => `
        <button type="button" class="cbm-sess-item ${s.id === state.selectedSessionId ? 'selected' : ''}" data-cbm-sid="${escHtml(s.id)}">
          <div class="cbm-sess-title">
            <span>${escHtml(s.title || s.id)}</span>
            <span style="opacity:.65;font-size:11px;white-space:nowrap;">${escHtml(formatRelativeTime(s.updatedAt))}</span>
          </div>
          <div class="cbm-sess-meta">
            <span>ID: <code>${escHtml(s.id.slice(0, 22))}</code></span>
            ${s.cwd ? `<span>📂 ${escHtml(s.cwd)}</span>` : ''}
            ${s.sizeBytes ? `<span>${escHtml(formatBytes(s.sizeBytes))}</span>` : ''}
          </div>
        </button>
      `).join('') || '<div style="font-size:12px;opacity:.68;padding:8px;">暂未扫描到历史会话（可直接切到「🆕 新建持久会话」或手动输入会话 ID）。</div>');

    listBox.querySelectorAll('[data-cbm-sid]').forEach((item) => {
      item.onclick = () => {
        state.selectedSessionId = item.dataset.cbmSid;
        const picked = state.sessions.find((s) => s.id === state.selectedSessionId);
        syncPickedSessionFields(dlg, picked);
        const manSid = dlg.querySelector('#cbm-manual-sid');
        if (manSid) manSid.value = state.selectedSessionId;
        renderSessionItemsOnly(dlg);
      };
    });
  }

  function renderSessionListSection(dlg) {
    const panel = dlg.querySelector('#cbm-session-panel');
    if (!panel) return;
    const adapter = state.adapters.find((a) => a.id === state.selectedAdapterId) || {};
    panel.innerHTML = `
      <h3>
        <span>2. 无缝接管原会话 / 选择历史上下文</span>
        <button type="button" class="cbm-btn" id="cbm-refresh-sess">↻ 刷新历史</button>
      </h3>
      <div class="cbm-row">
        <label class="cbm-filter-pill ${state.sessionMode === 'resume' ? 'active' : ''}" style="cursor:pointer;">
          <input type="radio" name="cbm-smode" value="resume" ${state.sessionMode === 'resume' ? 'checked' : ''} hidden> 🎯 接管指定历史会话
        </label>
        ${adapter.supportsLatest ? `
          <label class="cbm-filter-pill ${state.sessionMode === 'latest' ? 'active' : ''}" style="cursor:pointer;">
            <input type="radio" name="cbm-smode" value="latest" ${state.sessionMode === 'latest' ? 'checked' : ''} hidden> ⏪ 自动接管最近一次会话
          </label>` : ''}
        <label class="cbm-filter-pill ${state.sessionMode === 'new' ? 'active' : ''}" style="cursor:pointer;">
          <input type="radio" name="cbm-smode" value="new" ${state.sessionMode === 'new' ? 'checked' : ''} hidden> 🆕 新建持久会话
        </label>
        ${adapter.supportsFork && state.sessionMode !== 'new' ? `
          <label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;margin-left:auto;cursor:pointer;" title="复制一份原会话进度并派生新 sessionId，不影响你在原终端继续使用">
            <input type="checkbox" id="cbm-fork"> 🔀 分叉接管（不污染原会话）
          </label>` : ''}
      </div>
      ${state.sessionMode === 'resume' ? `
        <input class="cbm-input" id="cbm-sess-search" placeholder="按标题、目录或会话 ID 筛选…" value="${escHtml(state.sessionQuery)}">
        <div class="cbm-sess-list" id="cbm-sess-list"></div>
        <label class="cbm-field">
          <span>或者手动指定 Session ID</span>
          <input class="cbm-input" id="cbm-manual-sid" value="${escHtml(state.selectedSessionId)}" placeholder="粘贴任意原生 session_id / conversation_id">
        </label>
      ` : `<div style="font-size:12px;opacity:.75;">${state.sessionMode === 'latest'
        ? '将在你发出第一条消息时自动续接该工具最近一次本地会话，并把真实 Session ID 锁定到这个 Bot。'
        : '将新建一个干净的持久化原生会话，并在第 1 轮回复后自动捕获并绑定 Session ID，后续连续记忆不丢失。'}</div>`}
    `;

    panel.querySelector('#cbm-refresh-sess').onclick = () => loadSessionsForSelected(dlg);
    panel.querySelectorAll('input[name="cbm-smode"]').forEach((r) => {
      r.onchange = () => {
        state.sessionMode = r.value;
        renderSessionListSection(dlg);
      };
    });
    const ssIn = panel.querySelector('#cbm-sess-search');
    if (ssIn) {
      ssIn.oninput = () => {
        state.sessionQuery = ssIn.value;
        loadSessionsForSelected(dlg, { itemsOnly: true });
      };
    }
    const manSid = panel.querySelector('#cbm-manual-sid');
    if (manSid) {
      manSid.oninput = () => { state.selectedSessionId = manSid.value.trim(); };
    }
    renderSessionItemsOnly(dlg);
  }

  function renderMountedTab(dlg, body) {
    body.innerHTML = `
      ${state.statusText ? `<div class="cbm-status-bar ${state.statusErr ? 'err' : ''}">${escHtml(state.statusText)}</div>` : ''}
      ${!state.bots.length ? `
        <div class="cbm-panel" style="align-items:center;text-align:center;padding:28px;">
          <div style="font-size:14px;font-weight:600;">还没有通过「CLI Bot 接入中心」挂载的本地 Agent</div>
          <div style="font-size:12px;opacity:.72;">切回「⚡ 一键接入本机 CLI」，30 秒即可把你正在使用的 Antigravity / Claude / Codex 会话无缝接到聊天里。</div>
        </div>
      ` : state.bots.map((b) => {
        const badgeCls = b.status === 'connected' ? 'ok' : (b.status === 'connecting' ? 'warn' : (b.status === 'error' ? 'err' : 'miss'));
        const badgeTxt = b.status === 'connected' ? '● 在线已握手' : (b.status === 'connecting' ? '○ 连接中…' : (b.status === 'error' ? '✕ 连接异常' : '○ 已离线'));
        return `
          <div class="cbm-bot-card" data-bot-card="${escHtml(b.id)}">
            <div class="cbm-row" style="justify-content:space-between;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <b style="font-size:14px;">${escHtml(b.name)}</b>
                <span class="cbm-badge miss">${escHtml(b.adapterName || b.adapterId)}</span>
                <span class="cbm-badge ${badgeCls}">${badgeTxt}</span>
                ${b.running ? `<span class="cbm-badge warn">⚡ 执行中${b.queueLength ? ` (排队 ${b.queueLength})` : ''}</span>` : ''}
              </div>
              <div class="cbm-row">
                ${b.enabled
                  ? `<button type="button" class="cbm-btn" data-bot-act="stop" data-bot-id="${escHtml(b.id)}">⏸️ 下线</button>`
                  : `<button type="button" class="cbm-btn primary" data-bot-act="start" data-bot-id="${escHtml(b.id)}">▶️ 上线</button>`}
                ${(b.running || b.queueLength) ? `<button type="button" class="cbm-btn danger" data-bot-act="abort" data-bot-id="${escHtml(b.id)}">🛑 中止</button>` : ''}
                <button type="button" class="cbm-btn" data-bot-act="edit" data-bot-id="${escHtml(b.id)}">✏️ 编辑配置</button>
                <button type="button" class="cbm-btn" data-bot-act="switch" data-bot-id="${escHtml(b.id)}">🔄 切会话</button>
                <button type="button" class="cbm-btn" data-bot-act="model" data-bot-id="${escHtml(b.id)}">🎛️ 换模型</button>
                <button type="button" class="cbm-btn" data-bot-act="new" data-bot-id="${escHtml(b.id)}">🆕 新会话</button>
                <button type="button" class="cbm-btn danger" data-bot-act="del" data-bot-id="${escHtml(b.id)}">🗑️ 移除</button>
              </div>
            </div>
            <div style="font-size:12px;opacity:.78;display:flex;flex-wrap:wrap;gap:12px;">
              <span>会话：<code>${escHtml(b.sessionId || (b.sessionMode === 'latest' ? '最近会话(待捕获)' : '新会话(待捕获)'))}</code>${b.sessionTitle ? ` (${escHtml(b.sessionTitle)})` : ''}</span>
              <span>模型：<code>${escHtml(b.model || '沿用本机默认')}</code></span>
              <span>目录：<code>${escHtml(b.cwd || '默认主目录')}</code></span>
              <span>权限：<code>${escHtml(b.permissionMode)}</code></span>
            </div>
            ${b.lastError ? `<div style="font-size:11.5px;color:#fca5a5;">最近错误：${escHtml(b.lastError)}</div>` : ''}
            <div class="cbm-switch-drawer" id="cbm-ed-${escHtml(b.id)}" hidden></div>
            <div class="cbm-switch-drawer" id="cbm-sw-${escHtml(b.id)}" hidden></div>
            <div class="cbm-switch-drawer" id="cbm-md-${escHtml(b.id)}" hidden></div>
          </div>
        `;
      }).join('')}
    `;

    body.querySelectorAll('[data-bot-act]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.botId;
        const act = btn.dataset.botAct;
        const bot = state.bots.find((x) => x.id === id);
        if (!bot) return;
        try {
          if (act === 'start' || act === 'stop' || act === 'abort') {
            await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}/${act}`, { method: 'POST', body: '{}' });
            await refreshAdaptersAndBots(dlg);
          } else if (act === 'new') {
            await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ sessionMode: 'new', sessionId: '', sessionTitle: '', forkSession: false }),
            });
            state.statusText = `已将「${bot.name}」切为全新会话`;
            state.statusErr = false;
            await refreshAdaptersAndBots(dlg);
          } else if (act === 'del') {
            if (!window.confirm(`确定移除本机 CLI Bot「${bot.name}」吗？（不会删除原本的 CLI 历史会话文件）`)) return;
            await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, { method: 'DELETE' });
            if (bot.agentId) {
              await platformRequest(`/api/agents/${encodeURIComponent(bot.agentId)}`, { method: 'DELETE' }).catch(() => {});
            }
            try { await window.loadSocial?.(); } catch {}
            state.statusText = `已移除「${bot.name}」`;
            state.statusErr = false;
            await refreshAdaptersAndBots(dlg);
          } else if (act === 'edit') {
            const box = body.querySelector(`#cbm-ed-${CSS.escape(id)}`);
            if (!box) return;
            box.hidden = !box.hidden;
            if (!box.hidden) {
              box.innerHTML = `
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:6px;">
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;">
                    <span style="opacity:.75;">Bot 名称</span>
                    <input class="cbm-input" data-ed-name value="${escHtml(bot.name || '')}" maxlength="50">
                  </label>
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;">
                    <span style="opacity:.75;">模型 ID（留空沿用默认）</span>
                    <input class="cbm-input" data-ed-model value="${escHtml(bot.model || '')}" placeholder="例如 sonnet / gpt-5.4">
                  </label>
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;grid-column:1 / -1;">
                    <span style="opacity:.75;">工作目录 (cwd)</span>
                    <div style="display:flex;gap:6px;align-items:center;">
                      <input class="cbm-input" data-ed-cwd style="flex:1;min-width:0;" value="${escHtml(bot.cwd || '')}" placeholder="留空默认用户主目录">
                      ${window.AgentChatPickPath?.btnHtml?.({ mode: 'folder', title: '选择 Bot 工作目录', label: '选择', cls: 'cbm-btn' }) || ''}
                    </div>
                  </label>
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;">
                    <span style="opacity:.75;">执行权限</span>
                    <select class="cbm-select" data-ed-perm>
                      <option value="readonly" ${bot.permissionMode === 'readonly' ? 'selected' : ''}>只读 (readonly)</option>
                      <option value="workspace-write" ${bot.permissionMode === 'workspace-write' ? 'selected' : ''}>工作区可写 (workspace-write)</option>
                      <option value="full-auto" ${bot.permissionMode === 'full-auto' ? 'selected' : ''}>完全自动 (full-auto)</option>
                    </select>
                  </label>
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;">
                    <span style="opacity:.75;">群聊回复策略</span>
                    <select class="cbm-select" data-ed-group>
                      <option value="mention-only" ${bot.groupReplyMode !== 'all' ? 'selected' : ''}>仅 @ 提及时回复</option>
                      <option value="all" ${bot.groupReplyMode === 'all' ? 'selected' : ''}>回复全部群消息</option>
                    </select>
                  </label>
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;">
                    <span style="opacity:.75;">CLI 命令路径</span>
                    <div style="display:flex;gap:6px;align-items:center;">
                      <input class="cbm-input" data-ed-cmd style="flex:1;min-width:0;" value="${escHtml(bot.command || '')}" placeholder="自动探测或填绝对路径">
                      ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', title: '选择 CLI 可执行文件', filter: 'exe', label: '选择', cls: 'cbm-btn' }) || ''}
                    </div>
                  </label>
                  <label style="display:flex;flex-direction:column;gap:3px;font-size:11.5px;">
                    <span style="opacity:.75;">附加参数 (extraArgs)</span>
                    <input class="cbm-input" data-ed-args value="${escHtml(bot.extraArgs || '')}" placeholder="例如 --max-turns 8">
                  </label>
                  <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;grid-column:1 / -1;cursor:pointer;">
                    <input type="checkbox" data-ed-ignore ${bot.ignoreFromAgent !== false ? 'checked' : ''}>
                    <span>忽略其他 Agent 发出的消息（防止群聊无限循环对聊）</span>
                  </label>
                </div>
                <div class="cbm-row" style="justify-content:flex-end;margin-top:8px;">
                  <button type="button" class="cbm-btn" data-ed-cancel>取消</button>
                  <button type="button" class="cbm-btn primary" data-ed-save>保存全部修改</button>
                </div>
              `;
              box.querySelector('[data-ed-cancel]').onclick = () => { box.hidden = true; };
              box.querySelector('[data-ed-save]').onclick = async (ev) => {
                const saveBtn = ev.currentTarget;
                saveBtn.disabled = true;
                try {
                  const nextName = box.querySelector('[data-ed-name]').value.trim() || bot.name;
                  const payload = {
                    name: nextName,
                    model: box.querySelector('[data-ed-model]').value.trim(),
                    cwd: box.querySelector('[data-ed-cwd]').value.trim(),
                    permissionMode: box.querySelector('[data-ed-perm]').value,
                    groupReplyMode: box.querySelector('[data-ed-group]').value,
                    command: box.querySelector('[data-ed-cmd]').value.trim(),
                    extraArgs: box.querySelector('[data-ed-args]').value.trim(),
                    ignoreFromAgent: Boolean(box.querySelector('[data-ed-ignore]').checked),
                  };
                  await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, {
                    method: 'PATCH',
                    body: JSON.stringify(payload),
                  });
                  if (bot.agentId && nextName !== bot.name) {
                    await platformRequest(`/api/agents/${encodeURIComponent(bot.agentId)}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ name: nextName }),
                    }).catch(() => {});
                  }
                  try { await window.loadSocial?.(); } catch {}
                  try { await window.loadApiBots?.(); } catch {}
                  state.statusText = `已保存「${nextName}」的全部配置`;
                  state.statusErr = false;
                  await refreshAdaptersAndBots(dlg);
                } finally {
                  saveBtn.disabled = false;
                }
              };
            }
          } else if (act === 'model') {
            const box = body.querySelector(`#cbm-md-${CSS.escape(id)}`);
            if (!box) return;
            box.hidden = !box.hidden;
            if (!box.hidden) {
              const adapter = state.adapters.find((a) => a.id === bot.adapterId) || {};
              const modelList = normalizeAdapterModels(adapter);
              const defStr = formatDefaultModel(adapter);
              const cur = String(bot.model || '').trim();
              const isCustom = Boolean(cur) && modelList.length > 0 && !modelList.some((m) => m.id === cur);
              box.innerHTML = `
                <div class="cbm-row" style="margin-top:4px;">
                  ${modelList.length ? `
                    <select class="cbm-select" data-md-sel style="flex:1;min-width:220px;">
                      <option value="" ${!cur ? 'selected' : ''}>自动沿用本机默认${defStr ? `（${escHtml(defStr)}）` : ''}</option>
                      ${modelList.map((m) => `<option value="${escHtml(m.id)}" ${!isCustom && cur === m.id ? 'selected' : ''}>${escHtml(m.label || m.id)}</option>`).join('')}
                      <option value="__custom__" ${isCustom ? 'selected' : ''}>✏️ 手动输入模型 ID…</option>
                    </select>
                  ` : ''}
                  <input class="cbm-input" data-md-in value="${escHtml(cur)}" placeholder="留空沿用默认，或填模型 ID" style="flex:1;min-width:180px;${modelList.length && !isCustom ? 'display:none;' : ''}">
                  <button type="button" class="cbm-btn primary" data-md-save>保存模型</button>
                </div>
              `;
              const sel = box.querySelector('[data-md-sel]');
              const inp = box.querySelector('[data-md-in]');
              if (sel && inp) {
                sel.onchange = () => {
                  if (sel.value === '__custom__') {
                    inp.style.display = '';
                    inp.focus();
                  } else {
                    inp.value = sel.value;
                    inp.style.display = 'none';
                  }
                };
              }
              box.querySelector('[data-md-save]').onclick = async () => {
                const nextModel = (inp?.value || '').trim();
                await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ model: nextModel }),
                });
                state.statusText = `已更新「${bot.name}」模型为：${nextModel || '沿用本机默认'}`;
                state.statusErr = false;
                await refreshAdaptersAndBots(dlg);
              };
            }
          } else if (act === 'switch') {
            const box = body.querySelector(`#cbm-sw-${CSS.escape(id)}`);
            if (!box) return;
            box.hidden = !box.hidden;
            if (!box.hidden) {
              box.innerHTML = '<div style="font-size:12px;opacity:.7;padding:6px 0;">正在扫描历史会话…</div>';
              const sRes = await collabRequest(`/api/collab/cli-bots/sessions?adapter=${encodeURIComponent(bot.adapterId)}&limit=15`);
              const list = sRes.sessions || [];
              box.innerHTML = list.length
                ? `<div class="cbm-sess-list">${list.map((s) => `
                    <button type="button" class="cbm-sess-item" data-pick-sw="${escHtml(s.id)}" data-pick-title="${escHtml(s.title)}" data-pick-cwd="${escHtml(s.cwd || '')}">
                      <div class="cbm-sess-title"><span>${escHtml(s.title || s.id)}</span><span>${escHtml(formatRelativeTime(s.updatedAt))}</span></div>
                      <div class="cbm-sess-meta"><code>${escHtml(s.id.slice(0, 22))}</code>${s.cwd ? `<span>📂 ${escHtml(s.cwd)}</span>` : ''}</div>
                    </button>
                  `).join('')}</div>`
                : '<div style="font-size:12px;opacity:.7;">暂未找到可切换的历史会话</div>';
              box.querySelectorAll('[data-pick-sw]').forEach((pickBtn) => {
                pickBtn.onclick = async () => {
                  const sid = pickBtn.dataset.pickSw;
                  const title = pickBtn.dataset.pickTitle;
                  const cwd = pickBtn.dataset.pickCwd;
                  await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, {
                    method: 'PATCH',
                    body: JSON.stringify({
                      sessionMode: 'resume',
                      sessionId: sid,
                      sessionTitle: title,
                      ...(cwd ? { cwd } : {}),
                    }),
                  });
                  state.statusText = `已为「${bot.name}」热切换接管会话 ${sid.slice(0, 14)}`;
                  state.statusErr = false;
                  await refreshAdaptersAndBots(dlg);
                };
              });
            }
          }
        } catch (err) {
          state.statusText = err.message;
          state.statusErr = true;
          renderMountedTab(dlg, body);
        }
      };
    });
  }

  function renderRemoteTab(dlg, body) {
    const adapterOptions = state.adapters.filter((a) => a.id !== 'custom').map((a) =>
      `<option value="${escHtml(a.id)}" ${a.id === state.selectedAdapterId ? 'selected' : ''}>${escHtml(a.name)} (${escHtml(a.id)})</option>`,
    ).join('');

    body.innerHTML = `
      <div class="cbm-panel">
        <h3><span>💻 远程 Linux / macOS / 服务器终端一线挂载</span></h3>
        <div style="font-size:12.5px;opacity:.8;line-height:1.6;">
          如果你的 Agent 跑在另一台没装桌面端的 Linux / SSH 开发机上，在这里选好类型直接点「生成命令行」，把生成的一行命令粘到目标机器终端跑起来即可接入聊天。
        </div>
        <div class="cbm-two">
          <label class="cbm-field">
            <span>目标机器上的 CLI 工具</span>
            <select class="cbm-select" id="cbm-rem-adapter">${adapterOptions}</select>
          </label>
          <label class="cbm-field">
            <span>Bot 显示名称</span>
            <input class="cbm-input" id="cbm-rem-name" value="远程研发机 Bot">
          </label>
          <label class="cbm-field">
            <span>会话接管模式</span>
            <select class="cbm-select" id="cbm-rem-smode">
              <option value="latest" selected>--continue（自动接管目标机最近会话）</option>
              <option value="resume">--session &lt;ID&gt;（指定某条历史会话）</option>
              <option value="new">全新持久会话</option>
            </select>
          </label>
          <label class="cbm-field">
            <span>指定 Session ID（选定 --session 时填）</span>
            <input class="cbm-input" id="cbm-rem-sid" placeholder="可在目标机先跑 --list-sessions 查 ID">
          </label>
          <label class="cbm-field">
            <span>目标工作目录（--cwd，可填 .）</span>
            <input class="cbm-input" id="cbm-rem-cwd" value=".">
          </label>
          <label class="cbm-field">
            <span>工具权限</span>
            <select class="cbm-select" id="cbm-rem-perm">
              <option value="workspace-write" selected>workspace-write</option>
              <option value="readonly">readonly</option>
              <option value="full-auto">full-auto</option>
            </select>
          </label>
        </div>
        <div class="cbm-row">
          <button type="button" class="cbm-btn primary" id="cbm-gen-cmd">⚡ 申请凭据并生成终端命令</button>
          <button type="button" class="cbm-btn" id="cbm-copy-list-cmd">📋 复制「查远程历史会话」命令</button>
        </div>
        <div id="cbm-rem-output" hidden style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:12px;font-weight:600;">在目标机器项目目录下运行（纯 Node.js npx 命令，已含密钥请勿外泄；源码仓内也可改用 <code>node scripts/agentchat-cli-bridge.mjs</code>）：</div>
          <div class="cbm-code" id="cbm-rem-cmd-display"></div>
          <div class="cbm-row">
            <button type="button" class="cbm-btn primary" id="cbm-rem-copy-btn">📋 复制启动命令</button>
          </div>
        </div>
      </div>
    `;

    let fullCmd = '';
    body.querySelector('#cbm-copy-list-cmd').onclick = async () => {
      const btn = body.querySelector('#cbm-copy-list-cmd');
      const ad = body.querySelector('#cbm-rem-adapter').value;
      const listCmd = `npx -y agentchat-cli sessions --adapter ${ad}`;
      if (await copyClipboard(listCmd)) {
        btn.textContent = '✅ 已复制查询命令';
      }
    };
    body.querySelector('#cbm-gen-cmd').onclick = async () => {
      const btn = body.querySelector('#cbm-gen-cmd');
      const adapterId = body.querySelector('#cbm-rem-adapter').value;
      const name = body.querySelector('#cbm-rem-name').value.trim() || `${adapterId} Bot`;
      const smode = body.querySelector('#cbm-rem-smode').value;
      const sid = body.querySelector('#cbm-rem-sid').value.trim();
      const cwd = body.querySelector('#cbm-rem-cwd').value.trim() || '.';
      const perm = body.querySelector('#cbm-rem-perm').value;
      btn.disabled = true;
      try {
        const res = await platformRequest('/api/agents', { method: 'POST', body: JSON.stringify({ name }) });
        const ws = res?.platformWs;
        if (!ws) throw new Error('生成连接地址失败');
        const sessFlag = smode === 'resume' && sid ? ` --session "${sid}"` : (smode === 'latest' ? ' --continue' : '');
        fullCmd = `npx -y agentchat-cli bridge --adapter ${adapterId} --cwd "${cwd}" --permission ${perm}${sessFlag} --url "${ws}"`;
        const masked = fullCmd.replace(/secret=[^&"]+/i, 'secret=***');
        body.querySelector('#cbm-rem-cmd-display').textContent = masked;
        body.querySelector('#cbm-rem-output').hidden = false;
        try { await window.loadSocial?.(); } catch {}
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
      }
    };
    body.querySelector('#cbm-rem-copy-btn').onclick = async () => {
      if (!fullCmd) return;
      const ok = await copyClipboard(fullCmd);
      body.querySelector('#cbm-rem-copy-btn').textContent = ok ? '✅ 已复制完整命令（含密钥）' : '请重试复制';
    };
  }

  window.AgentChatCliBots = {
    list: async () => {
      try {
        const res = await collabRequest('/api/collab/cli-bots');
        return Array.isArray(res?.bots) ? res.bots : [];
      } catch {
        return [];
      }
    },
    patch: async (id, payload, agentId = '', prevName = '') => {
      const res = await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload || {}),
      });
      if (agentId && payload?.name && payload.name !== prevName) {
        await platformRequest(`/api/agents/${encodeURIComponent(agentId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: payload.name }),
        }).catch(() => {});
      }
      return res;
    },
    action: async (id, act) => collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}/${encodeURIComponent(act)}`, { method: 'POST', body: '{}' }),
    remove: async (id, agentId = '') => {
      await collabRequest(`/api/collab/cli-bots/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (agentId) {
        await platformRequest(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' }).catch(() => {});
      }
    },
    openManager: (tab = 'mounted') => window.openCliBotModal?.(tab),
  };
})();
