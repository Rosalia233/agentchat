/* AgentChat 集成式多 Agent 协作室前端（collab-studio.js）
 * 独立主入口，对接 /api/collab/*（本机配对模式下自动回环直连 127.0.0.1:3322，支持本机 CLI 与 API Bot 混编）
 */
(() => {
  'use strict';
  if (window.__agentChatCollabStudioLoaded) return;
  window.__agentChatCollabStudioLoaded = true;

  const $ = (s, r) => (r || document).querySelector(s);
  // 统一同步 #collab-prompt 高度：空值立即回缩；有内容按 scrollHeight 限高 36~140px。
  // 所有程序化修改 ta.value 的位置都必须调用，避免高度卡在 140px 不回缩。
  function syncPromptHeight(ta) {
    if (!ta) return;
    if (!ta.value) { ta.style.height = ''; return; }
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(140, Math.max(36, ta.scrollHeight))}px`;
  }


  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  const COLLAB_MODE_LABELS = {
    orchestrated: '分工汇总',
    'parallel-synth': '多视角汇总',
    pipeline: '依次接力',
    debate: '讨论定稿',
  };

  function collabModeLabel(mode) {
    const k = String(mode || 'orchestrated').trim();
    return COLLAB_MODE_LABELS[k] || k || '分工汇总';
  }

  function parseDailyRunLimit(val, fallback = 10) {
    if (val === undefined || val === null || String(val).trim() === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(0, Math.min(500, Math.round(n))) : fallback;
  }

  function formatDailyRunLimit(val, fallback = 10) {
    const n = parseDailyRunLimit(val, fallback);
    return n === 0 ? '不限' : `${n} 轮`;
  }

  function formatMemberEnvText(env) {
    if (!env) return '';
    if (typeof env === 'string') return env;
    if (typeof env === 'object') {
      return Object.entries(env)
        .filter(([k]) => String(k || '').trim())
        .map(([k, v]) => `${k}=${v == null ? '' : v}`)
        .join('\n');
    }
    return '';
  }

  function parseMemberEnvLines(text) {
    const out = {};
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) out[k] = v;
    }
    return out;
  }

  function renderSimpleMarkdown(md) {
    let text = String(md || '');
    const codeBlocks = [];
    text = text.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code class="lang-${esc(lang)}">${esc(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000CB${idx}\u0000`;
    });
    const fmtInline = (raw) => {
      let out = esc(raw);
      out = out.replace(/`([^`]+)`/g, '<code class="collab-md-code">$1</code>');
      out = out.replace(/\*\*([^*]+)\*\*/g, '<strong class="collab-md-strong">$1</strong>');
      out = out.replace(/[\[\uFF3B\u3010]\s*(实测|推算|未做)\s*[\]\uFF3D\u3011]/g, (_m, tag) => {
        const cls = tag === '实测' ? 'is-verified' : (tag === '推算' ? 'is-inferred' : 'is-not-done');
        return `<span class="collab-ev-pill ${cls}"><i></i>${tag}</span>`;
      });
      return out;
    };
    const lines = text.split(/\r?\n/);
    const outChunks = [];
    let toolBuf = [];
    let quoteBuf = [];
    const flushTools = () => {
      if (!toolBuf.length) return;
      outChunks.push(
        `<details class="collab-tool-trace"><summary>⚡ 本地工具执行（${toolBuf.length} 步）</summary><div class="collab-tool-trace-list">${toolBuf.map((t) => `<div>• ${esc(t)}</div>`).join('')}</div></details>`
      );
      toolBuf = [];
    };
    const flushQuote = () => {
      if (!quoteBuf.length) return;
      outChunks.push(
        `<blockquote class="collab-md-quote">${quoteBuf.map((q) => (q.trim() ? `<div>${fmtInline(q)}</div>` : '<div class="collab-md-gap"></div>')).join('')}</blockquote>`
      );
      quoteBuf = [];
    };
    for (const line of lines) {
      const toolMatch = line.match(/^>\s*🔧\s*`([^`]+)`\s*$/);
      if (toolMatch) {
        flushQuote();
        toolBuf.push(toolMatch[1]);
        continue;
      }
      if (toolBuf.length && !line.trim()) continue;
      flushTools();

      const quoteMatch = line.match(/^>\s?(.*)$/);
      if (quoteMatch) {
        quoteBuf.push(quoteMatch[1]);
        continue;
      }
      flushQuote();

      const cbMatch = line.match(/^\u0000CB(\d+)\u0000$/);
      if (cbMatch) {
        outChunks.push(codeBlocks[Number(cbMatch[1])]);
        continue;
      }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        outChunks.push('<hr class="collab-md-hr">');
        continue;
      }
      const h3 = line.match(/^###\s+(.+)$/);
      if (h3) { outChunks.push(`<h3 class="collab-md-h3">${fmtInline(h3[1])}</h3>`); continue; }
      const h2 = line.match(/^##\s+(.+)$/);
      if (h2) { outChunks.push(`<h2 class="collab-md-h2">${fmtInline(h2[1])}</h2>`); continue; }
      const h1 = line.match(/^#\s+(.+)$/);
      if (h1) { outChunks.push(`<h1 class="collab-md-h1">${fmtInline(h1[1])}</h1>`); continue; }

      const ulMatch = line.match(/^(\s*)[-*•]\s+(.+)$/);
      if (ulMatch) {
        const isSub = ulMatch[1].length >= 2;
        outChunks.push(`<div class="collab-md-li${isSub ? ' is-sub' : ''}"><span class="collab-md-dot">•</span><span>${fmtInline(ulMatch[2])}</span></div>`);
        continue;
      }
      const olMatch = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
      if (olMatch) {
        const isSub = olMatch[1].length >= 2;
        outChunks.push(`<div class="collab-md-ol${isSub ? ' is-sub' : ''}"><span class="collab-md-num">${esc(olMatch[2])}.</span><span>${fmtInline(olMatch[3])}</span></div>`);
        continue;
      }
      outChunks.push(line.trim() ? `<div class="collab-md-p">${fmtInline(line)}</div>` : '<div class="collab-md-gap"></div>');
    }
    flushTools();
    flushQuote();
    return outChunks.join('').replace(/\u0000CB(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)] || '');
  }

  function consumeLocalBridgeHash() {
    try {
      const m = String(window.location.hash || '').match(/^#local-bridge=([a-f0-9]{64})$/i);
      if (!m) return false;
      const token = m[1].toLowerCase();
      let prev = {};
      try {
        prev = JSON.parse(localStorage.getItem('agent-chat-local-bots-v1') || '{}') || {};
      } catch {}
      localStorage.setItem('agent-chat-local-bots-v1', JSON.stringify({
        ...prev,
        enabled: true,
        token,
        baseUrl: 'http://127.0.0.1:3323',
      }));
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      }
      return true;
    } catch {
      return false;
    }
  }
  consumeLocalBridgeHash();

  function readLocalBinding() {
    consumeLocalBridgeHash();
    try {
      const raw = localStorage.getItem('agent-chat-local-bots-v1') || sessionStorage.getItem('agent-chat-local-bots-s') || '';
      const v = raw ? JSON.parse(raw) : null;
      if (v && v.enabled !== false && v.token) return v;
    } catch {}
    return null;
  }

  function authHeaderFor(useLocalBridge) {
    if (useLocalBridge) {
      const b = readLocalBinding();
      if (b?.token) return { authorization: 'Bearer ' + b.token };
    }
    const plat = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    return plat ? { authorization: 'Bearer ' + plat } : {};
  }

  const isStandaloneBridge = (b) => Boolean(b && (b.standalone || /:3323(?:\/|$)/.test(String(b.baseUrl || ''))));

  async function ensureDesktopCollabBridge({ force = false } = {}) {
    if (!force && studio.desktopBridge?.baseUrl && studio.desktopBridge?.token) {
      if (isStandaloneBridge(studio.desktopBridge) || (Date.now() - (studio.desktopBridgeProbedAt || 0)) < 4000) {
        return studio.desktopBridge;
      }
    }
    if (!force && studio._desktopBridgePending) return studio._desktopBridgePending;
    const probe = (async () => {
      try {
        const fn = window.AgentChatDesktop?.collabBridge;
        if (typeof fn === 'function') {
          const res = await fn();
          studio.desktopBridgeProbedAt = Date.now();
          if (res && res.ok && res.baseUrl && res.token) {
            const nextBase = String(res.baseUrl).replace(/\/+$/, '');
            const nextStandalone = Boolean(res.standalone || /:3323(?:\/|$)/.test(nextBase));
            studio.desktopBridge = { baseUrl: nextBase, token: res.token, standalone: nextStandalone };
            if (nextStandalone && studio.activeEngine?.isDesktopCollab && String(studio.activeEngine.base || '').includes(':3320') && !studio.forceEngineBase) {
              studio.activeEngine = null;
            }
            return studio.desktopBridge;
          }
        }
      } catch {
        studio.desktopBridgeProbedAt = Date.now();
      }
      if (force) studio.desktopBridge = null;
      return studio.desktopBridge || null;
    })();
    studio._desktopBridgePending = probe;
    try {
      return await probe;
    } finally {
      if (studio._desktopBridgePending === probe) studio._desktopBridgePending = null;
    }
  }

  function engineLabelFor(target) {
    const base = String(target?.base || '');
    if (base.includes(':3323')) return '3323 独立协作引擎';
    if (base.includes(':3322')) return '3322 本地网关';
    if (target?.isDesktopCollab || base.includes(':3320')) return '3320 桌面内置';
    if (!base) {
      return isPrivateOrLoopbackHost(window.location?.hostname) ? '本机服务器' : '自建服务器';
    }
    return base.replace(/^https?:\/\//, '');
  }

  function enginePortTag(target) {
    const base = String(target?.base || '');
    if (base.includes(':3323')) return '3323';
    if (base.includes(':3322')) return '3322';
    if (target?.isDesktopCollab || base.includes(':3320')) return '3320';
    const m = base.match(/:(\d+)$/);
    return m ? m[1] : '';
  }

  function renderEnginePill(disconnected = false) {
    const pill = $('#collab-engine-pill');
    if (!pill) return;
    if (!studio.activeEngine) {
      pill.textContent = disconnected ? '离线' : '';
      pill.hidden = !disconnected;
      pill.classList.toggle('is-warn', Boolean(disconnected));
      pill.title = disconnected ? '协作引擎未连接' : '';
      return;
    }
    const portTag = enginePortTag(studio.activeEngine);
    pill.hidden = false;
    pill.classList.toggle('is-warn', Boolean(disconnected));
    pill.textContent = disconnected
      ? `⚠️ ${portTag ? portTag + ' ' : ''}已断开`
      : `● ${portTag || '在线'}`;
    pill.title = disconnected
      ? `${studio.activeEngine.label}（连接已断开）`
      : `运行正常 · ${studio.activeEngine.label}`;
  }

  async function detectStandalonePortMismatch() {
    if (studio.portMismatchDismissed) return;
    if (readLocalBinding()) return;
    const base = String(studio.activeEngine?.base || '');
    if (!base.includes(':3320')) return;
    try {
      const resp = await fetch('http://127.0.0.1:3323/api/collab-health', {
        method: 'GET',
        targetAddressSpace: 'loopback',
        credentials: 'omit',
        signal: AbortSignal.timeout(600),
      });
      if (!resp.ok) return;
      const info = await resp.json().catch(() => null);
      if (!info || info.ok !== true || info.service !== 'AgentChat-CollabStandalone') return;
      const fresh = await ensureDesktopCollabBridge({ force: true }).catch(() => null);
      if (fresh?.baseUrl && /:3323(?:\/|$)/.test(fresh.baseUrl)) {
        const curBanner = $('#collab-bridge-banner');
        if (curBanner) curBanner.hidden = true;
        studio.activeEngine = null;
        studio.rooms = [];
        studio.groups = [];
        studio.currentRoom = null;
        await loadInitialData();
        showToast('检测到 3323 独立协作引擎已上线，已自动切换', 'ok');
        return;
      }
      const banner = $('#collab-bridge-banner');
      if (!banner) return;
      banner.hidden = false;
      banner.innerHTML = `
        <span>⚠️ 当前连的是 <b>3320 桌面内置旧目录</b>，检测到本机 <b>3323 独立协作引擎</b> 正在运行（最新协作室记录在 3323）。</span>
        <span style="display:inline-flex;gap:6px;margin-left:8px;">
          <button type="button" class="collab-btn sm primary" id="cb-bind-3323">🔑 绑定切换到 3323</button>
          <button type="button" class="collab-btn sm" id="cb-dismiss-3323">忽略</button>
        </span>
      `;
      const bindBtn = $('#cb-bind-3323', banner);
      if (bindBtn) {
        bindBtn.onclick = async () => {
          const tok = await openCollabInputModal({
            title: '🔑 绑定切换到 3323 独立协作引擎',
            description: '请粘贴 64 位本地协作令牌（可在协作引擎数据目录下的 .collab-local-token 文件中查看）：',
            placeholder: '64 位十六进制令牌',
            confirmText: '绑定并切换',
          });
          const clean = String(tok || '').trim();
          if (!/^[a-f0-9]{64}$/i.test(clean)) {
            if (clean) showToast('令牌格式无效：需要 64 位十六进制字符', 'error');
            return;
          }
          localStorage.setItem('agent-chat-local-bots-v1', JSON.stringify({
            enabled: true,
            token: clean.toLowerCase(),
            baseUrl: 'http://127.0.0.1:3323',
          }));
          banner.hidden = true;
          studio.activeEngine = null;
          studio.rooms = [];
          studio.groups = [];
          studio.currentRoom = null;
          await loadInitialData();
          showToast('已切换到 3323 独立协作引擎', 'ok');
        };
      }
      const disBtn = $('#cb-dismiss-3323', banner);
      if (disBtn) {
        disBtn.onclick = () => {
          studio.portMismatchDismissed = true;
          banner.hidden = true;
        };
      }
    } catch { /* 3323 not running */ }
  }

  function showPinnedDisconnectBanner(errMsg) {
    const banner = $('#collab-bridge-banner');
    renderEnginePill(true);
    if (!banner || !studio.activeEngine) return;
    banner.hidden = false;
    banner.innerHTML = `
      <span>⚠️ 已断开与「<b>${esc(studio.activeEngine.label)}</b>」的连接（${esc(errMsg || '网络不可达')}），为防止数据错乱未自动切换其他引擎。</span>
      <span style="display:inline-flex;gap:6px;margin-left:8px;">
        <button type="button" class="collab-btn sm primary" id="cb-reconnect-engine">↻ 重连当前引擎</button>
        <button type="button" class="collab-btn sm" id="cb-switch-engine">手动切换其他引擎</button>
      </span>
    `;
    const reBtn = $('#cb-reconnect-engine', banner);
    if (reBtn) {
      reBtn.onclick = async () => {
        const mySeq = (studio.reconnectSeq = (studio.reconnectSeq || 0) + 1);
        reBtn.disabled = true;
        reBtn.textContent = '重连中…';
        try {
          if (studio.activeEngine?.isDesktopCollab) {
            studio.desktopBridge = undefined;
            const fresh = await ensureDesktopCollabBridge();
            if (mySeq !== studio.reconnectSeq) return;
            if (fresh?.baseUrl && fresh?.token) {
              studio.activeEngine = {
                ...studio.activeEngine,
                base: fresh.baseUrl,
                bridgeToken: fresh.token,
              };
            }
          }
          if (mySeq !== studio.reconnectSeq) return;
          await loadInitialData();
        } finally {
          if (mySeq === studio.reconnectSeq) {
            reBtn.disabled = false;
            reBtn.textContent = '↻ 重连当前引擎';
          }
        }
      };
    }
    const swBtn = $('#cb-switch-engine', banner);
    if (swBtn) {
      swBtn.onclick = async () => {
        studio.activeEngine = null;
        studio.rooms = [];
        studio.currentRoom = null;
        await loadInitialData();
      };
    }
  }

  function isPrivateOrLoopbackHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    return h === '127.0.0.1'
      || h === 'localhost'
      || h === '::1'
      || h === '[::1]'
      || /^192\.168\./.test(h)
      || /^10\./.test(h)
      || /^172\.(?:1[6-9]|2\d|3[01])\./.test(h);
  }

  function isOfficialCloudHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'agent-chat.top' || h === 'www.agent-chat.top' || h === 'bot.agent-chat.top';
  }

  function baseCandidates() {
    const out = [];
    const seen = new Set();
    if (studio.desktopBridge?.baseUrl && studio.desktopBridge?.token) {
      const db = studio.desktopBridge.baseUrl;
      seen.add(db);
      out.push({ base: db, isLocalBridge: false, isDesktopCollab: true, bridgeToken: studio.desktopBridge.token });
    }
    const b = readLocalBinding();
    if (b) {
      if (!seen.has('http://127.0.0.1:3323')) {
        out.push({ base: 'http://127.0.0.1:3323', isLocalBridge: true, isDesktopCollab: false, bridgeToken: '' });
        seen.add('http://127.0.0.1:3323');
      }
      if (b.remoteBase) {
        const rb = String(b.remoteBase).replace(/\/+$/, '');
        if (rb && !/:3322(?:\/|$)/.test(rb) && !seen.has(rb)) {
          seen.add(rb);
          out.push({ base: rb, isLocalBridge: true, isDesktopCollab: false, bridgeToken: '' });
        }
      }
    }
    const canUseSameOrigin = Boolean(
      window.location?.protocol?.startsWith('http')
      && !isOfficialCloudHost(window.location?.hostname),
    );
    const hasPlatformToken = Boolean(localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token'));
    if (canUseSameOrigin && hasPlatformToken && (!studio.desktopBridge || studio.desktopBridge.baseUrl === window.location.origin)) {
      seen.add('');
      out.push({ base: '', isLocalBridge: false, isDesktopCollab: false, bridgeToken: '' });
    }
    if (canUseSameOrigin && !seen.has('')) {
      seen.add('');
      out.push({ base: '', isLocalBridge: false, isDesktopCollab: false, bridgeToken: '' });
    }
    if (studio.activeEngine && !String(studio.activeEngine.base || '').includes(':3322') && studio.rooms.length && !studio.forceEngineBase) {
      const activeIsLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(studio.activeEngine.base || ''));
      const hasLoopbackCandidate = out.some((c) => /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(c.base || '')));
      if (activeIsLoopback || !hasLoopbackCandidate) {
        const pinned = out.find((c) => c.base === studio.activeEngine.base && c.isDesktopCollab === studio.activeEngine.isDesktopCollab);
        return pinned ? [pinned] : [studio.activeEngine];
      }
    }
    return out;
  }

  async function probeEngineAlive(base) {
    if (!String(base || '').includes(':3323')) return false;
    try {
      const resp = await fetch('http://127.0.0.1:3323/api/collab-health', {
        method: 'GET',
        targetAddressSpace: 'loopback',
        credentials: 'omit',
        signal: AbortSignal.timeout(1500),
      });
      return Boolean(resp.ok);
    } catch {
      return false;
    }
  }

  async function collabFetch(path, options = {}) {
    await ensureDesktopCollabBridge();
    const { silentDisconnect = false, timeoutMs: _ignoredTimeoutMs, ...fetchBaseOptions } = options;
    const wasPinned = Boolean(studio.activeEngine && studio.rooms.length);
    const candidates = baseCandidates();
    if (!candidates.length) {
      throw new Error('NO_LOCAL_ENGINE');
    }
    let lastErr = null;
    let lastRespPair = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const target = candidates[i];
      const hasNext = i < candidates.length - 1;
      const headers = new Headers(fetchBaseOptions.headers || {});
      const auth = (target.isDesktopCollab && target.bridgeToken)
        ? { authorization: 'Bearer ' + target.bridgeToken }
        : authHeaderFor(target.isLocalBridge);
      if (auth.authorization) headers.set('authorization', auth.authorization);
      if (fetchBaseOptions.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
      const attempts = target.base.includes('127.0.0.1')
        ? [{ ...fetchBaseOptions, headers, targetAddressSpace: 'loopback', credentials: 'omit' }, { ...fetchBaseOptions, headers, credentials: 'omit' }]
        : [{ ...fetchBaseOptions, headers }];
      for (const reqOpts of attempts) {
        try {
          const resp = await fetch(target.base + path, reqOpts);
          if ((resp.status === 401 || resp.status === 403) && target.isDesktopCollab && !options._retriedBridgeToken) {
            const oldToken = target.bridgeToken || studio.desktopBridge?.token || '';
            studio.desktopBridge = undefined;
            const refreshed = await ensureDesktopCollabBridge();
            if (refreshed?.token && refreshed.token !== oldToken) {
              return collabFetch(path, { ...options, _retriedBridgeToken: true });
            }
          }
          const targetIsLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(String(target.base || ''));
          if ((resp.status === 404 || resp.status === 401 || (resp.status === 403 && !targetIsLoopback)) && hasNext) {
            lastRespPair = { resp, target };
            break;
          }
          if ((resp.status === 401 || (resp.status === 403 && !targetIsLoopback)) && wasPinned && !options._retriedUnpinned) {
            studio.activeEngine = null;
            return collabFetch(path, { ...options, _retriedUnpinned: true });
          }
          if (resp.status === 404 && target.isLocalBridge) {
            const ctype = String(resp.headers.get('content-type') || '').toLowerCase();
            if (!ctype.includes('application/json')) {
              throw new Error('本机协作引擎版本较旧，请升级并重启 Agent Chat 桌面端');
            }
          }
          if (resp.ok) {
            studio.activeEngine = {
              base: target.base,
              label: engineLabelFor(target),
              isLocalBridge: target.isLocalBridge,
              isDesktopCollab: Boolean(target.isDesktopCollab),
              bridgeToken: target.bridgeToken || '',
            };
            renderEnginePill(false);
            const banner = $('#collab-bridge-banner');
            if (banner && !studio.bridgeError && !studio.upgradeHintActive) banner.hidden = true;
          }
          return { resp, target };
        } catch (err) {
          lastErr = err;
          if (err?.name === 'AbortError') throw err;
          if (err?.name === 'TimeoutError') break;
        }
      }
    }
    if (lastRespPair) return lastRespPair;
    if (lastErr && silentDisconnect) throw lastErr;
    const isTimedOut = lastErr?.name === 'TimeoutError' || /timed out/i.test(String(lastErr?.message || ''));
    if (wasPinned && lastErr) {
      if (!isTimedOut && !options._retriedLoopbackGlitch && String(studio.activeEngine?.base || '').includes('127.0.0.1')) {
        await new Promise((r) => setTimeout(r, 350));
        if (studio.activeEngine?.isDesktopCollab) {
          studio.desktopBridge = undefined;
          const fresh = await ensureDesktopCollabBridge();
          if (fresh?.baseUrl && fresh?.token) {
            studio.activeEngine = { ...studio.activeEngine, base: fresh.baseUrl, bridgeToken: fresh.token };
          }
        }
        return collabFetch(path, { ...options, _retriedLoopbackGlitch: true });
      }
      if (isTimedOut && await probeEngineAlive(studio.activeEngine?.base)) {
        renderEnginePill(false);
        throw new Error('当前请求响应超时（协作引擎仍在线，请稍后重试）');
      }
      showPinnedDisconnectBanner(lastErr.message);
    }
    throw lastErr || new Error('无法连接协作室服务');
  }

  function resolveCollabTimeoutMs(path, explicitMs = 0) {
    if (Number(explicitMs) > 0) return Number(explicitMs);
    const p = String(path || '');
    if (/\/shared-repo\/clone/.test(p)) return 95000;
    if (/\/shared-repo\/action|\/pull-shared-artifact/.test(p)) return 60000;
    if (/\/polish-prompt/.test(p)) return 45000;
    if (/\/harnesses\?.*refresh=1/.test(p)) return 35000;
    return 20000;
  }

  function shouldSilentDisconnect(path, options = {}) {
    if (typeof options.silentDisconnect === 'boolean') return options.silentDisconnect;
    const p = String(path || '');
    if (/\/sync-relay(?:$|\?)|\/quotas(?:$|\?)|\/shared-repo\/status(?:$|\?)/.test(p)) return true;
    if (/\/harnesses(?:$|\?)/.test(p) && !/refresh=1/.test(p)) return true;
    return false;
  }

  async function apiJson(path, options = {}) {
    const ms = resolveCollabTimeoutMs(path, options.timeoutMs);
    const silent = shouldSilentDisconnect(path, options);
    const reqOpts = options.signal
      ? { ...options, silentDisconnect: silent }
      : { ...options, silentDisconnect: silent, signal: AbortSignal.timeout(ms) };
    const { resp } = await collabFetch(path, reqOpts);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  async function chooseWorkspaceFor(input) {
    try {
      if (window.AgentChatPickPath?.canPick?.('folder')) {
        await window.AgentChatPickPath.pickInto(input, { mode: 'folder', title: '选择协作室工作区文件夹' });
        return;
      }
      const selected = await window.AgentChatDesktop.chooseCollabWorkspace();
      if (selected && input.isConnected) {
        input.value = selected;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } catch (error) {
      showToast('无法打开工作区选择器：' + error.message, 'warn');
    }
  }

  function platformBaseUrl() {
    if (window.location.protocol.startsWith('http') && !window.location.pathname.startsWith('/collab')) {
      return '';
    }
    const b = readLocalBinding();
    if (b?.remoteBase) return String(b.remoteBase).replace(/\/+$/, '');
    return 'http://127.0.0.1:3322';
  }

  async function platformFetch(path, options = {}) {
    const base = platformBaseUrl();
    const headers = new Headers(options.headers || {});
    const plat = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    if (plat && !headers.has('authorization')) headers.set('authorization', 'Bearer ' + plat);
    const isBinaryBody = options.body instanceof FormData
      || options.body instanceof ArrayBuffer
      || ArrayBuffer.isView(options.body)
      || (typeof Blob !== 'undefined' && options.body instanceof Blob);
    if (options.body && !headers.has('content-type') && !isBinaryBody) {
      headers.set('content-type', 'application/json');
    }
    return fetch(base + path, { ...options, headers });
  }

  async function platformApiJson(path, options = {}) {
    const reqOpts = options.signal ? options : { ...options, signal: AbortSignal.timeout(12000) };
    const resp = await platformFetch(path, reqOpts);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  window.__agentChatCollabUsageSummary = (range = '7d', scopeQuery = '') => (
    studio.activeEngine
      ? apiJson(`/api/collab/usage/summary?range=${encodeURIComponent(range)}${/^(?:&[a-z]+=[^&#]*)*$/i.test(String(scopeQuery || '')) ? scopeQuery : ''}`, { silentDisconnect: true }).catch(() => null)
      : Promise.resolve(null)
  );

  const studio = {
    mounted: false,
    open: false,
    harnesses: { clis: [], apiBots: [], templates: [], presets: [], modelCatalog: {} },
    rooms: [],
    groups: [],
    relayGroups: [],
    activeGroup: null,
    viewMode: 'room', // 'room' | 'group-dashboard' | 'group-discussion'
    roomChannelByRoom: {}, // roomId -> 'assistant' | 'workflow' (defaults to 'assistant' on local owner rooms)
    assistantWfTickTimer: 0,
    activeDiscussionId: '',
    discussionUi: { activeTab: 'context', dir: '', wfId: '', entries: null, browseLoading: false, browseErr: '', dirWfId: '' },
    discussionPollTimer: 0,
    sharedRelayRooms: [],
    incomingInvites: [],
    friends: [],
    remoteRoomMeta: null,
    latestSeqByRoom: {},
    remoteSnapshotVersionByRoom: {},
    relayPollTimer: 0,
    lastMetaSyncAt: 0,
    lastRemoteSseEventAt: 0,
    snapshotDebounceTimer: 0,
    liveLanesLastRenderAt: 0,
    liveLanesTimer: 0,
    leadSyncPollTimer: 0,
    roomCache: new Map(),
    groupCache: new Map(),
    groupGitStatusCache: new Map(),
    dashFoldState: new Map(),
    switchSeq: 0,
    roomsFetchedAt: 0,
    inboxFetchedAt: 0,
    socialFetchedAt: 0,
    lastRenderedRoomSig: '',
    currentRoom: null,
    activeTab: 'deliverable', // 'deliverable' | 'roster' | 'sandbox'
    sandboxFilter: 'all',
    sandboxPreviewUrl: '',
    sandboxMobileMode: false,
    sseController: null,
    selectedVersion: null,
    bridgeError: '',
    toastTimer: null,
    fetchedModelsByKey: {},
    highlightMemberId: '',
    expandedMemberId: '',
    loadSeq: 0,
    dockedChat: { open: false, collapsed: false, title: '' },
    trackedRunningRooms: new Map(),
    doneNotices: [],
    approvalQueue: [],
    resolvedApprovalIds: new Set(),
    dismissedApprovalIds: new Set(),
    resolvingApprovalIds: new Set(),
    approvalKeyHandler: null,
    bgPollTimer: 0,
    mentionObserverInstalled: false,
    quotas: null,
    quotasLoading: false,
    openPopover: '',
    sseRetryTimer: 0,
    desktopBridge: undefined,
    desktopBridgeProbedAt: 0,
    _desktopBridgePending: null,
    pendingAttachments: [],
    attachmentBlobUrls: new Map(),
    activeEngine: null,
    forceEngineBase: '',
    closeAnimTimer: 0,
    visibleMsgLimit: 40,
    pendingQuote: null,
    deltaQueue: new Map(),
    deltaFlushTimer: 0,
    unreadDeltaHint: false,
    streamPinnedToBottom: true,
    _programmaticScrollUntil: 0,
    historyPushed: false,
    previousWorkspaceView: 'recent',
    previousChatOpen: false,
    handlingCollabPopstate: false,
    inlineExpandedMsgs: new Set(),
    pendingMemoryList: [],
    unreadDeliverableVer: 0,
    search: { open: false, query: '', scope: 'all', activeIdx: -1, hits: [] },
    engineCapabilities: null,
    rosterDirty: false,
    upgradeHintActive: false,
  };

  function collectLiveCollabBlobSrcs() {
    const live = new Set();
    try {
      for (const el of document.querySelectorAll('#workspace-collab img[src^="blob:"]')) {
        if (el.src) live.add(el.src);
      }
    } catch {}
    return live;
  }

  function touchAttachmentBlobUrl(cacheKey, url, max = 60) {
    if (!cacheKey || !url) return url;
    const prev = studio.attachmentBlobUrls.get(cacheKey);
    if (prev && prev !== url) {
      const live = collectLiveCollabBlobSrcs();
      if (!live.has(prev)) {
        try { URL.revokeObjectURL(prev); } catch {}
      }
    }
    studio.attachmentBlobUrls.delete(cacheKey);
    studio.attachmentBlobUrls.set(cacheKey, url);
    if (studio.attachmentBlobUrls.size > max) {
      const live = collectLiveCollabBlobSrcs();
      for (const [k, u] of studio.attachmentBlobUrls.entries()) {
        if (studio.attachmentBlobUrls.size <= max) break;
        if (live.has(u)) continue;
        studio.attachmentBlobUrls.delete(k);
        try { URL.revokeObjectURL(u); } catch {}
      }
    }
    return url;
  }

  function revokeAttachmentBlobUrls({ keepRoomId = '' } = {}) {
    const prefix = keepRoomId ? `${keepRoomId}:` : '';
    const live = keepRoomId ? collectLiveCollabBlobSrcs() : null;
    for (const [k, u] of Array.from(studio.attachmentBlobUrls.entries())) {
      if (keepRoomId && (k.startsWith(prefix) || live?.has(u))) continue;
      studio.attachmentBlobUrls.delete(k);
      try { URL.revokeObjectURL(u); } catch {}
    }
  }

  function fmtTok(n) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return '--';
    const num = Math.max(0, Number(n));
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${Math.round(num / 100) / 10}K`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(Math.round(num));
  }

  function fmtResetCountdown(ts) {
    const t = Number(ts) || 0;
    if (!t) return '';
    const diff = t - Date.now();
    if (diff <= 0) return '周期已重置（待下次调用更新）';
    const mins = Math.ceil(diff / 60000);
    if (mins < 60) return `${mins} 分钟后重置`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hrs < 24) return `${hrs}h ${remM}m 后重置`;
    const days = Math.floor(hrs / 24);
    return `${days} 天 ${hrs % 24}h 后重置`;
  }

  function roleBadgeLabel(role) {
    return {
      lead: '主控',
      'worker-strong': '强执行',
      'worker-light': '弱执行',
      worker: '执行',
      reviewer: '审查·监工',
      supervisor: '审查·监工',
      backup: '备用',
    }[role] || '执行';
  }
  function roleBadgeClass(role) {
    if (role === 'backup') return 'is-backup';
    if (role === 'reviewer' || role === 'supervisor') return 'is-supervisor';
    if (role === 'worker-strong') return 'is-strong';
    if (role === 'worker-light') return 'is-light';
    return '';
  }

  function computeFallbackContextStats(room) {
    if (!room) return { activeContextTokens: 0, totalRoomTokens: 0, members: [], usageTotals: {} };
    if (room.contextStats && typeof room.contextStats.totalRoomTokens === 'number') {
      return room.contextStats;
    }
    const msgs = (room.messages || []).filter((m) => m && m.type !== 'usage-summary');
    const bbChars = String(room.blackboard?.goal || '').length + String(room.blackboard?.notes || '').length + String(room.blackboard?.lastSummary || '').length;
    const delChars = String(room.deliverable?.content || '').length;
    const msgChars = msgs.reduce((s, m) => s + String(m.text || '').length, 0);
    const recentChars = msgs.slice(-6).reduce((s, m) => s + Math.min(600, String(m.text || '').length), 0);
    return {
      activeContextTokens: Math.ceil((bbChars + recentChars + Math.min(1400, delChars)) / 1.8),
      totalRoomTokens: Math.ceil((bbChars + msgChars + delChars) / 1.8),
      members: [],
      usageTotals: room.usageTotals || { apiPromptTokens: 0, apiCompletionTokens: 0, apiTotalTokens: 0, subscriptionCalls: 0 },
    };
  }

  function quotaColorClass(remainingPct) {
    if (!Number.isFinite(Number(remainingPct))) return 'is-ok';
    const p = Number(remainingPct);
    if (p <= 15) return 'is-low';
    if (p <= 35) return 'is-warn';
    return 'is-ok';
  }

  function renderMetricPills() {
    const ctxPill = $('#collab-ctx-pill');
    const quotaPill = $('#collab-quota-pill');
    const r = studio.currentRoom;
    if (ctxPill) {
      if (!r) {
        ctxPill.textContent = '--';
        ctxPill.classList.remove('is-warn');
      } else {
        const st = computeFallbackContextStats(r);
        const cap = Number(r.contextCapTokens) >= 4096 ? Math.round(Number(r.contextCapTokens)) : 0;
        ctxPill.textContent = cap > 0
          ? `${fmtTok(st.activeContextTokens)}/${fmtTok(cap)}`
          : `${fmtTok(st.activeContextTokens)} · 总 ${fmtTok(st.totalRoomTokens)}`;
        const maxRatio = (st.members || []).reduce((mx, m) => Math.max(mx, Number(m.activeRatio) || 0), 0);
        ctxPill.classList.toggle('is-warn', maxRatio >= 0.72);
      }
    }
    if (quotaPill) {
      const vendors = studio.quotas?.vendors || [];
      const codex = vendors.find((v) => v.vendor === 'codex' && v.available && v.window5h?.remainingPercent != null);
      const agy = vendors.find((v) => v.vendor === 'antigravity' && v.available && v.overall?.available != null);
      const tags = [];
      if (codex) tags.push(codex.window5h?.resetPassed ? 'Codex 已重置' : `Codex ${codex.window5h.remainingPercent}%`);
      if (agy) tags.push(`Agy ${agy.overall.available}`);
      quotaPill.textContent = tags.length ? tags.join(' | ') : '额度';
    }
    if (studio.openPopover) renderMetricPopover();
  }

  function closeMetricPopover() {
    studio.openPopover = '';
    const pop = $('#collab-metric-popover');
    if (pop) pop.hidden = true;
    $('#collab-ctx-pill')?.classList.remove('is-open');
    $('#collab-quota-pill')?.classList.remove('is-open');
  }

  async function fetchQuotas(force = false) {
    if (studio.quotasLoading) return;
    if (!force && !studio.activeEngine) return;
    if (studio.currentRoom?.isRemote || studio.currentRoom?.viewerRole === 'co-commander') {
      if (!force) return;
    }
    studio.quotasLoading = true;
    if (studio.openPopover === 'quota') renderMetricPopover();
    try {
      const data = await apiJson(`/api/collab/quotas${force ? '?refresh=1' : ''}`);
      studio.quotas = data;
      renderMetricPills();
      if (force) showToast('已刷新当前账号与订阅额度', 'ok', 2000);
    } catch (err) {
      if (studio.openPopover === 'quota') {
        const pop = $('#collab-metric-popover');
        if (pop) pop.innerHTML = `<div class="collab-pop-head"><b>⚡ 订阅模型额度</b><button type="button" class="collab-btn sm" id="cp-close">×</button></div><div class="collab-pop-empty">读取失败：${esc(err.message)}</div>`;
        const c = $('#cp-close');
        if (c) c.onclick = (e) => { e?.stopPropagation?.(); closeMetricPopover(); };
      }
    } finally {
      studio.quotasLoading = false;
      if (studio.openPopover === 'quota') renderMetricPopover();
    }
  }

  function renderMetricPopover() {
    const pop = $('#collab-metric-popover');
    if (!pop) return;
    if (!studio.openPopover) {
      pop.hidden = true;
      return;
    }
    pop.hidden = false;
    $('#collab-ctx-pill')?.classList.toggle('is-open', studio.openPopover === 'context');
    $('#collab-quota-pill')?.classList.toggle('is-open', studio.openPopover === 'quota');

    if (studio.openPopover === 'context') {
      const r = studio.currentRoom;
      if (!r) {
        pop.innerHTML = `<div class="collab-pop-head"><b>🧠 协作室上下文总览</b><button type="button" class="collab-btn sm" id="cp-close">×</button></div><div class="collab-pop-empty">请先新建或选择一个协作室</div>`;
        $('#cp-close', pop).onclick = () => closeMetricPopover();
        return;
      }
      const st = computeFallbackContextStats(r);
      const ut = st.usageTotals || {};
      const membersHtml = (st.members || []).length
        ? st.members.map((m) => {
            const pct = Math.min(100, Math.round((Number(m.activeRatio) || 0) * 100));
            const warnCls = pct >= 85 ? 'is-low' : (pct >= 65 ? 'is-warn' : 'is-ok');
            return `
              <div class="collab-pop-row">
                <div class="collab-pop-row-top">
                  <span><b>${esc(m.name)}</b> <span class="collab-roster-role ${roleBadgeClass(m.role)}">${esc(roleBadgeLabel(m.role))}</span> <small>${esc(m.model)}</small></span>
                  <span>${fmtTok(st.activeContextTokens)} / ${fmtTok(m.contextWindow)} (${pct}%)</span>
                </div>
                <div class="collab-quota-bar"><div class="collab-quota-bar-fill ${warnCls}" style="width:${pct}%"></div></div>
              </div>
            `;
          }).join('')
        : '<div class="collab-pop-empty">暂无成员窗口统计（保存或刷新后生成）</div>';

      const activeCap = Number(r.contextCapTokens) >= 4096 ? Math.round(Number(r.contextCapTokens)) : 0;
      const capPresets = [
        { val: 0, label: '不限' },
        { val: 16384, label: '16K 极省' },
        { val: 32768, label: '32K 省钱' },
        { val: 65536, label: '64K 省钱' },
        { val: 131072, label: '128K 均衡' },
        { val: 262144, label: '256K' },
        { val: 524288, label: '512K' },
        { val: 1048576, label: '1M' },
      ];
      const handoff = r.blackboard?.handoff;
      const handoffBadge = handoff?.text
        ? `<div class="collab-handoff-meta">已接力交接（${handoff.at ? new Date(handoff.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '已生效'} · v${handoff.fromVersion || 0}）：${esc(String(handoff.text).replace(/\s+/g, ' ').slice(0, 88))}…</div>`
        : '';

      pop.innerHTML = `
        <div class="collab-pop-head">
          <b>🧠 当前协作室上下文统计</b>
          <button type="button" class="collab-btn sm" id="cp-close">×</button>
        </div>
        <div class="collab-pop-grid">
          <div class="collab-pop-kpi"><span>单轮注入上下文</span><b>${fmtTok(st.activeContextTokens)} tokens</b><small>黑板 ${fmtTok(st.blackboardTokens)} + 近期消息 ${fmtTok(st.recentChatTokens)}</small></div>
          <div class="collab-pop-kpi"><span>协作室累积总上下文</span><b>${fmtTok(st.totalRoomTokens)} tokens</b><small>${st.messageCount || 0} 条消息 + 终稿 ${fmtTok(st.deliverableTokens)}</small></div>
          <div class="collab-pop-kpi"><span>房间累计 API 消耗</span><b>${fmtTok(ut.apiTotalTokens || 0)} tokens</b><small>输入 ${fmtTok(ut.apiPromptTokens || 0)} · 输出 ${fmtTok(ut.apiCompletionTokens || 0)}</small></div>
          <div class="collab-pop-kpi"><span>房间累计订阅调用</span><b>${ut.subscriptionCalls || 0} 次</b><small>按各家订阅窗口/额度计费</small></div>
        </div>
        <div class="collab-cap-section">
          <div class="collab-cap-head">
            <b>上下文上限与自动交接（省反代积分）</b>
            <button type="button" class="collab-btn sm" id="cp-manual-handoff" ${r.running ? 'disabled title="协作运行中，完成后可手动交接"' : 'title="立即写出本轮精简交接摘要并开启新会话"'}>🔄 立即交接开新会话</button>
          </div>
          <div class="collab-cap-presets">
            ${capPresets.map((p) => `<button type="button" class="collab-cap-chip ${activeCap === p.val ? 'is-active' : ''}" data-cap="${p.val}">${esc(p.label)}</button>`).join('')}
          </div>
          <div class="collab-cap-hint">按单成员单次上下文计算（不累加全队或多轮消耗）；工具循环早期长输出会自动折叠省钱，仅单次上下文达 85% 时才自动交接。</div>
          ${handoffBadge}
        </div>
        <div class="collab-pop-subhead">各成员上下文窗口占用</div>
        <div class="collab-pop-list">${membersHtml}</div>
      `;
      $('#cp-close', pop).onclick = () => closeMetricPopover();
      pop.querySelectorAll('.collab-cap-chip').forEach((btn) => {
        btn.onclick = async () => {
          const val = Number(btn.dataset.cap) || 0;
          try {
            await patchRoom({ contextCapTokens: val });
            renderMetricPills();
            showToast(val > 0 ? `已设定上下文上限：${fmtTok(val)} tokens（达阈值自动交接）` : '已取消房间上下文硬上限', 'ok');
          } catch (err) {
            showToast('设置失败：' + err.message, 'error');
          }
        };
      });
      $('#cp-manual-handoff', pop)?.addEventListener('click', async () => {
        if (r.running) return;
        const btn = $('#cp-manual-handoff', pop);
        if (btn) { btn.disabled = true; btn.textContent = '交接中…'; }
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/handoff`, { method: 'POST', body: '{}' });
          if (res?.room) studio.currentRoom = res.room;
          renderMessages();
          renderRoomHeader();
          renderSupervisorBar(studio.currentRoom?.supervisorState || null);
          showToast('已写出交接摘要并开启新会话接力', 'ok');
        } catch (err) {
          showToast('交接失败：' + err.message, 'error');
        } finally {
          if (btn?.isConnected) { btn.disabled = false; btn.textContent = '🔄 立即交接开新会话'; }
        }
      });
      return;
    }

    const vendors = studio.quotas?.vendors || [];
    const refreshText = studio.quotasLoading ? '刷新中…' : '↻ 刷新';
    const vendorCards = vendors.length
      ? vendors.map((v) => {
          const iconSrc = `/icons/model-${esc(v.brand || 'gpt')}.jpg?v=20261128`;
          const statusTag = v.available
            ? `<span class="collab-q-tag ok">${esc(v.planLabel || '已就绪')}</span>`
            : `<span class="collab-q-tag">${esc(v.installed ? '未活跃' : '未配置')}</span>`;

          let bodyHtml = '';
          if (v.vendor === 'codex' && v.available) {
            const p5 = v.window5h?.remainingPercent;
            const p5ResetPassed = Boolean(v.window5h?.resetPassed);
            const p7 = v.overall?.remainingPercent;
            const p7ResetPassed = Boolean(v.overall?.resetPassed);
            const reset5 = fmtResetCountdown(v.window5h?.resetsAt);
            const reset7 = fmtResetCountdown(v.overall?.resetsAt);
            bodyHtml = `
              <div class="collab-q-metric">
                <div class="collab-q-metric-line"><span>5 小时窗口剩余额度</span><b>${p5ResetPassed ? '已重置 <small>(待下次调用确认)</small>' : (p5 != null ? `${p5}%` : '--') + (v.window5h?.usedPercent != null ? ` <small>(已用 ${v.window5h.usedPercent}%)</small>` : '')}</b></div>
                <div class="collab-quota-bar"><div class="collab-quota-bar-fill ${p5ResetPassed ? 'is-ok' : quotaColorClass(p5)}" style="width:${p5ResetPassed ? 100 : Math.max(0, Math.min(100, Number(p5) || 0))}%;${p5ResetPassed ? 'opacity:.45;' : ''}"></div></div>
                ${reset5 ? `<div class="collab-q-hint">⏱ ${esc(reset5)}</div>` : ''}
              </div>
              <div class="collab-q-metric">
                <div class="collab-q-metric-line"><span>${esc(v.overall?.label || '7 天周期剩余')}</span><b>${p7ResetPassed ? '已重置 <small>(待下次调用确认)</small>' : (p7 != null ? `${p7}%` : '--') + (v.overall?.usedPercent != null ? ` <small>(已用 ${v.overall.usedPercent}%)</small>` : '')}</b></div>
                <div class="collab-quota-bar"><div class="collab-quota-bar-fill ${p7ResetPassed ? 'is-ok' : quotaColorClass(p7)}" style="width:${p7ResetPassed ? 100 : Math.max(0, Math.min(100, Number(p7) || 0))}%;${p7ResetPassed ? 'opacity:.45;' : ''}"></div></div>
                ${reset7 ? `<div class="collab-q-hint">⏱ ${esc(reset7)}</div>` : ''}
              </div>
            `;
          } else if (v.vendor === 'antigravity' && v.available) {
            const ov = v.overall || {};
            const w5 = v.window5h || {};
            const pct = ov.remainingPercent;
            const reset5 = w5.resetsAt ? fmtResetCountdown(w5.resetsAt) : '';
            bodyHtml = `
              <div class="collab-q-metric">
                <div class="collab-q-metric-line"><span>当前剩余 Prompt 额度</span><b>${ov.available != null ? ov.available : '--'}${ov.total ? ` / ${ov.total}` : ''}${pct != null ? ` (${pct}%)` : ''}</b></div>
                ${pct != null ? `<div class="collab-quota-bar"><div class="collab-quota-bar-fill ${quotaColorClass(pct)}" style="width:${Math.max(0, Math.min(100, Number(pct)))}%"></div></div>` : ''}
                ${ov.flowAvailable != null ? `<div class="collab-q-hint">Flow 额度剩余：${ov.flowAvailable}${ov.flowTotal ? ` / ${ov.flowTotal}` : ''} · 今日用量 ${fmtTok(v.todayTokens || 0)}</div>` : ''}
              </div>
              <div class="collab-q-metric">
                <div class="collab-q-metric-line"><span>5 小时滑窗已用</span><b>${w5.calls || 0} 次 · ${fmtTok(w5.tokens || 0)} tok${w5.costUSD ? ` · ~$${Number(w5.costUSD).toFixed(2)}` : ''}</b></div>
                ${reset5 ? `<div class="collab-q-hint">⏱ 最早一笔将在 ${esc(reset5.replace('重置', '释放'))}</div>` : '<div class="collab-q-hint">最近 5 小时无活跃消耗</div>'}
              </div>
            `;
          } else {
            const w5 = v.window5h || {};
            const reset5 = w5.resetsAt ? fmtResetCountdown(w5.resetsAt) : '';
            bodyHtml = `
              <div class="collab-q-metric">
                <div class="collab-q-metric-line"><span>5 小时窗口统计</span><b>${w5.calls || 0} 次调用${w5.sessions5h ? ` · ${w5.sessions5h} 会话` : ''} · ${fmtTok(w5.tokens || 0)} tok</b></div>
                ${v.overall?.statusText ? `<div class="collab-q-hint">状态：${esc(v.overall.statusText)}</div>` : ''}
                ${reset5 ? `<div class="collab-q-hint">⏱ 滑窗释放：${esc(reset5)}</div>` : ''}
              </div>
            `;
          }

          return `
            <div class="collab-quota-vendor-card ${v.available ? '' : 'is-dim'}">
              <div class="collab-q-head">
                <img class="collab-q-icon" src="${iconSrc}" alt="${esc(v.title)}">
                <div class="collab-q-title">
                  <b>${esc(v.title)}</b>
                  <small>${esc(v.note || '')}</small>
                </div>
                ${statusTag}
              </div>
              ${bodyHtml}
            </div>
          `;
        }).join('')
      : `<div class="collab-pop-empty">${studio.quotasLoading ? '正在读取各家订阅额度…' : '暂无订阅额度数据'}</div>`;

    const updatedHint = studio.quotas?.updatedAt
      ? `<small style="font-weight:400;font-size:11px;color:var(--airy-ink-muted);margin-left:6px;">更新于 ${esc(new Date(studio.quotas.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }))}</small>`
      : '';
    pop.innerHTML = `
      <div class="collab-pop-head">
        <b>⚡ 各家订阅模型额度与 5 小时窗口${updatedHint}</b>
        <div style="display:flex;gap:6px;align-items:center;">
          <button type="button" class="collab-btn sm" id="cp-open-usage">📊 完整用量面板</button>
          <button type="button" class="collab-btn sm" id="cp-refresh" ${studio.quotasLoading ? 'disabled' : ''}>${refreshText}</button>
          <button type="button" class="collab-btn sm" id="cp-close">×</button>
        </div>
      </div>
      <div class="collab-pop-vendors">${vendorCards}</div>
    `;
    pop.onclick = (e) => e.stopPropagation();
    $('#cp-open-usage', pop)?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMetricPopover();
      closeStudio({ clearWorkspaceFlag: false });
      document.querySelector('.list-tab[data-view="usage"]')?.click();
    });
    $('#cp-close', pop).onclick = (e) => {
      e.stopPropagation();
      closeMetricPopover();
    };
    const refBtn = $('#cp-refresh', pop);
    if (refBtn) {
      refBtn.onclick = (e) => {
        e.stopPropagation();
        fetchQuotas(true);
      };
    }
  }

  function renderCollabDoneBadge() {
    let badge = document.getElementById('collab-done-badge');
    if (!badge) {
      badge = document.createElement('button');
      badge.type = 'button';
      badge.id = 'collab-done-badge';
      badge.className = 'collab-done-badge hidden';
      badge.title = '协作室后台任务已完成，点击跳转查看最终成果';
      badge.onclick = async () => {
        const latest = studio.doneNotices[studio.doneNotices.length - 1];
        if (!latest) return;
        studio.doneNotices = studio.doneNotices.filter((n) => n.roomId !== latest.roomId);
        renderCollabDoneBadge();
        await openStudio();
        if (studio.dockedChat.open && !studio.dockedChat.collapsed) {
          setDockedChatCollapsed(true);
        }
        setActiveTab('deliverable');
        await selectRoom(latest.roomId);
      };
      document.body.appendChild(badge);
    }
    if (!studio.mentionObserverInstalled) {
      const mBadge = document.getElementById('mention-badge');
      if (mBadge) {
        studio.mentionObserverInstalled = true;
        new MutationObserver(() => renderCollabDoneBadge()).observe(mBadge, { attributes: true, attributeFilter: ['class'] });
      }
    }
    const mentionEl = document.getElementById('mention-badge');
    const hasMention = Boolean(mentionEl && !mentionEl.classList.contains('hidden'));
    badge.classList.toggle('has-mention-sibling', hasMention);

    if (!studio.doneNotices.length) {
      badge.classList.add('hidden');
      return;
    }
    const latest = studio.doneNotices[studio.doneNotices.length - 1];
    const countSuffix = studio.doneNotices.length > 1 ? ` ×${studio.doneNotices.length}` : '';
    badge.textContent = `✨ 协作完成 · ${latest.roomName || '协作室'}${countSuffix}`;
    badge.classList.remove('hidden');
  }

  function pushRoomDoneNotice(roomId, roomName, version = 1) {
    const viewingThis = Boolean(
      studio.open
      && studio.currentRoom?.id === roomId
      && !(studio.dockedChat.open && !studio.dockedChat.collapsed)
    );
    const notice = { roomId, roomName: roomName || '协作室', version, at: Date.now() };
    if (viewingThis) {
      showToast(`协作完成：${notice.roomName} · 最终成果 v${version}`, 'ok', 5600);
      return;
    }
    studio.doneNotices = studio.doneNotices.filter((n) => n.roomId !== roomId);
    studio.doneNotices.push(notice);
    renderCollabDoneBadge();
    if (window.AgentChatNotify) {
      try {
        window.AgentChatNotify({
          eventId: `collab-done:${roomId}:v${version}`,
          title: `协作完成 · ${notice.roomName}`,
          body: `最终成果 v${version} 已生成，点击返回协作室查看。`,
          category: 'collab',
          urgent: true,
        });
      } catch {}
    } else if (document.visibilityState !== 'visible' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification(`协作完成 · ${notice.roomName}`, { body: `最终成果 v${version} 已生成，点击返回协作室查看。` }); } catch {}
    }
  }

  function clearRoomDoneNotice(roomId) {
    if (!roomId || !studio.doneNotices.length) return;
    const prevLen = studio.doneNotices.length;
    studio.doneNotices = studio.doneNotices.filter((n) => n.roomId !== roomId);
    if (studio.doneNotices.length !== prevLen) renderCollabDoneBadge();
  }

  function stopBgPoller() {
    if (studio.bgPollTimer) {
      clearInterval(studio.bgPollTimer);
      studio.bgPollTimer = 0;
    }
  }

  function ensureBgPoller() {
    if (!studio.trackedRunningRooms.size) {
      stopBgPoller();
      return;
    }
    if (studio.bgPollTimer) return;
    let bgPollInFlight = false;
    studio.bgPollTimer = setInterval(async () => {
      if (!studio.trackedRunningRooms.size) {
        stopBgPoller();
        return;
      }
      if (document.hidden || bgPollInFlight) return;
      bgPollInFlight = true;
      try {
        const data = await apiJson('/api/collab/rooms');
        const list = data.rooms || [];
        for (const [roomId, meta] of [...studio.trackedRunningRooms.entries()]) {
          const found = list.find((x) => x.id === roomId);
          if (!found) {
            studio.trackedRunningRooms.delete(roomId);
            continue;
          }
          if (!found.running) {
            studio.trackedRunningRooms.delete(roomId);
            const nextVer = found.deliverable?.version || meta.prevVersion || 1;
            pushRoomDoneNotice(roomId, found.name || meta.name, nextVer);
            if (!found.pausedRun && Number(found.deliverable?.version || 0) > Number(meta.prevVersion || 0)) {
              void autoResolvePendingFeedbackForRoom(roomId, {
                ok: true,
                stopped: false,
                paused: false,
                deliverableVer: nextVer,
                roomName: found.name || meta.name,
              });
            }
          }
        }
        if (!studio.trackedRunningRooms.size) stopBgPoller();
      } catch { /* ignore transient poll failure */ } finally {
        bgPollInFlight = false;
      }
    }, 3200);
  }

  function trackRunningRoom(roomId, roomName, prevVersion = 0) {
    if (!roomId) return;
    if (!studio.trackedRunningRooms.has(roomId)) {
      studio.trackedRunningRooms.set(roomId, { name: roomName || '协作室', prevVersion });
    }
    ensureBgPoller();
  }

  function ensureDockedChatControls() {
    const conv = document.querySelector('main.conversation');
    if (!conv) return;
    if (!document.getElementById('collab-dock-handle')) {
      const handle = document.createElement('div');
      handle.id = 'collab-dock-handle';
      handle.innerHTML = `
        <button type="button" class="collab-dock-collapse-btn" title="折叠右边会话，方便调整协作室">›</button>
        <button type="button" class="collab-dock-close-btn" title="关闭并行会话">×</button>
      `;
      handle.querySelector('.collab-dock-collapse-btn').onclick = () => setDockedChatCollapsed(true);
      handle.querySelector('.collab-dock-close-btn').onclick = () => closeDockedChat();
      conv.appendChild(handle);
    }
    if (!document.getElementById('collab-dock-rail')) {
      const rail = document.createElement('aside');
      rail.id = 'collab-dock-rail';
      rail.innerHTML = `
        <button type="button" class="collab-dock-rail-open" title="拉出折叠的会话继续聊天">
          <span class="collab-dock-rail-arrow">‹</span>
          <span class="collab-dock-rail-title" id="collab-dock-rail-title">继续聊天</span>
        </button>
        <button type="button" class="collab-dock-rail-close" title="关闭并行会话">×</button>
      `;
      rail.querySelector('.collab-dock-rail-open').onclick = () => setDockedChatCollapsed(false);
      rail.querySelector('.collab-dock-rail-close').onclick = () => closeDockedChat();
      conv.appendChild(rail);
    }
  }

  function openDockedChat(title) {
    ensureDockedChatControls();
    studio.dockedChat.open = true;
    studio.dockedChat.collapsed = false;
    studio.dockedChat.title = String(title || '').trim() || '会话';
    const titleEl = document.getElementById('collab-dock-rail-title');
    if (titleEl) titleEl.textContent = studio.dockedChat.title;
    document.documentElement.classList.add('airy-collab-chat-docked');
    document.documentElement.classList.remove('airy-collab-chat-collapsed');
    window.AiryUI?.setDrawerOpen?.(false);
    window.AiryUI?.syncCompactHome?.();
  }

  function setDockedChatCollapsed(collapsed) {
    if (!studio.dockedChat.open) return;
    studio.dockedChat.collapsed = Boolean(collapsed);
    document.documentElement.classList.toggle('airy-collab-chat-collapsed', studio.dockedChat.collapsed);
    if (!studio.dockedChat.collapsed) {
      window.AiryUI?.setDrawerOpen?.(false);
    }
    window.AiryUI?.syncCompactHome?.();
  }

  function closeDockedChat() {
    studio.dockedChat.open = false;
    studio.dockedChat.collapsed = false;
    studio.dockedChat.title = '';
    document.documentElement.classList.remove('airy-collab-chat-docked', 'airy-collab-chat-collapsed');
    window.AiryUI?.syncCompactHome?.();
  }

  function extractConversationTitle(convItem) {
    const bEl = convItem?.querySelector?.('.conversation-copy b');
    if (!bEl) return '会话';
    const clone = bEl.cloneNode(true);
    clone.querySelectorAll('.bot-badge, .pin-mark, .muted-bell').forEach((n) => n.remove());
    return clone.textContent.replace(/📌/g, '').replace(/\s+/g, ' ').trim() || '会话';
  }

  function setActiveTab(tab) {
    studio.activeTab = ['comfy', 'roster', 'sandbox'].includes(tab) ? tab : 'deliverable';
    const sec = document.getElementById('workspace-collab');
    sec?.querySelectorAll('#collab-ins-tabs button[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === studio.activeTab);
    });
  }

  function validateSandboxPreviewUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.protocol === 'https:') return u.toString();
      if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        return u.toString();
      }
    } catch { /* invalid URL */ }
    return null;
  }

  let sandboxFrame=0;
  function scheduleSandboxRefresh(){
    if(sandboxFrame)return;
    sandboxFrame=requestAnimationFrame(()=>{
      sandboxFrame=0;
      if(!studio.open)return;
      renderSandboxPillBadge();
      if(studio.activeTab==='sandbox')document.getElementById('cs-sandbox-wrap')?.__renderLogs?.();
    });
  }

  function renderSandboxPillBadge() {
    const r = studio.currentRoom;
    const events = Array.isArray(r?.sandboxEvents) ? r.sandboxEvents : [];
    const runningCount = events.filter((e) => e && e.status === 'running').length;
    const countEl = document.getElementById('collab-sandbox-count');
    if (countEl) countEl.textContent = String(events.length);
    const pill = document.getElementById('collab-sandbox-pill');
    if (pill) {
      pill.classList.toggle('is-active-live', runningCount > 0);
      pill.textContent = runningCount > 0 ? `小窗 · ${runningCount} 运行中` : '小窗';
    }
  }

  function showToast(message, kind = 'info', durationMs = 3400) {
    const el = document.getElementById('collab-toast');
    if (!el) return;
    if (studio.toastTimer) {
      clearTimeout(studio.toastTimer);
      studio.toastTimer = null;
    }
    el.className = `collab-toast is-${kind || 'info'}`;
    el.textContent = (kind==='error' && window.AgentChatUX) ? window.AgentChatUX.explain(message,'collab') : String(message || '');
    el.hidden = false;
    studio.toastTimer = setTimeout(() => {
      studio.toastTimer = null;
      if (el.isConnected) el.hidden = true;
    }, Math.max(1200, Number(durationMs) || 3400));
  }

  const WORKSPACE_VIEW_TABS = new Set(['market', 'plugins', 'space', 'bookmarks', 'apibots', 'memory']);

  function ensureNavAndSection() {
    const moreTabs = document.querySelector('.list-tabs-more');
    const conv = document.querySelector('main.conversation');
    if (!moreTabs || !conv) return false;
    if (studio.mounted && document.getElementById('workspace-collab') && moreTabs.querySelector('[data-view="collab"]')) {
      return true;
    }

    if (!moreTabs.querySelector('[data-view="collab"]')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'list-tab';
      btn.dataset.view = 'collab';
      btn.title = '集成 DeepSeek Harness / Codex / Claude / Antigravity 在同一群协同交付 (Alt+2)';
      btn.textContent = '协作室';
      const overflow = moreTabs.querySelector('.tabs-overflow');
      if (overflow) moreTabs.insertBefore(btn, overflow);
      else moreTabs.appendChild(btn);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openStudio();
      });
    }

    if (!document.getElementById('workspace-collab')) {
      const sec = document.createElement('section');
      sec.id = 'workspace-collab';
      sec.className = 'workspace hidden collab-studio';
      sec.setAttribute('aria-label', 'Agent 协作室');
      conv.prepend(sec);
    }

    if (!window.__agentChatCollabClickHooked) {
      window.__agentChatCollabClickHooked = true;
      document.addEventListener('click', (e) => {
        if (!studio.open) return;
        const tab = e.target?.closest?.('.list-tab[data-view]');
        if (tab && tab.dataset.view !== 'collab') {
          if (tab.dataset.view !== 'bookmarks') {
            studio.previousWorkspaceView = ['market', 'memory', 'apibots', 'space', 'plugins'].includes(tab.dataset.view)
              ? tab.dataset.view
              : 'recent';
          }
          closeStudio({ clearWorkspaceFlag: true, immediate: true, preserveWorkspaceSelection: true });
          return;
        }
        const convItem = e.target?.closest?.('#conversations .conversation-item');
        if (convItem) {
          openDockedChat(extractConversationTitle(convItem));
          return;
        }
        if (e.target?.closest?.('#workspace-collab .collab-back')) {
          closeStudio({ clearWorkspaceFlag: true });
        }
      }, true);
    }

    ensureDockedChatControls();
    studio.mounted = true;
    try { window.dispatchEvent(new Event('collab-studio-ready')); } catch {}
    return true;
  }

  window.addEventListener('popstate', (event) => {
    if (!studio.open || event.state?.collabOpen) return;
    studio.historyPushed = false;
    closeStudio({ clearWorkspaceFlag: true, immediate: true, fromPopstate: true, preserveWorkspaceSelection: true });
  });

  function closeStudio({ clearWorkspaceFlag = true, immediate = false, fromPopstate = false, preserveWorkspaceSelection = false } = {}) {
    if(sandboxFrame){cancelAnimationFrame(sandboxFrame);sandboxFrame=0;}
    if (studio.closeAnimTimer) {
      clearTimeout(studio.closeAnimTimer);
      studio.closeAnimTimer = 0;
    }
    const isMobile = window.innerWidth < 760;
    const shouldPopHistory = !fromPopstate && (
      (studio.historyPushed && history.state?.collabOpen)
      || (isMobile && !preserveWorkspaceSelection && history.state?.chatOpen)
    );
    closeNewRoomModal();
    studio.open = false;
    window.AgentChatComfyStudio?.unmountCollabPanel?.();
    document.getElementById('collab-guide-modal')?.remove();
    studio.loadSeq++;
    studio.switchSeq++;
    studio.historyPushed = false;
    stopEventStream();
    clearInterval(studio.benchmarkPollTimer);
    studio.benchmarkPollTimer = 0;
    clearInterval(studio.assistantWfTickTimer);
    studio.assistantWfTickTimer = 0;
    if (studio.leadSyncPollTimer) {
      clearTimeout(studio.leadSyncPollTimer);
      studio.leadSyncPollTimer = 0;
    }
    if (studio.discussionPollTimer) {
      clearTimeout(studio.discussionPollTimer);
      studio.discussionPollTimer = 0;
    }
    if (studio.liveLanesTimer) {
      clearInterval(studio.liveLanesTimer);
      studio.liveLanesTimer = 0;
    }
    if (studio.deltaFlushTimer) {
      clearTimeout(studio.deltaFlushTimer);
      studio.deltaFlushTimer = 0;
    }
    if (studio.assistantDeltaTimer) {
      clearTimeout(studio.assistantDeltaTimer);
      studio.assistantDeltaTimer = 0;
    }
    if (studio.assistantDeltaRaf) {
      cancelAnimationFrame(studio.assistantDeltaRaf);
      studio.assistantDeltaRaf = 0;
    }
    ensureSupElapsedTicker(false);
    if (studio.relayPollTimer) {
      clearInterval(studio.relayPollTimer);
      studio.relayPollTimer = 0;
    }
    revokeAttachmentBlobUrls();
    closeDockedChat();
    const sec = document.getElementById('workspace-collab');
    const tab = document.querySelector('.list-tab[data-view="collab"]');
    tab?.classList.remove('active');

    const finalizeClose = () => {
      studio.closeAnimTimer = 0;
      if (studio.open) return;
      document.documentElement.classList.remove('airy-collab-open');
      if (sec) {
        sec.classList.remove('is-entering', 'is-leaving');
        sec.classList.add('hidden');
      }
      const conv = document.querySelector('main.conversation');
      if (clearWorkspaceFlag) conv?.classList.remove('has-workspace');
      if (conv) {
        const activeView = preserveWorkspaceSelection
          ? (studio.previousWorkspaceView || 'recent')
          : 'recent';
        for (const name of ['market', 'memory', 'apibots', 'space', 'plugins']) {
          const page = document.getElementById(`workspace-${name}`);
          if (page) page.classList.toggle('hidden', activeView !== name);
        }
        document.querySelectorAll('.list-tab[data-view]').forEach((button) => {
          button.classList.toggle('active', button.dataset.view === activeView);
        });
      }
      if (!fromPopstate && isMobile) {
        document.body.classList.toggle('chat-open', preserveWorkspaceSelection ? studio.previousChatOpen : false);
      }
      window.AiryUI?.syncCompactHome?.();
      if (shouldPopHistory) history.back();
    };

    if (!clearWorkspaceFlag || immediate || isMobile || !sec || sec.classList.contains('hidden')) {
      finalizeClose();
      return;
    }
    sec.classList.remove('is-entering');
    sec.classList.add('is-leaving');
    studio.closeAnimTimer = setTimeout(finalizeClose, 165);
  }

  async function openStudio({ fromShortcut = false, roomId = '' } = {}) {
    if (!ensureNavAndSection()) return;
    window.AiryShell?.close?.({ silent: true });
    if (window.AgentChatComfyStudio?.isOpen?.()) window.AgentChatComfyStudio.close({ clearWorkspaceFlag: false });
    if (studio.closeAnimTimer) {
      clearTimeout(studio.closeAnimTimer);
      studio.closeAnimTimer = 0;
    }
    const visibleWorkspace = [...document.querySelectorAll('main.conversation > section.workspace')]
      .find((page) => page.id !== 'workspace-collab' && !page.classList.contains('hidden'));
    studio.previousWorkspaceView = visibleWorkspace?.id?.replace(/^workspace-/, '') || 'recent';
    studio.previousChatOpen = document.body.classList.contains('chat-open');
    studio.open = true;
    // Mobile conversation entry already pushed the history layer; reuse it so one Back leaves Collab.
    if (!studio.historyPushed && !history.state?.chatOpen && !history.state?.collabOpen) {
      history.pushState({ ...(history.state || {}), collabOpen: true }, '');
      studio.historyPushed = true;
    }

    if (typeof window.closeMultiChat === 'function' && document.body.classList.contains('mc-open')) {
      try { window.closeMultiChat(); } catch {}
    }

    const conv = document.querySelector('main.conversation');
    if (conv) {
      conv.classList.add('has-workspace');
      conv.querySelectorAll(':scope > section.workspace').forEach((w) => {
        if (w.id !== 'workspace-collab') w.classList.add('hidden');
      });
    }
    const sec = document.getElementById('workspace-collab');
    if (sec) {
      sec.classList.remove('is-leaving');
      if (sec.classList.contains('hidden')) {
        sec.classList.add('is-entering');
        sec.classList.remove('hidden');
        requestAnimationFrame(() => requestAnimationFrame(() => {
          sec.classList.remove('is-entering');
        }));
      }
    }

    document.documentElement.classList.add('airy-collab-open');
    window.AiryUI?.setDrawerOpen?.(false);
    document.documentElement.classList.remove('airy-drawer-open');
    window.AiryUI?.setCompactHome?.(false);

    document.querySelectorAll('.list-tab[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === 'collab');
    });

    if (window.innerWidth < 760) {
      document.body.classList.add('chat-open');
    }

    if (!sec?.querySelector('.collab-shell')) {
      renderStudioShell();
    } else if (studio.rooms.length && (!roomId || studio.currentRoom?.id === roomId)) {
      renderHarnesses();
      renderRoomsList();
      if (studio.currentRoom) {
        renderRoomHeader();
        renderRosterBar();
        renderMessages();
        syncRoomChannelUi();
        renderMentionBar();
        renderInspectorBody();
        updateRunningUi();
        if (!studio.dockedChat.open || studio.dockedChat.collapsed) {
          clearRoomDoneNotice(studio.currentRoom.id);
        }
      }
    }
    ensureRelayPolling();
    await loadInitialData(roomId);
    if (!studio.open) return;
    if (!studio.quotas && studio.activeEngine) fetchQuotas(false);
    // The manual remains in More. Never cover the editor on room entry.
    if (fromShortcut) {
      setTimeout(() => {
        if (studio.open) document.getElementById('collab-prompt')?.focus();
      }, 140);
    }
  }
  // 开屏期间预排版（app.js bootSplashHold 调用）：第一次打开协作室的卡顿几乎全在首次排版
  // （3392 实测冷 Layout ~205ms、热 ~2ms），提前把外壳画好、在屏幕外排一次版，第一次点进来就和第二次一样快。
  // 只做这一件：不 pushState、不弹引导、不拉数据、不开轮询，studio.open 保持 false；外壳留着，openStudio 直接复用。
  async function prewarmStudio() {
    if (studio.prewarmed || studio.open || !ensureNavAndSection()) return false;
    studio.prewarmed = true;
    const sec = document.getElementById('workspace-collab');
    if (!sec?.classList.contains('hidden')) return false;
    if (!sec.querySelector('.collab-shell')) renderStudioShell();
    await new Promise((resolve) => setTimeout(resolve, 0)); // 等 Emoji→线条图标的 MutationObserver 换完再排版
    if (studio.open || !sec.classList.contains('hidden')) return false;
    // 外壳排完版后剩下的首开卡顿是系统字体首次回退（协作室字体栈与首页不同，粗体等宽 + 中文首次排版实测最多 ~77ms/组）。
    // 外壳里没有房间内容，覆盖不到；所以按 collab-studio.css 里声明过的每个字体栈 × 常用字重各排一小段样字。
    const sampler = document.createElement('div');
    sampler.setAttribute('aria-hidden', 'true');
    for (const family of collabFontFamilies()) {
      for (const weight of [400, 500, 600, 700]) {
        const span = document.createElement('span');
        span.style.fontFamily = family;
        span.style.fontWeight = String(weight);
        span.textContent = '协作室中文Aa1✓→…';
        sampler.append(span);
      }
    }
    // 同一个任务里摘掉 hidden、强制排版、再挂回去：中间没有绘制，屏幕上看不见。
    // is-leaving 让上面「协作室可见就藏掉会话区」的 :has 规则不生效；collab-prewarm 让它脱离文档流（collab-studio.css）。
    sec.append(sampler);
    sec.classList.add('collab-prewarm', 'is-leaving');
    sec.classList.remove('hidden');
    void sec.offsetHeight;
    sec.classList.add('hidden');
    sec.classList.remove('collab-prewarm', 'is-leaving');
    sampler.remove();
    return true;
  }
  function collabFontFamilies() {
    const families = new Set();
    const walk = (rules) => {
      for (const rule of rules || []) {
        if (rule.style?.fontFamily) families.add(rule.style.fontFamily);
        if (rule.cssRules) walk(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      if (!/\/collab-studio\.css/.test(sheet.href || '')) continue;
      try { walk(sheet.cssRules); } catch { /* 跨域样式表读不到 cssRules，跳过 */ }
    }
    return [...families];
  }

  window.openCollabStudio = openStudio;
  // 3.0 壳层：打开心情 / 鱼缸 / 设置等独立工作区时要先收起协作室（ui-airy.js installV3Shell）
  window.closeCollabStudio = (opts) => closeStudio(opts);

  function formatFeedbackListForPrompt(items, specificSeq = 0) {
    const list = Array.isArray(items) ? items : [];
    let picked = [];
    if (specificSeq > 0) {
      picked = list.filter((it) => Number(it?.seq) === specificSeq);
      if (!picked.length) return `（未找到编号为 #${specificSeq} 的用户反馈）`;
    } else {
      const openItems = list.filter((it) => it && it.status !== 'done');
      picked = (openItems.length ? openItems : list).slice(0, 8);
      if (!picked.length) return '（当前问题反馈收件箱为空）';
    }
    const header = specificSeq > 0
      ? `【线上用户问题反馈 #${specificSeq}（实时拉取）】`
      : `【线上用户问题反馈收件箱（实时拉取，共 ${picked.length} 条）】`;
    const body = picked.map((it) => {
      const st = ({ new: '待处理', read: '已查看', done: '已解决' }[it.status] || '待处理');
      const kind = ({ bug: 'Bug', suggestion: '功能建议', other: '其他' }[it.kind] || it.kind || '反馈');
      const ctx = it.context || {};
      const env = [ctx.version && ('v' + ctx.version), ctx.platform, ctx.page].filter(Boolean).join(' / ');
      const time = it.createdAt ? new Date(it.createdAt).toLocaleString() : '';
      return [
        `### 反馈 #${it.seq}${it.id ? ` · ID:${it.id}` : ''}（${kind} · ${st}${env ? ' · ' + env : ''}${time ? ' · ' + time : ''}）`,
        it.userName ? `提交人：${it.userName}` : '',
        String(it.text || '').trim(),
      ].filter(Boolean).join('\n');
    }).join('\n\n');
    return `${header}\n\n${body}\n\n（收尾提示：本轮协作验收通过并定稿后，系统会自动将上述对应问题反馈标记为「已解决」；若中途停止或验收未通过，将保持原状态。）`;
  }

  async function expandFeedbackMentions(promptText) {
    const raw = String(promptText || '');
    const re = /(^|\s)@feedback(?:#(\d+))?(?=\s|$)/gi;
    if (!re.test(raw)) return raw;
    let items = null;
    if (window.FeedbackAdminBridge?.fetchInbox) {
      const data = await window.FeedbackAdminBridge.fetchInbox();
      items = Array.isArray(data?.items) ? data.items : [];
    } else {
      const tk = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
      const res = await fetch('/api/feedback/inbox', {
        headers: tk ? { authorization: 'Bearer ' + tk } : {},
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '无权读取问题反馈收件箱（仅服主或管理员可用）');
      items = Array.isArray(data?.items) ? data.items : [];
    }
    return raw.replace(/(^|\s)@feedback(?:#(\d+))?(?=\s|$)/gi, (_m, lead, seqStr) => {
      const block = formatFeedbackListForPrompt(items, seqStr ? Number(seqStr) : 0);
      return `${lead}\n${block}\n`;
    }).trim();
  }

  const PENDING_FEEDBACK_STORAGE_KEY = 'collab-pending-feedback-v1';

  function extractFeedbackIdsFromPrompt(text) {
    const raw = String(text || '');
    const seen = new Set();
    const out = [];
    for (const m of raw.matchAll(/(?:ID\s*[:：]|\/api\/feedback\/)(fb_[a-zA-Z0-9_-]{6,})/g)) {
      const id = String(m[1] || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }

  function readPendingFeedbackStore() {
    try {
      const parsed = JSON.parse(localStorage.getItem(PENDING_FEEDBACK_STORAGE_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object') return {};
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const clean = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v && Array.isArray(v.ids) && v.ids.length && Number(v.startedAt || 0) >= cutoff) {
          clean[k] = v;
        }
      }
      return clean;
    } catch {
      return {};
    }
  }

  function writePendingFeedbackStore(map) {
    try {
      localStorage.setItem(PENDING_FEEDBACK_STORAGE_KEY, JSON.stringify(map || {}));
    } catch { /* 忽略本地存储写入异常 */ }
  }

  function savePendingFeedbackForRoom(roomId, ids, prevVer = 0) {
    if (!roomId || !Array.isArray(ids) || !ids.length) return;
    const store = readPendingFeedbackStore();
    store[String(roomId)] = {
      ids: [...new Set(ids.filter(Boolean))],
      startedAt: Date.now(),
      prevVer: Number(prevVer || 0),
    };
    writePendingFeedbackStore(store);
  }

  function clearPendingFeedbackForRoom(roomId) {
    if (!roomId) return null;
    const store = readPendingFeedbackStore();
    const entry = store[String(roomId)] || null;
    if (entry) {
      delete store[String(roomId)];
      writePendingFeedbackStore(store);
    }
    return entry;
  }

  async function resolveOneFeedbackItem(id, resolution) {
    if (typeof window.FeedbackAdminBridge?.markResolved === 'function') {
      await window.FeedbackAdminBridge.markResolved(id, resolution);
      return true;
    }
    const tk = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    const res = await fetch('/api/feedback/' + encodeURIComponent(id), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(tk ? { authorization: 'Bearer ' + tk } : {}),
      },
      body: JSON.stringify({ status: 'done', resolution }),
      cache: 'no-store',
    });
    return res.ok;
  }

  async function autoResolvePendingFeedbackForRoom(roomId, opts = {}) {
    if (!roomId) return;
    const { ok = true, stopped = false, paused = false, deliverableVer = 1, roomName = '' } = opts || {};
    const store = readPendingFeedbackStore();
    const entry = store[String(roomId)];
    if (!entry || !Array.isArray(entry.ids) || !entry.ids.length) return;
    if (paused) return;
    clearPendingFeedbackForRoom(roomId);
    if (stopped || ok === false) return;

    let pendingIds = [...entry.ids];
    try {
      if (typeof window.FeedbackAdminBridge?.fetchInbox === 'function') {
        const inbox = await window.FeedbackAdminBridge.fetchInbox();
        const doneSet = new Set(
          (Array.isArray(inbox?.items) ? inbox.items : [])
            .filter((x) => x && x.status === 'done')
            .map((x) => x.id),
        );
        pendingIds = pendingIds.filter((id) => !doneSet.has(id));
      }
    } catch { /* 忽略收件箱预检失败，直接尝试标记 */ }
    if (!pendingIds.length) return;

    const verLabel = Number(deliverableVer) > 0 ? `定稿 v${deliverableVer}` : '本轮定稿';
    const roomTag = roomName ? `（${roomName}）` : '';
    const resolution = `协作室${roomTag}${verLabel}已修复并验收通过（系统自动标记）`;
    let resolvedCount = 0;
    for (const id of pendingIds) {
      try {
        if (await resolveOneFeedbackItem(id, resolution)) resolvedCount += 1;
      } catch { /* 忽略单条标记失败 */ }
    }
    if (resolvedCount > 0) {
      showToast(`✅ 已自动将 ${resolvedCount} 条问题反馈标记为「已解决」`, 'ok', 5200);
    }
  }

  window.dispatchFeedbackToCollab = async (brief, item) => {
    await openStudio(true);
    setTimeout(() => {
      const ta = $('#collab-prompt');
      if (!ta) return;
      const cur = ta.value.trim();
      ta.value = cur ? `${cur}\n\n${brief}` : String(brief || '');
      syncPromptHeight(ta);
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* 忽略 */ }
      const tag = item?.batch
        ? `（共 ${item.count || '多'} 条未解决）`
        : (item?.seq ? ` #${item.seq}` : '');
      showToast(`已将问题反馈${tag} 填入协作室输入框，确认目标后点「开始协作」即可`, 'ok', 4200);
    }, 180);
  };

  function remoteHeaderSig(r, meta) {
    if (!r) return '';
    const colSig = (r.collaborators || []).map((c) => `${c?.userId || ''}:${c?.status || ''}:${c?.permissionMode || ''}:${c?.allowWorkspaceRead ?? ''}:${c?.allowWorkspaceUpload ?? ''}`).join(',');
    return [
      r.id || '',
      r.name || '',
      r.workspaceDir || '',
      r.mode || '',
      r.enableReview ? 1 : 0,
      r.useWorktree ? 1 : 0,
      r.permissionMode || '',
      r.viewerRole || '',
      r.viewerUserId || '',
      r.coDefaultPermissionMode || '',
      r.allowCoWorkspaceUpload ? 1 : 0,
      r.allowCoWorkspaceRead ? 1 : 0,
      r.running ? 1 : 0,
      r.isRemote ? 1 : 0,
      meta?.hostOnline ? 1 : 0,
      colSig,
      r.pauseCoCommanders ? 1 : 0,
      r.autoSyncSharedRepo === false ? 0 : 1,
      r.sharedRepo?.remoteUrl || '',
    ].join('|');
  }

  function remoteInspectorSig(r) {
    if (!r) return '';
    return [
      studio.activeTab || 'deliverable',
      r.id || '',
      r.running ? 1 : 0,
      r.deliverable?.version || 0,
      (r.tasks || []).map((t) => `${t.id}:${t.status}:${String(t.output || '').length}`).join(','),
      (r.members || []).length,
      (r.sandboxEvents || []).length,
      (r.checkpoints || []).length,
    ].join('|');
  }

  function scheduleLiveWorkerLanesRender(immediate = false) {
    const now = Date.now();
    if (immediate || now - (studio.liveLanesLastRenderAt || 0) >= 400) {
      if (studio.liveLanesTimer) {
        clearTimeout(studio.liveLanesTimer);
        studio.liveLanesTimer = 0;
      }
      studio.liveLanesLastRenderAt = now;
      renderLiveWorkerLanes();
      return;
    }
    if (studio.liveLanesTimer) return;
    studio.liveLanesTimer = setTimeout(() => {
      studio.liveLanesTimer = 0;
      studio.liveLanesLastRenderAt = Date.now();
      renderLiveWorkerLanes();
    }, 400 - (now - (studio.liveLanesLastRenderAt || 0)));
  }

  function patchMessagesIncremental(rid, prevMsgs, nextMsgs, members) {
    const stream = $('#collab-stream');
    if (!stream || stream.querySelector('.collab-empty-card')) return false;
    if (!Array.isArray(nextMsgs) || !nextMsgs.length) return false;
    const rows = [...stream.querySelectorAll('.collab-msg[data-msg-id]:not([data-optimistic-user="1"])')];
    if (!rows.length) return false;

    const nextIndexById = new Map();
    nextMsgs.forEach((m, i) => {
      if (m && m.id) nextIndexById.set(m.id, i);
    });
    const lastRowId = rows[rows.length - 1]?.dataset?.msgId || '';
    if (!lastRowId || !nextIndexById.has(lastRowId)) return false;

    let prevPos = -1;
    const matchedRows = [];
    for (const row of rows) {
      const mid = row.dataset.msgId || '';
      const idx = nextIndexById.get(mid);
      if (idx === undefined || idx <= prevPos) return false;
      prevPos = idx;
      matchedRows.push({ row, mid, idx });
    }

    const prevById = new Map((prevMsgs || []).map((m) => [m?.id, m]));
    const wasNearBottom = studio.streamPinnedToBottom || isStreamNearBottom(stream);

    for (const { row, mid, idx } of matchedRows) {
      const nm = nextMsgs[idx];
      const pm = prevById.get(mid);
      if (
        pm
        && pm.text === nm.text
        && pm.status === nm.status
        && (pm.attachments?.length || 0) === (nm.attachments?.length || 0)
        && pm.usage?.summaryText === nm.usage?.summaryText
      ) {
        continue;
      }
      if (
        pm
        && pm.status === nm.status
        && nm.type !== 'usage-summary'
        && (pm.attachments?.length || 0) === (nm.attachments?.length || 0)
      ) {
        applyMessageDeltaDom(rid, mid);
      } else {
        row.replaceWith(buildMessageNode(nm, members, rid));
      }
    }

    const tail = nextMsgs.slice(prevPos + 1);
    if (tail.length) {
      if (tail.some((m) => m && m.type === 'user')) {
        stream.querySelectorAll('.collab-msg[data-optimistic-user="1"]').forEach((n) => n.remove());
      }
      const frag = document.createDocumentFragment();
      for (const m of tail) {
        frag.appendChild(buildMessageNode(m, members, rid));
      }
      stream.appendChild(frag);
    }

    if (wasNearBottom) {
      scrollStreamToBottom(stream);
    }
    return true;
  }

  let relayPending;
  function pollRelayProgressNow(options = {}) {
    const scope = () => JSON.stringify([studio.switchSeq, studio.viewMode, studio.activeGroup?.id,
      studio.activeDiscussionId, studio.currentRoom?.id, remoteCacheKey(studio.currentRoom?.id)]);
    const key = scope();
    if (relayPending?.key === key) {
      if (options.forceFull || options.forceMeta) {
        relayPending.next = {forceFull: !!(options.forceFull || relayPending.next?.forceFull),
          forceMeta: !!(options.forceMeta || relayPending.next?.forceMeta)};
      }
      return relayPending.job;
    }
    const entry = {key};
    relayPending = entry;
    const job = Promise.resolve().then(async () => {
      let request = options;
      while (request && studio.open && relayPending === entry && scope() === key) {
        await pollRelayOnce(request);
        request = entry.next;
        entry.next = null;
      }
    }).finally(() => { if (relayPending === entry) relayPending = null; });
    entry.job = job;
    return job;
  }
  async function pollRelayOnce({ forceMeta = false, forceFull = false } = {}) {
    if (!studio.open) return;
    const now = Date.now();
    if (forceMeta || now - (studio.lastMetaSyncAt || 0) >= 20000) {
      studio.lastMetaSyncAt = now;
      loadRelayAndSocialMeta().catch(() => {});
    }
    if (studio.viewMode === 'group-discussion' && studio.activeGroup?.id && studio.activeDiscussionId) {
      await openGroupDiscussion(studio.activeGroup.id, studio.activeDiscussionId, { silent: true }).catch(() => {});
    } else if (studio.viewMode === 'group-dashboard' && studio.activeGroup?.id) {
      await openGroupDashboard(studio.activeGroup.id, { silent: true }).catch(() => {});
    } else if (studio.currentRoom?.isRemote && studio.currentRoom?.id) {
      try {
        const rid = studio.currentRoom.id;
        const viewerKey = remoteCacheKey(rid);
        const switchSeq = studio.switchSeq;
        const tailLimit = forceFull ? 0 : Math.max(60, Number(studio.visibleMsgLimit) || 40);
        const qp = new URLSearchParams();
        if (tailLimit > 0) qp.set('tail', String(tailLimit));
        if (!forceFull) {
          const sv = Number(studio.remoteSnapshotVersionByRoom?.[rid]) || 0;
          const ss = Number(studio.latestSeqByRoom?.[rid]) || 0;
          const srRev = Number(studio.remoteStateRevByRoom?.[rid]) || 0;
          if (sv > 0) qp.set('sinceVersion', String(sv));
          if (ss > 0) qp.set('sinceSeq', String(ss));
          if (srRev > 0) qp.set('sinceRev', String(srRev));
        }
        const qs = qp.toString();
        const data = await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(rid)}/snapshot${qs ? '?' + qs : ''}`);
        if (!studio.open || switchSeq !== studio.switchSeq || studio.currentRoom?.id !== rid || viewerKey !== remoteCacheKey(rid)) return;
        const prevOnline = studio.remoteRoomMeta?.hostOnline;
        if (data?.meta) {
          studio.remoteRoomMeta = data.meta;
          if (Number.isFinite(Number(data.meta.latestSeq))) {
            studio.latestSeqByRoom[rid] = Number(data.meta.latestSeq);
          }
          if (Number.isFinite(Number(data.meta.snapshotVersion))) {
            studio.remoteSnapshotVersionByRoom[rid] = Number(data.meta.snapshotVersion);
          }
          if (Number.isFinite(Number(data.meta.stateRev))) {
            studio.remoteStateRevByRoom ||= {};
            studio.remoteStateRevByRoom[rid] = Number(data.meta.stateRev);
          }
        }
        const onlineChanged = prevOnline !== undefined && data?.meta?.hostOnline !== undefined && Boolean(prevOnline) !== Boolean(data.meta.hostOnline);
        if (data?.unchanged || !data?.room) {
          if (onlineChanged) renderRoomHeader();
          return;
        }

        const prevRoom = studio.currentRoom;
        const prevHeaderSig = remoteHeaderSig(prevRoom, { hostOnline: prevOnline });
        const prevInspectorSig = remoteInspectorSig(prevRoom);
        const prevMessages = prevRoom?.messages || [];
        const prevSig = roomRenderFingerprint(prevRoom);

        const remoteRole = data?.role === 'owner' ? 'owner' : 'co-commander';
        const nextSnap = {
          ...data.room,
          viewerRole: remoteRole,
          ...(data?.viewerUserId ? { viewerUserId: data.viewerUserId } : {}),
          isRemote: true,
        };
        if (data.meta?.hostName && !nextSnap.hostName) nextSnap.hostName = data.meta.hostName;
        studio.currentRoom = nextSnap;
        rememberRemoteRoom(rid, { ...nextSnap, _meta: data.meta || null });
        const nextSig = roomRenderFingerprint(nextSnap);
        if (nextSig === prevSig && !onlineChanged) return;
        studio.lastRenderedRoomSig = nextSig;

        if (nextSnap.supervisorState) renderSupervisorBar(nextSnap.supervisorState);
        else renderSupervisorBar(null);
        if (!$('#collab-queue-bar [data-q-edit-input]:focus')) renderQueueBar();
        updateRunningUi();

        if (onlineChanged || remoteHeaderSig(nextSnap, data.meta) !== prevHeaderSig) {
          renderRoomHeader();
        }
        if (!(studio.activeTab === 'roster' && studio.rosterDirty) && remoteInspectorSig(nextSnap) !== prevInspectorSig) {
          renderInspectorBody();
        }
        const patched = !forceFull && patchMessagesIncremental(rid, prevMessages, nextSnap.messages || [], nextSnap.members || []);
        if (!patched) {
          renderMessages({ preserveScroll: true });
        }
        scheduleLiveWorkerLanesRender(false);
      } catch { /* ignore transient relay poll errors */ }
    }
  }

  function ensureRelayPolling() {
    if (studio.relayPollTimer) clearInterval(studio.relayPollTimer);
    let tick = 0;
    studio.relayPollTimer = setInterval(() => {
      if (!studio.open || document.hidden) return;
      tick += 1;
      if (studio.currentRoom?.isRemote && studio.sseController && (Date.now() - (studio.lastRemoteSseEventAt || 0) < 18000) && tick % 3 !== 0) {
        return;
      }
      const needsFast = !studio.activeEngine
        || studio.currentRoom?.isRemote
        || studio.viewMode === 'group-dashboard'
        || studio.viewMode === 'group-discussion';
      if (needsFast || tick % 2 === 0) {
        pollRelayProgressNow().catch(() => {});
      }
    }, 8000);
    if (!window.__agentChatCollabVisHooked) {
      window.__agentChatCollabVisHooked = true;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden || !studio.open) return;
        const room = studio.currentRoom;
        // 仅在 SSE 已断线或处于重试态时重连，避免每次 Alt-Tab 切窗强杀健康连接并闪烁重建 DOM
        if (studio.viewMode === 'room' && room) {
          if (!studio.sseController || studio.sseRetryTimer) {
            stopEventStream();
            refreshRoomAndReconnect(room.id, Boolean(room.isRemote));
            loadRelayAndSocialMeta().catch(() => {});
          }
        } else {
          pollRelayProgressNow().catch(() => {});
        }
        if (room && !room.isRemote) refreshBenchmarkStatus(room.id).catch(() => {});
      });
      window.addEventListener('focus', () => {
        if (studio.open && studio.currentRoom && !studio.currentRoom.isRemote && studio.benchmarkState?.running) {
          refreshBenchmarkStatus(studio.currentRoom.id).catch(() => {});
        }
      });
    }
  }

  function stopEventStream() {
    if (studio.snapshotDebounceTimer) {
      clearTimeout(studio.snapshotDebounceTimer);
      studio.snapshotDebounceTimer = 0;
    }
    if (studio.sseRetryTimer) {
      clearTimeout(studio.sseRetryTimer);
      studio.sseRetryTimer = 0;
    }
    if (studio.sseController) {
      studio.sseController.abort();
      studio.sseController = null;
    }
  }

  // SSE gateways may send LF or CRLF, even split between byte chunks.
  async function readRoomEvents(body, signal, dispatch) {
    const reader = body.getReader(), decoder = new TextDecoder();
    const cancel = () => { reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, {once:true});
    let buffer = '', complete = false;
    try {
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) { complete=true;break; }
        if (signal.aborted) break;
        const from = Math.max(0,buffer.length-3);
        buffer += decoder.decode(chunk.value,{stream:true});
        const separator = /\r?\n\r?\n/g;
        separator.lastIndex = from;
        let match, start=0;
        while (!signal.aborted && (match=separator.exec(buffer))) {
          const block=buffer.slice(start,match.index);
          start=separator.lastIndex;
          if (block) dispatch(block);
        }
        if (start) buffer=buffer.slice(start);
        if (buffer.length>8*1024*1024) throw Error('协作室数据流异常，正在重新同步');
      }
    } finally {
      signal.removeEventListener('abort',cancel);
      if (!complete && !signal.aborted) cancel();
      reader.releaseLock();
    }
  }

  async function startEventStream(roomId, { isRemote = false } = {}) {
    stopEventStream();
    const controller = new AbortController();
    studio.sseController = controller;
    const streamKey=(isRemote?'remote:':'local:')+roomId;
    if(studio.sseRoomKey!==streamKey)studio.sseRetryAttempt=0;
    studio.sseRoomKey=streamKey;
    let endedUnexpectedly = false;
    const afterSeq = studio.latestSeqByRoom[roomId] || 0;
    studio.sseAfterSeqAtConnect = afterSeq;
    try {
      const { resp } = isRemote
        ? {
            resp: await platformFetch(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/events?afterSeq=${afterSeq}`, {
              method: 'GET',
              signal: controller.signal,
            }),
          }
        : await collabFetch(`/api/collab/rooms/${encodeURIComponent(roomId)}/events?afterSeq=${afterSeq}`, {
            method: 'GET',
            signal: controller.signal,
          });
      if (!resp.ok || !resp.body) {
        endedUnexpectedly = true;
      } else {
        await readRoomEvents(resp.body,controller.signal,block=>{
          studio.sseRetryAttempt=0;
          handleSseBlock(roomId,block);
        });
        endedUnexpectedly=!controller.signal.aborted;
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.warn('[collab-sse]', err.message);
        endedUnexpectedly = true;
      }
    }

    if (
      endedUnexpectedly
      && !controller.signal.aborted
      && studio.open
      && studio.currentRoom?.id === roomId
    ) {
      const attempt = Number(studio.sseRetryAttempt) || 0;
      const delayMs = Math.min(20000, 1800 * Math.pow(2, Math.min(attempt, 4))) + Math.floor(Math.random() * 400);
      studio.sseRetryAttempt = attempt + 1;
      studio.sseRetryTimer = setTimeout(() => {
        studio.sseRetryTimer = 0;
        refreshRoomAndReconnect(roomId, isRemote);
      }, delayMs);
    }
  }

  async function refreshRoomAndReconnect(roomId, isRemote) {
    const switchSeq = studio.switchSeq;
    const isCurrent = () => studio.open && studio.viewMode === 'room'
      && studio.switchSeq === switchSeq && studio.currentRoom?.id === roomId
      && Boolean(studio.currentRoom.isRemote) === isRemote;
    if (!isCurrent()) return;
    try {
      const tailLimit = isRemote ? Math.max(60, Number(studio.visibleMsgLimit) || 40) : 0;
      const fresh = isRemote
        ? await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/snapshot${tailLimit ? '?tail=' + tailLimit : ''}`)
        : await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}`);
      if (!isCurrent()) return;
      if (fresh?.room) {
        const remoteRole = isRemote
          ? (fresh?.role === 'owner' ? 'owner' : 'co-commander')
          : (fresh.room.viewerRole || 'owner');
        studio.currentRoom = {
          ...fresh.room,
          viewerRole: remoteRole,
          ...(fresh?.viewerUserId ? { viewerUserId: fresh.viewerUserId } : {}),
          isRemote,
        };
        if (isRemote) {
          studio.remoteRoomMeta = fresh.meta || studio.remoteRoomMeta;
          studio.latestSeqByRoom[roomId] = Number(fresh.meta?.latestSeq) || 0;
          studio.remoteSnapshotVersionByRoom[roomId] = Number(fresh.meta?.snapshotVersion) || 0;
          studio.remoteStateRevByRoom ||= {};
          studio.remoteStateRevByRoom[roomId] = Number(fresh.meta?.stateRev) || 0;
          rememberRemoteRoom(roomId, { ...studio.currentRoom, _meta: studio.remoteRoomMeta });
        } else {
          studio.roomCache.set(roomId, studio.currentRoom);
          if (!fresh.room.running) studio.trackedRunningRooms.delete(roomId);
        }
        studio.lastRenderedRoomSig = roomRenderFingerprint(studio.currentRoom);
        renderRoomHeader();
        renderRosterBar();
        renderMessages();
        syncRoomChannelUi();
        renderMentionBar();
        renderQueueBar();
        renderSupervisorBar(fresh.room.supervisorState || null);
        if (!(studio.activeTab === 'roster' && studio.rosterDirty)) renderInspectorBody();
        updateRunningUi();
        syncApprovalsFromRoom(fresh.room, { isRemote, fromCache: false });
      }
    } catch { /* Reconnect even when the snapshot request fails. */ }
    if (isCurrent()) startEventStream(roomId, { isRemote });
  }

  function clearStalePausedUi(room, { running = false, stageLabel = '' } = {}) {
    if (!room) return false;
    const staleSup = Boolean(room.supervisorState && /已暂停/.test(String(room.supervisorState.stage || '')));
    const changed = Boolean((running && !room.running) || room.pausedRun || staleSup);
    if (running) room.running = true;
    room.pausedRun = null;
    if (staleSup) {
      if (running) {
        room.supervisorState = {
          ...room.supervisorState,
          active: true,
          running: true,
          stage: stageLabel || '正在执行新一轮协作…',
          summary: '已收到新指令，正在运行中…',
          updatedAt: Date.now(),
        };
        renderSupervisorBar(room.supervisorState);
      } else {
        room.supervisorState = null;
        renderSupervisorBar(null);
      }
    }
    if (changed) updateRunningUi();
    return changed;
  }

  function handleSseBlock(roomId, block) {
    if (!studio.currentRoom || studio.currentRoom.id !== roomId) return;
    let eventName = 'message';
    let dataLine = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
    }
    if (!dataLine) return;
    let payload;
    try { payload = JSON.parse(dataLine); } catch { return; }
    if (eventName === 'resync') {
      // 服务端判定本端缺的区间已超出缓冲：整间重拉，避免"内容不同步"。
      studio.latestSeqByRoom[roomId] = Number(payload?.firstSeq) || studio.latestSeqByRoom[roomId] || 0;
      refreshRoomAndReconnect(roomId, Boolean(studio.currentRoom.isRemote));
      return;
    }
    const afterSeqAtConnect = Number(studio.sseAfterSeqAtConnect) || 0;

    const room = studio.currentRoom;
    if (room.isRemote && eventName !== 'hello') {
      studio.lastRemoteSseEventAt = Date.now();
    }
    if (Number(payload?.seq) > 0) {
      studio.latestSeqByRoom[roomId] = Math.max(studio.latestSeqByRoom[roomId] || 0, Number(payload.seq));
    }
    if (eventName === 'hello') {
      if (typeof payload.running === 'boolean') room.running = Boolean(payload.running);
      if (room.running) {
        clearStalePausedUi(room, { running: true });
      } else if ('pausedRun' in payload) {
        room.pausedRun = payload.pausedRun || null;
      }
      const serverLatest = Number(payload.latestSeq) || 0;
      const serverFirst = Number(payload.firstSeq) || 0;
      const seqReset = serverLatest > 0 && afterSeqAtConnect > 0 && serverLatest < afterSeqAtConnect;
      const overflowed = serverLatest > 0 && afterSeqAtConnect > 0
        && ((serverFirst > 0 && afterSeqAtConnect < serverFirst - 1) || (serverLatest - afterSeqAtConnect > 500));
      if (serverLatest > 0) studio.latestSeqByRoom[roomId] = serverLatest;
      if (seqReset || overflowed) {
        refreshRoomAndReconnect(roomId, studio.currentRoom?.isRemote || false);
        return;
      }
      if (typeof payload.hostOnline === 'boolean' && studio.remoteRoomMeta) {
        studio.remoteRoomMeta.hostOnline = payload.hostOnline;
        renderRoomHeader();
      }
      updateRunningUi();
    } else if (eventName === 'snapshot-updated') {
      if (studio.currentRoom?.isRemote && !studio.snapshotDebounceTimer) {
        studio.snapshotDebounceTimer = setTimeout(() => {
          studio.snapshotDebounceTimer = 0;
          if (studio.currentRoom?.isRemote && studio.currentRoom?.id === roomId) {
            pollRelayProgressNow().catch(() => {});
          }
        }, 1500);
      }
    } else if (eventName === 'room-deleted') {
      showToast('该协作室已在机主端删除', 'warn', 3500);
      loadRelayAndSocialMeta().catch(() => {});
    } else if (eventName === 'host-status') {
      if (studio.remoteRoomMeta) {
        studio.remoteRoomMeta.hostOnline = Boolean(payload.hostOnline);
        studio.remoteRoomMeta.lastHeartbeatAt = payload.lastHeartbeatAt || Date.now();
      }
      renderRoomHeader();
      renderRoomsList();
    } else if (eventName === 'queue-update') {
      room.commandQueue = Array.isArray(payload.commandQueue) ? payload.commandQueue : [];
      renderQueueBar();
      renderAssistantWfBar();
    } else if (eventName === 'collaborators-updated') {
      room.collaborators = Array.isArray(payload.collaborators) ? payload.collaborators : [];
      renderRoomHeader();
      updateRunningUi();
      renderMentionBar();
      syncCoPermissionUi();
    } else if (eventName === 'collab-policy-updated') {
      room.pauseCoCommanders = Boolean(payload.pauseCoCommanders);
      if (typeof payload.allowCoWorkspaceUpload === 'boolean') room.allowCoWorkspaceUpload = payload.allowCoWorkspaceUpload;
      if (typeof payload.allowCoWorkspaceRead === 'boolean') room.allowCoWorkspaceRead = payload.allowCoWorkspaceRead;
      if (payload.defaultCoCommanderDailyLimit !== undefined) room.defaultCoCommanderDailyLimit = payload.defaultCoCommanderDailyLimit;
      if (payload.coDefaultPermissionMode !== undefined) room.coDefaultPermissionMode = payload.coDefaultPermissionMode;
      renderRoomHeader();
      updateRunningUi();
      renderMentionBar();
      syncCoPermissionUi();
    } else if (eventName === 'workspace-file-uploaded') {
      if (typeof studio.refreshWorkspaceModal === 'function' && studio.currentRoom?.id === room.id) {
        studio.refreshWorkspaceModal();
      }
    } else if (eventName === 'artifact-published') {
      if (payload.artifact) {
        room.sharedArtifacts ||= [];
        if (!room.sharedArtifacts.some((a) => a.id === payload.artifact.id)) {
          room.sharedArtifacts.push(payload.artifact);
        }
      }
      if (studio.activeGroup) openGroupDashboard(studio.activeGroup.id, { silent: true }).catch(() => {});
    } else if (eventName === 'phase') {
      if (!room.runStartedAt) room.runStartedAt = Date.now();
      clearStalePausedUi(room, { running: true, stageLabel: payload?.label || '' });
      const bar = $('#collab-phase-bar');
      if (bar) {
        bar.classList.remove('hidden');
        bar.innerHTML = `<span class="collab-pulse"></span><span>${esc(payload.label || '正在协作中…')}</span>`;
      }
      updateRunningUi();
      renderAssistantWfBar();
    } else if (eventName === 'supervisor-progress') {
      room.supervisorState = payload && payload.active ? payload : null;
      if (payload && payload.running === true) {
        clearStalePausedUi(room, { running: true });
      }
      renderSupervisorBar(room.supervisorState);
      renderAssistantWfBar();
    } else if (eventName === 'supervisor-whip') {
      triggerSupervisorWhipAnimation(payload || {});
    } else if (eventName === 'benchmark-progress') {
      studio.benchmarkState = {
        roomId: room.id,
        running: true,
        roomRunning: Boolean(room.running),
        progress: payload || null,
        results: payload?.results || studio.benchmarkState?.results || [],
        at: studio.benchmarkState?.at || null,
        isolationLevel: payload?.isolationLevel || studio.benchmarkState?.isolationLevel || '',
        networkIsolated: payload?.networkIsolated !== undefined ? Boolean(payload.networkIsolated) : Boolean(studio.benchmarkState?.networkIsolated),
        error: '',
      };
      updateBenchmarkTopbarBtn();
      ensureBenchmarkPoll();
      if (document.getElementById('collab-benchmark-modal')) {
        renderBenchmarkModalBody();
      }
    } else if (eventName === 'benchmark-done') {
      if (room && payload?.lastBenchmark) {
        room.lastBenchmark = payload.lastBenchmark;
        if (studio.currentRoom && studio.currentRoom.id === room.id) {
          studio.currentRoom.lastBenchmark = payload.lastBenchmark;
        }
      }
      const nextResults = payload?.lastBenchmark?.results || payload?.results || studio.benchmarkState?.results || [];
      studio.benchmarkState = {
        roomId: room.id,
        running: false,
        roomRunning: Boolean(room.running),
        progress: null,
        error: payload?.ok === false && !payload?.stopped ? String(payload?.error || '测评失败') : '',
        results: nextResults,
        at: payload?.lastBenchmark?.at || Date.now(),
        isolationLevel: payload?.lastBenchmark?.isolationLevel || studio.benchmarkState?.isolationLevel || '',
        networkIsolated: payload?.lastBenchmark?.networkIsolated !== undefined
          ? Boolean(payload.lastBenchmark.networkIsolated)
          : Boolean(studio.benchmarkState?.networkIsolated),
      };
      studio.benchmarkSelectedIds = new Set(nextResults.map((x) => String(x.memberId)));
      updateBenchmarkTopbarBtn();
      ensureBenchmarkPoll();
      if (document.getElementById('collab-benchmark-modal')) {
        renderBenchmarkModalBody();
      }
      if (payload?.stopped) {
        showToast('⏹ 模型测评已中止', 'warn', 3200);
      } else if (payload?.ok === false && payload?.error) {
        showToast('模型测评失败：' + payload.error, 'error', 4500);
      } else {
        showToast('🧪 模型测评已在后台完成！点顶部「🧪 测评」可查看成绩并一键排班', 'ok', 5000);
      }
    } else if (eventName === 'message') {
      if (!room.messages) room.messages = [];
      if (!room.messages.some((m) => m.id === payload.id)) room.messages.push(payload);
      if (payload?.type === 'agent' && payload?.status === 'streaming') {
        clearStalePausedUi(room, { running: true });
      }
      const stream = $('#collab-stream');
      if (stream && payload.type === 'user') {
        stream.querySelectorAll('.collab-msg[data-optimistic-user="1"]').forEach((n) => n.remove());
      }
      const hasExisting = stream && stream.querySelector(`.collab-msg[data-msg-id="${CSS.escape(payload.id)}"]`);
      if (stream && !stream.querySelector('.collab-empty-card') && !hasExisting) {
        const wasNearBottom = studio.streamPinnedToBottom || isStreamNearBottom(stream);
        const node = buildMessageNode(payload, room.members || [], room.id);
        stream.appendChild(node);
        if (wasNearBottom) {
          const msgNodes = stream.querySelectorAll(':scope > .collab-msg');
          if (msgNodes.length > 150) {
            const excess = msgNodes.length - 150;
            for (let i = 0; i < excess; i += 1) msgNodes[i].remove();
          }
          scrollStreamToBottom(stream);
        } else {
          updateJumpBottomBtn(true);
        }
      } else {
        renderMessages();
      }
      renderLiveWorkerLanes();
    } else if (eventName === 'message-delta') {
      const target = (room.messages || []).find((m) => m.id === payload.id);
      const nextStatus = payload.status || target?.status;
      if (nextStatus === 'streaming' && (!target || target.type === 'agent')) {
        clearStalePausedUi(room, { running: true });
      }
      if (target) {
        const nextText = payload.text !== undefined ? payload.text : payload.fullText;
        if (nextText !== undefined) {
          target.text = nextText;
        } else if (typeof payload.append === 'string') {
          const cur = String(target.text || '');
          if (payload.baseLen === undefined || cur.length === payload.baseLen) {
            target.text = cur + payload.append;
          }
        }
        target.status = payload.status || target.status;
        if (payload.usage) target.usage = payload.usage;
        if (Array.isArray(payload.attachments)) target.attachments = payload.attachments;
        if (payload.lightFastRouted) target.lightFastRouted = true;
        if (payload.lightRouteReason !== undefined) target.lightRouteReason = payload.lightRouteReason;
        if (payload.userPrompt !== undefined) target.userPrompt = payload.userPrompt;
        if (payload.durationMs !== undefined) target.durationMs = payload.durationMs;
        if (payload.memberUsages !== undefined) target.memberUsages = payload.memberUsages;
        if (payload.totalTokens !== undefined) target.totalTokens = payload.totalTokens;
        if (payload.hasEstimated !== undefined) target.hasEstimated = payload.hasEstimated;
        if (payload.allEstimated !== undefined) target.allEstimated = payload.allEstimated;
        if (payload.meta) target.meta = { ...(target.meta || {}), ...payload.meta };
        const immediate = target.status === 'done' || target.status === 'error' || Array.isArray(payload.attachments) || payload.durationMs !== undefined;
        scheduleDeltaFlush(room.id, payload.id, immediate);
      } else if (studio.currentRoom?.isRemote) {
        pollRelayProgressNow().catch(() => {});
      }
    } else if (eventName === 'task-update' || eventName === 'task') {
      if (!room.tasks) room.tasks = [];
      const t = payload.task;
      if (t) {
        const idx = room.tasks.findIndex((x) => x.id === t.id);
        if (idx >= 0) room.tasks[idx] = t;
        else room.tasks.push(t);
        if (room.supervisorState) renderSupervisorBar(room.supervisorState);
        renderRosterBar();
        if (studio.activeTab === 'deliverable') renderInspectorBody();
      }
    } else if (eventName === 'sandbox-event') {
      if (!Array.isArray(room.sandboxEvents)) room.sandboxEvents = [];
      const ev = payload;
      if (ev && ev.id) {
        const idx = room.sandboxEvents.findIndex((x) => x && x.id === ev.id);
        if (idx >= 0) room.sandboxEvents[idx] = ev;
        else {
          room.sandboxEvents.push(ev);
          if (room.sandboxEvents.length > 60) room.sandboxEvents.splice(0, room.sandboxEvents.length - 60);
        }
      }
      if (Array.isArray(ev?.urls) && ev.urls.length) {
        if (!Array.isArray(room.sandboxUrls)) room.sandboxUrls = [];
        for (const u of ev.urls) {
          if (u) room.sandboxUrls = [u, ...room.sandboxUrls.filter((x) => x !== u)].slice(0, 12);
        }
      }
      scheduleSandboxRefresh();
    } else if (eventName === 'deliverable') {
      room.deliverable = payload;
      studio.selectedVersion = null;
      renderDeliverablePill();
      if (studio.activeTab === 'deliverable') renderInspectorBody();
    } else if (eventName === 'run-end') {
      room.running = false;
      room.pausedRun = payload?.paused ? (payload.pausedRun || room.pausedRun || null) : null;
      studio.trackedRunningRooms.delete(roomId);
      if (!studio.trackedRunningRooms.size) stopBgPoller();
      const bar = $('#collab-phase-bar');
      bar?.classList.add('hidden');
      updateRunningUi();
      renderRosterBar();
      renderLiveWorkerLanes();
      if (payload.runUsage) room.lastRunUsage = payload.runUsage;
      if (payload.contextStats) room.contextStats = payload.contextStats;
      if (payload.deliverable) {
        room.deliverable = payload.deliverable;
        studio.selectedVersion = null;
        studio.unreadDeliverableVer = Number(payload.deliverable.version || 0) || 0;
        if (studio.activeTab === 'deliverable') renderInspectorBody();
      } else if (room.deliverable && (payload.review || payload.evidence || payload.disagreements)) {
        room.deliverable = {
          ...room.deliverable,
          ...(payload.review ? { review: payload.review } : {}),
          ...(payload.evidence ? { evidence: payload.evidence } : {}),
          ...(Array.isArray(payload.disagreements) ? { disagreements: payload.disagreements } : {}),
        };
        if (studio.activeTab === 'deliverable') renderInspectorBody();
      }
      renderDeliverablePill();
      renderMetricPills();
      if (!room.isRemote && room.viewerRole !== 'co-commander') fetchQuotas(true);
      if (payload?.supervisorState) {
        room.supervisorState = payload.supervisorState;
      } else if (!payload?.paused && !payload?.stopped) {
        const tasks = Array.isArray(room.tasks) ? room.tasks : [];
        room.supervisorState = {
          ...room.supervisorState,
          active: true,
          running: false,
          percent: 100,
          doneTasks: tasks.filter((t) => t && t.status === 'done').length,
          totalTasks: tasks.length,
          stage: payload?.ok === false ? '本轮结束（含未通过项）' : '本轮已完成',
          summary: payload?.ok === false ? '流程已收尾，存在待关注项' : '全部任务与定稿已收尾完成',
        };
      }
      if (room.supervisorState) renderSupervisorBar(room.supervisorState);
      refreshAttentionInbox();
      if (payload.ok !== false && !payload.stopped) {
        pushRoomDoneNotice(roomId, room.name, payload.deliverable?.version || room.deliverable?.version || 1);
      }
      renderAssistantWfBar();
      void autoResolvePendingFeedbackForRoom(roomId, {
        ok: payload?.ok !== false,
        stopped: Boolean(payload?.stopped),
        paused: Boolean(payload?.paused),
        deliverableVer: payload?.deliverable?.version || room.deliverable?.version || 1,
        roomName: room.name,
      });
    } else if (eventName === 'assistant-turn-start') {
      const th = ensureClientAssistantThread(room);
      th.running = true;
      th.activeTurnId = payload?.turnId || '';
      if (payload?.userMessage && !th.messages.some((x) => x.id === payload.userMessage.id)) {
        th.messages.push(payload.userMessage);
      }
      if (payload?.assistantMessage && !th.messages.some((x) => x.id === payload.assistantMessage.id)) {
        th.messages.push(payload.assistantMessage);
      }
      if (getActiveRoomChannel(room) === 'assistant') {
        renderAssistantStream();
        updateRunningUi();
      }
    } else if (eventName === 'assistant-message-delta') {
      const th = ensureClientAssistantThread(room);
      const target = th.messages.find((x) => x && x.id === payload?.id);
      if (target && (typeof payload?.fullText === 'string' || payload?.delta)) {
        target.text = typeof payload.fullText === 'string' ? payload.fullText : `${target.text || ''}${payload.delta}`;
        if (getActiveRoomChannel(room) === 'assistant') {
          studio.pendingAssistantDelta = target;
          if (!studio.assistantDeltaTimer && !studio.assistantDeltaRaf) {
            const elapsed = Date.now() - (studio.lastAssistantDeltaRenderAt || 0);
            const delay = elapsed >= 120 ? 0 : (120 - elapsed);
            const schedulePaint = () => {
              studio.assistantDeltaTimer = 0;
              studio.assistantDeltaRaf = requestAnimationFrame(() => {
                studio.assistantDeltaRaf = 0;
                studio.lastAssistantDeltaRenderAt = Date.now();
                const pending = studio.pendingAssistantDelta;
                studio.pendingAssistantDelta = null;
                if (!pending || !studio.open || studio.currentRoom?.id !== room.id || getActiveRoomChannel(room) !== 'assistant') return;
                const aStream = $('#collab-assistant-stream');
                const nearBottom = aStream ? isStreamNearBottom(aStream, 140) : false;
                const bodyEl = $(`#collab-assistant-stream [data-amsg-id="${CSS.escape(pending.id)}"] .collab-msg-body`);
                if (bodyEl) {
                  bodyEl.innerHTML = renderAssistantMessageBodyHtml(pending);
                  if (aStream && nearBottom) aStream.scrollTop = aStream.scrollHeight;
                } else {
                  renderAssistantStream();
                }
              });
            };
            if (delay > 0) {
              studio.assistantDeltaTimer = setTimeout(schedulePaint, delay);
            } else {
              schedulePaint();
            }
          }
        }
      }
    } else if (eventName === 'assistant-turn-end') {
      const th = ensureClientAssistantThread(room);
      th.running = false;
      th.activeTurnId = '';
      if (payload?.proposal?.id) {
        th.proposals[payload.proposal.id] = payload.proposal;
      }
      if (payload?.message) {
        const idx = th.messages.findIndex((x) => x && x.id === payload.message.id);
        if (idx >= 0) th.messages[idx] = payload.message;
        else th.messages.push(payload.message);
      }
      if (payload?.noteMessage && !th.messages.some((x) => x.id === payload.noteMessage.id)) {
        th.messages.push(payload.noteMessage);
      }
      if (payload?.configChange?.id) th.configChanges[payload.configChange.id] = payload.configChange;
      if (payload?.configMessage && !th.messages.some((x) => x.id === payload.configMessage.id)) {
        th.messages.push(payload.configMessage);
      }
      if (payload?.comfyAction?.id) th.comfyActions[payload.comfyAction.id] = payload.comfyAction;
      if (payload?.comfyMessage && !th.messages.some((x) => x.id === payload.comfyMessage.id)) {
        th.messages.push(payload.comfyMessage);
      }
      if (payload?.roomConfigChanged) void refreshRoomConfigFromServer(room.id);
      if (payload?.comfyWorkflowChanged) window.AgentChatComfyStudio?.refreshCollabPanel?.(room.id);
      if (payload?.workflowStatus?.running) {
        room.running = true;
        if (!room.runStartedAt) room.runStartedAt = payload.workflowStatus.startedAt || Date.now();
        trackRunningRoom(room.id, room.name || '协作室', room.deliverable?.version || 0);
      }
      if (getActiveRoomChannel(room) === 'assistant') {
        renderAssistantStream();
        renderAssistantWfBar();
        updateRunningUi();
      }
    } else if (eventName === 'assistant-settings-updated') {
      const th = ensureClientAssistantThread(room);
      th.dispatchMode = payload?.dispatchMode === 'auto' ? 'auto' : 'confirm';
      if (payload?.configMode) th.configMode = payload.configMode === 'confirm' ? 'confirm' : 'auto';
      const chk = $('#collab-assistant-autodisp-chk');
      if (chk) chk.checked = th.dispatchMode === 'auto';
      const cfgChk = $('#collab-assistant-autocfg-chk');
      if (cfgChk) cfgChk.checked = th.configMode !== 'confirm';
    } else if (eventName === 'assistant-config-updated') {
      const th = ensureClientAssistantThread(room);
      if (payload?.change?.id) th.configChanges[payload.change.id] = payload.change;
      if (payload?.message && !th.messages.some((x) => x.id === payload.message.id)) th.messages.push(payload.message);
      if (getActiveRoomChannel(room) === 'assistant') renderAssistantStream();
      if (payload?.roomConfigChanged) void refreshRoomConfigFromServer(room.id);
    } else if (eventName === 'assistant-comfy-updated') {
      const th = ensureClientAssistantThread(room);
      if (payload?.action?.id) th.comfyActions[payload.action.id] = payload.action;
      if (payload?.message && !th.messages.some((x) => x.id === payload.message.id)) th.messages.push(payload.message);
      if (getActiveRoomChannel(room) === 'assistant') renderAssistantStream();
      if (payload?.comfyWorkflowChanged || payload?.jobId) window.AgentChatComfyStudio?.refreshCollabPanel?.(room.id);
    } else if (eventName === 'assistant-proposal-updated') {
      const th = ensureClientAssistantThread(room);
      if (payload?.proposal?.id) {
        th.proposals[payload.proposal.id] = payload.proposal;
      }
      if (payload?.noteMessage && !th.messages.some((x) => x.id === payload.noteMessage.id)) {
        th.messages.push(payload.noteMessage);
      }
      if (payload?.workflowStatus?.running) {
        room.running = true;
      }
      if (getActiveRoomChannel(room) === 'assistant') {
        renderAssistantStream();
        renderAssistantWfBar();
      }
      updateRunningUi();
    } else if (eventName === 'assistant-digest') {
      const th = ensureClientAssistantThread(room);
      if (payload?.digest?.runId) {
        const existingIdx = th.digests.findIndex((d) => d && d.runId === payload.digest.runId);
        if (existingIdx >= 0) th.digests[existingIdx] = payload.digest;
        else th.digests.push(payload.digest);
      }
      if (payload?.message && !th.messages.some((x) => x.id === payload.message.id)) {
        th.messages.push(payload.message);
      }
      if (getActiveRoomChannel(room) === 'assistant') {
        renderAssistantStream();
        renderAssistantWfBar();
      } else if (payload?.digest?.title) {
        showToast(`📬 个人助手收到工作流交卷回报：${payload.digest.title}`, 'ok', 4200);
      }
    } else if (eventName === 'assistant-reset') {
      const th = ensureClientAssistantThread(room);
      th.messages = [];
      th.proposals = {};
      th.configChanges = {};
      th.comfyActions = {};
      th.running = false;
      th.activeTurnId = '';
      if (getActiveRoomChannel(room) === 'assistant') {
        renderAssistantStream();
        updateRunningUi();
      }
    } else if (eventName === 'auto-update') {
      room.lastAutoUpdateResult = payload || null;
      if (payload?.applied === true) {
        const banner = $('#collab-bridge-banner');
        if (banner) {
          banner.hidden = false;
          banner.innerHTML = `<span>✨ 本机协作室界面已自动更新并校验通过</span><button type="button" class="collab-btn sm primary" id="cb-reload-now" style="margin-left:8px;">🔄 立即刷新生效</button>`;
          const rb = $('#cb-reload-now', banner);
          if (rb) rb.onclick = () => window.location.reload();
        }
        showToast('本机界面已自动更新，点击上方「立即刷新生效」即可看到新版', 'ok', 5000);
      }
    } else if (eventName === 'approval-request') {
      showApprovalModal(payload);
      renderInboxBadge();
    } else if (eventName === 'approval-resolved') {
      const id = String(payload?.approvalId || '');
      if (id) {
        rememberResolvedApproval(id);
        dropApprovalFromQueue(id, { rememberResolved: true });
      }
      renderInboxBadge();
    } else if (eventName === 'error') {
      pushUiNotice(payload.message || '执行异常');
    }
  }

  function findParallelModelConflict({ mode = 'orchestrated', members = [] } = {}) {
    if (mode === 'pipeline') return null;
    const enabled = (Array.isArray(members) ? members : []).filter((m) => m && m.enabled !== false);
    const pool = mode === 'parallel-synth'
      ? enabled.filter((m) => m.role !== 'backup')
      : enabled.filter((m) => ['worker-strong', 'worker-light', 'worker'].includes(m.role || 'worker'));
    if (pool.length < 2) return null;

    const apiBots = studio.harnesses?.apiBots || [];
    const seenExact = new Map();
    let seenAgy = null;
    for (const m of pool) {
      const kind = String(m.kind || '').trim().toLowerCase();
      if (!kind) continue;
      const botObj = kind === 'apibot' ? apiBots.find((b) => b.id === m.botId) : null;
      const modelRaw = String(resolveEffectiveMemberModel(m) || botObj?.model || '').trim();
      const model = modelRaw.toLowerCase();
      const scope = kind === 'apibot'
        ? String(m.botId || '').trim()
        : (kind === 'http-openai' ? String(m.baseUrl || '').trim().toLowerCase() : '');

      if (kind === 'agy-cli') {
        if (seenAgy) {
          return {
            first: seenAgy,
            second: m,
            isAgyConcurrent: true,
            detail: `「${seenAgy.name}」与「${m.name}」均使用 Antigravity (agy-cli)${modelRaw ? ` · ${modelRaw}` : ''}`,
          };
        }
        seenAgy = m;
      }

      const key = `${kind}|${scope}|${model}`;
      const prev = seenExact.get(key);
      if (prev) {
        const label = modelRaw || botObj?.name || kind;
        return {
          first: prev,
          second: m,
          isAgyConcurrent: false,
          detail: `「${prev.name}」与「${m.name}」重复使用了相同的 ${kind} (${label})`,
        };
      }
      seenExact.set(key, m);
    }
    return null;
  }

  function showParallelConflictModal(conflict) {
    if (!conflict) return;
    const sec = $('#workspace-collab');
    if (!sec) {
      showToast(conflict.detail, 'error', 6000);
      return;
    }
    sec.querySelectorAll('.collab-conflict-backdrop').forEach((n) => n.remove());
    const backdrop = document.createElement('div');
    backdrop.className = 'collab-approval-backdrop collab-conflict-backdrop';
    backdrop.innerHTML = `
      <div class="collab-approval-modal" role="alertdialog" aria-label="禁止并行同模型冲突">
        <div class="collab-approval-head">
          <span>🚫 禁止并行成员使用同一模型 / 同账号</span>
        </div>
        <div class="collab-approval-reason">
          检测到冲突：<b>${esc(conflict.detail || '')}</b>
        </div>
        <div class="collab-approval-cmd" style="font-family:inherit;white-space:normal;">
          <p style="margin:0 0 6px;"><b>为什么不能这样配置：</b></p>
          <p style="margin:0 0 4px;">1. <b>触发并发 429 多倍扣费</b>：两个并行成员同时打向同一模型/同一 Antigravity 账号，极易撞 429 限流重试（部分 CLI 并发 429 会触发 <b>2.6 倍以上额度消耗</b>）。</p>
          <p style="margin:0 0 8px;">2. <b>无法省钱互补</b>：并行用完全一样的模型失去了「强模型攻坚 + 便宜模型干杂活」的分工意义。</p>
          <p style="margin:0;"><b>怎么解决：</b>请在右侧「成员与模型」中把其中一位换成其他厂商/模型（如强执行用 Codex/Agy，弱执行用 DeepSeek/GLM 等 API），或把顶部协作方式改为串行的「依次接力」。</p>
        </div>
        <div class="collab-approval-actions">
          <button type="button" class="collab-btn sm primary" id="collab-conflict-ok">知道了，去修改</button>
        </div>
      </div>
    `;
    const close = () => backdrop.remove();
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
    $('#collab-conflict-ok', backdrop).onclick = close;
    sec.appendChild(backdrop);
  }

  function summarizeApprovalCommandZh(cmd, reason = '') {
    const s = String(cmd || '').trim();
    if (!s) return reason || '准备执行系统命令';
    const unquoted = s
      .replace(/'(?:\\.|[^'])*'/g, "''")
      .replace(/"(?:\\.|[^"])*"/g, '""');
    const actions = [];
    if (/\b(?:rm|remove-item|del|erase|rd|rmdir)\b/i.test(unquoted)) actions.push('删除文件或目录');
    if (/\bgit\s+(?:reset\s+--hard|clean|push)\b/i.test(unquoted)) actions.push('执行破坏性 Git 操作（重置/清理/强制推送）');
    if (/\b(?:stop-process|taskkill|kill(?:\s+-9)?|systemctl\s+(?:stop|restart|disable))\b/i.test(unquoted)) actions.push('停止或重启系统进程或后台服务');
    if (/^\s*(?:ssh|scp)\b|(?:^|[;&|]\s*)(?:ssh|scp)\b/i.test(unquoted)) actions.push('连接远程服务器或传输文件');
    if (/(?:^|[;&|]\s*)npm\s+publish\b/i.test(unquoted)) actions.push('公开发布 npm 包');
    if (/\b(?:get-content|select-string|findstr|grep|cat|type)\b/i.test(unquoted)) actions.push('读取或检索文件内容');
    if (!actions.length) actions.push(reason ? `触发「${reason}」的系统命令` : '执行需要确认的系统命令');

    const details = [];
    const remoteTargets = [...new Set((s.match(/\b[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\b/g) || []).slice(0, 2))];
    if (remoteTargets.length) details.push(`涉及远端目标：${remoteTargets.join('、')}`);
    const pathMatches = [...new Set(
      (s.match(/(?:[A-Za-z]:\\[^\s'"`;,|&<>()]+|\/(?:[\w.-]+\/)+[\w.-]+)/g) || [])
        .map((p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop())
        .filter(Boolean)
        .slice(0, 3)
    )];
    if (pathMatches.length) details.push(`涉及路径/文件：${pathMatches.join('、')}`);
    const procMatch = s.match(/(?:stop-process[^\n]*-name|-im|systemctl\s+(?:stop|restart|disable))\s+['"]?([A-Za-z0-9._-]+)['"]?/i);
    if (procMatch?.[1]) details.push(`涉及进程/服务：${procMatch[1]}`);
    if (/\bgit\s+reset\s+--hard\b/i.test(s)) details.push('会将当前分支强制回退，未提交修改将被覆盖');
    else if (/\bgit\s+clean\b/i.test(s)) details.push('会永久清理未跟踪文件');
    else if (/\bgit\s+push\b[^\n]*(?:-f|--force)/i.test(s)) details.push('会强制覆盖远程仓库提交历史');

    const lines = [`模型请求执行：${actions.join('，')}。`];
    if (details.length) lines.push(details.join('；') + '。');
    return lines.join('\n');
  }

  function prunePendingApprovalFromRoomCaches(approvalId) {
    const id = String(approvalId || '').trim();
    if (!id) return;
    const strip = (roomObj) => {
      if (roomObj && Array.isArray(roomObj.pendingApprovals) && roomObj.pendingApprovals.some((x) => x?.approvalId === id)) {
        roomObj.pendingApprovals = roomObj.pendingApprovals.filter((x) => x?.approvalId !== id);
      }
    };
    strip(studio.currentRoom);
    for (const r of studio.rooms || []) strip(r);
    if (studio.roomCache instanceof Map) {
      for (const r of studio.roomCache.values()) strip(r);
    }
  }

  function rememberResolvedApproval(approvalId) {
    const id = String(approvalId || '').trim();
    if (!id) return;
    studio.resolvedApprovalIds ||= new Set();
    if (!studio.resolvedApprovalIds.has(id)) {
      studio.resolvedApprovalIds.add(id);
      if (studio.resolvedApprovalIds.size > 200) {
        const oldest = studio.resolvedApprovalIds.values().next().value;
        if (oldest) studio.resolvedApprovalIds.delete(oldest);
      }
    }
    studio.dismissedApprovalIds?.delete(id);
    studio.resolvingApprovalIds?.delete(id);
    prunePendingApprovalFromRoomCaches(id);
  }

  function clearApprovalBackdropDom() {
    if (studio.approvalKeyHandler) {
      document.removeEventListener('keydown', studio.approvalKeyHandler, true);
      studio.approvalKeyHandler = null;
    }
    const sec = $('#workspace-collab');
    sec?.querySelectorAll('.collab-approval-backdrop:not(.collab-conflict-backdrop)').forEach((n) => n.remove());
  }

  function dismissApprovalModal(approvalId) {
    const id = String(approvalId || '').trim();
    if (id) {
      studio.dismissedApprovalIds ||= new Set();
      studio.dismissedApprovalIds.add(id);
    }
    clearApprovalBackdropDom();
    if ((studio.approvalQueue || []).some((x) => x?.approvalId === id)) {
      showToast('已收起确认弹窗，可随时从右上角待办重新打开处理', 'info', 3200);
    }
  }

  function nextAutoOpenApproval() {
    return (studio.approvalQueue || []).find((x) => (
      x?.approvalId
      && !studio.resolvedApprovalIds?.has(x.approvalId)
      && !studio.dismissedApprovalIds?.has(x.approvalId)
    )) || null;
  }

  function isSameApprovalSignature(a, b) {
    if (!a || !b) return false;
    if (a.approvalId && b.approvalId && a.approvalId === b.approvalId) return true;
    return String(a.roomId || '') === String(b.roomId || '')
      && String(a.kind || 'command') === String(b.kind || 'command')
      && String(a.actorName || '') === String(b.actorName || '')
      && String(a.toolName || '') === String(b.toolName || '')
      && String(a.command || '') === String(b.command || '')
      && String(a.reason || '') === String(b.reason || '')
      && String(a.summaryZh || '') === String(b.summaryZh || '');
  }

  function syncApprovalsFromRoom(roomObj, { isRemote = false, fromCache = false } = {}) {
    if (isRemote || !roomObj || roomObj.viewerRole === 'co-commander') {
      studio.approvalQueue = [];
      clearApprovalBackdropDom();
      return;
    }
    const resolvedSet = studio.resolvedApprovalIds || new Set();
    const serverList = (Array.isArray(roomObj.pendingApprovals) ? roomObj.pendingApprovals : [])
      .filter((x) => x?.approvalId && !resolvedSet.has(x.approvalId));
    if (!fromCache) {
      const serverIds = new Set(serverList.map((x) => x.approvalId));
      const staleIds = (studio.approvalQueue || [])
        .filter((x) => (!x.roomId || x.roomId === roomObj.id) && !serverIds.has(x.approvalId))
        .map((x) => x.approvalId);
      staleIds.forEach((id) => {
        rememberResolvedApproval(id);
        dropApprovalFromQueue(id, { rememberResolved: true });
      });
    }
    serverList.forEach((item) => showApprovalModal(item));
  }

  function showApprovalModal(req, { forceOpen = false } = {}) {
    if (!req || !req.approvalId || !studio.currentRoom) return;
    if (studio.resolvedApprovalIds?.has(req.approvalId)) return;
    const sec = $('#workspace-collab');
    if (!sec) return;
    if (!studio.approvalQueue) studio.approvalQueue = [];
    const normalizedReq = { ...req, roomId: req.roomId || studio.currentRoom?.id || '' };
    const isNewItem = !studio.approvalQueue.some((x) => isSameApprovalSignature(x, normalizedReq));
    if (isNewItem) {
      studio.approvalQueue.push(normalizedReq);
    }
    if (forceOpen) studio.dismissedApprovalIds?.delete(req.approvalId);
    if (isNewItem && (document.visibilityState !== 'visible' || !studio.open || studio.dockedChat?.collapsed)) {
      const roomLabel = studio.currentRoom?.id === normalizedReq.roomId ? (studio.currentRoom?.name || '协作室') : '协作室';
      try {
        window.AgentChatNotify?.({
          eventId: `collab-approval:${normalizedReq.approvalId}`,
          title: `协作待确认 · ${roomLabel}`,
          body: `${normalizedReq.actorName || '执行师'}：${normalizedReq.summaryZh || normalizedReq.reason || '等待你的授权'}`,
          category: 'collab',
          urgent: true,
        });
      } catch {}
    }
    const existing = sec.querySelector('.collab-approval-backdrop:not(.collab-conflict-backdrop)');
    if (existing) {
      // 已有弹窗在显示：只更新「还有 N 项待确认」计数，集中处理，不再覆盖掉前一个
      const cnt = existing.querySelector('.collab-approval-queue');
      const rest = studio.approvalQueue.length - 1;
      if (cnt) {
        cnt.hidden = rest <= 0;
        cnt.textContent = `还有 ${rest} 项待确认`;
      }
      return;
    }
    const target = forceOpen ? normalizedReq : nextAutoOpenApproval();
    if (target) renderApprovalModal(target);
  }

  function dropApprovalFromQueue(approvalId, { rememberResolved = false } = {}) {
    if (rememberResolved) rememberResolvedApproval(approvalId);
    if (!studio.approvalQueue) studio.approvalQueue = [];
    studio.approvalQueue = studio.approvalQueue.filter((x) => x.approvalId !== approvalId);
    const sec = $('#workspace-collab');
    const shown = sec?.querySelector('.collab-approval-backdrop:not(.collab-conflict-backdrop)');
    if (shown && shown.dataset.approvalId === approvalId) {
      clearApprovalBackdropDom();
      const next = nextAutoOpenApproval();
      if (next) renderApprovalModal(next);
    } else if (shown) {
      const cnt = shown.querySelector('.collab-approval-queue');
      const rest = studio.approvalQueue.length - 1;
      if (cnt) {
        cnt.hidden = rest <= 0;
        cnt.textContent = `还有 ${rest} 项待确认`;
      }
    }
  }

  function renderApprovalModal(req) {
    const sec = $('#workspace-collab');
    if (!sec || !req) return;
    clearApprovalBackdropDom();

    const roomId = req.roomId || studio.currentRoom?.id;
    const kind = String(req.kind || 'command');
    const meta = req.meta && typeof req.meta === 'object' ? req.meta : {};
    const summaryZh = String(req.summaryZh || '').trim() || summarizeApprovalCommandZh(req.command, req.reason);
    const rest = (studio.approvalQueue?.length || 1) - 1;
    const backdrop = document.createElement('div');
    backdrop.className = 'collab-approval-backdrop';
    backdrop.dataset.approvalId = req.approvalId;
    const isCoCmdApproval = req.toolName === 'co-command';

    let bodyHtml = '';
    if (kind === 'plan-dispatch') {
      const tasks = Array.isArray(meta.tasks) ? meta.tasks : [];
      const tasksHtml = tasks.length
        ? `<div class="collab-approval-plan-box">${tasks.map((t, idx) => `
            <div class="collab-approval-plan-item">
              <div><b>${idx + 1}. @${esc(t.assigneeName || '执行师')}</b> — ${esc(t.title || '子任务')}</div>
              ${Array.isArray(t.files) && t.files.length ? `<div class="collab-approval-plan-files">${t.files.map((f) => `<span class="collab-approval-file-tag">${esc(f)}</span>`).join('')}</div>` : ''}
              ${t.instruction ? `<div style="color:var(--airy-ink-muted);white-space:pre-wrap;">${esc(String(t.instruction).slice(0, 320))}</div>` : ''}
            </div>
          `).join('')}</div>`
        : `<div class="collab-approval-summary-zh">${esc(summaryZh).replace(/\n/g, '<br>')}</div>`;
      bodyHtml = `
        <div class="collab-approval-head">
          <span>📋 规划审阅 · 闸门 1：审批主控派活方案（第 ${esc(meta.round || 1)}/${esc(meta.maxRounds || 5)} 轮）</span>
          <span style="display:flex;gap:6px;align-items:center;">
            <span class="collab-approval-queue" ${rest > 0 ? '' : 'hidden'}>还有 ${rest} 项待确认</span>
            <span class="collab-role-pill">${esc(req.actorName || '主控')}</span>
            <button type="button" class="collab-approval-close" data-dismiss-approval title="收起弹窗（可稍后在待办处理）" aria-label="关闭弹窗">✕</button>
          </span>
        </div>
        <div class="collab-approval-reason">当前处于规划审阅（零文件改动），请先核查主控拆解的分工与拟定范围：</div>
        ${tasksHtml}
        <textarea id="collab-approval-feedback" class="collab-approval-feedback" rows="2" placeholder="若选「要求修订」，请在此填写修改建议（例如：拆分模块、更换负责人或限定文件）…"></textarea>
        <div class="collab-approval-actions">
          <button type="button" class="collab-btn sm primary" data-decision="approve">✅ 批准派活（进入成员提交计划）</button>
          <button type="button" class="collab-btn sm" data-decision="revise">✏️ 要求修订</button>
          <button type="button" class="collab-btn sm danger" data-decision="reject">❌ 否决并取消本轮</button>
        </div>
      `;
    } else if (kind === 'plan-execution') {
      const files = Array.isArray(meta.approvedFiles) ? meta.approvedFiles : [];
      const workerPlans = Array.isArray(meta.workerPlans) ? meta.workerPlans : [];
      const wpHtml = workerPlans.map((wp, idx) => `
        <div class="collab-approval-plan-item">
          <div><b>${idx + 1}. @${esc(wp.assigneeName || '执行师')}</b> · ${esc(wp.taskTitle || '')}</div>
          ${wp.summary ? `<div>${esc(wp.summary)}</div>` : ''}
          ${Array.isArray(wp.plannedFiles) && wp.plannedFiles.length ? `<div class="collab-approval-plan-files">${wp.plannedFiles.map((f) => `<span class="collab-approval-file-tag">${esc(f)}</span>`).join('')}</div>` : ''}
          ${Array.isArray(wp.steps) && wp.steps.length ? `<div style="color:var(--airy-ink-muted);">步骤：${esc(wp.steps.join(' → '))}</div>` : ''}
          ${Array.isArray(wp.risks) && wp.risks.length ? `<div style="color:var(--lx-warn,#b45309);">风险：${esc(wp.risks.join('；'))}</div>` : ''}
        </div>
      `).join('');
      bodyHtml = `
        <div class="collab-approval-head">
          <span>📋 规划审阅 · 闸门 2：审批成员执行计划与白名单（第 ${esc(meta.round || 1)}/${esc(meta.maxRounds || 5)} 轮）</span>
          <span style="display:flex;gap:6px;align-items:center;">
            <span class="collab-approval-queue" ${rest > 0 ? '' : 'hidden'}>还有 ${rest} 项待确认</span>
            <span class="collab-role-pill">${esc(req.actorName || '主控')}</span>
            <button type="button" class="collab-approval-close" data-dismiss-approval title="收起弹窗（可稍后在待办处理）" aria-label="关闭弹窗">✕</button>
          </span>
        </div>
        <div class="collab-approval-reason">已汇总各执行成员的只读方案；批准后将锁定以下 <b>${files.length}</b> 个文件为可修改白名单：</div>
        ${files.length ? `<div class="collab-approval-plan-files">${files.map((f) => `<span class="collab-approval-file-tag">${esc(f)}</span>`).join('')}</div>` : ''}
        <div class="collab-approval-plan-box">
          ${wpHtml || `<div>${esc(summaryZh).replace(/\n/g, '<br>')}</div>`}
        </div>
        <details class="collab-approval-raw">
          <summary>查看主控整理汇总全文</summary>
          <pre class="collab-approval-cmd">${esc(summaryZh || '')}</pre>
        </details>
        <textarea id="collab-approval-feedback" class="collab-approval-feedback" rows="2" placeholder="若选「要求修订」，请在此填写要调整的文件范围、步骤或测试要求…"></textarea>
        <div class="collab-approval-actions">
          <button type="button" class="collab-btn sm primary" data-decision="approve">✅ 批准计划并锁白名单开工</button>
          <button type="button" class="collab-btn sm" data-decision="revise">✏️ 要求修订计划</button>
          <button type="button" class="collab-btn sm danger" data-decision="reject">❌ 否决并取消本轮</button>
        </div>
      `;
    } else if (kind === 'plan-scope-deviation') {
      const targetFiles = Array.isArray(meta.files) && meta.files.length
        ? meta.files
        : (meta.file ? [meta.file] : (req.command ? [req.command] : []));
      const whitelist = Array.isArray(meta.approvedFiles) ? meta.approvedFiles : [];
      const intentText = String(meta.intentReason || summaryZh || '').trim();
      bodyHtml = `
        <div class="collab-approval-head">
          <span>🚨 规划审阅 · 闸门 3：计划外修改裁决</span>
          <span style="display:flex;gap:6px;align-items:center;">
            <span class="collab-approval-queue" ${rest > 0 ? '' : 'hidden'}>还有 ${rest} 项待确认</span>
            <span class="collab-role-pill">${esc(req.actorName || '执行师')}</span>
            <button type="button" class="collab-approval-close" data-dismiss-approval title="收起弹窗（可稍后在待办处理）" aria-label="关闭弹窗">✕</button>
          </span>
        </div>
        <div class="collab-approval-reason">监工拦截了不在已批准白名单中的修改目标（已暂停，等待你的裁决）：</div>
        <div class="collab-approval-plan-files">${targetFiles.map((f) => `<span class="collab-approval-file-tag">${esc(f)}</span>`).join('')}</div>
        <div class="collab-approval-summary-zh"><b>成员意图与影响说明：</b><br>${esc(intentText).replace(/\n/g, '<br>')}</div>
        ${whitelist.length ? `<div style="font-size:11.5px;color:var(--airy-ink-muted);">当前白名单：${whitelist.map((f) => `<code>${esc(f)}</code>`).join('、')}</div>` : ''}
        ${meta.preview ? `<details class="collab-approval-raw"><summary>查看变更摘要预览</summary><pre class="collab-approval-cmd">${esc(meta.preview)}</pre></details>` : ''}
        <div class="collab-approval-actions">
          <button type="button" class="collab-btn sm primary" data-decision="approve">✅ 批准修改并扩入白名单</button>
          <button type="button" class="collab-btn sm danger" data-decision="reject">🛡️ 驳回并回滚/阻止修改</button>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="collab-approval-head">
          <span>${isCoCmdApproval ? '🛡️ 副指挥请求执行确认' : '⚠️ 高危操作需要你确认'}</span>
          <span style="display:flex;gap:6px;align-items:center;">
            <span class="collab-approval-queue" ${rest > 0 ? '' : 'hidden'}>还有 ${rest} 项待确认</span>
            <span class="collab-role-pill">${esc(req.actorName || '执行师')}</span>
            <button type="button" class="collab-approval-close" data-dismiss-approval title="收起弹窗（可稍后在待办处理）" aria-label="关闭弹窗">✕</button>
          </span>
        </div>
        <div class="collab-approval-reason">触发原因：<b>${esc(req.reason || '敏感操作')}</b>（当前已暂停执行，等待你的决定）</div>
        <div class="collab-approval-summary-zh"><b>操作说明：</b>${esc(summaryZh).replace(/\n/g, '<br>')}</div>
        <details class="collab-approval-raw">
          <summary>查看原始英文命令（供技术人员核对）</summary>
          <pre class="collab-approval-cmd">${esc(req.command || '')}</pre>
        </details>
        <div class="collab-approval-actions">
          <button type="button" class="collab-btn sm primary" data-decision="approve-all" ${req.kind==='web-once'?'hidden':''} title="本轮后续所有需要确认的操作都自动放行，不再打断">✅ 本轮全部允许</button>
          <button type="button" class="collab-btn sm" data-decision="approve-same" ${req.kind==='web-once'?'hidden':''} title="本轮后续同一类操作自动放行">同类都允许</button>
          <button type="button" class="collab-btn sm" data-decision="approve">仅允许这次</button>
          <button type="button" class="collab-btn sm rethink" data-decision="rethink" title="暂不执行，让模型再深度思考一轮是否真的需要此高危操作或改用更安全方案">🧠 复核</button>
          <button type="button" class="collab-btn sm danger" data-decision="reject">❌ 拒绝</button>
        </div>
      `;
    }

    backdrop.innerHTML = `<div class="collab-approval-modal" role="alertdialog" aria-label="${isCoCmdApproval ? '副指挥请求执行确认' : (kind.startsWith('plan-') ? '规划审阅审批' : '高危操作确认')}">${bodyHtml}</div>`;
    const dismissBtn = backdrop.querySelector('[data-dismiss-approval]');
    if (dismissBtn) dismissBtn.onclick = () => dismissApprovalModal(req.approvalId);
    studio.approvalKeyHandler = (ev) => {
      if (ev.key === 'Escape' && backdrop.isConnected) {
        ev.preventDefault();
        dismissApprovalModal(req.approvalId);
      }
    };
    document.addEventListener('keydown', studio.approvalKeyHandler, true);
    const btns = [...backdrop.querySelectorAll('button[data-decision]')];
    btns.forEach((btn) => {
      btn.onclick = async () => {
        if (studio.resolvingApprovalIds?.has(req.approvalId)) return;
        const decision = btn.dataset.decision;
        const feedbackEl = backdrop.querySelector('#collab-approval-feedback');
        const feedback = feedbackEl ? String(feedbackEl.value || '').trim() : '';
        if (decision === 'revise' && !feedback) {
          if (feedbackEl) {
            feedbackEl.classList.add('is-invalid');
            feedbackEl.focus();
          }
          showToast('请先在下方文本框填写修订意见', 'warn');
          return;
        }
        studio.resolvingApprovalIds ||= new Set();
        studio.resolvingApprovalIds.add(req.approvalId);
        btns.forEach((b) => { b.disabled = true; });
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/approval`, {
            method: 'POST',
            body: JSON.stringify({ approvalId: req.approvalId, decision, ...(feedback ? { feedback } : {}) }),
          });
          const resolvedIds = Array.isArray(res?.resolved) && res.resolved.length ? res.resolved : [req.approvalId];
          resolvedIds.forEach((id) => {
            rememberResolvedApproval(id);
            dropApprovalFromQueue(id, { rememberResolved: true });
          });
          rememberResolvedApproval(req.approvalId);
          dropApprovalFromQueue(req.approvalId, { rememberResolved: true });
          renderInboxBadge();
          showToast(
            decision === 'approve-all'
              ? `已授权本轮全部操作（放行 ${resolvedIds.length} 项），模型将一口气做完`
              : (decision === 'approve-same'
                ? `已授权本轮同类操作（放行 ${resolvedIds.length} 项）`
                : (decision === 'revise'
                  ? '已将修订意见发回团队重新调整方案'
                  : (decision === 'approve'
                    ? (kind.startsWith('plan-') ? '已批准并放行继续执行' : '已允许执行，模型继续运行')
                    : (decision === 'rethink' ? '已发回让模型深度思考复核一轮' : (kind.startsWith('plan-') ? '已驳回，保持安全回滚/取消' : '已拒绝该高危操作'))))),
            decision === 'reject' ? 'warn' : 'ok'
          );
        } catch (err) {
          const msg = String(err?.message || '');
          if (err?.status === 404 || /已失效|已处理|not found/i.test(msg)) {
            rememberResolvedApproval(req.approvalId);
            dropApprovalFromQueue(req.approvalId, { rememberResolved: true });
            renderInboxBadge();
            showToast('该审批已处理或已失效，已自动关闭', 'info', 3000);
          } else {
            btns.forEach((b) => { b.disabled = false; });
            showToast('提交确认失败：' + msg, 'error');
          }
        } finally {
          studio.resolvingApprovalIds?.delete(req.approvalId);
        }
      };
    });
    sec.appendChild(backdrop);
  }

  function pushUiNotice(text) {
    const stream = $('#collab-stream');
    if (!stream) return;
    const div = document.createElement('div');
    div.className = 'collab-msg is-error';
    div.textContent = text;
    stream.appendChild(div);
    stream.scrollTop = stream.scrollHeight;
  }

  async function ensureHostRelayAutoConfigured(roomId = '') {
    const platTok = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    const relayBase = (platformBaseUrl() || (window.location.protocol.startsWith('http') ? window.location.origin : '')).replace(/\/+$/, '');
    if (!platTok || !relayBase) return false;
    const hostUid = String((typeof state !== 'undefined' && state?.myId) || window.state?.myId || '').trim();
    try {
      const cfg = await apiJson('/api/collab/relay-config', { silentDisconnect: true });
      const alreadyLive = Boolean(cfg?.config?.enabled && cfg?.status?.connected);
      const needHostSync = Boolean(hostUid && cfg?.config?.hostUserId !== hostUid);
      if ((!alreadyLive && (!cfg?.config?.enabled || !cfg?.config?.hasToken || cfg?.config?.relayBaseUrl !== relayBase)) || needHostSync) {
        await apiJson('/api/collab/relay-config', {
          method: 'POST',
          silentDisconnect: true,
          body: JSON.stringify({
            relayBaseUrl: relayBase,
            authToken: platTok,
            ...(hostUid ? { hostUserId: hostUid } : {}),
            enabled: true,
          }),
        });
      }
      if (roomId) {
        await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/sync-relay`, { method: 'POST', silentDisconnect: true, body: '{}' }).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  async function syncLocalGroupsToRelay() {
    if (!studio.activeEngine || !Array.isArray(studio.groups) || !studio.groups.length) return false;
    const platTok = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    if (!platTok) return false;
    try {
      const firstWfRoom = studio.groups.flatMap((g) => g.workflows || []).find((w) => w?.roomId)?.roomId
        || studio.currentRoom?.id
        || studio.rooms?.[0]?.id
        || '';
      if (firstWfRoom) await ensureHostRelayAutoConfigured(firstWfRoom).catch(() => false);
      const localRoomMap = new Map((studio.rooms || []).map((r) => [r.id, r]));
      const syncRoomIds = new Set();
      for (const g of studio.groups) {
        if (!g?.id || !g?.name) continue;
        const workflows = (g.workflows || []).map((wf) => ({
          id: wf.id,
          roomId: wf.roomId,
          label: wf.label || localRoomMap.get(wf.roomId)?.name || '工作流',
          roleSummary: wf.roleSummary || '',
          mode: wf.mode || localRoomMap.get(wf.roomId)?.mode || 'orchestrated',
        }));
        await platformApiJson('/api/collab-relay/groups', {
          method: 'POST',
          body: JSON.stringify({
            id: g.id,
            name: g.name,
            description: g.description || '',
            sharedRepo: g.sharedRepo || null,
            workflows,
          }),
        }).catch(() => null);
        for (const wf of workflows) {
          if (wf.roomId && localRoomMap.has(wf.roomId)) syncRoomIds.add(wf.roomId);
        }
      }
      for (const rid of syncRoomIds) {
        await apiJson(`/api/collab/rooms/${encodeURIComponent(rid)}/sync-relay`, { method: 'POST', silentDisconnect: true, body: '{}' }).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function renderUpgradeHintIfNeeded() {
    const banner = $('#collab-bridge-banner');
    if (!banner) return;
    let hint = '';
    if (studio.activeEngine) {
      const caps = studio.engineCapabilities;
      if (caps && (caps.polish === false || caps.groups === false)) {
        hint = '本机暂不支持部分协作功能。请在设置里检查更新，更新后重新打开桌面端。';
      }
    } else if (window.AgentChatDesktop?.isDesktop && typeof window.AgentChatDesktop?.collabBridge !== 'function') {
      hint = '💡 当前桌面端版本缺少本机协作桥接，请在右上角检查更新至 <b>2.5.33+</b> 并重启即可直连本机模型；当前仍可浏览云端同步的协作组与好友房间。';
    }
    if (hint) {
      studio.upgradeHintActive = true;
      banner.hidden = false;
      banner.innerHTML = hint;
    } else {
      studio.upgradeHintActive = false;
      if (!studio.bridgeError) banner.hidden = true;
    }
  }

  async function loadInitialData(requestedRoomId = '') {
    const seq = ++studio.loadSeq;
    const initialSwitchSeq = studio.switchSeq;
    const canSelect = () => seq === studio.loadSeq && initialSwitchSeq === studio.switchSeq;
    studio.bridgeError = '';
    studio.upgradeHintActive = false;
    const banner = $('#collab-bridge-banner');
    if (banner) banner.hidden = true;

    const relayMetaPromise = loadRelayAndSocialMeta().catch(() => {});

    // Non-blocking background refresh for harnesses (so opening Collab Studio shows rooms in milliseconds)
    apiJson('/api/collab/harnesses')
      .then((h) => {
        if (seq !== studio.loadSeq) return;
        studio.harnesses = h;
        syncHarnessesEverywhere();
      })
      .catch(() => { /* handled via rooms load if bridge down */ });

    try {
      const r = await apiJson('/api/collab/rooms');
      if (seq !== studio.loadSeq) return;
      studio.engineCapabilities = r.capabilities || null;
      studio.rooms = r.rooms || [];
      studio.roomsFetchedAt = Date.now();
      for (const rm of studio.rooms) {
        if (rm?.id) studio.roomCache.set(rm.id, rm);
      }
      apiJson('/api/collab/groups').then((data) => {
        if (seq !== studio.loadSeq) return;
        studio.groups = data.groups || [];
        renderRoomsList();
        if (studio.groups.length) {
          syncLocalGroupsToRelay().then((synced) => {
            if (synced && seq === studio.loadSeq) loadRelayAndSocialMeta().catch(() => {});
          }).catch(() => {});
        }
      }).catch(() => {});
      for (const item of studio.rooms) {
        if (item.running) trackRunningRoom(item.id, item.name, item.deliverable?.version || 0);
      }
      syncEngineAvailabilityUi();
      renderRoomsList();
      if (!requestedRoomId && (!studio.rooms.length || studio.currentRoom?.isRemote || studio.viewMode === 'group-dashboard' || studio.viewMode === 'group-discussion')) {
        await relayMetaPromise;
      }
      if (!canSelect()) return;
      // A deep link already has a destination. Do not subscribe to an unrelated default room first.
      if (requestedRoomId) {
        await selectRoom(requestedRoomId);
        if (seq === studio.loadSeq && studio.currentRoom?.id === requestedRoomId)
          ensureHostRelayAutoConfigured(requestedRoomId).catch(() => {});
      } else if (studio.viewMode === 'group-discussion' && studio.activeGroup?.id && studio.activeDiscussionId) {
        await openGroupDiscussion(studio.activeGroup.id, studio.activeDiscussionId);
      } else if (studio.viewMode === 'group-dashboard' && studio.activeGroup?.id) {
        await openGroupDashboard(studio.activeGroup.id);
      } else if (studio.currentRoom?.isRemote && studio.sharedRelayRooms.some((item) => item.roomId === studio.currentRoom.id)) {
        await selectRemoteRelayRoom(studio.currentRoom.id);
      } else if (studio.rooms.length) {
        const keepId = studio.currentRoom && studio.rooms.some((x) => x.id === studio.currentRoom.id)
          ? studio.currentRoom.id
          : studio.rooms[0].id;
        await selectRoom(keepId);
        ensureHostRelayAutoConfigured(keepId).catch(() => {});
      } else if (studio.sharedRelayRooms.length) {
        await selectRemoteRelayRoom(studio.sharedRelayRooms[0].roomId);
      } else if (studio.relayGroups.length) {
        await openGroupDashboard(studio.relayGroups[0].id);
      } else {
        studio.currentRoom = null;
        renderMainEmpty();
      }
      renderUpgradeHintIfNeeded();
      detectStandalonePortMismatch().catch(() => {});
    } catch (err) {
      if (seq !== studio.loadSeq) return;
      await relayMetaPromise;
      if (!canSelect()) return;
      studio.engineCapabilities = null;
      if (err?.message === 'NO_LOCAL_ENGINE') studio.activeEngine = null;
      syncEngineAvailabilityUi();
      if (requestedRoomId && studio.activeEngine) {
        await selectRoom(requestedRoomId);
        return;
      }
      if (studio.sharedRelayRooms.length || studio.incomingInvites.length || studio.relayGroups.length) {
        studio.bridgeError = '';
        renderUpgradeHintIfNeeded();
        renderRoomsList();
        if (studio.sharedRelayRooms.length) {
          const currentId = studio.currentRoom?.isRemote && studio.currentRoom.id;
          const shared = studio.sharedRelayRooms.find((item) => item.roomId === currentId);
          await selectRemoteRelayRoom(shared?.roomId || studio.sharedRelayRooms[0].roomId);
        } else if (studio.relayGroups.length) {
          await openGroupDashboard(studio.relayGroups[0].id);
        } else {
          studio.currentRoom = null;
          renderMainEmpty();
        }
        return;
      }
      if (studio.activeEngine && studio.rooms.length) {
        showPinnedDisconnectBanner(err.message);
      } else {
        studio.bridgeError = err.message || '协作室加载失败';
        renderBridgeError();
      }
    }
  }

  async function loadRelayAndSocialMeta() {
    try {
      const now = Date.now();
      const needSocial = !studio.friends?.length || (now - (studio.socialFetchedAt || 0) > 60000);
      if (needSocial) {
        platformApiJson('/api/social').then((social) => {
          if (!Array.isArray(social?.friends) || now < studio.socialFetchedAt) return;
          studio.friends = social.friends;
          studio.socialFetchedAt = now;
          renderRoomsList();
        }).catch(() => {});
      }
      const invites = platformApiJson('/api/collab-relay/invites').then((inv) => {
        if (Array.isArray(inv?.incoming)) {
          studio.incomingInvites = inv.incoming.filter((x) => x && x.status === 'pending');
          renderInboxBadge();
          renderRoomsList();
        }
      }).catch(() => {});
      const groups = platformApiJson('/api/collab-relay/groups').then((data) => {
        if (Array.isArray(data?.groups)) {
          studio.relayGroups = data.groups;
          renderRoomsList();
        }
      }).catch(() => {});
      const shared = await platformApiJson('/api/collab-relay/shared').catch(() => null);
      if (Array.isArray(shared?.rooms)) {
        studio.sharedRelayRooms = shared.rooms;
        renderRoomsList();
      }
      if (!studio.sharedRelayRooms.length) await Promise.all([groups, invites]);
    } catch { /* ignore when not logged into platform */ }
  }

  function syncEngineAvailabilityUi() {
    const hasLocal = Boolean(studio.activeEngine);
    const newBtn = $('#collab-new-btn');
    const newGrpBtn = $('#collab-new-group-btn');
    const harnessBox = $('.collab-harnesses-box');
    if (newBtn) newBtn.hidden = !hasLocal;
    if (newGrpBtn) newGrpBtn.hidden = !hasLocal;
    if (harnessBox) harnessBox.hidden = !hasLocal;
  }

  function setStageViewMode(mode) {
    studio.viewMode = mode === 'group-dashboard'
      ? 'group-dashboard'
      : (mode === 'group-discussion' ? 'group-discussion' : 'room');
    const dash = $('#collab-group-dashboard');
    const disc = $('#collab-group-discussion');
    const isDash = studio.viewMode === 'group-dashboard';
    const isDisc = studio.viewMode === 'group-discussion';
    const isOverlay = isDash || isDisc;
    if (dash) dash.hidden = !isDash;
    if (disc) disc.hidden = !isDisc;
    if (!isDisc && studio.discussionPollTimer) {
      clearTimeout(studio.discussionPollTimer);
      studio.discussionPollTimer = 0;
    }
    if (!isDash && studio.leadSyncPollTimer) {
      clearTimeout(studio.leadSyncPollTimer);
      studio.leadSyncPollTimer = 0;
    }
    $('#collab-roster-bar')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-stream')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-assistant-stream')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-assistant-wf-bar')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-channel-seg')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('.collab-composer')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-phase-bar')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-supervisor-bar')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#collab-sandbox-banner')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('.collab-topbar-metrics')?.classList.toggle('is-hidden-by-dash', isOverlay);
    $('#workspace-collab')?.classList.toggle('is-group-overlay', isOverlay);
    if (isOverlay) {
      const settingsEl = $('#collab-topbar-settings');
      if (settingsEl) settingsEl.hidden = true;
    }
  }

  function roomRenderFingerprint(r) {
    if (!r) return '';
    const msgs = r.messages || [];
    const recentMsgDigest = msgs.slice(-20).map((m) => `${m?.id || ''}:${m?.status || ''}:${String(m?.text || '').length}`).join(',');
    const tasksDigest = (r.tasks || []).map((t) => `${t?.id || ''}:${t?.status || ''}`).join(',');
    const queueDigest = (r.commandQueue || []).map((q) => `${q?.id || ''}:${String(q?.prompt || '').length}:${String(q?.prompt || '').slice(0, 24)}`).join(',');
    const colDigest = (r.collaborators || []).map((c) => `${c?.userId || ''}:${c?.status || ''}:${c?.permissionMode || ''}:${c?.allowWorkspaceRead ?? ''}:${c?.allowWorkspaceUpload ?? ''}`).join(',');
    return [
      r.id || '',
      r.name || '',
      r.groupId || '',
      r.viewerRole || '',
      r.viewerUserId || '',
      r.permissionMode || '',
      r.coDefaultPermissionMode || '',
      r.pauseCoCommanders ? 1 : 0,
      r.allowCoWorkspaceUpload ? 1 : 0,
      r.allowCoWorkspaceRead ? 1 : 0,
      r.workspaceDir ? 1 : 0,
      r.running ? 1 : 0,
      r.pausedRun?.pausedAt || 0,
      msgs.length,
      recentMsgDigest,
      tasksDigest,
      r.deliverable?.version || 0,
      (r.members || []).map((m) => `${m?.id || ''}:${m?.role || ''}:${m?.enabled === false ? 0 : 1}`).join(','),
      colDigest,
      queueDigest,
      (r.sharedArtifacts || []).length,
      r.activeContract?.id || '',
      r.supervisorState?.stage || '',
      Number(r.supervisorState?.percent || 0),
      (r.pendingApprovals || []).length,
      (r.assistantThread?.messages || []).length,
      Number(r.assistantThread?.updatedAt || 0),
      r.assistantThread?.running ? 1 : 0,
      r.comfyStudioEnabled ? 1 : 0,
      r.comfyWorkflowId || '',
      r.assistantComfyPermission || 'observe',
    ].join('|');
  }

  function applyRenderedRoomState(roomObj, { isRemote = false, skipInbox = false, fromCache = false } = {}) {
    const prevRoomId = studio.currentRoom?.id || '';
    studio.currentRoom = { ...roomObj, isRemote };
    studio.lastRenderedRoomSig = roomRenderFingerprint(studio.currentRoom);
    const creativeNow = isCreativeRoom(studio.currentRoom);
    if (roomObj?.id && roomObj.id !== prevRoomId) {
      setActiveTab(creativeNow ? 'comfy' : 'deliverable');
    } else if (!creativeNow && studio.activeTab === 'comfy') {
      setActiveTab('deliverable');
    }
    studio.selectedVersion = null;
    studio.visibleMsgLimit = 40;
    studio.pendingQuote = null;
    studio.approvalQueue = [];
    clearApprovalBackdropDom();
    studio.unreadDeliverableVer = 0;
    studio.unreadDeltaHint = false;
    renderQuoteBar();
    if (!isRemote) {
      if (roomObj.running) {
        trackRunningRoom(roomObj.id, roomObj.name, roomObj.deliverable?.version || 0);
      } else {
        studio.trackedRunningRooms.delete(roomObj.id);
      }
      if (studio.open && !(studio.dockedChat.open && !studio.dockedChat.collapsed)) {
        clearRoomDoneNotice(roomObj.id);
      }
    }
    if (!syncSidebarActiveState()) renderRoomsList();
    renderRoomHeader();
    renderRosterBar();
    renderMessages();
    syncRoomChannelUi();
    renderMentionBar();
    renderQueueBar();
    renderSandboxPillBadge();
    renderInspectorBody();
    updateRunningUi();
    renderSupervisorBar(studio.currentRoom?.supervisorState || null);
    if (!isRemote && !skipInbox) {
      const now = Date.now();
      if (now - (studio.inboxFetchedAt || 0) > 15000) {
        studio.inboxFetchedAt = now;
        refreshAttentionInbox();
      }
    }
    syncApprovalsFromRoom(roomObj, { isRemote, fromCache });
  }

  async function selectRoom(roomId) {
    const seq = ++studio.switchSeq;
    stopEventStream();
    clearApprovalBackdropDom();
    revokeAttachmentBlobUrls({ keepRoomId: roomId });
    studio.closeMemory?.();
    closeCollabSearch({ clearQuery: true });
    studio.remoteRoomMeta = null;
    studio.rosterDirty = false;
    setStageViewMode('room');
    if (window.innerWidth < 760) $('#workspace-collab')?.classList.remove('show-rail', 'show-inspector');
    const cached = studio.roomCache.get(roomId) || (studio.rooms || []).find((x) => x.id === roomId);
    if (cached && cached.messages) {
      applyRenderedRoomState(cached, { isRemote: false, skipInbox: true, fromCache: true });
    } else {
      syncSidebarActiveState();
    }
    try {
      const data = await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}`);
      if (seq !== studio.switchSeq) return;
      studio.roomCache.set(roomId, data.room);
      const idx = (studio.rooms || []).findIndex((x) => x.id === roomId);
      if (idx >= 0) studio.rooms[idx] = data.room;
      const nextSig = roomRenderFingerprint(data.room);
      if (studio.viewMode === 'room' && studio.currentRoom?.id === roomId && nextSig === studio.lastRenderedRoomSig) {
        studio.currentRoom = { ...data.room, isRemote: false };
        syncCoPermissionUi();
        syncApprovalsFromRoom(data.room, { isRemote: false, fromCache: false });
      } else {
        applyRenderedRoomState(data.room, { isRemote: false, skipInbox: false, fromCache: false });
      }
      startEventStream(roomId, { isRemote: false });
    } catch (err) {
      if (seq === studio.switchSeq) pushUiNotice(err.message);
    }
  }

  function findKnownRemoteMeta(roomId) {
    const sr = (studio.sharedRelayRooms || []).find((x) => x && x.roomId === roomId);
    let wf = null;
    for (const g of mergedGroupsList()) {
      const hit = (g.workflows || []).find((w) => w && w.roomId === roomId);
      if (hit) { wf = hit; break; }
    }
    return {
      isRemoteHint: Boolean(sr || (wf && !wf.isLocal)),
      name: sr?.name || wf?.label || '',
      hostName: sr?.hostName || wf?.hostName || '',
      hostUserId: sr?.hostUserId || wf?.hostUserId || '',
    };
  }

  function remoteCacheKey(roomId) {
    const account = (typeof state!=='undefined' && state?.myId) || window.state?.myId;
    return account ? 'remote:'+JSON.stringify([account,roomId]) : '';
  }
  function rememberRemoteRoom(roomId,room) {
    const key=remoteCacheKey(roomId);
    if(!key)return;
    studio.roomCache.delete(key);
    studio.roomCache.set(key,room);
    const remoteKeys=[...studio.roomCache.keys()].filter(k=>k.startsWith('remote:'));
    for(const old of remoteKeys.slice(0,-12))studio.roomCache.delete(old);
  }

  async function selectRemoteRelayRoom(roomId) {
    const seq = ++studio.switchSeq;
    stopEventStream();
    clearApprovalBackdropDom();
    revokeAttachmentBlobUrls({ keepRoomId: roomId });
    studio.closeMemory?.();
    studio.rosterDirty = false;
    setStageViewMode('room');
    if (window.innerWidth < 760) $('#workspace-collab')?.classList.remove('show-rail', 'show-inspector');
    const cacheKey=remoteCacheKey(roomId);
    let cached = cacheKey && studio.roomCache.get(cacheKey);
    if (!cached) {
      try {
        sessionStorage.removeItem('collab_remote_snap_' + roomId);
        const raw = cacheKey && sessionStorage.getItem('collab_remote_snap_' + cacheKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.id === roomId) {
            cached = parsed;
            rememberRemoteRoom(roomId, parsed);
          }
        }
      } catch {}
    }
    if (cached) {
      studio.remoteRoomMeta = cached._meta || studio.remoteRoomMeta || null;
      applyRenderedRoomState(cached, { isRemote: true, skipInbox: true, fromCache: true });
    } else {
      const known = findKnownRemoteMeta(roomId);
      studio.remoteRoomMeta = {
        roomId,
        name: known.name,
        hostName: known.hostName,
        hostUserId: known.hostUserId,
      };
      studio.currentRoom = {
        id: roomId,
        name: known.name || '好友协作室',
        hostName: known.hostName || '',
        hostUserId: known.hostUserId || '',
        isRemote: true,
        viewerRole: 'co-commander',
        members: [],
        tasks: [],
        messages: [],
        collaborators: [],
        commandQueue: [],
      };
      studio.lastRenderedRoomSig = '';
      if (!syncSidebarActiveState()) renderRoomsList();
      renderRoomHeader();
      renderRosterBar();
      renderMentionBar();
      renderQueueBar();
      renderSandboxPillBadge();
      renderInspectorBody();
      updateRunningUi();
      renderSupervisorBar(null);
      const stream = $('#collab-stream');
      if (stream) {
        stream.innerHTML = `
          <div class="collab-empty-card">
            <h3>⏳ 正在同步好友工作流${known.name ? `「${esc(known.name)}」` : ''}…</h3>
            <p>正在从云端拉取最新消息与成员进度，请稍候。</p>
          </div>
        `;
      }
      updateJumpBottomBtn(false);
      renderLiveWorkerLanes();
    }
    try {
      const tailLimit = Math.max(60, Number(studio.visibleMsgLimit) || 40);
      const data = await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/snapshot?tail=${tailLimit}`);
      if (seq !== studio.switchSeq || cacheKey!==remoteCacheKey(roomId)) return;
      const snap = data.room || {
        id: roomId,
        name: data.meta?.name || '受邀协作室',
        hostUserId: data.meta?.hostUserId || '',
        hostName: data.meta?.hostName || '',
        members: [],
        tasks: [],
        messages: [],
        collaborators: data.meta?.collaborators || [],
        commandQueue: data.meta?.queuedCommands || [],
      };
      if (data.meta?.hostName && !snap.hostName) snap.hostName = data.meta.hostName;
      studio.remoteRoomMeta = data.meta || null;
      if (Number.isFinite(Number(data?.meta?.snapshotVersion))) {
        studio.remoteSnapshotVersionByRoom[roomId] = Number(data.meta.snapshotVersion);
      }
      if (Number.isFinite(Number(data?.meta?.stateRev))) {
        studio.remoteStateRevByRoom ||= {};
        studio.remoteStateRevByRoom[roomId] = Number(data.meta.stateRev);
      }
      const cacheObj = { ...snap, viewerRole:data?.role==='owner'?'owner':'co-commander', isRemote:true, _meta: data.meta || null };
      rememberRemoteRoom(roomId, cacheObj);
      try {
        const compact = {
          ...cacheObj,
          messages: Array.isArray(snap.messages) ? snap.messages.slice(-40) : [],
          _meta: data.meta || null,
        };
        if(cacheKey)sessionStorage.setItem('collab_remote_snap_' + cacheKey, JSON.stringify(compact));
      } catch {}
      const nextSnapRoom = {
        ...snap,
        viewerRole: data?.role === 'owner' ? 'owner' : 'co-commander',
        ...(data?.viewerUserId ? { viewerUserId: data.viewerUserId } : {}),
        isRemote: true,
      };
      const nextSig = roomRenderFingerprint(nextSnapRoom);
      if (studio.viewMode === 'room' && studio.currentRoom?.id === roomId && nextSig === studio.lastRenderedRoomSig) {
        studio.currentRoom = nextSnapRoom;
      } else {
        applyRenderedRoomState(nextSnapRoom, { isRemote: true, skipInbox: true });
      }
      if (Number.isFinite(Number(data?.meta?.latestSeq))) {
        studio.latestSeqByRoom[roomId] = Math.max(studio.latestSeqByRoom[roomId] || 0, Number(data.meta.latestSeq));
      }
      startEventStream(roomId, { isRemote: true });
    } catch (err) {
      if (seq === studio.switchSeq) showToast('打开远程协作室失败：' + err.message, 'error', 4500);
    }
  }

  async function openWorkflowRoom(roomId, hintedLocal = false) {
    if (!roomId) return;
    const inCachedLocal = (studio.rooms || []).some((r) => r.id === roomId);
    let isLocal = Boolean(hintedLocal) || inCachedLocal;
    const known = findKnownRemoteMeta(roomId);
    const definitelyRemote = !hintedLocal && !inCachedLocal && known.isRemoteHint && Boolean(studio.roomsFetchedAt);
    if (!inCachedLocal && !definitelyRemote && Boolean(studio.activeEngine) && (hintedLocal || Date.now() - (studio.roomsFetchedAt || 0) > 15000)) {
      try {
        const res = await apiJson('/api/collab/rooms');
        if (Array.isArray(res?.rooms)) {
          studio.rooms = res.rooms;
          studio.roomsFetchedAt = Date.now();
          for (const rm of studio.rooms) {
            if (rm?.id) studio.roomCache.set(rm.id, rm);
          }
          renderRoomsList();
          if (studio.rooms.some((r) => r.id === roomId)) isLocal = true;
        }
      } catch {}
    }
    if (isLocal) await selectRoom(roomId);
    else await selectRemoteRelayRoom(roomId);
  }

  async function createRoomFromTemplate(templateId, triggerBtn = null) {
    const origHtml = triggerBtn ? triggerBtn.innerHTML : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      const small = triggerBtn.querySelector('small');
      if (small) small.textContent = '正在创建协作室…';
    }
    try {
      const tpl = (studio.harnesses.templates || []).find((t) => t.id === templateId);
      const data = await apiJson('/api/collab/rooms', {
        method: 'POST',
        body: JSON.stringify({ templateId, name: tpl ? tpl.name : '新建协作室' }),
      });
      studio.rooms.unshift(data.room);
      setActiveTab('roster');
      await selectRoom(data.room.id);
      showToast(`已创建协作室「${data.room.name}」，可直接为每个成员挑选模型`, 'ok', 4200);
    } catch (err) {
      showToast('创建协作室失败：' + err.message, 'error', 5000);
      if (triggerBtn && triggerBtn.isConnected) {
        triggerBtn.disabled = false;
        triggerBtn.innerHTML = origHtml;
      }
    }
  }

  function applyUpdatedGroupRecord(gid, relayUpdated, localUpdated) {
    if (relayUpdated) {
      const idx = (studio.relayGroups || []).findIndex((g) => g.id === gid);
      if (idx >= 0) studio.relayGroups[idx] = relayUpdated;
    }
    if (localUpdated) {
      const idx = (studio.groups || []).findIndex((g) => g.id === gid);
      if (idx >= 0) studio.groups[idx] = localUpdated;
    }
    const merged = mergedGroupsList().find((g) => g.id === gid) || relayUpdated || localUpdated;
    if (merged) studio.groupCache.set(gid, merged);
    studio.groupGitStatusCache.delete(gid);
    return merged;
  }

  async function deleteRoom(roomId, { groupId = '', isRelayGroup = false } = {}) {
    try {
      await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
      platformApiJson('/api/collab-relay/host/remove-room', {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      }).catch(() => {});
      const roomObj = studio.rooms.find((r) => r.id === roomId) || null;
      const matchedGroupIds = new Set();
      if (groupId) matchedGroupIds.add(groupId);
      if (roomObj?.groupId) matchedGroupIds.add(roomObj.groupId);
      for (const g of mergedGroupsList()) {
        if ((g.workflows || []).some((w) => w.roomId === roomId)) matchedGroupIds.add(g.id);
      }
      studio.rooms = studio.rooms.filter((r) => r.id !== roomId);
      studio.sharedRelayRooms = (studio.sharedRelayRooms || []).filter((sr) => sr.roomId !== roomId);
      for (const gid of matchedGroupIds) {
        const rg = (studio.relayGroups || []).find((g) => g.id === gid);
        const lg = (studio.groups || []).find((g) => g.id === gid);
        if (isRelayGroup || rg) {
          await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(gid)}/workflows?id=${encodeURIComponent(roomId)}`, { method: 'DELETE' }).catch(() => {});
        }
        if (lg) lg.workflows = (lg.workflows || []).filter((w) => w.roomId !== roomId);
        if (rg) rg.workflows = (rg.workflows || []).filter((w) => w.roomId !== roomId);
        applyUpdatedGroupRecord(gid, rg || null, lg || null);
      }
      if (studio.currentRoom?.id === roomId) {
        studio.currentRoom = null;
        stopEventStream();
        if (studio.rooms.length) await selectRoom(studio.rooms[0].id);
        else renderMainEmpty();
      }
      if (studio.viewMode === 'group-discussion' && studio.activeGroup?.id && matchedGroupIds.has(studio.activeGroup.id) && studio.activeDiscussionId) {
        await openGroupDiscussion(studio.activeGroup.id, studio.activeDiscussionId, { silent: true });
      } else if (studio.viewMode === 'group-dashboard' && studio.activeGroup?.id && matchedGroupIds.has(studio.activeGroup.id)) {
        await openGroupDashboard(studio.activeGroup.id, { silent: false });
      }
      renderRoomsList();
      renderRosterBar();
      showToast(matchedGroupIds.size ? '已删除工作流（本地项目文件未受影响）' : '已删除协作室（本地项目文件未受影响）', 'ok');
    } catch (err) {
      showToast('删除失败：' + err.message, 'error', 4500);
    }
  }

  async function confirmCollabAction({ title = '确认操作', message = '', okText = '确认删除', danger = true } = {}) {
    if (typeof window.confirmAction === 'function') {
      return window.confirmAction({ title, message, okText, danger });
    }
    return Boolean(window.confirm(message || title));
  }

  let collabCtxCleanup = null;
  function closeCollabContextMenu() {
    collabCtxCleanup?.();
    collabCtxCleanup = null;
    document.getElementById('collab-context-menu')?.remove();
  }

  function openCollabContextMenu(event, items = []) {
    const cleanItems = (items || []).filter(Boolean);
    if (!cleanItems.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof window.showContextMenu === 'function' && document.getElementById('context-menu')) {
      window.showContextMenu(event, cleanItems);
      return;
    }
    closeCollabContextMenu();
    const menu = document.createElement('div');
    menu.id = 'collab-context-menu';
    menu.className = 'collab-ctx-menu';
    for (const item of cleanItems) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'collab-ctx-sep';
        menu.append(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = item.label || '';
      if (item.danger) btn.classList.add('danger');
      btn.onclick = async (clickEvt) => {
        closeCollabContextMenu();
        try { await item.onClick?.(clickEvt); } catch (err) { showToast(err?.message || '操作失败', 'error', 3600); }
      };
      menu.append(btn);
    }
    document.body.append(menu);
    const box = menu.getBoundingClientRect();
    const x = Math.min(Number(event.clientX) || 0, Math.max(8, window.innerWidth - box.width - 8));
    const y = Math.min(Number(event.clientY) || 0, Math.max(8, window.innerHeight - box.height - 8));
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;
    const onOutside = (e) => { if (!menu.contains(e.target)) closeCollabContextMenu(); };
    const onEsc = (e) => { if (e.key === 'Escape') closeCollabContextMenu(); };
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('contextmenu', onOutside, true);
    window.addEventListener('blur', closeCollabContextMenu);
    document.addEventListener('keydown', onEsc, true);
    collabCtxCleanup = () => {
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('contextmenu', onOutside, true);
      window.removeEventListener('blur', closeCollabContextMenu);
      document.removeEventListener('keydown', onEsc, true);
    };
  }

  async function deleteCollabGroup(group) {
    const gid = group?.id;
    if (!gid) return;
    try {
      await apiJson(`/api/collab/groups/${encodeURIComponent(gid)}`, { method: 'DELETE' });
      studio.groups = (studio.groups || []).filter((g) => g.id !== gid);
      studio.relayGroups = (studio.relayGroups || []).filter((g) => g.id !== gid);
      studio.groupCache?.delete?.(gid);
      studio.groupGitStatusCache?.delete?.(gid);
      if (studio.activeGroup?.id === gid) {
        studio.activeGroup = null;
        studio.viewMode = 'room';
        if (studio.currentRoom?.id) await selectRoom(studio.currentRoom.id);
        else if (studio.rooms.length) await selectRoom(studio.rooms[0].id);
        else renderMainEmpty();
      }
      renderRoomsList();
      renderRosterBar();
      showToast('已删除协作组（本地项目文件未受影响）', 'ok');
    } catch (err) {
      showToast('删除协作组失败：' + err.message, 'error', 4500);
    }
  }

  async function setGroupWorkflowBlocked(g, roomId, blocked, label = '') {
    const gid = g?.id;
    if (!gid || !roomId) return;
    const isRelay = Boolean(g.hasRelay || g.isRelay || (studio.relayGroups || []).some((x) => x.id === gid));
    const hasLocalEngine = Boolean(studio.activeEngine);
    const hasLocalGrp = (studio.groups || []).some((x) => x.id === gid);
    try {
      let relayUpdated = null;
      let localUpdated = null;
      if (isRelay) {
        const res = await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(gid)}/workflows/block`, {
          method: 'PUT',
          body: JSON.stringify({ roomId, blocked: Boolean(blocked) }),
        });
        relayUpdated = res?.group || null;
      }
      if (hasLocalEngine && hasLocalGrp) {
        const res = await apiJson(`/api/collab/groups/${encodeURIComponent(gid)}/workflows/block`, {
          method: 'PUT',
          body: JSON.stringify({ roomId, blocked: Boolean(blocked) }),
        }).catch((err) => {
          if (!isRelay) throw err;
          return null;
        });
        localUpdated = res?.group || null;
      }
      applyUpdatedGroupRecord(gid, relayUpdated, localUpdated);
      if (blocked && studio.currentRoom?.id === roomId && studio.currentRoom?.isRemote) {
        studio.currentRoom = null;
        stopEventStream();
        renderMainEmpty();
      }
      renderRoomsList();
      if (studio.viewMode === 'group-discussion' && studio.activeGroup?.id === gid && studio.activeDiscussionId) {
        await openGroupDiscussion(gid, studio.activeDiscussionId, { silent: true });
      } else if (studio.viewMode === 'group-dashboard' && studio.activeGroup?.id === gid) {
        await openGroupDashboard(gid, { silent: false });
      }
      const wfName = label ? `「${label}」` : '工作流';
      showToast(blocked ? `已屏蔽${wfName}，可在看板「已屏蔽的工作流」随时恢复` : `已恢复显示${wfName}`, 'ok', 4200);
    } catch (err) {
      showToast((blocked ? '屏蔽失败：' : '恢复失败：') + err.message, 'error', 4500);
    }
  }

  async function detachGroupWorkflow(g, roomId, label = '') {
    const gid = g?.id;
    if (!gid || !roomId) return;
    const isRelay = Boolean(g.hasRelay || g.isRelay || (studio.relayGroups || []).some((x) => x.id === gid));
    const hasLocalEngine = Boolean(studio.activeEngine);
    const hasLocalGrp = (studio.groups || []).some((x) => x.id === gid);
    try {
      let relayUpdated = null;
      let localUpdated = null;
      if (isRelay) {
        const res = await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(gid)}/workflows?id=${encodeURIComponent(roomId)}`, {
          method: 'DELETE',
        });
        relayUpdated = res?.group || null;
      }
      if (hasLocalEngine && hasLocalGrp) {
        const res = await apiJson(`/api/collab/groups/${encodeURIComponent(gid)}/workflows?id=${encodeURIComponent(roomId)}`, {
          method: 'DELETE',
        }).catch((err) => {
          if (!isRelay) throw err;
          return null;
        });
        localUpdated = res?.group || null;
      }
      applyUpdatedGroupRecord(gid, relayUpdated, localUpdated);
      renderRoomsList();
      if (studio.viewMode === 'group-discussion' && studio.activeGroup?.id === gid && studio.activeDiscussionId) {
        await openGroupDiscussion(gid, studio.activeDiscussionId, { silent: true });
      } else if (studio.viewMode === 'group-dashboard' && studio.activeGroup?.id === gid) {
        await openGroupDashboard(gid, { silent: false });
      }
      showToast(`已将${label ? `「${label}」` : '工作流'}移出协作组（对方本机文件不受影响）`, 'ok', 4200);
    } catch (err) {
      showToast('移出失败：' + err.message, 'error', 4500);
    }
  }

  function buildTwoStepActionChip({ idleText, confirmText, title, onConfirm, alwaysVisible = false }) {
    const chip = document.createElement('span');
    chip.className = 'collab-room-del';
    chip.textContent = idleText;
    chip.title = title;
    if (alwaysVisible) chip.style.cssText = 'opacity:0.75;flex-shrink:0;';
    let resetTimer = null;
    chip.onclick = (e) => {
      e.stopPropagation();
      if (chip.dataset.confirm === '1') {
        if (resetTimer) clearTimeout(resetTimer);
        onConfirm();
        return;
      }
      chip.dataset.confirm = '1';
      chip.textContent = confirmText;
      chip.classList.add('confirming');
      if (alwaysVisible) chip.style.opacity = '1';
      resetTimer = setTimeout(() => {
        if (!chip.isConnected) return;
        delete chip.dataset.confirm;
        chip.textContent = idleText;
        chip.classList.remove('confirming');
        if (alwaysVisible) chip.style.opacity = '0.75';
      }, 3000);
    };
    return chip;
  }

  function renderStudioShell() {
    const sec = document.getElementById('workspace-collab');
    if (!sec) return;
    sec.innerHTML = `
      <div class="collab-shell">
        <aside class="collab-rail" id="collab-rail">
          <div class="collab-rail-head">
            <b title="Agent 协作室">协作室</b>
            <div style="display:flex;gap:4px;">
              <button type="button" class="collab-btn sm" id="collab-new-group-btn" title="创建多工作流协作组">＋ 协作组</button>
              <button type="button" class="collab-btn primary sm" id="collab-new-btn">＋ 新建</button>
            </div>
          </div>
          <input type="search" id="collab-find-room" aria-label="查找协作室" placeholder="搜索房间、协作组或远端机" autocomplete="off">
          <div class="collab-rooms" id="collab-rooms"></div>
          <div class="collab-live-workers" id="collab-live-workers" hidden></div>
          <div class="collab-harnesses-box is-collapsed" id="collab-harnesses-box">
            <div class="collab-harnesses-head">
              <button type="button" id="collab-harness-toggle" aria-expanded="false" title="展开/收起本机可用工具，给实时工作状态腾出空间">
                <span class="collab-harnesses-caret">▸</span>
                <span>本机可用工具</span>
                <span class="collab-harnesses-summary" id="collab-harness-summary"></span>
              </button>
              <button type="button" class="collab-btn sm" id="collab-refresh-harness">↻ 扫描</button>
            </div>
            <div class="collab-harnesses-body" id="collab-harnesses-body">
              <div class="collab-harness-chips" id="collab-harness-chips"></div>
              <div class="collab-scan-meta" id="collab-scan-meta"></div>
            </div>
          </div>
        </aside>

        <section class="collab-stage">
          <header class="collab-topbar" id="collab-topbar">
            <div class="collab-topbar-row1">
              <button type="button" class="icon-btn airy-drawer-btn" id="collab-drawer-btn" title="展开左侧主列表"><svg class="airy-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="9" y1="4" x2="9" y2="20"/></svg></button>
              <button type="button" class="collab-btn sm collab-back" id="collab-close" title="返回聊天 (Alt+2)">‹ 返回</button>
              <div class="collab-topbar-title">
                <h2 id="collab-room-title">协作室</h2>
                <span class="collab-engine-pill is-compact" id="collab-engine-pill" title="协作引擎在线状态" hidden></span>
                <span class="collab-host-badge" id="collab-host-badge" hidden></span>
                <button type="button" class="collab-cwd-pill" id="collab-cwd-pill" title="绑定本地工作目录，AI 成员可直接读写项目代码">未绑目录</button>
              </div>
              <button type="button" class="collab-btn sm collab-inbox-btn" id="collab-inbox-btn" title="集中查看待你批准的操作、好友协作邀请、待确认的新记忆与新成果">🔔 待办</button>
              <button type="button" class="collab-btn sm" id="cb-tool-toggle" aria-expanded="false" aria-controls="cb-toolbox">更多 ⌄</button>
              <div id="cb-toolbox" hidden>
              <button type="button" class="collab-btn sm" id="collab-ws-files-btn" hidden title="浏览、读取或上传文件到工作区">📁 工作区</button>
              <button type="button" class="collab-btn sm" id="collab-search-btn" title="搜索协作室上下文与历史记录 (Ctrl+F)">🔍 搜上下文</button>
              <button type="button" class="collab-btn sm" id="collab-comfy-btn" hidden title="开启 ComfyUI 创作工具或绑定创作工作流">🎨 创作工作流</button>
              <button type="button" class="collab-btn sm" id="collab-benchmark-btn" title="对当前启用成员跑 3 道固定基准题，按实测通过率与耗时自动排班">🧪 测评</button>
              <button type="button" class="collab-btn sm" id="collab-invite-btn" title="邀请好友担任副指挥并配置安全中继">👥 邀请好友</button>
              <button type="button" class="collab-btn sm" id="collab-guide-btn" title="查看协作室快速上手说明书">📖 说明书</button>
              </div>

              <button type="button" class="collab-btn sm" id="collab-topbar-more" title="展开协作设置">⚙ 设置</button>
              <button type="button" class="ux-guide" data-ux-guide="collab" title="新手指南" aria-label="新手指南"><b aria-hidden="true">?</b><span>新手指南</span></button>
              <button type="button" class="collab-btn sm" id="collab-toggle-rail">房间</button>
              <button type="button" class="collab-btn sm" id="collab-toggle-ins" title="展开或收起成员与任务面板">成员</button>
            </div>
            <div class="collab-topbar-settings" id="collab-topbar-settings" hidden>
              <label>协作方式<select id="collab-mode-select" title="选择成员之间如何配合">
                <option value="orchestrated">分工汇总（按子任务拆分，推荐）</option>
                <option value="parallel-synth">多模型独立提案后汇总（同题多视角）</option>
                <option value="pipeline">依次接力</option>
              </select></label>
              <div class="collab-perm-field">
                <span class="collab-perm-label">执行权限</span>
                <div class="collab-perm-seg" id="collab-perm-seg" role="radiogroup" aria-label="执行权限">
                  <button type="button" class="collab-perm-opt" data-perm="readonly" aria-checked="false" title="禁止修改文件或执行写命令">🛡️ 仅查看</button>
                  <button type="button" class="collab-perm-opt" data-perm="plan" aria-checked="false" title="严格三道规划审阅：先审派活、再审各成员只读计划、执行越界先问意图再由你审批">📋 规划审阅</button>
                  <button type="button" class="collab-perm-opt is-active" data-perm="workspace" aria-checked="true" title="允许在当前绑定工作目录内读写和跑测试">📝 工作区内</button>
                  <button type="button" class="collab-perm-opt" data-perm="full" aria-checked="false" title="可跨工作目录读写并免确认执行（高危清盘仍拦截）">🔓 完全权限</button>
                </div>
                <select id="collab-perm-select" class="collab-perm-select-compat" aria-hidden="true" tabindex="-1">
                  <option value="readonly">🛡️ 仅可查看</option>
                  <option value="plan">📋 规划审阅</option>
                  <option value="workspace">📝 工作区内修改</option>
                  <option value="full">🔓 完全权限</option>
                </select>
              </div>
              <div class="collab-perm-field" id="collab-co-perm-field">
                <span class="collab-perm-label">副指挥通用</span>
                <div class="collab-perm-seg" role="group" aria-label="副指挥通用权限">
                  <button type="button" class="collab-perm-opt" data-co-default-perm="readonly">🛡️ 仅查看</button>
                  <button type="button" class="collab-perm-opt" data-co-default-perm="plan">📋 规划审阅</button>
                  <button type="button" class="collab-perm-opt" data-co-default-perm="workspace">📝 工作区内</button>
                  <button type="button" class="collab-perm-opt" data-co-default-perm="full">🔓 完全权限</button>
                </div>
                <button type="button" class="collab-btn sm" id="collab-co-perm-toggle" aria-expanded="false" aria-controls="collab-co-perm-popover">👥 副指挥权限 ▾</button>
                <div class="collab-co-perm-popover" id="collab-co-perm-popover" hidden></div>
              </div>
              <button type="button" class="collab-btn sm" id="collab-settings-roster">成员与模型</button>
              <button type="button" class="collab-btn sm" id="collab-settings-context">上下文/额度</button>
              <button type="button" class="collab-btn sm" id="collab-settings-memory">共享记忆</button>
              <button type="button" class="collab-btn sm" id="collab-settings-guide">📖 使用说明书</button>
              <label class="collab-check collab-pro-ui-toggle" title="展开全部高级读数与权限快捷条（默认保持极简清爽）"><input type="checkbox" id="collab-pro-ui-chk"> 展开专业控件</label>
              <label class="collab-check collab-auto-update-toggle" title="仅在审查通过、全部测试通过且只改协作室界面时自动同步到本机，不会自动发官网"><input type="checkbox" id="collab-auto-update-ui"> 改完界面自动同步本机</label>
              <small id="collab-auto-update-status" class="collab-auto-update-status">默认关闭；只同步你电脑本地，发官网需单独同意。</small>
            </div>
            <div class="collab-topbar-metrics">
              <div class="collab-channel-seg" id="collab-channel-seg" role="tablist" aria-label="房间视角" hidden>
                <button type="button" class="collab-channel-btn is-active" data-room-channel="assistant" role="tab" aria-selected="true" title="个人助手：日常问答、只读排查与确认派发"><svg class="pa-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6c-.5.4-1.3.1-1.3-.6V16A2.5 2.5 0 0 1 4 13.5z"/></svg>助手</button>
                <button type="button" class="collab-channel-btn" data-room-channel="workflow" role="tab" aria-selected="false" title="工作流现场：实时分工、Worktree 与审查日志"><svg class="pa-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="7" height="6" rx="1.6"/><rect x="14" y="14" width="7" height="6" rx="1.6"/><path d="M6.5 10v3.5a2 2 0 0 0 2 2H14"/></svg>工作流<span class="collab-channel-dot" id="collab-wf-live-dot" hidden></span></button>
              </div>
              <button type="button" class="collab-metric-pill is-deliverable" id="collab-deliverable-pill" hidden title="宽屏阅读本轮最终成果"></button>
              <button type="button" class="collab-metric-pill collab-perm-pill" id="collab-perm-pill" title="当前执行权限，点击直接展开权限切换开关">工作区</button>
              <button type="button" class="collab-metric-pill" id="collab-ctx-pill" title="上下文：查看协作室总上下文与各成员窗口占用">--</button>
              <button type="button" class="collab-metric-pill is-quota" id="collab-quota-pill" title="订阅额度：按厂商分开查看当前剩余额度与 5 小时窗口额度">额度</button>
              <button type="button" class="collab-metric-pill is-memory" id="collab-memory-pill" title="查看并管理当前协作室的独立共享记忆">记忆</button>
              <button type="button" class="collab-metric-pill is-roster" id="collab-roster-toggle-pill" title="展开或收起群成员详情条">成员</button>
              <button type="button" class="collab-metric-pill is-sandbox" id="collab-sandbox-pill" title="展开或折叠右侧模型后台沙箱小窗（预览网页 + 静默终端流，不抢鼠标焦点）">小窗</button>
            </div>
          </header>
          <div id="collab-metric-popover" class="collab-metric-popover" hidden></div>

          <div id="collab-supervisor-bar" class="collab-supervisor-bar hidden"></div>
          <div id="collab-roster-bar" class="collab-roster-bar hidden"></div>
          <div id="collab-sandbox-banner" class="collab-sandbox-banner" hidden></div>
          <div id="collab-bridge-banner" class="collab-banner" hidden></div>
          <div id="collab-phase-bar" class="collab-phase-bar hidden"></div>
          <div id="collab-group-dashboard" class="collab-group-dashboard" hidden></div>
          <div id="collab-group-discussion" class="collab-group-discussion" hidden></div>
          <div id="collab-search-bar" class="collab-search-bar" hidden>
            <div class="collab-search-row">
              <input type="search" id="collab-search-input" class="collab-search-input" placeholder="搜索指令、成员回复、交接摘要或最终成果…">
              <span id="collab-search-count" class="collab-search-count">0/0</span>
              <button type="button" class="collab-btn sm" id="collab-search-prev" title="上一个结果 (Shift+Enter)">↑</button>
              <button type="button" class="collab-btn sm" id="collab-search-next" title="下一个结果 (Enter)">↓</button>
              <button type="button" class="collab-btn sm" id="collab-search-close" title="关闭搜索 (Esc)">✕</button>
            </div>
            <div class="collab-search-scopes" id="collab-search-scopes" role="tablist" aria-label="搜索范围">
              <button type="button" class="collab-search-scope is-active" data-search-scope="all">全部</button>
              <button type="button" class="collab-search-scope" data-search-scope="user">指令</button>
              <button type="button" class="collab-search-scope" data-search-scope="agent">成员回复</button>
              <button type="button" class="collab-search-scope" data-search-scope="meta">交接与成果</button>
            </div>
            <div id="collab-search-extra" class="collab-search-extra" hidden></div>
          </div>
          <div id="collab-assistant-wf-bar" class="collab-assistant-wf-bar" hidden></div>
          <div id="collab-assistant-stream" class="collab-stream collab-assistant-stream" hidden></div>
          <div id="collab-stream" class="collab-stream"></div>
          <button type="button" id="collab-jump-bottom" class="collab-jump-bottom hidden" title="滚到最新消息">↓ 回到最新</button>

          <footer class="collab-composer">
            <div class="collab-mention-bar" id="collab-mention-bar"></div>
            <div id="collab-queue-bar" class="collab-queue-bar" hidden></div>
            <div id="collab-quote-bar" class="collab-quote-bar" hidden></div>
            <div id="collab-resume-bar" class="collab-resume-bar" hidden></div>
            <div id="collab-attach-bar" class="collab-attach-bar" hidden></div>
            <div class="collab-assistant-modebar" id="collab-assistant-modebar" hidden>
                <div class="pa-cs-perm" id="collab-cs-perm" title="助手对创作台的权限：观察＝只能看图和读工作流；助手＝可以修改，每次改动生成方案卡等你确认；全自动＝直接改、直接出图、自己看图迭代（最多 2 轮）" hidden>
                  <span class="pa-cs-perm-label">权限</span>
                  <button type="button" data-perm="observe">观察</button>
                  <button type="button" data-perm="assist">助手</button>
                  <button type="button" data-perm="auto">全自动</button>
                </div>
              <span class="collab-assistant-mode-pill"><svg class="pa-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5.5c0 4.3-3 8-7 9.5-4-1.5-7-5.2-7-9.5V6z"/><path d="M9 12l2 2 4-4"/></svg>只读助手<em>·</em>改代码先出派发单，改配置可一键撤销</span>
              <div class="pa-modebar-right">\n                <button type="button" class="pa-ghost-btn" id="collab-private-knowledge" hidden>本机知识</button>

                <label class="pa-switch pa-autodisp-switch" title="空闲时助手整理出派发单后直接交给后台工作流（带附件、后台繁忙或只读工作区仍需手动确认）">
                  <input type="checkbox" id="collab-assistant-autodisp-chk">
                  <span class="pa-switch-track"><span class="pa-switch-thumb"></span></span>
                  <span>空闲自动派发</span>
                </label>
                <label class="pa-switch pa-autocfg-switch" title="你明确让助手改配置时，组员/模型/分工/提示词等低风险调整直接生效并可一键撤销；权限、沙盒、工作区、外部账号、关闭审查、放宽预算等高风险改动始终需要你确认">
                  <input type="checkbox" id="collab-assistant-autocfg-chk">
                  <span class="pa-switch-track"><span class="pa-switch-thumb"></span></span>
                  <span>低风险配置直接生效</span>
                </label>
                <button type="button" class="collab-btn sm" id="collab-assistant-reset-btn" title="仅清空个人助手对话与助手独立记忆，不影响工作流记录">新对话</button>
              </div>
            </div>
            <div class="collab-composer-modebar" id="collab-composer-modebar">
              <div class="collab-perm-seg is-composer" role="radiogroup" aria-label="本轮运行模式">
                <button type="button" class="collab-perm-opt" data-composer-perm="readonly" aria-checked="false" title="禁止修改文件或执行写命令">🛡️ 仅查看</button>
                <button type="button" class="collab-perm-opt" data-composer-perm="plan" aria-checked="false" title="严格三道规划审阅：先审派活 -> 再审各成员只读计划 -> 越界修改先问意图再上报审批">📋 规划审阅</button>
                <button type="button" class="collab-perm-opt is-active" data-composer-perm="workspace" aria-checked="true" title="允许在当前绑定工作目录内读写和跑测试">📝 工作区内</button>
                <button type="button" class="collab-perm-opt" data-composer-perm="full" aria-checked="false" title="可跨工作目录读写并免确认执行（高危清盘仍拦截）">🔓 完全权限</button>
              </div>
              <span class="collab-composer-mode-hint" id="collab-composer-mode-hint">📝 工作区内：允许在当前工作目录内读写和跑测试</span>
            </div>
            <div id="cb-work-hint" hidden></div>
            <form class="collab-form" id="collab-form">
              <input type="file" id="collab-file-input" multiple hidden>
              <button type="button" class="collab-btn sm" id="collab-attach-btn" title="添加附件（支持粘贴截图 / 拖拽文件，最多 6 个、合计 ≤ ${COLLAB_ATT_LIMIT_MB} MB）">📎</button>
              <textarea id="collab-prompt" aria-describedby="cb-work-hint" rows="1" placeholder="写下任务和验收要求，也可 @成员…"></textarea>
              <div class="collab-polish-wrap" id="collab-polish-wrap">
                <button type="button" class="collab-btn sm collab-polish-btn" id="collab-polish-btn" title="用轻量/本机模型把口语整理成结构化需求（保留原话，不占成员名额）">✨ 润色</button>
                <button type="button" class="collab-btn sm collab-polish-cfg-btn" id="collab-polish-cfg-btn" title="选择或配置润色模型" aria-label="选择或配置润色模型">▾</button>
                <button type="button" class="collab-btn sm collab-polish-undo" id="collab-polish-undo" hidden title="撤销润色，恢复原话">↩</button>
                <div class="collab-polish-pop" id="collab-polish-pop" hidden></div>
              </div>
              <button type="button" class="collab-btn warn" id="collab-pause-btn" hidden title="暂停当前进度并保存断点，稍后可一键续跑">⏸ 暂停</button>
              <button type="button" class="collab-btn danger" id="collab-stop-btn" hidden title="彻底中止本轮任务并清空断点">彻底停止</button>
              <button type="button" class="collab-btn danger" id="collab-assistant-stop-btn" hidden title="仅停止当前个人助手回复，不影响后台正在运行的工作流">停止</button>
              <button type="button" class="collab-btn" id="collab-enqueue-btn" hidden title="不打断当前任务，将本条指令排入队列，前单完成后自动按顺序执行（可连续下多单挂机）">+ 排队</button>
              <button type="submit" class="collab-btn primary" id="collab-run-btn">开始协作</button>
            </form>
          </footer>
        </section>

        <aside class="collab-inspector" id="collab-inspector">
          <div class="collab-ins-tabs" id="collab-ins-tabs">
            <button type="button" data-tab="comfy" id="collab-tab-comfy" hidden title="创作面板：实时工作流、参数、LoRA 与出图">🎨 创作</button>
            <button type="button" class="active" data-tab="deliverable">最终成果</button>
            <button type="button" data-tab="roster">成员与模型 <small id="collab-members-count">0</small></button>
            <button type="button" data-tab="sandbox">后台小窗 <small id="collab-sandbox-count">0</small></button>
            <button type="button" class="collab-ins-close" id="collab-ins-close" title="收起右侧面板">✕</button>
          </div>
          <div class="collab-ins-body" id="collab-ins-body"></div>
        </aside>
      </div>
      <div id="collab-toast" class="collab-toast" hidden></div>
    `;

    $('#collab-drawer-btn', sec).onclick = () => window.AiryUI?.toggleDrawer?.();
    const findRoom = $('#collab-find-room',sec);
    findRoom.oninput = () => { renderRoomsList(); $('#collab-rooms',sec).scrollTop = 0; };
    findRoom.onkeydown = e => {
      if (e.key === 'Escape' && findRoom.value) {e.stopPropagation();findRoom.value = '';findRoom.oninput();}
    };
    const toggle = $('#cb-tool-toggle',sec), tools = $('#cb-toolbox',sec);
    sec.append(tools);
    function showTools(open) {
      tools.hidden = !open;
      toggle.setAttribute('aria-expanded',String(open));
      if (open) {
        const parent = sec.getBoundingClientRect(), rect = toggle.getBoundingClientRect();
        tools.style.left = Math.max(6,Math.min(parent.width-tools.offsetWidth-6,rect.right-parent.left-tools.offsetWidth))+'px';
        tools.style.top = (rect.bottom-parent.top+6)+'px';
      }
    }
    toggle.onclick = () => showTools(tools.hidden);
    sec.addEventListener('click', e => { if (!tools.hidden && !toggle.contains(e.target)) showTools(false); });
    sec.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !tools.hidden) {showTools(false);toggle.focus();e.stopPropagation();}
    });
    sec.addEventListener('focusout', e => {
      if (!tools.hidden && e.relatedTarget && !tools.contains(e.relatedTarget) && e.relatedTarget!==toggle) showTools(false);
    });
    $('#collab-new-btn', sec).onclick = () => renderNewRoomModal();
    $('#collab-new-group-btn', sec).onclick = () => renderNewGroupModal();
    $('#collab-invite-btn', sec).onclick = () => openInviteCoCommanderModal();
    $('#collab-harness-toggle', sec).onclick = () => {
      const box = $('#collab-harnesses-box', sec);
      const toggleBtn = $('#collab-harness-toggle', sec);
      if (!box || !toggleBtn) return;
      const collapsed = box.classList.toggle('is-collapsed');
      toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      const caret = toggleBtn.querySelector('.collab-harnesses-caret');
      if (caret) caret.textContent = collapsed ? '▸' : '▾';
    };
    $('#collab-refresh-harness', sec).onclick = async () => {
      const btn = $('#collab-refresh-harness', sec);
      const meta = $('#collab-scan-meta', sec);
      btn.disabled = true;
      btn.textContent = '扫描中…';
      if (meta) meta.textContent = '正在探测本机 CLI 与 API Bot…';
      try {
        studio.harnesses = await apiJson('/api/collab/harnesses?refresh=1');
        syncHarnessesEverywhere();
        const clis = (studio.harnesses.clis || []).filter((c) => c.id !== 'custom-cli');
        const readyClis = clis.filter((c) => c.available);
        const guiClis = clis.filter((c) => !c.available && c.guiPath);
        const bots = studio.harnesses.apiBots || [];
        const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        if (meta) {
          meta.textContent = `${timeStr} 已扫描 · 可用 CLI ${readyClis.length} 个 · API Bot ${bots.length} 个`;
        }
        const cliText = readyClis.length
          ? `CLI 就绪：${readyClis.map((c) => c.name.replace(/ CLI$/, '')).join('、')}`
          : '暂无无头 CLI';
        const guiText = guiClis.length
          ? `；已发现桌面端：${guiClis.map((c) => c.name.split(' / ')[0]).join('、')}`
          : '';
        showToast(`扫描完成：${cliText}；平台 API Bot ×${bots.length}${guiText}`, 'ok', 4200);
      } catch (e) {
        if (meta) meta.textContent = `扫描失败：${e.message}`;
        showToast('扫描失败：' + e.message, 'error', 5000);
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.textContent = '↻ 扫描';
        }
      }
    };
    $('#collab-topbar-more', sec).onclick = () => {
      const settings = $('#collab-topbar-settings', sec);
      if (settings) settings.hidden = !settings.hidden;
    };
    const proUiChk = $('#collab-pro-ui-chk', sec);
    const applyCollabUiDensity = (isPro) => {
      sec.dataset.collabUi = isPro ? 'pro' : 'clean';
      if (proUiChk) proUiChk.checked = Boolean(isPro);
      try { localStorage.setItem('agent-chat-collab-pro-ui', isPro ? '1' : '0'); } catch {}
    };
    let savedCollabPro = false;
    try { savedCollabPro = localStorage.getItem('agent-chat-collab-pro-ui') === '1'; } catch {}
    applyCollabUiDensity(savedCollabPro);
    if (proUiChk) proUiChk.onchange = () => {applyCollabUiDensity(proUiChk.checked);renderRoomHeader();};
    $('#collab-settings-memory', sec).onclick = () => openRoomMemory();
    const memPill = $('#collab-memory-pill', sec);
    if (memPill) memPill.onclick = () => openRoomMemory();
    const rosterTogglePill = $('#collab-roster-toggle-pill', sec);
    if (rosterTogglePill) {
      rosterTogglePill.onclick = () => {
        studio.rosterBarExpanded = !studio.rosterBarExpanded;
        renderRosterBar();
      };
    }
    const inboxBtn = $('#collab-inbox-btn', sec);
    if (inboxBtn) {
      inboxBtn.onclick = (e) => {
        e.stopPropagation();
        openAttentionInbox();
      };
    }
    const autoUpdateCheckbox = $('#collab-auto-update-ui', sec);
    if (autoUpdateCheckbox) {
      autoUpdateCheckbox.checked = studio.currentRoom?.autoApplyLocalUi === true;
      autoUpdateCheckbox.onchange = async () => {
        autoUpdateCheckbox.disabled = true;
        try {
          await patchRoom({ autoApplyLocalUi: autoUpdateCheckbox.checked });
          showToast(autoUpdateCheckbox.checked ? '已启用：审查与测试通过的协作室UI会自动更新到本机' : '已关闭本机自动更新', 'ok');
        } catch (err) {
          autoUpdateCheckbox.checked = studio.currentRoom?.autoApplyLocalUi === true;
          showToast('自动更新设置失败：' + err.message, 'error');
        } finally { autoUpdateCheckbox.disabled = false; }
      };
    }
    $('#collab-settings-roster', sec).onclick = () => {
      setActiveTab('roster');
      sec.classList.remove('inspector-collapsed');
      sec.classList.add('show-inspector');
      renderInspectorBody();
    };
    $('#collab-settings-context', sec).onclick = () => {
      studio.openPopover = studio.openPopover === 'context' ? '' : 'context';
      renderMetricPopover();
    };
    const guideBtn = $('#collab-guide-btn', sec);
    if (guideBtn) guideBtn.onclick = () => openCollabGuideModal();
    const benchBtn = $('#collab-benchmark-btn', sec);
    if (benchBtn) benchBtn.onclick = () => openBenchmarkModal();
    const comfyBtn = $('#collab-comfy-btn', sec);
    if (comfyBtn) comfyBtn.onclick = () => {
      const r = studio.currentRoom;
      if (isCreativeRoom(r) && typeof window.AgentChatComfyStudio?.openWorkflow === 'function') {
        window.AgentChatComfyStudio.openWorkflow(r.comfyWorkflowId || '');
      } else {
        openComfyRoomBindModal();
      }
    };
    if (!window.__collabComfyPanelReadyHooked) {
      window.__collabComfyPanelReadyHooked = true;
      window.addEventListener('comfy-studio-ready', () => {
        if (studio.open && studio.activeTab === 'comfy' && studio.currentRoom) renderInspectorBody();
      });
    }
    const settingsGuideBtn = $('#collab-settings-guide', sec);
    if (settingsGuideBtn) settingsGuideBtn.onclick = () => openCollabGuideModal();
    const permPillBtn = $('#collab-perm-pill', sec);
    if (permPillBtn) {
      permPillBtn.onclick = () => {
        const settings = $('#collab-topbar-settings', sec);
        if (settings) settings.hidden = false;
        const activeBtn = $('#collab-perm-seg .collab-perm-opt', sec);
        activeBtn?.focus?.();
      };
    }
    $('#collab-toggle-rail', sec).onclick = (e) => {
      e.stopPropagation();
      sec.classList.remove('show-inspector');
      sec.classList.toggle('show-rail');
    };
    $('#collab-toggle-ins', sec).onclick = (e) => {
      e.stopPropagation();
      sec.classList.remove('show-rail');
      if (window.innerWidth >= 1081) {
        sec.classList.toggle('inspector-collapsed');
        if (sec.classList.contains('is-pa-channel')) {
          // 记住用户在助手视图里的面板开合选择
          studio.paInsUserCollapsed = sec.classList.contains('inspector-collapsed');
          studio.paAutoCollapsedIns = false;
        }
      } else {
        sec.classList.toggle('show-inspector');
      }
    };
    $('#collab-ins-close', sec).onclick = () => {
      if (window.innerWidth >= 1081) {
        sec.classList.add('inspector-collapsed');
      } else {
        sec.classList.remove('show-inspector');
      }
    };
    const sandboxPill = $('#collab-sandbox-pill', sec);
    if (sandboxPill) {
      sandboxPill.onclick = () => {
        const isDesktop = window.innerWidth >= 1081;
        const isOpen = isDesktop ? !sec.classList.contains('inspector-collapsed') : sec.classList.contains('show-inspector');
        if (isOpen && studio.activeTab === 'sandbox') {
          if (isDesktop) sec.classList.add('inspector-collapsed');
          else sec.classList.remove('show-inspector');
          return;
        }
        setActiveTab('sandbox');
        sec.classList.remove('inspector-collapsed');
        if (!isDesktop) sec.classList.add('show-inspector');
        renderInspectorBody();
      };
    }
    $('.collab-stage', sec)?.addEventListener('click', (e) => {
      if (window.innerWidth >= 760) return;
      if (e.target.closest('#collab-toggle-rail, #collab-toggle-ins')) return;
      if (sec.classList.contains('show-rail') || sec.classList.contains('show-inspector')) {
        sec.classList.remove('show-rail', 'show-inspector');
      }
    });
    $('#collab-deliverable-pill', sec).onclick = () => openDeliverableReaderModal();
    $('#collab-ctx-pill', sec).onclick = (e) => {
      e.stopPropagation();
      studio.openPopover = studio.openPopover === 'context' ? '' : 'context';
      renderMetricPopover();
    };
    $('#collab-quota-pill', sec).onclick = (e) => {
      e.stopPropagation();
      if (studio.openPopover === 'quota') {
        closeMetricPopover();
        return;
      }
      studio.openPopover = 'quota';
      renderMetricPopover();
      fetchQuotas(!studio.quotas);
    };
    if (!window.__agentChatCollabPopoverHooked) {
      window.__agentChatCollabPopoverHooked = true;
      document.addEventListener('click', (e) => {
        if (!studio.openPopover) return;
        const popEl = $('#collab-metric-popover');
        if (popEl && typeof e.composedPath === 'function' && e.composedPath().includes(popEl)) return;
        if (e.target?.closest?.('#collab-metric-popover, #collab-ctx-pill, #collab-quota-pill, #collab-settings-context')) return;
        closeMetricPopover();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && studio.openPopover) closeMetricPopover();
        const collabActive = studio.open && sec && !sec.classList.contains('hidden');
        if (!collabActive) return;
        if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'f') {
          e.preventDefault();
          openCollabSearch();
        } else if (e.key === 'Escape' && studio.search?.open) {
          closeCollabSearch({ clearQuery: false });
        }
      });
    }
    wireCollabSearchUi(sec);
    $('#collab-ws-files-btn', sec).onclick = () => openWorkspaceFilesModal();
    $('#collab-cwd-pill', sec).onclick = () => {
      if (!studio.currentRoom) {
        renderNewRoomModal();
        return;
      }
      setActiveTab('roster');
      sec.classList.add('show-inspector');
      renderInspectorBody();
      const details = $('#cb-room-details');
      if (details) details.open = true;
      setTimeout(() => $('#cb-room-cwd')?.focus(), 30);
    };

    $('#collab-mode-select', sec).onchange = async (e) => {
      if (!studio.currentRoom) {
        showToast('请先新建或选择一个协作室后再调整配置', 'warn');
        return;
      }
      const nextMode = e.target.value;
      const conflict = findParallelModelConflict({ mode: nextMode, members: studio.currentRoom.members || [] });
      if (conflict) {
        e.target.value = studio.currentRoom.mode || 'orchestrated';
        showParallelConflictModal(conflict);
        return;
      }
      try {
        await patchRoom({ mode: nextMode });
        showToast('已更新协作方式', 'ok');
      } catch (err) {
        e.target.value = studio.currentRoom.mode || 'orchestrated';
        showToast('更新失败：' + err.message, 'error', 4500);
      }
    };

    const permSelectEl = $('#collab-perm-select', sec);
    if (permSelectEl) {
      permSelectEl.onchange = async (e) => applyPermissionMode(e.target.value);
    }
    const permSegEl = $('#collab-perm-seg', sec);
    if (permSegEl) {
      permSegEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-perm]');
        if (!btn) return;
        applyPermissionMode(btn.dataset.perm);
      });
    }
    const composerModeBarEl = $('#collab-composer-modebar', sec);
    if (composerModeBarEl) {
      composerModeBarEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-composer-perm]');
        if (!btn) return;
        applyPermissionMode(btn.dataset.composerPerm);
      });
    }

    const coPermField = $('#collab-co-perm-field', sec);
    const coPermToggle = $('#collab-co-perm-toggle', sec);
    const coPermPopover = $('#collab-co-perm-popover', sec);
    coPermField.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn === coPermToggle) {
        if (guardCoPermissionEdit()) setCoPermissionPanelOpen(coPermPopover.hidden);
      } else if (btn.dataset.coDefaultPerm) {
        updateCoPermission(btn.dataset.coDefaultPerm);
      } else if (btn.dataset.coWsRead) {
        const nextVal = btn.dataset.next === '1';
        updateCoCollaboratorPatch({ allowWorkspaceRead: nextVal }, btn.dataset.coWsRead, nextVal ? '已允许该副指挥读取工作区' : '已收回该副指挥读取工作区权限');
      } else if (btn.dataset.coWsUpload) {
        const nextVal = btn.dataset.next === '1';
        updateCoCollaboratorPatch({ allowWorkspaceUpload: nextVal }, btn.dataset.coWsUpload, nextVal ? '已允许该副指挥上传文件到工作区' : '已收回该副指挥上传工作区权限');
      } else if (btn.dataset.coUserId) {
        updateCoPermission(btn.dataset.coPerm || null, btn.dataset.coUserId);
      }
    });
    document.addEventListener('click', (e) => {
      if (!coPermPopover.hidden && !e.composedPath().includes(coPermField)) setCoPermissionPanelOpen(false);
    });
    coPermField.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || coPermPopover.hidden) return;
      e.stopPropagation();
      setCoPermissionPanelOpen(false);
      coPermToggle.focus();
    });

    $('#collab-ins-tabs', sec).addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn) return;
      setActiveTab(btn.dataset.tab);
      renderInspectorBody();
    });

    const form = $('#collab-form', sec);
    const ta = $('#collab-prompt', sec);
    if (ta) {
      const resizePrompt = () => syncPromptHeight(ta);
      ta.addEventListener('input', resizePrompt);
    }
    startAssetVersionWatcher();
    const rosterBarEl = $('#collab-roster-bar', sec);
    if (rosterBarEl && !rosterBarEl.dataset.hScrollBound) {
      rosterBarEl.dataset.hScrollBound = '1';
      rosterBarEl.addEventListener('wheel', (e) => {
        if (rosterBarEl.scrollWidth <= rosterBarEl.clientWidth) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          rosterBarEl.scrollLeft += e.deltaY;
        }
      }, { passive: false });
      let dragging = false;
      let moved = false;
      let startX = 0;
      let startLeft = 0;
      rosterBarEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || rosterBarEl.scrollWidth <= rosterBarEl.clientWidth) return;
        dragging = true;
        moved = false;
        startX = e.clientX;
        startLeft = rosterBarEl.scrollLeft;
        rosterBarEl.classList.add('is-dragging');
      });
      window.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        if (Math.abs(dx) > 4) moved = true;
        if (moved) rosterBarEl.scrollLeft = startLeft - dx;
      });
      window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        rosterBarEl.classList.remove('is-dragging');
        if (moved) {
          const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
          rosterBarEl.addEventListener('click', swallow, { capture: true, once: true });
          setTimeout(() => rosterBarEl.removeEventListener('click', swallow, { capture: true }), 40);
        }
      });
    }
    const streamEl = $('#collab-stream', sec);
    const jumpBtn = $('#collab-jump-bottom', sec);
    if (streamEl) {
      streamEl.addEventListener('scroll', () => {
        if (Date.now() > (studio._programmaticScrollUntil || 0)) {
          studio.streamPinnedToBottom = isStreamNearBottom(streamEl, 90);
        }
        updateJumpBottomBtn(false);
      }, { passive: true });
    }
    if (jumpBtn && streamEl) {
      jumpBtn.onclick = () => {
        studio.unreadDeltaHint = false;
        scrollStreamToBottom(streamEl, { smooth: true });
      };
    }
    const composer = $('.collab-composer', sec);
    const attachBtn = $('#collab-attach-btn', sec);
    const fileInput = $('#collab-file-input', sec);
    if (attachBtn && fileInput) {
      attachBtn.onclick = () => fileInput.click();
      fileInput.onchange = () => {
        if (fileInput.files?.length) addAttachmentFiles(fileInput.files);
        fileInput.value = '';
      };
    }

    // ── ✨ 润色需求（独立润色模型设置，不占用协作室成员席位） ──
    const polishBtn = $('#collab-polish-btn', sec);
    const polishCfgBtn = $('#collab-polish-cfg-btn', sec);
    const polishUndoBtn = $('#collab-polish-undo', sec);
    const polishPop = $('#collab-polish-pop', sec);
    let lastRawBeforePolish = '';
    const closePolishPop = () => { if (polishPop) polishPop.hidden = true; };

    const renderPolishPopover = () => {
      if (!polishPop) return;
      const room = studio.currentRoom;
      if (!room) {
        polishPop.innerHTML = '<div class="collab-polish-pop-empty">请先选择一个协作室</div>';
        return;
      }
      const pc = room.polishConfig || { mode: 'auto', memberId: '', baseUrl: '', model: '', hasKey: false, keyMask: '' };
      const httpMembers = (room.members || []).filter((m) => m.enabled !== false && m.kind === 'http-openai' && m.baseUrl);
      const memberOptions = httpMembers.map((m) => `
        <label class="collab-polish-opt">
          <input type="radio" name="polish-mode" value="member:${esc(m.id)}" ${pc.mode === 'member' && pc.memberId === m.id ? 'checked' : ''}>
          <span><b>复用 ${esc(m.name)}</b><small>${esc(m.activeScheduledModel || m.model || '')}</small></span>
        </label>
      `).join('');

      polishPop.innerHTML = `
        <div class="collab-polish-pop-hd">
          <span>✨ 润色模型设置</span>
          <small>仅用于整理需求，不加入成员列表</small>
        </div>
        <div class="collab-polish-opts">
          <label class="collab-polish-opt">
            <input type="radio" name="polish-mode" value="auto" ${!pc.mode || pc.mode === 'auto' ? 'checked' : ''}>
            <span><b>自动选最省最快模型（推荐）</b><small>优先复用房间内轻量 API 成员，其次自动探测本机 OpenAI 兼容模型</small></span>
          </label>
          <label class="collab-polish-opt">
            <input type="radio" name="polish-mode" value="local" ${pc.mode === 'local' ? 'checked' : ''}>
            <span><b>本机兼容模型（零成本）</b><small>${esc(pc.mode === 'local' && pc.baseUrl ? `${pc.baseUrl}${pc.model ? ` · ${pc.model}` : ''}` : '支持 Ollama / llama.cpp / LM Studio 等本地接口')}</small></span>
          </label>
          ${memberOptions}
          <label class="collab-polish-opt">
            <input type="radio" name="polish-mode" value="custom" ${pc.mode === 'custom' ? 'checked' : ''}>
            <span><b>自定义 OpenAI 兼容接口</b><small>${pc.hasKey ? `已存 Key (${esc(pc.keyMask)})` : '填写任意便宜/本地接口'}</small></span>
          </label>
        </div>
        <div class="collab-polish-custom" id="collab-polish-custom-fields" ${pc.mode === 'custom' || pc.mode === 'local' ? '' : 'hidden'}>
          <input type="text" id="collab-polish-url" placeholder="Base URL（如 http://127.0.0.1:11434/v1）" value="${esc(pc.baseUrl || '')}">
          <input type="text" id="collab-polish-model" placeholder="模型名（如 qwen2.5 / deepseek-chat）" value="${esc(pc.model || '')}">
          <input type="password" id="collab-polish-key" placeholder="${pc.hasKey ? `已保存 Key（${esc(pc.keyMask)}，留空保持不变）` : 'API Key（本机模型可留空）'}" autocomplete="off">
        </div>
        <div class="collab-polish-pop-ft">
          <button type="button" class="collab-btn sm" id="collab-polish-cancel">取消</button>
          <button type="button" class="collab-btn sm primary" id="collab-polish-save">保存润色模型</button>
        </div>
      `;

      const customFields = $('#collab-polish-custom-fields', polishPop);
      const urlInput = $('#collab-polish-url', polishPop);
      const modelInput = $('#collab-polish-model', polishPop);
      const keyInput = $('#collab-polish-key', polishPop);

      polishPop.querySelectorAll('input[name="polish-mode"]').forEach((radio) => {
        radio.onchange = () => {
          const val = radio.value;
          const showFields = val === 'custom' || val === 'local';
          if (customFields) customFields.hidden = !showFields;
          if (val === 'local' && pc.mode === 'local') {
            if (urlInput && !urlInput.value.trim() && pc.baseUrl) urlInput.value = pc.baseUrl;
            if (modelInput && !modelInput.value.trim() && pc.model) modelInput.value = pc.model;
          }
        };
      });

      $('#collab-polish-cancel', polishPop).onclick = closePolishPop;
      $('#collab-polish-save', polishPop).onclick = async () => {
        const checked = polishPop.querySelector('input[name="polish-mode"]:checked')?.value || 'auto';
        let mode = 'auto';
        let memberId = '';
        if (checked.startsWith('member:')) {
          mode = 'member';
          memberId = checked.slice('member:'.length);
        } else {
          mode = checked;
        }
        const payload = {
          mode,
          memberId,
          baseUrl: (mode === 'custom' || mode === 'local') ? String(urlInput?.value || '').trim() : '',
          model: (mode === 'custom' || mode === 'local') ? String(modelInput?.value || '').trim() : '',
          ...(String(keyInput?.value || '').trim() ? { apiKey: String(keyInput.value).trim() } : {}),
        };
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/polish-config`, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          if (res?.polishConfig) room.polishConfig = res.polishConfig;
          showToast('润色模型已保存', 'ok', 2400);
          closePolishPop();
        } catch (e) {
          showToast('保存失败：' + e.message, 'error', 4000);
        }
      };
    };

    if (polishCfgBtn && polishPop) {
      polishCfgBtn.onclick = (e) => {
        e.stopPropagation();
        if (polishPop.hidden) {
          renderPolishPopover();
          polishPop.hidden = false;
        } else {
          polishPop.hidden = true;
        }
      };
      document.addEventListener('click', (e) => {
        if (!polishPop.hidden && !polishPop.contains(e.target) && e.target !== polishCfgBtn) {
          polishPop.hidden = true;
        }
      });
    }

    if (polishUndoBtn) {
      polishUndoBtn.onclick = () => {
        if (!lastRawBeforePolish) return;
        ta.value = lastRawBeforePolish;
        syncPromptHeight(ta);
        polishUndoBtn.hidden = true;
        lastRawBeforePolish = '';
        ta.focus();
      };
    }

    if (polishBtn) {
      polishBtn.onclick = async () => {
        const room = studio.currentRoom;
        if (!room) return showToast('请先选择一个协作室', 'warn', 2400);
        const raw = String(ta.value || '').trim();
        if (!raw) return showToast('请先在输入框写一句需求再点润色', 'warn', 2400);
        closePolishPop();
        polishBtn.disabled = true;
        const oldLabel = polishBtn.textContent;
        polishBtn.textContent = '✨ 润色中…';
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/polish-prompt`, {
            method: 'POST',
            body: JSON.stringify({ prompt: raw }),
          });
          if (res?.polished && String(res.polished).trim() !== '') {
            lastRawBeforePolish = raw;
            ta.value = res.polished;
            syncPromptHeight(ta);
            if (polishUndoBtn) polishUndoBtn.hidden = false;
            const secStr = ((Number(res.elapsedMs) || 0) / 1000).toFixed(1);
            showToast(`已由「${res.usedLabel || res.usedModel}」整理完成（${secStr}s），可核对后发送或点 ↩ 撤销`, 'ok', 4200);
            ta.focus();
          } else {
            showToast('润色返回内容为空，请重试或点击 ▾ 切换润色模型', 'warn', 4200);
          }
        } catch (e) {
          showToast(e.message || '润色失败', 'error', 5000);
        } finally {
          polishBtn.disabled = false;
          polishBtn.textContent = oldLabel;
        }
      };
    }
    ta.addEventListener('paste', (e) => {
      let files = Array.from(e.clipboardData?.files || []);
      if (!files.length) files = Array.from(e.clipboardData?.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
      if (files.length) {
        e.preventDefault();
        addAttachmentFiles(files);
      }
    });
    if (composer) {
      composer.addEventListener('dragover', (e) => {
        e.preventDefault();
        composer.classList.add('is-dragover');
      });
      composer.addEventListener('dragleave', () => composer.classList.remove('is-dragover'));
      composer.addEventListener('drop', (e) => {
        composer.classList.remove('is-dragover');
        e.preventDefault();
        const files = e.dataTransfer?.files;
        if (files && files.length) {
          addAttachmentFiles(files);
        }
      });
    }
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (getActiveRoomChannel(studio.currentRoom) === 'assistant') {
        await sendAssistantMessage();
      } else {
        await startRun();
      }
    };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (getActiveRoomChannel(studio.currentRoom) === 'assistant') {
          sendAssistantMessage();
        } else {
          startRun();
        }
      }
    });
    const channelSeg = $('#collab-channel-seg', sec);
    if (channelSeg) {
      channelSeg.querySelectorAll('[data-room-channel]').forEach((btn) => {
        btn.onclick = () => {
          const ch = btn.getAttribute('data-room-channel') === 'workflow' ? 'workflow' : 'assistant';
          setActiveRoomChannel(ch);
        };
      });
    }
    const aStopBtn = $('#collab-assistant-stop-btn', sec);
    if (aStopBtn) {
      aStopBtn.onclick = () => stopAssistantTurn();
    }
    const aResetBtn = $('#collab-assistant-reset-btn', sec);
    if (aResetBtn) {
      aResetBtn.onclick = () => resetAssistantThreadUi();
    }
    const aAutoChk = $('#collab-assistant-autodisp-chk', sec);
    if (aAutoChk) {
      aAutoChk.onchange = async () => {
        const room = studio.currentRoom;
        if (!room || room.isRemote) return;
        const nextMode = aAutoChk.checked ? 'auto' : 'confirm';
        aAutoChk.disabled = true;
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-settings`, {
            method: 'POST',
            body: JSON.stringify({ dispatchMode: nextMode }),
          });
          const th = ensureClientAssistantThread(room);
          th.dispatchMode = res?.dispatchMode === 'auto' ? 'auto' : 'confirm';
          aAutoChk.checked = th.dispatchMode === 'auto';
          showToast(th.dispatchMode === 'auto' ? '已开启空闲自动派发（带附件或后台繁忙时仍需确认）' : '已切换为确认后派发', 'ok', 2800);
        } catch (err) {
          aAutoChk.checked = !aAutoChk.checked;
          showToast('切换派发模式失败：' + err.message, 'error', 3500);
        } finally {
          aAutoChk.disabled = false;
        }
      };
    }
    const aCfgChk = $('#collab-assistant-autocfg-chk', sec);
    if (aCfgChk) {
      aCfgChk.onchange = async () => {
        const room = studio.currentRoom;
        if (!room || room.isRemote) return;
        const nextMode = aCfgChk.checked ? 'auto' : 'confirm';
        aCfgChk.disabled = true;
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-settings`, {
            method: 'POST',
            body: JSON.stringify({ configMode: nextMode }),
          });
          const th = ensureClientAssistantThread(room);
          th.configMode = res?.configMode === 'confirm' ? 'confirm' : 'auto';
          aCfgChk.checked = th.configMode === 'auto';
          showToast(th.configMode === 'auto' ? '低风险配置将直接生效（可撤销），高风险仍需确认' : '助手的所有配置调整都会先让你确认', 'ok', 2800);
        } catch (err) {
          aCfgChk.checked = !aCfgChk.checked;
          showToast('切换失败：' + err.message, 'error', 3500);
        } finally {
          aCfgChk.disabled = false;
        }
      };
    }
    const sendRoomControl = async (room, action, extra = null) => {
      if (!room) return null;
      const roomId = room.id;
      try {
        if (room.isRemote) {
          return await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/control`, {
            method: 'POST',
            body: JSON.stringify({
              action,
              ...(extra && typeof extra === 'object' ? extra : {}),
            }),
          });
        }
        if (action === 'retry-task') {
          return await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/retry-task`, {
            method: 'POST',
            body: JSON.stringify({ taskId: extra?.taskId || '' }),
          });
        }
        return await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/${action}`, {
          method: 'POST',
          ...(extra && typeof extra === 'object' ? { body: JSON.stringify(extra) } : {}),
        });
      } catch (err) {
        if (/未实现 co-control/.test(String(err?.message || ''))) {
          throw new Error('机主端版本较旧，请提醒机主更新到最新版后即可远程操作');
        }
        throw err;
      }
    };
    window.__collabSendRoomControl = sendRoomControl;
    $('#collab-enqueue-btn', sec).onclick = async () => {
      if (!studio.currentRoom) return;
      if (studio.pendingAttachments.some((item) => item.loading)) { showToast('附件正在读取，请稍后加入排队', 'warn'); return; }
      const ta = $('#collab-prompt');
      const draftText = ta ? ta.value : '';
      const prompt = draftText.trim();
      const atts = (studio.pendingAttachments || []).slice();
      if (!prompt && !atts.length) {
        ta?.focus();
        showToast('请输入要排队的下一单任务目标或添加附件', 'warn');
        return;
      }
      const btn = $('#collab-enqueue-btn', sec);
      const roomId = studio.currentRoom.id;
      const finalPrompt = composeQuotedPrompt(prompt) || '请查看并处理我发送的附件。';
      const payload = {
        prompt: finalPrompt,
        attachments: atts.map(({ name, data }) => ({ name, data })),
      };
      if (btn) btn.disabled = true;
      try {
        const res = studio.currentRoom.isRemote
          ? await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/run`, { method: 'POST', body: JSON.stringify(payload) })
          : await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/run`, {
              method: 'POST',
              signal: atts.length ? AbortSignal.timeout(COLLAB_UPLOAD_TIMEOUT_MS) : undefined,
              body: JSON.stringify(payload),
            });
        if (ta && ta.value === draftText) { ta.value = ''; syncPromptHeight(ta); }
        studio.pendingQuote = null;
        renderQuoteBar();
        if (atts.length) {
          studio.pendingAttachments = studio.pendingAttachments.filter((item) => !atts.includes(item));
          renderAttachBar();
        }
        if (res?.queueItem && studio.currentRoom?.id === roomId) {
          const curQ = Array.isArray(studio.currentRoom.commandQueue) ? studio.currentRoom.commandQueue : [];
          if (!curQ.some((x) => x?.id === res.queueItem.id)) {
            studio.currentRoom.commandQueue = [...curQ, res.queueItem];
          }
          renderQueueBar();
        }
        updateRunningUi();
        const total = Array.isArray(studio.currentRoom?.commandQueue) ? studio.currentRoom.commandQueue.length : 1;
        showToast(`已排入第 ${total} 单，前序任务完成后将自动按顺序执行（可继续连续加单）`, 'ok', 4000);
      } catch (err) {
        showToast('加入排队失败：' + (err?.message || err), 'error', 4500);
      } finally {
        if (btn && btn.isConnected) btn.disabled = false;
      }
    };

    $('#collab-pause-btn', sec).onclick = async () => {
      if (!studio.currentRoom) return;
      const btn = $('#collab-pause-btn', sec);
      const origLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ 暂停中…';
      try {
        const res = await sendRoomControl(studio.currentRoom, 'pause');
        studio.currentRoom.running = false;
        studio.currentRoom.pausedRun = res?.pausedRun !== undefined
          ? res.pausedRun
          : (studio.currentRoom.pausedRun || { prompt: '', doneCount: 0, totalCount: 0, pausedAt: Date.now() });
        updateRunningUi();
        renderSupervisorBar(studio.currentRoom.supervisorState || null);
        renderLiveWorkerLanes();
        if (studio.currentRoom.isRemote) pollRelayProgressNow({ forceFull: false }).catch(() => {});
        showToast('已暂停并保存断点，可随时续跑', 'ok');
      } catch (err) {
        showToast('暂停失败：' + err.message, 'error', 4500);
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.textContent = origLabel;
        }
      }
    };
    $('#collab-stop-btn', sec).onclick = async () => {
      if (!studio.currentRoom) return;
      const btn = $('#collab-stop-btn', sec);
      const origLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ 停止中…';
      try {
        await sendRoomControl(studio.currentRoom, 'stop');
        if (studio.currentRoom) {
          studio.currentRoom.running = false;
          clearStalePausedUi(studio.currentRoom, { running: false });
          updateRunningUi();
          renderSupervisorBar(studio.currentRoom.supervisorState || null);
          renderLiveWorkerLanes();
          if (studio.currentRoom.isRemote) pollRelayProgressNow({ forceFull: false }).catch(() => {});
        }
        showToast('已发送彻底停止信号', 'warn');
      } catch (err) {
        showToast('停止失败：' + err.message, 'error', 4500);
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.textContent = origLabel;
        }
      }
    };
  }

  function renderBridgeError() {
    const b = $('#collab-bridge-banner');
    if (b) {
      const isDesktop = Boolean(window.AgentChatDesktop?.isDesktop);
      if (isDesktop) {
        b.hidden = false;
        const missingBridge = typeof window.AgentChatDesktop?.collabBridge !== 'function';
        b.innerHTML = missingBridge
          ? '<b>当前桌面端版本较旧，未内置本机协作桥接</b>：请在设置中检查更新至 <b>Agent Chat 2.5.33+</b> 并重启应用，即可免配对直连本机 Codex / Claude / DeepSeek 与本地项目目录。'
          : `<b>未能连接本机协作引擎</b>：${esc(studio.bridgeError === 'NO_LOCAL_ENGINE' ? '本机协作服务尚未就绪' : studio.bridgeError)}。请升级至 <b>2.5.33+</b> 桌面端或重启应用后重试。`;
      } else {
        b.hidden = false;
        b.innerHTML = '<b>手机 / 纯网页端以远程协同模式运行</b>：在电脑桌面端（<b>2.5.33+</b>）登录同一账号创建协作组后，点右上角 <b>房间</b>（或「🔔 待办」查收好友邀请）即可同步查看进展与派活。';
      }
    }
    const meta = $('#collab-scan-meta');
    if (meta) meta.textContent = '远程协同模式';
    renderMainEmpty();
  }

  function isCliKind(kind) {
    const k = String(kind || '').trim().toLowerCase();
    if (!k || k === 'apibot' || k === 'http-openai') return false;
    if ((studio.harnesses?.clis || []).some((c) => c.id === k)) return true;
    return k.endsWith('-cli') || [
      'codex-cli', 'claude-cli', 'agy-cli', 'deepseek-cli',
      'workbuddy-cli', 'qoder-cli', 'zcode-cli', 'grok-cli',
      'gemini-cli', 'cursor-agent-cli', 'opencode-cli', 'qwen-cli',
      'kimi-cli', 'openclaw-cli', 'cline-cli', 'aider-cli',
      'goose-cli', 'amp-cli', 'droid-cli', 'pi-cli', 'kiro-cli', 'custom-cli',
    ].includes(k);
  }

  async function saveCustomCliPath(cliItem, nextPath, triggerBtn) {
    const curClis = (studio.harnesses.clis || []).filter((c) => c.id !== 'custom-cli');
    const curBots = studio.harnesses.apiBots || [];
    if (triggerBtn) triggerBtn.disabled = true;
    const metaEl = $('#collab-scan-meta');
    if (metaEl) metaEl.textContent = nextPath ? `正在校验并保存 ${cliItem.name} 路径…` : `正在清除 ${cliItem.name} 自定义路径并重扫…`;
    try {
      const res = await apiJson('/api/collab/harnesses/custom-path', {
        method: 'POST',
        body: JSON.stringify({ id: cliItem.id, path: nextPath }),
      });
      studio.harnesses = res;
      syncHarnessesEverywhere();
      const ready = (res.clis || []).filter((x) => x.available && x.id !== 'custom-cli').length;
      const metaAfter = $('#collab-scan-meta');
      if (metaAfter) metaAfter.textContent = `重扫完成 · 可用 CLI ${ready} 个 · API Bot ${(res.apiBots || []).length} 个`;
      showToast(
        nextPath
          ? `已保存 ${cliItem.name} 路径并完成重扫`
          : `已清除 ${cliItem.name} 自定义路径并恢复自动扫描`,
        'ok',
        3800
      );
      return res;
    } catch (err) {
      if (triggerBtn) triggerBtn.disabled = false;
      const ready = curClis.filter((x) => x.available).length;
      if (metaEl) metaEl.textContent = `可用 CLI ${ready} 个 · API Bot ${curBots.length} 个（点击标签查看详情）`;
      showToast(err?.message || '保存自定义 CLI 路径失败', 'err', 5200);
      return null;
    }
  }

  async function promptCustomCliPath(cliItem, triggerBtn, { onSuccess = null } = {}) {
    if (!cliItem) return null;
    const asked = await openCollabInputModal({
      title: `${cliItem.customPath ? '修改' : '指定'} ${cliItem.name} 路径`,
      description: `输入本机独立可执行文件完整路径（如 D:\\CodexCLI\\codex.cmd 或 codex.exe）；留空确定将清除自定义路径并恢复自动扫描。${cliItem.command ? ` 当前生效：${cliItem.command}` : ''}`,
      placeholder: '例如 D:\\CodexCLI\\codex.cmd',
      defaultValue: cliItem.customPath || cliItem.command || '',
      confirmText: '保存并重扫',
    });
    if (asked === null) return null;
    const res = await saveCustomCliPath(cliItem, asked.trim(), triggerBtn);
    if (res && typeof onSuccess === 'function') await onSuccess(res);
    return res;
  }

  function renderHarnesses() {
    const box = $('#collab-harness-chips');
    if (!box) return;
    const clis = (studio.harnesses.clis || []).filter((c) => c.id !== 'custom-cli');
    const bots = studio.harnesses.apiBots || [];
    const canEditPath = studio.harnesses?.localExecution !== false;
    const isDetectedHarness = (c) => c.available || Boolean(c.customPath) || Boolean(c.guiPath || c.detectedConfig);
    const detectedClis = clis.filter(isDetectedHarness);
    const missingClis = clis.filter((c) => !isDetectedHarness(c));
    const renderHarnessItem = (c) => {
      const dot = c.available ? '●' : ((c.guiPath || c.detectedConfig) ? '◐' : '○');
      const hasCustom = Boolean(c.customPath);
      const installBtn = !c.available
        ? `<button type="button" class="collab-harness-act primary" data-cli-install="${esc(c.id)}" title="查看安装命令或一键打开终端安装">一键安装</button>`
        : '';
      const pathBtns = canEditPath
        ? `<button type="button" class="collab-harness-act" data-cli-set-path="${esc(c.id)}" title="${esc(hasCustom ? `修改自定义路径（当前：${c.customPath}）` : '手动指定此 CLI 的可执行文件路径')}">${hasCustom ? '修改路径' : '指定路径'}</button>${hasCustom ? `<button type="button" class="collab-harness-act danger" data-cli-clear-path="${esc(c.id)}" title="清除自定义路径并恢复自动扫描">清除自定义路径</button>` : ''}`
        : '';
      const actBtns = (installBtn || pathBtns) ? `<span class="collab-harness-acts">${installBtn}${pathBtns}</span>` : '';
      const customLine = hasCustom
        ? `<div class="collab-harness-custom-path" title="${esc(c.customPath)}">已指定：${esc(c.customPath)}</div>`
        : '';
      return `<div class="collab-harness-item"><div class="collab-harness-row"><button type="button" class="collab-chip ${c.available ? 'ok' : ''}${hasCustom ? ' is-custom' : ''}" data-cli-id="${esc(c.id)}" title="${esc(c.hint)}">${dot} ${esc(c.name.replace(/ CLI$/, ''))}</button>${actBtns}</div>${customLine}</div>`;
    };
    const parts = detectedClis.length
      ? detectedClis.map(renderHarnessItem)
      : ['<div class="collab-harness-empty">本机暂未扫描到已安装 CLI（可用右侧 API Bot，或在下方手动指定路径）</div>'];
    if (canEditPath && missingClis.length) {
      parts.push(`<details class="collab-harness-more"><summary>＋ 手动指定未检出工具（其余 ${missingClis.length} 款）</summary><div class="collab-harness-more-list">${missingClis.map(renderHarnessItem).join('')}</div></details>`);
    }
    parts.push(`<div class="collab-harness-bot-row"><button type="button" class="collab-chip ${bots.length ? 'ok' : ''}" data-apibot-chip="1" title="查看已接入的平台 API Bot">API Bot ×${bots.length}</button></div>`);
    box.innerHTML = parts.join('');
    box.querySelectorAll('button[data-cli-id]').forEach((btn) => {
      btn.onclick = () => {
        const c = clis.find((x) => x.id === btn.dataset.cliId);
        if (!c) return;
        if (!c.available) {
          openCliInstallGuideModal(c);
          return;
        }
        const detail = `${c.name} 已就绪：${c.command}${c.customPath ? '（自定义路径）' : ''}`;
        showToast(detail, 'ok', 4600);
      };
    });
    box.querySelectorAll('button[data-cli-install]').forEach((btn) => {
      btn.onclick = () => {
        const c = clis.find((x) => x.id === btn.dataset.cliInstall);
        if (c) openCliInstallGuideModal(c);
      };
    });
    box.querySelectorAll('button[data-cli-set-path]').forEach((btn) => {
      btn.onclick = () => {
        const c = clis.find((x) => x.id === btn.dataset.cliSetPath);
        if (c) void promptCustomCliPath(c, btn);
      };
    });
    box.querySelectorAll('button[data-cli-clear-path]').forEach((btn) => {
      btn.onclick = async () => {
        const c = clis.find((x) => x.id === btn.dataset.cliClearPath);
        if (!c) return;
        await saveCustomCliPath(c, '', btn);
      };
    });
    const botBtn = box.querySelector('button[data-apibot-chip]');
    if (botBtn) {
      botBtn.onclick = () => {
        const names = bots.map((b) => b.name).join('、');
        showToast(bots.length ? `已接入平台 API Bot（${bots.length} 个）：${names}` : '暂无平台 API Bot，可点击右侧「成员与模型」直连 HTTP 模型', bots.length ? 'ok' : 'info', 4200);
      };
    }
    const meta = $('#collab-scan-meta');
    const readyCount = clis.filter((c) => c.available).length;
    const summaryEl = $('#collab-harness-summary');
    if (summaryEl) summaryEl.textContent = `CLI ${readyCount} · Bot ${bots.length}`;
    if (meta && !meta.textContent) {
      meta.textContent = `可用 CLI ${readyCount} 个 · API Bot ${bots.length} 个（点击标签查看详情）`;
    }
  }

  function syncHarnessesEverywhere() {
    renderHarnesses();
    renderRosterBar();
    const body = $('#collab-ins-body');
    if (studio.activeTab === 'roster' && studio.currentRoom) {
      if (typeof body?.__syncHarnesses === 'function') {
        const active = document.activeElement;
        if (active && body.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/i.test(active.tagName)) {
          active.addEventListener('blur', () => {
            if (typeof body.__syncHarnesses === 'function') body.__syncHarnesses();
          }, { once: true });
          return;
        }
        body.__syncHarnesses();
      } else if (!studio.rosterDirty) {
        renderInspectorBody();
      }
    }
  }

  // 战后合拢记录按 revision 取新；同 revision 按状态优先级取最新进展，避免旧心跳回覆盖。
  function mergePostWorkMerge(localVal, relayVal) {
    if (!localVal && !relayVal) return null;
    if (!localVal) return { ...relayVal };
    if (!relayVal) return { ...localVal };
    const lr = Number(localVal.revision || 0);
    const rr = Number(relayVal.revision || 0);
    if (lr !== rr) return rr > lr ? { ...relayVal } : { ...localVal };
    const rank = { idle: 0, negotiating: 1, needs_human: 2, ready: 3, applied: 4 };
    const ls = rank[localVal.status] || 0;
    const rs = rank[relayVal.status] || 0;
    if (rs > ls) return { ...localVal, ...relayVal };
    if (rs < ls) return { ...relayVal, ...localVal };
    const lround = Number(localVal.round || localVal.negotiationRounds || 0);
    const rround = Number(relayVal.round || relayVal.negotiationRounds || 0);
    return rround >= lround ? { ...localVal, ...relayVal } : { ...relayVal, ...localVal };
  }
  function postMergeFiles(pm) {
    const raw = pm?.files || pm?.changedFiles || [];
    if (Array.isArray(raw)) return raw.map((x) => (typeof x === 'string' ? x : (x?.path || x?.file || ''))).filter(Boolean);
    return Object.keys(raw).filter((k) => raw[k]);
  }

  function postMergeChecks(pm) {
    const raw = pm?.checks || pm?.verification || {};
    if (Array.isArray(raw)) return raw.map((x) => (typeof x === 'string' ? { name: x, ok: true } : x));
    return Object.entries(raw).map(([name, v]) => (typeof v === 'object'
      ? { name, ok: Boolean(v.ok), detail: v.detail || v.message || '' }
      : { name, ok: Boolean(v), detail: '' }));
  }

  function postMergeRounds(pm) {
    return Number(pm?.round ?? pm?.negotiationRounds ?? pm?.rounds ?? 0) || 0;
  }

  function extractReadableDigest(md, { maxItems = 2, maxChars = 120 } = {}) {
    const cleanedRaw = String(md || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    const items = [];
    for (const rawLine of cleanedRaw.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line) continue;
      if (/^#{1,6}\s*/.test(line)) continue;
      if (/^\|?[\s:|-]+\|?$/.test(line)) continue;
      if (/^\|.*\|$/.test(line)) {
        const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean);
        if (!cells.length) continue;
        line = cells.join(' · ');
      }
      line = line
        .replace(/^>\s*/, '')
        .replace(/^(?:[-*•]|\d+[.)])\s+/, '')
        .replace(/`+/g, '')
        .replace(/\*\*|__/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!line || line === '...' || line === '…') continue;
      items.push(line);
      if (items.length >= maxItems) break;
    }
    if (!items.length) {
      const flat = cleanedRaw
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\|+/g, ' ')
        .replace(/`+|\*\*|__/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!flat) return '';
      return flat.length > maxChars ? `${flat.slice(0, Math.max(8, maxChars - 1))}…` : flat;
    }
    const joined = items.join('；');
    return joined.length > maxChars ? `${joined.slice(0, Math.max(8, maxChars - 1))}…` : joined;
  }

  function summarizeContractForHuman(contract) {
    if (!contract || typeof contract !== 'object') return null;
    const rawFull = String(contract.fullText || '').trim();
    const fullChars = rawFull.length;
    const grabSec = (re) => {
      const m = rawFull.match(re);
      return m ? m[1].trim() : '';
    };
    const authored = String(contract.humanSummary || '').trim()
      || grabSec(/(?:^|\n)#{1,3}\s*0\.[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s*1\.|$)/i);
    const goalShort = extractReadableDigest(contract.goal || '', { maxItems: 1, maxChars: 80 });
    if (authored && !/^[.…\s]+$/.test(authored)) {
      const lines = authored
        .split(/\r?\n/)
        .map((l) => extractReadableDigest(l, { maxItems: 1, maxChars: 110 }))
        .filter(Boolean)
        .slice(0, 4);
      const summaryText = extractReadableDigest(authored, { maxItems: 3, maxChars: 180 });
      if (lines.length || summaryText) {
        return {
          mode: 'authored',
          goalShort,
          summaryText: summaryText || lines.join('；'),
          bullets: lines.map((text, idx) => ({ label: `要点 ${idx + 1}`, text })),
          fullChars,
        };
      }
    }
    const sec1 = grabSec(/(?:^|\n)#{1,3}\s*1\.[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s*2\.|$)/i) || contract.scopeA || '';
    const sec2 = grabSec(/(?:^|\n)#{1,3}\s*2\.[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s*3\.|$)/i) || contract.scopeB || '';
    const sec3 = grabSec(/(?:^|\n)#{1,3}\s*3\.[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s*4\.|$)/i) || contract.apiSpec || '';
    const sec4 = grabSec(/(?:^|\n)#{1,3}\s*4\.[^\n]*\n([\s\S]*)$/i) || contract.acceptanceCriteria || '';
    const bullets = [
      { label: contract.workflowALabel || '工作流 A', text: extractReadableDigest(sec1, { maxItems: 2, maxChars: 110 }) || '按契约完成 A 侧模块实现与自检' },
      { label: contract.workflowBLabel || '工作流 B', text: extractReadableDigest(sec2, { maxItems: 2, maxChars: 110 }) || '按契约完成 B 侧实现与打包交付' },
      { label: '交接与验收', text: extractReadableDigest(sec4 || sec3, { maxItems: 2, maxChars: 110 }) || '按接口契约完成联调验收与交付' },
    ];
    return {
      mode: 'auto',
      goalShort,
      summaryText: bullets.map((b) => `${b.label}：${b.text}`).join('；'),
      bullets,
      fullChars,
    };
  }

  // 纯函数：总看板成果卡渲染，供测试夹具直接调用。
  function openPostMergeDiffModal(diffText) {
    const wrap = document.createElement('div');
    wrap.className = 'collab-modal-mask collab-pm-diff-mask';
    const box = document.createElement('div');
    box.className = 'collab-modal collab-pm-diff-modal';
    const head = document.createElement('div');
    head.className = 'collab-modal-head';
    const title = document.createElement('b');
    title.textContent = '🔍 合并 Diff（只读预览）';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'collab-modal-close';
    close.textContent = '✕';
    head.appendChild(title);
    head.appendChild(close);
    const body = document.createElement('div');
    body.className = 'collab-modal-body collab-pm-diff-body';
    const pre = document.createElement('pre');
    pre.textContent = String(diffText || '').slice(0, 100000);
    body.appendChild(pre);
    box.appendChild(head);
    box.appendChild(body);
    wrap.appendChild(box);
    const cleanup = () => { if (wrap.isConnected) wrap.remove(); };
    close.onclick = cleanup;
    wrap.addEventListener('click', (e) => { if (e.target === wrap) cleanup(); });
    document.body.appendChild(wrap);
    try { close.focus(); } catch {}
  }

  function renderPostWorkMergeCard(pm, { isHost = false, isRelayGroup = false } = {}) {
    if (!pm || !pm.status || pm.status === 'idle') return '';
    const st = String(pm.status);
    const rounds = postMergeRounds(pm);
    const files = postMergeFiles(pm);
    const checks = postMergeChecks(pm);
    const filesHtml = files.length
      ? `<ul class="collab-pm-files">${files.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>`
      : '<div class="collab-pm-empty">无变更文件</div>';
    const checksHtml = checks.length
      ? `<ul class="collab-pm-checks">${checks.map((c) => `<li class="${c.ok ? 'is-ok' : 'is-fail'}">${c.ok ? '✅' : '❌'} ${esc(c.name)}${c.detail ? ' · ' + esc(c.detail) : ''}</li>`).join('')}</ul>`
      : '';
    const badge = rounds === 0 ? '0 轮（无冲突直接合拢）' : `${rounds} 轮协商`;
    const statusLabel = {
      negotiating: `🤝 双主控协商中 · 第 ${Math.max(1, rounds)} 轮（最多 2 轮）`,
      ready: '🎉 双线合并验收成果',
      needs_human: '⚠️ 自动协商 2 轮未收敛 · 待人工裁决',
      applied: '✅ 已应用到项目',
    }[st] || esc(st);

    if (st === 'needs_human') {
      const reasonsRaw = pm.reasons || pm.reason || [];
      const reasons = Array.isArray(reasonsRaw) ? reasonsRaw : [reasonsRaw];
      const failedRaw = pm.failedChecks || pm.failedChecksNames || [];
      const failed = [...(Array.isArray(failedRaw) ? failedRaw : [failedRaw]), ...checks.filter((c) => !c.ok).map((c) => c.name)];
      return `<div class="collab-pm-card is-human" data-pm-status="needs_human">
        <div class="collab-pm-head"><b>${statusLabel}</b><span class="collab-pm-badge">${esc(badge)} · rev ${esc(pm.revision || 0)}</span></div>
        <div class="collab-pm-warn">自动合并未通过，未生成可应用的成功成果。请人工处理后再发起。</div>
        <div class="collab-pm-block"><b>待裁决文件</b>${filesHtml}</div>
        ${reasons.length ? `<div class="collab-pm-block"><b>分歧原因</b><ul>${reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>` : ''}
        ${failed.length ? `<div class="collab-pm-block"><b>失败检查</b><ul>${[...new Set(failed)].map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>` : ''}
        <div class="collab-pm-block"><b>冲突摘要</b><div class="collab-pm-pre">${esc((pm.summary || pm.conflictSummary || '').slice(0, 4000))}</div></div>
      </div>`;
    }

    const actions = (isHost && st === 'ready')
      ? `<div class="collab-pm-actions">
           <button type="button" class="collab-btn sm" data-pm-action="diff" data-pm-rev="${esc(pm.revision || 0)}">🔍 查看合并 Diff</button>
           <button type="button" class="collab-btn sm primary" data-pm-action="apply" data-pm-rev="${esc(pm.revision || 0)}">🚀 一键应用到项目</button>
           <button type="button" class="collab-btn sm danger" data-pm-action="reject" data-pm-rev="${esc(pm.revision || 0)}">↩️ 退回重商</button>
         </div>`
      : (isHost ? '' : '<div class="collab-pm-empty">仅房主可执行应用操作。</div>');

    return `<div class="collab-pm-card ${st === 'ready' ? 'is-ready' : ''}" data-pm-status="${esc(st)}">
      <div class="collab-pm-head"><b>${statusLabel}</b><span class="collab-pm-badge">${esc(badge)} · rev ${esc(pm.revision || 0)}</span></div>
      ${pm.summary ? `<div class="collab-pm-summary">${esc(pm.summary)}</div>` : ''}
      <div class="collab-pm-block"><b>涉及文件（${files.length}）</b>${filesHtml}</div>
      ${checksHtml ? `<div class="collab-pm-block"><b>校验结果</b>${checksHtml}</div>` : ''}
      ${actions}
    </div>`;
  }

  window.__collabPostWorkMergeTest = { mergePostWorkMerge, renderPostWorkMergeCard, postMergeFiles, postMergeChecks, postMergeRounds };

  function mergeGroupRecords(localG, relayG) {
    if (!localG && !relayG) return null;
    if (!localG) return { ...relayG, blockedWorkflows: relayG.blockedWorkflows || [], isRelay: true, hasRelay: true };
    if (!relayG) return { ...localG, blockedWorkflows: localG.blockedWorkflows || [], isRelay: false, hasRelay: false };
    const localIds = new Set((studio.rooms || []).map((r) => r.id));

    const memMap = new Map();
    for (const m of [...(localG.members || []), ...(relayG.members || [])]) {
      if (!m?.userId) continue;
      const uid = String(m.userId);
      if (m.status === 'removed') { memMap.delete(uid); continue; }
      const prev = memMap.get(uid);
      memMap.set(uid, prev ? { ...prev, ...m } : { ...m });
    }

    const blockedMap = new Map();
    for (const bw of [...(localG.blockedWorkflows || []), ...(relayG.blockedWorkflows || [])]) {
      const key = String(bw?.roomId || bw?.id || '');
      if (!key) continue;
      blockedMap.set(key, { ...bw, blocked: true, isLocal: Boolean(bw.isLocal || localIds.has(bw.roomId)) });
    }

    const wfMap = new Map();
    for (const lw of (localG.workflows || [])) {
      const key = String(lw?.roomId || lw?.id || '');
      if (!key || lw.blocked || blockedMap.has(key)) continue;
      wfMap.set(key, { ...lw, isLocal: Boolean(lw.isLocal || localIds.has(lw.roomId)) });
    }
    for (const rw of (relayG.workflows || [])) {
      const key = String(rw?.roomId || rw?.id || '');
      if (!key || rw.blocked || blockedMap.has(key)) continue;
      const prev = wfMap.get(key);
      if (prev) {
        wfMap.set(key, {
          ...prev,
          hostOnline: rw.hostOnline ?? prev.hostOnline,
          hostName: rw.hostName || prev.hostName,
          running: rw.running ?? prev.running,
          hasActiveContract: rw.hasActiveContract ?? prev.hasActiveContract,
          isLocal: Boolean(prev.isLocal || localIds.has(key)),
        });
      } else {
        wfMap.set(key, { ...rw, isLocal: localIds.has(rw.roomId) });
      }
    }

    const mergeById = (arrA, arrB) => {
      const map = new Map();
      for (const item of [...(arrA || []), ...(arrB || [])]) {
        if (!item?.id) continue;
        const prev = map.get(item.id);
        map.set(item.id, prev ? { ...prev, ...item } : { ...item });
      }
      return [...map.values()];
    };

    return {
      ...localG,
      ...relayG,
      id: localG.id || relayG.id,
      name: localG.name || relayG.name,
      goal: localG.goal || relayG.goal,
      members: [...memMap.values()],
      workflows: [...wfMap.values()],
      blockedWorkflows: [...blockedMap.values()],
      sharedRepo: relayG.sharedRepo || localG.sharedRepo || null,
      sharedArtifacts: mergeById(localG.sharedArtifacts, relayG.sharedArtifacts),
      leadSyncSessions: mergeById(localG.leadSyncSessions, relayG.leadSyncSessions),
      discussionSessions: (() => {
        const sMap = new Map();
        for (const item of [...(localG.discussionSessions || []), ...(relayG.discussionSessions || [])]) {
          if (!item?.id) continue;
          const prev = sMap.get(item.id);
          if (!prev || item.busy || (!prev.busy && (Number(item.updatedAt) || 0) >= (Number(prev.updatedAt) || 0))) {
            sMap.set(item.id, item);
          }
        }
        return [...sMap.values()].slice(-12);
      })(),
      contracts: mergeById(localG.contracts, relayG.contracts),
      postWorkMerge: mergePostWorkMerge(localG.postWorkMerge, relayG.postWorkMerge),
      viewerUserId: relayG.viewerUserId || localG.viewerUserId || '',
      isOwner: Boolean(relayG.isOwner || localG.isOwner),
      isRelay: false,
      hasRelay: true,
    };
  }

  function mergedGroupsList() {
    const map = new Map();
    for (const g of (studio.groups || [])) {
      if (g?.id) map.set(g.id, mergeGroupRecords(g, null));
    }
    for (const rg of (studio.relayGroups || [])) {
      if (!rg?.id) continue;
      map.set(rg.id, mergeGroupRecords(map.get(rg.id) || null, rg));
    }
    return [...map.values()];
  }

  function syncSidebarActiveState() {
    const list = $('#collab-rooms');
    if (!list || !list.children.length) return false;
    const isGroupView = studio.viewMode === 'group-dashboard' || studio.viewMode === 'group-discussion';
    const curRoomId = !isGroupView ? (studio.currentRoom?.id || '') : '';
    const curGroupId = isGroupView ? (studio.activeGroup?.id || '') : '';
    let matched = !curRoomId && !curGroupId;
    list.querySelectorAll('.collab-group-item[data-group-id]').forEach((el) => {
      const hit = Boolean(curGroupId && el.dataset.groupId === curGroupId);
      el.classList.toggle('active', hit);
      if (hit) matched = true;
    });
    list.querySelectorAll('.collab-wf-subitem[data-room-id], .collab-room-item[data-room-id]').forEach((el) => {
      const hit = Boolean(curRoomId && el.dataset.roomId === curRoomId);
      el.classList.toggle('active', hit);
      if (hit) matched = true;
    });
    return matched;
  }

  const railFold = new Map();
  function renderRoomsList() {
    syncEngineAvailabilityUi();
    const list = $('#collab-rooms');
    if (!list) return;
    const hasLocalEngine = Boolean(studio.activeEngine);
    const allGroups = mergedGroupsList();
    const groupedRoomIds = new Set();
    const blockedRoomIds = new Set();
    for (const g of allGroups) {
      for (const wf of (g.workflows || [])) {
        if (wf.roomId) groupedRoomIds.add(wf.roomId);
      }
      for (const bw of (g.blockedWorkflows || [])) {
        if (bw.roomId) blockedRoomIds.add(bw.roomId);
      }
    }
    const localRooms = (studio.rooms || []).filter((r) => !groupedRoomIds.has(r.id) && !blockedRoomIds.has(r.id) && !r.groupId);
    const localIds = new Set((studio.rooms || []).map((r) => r.id));
    const myUid = String((typeof state !== 'undefined' && state?.myId) || window.state?.myId || '').trim();
    const isOwnRelayRoom = (sr) => Boolean(sr && (sr.isOwnHost === true || (myUid && String(sr.hostUserId || '') === myUid)));
    const unlinkedRelayRooms = (studio.sharedRelayRooms || []).filter(
      (sr) => sr && !localIds.has(sr.roomId) && !groupedRoomIds.has(sr.roomId) && !blockedRoomIds.has(sr.roomId),
    );
    const friendList = unlinkedRelayRooms.filter((sr) => !isOwnRelayRoom(sr));
    const ownList = unlinkedRelayRooms.filter((sr) => isOwnRelayRoom(sr) && (!hasLocalEngine || sr.hostOnline));
    const query = ($('#collab-find-room')?.value || '').trim().toLowerCase();
    const matches = (...names) => names.some(s => String(s || '').toLowerCase().includes(query));
    const groups = !query ? allGroups : allGroups.filter(g => matches(g.name) || (g.workflows || []).some(w=>matches(w.label)));
    const standaloneRooms = !query ? localRooms : localRooms.filter(r=>matches(r.name));
    const filteredRemote = list => !query ? list : list.filter(r=>matches(r.name,r.hostName));
    const friendRemoteRooms = filteredRemote(friendList);
    const ownRemoteRooms = filteredRemote(ownList);
    const folded = (key,initial=false) => !query && (railFold.get(key) ?? initial);
    function heading(title,key,count,initial=false) {
      const button = document.createElement('button');
      button.type='button';button.className='collab-rail-section-title cb-section-toggle';
      button.setAttribute('aria-expanded',String(!folded(key,initial)));
      button.innerHTML = `<span>${esc(title)}</span><span class="collab-sec-n">${count}</span>`;
      button.disabled=Boolean(query);
      button.onclick=()=>{
        railFold.set(key,!folded(key,initial));delete list.dataset.renderSig;
        const top=list.scrollTop;renderRoomsList();list.scrollTop=top;
        [...list.querySelectorAll('.cb-section-toggle')].find(el=>el.firstChild.textContent===title)?.focus({preventScroll:true});
      };
      list.appendChild(button);
    }
    if (query && !groups.length && !standaloneRooms.length && !friendRemoteRooms.length && !ownRemoteRooms.length) {
      delete list.dataset.renderSig;list.innerHTML='<div class="cb-no-room">没有匹配的房间</div>';return;
    }
    if (!groups.length && !standaloneRooms.length && !friendRemoteRooms.length && !ownRemoteRooms.length) {
      delete list.dataset.renderSig;
      list.innerHTML = hasLocalEngine
        ? '<div style="padding:14px;font-size:12px;color:var(--airy-ink-muted);text-align:center;">还没有协作室<br>点上方「＋ 新建」或「＋ 协作组」开始</div>'
        : '<div style="padding:14px;font-size:12px;color:var(--airy-ink-muted);text-align:center;">暂无共享协作室<br>好友邀请你后，点顶部「🔔 待办」加入</div>';
      return;
    }
    const sidebarSig = [
      query, studio.currentRoom?.id || "", hasLocalEngine ? 1 : 0,
      groups.map((g) => `${g.id}:${g.name}:${g.isOwner ? 1 : 0}:${(g.members || []).length}:${(g.workflows || []).map((w) => `${w.roomId}:${w.label}:${w.hostOnline ? 1 : 0}`).join(',')}:${(g.blockedWorkflows || []).length}`).join(';'),
      standaloneRooms.map((r) => `${r.id}:${r.name}:${r.comfyStudioEnabled ? 1 : 0}:${(r.members || []).length}:${(r.collaborators || []).length}`).join(';'),
      friendRemoteRooms.map((sr) => `${sr.roomId}:${sr.name}:${sr.hostOnline ? 1 : 0}`).join(';'),
      ownRemoteRooms.map((sr) => `${sr.roomId}:${sr.name}:${sr.hostOnline ? 1 : 0}`).join(';'),
    ].join('#');
    if (list.dataset.renderSig === sidebarSig && list.children.length > 0) {
      syncSidebarActiveState();
      return;
    }
    list.dataset.renderSig = sidebarSig;
    list.replaceChildren();

    if (groups.length) {
      heading('协作组','groups',groups.length);
      for (const g of folded('groups') ? [] : groups) {

        const box = document.createElement('div');
        box.className = 'collab-group-block';
        const gBtn = document.createElement('button');
        gBtn.type = 'button';
        gBtn.dataset.groupId = g.id;
        const isGrpActive = (studio.viewMode === 'group-dashboard' || studio.viewMode === 'group-discussion') && studio.activeGroup?.id === g.id;
        gBtn.className = 'collab-group-item' + (isGrpActive ? ' active' : '');
        gBtn.innerHTML = `<span class="collab-group-title"><b>${esc(g.name)}</b><small>${(g.workflows || []).length} 条工作流 · ${(g.members || []).length} 人</small></span><span class="collab-group-dash-tag">总看板</span>`;
        gBtn.onclick = () => openGroupDashboard(g.id);
        gBtn.oncontextmenu = (event) => {
          const items = [
            { label: '打开协作组总看板', onClick: () => openGroupDashboard(g.id) },
          ];
          if (g.isOwner && !g.isRelay) {
            items.push({ separator: true });
            items.push({
              label: '删除协作组',
              danger: true,
              onClick: async () => {
                if (await confirmCollabAction({
                  title: '删除协作组',
                  message: `确认删除协作组「${g.name}」吗？\n\n仅删除协作组配置，组内本地项目文件夹与源码均保留不受影响。`,
                  okText: '确认删除',
                  danger: true,
                })) {
                  await deleteCollabGroup(g);
                }
              },
            });
          }
          openCollabContextMenu(event, items);
        };
        box.appendChild(gBtn);

        const wfList = document.createElement('div');
        wfList.className = 'collab-group-wfs';
        for (const wf of (g.workflows || [])) {
          const isLocalWf = Boolean(wf.isLocal || localIds.has(wf.roomId));
          const isRelayGroup = Boolean(g.hasRelay || g.isRelay);
          const wBtn = document.createElement('button');
          wBtn.type = 'button';
          wBtn.dataset.roomId = wf.roomId;
          const isCur = studio.viewMode === 'room' && studio.currentRoom?.id === wf.roomId;
          wBtn.className = 'collab-wf-subitem' + (isCur ? ' active' : '') + (!wf.hostOnline ? ' is-offline' : '');
          wBtn.innerHTML = `<span class="collab-online-dot ${wf.hostOnline ? 'on' : 'off'}"></span><span class="collab-wf-label">${esc(wf.label)}</span><small>${esc(wf.hostName || '机主')}</small>`;
          if (isLocalWf) {
            wBtn.appendChild(buildTwoStepActionChip({
              idleText: '×',
              confirmText: '删除?',
              title: '删除本机工作流（不删本地项目文件夹）',
              alwaysVisible: true,
              onConfirm: () => deleteRoom(wf.roomId, { groupId: g.id, isRelayGroup }),
            }));
          } else if (g.isOwner) {
            wBtn.appendChild(buildTwoStepActionChip({
              idleText: '⊘',
              confirmText: '屏蔽?',
              title: '组长屏蔽此工作流（仅隐藏，不删对方本机文件）',
              alwaysVisible: true,
              onConfirm: () => setGroupWorkflowBlocked(g, wf.roomId, true, wf.label),
            }));
          }
          wBtn.onclick = () => {
            openWorkflowRoom(wf.roomId, isLocalWf);
          };
          wBtn.oncontextmenu = (event) => {
            const items = [
              { label: '打开工作流', onClick: () => openWorkflowRoom(wf.roomId, isLocalWf) },
            ];
            if (isLocalWf) {
              items.push({ separator: true });
              items.push({
                label: '删除本机工作流',
                danger: true,
                onClick: async () => {
                  if (await confirmCollabAction({
                    title: '删除工作流',
                    message: `确认删除本机工作流「${wf.label}」吗？\n\n仅移除工作流记录，不会删除磁盘上的本地项目文件夹。`,
                    okText: '确认删除',
                    danger: true,
                  })) {
                    await deleteRoom(wf.roomId, { groupId: g.id, isRelayGroup });
                  }
                },
              });
            } else if (g.isOwner) {
              items.push({ separator: true });
              items.push({ label: '屏蔽此工作流', onClick: () => setGroupWorkflowBlocked(g, wf.roomId, true, wf.label) });
              items.push({
                label: '移出协作组',
                danger: true,
                onClick: async () => {
                  if (await confirmCollabAction({
                    title: '移出协作组',
                    message: `确认将「${wf.label}」移出协作组吗？（不会删除对方本机文件）`,
                    okText: '确认移出',
                    danger: true,
                  })) {
                    await detachGroupWorkflow(g, wf.roomId, wf.label);
                  }
                },
              });
            }
            openCollabContextMenu(event, items);
          };
          wfList.appendChild(wBtn);
        }
        // #10（12-07）：侧栏不再放「＋ 新建独立工作流」（和下面的「独立协作室」层级混淆），新建统一走协作组总看板。
        box.appendChild(wfList);
        list.appendChild(box);
      }
    }

    if (standaloneRooms.length) {
      heading('独立协作室','local',standaloneRooms.length);
      for (const r of folded('local') ? [] : standaloneRooms) {

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.roomId = r.id;
        btn.title = `${r.name}（右键展开菜单可删除）`;
        btn.className = 'collab-room-item' + (studio.viewMode === 'room' && studio.currentRoom?.id === r.id ? ' active' : '');
        const copy = document.createElement('div');
        copy.className = 'collab-room-copy';
        const coTag = (r.collaborators || []).length ? ` · 👥${r.collaborators.length}` : '';
        const comfyBadge = r.comfyStudioEnabled ? '<span class="collab-comfy-room-tag">🎨 创作室</span>' : '';
        copy.innerHTML = `<b>${esc(r.name)}</b><small>${comfyBadge}${(r.members || []).length} 位 Agent · ${esc(collabModeLabel(r.mode))}${coTag}</small>`;
        const del = buildTwoStepActionChip({
          idleText: '×',
          confirmText: '确认?',
          title: '删除协作室',
          onConfirm: () => deleteRoom(r.id),
        });
        btn.append(copy, del);
        btn.onclick = () => selectRoom(r.id);
        btn.oncontextmenu = (event) => openCollabContextMenu(event, [
          { label: '打开协作室', onClick: () => selectRoom(r.id) },
          { separator: true },
          {
            label: '删除协作室',
            danger: true,
            onClick: async () => {
              if (await confirmCollabAction({
                title: '删除协作室',
                message: `确认删除协作室「${r.name}」吗？\n\n仅移除协作室记录，不会删除磁盘上的本地项目文件夹。`,
                okText: '确认删除',
                danger: true,
              })) {
                await deleteRoom(r.id);
              }
            },
          },
        ]);
        list.appendChild(btn);
      }
    }

    const appendRemoteRelaySection = (sectionTitle, items, { isOwn = false } = {}) => {
      if (!items.length) return;
      const key=isOwn?'mine':'friends';
      const current=items.find(sr=>sr.roomId===studio.currentRoom?.id);
      const initial=items.length>6;
      heading(sectionTitle,key,items.length,initial);
      const shown=folded(key,initial)?(current?[current]:[]):items;
      for (const sr of shown) {

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.roomId = sr.roomId;
        const isCur = studio.viewMode === 'room' && studio.currentRoom?.id === sr.roomId;
        btn.className = 'collab-room-item is-remote' + (isCur ? ' active' : '') + (!sr.hostOnline ? ' is-offline' : '');
        const hostLabel = isOwn ? '我的远端机' : `机主：${esc(sr.hostName || sr.hostUserId)}`;
        btn.innerHTML = `<div class="collab-room-copy"><b><span class="collab-online-dot ${sr.hostOnline ? 'on' : 'off'}"></span>${esc(sr.name)}</b><small>${hostLabel} · ${sr.hostOnline ? '在线' : '执行机离线'}</small></div>`;
        btn.onclick = () => selectRemoteRelayRoom(sr.roomId);
        const menuItems = [
          { label: isOwn ? '进入远端协作室' : '进入共享协作室', onClick: () => selectRemoteRelayRoom(sr.roomId) },
        ];
        if (isOwn) {
          menuItems.push({ separator: true });
          menuItems.push({
            label: '移除云端残留记录',
            danger: true,
            onClick: async () => {
              try {
                await platformApiJson('/api/collab-relay/host/remove-room', {
                  method: 'POST',
                  body: JSON.stringify({ roomId: sr.roomId }),
                });
                studio.sharedRelayRooms = (studio.sharedRelayRooms || []).filter((x) => x && x.roomId !== sr.roomId);
                if (studio.currentRoom?.isRemote && studio.currentRoom?.id === sr.roomId) {
                  studio.currentRoom = null;
                  stopEventStream();
                  renderMainEmpty();
                }
                renderRoomsList();
                showToast('已移除云端残留记录', 'ok');
              } catch (err) {
                showToast('移除失败：' + (err?.message || err), 'error', 4000);
              }
            },
          });
        }
        btn.oncontextmenu = (event) => openCollabContextMenu(event, menuItems);
        list.appendChild(btn);
      }
    };

    appendRemoteRelaySection('好友共享', friendRemoteRooms, { isOwn: false });
    appendRemoteRelaySection('我的远端执行机', ownRemoteRooms, { isOwn: true });
  }

  function renderMainEmpty() {
    syncEngineAvailabilityUi();
    renderRosterBar();
    renderRoomHeader();
    const stream = $('#collab-stream');
    if (!stream) return;
    if (!studio.activeEngine) {
      const invCnt = (studio.incomingInvites || []).length;
      stream.innerHTML = `
        <div class="collab-empty-card">
          <h3>🌐 云端协同已就绪</h3>
          <p>当前以纯网页好友身份接入，可在左侧「好友共享 / 协作组」进入机主房间，或点顶部「🔔 待办」查收好友邀请。</p>
          ${invCnt ? `<div style="margin-top:12px;"><button type="button" class="collab-btn primary" id="empty-open-inbox">🔔 查看 ${invCnt} 条待处理邀请</button></div>` : ''}
        </div>
      `;
      const btn = $('#empty-open-inbox', stream);
      if (btn) btn.onclick = () => openAttentionInbox();
      renderInspectorBody();
      return;
    }
    const tpls = [
      { id: 'code-team', name: '代码开发与修复', desc: '定位问题，修改代码并验证结果' },
      { id: 'research-doc', name: '调研分析与定稿', desc: '查资料、比方案，写成一份报告' },
      { id: 'brainstorm', name: '多模型头脑风暴', desc: '收集不同点子，选出可行方案' },
      { id: 'comfy-creative', name: '图片与视频创作', desc: '让助手帮你调画面、换风格、出图或视频' },
    ];
    stream.innerHTML = `
      <div class="collab-empty-card">
        <h3>你想让团队做什么？</h3>
        <p>选一个场景创建房间，成员和模型随时可以换。</p>
        <div class="collab-tpl-grid">
          ${tpls.map((t) => `<button type="button" class="collab-tpl-card" data-tpl="${esc(t.id)}"><b>${esc(t.name)}</b><small>${esc(t.desc)}</small></button>`).join('')}
        </div>
        <div style="margin-top:12px;display:flex;justify-content:center;">
          <button type="button" class="collab-btn sm" id="empty-open-guide">📖 查看 1 分钟协作室说明书</button>
        </div>
      </div>
    `;
    $('#empty-open-guide', stream)?.addEventListener('click', () => openCollabGuideModal());
    stream.querySelectorAll('.collab-tpl-card').forEach((card) => {
      card.onclick = () => createRoomFromTemplate(card.dataset.tpl, card);
    });
    renderInspectorBody();
  }

  function onNewRoomKeydown(event) {
    if (event.key === 'Escape') closeNewRoomModal();
  }

  function closeNewRoomModal() {
    document.removeEventListener('keydown', onNewRoomKeydown);
    const existing = document.getElementById('collab-modal-backdrop');
    if (existing) existing.remove();
  }

  function renderNewRoomModal(modalOpts = {}) {
    const sec = document.getElementById('workspace-collab');
    if (!sec) return;
    closeNewRoomModal();
    const targetGroupId = String(modalOpts?.groupId || '').trim();
    const targetGroupName = String(modalOpts?.groupName || '').trim();

    const options = [
      { id: 'code-team', templateId: 'code-team', name: '代码开发与修复', desc: '从定位问题到修复和测试，分工可调整', mode: 'orchestrated', custom: false },
      { id: 'research-doc', templateId: 'research-doc', name: '调研分析与定稿', desc: '比较资料，再合成一篇报告', mode: 'orchestrated', custom: false },
      { id: 'brainstorm', templateId: 'brainstorm', name: '多模型头脑风暴', desc: '比较不同点子，选出可行的方案', mode: 'parallel-synth', custom: false },
      { id: 'comfy-creative', templateId: 'comfy-creative', name: 'ComfyUI 创作工作流室', desc: '专为生图/视频与外部 LoRA 适配打造（自动挂载本机创作台）', mode: 'orchestrated', custom: false, allowEmptyCwd: true },
      { id: 'custom', templateId: 'code-team', name: '自定义团队', desc: '创建后直接自选每位成员的模型与工具', mode: 'orchestrated', custom: true },
    ];

    let selectedId = options[0].id;
    let nameEdited = false;

    const backdrop = document.createElement('div');
    backdrop.id = 'collab-modal-backdrop';
    backdrop.className = 'collab-modal-backdrop';
    backdrop.innerHTML = `
      <div class="collab-modal" role="dialog" aria-modal="true" aria-labelledby="collab-modal-title">
        <div class="collab-modal-head">
          <h3 id="collab-modal-title">${targetGroupId ? `在「${esc(targetGroupName || '协作组')}」新建独立工作流` : '新建 Agent 协作室'}</h3>
          <button type="button" class="collab-btn sm" id="cm-new-close" aria-label="关闭">×</button>
        </div>
        <div class="collab-modal-body">
          <div class="collab-field">
            <label>选择协作模板</label>
            <div class="collab-modal-tpls">
              ${options.map((o, i) => `
                <button type="button" class="collab-modal-tpl ${i === 0 ? 'selected' : ''}" data-opt="${esc(o.id)}">
                  <b>${esc(o.name)}</b>
                  <small>${esc(o.desc)}</small>
                </button>
              `).join('')}
            </div>
          </div>
          <div class="collab-field">
            <label for="cm-new-name">协作室名称</label>
            <input id="cm-new-name" type="text" value="${esc(options[0].name)}" maxlength="80" placeholder="给这组协同团队起个名字">
          </div>
          <div class="collab-field">
            <label for="cm-new-mode">协作方式</label>
            <select id="cm-new-mode">
              <option value="orchestrated">分工汇总（按子任务拆分，推荐）</option>
              <option value="parallel-synth">多模型独立提案后汇总（同题多视角）</option>
              <option value="pipeline">依次接力</option>
            </select>
          </div>
          <div class="collab-field">
            <label for="cm-new-cwd">必选工作区文件夹</label>
            <input id="cm-new-cwd" type="text" required placeholder="例如 D:\\my-project">
            ${window.AgentChatDesktop?.chooseCollabWorkspace ? '<button type="button" class="collab-btn sm" id="cm-new-pick-cwd">选择文件夹</button>' : ''}
          </div>
          <div id="cm-new-err" class="collab-modal-err" hidden></div>
        </div>
        <div class="collab-modal-foot">
          <button type="button" class="collab-btn" id="cm-new-cancel">取消</button>
          <button type="button" class="collab-btn primary" id="cm-new-submit">立即创建</button>
        </div>
      </div>
    `;
    sec.appendChild(backdrop);

    const nameInput = $('#cm-new-name', backdrop);
    const modeSelect = $('#cm-new-mode', backdrop);
    const cwdInput = $('#cm-new-cwd', backdrop);
    const errBox = $('#cm-new-err', backdrop);
    const submitBtn = $('#cm-new-submit', backdrop);
    modeSelect.value = options[0].mode;
    const pickCwd = $('#cm-new-pick-cwd', backdrop);
    if (pickCwd) pickCwd.onclick = () => chooseWorkspaceFor(cwdInput);

    nameInput.addEventListener('input', () => { nameEdited = true; });

    document.addEventListener('keydown', onNewRoomKeydown);
    const closeModal = closeNewRoomModal;

    $('#cm-new-close', backdrop).onclick = closeModal;
    $('#cm-new-cancel', backdrop).onclick = closeModal;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) closeModal();
    };

    backdrop.querySelectorAll('.collab-modal-tpl').forEach((btn) => {
      btn.onclick = () => {
        selectedId = btn.dataset.opt;
        backdrop.querySelectorAll('.collab-modal-tpl').forEach((x) => x.classList.toggle('selected', x === btn));
        const opt = options.find((o) => o.id === selectedId);
        if (opt) {
          if (!nameEdited || !nameInput.value.trim()) {
            nameInput.value = opt.name;
            nameEdited = false;
          }
          modeSelect.value = opt.mode;
        }
      };
    });

    submitBtn.onclick = async () => {
      const opt = options.find((o) => o.id === selectedId) || options[0];
      const name = nameInput.value.trim() || opt.name;
      const mode = modeSelect.value || opt.mode;
      const workspaceDir = cwdInput.value.trim();
      if (!workspaceDir && !opt.allowEmptyCwd) {
        errBox.textContent = '请选择或填写工作区文件夹';
        errBox.hidden = false;
        cwdInput.focus();
        return;
      }
      errBox.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '创建中…';
      try {
        const data = await apiJson('/api/collab/rooms', {
          method: 'POST',
          body: JSON.stringify({
            templateId: opt.templateId,
            name,
            mode,
            workspaceDir,
            ...(targetGroupId ? { groupId: targetGroupId } : {}),
          }),
        });
        const isRelayTarget = Boolean(modalOpts?.isRelayGroup) || (studio.relayGroups || []).some((x) => x.id === targetGroupId);
        studio.rooms.unshift(data.room);
        if (targetGroupId && isRelayTarget) {
          await ensureHostRelayAutoConfigured(data.room.id).catch(() => {});
          await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(targetGroupId)}/workflows`, {
            method: 'POST',
            body: JSON.stringify({ roomId: data.room.id, label: data.room.name }),
          }).catch(() => {});
          await loadRelayAndSocialMeta().catch(() => {});
        } else if (targetGroupId) {
          const gRes = await apiJson('/api/collab/groups').catch(() => null);
          if (gRes?.groups) studio.groups = gRes.groups;
          syncLocalGroupsToRelay().catch(() => {});
        }
        setActiveTab('roster');
        closeModal();
        await selectRoom(data.room.id);
        showToast(`已创建协作室「${data.room.name}」，可直接为每个成员挑选模型`, 'ok', 4200);
      } catch (err) {
        errBox.textContent = '创建失败：' + err.message;
        errBox.hidden = false;
        submitBtn.disabled = false;
        submitBtn.textContent = '立即创建';
      }
    };

    setTimeout(() => { nameInput?.focus(); nameInput?.select?.(); }, 30);
  }

  function cleanDeliverableTitleCandidate(raw) {
    return String(raw || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[(?:C|总控|强执行师|弱执行师|审查|复用|系统)\]/gi, ' ')
      .replace(/【[^】]{1,24}】/g, ' ')
      .replace(/@(?:file|dir):[^\s,;，；)]+/gi, ' ')
      .replace(/@[^\s,;，；)@]+/g, ' ')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[A-Za-z]:\\[^\s,;，；)]+/g, ' ')
      .replace(/\/[\w./-]+\.(?:js|mjs|ts|css|html|json|md|py)\b/g, ' ')
      .replace(/^[>\-*#\d.\s]+/, '')
      .replace(/[*_`~]/g, '')
      .replace(/^(?:请(?:你|帮忙)?|帮我|麻烦|Nono[,，:：\s]*)+/gi, '')
      .replace(/^(?:本轮[^。\n]{0,36}?定稿如下[:：\s]*|结论[:：\s]*)/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isMeaningfulDeliverableTitle(s) {
    return Boolean(s && s.length >= 4 && !/^(?:最终成果|结论|🎯\s*结论|总结|协作定稿|核心产出与改动|🛠\s*核心产出与改动|说明|概述)$/i.test(s) && !/^[\w.-]+\.(?:md|txt|json|js|ts|css)$/i.test(s));
  }

  function trimDeliverableTitleClean(text, maxLen = 96) {
    const str = String(text || '').trim();
    if (str.length <= maxLen) return str;
    const head = str.slice(0, maxLen);
    let cut = -1;
    for (const ch of ['，', '、', '；', ',', ';', ' ']) {
      const idx = head.lastIndexOf(ch);
      if (idx > cut) cut = idx;
    }
    if (cut >= 24) return head.slice(0, cut).trim();
    return `${str.slice(0, maxLen - 2).trim()}…`;
  }

  function getDeliverableTitle(entry, room) {
    const ver = entry?.version || room?.deliverable?.version || 1;
    const rawTitle = cleanDeliverableTitleCandidate(entry?.title || '');
    const truncatedMatch = rawTitle.match(/^(.+?)(?:\.\.\.|…)$/);
    const lines = String(entry?.content || '').split(/\r?\n/);

    if (isMeaningfulDeliverableTitle(rawTitle) && !truncatedMatch) {
      const clause = rawTitle.split(/[。！？\n]/)[0].trim() || rawTitle;
      if (isMeaningfulDeliverableTitle(clause)) {
        return trimDeliverableTitleClean(clause, 96);
      }
    }

    if (truncatedMatch) {
      const prefix = truncatedMatch[1].trim();
      for (const line of lines) {
        const s = cleanDeliverableTitleCandidate(line);
        if (!isMeaningfulDeliverableTitle(s)) continue;
        const clause = s.split(/[。！？]/)[0].trim() || s;
        if (prefix.length >= 6 && clause.startsWith(prefix) && clause.length > prefix.length) {
          return trimDeliverableTitleClean(clause, 96);
        }
      }
    }

    for (const line of lines) {
      const s = cleanDeliverableTitleCandidate(line);
      if (!isMeaningfulDeliverableTitle(s)) continue;
      const clause = s.split(/[。！？]/)[0].trim() || s;
      if (isMeaningfulDeliverableTitle(clause)) {
        return trimDeliverableTitleClean(clause, 96);
      }
    }

    if (isMeaningfulDeliverableTitle(rawTitle)) {
      return trimDeliverableTitleClean(rawTitle, 96);
    }
    return `第 ${ver} 轮成果`;
  }

  // 📌 下一步 段落对总指挥是必读项，摘要里始终原样保留（不截断、不并入 220 字预览）
  const NEXT_STEP_HEADING_RE = /^#{2,4}\s*📌[^\n]*下一步[^\n]*$/;
  function splitDeliverableNextSteps(content) {
    const text = String(content || '');
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((l) => NEXT_STEP_HEADING_RE.test(l.trim()));
    if (start < 0) return { body: text, nextSteps: '' };
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      const l = lines[i].trim();
      if (/^#{2,4}\s/.test(l)) { end = i; break; }
    }
    const nextSteps = lines.slice(start, end).join('\n').trim();
    // body = 下一步段之外的全部内容（下一步段不在末尾时，其后的章节也要保留）
    return { body: [...lines.slice(0, start), ...lines.slice(end)].join('\n').trim(), nextSteps };
  }

  function deliverablePlainPreview(content) {
    const { body, nextSteps } = splitDeliverableNextSteps(content);
    const main = String(body || '')
      .replace(/```[\s\S]*?```/g, ' [代码片段] ')
      .replace(/\[(?:C|总控|强执行师|弱执行师|审查)\]/gi, '')
      .replace(/[#>*_`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);
    const nextPlain = nextSteps
      .replace(/\[(?:C|总控|强执行师|弱执行师|审查)\]/gi, '')
      .replace(/[#>*_`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!nextPlain) return main;
    return `${main}${main ? ' · ' : ''}${nextPlain}`;
  }

  function renderReviewAndEvidenceBadges(del) {
    if (!del || typeof del !== 'object') return '';
    const rev = del.review || null;
    const ev = del.evidence || null;
    const parts = [];

    if (rev && rev.verdict && rev.verdict !== 'NONE') {
      if (rev.badgeState === 'pending-decision' || rev.hasUnresolvedDisagreement) {
        parts.push('<span class="collab-review-pill is-pending">⚠ 待你决定</span>');
      } else if (rev.crossModel || rev.badgeState === 'cross-model-pass') {
        const execLabel = (rev.executorVendors || []).join('/') || '执行';
        const revLabel = rev.reviewerVendor || '审查';
        parts.push(`<span class="collab-review-pill is-cross" title="执行模型与审查模型不同厂商且审查通过">● 跨模型互审通过（${esc(execLabel)} → ${esc(revLabel)}）</span>`);
      } else if (rev.verdict === 'PASS') {
        parts.push('<span class="collab-review-pill is-same" title="执行与审查使用同一厂商模型，不发放跨模型绿标">○ 同模型自审</span>');
      }
    } else if (del.pendingDecision) {
      parts.push('<span class="collab-review-pill is-pending">⚠ 待你决定</span>');
    }

    const c = ev?.counts || {};
    if ((c.verified || 0) + (c.inferred || 0) + (c.notDone || 0) > 0) {
      parts.push(`
        <span class="collab-ev-summary">
          <span class="collab-ev-pill is-verified"><i></i>实测 ${Number(c.verified) || 0}</span>
          <span class="collab-ev-pill is-inferred"><i></i>推算 ${Number(c.inferred) || 0}</span>
          <span class="collab-ev-pill is-not-done"><i></i>未做 ${Number(c.notDone) || 0}</span>
        </span>
      `);
    }

    const trustBar = parts.length ? `<div class="collab-trust-bar">${parts.join('')}</div>` : '';
    const claimRows = Array.isArray(ev?.items) ? ev.items.slice(0, 6) : [];
    const claimsHtml = claimRows.length
      ? `<div class="collab-ev-claims">${claimRows.map((item) => {
          const cls = item.tag === 'verified' ? 'is-verified' : (item.tag === 'inferred' ? 'is-inferred' : 'is-not-done');
          const lbl = item.tag === 'verified' ? '实测' : (item.tag === 'inferred' ? '推算' : (item.tag === 'not_done' ? '未做' : '未标注'));
          return `<div class="collab-ev-claim-row"><span class="collab-ev-claim-text">${esc(item.text || '')}</span><span class="collab-ev-pill ${cls}"><i></i>${esc(lbl)}</span></div>`;
        }).join('')}</div>`
      : '';
    return `${trustBar}${claimsHtml}`;
  }

  function renderDisagreementCards(del) {
    const list = Array.isArray(del?.disagreements) ? del.disagreements : [];
    if (!list.length) return '';
    return list.map((d) => {
      const resolved = Boolean(d.resolved);
      const decLabel = d.decision === 'A' ? '已采用方案 A' : (d.decision === 'B' ? '已采用方案 B' : (d.decision === 'rethink' ? '已交主控再议' : '已拍板'));
      return `
        <div class="collab-disagreement-card ${resolved ? 'is-resolved' : ''}" data-disagree-id="${esc(d.id || 'd_1')}">
          <div class="collab-disagreement-head">
            <span>⚖️ 方案分歧：${esc(d.topic || '待裁决事项')}</span>
            ${resolved ? `<span class="collab-review-pill is-same">${esc(decLabel)}</span>` : '<span class="collab-review-pill is-pending">待你拍板</span>'}
          </div>
          <div class="collab-disagreement-opts">
            <div class="collab-disagreement-opt"><b>A</b>${esc(d.optionA?.text || '')}${d.optionA?.member ? ` <small>（${esc(d.optionA.member)}）</small>` : ''}</div>
            <div class="collab-disagreement-opt"><b>B</b>${esc(d.optionB?.text || '')}${d.optionB?.member ? ` <small>（${esc(d.optionB.member)}）</small>` : ''}</div>
          </div>
          ${!resolved ? `
            <div class="collab-disagreement-actions">
              <button type="button" class="collab-btn sm primary" data-disagree-btn="${esc(d.id || 'd_1')}" data-disagree-choice="A">采用 A</button>
              <button type="button" class="collab-btn sm primary" data-disagree-btn="${esc(d.id || 'd_1')}" data-disagree-choice="B">采用 B</button>
              <button type="button" class="collab-btn sm" data-disagree-btn="${esc(d.id || 'd_1')}" data-disagree-choice="rethink">让主控再议</button>
            </div>
          ` : ''}
        </div>
      `;
    }).join('');
  }

  function wireDisagreementActions(root, roomId, afterDecide) {
    if (!root || !roomId) return;
    root.querySelectorAll('[data-disagree-btn]').forEach((btn) => {
      btn.onclick = async () => {
        const disagreementId = btn.getAttribute('data-disagree-btn') || '';
        const choice = btn.getAttribute('data-disagree-choice') || '';
        if (!choice) return;
        const siblings = root.querySelectorAll(`[data-disagree-btn="${disagreementId}"]`);
        siblings.forEach((b) => { b.disabled = true; });
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/disagreement-decision`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ disagreementId, choice }),
          });
          if (res?.deliverable && studio.currentRoom && studio.currentRoom.id === roomId) {
            studio.currentRoom.deliverable = res.deliverable;
          }
          showToast(choice === 'rethink' ? '已退回主控重新讨论该分歧' : `已拍板采用方案 ${choice}，继续推进定稿`, 'ok');
          await selectRoom(roomId);
          if (typeof afterDecide === 'function') afterDecide(res);
        } catch (err) {
          showToast('分歧拍板失败：' + (err?.message || '未知错误'), 'error');
          siblings.forEach((b) => { b.disabled = false; });
        }
      };
    });
  }

  function renderDeliverablePill() {
    const pill = $('#collab-deliverable-pill');
    if (!pill) return;
    const r = studio.currentRoom;
    const del = r?.deliverable;
    if (!del || !del.content) {
      pill.hidden = true;
      pill.textContent = '';
      return;
    }
    const title = getDeliverableTitle(del, r);
    const shortPillTitle = title.length > 22 ? `${title.slice(0, 20)}…` : title;
    const ver = del.version || 1;
    pill.hidden = false;
    pill.textContent = shortPillTitle;
    pill.title = `宽屏阅读：${title} (v${ver})`;
  }

  function renderInboxBadge() {
    const btn = $('#collab-inbox-btn');
    if (!btn) return;
    const apprCount = (studio.approvalQueue || []).length;
    const memCount = (studio.pendingMemoryList || []).length;
    const invCount = (studio.incomingInvites || []).length;
    const delCount = studio.unreadDeliverableVer > 0 ? 1 : 0;
    const total = apprCount + memCount + invCount + delCount;
    btn.classList.toggle('has-items', total > 0);
    btn.textContent = total > 0 ? `待我处理 (${total})` : '待办';
  }

  async function refreshAttentionInbox() {
    const room = studio.currentRoom;
    if (!room || room.isRemote || room.viewerRole === 'co-commander') {
      studio.pendingMemoryList = [];
      renderInboxBadge();
      return;
    }
    try {
      const resp = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/memory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'search', query: '', limit: 20, currentOnly: false, includeProject: false }),
      });
      const rows = Array.isArray(resp?.result?.data) ? resp.result.data : [];
      studio.pendingMemoryList = rows.filter((x) => x && x.status === 'proposed' && x.evidenceState === 'fresh');
    } catch {
      studio.pendingMemoryList = [];
    }
    renderInboxBadge();
  }

  function openAttentionInbox() {
    const room = studio.currentRoom;
    const invList = studio.incomingInvites || [];
    document.getElementById('collab-inbox-modal')?.remove();
    const apprList = studio.approvalQueue || [];
    const memList = studio.pendingMemoryList || [];
    const hasNewDel = room && studio.unreadDeliverableVer > 0 && room.deliverable?.content;
    const modal = document.createElement('div');
    modal.id = 'collab-inbox-modal';
    modal.className = 'collab-memory-backdrop';
    const invHtml = invList.length
      ? `<div class="cm-section"><h3 class="cm-section-title">🤝 好友发来的协作邀请（${invList.length} 条）</h3>${invList.map((inv) => {
          const isGroupInv = inv.targetType === 'group';
          const tag = isGroupInv ? '🧩 协作组' : '🌐 副指挥';
          const desc = isGroupInv
            ? `好友「${esc(inv.hostName || inv.hostUserId)}」邀请你加入多工作流协作组，可查看总看板、参与双主控对表并挂载你的隔离工作流。`
            : `好友「${esc(inv.hostName || inv.hostUserId)}」邀请你担任副指挥（每日上限 ${formatDailyRunLimit(inv.dailyRunLimit, 10)}，严格安全沙箱模式）。`;
          return `
          <div class="collab-inbox-card">
            <div class="cm-card-head"><b>${esc(inv.targetName || (isGroupInv ? '协作组' : '协作室'))}</b><span class="collab-memory-state is-proposed">${tag} · 机主：${esc(inv.hostName || inv.hostUserId)}</span></div>
            <p class="cm-card-text">${desc}</p>
            <div class="cm-card-actions">
              <button type="button" class="collab-btn sm primary" data-inbox-inv="${esc(inv.id)}" data-inv-dec="accept">✅ 接受并加入</button>
              <button type="button" class="collab-btn sm danger" data-inbox-inv="${esc(inv.id)}" data-inv-dec="reject">❌ 拒绝</button>
            </div>
          </div>`;
        }).join('')}</div>`
      : '';
    const apprHtml = apprList.length
      ? `<div class="cm-section"><h3 class="cm-section-title">⚠️ 待批准的高危操作（${apprList.length} 项）</h3>${apprList.map((a) => `
          <div class="collab-inbox-card">
            <div class="cm-card-head"><b>${esc(a.actorName || '执行师')}</b><span class="collab-memory-state is-proposed">${esc(a.reason || '敏感操作')}</span></div>
            <p class="cm-card-text">${esc(a.summaryZh || summarizeApprovalCommandZh(a.command, a.reason))}</p>
            <div class="cm-card-actions">
              <button type="button" class="collab-btn sm primary" data-inbox-appr="${esc(a.approvalId)}" data-dec="approve-all" ${a.kind==='web-once'?'hidden':''}>✅ 本轮全部允许</button>
              <button type="button" class="collab-btn sm" data-inbox-appr="${esc(a.approvalId)}" data-dec="approve">仅允许这次</button>
              <button type="button" class="collab-btn sm danger" data-inbox-appr="${esc(a.approvalId)}" data-dec="reject">❌ 拒绝</button>
            </div>
          </div>`).join('')}</div>`
      : '';
    const memHtml = memList.length
      ? `<div class="cm-section"><h3 class="cm-section-title">🧩 待确认的新记忆（${memList.length} 条）</h3>${memList.map((m) => `
          <div class="collab-inbox-card">
            <div class="cm-card-head"><b>${esc(m.subject)}</b><span class="collab-memory-state is-proposed">待确认</span></div>
            <p class="cm-card-text">${esc(m.statement)}</p>
            <div class="cm-card-actions">
              <button type="button" class="collab-btn sm primary" data-inbox-mem="${esc(m.id)}" data-rev="${esc(m.revision)}">✅ 确认记住</button>
              <button type="button" class="collab-btn sm" data-inbox-open-mem="1">去记忆面板管理</button>
            </div>
          </div>`).join('')}</div>`
      : '';
    const delHtml = hasNewDel
      ? `<div class="cm-section"><h3 class="cm-section-title">📄 新完成的最终成果</h3>
          <div class="collab-inbox-card">
            <div class="cm-card-head"><b>${esc(getDeliverableTitle(room.deliverable, room))}</b><span class="collab-memory-state is-confirmed">v${room.deliverable.version || 1}</span></div>
            <p class="cm-card-text">${esc(deliverablePlainPreview(room.deliverable.content).slice(0, 140))}${deliverablePlainPreview(room.deliverable.content).length > 140 ? '…' : ''}</p>
            <div class="cm-card-actions">
              <button type="button" class="collab-btn sm primary" id="inbox-open-del">📖 宽屏查看验收</button>
            </div>
          </div></div>`
      : '';
    const emptyHtml = (!invHtml && !apprHtml && !memHtml && !delHtml)
      ? `<div class="cm-empty-box"><b>✨ 全部处理完毕</b><p>当前没有需要你拍板的高危操作、待确认记忆或未读新成果，放心让 AI 在后台跑就行。</p></div>`
      : '';
    modal.innerHTML = `<section class="collab-memory-panel collab-inbox-panel" role="dialog" aria-modal="true">
      <header class="cm-header">
        <div>
          <h2>🔔 待我处理</h2>
          <p class="cm-intro">所有需要你拍板的事（协作邀请、操作许可、新记忆确认、最新成果验收）集中在这里，一键批完就走。</p>
        </div>
        <button type="button" class="collab-btn sm" id="inbox-close">✕ 关闭</button>
      </header>
      <div class="cm-body">${invHtml}${apprHtml}${memHtml}${delHtml}${emptyHtml}</div>
    </section>`;
    document.body.appendChild(modal);
    const close = () => {
      document.removeEventListener('keydown', onEsc);
      modal.remove();
    };
    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onEsc);
    $('#inbox-close', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    modal.querySelectorAll('[data-inbox-inv]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        const dec = btn.dataset.invDec;
        try {
          await platformApiJson(`/api/collab-relay/invites/${encodeURIComponent(btn.dataset.inboxInv)}/respond`, {
            method: 'POST',
            body: JSON.stringify({ decision: dec }),
          });
          studio.incomingInvites = (studio.incomingInvites || []).filter((x) => x.id !== btn.dataset.inboxInv);
          await loadRelayAndSocialMeta();
          showToast(dec === 'accept' ? '已接受协作邀请，可在左侧「好友共享」中打开' : '已拒绝协作邀请', 'ok');
          close();
        } catch (err) {
          btn.disabled = false;
          showToast('处理邀请失败：' + err.message, 'error');
        }
      };
    });
    modal.querySelectorAll('[data-inbox-appr]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        const targetId = String(btn.dataset.inboxAppr || '');
        try {
          const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/approval`, {
            method: 'POST',
            body: JSON.stringify({ approvalId: targetId, decision: btn.dataset.dec }),
          });
          const ids = Array.isArray(res?.resolved) && res.resolved.length ? res.resolved : [targetId];
          ids.forEach((id) => {
            rememberResolvedApproval(id);
            dropApprovalFromQueue(id, { rememberResolved: true });
          });
          renderInboxBadge();
          showToast('已处理操作许可', 'ok');
          close();
          if ((studio.approvalQueue || []).length || (studio.pendingMemoryList || []).length) openAttentionInbox();
        } catch (err) {
          const msg = String(err?.message || '');
          if (err?.status === 404 || /已失效|已处理|not found/i.test(msg)) {
            rememberResolvedApproval(targetId);
            dropApprovalFromQueue(targetId, { rememberResolved: true });
            renderInboxBadge();
            showToast('该审批已处理或已失效，已清理', 'info');
            close();
            if ((studio.approvalQueue || []).length || (studio.pendingMemoryList || []).length) openAttentionInbox();
          } else {
            btn.disabled = false;
            showToast('提交失败：' + msg, 'error');
          }
        }
      };
    });
    modal.querySelectorAll('[data-inbox-mem]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/memory`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'update', id: btn.dataset.inboxMem, action: 'confirm', expectedRevision: Number(btn.dataset.rev) || 1 }),
          });
          showToast('已确认记住，后续新会话自动生效', 'ok');
          await refreshAttentionInbox();
          close();
          if ((studio.approvalQueue || []).length || (studio.pendingMemoryList || []).length) openAttentionInbox();
        } catch (err) {
          btn.disabled = false;
          showToast('确认失败：' + err.message, 'error');
        }
      };
    });
    modal.querySelectorAll('[data-inbox-open-mem]').forEach((btn) => {
      btn.onclick = () => { close(); openRoomMemory(); };
    });
    const openDelBtn = $('#inbox-open-del', modal);
    if (openDelBtn) {
      openDelBtn.onclick = () => {
        studio.unreadDeliverableVer = 0;
        renderInboxBadge();
        close();
        openDeliverableReaderModal(room.deliverable?.version || 1);
      };
    }
  }

  function openSaveSkillModal(defaultContent = '', defaultSource = '') {
    document.getElementById('collab-skill-modal')?.remove();
    const cleaned = String(defaultContent || '')
      .replace(/^>\s*🔧[^\n]*\n?/gm, '')
      .trim();
    const firstLine = cleaned.split(/\r?\n/).map((l) => l.replace(/^[#>*\s`]+/, '').trim()).find((l) => l.length >= 4) || `${defaultSource}经验`;
    const suggestedName = firstLine.slice(0, 22).replace(/[\\/:*?"<>|]/g, '').trim() || '常用协作经验';
    const modal = document.createElement('div');
    modal.id = 'collab-skill-modal';
    modal.className = 'collab-memory-backdrop';
    modal.innerHTML = `<section class="collab-memory-panel collab-skill-panel" role="dialog" aria-modal="true">
      <header class="cm-header">
        <div>
          <h2>✨ 存为团队固定技能</h2>
          <p class="cm-intro">保存后，以后所有协作室成员遇到类似任务都能直接复用这套做法，不用反复重新教。</p>
        </div>
        <button type="button" class="collab-btn sm" id="csk-close">✕ 关闭</button>
      </header>
      <form class="cm-body" id="csk-form">
        <label>技能名称<input id="csk-name" required maxlength="60" value="${esc(suggestedName)}" placeholder="如：发布前核验流程"></label>
        <label>适用场景（一句话说明什么时候用）<input id="csk-desc" required maxlength="140" value="${esc(`复用「${suggestedName}」的标准处理步骤`)}" placeholder="如：每次修改界面后同步本机并核验"></label>
        <label>具体步骤与经验<textarea id="csk-content" required rows="7">${esc(cleaned.slice(0, 6000))}</textarea></label>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="collab-btn sm" id="csk-cancel">取消</button>
          <button type="submit" class="collab-btn sm primary" id="csk-submit">💾 保存技能</button>
        </div>
      </form>
    </section>`;
    document.body.appendChild(modal);
    const close = () => { document.removeEventListener('keydown', onEsc); modal.remove(); };
    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onEsc);
    $('#csk-close', modal).onclick = close;
    $('#csk-cancel', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    $('#csk-form', modal).onsubmit = async (e) => {
      e.preventDefault();
      const submitBtn = $('#csk-submit', modal);
      submitBtn.disabled = true;
      try {
        const res = await apiJson('/api/collab/skills', {
          method: 'POST',
          body: JSON.stringify({
            name: $('#csk-name', modal).value.trim(),
            description: $('#csk-desc', modal).value.trim(),
            content: $('#csk-content', modal).value.trim(),
          }),
        });
        showToast(`已存为团队技能「${res?.skill?.name || '新技能'}」，下次自动可复用`, 'ok', 3500);
        close();
      } catch (err) {
        submitBtn.disabled = false;
        showToast('保存技能失败：' + err.message, 'error');
      }
    };
  }

  function openRoomMemory() {
    const room = studio.currentRoom;
    if (!room) return;
    studio.closeMemory?.();
    const previousFocus = document.activeElement;
    const modal = document.createElement('div');
    modal.className = 'collab-memory-backdrop';
    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true" aria-labelledby="cm-title">
      <header class="cm-header">
        <div>
          <h2 id="cm-title">🧩 协作室长期记忆</h2>
          <p class="cm-intro">记录本协作室的重要背景、规矩、决定与结论。切换新会话后，AI 仍会自动记住「已生效」的内容，不会反复忘事（仅当前房间有效，不读取你的个人聊天）。</p>
        </div>
        <button type="button" class="collab-btn sm" id="cm-close">✕ 关闭</button>
      </header>
      <div class="cm-body">
        <form id="cm-search" class="collab-memory-controls cm-search-bar">
          <input id="cm-query" maxlength="500" placeholder="搜索记住的背景、规则或决定（留空显示全部）">
          <label class="cm-inline-check"><input id="cm-current" type="checkbox"> 仅看已生效</label>
          <label class="cm-inline-check" ${room.memoryProjectId ? '' : 'hidden'}><input id="cm-project-read" type="checkbox"> 含同项目</label>
          <button class="collab-btn sm primary" type="submit">🔍 搜索 / 刷新</button>
        </form>
        <div id="cm-status" role="status" aria-live="polite"></div>
        <div id="cm-results"></div>
        <div id="cm-detail"></div>
        <details class="cm-advanced">
          <summary>⚙️ 高级选项（跨房间共享 / 按编号查历史 / 开发者更新检查）</summary>
          <div class="cm-advanced-body">
            <form id="cm-settings" class="collab-memory-settings">
              <label class="cm-inline-check"><input type="checkbox" id="cm-share" ${room.memoryProjectId ? 'checked' : ''}> 启用同项目跨房间共享（默认关闭）</label>
              <label>项目标识<input id="cm-project" maxlength="100" pattern="[a-zA-Z0-9_-]{1,100}" value="${esc(room.memoryProjectId || '')}" placeholder="如 agentchat（字母、数字、下划线或短横线）"></label>
              <button class="collab-btn sm" type="submit">保存共享设置</button>
              <small>同一账号下填相同项目标识的房间可互相查阅已确认记忆（只读，不迁移旧记录）。</small>
            </form>
            <form id="cm-read" class="collab-memory-controls">
              <input id="cm-id" required maxlength="120" placeholder="按记录编号读取（可查已过时或已撤销的历史记录）">
              <button class="collab-btn sm" type="submit">读取</button>
            </form>
            <section class="collab-memory-apply">
              <div class="cm-apply-head">
                <b>开发者：本机镜像更新检查</b>
                <button type="button" class="collab-btn sm" id="cm-prepare-apply">检查更新</button>
              </div>
              <small>仅用于开发者核对隔离镜像与本机正式代码差异，存在冲突会自动拦阻，不会触碰官网。</small>
              <div id="cm-apply-plan"></div>
            </section>
          </div>
        </details>
      </div>
    </section>`;
    document.body.appendChild(modal);
    let closed = false, busy = false, sequence = 0;
    const active = () => !closed && studio.currentRoom?.id === room.id;
    const close = () => {
      closed = true;
      sequence++;
      modal.remove();
      document.removeEventListener('keydown', onKey);
      if (studio.closeMemory === close) studio.closeMemory = null;
      previousFocus?.focus();
    };
    const onKey = (event) => {
      if (event.key === 'Escape') close();
      if (event.key === 'Tab') {
        const nodes = [...modal.querySelectorAll('button,input,textarea')].filter(n => !n.disabled);
        const first = nodes[0], last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    studio.closeMemory = close;
    document.addEventListener('keydown', onKey);
    $('#cm-close', modal).onclick = close;
    modal.onclick = event => { if (event.target === modal) close(); };
    const share = $('#cm-share', modal), project = $('#cm-project', modal), projectRead = $('#cm-project-read', modal);
    const syncShare = () => { project.disabled = !share.checked; project.required = share.checked; };
    share.onchange = syncShare;
    syncShare();
    projectRead.disabled = !room.memoryProjectId;
    const endpoint = `/api/collab/rooms/${encodeURIComponent(room.id)}`;
    let memoryApplyPlanId = '';
    const renderMemoryApplyPlan = plan => {
      const box = $('#cm-apply-plan', modal);
      if (!box) return;
      memoryApplyPlanId = plan?.planId || '';
      const rows = plan?.files || [];
      const conflicts = plan?.conflicts || [];
      box.innerHTML = `<p>${rows.length ? `待应用 ${rows.length} 个固定文件；预览有效至 ${esc(new Date(plan.expiresAt).toLocaleTimeString())}。` : '没有需要应用的改动。'}</p>${rows.map(row => `<div><code>${esc(row.path)}</code><small>当前 ${esc(String(row.currentHash || '').slice(0, 12))} → 镜像 ${esc(String(row.sourceHash || '').slice(0, 12))}</small></div>`).join('')}${conflicts.length ? `<div role="alert"><b>存在冲突，不能自动覆盖：</b>${conflicts.map(row => `<code>${esc(row.path)}</code>`).join('、')}</div>` : ''}${rows.length && !conflicts.length ? `<label>输入确认短语<input id="cm-apply-confirmation" autocomplete="off" placeholder="APPLY MEMORY PHASE 1 TO THIS DEVICE"></label><button type="button" class="collab-btn sm danger" id="cm-apply-confirm">批准并应用到本机</button>` : ''}`;
      const apply = $('#cm-apply-confirm', box);
      if (apply) apply.onclick = () => request(async valid => {
        const confirmation = $('#cm-apply-confirmation', box)?.value || '';
        if (confirmation !== 'APPLY MEMORY PHASE 1 TO THIS DEVICE') { $('#cm-status', modal).textContent = '确认短语不匹配，未应用任何文件。'; return; }
        const result = await apiJson(`${endpoint}/apply-memory`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planId: memoryApplyPlanId, confirmation }) });
        if (!valid()) return;
        memoryApplyPlanId = '';
        $('#cm-status', modal).textContent = result.result?.applied ? `已应用到本机并备份：${result.result.backupRoot}${result.result.restartRequired ? '；3323 已安全重启并通过健康检查' : ''}。云端未更新。` : '镜像文件与正式源码一致，无需更新。';
        box.replaceChildren();
      });
    };
    $('#cm-prepare-apply', modal).onclick = () => request(async valid => {
      const plan = await apiJson(`${endpoint}/prepare-memory-apply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!valid()) return;
      renderMemoryApplyPlan(plan);
      $('#cm-status', modal).textContent = plan.conflicts?.length ? '存在需要人工合并的文件冲突；未修改正式源码。' : '差异预览已生成；不会自动应用，请核对文件和哈希后明确批准。';
    });
    const clear = () => {
      $('#cm-results', modal).replaceChildren();
      $('#cm-detail', modal).replaceChildren();
    };
    const typeBadge = type => {
      const map = {
        decision: ['🎯 重要决定', 'is-decision'],
        constraint: ['📌 规则约束', 'is-constraint'],
        task_status: ['✅ 任务进度', 'is-task'],
        test_evidence: ['🧪 验收结论', 'is-test'],
        handoff: ['📋 交接背景', 'is-handoff'],
      };
      const [label, cls] = map[type] || ['📝 记住事项', 'is-default'];
      return `<span class="cm-type-badge ${cls}">${esc(label)}</span>`;
    };
    const statusLabel = record => {
      const labels = { proposed: '待你确认', confirmed: '已生效', stale: '已过时', revoked: '已撤销', resolved: '已解决' };
      return `${labels[record.status] || '未知状态'}${record.recordedStatus && record.recordedStatus !== record.status ? `（原：${labels[record.recordedStatus] || record.recordedStatus}）` : ''}`;
    };
    const summary = record => `<div class="cm-card-head">${typeBadge(record.type)}<strong>${esc(record.subject)}</strong><span class="collab-memory-state is-${esc(record.status || 'default')}">${esc(statusLabel(record))}</span></div>
      <p class="cm-card-text">${esc(record.statement)}</p>
      <div class="cm-card-meta">${record.usableAsCurrentFact === true && record.status === 'confirmed' ? '✅ AI 干活时会自动记住这条' : (record.status === 'proposed' ? '⏳ 点「确认记住」后 AI 才会采用' : 'ℹ️ 仅留档，不作为当前规则')} · 编号 ${esc(record.id)}</div>`;
    async function request(work) {
      if (busy || !active()) return;
      busy = true;
      const ticket = ++sequence;
      clear();
      $('#cm-status', modal).textContent = '正在加载…';
      modal.querySelectorAll('button[type="submit"]').forEach(n => { n.disabled = true; });
      try {
        await work(() => active() && sequence === ticket);
      } catch {
        if (active() && sequence === ticket) {
          clear();
          $('#cm-status', modal).textContent = '操作失败：请检查房间权限、连接与记录版本后重试。未展示缓存内容。';
        }
      } finally {
        busy = false;
        modal.querySelectorAll('button[type="submit"]').forEach(n => { n.disabled = false; });
      }
    }
    const memory = async args => {
      const response = await apiJson(`${endpoint}/memory`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
      if (!response.result || response.result.data === undefined) throw new Error('INVALID_MEMORY_RESPONSE');
      return response.result.data;
    };
    function showDetail(record) {
      const local = record.roomId === room.id;
      const editable = local && record.recordedStatus !== 'revoked' && record.status !== 'revoked';
      $('#cm-detail', modal).innerHTML = `<article class="collab-memory-record"><h3>记录详情</h3>${summary(record)}
        <h4>来源与校验</h4>${(record.originals || []).map(source => `<details><summary>${esc(source.kind)} / ${esc(source.id)} · ${source.original !== undefined ? '来源有效' : '失效或缺失'}</summary><pre>${esc(source.original === undefined ? '旧原文不可用' : typeof source.original === 'string' ? source.original : JSON.stringify(source.original, null, 2))}</pre><small>哈希 ${esc(source.hash)}</small></details>`).join('') || '<p>没有可用来源</p>'}
        <details><summary>修订历史（仅作审计）</summary>${(record.history || []).map(row => `<div class="collab-memory-history">${summary({ ...row, usableAsCurrentFact: false })}</div>`).join('')}</details>
        ${editable ? `<form id="cm-revise"><label>修订陈述<textarea id="cm-statement" required maxlength="2000">${esc(record.statement)}</textarea></label>
          <label>来源（JSON 数组；失效时替换为当前有效来源）<textarea id="cm-sources" required>${esc(JSON.stringify(record.sources || [], null, 2))}</textarea></label>
          <button class="collab-btn sm" type="submit">房主修订（重新进入候选）</button></form>
          <div class="collab-memory-controls">${record.status === 'proposed' && record.evidenceState === 'fresh' ? '<button type="button" class="collab-btn sm primary" id="cm-confirm">房主确认</button>' : ''}<button type="button" class="collab-btn sm" id="cm-revoke">房主撤销</button></div>` : '<p>此记录只读；共享项目中的其他房间记录需回到来源房间操作。</p>'}
      </article>`;
      const update = (action, extra = {}) => request(async valid => {
        const updated = await memory({ op: 'update', id: record.id, action, expectedRevision: record.revision, ...extra });
        const detail = await memory({ op: 'read', id: updated.id });
        if (!valid()) return;
        showDetail(detail);
        $('#cm-status', modal).textContent = action === 'revise' ? '修订完成，记录已回到候选，需房主重新确认。' : action === 'revoke' ? '记录已撤销，不可作为当前事实。' : '房主确认完成。';
      });
      const confirm = $('#cm-confirm', modal), revoke = $('#cm-revoke', modal), revise = $('#cm-revise', modal);
      if (confirm) confirm.onclick = () => update('confirm');
      if (revoke) revoke.onclick = () => update('revoke');
      if (revise) revise.onsubmit = event => {
        event.preventDefault();
        let sources;
        try {
          sources = JSON.parse($('#cm-sources', modal).value);
          if (!Array.isArray(sources) || !sources.length || sources.length > 8) throw new Error();
        } catch { $('#cm-status', modal).textContent = '请填写 1–8 项来源组成的 JSON 数组。'; return; }
        update('revise', { statement: $('#cm-statement', modal).value, sources });
      };
    }
    function read(id) {
      return request(async valid => {
        const record = await memory({ op: 'read', id, includeProject: projectRead.checked && !projectRead.disabled });
        if (!valid()) return;
        showDetail(record);
        $('#cm-status', modal).textContent = '已读取；请核对状态与来源。';
      });
    }
    $('#cm-settings', modal).onsubmit = event => {
      event.preventDefault();
      const projectId = share.checked ? project.value.trim() : '';
      if (share.checked && !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId)) {
        $('#cm-status', modal).textContent = '启用共享必须填写有效项目 ID。'; return;
      }
      request(async valid => {
        const data = await apiJson(`${endpoint}/memory-settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId }) });
        if (!valid()) return;
        room.memoryProjectId = data.memoryProjectId;
        projectRead.checked = false;
        projectRead.disabled = !room.memoryProjectId;
        $('#cm-status', modal).textContent = '共享设置已保存；旧记录保留原项目作用域，请重新搜索。';
      });
    };
    const search = () => request(async valid => {
      const records = await memory({ op: 'search', query: $('#cm-query', modal).value, limit: 20, currentOnly: $('#cm-current', modal).checked, includeProject: projectRead.checked && !projectRead.disabled });
      if (!valid()) return;
      if (!Array.isArray(records)) throw new Error('INVALID_MEMORY_LIST');
      const confirmed = records.filter(row => row.status === 'confirmed');
      const candidates = records.filter(row => row.status === 'proposed');
      const others = records.filter(row => row.status !== 'confirmed' && row.status !== 'proposed');
      const renderCard = row => {
        const canQuickConfirm = row.roomId === room.id && row.status === 'proposed' && row.evidenceState === 'fresh';
        return `<article class="collab-memory-record">${summary(row)}<div class="cm-card-actions">${canQuickConfirm ? `<button type="button" class="collab-btn sm primary" data-quick-confirm="${esc(row.id)}" data-rev="${esc(row.revision)}">✅ 确认记住</button>` : ''}<button type="button" class="collab-btn sm" data-memory-id="${esc(row.id)}">查看详情 / 管理</button></div></article>`;
      };
      if (!records.length) {
        $('#cm-results', modal).innerHTML = `<div class="cm-empty-box"><b>还没有记住任何长期事项</b><p>平时正常让 AI 干活即可。任务完成或交接时，AI 会把重要规矩、项目决定和验收结论自动整理到这里，等你点「确认记住」后就会长期生效。</p></div>`;
      } else {
        const sections = [];
        if (candidates.length) sections.push(`<div class="cm-section"><h3 class="cm-section-title">⏳ 待你确认的新记忆（${candidates.length} 条）</h3>${candidates.map(renderCard).join('')}</div>`);
        if (confirmed.length) sections.push(`<div class="cm-section"><h3 class="cm-section-title">✅ 已生效的重要记忆（${confirmed.length} 条）</h3>${confirmed.map(renderCard).join('')}</div>`);
        if (others.length) sections.push(`<div class="cm-section"><h3 class="cm-section-title">📁 其他留档记录（${others.length} 条）</h3>${others.map(renderCard).join('')}</div>`);
        $('#cm-results', modal).innerHTML = sections.join('');
      }
      $('#cm-results', modal).querySelectorAll('[data-memory-id]').forEach(button => { button.onclick = () => read(button.dataset.memoryId); });
      $('#cm-results', modal).querySelectorAll('[data-quick-confirm]').forEach(button => {
        button.onclick = () => request(async ok => {
          await memory({ op: 'update', id: button.dataset.quickConfirm, action: 'confirm', expectedRevision: Number(button.dataset.rev) || 1 });
          if (!ok()) return;
          showToast('已确认记住，后续新会话会自动生效', 'ok');
          refreshAttentionInbox();
          search();
        });
      });
      $('#cm-status', modal).textContent = records.length ? `共 ${records.length} 条记忆（已生效 ${confirmed.length} 条，待确认 ${candidates.length} 条）` : '';
    });
    $('#cm-search', modal).onsubmit = event => { event.preventDefault(); search(); };
    $('#cm-read', modal).onsubmit = event => { event.preventDefault(); read($('#cm-id', modal).value.trim()); };
    $('#cm-close', modal).focus();
    search();
  }

  const VALID_PERMS = ['readonly', 'plan', 'workspace', 'full'];
  const PERM_MODE_META = {
    readonly: { short: '仅查看', hint: '🛡️ 仅查看：只读探查与问答，禁止写文件或变更命令' },
    plan: { short: '规划审阅', hint: '📋 规划审阅：先审派活 → 成员交只读计划 → 越界先问意图再报你审批' },
    workspace: { short: '工作区', hint: '📝 工作区内：允许在当前工作目录内读写和跑测试' },
    full: { short: '完全权限', hint: '🔓 完全权限：可跨工作目录读写与执行（高危清盘仍拦截）' },
  };
  const normalizePermMode = (mode) => (VALID_PERMS.includes(mode) ? mode : 'workspace');

  function syncPermissionUi(rawMode, { disabled = false, composerDisabled = null } = {}) {
    const actual = normalizePermMode(rawMode);
    const meta = PERM_MODE_META[actual] || PERM_MODE_META.workspace;
    const permEl = $('#collab-perm-select');
    if (permEl) {
      permEl.value = actual;
      permEl.disabled = Boolean(disabled);
      permEl.classList.toggle('is-plan', actual === 'plan');
      permEl.classList.toggle('is-full', actual === 'full');
    }
    const permPill = $('#collab-perm-pill');
    if (permPill) {
      permPill.textContent = meta.short;
      permPill.classList.toggle('is-plan', actual === 'plan');
      permPill.classList.toggle('is-full', actual === 'full');
      permPill.classList.toggle('is-readonly', actual === 'readonly');
      permPill.disabled = Boolean(disabled);
    }
    const hintEl = $('#collab-composer-mode-hint');
    if (hintEl) hintEl.textContent = meta.hint;
    const compLocked = composerDisabled === null
      ? Boolean(disabled || studio.currentRoom?.running)
      : Boolean(composerDisabled);
    document.querySelectorAll('#collab-perm-seg button[data-perm], button[data-ins-perm]').forEach((btn) => {
      const m = btn.dataset.perm || btn.dataset.insPerm;
      const active = m === actual;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-plan', active && actual === 'plan');
      btn.classList.toggle('is-full', active && actual === 'full');
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.disabled = Boolean(disabled);
    });
    document.querySelectorAll('#collab-composer-modebar button[data-composer-perm]').forEach((btn) => {
      const m = btn.dataset.composerPerm;
      const active = m === actual;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-plan', active && actual === 'plan');
      btn.classList.toggle('is-full', active && actual === 'full');
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.disabled = compLocked;
    });
  }

  function isCoCommanderView(r) {
    return Boolean(r && r.viewerRole === 'co-commander');
  }

  function isRemoteOwnerView(r) {
    return Boolean(r && r.isRemote && r.viewerRole === 'owner');
  }

  function isLocalOwnerView(r) {
    return Boolean(r && !r.isRemote && r.viewerRole !== 'co-commander');
  }

  function getViewerCollaboratorRecord(r) {
    if (!r || !isCoCommanderView(r)) return null;
    const uid = String(r.viewerUserId || studio.activeGroup?.viewerUserId || '').trim();
    if (!uid) return null;
    return (Array.isArray(r.collaborators) ? r.collaborators : []).find(
      (c) => c && String(c.userId) === uid && c.status !== 'removed',
    ) || null;
  }

  function isCoCommanderPaused(r) {
    if (!isCoCommanderView(r)) return false;
    if (r.pauseCoCommanders === true) return true;
    const col = getViewerCollaboratorRecord(r);
    return Boolean(col && col.status === 'paused');
  }

  function getEffectiveViewerPermission(r) {
    if (!r) return 'workspace';
    const roomPerm = normalizePermMode(r.permissionMode);
    if (!isCoCommanderView(r)) return roomPerm;
    const col = getViewerCollaboratorRecord(r);
    const coPerm = VALID_PERMS.includes(col?.permissionMode)
      ? col.permissionMode
      : normalizePermMode(r.coDefaultPermissionMode);
    return VALID_PERMS[Math.min(VALID_PERMS.indexOf(roomPerm), VALID_PERMS.indexOf(coPerm))];
  }

  function canViewerReadWorkspace(r) {
    if (!r || !String(r.workspaceDir || '').trim()) return false;
    if (isLocalOwnerView(r) || isRemoteOwnerView(r)) return true;
    if (!isCoCommanderView(r) || isCoCommanderPaused(r)) return false;
    const col = getViewerCollaboratorRecord(r);
    if (col && col.status !== 'active') return false;
    if (typeof col?.allowWorkspaceRead === 'boolean') return col.allowWorkspaceRead;
    return r.allowCoWorkspaceRead === true;
  }

  function canViewerUploadWorkspace(r) {
    if (!r || !String(r.workspaceDir || '').trim()) return false;
    if (getEffectiveViewerPermission(r) === 'readonly') return false;
    if (isLocalOwnerView(r) || isRemoteOwnerView(r)) return true;
    if (!isCoCommanderView(r) || isCoCommanderPaused(r)) return false;
    const col = getViewerCollaboratorRecord(r);
    if (col && col.status !== 'active') return false;
    if (typeof col?.allowWorkspaceUpload === 'boolean') return col.allowWorkspaceUpload;
    return r.allowCoWorkspaceUpload === true;
  }

  const coPermissionLabels = new Map([
    ['readonly', '仅查看'],
    ['plan', '规划审阅'],
    ['workspace', '工作区内'],
    ['full', '完全权限'],
  ]);
  const coPermissionSaving = new Set();

  function coPermissionLocked(room) {
    return Boolean(room?.isRemote || room?.viewerRole === 'co-commander');
  }

  function guardCoPermissionEdit() {
    if (!studio.currentRoom) {
      showToast('请先新建或选择一个协作室后再调整权限', 'warn');
      return false;
    }
    if (coPermissionLocked(studio.currentRoom)) {
      showToast('副指挥或远程视图下无权修改机主本地策略配置', 'warn');
      return false;
    }
    return true;
  }

  function setCoPermissionPanelOpen(open) {
    $('#collab-co-perm-popover').hidden = !open;
    $('#collab-co-perm-toggle').setAttribute('aria-expanded', String(open));
    if (open) syncCoPermissionUi();
  }

  function syncCoPermissionUi() {
    const field = $('#collab-co-perm-field');
    if (!field) return;
    const room = studio.currentRoom;
    const popover = $('#collab-co-perm-popover', field);
    const toggle = $('#collab-co-perm-toggle', field);
    const locked = !room || coPermissionLocked(room);
    const saving = coPermissionSaving.has(room?.id);
    const common = coPermissionLabels.has(room?.coDefaultPermissionMode) ? room.coDefaultPermissionMode : 'workspace';
    toggle.setAttribute('aria-disabled', String(locked));
    field.querySelectorAll('[data-co-default-perm]').forEach((btn) => {
      const active = btn.dataset.coDefaultPerm === common;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-full', active && common === 'full');
      btn.setAttribute('aria-pressed', String(active));
      btn.setAttribute('aria-disabled', String(locked || saving));
    });
    if (locked || popover.dataset.roomId !== room.id) setCoPermissionPanelOpen(false);
    popover.dataset.roomId = room?.id || '';
    if (popover.hidden) return;

    const now = new Date();
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, '0')).join('-');
    const rows = (room.collaborators || []).filter((col) => col && col.status !== 'removed');
    const html = rows.map((col) => {
      const override = coPermissionLabels.has(col.permissionMode) ? col.permissionMode : '';
      const selected = override || common;
      const roomMode = coPermissionLabels.has(room.permissionMode) ? room.permissionMode : 'workspace';
      const effective = VALID_PERMS[Math.min(VALID_PERMS.indexOf(roomMode), VALID_PERMS.indexOf(selected))];
      const used = col.runsDate === today ? Number(col.runsToday) || 0 : 0;
      const effRead = typeof col.allowWorkspaceRead === 'boolean' ? col.allowWorkspaceRead : room.allowCoWorkspaceRead === true;
      const effUpload = effective !== 'readonly' && (typeof col.allowWorkspaceUpload === 'boolean' ? col.allowWorkspaceUpload : room.allowCoWorkspaceUpload === true);
      const choices = [...coPermissionLabels, ['', '跟随通用']].map(([mode, label]) => `
        <button type="button" class="collab-perm-opt${mode === override ? ' is-active' : ''}" data-co-user-id="${esc(col.userId)}" data-co-perm="${mode}" aria-pressed="${mode === override}" aria-disabled="${saving}">${label}</button>`).join('');
      const wsBtns = `
        <button type="button" class="collab-perm-opt${effRead ? ' is-active' : ''}" data-co-ws-read="${esc(col.userId)}" data-next="${effRead ? '0' : '1'}" aria-pressed="${effRead}" aria-disabled="${saving}" title="切换该副指挥读取工作区文件权限">📖 读</button>
        <button type="button" class="collab-perm-opt${effUpload ? ' is-active' : ''}" data-co-ws-upload="${esc(col.userId)}" data-next="${effUpload ? '0' : '1'}" aria-pressed="${effUpload}" aria-disabled="${saving}" title="切换该副指挥上传文件进工作区权限">📤 传</button>
      `;
      return `<div class="collab-co-perm-row">
        <div><strong>${esc(col.displayName || col.userId)}</strong>
          <div class="collab-perm-label">今日派活 ${used} · 当前生效：${coPermissionLabels.get(effective)}${col.status === 'paused' ? ' · 已暂停' : ''}</div>
        </div>
        <div role="group" aria-label="${esc(col.displayName || col.userId)}的权限">${choices}${wsBtns}</div>
      </div>`;
    }).join('') || '<div class="collab-perm-label">暂无副指挥</div>';
    if (popover.innerHTML === html) return;
    const focused = popover.contains(document.activeElement) ? document.activeElement.dataset : null;
    popover.innerHTML = html;
    if (focused) {
      const replacement = [...popover.querySelectorAll('button')].find((btn) => (
        (focused.coUserId && btn.dataset.coUserId === focused.coUserId && btn.dataset.coPerm === focused.coPerm)
        || (focused.coWsRead && btn.dataset.coWsRead === focused.coWsRead)
        || (focused.coWsUpload && btn.dataset.coWsUpload === focused.coWsUpload)
      ));
      (replacement || toggle).focus();
    }
  }

  async function updateCoCollaboratorPatch(patchBody, userId = '', toastMsg = '副指挥权限已更新', confirmCheck = null) {
    if (!guardCoPermissionEdit()) return;
    const { id } = studio.currentRoom;
    const isCurrentLocalRoom = () => studio.currentRoom?.id === id && !studio.currentRoom.isRemote;
    if (coPermissionSaving.has(id)) return;
    coPermissionSaving.add(id);
    syncCoPermissionUi();
    try {
      const action = userId ? 'collaborators' : 'collab-policy';
      const data = await apiJson(`/api/collab/rooms/${encodeURIComponent(id)}/${action}`, {
        method: 'PUT',
        body: JSON.stringify(userId ? { userId, ...patchBody } : patchBody),
      });
      const patch = userId
        ? { collaborators: data.collaborators }
        : Object.fromEntries(Object.keys(patchBody).filter((k) => data[k] !== undefined).map((k) => [k, data[k]]));
      if (userId ? !Array.isArray(patch.collaborators) : (typeof confirmCheck === 'function' && !confirmCheck(patch))) {
        throw new Error('当前协作引擎未确认权限变更，请刷新后重试');
      }
      const cached = studio.roomCache.get(id);
      if (cached && !cached.isRemote) Object.assign(cached, patch);
      if (!isCurrentLocalRoom()) return;
      Object.assign(studio.currentRoom, patch);
      renderRoomHeader();
      showToast(toastMsg, 'ok');
    } catch (err) {
      if (isCurrentLocalRoom()) showToast('更新权限失败：' + err.message, 'error');
    } finally {
      coPermissionSaving.delete(id);
      syncCoPermissionUi();
    }
  }

  function updateCoPermission(mode, userId = '') {
    return updateCoCollaboratorPatch(
      userId ? { permissionMode: mode } : { coDefaultPermissionMode: mode },
      userId,
      userId ? '副指挥个人权限已更新' : '副指挥通用权限已更新',
      userId ? null : (patch) => patch.coDefaultPermissionMode === mode,
    );
  }

  async function applyPermissionMode(mode) {
    const r = studio.currentRoom;
    if (!r) {
      showToast('请先新建或选择一个协作室后再调整权限', 'warn');
      syncPermissionUi('workspace');
      return;
    }
    if (!VALID_PERMS.includes(mode)) return;
    if (r.running) {
      showToast('协作任务运行中，请先停止后再切换运行模式', 'warn');
      return;
    }
    if (isRemoteOwnerView(r) && typeof window.__collabSendRoomControl === 'function') {
      try {
        const out = await window.__collabSendRoomControl(r, 'set-permission', { permissionMode: mode });
        r.permissionMode = out?.permissionMode || mode;
        renderRoomHeader();
        showToast(`已切换为：${(PERM_MODE_META[normalizePermMode(r.permissionMode)] || PERM_MODE_META.workspace).hint}`, 'ok', 3800);
      } catch (err) {
        syncPermissionUi(r.permissionMode);
        showToast('切换权限失败：' + err.message, 'error', 4200);
      }
      return;
    }
    if (r.viewerRole === 'co-commander' || r.isRemote) {
      showToast('副指挥视图下无权修改机主执行权限', 'warn');
      syncPermissionUi(r.permissionMode, { disabled: true });
      return;
    }
    syncPermissionUi(mode);
    try {
      const updated = await patchRoom({ permissionMode: mode });
      const actual = normalizePermMode(updated?.permissionMode);
      syncPermissionUi(actual);
      if (actual !== mode) {
        const eng = studio.activeEngine?.label || '当前协作引擎';
        showToast(`切换未生效：${eng} 暂不支持该执行权限，请更新本机客户端或重启协作引擎后重试`, 'warn', 5500);
        return;
      }
      showToast(`已切换为：${(PERM_MODE_META[actual] || PERM_MODE_META.workspace).hint}`, 'ok', 3800);
    } catch (err) {
      syncPermissionUi(studio.currentRoom?.permissionMode || 'workspace');
      showToast('更新权限失败：' + err.message, 'error', 4500);
    }
  }

  function openCollabGuideModal({ firstVisit = false } = {}) {
    document.getElementById('collab-guide-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'collab-guide-modal';
    modal.className = 'collab-memory-backdrop';
    modal.innerHTML = `<section class="collab-memory-panel collab-guide-panel cg-v3" role="dialog" aria-modal="true" aria-label="AgentChat 3.0 协作室使用说明书">
      <header class="cm-header cg-head">
        <div>
          <p class="cg-kicker">AgentChat 3.0 · 协作室</p>
          <h2>使用说明书</h2>
          <p class="cm-intro">一句话派活，多个 AI 分工完成，最后有人独立验收。下面 8 节按上手顺序排，先看第 1 节就能开工。</p>
        </div>
        <button type="button" class="collab-btn sm" id="cg-guide-close" aria-label="关闭说明书">关闭</button>
      </header>
      <nav class="cg-toc" aria-label="目录">
        <a href="#cg-s1">开工三步</a><a href="#cg-s2">五个岗位</a><a href="#cg-s3">派活与 @ 指令</a><a href="#cg-s4">监工与验收</a><a href="#cg-s5">测评与排班</a><a href="#cg-s6">权限与反悔</a><a href="#cg-s7">好友与协作组</a><a href="#cg-s8">头像与用量</a>
      </nav>
      <div class="cm-body collab-guide-body">
        <article class="collab-guide-card" id="cg-s1">
          <h3><span class="cg-no">1</span>开工三步</h3>
          <ol class="cg-steps">
            <li><b>选工作目录。</b>点顶部文件夹按钮，选你的项目文件夹。只想让 AI 看、不想让它改，就把权限切到「仅查看」。</li>
            <li><b>配团队。</b>右侧「成员与模型」里点「扫描」导入本机的 Codex / Claude Code / DeepSeek Harness 等 CLI，或者填 API Key 接入接口模型。</li>
            <li><b>一句话派活。</b>在底部输入框写清楚要什么（可以拖图片和文件进来），点「开始协作」或按 <kbd>Ctrl</kbd>+<kbd>Enter</kbd>。</li>
          </ol>
          <p class="cg-tip"><b>提示</b>平时只是问问题、聊方案，不用 @ 谁——主控会直接当助理回答，不会动你的文件。</p>
        </article>
        <article class="collab-guide-card" id="cg-s2">
          <h3><span class="cg-no">2</span>五个岗位：强弱搭配更省更快</h3>
          <dl class="cg-roles">
            <div><dt>主控</dt><dd>拆任务、划文件边界、汇总定稿。选思路最严谨的模型。</dd></div>
            <div><dt>强执行</dt><dd>啃跨文件重构、并发、疑难模块；别人卡住时优先接手。</dd></div>
            <div><dt>弱执行</dt><dd>快、便宜：写文档、单模块补丁、常规回归。</dd></div>
            <div><dt>审查 · 监工</dt><dd>干活时盯进度防跑偏，完工后独立跑验证，给出 <code>PASS</code> 或 <code>REWORK</code>。</dd></div>
            <div><dt>备用</dt><dd>主力多次失败或被熔断时自动顶上。</dd></div>
          </dl>
        </article>
        <article class="collab-guide-card" id="cg-s3">
          <h3><span class="cg-no">3</span>派活方式与 @ 指令</h3>
          <ul>
            <li><b>分工汇总（推荐）</b>：按文件边界并行干，再统一审查合并。另有「多模型独立提案」和「依次接力」。</li>
            <li><code>@成员名</code>：点名让某个成员单独做，运行中发也能实时插进黑板。</li>
            <li><code>@file:</code> / <code>@dir:</code> / <code>@diff</code>：带上指定文件、目录树或当前 Git 改动。</li>
            <li><code>@feedback</code>：拉取线上用户反馈来修，验收通过后自动把反馈标为「已解决」。</li>
          </ul>
        </article>
        <article class="collab-guide-card" id="cg-s4">
          <h3><span class="cg-no">4</span>监工与验收</h3>
          <ul>
            <li>监工看的是执行者最近的真实工具调用，正常读源码不会被误判成打转。</li>
            <li>真在原地打转：先注入纠偏指令，还不行再换强执行接力。</li>
            <li>完工后审查官独立跑验证。<b>不通过就打回返工</b>，不会让「看起来完成」混过关。</li>
          </ul>
        </article>
        <article class="collab-guide-card" id="cg-s5">
          <h3><span class="cg-no">5</span>模型测评与自动排班</h3>
          <ul>
            <li>顶部「测评」跑 5 道梯度考题，按 <b>编码 50 + 严谨 45 + 速度 5</b> 打分。</li>
            <li>测评里可以临时加新模型同场比，测完勾选就能一键上岗。</li>
          </ul>
        </article>
        <article class="collab-guide-card" id="cg-s6">
          <h3><span class="cg-no">6</span>三档权限与 /rollback 一键反悔</h3>
          <ul>
            <li><code>仅查看</code> 只读不改；<code>工作区内</code>（默认）只改所选目录；<code>完全权限</code> 仅在你明确需要时打开。</li>
            <li>每轮写文件前自动留快照。改乱了就在输入框发 <code>/rollback</code>，文件回到改之前。</li>
          </ul>
          <p class="cg-warn"><b>注意</b>/rollback 只覆盖本轮快照里的文件；工作区文件特别多时，未纳入快照的老文件兜不住，大改前建议先提交一次 Git。</p>
        </article>
        <article class="collab-guide-card" id="cg-s7">
          <h3><span class="cg-no">7</span>好友副指挥与协作组</h3>
          <ul>
            <li>把好友设成副指挥，他可以在你的工作室里派活；执行权限在「成员与权限」里逐个控制。</li>
            <li>协作组把多条工作流放进一个总看板。<b>新建工作流统一在总看板里点「在本组新建工作流」</b>，左侧栏只负责切换。</li>
            <li>没有加入任何组的房间在左侧「独立协作室」里。</li>
          </ul>
        </article>
        <article class="collab-guide-card" id="cg-s8">
          <h3><span class="cg-no">8</span>头像与用量（3.0 新）</h3>
          <ul>
            <li><b>头像三层优先级</b>：你自己设的头像 &gt; 按模型自动换的品牌头像（DeepSeek / GPT / GLM / Qwen / Claude / Kimi / Gemini）&gt; 元素方块。点成员卡上的头像就能换：选预设、上传裁剪，或恢复自动。</li>
            <li>AI Bot 在「AI」页设的头像会同步到协作室。</li>
            <li><b>用量</b>默认只算「我的工作流」；好友工作室里产生的消耗在用量页「好友工作室」里单独看，可以按好友筛选。</li>
          </ul>
        </article>
      </div>
      <div class="collab-bench-actions">
        <button type="button" class="collab-btn sm" id="cg-guide-tour">走一遍交互式引导</button>
        <button type="button" class="collab-btn sm primary" id="cg-guide-ok">${firstVisit ? '我看懂了，开始使用' : '知道了'}</button>
      </div>
    </section>`;
    document.body.appendChild(modal);
    const markSeenAndClose = () => {
      try { localStorage.setItem('collab-guide-seen-v2', '1'); } catch {}
      modal.remove();
    };
    $('#cg-guide-close', modal).onclick = markSeenAndClose;
    $('#cg-guide-ok', modal).onclick = markSeenAndClose;
    $('#cg-guide-tour', modal).onclick = () => {
      markSeenAndClose();
      if (typeof window.AgentChatOnboarding?.startCollab === 'function') {
        window.AgentChatOnboarding.startCollab();
      }
    };
    modal.onclick = (e) => { if (e.target === modal) markSeenAndClose(); };
    // 目录跳转：只在说明书内部滚动
    modal.querySelectorAll('.cg-toc a').forEach((link) => { link.onclick = (ev) => { ev.preventDefault(); modal.querySelector(link.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }; });
    modal.querySelector('.cg-v3')?.classList.toggle('is-large', window.AgentChatPrefs?.get?.('collabGuideLarge') !== false);
    ($('#cg-guide-ok', modal) || $('#cg-guide-close', modal))?.focus();
  }
  window.openCollabGuideModal = openCollabGuideModal;

  function updateBenchmarkTopbarBtn() {
    const btn = $('#collab-benchmark-btn');
    if (!btn) return;
    const r = studio.currentRoom;
    const st = studio.benchmarkState || {};
    const sameRoom = !st.roomId || (r && st.roomId === r.id);
    if (sameRoom && st.running) {
      const p = st.progress;
      const stepLabel = p && p.total ? ` ${Number(p.step) || 0}/${p.total}` : '中';
      btn.textContent = `🧪 测评${stepLabel}`;
      btn.classList.add('is-bench-running');
    } else {
      btn.textContent = '🧪 测评';
      btn.classList.remove('is-bench-running');
    }
  }

  function ensureBenchmarkPoll() {
    if (studio.benchmarkPollTimer) {
      clearInterval(studio.benchmarkPollTimer);
      studio.benchmarkPollTimer = 0;
    }
    const r = studio.currentRoom;
    if (!studio.open || !r || r.isRemote || !studio.benchmarkState?.running) return;
    const rid = r.id;
    studio.benchmarkPollTimer = setInterval(() => {
      if (!studio.currentRoom || studio.currentRoom.id !== rid || !studio.benchmarkState?.running) {
        clearInterval(studio.benchmarkPollTimer);
        studio.benchmarkPollTimer = 0;
        return;
      }
      refreshBenchmarkStatus(rid).catch(() => {});
    }, 5000);
  }

  async function refreshBenchmarkStatus(roomId) {
    if (!roomId) return null;
    const data = await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/benchmark`);
    const cur = studio.currentRoom;
    if (!cur || cur.id !== roomId) return data;
    if (data?.lastBenchmark) cur.lastBenchmark = data.lastBenchmark;
    const prevResults = studio.benchmarkState?.results || [];
    const nextResults = data?.lastBenchmark?.results || prevResults;
    const wasRunning = Boolean(studio.benchmarkState?.running);
    const nowRunning = Boolean(data?.running);
    studio.benchmarkState = {
      roomId,
      running: nowRunning,
      roomRunning: Boolean(data?.roomRunning || cur.running),
      progress: nowRunning ? (data?.progress || studio.benchmarkState?.progress || null) : null,
      error: studio.benchmarkState?.error || '',
      results: nextResults,
      at: data?.lastBenchmark?.at || studio.benchmarkState?.at || null,
      isolationLevel: (nowRunning ? data?.isolationLevel : data?.lastBenchmark?.isolationLevel)
        || data?.lastBenchmark?.isolationLevel
        || studio.benchmarkState?.isolationLevel
        || '',
      networkIsolated: nowRunning && data?.isolationLevel
        ? Boolean(data?.networkIsolated)
        : Boolean(data?.lastBenchmark?.networkIsolated),
    };
    if (!studio.benchmarkSelectedIds || (!wasRunning && !nowRunning && nextResults.length && !studio.benchmarkSelectedIds.size)) {
      studio.benchmarkSelectedIds = new Set(nextResults.map((x) => String(x.memberId)));
    } else if (wasRunning && !nowRunning && nextResults.length) {
      studio.benchmarkSelectedIds = new Set(nextResults.map((x) => String(x.memberId)));
    }
    updateBenchmarkTopbarBtn();
    ensureBenchmarkPoll();
    if (document.getElementById('collab-benchmark-modal')) {
      renderBenchmarkModalBody();
    }
    return data;
  }

  function renderBenchmarkModalBody() {
    const modal = document.getElementById('collab-benchmark-modal');
    if (!modal) return;
    const bodyEl = $('#cb-bench-body', modal);
    const applyBtn = $('#cb-bench-apply', modal);
    const startBtn = $('#cb-bench-start', modal);
    const stopBtn = $('#cb-bench-stop', modal);
    if (!bodyEl) return;

    const r = studio.currentRoom;
    const st = studio.benchmarkState || {};
    const running = Boolean(st.running);
    const roomBusy = Boolean(r?.running || st.roomRunning);
    const results = Array.isArray(st.results) ? st.results : [];
    const roleLabelMap = { candidate: '未上阵', lead: '主控', 'worker-strong': '强执行', 'worker-light': '弱执行', worker: '执行', reviewer: '审查·监工', supervisor: '审查·监工', backup: '备用' };
    studio.benchmarkCandidates ||= [];
    studio.benchmarkDraft ||= { kind: 'http-openai', apiType: 'openai', apiProfileId: '', keyMask: '', botId: '', cliId: '', name: '', model: '', baseUrl: '', apiKey: '' };
    const draft = studio.benchmarkDraft;
    const candidates = studio.benchmarkCandidates;
    const availBots = studio.harnesses?.apiBots || [];
    const availClis = (studio.harnesses?.clis || []).filter((c) => c.available && c.id !== 'custom-cli');
    const savedProfiles = Array.isArray(studio.harnesses?.apiProfiles) ? studio.harnesses.apiProfiles : [];

    if (!studio.benchmarkSelectedIds) {
      studio.benchmarkSelectedIds = new Set(results.map((x) => String(x.memberId)));
    }
    const selSet = studio.benchmarkSelectedIds;
    const selectedCount = results.filter((item) => selSet.has(String(item.memberId))).length;

    if (startBtn) {
      startBtn.hidden = running;
      startBtn.disabled = running || roomBusy;
      startBtn.textContent = roomBusy ? '⏳ 请等当前任务空闲后再测评' : (results.length ? '↻ 重新能力测评' : '▶ 开始能力测评');
    }
    if (stopBtn) {
      stopBtn.hidden = !running;
      stopBtn.disabled = !running;
    }
    if (applyBtn) {
      applyBtn.disabled = running || !results.length || selectedCount === 0;
      applyBtn.textContent = selectedCount ? `✨ 应用排班 / 勾选上阵（${selectedCount}/${results.length}）` : '✨ 按实测结果自动排班';
    }

    const p = st.progress;
    const total = Number(p?.total) || 0;
    const step = Number(p?.step) || 0;
    const pct = total > 0 ? Math.min(100, Math.round(step / total * 100)) : 0;
    const packVersion = r?.lastBenchmark?.packVersion || results.find((row) => row.packVersion)?.packVersion;
    const isolationSource = st.isolationLevel
      ? st
      : (r?.lastBenchmark?.isolationLevel ? r.lastBenchmark : results.find((row) => row.isolationLevel));
    const isolationLevel = isolationSource?.isolationLevel || '';
    const networkIsolated = isolationLevel === 'os-net-isolated' && isolationSource?.networkIsolated === true;
    const isolationBadge = !isolationLevel
      ? ''
      : (networkIsolated
        ? '🛡️ OS 级断网隔离（os-net-isolated）'
        : '🔒 仅文件与环境隔离 · 未断网（fs-env-only）');
    const lastTiers = r?.lastBenchmark?.tiers;
    const proOnly = lastTiers?.length === 1 && lastTiers[0] === 'pro';
    const hasProScores = results.some((row) => row.scores?.pro);
    const tierChoice = studio.benchmarkTierChoice || 'base';
    const taskChips = (tasks = {}) => {
      const labels = {
        T1_slug: 'T1 简',
        T2_hard_scheduler: 'T2 难',
        T2_ledger: 'T2 难',
        T3_hardcore_txkv: 'T3 硬核',
        T3_review: 'T4 审',
        T4_review: 'T4 审',
        T5_arch_rigor: 'T5 严谨',
        T2_pro_scheduler: 'T2 加难',
        T3_pro_txkv: 'T3 加难',
        T4_pro_repro: 'T4 加难',
      };
      return Object.entries(tasks || {}).map(([id, item]) => {
        if (!item) return '';
        const cls = item.passed ? 'is-pass' : 'is-fail';
        const sec = ((Number(item.durationMs) || 0) / 1000).toFixed(1);
        return `<span class="collab-bench-badge ${cls}" title="${esc(item.detail || '')}">${esc(Object.hasOwn(labels, id) ? labels[id] : id)} ${item.passed ? '✓' : '✗'} ${sec}s</span>`;
      }).join(' ');
    };

    const fmtAt = st.at ? new Date(st.at).toLocaleString() : '';

    bodyEl.innerHTML = `
      <div class="collab-guide-card">
        <label for="cb-bench-tier"><b>测评档位</b></label>
        <select id="cb-bench-tier" ${running || roomBusy ? 'disabled' : ''}>
          <option value="base" ${tierChoice === 'base' ? 'selected' : ''}>基础档</option>
          <option value="pro" ${tierChoice === 'pro' ? 'selected' : ''}>加难档</option>
          <option value="base,pro" ${tierChoice === 'base,pro' ? 'selected' : ''}>基础档与加难档</option>
        </select>
      </div>
      <div class="collab-bench-cost-warn" role="alert">
        <b>⚠️ 高消耗</b>　测评使用 <code>high</code> 思考强度，可能耗费较多时间和 Token。运行中可点击「停止测评」。
      </div>
      <div class="collab-bench-add-box">
        <div class="collab-bench-add-head">
          <span><b>➕ 添加待测新模型</b>（不局限于当前已部署成员，新手可直接添加测分并勾选一键上阵）</span>
        </div>
        <div class="collab-bench-add-form">
          <select id="cb-cand-kind" ${running ? 'disabled' : ''}>
            <option value="http-openai" ${draft.kind === 'http-openai' ? 'selected' : ''}>自定义 OpenAI API</option>
            <option value="apibot" ${draft.kind === 'apibot' ? 'selected' : ''}>已有 API Bot</option>
            <option value="cli" ${draft.kind === 'cli' ? 'selected' : ''}>本机 CLI</option>
          </select>
          ${draft.kind === 'apibot' ? `
            <select id="cb-cand-bot" ${running ? 'disabled' : ''}>
              <option value="">-- 选择 API Bot --</option>
              ${availBots.map((b) => `<option value="${esc(b.id)}" ${draft.botId === b.id ? 'selected' : ''}>${esc(b.name)}${b.model ? ` (${esc(b.model)})` : ''}</option>`).join('')}
            </select>
            <input type="text" id="cb-cand-name" placeholder="测试别名（可选）" value="${esc(draft.name)}" ${running ? 'disabled' : ''}>
          ` : (draft.kind === 'cli' ? `
            <select id="cb-cand-cli" ${running ? 'disabled' : ''}>
              <option value="">-- 选择本机 CLI --</option>
              ${availClis.map((c) => `<option value="${esc(c.id)}" ${draft.cliId === c.id ? 'selected' : ''}>${esc(c.name)}${c.defaultModel ? ` (${esc(c.defaultModel)})` : ''}</option>`).join('')}
            </select>
            <input type="text" id="cb-cand-model" placeholder="模型 ID（留空用 CLI 默认）" value="${esc(draft.model)}" ${running ? 'disabled' : ''}>
            <input type="text" id="cb-cand-name" placeholder="测试别名（可选）" value="${esc(draft.name)}" ${running ? 'disabled' : ''}>
          ` : `
            ${savedProfiles.length ? `
              <select id="cb-cand-profile" ${running ? 'disabled' : ''}>
                <option value="">✨ 复用已保存 API 渠道（可选）...</option>
                ${savedProfiles.map((p) => `<option value="${esc(p.id)}" ${draft.apiProfileId === p.id ? 'selected' : ''}>${esc(p.label || p.baseUrl)} · ${esc(p.lastModel || p.baseUrl)} (${esc(p.keyMask || (p.hasApiKey ? '已保存Key' : '无Key'))})</option>`).join('')}
              </select>
            ` : ''}
            <select id="cb-cand-apitype" ${running ? 'disabled' : ''}>
              <option value="openai" ${draft.apiType !== 'anthropic' ? 'selected' : ''}>OpenAI 兼容</option>
              <option value="anthropic" ${draft.apiType === 'anthropic' ? 'selected' : ''}>Anthropic (Claude)</option>
            </select>
            <input type="text" id="cb-cand-name" placeholder="别名（如 新模型-Pro）" value="${esc(draft.name)}" ${running ? 'disabled' : ''}>
            <input type="text" id="cb-cand-url" placeholder="Base URL（如 https://api.openai.com/v1）" value="${esc(draft.baseUrl)}" ${running ? 'disabled' : ''}>
            <input type="password" id="cb-cand-key" placeholder="${draft.apiProfileId ? `已复用 ${esc(draft.keyMask || '已保存密钥')}（留空沿用）` : 'API Key'}" value="${esc(draft.apiKey)}" ${running ? 'disabled' : ''}>
            <input type="text" id="cb-cand-model" placeholder="Model ID" value="${esc(draft.model)}" ${running ? 'disabled' : ''}>
          `)}
          <button type="button" class="collab-btn sm" id="cb-cand-add-btn" ${running ? 'disabled' : ''}>＋ 加入待测名单</button>
        </div>
        ${candidates.length ? `
          <div class="collab-bench-cand-list">
            ${candidates.map((c, idx) => `
              <span class="collab-bench-cand-chip">
                <span>🆕 ${esc(c.name)}${c.model ? ` · <code>${esc(c.model)}</code>` : ''}</span>
                ${running ? '' : `<button type="button" class="cb-cand-del" data-idx="${idx}" title="移除">×</button>`}
              </span>
            `).join('')}
          </div>
        ` : ''}
      </div>
      ${roomBusy && !running ? `
        <div class="collab-bench-bg-hint is-busy">⏳ 当前任务区正在执行协作任务，须等待房间空闲后才能启动模型测评，避免抢占同一模型并发或干扰工作区。</div>
      ` : ''}
      ${running ? `
        <div class="collab-bench-bg-hint">🧪 模型测评已在服务端<b>后台自动运行</b>（高难度 + high 思考，多成员通常需数分钟至十几分钟${isolationBadge ? ` · 当前隔离等级：${esc(isolationBadge)}` : ''}）：你可以放心关闭此弹窗、切去别的房间/聊天或把手机切到后台，完全不会打断；跑完后回来点顶部「🧪 测评」即可查看成绩并排班。</div>
        <div class="collab-bench-progress">
          <div class="collab-bench-progress-head">
            <span>正在测试：<b>${esc(p?.memberName || '准备中')}</b> · ${esc(p?.taskTitle || p?.taskId || '初始化')}</span>
            <span>${total > 0 ? `${step}/${total} (${pct}%)` : '等待题量确认'}</span>
          </div>
          <div class="collab-bench-bar"><div class="collab-bench-bar-fill" style="width:${pct}%"></div></div>
        </div>
      ` : ''}
      ${st.error ? `<div class="collab-modal-err">${esc(st.error)}</div>` : ''}
      ${results.length ? `
        <div class="collab-bench-meta">${fmtAt ? `上次测评时间：${esc(fmtAt)} · ` : ''}${packVersion ? `题包版本 ${esc(packVersion)} · ` : ''}${isolationBadge ? `隔离等级：${esc(isolationBadge)} · ` : ''}共 ${results.length} 位待选/成员（勾选后点底部「应用排班 / 勾选上阵」）</div>
        <div class="collab-bench-table-wrap">
          <table class="collab-bench-table">
            <thead>
              <tr>
                <th style="width:30px;"><input type="checkbox" id="cb-bench-all" ${selectedCount === results.length ? 'checked' : ''} title="全选 / 全不选"></th>
                <th>成员 / 模型</th>
                <th>题目明细</th>
                <th>通过率</th>
                ${proOnly ? '' : '<th>基础评分</th>'}
                ${hasProScores ? '<th>加难分</th>' : ''}
                <th>平均耗时</th>
                <th>Token</th>
                <th>岗位对比（原 → 推荐）</th>
              </tr>
            </thead>
            <tbody>
              ${results.map((rowItem) => {
                const mid = String(rowItem.memberId || '');
                const checked = selSet.has(mid);
                const isCand = Boolean(rowItem.isCandidate || rowItem.currentRole === 'candidate');
                const curLabel = isCand ? '未上阵' : (roleLabelMap[rowItem.currentRole] || rowItem.currentRole || '执行');
                const recLabel = roleLabelMap[rowItem.recommendedRole] || rowItem.recommendedRole || '执行';
                const changed = isCand || rowItem.currentRole !== rowItem.recommendedRole;
                const sc = rowItem.scores || null;
                const grade = String(sc?.grade || 'B');
                const maxC = Number(sc?.max?.completion) || 50;
                const maxR = Number(sc?.max?.rigor) || 45;
                const maxS = Number(sc?.max?.speed) || 5;
                const scoreHtml = sc
                  ? `<div class="collab-bench-score-head"><span class="collab-bench-score-grade is-grade-${esc(grade.toLowerCase())}">${esc(grade)}</span> <b>${Number(sc.total) || 0}</b><span class="collab-bench-score-cap">/100</span></div><div class="collab-bench-score-dims">编码 ${Number(sc.completion) || 0}/${maxC} · 严谨 ${Number(sc.rigor) || 0}/${maxR} · 速度 ${Number(sc.speed) || 0}/${maxS}</div>`
                  : '<span class="collab-bench-sub">-</span>';
                return `
                <tr>
                  <td><input type="checkbox" class="cb-bench-sel" data-member-id="${esc(mid)}" ${checked ? 'checked' : ''}></td>
                  <td>
                    <div class="collab-bench-name">${esc(rowItem.memberName || mid)}${isCand ? ' <span class="collab-bench-cand-tag">🆕 新候选</span>' : ''}</div>
                    <div class="collab-bench-sub">${esc(rowItem.model || rowItem.kind || '')}</div>
                  </td>
                  <td><div class="collab-bench-chips">${taskChips(rowItem.tasks)}</div></td>
                  <td><b>${Number(rowItem.passedCount) || 0}/${Number(rowItem.totalCount ?? Object.keys(rowItem.tasks || {}).length) || 0}</b></td>
                  ${proOnly ? '' : `<td>${scoreHtml}</td>`}
                  ${hasProScores ? `<td>${sc?.pro?.maxScore > 0 ? `<b>${Number(sc.pro.score)}/${Number(sc.pro.maxScore)}</b>` : '—'}</td>` : ''}
                  <td>${((Number(rowItem.avgMs) || 0) / 1000).toFixed(1)}s</td>
                  <td>${Number(rowItem.totalTokens) ? Number(rowItem.totalTokens).toLocaleString() : '-'}</td>
                  <td>
                    <div class="collab-bench-role-cmp">
                      <span class="collab-roster-role ${roleBadgeClass(rowItem.currentRole)}">${esc(curLabel)}</span>
                      <span class="collab-bench-arrow">→</span>
                      <span class="collab-roster-role ${roleBadgeClass(rowItem.recommendedRole)}${changed ? ' is-changed' : ''}">${esc(recLabel)}</span>
                    </div>
                    <div class="collab-bench-sub">${esc(rowItem.reason || '')}</div>
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      ` : (!running ? '<div class="collab-bench-empty">暂无测评记录。可直接点击下方「开始能力测评」（或先在上方添加新模型一起测试），测完后勾选推荐角色一键上阵。</div>' : '')}
    `;

    const tierSelect = $('#cb-bench-tier', bodyEl);
    if (tierSelect) tierSelect.onchange = () => { studio.benchmarkTierChoice = tierSelect.value; };

    const bindInputDraft = (id, field) => {
      const el = $(id, bodyEl);
      if (el) el.oninput = () => { draft[field] = el.value; };
    };
    const kindSel = $('#cb-cand-kind', bodyEl);
    if (kindSel) {
      kindSel.onchange = () => {
        draft.kind = kindSel.value;
        draft.name = '';
        draft.model = '';
        renderBenchmarkModalBody();
      };
    }
    const botSel = $('#cb-cand-bot', bodyEl);
    if (botSel) botSel.onchange = () => { draft.botId = botSel.value; };
    const cliSel = $('#cb-cand-cli', bodyEl);
    if (cliSel) cliSel.onchange = () => { draft.cliId = cliSel.value; };
    const profSel = $('#cb-cand-profile', bodyEl);
    if (profSel) {
      profSel.onchange = () => {
        const p = savedProfiles.find((x) => x.id === profSel.value);
        if (!p) {
          draft.apiProfileId = '';
          draft.keyMask = '';
          renderBenchmarkModalBody();
          return;
        }
        draft.apiProfileId = p.id;
        draft.keyMask = p.keyMask || '';
        draft.apiType = p.apiType === 'anthropic' ? 'anthropic' : 'openai';
        draft.baseUrl = p.baseUrl || '';
        draft.apiKey = '';
        if (!String(draft.model || '').trim() && p.lastModel) draft.model = p.lastModel;
        if (!String(draft.name || '').trim()) draft.name = p.lastModel || p.label || '';
        renderBenchmarkModalBody();
      };
    }
    const apiTypeSel = $('#cb-cand-apitype', bodyEl);
    if (apiTypeSel) apiTypeSel.onchange = () => { draft.apiType = apiTypeSel.value === 'anthropic' ? 'anthropic' : 'openai'; };
    bindInputDraft('#cb-cand-name', 'name');
    bindInputDraft('#cb-cand-url', 'baseUrl');
    bindInputDraft('#cb-cand-key', 'apiKey');
    const candKeyEl = $('#cb-cand-key', bodyEl);
    if (candKeyEl) {
      candKeyEl.addEventListener('input', () => {
        if (candKeyEl.value.trim()) {
          draft.apiProfileId = '';
          draft.keyMask = '';
        }
      });
    }
    bindInputDraft('#cb-cand-model', 'model');

    const addCandBtn = $('#cb-cand-add-btn', bodyEl);
    if (addCandBtn) {
      addCandBtn.onclick = () => {
        if ((studio.benchmarkCandidates || []).length >= 10) {
          showToast('单次测评最多额外添加 10 个待测新模型', 'warn');
          return;
        }
        let item = null;
        if (draft.kind === 'apibot') {
          const bot = availBots.find((b) => b.id === draft.botId);
          if (!bot) return showToast('请先选择一个 API Bot', 'warn');
          item = {
            id: `cand_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'apibot',
            botId: bot.id,
            model: bot.model || '',
            name: (draft.name || '').trim() || bot.name,
          };
        } else if (draft.kind === 'cli') {
          const cli = availClis.find((c) => c.id === draft.cliId);
          if (!cli) return showToast('请先选择一个本机 CLI', 'warn');
          const mId = (draft.model || '').trim() || cli.defaultModel || '';
          item = {
            id: `cand_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: cli.id,
            model: mId,
            name: (draft.name || '').trim() || `${cli.name}${mId ? ' · ' + mId : ''}`,
          };
        } else {
          const url = (draft.baseUrl || '').trim();
          const model = (draft.model || '').trim();
          if (!url || !model) return showToast('请填写自定义 API 的 Base URL 和 Model ID', 'warn');
          item = {
            id: `cand_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'http-openai',
            apiType: draft.apiType === 'anthropic' ? 'anthropic' : 'openai',
            baseUrl: url,
            apiKey: (draft.apiKey || '').trim(),
            apiProfileId: (draft.apiProfileId || '').trim(),
            keyMask: (draft.keyMask || '').trim(),
            hasApiKey: Boolean((draft.apiKey || '').trim() || (draft.apiProfileId && draft.keyMask)),
            model,
            name: (draft.name || '').trim() || model,
          };
        }
        studio.benchmarkCandidates.push(item);
        draft.name = '';
        draft.model = '';
        draft.apiKey = '';
        draft.apiProfileId = '';
        draft.keyMask = '';
        renderBenchmarkModalBody();
      };
    }
    bodyEl.querySelectorAll('.cb-cand-del').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.idx);
        if (Number.isFinite(idx) && idx >= 0) {
          studio.benchmarkCandidates.splice(idx, 1);
          renderBenchmarkModalBody();
        }
      };
    });

    const allCb = $('#cb-bench-all', bodyEl);
    if (allCb) {
      allCb.onchange = () => {
        if (allCb.checked) studio.benchmarkSelectedIds = new Set(results.map((x) => String(x.memberId)));
        else studio.benchmarkSelectedIds = new Set();
        renderBenchmarkModalBody();
      };
    }
    bodyEl.querySelectorAll('.cb-bench-sel').forEach((cb) => {
      cb.onchange = () => {
        const id = cb.dataset.memberId;
        if (!id) return;
        if (!studio.benchmarkSelectedIds) studio.benchmarkSelectedIds = new Set();
        if (cb.checked) studio.benchmarkSelectedIds.add(id);
        else studio.benchmarkSelectedIds.delete(id);
        renderBenchmarkModalBody();
      };
    });
  }

  async function openBenchmarkModal() {
    const r = studio.currentRoom;
    if (!r || r.isRemote) {
      showToast('请先进入本地协作室后再使用模型测评', 'warn');
      return;
    }
    document.getElementById('collab-benchmark-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'collab-benchmark-modal';
    modal.className = 'collab-memory-backdrop';
    modal.innerHTML = `<section class="collab-memory-panel collab-bench-panel" role="dialog" aria-modal="true" aria-label="模型测评与自动排班">
      <header class="cm-header">
        <div>
          <h2>🧪 模型测评与自动排班</h2>
          <p class="cm-intro">选择档位后在后台测评，完成后可查看成绩并应用排班。</p>
        </div>
        <button type="button" class="collab-btn sm" id="cb-bench-close">✕ 关闭</button>
      </header>
      <div class="cm-body" id="cb-bench-body">
        <div class="collab-bench-empty">正在读取当前房间测评记录...</div>
      </div>
      <footer class="collab-bench-actions">
        <button type="button" class="collab-btn" id="cb-bench-start">▶ 开始能力测评</button>
        <button type="button" class="collab-btn danger" id="cb-bench-stop" hidden>⏹ 停止测评</button>
        <button type="button" class="collab-btn primary" id="cb-bench-apply" disabled>✨ 按实测结果自动排班</button>
      </footer>
    </section>`;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    $('#cb-bench-close', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };

    const initResults = r.lastBenchmark?.results || [];
    const sameRoom = studio.benchmarkState?.roomId === r.id;
    studio.benchmarkState = {
      roomId: r.id,
      running: Boolean(sameRoom && studio.benchmarkState?.running),
      roomRunning: Boolean(r.running),
      progress: sameRoom ? studio.benchmarkState?.progress : null,
      error: '',
      results: initResults,
      at: r.lastBenchmark?.at || null,
      isolationLevel: (sameRoom && studio.benchmarkState?.isolationLevel) || r.lastBenchmark?.isolationLevel || '',
      networkIsolated: sameRoom && studio.benchmarkState?.isolationLevel
        ? Boolean(studio.benchmarkState?.networkIsolated)
        : Boolean(r.lastBenchmark?.networkIsolated),
    };
    if (!sameRoom || !studio.benchmarkSelectedIds?.size) {
      studio.benchmarkSelectedIds = new Set(initResults.map((x) => String(x.memberId)));
    }
    renderBenchmarkModalBody();

    try {
      await refreshBenchmarkStatus(r.id);
    } catch (err) {
      studio.benchmarkState.error = '读取测评状态失败：' + err.message;
      renderBenchmarkModalBody();
    }

    $('#cb-bench-start', modal).onclick = async () => {
      const extraMembers = Array.isArray(studio.benchmarkCandidates) ? studio.benchmarkCandidates : [];
      const tiers = (studio.benchmarkTierChoice || 'base').split(',');
      const startingState = {
        ...studio.benchmarkState,
        roomId: r.id,
        running: true,
        error: '',
        progress: null,
      };
      studio.benchmarkState = startingState;
      updateBenchmarkTopbarBtn();
      renderBenchmarkModalBody();
      try {
        const started = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/benchmark-start`, {
          method: 'POST',
          body: JSON.stringify({ extraMembers, tiers }),
        });
        if (studio.currentRoom?.id === r.id && studio.benchmarkState === startingState && startingState.running) {
          startingState.progress = started?.progress || null;
          startingState.isolationLevel = started?.isolationLevel || '';
          startingState.networkIsolated = Boolean(started?.networkIsolated);
          updateBenchmarkTopbarBtn();
          ensureBenchmarkPoll();
          renderBenchmarkModalBody();
        }
        showToast('🧪 测评已在后台开始运行，可随时关闭弹窗或切手机后台等待完成', 'ok', 5000);
      } catch (err) {
        if (studio.currentRoom?.id !== r.id || studio.benchmarkState !== startingState) return;
        startingState.running = false;
        startingState.error = err.message || '启动测评失败';
        updateBenchmarkTopbarBtn();
        ensureBenchmarkPoll();
        renderBenchmarkModalBody();
      }
    };

    $('#cb-bench-stop', modal).onclick = async () => {
      const sBtn = $('#cb-bench-stop', modal);
      if (sBtn) sBtn.disabled = true;
      try {
        await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/benchmark-stop`, { method: 'POST', body: '{}' });
        studio.benchmarkState.running = false;
        updateBenchmarkTopbarBtn();
        ensureBenchmarkPoll();
        renderBenchmarkModalBody();
      } catch (err) {
        studio.benchmarkState.error = '停止测评失败：' + err.message;
        renderBenchmarkModalBody();
      }
    };

    $('#cb-bench-apply', modal).onclick = async () => {
      const applyBtn = $('#cb-bench-apply', modal);
      if (applyBtn) { applyBtn.disabled = true; applyBtn.textContent = '应用中...'; }
      try {
        const selectedMemberIds = [...(studio.benchmarkSelectedIds || new Set())];
        const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/benchmark-apply`, {
          method: 'POST',
          body: JSON.stringify({ selectedMemberIds }),
        });
        const selSetAfter = new Set(selectedMemberIds.map(String));
        if (Array.isArray(studio.benchmarkCandidates)) {
          studio.benchmarkCandidates = studio.benchmarkCandidates.filter((c) => !selSetAfter.has(String(c.id)));
        }
        if (res?.room) {
          studio.currentRoom = res.room;
          const idx = studio.rooms.findIndex((x) => x.id === res.room.id);
          if (idx >= 0) studio.rooms[idx] = res.room;
          renderRoomHeader();
          renderRosterBar();
          renderInspectorBody();
          renderRoomsList();
        }
        const promotedCount = Number(res?.promotedCount) || 0;
        showToast(
          promotedCount > 0
            ? `✨ 已应用 ${res?.appliedCount ?? selectedMemberIds.length} 项排班，其中 ${promotedCount} 位新模型已直接上阵入队`
            : `✨ 已为勾选的 ${res?.appliedCount ?? selectedMemberIds.length} 位成员更新岗位与优先级`,
          'ok',
          4600,
        );
        close();
      } catch (err) {
        studio.benchmarkState.error = '应用排班失败：' + err.message;
        renderBenchmarkModalBody();
      }
    };
  }

  function renderRoomHeader() {
    const r = studio.currentRoom;
    syncCoPermissionUi();
    const titleEl = $('#collab-room-title');
    const modeEl = $('#collab-mode-select');
    const permEl = $('#collab-perm-select');
    const countEl = $('#collab-members-count');
    const autoUpdateCheckbox = $('#collab-auto-update-ui');
    const autoUpdateStatus = $('#collab-auto-update-status');
    const cwdPill = $('#collab-cwd-pill');
    const hostBadge = $('#collab-host-badge');
    const inviteBtn = $('#collab-invite-btn');
    const comfyBtn = $('#collab-comfy-btn');
    const benchBtn = $('#collab-benchmark-btn');
    const moreBtn = $('#collab-topbar-more');
    const settingsEl = $('#collab-topbar-settings');
    const sandboxBanner = $('#collab-sandbox-banner');
    const quotaPill = $('#collab-quota-pill');
    const memPill = $('#collab-memory-pill');
    const attachBtn = $('#collab-attach-btn');
    const wsFilesBtn = $('#collab-ws-files-btn');
    syncEngineAvailabilityUi();

    if ((studio.viewMode === 'group-dashboard' || studio.viewMode === 'group-discussion') && studio.activeGroup) {
      const isDiscMode = studio.viewMode === 'group-discussion';
      if (titleEl) titleEl.textContent = isDiscMode ? `💬 ${studio.activeGroup.name} · 议事讨论室` : `🧩 ${studio.activeGroup.name}`;
      if (hostBadge) {
        hostBadge.hidden = false;
        hostBadge.className = 'collab-host-badge';
        hostBadge.textContent = `${isDiscMode ? '多视角镜像讨论台' : '协作组总看板'} · ${(studio.activeGroup.workflows || []).length} 条工作流`;
      }
      if (cwdPill) cwdPill.hidden = true;
      if (wsFilesBtn) wsFilesBtn.hidden = true;
      if (inviteBtn) inviteBtn.hidden = true;
      if (comfyBtn) comfyBtn.hidden = true;
      if (benchBtn) benchBtn.hidden = true;
      $('#workspace-collab')?.classList.remove('is-comfy-room');
      const comfyTabEl = $('#collab-tab-comfy');
      if (comfyTabEl) comfyTabEl.hidden = true;
      if (moreBtn) moreBtn.hidden = true;
      if (settingsEl) settingsEl.hidden = true;
      if (sandboxBanner) sandboxBanner.hidden = true;
      return;
    }

    if (cwdPill) cwdPill.hidden = false;
    if (!r) {
      if (titleEl) titleEl.textContent = '协作室';
      if (hostBadge) hostBadge.hidden = true;
      if (wsFilesBtn) wsFilesBtn.hidden = true;
      if (inviteBtn) inviteBtn.hidden = true;
      if (comfyBtn) comfyBtn.hidden = true;
      if (benchBtn) benchBtn.hidden = true;
      $('#workspace-collab')?.classList.remove('is-comfy-room');
      const comfyTabEl = $('#collab-tab-comfy');
      if (comfyTabEl) comfyTabEl.hidden = true;
      if (moreBtn) moreBtn.hidden = !studio.activeEngine;
      if (settingsEl) settingsEl.hidden = true;
      if (quotaPill) quotaPill.hidden = !studio.activeEngine;
      if (memPill) memPill.hidden = !studio.activeEngine;
      if (attachBtn) attachBtn.hidden = !studio.activeEngine;
      if (sandboxBanner) sandboxBanner.hidden = true;
      if (autoUpdateCheckbox) autoUpdateCheckbox.checked = false;
      if (autoUpdateStatus) autoUpdateStatus.textContent = '';
      syncPermissionUi('workspace', { disabled: !studio.activeEngine });
      if (countEl) countEl.textContent = '0';
      if (cwdPill) {
        cwdPill.hidden = !studio.activeEngine;
        cwdPill.classList.remove('is-bound');
        cwdPill.textContent = '未绑目录';
        cwdPill.title = '绑定本地工作目录，CLI 与 OpenAI 接口成员即可直接读写代码';
      }
      renderDeliverablePill();
      return;
    }

    const isCo = isCoCommanderView(r);
    const isRemoteOwner = isRemoteOwnerView(r);
    const isRemote = Boolean(r.isRemote);
    const isRestrictedRemote = isCo || isRemote;
    const hostOnline = isRemote ? Boolean(studio.remoteRoomMeta?.hostOnline) : true;
    const canReadWs = canViewerReadWorkspace(r);
    const canUploadWs = canViewerUploadWorkspace(r);
    const hasWsAccess = canReadWs || canUploadWs;
    const pMode = normalizePermMode(r.permissionMode);
    if (wsFilesBtn) wsFilesBtn.hidden = !hasWsAccess;
    if (hostBadge) {
      const coCount = (r.collaborators || []).length;
      if (isRemoteOwner) {
        hostBadge.hidden = false;
        hostBadge.className = `collab-host-badge ${hostOnline ? 'is-online' : 'is-offline'}`;
        hostBadge.textContent = `📱 机主远程指挥 · ${hostOnline ? '执行机在线' : '执行机离线'}`;
      } else if (isCo || isRemote || coCount > 0) {
        hostBadge.hidden = false;
        hostBadge.className = `collab-host-badge ${hostOnline ? 'is-online' : 'is-offline'}`;
        hostBadge.textContent = isRemote
          ? `🖥️ 机主：${studio.remoteRoomMeta?.hostName || r.hostUserId || '好友'} · ${hostOnline ? '在线' : '执行机离线'}`
          : (isCo ? '🛡️ 副指挥视图' : `👥 副指挥 ${coCount} 人`);
      } else {
        hostBadge.hidden = true;
      }
    }
    const wsEl = $('#workspace-collab');
    const creative = Boolean(r && r.comfyStudioEnabled === true && !isRestrictedRemote);
    wsEl?.classList.toggle('is-comfy-room', creative);
    const comfyTabBtn = $('#collab-tab-comfy');
    if (comfyTabBtn) comfyTabBtn.hidden = !creative;
    if (inviteBtn) inviteBtn.hidden = isRestrictedRemote;
    if (comfyBtn) {
      const toolBox = $('#cb-toolbox');
      if (creative) {
        $('#cb-tool-toggle')?.before(comfyBtn);
      } else if (toolBox && !toolBox.contains(comfyBtn)) {
        toolBox.prepend(comfyBtn);
      }
      let hwMonBtn = $('#cb-hw-mon-btn');
      if (!hwMonBtn && $('#cb-tool-toggle')) {
        hwMonBtn = document.createElement('button');
        hwMonBtn.type = 'button';
        hwMonBtn.id = 'cb-hw-mon-btn';
        hwMonBtn.className = 'collab-btn sm';
        hwMonBtn.style.whiteSpace = 'nowrap';
        hwMonBtn.style.flexShrink = '0';
        hwMonBtn.textContent = '⚡ 硬件监控';
        hwMonBtn.title = '实时查看本机 GPU 温度、显存、功耗与 CPU/内存状态';
        hwMonBtn.onclick = (e) => {
          e.stopPropagation();
          window.AgentChatComfyStudio?.openHardwareMonitor?.(hwMonBtn);
        };
      }
      if (hwMonBtn) {
        const canShowHw = !isRestrictedRemote && Boolean(window.AgentChatComfyStudio && (window.AgentChatDesktop || creative));
        hwMonBtn.hidden = !canShowHw;
        if (canShowHw) {
          if (toolBox && wsEl?.dataset.collabUi!=='pro' && !creative) toolBox.append(hwMonBtn);
          else if (creative && comfyBtn.parentElement) comfyBtn.before(hwMonBtn);
          else $('#cb-tool-toggle')?.before(hwMonBtn);
        }
      }
      comfyBtn.hidden = isRestrictedRemote;
      if (creative) {
        comfyBtn.classList.add('primary', 'is-creative-jump');
        comfyBtn.textContent = '🎨 回创作台';
        comfyBtn.title = '跳回 ComfyUI 创作台查看完整节点连线图与本地生图/视频参数';
      } else {
        comfyBtn.classList.remove('is-creative-jump');
        comfyBtn.classList.toggle('primary', r.comfyStudioEnabled === true);
        comfyBtn.textContent = r.comfyStudioEnabled === true ? '🎨 创作工作流 (已开)' : '🎨 创作工作流';
        comfyBtn.title = '开启 ComfyUI 创作工具或绑定创作工作流';
      }
    }
    if (benchBtn) benchBtn.hidden = isRestrictedRemote || creative;
    updateBenchmarkTopbarBtn();
    if (!isRestrictedRemote && r.id && studio.benchmarkSyncedRoomId !== r.id) {
      studio.benchmarkSyncedRoomId = r.id;
      refreshBenchmarkStatus(r.id).catch(() => {});
    }
    if (moreBtn) moreBtn.hidden = isRestrictedRemote;
    if (settingsEl && isRestrictedRemote) settingsEl.hidden = true;
    if (quotaPill) quotaPill.hidden = isRestrictedRemote;
    if (memPill) memPill.hidden = isRestrictedRemote;
    if (attachBtn) attachBtn.hidden = !r || isCoCommanderPaused(r);
    if (cwdPill) {
      cwdPill.disabled = isRestrictedRemote;
      if (isRestrictedRemote) cwdPill.style.pointerEvents = 'none';
      else cwdPill.style.pointerEvents = '';
    }
    if (sandboxBanner) {
      if (isRemote && !hostOnline) {
        sandboxBanner.hidden = false;
        sandboxBanner.innerHTML = isRemoteOwner
          ? '⚠️ <b>你的桌面执行机当前离线</b>（超过 2 分钟未收到心跳），新发送的指令会暂存云端待办队列，待电脑上线后自动执行。'
          : '⚠️ <b>执行机当前离线</b>（超过 2 分钟未收到机主心跳），你新发送的指令会暂存待办队列，待机主上线后自动续跑。';
      } else if (isRemoteOwner) {
        sandboxBanner.hidden = false;
        let bannerFolded = true;
        try { bannerFolded = localStorage.getItem('agentchat.collab.remoteBannerFold') !== '0'; } catch {}
        const curPermLabel = coPermissionLabels.get(pMode) || pMode;
        const permBtns = [
          ['readonly', '🛡️ 仅查看'],
          ['plan', '📋 规划审阅'],
          ['workspace', '📝 工作区内'],
          ['full', '🔓 完全权限'],
        ].map(([pm, lbl]) => `<button type="button" class="collab-perm-opt${pMode === pm ? ' is-active' : ''}${pMode === 'plan' && pm === 'plan' ? ' is-plan' : ''}${pMode === 'full' && pm === 'full' ? ' is-full' : ''}" data-remote-set-perm="${pm}" ${r.running ? 'disabled title="运行中不可切换权限"' : ''}>${lbl}</button>`).join('');
        sandboxBanner.classList.toggle('is-folded', bannerFolded);
        sandboxBanner.innerHTML = bannerFolded
          ? `
            <div class="collab-banner-flex" style="align-items:center;justify-content:space-between;gap:8px;">
              <span style="font-size:12px;">📱 <b>机主远程指挥</b> · ${esc(curPermLabel)}</span>
              <span class="collab-banner-actions" style="display:inline-flex;gap:6px;align-items:center;">
                ${hasWsAccess ? '<button type="button" class="collab-btn sm" id="collab-banner-ws-btn">📁 工作区</button>' : ''}
                <button type="button" class="collab-btn sm" id="collab-banner-fold-btn">展开 ▾</button>
              </span>
            </div>
          `
          : `
            <div class="collab-banner-flex">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;">
                <span>📱 <b>机主远程指挥模式</b>：你正遥控自己的执行机，拥有完整指挥控制、待办插队与工作区读写/上传权限。</span>
                <button type="button" class="collab-btn sm" id="collab-banner-fold-btn" style="flex-shrink:0;">收起 ▴</button>
              </div>
              <span class="collab-banner-actions">
                <span class="collab-perm-seg">${permBtns}</span>
                ${hasWsAccess ? '<button type="button" class="collab-btn sm primary" id="collab-banner-ws-btn">📁 工作区文件</button>' : ''}
              </span>
            </div>
          `;
        const foldBtn = $('#collab-banner-fold-btn', sandboxBanner);
        if (foldBtn) {
          foldBtn.onclick = () => {
            try { localStorage.setItem('agentchat.collab.remoteBannerFold', bannerFolded ? '0' : '1'); } catch {}
            renderRoomHeader();
          };
        }
        sandboxBanner.querySelectorAll('[data-remote-set-perm]').forEach((btn) => {
          btn.onclick = async () => {
            const nextPerm = btn.dataset.remoteSetPerm;
            if (!nextPerm || nextPerm === r.permissionMode) return;
            btn.disabled = true;
            try {
              const out = await window.__collabSendRoomControl(r, 'set-permission', { permissionMode: nextPerm });
              r.permissionMode = out?.permissionMode || nextPerm;
              renderRoomHeader();
              showToast(`已切换房间执行权限：${coPermissionLabels.get(r.permissionMode) || r.permissionMode}`, 'ok');
            } catch (err) {
              btn.disabled = false;
              showToast('切换权限失败：' + err.message, 'error', 4200);
            }
          };
        });
        const wsBannerBtn = $('#collab-banner-ws-btn', sandboxBanner);
        if (wsBannerBtn) wsBannerBtn.onclick = () => openWorkspaceFilesModal();
      } else if (isCo) {
        sandboxBanner.hidden = false;
        let bannerFolded = true;
        try { bannerFolded = localStorage.getItem('agentchat.collab.remoteBannerFold') !== '0'; } catch {}
        const effPerm = getEffectiveViewerPermission(r);
        const effLabel = coPermissionLabels.get(effPerm) || '工作区内';
        const capsText = [
          canReadWs ? '可浏览读取工作区' : '',
          canUploadWs ? '可上传文件到工作区' : '',
        ].filter(Boolean).join(' · ') || '工作区文件只读/上传未授权';
        const pausedNote = isCoCommanderPaused(r) ? '（⏸ 当前已被机主暂停操作）' : '';
        sandboxBanner.classList.toggle('is-folded', bannerFolded);
        sandboxBanner.innerHTML = bannerFolded
          ? `
            <div class="collab-banner-flex" style="align-items:center;justify-content:space-between;gap:8px;">
              <span style="font-size:12px;">🛡️ <b>副指挥协同</b>${esc(pausedNote)} · ${esc(effLabel)}</span>
              <span class="collab-banner-actions" style="display:inline-flex;gap:6px;align-items:center;">
                ${hasWsAccess ? '<button type="button" class="collab-btn sm" id="collab-banner-ws-btn">📁 工作区</button>' : ''}
                <button type="button" class="collab-btn sm" id="collab-banner-fold-btn">展开 ▾</button>
              </span>
            </div>
          `
          : `
            <div class="collab-banner-flex">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;">
                <span>🛡️ <b>副指挥协同模式</b>${esc(pausedNote)}：当前生效权限「<b>${esc(effLabel)}</b>」 · ${esc(capsText)}（仅机主可改配置与点审批）。</span>
                <button type="button" class="collab-btn sm" id="collab-banner-fold-btn" style="flex-shrink:0;">收起 ▴</button>
              </div>
              ${hasWsAccess ? '<span class="collab-banner-actions"><button type="button" class="collab-btn sm primary" id="collab-banner-ws-btn">📁 打开工作区文件</button></span>' : ''}
            </div>
          `;
        const foldBtn = $('#collab-banner-fold-btn', sandboxBanner);
        if (foldBtn) {
          foldBtn.onclick = () => {
            try { localStorage.setItem('agentchat.collab.remoteBannerFold', bannerFolded ? '0' : '1'); } catch {}
            renderRoomHeader();
          };
        }
        const wsBannerBtn = $('#collab-banner-ws-btn', sandboxBanner);
        if (wsBannerBtn) wsBannerBtn.onclick = () => openWorkspaceFilesModal();
      } else {
        sandboxBanner.hidden = true;
      }
    }
    if (titleEl) titleEl.textContent = r.name || '协作室';
    if (autoUpdateCheckbox) autoUpdateCheckbox.checked = r.autoApplyLocalUi === true;
    if (autoUpdateStatus) {
      const result = r.lastAutoUpdateResult;
      autoUpdateStatus.textContent = result ? (result.applied ? `最近自动更新：已应用 ${result.changed?.map(item => item.rel).join('、') || ''}` : `最近自动更新：${result.reason || '未应用'}`) : '自动更新仅覆盖本机协作室 UI，不发布云端。';
    }
    if (modeEl) modeEl.value = r.mode || 'orchestrated';
    syncPermissionUi(pMode, { disabled: isRestrictedRemote, composerDisabled: Boolean(r.running || (isRestrictedRemote && !isRemoteOwner)) });
    if (countEl) countEl.textContent = String((r.members || []).length);
    if (cwdPill) {
      const dir = String(r.workspaceDir || '').trim();
      if (dir) {
        const base = dir.split(/[\\/]/).filter(Boolean).pop() || dir;
        cwdPill.classList.add('is-bound');
        cwdPill.textContent = base;
        cwdPill.title = `已绑定工作目录：${dir}（点击修改）`;
      } else {
        cwdPill.classList.remove('is-bound');
        cwdPill.textContent = '绑定目录';
        cwdPill.title = '当前未绑目录（点击绑定本地目录，让 OpenAI / CLI 成员读写代码）';
      }
    }
    renderDeliverablePill();
    renderMetricPills();
  }

  const MODEL_BRAND_AVATARS = {
    deepseek: '/icons/model-deepseek.jpg?v=20261128',
    gpt: '/icons/model-gpt.jpg?v=20261128',
    glm: '/icons/model-glm.jpg?v=20261128',
    qwen: '/icons/model-qwen.jpg?v=20261128',
    claude: '/icons/model-claude.jpg?v=20261128',
    kimi: '/icons/model-kimi.jpg?v=20261128',
    gemini: '/icons/model-gemini.jpg?v=20261128',
  };

  function resolveModelBrandKey(m) {
    if (!m) return '';
    const bots = studio.harnesses.apiBots || [];
    const clis = studio.harnesses.clis || [];
    const bot = m.kind === 'apibot' ? bots.find((b) => b.id === m.botId) : null;
    const cli = clis.find((c) => c.id === m.kind);
    const modelText = String(
      m.model
      || (m.kind === 'apibot' ? bot?.model : '')
      || cli?.defaultModel
      || ''
    ).trim().toLowerCase();

    if (modelText) {
      if (/deepseek|(?:^|[\s/_-])ds-?v\d/i.test(modelText)) return 'deepseek';
      if (/claude|opus|sonnet|haiku|anthropic/i.test(modelText)) return 'claude';
      if (/gemini|gemma/i.test(modelText)) return 'gemini';
      if (/kimi|moonshot/i.test(modelText)) return 'kimi';
      if (/qwen|qwq|tongyi/i.test(modelText)) return 'qwen';
      if (/(?:^|[\s/_-])(?:glm|chatglm|zhipu)/i.test(modelText)) return 'glm';
      if (/(?:^|[\s/_-])(?:gpt|chatgpt|codex|o1|o3|o4)(?:$|[\s._/-])/i.test(modelText)) return 'gpt';
    }

    const kind = String(m.kind || '').toLowerCase();
    const base = String(m.baseUrl || bot?.baseUrl || '').toLowerCase();
    const apiType = String(m.apiType || '').toLowerCase();

    if (kind === 'deepseek-cli' || base.includes('deepseek')) return 'deepseek';
    if (kind === 'codex-cli' || base.includes('openai.com') || base.includes('chatgpt')) return 'gpt';
    if (kind === 'claude-cli' || apiType === 'anthropic' || base.includes('anthropic') || base.includes('claude')) return 'claude';
    if (kind === 'agy-cli' || base.includes('generativelanguage') || base.includes('gemini')) return 'gemini';
    if (kind === 'zcode-cli' || base.includes('bigmodel.cn') || base.includes('zhipu') || base.includes('glm')) return 'glm';
    if (kind === 'workbuddy-cli' || kind === 'qoder-cli') return 'gpt';
    if (base.includes('dashscope') || base.includes('aliyuncs') || base.includes('qwen')) return 'qwen';
    if (base.includes('moonshot') || base.includes('kimi')) return 'kimi';
    return '';
  }

  function resolveModelBrandAvatar(m) {
    const key = resolveModelBrandKey(m);
    return key ? (MODEL_BRAND_AVATARS[key] || '') : '';
  }

  // 元素符号按工具（CLI kind）定；API Bot 按模型品牌定；都认不出就取名字前两个字母。fam 只决定颜色。
  const ELEMENT_BY_KIND = {
    'claude-cli': ['Cl', 'claude'], 'codex-cli': ['Cx', 'codex'], 'deepseek-cli': ['Ds', 'deepseek'],
    'zcode-cli': ['Zc', 'other'], 'agy-cli': ['Ag', 'other'], 'workbuddy-cli': ['Wb', 'other'], 'qoder-cli': ['Qd', 'other'],
  };
  const ELEMENT_BY_BRAND = {
    claude: ['Cl', 'claude'], gpt: ['Gp', 'codex'], deepseek: ['Ds', 'deepseek'],
    gemini: ['Gm', 'other'], kimi: ['Km', 'other'], qwen: ['Qw', 'other'], glm: ['Gl', 'other'],
  };
  function memberElement(member, name) {
    const hit = ELEMENT_BY_KIND[String(member?.kind || '').toLowerCase()] || ELEMENT_BY_BRAND[resolveModelBrandKey(member)];
    if (hit) return { sym: hit[0], fam: hit[1] };
    const latin = String(name || '').replace(/[^A-Za-z]/g, '');
    const sym = latin ? latin[0].toUpperCase() + (latin[1] || '').toLowerCase() : Array.from(String(name || 'A'))[0];
    return { sym, fam: 'other' };
  }

  function resolveMemberAvatar(member, role) {
    if (!member) return { tier: 'fallback', url: '' };
    const pipe = window.AgentChatAvatarPipeline;
    if (pipe) return pipe.resolve(member, { storage: window.localStorage, apiBots: studio.harnesses.apiBots || [], brandAvatar: resolveModelBrandAvatar, isUser: role === 'user' });
    const url = role === 'user' ? '' : resolveModelBrandAvatar(member);
    return { tier: url ? 'brand' : 'fallback', url };
  }

  // #10 Bot 头像 DIY：点成员卡上的头像 → 已保存头像库、预设库（7 个模型品牌头像 / 元素方块）、上传裁剪（复用 avatar-crop.js 的 uploadAvatar）、恢复自动。
  //   CLI/API 成员除本机保存外还会写回房间成员记录与个人头像库，方便一次上传后在任意模型、任意协作室直接复用。
  async function openMemberAvatarDiy(member) {
    const pipe = window.AgentChatAvatarPipeline;
    if (!member || !pipe) return;
    document.getElementById('collab-avatar-diy')?.remove();
    const dlg = document.createElement('dialog');
    dlg.id = 'collab-avatar-diy';
    dlg.className = 'collab-avatar-diy';
    const brandUrls = new Set(Object.values(MODEL_BRAND_AVATARS));
    dlg.innerHTML = `<form method="dialog" class="cad-head"><h3>更换「${esc(member.name || '成员')}」的头像</h3><button class="collab-btn sm" value="close" aria-label="关闭">关闭</button></form>
      <div class="cad-preview">
        <div class="cad-preview-ava"></div>
        <div class="cad-preview-copy">
          <p class="cad-now"></p>
          <span class="cad-now-tip">上传后点「保存头像」，所有协作室和模型都可直接复用</span>
        </div>
        <button type="button" class="collab-btn sm primary cad-save-btn" data-cad="save-lib" hidden>保存头像</button>
      </div>
      <div class="cad-saved-sec">
        <div class="cad-sec-head"><span>已保存的头像</span><span class="cad-sec-count" data-cad-saved-count>0 张</span></div>
        <p class="cad-saved-empty" hidden>还没有保存过自定义头像，上传后点「保存头像」，以后换头像无需重复上传。</p>
        <div class="cad-grid is-saved" role="listbox" aria-label="已保存头像"></div>
      </div>
      <div class="cad-sec-head"><span>模型品牌预设</span></div>
      <div class="cad-grid is-brand" role="listbox" aria-label="预设头像"></div>
      <div class="cad-actions"><button type="button" class="collab-btn sm primary" data-cad="upload">上传并裁剪</button><button type="button" class="collab-btn sm" data-cad="auto">恢复自动（按模型识别）</button><button type="button" class="collab-btn sm" data-cad="element">用元素方块</button><button type="button" class="collab-btn sm" data-cad="done">完成</button></div>
      <p class="cad-status" role="status"></p>`;
    const previewAva = dlg.querySelector('.cad-preview-ava');
    const previewNow = dlg.querySelector('.cad-now');
    const saveLibBtn = dlg.querySelector('[data-cad="save-lib"]');
    const savedCountEl = dlg.querySelector('[data-cad-saved-count]');
    const savedEmptyEl = dlg.querySelector('.cad-saved-empty');
    const savedGrid = dlg.querySelector('.cad-grid.is-saved');
    const brandGrid = dlg.querySelector('.cad-grid.is-brand');
    const status = dlg.querySelector('.cad-status');

    const isCustomSaveableUrl = (u) => pipe.isUrl(u) && !brandUrls.has(u);
    const tierLabel = (tier) => (tier === 'diy' ? '自定义头像' : (tier === 'brand' ? '按模型自动识别的品牌头像' : '元素方块'));

    const rerender = () => { try { renderRosterBar(); } catch {} try { renderMentionBar(); } catch {} try { renderMessages({ preserveScroll: true }); } catch {} };

    function renderDialogState() {
      const current = resolveMemberAvatar(member, member.role);
      const activeUrl = current.tier === 'diy' && pipe.isUrl(current.url) ? current.url : '';
      previewAva.innerHTML = memberAvatarHtml(member.name, member.role, '', false, member);
      previewAva.querySelector('[data-member-id]')?.removeAttribute('data-member-id');
      previewNow.innerHTML = `现在用的是：<b>${tierLabel(current.tier)}</b>`;

      if (isCustomSaveableUrl(activeUrl)) {
        const alreadySaved = pipe.isInLibrary(activeUrl, window.localStorage);
        saveLibBtn.hidden = false;
        saveLibBtn.disabled = alreadySaved;
        saveLibBtn.textContent = alreadySaved ? '已保存 ✓' : '保存头像';
        saveLibBtn.className = `collab-btn sm cad-save-btn${alreadySaved ? '' : ' primary'}`;
      } else {
        saveLibBtn.hidden = true;
      }

      const savedItems = pipe.listLibrary(window.localStorage);
      savedCountEl.textContent = `${savedItems.length} 张`;
      savedEmptyEl.hidden = savedItems.length > 0;
      savedGrid.hidden = savedItems.length === 0;
      savedGrid.replaceChildren();
      for (const item of savedItems) {
        const wrap = document.createElement('div');
        wrap.className = `cad-preset is-saved${activeUrl === item.url ? ' is-active' : ''}`;
        wrap.setAttribute('role', 'option');
        wrap.setAttribute('aria-selected', String(activeUrl === item.url));
        wrap.tabIndex = 0;
        wrap.title = item.label ? `点击复用「${item.label}」的头像` : '点击复用已保存头像';
        const img = document.createElement('img');
        img.src = item.url;
        img.alt = item.label || '已保存头像';
        const lbl = document.createElement('span');
        lbl.textContent = item.label || '已保存';
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'cad-saved-del';
        del.title = '从头像库移除';
        del.setAttribute('aria-label', '从头像库移除');
        del.textContent = '×';
        del.onclick = (ev) => {
          ev.stopPropagation();
          pipe.removeFromLibrary(item.id || item.url, window.localStorage);
          renderDialogState();
          status.textContent = '已从头像库移除';
          apiJson(`/api/collab/avatars/${encodeURIComponent(item.id || item.url)}?url=${encodeURIComponent(item.url)}`, {
            method: 'DELETE',
            silentDisconnect: true,
          }).catch(() => {});
        };
        wrap.onclick = () => apply(item.url);
        wrap.onkeydown = (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); apply(item.url); }
        };
        wrap.append(img, lbl, del);
        savedGrid.append(wrap);
      }

      brandGrid.querySelectorAll('.cad-preset').forEach((btn) => {
        btn.classList.toggle('is-active', current.url === btn.dataset.brandUrl);
      });
    }

    for (const [key, url] of Object.entries(MODEL_BRAND_AVATARS)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cad-preset';
      b.dataset.brandUrl = url;
      b.title = key;
      b.innerHTML = `<img src="${esc(url)}" alt=""><span>${esc(key)}</span>`;
      b.onclick = () => apply(url);
      brandGrid.append(b);
    }

    async function apply(value, { closeAfter = true } = {}) {
      pipe.save(member, value, window.localStorage);
      const nextVal = value === 'auto' ? '' : value;
      member.avatar = nextVal;
      const liveMember = (studio.currentRoom?.members || []).find((m) => m && m.id === member.id);
      if (liveMember && liveMember !== member) liveMember.avatar = nextVal;
      if (studio.currentRoom?.id && !studio.currentRoom?.isRemote) {
        apiJson(`/api/collab/rooms/${encodeURIComponent(studio.currentRoom.id)}/member-avatar`, {
          method: 'PUT',
          silentDisconnect: true,
          body: JSON.stringify({ memberId: member.id, avatar: nextVal }),
        }).catch(() => {});
      }
      if (member.kind === 'apibot' && member.botId && value !== 'element') {
        try {
          await fetch(`/api/apibots/${encodeURIComponent(member.botId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${localStorage.getItem('agent-chat-token') || ''}` }, body: JSON.stringify({ avatar: nextVal }) });
          const bot = (studio.harnesses.apiBots || []).find((b) => b.id === member.botId);
          if (bot) bot.avatar = nextVal;
        } catch { /* 本机已保存，服务端同步失败不影响显示 */ }
      }
      document.querySelectorAll(`#workspace-collab .collab-avatar[data-member-id="${CSS.escape(member.id)}"]`).forEach((node) => {
        const tmp = document.createElement('div');
        tmp.innerHTML = memberAvatarHtml(member.name, member.role, '', node.classList.contains('sm'), member);
        if (tmp.firstElementChild) node.replaceWith(tmp.firstElementChild);
      });
      rerender();
      renderDialogState();
      if (closeAfter) {
        status.textContent = '已更换';
        setTimeout(() => { if (dlg.open) dlg.close(); }, 260);
      } else {
        const alreadySaved = isCustomSaveableUrl(value) && pipe.isInLibrary(value, window.localStorage);
        status.textContent = alreadySaved
          ? '已应用自定义头像'
          : '已应用到当前成员；点击上方「保存头像」存入头像库，以后换头像直接点选即可';
      }
    }

    saveLibBtn.onclick = async () => {
      const current = resolveMemberAvatar(member, member.role);
      const activeUrl = current.tier === 'diy' && isCustomSaveableUrl(current.url) ? current.url : '';
      if (!activeUrl) return;
      saveLibBtn.disabled = true;
      const saved = pipe.addToLibrary(activeUrl, { label: member.name || '', storage: window.localStorage });
      renderDialogState();
      status.textContent = saved.ok ? '已保存到头像库！下次给其他模型或协作室换头像直接点选即可。' : '保存失败：头像地址无效';
      if (!saved.ok) return;
      try {
        const remote = await apiJson('/api/collab/avatars', {
          method: 'POST',
          silentDisconnect: true,
          body: JSON.stringify({ url: activeUrl, label: member.name || '' }),
        });
        if (Array.isArray(remote?.avatars)) {
          pipe.mergeLibrary(remote.avatars, window.localStorage);
          if (dlg.isConnected) renderDialogState();
        }
      } catch { /* 本机头像库已保存 */ }
    };

    dlg.querySelector('[data-cad="auto"]').onclick = () => apply('auto');
    dlg.querySelector('[data-cad="element"]').onclick = () => apply('element');
    dlg.querySelector('[data-cad="done"]').onclick = () => dlg.close();
    dlg.querySelector('[data-cad="upload"]').onclick = () => {
      if (typeof uploadAvatar !== 'function') { status.textContent = '头像裁剪组件没加载上，请刷新'; return; }
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/png,image/jpeg,image/webp';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          const res = await uploadAvatar(file);
          if (res?.url) await apply(res.url, { closeAfter: false });
        } catch (e) { status.textContent = `上传失败：${e.message}`; }
      };
      input.click();
    };
    renderDialogState();
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    apiJson('/api/collab/avatars', { silentDisconnect: true }).then((res) => {
      if (Array.isArray(res?.avatars)) {
        pipe.mergeLibrary(res.avatars, window.localStorage);
        if (dlg.isConnected && dlg.open) renderDialogState();
      }
    }).catch(() => {});
  }
  document.addEventListener('click', (e) => {
    const av = e.target.closest?.('#workspace-collab .collab-avatar[data-member-id]');
    if (!av || av.closest?.('#collab-mention-bar, .collab-mention-pill')) return;
    const member = (studio.currentRoom?.members || []).find((m) => m && m.id === av.dataset.memberId);
    if (!member) return;
    e.preventDefault();
    e.stopPropagation();
    openMemberAvatarDiy(member);
  }, true);

  function memberAvatarHtml(name, role, status = '', small = false, member = null) {
    const clean = String(name || 'A').replace(/^我（总指挥）$/, '我').trim();
    const glyph = clean ? Array.from(clean)[0].toUpperCase() : 'A';
    const roleCls = role === 'lead'
      ? 'is-lead'
      : (role === 'reviewer'
        ? 'is-reviewer'
        : (role === 'backup'
          ? 'is-backup'
          : (role === 'user'
            ? 'is-user'
            : (role === 'worker-strong' ? 'is-worker-strong' : (role === 'worker-light' ? 'is-worker-light' : 'is-worker')))));
    const dotHtml = status ? `<span class="collab-presence-dot ${esc(status)}"></span>` : '';
    // #10（12-07）三层优先级（必保）：1. 用户 DIY 头像 > 2. 识别模型自动换头像 > 3. 元素方块 / 首字兜底。
    //   以前 v8 在这里对 Agent 提前 return 元素方块，把下面 resolveModelBrandAvatar 截成了死代码。
    const pick = resolveMemberAvatar(member, role);
    const midAttr = member?.id ? ` data-member-id="${esc(member.id)}"` : '';
    if (pick.url) {
      const brand = pick.tier === 'brand' ? resolveModelBrandKey(member) : '';
      return `<span class="collab-avatar ${small ? 'sm ' : ''}${roleCls} has-img" data-avatar-tier="${pick.tier}"${brand ? ` data-brand="${esc(brand)}"` : ''}${midAttr}><img class="collab-avatar-img" src="${esc(pick.url)}" alt="${esc(name || '')}" loading="lazy">${dotHtml}</span>`;
    }
    // 第 3 层：Agent 画元素方块（符号=工具，颜色=工具族，左上序号=成员顺序）；人类成员仍是首字圆头像。
    if (member && role !== 'user') {
      const el = memberElement(member, clean);
      const idx = (studio.currentRoom?.members || []).findIndex((x) => x && x.id === member.id);
      const z = idx >= 0 ? String(idx + 1).padStart(2, '0') : '';
      const tip = `${clean}${z ? ` · ${z}` : ''}`;
      return `<span class="collab-avatar collab-el ${small ? 'sm ' : ''}${roleCls} f-${el.fam}" data-avatar-tier="fallback"${midAttr} title="${esc(tip)}" aria-label="${esc(tip)}">${z && !small ? `<i>${z}</i>` : ''}<b>${esc(el.sym)}</b>${dotHtml}</span>`;
    }
    return `<span class="collab-avatar ${small ? 'sm ' : ''}${roleCls}">${esc(glyph)}${dotHtml}</span>`;
  }

  function memberLiveStatus(m) {
    const r = studio.currentRoom;
    if (!r || !m) return '';
    const tasks = (r.tasks || []).filter((t) => t.assigneeId === m.id);
    const lastTask = tasks[tasks.length - 1];
    if (lastTask?.status) return lastTask.status;
    const msgs = (r.messages || []).filter((msg) => msg.senderId === m.id);
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg?.status === 'streaming') return 'running';
    if (lastMsg?.status === 'error') return 'error';
    if (lastMsg?.status === 'done') return 'done';
    return '';
  }

  function memberToolsCapable(m) {
    if (!m) return false;
    if (isCliKind(m.kind)) return true;
    const hasDir = Boolean(String(studio.currentRoom?.workspaceDir || '').trim());
    return hasDir && m.enableTools !== false && ['openai', 'anthropic'].includes(m.apiType || 'openai');
  }

  const REASONING_EFFORT_OPTIONS = [
    ['', '跟随默认'],
    ['off', '关闭思考（最快）'],
    ['low', '低（轻量快速）'],
    ['medium', '中（均衡推荐）'],
    ['high', '高（深度思考）'],
    ['xhigh', '极高（复杂难题）'],
    ['max', '最大（极限推理）'],
  ];

  function effortShortLabel(val) {
    const map = { off: '关思考', low: '低思考', medium: '中思考', high: '高思考', xhigh: '极高思考', max: '极限思考' };
    return map[String(val || '').toLowerCase()] || '';
  }

  function resolveEffectiveMemberModel(m, now = new Date()) {
    const fallback = String(m?.model || '').trim();
    const schedule = Array.isArray(m?.modelSchedule) ? m.modelSchedule : [];
    if (schedule.length) {
      const minute = now.getHours() * 60 + now.getMinutes();
      for (const entry of schedule) {
        const [sh, sm] = String(entry?.start || '').split(':').map(Number);
        const [eh, em] = String(entry?.end || '').split(':').map(Number);
        if (![sh, sm, eh, em].every(Number.isFinite)) continue;
        const start = sh * 60 + sm;
        const end = eh * 60 + em;
        if (start === end) continue;
        const active = start < end ? minute >= start && minute < end : minute >= start || minute < end;
        const modelId = String(entry?.model || '').trim();
        if (active && modelId) return modelId;
      }
      return fallback;
    }
    return fallback;
  }

  function resolveMemberModelLabel(m) {
    const bots = studio.harnesses.apiBots || [];
    const clis = studio.harnesses.clis || [];
    const defaultModel = String(m?.model || '').trim();
    const effective = resolveEffectiveMemberModel(m);
    const isScheduled = Boolean(effective && defaultModel && effective !== defaultModel);
    let base = '';
    if (effective) {
      base = effective.includes('/') ? effective.split('/').slice(1).join('/') : effective;
    } else if (m.kind === 'apibot') {
      const b = bots.find((x) => x.id === m.botId);
      base = b?.model || b?.name || '默认模型';
    } else {
      const cli = clis.find((c) => c.id === m.kind);
      base = cli ? cli.name.replace(/ CLI$/, '') : (m.kind || '默认');
    }
    if (isScheduled) base += '（时段）';
    const eff = effortShortLabel(m.reasoningEffort);
    return eff ? `${base} · ${eff}` : base;
  }

  function renderRosterBar() {
    const bar = $('#collab-roster-bar');
    const togglePill = $('#collab-roster-toggle-pill');
    const r = studio.currentRoom;
    if (!r) {
      if (togglePill) togglePill.hidden = true;
      if (bar) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
      }
      renderSupervisorBar(null);
      return;
    }
    const membersList = r.members || [];
    const expanded = Boolean(studio.rosterBarExpanded);
    if (togglePill) {
      togglePill.hidden = false;
      togglePill.textContent = `成员 ${membersList.length}`;
      togglePill.classList.toggle('is-active', expanded);
    }
    if (!bar) {
      renderSupervisorBar(r.supervisorState || null);
      return;
    }
    bar.classList.toggle('hidden', !expanded);
    bar.replaceChildren();
    const label = document.createElement('span');
    label.className = 'collab-roster-label';
    label.textContent = '群成员：';
    bar.appendChild(label);

    const canEditLocalRoster = isLocalOwnerView(r);
    const roleText = { lead: '主控', 'worker-strong': '强执行', 'worker-light': '弱执行', worker: '执行', reviewer: '审查·监工', supervisor: '审查·监工', backup: '备用' };
    for (const m of (r.members || [])) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'collab-roster-pill' + (m.role === 'backup' ? ' is-backup' : ((m.role === 'reviewer' || m.role === 'supervisor') ? ' is-supervisor' : ''));
      pill.title = !canEditLocalRoster
        ? '点击查看该 AI 成员配置（只读）'
        : (m.role === 'backup'
          ? '备用待命：主控/执行/审查任一环节异常时自动接力完成'
          : ((m.role === 'reviewer' || m.role === 'supervisor')
            ? '审查·监工：执行期只读巡检进度与防偏航，完工后负责独立验收审查'
            : '点击调整该成员的工具或切换模型'));
      pill.innerHTML = `${memberAvatarHtml(m.name, m.role, memberLiveStatus(m), true, m)}<b>${esc(m.name)}</b><span class="collab-roster-role ${roleBadgeClass(m.role)}">${esc(roleText[m.role] || '执行')}</span><span class="collab-roster-model">${esc(resolveMemberModelLabel(m))}</span>`;
      pill.onclick = () => {
        studio.highlightMemberId = m.id;
        studio.expandedMemberId = m.id;
        setActiveTab('roster');
        document.getElementById('workspace-collab')?.classList.add('show-inspector');
        renderInspectorBody();
      };
      bar.appendChild(pill);
    }

    if (canEditLocalRoster) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'collab-btn sm';
      addBtn.textContent = '＋ 改模型 / 加人';
      addBtn.onclick = () => {
        const alreadyOnRoster = studio.activeTab === 'roster';
        setActiveTab('roster');
        document.getElementById('workspace-collab')?.classList.add('show-inspector');
        renderInspectorBody();
        const addMemberBtn = document.querySelector('#collab-ins-body #cb-add-member');
        const target = addMemberBtn?.closest('div') || addMemberBtn || document.getElementById('collab-ins-body');
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const prevOutline = target.style.outline;
          const prevOffset = target.style.outlineOffset;
          const prevRadius = target.style.borderRadius;
          target.style.outline = '2px solid var(--airy-accent, #4f6ef7)';
          target.style.outlineOffset = '4px';
          target.style.borderRadius = target.style.borderRadius || '8px';
          setTimeout(() => {
            target.style.outline = prevOutline;
            target.style.outlineOffset = prevOffset;
            target.style.borderRadius = prevRadius;
          }, 1200);
        }
        try { addMemberBtn?.focus?.({ preventScroll: true }); } catch {}
        if (alreadyOnRoster) {
          showToast('在「成员与模型」添加成员，点成员卡片可换模型。', 'info', 2800);
        }
      };
      bar.appendChild(addBtn);
    }
    renderSupervisorBar(studio.currentRoom?.supervisorState || null);
  }

  function buildMentionCandidatesClient(members) {
    const list = (Array.isArray(members) ? members : []).filter((m) => m && m.enabled !== false);
    const baseCounts = new Map();
    const baseNames = new Map();
    for (const m of list) {
      const rawName = String(m.name || '').trim();
      const parenIdx = rawName.search(/\s*[（(]/);
      if (parenIdx > 0) {
        const base = rawName.slice(0, parenIdx).trim();
        if (base) {
          const key = base.toLowerCase();
          baseCounts.set(key, (baseCounts.get(key) || 0) + 1);
          baseNames.set(m, base);
        }
      }
    }
    const candidates = [];
    for (const m of list) {
      const seen = new Set();
      const addTok = (tok) => {
        const t = String(tok || '').trim();
        const k = t.toLowerCase();
        if (!t || seen.has(k)) return;
        seen.add(k);
        candidates.push({ member: m, token: t, key: k });
      };
      addTok(m.name);
      addTok(m.id);
      const base = baseNames.get(m);
      if (base && baseCounts.get(base.toLowerCase()) === 1) addTok(base);
    }
    candidates.sort((a, b) => b.token.length - a.token.length);
    return candidates;
  }

  function matchLeadingMentionClient(text, members) {
    const src = String(text || '').trim();
    if (!src.startsWith('@')) return null;
    const rest = src.slice(1);
    const lowerRest = rest.toLowerCase();
    for (const cand of buildMentionCandidatesClient(members)) {
      if (!lowerRest.startsWith(cand.key)) continue;
      const after = rest.slice(cand.token.length);
      const delim = after.match(/^(?:[:：]\s*|\s+)([\s\S]+)$/);
      if (!delim) continue;
      const body = delim[1].trim();
      if (!body) continue;
      return { member: cand.member, body, matchedTag: cand.token };
    }
    return null;
  }

  function stripLeadingMentionClient(text, members) {
    const raw = String(text || '');
    const trimmed = raw.replace(/^\s+/, '');
    if (!trimmed.startsWith('@')) return raw;
    const rest = trimmed.slice(1);
    const lowerRest = rest.toLowerCase();
    for (const cand of buildMentionCandidatesClient(members)) {
      if (!lowerRest.startsWith(cand.key)) continue;
      const after = rest.slice(cand.token.length);
      if (/^(?:[:：]|\s|$)/.test(after)) {
        return after.replace(/^(?:[:：]\s*|\s+)/, '');
      }
    }
    return trimmed.replace(/^@\S+\s*/, '');
  }

  function renderMentionBar() {
    const bar = $('#collab-mention-bar');
    if (!bar) return;
    const members = (studio.currentRoom?.members || []).filter((m) => m.enabled !== false);
    if (!members.length) {
      bar.replaceChildren();
      return;
    }
    bar.innerHTML = '';
    for (const m of members) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'collab-mention-pill is-el';
      chip.title = `点击 @${m.name}`;
      chip.setAttribute('aria-label', `@${m.name}`);
      chip.innerHTML = memberAvatarHtml(m.name, m.role, '', true, m);
      chip.querySelector('.collab-avatar')?.removeAttribute('title');
      chip.onclick = () => {
        const ta = $('#collab-prompt');
        if (!ta) return;
        ta.value = `@${m.name} ` + stripLeadingMentionClient(ta.value, members);
        syncPromptHeight(ta);
        ta.focus();
      };
      bar.appendChild(chip);
    }

    const curRoom = studio.currentRoom;
    const isAssistantCh = curRoom ? (isAssistantChannelAvailable(curRoom) && getActiveRoomChannel(curRoom) === 'assistant') : false;
    const showQuickRefs = !isAssistantCh && (isLocalOwnerView(curRoom)
      || isRemoteOwnerView(curRoom)
      || (isCoCommanderView(curRoom) && !isCoCommanderPaused(curRoom) && (getEffectiveViewerPermission(curRoom) !== 'readonly' || canViewerReadWorkspace(curRoom))));
    if (showQuickRefs) {
      const insertToken = (token) => {
        const ta = $('#collab-prompt');
        if (!ta) return;
        const cur = ta.value;
        const sep = cur && !/\s$/.test(cur) ? ' ' : '';
        ta.value = `${cur}${sep}${token}`;
        syncPromptHeight(ta);
        ta.focus();
      };
      const quickRefs = [
        { label: '📎 @file:', title: '引用工作目录内指定文件给 Agent（例：@file:docs/指南.md）', onClick: () => insertToken('@file:') },
        { label: '📂 @dir', title: '展开当前工作目录结构喂入上下文', onClick: () => insertToken('@dir ') },
        { label: '🔀 @diff', title: '附加当前 git diff 改动喂入上下文', onClick: () => insertToken('@diff ') },
      ];
      if (isLocalOwnerView(curRoom) && window.FeedbackAdminBridge?.canManage?.()) {
        quickRefs.push({
          label: '🐛 @feedback',
          title: '自动拉取未处理的线上用户问题反馈喂入协作室（也支持 @feedback#编号 指定单条）',
          onClick: () => {
            const ta = $('#collab-prompt');
            if (ta && !ta.value.trim()) {
              ta.value = '请排查并修复以下未处理的线上用户问题反馈：\n@feedback';
              syncPromptHeight(ta);
              ta.focus();
            } else {
              insertToken('@feedback ');
            }
          },
        });
      }
      const refs = document.createElement('details');
      refs.className='cb-refs';
      refs.innerHTML='<summary>引用 ＋</summary>';
      bar.appendChild(refs);
      for (const q of quickRefs) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'collab-mention-pill is-ref';
        chip.title = q.title;
        chip.textContent = q.label.replace(/^[^@/]+/, '');
        chip.onclick = () => { refs.open=false; q.onClick(); };
        refs.appendChild(chip);

      }
    }
    if (studio.currentRoom?.checkpoints?.length && !studio.currentRoom?.running) {
      const rbChip = document.createElement('button');
      rbChip.type = 'button';
      rbChip.className = 'collab-mention-pill is-ref';
      rbChip.title = '一键回滚上一轮改动前的文件快照';
      rbChip.textContent = '/rollback';
      rbChip.onclick = () => triggerRoomRollback();
      bar.appendChild(rbChip);
    }
  }

  function isStreamNearBottom(stream, threshold = 90) {
    if (!stream) return true;
    return (stream.scrollHeight - stream.scrollTop - stream.clientHeight) <= threshold;
  }

  function scrollStreamToBottom(stream, { smooth = false } = {}) {
    if (!stream) return;
    studio.streamPinnedToBottom = true;
    studio._programmaticScrollUntil = Date.now() + 260;
    if (smooth) {
      stream.scrollTo({ top: stream.scrollHeight, behavior: 'smooth' });
      updateJumpBottomBtn(false);
      return;
    }
    stream.scrollTop = stream.scrollHeight;
    updateJumpBottomBtn(false);
    requestAnimationFrame(() => {
      if (!stream.isConnected || !studio.streamPinnedToBottom) return;
      studio._programmaticScrollUntil = Date.now() + 260;
      stream.scrollTop = stream.scrollHeight;
      updateJumpBottomBtn(false);
      requestAnimationFrame(() => {
        if (!stream.isConnected || !studio.streamPinnedToBottom) return;
        studio._programmaticScrollUntil = Date.now() + 260;
        stream.scrollTop = stream.scrollHeight;
        updateJumpBottomBtn(false);
      });
    });
  }

  function updateJumpBottomBtn(hasNewNotice = false) {
    const stream = $('#collab-stream');
    const btn = $('#collab-jump-bottom');
    if (!stream || !btn) return;
    if (isStreamNearBottom(stream)) {
      studio.unreadDeltaHint = false;
      btn.classList.add('hidden');
      return;
    }
    if (hasNewNotice) studio.unreadDeltaHint = true;
    btn.textContent = studio.unreadDeltaHint ? '↓ 有新消息 · 回到最新' : '↓ 回到最新';
    btn.classList.remove('hidden');
  }

  function extractQuoteSnippet(text) {
    const cleaned = String(text || '')
      .replace(/^>\s*🔧\s*`[^`]+`\s*$/gm, '')
      .replace(/\n{2,}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return '（消息内容）';
    return cleaned.length > 160 ? `${cleaned.slice(0, 160)}…` : cleaned;
  }

  function renderQuoteBar() {
    const bar = $('#collab-quote-bar');
    if (!bar) return;
    const q = studio.pendingQuote;
    if (!q) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML = `
      <div class="collab-quote-bar-copy">
        <b>↩ 引用 ${esc(q.senderName)}</b>
        ${q.roleLabel ? `<span class="collab-role-pill">${esc(q.roleLabel)}</span>` : ''}
        <span class="collab-quote-bar-snippet">${esc(q.snippet)}</span>
      </div>
      <button type="button" class="collab-btn sm" id="collab-quote-clear" title="取消引用">×</button>
    `;
    const clearBtn = $('#collab-quote-clear', bar);
    if (clearBtn) {
      clearBtn.onclick = () => {
        studio.pendingQuote = null;
        renderQuoteBar();
      };
    }
  }

  function formatDurationCompact(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem ? `${m}m${rem}s` : `${m}m`;
  }

  function renderLightRouteBannerHtml(m) {
    const isLight = Boolean(m?.lightFastRouted || m?.meta?.lightFastRouted);
    if (!isLight) return '';
    const reason = String(m?.lightRouteReason || m?.meta?.lightRouteReason || '').trim();
    const promptTxt = String(m?.userPrompt || m?.meta?.userPrompt || '').trim();
    return `
      <div class="collab-light-route-banner">
        <span class="collab-light-route-tag">⚡ 轻量直达（已跳过规划与二次汇总${reason ? ` · ${esc(reason)}` : ''}）</span>
        ${promptTxt ? '<button type="button" class="collab-btn sm collab-light-rerun-btn" title="跳过轻量直达，改用完整多 Agent 规划、分工与审查重新运行">🔄 改用完整多 Agent 重跑</button>' : ''}
      </div>
    `;
  }

  function renderBillBarHtml(m) {
    const meta = m?.meta || {};
    const dur = m?.durationMs ?? meta.durationMs;
    const memberUsages = Array.isArray(m?.memberUsages) ? m.memberUsages : (Array.isArray(meta.memberUsages) ? meta.memberUsages : []);
    if (dur == null && !memberUsages.length) return '';
    const totalTokens = Number(m?.totalTokens ?? meta.totalTokens) || memberUsages.reduce((acc, x) => acc + (Number(x.totalTokens) || 0), 0);
    const allEst = Boolean(m?.allEstimated ?? meta.allEstimated);
    const hasEst = Boolean(m?.hasEstimated ?? meta.hasEstimated);
    const tokTag = totalTokens
      ? `${fmtTok(totalTokens)} tokens${allEst ? '（估算）' : (hasEst ? '（含估算）' : '（实测）')}`
      : '无用量明细';
    const durText = dur != null ? formatDurationCompact(dur) : '-';
    const itemsHtml = memberUsages.map((x) => `
      <div class="collab-bill-row">
        <span><b>${esc(x.memberName || x.memberId || '成员')}</b> <small>${esc(x.model || x.kind || '')}${x.isFailover ? ' · 接力' : ''}</small></span>
        <span>${esc(x.summaryText || `${fmtTok(x.totalTokens)} tokens`)}${x.estimated && !String(x.summaryText || '').includes('估算') ? '（估算）' : ''}</span>
      </div>
    `).join('');
    return `
      <details class="collab-bill-bar">
        <summary>⏱ 本轮总耗时 ${esc(durText)} · 🪙 ${esc(tokTag)}${memberUsages.length ? ` · ${memberUsages.length} 人次明细` : ''}</summary>
        ${itemsHtml ? `<div class="collab-bill-list">${itemsHtml}</div>` : ''}
      </details>
    `;
  }

  function wireMessageExtras(row, m, roomId) {
    const rerunBtn = row.querySelector('.collab-light-rerun-btn');
    if (rerunBtn) {
      rerunBtn.onclick = async () => {
        const promptTxt = String(m?.userPrompt || m?.meta?.userPrompt || '').trim();
        if (!promptTxt || !roomId) return;
        rerunBtn.disabled = true;
        rerunBtn.textContent = '已发起完整重跑...';
        const isRemoteRoom = Boolean(studio.currentRoom?.isRemote);
        try {
          const res = isRemoteRoom
            ? await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/command`, {
                method: 'POST',
                body: JSON.stringify({ prompt: promptTxt, forceFullWorkflow: true }),
              })
            : await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/run`, {
                method: 'POST',
                body: JSON.stringify({ prompt: promptTxt, forceFullWorkflow: true }),
              });
          const msg = res?.queuedOffline
            ? '🔄 执行机离线，完整重跑指令已暂存待办队列'
            : (res?.queued ? '🔄 当前忙碌，已将完整多 Agent 重跑加入待办队列' : '🔄 已改用完整多 Agent 流程重新运行');
          showToast(msg, 'ok', 3500);
          setTimeout(() => {
            if (rerunBtn.isConnected) {
              rerunBtn.disabled = false;
              rerunBtn.textContent = '🔄 改用完整多 Agent 重跑';
            }
          }, 1500);
        } catch (err) {
          rerunBtn.disabled = false;
          rerunBtn.textContent = '🔄 改用完整多 Agent 重跑';
          showToast('重跑失败：' + err.message, 'error', 4500);
        }
      };
    }
  }

  function getRemoteHostName(room = studio.currentRoom) {
    if (!room) return '机主';
    const metaName = studio.remoteRoomMeta?.hostName || room.hostName;
    if (metaName) return String(metaName).trim();
    const sr = (studio.sharedRelayRooms || []).find((x) => x && x.roomId === room.id);
    if (sr?.hostName) return String(sr.hostName).trim();
    const hostId = String(room.hostUserId || room.ownerId || studio.remoteRoomMeta?.hostUserId || '').trim();
    for (const g of mergedGroupsList()) {
      const wf = (g.workflows || []).find((w) => w && w.roomId === room.id);
      if (wf?.hostName) return String(wf.hostName).trim();
      if (hostId) {
        const mem = (g.members || []).find((mm) => mm && String(mm.userId) === hostId && mm.displayName);
        if (mem?.displayName) return String(mem.displayName).trim();
      }
    }
    return hostId || '机主';
  }

  function resolveDisplaySenderName(m, room = studio.currentRoom) {
    const rawName = String(m?.senderName || 'Agent');
    if (m?.type === 'user' && room?.isRemote) {
      const hostUid = String(room.hostUserId || room.ownerId || studio.remoteRoomMeta?.hostUserId || '').trim();
      if (rawName === '我（总指挥）' || (hostUid && String(m.senderId || '').trim() === hostUid && !rawName.includes('（副指挥）'))) {
        return `${getRemoteHostName(room)}（总指挥）`;
      }
    }
    return rawName;
  }

  function buildMessageNode(m, members, roomId) {
    if (m.type === 'usage-summary' && m.usageSummary?.byMember?.length) {
      const uCard = document.createElement('div');
      uCard.className = 'collab-msg collab-usage-card';
      uCard.dataset.msgId = m.id;
      const summary = m.usageSummary;
      const totals = summary.totals || {};
      const ctxSt = computeFallbackContextStats(studio.currentRoom);
      const rowsHtml = summary.byMember.map((x) => {
        const matchedMem = members.find((mm) => mm.id === x.memberId) || { kind: x.kind, model: x.model, role: x.role };
        const billTag = x.billingType === 'subscription' ? '订阅额度' : 'API Token';
        return `
          <div class="collab-usage-row">
            ${memberAvatarHtml(x.memberName, x.role || 'worker', '', true, matchedMem)}
            <div class="collab-usage-row-main">
              <div class="collab-usage-row-top">
                <b>${esc(x.memberName)}</b>
                <span class="collab-usage-model">${esc(x.model || x.kind)}</span>
                <span class="collab-usage-bill ${x.billingType === 'subscription' ? 'is-sub' : 'is-api'}">${billTag}</span>
                ${x.isFailover ? '<span class="collab-usage-bill is-failover">备用接力</span>' : ''}
              </div>
              <div class="collab-usage-row-val">${esc(x.summaryText || '')}</div>
            </div>
          </div>
        `;
      }).join('');
      uCard.innerHTML = `
        <div class="collab-usage-head">
          <b>📊 本次任务模型用量汇总</b>
          <span>总上下文 ${fmtTok(ctxSt.totalRoomTokens)}${totals.apiTotalTokens ? ` · API 共 ${fmtTok(totals.apiTotalTokens)} tokens` : ''}${totals.subscriptionCalls ? ` · 订阅 ${totals.subscriptionCalls} 次` : ''}</span>
        </div>
        <div class="collab-usage-rows">${rowsHtml}</div>
      `;
      return uCard;
    }

    const row = document.createElement('div');
    const isAutoFlow = Boolean(m.systemOrigin);
    row.className = `collab-msg ${isAutoFlow ? 'is-system is-auto-flow' : (m.type === 'user' ? 'is-user' : (m.type === 'system' ? 'is-system' : ''))} ${m.status === 'error' ? 'is-error' : ''}`;
    if (isAutoFlow) row.dataset.systemOrigin = String(m.systemOrigin);
    row.dataset.msgId = m.id;
    const msgAt = Number(m.at || m.ts || 0);
    const t = msgAt > 0 ? new Date(msgAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const dispSenderName = isAutoFlow ? '⚙ 自动流程 · 出图后看图检查' : resolveDisplaySenderName(m);
    const senderMember = members.find((x) => x.id === m.senderId) || members.find((x) => x.name === m.senderName);
    const avatar = m.type === 'user'
      ? ''
      : (m.type === 'system' ? '' : memberAvatarHtml(dispSenderName, senderMember?.role || 'worker', m.status === 'streaming' ? 'running' : '', false, senderMember));
    const usageLine = m.usage?.summaryText
      ? `<div class="collab-msg-usage">${m.usage.billingType === 'subscription' ? '⚡ 订阅消耗：' : '🪙 API 消耗：'}${esc(m.usage.summaryText)}</div>`
      : '';
    const attHtml = renderAttachmentsHtml(m.attachments);
    const quoteBtnHtml = m.type !== 'system' && !isAutoFlow
      ? '<button type="button" class="collab-quote-btn" title="引用并回复这条消息">↩ 引用</button>'
      : '';
    const canSaveSkill = m.type === 'agent' && m.status !== 'streaming' && m.roleLabel !== '输出图片' && String(m.text || '').trim().length >= 30;
    const skillBtnHtml = canSaveSkill
      ? '<button type="button" class="collab-quote-btn collab-save-skill-btn" title="把这段好做法存成固定技能，以后团队直接复用">✨ 存为技能</button>'
      : '';
    const dockableLive = isDockableLiveMsg(m);
    const dockedStreaming = dockableLive && !studio.inlineExpandedMsgs.has(m.id);
    const expandedLiveBar = dockableLive && studio.inlineExpandedMsgs.has(m.id) ? renderLiveDockExpandedBarHtml(m) : '';
    const lightBannerHtml = m.type === 'agent' ? renderLightRouteBannerHtml(m) : '';
    const billBarHtml = m.type === 'agent' ? renderBillBarHtml(m) : '';
    row.innerHTML = `
      <div class="collab-msg-head">
        ${avatar}
        <b>${esc(dispSenderName)}</b>
        ${m.roleLabel ? `<span class="collab-role-pill">${esc(m.roleLabel)}</span>` : ''}
        ${quoteBtnHtml}
        ${skillBtnHtml}
        ${t ? `<span class="collab-msg-time">${esc(t)}</span>` : ''}
      </div>
      ${lightBannerHtml}
      <div class="collab-msg-body">${dockedStreaming ? renderLiveDockStubHtml(m) : `${expandedLiveBar}${renderAgentBodyHtml(m)}`}</div>
      ${attHtml}
      ${usageLine}
      ${billBarHtml}
    `;
    wireDockToggleBtn(row, m, roomId);
    wireBodyImagesZoom(row);
    wireCodeCopyButtons(row);
    wireMessageExtras(row, m, roomId);
    const saveSkillBtn = row.querySelector('.collab-save-skill-btn');
    if (saveSkillBtn) {
      saveSkillBtn.onclick = () => openSaveSkillModal(m.text, dispSenderName || '协作经验');
    }
    const quoteBtn = row.querySelector('.collab-quote-btn');
    if (quoteBtn) {
      quoteBtn.onclick = () => {
        studio.pendingQuote = {
          id: m.id,
          senderName: dispSenderName,
          roleLabel: m.roleLabel || '',
          snippet: extractQuoteSnippet(m.text),
        };
        renderQuoteBar();
        const ta = $('#collab-prompt');
        if (ta) ta.focus();
      };
    }
    if (Array.isArray(m.attachments) && m.attachments.length && roomId) {
      hydrateMessageAttachments(row, roomId, m.attachments);
    }
    return row;
  }

  function applyMessageDeltaDom(roomId, msgId, opts = {}) {
    const room = studio.currentRoom;
    if (!room || room.id !== roomId) return;
    const target = (room.messages || []).find((m) => m.id === msgId);
    if (!target) return;
    const stream = $('#collab-stream');
    const msgRow = document.querySelector(`.collab-msg[data-msg-id="${CSS.escape(msgId)}"]`);
    const bodyEl = msgRow?.querySelector('.collab-msg-body');
    if (!bodyEl) {
      renderMessages();
      return;
    }
    const wasNearBottom = opts?.deferScroll ? false : isStreamNearBottom(stream);
    const dockableLive = isDockableLiveMsg(target);
    const dockedStreaming = dockableLive && !studio.inlineExpandedMsgs.has(target.id);
    const expandedLiveBar = dockableLive && studio.inlineExpandedMsgs.has(target.id) ? renderLiveDockExpandedBarHtml(target) : '';
    bodyEl.innerHTML = dockedStreaming ? renderLiveDockStubHtml(target) : `${expandedLiveBar}${renderAgentBodyHtml(target)}`;
    wireDockToggleBtn(msgRow, target, roomId);
    wireBodyImagesZoom(msgRow);
    wireCodeCopyButtons(msgRow);
    if (target.status !== 'streaming') {
      studio.inlineExpandedMsgs.delete(target.id);
    }
    if (Array.isArray(target.attachments) && target.attachments.length) {
      const nextAttSig = target.attachments.map((a) => `${a?.id || ''}:${a?.size || 0}`).join(',');
      let attWrap = msgRow.querySelector('.collab-msg-attachments');
      if (!attWrap) {
        attWrap = document.createElement('div');
        attWrap.className = 'collab-msg-attachments';
        bodyEl.insertAdjacentElement('afterend', attWrap);
      }
      if (attWrap.dataset.attSig !== nextAttSig) {
        attWrap.outerHTML = renderAttachmentsHtml(target.attachments);
        hydrateMessageAttachments(msgRow, roomId, target.attachments);
      }
    }
    if (target.usage) {
      let uEl = msgRow.querySelector('.collab-msg-usage');
      if (!uEl) {
        uEl = document.createElement('div');
        uEl.className = 'collab-msg-usage';
        msgRow.appendChild(uEl);
      }
      const prefix = target.usage.billingType === 'subscription' ? '⚡ 订阅消耗：' : '🪙 API 消耗：';
      uEl.textContent = `${prefix}${target.usage.summaryText || ''}`;
    }
    if (target.type === 'agent') {
      const wantBanner = renderLightRouteBannerHtml(target);
      const oldBanner = msgRow.querySelector('.collab-light-route-banner');
      if (wantBanner && !oldBanner) {
        bodyEl.insertAdjacentHTML('beforebegin', wantBanner);
        wireMessageExtras(msgRow, target, roomId);
      }
      const wantBill = renderBillBarHtml(target);
      const oldBill = msgRow.querySelector('.collab-bill-bar');
      if (wantBill) {
        if (oldBill) oldBill.outerHTML = wantBill;
        else msgRow.insertAdjacentHTML('beforeend', wantBill);
      }
    }
    if (stream && !opts?.deferScroll) {
      if (wasNearBottom) {
        stream.scrollTop = stream.scrollHeight;
        updateJumpBottomBtn(false);
      } else {
        updateJumpBottomBtn(true);
      }
    }
  }

  function flushDeltaQueue() {
    studio.deltaFlushTimer = 0;
    if (!studio.deltaQueue.size) return;
    const entries = [...studio.deltaQueue.values()];
    studio.deltaQueue.clear();
    const stream = $('#collab-stream');
    const wasNearBottom = stream ? isStreamNearBottom(stream) : false;
    for (const item of entries) {
      applyMessageDeltaDom(item.roomId, item.msgId, { deferScroll: true });
    }
    if (stream) {
      if (wasNearBottom) {
        stream.scrollTop = stream.scrollHeight;
        updateJumpBottomBtn(false);
      } else {
        updateJumpBottomBtn(true);
      }
    }
    scheduleLiveWorkerLanesRender(false);
  }

  function scheduleDeltaFlush(roomId, msgId, immediate = false) {
    studio.deltaQueue.set(`${roomId}\u0000${msgId}`, { roomId, msgId });
    if (immediate) {
      if (studio.deltaFlushTimer) {
        clearTimeout(studio.deltaFlushTimer);
        studio.deltaFlushTimer = 0;
      }
      flushDeltaQueue();
      return;
    }
    if (studio.deltaFlushTimer) return;
    const targetMsg = (studio.currentRoom?.id === roomId ? studio.currentRoom?.messages : null)?.find((m) => m && m.id === msgId);
    const delayMs = String(targetMsg?.text || '').length >= 4000 ? 250 : 120;
    studio.deltaFlushTimer = setTimeout(() => {
      studio.deltaFlushTimer = 0;
      requestAnimationFrame(flushDeltaQueue);
    }, delayMs);
  }

  // ════════════════════════════════════════════════════════════════════════
  // 个人助手前台（Personal Assistant Front-Door + Async Workflow Dispatch）
  // ════════════════════════════════════════════════════════════════════════

  function isCreativeRoom(room = studio.currentRoom) {
    return Boolean(room && room.comfyStudioEnabled === true && !room.isRemote && !isCoCommanderView(room));
  }

  function isAssistantChannelAvailable(room = studio.currentRoom) {
    return Boolean(room && !room.isRemote && room.viewerRole !== 'co-commander' && studio.viewMode === 'room');
  }

  function getActiveRoomChannel(room = studio.currentRoom) {
    if (!isAssistantChannelAvailable(room)) return 'workflow';
    return studio.roomChannelByRoom[room.id] || 'assistant';
  }

  function ensureClientAssistantThread(room = studio.currentRoom) {
    if (!room) return { messages: [], proposals: {}, configChanges: {}, comfyActions: {}, digests: [], running: false, activeTurnId: '' };
    if (!room.assistantThread || typeof room.assistantThread !== 'object') {
      room.assistantThread = { messages: [], proposals: {}, configChanges: {}, comfyActions: {}, digests: [], running: false, activeTurnId: '' };
    }
    if (!Array.isArray(room.assistantThread.messages)) room.assistantThread.messages = [];
    if (!room.assistantThread.proposals || typeof room.assistantThread.proposals !== 'object') room.assistantThread.proposals = {};
    if (!Array.isArray(room.assistantThread.digests)) room.assistantThread.digests = [];
    if (!room.assistantThread.configChanges || typeof room.assistantThread.configChanges !== 'object') room.assistantThread.configChanges = {};
    if (!room.assistantThread.comfyActions || typeof room.assistantThread.comfyActions !== 'object') room.assistantThread.comfyActions = {};
    return room.assistantThread;
  }

  async function assistantComfyActionUi(room, action, actionId) {
    const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-comfy-${action}`, {
      method: 'POST',
      body: JSON.stringify({ actionId }),
    });
    const th = ensureClientAssistantThread(room);
    if (res?.action?.id) th.comfyActions[res.action.id] = res.action;
    if (res?.undoAction?.id) th.comfyActions[res.undoAction.id] = res.undoAction;
    if (res?.message && !th.messages.some((x) => x.id === res.message.id)) th.messages.push(res.message);
    renderAssistantStream();
    if (res?.comfyWorkflowChanged || res?.jobId) {
      window.AgentChatComfyStudio?.refreshCollabPanel?.(room.id);
    }
    return res;
  }

  function buildAssistantComfyCard(act, room) {
    const card = document.createElement('div');
    const status = act?.status || 'pending';
    const isUndo = act?.kind === 'undo';
    card.className = `pa-card pa-config pa-comfy is-${status}${act?.risk === 'high' ? ' is-high' : ''}`;
    card.dataset.comfyActionId = act?.id || '';
    const labels = {
      pending: act?.hasRun ? '待你确认出图' : '待你确认',
      applied: isUndo ? '已撤销' : (act?.hasRun ? '已提交/应用' : '已同步创作台'),
      reverted: '已撤销',
      cancelled: '已忽略',
      stale: '已过期',
      conflict: '版本冲突',
      noop: '无改动',
      invalid: '校验未通过',
      failed: '执行失败',
    };
    const pillStatus = {
      applied: 'dispatched',
      reverted: 'cancelled',
      cancelled: 'cancelled',
      stale: 'cancelled',
      conflict: 'failed',
      noop: 'cancelled',
      invalid: 'failed',
      failed: 'failed',
    }[status] || 'pending';
    const ops = Array.isArray(act?.ops) ? act.ops : [];
    const ignored = Array.isArray(act?.ignored) ? act.ignored : [];
    const conflictDiff = Array.isArray(act?.conflictDiff) ? act.conflictDiff : [];
    const opsHtml = ops.length
      ? `<ul class="pa-cfg-ops">${ops.map((o) => `
          <li class="pa-cfg-op${o.risk === 'high' ? ' is-high' : ''}">
            <span class="pa-cfg-risk">${o.risk === 'high' ? '需确认' : '调参/LoRA'}</span>
            <span class="pa-cfg-text">${esc(o.text || '')}</span>
          </li>`).join('')}</ul>`
      : '';
    const ignoredMeta = ignored.length && ignored.every((i) => i && i.type === 'lora')
      ? 'LoRA 防误改锁已生效，点开看原因'
      : '部分改动受保护或不在允许范围，点开看详情';
    const ignoredHtml = ignored.length
      ? `<details class="pa-details"><summary><span>已拦截 ${ignored.length} 项</span><span class="pa-details-meta">${ignoredMeta}</span></summary><ul class="pa-cfg-ignored">${ignored.map((i) => {
        const label = i?.path || (Array.isArray(i?.items) && i.items.length ? i.items.join('、') : (i?.type || '项'));
        return `<li><code>${esc(label)}</code> ${esc(i?.reason || '')}</li>`;
      }).join('')}</ul></details>`
      : '';
    const conflictHtml = conflictDiff.length
      ? `<div class="pa-degrade-hint">${paIcon('shield')}<div><b>并发改动差异（为防误覆盖已停止）：</b>${esc(conflictDiff.join('；'))}</div></div>`
      : '';
    const title = act?.summary || (isUndo ? '撤销创作工作流调整' : 'ComfyUI 工作流调整');
    const canUndo = status === 'applied' && !isUndo && act?.reversible;

    card.innerHTML = `
      <div class="pa-card-head">
        <span class="pa-card-kicker">${paIcon(isUndo ? 'clock' : 'spark')}🎨 ${isUndo ? '撤销创作调整' : '创作工作流'}${act?.baseRevision ? ` · r${esc(act.baseRevision)}` : ''}</span>
        ${paStatusPill(pillStatus, labels[status] || status)}
      </div>
      <div class="pa-card-title">${esc(title)}</div>
      ${(status === 'pending' && act?.reason) ? `<div class="pa-degrade-hint">${paIcon('shield')}<span>${esc(act.reason)}</span></div>` : ''}
      ${conflictHtml}
      ${(status !== 'pending' && status !== 'applied' && (act?.reason || act?.error)) ? `<div class="pa-card-reason">${esc(act.error || act.reason)}</div>` : ''}
      ${opsHtml}
      ${ignoredHtml}
      <div class="pa-card-foot">
        ${status === 'pending' ? `
          <span class="pa-card-meta">${act?.hasRun ? '点击后启动本机 GPU 生成' : `共 ${ops.length} 项改动`}</span>
          <div class="pa-card-actions">
            <button type="button" class="pa-btn ghost pa-comfy-cancel">忽略</button>
            <button type="button" class="pa-btn primary pa-comfy-confirm">${act?.hasRun ? '确认执行并出图' : '应用到创作台'}${paIcon('check')}</button>
          </div>
        ` : (canUndo ? `
          <span class="pa-card-meta">${act?.appliedAt ? `${esc(paTime(act.appliedAt))} 生效` : '已同步到创作台'}</span>
          <div class="pa-card-actions">
            <button type="button" class="pa-btn ghost pa-comfy-graph">节点图</button>
            <button type="button" class="pa-btn ghost pa-comfy-undo">一键撤销</button>
          </div>
        ` : (status === 'conflict' || status === 'stale' ? `
          <span class="pa-card-meta">请基于最新工作流参数重开一轮建议</span>
          <div class="pa-card-actions">
            <button type="button" class="pa-btn ghost pa-comfy-reask">让助手重看</button>
          </div>
        ` : `<span class="pa-card-meta">${act?.jobId ? `出图任务 ${esc(act.jobId)} · 可在右侧创作面板看进度` : (status === 'reverted' ? '已恢复到调整前的参数与 LoRA 栈' : (status === 'applied' ? '已恢复' : '未改动任何工作流参数'))}</span>`))}
      </div>
    `;

    const wire = (sel, actionName, busyText) => {
      const btn = $(sel, card);
      if (!btn) return;
      btn.onclick = async () => {
        const orig = btn.innerHTML;
        card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
        btn.textContent = busyText;
        try {
          const res = await assistantComfyActionUi(room, actionName, act.id);
          if (actionName === 'confirm') {
            showToast(res?.jobId ? '🎨 已确认并提交本机 GPU 出图！可在右侧「创作面板」看进度' : '✅ 已同步更新到创作台与工作区镜像', 'ok', 2800);
          } else if (actionName === 'undo') {
            showToast('↩️ 已撤销并恢复上一次工作流参数', 'ok', 2400);
          }
        } catch (err) {
          card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
          btn.innerHTML = orig;
          showToast(err.message, 'error', 4500);
        }
      };
    };
    wire('.pa-comfy-confirm', 'confirm', '执行中…');
    wire('.pa-comfy-cancel', 'cancel', '处理中…');
    wire('.pa-comfy-undo', 'undo', '撤销中…');
    const graphBtn = $('.pa-comfy-graph', card);
    if (graphBtn) {
      graphBtn.onclick = () => window.AgentChatComfyStudio?.openWorkflow?.(act.workflowId || room.comfyWorkflowId || '');
    }
    const reaskBtn = $('.pa-comfy-reask', card);
    if (reaskBtn) {
      reaskBtn.onclick = () => {
        const ta = $('#collab-prompt');
        if (!ta) return;
        ta.value = '工作流刚才有最新修改，请基于当前最新参数重新帮我给一份调整方案';
        syncPromptHeight(ta);
        ta.focus();
      };
    }
    return card;
  }

  async function refreshRoomConfigFromServer(roomId) {
    if (!roomId || studio.currentRoom?.isRemote) return;
    if (studio.activeTab === 'roster' && studio.rosterDirty) {
      showToast('助手已调整工作流配置；你正在编辑成员，保存或放弃后会显示最新配置', 'warn', 4200);
      return;
    }
    try {
      const data = await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}`);
      if (!data?.room || studio.currentRoom?.id !== roomId) return;
      studio.roomCache.set(roomId, data.room);
      const idx = (studio.rooms || []).findIndex((x) => x.id === roomId);
      if (idx >= 0) studio.rooms[idx] = data.room;
      applyRenderedRoomState(data.room, { isRemote: false, skipInbox: true, fromCache: false });
    } catch (err) {
      showToast('刷新配置失败：' + err.message, 'warn', 3500);
    }
  }

  async function assistantConfigActionUi(room, action, changeId) {
    const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-config-${action}`, {
      method: 'POST',
      body: JSON.stringify({ changeId }),
    });
    const th = ensureClientAssistantThread(room);
    if (res?.change?.id) th.configChanges[res.change.id] = res.change;
    if (res?.undoChange?.id) th.configChanges[res.undoChange.id] = res.undoChange;
    if (res?.message && !th.messages.some((x) => x.id === res.message.id)) th.messages.push(res.message);
    if (res?.room && studio.currentRoom?.id === room.id && !(studio.activeTab === 'roster' && studio.rosterDirty)) {
      studio.roomCache.set(room.id, res.room);
      const idx = (studio.rooms || []).findIndex((x) => x.id === room.id);
      if (idx >= 0) studio.rooms[idx] = res.room;
      applyRenderedRoomState(res.room, { isRemote: false, skipInbox: true, fromCache: false });
    } else {
      renderAssistantStream();
    }
    return res;
  }

  function buildAssistantConfigCard(change, room) {
    const card = document.createElement('div');
    const status = change?.status || 'pending';
    const isUndo = change?.kind === 'undo';
    card.className = `pa-card pa-config is-${status}${change?.risk === 'high' ? ' is-high' : ''}`;
    card.dataset.configChangeId = change?.id || '';
    const labels = {
      pending: '待你确认',
      applied: isUndo ? '已撤销' : '已生效',
      reverted: '已撤销',
      cancelled: '已忽略',
      stale: '已过期',
      noop: '无改动',
      invalid: '格式错误',
      failed: '应用失败',
    };
    const pillStatus = { applied: 'dispatched', reverted: 'cancelled', cancelled: 'cancelled', stale: 'cancelled', noop: 'cancelled', invalid: 'failed', failed: 'failed' }[status] || 'pending';
    const ops = Array.isArray(change?.ops) ? change.ops : [];
    const ignored = Array.isArray(change?.ignored) ? change.ignored : [];
    const highCount = ops.filter((o) => o.risk === 'high').length;
    const opsHtml = ops.length
      ? `<ul class="pa-cfg-ops">${ops.map((o) => `
          <li class="pa-cfg-op${o.risk === 'high' ? ' is-high' : ''}">
            <span class="pa-cfg-risk">${o.risk === 'high' ? '高风险' : '低风险'}</span>
            <span class="pa-cfg-text">${esc(o.text || '')}${o.warn ? `<small>${esc(o.warn)}</small>` : ''}</span>
          </li>`).join('')}</ul>`
      : '';
    const ignoredHtml = ignored.length
      ? `<details class="pa-details"><summary><span>已忽略 ${ignored.length} 项</span><span class="pa-details-meta">不在允许范围或取值无效</span></summary><ul class="pa-cfg-ignored">${ignored.map((i) => `<li><code>${esc(i.path)}</code> ${esc(i.reason)}</li>`).join('')}</ul></details>`
      : '';
    const title = change?.summary || (isUndo ? '撤销配置调整' : '工作流配置调整');
    const canUndo = status === 'applied' && !isUndo;
    card.innerHTML = `
      <div class="pa-card-head">
        <span class="pa-card-kicker">${paIcon(isUndo ? 'clock' : 'spark')}${isUndo ? '撤销配置' : '工作流配置'}</span>
        ${paStatusPill(pillStatus, labels[status] || status)}
      </div>
      <div class="pa-card-title">${esc(title)}</div>
      ${(status === 'pending' && change?.reason) ? `<div class="pa-degrade-hint">${paIcon('shield')}<span>${esc(change.reason)}</span></div>` : ''}
      ${(status !== 'pending' && status !== 'applied' && (change?.reason || change?.error)) ? `<div class="pa-card-reason">${esc(change.error || change.reason)}</div>` : ''}
      ${opsHtml}
      ${ignoredHtml}
      <div class="pa-card-foot">
        ${status === 'pending' ? `
          <span class="pa-card-meta">${highCount ? `含 ${highCount} 项高风险改动` : `共 ${ops.length} 项改动`}</span>
          <div class="pa-card-actions">
            <button type="button" class="pa-btn ghost pa-cfg-cancel">忽略</button>
            <button type="button" class="pa-btn primary pa-cfg-confirm">确认应用${paIcon('check')}</button>
          </div>
        ` : (canUndo ? `
          <span class="pa-card-meta">${change?.appliedAt ? `${esc(paTime(change.appliedAt))} 生效` : '已生效'}</span>
          <div class="pa-card-actions">
            <button type="button" class="pa-btn ghost pa-cfg-roster">查看成员</button>
            <button type="button" class="pa-btn ghost pa-cfg-undo">撤销</button>
          </div>
        ` : `<span class="pa-card-meta">${status === 'reverted' ? '已恢复到调整前的配置' : (status === 'applied' ? '已恢复' : '未改动任何配置')}</span>`)}
      </div>
    `;
    const wire = (sel, action, busyText) => {
      const btn = $(sel, card);
      if (!btn) return;
      btn.onclick = async () => {
        const orig = btn.innerHTML;
        card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
        btn.textContent = busyText;
        try {
          const res = await assistantConfigActionUi(room, action, change.id);
          if (action === 'confirm') showToast('配置已应用', 'ok', 2200);
          if (action === 'undo') showToast(res?.undoChange?.status === 'pending' ? '撤销会放宽安全设置，请在新卡片里确认' : '已撤销', 'ok', 2600);
        } catch (err) {
          card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
          btn.innerHTML = orig;
          showToast(err.message, 'error', 4500);
        }
      };
    };
    wire('.pa-cfg-confirm', 'confirm', '应用中…');
    wire('.pa-cfg-cancel', 'cancel', '处理中…');
    wire('.pa-cfg-undo', 'undo', '撤销中…');
    const rosterBtn = $('.pa-cfg-roster', card);
    if (rosterBtn) {
      rosterBtn.onclick = () => {
        const ws = $('#workspace-collab');
        if (ws && window.innerWidth >= 1081) ws.classList.remove('inspector-collapsed');
        else ws?.classList.add('show-inspector');
        studio.paInsUserCollapsed = false;
        setActiveTab('roster');
        renderInspectorBody();
      };
    }
    return card;
  }

  function setActiveRoomChannel(channel) {
    const room = studio.currentRoom;
    if (!room || !isAssistantChannelAvailable(room)) return;
    studio.roomChannelByRoom[room.id] = channel === 'workflow' ? 'workflow' : 'assistant';
    syncRoomChannelUi();
  }

  function formatElapsedMmSs(startedAt) {
    const sec = Math.max(0, Math.round((Date.now() - (Number(startedAt) || Date.now())) / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  // ── 个人助手视觉组件（与 AgentChat 墨黑/浅灰设计体系对齐：细边分层、无渐变、彩色只留给状态） ──
  const PA_ICONS = {
    chat: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6c-.5.4-1.3.1-1.3-.6V16A2.5 2.5 0 0 1 4 13.5z"/>',
    flow: '<rect x="3" y="4" width="7" height="6" rx="1.6"/><rect x="14" y="14" width="7" height="6" rx="1.6"/><path d="M6.5 10v3.5a2 2 0 0 0 2 2H14"/>',
    shield: '<path d="M12 3l7 3v5.5c0 4.3-3 8-7 9.5-4-1.5-7-5.2-7-9.5V6z"/><path d="M9 12l2 2 4-4"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
    spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/>',
    bug: '<rect x="7" y="8" width="10" height="12" rx="5"/><path d="M12 8V5M9 5l1.5 1.5M15 5l-1.5 1.5M4 13h3M17 13h3M4.5 18l2.5-1.5M19.5 18L17 16.5"/>',
    file: '<path d="M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z"/><path d="M14 3v5h5"/>',
    send: '<path d="M5 12l14-7-5 14-2.5-5.5z"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5"/>',
    inbox: '<path d="M3.5 13.5l2.6-7.2A2 2 0 0 1 8 5h8a2 2 0 0 1 1.9 1.3l2.6 7.2V18a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 13.5h5l1.5 2.5h4l1.5-2.5h5"/>',
  };
  function paIcon(name, cls = '') {
    return `<svg class="pa-ico${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PA_ICONS[name] || ''}</svg>`;
  }
  function paFormatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  }
  function paTime(ts) {
    return Number(ts) > 0 ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }

  function renderAssistantWfBar() {
    const bar = $('#collab-assistant-wf-bar');
    const liveDot = $('#collab-wf-live-dot');
    const room = studio.currentRoom;
    const wfRunning = Boolean(room?.running);
    if (liveDot) liveDot.hidden = !wfRunning;
    if (!bar) return;
    const stopTick = () => {
      if (studio.assistantWfTickTimer) {
        clearInterval(studio.assistantWfTickTimer);
        studio.assistantWfTickTimer = 0;
      }
    };
    if (!room || getActiveRoomChannel(room) !== 'assistant') {
      bar.hidden = true;
      stopTick();
      return;
    }
    const qLen = Array.isArray(room.commandQueue) ? room.commandQueue.length : 0;
    const paused = !wfRunning && room.pausedRun;
    if (!wfRunning && !paused && qLen === 0) {
      bar.hidden = true;
      bar.innerHTML = '';
      stopTick();
      return;
    }
    bar.hidden = false;
    const state = wfRunning ? 'running' : (paused ? 'paused' : 'queued');
    const stateLabel = wfRunning ? '后台执行中' : (paused ? '已暂停' : `排队 ${qLen} 项`);
    const stage = wfRunning
      ? String(room.supervisorState?.stage || '正在启动…')
      : (paused ? '可在工作流中断点续跑' : '前序任务完成后自动开始');
    const pct = wfRunning ? Math.max(4, Math.min(99, Number(room.supervisorState?.percent) || 8)) : 0;
    const elapsed = wfRunning && room.runStartedAt ? formatElapsedMmSs(room.runStartedAt) : '';
    const hint = String(room.supervisorState?.summary || room.pausedRun?.prompt || '').replace(/\s+/g, ' ').slice(0, 80);

    bar.className = `collab-assistant-wf-bar is-${state}`;
    bar.innerHTML = `
      <div class="pa-wf-row">
        <span class="pa-wf-state is-${state}"><i class="pa-wf-dot"></i>${esc(stateLabel)}</span>
        <span class="pa-wf-sep" aria-hidden="true"></span>
        <span class="pa-wf-stage" title="${esc(stage)}">${esc(stage)}</span>
        ${hint ? `<span class="pa-wf-hint" title="${esc(hint)}">${esc(hint)}</span>` : '<span class="pa-wf-hint"></span>'}
        ${elapsed ? `<span class="pa-wf-timer" id="collab-awf-timer">${paIcon('clock')}<span>${esc(elapsed)}</span></span>` : ''}
        <div class="pa-wf-actions">
          <button type="button" class="pa-btn ghost sm" id="collab-awf-view-btn">${paIcon('flow')}查看现场</button>
          ${wfRunning ? `<button type="button" class="pa-btn ghost sm is-danger" id="collab-awf-stop-btn" title="仅停止后台工作流，不影响当前助手对话">${paIcon('stop')}停止</button>` : ''}
        </div>
      </div>
      ${wfRunning ? `<div class="pa-wf-track"><div class="pa-wf-fill" style="width:${pct}%"></div></div>` : ''}
    `;
    const viewBtn = $('#collab-awf-view-btn', bar);
    if (viewBtn) viewBtn.onclick = () => setActiveRoomChannel('workflow');
    const stopWfBtn = $('#collab-awf-stop-btn', bar);
    if (stopWfBtn) {
      stopWfBtn.onclick = async () => {
        stopWfBtn.disabled = true;
        try {
          await (window.__collabSendRoomControl ? window.__collabSendRoomControl(room, 'stop') : apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/stop`, { method: 'POST' }));
          room.running = false;
          clearStalePausedUi(room, { running: false });
          renderAssistantWfBar();
          updateRunningUi();
          showToast('已停止后台工作流，助手对话不受影响', 'warn');
        } catch (err) {
          stopWfBtn.disabled = false;
          showToast('停止工作流失败：' + err.message, 'error', 4000);
        }
      };
    }
    if (studio.open && wfRunning && room.runStartedAt && !studio.assistantWfTickTimer) {
      studio.assistantWfTickTimer = setInterval(() => {
        const el = $('#collab-awf-timer span');
        if (!el || !studio.currentRoom?.running || getActiveRoomChannel(studio.currentRoom) !== 'assistant') {
          stopTick();
          return;
        }
        el.textContent = formatElapsedMmSs(studio.currentRoom.runStartedAt);
      }, 1000);
    }
  }

  function paStatusPill(status, label) {
    return `<span class="pa-status is-${esc(status)}"><i></i>${esc(label)}</span>`;
  }

  function paFilesHtml(files = []) {
    if (!files.length) return '';
    return `<div class="pa-files">${files.map((f) => `<span class="pa-file">${paIcon('file')}<code>${esc(f)}</code></span>`).join('')}</div>`;
  }

  function buildAssistantProposalCard(prop, room) {
    const card = document.createElement('div');
    const status = prop.status || 'pending';
    card.className = `pa-card pa-dispatch is-${status}`;
    card.dataset.proposalId = prop.id;
    const isPending = status === 'pending';
    const isDispatched = status === 'dispatched';
    const isCancelled = status === 'cancelled';
    const statusLabel = isPending
      ? '待确认'
      : (isDispatched ? (prop.queued ? '已入队' : (prop.autoDispatched ? '自动派发' : '已派发')) : (isCancelled ? '已忽略' : '派发中'));
    const ctxCount = (prop.facts || []).length + (prop.rejectedApproaches || []).length + (prop.constraints || []).length;
    const listSec = (title, arr) => (arr && arr.length)
      ? `<div class="pa-ctx-sec"><div class="pa-ctx-title">${esc(title)}</div><ul>${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`
      : '';

    card.innerHTML = `
      <div class="pa-card-head">
        <span class="pa-card-kicker">${paIcon('flow')}工作流派发单</span>
        ${paStatusPill(status, statusLabel)}
      </div>
      <div class="pa-card-title">${esc(prop.title || '未命名任务')}</div>
      ${prop.reason ? `<div class="pa-card-reason">${esc(prop.reason)}</div>` : ''}
      ${(isPending && prop.autoDispatchDegradedReason) ? `<div class="pa-degrade-hint">${paIcon('shield')}<span>${esc(prop.autoDispatchDegradedReason)}</span></div>` : ''}
      ${isPending ? `
        <label class="pa-field">
          <span class="pa-field-label">任务目标</span>
          <textarea class="pa-input collab-dc-goal" rows="2">${esc(prop.goal || '')}</textarea>
        </label>
        <label class="pa-field">
          <span class="pa-field-label">验收标准</span>
          <input type="text" class="pa-input collab-dc-acc" value="${esc(prop.acceptance || '')}" placeholder="例如：npm test 全部通过">
        </label>
      ` : `
        <dl class="pa-kv">
          <dt>目标</dt><dd>${esc(prop.goal || '')}</dd>
          ${prop.acceptance ? `<dt>验收</dt><dd>${esc(prop.acceptance)}</dd>` : ''}
        </dl>
      `}
      ${paFilesHtml(prop.filesHint || [])}
      ${ctxCount ? `
        <details class="pa-details">
          <summary>
            <span>已整理上下文</span>
            <span class="pa-details-meta">事实 ${(prop.facts || []).length} · 避坑 ${(prop.rejectedApproaches || []).length} · 约束 ${(prop.constraints || []).length}</span>
            ${prop.workspaceRevision ? `<span class="pa-rev">${esc(prop.workspaceRevision)}</span>` : ''}
          </summary>
          <div class="pa-ctx">
            ${listSec('已查明事实', prop.facts)}
            ${listSec('已排除方向', prop.rejectedApproaches)}
            ${listSec('约束边界', prop.constraints)}
          </div>
        </details>
      ` : ''}
      <div class="pa-card-foot">
        ${isPending ? `
          <label class="pa-switch" title="默认按复杂度智能分流以节省额度；开启后强制拉起全员深度协作">
            <input type="checkbox" class="collab-dc-force-chk"${prop.forceFullWorkflow ? ' checked' : ''}>
            <span class="pa-switch-track"><span class="pa-switch-thumb"></span></span>
            <span>全员深度协作</span>
          </label>
          <div class="pa-card-actions">
            <button type="button" class="pa-btn ghost collab-dc-cancel">忽略</button>
            <button type="button" class="pa-btn primary collab-dc-go">派发给工作流${paIcon('arrow')}</button>
          </div>
        ` : (isDispatched ? `
          <span class="pa-card-meta">${prop.dispatchedRunId ? `任务 ${esc(prop.dispatchedRunId)}` : (prop.queued ? '等待前序任务完成' : '')}${prop.dispatchedAt ? ` · ${esc(paTime(prop.dispatchedAt))}` : ''}</span>
          <button type="button" class="pa-btn ghost collab-dc-jump">查看工作流${paIcon('arrow')}</button>
        ` : '<span class="pa-card-meta">已忽略，不会修改任何代码</span>')}
      </div>
    `;

    const goBtn = $('.collab-dc-go', card);
    if (goBtn) {
      goBtn.onclick = async () => {
        const goalVal = ($('.collab-dc-goal', card)?.value || '').trim();
        const accVal = ($('.collab-dc-acc', card)?.value || '').trim();
        const forceFull = Boolean($('.collab-dc-force-chk', card)?.checked);
        if (!goalVal) {
          showToast('任务目标不能为空', 'warn');
          return;
        }
        const origHtml = goBtn.innerHTML;
        goBtn.disabled = true;
        goBtn.textContent = '派发中…';
        try {
          await dispatchAssistantProposalUi(room, prop.id, { goal: goalVal, acceptance: accVal, forceFullWorkflow: forceFull });
        } catch (err) {
          goBtn.disabled = false;
          goBtn.innerHTML = origHtml;
          showToast('派发失败：' + err.message, 'error', 4500);
        }
      };
    }
    const cancelBtn = $('.collab-dc-cancel', card);
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        cancelBtn.disabled = true;
        try {
          await cancelAssistantProposalUi(room, prop.id);
        } catch (err) {
          cancelBtn.disabled = false;
          showToast('操作失败：' + err.message, 'error');
        }
      };
    }
    const jumpBtn = $('.collab-dc-jump', card);
    if (jumpBtn) jumpBtn.onclick = () => setActiveRoomChannel('workflow');
    return card;
  }

  function renderAssistantMessageBodyHtml(m) {
    const raw = String(m?.text || '');
    if (m?.status === 'streaming') {
      if (!raw.trim()) {
        return '<span class="pa-typing" aria-label="思考中"><i></i><i></i><i></i></span>';
      }
      const fenceIdx = raw.search(/```(?:comfy-action|assistant-dispatch|assistant-config|json\s*\{[\s\S]*"action"\s*:\s*"dispatch_workflow")/i);
      if (fenceIdx >= 0) {
        const prefix = raw.slice(0, fenceIdx).trim();
        const sliceTail = raw.slice(fenceIdx);
        const isComfy = /^```comfy-action/i.test(sliceTail);
        const isCfg = /^```assistant-config/i.test(sliceTail);
        const hint = isComfy ? '正在整理 ComfyUI 工作流调整方案' : (isCfg ? '正在整理工作流配置方案' : '正在整理工作流派发单');
        return `${prefix ? renderSimpleMarkdown(prefix) : ''}<div class="pa-drafting">${paIcon(isComfy || isCfg ? 'spark' : 'flow')}${hint}<span class="pa-typing sm"><i></i><i></i><i></i></span></div>`;
      }
    }
    return renderSimpleMarkdown(raw);
  }

  function buildAssistantDigestCard(m) {
    const d = m.digest || {};
    const status = d.status || 'passed';
    const row = document.createElement('div');
    row.className = 'pa-row is-agent is-digest';
    row.dataset.amsgId = m.id;
    const label = status === 'passed' ? '交付完成' : (status === 'paused' ? '已暂停' : (status === 'stopped' ? '已中止' : '未通过'));
    const stats = [
      d.verdict ? ['结论', d.verdict] : null,
      d.durationSec > 0 ? ['耗时', paFormatDuration(d.durationSec)] : null,
      (d.changedFiles || []).length ? ['改动', `${d.changedFiles.length} 个文件`] : null,
      d.tokenSummary ? ['用量', d.tokenSummary] : null,
    ].filter(Boolean);
    row.innerHTML = `
      <div class="pa-avatar is-system">${paIcon('inbox')}</div>
      <div class="pa-main">
        <div class="pa-meta"><b>工作流回报</b><span class="pa-time">${esc(paTime(m.createdAt))}</span></div>
        <div class="pa-card pa-digest is-${esc(status)}">
          <div class="pa-card-head">
            <span class="pa-card-kicker">${paIcon('check')}工作流交卷</span>
            ${paStatusPill(status, label)}
          </div>
          <div class="pa-card-title">${esc(d.title || '后台工作流任务')}</div>
          ${stats.length ? `<div class="pa-stats">${stats.map(([k, v]) => `<div class="pa-stat"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>` : ''}
          ${d.summary ? `<div class="pa-digest-summary collab-msg-body">${renderSimpleMarkdown(d.summary)}</div>` : ''}
          ${paFilesHtml(d.changedFiles || [])}
          ${d.verification ? `<div class="pa-verify">${paIcon('shield')}<span>${esc(d.verification)}</span></div>` : ''}
          <div class="pa-card-foot">
            <span class="pa-card-meta">已同步至助手记忆，可直接追问</span>
            <button type="button" class="pa-btn ghost" data-jump-workflow="1">查看详情${paIcon('arrow')}</button>
          </div>
        </div>
      </div>
    `;
    const jb = $('[data-jump-workflow]', row);
    if (jb) jb.onclick = () => setActiveRoomChannel('workflow');
    return row;
  }

  function renderAssistantWelcome(aStream, room, lead) {
    const leadName = lead?.name || '个人助手';
    const leadModel = lead?.activeScheduledModel || lead?.model || lead?.kind || '';
    const workerCount = (room.members || []).filter((m) => m && m.enabled !== false && m.role !== 'lead').length;
    if (!lead) {
      aStream.innerHTML = `
        <div class="pa-hero">
          <h2 class="pa-hero-title">先给助手选一个模型</h2>
          <p class="pa-hero-sub">添加一位成员作为<b>主控</b>，由它回答问题、安排分工。</p>
          <div class="pa-card-actions" style="justify-content:center;margin-top:14px;">
            <button type="button" class="pa-btn primary" id="pa-bind-lead-btn">${paIcon('spark')}选择助手模型</button>
          </div>
        </div>
      `;
      const bindBtn = $('#pa-bind-lead-btn', aStream);
      if (bindBtn) {
        bindBtn.onclick = () => {
          const ws = $('#workspace-collab');
          if (ws && window.innerWidth >= 1081) ws.classList.remove('inspector-collapsed');
          else ws?.classList.add('show-inspector');
          studio.paInsUserCollapsed = false;
          setActiveTab('roster');
          renderInspectorBody();
        };
      }
      return;
    }
    const creative = isCreativeRoom(room);
    const suggestions = creative
      ? [
          ['spark', '润色提示词', '调整光影和画面氛围', '帮我查看当前工作流的参数与提示词，针对画面质感、光影和人物细节给出更棒的修改方案'],
          ['compass', '选择 LoRA', '匹配触发词与权重', '看看我本机现在有哪些可用的 LoRA？帮我挑适合当前工作流的挂载并配上触发词'],
          ['shield', '检查显存', '按显存调整参数', '检查当前工作流的显存预算和参数配置，如有爆显存风险请帮我适配优化'],
          ['flow', '准备出图', '确认参数后生成', '帮我把采样步数和 CFG 调到推荐值，并生成一张确认出图卡准备试跑'],
        ]
      : [
          ['flow', '帮我配置工作流', '按项目和预算配好成员、模型与分工', '帮我按这个项目配一套性价比高的工作流：强模型只做主控和难点，简单活交给轻量模型，审查用独立模型'],
          ['shield', '设置用量上限', '单次任务超出预算自动暂停', '帮我把单次任务的 Token 预算设置为 300 万，超了就暂停'],
          ['bug', '排查一个问题', '贴上报错或现象，一起定位根因', '我遇到了一个问题，想先和你一起排查原因再决定怎么修：'],
          ['spark', '拆解新功能', '方案、涉及文件与验收，一步到位', '我想新增一个功能，先帮我拆解方案和涉及文件，最后生成工作流派发单：'],
        ];
    aStream.innerHTML = `
      <div class="pa-hero">
        <div class="pa-hero-avatar">${memberAvatarHtml(leadName, 'lead', '', false, lead)}</div>
        <h2 class="pa-hero-title">${creative ? '今天想创作什么？' : '有什么可以帮你？'}</h2>
        <p class="pa-hero-sub">${creative
          ? `告诉我想要的画面，或选择下方操作。`
          : `我是「${esc(leadName)}」，${esc(room.name || '当前项目')}的个人助手。日常问题直接问我；工作流的成员、模型、分工、审查和预算也交给我来配；需要改代码时，我会整理成派发单交给后台工作流执行。`}</p>
        <div class="pa-hero-chips">
          ${leadModel ? `<span class="pa-chip"><i class="pa-chip-dot"></i>${esc(leadModel)}</span>` : ''}
          ${creative
            ? `<span class="pa-chip">${paIcon('spark')}${room.comfyWorkflowId ? `工作流已绑定` : '待绑定工作流'}</span><span class="pa-chip">${paIcon('shield')}调参可撤销 · 出图需确认</span>`
            : `<span class="pa-chip">${paIcon('shield')}只读模式</span><span class="pa-chip">${paIcon('flow')}${workerCount > 0 ? `${workerCount} 位工作流成员待命` : '工作流随时待命'}</span>`}
        </div>
        <div class="pa-suggest-grid">
          ${suggestions.map(([icon, title, desc, prompt]) => `
            <button type="button" class="pa-suggest" data-starter="${esc(prompt)}">
              <span class="pa-suggest-ico">${paIcon(icon)}</span>
              <span class="pa-suggest-text"><b>${esc(title)}</b><small>${esc(desc)}</small></span>
            </button>
          `).join('')}
        </div>
        <div class="pa-flow-steps" aria-label="工作方式" ${creative ? 'hidden style="display:none"' : ''}>
          ${creative
            ? `<span><em>1</em>同步工作流与显卡</span><i></i><span><em>2</em>自然语言调参/挂 LoRA</span><i></i><span><em>3</em>确认出图</span><i></i><span><em>4</em>成品回看优化</span>`
            : `<span><em>1</em>对话分析</span><i></i><span><em>2</em>配置与派发</span><i></i><span><em>3</em>后台执行</span><i></i><span><em>4</em>交卷回报</span>`}
        </div>
      </div>
    `;
    aStream.querySelectorAll('[data-starter]').forEach((btn) => {
      btn.onclick = () => {
        const ta = $('#collab-prompt');
        if (!ta) return;
        ta.value = btn.getAttribute('data-starter') || '';
        syncPromptHeight(ta);
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      };
    });
  }

  function renderAssistantStream() {
    const aStream = $('#collab-assistant-stream');
    const room = studio.currentRoom;
    if (!aStream || !room) return;
    const th = ensureClientAssistantThread(room);
    const members = room.members || [];
    const lead = members.find((m) => m && m.role === 'lead' && m.enabled !== false) || members.find((m) => m && m.enabled !== false) || null;
    if (!th.messages.length) {
      aStream.classList.add('is-empty');
      renderAssistantWelcome(aStream, room, lead);
      return;
    }
    aStream.classList.remove('is-empty');
    const nearBottom = isStreamNearBottom(aStream, 160);
    const frag = document.createDocumentFragment();
    const col = document.createElement('div');
    col.className = 'pa-thread';
    for (const m of th.messages) {
      if (m.type === 'digest' && m.digest) {
        col.appendChild(buildAssistantDigestCard(m));
        continue;
      }
      if (m.type === 'config') {
        const change = th.configChanges?.[m.configChangeId];
        const row = document.createElement('div');
        row.className = 'pa-row is-agent is-config';
        row.dataset.amsgId = m.id;
        row.innerHTML = `
          <div class="pa-avatar is-system">${paIcon('spark')}</div>
          <div class="pa-main">
            <div class="pa-meta"><b>工作流配置</b><span class="pa-time">${esc(paTime(m.createdAt))}</span></div>
          </div>
        `;
        if (change) $('.pa-main', row).appendChild(buildAssistantConfigCard(change, room));
        else $('.pa-main', row).insertAdjacentHTML('beforeend', `<div class="pa-card-reason">${esc(m.text || '')}</div>`);
        col.appendChild(row);
        continue;
      }
      if (m.type === 'comfy') {
        const act = th.comfyActions?.[m.comfyActionId];
        const row = document.createElement('div');
        row.className = 'pa-row is-agent is-config is-comfy';
        row.dataset.amsgId = m.id;
        row.innerHTML = `
          <div class="pa-avatar is-system">${paIcon('spark')}</div>
          <div class="pa-main">
            <div class="pa-meta"><b>创作工作流</b><span class="pa-time">${esc(paTime(m.createdAt))}</span></div>
          </div>
        `;
        if (act) $('.pa-main', row).appendChild(buildAssistantComfyCard(act, room));
        else $('.pa-main', row).insertAdjacentHTML('beforeend', `<div class="pa-card-reason">${esc(m.text || '')}</div>`);
        col.appendChild(row);
        continue;
      }
      if (m.type === 'system') {
        const n = document.createElement('div');
        n.className = 'pa-notice';
        n.dataset.amsgId = m.id;
        n.innerHTML = `<span class="pa-notice-line"></span><span class="pa-notice-text">${esc(String(m.text || '').replace(/^[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\uFE0F?\s*/u, ''))}</span><span class="pa-notice-line"></span>`;
        col.appendChild(n);
        continue;
      }
      const row = document.createElement('div');
      row.dataset.amsgId = m.id;
      if (m.type === 'user') {
        row.className = 'pa-row is-user';
        const attChips = Array.isArray(m.attachments) && m.attachments.length
          ? `<div class="pa-user-atts">${m.attachments.map((a) => `<span class="pa-file" title="附件仅用于本轮只读分析，原件已自动清理">${paIcon('file')}<span>${a.isImage ? '[图片] ' : ''}${esc(a.name || '附件')}</span></span>`).join('')}</div>`
          : '';
        row.innerHTML = `
          <div class="pa-bubble collab-msg-body">${attChips}${renderSimpleMarkdown(String(m.text || ''))}</div>
          <span class="pa-time">${esc(paTime(m.createdAt))}</span>
        `;
      } else {
        const senderMember = members.find((x) => x.id === m.senderId) || lead;
        row.className = `pa-row is-agent${m.status === 'error' ? ' is-error' : ''}${m.status === 'streaming' ? ' is-streaming' : ''}`;
        row.innerHTML = `
          <div class="pa-avatar">${memberAvatarHtml(m.senderName || lead?.name || '助手', 'lead', m.status === 'streaming' ? 'running' : '', true, senderMember)}</div>
          <div class="pa-main">
            <div class="pa-meta">
              <b>${esc(m.senderName || lead?.name || '个人助手')}</b>
              ${m.status === 'stopped' ? '<span class="pa-tag">已停止</span>' : ''}
              <span class="pa-time">${esc(paTime(m.createdAt))}</span>
            </div>
            <div class="pa-body collab-msg-body">${renderAssistantMessageBodyHtml(m)}</div>
          </div>
        `;
        wireCodeCopyButtons(row);
        if (m.proposalId && th.proposals?.[m.proposalId]) {
          $('.pa-main', row).appendChild(buildAssistantProposalCard(th.proposals[m.proposalId], room));
        }
      }
      col.appendChild(row);
    }
    frag.appendChild(col);
    aStream.replaceChildren(frag);
    if (nearBottom || th.running) aStream.scrollTop = aStream.scrollHeight;
  }

  function syncRoomChannelUi() {
    const room = studio.currentRoom;
    const avail = isAssistantChannelAvailable(room);
    const ch = getActiveRoomChannel(room);
    const isAssistant = avail && ch === 'assistant';
    const wsEl = $('#workspace-collab');
    wsEl?.classList.toggle('is-pa-channel', isAssistant);
    // 助手视图默认收起右侧工作流面板，让对话区更清爽；切回工作流时恢复（只恢复由这里自动收起的那次）。
    // 助手优先：对话占主区域，右侧保留「进度与成果 / 成员与模型 / 后台小窗」面板；仅当用户在助手视图里手动收起才保持收起。
    if (wsEl && window.innerWidth >= 1081) {
      if (isAssistant && studio.paInsUserCollapsed === true) {
        wsEl.classList.add('inspector-collapsed');
      } else if (isAssistant && wsEl.classList.contains('inspector-collapsed') && studio.paInsUserCollapsed !== true) {
        wsEl.classList.remove('inspector-collapsed');
      }
      studio.paAutoCollapsedIns = false;
    }
    const seg = $('#collab-channel-seg');
    if (seg) {
      seg.hidden = !avail;
      seg.querySelectorAll('[data-room-channel]').forEach((btn) => {
        const active = btn.getAttribute('data-room-channel') === ch;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    }
    const wfStream = $('#collab-stream');
    const aStream = $('#collab-assistant-stream');
    if (wfStream) wfStream.hidden = isAssistant;
    if (aStream) aStream.hidden = !isAssistant;
    const wfSupBar = $('#collab-supervisor-bar');
    const wfPhaseBar = $('#collab-phase-bar');
    const wfMentionBar = $('#collab-mention-bar');
    const wfModeBar = $('#collab-composer-modebar');
    const aModeBar = $('#collab-assistant-modebar');
    if (wfSupBar) wfSupBar.classList.toggle('is-assistant-hidden', isAssistant);
    if (wfPhaseBar) wfPhaseBar.classList.toggle('is-assistant-hidden', isAssistant);
    if (wfMentionBar) wfMentionBar.hidden = false;
    renderMentionBar();
    if (wfModeBar) wfModeBar.hidden = isAssistant;
    const creative = isCreativeRoom(room);
    if (aModeBar) {
      aModeBar.hidden = !isAssistant;
      const kbButton = aModeBar.querySelector('#collab-private-knowledge');
      if (kbButton) {
        kbButton.hidden = !room?.id || studio.harnesses?.localExecution === false || !window.AgentChatLocalKB;
        kbButton.onclick = () => window.AgentChatLocalKB?.openRoom(room.id);
      }
      const pill = aModeBar.querySelector('.collab-assistant-mode-pill');
      const csPerm = String(room?.assistantComfyPermission || (room?.comfyStudioEnabled ? 'observe' : '')) || 'observe';
      const csPermEl = aModeBar.querySelector('#collab-cs-perm');
      if (csPermEl) {
        csPermEl.hidden = !creative;   // 创作室一律显示权限切换（房间对象缺字段时默认「观察」）
        csPermEl.querySelectorAll('button[data-perm]').forEach((b) => b.classList.toggle('active', b.dataset.perm === csPerm));
      }
      let csWfWrap = aModeBar.querySelector('#collab-cs-wf-switch');
      if (!csWfWrap && csPermEl) {
        csWfWrap = document.createElement('label');
        csWfWrap.id = 'collab-cs-wf-switch';
        csWfWrap.title = '在同一个创作室助手下随时切换目标工作流';
        csWfWrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.04);font-size:11.5px;color:var(--text-2,#c9cde0);max-width:240px;';
        csWfWrap.innerHTML = '<span style="opacity:.72;flex-shrink:0;">工作流</span><select id="collab-cs-wf-select" style="background:transparent;border:none;color:inherit;font-size:11.5px;outline:none;cursor:pointer;max-width:175px;text-overflow:ellipsis;"></select>';
        csPermEl.insertAdjacentElement('afterend', csWfWrap);
        const sel = csWfWrap.querySelector('#collab-cs-wf-select');
        sel.addEventListener('change', async () => {
          const curRoom = studio.currentRoom;
          const nextWfId = String(sel.value || '').trim();
          if (!curRoom || !nextWfId || nextWfId === curRoom.comfyWorkflowId) return;
          sel.disabled = true;
          try {
            const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(curRoom.id)}`, {
              method: 'PUT',
              body: JSON.stringify({ comfyStudioEnabled: true, comfyWorkflowId: nextWfId }),
            });
            if (res?.room) studio.currentRoom = { ...res.room, isRemote: false };
            else studio.currentRoom.comfyWorkflowId = nextWfId;
            const pickedName = (studio._creativeWfList || []).find((w) => w.id === nextWfId)?.name || nextWfId;
            renderRoomsList();
            renderRoomHeader();
            renderInspectorBody();
            if (studio.currentRoom?.id) window.AgentChatComfyStudio?.refreshCollabPanel?.(studio.currentRoom.id);
            showToast(`已切换工作流：${pickedName}（同一助手继续对话）`, 'ok');
          } catch (err) {
            showToast(`切换工作流失败：${err?.message || err}`, 'error');
            sel.value = curRoom.comfyWorkflowId || '';
          } finally {
            sel.disabled = false;
          }
        });
      }
      if (csWfWrap) {
        csWfWrap.style.display = creative ? 'inline-flex' : 'none';
        if (creative) {
          const sel = csWfWrap.querySelector('#collab-cs-wf-select');
          const fillOpts = (list) => {
            if (!sel || !Array.isArray(list)) return;
            const curId = String(studio.currentRoom?.comfyWorkflowId || '');
            const sig = list.map((w) => `${w.id}:${w.name}`).join('|') + '||' + curId;
            if (sel.dataset.sig === sig) return;
            sel.dataset.sig = sig;
            sel.innerHTML = list.length
              ? list.map((w) => `<option value="${esc(w.id)}" ${w.id === curId ? 'selected' : ''} style="background:#1b1d26;color:#eef0fa;">${w.kind === 'video' ? '🎬 ' : '🖼️ '}${esc(w.name)}</option>`).join('')
              : '<option value="">暂无工作流</option>';
          };
          if (Array.isArray(studio._creativeWfList) && studio._creativeWfList.length) fillOpts(studio._creativeWfList);
          const now = Date.now();
          if (!studio._creativeWfLoading && (!studio._creativeWfAt || now - studio._creativeWfAt > 15000)) {
            studio._creativeWfLoading = true;
            apiJson('/api/collab/comfy/workflows').then((r) => {
              studio._creativeWfList = Array.isArray(r?.workflows) ? r.workflows : [];
              studio._creativeWfAt = Date.now();
              fillOpts(studio._creativeWfList);
            }).catch(() => {}).finally(() => { studio._creativeWfLoading = false; });
          }
        }
      }
      if (pill) {
        const permHint = csPerm === 'auto' ? '直接改、直接出图、自动看图修正' : csPerm === 'assist' ? '改动经你确认后生效' : '只看图，改动先出方案卡';
        pill.innerHTML = creative
          ? `${paIcon('spark')}${permHint}<span title="前端构建号" style="opacity:.4;font-size:10px;margin-left:6px">1222-1930</span>`
          : `${paIcon('shield')}只读助手<em>·</em>改代码先出派发单，改配置可一键撤销`;
      }
      const autoDispWrap = aModeBar.querySelector('.pa-autodisp-switch');
      if (autoDispWrap) autoDispWrap.hidden = creative;
      const autoCfgLbl = aModeBar.querySelector('.pa-autocfg-switch > span:last-child');
      if (autoCfgLbl) autoCfgLbl.textContent = creative ? '低风险调参直接生效' : '低风险配置直接生效';
    }
    if (aModeBar && !aModeBar.dataset.permWired) {
      aModeBar.dataset.permWired = '1';
      aModeBar.addEventListener('click', async (e) => {
        const btn = e.target?.closest?.('#collab-cs-perm button[data-perm]');
        if (!btn || !studio.currentRoom) return;
        const v = btn.dataset.perm;
        try {
          await apiJson(`/api/collab/rooms/${encodeURIComponent(studio.currentRoom.id)}/assistant-settings`, { method: 'POST', body: JSON.stringify({ comfyPermission: v }) });
          studio.currentRoom.assistantComfyPermission = v;
          showToast(v === 'auto' ? '助手已切到「全自动」：会直接改工作流、出图并自己看图迭代' : v === 'assist' ? '助手已切到「助手」：可以修改，每次改动需你确认' : '助手已切到「观察」：只能看图和读取工作流', v === 'auto' ? 'warn' : 'ok');
          syncRoomChannelUi();
          renderAssistantStream?.();
        } catch (err) { showToast(`权限保存失败：${err?.message || err}`, 'error'); }
      });
    }
    const autoChk = $('#collab-assistant-autodisp-chk');
    if (autoChk && room) {
      autoChk.checked = ensureClientAssistantThread(room).dispatchMode === 'auto';
    }
    const autoCfgChk = $('#collab-assistant-autocfg-chk');
    if (autoCfgChk && room) {
      autoCfgChk.checked = ensureClientAssistantThread(room).configMode !== 'confirm';
    }
    const insTabsEl = $('#collab-ins-tabs');
    if (insTabsEl) {
      const delivBtn = insTabsEl.querySelector('button[data-tab="deliverable"]');
      if (delivBtn) delivBtn.textContent = isAssistant ? '进度与成果' : '最终成果';
    }
    renderAssistantWfBar();
    if (isAssistant) renderAssistantStream();
    updateRunningUi();
  }

  async function sendAssistantMessage() {
    const room = studio.currentRoom;
    const ta = $('#collab-prompt');
    if (!room || !ta) return;
    if ((studio.pendingAttachments || []).some((item) => item.loading)) {
      showToast('附件正在读取，请稍后发送', 'warn');
      return;
    }
    const text = ta.value.trim();
    const sentAtts = (studio.pendingAttachments || []).slice();
    if (!text && !sentAtts.length) return;
    const th = ensureClientAssistantThread(room);
    if (th.running) {
      showToast('助手正在回复上一条消息，请稍候或点「停止」', 'warn');
      return;
    }
    ta.value = '';
    syncPromptHeight(ta);
    if (sentAtts.length) {
      studio.pendingAttachments = studio.pendingAttachments.filter((item) => !sentAtts.includes(item));
      renderAttachBar();
    }
    th.running = true;
    updateRunningUi();
    try {
      const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-chat`, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          ...(sentAtts.length ? { attachments: sentAtts.map(({ name, data }) => ({ name, data })) } : {}),
        }),
      });
      th.activeTurnId = res?.turnId || '';
      if (res?.userMessage && !th.messages.some((x) => x.id === res.userMessage.id)) {
        th.messages.push(res.userMessage);
      }
      if (res?.assistantMessage && !th.messages.some((x) => x.id === res.assistantMessage.id)) {
        th.messages.push(res.assistantMessage);
      }
      renderAssistantStream();
      updateRunningUi();
    } catch (err) {
      th.running = false;
      ta.value = text;
      syncPromptHeight(ta);
      if (sentAtts.length) {
        studio.pendingAttachments = [...sentAtts, ...(studio.pendingAttachments || [])];
        renderAttachBar();
      }
      updateRunningUi();
      showToast('发送给个人助手失败：' + err.message, 'error', 4500);
    }
  }

  async function stopAssistantTurn() {
    const room = studio.currentRoom;
    if (!room) return;
    const th = ensureClientAssistantThread(room);
    try {
      await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-stop`, {
        method: 'POST',
        body: JSON.stringify({ turnId: th.activeTurnId || '' }),
      });
      th.running = false;
      th.activeTurnId = '';
      updateRunningUi();
      showToast('已停止当前助手回复', 'warn');
    } catch (err) {
      showToast('停止失败：' + err.message, 'error');
    }
  }

  async function dispatchAssistantProposalUi(room, proposalId, edits = {}) {
    const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-dispatch`, {
      method: 'POST',
      body: JSON.stringify({ proposalId, ...edits }),
    });
    const th = ensureClientAssistantThread(room);
    if (res?.proposal?.id) th.proposals[res.proposal.id] = res.proposal;
    if (res?.noteMessage && !th.messages.some((x) => x.id === res.noteMessage.id)) {
      th.messages.push(res.noteMessage);
    }
    if (!res?.queued) {
      room.running = true;
      room.runStartedAt = Date.now();
      trackRunningRoom(room.id, room.name || '协作室', room.deliverable?.version || 0);
    }
    renderAssistantStream();
    renderAssistantWfBar();
    updateRunningUi();
    showToast(res?.queued ? '已加入后台工作流排队队列' : '🚀 已派发给后台工作流执行', 'ok', 3500);
  }

  async function cancelAssistantProposalUi(room, proposalId) {
    const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-cancel`, {
      method: 'POST',
      body: JSON.stringify({ proposalId }),
    });
    const th = ensureClientAssistantThread(room);
    if (res?.proposal?.id) th.proposals[res.proposal.id] = res.proposal;
    renderAssistantStream();
  }

  async function resetAssistantThreadUi() {
    const room = studio.currentRoom;
    if (!room) return;
    if (!confirm('确认清空当前个人助手对话与助手独立记忆吗？（不会影响工作流历史和交付记录）')) return;
    try {
      await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-reset`, { method: 'POST' });
      const th = ensureClientAssistantThread(room);
      th.messages = [];
      th.proposals = {};
      th.configChanges = {};
      th.comfyActions = {};
      th.running = false;
      th.activeTurnId = '';
      renderAssistantStream();
      updateRunningUi();
      showToast('已清空个人助手对话与独立记忆', 'ok');
    } catch (err) {
      showToast('清空失败：' + err.message, 'error');
    }
  }

  function renderMessages({ preserveScroll = false } = {}) {
    const stream = $('#collab-stream');
    if (!stream) return;
    if (studio.deltaFlushTimer) {
      clearTimeout(studio.deltaFlushTimer);
      studio.deltaFlushTimer = 0;
    }
    studio.deltaQueue.clear();
    const msgs = studio.currentRoom?.messages || [];
    if (!msgs.length) {
      const allMembers = studio.currentRoom?.members || [];
      const enabledCount = allMembers.filter((m) => m && m.enabled !== false).length;
      if (studio.currentRoom && !studio.currentRoom.isRemote && enabledCount === 0) {
        stream.innerHTML = `
          <div class="collab-empty-card">
            <h3>先选一位成员</h3>
            <p>选一个已有助手，或连接新模型。保存后就能开始协作。</p>
            <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
              <button type="button" class="collab-btn primary" id="empty-pick-models">选择成员与模型</button>
              <button type="button" class="collab-btn" id="empty-guide-btn">📖 查看说明书</button>
            </div>
          </div>
        `;
        $('#empty-pick-models', stream)?.addEventListener('click', () => {
          setActiveTab('roster');
          $('#workspace-collab')?.classList.add('show-inspector');
          renderInspectorBody();
        });
        $('#empty-guide-btn', stream)?.addEventListener('click', () => openCollabGuideModal());
      } else {
        stream.innerHTML = `
          <div class="collab-empty-card">
            <h3>团队已就位</h3>
            <p>已启用 <b>${enabledCount}</b> 位成员。写下目标和验收要求，随时可以开始。</p>
          </div>
        `;
      }
      updateJumpBottomBtn(false);
      renderLiveWorkerLanes();
      return;
    }
    const members = studio.currentRoom?.members || [];
    const roomId = studio.currentRoom?.id || '';
    const limit = Math.max(40, Number(studio.visibleMsgLimit) || 40);
    const startIdx = Math.max(0, msgs.length - limit);
    const totalMsgs = Math.max(msgs.length, Number(studio.currentRoom?.totalMessages) || msgs.length);
    const hiddenCount = Math.max(startIdx, totalMsgs - msgs.length + startIdx);
    const frag = document.createDocumentFragment();
    if (hiddenCount > 0) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'collab-load-more-btn';
      moreBtn.textContent = `📜 展开更早的 ${hiddenCount} 条历史消息`;
      moreBtn.onclick = async () => {
        const prevFromBottom = stream.scrollHeight - stream.scrollTop;
        if (studio.currentRoom?.isRemote && studio.currentRoom?.messagesTruncated) {
          moreBtn.disabled = true;
          moreBtn.textContent = '⏳ 正在加载全部历史消息…';
          try {
            const fullData = await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/snapshot`);
            if (studio.currentRoom?.id === roomId && fullData?.room) {
              studio.currentRoom.messages = fullData.room.messages || [];
              studio.currentRoom.totalMessages = studio.currentRoom.messages.length;
              studio.currentRoom.messagesTruncated = false;
              rememberRemoteRoom(roomId, { ...studio.currentRoom, _meta: fullData.meta || studio.remoteRoomMeta || null });
            }
          } catch {
            moreBtn.disabled = false;
            moreBtn.textContent = `📜 展开更早的 ${hiddenCount} 条历史消息`;
            return;
          }
        }
        studio.visibleMsgLimit = limit + 40;
        renderMessages({ preserveScroll: true });
        stream.scrollTop = Math.max(0, stream.scrollHeight - prevFromBottom);
        updateJumpBottomBtn(false);
      };
      frag.appendChild(moreBtn);
    }
    for (const m of msgs.slice(startIdx)) {
      frag.appendChild(buildMessageNode(m, members, roomId));
    }
    stream.replaceChildren(frag);
    if (!preserveScroll) {
      scrollStreamToBottom(stream);
      stream.querySelectorAll('img').forEach((img) => {
        if (img.complete) return;
        img.addEventListener('load', () => {
          if (stream.isConnected && studio.streamPinnedToBottom) {
            studio._programmaticScrollUntil = Date.now() + 260;
            stream.scrollTop = stream.scrollHeight;
            updateJumpBottomBtn(false);
          }
        }, { once: true });
      });
    } else {
      updateJumpBottomBtn(false);
    }
    renderLiveWorkerLanes();
    if (studio.search?.open && studio.search.query) {
      applySearchHighlightsOnDom({ jumpFirst: false });
    }
  }

  function escapeRegExpForSearch(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function clearStreamSearchHighlights(streamEl) {
    const stream = streamEl || $('#collab-stream');
    if (!stream) return;
    stream.querySelectorAll('mark.collab-search-hit').forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      parent.normalize();
    });
  }

  function highlightElementTextNodes(rootEl, re, hitsOut) {
    if (!rootEl || !re) return;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p || p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.classList.contains('collab-search-hit')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const textNodes = [];
    let cur;
    while ((cur = walker.nextNode())) textNodes.push(cur);
    for (const tNode of textNodes) {
      const val = tNode.nodeValue || '';
      re.lastIndex = 0;
      if (!re.test(val)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      let m;
      while ((m = re.exec(val))) {
        if (!m[0]) break;
        if (m.index > lastIdx) frag.appendChild(document.createTextNode(val.slice(lastIdx, m.index)));
        const mark = document.createElement('mark');
        mark.className = 'collab-search-hit';
        mark.textContent = m[0];
        frag.appendChild(mark);
        hitsOut.push(mark);
        lastIdx = m.index + m[0].length;
      }
      if (lastIdx < val.length) frag.appendChild(document.createTextNode(val.slice(lastIdx)));
      tNode.parentNode?.replaceChild(frag, tNode);
    }
  }

  function applySearchHighlightsOnDom({ jumpFirst = true } = {}) {
    const stream = $('#collab-stream');
    const countEl = $('#collab-search-count');
    const extraEl = $('#collab-search-extra');
    if (!stream) return;
    clearStreamSearchHighlights(stream);
    const q = String(studio.search?.query || '').trim();
    const scope = studio.search?.scope || 'all';
    if (!q) {
      studio.search.hits = [];
      studio.search.activeIdx = -1;
      if (countEl) countEl.textContent = '0/0';
      if (extraEl) { extraEl.hidden = true; extraEl.replaceChildren(); }
      return;
    }
    const re = new RegExp(escapeRegExpForSearch(q), 'gi');
    const hits = [];
    const msgs = studio.currentRoom?.messages || [];
    const msgTypeById = new Map(msgs.map((m) => [String(m.id || ''), m.type || 'agent']));
    stream.querySelectorAll('.collab-msg').forEach((row) => {
      const msgType = msgTypeById.get(row.dataset.msgId || '')
        || (row.classList.contains('is-user') ? 'user' : (row.classList.contains('is-system') ? 'system' : 'agent'));
      if (scope === 'user' && msgType !== 'user') return;
      if (scope === 'agent' && msgType !== 'agent') return;
      if (scope === 'meta' && msgType !== 'system') return;
      const body = row.querySelector('.collab-msg-body') || row;
      highlightElementTextNodes(body, re, hits);
    });

    const extraMatches = [];
    if (scope === 'all' || scope === 'meta') {
      const r = studio.currentRoom;
      const handoff = r?.blackboard?.handoff;
      const pushExtra = (tag, rawStr, action = 'deliverable') => {
        const s = String(rawStr || '');
        const idx = s.toLowerCase().indexOf(q.toLowerCase());
        if (idx < 0) return;
        const start = Math.max(0, idx - 36);
        const end = Math.min(s.length, idx + q.length + 54);
        const snip = (start > 0 ? '…' : '') + s.slice(start, end).replace(/\s+/g, ' ') + (end < s.length ? '…' : '');
        extraMatches.push({ tag, snip, action });
      };
      if (handoff) {
        pushExtra('交接摘要', [handoff.completedSummary, handoff.unresolvedIssues, handoff.recommendedNextAction, ...(handoff.changedFiles || [])].filter(Boolean).join(' · '), 'deliverable');
      }
      if (r?.blackboard?.goal) pushExtra('共享目标', r.blackboard.goal, 'roster');
      if (r?.blackboard?.notes) pushExtra('补充规范', r.blackboard.notes, 'roster');
      if (r?.deliverable?.content) pushExtra(`终稿 v${r.deliverable.version || 1}`, r.deliverable.content, 'deliverable');
      (r?.deliverable?.history || []).slice(0, -1).forEach((h) => {
        if (h?.content) pushExtra(`历史定稿 v${h.version || ''}`, h.content, 'deliverable');
      });
    }
    if (extraEl) {
      if (extraMatches.length) {
        extraEl.hidden = false;
        extraEl.innerHTML = extraMatches.slice(0, 6).map((item) => `
          <div class="collab-search-extra-item" data-search-tab="${esc(item.action)}">
            <span class="collab-search-extra-tag">${esc(item.tag)}</span>
            <span>${esc(item.snip)}</span>
          </div>
        `).join('');
        extraEl.querySelectorAll('.collab-search-extra-item').forEach((el) => {
          el.onclick = () => {
            const tab = el.dataset.searchTab || 'deliverable';
            setActiveTab(tab);
            $('#workspace-collab')?.classList.add('show-inspector');
            renderInspectorBody();
          };
        });
      } else {
        extraEl.hidden = true;
        extraEl.replaceChildren();
      }
    }

    studio.search.hits = hits;
    if (hits.length) {
      const nextIdx = jumpFirst ? 0 : Math.min(Math.max(0, studio.search.activeIdx), hits.length - 1);
      focusCollabSearchHit(nextIdx);
    } else {
      studio.search.activeIdx = -1;
      if (countEl) {
        countEl.textContent = extraMatches.length ? `${extraMatches.length} 条成果` : '0/0';
      }
    }
  }

  function focusCollabSearchHit(idx) {
    const hits = studio.search?.hits || [];
    const countEl = $('#collab-search-count');
    hits.forEach((h) => h.classList.remove('is-current'));
    if (!hits.length) {
      studio.search.activeIdx = -1;
      if (countEl) countEl.textContent = '0/0';
      return;
    }
    const targetIdx = ((idx % hits.length) + hits.length) % hits.length;
    studio.search.activeIdx = targetIdx;
    const mark = hits[targetIdx];
    mark.classList.add('is-current');
    mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (countEl) countEl.textContent = `${targetIdx + 1}/${hits.length}`;
  }

  function runCollabSearch({ jumpFirst = true } = {}) {
    const q = String(studio.search?.query || '').trim();
    const msgs = studio.currentRoom?.messages || [];
    if (q && msgs.length > (Number(studio.visibleMsgLimit) || 40)) {
      const ql = q.toLowerCase();
      const hiddenHasHit = msgs.slice(0, Math.max(0, msgs.length - (Number(studio.visibleMsgLimit) || 40)))
        .some((m) => String(m?.text || '').toLowerCase().includes(ql));
      if (hiddenHasHit) {
        studio.visibleMsgLimit = msgs.length;
        renderMessages({ preserveScroll: true });
      }
    }
    applySearchHighlightsOnDom({ jumpFirst });
  }

  function openCollabSearch() {
    const bar = $('#collab-search-bar');
    const input = $('#collab-search-input');
    if (!bar) return;
    studio.search.open = true;
    bar.hidden = false;
    setTimeout(() => {
      input?.focus();
      input?.select();
    }, 20);
    if (studio.search.query) runCollabSearch({ jumpFirst: true });
  }

  function closeCollabSearch({ clearQuery = false } = {}) {
    const bar = $('#collab-search-bar');
    const input = $('#collab-search-input');
    const countEl = $('#collab-search-count');
    const extraEl = $('#collab-search-extra');
    if (studio.search) {
      studio.search.open = false;
      studio.search.hits = [];
      studio.search.activeIdx = -1;
      if (clearQuery) studio.search.query = '';
    }
    if (bar) bar.hidden = true;
    if (clearQuery && input) input.value = '';
    if (countEl) countEl.textContent = '0/0';
    if (extraEl) { extraEl.hidden = true; extraEl.replaceChildren(); }
    clearStreamSearchHighlights();
  }

  function wireCollabSearchUi(sec) {
    const searchBtn = $('#collab-search-btn', sec);
    const bar = $('#collab-search-bar', sec);
    const input = $('#collab-search-input', sec);
    const prevBtn = $('#collab-search-prev', sec);
    const nextBtn = $('#collab-search-next', sec);
    const closeBtn = $('#collab-search-close', sec);
    const scopesEl = $('#collab-search-scopes', sec);
    if (searchBtn) {
      searchBtn.onclick = () => {
        if (studio.search?.open) closeCollabSearch({ clearQuery: false });
        else openCollabSearch();
      };
    }
    if (closeBtn) closeBtn.onclick = () => closeCollabSearch({ clearQuery: true });
    if (prevBtn) prevBtn.onclick = () => focusCollabSearchHit((studio.search?.activeIdx ?? 0) - 1);
    if (nextBtn) nextBtn.onclick = () => focusCollabSearchHit((studio.search?.activeIdx ?? -1) + 1);
    if (input) {
      input.oninput = () => {
        studio.search.query = input.value;
        runCollabSearch({ jumpFirst: true });
      };
      input.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          focusCollabSearchHit((studio.search?.activeIdx ?? 0) + (e.shiftKey ? -1 : 1));
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeCollabSearch({ clearQuery: false });
        }
      };
    }
    if (scopesEl) {
      scopesEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-search-scope]');
        if (!btn) return;
        const scope = btn.dataset.searchScope || 'all';
        studio.search.scope = scope;
        scopesEl.querySelectorAll('button[data-search-scope]').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
        });
        runCollabSearch({ jumpFirst: true });
      });
    }
    if (bar && !bar.hidden) studio.search.open = true;
  }

  const COLLAB_IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
  const COLLAB_TEXT_EXTS = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'log', 'yaml', 'yml', 'xml']);
  const COLLAB_ATT_LIMIT_MB = 200;
  const COLLAB_ATT_LIMIT = COLLAB_ATT_LIMIT_MB * 1024 * 1024;
  const COLLAB_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

  function renderAttachBar() {
    const bar = $('#collab-attach-bar');
    if (!bar) return;
    const list = studio.pendingAttachments || [];
    if (!list.length) {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    bar.hidden = false;
    bar.replaceChildren();
    list.forEach((item, idx) => {
      const chip = document.createElement('div');
      chip.className = 'collab-attach-chip';
      chip.title = `${item.name} (${Math.max(1, Math.round(item.size / 1024))} KB)`;
      chip.innerHTML = (item.previewUrl ? `<img class="collab-attach-thumb" src="${esc(item.previewUrl)}" alt="">` : '<span>📄</span>')
        + `<span class="collab-attach-name">${esc(item.name)}</span>`
        + `<button type="button" class="collab-attach-remove" title="移除附件">×</button>`;
      chip.querySelector('.collab-attach-remove').onclick = () => {
        studio.pendingAttachments.splice(idx, 1);
        renderAttachBar();
      };
      bar.appendChild(chip);
    });
  }

  function addAttachmentFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let totalBytes = (studio.pendingAttachments || []).reduce((sum, x) => sum + (Number(x.size) || 0), 0);
    for (const file of files) {
      if (studio.pendingAttachments.length >= 6) {
        showToast('每轮最多添加 6 个附件', 'warn');
        break;
      }
      let name = String(file.name || '').trim();
      if (!name && file.type?.startsWith('image/')) {
        const sub = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
        name = `pasted-${Date.now()}.${sub}`;
      }
      const ext = name.split('.').pop().toLowerCase();
      const isImg = COLLAB_IMG_EXTS.has(ext);
      const isTxt = COLLAB_TEXT_EXTS.has(ext);
      if (totalBytes + file.size > COLLAB_ATT_LIMIT) {
        showToast(`附件合计超过 ${COLLAB_ATT_LIMIT_MB} MB 上限`, 'warn');
        continue;
      }
      totalBytes += file.size;
      const attachment = { name, size: file.size, loading: true };
      studio.pendingAttachments.push(attachment);
      renderAttachBar();
      const reader = new FileReader();
      reader.onerror = () => {
        studio.pendingAttachments = studio.pendingAttachments.filter(item => item !== attachment);
        renderAttachBar(); showToast('附件读取失败：' + name, 'warn');
      };
      reader.onload = () => {
        const raw = String(reader.result || '');
        const b64 = raw.includes(',') ? raw.split(',')[1] : '';
        if (!b64) { reader.onerror(); return; }
        Object.assign(attachment, {
          loading: false,
          name,
          mime: file.type || (isImg ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : (isTxt ? 'text/plain' : 'application/octet-stream')),
          size: file.size,
          data: b64,
          previewUrl: isImg ? raw : '',
        });
        renderAttachBar();
      };
      reader.readAsDataURL(file);
    }
  }

  function fmtFileBytes(n, workspace = false) {
    const b = workspace ? Number(n) || 0 : Math.max(0, Number(n) || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${workspace ? Math.round(b / 1024) : (b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function fileCardIcon(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (ext === 'md' || ext === 'markdown') return '📝';
    if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'ps1', 'sh', 'css', 'html', 'htm', 'json', 'yml', 'yaml'].includes(ext)) return '⚙️';
    if (ext === 'pdf') return '📕';
    return '📄';
  }

  function fileCardChineseBadge(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (ext === 'md' || ext === 'markdown' || ext === 'txt') return '文档';
    if (ext === 'html' || ext === 'htm') return '网页';
    if (ext === 'css') return '样式';
    if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py'].includes(ext)) return '脚本';
    if (['json', 'yml', 'yaml', 'xml'].includes(ext)) return '配置';
    if (['ps1', 'sh'].includes(ext)) return '命令';
    if (ext === 'pdf') return 'PDF';
    return '文件';
  }

  function friendlyFileTitle(att) {
    const custom = String(att?.displayTitle || '').trim();
    if (custom) return custom;
    const base = String(att?.name || '').toLowerCase();
    const rel = String(att?.relPath || '').toLowerCase();
    const exactMap = {
      'model-setup-guide.md': '接入模型教程',
      'core-fixes-audit.md': '核心缺陷摸底报告',
      'onboarding-tour-spec.md': '新手引导规范文档',
      'onboarding-tour.js': '新手引导脚本',
      'collab-studio.js': '协作室前端脚本',
      'collab-studio.css': '协作室样式表',
      'platform-collab.js': '协作室后端核心',
      'platform-collab-tools.js': '协作工具引擎',
      'platform-collab-hermes.js': 'Hermes 安全与技能模块',
      'index.html': '应用主页面',
      'agentchat-beginner-guide.md': 'AgentChat 新手入门教程',
      'release-update-report.md': '版本更新发布报告',
      'readme.md': '项目说明文档',
      'agents.md': '项目协作规范',
      'user.md': '用户偏好设置',
      'memory.md': '长期记忆沉淀',
    };
    if (exactMap[base]) return exactMap[base];
    const target = `${rel} ${base}`;
    if (/guide|tutorial|manual|beginner/.test(target)) return '使用教程文档';
    if (/audit|diagnosis|check/.test(target)) return '排查审计报告';
    if (/report|summary/.test(target)) return '汇总报告';
    if (/spec|design/.test(target)) return '功能规范文档';
    if (/handoff/.test(target)) return '交接文档';
    if (/changelog|release/.test(target)) return '更新日志';
    return String(att?.name || '产出文件');
  }

  function renderAttachmentsHtml(attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return '';
    const attSig = attachments.map((a) => `${a?.id || ''}:${a?.size || 0}`).join(',');
    return `<div class="collab-msg-attachments" data-att-sig="${esc(attSig)}">${attachments.map((att) => {
      const isImg = String(att?.mime || '').startsWith('image/');
      if (isImg) {
        const sizeLabel = att.size ? ` · ${esc(fmtFileBytes(att.size))}` : '';
        return `<a class="collab-msg-att-link is-loading" data-att-id="${esc(att.id)}" target="_blank" rel="noopener" title="${esc(att.name)}"><span class="collab-msg-att-skeleton">🖼️ ${esc(att.name || '图片')}${sizeLabel} · 加载中…</span><img class="collab-msg-att-img" alt="${esc(att.name)}" decoding="async"></a>`;
      }
      const badge = fileCardChineseBadge(att.name);
      const title = friendlyFileTitle(att);
      const pathText = att.relPath || att.name || '';
      const sub = `${pathText ? `${pathText} · ` : ''}${fmtFileBytes(att.size)}`;
      return `
        <div class="collab-file-card" data-att-id="${esc(att.id)}">
          <div class="collab-file-card-main">
            <span class="collab-file-card-ico">${fileCardIcon(att.name)}</span>
            <div class="collab-file-card-info">
              <div class="collab-file-card-name" title="${esc(pathText)}"><span class="collab-file-badge">${esc(badge)}</span><span class="collab-file-title">${esc(title)}</span></div>
              <div class="collab-file-card-meta" title="${esc(sub)}">${esc(sub)}</div>
            </div>
          </div>
          <div class="collab-file-card-actions">
            <button type="button" class="collab-btn sm cb-att-preview">预览</button>
            <button type="button" class="collab-btn sm cb-att-copy">复制</button>
            <button type="button" class="collab-btn sm cb-att-download">下载</button>
          </div>
        </div>`;
    }).join('')}</div>`;
  }

  const ATTACHMENT_DISK_CACHE_NAME = 'agentchat-collab-att-v1';
  const MAX_PERSISTENT_ATT_BYTES = 8 * 1024 * 1024;
  const attachmentBlobCache = new Map();

  function isCacheableAttId(attId) {
    return /^(?:a|ra)_[a-f0-9]{24}$/.test(String(attId || ''));
  }

  async function readPersistentAttCache(cacheKey) {
    try {
      if (typeof window === 'undefined' || !window.caches) return null;
      const cache = await window.caches.open(ATTACHMENT_DISK_CACHE_NAME);
      const matched = await cache.match(new Request('/__collab_att_cache__/' + encodeURIComponent(cacheKey)));
      if (!matched || !matched.ok) return null;
      return await matched.blob();
    } catch {
      return null;
    }
  }

  async function writePersistentAttCache(cacheKey, blob, mime) {
    try {
      if (typeof window === 'undefined' || !window.caches || !blob || blob.size <= 0 || blob.size > MAX_PERSISTENT_ATT_BYTES) return;
      const cache = await window.caches.open(ATTACHMENT_DISK_CACHE_NAME);
      const req = new Request('/__collab_att_cache__/' + encodeURIComponent(cacheKey));
      await cache.put(req, new Response(blob, {
        status: 200,
        headers: { 'content-type': mime || blob.type || 'application/octet-stream' },
      }));
      const keys = await cache.keys();
      if (keys.length > 100) {
        for (const oldReq of keys.slice(0, keys.length - 100)) {
          await cache.delete(oldReq);
        }
      }
    } catch { /* ignore cache storage limits */ }
  }

  function rememberAttachmentBlob(cacheKey, blob) {
    if (!blob || blob.size <= 0 || blob.size > MAX_PERSISTENT_ATT_BYTES) return;
    if (attachmentBlobCache.has(cacheKey)) attachmentBlobCache.delete(cacheKey);
    while (attachmentBlobCache.size >= 60) {
      const oldestKey = attachmentBlobCache.keys().next().value;
      if (!oldestKey) break;
      attachmentBlobCache.delete(oldestKey);
    }
    attachmentBlobCache.set(cacheKey, blob);
  }

  async function fetchAttachmentBlob(roomId, att, { forceNetwork = false } = {}) {
    const cacheKey = `${roomId}:${att?.id || ''}`;
    const cacheable = isCacheableAttId(att?.id) && (Number(att?.size) || 0) <= MAX_PERSISTENT_ATT_BYTES;
    if (!forceNetwork && cacheable) {
      const memHit = attachmentBlobCache.get(cacheKey);
      if (memHit) {
        attachmentBlobCache.delete(cacheKey);
        attachmentBlobCache.set(cacheKey, memHit);
        return memHit;
      }
      const diskHit = await readPersistentAttCache(cacheKey);
      if (diskHit) {
        rememberAttachmentBlob(cacheKey, diskHit);
        return diskHit;
      }
    }

    const useRelay = Boolean(studio.currentRoom?.isRemote || att?.relay || /^ra_/.test(String(att?.id || '')));
    const pathUrl = useRelay
      ? `/api/collab-relay/rooms/${encodeURIComponent(roomId)}/attachment?id=${encodeURIComponent(att.id)}`
      : `/api/collab/rooms/${encodeURIComponent(roomId)}/attachment?id=${encodeURIComponent(att.id)}`;
    const retryDelays = [600, 1400];
    const nonRetryable = new Set([401, 403, 404, 413, 501]);
    let lastErr = null;

    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        const resp = useRelay
          ? await platformFetch(pathUrl, forceNetwork ? { cache: 'reload' } : {})
          : (await collabFetch(pathUrl)).resp;
        if (!resp.ok) {
          let errMsg = `HTTP ${resp.status}`;
          let errCode = '';
          try {
            const ct = String(resp.headers.get('content-type') || '');
            if (ct.includes('json')) {
              const data = await resp.json();
              if (data?.error) errMsg = data.error;
              if (data?.code) errCode = String(data.code);
            }
          } catch {}
          const err = Object.assign(new Error(errMsg), { status: resp.status, code: errCode });
          if (nonRetryable.has(resp.status) || attempt >= retryDelays.length) throw err;
          lastErr = err;
        } else {
          const blob = await resp.blob();
          if (cacheable) {
            rememberAttachmentBlob(cacheKey, blob);
            void writePersistentAttCache(cacheKey, blob, att?.mime || blob.type);
          }
          return blob;
        }
      } catch (err) {
        if ((err?.status && nonRetryable.has(err.status)) || attempt >= retryDelays.length) {
          throw err;
        }
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, retryDelays[attempt]));
    }
    throw lastErr || new Error('附件下载失败');
  }

  async function triggerAttachmentDownload(blob, filename) {
    if (typeof window.agentChatSaveFile === 'function') {
      return await window.agentChatSaveFile({ blob, filename: filename || 'file.txt' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'file.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
    return { ok: true, mode: 'anchor' };
  }

  function isDockableLiveMsg(m) {
    if (!m || m.type !== 'agent' || m.status !== 'streaming') return false;
    const rl = String(m.roleLabel || '').trim();
    if (rl === '主控规划' || rl === '汇总定稿') return false;
    return true;
  }

  function prettifyStepLabel(raw) {
    let s = String(raw || '').replace(/`/g, '').replace(/^[>•\-\s🔧⏳⚡]+/, '').trim();
    if (!s) return '';
    const TOOL_ZH = {
      read_file: '📖 读取',
      edit_file: '✏️ 修改',
      write_file: '📝 写入',
      search_text: '🔍 搜索',
      list_dir: '📂 目录',
      run_command: '⚙️ 命令',
    };
    const callMatch = s.match(/^([a-z_]+)\s*\(([\s\S]*)\)?$/i);
    if (callMatch && TOOL_ZH[callMatch[1].toLowerCase()]) {
      const label = TOOL_ZH[callMatch[1].toLowerCase()];
      const argsRaw = String(callMatch[2] || '').replace(/\)\s*$/, '');
      let target = '';
      const pick = (obj) => obj && (obj.path || obj.file || obj.pattern || obj.query || obj.command || obj.dir || '');
      try {
        target = pick(JSON.parse(argsRaw));
      } catch {
        const m = argsRaw.match(/"(?:path|file|pattern|query|command|dir)"\s*:\s*"((?:\\.|[^"\\])*)/);
        target = m ? m[1] : argsRaw.replace(/[{}"]/g, '').trim();
      }
      target = String(target || '').replace(/\\\\/g, '\\');
      if (/[\\/]/.test(target) && !/\s/.test(target)) {
        target = target.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
      }
      s = target ? `${label} ${target}` : label;
    }
    return s.length > 60 ? `${s.slice(0, 58)}…` : s;
  }

  function parseLiveWorkerTrace(text) {
    const lines = String(text || '').split(/\r?\n/);
    const steps = [];
    let hiddenPrefixCount = 0;
    let lastProse = '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const hiddenMatch = line.match(/已执行\s+(\d+)\s+步前置操作/);
      if (hiddenMatch) {
        hiddenPrefixCount = Number(hiddenMatch[1]) || 0;
        continue;
      }
      if (/^>\s*(?:🔧|⏳|⚡)/.test(line)) {
        const clean = prettifyStepLabel(line);
        if (clean) steps.push(clean);
      } else if (!line.startsWith('```') && !line.startsWith('>')) {
        const plain = line.replace(/[*_`#]/g, '').trim();
        if (plain) lastProse = plain;
      }
    }
    const stepCount = hiddenPrefixCount + steps.length;
    const latestAction = steps.length
      ? steps[steps.length - 1]
      : (lastProse ? (lastProse.length > 52 ? `${lastProse.slice(0, 50)}…` : lastProse) : '正在思考与执行…');
    return { steps, stepCount, latestAction };
  }

  function renderLiveDockStubHtml(m) {
    const trace = parseLiveWorkerTrace(m.text);
    const stepPart = trace.stepCount > 0 ? `已执行 ${trace.stepCount} 步 · ` : '';
    return `
      <div class="collab-streaming-dock-hint">
        <span class="collab-pulse"></span>
        <span class="collab-dock-text">正在左侧栏实时执行（${esc(stepPart)}${esc(trace.latestAction)}）</span>
        <button type="button" class="collab-dock-toggle">原地展开</button>
      </div>
    `;
  }

  function renderLiveDockExpandedBarHtml(m) {
    const trace = parseLiveWorkerTrace(m.text);
    const stepPart = trace.stepCount > 0 ? `已执行 ${trace.stepCount} 步 · ` : '';
    return `
      <div class="collab-streaming-dock-hint is-expanded">
        <span class="collab-pulse"></span>
        <span class="collab-dock-text">已原地展开实时执行（${esc(stepPart)}${esc(trace.latestAction)}）</span>
        <button type="button" class="collab-dock-toggle">收起</button>
      </div>
    `;
  }

  function wireDockToggleBtn(row, msg, roomId) {
    const btn = row?.querySelector('.collab-dock-toggle');
    if (!btn) return;
    btn.onclick = () => {
      if (studio.inlineExpandedMsgs.has(msg.id)) studio.inlineExpandedMsgs.delete(msg.id);
      else studio.inlineExpandedMsgs.add(msg.id);
      applyMessageDeltaDom(roomId, msg.id);
    };
  }

  function renderAgentBodyHtml(m) {
    const raw = String(m?.text || '');
    if (!m || m.type !== 'agent' || m.status === 'streaming') return renderSimpleMarkdown(raw);
    const rl = String(m.roleLabel || '').trim();
    if (rl === '主控规划' || rl === '输出图片') return renderSimpleMarkdown(raw);

    const stripped = raw.replace(/^>\s*(?:🔧|⏳|⚡)[^\n]*\n?/gm, '').trim();
    // 📌 下一步 对总指挥是必读项：汇报卡摘要不得只截结论，把「下一步」段原样带出来
    const nextStepBlock = (() => {
      const mm = stripped.match(/^#{2,4}\s*📌[^\n]*下一步[^\n]*\n([\s\S]*?)(?=\n#{2,4}\s|\n---+\s*$|$)/m);
      const body = mm ? mm[1].trim() : '';
      return body ? body.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim()).slice(0, 8).join('\n') : '';
    })();
    const lines = stripped.split(/\r?\n/).filter((l) => l.trim());
    const looksStructured = /^#{1,4}\s|✅\s*审查通过|❌\s*需要返工|🎯\s*结论|最终成果\s*v\d+/m.test(stripped);
    if (stripped.length <= 260 && lines.length < 7) return renderSimpleMarkdown(raw);
    if (!looksStructured && stripped.length <= 420) return renderSimpleMarkdown(raw);

    let badgeText = '✅ 执行汇报';
    let badgeCls = 'is-ok';
    if (/❌\s*需要返工/.test(stripped.slice(0, 120))) {
      badgeText = '❌ 需要返工';
      badgeCls = 'is-warn';
    } else if (/✅\s*审查通过/.test(stripped.slice(0, 120))) {
      badgeText = '✅ 审查通过';
      badgeCls = 'is-ok';
    } else if (rl === '最终定稿' || /最终成果\s*v\d+/.test(stripped.slice(0, 120))) {
      badgeText = '📋 最终定稿';
      badgeCls = 'is-info';
    } else if (m.status === 'error') {
      badgeText = '⚠️ 执行中断';
      badgeCls = 'is-warn';
    }

    // Extract clean 2-3 line conclusion lead
    let lead = '';
    const conclIdx = lines.findIndex((l) => /(?:🎯\s*)?结论|最终成果\s*v\d+/i.test(l));
    if (conclIdx >= 0) {
      const picked = [];
      for (let i = conclIdx + 1; i < lines.length && picked.length < 2; i += 1) {
        const cur = lines[i].trim();
        if (/^#{1,4}\s|^---+$|^```/.test(cur)) break;
        const clean = cur.replace(/[*_`#>]/g, '').trim();
        if (clean.length >= 6) picked.push(clean);
      }
      lead = picked.join(' ');
    }
    if (!lead) {
      const fallback = lines
        .map((l) => l.replace(/^[#>*\-\d.\s]+/, '').replace(/[*_`]/g, '').trim())
        .filter((l) => l.length >= 8 && !/^(?:✅\s*审查通过|❌\s*需要返工|🎯\s*结论|最终成果)/.test(l))
        .slice(0, 2)
        .join(' ');
      lead = fallback || stripped.slice(0, 140);
    }
    if (lead.length > 180) lead = `${lead.slice(0, 178)}…`;

    const fileChips = [...new Set(
      (stripped.match(/\b[\w.-]+\.(?:js|mjs|cjs|ts|tsx|css|html|json|md|ps1|py|sh)\b/gi) || []).slice(0, 4)
    )];
    const filesHtml = fileChips.length
      ? `<div class="collab-result-files">${fileChips.map((f) => `<span class="collab-result-file-chip">${esc(f)}</span>`).join('')}</div>`
      : '';

    return `
      <div class="collab-result-card ${badgeCls}">
        <div class="collab-result-head">
          <span class="collab-result-badge ${badgeCls}">${esc(badgeText)}</span>
          ${filesHtml}
        </div>
        <div class="collab-result-lead">${esc(lead)}</div>
        ${nextStepBlock ? `<div class="collab-result-next"><div class="collab-result-next-title">📌 下一步</div><div class="collab-result-next-body">${renderSimpleMarkdown(nextStepBlock)}</div></div>` : ''}
        <details class="collab-result-details">
          <summary>展开完整汇报与细节（约 ${stripped.length} 字）</summary>
          <div class="collab-result-full">${renderSimpleMarkdown(raw)}</div>
        </details>
      </div>
    `;
  }

  function wireCodeCopyButtons(row) {
    if (!row) return;
    row.querySelectorAll('pre').forEach((pre) => {
      if (pre.dataset.copyBound === '1') return;
      pre.dataset.copyBound = '1';
      pre.classList.add('collab-code-pre');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'collab-code-copy-btn';
      btn.textContent = '📋 复制';
      btn.onclick = async (e) => {
        e.stopPropagation();
        const codeText = pre.querySelector('code')?.textContent ?? pre.textContent ?? '';
        try {
          await navigator.clipboard.writeText(codeText.replace(/^📋 复制\s*/, '').trim());
          btn.textContent = '✅ 已复制';
          setTimeout(() => { btn.textContent = '📋 复制'; }, 1600);
        } catch {
          showToast('复制失败，请手动选中复制', 'warn');
        }
      };
      pre.appendChild(btn);
    });
  }

  function startAssetVersionWatcher() {
    if (window.__agentChatCollabVerWatcher) return;
    window.__agentChatCollabVerWatcher = true;
    const readCurrentTags = () => {
      const jsSrc = document.querySelector('script[src*="collab-studio.min.js"], script[src*="collab-studio.js"]')?.getAttribute('src') || '';
      const cssHref = document.querySelector('link[href*="collab-studio.css"]')?.getAttribute('href') || '';
      return {
        js: jsSrc.match(/collab-studio(?:\.min)?\.js\?v=([^"'\s&]+)/)?.[1] || '',
        css: cssHref.match(/collab-studio\.css\?v=([^"'\s&]+)/)?.[1] || '',
      };
    };
    const initial = readCurrentTags();
    if (!initial.js && !initial.css) return;
    let notifiedTag = '';
    setInterval(async () => {
      if (!studio.open || document.visibilityState !== 'visible') return;
      try {
        const resp = await fetch(window.location.pathname || '/app/', { cache: 'no-store' });
        if (!resp.ok) return;
        const html = await resp.text();
        const nextJs = html.match(/collab-studio(?:\.min)?\.js\?v=([^"'\s>]+)/)?.[1] || '';
        const nextCss = html.match(/collab-studio\.css\?v=([^"'\s>]+)/)?.[1] || '';
        const changed = (initial.js && nextJs && nextJs !== initial.js) || (initial.css && nextCss && nextCss !== initial.css);
        const tagKey = `${nextJs}|${nextCss}`;
        if (changed && notifiedTag !== tagKey) {
          notifiedTag = tagKey;
          const banner = $('#collab-bridge-banner');
          if (banner) {
            const busyHint = studio.currentRoom?.running ? '（当前有任务运行中，建议跑完再刷新）' : '（不丢历史记录）';
            banner.hidden = false;
            banner.innerHTML = `<span>✨ 发现新版协作室界面${busyHint}</span><span style="display:inline-flex;gap:6px;margin-left:8px;"><button type="button" class="collab-btn sm primary" id="cb-ver-reload">🔄 立即刷新</button><button type="button" class="collab-btn sm" id="cb-ver-later">稍后</button></span>`;
            const rBtn = $('#cb-ver-reload', banner);
            const lBtn = $('#cb-ver-later', banner);
            if (rBtn) rBtn.onclick = () => window.location.reload();
            if (lBtn) lBtn.onclick = () => { banner.hidden = true; };
          }
        }
      } catch { /* ignore transient network hiccup */ }
    }, 60000);
  }

  function wireBodyImagesZoom(row) {
    if (!row) return;
    row.querySelectorAll('.collab-msg-body img').forEach((img) => {
      if (img.dataset.zoomBound === '1') return;
      img.dataset.zoomBound = '1';
      img.style.cursor = 'zoom-in';
      img.title = img.title || '点击放大查看图片';
      img.addEventListener('click', (e) => {
        e.preventDefault();
        if (img.src) openImageLightbox(img.src, img.alt || '图片预览');
      });
    });
  }

  function renderLiveWorkerLanes() {
    const box = $('#collab-live-workers');
    if (!box) return;
    const room = studio.currentRoom;
    const msgs = room?.messages || [];
    if (!room || !msgs.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }

    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i]?.type === 'user') { lastUserIdx = i; break; }
    }
    const recentMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs.slice(-8);
    const laneBySender = new Map();
    for (const m of recentMsgs) {
      if (m?.type !== 'agent') continue;
      const rl = String(m.roleLabel || '').trim();
      if (rl === '主控规划' || rl === '汇总定稿' || rl === '输出图片') continue;
      if (m.status === 'streaming' || room.running) {
        const key = m.senderId || m.senderName || m.id;
        laneBySender.set(key, m);
      }
    }
    const lanes = [...laneBySender.values()];
    const hasStreaming = lanes.some((m) => m.status === 'streaming');
    if (!lanes.length || (!room.running && !hasStreaming)) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }

    const members = room.members || [];
    const runningCount = lanes.filter((m) => m.status === 'streaming').length;
    box.hidden = false;
    box.innerHTML = `
      <div class="collab-live-head">
        <span>实时执行 <span class="collab-sec-n">${runningCount}/${lanes.length}</span></span>
      </div>
      <div class="collab-live-list">
        ${lanes.map((m) => {
          const isRunning = m.status === 'streaming';
          const senderMember = members.find((x) => x.id === m.senderId) || members.find((x) => x.name === m.senderName);
          const avatar = memberAvatarHtml(m.senderName || 'Agent', senderMember?.role || 'worker', '', true, senderMember);
          const trace = parseLiveWorkerTrace(m.text);
          const recentSteps = trace.steps.slice(-4);
          return `
            <div class="collab-worker-lane ${isRunning ? 'is-running' : 'is-done'}" data-lane-msg="${esc(m.id)}">
              <div class="collab-lane-head">
                ${avatar}
                <b class="collab-lane-name" title="${esc(m.senderName || 'Agent')}">${esc(m.senderName || 'Agent')}</b>
                ${m.roleLabel ? `<span class="collab-lane-role">${esc(m.roleLabel)}</span>` : ''}
                ${trace.stepCount > 0 ? `<span class="collab-lane-steps">${trace.stepCount}步</span>` : ''}
                <span class="collab-lane-status ${isRunning ? 'is-running' : 'is-done'}">${isRunning ? '●' : '✓'}</span>
              </div>
              <div class="collab-lane-current" title="${esc(trace.latestAction)}">${esc(isRunning ? trace.latestAction : '已完成，简洁结论已发至主会话')}</div>
              ${isRunning && recentSteps.length ? `<div class="collab-lane-feed">${recentSteps.map((st) => `<div class="collab-lane-step" title="${esc(st)}">${esc(st)}</div>`).join('')}</div>` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;
    requestAnimationFrame(() => {
      box.querySelectorAll('.collab-lane-feed').forEach((el) => { el.scrollTop = el.scrollHeight; });
    });
    box.querySelectorAll('.collab-worker-lane').forEach((card) => {
      card.onclick = () => {
        const msgId = card.dataset.laneMsg;
        const targetEl = document.querySelector(`.collab-msg[data-msg-id="${CSS.escape(msgId)}"]`);
        if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
    });
  }

  function openImageLightbox(src, title = '图片预览') {
    if (!src) return;
    const prevLb = document.getElementById('collab-img-lightbox');
    if (prevLb) {
      if (typeof prevLb.__close === 'function') prevLb.__close();
      else prevLb.remove();
    }
    const overlay = document.createElement('div');
    overlay.id = 'collab-img-lightbox';
    overlay.className = 'collab-img-lightbox';
    overlay.innerHTML = `
      <div class="collab-img-lb-bar">
        <span class="collab-img-lb-title">${esc(title)}</span>
        <div class="collab-img-lb-actions">
          <button type="button" class="collab-btn sm" id="cil-zoom">🔍 放大</button>
          <a class="collab-btn sm" id="cil-dl" href="${esc(src)}" download="${esc(title || 'image.png')}">⬇️ 下载</a>
          <button type="button" class="collab-btn sm" id="cil-close">✕ 关闭</button>
        </div>
      </div>
      <div class="collab-img-lb-stage">
        <img class="collab-img-lb-img" src="${esc(src)}" alt="${esc(title)}">
      </div>
    `;
    document.body.appendChild(overlay);
    const imgEl = overlay.querySelector('.collab-img-lb-img');
    const zoomBtn = overlay.querySelector('#cil-zoom');
    const dlBtn = overlay.querySelector('#cil-dl');
    let zoomed = false;
    let dlResetTimer = null;
    const flashDlFeedback = (label = '✓ 已开始下载') => {
      if (!dlBtn) return;
      dlBtn.textContent = label;
      clearTimeout(dlResetTimer);
      dlResetTimer = setTimeout(() => {
        if (dlBtn.isConnected) dlBtn.textContent = '⬇️ 下载';
      }, 2000);
    };
    const toggleZoom = () => {
      zoomed = !zoomed;
      imgEl.classList.toggle('is-zoomed', zoomed);
      zoomBtn.textContent = zoomed ? '🔎 还原' : '🔍 放大';
    };
    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    const close = () => {
      clearTimeout(dlResetTimer);
      document.removeEventListener('keydown', onEsc);
      overlay.remove();
    };
    overlay.__close = close;
    document.addEventListener('keydown', onEsc);
    zoomBtn.onclick = (e) => { e.stopPropagation(); toggleZoom(); };
    if (dlBtn) {
      dlBtn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        dlBtn.textContent = '📂 选择保存位置…';
        try {
          let fetchFn = null;
          if (!/^(blob:|data:)/i.test(src)) {
            const parsed = new URL(src, window.location.href);
            if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/')) {
              fetchFn = () => platformFetch(parsed.pathname + parsed.search);
            }
          }
          let res;
          if (typeof window.agentChatSaveFile === 'function') {
            res = await window.agentChatSaveFile({ url: src, filename: title || 'image.png', fetchFn });
          } else {
            const resp = fetchFn ? await fetchFn() : await fetch(src);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            res = await triggerAttachmentDownload(blob, title || 'image.png');
          }
          if (res?.canceled) {
            clearTimeout(dlResetTimer);
            if (dlBtn.isConnected) dlBtn.textContent = '⬇️ 下载';
            return;
          }
          flashDlFeedback(res?.savedViaPicker ? '✓ 已保存' : '✓ 已开始下载');
        } catch (err) {
          showToast('下载失败：' + (err?.message || '请重试'), 'error');
          flashDlFeedback('⚠️ 下载失败');
        }
      };
    }
    imgEl.onclick = (e) => { e.stopPropagation(); toggleZoom(); };
    overlay.querySelector('#cil-close').onclick = (e) => { e.stopPropagation(); close(); };
    overlay.onclick = (e) => {
      if (e.target === overlay || e.target.classList.contains('collab-img-lb-stage')) close();
    };
  }

  async function openFilePreviewModal(roomId, att) {
    const prevModal = document.getElementById('collab-file-modal');
    if (prevModal) {
      if (typeof prevModal.__close === 'function') prevModal.__close();
      else prevModal.remove();
    }
    const modal = document.createElement('div');
    modal.id = 'collab-file-modal';
    modal.className = 'collab-file-modal';
    modal.innerHTML = `
      <div class="collab-file-modal-card" role="dialog" aria-modal="true">
        <div class="collab-file-modal-head">
          <div class="collab-file-modal-title">${fileCardIcon(att.name)} <b>${esc(att.name)}</b> <small>${esc(att.relPath || '')}</small></div>
          <div class="collab-file-modal-btns">
            <button type="button" class="collab-btn sm hidden" id="cfm-toggle-html">查看源码</button>
            <button type="button" class="collab-btn sm" id="cfm-copy">复制全文</button>
            <button type="button" class="collab-btn sm" id="cfm-download">下载文件</button>
            <button type="button" class="collab-btn sm" id="cfm-close">关闭</button>
          </div>
        </div>
        <div class="collab-file-modal-body" id="cfm-body">正在加载文件内容…</div>
      </div>`;
    document.body.appendChild(modal);

    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    const close = () => {
      document.removeEventListener('keydown', onEsc);
      modal.remove();
    };
    modal.__close = close;
    document.addEventListener('keydown', onEsc);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    modal.querySelector('#cfm-close').onclick = close;

    const bodyEl = modal.querySelector('#cfm-body');
    const toggleHtmlBtn = modal.querySelector('#cfm-toggle-html');
    let cachedBlob = null;
    let cachedText = null;
    let htmlViewMode = false;
    const renderHtmlView = () => {
      if (!toggleHtmlBtn || cachedText == null) return;
      if (htmlViewMode) {
        bodyEl.innerHTML = '';
        const iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.style.cssText = 'width:100%;height:70vh;border:1px solid var(--airy-border,#e2e8f0);border-radius:10px;background:#fff;display:block;';
        iframe.srcdoc = cachedText;
        bodyEl.appendChild(iframe);
        toggleHtmlBtn.textContent = '查看源码';
      } else {
        bodyEl.innerHTML = `<pre class="collab-file-pre"><code>${esc(cachedText)}</code></pre>`;
        toggleHtmlBtn.textContent = '网页预览';
      }
    };
    try {
      cachedBlob = await fetchAttachmentBlob(roomId, att);
      const ext = String(att.name || '').split('.').pop().toLowerCase();
      const buf = new Uint8Array(await cachedBlob.arrayBuffer());
      const isBinary = ext === 'pdf' || buf.includes(0);
      if (isBinary) {
        bodyEl.innerHTML = `<div style="padding:20px 0;color:var(--airy-ink-muted);">该文件为二进制格式（${esc(fmtFileBytes(att.size))}），请点击右上角「下载文件」在本地打开。</div>`;
      } else {
        cachedText = new TextDecoder('utf-8', { fatal: false }).decode(buf);
        if (ext === 'md' || ext === 'markdown') {
          bodyEl.innerHTML = `<div class="collab-file-md">${renderSimpleMarkdown(cachedText)}</div>`;
        } else if (ext === 'html' || ext === 'htm') {
          htmlViewMode = true;
          if (toggleHtmlBtn) {
            toggleHtmlBtn.classList.remove('hidden');
            toggleHtmlBtn.onclick = () => {
              htmlViewMode = !htmlViewMode;
              renderHtmlView();
            };
          }
          renderHtmlView();
        } else {
          bodyEl.innerHTML = `<pre class="collab-file-pre"><code>${esc(cachedText)}</code></pre>`;
        }
      }
    } catch (err) {
      bodyEl.innerHTML = `<div style="color:#ef4444;">读取文件失败：${esc(err.message)}</div>`;
    }

    modal.querySelector('#cfm-copy').onclick = async () => {
      if (cachedText == null) { showToast('当前文件不可作为文本复制', 'warn'); return; }
      try {
        await navigator.clipboard.writeText(cachedText);
        showToast('已复制全文：' + att.name, 'ok');
      } catch (err) {
        showToast('复制失败：' + err.message, 'error');
      }
    };
    modal.querySelector('#cfm-download').onclick = async () => {
      try {
        if (typeof window.agentChatSaveFile === 'function') {
          await window.agentChatSaveFile({
            blob: cachedBlob || null,
            getBlob: cachedBlob ? null : () => fetchAttachmentBlob(roomId, att),
            filename: att.name,
          });
        } else {
          const blob = cachedBlob || await fetchAttachmentBlob(roomId, att);
          await triggerAttachmentDownload(blob, att.name);
        }
      } catch (err) {
        showToast('下载失败：' + err.message, 'error');
      }
    };
  }

  const attachmentLoads = new Map();
  function hydrateMessageAttachments(row, roomId, attachments) {
    for (const att of attachments) {
      if (!att?.id) continue;
      const cacheKey = `${roomId}:${att.id}`;
      const isImg = String(att.mime || '').startsWith('image/');
      if (isImg) {
        const link = row.querySelector(`.collab-msg-att-link[data-att-id="${CSS.escape(att.id)}"]`);
        const img = link?.querySelector('img');
        if (!link || !img) continue;
        const bindLoadedUrl = (targetImg, url) => {
          targetImg.src = url;
          link.href = url;
          link.classList.remove('is-loading');
          link.querySelector('.collab-msg-att-skeleton')?.remove();
          link.onclick = (e) => {
            e.preventDefault();
            if (targetImg.src) openImageLightbox(targetImg.src, att.name || '输出图片');
          };
        };
        const showFailure = (err) => {
          if (!link.isConnected) return;
          const msg = err?.message || '图片暂无法加载';
          link.classList.remove('is-loading');
          link.removeAttribute('href');
          link.innerHTML = `<span class="collab-msg-att-fallback" style="display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:8px;border:1px dashed var(--airy-border,#cbd5e1);font-size:12px;color:var(--airy-ink-sub,#475569);"><span>🖼️ ${esc(att.name || '图片')}（${esc(msg)}）</span><button type="button" class="collab-msg-att-retry">🔄 重试</button></span>`;
          const retryBtn = link.querySelector('.collab-msg-att-retry');
          if (retryBtn) {
            retryBtn.onclick = (e) => {
              e.preventDefault();
              e.stopPropagation();
              startLoad(true);
            };
          }
          link.onclick = (e) => {
            e.preventDefault();
            showToast(msg, 'warn');
          };
        };
        const startLoad = (forceNetwork = false) => {
          if (forceNetwork) {
            const oldUrl = studio.attachmentBlobUrls.get(cacheKey);
            if (oldUrl) {
              try { URL.revokeObjectURL(oldUrl); } catch {}
              studio.attachmentBlobUrls.delete(cacheKey);
            }
            attachmentLoads.delete(cacheKey);
            link.classList.add('is-loading');
            link.innerHTML = `<span class="collab-msg-att-skeleton">🖼️ ${esc(att.name || '图片')} · 重试中…</span><img class="collab-msg-att-img" alt="${esc(att.name)}" decoding="async">`;
          }
          const activeImg = link.querySelector('img') || img;
          if (!forceNetwork && studio.attachmentBlobUrls.has(cacheKey)) {
            bindLoadedUrl(activeImg, touchAttachmentBlobUrl(cacheKey, studio.attachmentBlobUrls.get(cacheKey)));
            return;
          }
          if (!attachmentLoads.has(cacheKey)) {
            const load = fetchAttachmentBlob(roomId, att, { forceNetwork })
              .then((blob) => {
                const url = URL.createObjectURL(blob);
                return touchAttachmentBlobUrl(cacheKey, url);
              })
              .finally(() => attachmentLoads.delete(cacheKey));
            attachmentLoads.set(cacheKey, load);
          }
          attachmentLoads.get(cacheKey)
            .then((url) => { if (activeImg.isConnected) bindLoadedUrl(activeImg, url); })
            .catch(showFailure);
        };
        startLoad(false);
      } else {
        const card = row.querySelector(`.collab-file-card[data-att-id="${CSS.escape(att.id)}"]`);
        if (!card) continue;
        const pv = card.querySelector('.cb-att-preview');
        const cp = card.querySelector('.cb-att-copy');
        const dl = card.querySelector('.cb-att-download');
        if (pv) pv.onclick = () => openFilePreviewModal(roomId, att);
        if (cp) cp.onclick = async () => {
          try {
            const blob = await fetchAttachmentBlob(roomId, att);
            const buf = new Uint8Array(await blob.arrayBuffer());
            if (buf.includes(0)) { showToast('二进制文件不支持复制文本', 'warn'); return; }
            const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
            await navigator.clipboard.writeText(text);
            showToast('已复制文件内容：' + att.name, 'ok');
          } catch (err) {
            showToast('复制失败：' + err.message, 'error');
          }
        };
        if (dl) dl.onclick = async () => {
          try {
            if (typeof window.agentChatSaveFile === 'function') {
              await window.agentChatSaveFile({
                filename: att.name,
                getBlob: () => fetchAttachmentBlob(roomId, att),
              });
            } else {
              const blob = await fetchAttachmentBlob(roomId, att);
              await triggerAttachmentDownload(blob, att.name);
            }
          } catch (err) {
            showToast('下载附件失败：' + err.message, 'error');
          }
        };
      }
    }
  }

  function formatSupElapsed(sec) {
    return sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`;
  }
  function supElapsedNow(baseSec, rxAt) {
    return Math.max(0, Math.round(baseSec + (Date.now() - (Number(rxAt) || Date.now())) / 1000));
  }
  let supElapsedTimer = null;
  function ensureSupElapsedTicker(running) {
    if (!studio.open || !running) {
      if (supElapsedTimer) { clearInterval(supElapsedTimer); supElapsedTimer = null; }
      return;
    }
    if (supElapsedTimer) return;
    supElapsedTimer = setInterval(() => {
      const chip = document.querySelector('#collab-supervisor-bar.is-running .collab-sup-elapsed[data-rx]');
      if (!chip) { clearInterval(supElapsedTimer); supElapsedTimer = null; return; }
      chip.textContent = formatSupElapsed(supElapsedNow(Number(chip.dataset.base) || 0, chip.dataset.rx));
    }, 1000);
  }

  function renderSupervisorBar(state) {
    const bar = $('#collab-supervisor-bar');
    if (!bar) return;
    const room = studio.currentRoom;
    if (!room) {
      bar.classList.add('hidden');
      bar.classList.remove('is-running', 'is-done', 'is-standby', 'is-halted', 'is-risk-low', 'is-risk-medium', 'is-risk-high');
      bar.innerHTML = '';
      return;
    }
    const isStandby = !state || !state.active;
    const roomTasks = Array.isArray(room.tasks) ? room.tasks : [];
    const supTotalTasks = Number.isInteger(state?.totalTasks) && state.totalTasks >= 0
      ? state.totalTasks
      : roomTasks.length;
    const supDoneTasks = Number.isInteger(state?.doneTasks) && state.doneTasks >= 0
      ? state.doneTasks
      : roomTasks.filter((t) => t && t.status === 'done').length;
    const doneChipHtml = supTotalTasks > 0
      ? `<span class="collab-sup-chip collab-sup-done-chip${supDoneTasks >= supTotalTasks ? ' is-all-done' : ''}">完工 ${supDoneTasks}/${supTotalTasks}</span>`
      : '';
    const reviewerMember = (room.members || []).find((m) => m.enabled !== false && (m.role === 'reviewer' || m.role === 'supervisor'));
    let effectiveState = isStandby ? {
      active: true,
      running: false,
      percent: 0,
      stage: '就绪待命',
      summary: reviewerMember ? '审查·监工已就位，执行期自动巡检防偏航，完工后独立验收' : '团队成员已就位，输入目标点击「开始协作」启动',
      supervisorName: reviewerMember?.name || '团队进度',
      supervisorId: reviewerMember?.id || '',
      model: reviewerMember ? resolveMemberModelLabel(reviewerMember) : '',
      velocity: 'normal',
      driftRisk: 'low',
      elapsedSec: 0,
      checkCount: 0,
    } : state;
    if (!isStandby && room.running && effectiveState.running === false && /已暂停/.test(String(effectiveState.stage || ''))) {
      effectiveState = {
        ...effectiveState,
        running: true,
        stage: '正在执行新一轮协作…',
        summary: '已收到新指令，正在运行中…',
      };
    }

    const pct = Math.max(0, Math.min(100, Math.round(Number(effectiveState.percent) || 0)));
    const velMap = { fast: '⚡ 推进较快', normal: '正常推进', slow: '推进偏慢', stalled: '疑似停滞' };
    const baseRisk = ['low', 'medium', 'high'].includes(effectiveState.driftRisk) ? effectiveState.driftRisk : 'low';
    const isDone = !isStandby && effectiveState.running === false && pct >= 100;
    const isRunning = !isStandby && effectiveState.running !== false && !isDone;
    // 停止 / 中断 / 暂停：服务端给 running:false + 停下时的进度（≤99）。不能套「完成」的绿色，否则出现「绿条 72%」。
    const isHalted = !isStandby && !isRunning && !isDone;
    // 手动停止 / 暂停会沿用停下前的 driftRisk（可能是 high），按 stage 判，显示成灰色而不是红色「已中断」。
    const haltStage = String(effectiveState.stage || '');
    const isPaused = isHalted && (!!room.pausedRun || haltStage.includes('暂停'));
    const isManualStop = isHalted && haltStage.includes('手动停止');
    // 定向对话「本轮结束（含未通过项）」服务端给的是 driftRisk:low + alert，不能显示成纯绿的「完成」。
    const risk = (isPaused || isManualStop) ? 'low'
      : (isDone && baseRisk === 'low' && String(effectiveState.alert || '').trim() ? 'medium' : baseRisk);
    const haltLabel = isPaused ? '已暂停' : (isManualStop ? '已停止' : (risk === 'high' ? '已中断' : '已停止'));
    const velLabel = isStandby
      ? '待命'
      : (isDone
          ? (risk === 'high' ? '已中止' : (risk === 'medium' ? '⚠ 有未通过项' : '✓ 已收尾'))
          : (isHalted ? haltLabel : (risk === 'high' ? '⚠ 偏航预警' : (velMap[effectiveState.velocity] || '正常推进'))));
    // 服务端只在阶段事件 / 监工抽检时才推 elapsedSec，单任务执行期间可能几分钟不推 → 运行中按本地收到时刻续走，避免读数冻住。
    // 以服务端 updatedAt 为起点（重新拉房间快照时也不丢掉「上次推送到现在」这段）；时钟明显不一致时退回本地收到时刻。
    if (isRunning && !effectiveState.__rxAt) {
      const upd = Number(effectiveState.updatedAt) || 0;
      const lag = Date.now() - upd;
      effectiveState.__rxAt = upd && lag >= 0 && lag < 6 * 3600 * 1000 ? upd : Date.now();
    }
    const baseSec = Number(effectiveState.elapsedSec) || 0;
    const sec = isRunning ? supElapsedNow(baseSec, effectiveState.__rxAt) : baseSec;
    const elapsedText = formatSupElapsed(sec);
    const checkCount = Math.max(0, Number(effectiveState.checkCount) || 0);
    // 阈值对齐服务端：规划完成即 18%（随后进入执行，单任务时一直停在 18 直到做完或监工抽检推进）；执行段监工封顶 67；68 起审查；88 起定稿。
    const stages = [
      { label: '规划', min: 0 },
      { label: '执行', min: 18 },
      { label: '审查', min: 68 },
      { label: '定稿', min: 88 },
    ];
    let activeIdx = isStandby ? -1 : 0;
    if (!isStandby) {
      for (let i = 0; i < stages.length; i += 1) {
        if (pct >= stages[i].min) activeIdx = i;
      }
    }
    // v8 反应式：规划 ⟶ 执行 ⇌ 审查 ⟶ 定稿；⇌ 上标 = 本轮审查打回次数。
    // shortcut: 服务端没有返工轮次字段，按「最后一条用户消息之后、审查给出 ❌ 需要返工」的消息数推算；run-state 暴露轮次后改读字段。
    const reworkRounds = (() => {
      const msgs = Array.isArray(room.messages) ? room.messages : [];
      let n = 0;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const mm = msgs[i];
        if (!mm || mm.type === 'user') break;
        if (mm.type === 'agent' && /^\s*(?:#{1,4}\s*)?❌\s*需要返工/.test(String(mm.text || ''))) n += 1;
      }
      return n;
    })();
    const links = [
      '<span class="collab-sup-rx" aria-hidden="true">⟶</span>',
      `<span class="collab-sup-rx is-loop" title="执行 ⇌ 审查：审查不通过会打回返工${reworkRounds ? `，本轮已返工 ${reworkRounds} 次` : ''}">${reworkRounds ? `<sup>×${reworkRounds}</sup>` : ''}⇌</span>`,
      '<span class="collab-sup-rx" aria-hidden="true">⟶</span>',
    ];
    const stepsHtml = stages.map((st, idx) => {
      const done = isDone || (!isStandby && idx < activeIdx);
      const active = !isDone && !isStandby && idx === activeIdx;
      const cls = done ? 'is-done' : (active ? 'is-active' : '');
      return `<span class="collab-sup-step ${cls}"><i class="collab-sup-step-dot"></i><span>${st.label}</span></span>${links[idx] || ''}`;
    }).join('');

    const activeCrew = (room.members || []).filter((m) => m.enabled !== false && m.role !== 'backup');
    const crewHtml = activeCrew.length ? `
      <div class="collab-sup-avatars">
        ${activeCrew.map((m) => {
          const st = memberLiveStatus(m);
          const isSup = m.id === effectiveState.supervisorId || m.role === 'reviewer' || m.role === 'supervisor';
          let stateCls = 'idle';
          let statusLabel = '待命';
          if (isStandby) {
            stateCls = 'idle';
            statusLabel = m.role === 'lead' ? '主控' : (isSup ? '审查·监工' : '就绪');
          } else if (isDone) {
            stateCls = 'done';
            statusLabel = '已完成';
          } else if (isHalted) {
            stateCls = 'idle';
            statusLabel = haltLabel;
          } else if (st === 'running') {
            stateCls = 'working';
            statusLabel = m.role === 'lead' ? '调度中' : (isSup ? '审查中' : '干活中');
          } else if (st === 'error') {
            stateCls = 'error';
            statusLabel = '待重试';
          } else if (st === 'done') {
            stateCls = 'done';
            statusLabel = '已完成';
          } else if (isSup && isRunning) {
            stateCls = 'watching';
            statusLabel = '巡检中';
          }
          const modelTip = resolveMemberModelLabel(m);
          const tip = `${m.name}${modelTip ? ` · ${modelTip}` : ''} · ${statusLabel}`;
          return `
            <span class="collab-sup-ava-chip is-${stateCls}" data-member-id="${esc(m.id)}" title="${esc(tip)}">
              ${memberAvatarHtml(m.name, m.role, st === 'running' && !isStandby ? 'running' : '', true, m)}
              ${stateCls === 'working' ? '<span class="collab-sup-eq" aria-hidden="true"><i></i><i></i><i></i></span>' : ''}
            </span>
          `;
        }).join('')}
      </div>
    ` : '';

    const stageText = effectiveState.stage || '正在核查进展';
    const summaryText = effectiveState.summary ? String(effectiveState.summary) : '';
    const fillWidth = isStandby ? 0 : Math.max(4, pct);
    const orbLeft = isStandby ? 1.5 : Math.max(2, Math.min(98.5, pct));
    const supName = effectiveState.supervisorName || '审查·监工';
    const badgeTip = reviewerMember
      ? `审查监工：${supName}${effectiveState.model ? ` (${effectiveState.model})` : ''} · 点击试看「挥鞭督工」动画`
      : '协作室执行进度 · 点击试看「挥鞭督工」动画';

    bar.classList.remove('hidden', 'is-risk-low', 'is-risk-medium', 'is-risk-high', 'is-running', 'is-done', 'is-standby', 'is-halted');
    bar.classList.add(`is-risk-${risk}`, isStandby ? 'is-standby' : (isRunning ? 'is-running' : (isDone ? 'is-done' : 'is-halted')));
    bar.innerHTML = `
      <div class="collab-sup-top">
        <div class="collab-sup-left">
          <span class="collab-sup-dot" aria-hidden="true"></span>
          <button type="button" class="collab-sup-badge collab-sup-whip-preview" title="${esc(badgeTip)}">${reviewerMember ? '监工' : '进度'}</button>
          ${crewHtml}
        </div>
        <div class="collab-sup-right">
          <span class="collab-sup-vel">${esc(velLabel)}</span>
          ${doneChipHtml}
          ${checkCount > 0 ? `<span class="collab-sup-chip">巡检×${checkCount}</span>` : ''}
          ${sec > 0 || isRunning ? `<span class="collab-sup-chip collab-sup-elapsed"${isRunning ? ` data-base="${baseSec}" data-rx="${effectiveState.__rxAt}"` : ''}>${esc(elapsedText)}</span>` : ''}
          <div class="collab-sup-pct">${pct}<small>%</small></div>
        </div>
      </div>
      <div class="collab-sup-track-wrap">
        <div class="collab-sup-track">
          <div class="collab-sup-fill" style="width:${fillWidth}%"></div>
        </div>
        <span class="collab-sup-orb" style="left:${orbLeft}%"></span>
      </div>
      <div class="collab-sup-bottom">
        <div class="collab-sup-steps">${stepsHtml}</div>
        <div class="collab-sup-desc" title="${esc(stageText + (summaryText ? ' · ' + summaryText : ''))}"><b>${esc(stageText)}</b>${summaryText ? `<span> · ${esc(summaryText)}</span>` : ''}</div>
      </div>
      ${risk === 'high' && effectiveState.alert ? `<div class="collab-sup-alert">⚠ ${esc(effectiveState.alert)}</div>` : ''}
    `;

    ensureSupElapsedTicker(isRunning);

    const whipPreviewBtn = $('.collab-sup-whip-preview', bar);
    if (whipPreviewBtn) {
      whipPreviewBtn.onclick = () => {
        const members = (studio.currentRoom?.members || []).filter((m) => m && m.enabled !== false);
        const rev = members.find((m) => m.role === 'reviewer' || m.role === 'supervisor') || members[0];
        const target = members.find((m) => m.id !== rev?.id && m.role === 'worker-light')
          || members.find((m) => m.id !== rev?.id && m.role !== 'lead')
          || members.find((m) => m.id !== rev?.id)
          || rev;
        triggerSupervisorWhipAnimation({
          supervisorId: rev?.id || '',
          supervisorName: rev?.name || '审查监工',
          targetId: target?.id || '',
          targetName: target?.name || '偷懒成员',
          whipCount: 1,
          mode: 'whip',
          guidance: '别光看日志试探了，立刻用 edit_file 动手改文件并跑测试！',
          preview: true,
        });
      };
    }
  }

  let collabWhipTimer = 0;
  function triggerSupervisorWhipAnimation(payload = {}) {
    const bar = $('#collab-supervisor-bar');
    if (!bar) return;
    const members = studio.currentRoom?.members || [];
    const supMem = members.find((m) => m.id === payload.supervisorId || m.name === payload.supervisorName)
      || members.find((m) => m.role === 'reviewer' || m.role === 'supervisor')
      || { name: payload.supervisorName || '监工', role: 'reviewer' };
    const tgtMem = members.find((m) => m.id === payload.targetId || m.name === payload.targetName)
      || members.find((m) => m.role === 'worker-light')
      || { name: payload.targetName || '执行者', role: 'worker-light' };

    const targetId = tgtMem.id || payload.targetId || '';
    if (targetId) {
      const chip = bar.querySelector(`.collab-sup-ava-chip[data-member-id="${CSS.escape(targetId)}"]`);
      if (chip) {
        chip.classList.remove('is-whip-hit');
        void chip.offsetWidth;
        chip.classList.add('is-whip-hit');
        setTimeout(() => chip.classList.remove('is-whip-hit'), 1600);
      }
    }

    document.getElementById('collab-whip-stage')?.remove();
    if (collabWhipTimer) { clearTimeout(collabWhipTimer); collabWhipTimer = 0; }

    const isAbort = payload.mode === 'abort';
    const stage = document.createElement('div');
    stage.id = 'collab-whip-stage';
    stage.className = `collab-whip-stage${isAbort ? ' is-abort' : ''}`;
    stage.setAttribute('aria-live', 'polite');

    const supAva = memberAvatarHtml(supMem.name || '监工', 'reviewer', '', false, supMem);
    const tgtAva = memberAvatarHtml(tgtMem.name || '执行者', tgtMem.role || 'worker-light', '', false, tgtMem);
    const replyText = isAbort ? '扛不住了，交强执行接力！' : '收到！马上动手改文件！';
    const countLabel = payload.preview
      ? '✨ 试看动画'
      : (isAbort ? '🛑 连催无效 · 切换强执行' : `⚡ 第 ${Number(payload.whipCount) || 1} 次鞭策`);

    stage.innerHTML = `
      <div class="collab-whip-card">
        <div class="collab-whip-arena">
          <div class="collab-whip-actor is-sup">
            <span class="collab-whip-eye">👁️</span>
            ${supAva}
            <div class="collab-whip-tag">${esc(supMem.name || '审查监工')}</div>
          </div>
          <div class="collab-whip-fx" aria-hidden="true">
            <svg class="collab-whip-svg" viewBox="0 0 210 72" fill="none">
              <path class="collab-whip-lash-bg" d="M 10 46 Q 68 8, 126 42 T 192 26" />
              <path class="collab-whip-lash" d="M 10 46 Q 68 8, 126 42 T 192 26" />
            </svg>
            <div class="collab-whip-spark">${isAbort ? '⚡ 熔断!' : '💥 啪！'}</div>
          </div>
          <div class="collab-whip-actor is-target">
            <span class="collab-whip-zzz">💤</span>
            <span class="collab-whip-sweat">💦</span>
            <span class="collab-whip-reply">${esc(replyText)}</span>
            ${tgtAva}
            <div class="collab-whip-tag">@${esc(tgtMem.name || '执行者')}</div>
          </div>
        </div>
        <div class="collab-whip-caption">
          <span class="collab-whip-pill">${esc(countLabel)}</span>
          <span class="collab-whip-msg">${esc(payload.guidance || '别一直原地试探，立刻修改文件并验证！')}</span>
        </div>
      </div>
    `;

    bar.insertAdjacentElement('afterend', stage);
    collabWhipTimer = setTimeout(() => {
      stage.classList.add('is-leaving');
      setTimeout(() => stage.remove(), 350);
    }, 3600);
  }

  function updateRunningUi() {
    const running = Boolean(studio.currentRoom?.running);
    const isAssistant = getActiveRoomChannel(studio.currentRoom) === 'assistant';
    const assistantRunning = Boolean(studio.currentRoom?.assistantThread?.running);
    const phaseBar = $('#collab-phase-bar');
    if (phaseBar && !running) phaseBar.classList.add('hidden');
    const runBtn = $('#collab-run-btn');
    const enqueueBtn = $('#collab-enqueue-btn');
    const guidance = $('#cb-work-hint');
    if(guidance){
      guidance.hidden=isAssistant || !studio.currentRoom;
      guidance.textContent=running
        ? '补充意见会改变当前任务。另有任务？点「+ 排队」按顺序接着做。'
        : '写下要交付的结果，点「开始协作」。任务开始后可继续排队。';
    }
    if(runBtn)runBtn.title=isAssistant?'发送给助手':running?'给正在执行的任务补充要求':'按当前分工开始这项任务';
    const pauseBtn = $('#collab-pause-btn');
    const stopBtn = $('#collab-stop-btn');
    const aStopBtn = $('#collab-assistant-stop-btn');
    const attachBtn = $('#collab-attach-btn');
    const resumeBar = $('#collab-resume-bar');
    const ta = $('#collab-prompt');
    if (isAssistant) {
      if (runBtn) {
        runBtn.disabled = assistantRunning;
        runBtn.textContent = assistantRunning ? '思考中…' : '发送';
      }
      if (enqueueBtn) enqueueBtn.hidden = true;
      if (pauseBtn) pauseBtn.hidden = true;
      if (stopBtn) stopBtn.hidden = true;
      if (aStopBtn) aStopBtn.hidden = !assistantRunning;
      if (attachBtn) attachBtn.hidden = !studio.currentRoom;
      if (resumeBar) resumeBar.hidden = true;
      if (ta) {
        ta.placeholder = running
          ? '后台工作流运行中，可照常向助手提问或规划下一项任务'
          : (isCreativeRoom(studio.currentRoom)
              ? '和创作助手聊聊：改提示词、调步数/分辨率、挂本机 LoRA，或检查出图方案…'
              : '问助手，或描述你想完成的事…');
      }
      renderAssistantWfBar();
      return;
    }
    if (aStopBtn) aStopBtn.hidden = true;
    if (runBtn) {
      runBtn.disabled = false;
      runBtn.textContent = running ? '补充意见' : '开始协作';
    }
    const pausedCo = isCoCommanderPaused(studio.currentRoom);
    const canControl = !isCoCommanderView(studio.currentRoom) || !pausedCo;
    const hasPaused = Boolean(!running && canControl && studio.currentRoom?.pausedRun);
    const qCount = Array.isArray(studio.currentRoom?.commandQueue) ? studio.currentRoom.commandQueue.length : 0;
    if (enqueueBtn) {
      enqueueBtn.hidden = !running || !canControl;
      if(running && !canControl && guidance)guidance.textContent='当前无法下单，请联系房主恢复协作权限。';
      enqueueBtn.textContent = qCount > 0 ? `+ 排队 (${qCount})` : '+ 排队';
    }
    if (pauseBtn) pauseBtn.hidden = !running || !canControl;
    if (stopBtn) stopBtn.hidden = !hasPaused;
    if (attachBtn) attachBtn.hidden = !studio.currentRoom || pausedCo;
    const permDisabled = !studio.currentRoom || isCoCommanderView(studio.currentRoom) || studio.currentRoom.isRemote;
    const composerDisabled = Boolean(!studio.currentRoom || running || isCoCommanderView(studio.currentRoom) || (studio.currentRoom.isRemote && !isRemoteOwnerView(studio.currentRoom)));
    syncPermissionUi(studio.currentRoom?.permissionMode || 'workspace', { disabled: permDisabled, composerDisabled });
    if (resumeBar) {
      const paused = !running && canControl ? studio.currentRoom?.pausedRun : null;
      if (!paused) {
        resumeBar.hidden = true;
        resumeBar.innerHTML = '';
      } else {
        const doneCount = Number(paused.doneCount) || 0;
        const totalCount = Number(paused.totalCount) || 0;
        const progressLabel = doneCount > 0 && totalCount > 0
          ? `已完成 ${doneCount}/${totalCount} 项（跳过已完成部分）`
          : (totalCount > 0 ? `已完成 ${doneCount}/${totalCount} 项（从断点重新执行）` : '已保存目标断点（从断点重新执行）');
        resumeBar.hidden = false;
        resumeBar.innerHTML = `
          <div class="collab-resume-copy">
            <b>⏸ 上轮已暂停</b>
            <span>${esc(progressLabel)}${paused.prompt ? ` · ${esc(String(paused.prompt).slice(0, 60))}` : ''}</span>
          </div>
          <div class="collab-resume-actions">
            <button type="button" class="collab-btn sm primary" id="cb-resume-run">▶️ 继续续跑</button>
            <button type="button" class="collab-btn sm" id="cb-discard-pause">放弃断点</button>
          </div>
        `;
        const resBtn = $('#cb-resume-run', resumeBar);
        if (resBtn) {
          resBtn.onclick = async () => {
            if (!studio.currentRoom) return;
            resBtn.disabled = true;
            try {
              const room = studio.currentRoom;
              const roomId = room.id;
              await (window.__collabSendRoomControl ? window.__collabSendRoomControl(room, 'resume') : apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/resume`, { method: 'POST' }));
              clearStalePausedUi(room, { running: true, stageLabel: '正在从断点续跑…' });
              if (!room.isRemote) trackRunningRoom(roomId, room.name || '协作室', room.deliverable?.version || 0);
              startEventStream(roomId, { isRemote: Boolean(room.isRemote) });
              updateRunningUi();
            } catch (err) {
              resBtn.disabled = false;
              showToast('续跑失败：' + err.message, 'error', 4500);
            }
          };
        }
        const disBtn = $('#cb-discard-pause', resumeBar);
        if (disBtn) {
          disBtn.onclick = async () => {
            if (!studio.currentRoom) return;
            try {
              await (window.__collabSendRoomControl ? window.__collabSendRoomControl(studio.currentRoom, 'discard-pause') : apiJson(`/api/collab/rooms/${encodeURIComponent(studio.currentRoom.id)}/discard-pause`, { method: 'POST' }));
              clearStalePausedUi(studio.currentRoom, { running: false });
              updateRunningUi();
            } catch (err) {
              showToast('清理断点失败：' + err.message, 'error');
            }
          };
        }
      }
    }
    if (ta) {
      ta.placeholder = running
        ? '补充当前要求，或输入下一项任务…'
        : (isCreativeRoom(studio.currentRoom)
            ? '输入创作工作流目标让团队协同调优提示词、参数或检查 ComfyUI 工作流'
            : '写下任务和验收要求，也可 @成员…');
    }
  }

  async function startRun() {
    if (!studio.currentRoom) {
      showToast('请先新建一个协作室再开始协作', 'warn');
      renderNewRoomModal();
      return;
    }
    if (studio.guidanceSending) return;
    const ta = $('#collab-prompt');
    const draftText = String(ta?.value || '');
    const prompt = draftText.trim();
    const quote = studio.pendingQuote;
    const composeQuotedPrompt = (raw) => (quote ? `> 引用「${quote.senderName}」：${quote.snippet}${raw ? `\n\n${raw}` : ''}` : raw);
    if (studio.currentRoom.isRemote) {
      if (studio.pendingAttachments.some(item => item.loading)) { showToast('附件正在读取，请稍后发送', 'warn'); return; }
      const remoteAtts = (studio.pendingAttachments || []).slice();
      if (!prompt && !remoteAtts.length) {
        ta?.focus();
        showToast('请输入要发给机主工作流的指令或添加附件', 'warn');
        return;
      }
      const roomId = studio.currentRoom.id;
      const finalPrompt = composeQuotedPrompt(prompt) || '请查看并处理我发送的附件。';
      const runBtn = $('#collab-run-btn');
      const prevBtnText = runBtn?.textContent || '';
      if (runBtn) {
        runBtn.disabled = true;
        runBtn.textContent = '派发中…';
      }
      if (ta) {
        ta.value = '';
        syncPromptHeight(ta);
      }
      if (remoteAtts.length) {
        studio.pendingAttachments = studio.pendingAttachments.filter(item => !remoteAtts.includes(item));
        renderAttachBar();
      }
      studio.pendingQuote = null;
      renderQuoteBar();

      const isRemOwner = isRemoteOwnerView(studio.currentRoom);
      let optNode = null;
      const stream = $('#collab-stream');
      if (stream && !stream.querySelector('.collab-empty-card')) {
        optNode = buildMessageNode({
          id: 'opt_' + Date.now(),
          type: 'user',
          senderName: isRemOwner ? '我（总指挥·远程）' : '我（副指挥）',
          roleLabel: isRemOwner ? '总指挥远程指令 · 派发中…' : '副指挥派活 · 派发中…',
          text: finalPrompt,
          attachments: [],
          at: Date.now(),
          status: 'done',
        }, studio.currentRoom.members || [], roomId);
        optNode.dataset.optimisticUser = '1';
        stream.appendChild(optNode);
        scrollStreamToBottom(stream);
        updateJumpBottomBtn(false);
      }

      studio.guidanceSending = true;
      try {
        const res = await platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(roomId)}/command`, {
          method: 'POST',
          signal: remoteAtts.length ? AbortSignal.timeout(COLLAB_UPLOAD_TIMEOUT_MS) : undefined,
          body: JSON.stringify({
            prompt: finalPrompt,
            attachments: remoteAtts.map(({ name, data }) => ({ name, data })),
          }),
        });
        const sentAtts = Array.isArray(res?.command?.attachments) ? res.command.attachments : [];
        if (optNode && optNode.isConnected) {
          const roleEl = optNode.querySelector('.collab-role-pill');
          if (roleEl) roleEl.textContent = isRemOwner ? '总指挥远程指令' : '副指挥派活';
          if (sentAtts.length) {
            const bodyEl = optNode.querySelector('.collab-msg-body');
            if (bodyEl) {
              bodyEl.insertAdjacentHTML('afterend', renderAttachmentsHtml(sentAtts));
              hydrateMessageAttachments(optNode, roomId, sentAtts);
            }
          }
        }
        if (res?.hostNeedsUpdateForBinary) {
          showToast('指令已派发（文本文档已自动内联送达；图片/二进制附件需机主更新客户端后直接识图）', 'warn', 5500);
        } else if (res?.queuedOffline) {
          showToast('机主当前离线，指令与附件已暂存待办，对方上线后自动执行', 'ok', 3600);
        } else if (res?.attachmentsInlinedText) {
          showToast('已通过中继派发，文档内容已随指令送达机主工作流', 'ok', 3600);
        } else {
          showToast('已通过轻量中继派发给机主执行机', 'ok', 3600);
        }
        if (!res?.queuedOffline && studio.currentRoom?.id === roomId) {
          if (!studio.currentRoom.running && studio.currentRoom.pausedRun) {
            clearStalePausedUi(studio.currentRoom, { running: false });
          }
          setTimeout(() => {
            if (studio.currentRoom?.isRemote && studio.currentRoom?.id === roomId) {
              pollRelayProgressNow().catch(() => {});
            }
          }, 1200);
        }
      } catch (err) {
        if (optNode && optNode.isConnected) optNode.remove();
        if (ta && studio.currentRoom?.id === roomId) {
          ta.value = draftText;
          syncPromptHeight(ta);
        }
        if (remoteAtts.length) {
          studio.pendingAttachments = [...remoteAtts, ...(studio.pendingAttachments || [])];
          renderAttachBar();
        }
        if (quote && !studio.pendingQuote) {
          studio.pendingQuote = quote;
          renderQuoteBar();
        }
        showToast('派发失败：' + err.message, 'error', 4500);
      } finally {
        studio.guidanceSending = false;
        if (runBtn && runBtn.isConnected) {
          runBtn.disabled = false;
          if (prevBtnText) runBtn.textContent = prevBtnText;
          updateRunningUi();
        }
      }
      return;
    }
    if (studio.currentRoom.running) {
      if (studio.pendingAttachments.some(item => item.loading)) { showToast('附件正在读取，请稍后发送', 'warn'); return; }
      const guidanceAttachments = studio.pendingAttachments.slice();
      if (!prompt && !guidanceAttachments.length) {
        ta?.focus();
        showToast('请输入补充意见或添加附件', 'warn');
        return;
      }
      const roomId = studio.currentRoom.id;
      studio.guidanceSending = true;
      let clearAttachmentsOnFinally = false;
      try {
        const gRes = await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/guidance`, {
          method: 'POST',
          signal: guidanceAttachments.length ? AbortSignal.timeout(COLLAB_UPLOAD_TIMEOUT_MS) : undefined,
          body: JSON.stringify({ text: composeQuotedPrompt(prompt) || '请查看并处理补充附件。', attachments: guidanceAttachments.map(({ name, data }) => ({ name, data })), interrupt: true }),
        });
        if (gRes?.queued) {
          if (ta.value === draftText) { ta.value = ''; syncPromptHeight(ta); }
          studio.pendingQuote = null;
          renderQuoteBar();
          clearAttachmentsOnFinally = true;
          showToast('当前协作室忙碌，你的指令已自动加入待办队列', 'ok');
          return;
        }
        if (gRes?.deduplicated) {
          if (ta.value === draftText) { ta.value = ''; syncPromptHeight(ta); }
          studio.pendingQuote = null;
          renderQuoteBar();
          clearAttachmentsOnFinally = true;
          showToast('相同补充意见已收录，无需重复发送', 'info');
          return;
        }
        clearAttachmentsOnFinally = true;
        if (studio.currentRoom?.id === roomId) {
          if (ta.value === draftText) { ta.value = ''; syncPromptHeight(ta); }
          if (studio.pendingQuote === quote) {
            studio.pendingQuote = null;
            renderQuoteBar();
          }
        }
        if (gRes?.interrupted) {
          showToast('已暂停正在执行的成员，主控整合后恢复执行', 'ok');
        } else {
          showToast(gRes?.merged ? '已合入当前任务进度（不打断正在执行的模型）' : '已将补充意见和附件发送给正在协作的成员', 'ok');
        }
      } catch (err) {
        if (studio.currentRoom?.id === roomId) {
          let unsentText = prompt && !ta.value.includes(prompt) ? draftText : '';
          if (quote && studio.pendingQuote?.id !== quote.id) {
            if (!studio.pendingQuote) {
              studio.pendingQuote = quote;
              renderQuoteBar();
            } else {
              unsentText = composeQuotedPrompt(unsentText);
            }
          }
          if (unsentText) { ta.value = [unsentText, ta.value].filter(Boolean).join('\n\n'); syncPromptHeight(ta); }
        }
        showToast('发送补充意见失败：' + err.message, 'error', 4500);
        return;
      } finally {
        if (clearAttachmentsOnFinally && guidanceAttachments.length) {
          studio.pendingAttachments = studio.pendingAttachments.filter(item => !guidanceAttachments.includes(item));
          renderAttachBar();
        }
        studio.guidanceSending = false;
      }
      return;
    }

    if (studio.pendingAttachments.some(item => item.loading)) { showToast('附件正在读取，请稍后发送', 'warn'); return; }
    const atts = (studio.pendingAttachments || []).slice();
    if (!prompt && !atts.length) {
      ta?.focus();
      showToast('请先在下方输入要分工协作的总目标或添加附件', 'warn');
      return;
    }
    let finalPrompt = composeQuotedPrompt(prompt) || '请查看并处理我发送的附件。';
    if (/(^|\s)@feedback(?:#(\d+))?(?=\s|$)/i.test(finalPrompt)) {
      try {
        finalPrompt = await expandFeedbackMentions(finalPrompt);
      } catch (err) {
        showToast('拉取问题反馈失败：' + (err?.message || '请确认管理员登录状态'), 'error', 4500);
        return;
      }
    }
    const isRollback = !atts.length && /^\/rollback(?:\s+\S+)?$/i.test(finalPrompt.trim());
    const trimmedPrompt = finalPrompt.trim();
    let promptNoQuote = trimmedPrompt.replace(/^(?:[ \t]*>[^\n]*(?:\r?\n|$))+\s*/, '');
    if (!promptNoQuote.startsWith('@') && /^>\s*引用「/.test(trimmedPrompt)) {
      const mMulti = trimmedPrompt.match(/^>\s*引用「[^\n]*」：[\s\S]*?\r?\n\r?\n(@[\s\S]+)$/);
      if (mMulti) promptNoQuote = mMulti[1].trim();
    }
    const isDirectMember = Boolean(matchLeadingMentionClient(promptNoQuote, studio.currentRoom.members || []));
    if (!isRollback && !isDirectMember) {
      const conflict = findParallelModelConflict({
        mode: studio.currentRoom.mode || 'orchestrated',
        members: studio.currentRoom.members || [],
      });
      if (conflict) {
        showParallelConflictModal(conflict);
        return;
      }
    }
    const pendingFbIds = (!isRollback && !isDirectMember) ? extractFeedbackIdsFromPrompt(finalPrompt) : [];
    ta.value = '';
    syncPromptHeight(ta);
    studio.pendingAttachments = [];
    renderAttachBar();
    studio.pendingQuote = null;
    renderQuoteBar();

    let optimisticNode = null;
    try {
      if (pendingFbIds.length) {
        savePendingFeedbackForRoom(studio.currentRoom.id, pendingFbIds, studio.currentRoom.deliverable?.version || 0);
      }
      studio.currentRoom.running = true;
      updateRunningUi();
      const phaseBar = $('#collab-phase-bar');
      if (phaseBar) {
        phaseBar.classList.remove('hidden');
        phaseBar.innerHTML = '<span class="collab-pulse"></span><span>🚀 正在派发任务…</span>';
      }
      const stream = $('#collab-stream');
      if (stream && !stream.querySelector('.collab-empty-card')) {
        optimisticNode = buildMessageNode({
          id: 'opt_' + Date.now(),
          type: 'user',
          senderName: '我（总指挥）',
          roleLabel: '人类监督',
          text: finalPrompt,
          at: Date.now(),
          status: 'done',
        }, studio.currentRoom.members || [], studio.currentRoom.id);
        optimisticNode.dataset.optimisticUser = '1';
        stream.appendChild(optimisticNode);
        stream.scrollTop = stream.scrollHeight;
        updateJumpBottomBtn(false);
      }
      trackRunningRoom(studio.currentRoom.id, studio.currentRoom.name, studio.currentRoom.deliverable?.version || 0);
      const runRes = await apiJson(`/api/collab/rooms/${encodeURIComponent(studio.currentRoom.id)}/run`, {
        method: 'POST',
        signal: atts.length ? AbortSignal.timeout(COLLAB_UPLOAD_TIMEOUT_MS) : undefined,
        body: JSON.stringify({
          prompt: finalPrompt,
          attachments: atts.map(({ name, data }) => ({ name, data })),
        }),
      });
      if (runRes?.queued) {
        optimisticNode?.remove();
        studio.currentRoom.running = true;
        updateRunningUi();
        showToast('指令已进入待办队列，当前任务结束后将自动接续执行', 'ok', 3600);
      } else if (runRes?.rolledBack) {
        optimisticNode?.remove();
        studio.currentRoom.running = false;
        studio.trackedRunningRooms.delete(studio.currentRoom.id);
        if (!studio.trackedRunningRooms.size) stopBgPoller();
        updateRunningUi();
        await selectRoom(studio.currentRoom.id);
        showToast(`已回滚：恢复 ${runRes.restored?.length || 0} 个，删除 ${runRes.deleted?.length || 0} 个文件`, 'ok', 4200);
      }
    } catch (err) {
      if (pendingFbIds.length) clearPendingFeedbackForRoom(studio.currentRoom?.id);
      optimisticNode?.remove();
      ta.value = prompt;
      syncPromptHeight(ta);
      studio.pendingAttachments = atts;
      renderAttachBar();
      studio.pendingQuote = quote;
      renderQuoteBar();
      studio.currentRoom.running = false;
      studio.trackedRunningRooms.delete(studio.currentRoom.id);
      if (!studio.trackedRunningRooms.size) stopBgPoller();
      updateRunningUi();
      pushUiNotice('启动协作失败：' + err.message);
    }
  }

  async function triggerRoomRollback(checkpointId = '') {
    const r = studio.currentRoom;
    if (!r || r.running) return;
    const cps = r.checkpoints || [];
    if (!cps.length) { showToast('当前没有可回滚的改前快照', 'warn'); return; }
    const targetCp = checkpointId ? cps.find((x) => x.id === checkpointId) : cps[cps.length - 1];
    const filesHint = (targetCp?.files || []).slice(0, 6).map((f) => f.relPath).join('、') || '上一轮写入文件';
    if (typeof window.confirm === 'function' && !window.confirm(`确定回滚最近一次改前快照？\n涉及：${filesHint}`)) return;
    try {
      const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ checkpointId: targetCp?.id || '' }),
      });
      if (res?.room) studio.currentRoom = res.room;
      renderMentionBar();
      renderMessages();
      renderInspectorBody();
      showToast(`已回滚：恢复 ${res.restored?.length || 0} 个，删除 ${res.deleted?.length || 0} 个文件`, 'ok', 4500);
    } catch (err) {
      showToast('回滚失败：' + err.message, 'error', 4500);
    }
  }

  async function patchRoom(patch) {
    if (!studio.currentRoom) return;
    const data = await apiJson(`/api/collab/rooms/${encodeURIComponent(studio.currentRoom.id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    studio.currentRoom = data.room;
    if (data.room?.id) {
      studio.roomCache.set(data.room.id, data.room);
      studio.lastRenderedRoomSig = roomRenderFingerprint(data.room);
      if (Array.isArray(studio.rooms)) {
        const idx = studio.rooms.findIndex((item) => item && item.id === data.room.id);
        if (idx >= 0) studio.rooms[idx] = { ...studio.rooms[idx], ...data.room };
      }
    }
    renderRoomHeader();
    renderRosterBar();
    renderMentionBar();
    renderRoomsList();
    if (!studio.currentRoom?.running) renderMessages();
    return data.room;
  }

  function renderInspectorBody() {
    const body = $('#collab-ins-body');
    if (!body) return;
    delete body.__syncHarnesses;
    const r = studio.currentRoom;
    if (studio.activeTab !== 'comfy' || !isCreativeRoom(r)) window.AgentChatComfyStudio?.unmountCollabPanel?.();
    const countEl = $('#collab-members-count');
    if (countEl) countEl.textContent = String((r?.members || []).length);

    if (!r) {
      const hasLocal = Boolean(studio.activeEngine);
      const hintByTab = {
        deliverable: hasLocal
          ? '创建或选择一个协作室后，各成员汇聚的<b>唯一最终成果</b>与每轮分工进度会展示在这里。'
          : '选择左侧的<b>好友共享协作室</b>或<b>协作组</b>后，这里会展示共享产物与执行进度。',
        roster: hasLocal
          ? '这里用来配置协作室里每一位 Agent 使用的<b>平台 Bot / 本机 CLI / 直连 API</b>以及<b>各自选用的模型</b>。'
          : '进入好友共享的协作室后，可在这里只读查看机主配置好的 AI 团队阵容。',
        sandbox: '创建或进入协作室后，所有模型执行的命令流、文件读写与隔离网页预览都会折叠展示在这里，<b>全程后台静默运行，不抢鼠标与桌面焦点</b>。',
      };
      body.innerHTML = `
        <div style="padding:18px;font-size:12.5px;color:var(--airy-ink-muted);line-height:1.65;">
          <div style="margin-bottom:12px;">${hintByTab[studio.activeTab] || hintByTab.deliverable}</div>
          ${hasLocal ? '<button type="button" class="collab-btn primary sm" id="collab-ins-new-btn">＋ 新建协作室</button>' : ''}
        </div>
      `;
      const insNew = $('#collab-ins-new-btn', body);
      if (insNew) insNew.onclick = () => renderNewRoomModal();
      return;
    }

    if (studio.activeTab === 'comfy' && isCreativeRoom(r)) {
      if (typeof window.AgentChatComfyStudio?.mountCollabPanel === 'function') {
        window.AgentChatComfyStudio.mountCollabPanel(body, {
          room: r,
          onToast: (msg, kind) => showToast(msg, kind === 'error' ? 'error' : (kind === 'ok' ? 'ok' : 'warn')),
          onFillPrompt: (text) => {
            const ta = $('#collab-prompt');
            if (!ta) return;
            ta.value = text;
            syncPromptHeight(ta);
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          },
          onOpenStudio: (wfId) => window.AgentChatComfyStudio?.openWorkflow?.(wfId || ''),
          onOpenBindModal: () => openComfyRoomBindModal(),
        });
      } else {
        body.innerHTML = '<div style="padding:18px;font-size:12.5px;color:var(--airy-ink-muted);">正在加载创作面板模块，请稍候…</div>';
      }
      return;
    }

    if (studio.activeTab === 'roster' && !r.isRemote && getActiveRoomChannel(r) === 'assistant') {
      queueMicrotask(() => {
        if (!body.isConnected || body.querySelector('.pa-roster-assist')) return;
        const tip = document.createElement('details');
        tip.className = 'pa-roster-assist';
        const chips = isCreativeRoom(r)
          ? [
              ['加提示词助手', '帮我新增或优化一个轻量成员，专门负责中英文生图提示词与 LoRA 触发词润色'],
              ['换更强主控', '建议把工作流架构师换成推理和审美更强的模型吗？给我方案'],
              ['省额度配比', '把辅助角色换成轻量或本机 Bot 省额度，保留主控精准调优'],
              ['设置预算', '帮我把单次任务的 Token 预算设置为 200 万'],
            ]
          : [
              ['省钱配置', '帮我把工作流配成省额度模式：简单活全部走轻量模型，强模型只做主控和最难的部分'],
              ['加强审查', '把审查换成更强、和执行不同家的模型，返工上限设为 2 轮'],
              ['加一个执行', '照现有轻量执行成员再加一个，专门负责写测试'],
              ['设置预算', '帮我把单次任务的 Token 预算设置为 300 万'],
            ];
        tip.innerHTML = `
          <summary class="cb-fold-title">${paIcon('spark')} 让助手帮你配</summary>
          <small>低风险调整可撤销，高风险操作会先确认。</small>
          <div class="pa-roster-assist-chips">${chips.map(([label, prompt]) => `<button type="button" class="pa-chip-btn" data-cfg-prompt="${esc(prompt)}">${esc(label)}</button>`).join('')}</div>
        `;
        tip.querySelectorAll('[data-cfg-prompt]').forEach((btn) => {
          btn.onclick = () => {
            const ta = $('#collab-prompt');
            if (!ta) return;
            ta.value = btn.getAttribute('data-cfg-prompt') || '';
            syncPromptHeight(ta);
            ta.focus();
          };
        });
        body.prepend(tip);
      });
    }

    if (studio.activeTab === 'deliverable') {
      const isCoView = isCoCommanderView(r) || Boolean(r.isRemote);
      const canRetryTask = !r.running && (isLocalOwnerView(r) || isRemoteOwnerView(r) || (isCoCommanderView(r) && !isCoCommanderPaused(r) && getEffectiveViewerPermission(r) !== 'readonly'));
      const tasks = r.tasks || [];
      const doneCount = tasks.filter((t) => t.status === 'done').length;
      const allTasksDone = tasks.length > 0 && doneCount === tasks.length;
      const tasksHtml = tasks.length
        ? `
          <details class="collab-mini-tasks" ${r.running || !allTasksDone ? 'open' : ''}>
            <summary>📌 分工进度（已完成 ${doneCount} / ${tasks.length} 项）</summary>
            <div class="collab-mini-task-list">
              ${tasks.map((t) => `
                <div class="collab-task-card" style="margin-bottom:0;">
                  <div class="collab-task-head">
                    <span class="collab-status-dot ${esc(t.status)}"></span>
                    <b class="collab-task-title">${esc(t.title)}</b>
                  </div>
                  <div class="collab-task-subrow">
                    <span class="collab-task-assignee">@${esc(t.assigneeName || '')}</span>
                    ${(canRetryTask && (t.status === 'error' || t.status === 'done')) ? `<button type="button" class="collab-btn sm cb-retry-task" data-task-id="${esc(t.id)}" title="单独重跑这个子任务，无需重走主控规划">↻ 重跑</button>` : ''}
                  </div>
                  ${t.output ? `<details style="margin-top:5px;font-size:11.5px;"><summary style="cursor:pointer;color:var(--accent)">查看产出 (${t.output.length} 字)</summary><div style="margin-top:5px;">${renderSimpleMarkdown(t.output)}</div></details>` : ''}
                </div>
              `).join('')}
            </div>
          </details>
        `
        : '';

      const sharedArts = Array.isArray(r.sharedArtifacts) && r.sharedArtifacts.length
        ? r.sharedArtifacts
        : (Array.isArray(studio.remoteRoomMeta?.artifacts) ? studio.remoteRoomMeta.artifacts : []);
      const sharedArtsHtml = sharedArts.length
        ? `
          <details class="collab-mini-tasks" open>
            <summary>📦 共享产物（${sharedArts.length} 个 · 按需流式下载）</summary>
            <div class="collab-mini-task-list">
              ${sharedArts.slice().reverse().map((a) => `
                <div class="collab-task-card" style="margin-bottom:0;">
                  <div class="collab-task-head">
                    <b class="collab-task-title">${esc(a.name)}</b>
                    <small style="margin-left:auto;color:var(--airy-ink-muted);">${Math.max(1, Math.round((Number(a.size) || 0) / 1024))} KB</small>
                  </div>
                  <div class="collab-task-subrow">
                    <span class="collab-task-assignee">${esc(a.kind || 'patch')} · ${esc(String(a.sha256 || '').slice(0, 8))}</span>
                    <button type="button" class="collab-btn sm primary cb-relay-art-dl" data-art-id="${esc(a.id)}">⬇️ 按需下载</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </details>
        `
        : '';

      const wireTaskRetryButtons = () => {
        body.querySelectorAll('.cb-retry-task').forEach((btn) => {
          btn.onclick = async () => {
            const taskId = btn.dataset.taskId;
            if (!taskId || !studio.currentRoom || studio.currentRoom.running) return;
            btn.disabled = true;
            try {
              studio.currentRoom.running = true;
              updateRunningUi();
              trackRunningRoom(studio.currentRoom.id, studio.currentRoom.name, studio.currentRoom.deliverable?.version || 0);
              const ctrlFn = window.__collabSendRoomControl;
              if (ctrlFn) {
                await ctrlFn(studio.currentRoom, 'retry-task', { taskId });
              } else {
                await apiJson(`/api/collab/rooms/${encodeURIComponent(studio.currentRoom.id)}/retry-task`, {
                  method: 'POST',
                  body: JSON.stringify({ taskId }),
                });
              }
              if (studio.currentRoom.isRemote) startEventStream(studio.currentRoom.id, { isRemote: true });
              showToast('已开始单独重跑该子任务', 'ok');
            } catch (err) {
              studio.currentRoom.running = false;
              studio.trackedRunningRooms.delete(studio.currentRoom.id);
              if (!studio.trackedRunningRooms.size) stopBgPoller();
              updateRunningUi();
              btn.disabled = false;
              showToast('重跑子任务失败：' + err.message, 'error', 4500);
            }
          };
        });
      };

      const checkpoints = Array.isArray(r.checkpoints) ? r.checkpoints : [];
      const latestCp = checkpoints[checkpoints.length - 1];
      const checkpointsHtml = !isCoView && checkpoints.length
        ? `
          <div class="collab-hermes-bar" title="最近一次快照涉及 ${(latestCp?.files || []).length} 个文件">
            <span class="collab-hermes-text">🛡️ 已有 <b>${checkpoints.length}</b> 轮改前快照</span>
            <button type="button" class="collab-btn sm" id="cb-rollback-latest" ${r.running ? 'disabled' : ''}>⏪ 一键回滚</button>
          </div>`
        : '';

      const schedules = Array.isArray(r.schedules) ? r.schedules : [];
      const schedulesHtml = isCoView ? '' : `
        <details class="collab-mini-tasks">
          <summary>定时巡检 <span class="collab-sec-n">${schedules.length}</span></summary>
          <div class="collab-sched-box">
            ${schedules.length
              ? schedules.map((s) => `
                <div class="collab-sched-item">
                  <div class="collab-sched-info"><b>${esc(s.label || '巡检任务')}</b> · 每 ${Number(s.intervalMinutes) || 60} 分钟</div>
                  <button type="button" class="collab-btn sm danger cb-del-sched" data-sched-id="${esc(s.id)}">移除</button>
                </div>`).join('')
              : '<div style="font-size:11.5px;color:var(--airy-ink-muted);">暂无定时巡检，可在下方添加一个周期自动任务。</div>'}
            <div class="collab-sched-form">
              <div class="collab-sched-presets">
                <button type="button" class="collab-preset-chip" data-preset-label="每日项目巡检" data-preset-min="1440" data-preset-prompt="每天巡检当前项目状态、未完成待办和潜在隐患，输出精简中文日报。">🌅 每日巡检</button>
                <button type="button" class="collab-preset-chip" data-preset-label="定时进度汇总" data-preset-min="180" data-preset-prompt="汇总本协作室最近改动、未收尾事项和下一步建议，控制在 300 字内。">📊 进度汇总</button>
                <button type="button" class="collab-preset-chip" data-preset-label="服务健康检查" data-preset-min="60" data-preset-prompt="检查当前项目服务端口、日志报错和最近改动是否健康，有问题立即汇报。">🛡️ 服务体检</button>
              </div>
              <div style="display:flex;gap:4px;">
                <input type="text" id="cb-sched-label" placeholder="名称（如：每日巡检）" style="flex:1;min-width:0;">
                <input type="number" id="cb-sched-min" value="60" min="5" max="10080" style="width:74px;" title="执行间隔（分钟）">
              </div>
              <div style="display:flex;gap:4px;">
                <input type="text" id="cb-sched-prompt" placeholder="到点后自动让协作室执行的指令…" style="flex:1;min-width:0;">
                <button type="button" class="collab-btn sm primary" id="cb-add-sched">＋ 添加</button>
              </div>
            </div>
          </div>
        </details>`;

      const wireDeliverableExtras = () => {
        wireTaskRetryButtons();
        body.querySelectorAll('.cb-relay-art-dl').forEach((btn) => {
          btn.onclick = async () => {
            const aid = btn.dataset.artId;
            const artObj = sharedArts.find((x) => x.id === aid);
            btn.disabled = true;
            try {
              await downloadRelayArtifact(aid, r.id, artObj?.name || 'artifact');
            } catch (err) {
              showToast('下载失败：' + err.message, 'error', 4500);
            } finally {
              if (btn.isConnected) btn.disabled = false;
            }
          };
        });
        const rbBtn = $('#cb-rollback-latest', body);
        if (rbBtn) rbBtn.onclick = () => triggerRoomRollback();
        body.querySelectorAll('.cb-del-sched').forEach((btn) => {
          btn.onclick = async () => {
            try {
              const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/schedules?id=${encodeURIComponent(btn.dataset.schedId)}`, { method: 'DELETE' });
              studio.currentRoom.schedules = res.schedules || [];
              renderInspectorBody();
              showToast('已移除定时巡检', 'ok');
            } catch (err) {
              showToast('移除失败：' + err.message, 'error');
            }
          };
        });
        const addSchedBtn = $('#cb-add-sched', body);
        body.querySelectorAll('.collab-preset-chip').forEach((chip) => {
          chip.onclick = () => {
            const l = $('#cb-sched-label', body);
            const mn = $('#cb-sched-min', body);
            const pr = $('#cb-sched-prompt', body);
            if (l) l.value = chip.dataset.presetLabel || '';
            if (mn) mn.value = chip.dataset.presetMin || '60';
            if (pr) { pr.value = chip.dataset.presetPrompt || ''; pr.focus(); }
          };
        });
        if (addSchedBtn) {
          addSchedBtn.onclick = async () => {
            const label = String($('#cb-sched-label', body)?.value || '').trim();
            const intervalMinutes = Number($('#cb-sched-min', body)?.value || 60);
            const schedPrompt = String($('#cb-sched-prompt', body)?.value || '').trim();
            if (!schedPrompt) { showToast('请填写定时执行指令', 'warn'); return; }
            addSchedBtn.disabled = true;
            try {
              const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/schedules`, {
                method: 'POST',
                body: JSON.stringify({ label, intervalMinutes, prompt: schedPrompt }),
              });
              studio.currentRoom.schedules = res.schedules || [];
              renderInspectorBody();
              showToast(`已添加定时巡检：每 ${intervalMinutes} 分钟`, 'ok');
            } catch (err) {
              addSchedBtn.disabled = false;
              showToast('添加失败：' + err.message, 'error');
            }
          };
        }
      };

      const del = r.deliverable;
      if (!del || !del.content) {
        body.innerHTML = `${sharedArtsHtml}${checkpointsHtml}${schedulesHtml}${tasksHtml}<div style="padding:18px;font-size:12.5px;color:var(--airy-ink-muted);line-height:1.65;">成员协作完成并经主控定稿后，<b>本轮最终成果</b>会同步至顶部快捷入口与此处卡片，支持宽屏阅读、历史切换与导出。</div>`;
        wireDeliverableExtras();
      wireDisagreementActions(body, r.id);
        return;
      }
      const hist = getDeliverableHistory(del);
      const activeVer = studio.selectedVersion || del.version || 1;
      const shown = hist.find((h) => h.version === activeVer) || del;
      const shownTitle = getDeliverableTitle(shown, r);
      const previewText = deliverablePlainPreview(shown.content);
      const fmtShortTime = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
      const shownTime = fmtShortTime(shown.at || del.updatedAt);

      const touchedFiles = Array.isArray(latestCp?.files) ? latestCp.files.slice(0, 8) : [];
      const touchedHtml = touchedFiles.length
        ? `
          <details class="collab-touched-box" open>
            <summary>
              <span>📁 本轮涉及文件（${touchedFiles.length} 个 · 点按引用）</span>
              ${r.workspaceDir ? '<button type="button" class="collab-btn sm" id="cb-insert-diff" title="在输入框插入 @diff">🔀 @diff</button>' : ''}
            </summary>
            <div class="collab-touched-chips">
              ${touchedFiles.map((f) => {
                const rel = String(f.relPath || '').trim();
                const base = rel.split(/[\\/]/).pop() || rel;
                return `<button type="button" class="collab-touched-chip" data-rel="${esc(rel)}" title="点击在输入框插入 @file:${esc(rel)}">${esc(base)}</button>`;
              }).join('')}
            </div>
          </details>
        `
        : '';

      const historyHtml = hist.length > 1
        ? `
          <details class="collab-history-box" open>
            <summary><span>🕒 历史轮次（${hist.length} 轮）</span></summary>
            <div class="collab-history-list">
              ${[...hist].reverse().map((h) => `
                <div class="collab-history-item ${h.version === activeVer ? 'is-active' : ''}" data-ver="${h.version}">
                  <span class="collab-history-ver">v${h.version}</span>
                  <span class="collab-history-title" title="${esc(getDeliverableTitle(h, r))}">${esc(getDeliverableTitle(h, r))}</span>
                  <span class="collab-history-time">${esc(fmtShortTime(h.at))}</span>
                  <button type="button" class="collab-history-read" data-read-ver="${h.version}" title="宽屏阅读 v${h.version}">📖</button>
                </div>
              `).join('')}
            </div>
          </details>
        `
        : '';

      body.innerHTML = `
        <div class="collab-deliverable-bar">
          <select id="collab-ver-select" style="height:28px;border-radius:7px;border:1px solid var(--airy-hairline-strong);padding:0 6px;font-size:12px;">
            ${hist.map((h) => {
              const rawT = getDeliverableTitle(h, r);
              const optT = rawT.length > 30 ? `${rawT.slice(0, 28)}…` : rawT;
              return `<option value="${h.version}" ${h.version === activeVer ? 'selected' : ''}>${esc(optT)} · v${h.version}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="collab-deliverable-card">
          <div class="collab-deliverable-card-title">${esc(shownTitle)}</div>
          <div class="collab-deliverable-card-meta">第 ${activeVer} 轮 · 约 ${String(shown.content || '').length} 字${shownTime ? ' · ' + esc(shownTime) : ''}</div>
          ${renderReviewAndEvidenceBadges(shown)}
          ${renderDisagreementCards(shown)}
          <div class="collab-deliverable-preview">${esc(previewText)}${String(shown.content || '').length > 220 && !splitDeliverableNextSteps(shown.content).nextSteps ? '…' : ''}</div>
          <div class="collab-deliverable-actions">
            <button type="button" class="collab-btn sm primary" id="collab-open-reader">📖 宽屏阅读</button>
            ${del.lessonDraft && activeVer === del.version ? '<button type="button" class="collab-btn sm" id="collab-save-lesson">审核经验草稿</button>' : ''}
            <button type="button" class="collab-btn sm" id="collab-quote-del">↩ 引用追问</button>
            <button type="button" class="collab-btn sm" id="collab-copy-del">📋 复制</button>
          </div>
          <div class="collab-deliverable-subactions">
            <button type="button" class="collab-sublink-btn" id="collab-dl-del">⬇️ 下载 .md</button>
            ${!isCoView ? '<span>·</span><button type="button" class="collab-sublink-btn" id="collab-save-del">💾 写入磁盘</button><span>·</span><button type="button" class="collab-sublink-btn" id="collab-pub-patch">📤 发补丁到公共区</button><span>·</span><button type="button" class="collab-sublink-btn" id="collab-pub-del">📤 发终稿到公共区</button>' : ''}
          </div>
          <details class="collab-deliverable-inline">
            <summary>在侧栏展开全文</summary>
            <div class="collab-deliverable-doc">${renderSimpleMarkdown(shown.content)}</div>
          </details>
        </div>
        ${sharedArtsHtml}
        ${tasksHtml}
        ${touchedHtml}
        ${checkpointsHtml}
        ${schedulesHtml}
        ${historyHtml}
      `;
      wireDeliverableExtras();
      wireDisagreementActions(body, r.id);
      $('#collab-ver-select').onchange = (e) => {
        studio.selectedVersion = Number(e.target.value);
        renderInspectorBody();
      };
      $('#collab-open-reader').onclick = () => openDeliverableReaderModal(activeVer);
      $('#collab-save-lesson')?.addEventListener('click', () => openSaveSkillModal(del.lessonDraft, '验收经验'));
      $('#collab-quote-del').onclick = () => {
        studio.pendingQuote = {
          id: `del-v${activeVer}`,
          senderName: `最终成果 v${activeVer}`,
          roleLabel: shownTitle,
          text: String(shown.content || '').slice(0, 600),
        };
        renderQuoteBar();
        $('#collab-prompt')?.focus();
        showToast('已引用本轮成果，可直接输入追问或迭代要求', 'ok');
      };
      $('#collab-copy-del').onclick = () => copyDeliverableText(shown.content, $('#collab-copy-del'));
      $('#collab-dl-del').onclick = () => downloadDeliverableMd(r, activeVer, shown.content);
      $('#collab-save-del')?.addEventListener('click', () => saveDeliverableToDisk(r, activeVer));
      $('#collab-pub-patch')?.addEventListener('click', () => publishRoomArtifact(r, 'patch'));
      $('#collab-pub-del')?.addEventListener('click', () => publishRoomArtifact(r, 'deliverable'));
      const insertTokenInComposer = (tok) => {
        const ta = $('#collab-prompt');
        if (!ta) return;
        const cur = ta.value;
        const sep = cur && !/\s$/.test(cur) ? ' ' : '';
        ta.value = `${cur}${sep}${tok} `;
        syncPromptHeight(ta);
        ta.focus();
      };
      $('#cb-insert-diff')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        insertTokenInComposer('@diff');
      });
      body.querySelectorAll('.collab-touched-chip').forEach((btn) => {
        btn.onclick = () => insertTokenInComposer(`@file:${btn.dataset.rel}`);
      });
      body.querySelectorAll('.collab-history-read').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const v = Number(btn.dataset.readVer);
          studio.selectedVersion = v;
          openDeliverableReaderModal(v);
        };
      });
      body.querySelectorAll('.collab-history-item').forEach((row) => {
        row.onclick = () => {
          studio.selectedVersion = Number(row.dataset.ver);
          renderInspectorBody();
        };
      });
      return;
    }

    if (studio.activeTab === 'sandbox') {
      const mounted = $('#cs-sandbox-wrap',body);
      if (mounted && mounted.__roomKey===r.id && mounted.__renderLogs) {
        mounted.__renderLogs();
        return;
      }
      const roomKey=r.id;
      const renderSandboxLogsOnly = (wrapRoot) => {
        const r=studio.currentRoom;
        if(!r || r.id!==roomKey || !wrapRoot.isConnected)return;
        const events = Array.isArray(r.sandboxEvents) ? r.sandboxEvents : [];
        const urls = Array.isArray(r.sandboxUrls) ? r.sandboxUrls : [];
        const snapshot=JSON.stringify([studio.sandboxFilter,events,urls]);
        if(wrapRoot.__lastSnapshot===snapshot)return;
        const runningCnt = events.filter((e) => e && e.status === 'running').length;
        const actors = [...new Set(events.map((e) => e?.actorName).filter(Boolean))];
        if (studio.sandboxFilter !== 'all' && !actors.includes(studio.sandboxFilter)) {
          studio.sandboxFilter = 'all';
        }

        const badgeEl = $('#cs-sb-running', wrapRoot);
        if (badgeEl) badgeEl.textContent = runningCnt > 0 ? `● ${runningCnt} 路执行中` : '空闲';

        const chipsEl = $('#cs-sb-chips', wrapRoot);
        if (chipsEl) {
          chipsEl.innerHTML = urls.length
            ? urls.map((u) => `<button type="button" class="cs-sandbox-chip" data-url="${esc(u)}" title="在下方沙箱预览打开">${esc(u)}</button>`).join('')
            : '<span style="font-size:11px;color:var(--airy-ink-muted);">暂未探测到本机服务端口（运行 dev server 后将自动浮现）</span>';
        }

        const filtersEl = $('#cs-sb-filters', wrapRoot);
        if (filtersEl) {
          filtersEl.innerHTML = [
            `<button type="button" class="cs-sandbox-filter${studio.sandboxFilter === 'all' ? ' active' : ''}" data-actor="all">全部 (${events.length})</button>`,
            ...actors.map((name) => {
              const cnt = events.filter((e) => e?.actorName === name).length;
              return `<button type="button" class="cs-sandbox-filter${studio.sandboxFilter === name ? ' active' : ''}" data-actor="${esc(name)}">${esc(name)} (${cnt})</button>`;
            }),
          ].join('');
        }

        const termEl = $('#cs-sb-term', wrapRoot);
        if (termEl) {
          const filtered = (studio.sandboxFilter === 'all'
            ? events
            : events.filter((e) => e?.actorName === studio.sandboxFilter)).slice().reverse();
          const stats = $('#cs-sb-stats',wrapRoot);
          if(stats){
            const groups=new Map();
            let ok=0, failed=0, running=0;
            for(const e of filtered){
              const name=e.tool||'工具';
              const g=groups.get(name)||{count:0,failed:0,ms:0,n:0};
              groups.set(name,g);
              g.count++;
              if(e.status==='running') running++;
              else {
                if(e.status==='done' && !e.exitCode) ok++;
                else {failed++; g.failed++;}
                if(Number.isFinite(e.durationMs)){g.ms+=e.durationMs;g.n++;}
              }
            }
            stats.hidden=!filtered.length;
            stats.querySelector('summary').textContent='最近 '+filtered.length+' 条 · 成功 '+ok+' · 失败 '+failed+' · 进行中 '+running;
            const rows=stats.querySelector('div');
            const draw=()=>{
              if(!stats.open)return;
              rows.innerHTML=[...groups].sort((a,b)=>b[1].count-a[1].count).map(([name,g])=>
                '<div style="overflow-wrap:anywhere">'+esc(name)+' · '+g.count+' 条 · 失败 '+g.failed+
                (g.n?' · 平均 '+Math.round(g.ms/g.n)+' ms':'')+
                '<progress aria-label="记录占比" style="display:block;width:100%;height:6px" max="'+filtered.length+'" value="'+g.count+'"></progress></div>').join('');
            };
            stats.ontoggle=draw;
            draw();
          }
          const renderRow = (ev) => {
                const tStr = ev.ts ? new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
                const durStr = Number.isFinite(ev.durationMs) ? `${ev.durationMs}ms` : '';
                const exitStr = ev.exitCode !== null && ev.exitCode !== undefined ? `exit ${ev.exitCode}` : '';
                const metaStr = [tStr, durStr, exitStr].filter(Boolean).join(' · ');
                const dotCls = ev.status === 'running' ? 'running' : (['error','timeout'].includes(ev.status) ? 'error' : 'done');
                return `
                  <div class="cs-sandbox-ev">
                    <div class="cs-sandbox-ev-head">
                      <span class="cs-sandbox-ev-left">
                        <span class="collab-status-dot ${dotCls}"></span>
                        <span class="cs-sandbox-actor">${esc(ev.actorName || 'Agent')}</span>
                        <span class="cs-sandbox-tool">${esc(ev.tool || 'tool')}</span>
                      </span>
                      <span style="color:#94a3b8;font-size:10.5px;white-space:nowrap;">${esc(metaStr)}</span>
                    </div>
                    ${ev.summary ? `<div class="cs-sandbox-cmd">${esc(ev.summary)}</div>` : ''}
                    ${ev.outputPreview ? `<details><summary>输出详情 (${ev.outputPreview.length} 字)</summary><pre>${esc(ev.outputPreview)}</pre></details>` : ''}
                  </div>
                `;
          };
          if(!filtered.length)termEl.innerHTML = '<div style="color:#94a3b8;padding:10px 4px;">暂无后台终端活动记录；模型调用命令、读写文件或跑测试后会实时出现在这里。</div>';
          else {
            const scroll=termEl.scrollTop;
            const top=termEl.getBoundingClientRect().top;
            const oldRows=Array.from(termEl.children);
            const anchor=scroll>1 && oldRows.find(node=>node.getBoundingClientRect().bottom>top);
            const offset=anchor && anchor.getBoundingClientRect().top;
            const previous=new Map(oldRows.map(node=>[node.__eventKey,node]));
            let cursor=termEl.firstElementChild;
            for(const [i,ev] of filtered.entries()){
              const key=ev.id?'id:'+ev.id:'row:'+i;
              const signature=JSON.stringify(ev);
              let node=previous.get(key);
              if(!node || node.__signature!==signature){
                const tpl=document.createElement('template');
                tpl.innerHTML=renderRow(ev).trim();
                const next=tpl.content.firstElementChild;
                next.__eventKey=key;
                next.__signature=signature;
                if(node?.querySelector('details[open]'))next.querySelector('details')?.setAttribute('open','');
                if(node===cursor)cursor=cursor.nextElementSibling;
                node?.remove();
                node=next;
              }
              if(node!==cursor)termEl.insertBefore(node,cursor);
              cursor=node.nextElementSibling;
            }
            while(cursor){const next=cursor.nextElementSibling;cursor.remove();cursor=next;}
            if(anchor && anchor.isConnected)termEl.scrollTop+=anchor.getBoundingClientRect().top-offset;
            else if(scroll<=1)termEl.scrollTop=0;
          }
        }
        wrapRoot.__lastSnapshot=snapshot;
      };

      const savedUrl = validateSandboxPreviewUrl(studio.sandboxPreviewUrl) || '';
      body.innerHTML = `
        <div class="cs-sandbox-wrap" id="cs-sandbox-wrap">
          <div class="cs-sandbox-banner">
            <span>🛡️ 后台静默运行 · 不抢焦点不动鼠标</span>
            <span style="display:inline-flex;align-items:center;gap:6px;">
              <b id="cs-sb-running" style="font-size:11px;">空闲</b>
              <button type="button" class="collab-btn sm" id="cs-sb-clear" title="清空当前房间本地日志展示">清空</button>
            </span>
          </div>

          <div class="cs-sandbox-preview">
            <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;">
              <b>🌐 隔离预览小窗</b>
              <span style="display:inline-flex;gap:4px;">
                <button type="button" class="collab-btn sm" id="cs-sb-mode" title="切换桌面 / 手机窄屏预览">${studio.sandboxMobileMode ? '📱 手机' : '🖥️ 宽屏'}</button>
                <button type="button" class="collab-btn sm" id="cs-sb-reload" title="刷新预览画面">↻</button>
                <button type="button" class="collab-btn sm" id="cs-sb-close-frame" ${savedUrl ? '' : 'hidden'} title="收起预览框">✕</button>
              </span>
            </div>
            <div class="cs-sandbox-urlbar">
              <input type="text" id="cs-sb-url-input" placeholder="http://127.0.0.1:3000" value="${esc(savedUrl)}" />
              <button type="button" class="collab-btn sm primary" id="cs-sb-open">打开</button>
            </div>
            <div class="cs-sandbox-chips" id="cs-sb-chips"></div>
            <div class="cs-sandbox-frame-wrap" id="cs-sb-frame-wrap" ${savedUrl ? '' : 'hidden'}>
              <iframe class="cs-sandbox-frame${studio.sandboxMobileMode ? ' is-mobile' : ''}" id="cs-sb-frame" sandbox="allow-scripts allow-forms allow-same-origin" referrerpolicy="no-referrer"${savedUrl ? ` src="${esc(savedUrl)}"` : ''}></iframe>
            </div>
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;margin-top:2px;">
            <b>📟 实时静默终端流</b>
          </div>
          <div class="cs-sandbox-filters" id="cs-sb-filters"></div>
          <details id="cs-sb-stats" style="font-size:12px;max-height:160px;overflow:auto"><summary style="cursor:pointer">工具统计</summary><div></div></details>
          <div class="cs-sandbox-term" id="cs-sb-term"></div>
        </div>
      `;

      const wrapRoot = $('#cs-sandbox-wrap', body);
      const openPreviewUrl = (raw) => {
        const clean = validateSandboxPreviewUrl(raw);
        if (clean === null) {
          showToast('仅允许预览本机 http://127.0.0.1:*、http://localhost:* 或 https://* 地址', 'warn');
          return;
        }
        studio.sandboxPreviewUrl = clean;
        const inputEl = $('#cs-sb-url-input', wrapRoot);
        const frameWrap = $('#cs-sb-frame-wrap', wrapRoot);
        const frameEl = $('#cs-sb-frame', wrapRoot);
        const closeFrameBtn = $('#cs-sb-close-frame', wrapRoot);
        if (inputEl) inputEl.value = clean;
        if (frameEl) frameEl.src = clean || 'about:blank';
        if (frameWrap) frameWrap.hidden = !clean;
        if (closeFrameBtn) closeFrameBtn.hidden = !clean;
      };

      $('#cs-sb-open', wrapRoot).onclick = () => openPreviewUrl($('#cs-sb-url-input', wrapRoot)?.value || '');
      $('#cs-sb-url-input', wrapRoot).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          openPreviewUrl(e.target.value);
        }
      });
      $('#cs-sb-reload', wrapRoot).onclick = () => {
        const frameEl = $('#cs-sb-frame', wrapRoot);
        const url = studio.sandboxPreviewUrl || $('#cs-sb-url-input', wrapRoot)?.value || '';
        const clean = validateSandboxPreviewUrl(url);
        if (clean && frameEl) frameEl.src = clean;
      };
      $('#cs-sb-mode', wrapRoot).onclick = (e) => {
        studio.sandboxMobileMode = !studio.sandboxMobileMode;
        e.target.textContent = studio.sandboxMobileMode ? '📱 手机' : '🖥️ 宽屏';
        $('#cs-sb-frame', wrapRoot)?.classList.toggle('is-mobile', studio.sandboxMobileMode);
      };
      $('#cs-sb-close-frame', wrapRoot).onclick = () => openPreviewUrl('');
      $('#cs-sb-clear', wrapRoot).onclick = () => {
        if(studio.currentRoom?.id!==roomKey)return;
        studio.currentRoom.sandboxEvents = [];
        renderSandboxPillBadge();
        renderSandboxLogsOnly(wrapRoot);
      };
      wrapRoot.addEventListener('click', (e) => {
        const chip = e.target.closest('.cs-sandbox-chip');
        if (chip?.dataset?.url) {
          openPreviewUrl(chip.dataset.url);
          return;
        }
        const fBtn = e.target.closest('.cs-sandbox-filter');
        if (fBtn?.dataset?.actor) {
          studio.sandboxFilter = fBtn.dataset.actor;
          renderSandboxLogsOnly(wrapRoot);
        }
      });

      wrapRoot.__roomKey=roomKey;
      wrapRoot.__renderLogs=()=>renderSandboxLogsOnly(wrapRoot);
      renderSandboxLogsOnly(wrapRoot);
      return;
    }

    if (!isLocalOwnerView(r)) {
      const members = r.members || [];
      const isRemOwner = isRemoteOwnerView(r);
      const effPermLabel = coPermissionLabels.get(getEffectiveViewerPermission(r)) || '工作区内';
      const noteHtml = isRemOwner
        ? '📱 你当前在<b>手机/远程机主模式</b>查看工作流阵容；可在聊天区通过 <b>📁 工作区</b> 读写与上传文件、调整待办优先级并切换执行权限。'
        : `🛡️ 你当前是<b>副指挥</b>（当前生效权限：<b>${esc(effPermLabel)}</b>），可查看机主配置好的 AI 团队阵容并派活（不可修改机主电脑的模型、目录或 API Key）。`;
      body.innerHTML = `
        <div class="collab-sandbox-note" style="padding:10px 12px;margin-bottom:10px;border-radius:8px;background:rgba(37,99,235,0.08);font-size:12px;">
          ${noteHtml}
        </div>
        ${members.length ? members.map((m) => `
          <div class="collab-task-card" style="margin-bottom:8px;">
            <div class="collab-task-head">
              ${memberAvatarHtml(m.name, m.role, memberLiveStatus(m), true, m)}
              <b class="collab-task-title">${esc(m.name)}</b>
              <span class="collab-roster-role ${roleBadgeClass(m.role)}">${esc(roleBadgeLabel(m.role))}</span>
            </div>
            <div class="collab-task-subrow">
              <span>${esc(resolveMemberModelLabel(m))}</span>
              <span>${m.enabled === false ? '已停用' : '就绪'}</span>
            </div>
            ${m.specialty ? `<div style="font-size:11.5px;color:var(--airy-ink-muted);margin-top:4px;">${esc(m.specialty)}</div>` : ''}
          </div>
        `).join('') : '<div style="padding:14px;font-size:12px;color:var(--airy-ink-muted);">暂未同步到团队成员信息，请待机主上线同步。</div>'}
      `;
      return;
    }
    renderRosterEditor(body, r);
  }

  function getDeliverableHistory(del) {
    if (!del) return [];
    return Array.isArray(del.history) && del.history.length
      ? del.history
      : [{ version: del.version || 1, title: del.title || '', content: del.content, at: del.updatedAt }];
  }

  async function copyDeliverableText(content, btn) {
    await navigator.clipboard.writeText(String(content || ''));
    if (btn) {
      btn.textContent = '已复制 ✓';
      setTimeout(() => { if (btn.isConnected) btn.textContent = '复制全文'; }, 1400);
    }
  }

  function downloadDeliverableMd(r, ver, content) {
    const blob = new Blob([String(content || '')], { type: 'text/markdown;charset=utf-8' });
    return triggerAttachmentDownload(blob, `${r?.name || 'collab'}-v${ver}.md`);
  }

  function openCollabInputModal({
    title = '请输入内容',
    description = '',
    placeholder = '',
    defaultValue = '',
    confirmText = '确定',
    multiline = false,
  } = {}) {
    return new Promise((resolve) => {
      const parent = document.getElementById('workspace-collab') || document.body;
      document.getElementById('collab-input-modal')?.remove();
      const backdrop = document.createElement('div');
      backdrop.id = 'collab-input-modal';
      backdrop.className = 'collab-modal-backdrop';
      const fieldHtml = multiline
        ? `<textarea id="collab-input-modal-val" rows="3" placeholder="${esc(placeholder)}" style="width:100%;box-sizing:border-box;resize:vertical;"></textarea>`
        : `<input id="collab-input-modal-val" type="text" placeholder="${esc(placeholder)}" style="width:100%;box-sizing:border-box;">`;
      backdrop.innerHTML = `
        <div class="collab-modal" role="dialog" aria-modal="true" style="max-width:460px;">
          <div class="collab-modal-head">
            <h3>${esc(title)}</h3>
            <button type="button" class="collab-btn sm" id="collab-input-modal-x">×</button>
          </div>
          <div class="collab-modal-body">
            ${description ? `<p style="margin:0 0 8px;font-size:12.5px;color:var(--airy-ink-muted);">${esc(description)}</p>` : ''}
            <div class="collab-field">${fieldHtml}</div>
          </div>
          <div class="collab-modal-foot">
            <button type="button" class="collab-btn" id="collab-input-modal-cancel">取消</button>
            <button type="button" class="collab-btn primary" id="collab-input-modal-ok">${esc(confirmText)}</button>
          </div>
        </div>
      `;
      parent.appendChild(backdrop);
      const valEl = $('#collab-input-modal-val', backdrop);
      if (valEl) valEl.value = String(defaultValue || '');
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey);
        backdrop.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          done(null);
        } else if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          done(String(valEl?.value || '').trim());
        }
      };
      document.addEventListener('keydown', onKey);
      $('#collab-input-modal-x', backdrop).onclick = () => done(null);
      $('#collab-input-modal-cancel', backdrop).onclick = () => done(null);
      $('#collab-input-modal-ok', backdrop).onclick = () => done(String(valEl?.value || '').trim());
      backdrop.onclick = (e) => { if (e.target === backdrop) done(null); };
      setTimeout(() => { valEl?.focus(); valEl?.select?.(); }, 20);
    });
  }

  async function copyTextSafe(text) {
    const str = String(text || '');
    if (!str) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch { /* fallback below */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function getCliInstallGuide(cliItem) {
    if (cliItem?.installGuide && Array.isArray(cliItem.installGuide.commands) && cliItem.installGuide.commands.length) {
      return cliItem.installGuide;
    }
    const id = String(cliItem?.id || '').trim();
    const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
    const isWin = /win/i.test(ua);
    const isMac = /mac|darwin/i.test(ua) && !isWin;
    const fallbackCatalog = {
      'codex-cli': {
        docsUrl: 'https://developers.openai.com/codex/cli',
        loginHint: '装好后若未自动登录，在终端运行一次 codex 登录（已有桌面版通常自动复用 ~/.codex）',
        commands: isWin
          ? [
              { id: 'npm', label: 'npm 一键安装（推荐，自动进 PATH）', cmd: 'npm i -g @openai/codex' },
              { id: 'winget', label: 'WinGet 安装（无 Node.js 时）', cmd: 'winget install OpenAI.Codex' },
            ]
          : (isMac
            ? [
                { id: 'npm', label: 'npm 一键安装（推荐）', cmd: 'npm i -g @openai/codex' },
                { id: 'brew', label: 'Homebrew 安装', cmd: 'brew install --cask codex' },
              ]
            : [{ id: 'npm', label: 'npm 一键安装（推荐）', cmd: 'npm i -g @openai/codex' }]),
      },
      'agy-cli': {
        docsUrl: 'https://antigravity.google/',
        loginHint: '装好后默认位于 %LOCALAPPDATA%\\agy\\bin\\agy.exe，点击「装好了，立即重扫」即可自动识别',
        commands: isWin
          ? [
              { id: 'official', label: '官方 PowerShell 一键安装（推荐）', cmd: 'irm https://antigravity.google/cli/install.ps1 | iex' },
              { id: 'gemini', label: '备选：安装 Gemini CLI', cmd: 'npm i -g @google/gemini-cli' },
            ]
          : [
              { id: 'official', label: '官方一键安装（推荐）', cmd: 'curl -fsSL https://antigravity.google/cli/install.sh | sh' },
              { id: 'gemini', label: '备选：安装 Gemini CLI', cmd: 'npm i -g @google/gemini-cli' },
            ],
      },
      'claude-cli': {
        docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview',
        loginHint: '装好后在终端运行一次 claude 完成登录授权即可',
        commands: isWin
          ? [
              { id: 'official', label: '官方脚本安装（推荐，免 Node.js）', cmd: 'irm https://claude.ai/install.ps1 | iex' },
              { id: 'npm', label: 'npm 全局安装', cmd: 'npm i -g @anthropic-ai/claude-code' },
            ]
          : [
              { id: 'official', label: '官方脚本安装（推荐）', cmd: 'curl -fsSL https://claude.ai/install.sh | bash' },
              { id: 'npm', label: 'npm 全局安装', cmd: 'npm i -g @anthropic-ai/claude-code' },
            ],
      },
      'deepseek-cli': {
        docsUrl: 'https://www.npmjs.com/package/@deepseek-ai/dsh',
        loginHint: '装好后运行 dsh 完成授权或凭据配置，即可免填 Key 调用',
        commands: [
          { id: 'dsh', label: 'npm 安装 DeepSeek Harness (dsh)（推荐）', cmd: 'npm i -g @deepseek-ai/dsh' },
          { id: 'opencode', label: '备选：安装 OpenCode CLI', cmd: 'npm i -g opencode-ai' },
        ],
      },
      'qoder-cli': {
        docsUrl: 'https://qoder.com/',
        loginHint: '装好后运行 qodercli 完成账号登录，回到此处点重扫即可',
        commands: [
          isWin
            ? { id: 'official', label: '官方 PowerShell 一键安装', cmd: 'irm https://qoder.com/install.ps1 | iex' }
            : { id: 'official', label: '官方一键安装', cmd: 'curl -fsSL https://qoder.com/install | bash' },
        ],
      },
      'workbuddy-cli': {
        docsUrl: 'https://www.npmjs.com/package/@tencent-ai/codebuddy-code',
        loginHint: '装好后运行 codebuddy 完成登录授权，回到此处点重扫即可',
        commands: [{ id: 'npm', label: 'npm 一键安装 CodeBuddy CLI', cmd: 'npm i -g @tencent-ai/codebuddy-code' }],
      },
      'gemini-cli': {
        docsUrl: 'https://github.com/google-gemini/gemini-cli',
        commands: [{ id: 'npm', label: 'npm 一键安装', cmd: 'npm i -g @google/gemini-cli' }],
      },
      'opencode-cli': {
        docsUrl: 'https://opencode.ai/',
        commands: [{ id: 'npm', label: 'npm 一键安装', cmd: 'npm i -g opencode-ai' }],
      },
      'qwen-cli': {
        docsUrl: 'https://github.com/QwenLM/qwen-code',
        commands: [{ id: 'npm', label: 'npm 一键安装', cmd: 'npm i -g @qwen-code/qwen-code' }],
      },
      'kimi-cli': {
        docsUrl: 'https://github.com/MoonshotAI/kimi-cli',
        commands: [{ id: 'uv', label: 'uv 一键安装', cmd: 'uv tool install --python 3.13 kimi-cli' }],
      },
      'aider-cli': {
        docsUrl: 'https://aider.chat/',
        commands: [{ id: 'pip', label: 'pip 一键安装', cmd: 'pip install aider-install && aider-install' }],
      },
      'cline-cli': {
        docsUrl: 'https://cline.bot/',
        commands: [{ id: 'npm', label: 'npm 一键安装', cmd: 'npm i -g cline' }],
      },
    };
    return fallbackCatalog[id] || {
      docsUrl: '',
      loginHint: cliItem?.hint || '安装独立命令行 CLI 后点击下方「装好了，立即重扫」，或手动指定可执行文件路径。',
      commands: [],
    };
  }

  function openCliInstallGuideModal(cliItem, { onReady = null } = {}) {
    if (!cliItem) return;
    const parent = document.getElementById('workspace-collab') || document.body;
    document.getElementById('collab-cli-install-modal')?.remove();
    const cleanName = String(cliItem.name || cliItem.id || 'CLI').replace(/ CLI$/, '');
    const guide = getCliInstallGuide(cliItem);
    const canLocalAction = studio.harnesses?.localExecution !== false;
    const hasAutoLaunch = canLocalAction && Array.isArray(guide.commands) && guide.commands.length > 0;
    const reasonText = cliItem.guiPath
      ? `已检测到商店/桌面端程序（${cliItem.guiPath}），由于系统沙箱隔离或未附带独立命令行入口，外部工具无法直接调用。请按下方命令安装独立 CLI（装完不会覆盖桌面版登录与配置）：`
      : (cliItem.hint || `尚未在本机找到可用的独立 ${cleanName} CLI，请按下方命令完成安装后重扫：`);

    const cmdsHtml = (guide.commands || []).map((c, idx) => `
      <div class="collab-install-cmd-card" data-method-id="${esc(c.id || String(idx))}">
        <div class="collab-install-cmd-label">${esc(c.label || `安装方式 ${idx + 1}`)}</div>
        <div class="collab-install-cmd-row">
          <code class="collab-install-code">${esc(c.cmd)}</code>
          <button type="button" class="collab-btn sm cb-install-copy" data-cmd-idx="${idx}">📋 复制</button>
          ${hasAutoLaunch ? `<button type="button" class="collab-btn sm primary cb-install-launch" data-cmd-idx="${idx}" data-method-id="${esc(c.id || '')}">🚀 一键打开终端安装</button>` : ''}
        </div>
      </div>
    `).join('');

    const backdrop = document.createElement('div');
    backdrop.id = 'collab-cli-install-modal';
    backdrop.className = 'collab-modal-backdrop';
    backdrop.innerHTML = `
      <div class="collab-modal" role="dialog" aria-modal="true" style="max-width:560px;">
        <div class="collab-modal-head">
          <h3>安装独立 ${esc(cleanName)} CLI</h3>
          <button type="button" class="collab-btn sm" id="collab-cli-install-x">×</button>
        </div>
        <div class="collab-modal-body">
          <p class="collab-install-guide-note">${esc(reasonText)}</p>
          ${cmdsHtml ? `<div class="collab-install-cmd-list">${cmdsHtml}</div>` : ''}
          ${guide.loginHint ? `<p class="collab-install-hint">💡 ${esc(guide.loginHint)}</p>` : ''}
          ${guide.docsUrl ? `<p class="collab-install-hint"><a href="${esc(guide.docsUrl)}" target="_blank" rel="noopener">🌐 打开官方安装文档 ↗</a></p>` : ''}
          <div id="collab-cli-install-status" class="collab-install-status" hidden></div>
        </div>
        <div class="collab-modal-foot">
          ${canLocalAction ? '<button type="button" class="collab-btn" id="collab-cli-install-path">📂 已有独立版 · 指定路径</button>' : ''}
          <button type="button" class="collab-btn" id="collab-cli-install-close">关闭</button>
          <button type="button" class="collab-btn primary" id="collab-cli-install-rescan">🔄 装好了，立即重扫</button>
        </div>
      </div>
    `;
    parent.appendChild(backdrop);

    const statusEl = $('#collab-cli-install-status', backdrop);
    const setStatus = (msg, warn = false) => {
      if (!statusEl) return;
      statusEl.hidden = !msg;
      statusEl.textContent = msg || '';
      statusEl.classList.toggle('is-warn', Boolean(warn));
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    };
    const closeModal = () => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
    };
    document.addEventListener('keydown', onKey);
    $('#collab-cli-install-x', backdrop).onclick = closeModal;
    $('#collab-cli-install-close', backdrop).onclick = closeModal;
    backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };

    backdrop.querySelectorAll('.cb-install-copy').forEach((btn) => {
      btn.onclick = async () => {
        const cmd = guide.commands?.[Number(btn.dataset.cmdIdx)]?.cmd || '';
        if (!cmd) return;
        const ok = await copyTextSafe(cmd);
        if (ok) {
          btn.textContent = '✓ 已复制';
          setStatus(`已复制命令：${cmd}（请粘贴到终端执行后点「立即重扫」）`);
          showToast('安装命令已复制到剪贴板', 'ok', 2600);
          setTimeout(() => { if (btn.isConnected) btn.textContent = '📋 复制'; }, 1600);
        } else {
          setStatus('剪贴板受限，请手动选中上方命令复制执行', true);
        }
      };
    });

    backdrop.querySelectorAll('.cb-install-launch').forEach((btn) => {
      btn.onclick = async () => {
        const idx = Number(btn.dataset.cmdIdx);
        const cmdObj = guide.commands?.[idx];
        if (!cmdObj) return;
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在打开终端…';
        try {
          const res = await apiJson('/api/collab/harnesses/launch-install', {
            method: 'POST',
            body: JSON.stringify({ id: cliItem.id, methodId: cmdObj.id || '' }),
          });
          if (res?.launched) {
            setStatus(`已为你打开终端运行「${cmdObj.cmd}」，请等待窗口内安装完毕并完成后点击下方「装好了，立即重扫」。`);
            showToast('已打开安装终端窗口', 'ok', 3600);
            return;
          }
          await copyTextSafe(cmdObj.cmd);
          setStatus(`当前环境需手动执行，已复制命令「${cmdObj.cmd}」，请粘贴到终端执行后点击重扫。`, true);
        } catch (err) {
          await copyTextSafe(cmdObj.cmd);
          setStatus(`一键启动终端不可用（${err?.message || '已降级复制'}），已为你复制命令「${cmdObj.cmd}」，请粘贴到 PowerShell / 终端执行后点重扫。`, true);
          showToast('已自动复制安装命令，请在终端粘贴执行', 'info', 4200);
        } finally {
          if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = origText;
          }
        }
      };
    });

    const rescanBtn = $('#collab-cli-install-rescan', backdrop);
    if (rescanBtn) {
      rescanBtn.onclick = async () => {
        const orig = rescanBtn.textContent;
        rescanBtn.disabled = true;
        rescanBtn.textContent = '⏳ 正在重扫本机 CLI…';
        setStatus('正在重扫本机 PATH 与常见安装目录…');
        try {
          const res = await apiJson('/api/collab/harnesses?refresh=1');
          studio.harnesses = res;
          syncHarnessesEverywhere();
          const fresh = (res.clis || []).find((x) => x.id === cliItem.id);
          if (fresh?.available) {
            closeModal();
            showToast(`✅ ${cleanName} CLI 已就绪：${fresh.command}`, 'ok', 4200);
            if (typeof onReady === 'function') await onReady(fresh);
            return;
          }
          setStatus(`暂未检测到独立 ${cleanName} CLI。若终端刚刚装完，可稍等片刻或新开终端确认命令生效后再重扫，也可点「指定路径」手动选中文件。`, true);
        } catch (err) {
          setStatus(`重扫失败：${err?.message || '请稍后重试'}`, true);
        } finally {
          if (rescanBtn.isConnected) {
            rescanBtn.disabled = false;
            rescanBtn.textContent = orig;
          }
        }
      };
    }

    const pathBtn = $('#collab-cli-install-path', backdrop);
    if (pathBtn) {
      pathBtn.onclick = async () => {
        await promptCustomCliPath(cliItem, pathBtn, {
          onSuccess: async (res) => {
            const fresh = (res.clis || []).find((x) => x.id === cliItem.id);
            if (fresh?.available) {
              closeModal();
              if (typeof onReady === 'function') await onReady(fresh);
            }
          },
        });
      };
    }
  }

  async function saveDeliverableToDisk(r, ver) {
    const defaultName = `${r?.name || 'deliverable'}-v${ver}.md`;
    const asked = await openCollabInputModal({
      title: '保存到本地工作区',
      description: '请输入保存文件名（将存入当前协作工作目录或默认 collab 目录）：',
      placeholder: defaultName,
      defaultValue: defaultName,
      confirmText: '保存',
    });
    if (asked === null) return;
    const name = asked.trim() || defaultName;
    try {
      const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/save-deliverable`, {
        method: 'POST',
        body: JSON.stringify({ fileName: name }),
      });
      showToast('已保存至：' + res.savedPath, 'ok', 4800);
    } catch (err) {
      showToast('保存失败：' + err.message, 'error', 4800);
    }
  }

  function openDeliverableReaderModal(versionOverride) {
    const r = studio.currentRoom;
    const del = r?.deliverable;
    if (!del || !del.content) {
      showToast('当前房间还没有生成最终成果', 'warn');
      return;
    }
    const sec = $('#workspace-collab');
    if (!sec) return;
    sec.querySelectorAll('.collab-reader-backdrop').forEach((n) => n.remove());

    const hist = getDeliverableHistory(del);
    let activeVer = Number(versionOverride || studio.selectedVersion || del.version || 1);
    if (!hist.some((h) => h.version === activeVer)) activeVer = del.version || hist[hist.length - 1]?.version || 1;

    const backdrop = document.createElement('div');
    backdrop.className = 'collab-reader-backdrop';
    const renderModalContent = () => {
      const shown = hist.find((h) => h.version === activeVer) || del;
      backdrop.innerHTML = `
        <div class="collab-reader-modal" role="dialog" aria-label="成果阅读视图">
          <div class="collab-reader-head">
            <div class="collab-reader-title-wrap">
              <select class="collab-reader-select" id="collab-reader-ver">
                ${hist.map((h) => `<option value="${h.version}" ${h.version === activeVer ? 'selected' : ''}>${esc(getDeliverableTitle(h, r))} · v${h.version}</option>`).join('')}
              </select>
            </div>
            <div class="collab-reader-tools">
              <button type="button" class="collab-btn sm" id="collab-reader-copy">复制全文</button>
              <button type="button" class="collab-btn sm" id="collab-reader-dl">下载 .md</button>
              <button type="button" class="collab-btn sm primary" id="collab-reader-save">写入磁盘</button>
              <button type="button" class="collab-btn sm" id="collab-reader-close" title="关闭 (Esc)">✕ 关闭</button>
            </div>
          </div>
          <div class="collab-reader-body">${renderReviewAndEvidenceBadges(shown)}${renderDisagreementCards(shown)}${renderSimpleMarkdown(shown.content)}</div>
        </div>
      `;
      wireDisagreementActions(backdrop, r.id, () => closeReader());
      $('#collab-reader-ver', backdrop).onchange = (e) => {
        activeVer = Number(e.target.value);
        studio.selectedVersion = activeVer;
        renderModalContent();
        if (studio.activeTab === 'deliverable') renderInspectorBody();
      };
      $('#collab-reader-copy', backdrop).onclick = () => copyDeliverableText(shown.content, $('#collab-reader-copy', backdrop));
      $('#collab-reader-dl', backdrop).onclick = () => downloadDeliverableMd(r, activeVer, shown.content);
      $('#collab-reader-save', backdrop).onclick = () => saveDeliverableToDisk(r, activeVer);
      $('#collab-reader-close', backdrop).onclick = closeReader;
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') closeReader();
    };
    const closeReader = () => {
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
    };
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeReader();
    });
    document.addEventListener('keydown', onKeyDown);
    renderModalContent();
    sec.appendChild(backdrop);
  }

  function renderRosterEditor(container, r) {
    let clis = [];
    let bots = [];
    let savedProfiles = [];
    let localModels = [];
    let presets = [];
    let catalog = {};
    let readyClis = [];
    const refreshHarnessRefs = () => {
      clis = studio.harnesses.clis || [];
      bots = studio.harnesses.apiBots || [];
      savedProfiles = Array.isArray(studio.harnesses.apiProfiles) ? studio.harnesses.apiProfiles : [];
      localModels = Array.isArray(studio.harnesses.localModels) ? studio.harnesses.localModels : [];
      presets = studio.harnesses.presets || [];
      catalog = studio.harnesses.modelCatalog || {};
      readyClis = clis.filter((c) => c.available && c.id !== 'custom-cli');
    };
    refreshHarnessRefs();
    let draftMembers = JSON.parse(JSON.stringify(r.members || []));
    const normTaskRoutingUi = (v) => {
      const s = String(v || '').trim().toLowerCase();
      return ['single-exec', 'auto', 'off'].includes(s) ? s : 'auto';
    };
    const roomDraft = {
      name: r.name || '',
      workspaceDir: r.workspaceDir || '',
      goal: r.blackboard?.goal || '',
      notes: r.blackboard?.notes || '',
      enableReview: Boolean(r.enableReview),
      enableDiffOnlyReview: Boolean(r.enableDiffOnlyReview),
      autoRouteLight: Boolean(r.autoRouteLight),
      taskRouting: normTaskRoutingUi(r.taskRouting),
      preferLightWorker: Boolean(r.preferLightWorker),
      useWorktree: Boolean(r.useWorktree),
      maxReviewReworkRounds: Number.isFinite(Number(r.maxReviewReworkRounds))
        ? Math.max(0, Math.min(6, Math.round(Number(r.maxReviewReworkRounds))))
        : 2,
      // 0 = unlimited (default). The user manages the run length.
      runBudgetMinutes: Number.isFinite(Number(r.runBudgetMinutes)) ? Math.max(0, Math.min(1440, Math.round(Number(r.runBudgetMinutes)))) : 0,
    };
    let isDirty = false;
    let settingsOpen = window.AgentChatUX?.read('collab.roomSettings')==='open';
    let orderPersistTimer = null;
    let orderPersistInFlight = false;
    let orderPersistQueued = false;

    const inferSourceKey = (m) => {
      if (m.kind === 'apibot') return `apibot::${m.botId || bots[0]?.id || ''}`;
      if (isCliKind(m.kind)) return `cli::${m.kind}`;
      if (m.apiProfileId && savedProfiles.some((p) => p.id === m.apiProfileId)) {
        return `profile::${m.apiProfileId}`;
      }
      const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
      const matchedLocal = localModels.find((lm) => normUrl(lm.baseUrl) === normUrl(m.baseUrl) && String(lm.model || '').toLowerCase() === String(m.model || '').toLowerCase());
      if (matchedLocal) return `local::${matchedLocal.id}`;
      const base = String(m.baseUrl || '').toLowerCase();
      if (m.apiType === 'anthropic' || base.includes('anthropic')) return 'http::claude-http';
      if (base.includes('deepseek')) return 'http::deepseek-http';
      if (base.includes('generativelanguage') || base.includes('gemini')) return 'http::gemini-http';
      if (base.includes('api.openai.com')) return 'http::openai-http';
      return 'http::custom';
    };

    const fetchCacheKey = (m) => {
      if (m.kind === 'apibot' && m.botId) return `bot:${m.botId}`;
      if (m.kind === 'http-openai' && m.baseUrl) return `url:${m.baseUrl.trim()}`;
      if (isCliKind(m.kind) && m.kind !== 'custom-cli') return `cli:${m.kind}`;
      return '';
    };

    const buildSourceOptions = (curKey) => {
      let unreadyOpt = '';
      if (curKey.startsWith('cli::')) {
        const curCid = curKey.slice(5);
        const curCli = clis.find((c) => c.id === curCid);
        if (curCli && curCid !== 'custom-cli' && !curCli.available) {
          unreadyOpt = `<option value="${esc(curKey)}" selected>⚠️ 当前未就绪：${esc(curCli.name.replace(/ CLI$/, ''))}（请改选下面已就绪项）</option>`;
        }
      }

      const readyCliOpts = readyClis.map((c) => {
        const cleanName = c.name.replace(/ CLI$/, '');
        return `<option value="cli::${esc(c.id)}" ${curKey === `cli::${c.id}` ? 'selected' : ''}>${esc(cleanName)}（免填 Key）</option>`;
      }).join('');
      const readyBotOpts = bots.map((b) => `<option value="apibot::${esc(b.id)}" ${curKey === `apibot::${b.id}` ? 'selected' : ''}>平台 Bot：${esc(b.name)}（默认 ${esc(b.model || '自动')}）</option>`).join('');
      const readyGroup = (readyCliOpts || readyBotOpts)
        ? `<optgroup label="本机已就绪 · 免填 Key 直接用">${readyCliOpts}${readyBotOpts}</optgroup>`
        : '';

      const localModelOpts = localModels.map((lm) => {
        const engTag = lm.engine === 'ollama' ? 'Ollama' : (lm.engine === 'strata' ? 'Strata' : 'llama.cpp');
        const stateTag = lm.running ? '🟢 运行中' : (lm.selected ? '已配置' : (lm.sizeGB ? `${lm.sizeGB} GB` : '已下载'));
        return `<option value="local::${esc(lm.id)}" ${curKey === `local::${lm.id}` ? 'selected' : ''}>${lm.running ? '🟢' : '💻'} ${esc(engTag)} · ${esc(lm.label || lm.model)}（${esc(stateTag)}）</option>`;
      }).join('');
      const localModelGroup = localModelOpts
        ? `<optgroup label="💻 本机已下载 / 配置的本地模型 · 免 Key">${localModelOpts}</optgroup>`
        : '';

      const savedProfileOpts = savedProfiles.map((p) => {
        const hint = p.lastModel || p.keyMask || (p.hasApiKey ? '已保存Key' : '本机');
        return `<option value="profile::${esc(p.id)}" ${curKey === `profile::${p.id}` ? 'selected' : ''}>⭐ ${esc(p.label || p.baseUrl)}（${esc(hint)}）</option>`;
      }).join('');
      const savedProfileGroup = savedProfileOpts
        ? `<optgroup label="⭐ 已保存常用 API 渠道 · 一键复用 Key">${savedProfileOpts}</optgroup>`
        : '';

      const detectedUnreadyClis = clis.filter((c) => !c.available && c.id !== 'custom-cli' && (c.guiPath || c.detectedConfig));
      const detectedGroup = detectedUnreadyClis.length
        ? `<optgroup label="已检测到但暂不可调用 · 点击可一键安装 / 指定路径">${detectedUnreadyClis.map((c) => {
            const cleanName = c.name.replace(/ CLI$/, '');
            const reason = c.guiPath ? '仅检测到商店/桌面端 · 点此一键安装' : '仅检测到登录记录 · 点此一键安装 CLI';
            return `<option value="install-cli::${esc(c.id)}">⬇️ ${esc(cleanName)}（${reason}）</option>`;
          }).join('')}</optgroup>`
        : '';

      const httpList = [
        ['http::deepseek-http', 'DeepSeek API（需填 Key）'],
        ['http::openai-http', 'ChatGPT / OpenAI API（需填 Key）'],
        ['http::claude-http', 'Claude API（需填 Key）'],
        ['http::gemini-http', 'Gemini API（需填 Key）'],
        ['http::custom', '其他 OpenAI 兼容接口（需填 Key）'],
      ];
      const httpGroup = `<optgroup label="填 API Key 直连云端">${httpList.map(([k, l]) => `<option value="${k}" ${curKey === k ? 'selected' : ''}>${l}</option>`).join('')}</optgroup>`;
      const customGroup = `<optgroup label="高级 · 自定义命令"><option value="cli::custom-cli" ${curKey === 'cli::custom-cli' ? 'selected' : ''}>自定义本地命令</option></optgroup>`;

      return unreadyOpt + readyGroup + localModelGroup + savedProfileGroup + detectedGroup + httpGroup + customGroup;
    };

    const buildModelChoices = (m) => {
      const ck = fetchCacheKey(m);
      const fetched = ck ? (studio.fetchedModelsByKey[ck] || []) : [];
      const cliObj = clis.find((c) => c.id === m.kind);
      const cliModels = Array.isArray(cliObj?.models) ? cliObj.models : (Array.isArray(catalog[m.kind]) ? catalog[m.kind] : []);
      const merged = [];
      const seen = new Set();
      const pushEntry = (item) => {
        const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
        const label = typeof item === 'string' ? id : (String(item?.label || '').trim() || id);
        if (id && !seen.has(id)) {
          seen.add(id);
          merged.push({ id, label });
        }
      };
      if (m.kind === 'apibot') {
        const b = bots.find((x) => x.id === m.botId);
        if (Array.isArray(b?.models)) b.models.forEach(pushEntry);
        if (b?.model) pushEntry(b.model);
        fetched.forEach(pushEntry);
      } else if (m.kind === 'http-openai') {
        fetched.forEach(pushEntry);
      } else {
        cliModels.forEach(pushEntry);
        fetched.forEach(pushEntry);
      }
      if (m.model) pushEntry(m.model);
      return merged;
    };

    const markDirty = () => {
      if (orderPersistTimer) {
        clearTimeout(orderPersistTimer);
        orderPersistTimer = null;
      }
      isDirty = true;
      studio.rosterDirty = true;
      const bar = $('.collab-save-bar', container);
      const txt = $('.collab-save-state', container);
      if (bar) bar.classList.add('is-dirty');
      if (txt) txt.textContent = '有未保存的改动';
    };

    const scheduleOrderPersist = () => {
      if (orderPersistTimer) clearTimeout(orderPersistTimer);
      if (isDirty || studio.currentRoom?.running) return;
      orderPersistTimer = setTimeout(async () => {
        orderPersistTimer = null;
        if (!container.isConnected || isDirty || studio.currentRoom?.running || studio.currentRoom?.id !== r.id) return;
        if (orderPersistInFlight) {
          orderPersistQueued = true;
          return;
        }
        orderPersistInFlight = true;
        orderPersistQueued = false;
        try {
          await patchRoom({ members: draftMembers });
          if (container.isConnected && !isDirty) {
            const txt = $('.collab-save-state', container);
            if (txt) {
              txt.textContent = '顺序已保存 ✓';
              setTimeout(() => {
                if (container.isConnected && !isDirty && txt.isConnected) txt.textContent = '配置已同步';
              }, 1400);
            }
          }
        } catch (err) {
          markDirty();
          showToast('保存成员顺序失败：' + (err?.message || err), 'error');
        } finally {
          orderPersistInFlight = false;
          if (orderPersistQueued && !isDirty) {
            orderPersistQueued = false;
            scheduleOrderPersist();
          }
        }
      }, 260);
    };

    let quickOpen = false;
    const renderAll = () => {
      const dirSummary = roomDraft.workspaceDir ? '已设工作目录' : '默认设置';
      const quickReadyBtns = [
        ...readyClis.map((c) => `<button type="button" class="collab-btn sm cb-quick-cli" data-cli="${esc(c.id)}">＋ ${esc(c.name.replace(/ CLI$/, '').replace(/^OpenAI /, ''))}</button>`),
        ...bots.slice(0, 4).map((b) => `<button type="button" class="collab-btn sm cb-quick-bot" data-bot="${esc(b.id)}">＋ ${esc(b.name)}</button>`),
        ...savedProfiles.slice(0, 3).map((p) => `<button type="button" class="collab-btn sm cb-quick-profile" data-profile="${esc(p.id)}" title="复用已保存 API：${esc(p.baseUrl)}（${esc(p.keyMask || '免填Key')}）">＋ ${esc(p.label || p.baseUrl)}</button>`),
        `<button type="button" class="collab-btn sm" id="cb-quick-http">＋ 填 API Key</button>`,
        `<button type="button" class="collab-btn sm cb-add-backup-btn" id="cb-add-backup" title="添加备用接力成员：平时不耗额度，任一环节模型损坏或报错时自动顶上做完">🛡️ ＋ 备用接力</button>`,
      ].join('');

      container.innerHTML = `
        <details class="collab-room-settings" id="cb-room-details" ${settingsOpen ? 'open' : ''}>
          <summary><span>⚙️ 协作目标、目录与选项</span><small>${esc(dirSummary)}${roomDraft.enableReview ? ' · 审校开' : ''}</small></summary>
          <div class="collab-room-settings-body">
            <div class="collab-field"><label>协作室名称</label><input id="cb-room-name" value="${esc(roomDraft.name)}"></div>
            <div class="collab-field"><label for="cb-room-cwd">必选工作区文件夹</label><input id="cb-room-cwd" required value="${esc(roomDraft.workspaceDir)}" placeholder="例如 D:\\my-project">
              ${window.AgentChatDesktop?.chooseCollabWorkspace ? '<button type="button" class="collab-btn sm" id="cb-pick-cwd">选择文件夹</button>' : ''}</div>
            <div class="collab-field"><label>共享核心目标</label><input id="cb-bb-goal" value="${esc(roomDraft.goal)}" placeholder="所有成员共同遵循的长期目标"></div>
            <div class="collab-field"><label>补充背景 / 规范要求</label><textarea id="cb-bb-notes" rows="2" placeholder="例如：使用中文回复、保持结构清晰…">${esc(roomDraft.notes)}</textarea></div>
            <div class="collab-field">
              <label>执行权限（点击即切换）</label>
              <div class="collab-perm-seg is-ins" role="radiogroup" aria-label="成员执行权限">
                <button type="button" class="collab-perm-opt ${(r.permissionMode || 'workspace') === 'readonly' ? 'is-active' : ''}" data-ins-perm="readonly">🛡️ 仅查看</button>
                <button type="button" class="collab-perm-opt ${(r.permissionMode || 'workspace') === 'plan' ? 'is-active is-plan' : ''}" data-ins-perm="plan">📋 规划审阅</button>
                <button type="button" class="collab-perm-opt ${(r.permissionMode || 'workspace') === 'workspace' ? 'is-active' : ''}" data-ins-perm="workspace">📝 工作区内</button>
                <button type="button" class="collab-perm-opt ${(r.permissionMode || 'workspace') === 'full' ? 'is-active is-full' : ''}" data-ins-perm="full">🔓 完全权限</button>
              </div>
            </div>
            <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:6px;">
              <label class="collab-check"><input type="checkbox" id="cb-review" ${roomDraft.enableReview ? 'checked' : ''}> 定稿前交叉审校</label>
              <label class="collab-check" title="实验性省 Token 选项（默认关闭）：测试已全绿时让审查官免工具直接基于 Git Diff 审计；关闭时始终保留完整工具/黑盒探针审查。"><input type="checkbox" id="cb-diff-only-review" ${roomDraft.enableDiffOnlyReview ? 'checked' : ''}> 🧪 免工具 Diff 审计（实验性）</label>
              <label class="collab-check" title="开启后：仅极其短小独立的单文件任务才会跳过主控规划与审校，直达弱执行（默认关闭，始终走完整主控协同）。"><input type="checkbox" id="cb-auto-route-light" ${roomDraft.autoRouteLight ? 'checked' : ''}> ⚡ 简单任务轻量直达（跳过主控）</label>
              <label class="collab-check" title="⚡ 单执行器直通（推荐）：强耦合/多文件工程交由单个原生 CLI 全仓连续执行，避免拆单上下文割裂；🧭 智能分档：按难度与并行开关自动分流；🧩 始终完整协作：强制主控拆单并行。">🧭 路由策略
                <select id="cb-task-routing" style="margin-left:4px;">
                  <option value="single-exec" ${roomDraft.taskRouting === 'single-exec' ? 'selected' : ''}>⚡ 单执行器直通（推荐）</option>
                  <option value="auto" ${roomDraft.taskRouting === 'auto' ? 'selected' : ''}>🧭 智能分档（按需拆单）</option>
                  <option value="off" ${roomDraft.taskRouting === 'off' ? 'selected' : ''}>🧩 始终完整多 Agent 协作</option>
                </select>
              </label>
              <label class="collab-check" title="开启后：弱执行师能做的事全部交给弱执行师（可合并成一个任务依次做），只有复杂硬骨头才动用强执行师。会慢一些，但更省强模型额度。"><input type="checkbox" id="cb-prefer-light" ${roomDraft.preferLightWorker ? 'checked' : ''}> 省额度优先（简单活全交弱执行）</label>
              <label class="collab-check"><input type="checkbox" id="cb-wt" ${roomDraft.useWorktree ? 'checked' : ''}> Git Worktree 隔离改动</label>
              <label class="collab-check" title="审查不通过时最多打回执行成员修改并复核的轮次（0–6）">复核返工上限 <input type="number" id="cb-rework-max" min="0" max="6" step="1" value="${roomDraft.maxReviewReworkRounds}" style="width:52px;margin-left:4px;"></label>
              <label class="collab-check" title="一轮协作从开始到结束的总时长上限。默认「不限」，由你自己决定何时停止；只有总时间快用完时，才会因为时间不够而提前结束。设了上限后，每个阶段仍有各自的时长（例如审查 8 分钟）。">总运行时长
                <select id="cb-run-budget" style="margin-left:4px;">
                  <option value="0" ${!roomDraft.runBudgetMinutes ? 'selected' : ''}>不限（推荐，自己管理）</option>
                  ${[30, 60, 120, 180, 360, 720].map((m) => `<option value="${m}" ${roomDraft.runBudgetMinutes === m ? 'selected' : ''}>${m >= 60 ? `${m / 60} 小时` : `${m} 分钟`}</option>`).join('')}
                </select>
              </label>
            </div>
          </div>
        </details>

        <div style="display:flex;align-items:center;justify-content:space-between;margin:4px 0 8px;">
          <b style="font-size:13px;">成员与模型 (${draftMembers.length})</b>
          <button type="button" class="collab-btn sm primary" id="cb-add-member">＋ 添加成员</button>
        </div>
        <details class="cb-options" id="cb-quick-options" ${!draftMembers.length || quickOpen ? 'open':''}>
          <summary class="cb-fold-title">快速接入模型与备用接力</summary>
        <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:10px;">
          ${quickReadyBtns}
        </div>        <div style="font-size:11px;color:var(--airy-ink-muted);margin:-2px 0 8px;line-height:1.45;">🛡️ 同一模型/账号自动串行；不同弱执行只有在文件边界明确且不重叠时才并行。弱执行优先级越高，分到的独立任务越多。</div>
        </details>



        <div id="cb-member-list"></div>

        <div class="collab-save-bar ${isDirty ? 'is-dirty' : ''}">
          <span class="collab-save-state">${isDirty ? '有未保存的改动' : '配置已同步'}</span>
          <button type="button" class="collab-btn primary sm" id="cb-save-all">💾 保存配置</button>
        </div>
      `;
      const quickEl = $('#cb-quick-options',container);
      quickEl.ontoggle = () => { if (quickEl.isConnected) quickOpen = quickEl.open; };

      const detailsEl = $('#cb-room-details', container);
      detailsEl.ontoggle = () => {
        if(!detailsEl.isConnected)return;
        settingsOpen = detailsEl.open;
        window.AgentChatUX?.write('collab.roomSettings',settingsOpen?'open':'closed');
      };
      $('#cb-room-name', container).oninput = (e) => { roomDraft.name = e.target.value; markDirty(); };
      $('#cb-room-cwd', container).oninput = (e) => { roomDraft.workspaceDir = e.target.value; markDirty(); };
      const pickCwd = $('#cb-pick-cwd', container);
      if (pickCwd) pickCwd.onclick = () => chooseWorkspaceFor($('#cb-room-cwd', container));
      $('#cb-bb-goal', container).oninput = (e) => { roomDraft.goal = e.target.value; markDirty(); };
      $('#cb-bb-notes', container).oninput = (e) => { roomDraft.notes = e.target.value; markDirty(); };
      $('#cb-review', container).onchange = (e) => { roomDraft.enableReview = e.target.checked; markDirty(); };
      $('#cb-diff-only-review', container).onchange = (e) => { roomDraft.enableDiffOnlyReview = e.target.checked; markDirty(); };
      $('#cb-auto-route-light', container).onchange = (e) => { roomDraft.autoRouteLight = e.target.checked; markDirty(); };
      $('#cb-task-routing', container).onchange = (e) => { roomDraft.taskRouting = normTaskRoutingUi(e.target.value); markDirty(); };
      $('#cb-prefer-light', container).onchange = (e) => { roomDraft.preferLightWorker = e.target.checked; markDirty(); };
      $('#cb-wt', container).onchange = (e) => { roomDraft.useWorktree = e.target.checked; markDirty(); };
      const runBudgetSel = $('#cb-run-budget', container);
      if (runBudgetSel) runBudgetSel.onchange = (e) => {
        const n = Number(e.target.value);
        roomDraft.runBudgetMinutes = Number.isFinite(n) ? Math.max(0, Math.min(1440, Math.round(n))) : 0;
        markDirty();
      };
      $('#cb-rework-max', container).oninput = (e) => {
        const n = Number(e.target.value);
        roomDraft.maxReviewReworkRounds = Number.isFinite(n) ? Math.max(0, Math.min(6, Math.round(n))) : 2;
        markDirty();
      };
      container.querySelectorAll('button[data-ins-perm]').forEach((btn) => {
        btn.onclick = () => applyPermissionMode(btn.dataset.insPerm);
      });

      const listEl = $('#cb-member-list', container);
      let highlightEl = null;
      const syncCardFns = [];
      let dragFromIdx = -1;
      const syncAllCards = () => {
        for (const fn of syncCardFns) {
          try { fn(); } catch { /* ignore */ }
        }
      };
      const moveMember = (fromIdx, toIdx) => {
        if (fromIdx < 0 || toIdx < 0 || fromIdx >= draftMembers.length || toIdx >= draftMembers.length || fromIdx === toIdx) return;
        const wasDirty = isDirty;
        const prevScrollTop = container.scrollTop;
        syncAllCards();
        const [moved] = draftMembers.splice(fromIdx, 1);
        draftMembers.splice(toIdx, 0, moved);
        renderAll();
        container.scrollTop = prevScrollTop;
        if (wasDirty || studio.currentRoom?.running) {
          markDirty();
        } else {
          const txt = $('.collab-save-state', container);
          if (txt) txt.textContent = '正在保存顺序…';
          scheduleOrderPersist();
        }
      };

      draftMembers.forEach((m, idx) => {
        const isExpanded = studio.expandedMemberId === m.id || studio.highlightMemberId === m.id;
        const canReorder = draftMembers.length > 1;
        const card = document.createElement('div');
        card.className = 'collab-member-card'
          + (isExpanded ? ' is-expanded' : '')
          + (studio.highlightMemberId === m.id ? ' is-highlight' : '');
        card.dataset.memberId = String(m.id || '');
        card.dataset.memberIdx = String(idx);
        if (studio.highlightMemberId === m.id) highlightEl = card;

        const cliInfo = clis.find((c) => c.id === m.kind);
        const sourceKey = inferSourceKey(m);
        const botObj = m.kind === 'apibot' ? bots.find((b) => b.id === m.botId) : null;
        const choices = buildModelChoices(m);
        const currentModel = String(m.model || '').trim();
        const defaultOptLabel = m.kind === 'apibot'
          ? `默认 (${botObj?.model || '自动'})`
          : '默认模型';
        const hasChoices = choices.length > 0;
        const selectVal = !currentModel ? '' : (choices.some((c) => c.id === currentModel) ? currentModel : '__custom__');
        const showCustomInput = !hasChoices || selectVal === '__custom__';
        const isCliFetchable = ['agy-cli', 'codex-cli', 'claude-cli', 'deepseek-cli', 'workbuddy-cli', 'qoder-cli', 'zcode-cli', 'gemini-cli', 'qwen-cli'].includes(m.kind);
        const canFetchModels = m.kind === 'apibot' || m.kind === 'http-openai' || isCliFetchable;
        const isHttp = m.kind === 'http-openai';
        const needsInlineUrl = isHttp && (sourceKey === 'http::custom' || !String(m.baseUrl || '').trim());

        const modelControlHtml = hasChoices
          ? `
            <div class="cm-model-row">
              <select class="cm-model-select">
                <option value="" ${selectVal === '' ? 'selected' : ''}>${esc(defaultOptLabel)}</option>
                ${choices.map((cm) => `<option value="${esc(cm.id)}" ${selectVal === cm.id ? 'selected' : ''}>${esc(cm.label)}</option>`).join('')}
                <option value="__custom__" ${selectVal === '__custom__' ? 'selected' : ''}>手动输入模型名…</option>
              </select>
              ${canFetchModels ? `<button type="button" class="collab-btn sm cm-fetch" title="${isCliFetchable ? '从本机 CLI 拉取最新可用模型' : '从接口拉取最新可用模型'}">↻ 拉取</button>` : ''}
            </div>
            <div class="cm-custom-model-wrap" ${showCustomInput ? '' : 'hidden'}>
              <input type="text" class="cm-model-input" value="${esc(currentModel)}" placeholder="输入自定义模型名">
            </div>
          `
          : `
            <div class="cm-model-row">
              <input type="text" class="cm-model-input" value="${esc(currentModel)}" placeholder="${isCliFetchable ? '输入模型名，或点右侧「拉取」获取本机 CLI 模型' : (canFetchModels ? '输入模型名，或填好 Key 后点拉取' : '输入模型名，留空用默认')}">
              ${canFetchModels ? `<button type="button" class="collab-btn sm cm-fetch" title="${isCliFetchable ? '从本机 CLI 拉取全部可用模型' : '从接口拉取全部可用模型'}">↻ 拉取</button>` : ''}
            </div>
          `;

        const activeProfile = isHttp && m.apiProfileId ? savedProfiles.find((x) => x.id === m.apiProfileId) : null;
        const effectiveMask = m.keyMask || activeProfile?.keyMask || '';
        const hasSavedKey = Boolean(m.hasApiKey || activeProfile?.hasApiKey);
        const keyFieldHtml = isHttp
          ? `<div class="collab-field"><label>API Key${hasSavedKey ? `（已保存 ${esc(effectiveMask)}）` : ''}</label><div style="display:flex;gap:6px;align-items:center;flex:1;min-width:0;"><input class="cm-apikey" type="password" style="flex:1;min-width:0;" value="${esc(m.apiKey || '')}" placeholder="${hasSavedKey ? (activeProfile ? `已复用 ${esc(activeProfile.label || effectiveMask || '已保存渠道')}（留空沿用）` : '留空保持原有密钥') : '填入 API Key (sk-...)'}">${activeProfile ? `<button type="button" class="collab-btn sm danger cm-del-profile" data-profile-id="${esc(activeProfile.id)}" title="从已保存常用渠道删除此记录">删渠道</button>` : ''}</div></div>`
          : '';
        const urlFieldHtml = needsInlineUrl
          ? `<div class="collab-field"><label>接口地址</label><input class="cm-baseurl" value="${esc(m.baseUrl || '')}" placeholder="例如 https://api.deepseek.com"></div>`
          : '';

        const advLabel = isHttp && !needsInlineUrl
          ? '▸ 高级选项（接口 / 上下文 / 模型时段）'
          : (m.kind === 'custom-cli' ? '▸ 自定义命令与模型时段' : '▸ 高级选项（分工 / 上下文 / 模型时段）');
        const curMaxRetries = Number.isFinite(Number(m.maxRetries)) ? Math.max(0, Math.min(3, Math.round(Number(m.maxRetries)))) : 2;
        const priorityValue = Math.max(1, Math.min(10, Math.round(Number(m.priority) || 5)));
        const modelSchedule = Array.isArray(m.modelSchedule) ? m.modelSchedule : [];
        const scheduleModelOptions = (selected) => {
          const options = [...choices];
          if (selected && !options.some((x) => x.id === selected)) options.unshift({ id: selected, label: `${selected} (当前设置)` });
          return options.map((x) => `<option value="${esc(x.id)}" ${x.id === selected ? 'selected' : ''}>${esc(x.label)}</option>`).join('');
        };
        const modelScheduleHtml = `
          <div class="collab-field cm-schedule-field">
            <label title="不同时段自动切换模型，使用本成员同一接口与账号">分时段模型</label>
            <div class="cm-schedule-current" data-default-model="${esc(m.model || botObj?.model || '')}" data-active-model="${esc(resolveEffectiveMemberModel(m) || botObj?.model || '')}">${resolveEffectiveMemberModel(m) && resolveEffectiveMemberModel(m) !== m.model ? `当前生效：${esc(resolveEffectiveMemberModel(m))}` : `当前生效：默认模型 ${esc(m.model || botObj?.model || '（默认）')}`}</div>
            <div class="cm-model-schedule-list">
              ${modelSchedule.map((s, i) => `<div class="cm-model-schedule-row" data-index="${i}">
                <div class="cm-schedule-time-row">
                  <input type="time" class="cm-schedule-start" value="${esc(s.start || '00:00')}" aria-label="开始时间">
                  <span>至</span>
                  <input type="time" class="cm-schedule-end" value="${esc(s.end || '08:00')}" aria-label="结束时间">
                </div>
                <div class="cm-schedule-action-row">
                  ${choices.length ? `<select class="cm-schedule-model" aria-label="时段模型">${scheduleModelOptions(s.model)}</select>` : `<input type="text" class="cm-schedule-model" value="${esc(s.model || '')}" placeholder="模型 ID" aria-label="时段模型">`}
                  <button type="button" class="collab-btn sm danger cm-schedule-del" title="移除此时段">移除</button>
                </div>
              </div>`).join('')}
            </div>
            <button type="button" class="collab-btn sm cm-schedule-add">＋ 添加时段</button>
            <small>按本机时区匹配；时段外使用上方默认模型。跨午夜时段也支持。</small>
          </div>`;
        const tempVal = Number.isFinite(Number(m.temperature)) ? Math.max(0, Math.min(2, Number(m.temperature))) : 0.5;
        const advBodyHtml = `
          ${(isHttp || m.kind === 'apibot') ? `<div class="collab-field"><label>图片输入</label><select class="cm-images">
            <option value="auto" ${typeof m.supportsImages !== 'boolean' ? 'selected' : ''}>自动识别，未知模型仅发送文字</option>
            <option value="yes" ${m.supportsImages === true ? 'selected' : ''}>支持图片</option>
            <option value="no" ${m.supportsImages === false ? 'selected' : ''}>仅文字</option>
          </select></div>
          <div class="collab-field"><label title="控制回复随机性：0 较严谨、1 以上更发散，默认 0.5">模型温度</label><input type="number" min="0" max="2" step="0.1" class="cm-temperature" value="${esc(tempVal)}" placeholder="0.5"><small>越低越严谨、越高越发散（0–2，默认 0.5）</small></div>` : ''}
          <div class="collab-field"><label>分工专长</label><input class="cm-spec" value="${esc(m.specialty || '')}" placeholder="例如：写核心代码 / 质量审查 / 文案润色"></div>
          <div class="collab-field"><label title="同类任务中权重越高，分到越多（1-10）">分配权重</label><input type="number" min="1" max="10" step="1" class="cm-priority" value="${priorityValue}"></div>
          ${modelScheduleHtml}
          <div class="collab-field">
            <label title="失败后由原成员重试的次数，用完再切备用成员">失败重试</label>
            <select class="cm-retries">
              <option value="0" ${curMaxRetries === 0 ? 'selected' : ''}>0 次（不重试，立即切备用）</option>
              <option value="1" ${curMaxRetries === 1 ? 'selected' : ''}>重试 1 次</option>
              <option value="2" ${curMaxRetries === 2 ? 'selected' : ''}>重试 2 次（推荐）</option>
              <option value="3" ${curMaxRetries === 3 ? 'selected' : ''}>重试 3 次</option>
            </select>
          </div>
          <div class="collab-field">
            <label title="单位 tokens；留空则按模型自动适配">上下文长度</label>
            <input type="number" min="4096" step="1024" class="cm-ctx" value="${m.contextWindow ? esc(m.contextWindow) : ''}" placeholder="自动${m.effectiveContextWindow ? `（当前按 ${Math.round(m.effectiveContextWindow / 1000)}K 裁剪传参）` : ''}">
          </div>
          ${(isHttp || m.kind === 'apibot') ? `
            <label class="collab-check" style="margin:6px 0;"><input type="checkbox" class="cm-tools" ${m.enableTools !== false ? 'checked' : ''}> 启用工作区工具（受房间权限限制）</label>
            <details class="cm-capabilities" style="grid-column:1/-1;min-width:0;overflow-wrap:anywhere">
              <summary style="cursor:pointer">工具与权限 · ${m.enableTools===false?'已关':({inline:'文本兼容',native:'原生调用'}[m.toolProtocol]||'自动识别')}</summary>
              <div style="display:grid;gap:8px;padding:10px 0;font-size:12px;line-height:1.6">
              <span>基础工具 · 代码定位、差异对比、定向测试与静态布局检查。写入和执行遵守房间权限。</span>
              <span class="cm-probe-result" role="status">点「测试」验证调用和回传。</span>
              <label>协议 <select class="cm-tool-protocol">
                <option value="auto">自动识别</option>
                <option value="native" ${m.toolProtocol === 'native' ? 'selected' : ''}>原生调用</option>
                <option value="inline" ${m.toolProtocol === 'inline' ? 'selected' : ''}>文本兼容</option>
              </select></label>
              ${m.kind === 'apibot' ? `<label class="collab-check"><input type="checkbox" class="cm-local-mcp" ${m.allowLocalMcp === true ? 'checked' : ''}> 允许本机扩展（MCP）</label>
                <p>仅限本人独享、只用同一本地 Bot 的完全权限工作流。需先开启 Bot 命令模式，并在扩展中授权自动调用和本地私有数据。</p>` : ''}
              <label class="collab-check"><input class="cm-browser" type="checkbox" ${m.allowBrowser?'checked':''}> 隔离 Edge 实操与截图</label>
              <label class="collab-check"><input class="cm-research" type="checkbox" ${m.allowResearch?'checked':''}> 联网查资料（每次先确认）</label>
              ${m.kind==='apibot'?`<label class="collab-check"><input class="cm-knowledge" type="checkbox" ${m.allowKnowledge?'checked':''}> 已绑定的知识库（限本地 Bot）</label>`:''}
              <span>扩展仅在本机私人工作流中可用。Edge 仅运行独立 HTML，截图保存在 .collab-scratch。知识库仅限使用同一个本机 Bot 的房间。</span>
              <button type="button" class="collab-btn sm cm-tool-log">查看调用记录</button>
              </div>
            </details>
          ` : ''}
          ${isHttp && !needsInlineUrl ? `
            <div class="collab-field"><label>接口协议</label>
              <select class="cm-apitype">
                <option value="openai" ${m.apiType === 'openai' ? 'selected' : ''}>OpenAI 兼容（DeepSeek / ChatGPT / Gemini）</option>
                <option value="anthropic" ${m.apiType === 'anthropic' ? 'selected' : ''}>Anthropic Claude</option>
              </select>
            </div>
            <div class="collab-field"><label>接口地址</label><input class="cm-baseurl" value="${esc(m.baseUrl || '')}" placeholder="https://api.deepseek.com"></div>
          ` : ''}
          ${m.kind === 'custom-cli' ? `
            <div class="collab-field"><label>可执行程序路径</label><div style="display:flex;gap:6px;align-items:center;"><input class="cm-cmd" style="flex:1;min-width:0;" value="${esc(m.command || '')}" placeholder="例如 D:\\tools\\my-agent.exe">${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', title: '选择可执行程序', filter: 'exe', label: '选择', cls: 'collab-btn sm' }) || ''}</div></div>
            <div class="collab-field"><label title="可用占位符：{model} {prompt} {cwd}">参数模板</label><input class="cm-args" value="${esc(m.argsTemplate || '')}" placeholder="例如 run --model {model} {prompt}"></div>
            <div class="collab-field"><label>传参方式</label>
              <select class="cm-pmode">
                <option value="stdin" ${(m.promptMode || 'stdin') === 'stdin' ? 'selected' : ''}>标准输入</option>
                <option value="arg" ${m.promptMode === 'arg' ? 'selected' : ''}>命令行参数</option>
                <option value="file" ${m.promptMode === 'file' ? 'selected' : ''}>临时文件</option>
              </select>
            </div>
          ` : ''}
          ${(!isHttp && m.kind !== 'apibot') ? `
            <div class="collab-field"><label>附加 CLI 参数（可选，空格分隔或引号包裹）</label><input class="cm-extra-args" value="${esc(m.extraArgs || '')}" placeholder="例如 -c notify=[] 或 --proxy http://127.0.0.1:7892"></div>
            <div class="collab-field"><label>自定义环境变量（每行 KEY=VALUE，如代理或网关地址）</label><textarea class="cm-env" rows="2" placeholder="HTTPS_PROXY=http://127.0.0.1:7892">${esc(formatMemberEnvText(m.env))}</textarea></div>
          ` : ''}
        `;

        const curEffort = String(m.reasoningEffort || '').toLowerCase();
        const isLocalLoopbackHttp = isHttp && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(String(m.baseUrl || '').trim());
        const isSmallLocalModel = /(?:^|[^0-9a-z])(?:0\.5|1\.5|1|2|3|4|7|8)b(?:[^0-9a-z]|$)/i.test(String(m.model || ''));
        const localModelHintHtml = (isLocalLoopbackHttp || (isHttp && sourceKey === 'http::custom' && isSmallLocalModel))
          ? `<div style="margin:6px 0 2px;padding:7px 9px;border-radius:7px;background:var(--panel, rgba(255,255,255,0.04));border:1px solid var(--line, rgba(255,255,255,0.09));font-size:11px;line-height:1.45;color:var(--muted-text, #949494);">${
              (isSmallLocalModel && m.role === 'lead')
                ? '💡 本地小参数模型（如 4B/7B）担任主控容易漏输出动作块，建议改由大模型担任主控；若未加载视觉模块（mmproj），出图自动审图将仅基于文本校验。'
                : '💡 本地 OpenAI 兼容模型若默认开启思考（如 Qwen3.5），请调大 max_tokens 或在服务端关闭 thinking；若无视觉模块（mmproj），自动审图将跳过看图。'
            }</div>`
          : '';
        const roleLabelMap = { lead: '主控', 'worker-strong': '强执行', 'worker-light': '弱执行', worker: '执行', reviewer: '审查·监工', supervisor: '审查·监工', backup: '备用' };
        const toolBadge = memberToolsCapable(m) ? '🔧 可读写代码' : '📝 纯文本';
        card.innerHTML = `
          <div class="cm-summary-row" title="点击展开或收起详细配置">
            ${canReorder ? '<span class="cm-drag-handle" title="按住上下拖动调整顺序" aria-label="拖动排序">⋮⋮</span>' : ''}
            ${memberAvatarHtml(m.name, m.role, memberLiveStatus(m), false, m)}
            <div class="cm-summary-copy">
              <div class="cm-summary-title">
                <b>${esc(m.name || '未命名')}</b>
                <span class="collab-roster-role ${roleBadgeClass(m.role)}">${esc(roleLabelMap[m.role] || '执行')}</span>
              </div>
              <div class="cm-summary-sub">${esc(resolveMemberModelLabel(m))} · ${toolBadge}</div>
            </div>
            ${canReorder ? `<span class="cm-order-controls"><button type="button" class="cm-order-btn cm-move-up" title="上移" aria-label="上移" ${idx === 0 ? 'disabled' : ''}>↑</button><button type="button" class="cm-order-btn cm-move-down" title="下移" aria-label="下移" ${idx === draftMembers.length - 1 ? 'disabled' : ''}>↓</button></span>` : ''}
            <button type="button" class="collab-btn sm cm-rebind" title="重置 CLI 会话并重新绑定（换账号或卡住不输出时点此恢复）">↻ 重连</button>
            <button type="button" class="collab-btn sm cm-test" title="测试这个成员能否正常回复">测试</button>
            <span class="cm-chevron">▾</span>
          </div>
          <div class="cm-editor-body">
            <div class="collab-member-head">
              <input type="text" class="cm-name" value="${esc(m.name)}" placeholder="成员名">
              <label class="collab-check" title="未检测到独立可用模型时保持关闭，避免同模型账号被并发调用"><input type="checkbox" class="cm-enabled" ${m.enabled !== false ? 'checked' : ''}>启用</label>
              <select class="cm-role" style="width:88px;padding:4px;border-radius:6px;font-size:11px;">
                <option value="lead" ${m.role === 'lead' ? 'selected' : ''}>主控</option>
                <option value="worker-strong" ${m.role === 'worker-strong' ? 'selected' : ''}>强执行</option>
                <option value="worker-light" ${m.role === 'worker-light' ? 'selected' : ''}>弱执行</option>
                <option value="worker" ${m.role === 'worker' ? 'selected' : ''}>执行</option>
                <option value="reviewer" ${(m.role === 'reviewer' || m.role === 'supervisor') ? 'selected' : ''}>审查·监工</option>
                <option value="backup" ${m.role === 'backup' ? 'selected' : ''}>备用</option>
              </select>
              <button type="button" class="collab-btn sm danger cm-del" title="移除成员">移除</button>
            </div>
            <div class="collab-field">
              <label>用哪个 Agent</label>
              <select class="cm-source">${buildSourceOptions(sourceKey)}</select>
            </div>
            <div class="collab-field">
              <label>用什么模型</label>
              ${modelControlHtml}
            </div>
            <div class="collab-field">
              <label>思考强度</label>
              <select class="cm-effort">
                ${REASONING_EFFORT_OPTIONS.map(([val, text]) => `<option value="${esc(val)}" ${curEffort === val ? 'selected' : ''}>${esc(text)}</option>`).join('')}
              </select>
            </div>
            ${keyFieldHtml}
            ${urlFieldHtml}
            ${localModelHintHtml}
            <details class="cm-adv">
              <summary>${advLabel}</summary>
              <div class="cm-adv-body">${advBodyHtml}</div>
            </details>
          </div>
        `;

        $('.cm-summary-row', card).onclick = (e) => {
          if (e.target.closest('.cm-test, .cm-rebind, .cm-order-btn, .cm-drag-handle')) return;
          const next = studio.expandedMemberId === m.id ? '' : m.id;
          studio.expandedMemberId = next;
          listEl.querySelectorAll('.collab-member-card').forEach((el) => {
            el.classList.toggle('is-expanded', el === card && Boolean(next));
          });
        };

        const summaryRow = $('.cm-summary-row', card);
        const computeAvatarSig = () => {
          const clean = String(m.name || 'A').replace(/^我（总指挥）$/, '我').trim();
          const glyph = clean ? Array.from(clean)[0].toUpperCase() : 'A';
          const pick = resolveMemberAvatar(m, m.role);
          return `${pick.tier}|${pick.url}|${resolveModelBrandKey(m)}|${m.role || ''}|${glyph}|${memberLiveStatus(m)}`;
        };
        if (summaryRow) summaryRow.dataset.avatarSig = computeAvatarSig();
        const refreshCardSummary = () => {
          if (!summaryRow) return;
          const nextSig = computeAvatarSig();
          if (summaryRow.dataset.avatarSig !== nextSig) {
            summaryRow.dataset.avatarSig = nextSig;
            const curAvatar = summaryRow.querySelector('.collab-avatar');
            if (curAvatar) {
              const tmp = document.createElement('div');
              tmp.innerHTML = memberAvatarHtml(m.name, m.role, memberLiveStatus(m), false, m);
              if (tmp.firstElementChild) curAvatar.replaceWith(tmp.firstElementChild);
            }
          }
          const titleB = summaryRow.querySelector('.cm-summary-title b');
          if (titleB) titleB.textContent = m.name || '未命名';
          const roleSpan = summaryRow.querySelector('.cm-summary-title .collab-roster-role');
          if (roleSpan) {
            roleSpan.textContent = roleLabelMap[m.role] || '执行';
            roleSpan.className = `collab-roster-role ${roleBadgeClass(m.role)}`.trim();
          }
          const subEl = summaryRow.querySelector('.cm-summary-sub');
          if (subEl) {
            subEl.textContent = `${resolveMemberModelLabel(m)} · ${memberToolsCapable(m) ? '🔧 可读写代码' : '📝 纯文本'}`;
          }
        };

        const syncCard = () => {
          m.name = $('.cm-name', card).value;
          m.role = $('.cm-role', card).value;
          if ($('.cm-enabled', card)) m.enabled = $('.cm-enabled', card).checked;
          const mInput = $('.cm-model-input', card);
          const mSel = $('.cm-model-select', card);
          if (mInput && (!mSel || mSel.value === '__custom__')) {
            m.model = mInput.value.trim();
          } else if (mSel && mSel.value !== '__custom__') {
            m.model = mSel.value;
          }
          if ($('.cm-effort', card)) m.reasoningEffort = $('.cm-effort', card).value;
          if ($('.cm-ctx', card)) {
            const ctxVal = Number($('.cm-ctx', card).value);
            m.contextWindow = Number.isFinite(ctxVal) && ctxVal >= 4096 ? Math.round(ctxVal) : 0;
          }
          if ($('.cm-images', card)) { const value = $('.cm-images', card).value; m.supportsImages = value === 'auto' ? undefined : value === 'yes'; }
          if ($('.cm-temperature', card)) {
            const tRaw = $('.cm-temperature', card).value.trim();
            if (tRaw === '') m.temperature = 0.5;
            else {
              const tVal = Number(tRaw);
              if (Number.isFinite(tVal)) m.temperature = Math.max(0, Math.min(2, Math.round(tVal * 100) / 100));
            }
          }
          if ($('.cm-tools', card)) m.enableTools = $('.cm-tools', card).checked;
          if ($('.cm-tool-protocol', card)) m.toolProtocol = $('.cm-tool-protocol', card).value;
          for (const [key,cls] of [['allowBrowser','.cm-browser'],['allowResearch','.cm-research'],['allowKnowledge','.cm-knowledge']]) {
            if ($(cls, card)) m[key] = $(cls, card).checked;
          }
          if ($('.cm-local-mcp', card)) m.allowLocalMcp = $('.cm-local-mcp', card).checked;
          if ($('.cm-retries', card)) m.maxRetries = Number($('.cm-retries', card).value);
          if ($('.cm-spec', card)) m.specialty = $('.cm-spec', card).value;
          if ($('.cm-priority', card)) {
            const pVal = Number($('.cm-priority', card).value);
            m.priority = Number.isFinite(pVal) ? Math.max(1, Math.min(10, Math.round(pVal))) : 5;
          }
          const schedRows = card.querySelectorAll('.cm-model-schedule-row');
          if (schedRows.length || card.querySelector('.cm-schedule-field')) {
            m.modelSchedule = [...schedRows].map((row) => ({
              start: String($('.cm-schedule-start', row)?.value || '').trim(),
              end: String($('.cm-schedule-end', row)?.value || '').trim(),
              model: String($('.cm-schedule-model', row)?.value || '').trim(),
            })).filter((item) => item.start && item.end && item.model);
          }
          if ($('.cm-apitype', card)) m.apiType = $('.cm-apitype', card).value;
          if ($('.cm-baseurl', card)) {
            const nextUrl = $('.cm-baseurl', card).value;
            if (nextUrl !== (m.baseUrl || '')) {
              m.baseUrl = nextUrl;
              const ap = m.apiProfileId ? savedProfiles.find((x) => x.id === m.apiProfileId) : null;
              if (ap && nextUrl.trim().replace(/\/+$/, '') !== String(ap.baseUrl || '').trim().replace(/\/+$/, '')) {
                m.apiProfileId = '';
              }
            }
          }
          if ($('.cm-apikey', card)) {
            const nextKey = $('.cm-apikey', card).value;
            if (nextKey !== (m.apiKey || '')) {
              m.apiKey = nextKey;
              if (nextKey.trim()) m.apiProfileId = '';
            }
          }
          if ($('.cm-cmd', card)) m.command = $('.cm-cmd', card).value;
          if ($('.cm-args', card)) m.argsTemplate = $('.cm-args', card).value;
          if ($('.cm-pmode', card)) m.promptMode = $('.cm-pmode', card).value;
          if ($('.cm-extra-args', card)) m.extraArgs = $('.cm-extra-args', card).value;
          if ($('.cm-env', card)) m.env = parseMemberEnvLines($('.cm-env', card).value);
          refreshCardSummary();
        };
        syncCardFns.push(syncCard);

        card.addEventListener('input', () => {
          syncCard();
          markDirty();
        });
        card.addEventListener('change', (e) => {
          if (e.target.closest('.cm-source, .cm-model-select, .cm-effort')) return;
          syncCard();
          if (e.target.closest('.cm-schedule-field')) refreshScheduleStatus();
          markDirty();
        });
        card.addEventListener('input', (e) => {
          if (e.target.closest('.cm-schedule-field')) refreshScheduleStatus();
        });

        const refreshScheduleStatus = () => {
          const status = $('.cm-schedule-current', card);
          if (!status) return;
          const current = new Date();
          const minute = current.getHours() * 60 + current.getMinutes();
          let active = null;
          const intervals = [];
          let overlap = false;
          for (const row of card.querySelectorAll('.cm-model-schedule-row')) {
            const startText = $('.cm-schedule-start', row)?.value || '';
            const endText = $('.cm-schedule-end', row)?.value || '';
            const modelText = $('.cm-schedule-model', row)?.value || '';
            const [sh, sm] = startText.split(':').map(Number);
            const [eh, em] = endText.split(':').map(Number);
            if (![sh, sm, eh, em].every(Number.isFinite) || !modelText) continue;
            const start = sh * 60 + sm;
            const end = eh * 60 + em;
            if (start === end) continue;
            const spans = start < end ? [[start, end]] : [[start, 1440], [0, end]];
            if (intervals.some((prior) => prior.some(([a, b]) => spans.some(([c, d]) => c < b && a < d)))) overlap = true;
            intervals.push(spans);
            const matches = start < end ? minute >= start && minute < end : minute >= start || minute < end;
            if (!active && matches) active = { model: modelText, end: endText };
          }
          const defaultModel = status.dataset.defaultModel || '默认模型';
          status.classList.toggle('has-overlap', overlap);
          status.textContent = overlap
            ? '时段有重叠，请调整后保存；重叠时按列表中第一条匹配规则选择。'
            : active
              ? `当前时段模型：${active.model}（至 ${active.end}；只影响下一次模型调用）`
              : `当前时段模型：默认 ${defaultModel}（只影响下一次模型调用）`;
        };
        refreshScheduleStatus();
        card.__refreshScheduleDisplay = () => {
          refreshScheduleStatus();
          refreshCardSummary();
        };
        const addSchedBtn = $('.cm-schedule-add', card);
        if (addSchedBtn) {
          addSchedBtn.onclick = () => {
            syncCard();
            if (!Array.isArray(m.modelSchedule)) m.modelSchedule = [];
            if (m.modelSchedule.length >= 12) {
              showToast('单个成员最多配置 12 个模型时段', 'warn');
              return;
            }
            const defaultSchedModel = m.model || choices[0]?.id || '';
            m.modelSchedule.push({ start: '00:00', end: '08:00', model: defaultSchedModel });
            markDirty();
            renderAll();
          };
        }
        card.querySelectorAll('.cm-schedule-del').forEach((delBtn) => {
          delBtn.onclick = () => {
            syncCard();
            const row = delBtn.closest('.cm-model-schedule-row');
            const idxNum = Number(row?.dataset?.index);
            if (Array.isArray(m.modelSchedule) && Number.isInteger(idxNum) && idxNum >= 0) {
              m.modelSchedule.splice(idxNum, 1);
            }
            markDirty();
            renderAll();
          };
        });

        const modelSelect = $('.cm-model-select', card);
        const modelInput = $('.cm-model-input', card);
        const customWrap = $('.cm-custom-model-wrap', card);
        const effortSelect = $('.cm-effort', card);
        if (effortSelect) {
          effortSelect.onchange = () => {
            m.reasoningEffort = effortSelect.value;
            refreshCardSummary();
            markDirty();
          };
        }
        if (modelSelect) {
          modelSelect.onchange = () => {
            if (modelSelect.value === '__custom__') {
              if (customWrap) customWrap.hidden = false;
              if (modelInput) {
                modelInput.focus();
                modelInput.select();
              }
              return;
            }
            if (customWrap) customWrap.hidden = true;
            if (modelInput) modelInput.value = modelSelect.value;
            m.model = modelSelect.value;
            refreshCardSummary();
            markDirty();
          };
        }
        if (modelInput) {
          modelInput.addEventListener('input', () => {
            m.model = modelInput.value.trim();
            refreshCardSummary();
          });
        }

        $('.cm-source', card).onchange = (e) => {
          const val = String(e.target.value || '');
          if (val.startsWith('install-cli::')) {
            const cid = val.slice(13);
            e.target.value = sourceKey;
            const cliObj = clis.find((c) => c.id === cid) || { id: cid, name: cid };
            openCliInstallGuideModal(cliObj, {
              onReady: (fresh) => {
                if (!fresh?.available) return;
                refreshHarnessRefs();
                m.kind = fresh.id;
                m.botId = '';
                m.apiProfileId = '';
                m.keyMask = '';
                m.command = fresh.command || '';
                m.argsTemplate = fresh.argsTemplate || '';
                m.promptMode = fresh.promptMode || 'stdin';
                m.model = fresh.defaultModel || fresh.models?.[0]?.id || m.model || '';
                markDirty();
                renderAll();
              },
            });
            return;
          }
          if (val.startsWith('apibot::')) {
            const bid = val.slice(8);
            const b = bots.find((x) => x.id === bid);
            m.kind = 'apibot';
            m.botId = bid;
            m.apiProfileId = '';
            m.keyMask = '';
            m.model = '';
            if (b && (!m.name || m.name === '新协作 Agent')) m.name = b.name;
          } else if (val.startsWith('local::')) {
            const lid = val.slice(7);
            const lm = localModels.find((x) => x.id === lid);
            m.kind = 'http-openai';
            m.botId = '';
            m.apiProfileId = '';
            m.apiType = 'openai';
            if (lm) {
              m.baseUrl = lm.baseUrl || '';
              m.model = lm.model || '';
              m.apiKey = '';
              m.hasApiKey = false;
              m.keyMask = '本机免Key';
              if (!m.name || m.name === '新协作 Agent' || m.name === '自定义云端模型' || m.name === '云端模型成员') {
                m.name = lm.label || lm.model || '本地模型';
              }
            }
          } else if (val.startsWith('profile::')) {
            const pid = val.slice(9);
            const prof = savedProfiles.find((x) => x.id === pid);
            m.kind = 'http-openai';
            m.botId = '';
            if (prof) {
              m.apiProfileId = prof.id;
              m.apiType = prof.apiType === 'anthropic' ? 'anthropic' : 'openai';
              m.baseUrl = prof.baseUrl || '';
              m.apiKey = '';
              m.hasApiKey = Boolean(prof.hasApiKey);
              m.keyMask = prof.keyMask || '';
              if (prof.lastModel) m.model = prof.lastModel;
              if (!m.name || m.name === '新协作 Agent' || m.name === '自定义云端模型' || m.name === '云端模型成员') {
                m.name = prof.lastModel || prof.label || m.name;
              }
            }
          } else if (val.startsWith('cli::')) {
            const ck = val.slice(5);
            const info = clis.find((c) => c.id === ck);
            m.kind = ck;
            m.botId = '';
            m.apiProfileId = '';
            m.keyMask = '';
            m.command = info?.command || '';
            m.argsTemplate = info?.argsTemplate || '';
            m.promptMode = info?.promptMode || 'stdin';
            m.model = info?.defaultModel || info?.models?.[0]?.id || '';
          } else if (val.startsWith('http::')) {
            const hk = val.slice(6);
            const p = presets.find((x) => x.id === hk);
            m.kind = 'http-openai';
            m.botId = '';
            m.apiProfileId = '';
            m.keyMask = '';
            m.hasApiKey = false;
            if (p) {
              m.apiType = p.apiType;
              m.baseUrl = p.baseUrl;
              m.model = '';
            } else {
              m.apiType = 'openai';
              const prevBase = String(m.baseUrl || '').toLowerCase();
              const isKnownCloudPreset = presets.some((x) => x.baseUrl && prevBase === String(x.baseUrl).toLowerCase())
                || prevBase.includes('anthropic')
                || prevBase.includes('deepseek')
                || prevBase.includes('generativelanguage')
                || prevBase.includes('gemini')
                || prevBase.includes('api.openai.com');
              m.baseUrl = isKnownCloudPreset ? '' : (m.baseUrl || '');
              m.model = '';
            }
          }
          markDirty();
          renderAll();
        };

        const delProfBtn = $('.cm-del-profile', card);
        if (delProfBtn) {
          delProfBtn.onclick = async () => {
            const pid = delProfBtn.dataset.profileId;
            if (!pid) return;
            delProfBtn.disabled = true;
            try {
              const res = await apiJson(`/api/collab/api-profiles/${encodeURIComponent(pid)}`, { method: 'DELETE' });
              if (Array.isArray(res.profiles)) {
                studio.harnesses.apiProfiles = res.profiles;
                refreshHarnessRefs();
              }
              draftMembers.forEach((dm) => {
                if (dm.apiProfileId === pid) dm.apiProfileId = '';
              });
              renderAll();
              showToast('已删除该已保存 API 渠道', 'ok');
            } catch (err) {
              showToast('删除渠道失败：' + err.message, 'error');
            } finally {
              if (delProfBtn.isConnected) delProfBtn.disabled = false;
            }
          };
        }

        const fetchBtn = $('.cm-fetch', card);
        if (fetchBtn) {
          fetchBtn.onclick = async () => {
            syncCard();
            if (m.kind === 'http-openai') {
              const baseUrl = String(m.baseUrl || '').trim();
              if (!baseUrl) {
                showToast('请先填写 API 地址', 'warn', 4500);
                $('.cm-baseurl', card)?.focus();
                return;
              }
              const isLocalUrl = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])/i.test(baseUrl);
              if (!isLocalUrl && !String(m.apiKey || '').trim() && !m.hasApiKey && !m.apiProfileId) {
                $('.cm-apikey', card)?.focus();
                showToast('请先填入 API Key 再点「拉取」（不想填 Key 可直接切换为本机已就绪的 CLI / 平台 Bot）', 'warn', 5500);
                return;
              }
            }
            fetchBtn.disabled = true;
            fetchBtn.textContent = '…';
            try {
              const payload = m.kind === 'apibot'
                ? { botId: m.botId }
                : (isCliFetchable
                  ? { kind: m.kind, command: m.command || '', refresh: true }
                  : { baseUrl: m.baseUrl, apiType: m.apiType, apiKey: m.apiKey, apiProfileId: m.apiProfileId || '', roomId: r.id, memberId: m.id });
              const res = await apiJson('/api/collab/models', {
                method: 'POST',
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(35000),
              });
              const ck = fetchCacheKey(m);
              if (ck && Array.isArray(res.models)) {
                studio.fetchedModelsByKey[ck] = res.models;
              }
              if (Array.isArray(res.apiProfiles)) {
                studio.harnesses.apiProfiles = res.apiProfiles;
                refreshHarnessRefs();
              }
              if (isCliFetchable && Array.isArray(res.models) && res.models.length) {
                if (cliInfo) cliInfo.models = res.models;
                if (studio.harnesses?.modelCatalog) studio.harnesses.modelCatalog[m.kind] = res.models;
              }
              renderAll();
              if (res.models?.length) {
                showToast(`已拉取 ${res.models.length} 个可用模型`, 'ok');
              } else {
                showToast(res.warning ? `未能拉取模型（${res.warning}），可直接手动输入模型名` : '未检测到更多模型，可直接手动输入模型名', 'warn', 4500);
              }
            } catch (err) {
              const msg = err?.name === 'TimeoutError' ? '请求超时，请确认本机 CLI 或接口可正常响应' : err.message;
              showToast('拉取模型失败：' + msg, 'error', 4500);
            } finally {
              if (fetchBtn.isConnected) {
                fetchBtn.disabled = false;
                fetchBtn.textContent = '↻ 拉取';
              }
            }
          };
        }

        $('.cm-del', card).onclick = () => {
          draftMembers.splice(idx, 1);
          markDirty();
          renderAll();
        };
        if (canReorder) {
          const upBtn = $('.cm-move-up', card);
          const downBtn = $('.cm-move-down', card);
          if (upBtn) {
            upBtn.onclick = (e) => {
              e.stopPropagation();
              moveMember(idx, idx - 1);
            };
          }
          if (downBtn) {
            downBtn.onclick = (e) => {
              e.stopPropagation();
              moveMember(idx, idx + 1);
            };
          }
          const dragHandle = $('.cm-drag-handle', card);
          if (dragHandle) {
            const enableDrag = () => { card.draggable = true; };
            const disableDrag = () => { if (dragFromIdx < 0) card.draggable = false; };
            dragHandle.onpointerdown = enableDrag;
            dragHandle.onmousedown = enableDrag;
            dragHandle.onpointerup = disableDrag;
            dragHandle.onmouseup = disableDrag;
          }
          const clearDropClasses = () => {
            listEl.querySelectorAll('.collab-member-card').forEach((el) => {
              el.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
            });
          };
          card.ondragstart = (e) => {
            if (!card.draggable) {
              e.preventDefault();
              return;
            }
            dragFromIdx = idx;
            card.classList.add('is-dragging');
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', String(idx));
            }
          };
          card.ondragend = () => {
            card.draggable = false;
            dragFromIdx = -1;
            clearDropClasses();
          };
          card.ondragover = (e) => {
            if (dragFromIdx < 0 || dragFromIdx === idx) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            const rect = card.getBoundingClientRect();
            const before = (e.clientY - rect.top) < rect.height / 2;
            listEl.querySelectorAll('.collab-member-card').forEach((el) => {
              if (el !== card) el.classList.remove('is-drop-before', 'is-drop-after');
            });
            card.classList.toggle('is-drop-before', before);
            card.classList.toggle('is-drop-after', !before);
          };
          card.ondragleave = (e) => {
            if (!e.relatedTarget || !card.contains(e.relatedTarget)) {
              card.classList.remove('is-drop-before', 'is-drop-after');
            }
          };
          card.ondrop = (e) => {
            e.preventDefault();
            const fromIdx = dragFromIdx;
            const before = card.classList.contains('is-drop-before');
            let targetIdx = before ? idx : idx + 1;
            if (fromIdx < targetIdx) targetIdx -= 1;
            targetIdx = Math.max(0, Math.min(draftMembers.length - 1, targetIdx));
            card.draggable = false;
            dragFromIdx = -1;
            clearDropClasses();
            if (fromIdx >= 0 && targetIdx !== fromIdx) {
              moveMember(fromIdx, targetIdx);
            }
          };
        }
        const logButton = $('.cm-tool-log', card);
        if (logButton) logButton.onclick = () => {
          studio.sandboxFilter = m.name;
          $('#collab-ins-tabs [data-tab="sandbox"]')?.click();
        };
        const status = text => {
          const el = $('.cm-probe-result', card);
          if (el) el.textContent = text;
        };
        const rebindBtn = $('.cm-rebind', card);
        if (rebindBtn) {
          rebindBtn.onclick = async () => {
            rebindBtn.disabled = true;
            rebindBtn.textContent = '重连中…';
            try {
              const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/rebind-member`, {
                method: 'POST',
                body: JSON.stringify({ memberId: m.id }),
                signal: AbortSignal.timeout(45000),
              });
              if (res?.harnesses) studio.harnesses = res.harnesses;
              showToast(`「${m.name}」✅ 已刷新 CLI 并重新绑定会话`, 'ok', 4000);
            } catch (err) {
              showToast(`「${m.name}」重连失败：${err?.message || '请稍后重试'}`, 'error', 4500);
            } finally {
              rebindBtn.disabled = false;
              rebindBtn.textContent = '↻ 重连';
            }
          };
        }
        $('.cm-test', card).onclick = async () => {
          status('正在验证连接与工具回传…');
          syncCard();
          const btn = $('.cm-test', card);
          btn.disabled = true;
          btn.textContent = '…';
          try {
            syncCard();
            await patchRoom({ members: draftMembers });
            isDirty = false;
            const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/test-member`, {
              method: 'POST',
              body: JSON.stringify({ memberId: m.id }),
              signal: AbortSignal.timeout(140000),
            });
            status(res.toolProbe?.roundTrip ? (res.toolProbe.mode==='native'?'原生':'文本兼容')+'调用和回传成功'
              : res.toolProbe?.tested ? res.toolProbe.error || '工具未验证' : '仅验证了文本连接。请绑定工作目录并启用工具。');
            if (res.toolProbe?.tested && res.toolProbe.ok && res.toolProbe.roundTrip) {
              showToast(`「${m.name}」✅ 连通正常（文本 ✅ · ${res.toolProbe.mode === 'native' ? '原生' : '文本兼容'}工具调用与回传已验证）`, 'ok', 5000);
            } else if (res.toolProbe?.tested) {
              showToast(`「${m.name}」⚠️ 文本连通，但工具未验证。${res.toolProbe.error || "请检查工具调用方式并重试。"}`, 'warn', 6000);
            } else {
              showToast(`「${m.name}」✅ 连接正常：${res.reply}`, 'ok', 4500);
            }
          } catch (err) {
            status('测试未完成，请检查服务地址、模型和协议。');
            const msg = err?.name === 'TimeoutError' ? '测试超时（超过 140 秒未返回）' : err.message;
            showToast(`「${m.name}」测试失败：${msg}`, 'error', 5000);
          } finally {
            btn.disabled = false;
            btn.textContent = '测试';
          }
        };
        listEl.appendChild(card);
      });

      if (highlightEl) {
        studio.highlightMemberId = '';
        setTimeout(() => {
          highlightEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          setTimeout(() => highlightEl.classList.remove('is-highlight'), 1800);
        }, 30);
      }

      const addReadyCli = (cliObj) => {
        const newId = 'm_' + Date.now().toString(36);
        studio.highlightMemberId = newId;
        studio.expandedMemberId = newId;
        draftMembers.push({
          id: newId,
          name: cliObj.name.replace(/ CLI$/, '').replace(/^OpenAI /, ''),
          role: 'worker',
          specialty: '专项执行',
          kind: cliObj.id,
          model: cliObj.defaultModel || cliObj.models?.[0]?.id || '',
          reasoningEffort: '',
          contextWindow: 0,
          command: cliObj.command || '',
          argsTemplate: cliObj.argsTemplate || '',
          promptMode: cliObj.promptMode || 'stdin',
          enabled: true,
        });
        markDirty();
        renderAll();
      };

      const addReadyBot = (botObj) => {
        const newId = 'm_' + Date.now().toString(36);
        studio.highlightMemberId = newId;
        studio.expandedMemberId = newId;
        draftMembers.push({
          id: newId,
          name: botObj.name,
          role: 'worker',
          specialty: '协助分析与执行',
          kind: 'apibot',
          botId: botObj.id,
          model: '',
          reasoningEffort: '',
          contextWindow: 0,
          enableTools: true,
          enabled: true,
        });
        markDirty();
        renderAll();
      };

      const addSavedProfileMember = (prof) => {
        const newId = 'm_' + Date.now().toString(36);
        studio.highlightMemberId = newId;
        studio.expandedMemberId = newId;
        draftMembers.push({
          id: newId,
          name: prof.lastModel || prof.label || 'API 协作员',
          role: 'worker',
          specialty: '协作分析',
          kind: 'http-openai',
          apiType: prof.apiType === 'anthropic' ? 'anthropic' : 'openai',
          baseUrl: prof.baseUrl || '',
          apiProfileId: prof.id,
          hasApiKey: Boolean(prof.hasApiKey),
          keyMask: prof.keyMask || '',
          model: prof.lastModel || '',
          enabled: true,
        });
        markDirty();
        renderAll();
      };

      $('#cb-add-member', container).onclick = () => {
        if (readyClis.length) addReadyCli(readyClis[0]);
        else if (bots.length) addReadyBot(bots[0]);
        else {
          const newId = 'm_' + Date.now().toString(36);
          studio.highlightMemberId = newId;
          studio.expandedMemberId = newId;
          draftMembers.push({
            id: newId,
            name: '云端模型成员',
            role: 'worker',
            specialty: '协作分析',
            kind: 'http-openai',
            apiType: 'openai',
            baseUrl: 'https://api.deepseek.com',
            model: '',
            enabled: true,
          });
          markDirty();
          renderAll();
        }
      };

      container.querySelectorAll('.cb-quick-cli').forEach((qb) => {
        qb.onclick = () => {
          const c = readyClis.find((x) => x.id === qb.dataset.cli);
          if (c) addReadyCli(c);
        };
      });

      container.querySelectorAll('.cb-quick-bot').forEach((qb) => {
        qb.onclick = () => {
          const b = bots.find((x) => x.id === qb.dataset.bot);
          if (b) addReadyBot(b);
        };
      });

      container.querySelectorAll('.cb-quick-profile').forEach((qb) => {
        qb.onclick = () => {
          const prof = savedProfiles.find((x) => x.id === qb.dataset.profile);
          if (prof) addSavedProfileMember(prof);
        };
      });

      const httpQuick = $('#cb-quick-http', container);
      if (httpQuick) {
        httpQuick.onclick = () => {
          const newId = 'm_' + Date.now().toString(36);
          studio.highlightMemberId = newId;
          draftMembers.push({
            id: newId,
            name: '自定义云端模型',
            role: 'worker',
            specialty: '协作分析',
            kind: 'http-openai',
            apiType: 'openai',
            baseUrl: 'https://api.deepseek.com',
            model: '',
            enabled: true,
          });
          markDirty();
          renderAll();
        };
      }

      const backupBtn = $('#cb-add-backup', container);
      if (backupBtn) {
        backupBtn.onclick = () => {
          const newId = 'm_' + Date.now().toString(36);
          studio.highlightMemberId = newId;
          studio.expandedMemberId = newId;
          const usedKinds = new Set(draftMembers.filter((x) => x.role !== 'backup').map((x) => x.kind));
          const freshCli = readyClis.find((c) => !usedKinds.has(c.id)) || readyClis[0];
          if (freshCli) {
            draftMembers.push({
              id: newId,
              name: `备用 (${freshCli.name.replace(/ CLI$/, '').replace(/^OpenAI /, '')})`,
              role: 'backup',
              specialty: '任一环节模型异常时自动接力兜底',
              kind: freshCli.id,
              model: freshCli.defaultModel || freshCli.models?.[0]?.id || '',
              reasoningEffort: '',
              contextWindow: 0,
              command: freshCli.command || '',
              argsTemplate: freshCli.argsTemplate || '',
              promptMode: freshCli.promptMode || 'stdin',
              enabled: true,
            });
          } else if (bots.length) {
            const freshBot = bots.find((b) => !draftMembers.some((x) => x.botId === b.id)) || bots[0];
            draftMembers.push({
              id: newId,
              name: `备用 (${freshBot.name})`,
              role: 'backup',
              specialty: '任一环节模型异常时自动接力兜底',
              kind: 'apibot',
              botId: freshBot.id,
              model: '',
              reasoningEffort: '',
              contextWindow: 0,
              enableTools: true,
              enabled: true,
            });
          } else {
            draftMembers.push({
              id: newId,
              name: '备用接力',
              role: 'backup',
              specialty: '任一环节模型异常时自动接力兜底',
              kind: 'http-openai',
              apiType: 'openai',
              baseUrl: 'https://api.deepseek.com',
              model: '',
              enabled: true,
            });
          }
          markDirty();
          renderAll();
        };
      }

      $('#cb-save-all', container).onclick = async () => {
        if (orderPersistTimer) {
          clearTimeout(orderPersistTimer);
          orderPersistTimer = null;
        }
        syncAllCards();
        const btn = $('#cb-save-all', container);
        const workspaceDir = roomDraft.workspaceDir.trim();
        if (!workspaceDir) {
          showToast('请选择或填写工作区文件夹', 'warn');
          $('#cb-room-details', container).open = true;
          $('#cb-room-cwd', container).focus();
          return;
        }
        const conflict = findParallelModelConflict({ mode: r.mode || 'orchestrated', members: draftMembers });
        if (conflict) {
          showParallelConflictModal(conflict);
          return;
        }
        btn.disabled = true;
        try {
          const savedRoom = await patchRoom({
            name: roomDraft.name,
            workspaceDir,
            enableReview: roomDraft.enableReview,
            enableDiffOnlyReview: roomDraft.enableDiffOnlyReview,
            autoRouteLight: roomDraft.autoRouteLight,
            taskRouting: normTaskRoutingUi(roomDraft.taskRouting),
            preferLightWorker: roomDraft.preferLightWorker,
            useWorktree: roomDraft.useWorktree,
            maxReviewReworkRounds: roomDraft.maxReviewReworkRounds,
            runBudgetMinutes: roomDraft.runBudgetMinutes,
            blackboard: {
              goal: roomDraft.goal,
              notes: roomDraft.notes,
            },
            members: draftMembers,
          });
          if (Array.isArray(savedRoom?.members)) {
            draftMembers = savedRoom.members.map((m) => ({
              ...m,
              modelSchedule: Array.isArray(m.modelSchedule) ? m.modelSchedule.map((s) => ({ ...s })) : [],
            }));
          }
          try {
            const profRes = await apiJson('/api/collab/api-profiles');
            if (Array.isArray(profRes?.profiles)) {
              studio.harnesses.apiProfiles = profRes.profiles;
              refreshHarnessRefs();
            }
          } catch { /* non-fatal */ }
          isDirty = false;
          studio.rosterDirty = false;
          renderAll();
          const freshBtn = $('#cb-save-all', container);
          if (freshBtn) {
            freshBtn.textContent = '已保存 ✓';
            setTimeout(() => { if (freshBtn.isConnected) freshBtn.textContent = '💾 保存配置'; }, 1500);
          }
          showToast('成员与模型配置已保存', 'ok');
        } catch (err) {
          showToast('保存失败：' + err.message, 'error', 4800);
        } finally {
          btn.disabled = false;
        }
      };
    };

    container.__syncHarnesses = () => {
      refreshHarnessRefs();
      renderAll();
    };
    renderAll();
  }

  function renderQueueBar() {
    const bar = $('#collab-queue-bar');
    if (!bar) return;
    const r = studio.currentRoom;
    const q = Array.isArray(r?.commandQueue) ? r.commandQueue : [];
    if (!r || !q.length) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    const isOwner = !isCoCommanderView(r);
    const myUid = String(r.viewerUserId || studio.activeGroup?.viewerUserId || '');
    const isRemoteQueue = Boolean(r.isRemote);
    const sendQueueOp = (payload) => (
      isRemoteQueue
        ? platformApiJson(`/api/collab-relay/rooms/${encodeURIComponent(r.id)}/queue`, {
            method: 'POST',
            body: JSON.stringify(payload),
          })
        : apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/queue`, {
            method: 'POST',
            body: JSON.stringify(payload),
          })
    );
    bar.hidden = false;
    bar.innerHTML = `
      <div class="collab-queue-head">📥 排队队列（${q.length} 单待发 · 当前单完成后自动按顺序执行，可连续加单挂机）</div>
      <div class="collab-queue-items">
        ${q.map((item, idx) => {
          const canManage = isOwner || (myUid && String(item.userId || '') === myUid);
          return `
          <div class="collab-queue-item" data-q-row="${esc(item.id)}">
            <span class="collab-queue-who">#${idx + 1} · ${esc(item.displayName || item.userId)}</span>
            <span class="collab-queue-txt" title="${esc(item.prompt)}">${esc(String(item.prompt || '').slice(0, 80))}</span>
            ${isOwner && idx > 0 ? `<button type="button" class="collab-btn sm" data-q-op="promote" data-q-id="${esc(item.id)}" title="置顶优先执行">⚡ 插队</button>` : ''}
            ${canManage ? `<button type="button" class="collab-btn sm" data-q-edit="${esc(item.id)}" title="修改待办内容">✎ 编辑</button><button type="button" class="collab-btn sm danger" data-q-op="cancel" data-q-id="${esc(item.id)}" title="取消并移除">×</button>` : ''}
          </div>`;
        }).join('')}
      </div>
    `;
    bar.querySelectorAll('[data-q-op]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const res = await sendQueueOp({ queueId: btn.dataset.qId, op: btn.dataset.qOp });
          r.commandQueue = res.commandQueue || [];
          studio.lastRenderedRoomSig = roomRenderFingerprint(r);
          renderQueueBar();
          showToast(btn.dataset.qOp === 'promote' ? '已调整至队列最前' : '已取消待办', 'ok');
        } catch (err) {
          btn.disabled = false;
          showToast('操作失败：' + err.message, 'error');
        }
      };
    });
    bar.querySelectorAll('[data-q-edit]').forEach((btn) => {
      btn.onclick = () => {
        const qid = btn.dataset.qEdit;
        const item = q.find((x) => String(x?.id || '') === String(qid));
        const rowEl = btn.closest('[data-q-row]');
        if (!item || !rowEl) return;
        rowEl.innerHTML = `
          <span class="collab-queue-who">${esc(item.displayName || item.userId)}</span>
          <input type="text" data-q-edit-input="${esc(item.id)}" value="${esc(item.prompt || '')}" style="flex:1;min-width:140px;padding:3px 7px;font-size:12px;" placeholder="修改待办指令内容">
          <button type="button" class="collab-btn sm primary" data-q-save="${esc(item.id)}">保存</button>
          <button type="button" class="collab-btn sm" data-q-edit-cancel="${esc(item.id)}">取消</button>
        `;
        const inp = rowEl.querySelector('[data-q-edit-input]');
        const saveBtn = rowEl.querySelector('[data-q-save]');
        const cancelBtn = rowEl.querySelector('[data-q-edit-cancel]');
        const submitEdit = async () => {
          const nextPrompt = String(inp?.value || '').trim();
          if (!nextPrompt) { showToast('待办内容不能为空', 'warn'); return; }
          if (saveBtn) saveBtn.disabled = true;
          if (cancelBtn) cancelBtn.disabled = true;
          try {
            const res = await sendQueueOp({ queueId: item.id, op: 'edit', prompt: nextPrompt });
            r.commandQueue = res.commandQueue || [];
            studio.lastRenderedRoomSig = roomRenderFingerprint(r);
            renderQueueBar();
            showToast('已更新待办内容', 'ok');
          } catch (err) {
            if (saveBtn) saveBtn.disabled = false;
            if (cancelBtn) cancelBtn.disabled = false;
            showToast('保存失败：' + err.message, 'error');
          }
        };
        if (saveBtn) saveBtn.onclick = submitEdit;
        if (cancelBtn) cancelBtn.onclick = () => renderQueueBar();
        if (inp) {
          inp.focus();
          inp.select();
          inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitEdit(); }
            else if (e.key === 'Escape') { e.preventDefault(); renderQueueBar(); }
          });
        }
      };
    });
  }

  async function publishRoomArtifact(room, kind = 'patch') {
    if (!room) return;
    try {
      const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(room.id)}/publish-artifact`, {
        method: 'POST',
        body: JSON.stringify({ kind, groupId: room.groupId || '' }),
      });
      showToast(`已发布「${res?.artifact?.name || '产物'}」到公共产物区（仅保留在本机，点击下载时流式传输）`, 'ok', 4200);
      if (room.groupId && studio.activeGroup?.id === room.groupId) {
        openGroupDashboard(room.groupId, { silent: true }).catch(() => {});
      }
    } catch (err) {
      showToast('发布失败：' + err.message, 'error', 4500);
    }
  }

  function renderNewGroupModal() {
    closeNewRoomModal();
    const sec = document.getElementById('workspace-collab');
    if (!sec) return;
    const backdrop = document.createElement('div');
    backdrop.id = 'collab-modal-backdrop';
    backdrop.className = 'collab-modal-backdrop';
    const roomChecks = (studio.rooms || []).filter((r) => !r.groupId).map((r) => `
      <label class="collab-check" style="padding:4px 0;"><input type="checkbox" class="cg-room-check" value="${esc(r.id)}"> ${esc(r.name)}</label>
    `).join('') || '<small style="color:var(--airy-ink-muted);">创建后在协作组总看板里点「在本组新建工作流」</small>';

    backdrop.innerHTML = `
      <div class="collab-modal" role="dialog" aria-modal="true">
        <div class="collab-modal-head">
          <h3>🧩 新建多工作流协作组</h3>
          <button type="button" class="collab-btn sm" id="cg-close">×</button>
        </div>
        <div class="collab-modal-body">
          <div class="collab-field"><label for="cg-name">协作组名称</label><input id="cg-name" type="text" maxlength="80" placeholder="例如：前后端双线联合开发组"></div>
          <div class="collab-field"><label for="cg-desc">目标说明（可选）</label><input id="cg-desc" type="text" maxlength="300" placeholder="例如：A 线负责前端桌面端，B 线负责后端与中继"></div>
          <div class="collab-field"><label>将已有独立协作室挂载进本组（可选）</label><div style="max-height:140px;overflow:auto;">${roomChecks}</div></div>
          <div id="cg-err" class="collab-modal-err" hidden></div>
        </div>
        <div class="collab-modal-foot">
          <button type="button" class="collab-btn" id="cg-cancel">取消</button>
          <button type="button" class="collab-btn primary" id="cg-submit">立即创建</button>
        </div>
      </div>
    `;
    sec.appendChild(backdrop);
    const close = () => backdrop.remove();
    $('#cg-close', backdrop).onclick = close;
    $('#cg-cancel', backdrop).onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
    $('#cg-submit', backdrop).onclick = async () => {
      const name = $('#cg-name', backdrop).value.trim();
      const description = $('#cg-desc', backdrop).value.trim();
      const initialRoomIds = [...backdrop.querySelectorAll('.cg-room-check:checked')].map((el) => el.value);
      const errBox = $('#cg-err', backdrop);
      if (!name) { errBox.textContent = '请输入协作组名称'; errBox.hidden = false; return; }
      const btn = $('#cg-submit', backdrop);
      btn.disabled = true;
      try {
        const res = await apiJson('/api/collab/groups', {
          method: 'POST',
          body: JSON.stringify({ name, description, initialRoomIds }),
        });
        studio.groups.unshift(res.group);
        for (const r of studio.rooms) {
          if (initialRoomIds.includes(r.id)) r.groupId = res.group.id;
        }
        close();
        renderRoomsList();
        syncLocalGroupsToRelay().catch(() => {});
        await openGroupDashboard(res.group.id);
        showToast(`已创建协作组「${res.group.name}」`, 'ok');
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
        btn.disabled = false;
      }
    };
    setTimeout(() => $('#cg-name', backdrop)?.focus(), 30);
  }

  async function downloadRelayArtifact(artifactId, roomId, fallbackName = 'artifact', groupId = '') {
    let tokRes = null;
    if (groupId) {
      tokRes = await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(groupId)}/artifacts/${encodeURIComponent(artifactId)}/download-token`, {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      }).catch(() => null);
    }
    if (!tokRes) {
      tokRes = await platformApiJson(`/api/collab-relay/artifacts/${encodeURIComponent(artifactId)}/download-token`, {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      });
    }
    const tok = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    const resp = await fetch(platformBaseUrl() + tokRes.downloadPath, tok ? { headers: { authorization: `Bearer ${tok}` } } : {});
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const j = await resp.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const blob = await resp.blob();
    const dlRes = await triggerAttachmentDownload(blob, fallbackName || 'artifact');
    if (dlRes?.canceled) return;
    showToast(
      tokRes.storageMode === 'relay-stored'
        ? `已从共享文件夹下载「${fallbackName || '文件'}」`
        : `已按需流式下载「${fallbackName || '产物'}」（云端不留存文件）`,
      'ok'
    );
  }

  async function openInviteGroupFriendModal(g, isRelayGroup = false) {
    if (!g) return;
    document.getElementById('collab-invite-modal')?.remove();
    const socialRes = await platformApiJson('/api/social').catch(() => ({ friends: studio.friends || [] }));
    const friends = Array.isArray(socialRes?.friends) ? socialRes.friends : [];
    const modal = document.createElement('div');
    modal.id = 'collab-invite-modal';
    modal.className = 'collab-memory-backdrop';
    const friendOpts = friends.length
      ? friends.map((f) => `<option value="${esc(f.id)}">${esc(f.displayName || f.publicId || f.id)}${f.online ? '（在线）' : ''}</option>`).join('')
      : '';
    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true" style="max-width:520px;">
      <header class="cm-header">
        <div>
          <h2>🧩 邀请好友加入协作组</h2>
          <p class="cm-intro">邀请好友加入「${esc(g.name)}」后，对方可打开总看板、查看双方工作流进度、参与双主控对表，也能挂载自己的独立工作流。</p>
        </div>
        <button type="button" class="collab-btn sm" id="cig-close">✕ 关闭</button>
      </header>
      <div class="cm-body" style="display:flex;flex-direction:column;gap:12px;">
        <div class="collab-inbox-card">
          <div class="collab-invite-row">
            ${friends.length ? `<select id="cig-friend-sel">${friendOpts}</select>` : ''}
            <input id="cig-friend-id" type="text" placeholder="输入好友账号 ID" value="${esc(friends[0]?.id || '')}" ${friends.length ? 'hidden' : ''}>
            ${friends.length ? '<button type="button" class="collab-btn sm" id="cig-manual-toggle">手动填 ID</button>' : ''}
            <button type="button" class="collab-btn sm primary" id="cig-send">发送协作组邀请</button>
          </div>
        </div>
      </div>
    </section>`;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    $('#cig-close', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    const sel = $('#cig-friend-sel', modal);
    const idIn = $('#cig-friend-id', modal);
    const manBtn = $('#cig-manual-toggle', modal);
    if (sel && idIn) sel.onchange = () => { if (sel.value) idIn.value = sel.value; };
    if (manBtn && idIn) {
      manBtn.onclick = () => {
        idIn.hidden = !idIn.hidden;
        if (!idIn.hidden) idIn.focus();
      };
    }
    $('#cig-send', modal).onclick = async () => {
      const friendId = (idIn?.value || sel?.value || '').trim();
      if (!friendId) { showToast('请先选择要邀请的好友', 'warn'); return; }
      const friendObj = friends.find((f) => String(f.id) === friendId);
      const displayName = friendObj?.displayName || friendId;
      const btn = $('#cig-send', modal);
      btn.disabled = true;
      btn.textContent = '发送中…';
      try {
        const localIds = new Set((studio.rooms || []).map((r) => r.id));
        const localWfs = (g.workflows || []).filter((wf) => localIds.has(wf.roomId));
        if (localWfs.length || studio.currentRoom?.id || studio.rooms?.[0]?.id) {
          await ensureHostRelayAutoConfigured(localWfs[0]?.roomId || studio.currentRoom?.id || studio.rooms[0].id).catch(() => {});
        }
        if (!isRelayGroup) {
          await platformApiJson('/api/collab-relay/groups', {
            method: 'POST',
            body: JSON.stringify({
              id: g.id,
              name: g.name,
              description: g.description || '',
              workflows: (g.workflows || []).map((wf) => ({
                id: wf.id,
                roomId: wf.roomId,
                label: wf.label,
                roleSummary: wf.roleSummary || '',
                mode: wf.mode || 'orchestrated',
              })),
            }),
          }).catch(() => {});
        }
        for (const wf of localWfs) {
          await apiJson(`/api/collab/rooms/${encodeURIComponent(wf.roomId)}/sync-relay`, { method: 'POST', body: '{}' }).catch(() => {});
        }
        await platformApiJson('/api/collab-relay/invites', {
          method: 'POST',
          body: JSON.stringify({ targetType: 'group', targetId: g.id, targetName: g.name, friendId, friendName: displayName }),
        });
        await loadRelayAndSocialMeta().catch(() => {});
        close();
        openGroupDashboard(g.id, { silent: false });
        showToast(`已向「${displayName}」发送协作组邀请`, 'ok');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '发送协作组邀请';
        showToast('发送邀请失败：' + err.message, 'error');
      }
    };
  }

  const formatWsBytes = bytes => fmtFileBytes(bytes, true);

  async function openWorkspaceFilesModal() {
    const r = studio.currentRoom;
    if (!r) {
      showToast('请先选择一个协作室', 'warn');
      return;
    }
    if (!String(r.workspaceDir || '').trim()) {
      showToast('当前协作室尚未绑定工作目录', 'warn');
      return;
    }
    const canRead = canViewerReadWorkspace(r);
    const canUpload = canViewerUploadWorkspace(r);
    if (!canRead && !canUpload) {
      showToast(
        isCoCommanderView(r)
          ? '机主尚未授权「读取工作区」或「上传文件到工作区」'
          : '当前无权访问该工作区文件',
        'warn',
        3600,
      );
      return;
    }

    document.getElementById('collab-ws-files-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'collab-ws-files-modal';
    modal.className = 'collab-memory-backdrop';

    const roomId = r.id;
    const isRemote = Boolean(r.isRemote);
    let currentDir = '';
    let rawEntries = [];
    let truncated = false;
    let totalEntries = 0;
    let filterText = '';
    let targetDirDirty = false;
    let selectedFiles = [];
    let previewObjectUrl = '';

    const revokePreviewUrl = () => {
      if (previewObjectUrl) {
        try { URL.revokeObjectURL(previewObjectUrl); } catch {}
        previewObjectUrl = '';
      }
    };
    const close = () => {
      revokePreviewUrl();
      if (studio.refreshWorkspaceModal) delete studio.refreshWorkspaceModal;
      modal.remove();
    };

    const citeRelPathInPrompt = (relPath) => {
      const ta = $('#collab-prompt');
      if (!ta || !relPath) return;
      const cur = ta.value;
      const sep = cur && !/\s$/.test(cur) ? ' ' : '';
      ta.value = `${cur}${sep}@file:${relPath} `;
      syncPromptHeight(ta);
      close();
      ta.focus();
      showToast(`已将 @file:${relPath} 填入输入框`, 'ok');
    };

    const capBadges = [
      canRead ? '<span class="collab-trust-pill">📖 可浏览读取</span>' : '',
      canUpload ? '<span class="collab-trust-pill">📤 可上传写入</span>' : '<span class="collab-trust-pill is-muted">只读（未开上传）</span>',
    ].filter(Boolean).join('');

    modal.innerHTML = `<section class="collab-memory-panel collab-ws-modal" role="dialog" aria-modal="true" aria-label="工作区文件">
      <header class="cm-header">
        <div>
          <h2>📁 工作区文件</h2>
          <p class="cm-intro">房间「${esc(r.name || '协作室')}」工作目录 · 自动过滤密钥、<code>.env</code>、<code>.git</code> 与工作区外符号链接 <span class="collab-ws-badges">${capBadges}</span></p>
        </div>
        <button type="button" class="collab-btn sm" id="cwf-close">✕ 关闭</button>
      </header>
      <div class="cm-body collab-ws-body">
        ${canUpload ? `
          <details class="collab-inbox-card collab-ws-upload-box" id="cwf-upload-box"${(!canRead || window.innerWidth > 720) ? ' open' : ''}>
            <summary class="collab-ws-upload-head">
              <b>📤 发送文件进入工作区</b>
              <span class="collab-ws-upload-sub">流式直传机主工作区（点此展开/收起）</span>
            </summary>
            <div class="collab-ws-upload-content">
              <div class="collab-ws-dropzone" id="cwf-dropzone">
                <input type="file" id="cwf-file-in" multiple hidden>
                <button type="button" class="collab-btn sm" id="cwf-pick-btn">选择本地文件</button>
                <span id="cwf-picked-info" class="collab-ws-picked-info">或拖拽文件到此处（支持多选）</span>
              </div>
              <div class="collab-ws-upload-opts">
                <label>目标子目录<input type="text" id="cwf-target-dir" value="" placeholder="留空传至工作区根目录或当前目录"></label>
                <label>说明（可选）<input type="text" id="cwf-note" value="" placeholder="给团队/主控的说明"></label>
              </div>
              <div class="collab-ws-upload-actions">
                <label class="collab-check"><input type="checkbox" id="cwf-overwrite"> 覆盖同名文件</label>
                <button type="button" class="collab-btn sm primary" id="cwf-upload-btn" disabled>📤 上传到工作区</button>
              </div>
              <div id="cwf-upload-status" class="collab-ws-upload-status" hidden></div>
            </div>
          </details>
        ` : ''}
        ${canRead ? `
          <div class="collab-ws-browser">
            <div class="collab-ws-toolbar">
              <div class="collab-ws-breadcrumbs" id="cwf-breadcrumbs"></div>
              <div class="collab-ws-tool-btns">
                <button type="button" class="collab-btn sm" id="cwf-up-btn" disabled>⬆ 上一级</button>
                <input type="text" id="cwf-filter" placeholder="按名称筛选…" aria-label="按名称筛选工作区文件">
                <button type="button" class="collab-btn sm" id="cwf-refresh-btn">↻ 刷新</button>
              </div>
            </div>
            <div class="collab-ws-split">
              <div class="collab-ws-list" id="cwf-list">
                <div class="collab-ws-empty">正在读取工作区目录…</div>
              </div>
              <div class="collab-ws-preview" id="cwf-preview" hidden></div>
            </div>
          </div>
        ` : `
          <div class="collab-inbox-card" style="font-size:12.5px;color:var(--airy-ink-muted);">
            当前仅获准「上传文件进入工作区」；如需浏览/读取工作区现有文件，请提醒机主开启「读取工作区文件」授权。
          </div>
        `}
      </div>
    </section>`;

    document.body.appendChild(modal);
    $('#cwf-close', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };

    const fetchRawWorkspaceResp = async (urlPath, fetchOpts = {}) => {
      if (isRemote) {
        return await platformFetch(urlPath, fetchOpts);
      }
      return (await collabFetch(urlPath, fetchOpts)).resp;
    };

    const callWorkspaceJson = async (urlPath) => (
      isRemote ? await platformApiJson(urlPath) : await apiJson(urlPath)
    );

    const downloadWorkspaceFile = async (relPath, fileName) => {
      const baseApi = isRemote
        ? `/api/collab-relay/rooms/${encodeURIComponent(roomId)}/workspace-file`
        : `/api/collab/rooms/${encodeURIComponent(roomId)}/workspace-file`;
      const resp = await fetchRawWorkspaceResp(`${baseApi}?path=${encodeURIComponent(relPath)}&mode=download`, {
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData?.error || `HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      await triggerAttachmentDownload(blob, fileName || relPath.split('/').pop() || 'file');
      showToast(`已下载：${fileName || relPath}`, 'ok');
    };

    const previewPane = $('#cwf-preview', modal);
    const listPane = $('#cwf-list', modal);
    const breadcrumbsEl = $('#cwf-breadcrumbs', modal);
    const upBtn = $('#cwf-up-btn', modal);

    const openPreview = async (entry) => {
      if (!previewPane || !entry || entry.isDir) return;
      revokePreviewUrl();
      previewPane.hidden = false;
      if (window.innerWidth <= 720) previewPane.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      previewPane.innerHTML = `<div class="collab-ws-preview-head"><b>${esc(entry.name)}</b><button type="button" class="collab-btn sm" id="cwf-pv-close">✕</button></div><div class="collab-ws-empty">正在读取文件内容…</div>`;
      $('#cwf-pv-close', previewPane).onclick = () => {
        revokePreviewUrl();
        previewPane.hidden = true;
      };
      try {
        const baseApi = isRemote
          ? `/api/collab-relay/rooms/${encodeURIComponent(roomId)}/workspace-file`
          : `/api/collab/rooms/${encodeURIComponent(roomId)}/workspace-file`;
        const data = await callWorkspaceJson(`${baseApi}?path=${encodeURIComponent(entry.relPath)}&mode=preview`);
        const file = data?.file || {};
        const headerHtml = `
          <div class="collab-ws-preview-head">
            <div style="min-width:0;">
              <b>${esc(file.relPath || entry.relPath)}</b>
              <small style="color:var(--airy-ink-muted);margin-left:6px;">${esc(formatWsBytes(file.size ?? entry.size))}${file.truncated ? ' · 仅预览前 256 KB' : ''}</small>
            </div>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">
              ${!file.isBinary ? '<button type="button" class="collab-btn sm" id="cwf-pv-copy">📋 复制</button>' : ''}
              <button type="button" class="collab-btn sm" id="cwf-pv-cite">📎 @引用</button>
              <button type="button" class="collab-btn sm primary" id="cwf-pv-dl">⬇️ 下载</button>
              <button type="button" class="collab-btn sm" id="cwf-pv-close">✕</button>
            </div>
          </div>
        `;
        if (file.isImage) {
          previewPane.innerHTML = `${headerHtml}<div class="collab-ws-empty" id="cwf-pv-img-holder">正在加载图片预览…</div>`;
          const imgResp = await fetchRawWorkspaceResp(`${baseApi}?path=${encodeURIComponent(entry.relPath)}&mode=download&inline=1`, {
            signal: AbortSignal.timeout(45000),
          });
          if (!imgResp.ok) {
            const ed = await imgResp.json().catch(() => ({}));
            throw new Error(ed?.error || `HTTP ${imgResp.status}`);
          }
          const imgBlob = await imgResp.blob();
          revokePreviewUrl();
          if (!modal.isConnected) return;
          previewObjectUrl = URL.createObjectURL(imgBlob);
          const holder = $('#cwf-pv-img-holder', previewPane);
          if (holder) {
            holder.className = 'collab-ws-img-wrap';
            holder.innerHTML = `<img class="collab-ws-img" src="${esc(previewObjectUrl)}" alt="${esc(entry.name)}">`;
          }
        } else if (file.isBinary) {
          previewPane.innerHTML = `${headerHtml}<div class="collab-ws-empty">二进制文件（${esc(file.mime || 'application/octet-stream')}），请点击「⬇️ 下载」在本地打开。</div>`;
        } else {
          previewPane.innerHTML = `${headerHtml}<pre class="collab-ws-code">${esc(file.content || '')}</pre>`;
          $('#cwf-pv-copy', previewPane)?.addEventListener('click', async () => {
            await navigator.clipboard.writeText(String(file.content || ''));
            showToast('已复制文件内容', 'ok');
          });
        }
        $('#cwf-pv-close', previewPane)?.addEventListener('click', () => {
          revokePreviewUrl();
          previewPane.hidden = true;
        });
        $('#cwf-pv-cite', previewPane)?.addEventListener('click', () => citeRelPathInPrompt(file.relPath || entry.relPath));
        $('#cwf-pv-dl', previewPane)?.addEventListener('click', () => {
          downloadWorkspaceFile(file.relPath || entry.relPath, file.name || entry.name).catch((err) => showToast('下载失败：' + err.message, 'error', 4200));
        });
      } catch (err) {
        previewPane.innerHTML = `<div class="collab-ws-preview-head"><b>${esc(entry.name)}</b><button type="button" class="collab-btn sm" id="cwf-pv-close">✕</button></div><div class="collab-ws-empty" style="color:#dc2626;">读取失败：${esc(err.message)}</div>`;
        $('#cwf-pv-close', previewPane)?.addEventListener('click', () => {
          revokePreviewUrl();
          previewPane.hidden = true;
        });
      }
    };

    const renderBreadcrumbs = () => {
      if (!breadcrumbsEl) return;
      const segs = currentDir ? currentDir.split('/').filter(Boolean) : [];
      const chips = [`<button type="button" class="collab-ws-crumb${!segs.length ? ' is-cur' : ''}" data-crumb="">根目录</button>`];
      let acc = '';
      for (let i = 0; i < segs.length; i += 1) {
        acc = acc ? `${acc}/${segs[i]}` : segs[i];
        chips.push(`<span class="collab-ws-sep">/</span><button type="button" class="collab-ws-crumb${i === segs.length - 1 ? ' is-cur' : ''}" data-crumb="${esc(acc)}">${esc(segs[i])}</button>`);
      }
      breadcrumbsEl.innerHTML = chips.join('');
      breadcrumbsEl.querySelectorAll('[data-crumb]').forEach((btn) => {
        btn.onclick = () => loadDirectory(btn.dataset.crumb || '');
      });
      if (upBtn) upBtn.disabled = !segs.length;
    };

    const renderEntries = () => {
      if (!listPane) return;
      const kw = filterText.trim().toLowerCase();
      const shown = kw ? rawEntries.filter((x) => x.name.toLowerCase().includes(kw)) : rawEntries;
      if (!shown.length) {
        listPane.innerHTML = `<div class="collab-ws-empty">${kw ? '没有匹配筛选条件的文件' : '当前目录为空（敏感凭证与受保护目录已自动过滤）'}</div>`;
        return;
      }
      listPane.innerHTML = (truncated ? `<div class="collab-ws-trunc">目录共 ${totalEntries} 项，已显示前 400 项，可用筛选框快速定位。</div>` : '')
        + shown.map((item) => `
          <div class="collab-ws-row ${item.isDir ? 'is-dir' : 'is-file'}" data-rel="${esc(item.relPath)}">
            <button type="button" class="collab-ws-name" data-ws-open="${esc(item.relPath)}" title="${esc(item.relPath)}">
              <span>${item.isDir ? '📁' : '📄'}</span>
              <span>${esc(item.name)}</span>
            </button>
            <span class="collab-ws-size">${item.isDir ? '文件夹' : esc(formatWsBytes(item.size))}</span>
            <span class="collab-ws-row-actions">
              ${item.isDir ? '' : `<button type="button" class="collab-btn sm" data-ws-preview="${esc(item.relPath)}">预览</button><button type="button" class="collab-btn sm" data-ws-dl="${esc(item.relPath)}">下载</button><button type="button" class="collab-btn sm" data-ws-cite="${esc(item.relPath)}" title="插入 @file:${esc(item.relPath)}">@引用</button>`}
            </span>
          </div>
        `).join('');

      const byRel = new Map(shown.map((x) => [x.relPath, x]));
      listPane.querySelectorAll('[data-ws-open]').forEach((btn) => {
        btn.onclick = () => {
          const item = byRel.get(btn.dataset.wsOpen);
          if (!item) return;
          if (item.isDir) loadDirectory(item.relPath);
          else openPreview(item);
        };
      });
      listPane.querySelectorAll('[data-ws-preview]').forEach((btn) => {
        btn.onclick = () => {
          const item = byRel.get(btn.dataset.wsPreview);
          if (item) openPreview(item);
        };
      });
      listPane.querySelectorAll('[data-ws-dl]').forEach((btn) => {
        btn.onclick = () => {
          const item = byRel.get(btn.dataset.wsDl);
          if (item) downloadWorkspaceFile(item.relPath, item.name).catch((err) => showToast('下载失败：' + err.message, 'error', 4200));
        };
      });
      listPane.querySelectorAll('[data-ws-cite]').forEach((btn) => {
        btn.onclick = () => citeRelPathInPrompt(btn.dataset.wsCite);
      });
    };

    const loadDirectory = async (dir = '') => {
      if (!canRead || !listPane) return;
      currentDir = String(dir || '');
      const tdInput = $('#cwf-target-dir', modal);
      if (tdInput && !targetDirDirty) tdInput.value = currentDir;
      renderBreadcrumbs();
      listPane.innerHTML = '<div class="collab-ws-empty">正在读取目录…</div>';
      try {
        const baseApi = isRemote
          ? `/api/collab-relay/rooms/${encodeURIComponent(roomId)}/workspace-files`
          : `/api/collab/rooms/${encodeURIComponent(roomId)}/workspace-files`;
        const data = await callWorkspaceJson(`${baseApi}?dir=${encodeURIComponent(currentDir)}`);
        if (!modal.isConnected) return;
        currentDir = String(data?.dir || '');
        rawEntries = Array.isArray(data?.entries) ? data.entries : [];
        truncated = Boolean(data?.truncated);
        totalEntries = Number(data?.totalEntries) || rawEntries.length;
        renderBreadcrumbs();
        renderEntries();
      } catch (err) {
        if (!modal.isConnected) return;
        listPane.innerHTML = `<div class="collab-ws-empty" style="color:#dc2626;">读取失败：${esc(err.message)}</div>`;
      }
    };

    studio.refreshWorkspaceModal = () => {
      if (modal.isConnected && canRead) loadDirectory(currentDir);
    };

    if (canRead) {
      if (upBtn) {
        upBtn.onclick = () => {
          const segs = currentDir.split('/').filter(Boolean);
          segs.pop();
          loadDirectory(segs.join('/'));
        };
      }
      $('#cwf-filter', modal)?.addEventListener('input', (e) => {
        filterText = e.target.value || '';
        renderEntries();
      });
      $('#cwf-refresh-btn', modal)?.addEventListener('click', () => loadDirectory(currentDir));
      loadDirectory('');
    }

    if (canUpload) {
      const fileIn = $('#cwf-file-in', modal);
      const pickBtn = $('#cwf-pick-btn', modal);
      const dropzone = $('#cwf-dropzone', modal);
      const pickedInfo = $('#cwf-picked-info', modal);
      const targetDirIn = $('#cwf-target-dir', modal);
      const overwriteIn = $('#cwf-overwrite', modal);
      const noteIn = $('#cwf-note', modal);
      const uploadBtn = $('#cwf-upload-btn', modal);
      const uploadStatus = $('#cwf-upload-status', modal);

      const syncPickedUi = () => {
        if (pickedInfo) {
          pickedInfo.textContent = selectedFiles.length
            ? `已选择 ${selectedFiles.length} 个文件：${selectedFiles.map((f) => `${f.name} (${formatWsBytes(f.size)})`).join('，')}`
            : '或拖拽文件到此处（支持多选）';
        }
        if (uploadBtn) uploadBtn.disabled = !selectedFiles.length;
      };
      targetDirIn?.addEventListener('input', () => { targetDirDirty = true; });
      pickBtn?.addEventListener('click', () => fileIn?.click());
      fileIn?.addEventListener('change', () => {
        selectedFiles = Array.from(fileIn.files || []);
        fileIn.value = '';
        syncPickedUi();
      });
      if (dropzone) {
        dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('is-drag'); });
        dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
        dropzone.addEventListener('drop', (e) => {
          e.preventDefault();
          dropzone.classList.remove('is-drag');
          if (e.dataTransfer?.files?.length) {
            selectedFiles = Array.from(e.dataTransfer.files);
            syncPickedUi();
          }
        });
      }

      uploadBtn?.addEventListener('click', async () => {
        if (!selectedFiles.length) return;
        const dirVal = String(targetDirIn?.value || '').trim();
        const overwrite = Boolean(overwriteIn?.checked);
        const note = String(noteIn?.value || '').trim();
        const total = selectedFiles.length;
        const uploadedList = [];
        const failedList = [];
        uploadBtn.disabled = true;
        if (uploadStatus) {
          uploadStatus.hidden = false;
          uploadStatus.textContent = `准备上传 ${total} 个文件…`;
        }
        const uploadPath = isRemote
          ? `/api/collab-relay/rooms/${encodeURIComponent(roomId)}/workspace-upload`
          : `/api/collab/rooms/${encodeURIComponent(roomId)}/workspace-upload`;

        for (let i = 0; i < total; i += 1) {
          const f = selectedFiles[i];
          if (uploadStatus) uploadStatus.textContent = `正在上传 (${i + 1}/${total})：${f.name}…`;
          try {
            const headers = {
              'content-type': f.type || 'application/octet-stream',
              'x-upload-name': encodeURIComponent(f.name),
              'x-upload-dir': encodeURIComponent(dirVal),
              'x-upload-overwrite': overwrite ? 'true' : 'false',
              ...(note ? { 'x-upload-note': encodeURIComponent(note) } : {}),
            };
            const resp = await fetchRawWorkspaceResp(uploadPath, {
              method: 'POST',
              headers,
              body: f,
              signal: AbortSignal.timeout(120000),
            });
            const resData = await resp.json().catch(() => ({}));
            if (!resp.ok || resData.ok === false) {
              throw new Error(resData?.error || `HTTP ${resp.status}`);
            }
            if (resData?.file?.relPath) uploadedList.push(resData.file.relPath);
          } catch (err) {
            failedList.push({ file: f, error: err.message });
          }
        }

        selectedFiles = failedList.map((x) => x.file);
        syncPickedUi();
        if (uploadStatus) {
          const okHtml = uploadedList.length
            ? `<span>✅ 已上传 ${uploadedList.length} 个文件：${uploadedList.map((p) => `<button type="button" class="collab-btn sm" data-cwf-cite-up="${esc(p)}">📎 引用 ${esc(p)}</button>`).join(' ')}</span>`
            : '';
          const errHtml = failedList.length
            ? `<div style="color:#dc2626;margin-top:4px;">${failedList.map((x) => `❌ ${esc(x.file.name)}：${esc(x.error)}`).join('<br>')}</div>`
            : '';
          uploadStatus.innerHTML = okHtml + errHtml;
          uploadStatus.querySelectorAll('[data-cwf-cite-up]').forEach((b) => {
            b.onclick = () => citeRelPathInPrompt(b.dataset.cwfCiteUp);
          });
        }
        if (uploadedList.length) {
          showToast(`已成功上传 ${uploadedList.length} 个文件进入工作区`, 'ok');
          if (canRead) loadDirectory(dirVal || currentDir);
        } else if (failedList.length) {
          showToast('上传失败：' + failedList[0].error, 'error', 4500);
        }
      });
    }
  }

  async function openInviteCoCommanderModal() {
    const r = studio.currentRoom;
    if (!r) return;
    document.getElementById('collab-invite-modal')?.remove();
    const [colRes, relayRes, socialRes] = await Promise.all([
      apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/collaborators`).catch(() => ({
        collaborators: r.collaborators || [],
        pauseCoCommanders: r.pauseCoCommanders,
        allowCoWorkspaceUpload: r.allowCoWorkspaceUpload,
        allowCoWorkspaceRead: r.allowCoWorkspaceRead,
        coDefaultPermissionMode: r.coDefaultPermissionMode,
      })),
      apiJson('/api/collab/relay-config').catch(() => ({ config: {}, status: {} })),
      platformApiJson('/api/social').catch(() => ({ friends: studio.friends || [] })),
    ]);
    const friends = Array.isArray(socialRes?.friends) ? socialRes.friends : [];
    const collaborators = colRes?.collaborators || [];
    const parentGroup = r.groupId ? mergedGroupsList().find((g) => g.id === r.groupId) : null;
    const hostUid = String(r.hostUserId || r.ownerId || '');
    const collabIds = new Set(collaborators.map((c) => String(c.userId)));
    const groupOnlyMembers = (parentGroup?.members || []).filter((m) => (
      m?.userId
      && m.status !== 'removed'
      && String(m.userId) !== hostUid
      && !collabIds.has(String(m.userId))
    ));
    const totalCoCount = collaborators.length + groupOnlyMembers.length;
    const pauseAll = Boolean(colRes?.pauseCoCommanders);
    const allowCoUpload = Boolean(colRes?.allowCoWorkspaceUpload ?? r.allowCoWorkspaceUpload);
    const allowCoRead = Boolean(colRes?.allowCoWorkspaceRead ?? r.allowCoWorkspaceRead);
    const coDefaultPerm = coPermissionLabels.has(colRes?.coDefaultPermissionMode ?? r.coDefaultPermissionMode)
      ? (colRes?.coDefaultPermissionMode ?? r.coDefaultPermissionMode)
      : 'workspace';
    const roomPerm = coPermissionLabels.has(r.permissionMode) ? r.permissionMode : 'workspace';
    const relayCfg = relayRes?.config || {};
    const relayStat = relayRes?.status || {};

    const syncCollabModalState = (patch) => {
      Object.assign(r, patch);
      const cached = studio.roomCache.get(r.id);
      if (cached && !cached.isRemote) Object.assign(cached, patch);
      renderRoomHeader();
      syncCoPermissionUi();
    };
    syncCollabModalState({
      collaborators,
      pauseCoCommanders: pauseAll,
      allowCoWorkspaceUpload: allowCoUpload,
      allowCoWorkspaceRead: allowCoRead,
      coDefaultPermissionMode: coDefaultPerm,
    });

    const modal = document.createElement('div');
    modal.id = 'collab-invite-modal';
    modal.className = 'collab-memory-backdrop';
    const friendOpts = friends.length
      ? friends.map((f) => `<option value="${esc(f.id)}">${esc(f.displayName || f.publicId || f.id)}${f.online ? '（在线）' : ''}</option>`).join('')
      : '';
    const permTiers = [
      { id: 'readonly', label: '🛡️ 仅查看', title: '只读查看/简单问答，禁改代码' },
      { id: 'plan', label: '📋 规划审阅', title: '严格三道规划审阅闸门：先审派活、再审计划、越界需你批准' },
      { id: 'workspace', label: '📝 工作区内', title: '工作区安全沙箱内改代码，默认限制高危操作' },
      { id: 'full', label: '🔓 完全权限', title: '完全信任好友：放行工具全权限（Antigravity 仍需机主弹窗确认）' },
    ];
    const renderColPermPills = (userId, activePerm, adoptName = '') => permTiers.map((t) => {
      const isCur = (activePerm || 'workspace') === t.id;
      const attrs = adoptName
        ? `data-col-adopt-perm="${esc(userId)}" data-name="${esc(adoptName)}" data-perm="${t.id}"`
        : `data-col-perm="${esc(userId)}" data-perm="${t.id}"`;
      return `<button type="button" class="collab-btn sm${isCur ? ' primary' : ''}" ${attrs} title="${esc(t.title)}">${t.label}</button>`;
    }).join('');
    const permLabelMap = { readonly: '仅查看', plan: '规划审阅', workspace: '工作区内', full: '完全权限' };
    const hasFullCoIntent = coDefaultPerm === 'full' || collaborators.some((c) => c && c.permissionMode === 'full');
    const showRoomCapWarn = roomPerm !== 'full' && hasFullCoIntent;
    const defaultRoomLimit = parseDailyRunLimit(colRes?.defaultCoCommanderDailyLimit ?? r.defaultCoCommanderDailyLimit, 10);

    const directColHtml = collaborators.map((c) => {
      const curPerm = coPermissionLabels.has(c.permissionMode) ? c.permissionMode : coDefaultPerm;
      const effPerm = VALID_PERMS[Math.min(VALID_PERMS.indexOf(roomPerm), VALID_PERMS.indexOf(curPerm))];
      const effRead = typeof c.allowWorkspaceRead === 'boolean' ? c.allowWorkspaceRead : allowCoRead;
      const rawUploadAllowed = typeof c.allowWorkspaceUpload === 'boolean' ? c.allowWorkspaceUpload : allowCoUpload;
      const effUpload = effPerm !== 'readonly' && rawUploadAllowed;
      const isTrusted = curPerm === 'full' && effRead && rawUploadAllowed;
      const curLimit = parseDailyRunLimit(c.dailyRunLimit, defaultRoomLimit);
      const quotaSummary = curLimit === 0
        ? `今日已派活 ${Number(c.runsToday) || 0} 轮（不限）`
        : `今日已派活 ${Number(c.runsToday) || 0} / ${curLimit} 轮`;
      const capText = effPerm !== curPerm
        ? `${permLabelMap[effPerm]}（受限于当前房间「${permLabelMap[roomPerm]}」）`
        : permLabelMap[effPerm];
      return `
          <div class="collab-inbox-card" style="display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <div>
                <b>${esc(c.displayName || c.userId)}</b>${isTrusted ? ' <span class="collab-trust-pill">🤝 已信任</span>' : ''}
                <div style="font-size:11.5px;color:var(--airy-ink-muted);">${quotaSummary} · 生效权限：${capText} · 工作区：${effRead ? '可读' : '不可读'} / ${effUpload ? '可上传' : '不可上传'} · 状态：${c.status === 'paused' ? '已暂停' : '生效中'}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="collab-btn sm${isTrusted ? ' primary' : ''}" data-col-trust="${esc(c.userId)}" data-trusted="${isTrusted ? '1' : '0'}" title="一键开启完全权限 + 工作区文件读取与上传">${isTrusted ? '✓ 已信任（点此收回）' : '🤝 一键信任'}</button>
                <button type="button" class="collab-btn sm" data-col-toggle="${esc(c.userId)}" data-next="${c.status === 'paused' ? 'active' : 'paused'}">${c.status === 'paused' ? '恢复' : '暂停'}</button>
                <button type="button" class="collab-btn sm danger" data-col-del="${esc(c.userId)}">移除</button>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:11.5px;color:var(--airy-ink-muted);">执行权限：</span>
              ${renderColPermPills(c.userId, curPerm)}
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:11.5px;color:var(--airy-ink-muted);">工作区文件：</span>
              <button type="button" class="collab-btn sm${effRead ? ' primary' : ''}" data-col-ws-read="${esc(c.userId)}" data-next="${effRead ? '0' : '1'}">📖 读取工作区：${effRead ? '已允许' : '未开启'}</button>
              <button type="button" class="collab-btn sm${effUpload ? ' primary' : ''}" data-col-ws-upload="${esc(c.userId)}" data-next="${rawUploadAllowed ? '0' : '1'}">📤 上传工作区：${rawUploadAllowed ? (effPerm === 'readonly' ? '仅查看禁用' : '已允许') : '未开启'}</button>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:11.5px;color:var(--airy-ink-muted);">每日上限：</span>
              <input type="number" min="0" max="500" value="${curLimit}" data-col-limit-input="${esc(c.userId)}" style="width:72px;padding:2px 6px;font-size:12px;" title="每日派活上限（0=不限，最大 500）">
              <span style="font-size:11.5px;color:var(--airy-ink-muted);">轮（0=不限）</span>
              <button type="button" class="collab-btn sm" data-col-limit-save="${esc(c.userId)}">保存限额</button>
            </div>
          </div>`;
    }).join('');
    const groupColHtml = groupOnlyMembers.map((m) => `
          <div class="collab-inbox-card" style="display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <div>
                <b>${esc(m.displayName || m.userId)}</b>
                <div style="font-size:11.5px;color:var(--airy-ink-muted);">协作组成员 · 默认跟随全室策略（${permLabelMap[coDefaultPerm]} · ${allowCoRead ? '可读' : '不可读'} / ${allowCoUpload ? '可上传' : '不可上传'}）</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="collab-btn sm" data-col-adopt-trust="${esc(m.userId)}" data-name="${esc(m.displayName || m.userId)}" title="纳入本室管理并授予完全权限 + 工作区读取与上传">🤝 一键信任</button>
                <button type="button" class="collab-btn sm" data-col-adopt="${esc(m.userId)}" data-name="${esc(m.displayName || m.userId)}" data-status="active">设为本室独立管理</button>
                <button type="button" class="collab-btn sm danger" data-col-adopt="${esc(m.userId)}" data-name="${esc(m.displayName || m.userId)}" data-status="paused">暂停</button>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-size:11.5px;color:var(--airy-ink-muted);">执行权限：</span>
              ${renderColPermPills(m.userId, coDefaultPerm, m.displayName || m.userId)}
            </div>
          </div>`).join('');
    const colHtml = totalCoCount
      ? (directColHtml + groupColHtml)
      : '<div style="font-size:12px;color:var(--airy-ink-muted);">暂无副指挥，可在上方邀请好友加入协同。</div>';

    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true">
      <header class="cm-header">
        <div>
          <h2>👥 好友副指挥与安全中继</h2>
          <p class="cm-intro">邀请好友进入「${esc(r.name)}」担任副指挥。副指挥绝无权读取你的密钥或替你点审批；可按需授权信任好友读取或上传文件进入工作区。</p>
        </div>
        <button type="button" class="collab-btn sm" id="ci-close">✕ 关闭</button>
      </header>
      <div class="cm-body" style="display:flex;flex-direction:column;gap:14px;">
        <div class="collab-inbox-card" style="display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div><b>🛡️ 副指挥安全总开关</b><div style="font-size:11.5px;color:var(--airy-ink-muted);">暂停后，所有副指挥暂时不能向你这台电脑派活或读写工作区</div></div>
            <label class="collab-check"><input type="checkbox" id="ci-pause-all" ${pauseAll ? 'checked' : ''}> 一键暂停接收副指挥派活</label>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:6px;border-top:1px dashed rgba(120,140,180,.22);">
            <span style="font-size:11.5px;color:var(--airy-ink-muted);">全室副指挥默认执行权限：</span>
            ${permTiers.map((t) => `<button type="button" class="collab-btn sm${coDefaultPerm === t.id ? ' primary' : ''}" data-ci-default-perm="${t.id}" title="${esc(t.title)}">${t.label}</button>`).join('')}
          </div>
          ${showRoomCapWarn ? `
            <div class="collab-cap-warn">
              <span>⚠️ 当前房间上限为「<b>${permLabelMap[roomPerm]}</b>」，副指挥设为「完全权限」也会被限制到「${permLabelMap[roomPerm]}」。</span>
              <button type="button" class="collab-btn sm primary" id="ci-promote-room-full">提升房间为完全权限</button>
            </div>
          ` : ''}
          <div style="display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:1px dashed rgba(120,140,180,.22);">
            <label class="collab-check"><input type="checkbox" id="ci-allow-ws-read" ${allowCoRead ? 'checked' : ''}> 📖 允许副指挥读取/浏览工作区文件（自动过滤密钥、.env 与 .git）</label>
            <label class="collab-check"><input type="checkbox" id="ci-allow-ws-upload" ${allowCoUpload ? 'checked' : ''}> 📤 允许副指挥上传文件进入工作区（沙箱校验，防覆盖与路径穿越）</label>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:6px;border-top:1px dashed rgba(120,140,180,.22);">
            <span style="font-size:11.5px;color:var(--airy-ink-muted);">全室默认每日上限（含协作成员）：</span>
            <input type="number" min="0" max="500" id="ci-default-limit" value="${defaultRoomLimit}" style="width:72px;padding:2px 6px;font-size:12px;" title="默认每日派活上限（0=不限，最大 500）">
            <span style="font-size:11.5px;color:var(--airy-ink-muted);">轮（0=不限）</span>
            <button type="button" class="collab-btn sm" id="ci-save-default-limit">保存默认上限</button>
          </div>
        </div>
        <div class="collab-inbox-card">
          <h3 class="cm-section-title" style="margin-top:0;">邀请好友担任副指挥</h3>
          <div class="collab-invite-row">
            ${friends.length ? `<select id="ci-friend-sel">${friendOpts}</select>` : ''}
            <input id="ci-friend-id" type="text" placeholder="输入好友账号 ID" value="${esc(friends[0]?.id || '')}" ${friends.length ? 'hidden' : ''}>
            <label class="collab-invite-limit">每日上限 <input id="ci-daily-limit" type="number" min="0" max="500" value="${defaultRoomLimit}" title="每日派活上限（0=不限）"> 轮</label>
            ${friends.length ? '<button type="button" class="collab-btn sm" id="ci-manual-toggle">手动填 ID</button>' : ''}
            <button type="button" class="collab-btn sm primary" id="ci-send-invite">发送邀请</button>
          </div>
        </div>
        <div>
          <h3 class="cm-section-title">当前副指挥列表（${totalCoCount} 人）</h3>
          <div style="font-size:11.5px;color:var(--airy-ink-muted);margin:-2px 0 8px;">三档权限：仅查看（只读/简活） / 工作区内（安全沙箱） / 完全权限（信任好友）；触发本机 Antigravity 始终需机主弹窗点击批准。</div>
          ${colHtml}
        </div>
        <details class="cm-advanced">
          <summary>🌐 轻量中继连接配置（${relayStat.connected ? '● 已连接' : '未启用或离线'}）</summary>
          <div class="cm-advanced-body">
            <label>中继服务器地址（如 https://agent-chat.top 或 http://127.0.0.1:3322）<input id="ci-relay-url" value="${esc(relayCfg.relayBaseUrl || platformBaseUrl() || window.location.origin)}"></label>
            <label>平台登录令牌（默认读取当前浏览器登录令牌）<input id="ci-relay-tok" type="password" placeholder="${relayCfg.hasToken ? '已保存（留空保持不变）' : '填入平台登录令牌'}" value="${esc(localStorage.getItem('agent-chat-token') || '')}"></label>
            <label class="collab-check"><input type="checkbox" id="ci-relay-on" ${relayCfg.enabled ? 'checked' : ''}> 启用本机执行机中继长连接</label>
            <div><button type="button" class="collab-btn sm primary" id="ci-save-relay">💾 保存并连接中继</button></div>
          </div>
        </details>
      </div>
    </section>`;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    $('#ci-close', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };

    const applyPolicyUpdate = async (payload, toastMsg, { reloadModal = false } = {}) => {
      const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/collab-policy`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      syncCollabModalState({
        pauseCoCommanders: res?.pauseCoCommanders ?? r.pauseCoCommanders,
        allowCoWorkspaceUpload: res?.allowCoWorkspaceUpload ?? r.allowCoWorkspaceUpload,
        allowCoWorkspaceRead: res?.allowCoWorkspaceRead ?? r.allowCoWorkspaceRead,
        coDefaultPermissionMode: res?.coDefaultPermissionMode ?? r.coDefaultPermissionMode,
        defaultCoCommanderDailyLimit: res?.defaultCoCommanderDailyLimit ?? r.defaultCoCommanderDailyLimit,
      });
      if (toastMsg) showToast(toastMsg, 'ok');
      if (reloadModal) {
        close();
        openInviteCoCommanderModal();
      }
    };

    const applyCollabUpdate = async (method, pathSuffix, payload, toastMsg = '') => {
      const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/${pathSuffix}`, {
        method,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      });
      if (Array.isArray(res?.collaborators)) {
        syncCollabModalState({ collaborators: res.collaborators });
      }
      if (toastMsg) showToast(toastMsg, 'ok');
      close();
      openInviteCoCommanderModal();
    };

    const sel = $('#ci-friend-sel', modal);
    const idIn = $('#ci-friend-id', modal);
    const manBtn = $('#ci-manual-toggle', modal);
    if (sel && idIn) sel.onchange = () => { if (sel.value) idIn.value = sel.value; };
    if (manBtn && idIn) {
      manBtn.onclick = () => {
        idIn.hidden = !idIn.hidden;
        if (!idIn.hidden) idIn.focus();
      };
    }

    $('#ci-pause-all', modal).onchange = async (e) => {
      try {
        await applyPolicyUpdate(
          { pauseCoCommanders: e.target.checked },
          e.target.checked ? '已暂停接收副指挥派活' : '已恢复接收副指挥派活',
        );
      } catch (err) {
        e.target.checked = !e.target.checked;
        showToast('设置失败：' + err.message, 'error');
      }
    };

    $('#ci-allow-ws-read', modal).onchange = async (e) => {
      try {
        await applyPolicyUpdate(
          { allowCoWorkspaceRead: e.target.checked },
          e.target.checked ? '已允许副指挥读取工作区文件' : '已关闭副指挥默认工作区读取权限',
          { reloadModal: true },
        );
      } catch (err) {
        e.target.checked = !e.target.checked;
        showToast('设置失败：' + err.message, 'error');
      }
    };

    $('#ci-allow-ws-upload', modal).onchange = async (e) => {
      try {
        await applyPolicyUpdate(
          { allowCoWorkspaceUpload: e.target.checked },
          e.target.checked ? '已允许副指挥上传文件到工作区' : '已关闭副指挥默认工作区上传权限',
          { reloadModal: true },
        );
      } catch (err) {
        e.target.checked = !e.target.checked;
        showToast('设置失败：' + err.message, 'error');
      }
    };

    modal.querySelectorAll('[data-ci-default-perm]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          await applyPolicyUpdate(
            { coDefaultPermissionMode: btn.dataset.ciDefaultPerm },
            '全室副指挥默认权限已更新',
            { reloadModal: true },
          );
        } catch (err) {
          showToast('设置失败：' + err.message, 'error');
        }
      };
    });

    $('#ci-promote-room-full', modal)?.addEventListener('click', async () => {
      await applyPermissionMode('full');
      close();
      openInviteCoCommanderModal();
    });

    $('#ci-save-default-limit', modal).onclick = async () => {
      const raw = String($('#ci-default-limit', modal)?.value ?? '').trim();
      if (raw === '' || !Number.isFinite(Number(raw))) {
        showToast('请输入 0~500 的有效整数（0 表示不限）', 'warn');
        return;
      }
      const defaultCoCommanderDailyLimit = parseDailyRunLimit(raw, 10);
      try {
        await applyPolicyUpdate(
          { defaultCoCommanderDailyLimit },
          defaultCoCommanderDailyLimit === 0
            ? '全室默认每日派活上限已设为不限'
            : `全室默认每日派活上限已调整为 ${defaultCoCommanderDailyLimit} 轮`,
          { reloadModal: true },
        );
      } catch (err) {
        showToast('保存失败：' + err.message, 'error');
      }
    };

    $('#ci-send-invite', modal).onclick = async () => {
      const friendId = (idIn?.value || sel?.value || '').trim();
      const rawLimit = String($('#ci-daily-limit', modal)?.value ?? '').trim();
      if (rawLimit !== '' && !Number.isFinite(Number(rawLimit))) {
        showToast('每日上限请输入 0~500 的有效整数（0 表示不限）', 'warn');
        return;
      }
      const dailyRunLimit = parseDailyRunLimit(rawLimit, 10);
      if (!friendId) { showToast('请先选择要邀请的好友', 'warn'); return; }
      const friendObj = friends.find((f) => String(f.id) === friendId);
      const displayName = friendObj?.displayName || friendId;
      const btn = $('#ci-send-invite', modal);
      btn.disabled = true;
      try {
        await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/collaborators`, {
          method: 'POST',
          body: JSON.stringify({ userId: friendId, displayName, dailyRunLimit }),
        });
        await ensureHostRelayAutoConfigured(r.id);
        await platformApiJson('/api/collab-relay/invites', {
          method: 'POST',
          body: JSON.stringify({ targetType: 'room', targetId: r.id, targetName: r.name, friendId, friendName: displayName, dailyRunLimit }),
        }).catch(() => {});
        await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/sync-relay`, { method: 'POST', body: '{}' }).catch(() => {});
        showToast(`已向「${displayName}」发出副指挥邀请并开通权限`, 'ok');
        close();
        openInviteCoCommanderModal();
      } catch (err) {
        btn.disabled = false;
        showToast('邀请失败：' + err.message, 'error');
      }
    };

    modal.querySelectorAll('[data-col-toggle]').forEach((btn) => {
      btn.onclick = () => applyCollabUpdate('PUT', 'collaborators', {
        userId: btn.dataset.colToggle,
        status: btn.dataset.next,
      }).catch((err) => showToast(err.message, 'error'));
    });
    modal.querySelectorAll('[data-col-perm]').forEach((btn) => {
      btn.onclick = () => applyCollabUpdate('PUT', 'collaborators', {
        userId: btn.dataset.colPerm,
        permissionMode: btn.dataset.perm,
      }, '副指挥执行权限已更新').catch((err) => showToast(err.message, 'error'));
    });
    modal.querySelectorAll('[data-col-ws-read]').forEach((btn) => {
      btn.onclick = () => {
        const allowWorkspaceRead = btn.dataset.next === '1';
        applyCollabUpdate('PUT', 'collaborators', {
          userId: btn.dataset.colWsRead,
          allowWorkspaceRead,
        }, allowWorkspaceRead ? '已允许该副指挥读取工作区' : '已收回该副指挥读取工作区权限').catch((err) => showToast(err.message, 'error'));
      };
    });
    modal.querySelectorAll('[data-col-ws-upload]').forEach((btn) => {
      btn.onclick = () => {
        const allowWorkspaceUpload = btn.dataset.next === '1';
        applyCollabUpdate('PUT', 'collaborators', {
          userId: btn.dataset.colWsUpload,
          allowWorkspaceUpload,
        }, allowWorkspaceUpload ? '已允许该副指挥上传文件进入工作区' : '已收回该副指挥上传工作区权限').catch((err) => showToast(err.message, 'error'));
      };
    });
    modal.querySelectorAll('[data-col-trust]').forEach((btn) => {
      btn.onclick = () => {
        const wasTrusted = btn.dataset.trusted === '1';
        applyCollabUpdate('PUT', 'collaborators', {
          userId: btn.dataset.colTrust,
          permissionMode: wasTrusted ? 'workspace' : 'full',
          allowWorkspaceRead: !wasTrusted,
          allowWorkspaceUpload: !wasTrusted,
        }, wasTrusted ? '已收回完全信任（恢复为工作区内 + 默认关闭文件读写）' : '已授予完全信任（完全权限 + 工作区文件读取与上传）').catch((err) => showToast(err.message, 'error'));
      };
    });
    modal.querySelectorAll('[data-col-limit-save]').forEach((btn) => {
      btn.onclick = () => {
        const inp = btn.closest('.collab-inbox-card')?.querySelector('[data-col-limit-input]');
        const raw = String(inp?.value ?? '').trim();
        if (raw === '' || !Number.isFinite(Number(raw))) {
          showToast('请输入 0~500 的有效整数（0 表示不限）', 'warn');
          return;
        }
        const dailyRunLimit = parseDailyRunLimit(raw, 10);
        applyCollabUpdate(
          'PUT',
          'collaborators',
          { userId: btn.dataset.colLimitSave, dailyRunLimit },
          dailyRunLimit === 0 ? '已设为不限每日派活次数' : `已将每日派活上限调整为 ${dailyRunLimit} 轮`,
        ).catch((err) => showToast('保存限额失败：' + err.message, 'error'));
      };
    });
    modal.querySelectorAll('[data-col-adopt-perm]').forEach((btn) => {
      btn.onclick = () => applyCollabUpdate('POST', 'collaborators', {
        userId: btn.dataset.colAdoptPerm,
        displayName: btn.dataset.name || btn.dataset.colAdoptPerm,
        permissionMode: btn.dataset.perm || 'workspace',
        dailyRunLimit: parseDailyRunLimit(r.defaultCoCommanderDailyLimit, 10),
      }).catch((err) => showToast(err.message, 'error'));
    });
    modal.querySelectorAll('[data-col-adopt-trust]').forEach((btn) => {
      btn.onclick = () => applyCollabUpdate('POST', 'collaborators', {
        userId: btn.dataset.colAdoptTrust,
        displayName: btn.dataset.name || btn.dataset.colAdoptTrust,
        permissionMode: 'full',
        allowWorkspaceRead: true,
        allowWorkspaceUpload: true,
        dailyRunLimit: parseDailyRunLimit(r.defaultCoCommanderDailyLimit, 10),
      }, '已信任该协作成员并开启工作区读写与完全权限').catch((err) => showToast(err.message, 'error'));
    });
    modal.querySelectorAll('[data-col-adopt]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const uid = btn.dataset.colAdopt;
          const displayName = btn.dataset.name || uid;
          const nextStatus = btn.dataset.status || 'active';
          const dailyRunLimit = parseDailyRunLimit(r.defaultCoCommanderDailyLimit, 10);
          await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}/collaborators`, {
            method: 'POST',
            body: JSON.stringify({ userId: uid, displayName, status: nextStatus, dailyRunLimit }),
          });
          close();
          openInviteCoCommanderModal();
        } catch (err) { showToast(err.message, 'error'); }
      };
    });
    modal.querySelectorAll('[data-col-del]').forEach((btn) => {
      btn.onclick = () => applyCollabUpdate(
        'DELETE',
        `collaborators?userId=${encodeURIComponent(btn.dataset.colDel)}`,
      ).catch((err) => showToast(err.message, 'error'));
    });
    $('#ci-save-relay', modal).onclick = async () => {
      try {
        const res = await apiJson('/api/collab/relay-config', {
          method: 'POST',
          body: JSON.stringify({
            relayBaseUrl: $('#ci-relay-url', modal).value.trim(),
            authToken: $('#ci-relay-tok', modal).value.trim(),
            enabled: $('#ci-relay-on', modal).checked,
          }),
        });
        showToast(res?.status?.enabled ? '已保存中继配置并启动长连接' : '已保存中继配置', 'ok');
      } catch (err) { showToast('保存失败：' + err.message, 'error'); }
    };
  }

  function openSharedRepoConfigModal(g, isRelayGroup, isKnownLocal, onSaved) {
    document.getElementById('collab-repo-modal')?.remove();
    const cur = g?.sharedRepo || {};
    const modal = document.createElement('div');
    modal.id = 'collab-repo-modal';
    modal.className = 'collab-memory-backdrop';
    const saveRepoConfig = async (payload) => {
      if (isRelayGroup) {
        await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(g.id)}/shared-repo`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      }
      if (isKnownLocal && studio.activeEngine) {
        await apiJson(`/api/collab/groups/${encodeURIComponent(g.id)}/shared-repo`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        }).catch((e) => { if (!isRelayGroup) throw e; });
      }
    };
    const quickCardBody = cur.remoteUrl
      ? `<div class="collab-repo-quick-url">
          <span title="仅本组成员可读写，无需密码">✅ 共享仓库已开启</span>
        </div>
        <div class="collab-gd-wf-actions">
          <button type="button" class="collab-btn sm" id="csr-copy-url">📋 复制链接</button>
          <button type="button" class="collab-btn sm danger" id="csr-unbind">🗑️ 关闭共享</button>
        </div>`
      : `<div class="collab-gd-wf-actions">
          <button type="button" class="collab-btn sm primary" id="csr-quick-create" title="一键创建并绑定云端仓库">🚀 创建共享仓库</button>
        </div>
        ${isRelayGroup ? '' : '<div class="collab-gd-wf-meta">需在云端协作组中开通；单机使用可在下方「高级」里手动填写仓库。</div>'}`;

    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true" style="max-width:520px;">
      <header class="cm-header">
        <div>
          <h2>☁️ 共享仓库</h2>
          <p class="cm-intro">组员一键克隆到本机协作开发，无需配置密码。</p>
        </div>
        <button type="button" class="collab-btn sm" id="csr-close">✕ 关闭</button>
      </header>
      <div class="cm-body" style="display:flex;flex-direction:column;gap:10px;">
        <div class="collab-repo-quick-card">
          <h4>✨ 托管仓库（推荐）</h4>
          <p>使用 AgentChat 账号鉴权；每人的改动先进个人分支，不会直接覆盖主分支。</p>
          ${quickCardBody}
        </div>
        <details class="collab-gd-fold" id="csr-adv-fold">
          <summary title="自定义外部 Git 仓库与分支规则">⚙️ 高级</summary>
          <div style="display:flex;flex-direction:column;gap:10px;padding-top:4px;">
            <div class="collab-field"><label for="csr-url" title="支持 HTTPS / SSH / git@；留空保存即解绑">仓库地址</label><input id="csr-url" type="text" placeholder="https://github.com/org/repo.git 或 git@github.com:org/repo.git" value="${esc(cur.remoteUrl || '')}"></div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              <div class="collab-field"><label for="csr-remote" title="Git remote 名称，一般不用改">远程名</label><input id="csr-remote" type="text" value="${esc(cur.remoteName || 'origin')}"></div>
              <div class="collab-field"><label for="csr-base">主分支</label><input id="csr-base" type="text" value="${esc(cur.baseBranch || 'main')}"></div>
            </div>
            <div class="collab-field"><label for="csr-prefix" title="每位成员的个人分支以此开头">分支前缀</label><input id="csr-prefix" type="text" value="${esc(cur.branchPrefix || 'collab/')}"></div>
            <div class="collab-field"><label for="csr-notes">备注</label><input id="csr-notes" type="text" placeholder="如：禁止直接推主干，各自在个人分支开发" value="${esc(cur.notes || '')}"></div>
            <div style="display:flex;justify-content:flex-end;">
              <button type="button" class="collab-btn sm primary" id="csr-save">保存</button>
            </div>
          </div>
        </details>
        <div id="csr-err" class="collab-modal-err" hidden></div>
      </div>
      <footer class="collab-modal-foot" style="padding:12px 18px;border-top:1px solid var(--airy-hairline);display:flex;justify-content:flex-end;gap:8px;">
        <button type="button" class="collab-btn" id="csr-cancel">关闭</button>
      </footer>
    </section>`;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    const errBox = $('#csr-err', modal);
    const showErr = (msg) => { errBox.textContent = msg; errBox.hidden = false; };
    $('#csr-close', modal).onclick = close;
    $('#csr-cancel', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };

    $('#csr-quick-create', modal)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      errBox.hidden = true;
      if (!isRelayGroup) {
        showErr('仅登录后创建的云端协作组支持一键云端建仓；请先登录并在协作组中启用云端中继，或展开下方高级选项绑定外部 Git 仓库。');
        return;
      }
      btn.disabled = true;
      btn.textContent = '正在创建共享仓库…';
      try {
        const created = await platformApiJson('/api/git/repos', {
          method: 'POST',
          body: JSON.stringify({ groupId: g.id, name: g.name || '' }),
        });
        const payload = {
          remoteUrl: created.remoteUrl,
          remoteName: created.remoteName || 'origin',
          baseBranch: created.baseBranch || 'main',
          branchPrefix: created.branchPrefix || 'collab/',
          notes: cur.notes || '',
        };
        await saveRepoConfig(payload);
        close();
        showToast(created.existed ? '已一键绑定协作组现有云端私有仓库' : '已一键创建并绑定 AgentChat 云端私有仓库！', 'ok', 4200);
        onSaved?.();
      } catch (err) {
        showErr(err.message);
        btn.disabled = false;
        btn.textContent = '🚀 创建共享仓库';
      }
    });

    $('#csr-copy-url', modal)?.addEventListener('click', async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(cur.remoteUrl || '');
          showToast('已复制共享仓库地址', 'ok');
          return;
        }
      } catch {}
      showToast('仓库地址：' + (cur.remoteUrl || ''), 'ok', 4000);
    });

    $('#csr-unbind', modal)?.addEventListener('click', async (e) => {
      if (!window.confirm('确认关闭共享仓库？（不会删除本机或云端已保存的代码）')) return;
      const btn = e.currentTarget;
      errBox.hidden = true;
      btn.disabled = true;
      btn.textContent = '关闭中…';
      try {
        await saveRepoConfig({
          remoteUrl: '',
          remoteName: cur.remoteName || 'origin',
          baseBranch: cur.baseBranch || 'main',
          branchPrefix: cur.branchPrefix || 'collab/',
          notes: '',
        });
        close();
        showToast('已关闭共享仓库', 'ok');
        onSaved?.();
      } catch (err) {
        showErr(err.message);
        btn.disabled = false;
        btn.textContent = '🗑️ 关闭共享';
      }
    });

    $('#csr-save', modal).onclick = async () => {
      const payload = {
        remoteUrl: $('#csr-url', modal).value.trim(),
        remoteName: $('#csr-remote', modal).value.trim() || 'origin',
        baseBranch: $('#csr-base', modal).value.trim() || 'main',
        branchPrefix: $('#csr-prefix', modal).value.trim() || 'collab/',
        notes: $('#csr-notes', modal).value.trim(),
      };
      const btn = $('#csr-save', modal);
      errBox.hidden = true;
      btn.disabled = true;
      btn.textContent = '保存中…';
      try {
        await saveRepoConfig(payload);
        close();
        showToast(payload.remoteUrl ? '已更新共享代码高级配置' : '已清除共享代码配置', 'ok');
        onSaved?.();
      } catch (err) {
        showErr(err.message);
        btn.disabled = false;
        btn.textContent = '保存高级配置';
      }
    };
  }

  function openCloneSharedRepoModal(g, isRelayGroup, { defaultCopyRoomId = '' } = {}) {
    document.getElementById('collab-clone-modal')?.remove();
    const sharedRepo = g?.sharedRepo || null;
    if (!sharedRepo?.remoteUrl) {
      showToast('组长尚未开启共享仓库', 'warn');
      return;
    }
    const localRooms = (studio.rooms || []).filter((r) => !r.isRemote);
    const inGroupLocal = localRooms.find((r) => r.groupId === g.id);
    const preferredCopyId = (defaultCopyRoomId && localRooms.some((r) => r.id === defaultCopyRoomId))
      ? defaultCopyRoomId
      : (inGroupLocal?.id || localRooms[0]?.id || '__template__');

    const copyOptsHtml = [
      ...localRooms.map((r) => `<option value="${esc(r.id)}">复制「${esc(r.name)}」的 AI 团队配置（${(r.members || []).length} 名成员）</option>`),
      '<option value="__template__">使用系统默认 AI 团队模板</option>',
    ].join('');

    const modal = document.createElement('div');
    modal.id = 'collab-clone-modal';
    modal.className = 'collab-memory-backdrop';
    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true" style="max-width:520px;">
      <header class="cm-header">
        <div>
          <h2>📥 一键下载共享项目到我电脑</h2>
          <p class="cm-intro">自动下载最新代码、免输密码认证，并顺手把你配好的 AI 团队带过来直接开工。</p>
        </div>
        <button type="button" class="collab-btn sm" id="ccl-close">✕ 关闭</button>
      </header>
      <div class="cm-body" style="display:flex;flex-direction:column;gap:12px;">
        <div class="collab-field">
          <label for="ccl-dir">1. 下载到电脑哪个文件夹（留空将自动放到默认目录）</label>
          <div style="display:flex;gap:8px;align-items:center;">
            <input id="ccl-dir" type="text" placeholder="正在推荐默认文件夹…" style="flex:1;min-width:0;">
            ${window.AgentChatDesktop?.chooseCollabWorkspace ? '<button type="button" class="collab-btn sm" id="ccl-pick-dir">选择文件夹</button>' : ''}
          </div>
          <div class="collab-gd-wf-meta">💡 若选中的文件夹里已有别的项目，会自动新建一个干净子文件夹，<b>绝不覆盖你原有文件</b>。</div>
        </div>
        <div class="collab-field">
          <label for="ccl-mode">2. 下载完成后</label>
          <select id="ccl-mode">
            <option value="new-room">新建一条专属工作流并直接打开（推荐）</option>
            <option value="clone-only">只下载项目文件夹，我自己再安排</option>
          </select>
        </div>
        <div id="ccl-new-room-opts" style="display:flex;flex-direction:column;gap:10px;padding:10px 12px;border-radius:10px;background:rgba(148,163,184,0.08);border:1px solid var(--airy-hairline);">
          <div class="collab-field">
            <label for="ccl-name">工作流名称</label>
            <input id="ccl-name" type="text" value="共享项目协作流" placeholder="例如：AgentChat UI 协作">
          </div>
          <div class="collab-field">
            <label for="ccl-copy-from">沿用哪套 AI 团队配置（省去重新挑模型）</label>
            <select id="ccl-copy-from">${copyOptsHtml}</select>
          </div>
        </div>
        <div id="ccl-err" class="collab-modal-err" hidden></div>
      </div>
      <footer class="collab-modal-foot" style="padding:12px 18px;border-top:1px solid var(--airy-hairline);display:flex;justify-content:flex-end;gap:8px;">
        <button type="button" class="collab-btn" id="ccl-cancel">取消</button>
        <button type="button" class="collab-btn primary" id="ccl-submit">🚀 一键下载并开始干活</button>
      </footer>
    </section>`;
    document.body.appendChild(modal);

    const close = () => modal.remove();
    $('#ccl-close', modal).onclick = close;
    $('#ccl-cancel', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };

    const dirInput = $('#ccl-dir', modal);
    const modeSel = $('#ccl-mode', modal);
    const newRoomOpts = $('#ccl-new-room-opts', modal);
    const nameInput = $('#ccl-name', modal);
    const copySel = $('#ccl-copy-from', modal);
    const errBox = $('#ccl-err', modal);
    const submitBtn = $('#ccl-submit', modal);
    copySel.value = preferredCopyId;

    let dirEdited = false;
    let nameEdited = false;
    dirInput.addEventListener('input', () => { dirEdited = true; });
    nameInput.addEventListener('input', () => { nameEdited = true; });
    modeSel.addEventListener('change', () => {
      const showNew = modeSel.value === 'new-room';
      newRoomOpts.style.display = showNew ? 'flex' : 'none';
      submitBtn.textContent = showNew ? '🚀 一键下载并开始干活' : '📥 一键下载文件夹';
    });

    const pickBtn = $('#ccl-pick-dir', modal);
    if (pickBtn) {
      pickBtn.onclick = async () => {
        dirEdited = true;
        await chooseWorkspaceFor(dirInput);
      };
    }

    apiJson(`/api/collab/shared-repo/default-dir?remoteUrl=${encodeURIComponent(sharedRepo.remoteUrl)}`)
      .then((info) => {
        if (!modal.isConnected) return;
        if (!dirEdited && info?.suggestedDir) {
          dirInput.value = info.suggestedDir;
        }
        if (!nameEdited && info?.slug) {
          nameInput.value = `${info.slug} 协作流`;
        }
      })
      .catch(() => {
        if (modal.isConnected && !dirEdited) dirInput.placeholder = '留空将自动保存到默认项目目录';
      });

    submitBtn.onclick = async () => {
      errBox.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '⏳ 正在下载项目代码…';
      try {
        const mode = modeSel.value || 'new-room';
        const res = await apiJson('/api/collab/shared-repo/clone', {
          method: 'POST',
          body: JSON.stringify({
            groupId: g.id,
            remoteUrl: sharedRepo.remoteUrl,
            remoteName: sharedRepo.remoteName || 'origin',
            baseBranch: sharedRepo.baseBranch || 'main',
            branchPrefix: sharedRepo.branchPrefix || 'collab/',
            targetDir: dirInput.value.trim(),
            roomMode: mode,
            roomName: nameInput.value.trim(),
            copyFromRoomId: copySel.value,
          }),
        });

        if (res?.room) {
          studio.rooms.unshift(res.room);
          if (g.id && isRelayGroup) {
            await ensureHostRelayAutoConfigured(res.room.id).catch(() => {});
            await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(g.id)}/workflows`, {
              method: 'POST',
              body: JSON.stringify({ roomId: res.room.id, label: res.room.name }),
            }).catch(() => {});
            await loadRelayAndSocialMeta().catch(() => {});
          } else if (g.id) {
            const gRes = await apiJson('/api/collab/groups').catch(() => null);
            if (gRes?.groups) studio.groups = gRes.groups;
          }
          studio.groupGitStatusCache.delete(g.id);
          close();
          showToast(res.summary || '已下载最新代码并建好协作流！', 'ok', 4500);
          await selectRoom(res.room.id);
          return;
        }

        studio.groupGitStatusCache.delete(g.id);
        close();
        showToast(`${res?.summary || '下载完成'}（${res?.destDir || ''}）`, 'ok', 4500);
        openGroupDashboard(g.id, { silent: false });
      } catch (err) {
        errBox.textContent = err.message || '下载项目失败';
        errBox.hidden = false;
        submitBtn.disabled = false;
        submitBtn.textContent = modeSel.value === 'new-room' ? '🚀 一键下载并开始干活' : '📥 一键下载文件夹';
      }
    };
  }

  function openGroupFileUploadModal(g, isRelayGroup, onUploaded) {
    document.getElementById('collab-upload-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'collab-upload-modal';
    modal.className = 'collab-memory-backdrop';
    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true" style="max-width:500px;">
      <header class="cm-header">
        <div>
          <h2>⬆️ 上传文件到协作组共享文件夹</h2>
          <p class="cm-intro">单文件上限 20MB，上传后双方离线/手机端均可下载或一键拉入各自 <code>.collab-shared/</code> 目录（自动拦截 <code>.env</code> / 密钥文件）。</p>
        </div>
        <button type="button" class="collab-btn sm" id="cgu-close">✕ 关闭</button>
      </header>
      <div class="cm-body" style="display:flex;flex-direction:column;gap:10px;">
        <div class="collab-field"><label for="cgu-file">选择文件（≤ 20MB）</label><input id="cgu-file" type="file"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="collab-field"><label for="cgu-folder">目录分类（可选）</label><input id="cgu-folder" type="text" placeholder="如：specs / testpack / 留空根目录"></div>
          <div class="collab-field"><label for="cgu-kind">类型</label><select id="cgu-kind"><option value="bundle">共享文件包 (bundle)</option><option value="doc">契约 / 文档 (doc)</option><option value="patch">补丁 (patch)</option><option value="deliverable">交付产物 (deliverable)</option></select></div>
        </div>
        <div class="collab-field"><label for="cgu-summary">说明（可选）</label><input id="cgu-summary" type="text" placeholder="例如：克劳德 B 侧高难测评题包 v2"></div>
        <div id="cgu-err" class="collab-modal-err" hidden></div>
      </div>
      <footer class="collab-modal-foot" style="padding:12px 18px;border-top:1px solid var(--airy-hairline);display:flex;justify-content:flex-end;gap:8px;">
        <button type="button" class="collab-btn" id="cgu-cancel">取消</button>
        <button type="button" class="collab-btn primary" id="cgu-send">开始上传</button>
      </footer>
    </section>`;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    $('#cgu-close', modal).onclick = close;
    $('#cgu-cancel', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    $('#cgu-send', modal).onclick = async () => {
      const file = $('#cgu-file', modal)?.files?.[0];
      const errBox = $('#cgu-err', modal);
      errBox.hidden = true;
      if (!file) { errBox.textContent = '请先选择要上传的文件'; errBox.hidden = false; return; }
      if (file.size > 20 * 1024 * 1024) {
        errBox.textContent = '单文件超过 20MB 直接上传上限；更大文件请使用「分享本机工作区文件」按需流式共享';
        errBox.hidden = false;
        return;
      }
      const folder = $('#cgu-folder', modal).value.trim();
      const kind = $('#cgu-kind', modal).value || 'bundle';
      const summary = $('#cgu-summary', modal).value.trim();
      const btn = $('#cgu-send', modal);
      btn.disabled = true;
      btn.textContent = '上传中…';
      try {
        const headers = {
          'content-type': file.type || 'application/octet-stream',
          'x-artifact-name': encodeURIComponent(file.name),
          'x-artifact-folder': encodeURIComponent(folder),
          'x-artifact-kind': kind,
          'x-artifact-summary': encodeURIComponent(summary),
        };
        const subUrl = `/groups/${encodeURIComponent(g.id)}/artifacts/upload`;
        let resp;
        if (isRelayGroup) {
          resp = await platformFetch(`/api/collab-relay${subUrl}`, { method: 'POST', headers, body: file, signal: AbortSignal.timeout(45000) });
        } else {
          resp = (await collabFetch(`/api/collab${subUrl}`, { method: 'POST', headers, body: file, signal: AbortSignal.timeout(45000) })).resp;
        }
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data.ok === false) throw new Error(data.error || `HTTP ${resp.status}`);
        close();
        showToast(`已上传「${file.name}」到协作组共享文件夹`, 'ok');
        onUploaded?.();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
        btn.disabled = false;
        btn.textContent = '开始上传';
      }
    };
  }

  function openWorkspacePublishModal(g, localGroupWfs, onPublished) {
    document.getElementById('collab-wspub-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'collab-wspub-modal';
    modal.className = 'collab-memory-backdrop';
    const wfOpts = localGroupWfs.map((w) => `<option value="${esc(w.roomId)}">${esc(w.label)}</option>`).join('');
    modal.innerHTML = `<section class="collab-memory-panel" role="dialog" aria-modal="true" style="max-width:520px;">
      <header class="cm-header">
        <div>
          <h2>📂 分享本机工作区文件 / 补丁（≤100MB 按需流式）</h2>
          <p class="cm-intro">不占用云端磁盘，大文件保留在你电脑本地，队友点击下载或拉入工作区时实时流式透传。</p>
        </div>
        <button type="button" class="collab-btn sm" id="cwp-close">✕ 关闭</button>
      </header>
      <div class="cm-body" style="display:flex;flex-direction:column;gap:10px;">
        <div class="collab-field"><label for="cwp-room">来源工作流</label><select id="cwp-room">${wfOpts}</select></div>
        <div class="collab-field"><label for="cwp-mode">分享方式</label><select id="cwp-mode"><option value="path">指定工作区文件相对路径</option><option value="patch">打包当前 Git 增量补丁 (.patch)</option><option value="deliverable">发布当前最终交付成果</option></select></div>
        <div class="collab-field" id="cwp-path-row"><label for="cwp-relpath">工作区相对路径</label><input id="cwp-relpath" type="text" placeholder="如：dist/bundle.zip 或 docs/spec.md"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="collab-field"><label for="cwp-folder">共享目录名（可选）</label><input id="cwp-folder" type="text" placeholder="如：specs / patches"></div>
          <div class="collab-field"><label for="cwp-summary">说明（可选）</label><input id="cwp-summary" type="text" placeholder="简短说明用途"></div>
        </div>
        <div id="cwp-err" class="collab-modal-err" hidden></div>
      </div>
      <footer class="collab-modal-foot" style="padding:12px 18px;border-top:1px solid var(--airy-hairline);display:flex;justify-content:flex-end;gap:8px;">
        <button type="button" class="collab-btn" id="cwp-cancel">取消</button>
        <button type="button" class="collab-btn primary" id="cwp-submit">发布卡片</button>
      </footer>
    </section>`;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    $('#cwp-close', modal).onclick = close;
    $('#cwp-cancel', modal).onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    const modeSel = $('#cwp-mode', modal);
    const pathRow = $('#cwp-path-row', modal);
    modeSel.onchange = () => { pathRow.hidden = modeSel.value !== 'path'; };
    $('#cwp-submit', modal).onclick = async () => {
      const roomId = $('#cwp-room', modal).value;
      const mode = modeSel.value;
      const relPath = $('#cwp-relpath', modal).value.trim();
      const folder = $('#cwp-folder', modal).value.trim();
      const summary = $('#cwp-summary', modal).value.trim();
      const errBox = $('#cwp-err', modal);
      errBox.hidden = true;
      if (mode === 'path' && !relPath) {
        errBox.textContent = '请输入工作区内的文件相对路径';
        errBox.hidden = false;
        return;
      }
      const btn = $('#cwp-submit', modal);
      btn.disabled = true;
      btn.textContent = '发布中…';
      try {
        await apiJson(`/api/collab/rooms/${encodeURIComponent(roomId)}/publish-artifact`, {
          method: 'POST',
          body: JSON.stringify({
            kind: mode === 'deliverable' ? 'deliverable' : (mode === 'patch' ? 'patch' : 'bundle'),
            relPath: mode === 'path' ? relPath : '',
            folder,
            summary,
            groupId: g.id,
          }),
        });
        close();
        showToast('已发布工作区共享文件卡片（点击下载/拉入时按需流式传）', 'ok');
        onPublished?.();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
        btn.disabled = false;
        btn.textContent = '发布卡片';
      }
    };
  }

  const DISCUSSION_STATUS_LABELS = {
    open: '研讨中',
    active: '研讨中',
    planned: '分工待派发',
    dispatched: '已派发执行',
  };

  function makeGroupApiCaller(groupId, isRelayGroup) {
    return (sub, opts) => (
      isRelayGroup
        ? platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(groupId)}${sub}`, opts)
        : apiJson(`/api/collab/groups/${encodeURIComponent(groupId)}${sub}`, opts)
    );
  }

  function upsertGroupDiscussionInCache(groupId, cleanSession) {
    if (!groupId || !cleanSession?.id) return;
    const patchList = (list) => {
      const arr = Array.isArray(list) ? list.filter((x) => x && x.id !== cleanSession.id) : [];
      arr.push(cleanSession);
      return arr.slice(-12);
    };
    if (studio.activeGroup?.id === groupId) {
      studio.activeGroup.discussionSessions = patchList(studio.activeGroup.discussionSessions);
    }
    const cached = studio.groupCache.get(groupId);
    if (cached) cached.discussionSessions = patchList(cached.discussionSessions);
    for (const arr of [studio.groups, studio.relayGroups]) {
      const item = (arr || []).find((x) => x && x.id === groupId);
      if (item) item.discussionSessions = patchList(item.discussionSessions);
    }
  }

  async function openGroupDashboard(groupId, { silent = false } = {}) {
    const seq = silent ? studio.switchSeq : ++studio.switchSeq;
    const hasLocal = Boolean(studio.activeEngine);
    const isKnownRelay = (studio.relayGroups || []).some((x) => x.id === groupId);
    const isKnownLocal = (studio.groups || []).some((x) => x.id === groupId);

    const paintDashboard = (g, isRelayGroup, { preserveDraft = false } = {}) => {
      const dash = $('#collab-group-dashboard');
      if (!dash || studio.viewMode !== 'group-dashboard') return;

      studio.dashFoldState ||= new Map();
      const sameDash = preserveDraft && dash.dataset.groupId === g.id;
      if (sameDash) {
        dash.querySelectorAll('details[data-fold-key]').forEach((el) => {
          studio.dashFoldState.set(`${g.id}:${el.dataset.foldKey}`, Boolean(el.open));
        });
      }
      const isFoldOpen = (key, defaultOpen = false) => (
        studio.dashFoldState.has(`${g.id}:${key}`)
          ? Boolean(studio.dashFoldState.get(`${g.id}:${key}`))
          : defaultOpen
      );
      const prevGoalVal = sameDash ? ($('#gd-sync-goal', dash)?.value || '') : '';
      const prevGoalFocused = sameDash && document.activeElement?.id === 'gd-sync-goal';
      const prevSelStart = prevGoalFocused ? document.activeElement.selectionStart : null;
      const prevSelEnd = prevGoalFocused ? document.activeElement.selectionEnd : null;
      const prevWfA = sameDash ? ($('#gd-wf-a', dash)?.value || '') : '';
      const prevWfB = sameDash ? ($('#gd-wf-b', dash)?.value || '') : '';
      dash.dataset.groupId = g.id;

      const localIds = new Set((studio.rooms || []).map((r) => r.id));
      const wfs = g.workflows || [];
      const localGroupWfs = wfs.filter((wf) => Boolean(wf.isLocal || localIds.has(wf.roomId)));
      const latestSync = (g.leadSyncSessions || [])[(g.leadSyncSessions || []).length - 1] || null;
      const latestContract = (g.contracts || [])[(g.contracts || []).length - 1] || null;
      const pm = g.postWorkMerge || null;
      const pmActive = Boolean(pm && pm.status && pm.status !== 'idle');
      const pmInProgress = pmActive && (pm.status === 'negotiating' || pm.status === 'merging');
      const isGroupOwner = Boolean(g.isOwner) || (!isRelayGroup && hasLocal);
      const viewerUid = String(g.viewerUserId || '');
      const blockedWfs = isGroupOwner ? (g.blockedWorkflows || []) : [];
      const blockedRoomIds = new Set(blockedWfs.map((w) => w?.roomId).filter(Boolean));
      const discSessions = Array.isArray(g.discussionSessions) ? g.discussionSessions : [];
      const isHost = Boolean(g.isOwner) || (!isRelayGroup && !(studio.currentRoom?.viewerRole === 'co-commander') && !(studio.currentRoom?.isRemote));
      const bothWorkflowsDone = wfs.length >= 2 && wfs.every((w) => w.running === false && w.completed !== false && w.status !== 'running');
      const contractApproved = latestContract?.status === 'approved';
      const syncStatusMap = {
        summarizing: '正在提取双方只读摘要',
        syncing: '双主控对表中',
        awaiting_approval: '待真人拍板',
        approved: '已批准并双线开工',
        error: '对表异常',
      };
      const effectiveSyncStatus = latestSync
        ? ((latestContract && latestContract.id === latestSync.contractId && latestContract.status === 'approved') ? 'approved' : latestSync.status)
        : '';
      const syncInProgress = effectiveSyncStatus === 'summarizing' || effectiveSyncStatus === 'syncing';
      const activeSyncRoomIds = new Set(syncInProgress ? (latestSync?.activeRoomIds || []) : []);
      const arts = g.sharedArtifacts || [];
      const sharedRepo = g.sharedRepo || null;
      const dashSig = [
        g.id,
        isRelayGroup ? 1 : 0,
        isGroupOwner ? 1 : 0,
        (g.members || []).map((m) => `${m.userId}:${m.displayName}:${m.role}`).join(','),
        wfs.map((w) => `${w.roomId}:${w.label}:${w.hostOnline ? 1 : 0}:${w.running ? 1 : 0}:${activeSyncRoomIds.has(w.roomId) ? 1 : 0}`).join(','),
        blockedWfs.map((w) => w.roomId).join(','),
        discSessions.map((d) => `${d.id}:${d.updatedAt || 0}:${d.status || ''}:${d.busy ? 1 : 0}:${(d.messages || []).length}:${(d.plan?.tasks || []).length}`).join(','),
        `${sharedRepo?.remoteUrl || ''}:${sharedRepo?.baseBranch || ''}:${sharedRepo?.branchPrefix || ''}:${sharedRepo?.notes || ''}`,
        `${latestSync?.id || ''}:${effectiveSyncStatus}:${latestSync?.stepIndex || 0}:${(latestSync?.rounds || []).length}:${latestSync?.error || ''}`,
        `${latestContract?.id || ''}:${latestContract?.status || ''}:${String(latestContract?.humanSummary || '').length}`,
        `${pm?.status || ''}:${pm?.revision || 0}:${postMergeRounds(pm)}:${pm?.applied ? 1 : 0}`,
        arts.map((a) => `${a.id}:${(a.annotations || []).length}`).join(','),
      ].join('|');
      const elapsedSec = syncInProgress && latestSync?.startedAt
        ? Math.max(1, Math.round((Date.now() - Number(latestSync.startedAt)) / 1000))
        : 0;
      if (preserveDraft && dash.dataset.renderSig === dashSig) {
        const elapEl = $('.collab-sync-elapsed', dash);
        if (elapEl) elapEl.textContent = `已耗时 ${elapsedSec}s`;
        if (studio.leadSyncPollTimer) {
          clearTimeout(studio.leadSyncPollTimer);
          studio.leadSyncPollTimer = 0;
        }
        if ((syncInProgress || pmInProgress) && studio.open && !document.hidden && studio.viewMode === 'group-dashboard' && studio.activeGroup?.id === g.id) {
          studio.leadSyncPollTimer = setTimeout(() => {
            studio.leadSyncPollTimer = 0;
            if (studio.open && !document.hidden && studio.viewMode === 'group-dashboard' && studio.activeGroup?.id === g.id) {
              openGroupDashboard(g.id, { silent: true });
            }
          }, 3000);
        }
        return;
      }
      dash.dataset.renderSig = dashSig;
      const pmHtml = pmActive ? renderPostWorkMergeCard(pm, { isHost, isRelayGroup }) : '';
      const pmStartHtml = (isHost && contractApproved && bothWorkflowsDone && (!pm || pm.status === 'idle'))
        ? '<div class="collab-gd-sync-form"><button type="button" class="collab-btn sm primary" id="gd-start-post-merge">🚀 发起战后合拢</button></div>'
        : '';
      const wfCards = wfs.length
        ? wfs.map((wf) => {
            const isLocalWf = Boolean(wf.isLocal || localIds.has(wf.roomId));
            const isSyncingWf = activeSyncRoomIds.has(wf.roomId);
            const wfStatusTxt = wf.running
              ? '⚡ 运行中'
              : (isSyncingWf ? '⚡ 正在双主控对表中…' : (wf.hostOnline ? '空闲就绪' : '执行机离线'));
            return `
            <div class="collab-gd-wf-card ${wf.hostOnline ? '' : 'is-offline'}">
              <div class="collab-gd-wf-head">
                <span><span class="collab-online-dot ${wf.hostOnline ? 'on' : 'off'}"></span><b>${esc(wf.label)}</b></span>
                <span class="collab-gd-badge">${isLocalWf ? '本机' : '好友机'} · ${esc(wf.hostName || wf.hostUserId || '机主')}</span>
              </div>
              <div class="collab-gd-wf-meta">${wf.workspaceDirName ? `📁 ${esc(wf.workspaceDirName)} · ` : ''}${isSyncingWf ? `<b style="color:var(--airy-accent, #4f6ef7);">${wfStatusTxt}</b>` : esc(wfStatusTxt)}${wf.hasActiveContract ? ' · 📜 已绑定契约' : ''}</div>
              <div class="collab-gd-wf-actions">
                <button type="button" class="collab-btn sm primary" data-gd-open-wf="${esc(wf.roomId)}" data-gd-open-local="${isLocalWf ? '1' : '0'}">进入工作流</button>
                ${isLocalWf ? `<button type="button" class="collab-btn sm danger" data-gd-del-wf="${esc(wf.roomId)}" data-gd-wf-label="${esc(wf.label)}" title="仅删除工作流记录，不删本地项目文件夹">🗑️ 删除</button>` : ''}
                ${isGroupOwner ? `<button type="button" class="collab-btn sm" data-gd-block-wf="${esc(wf.roomId)}" data-gd-wf-label="${esc(wf.label)}" title="屏蔽后不再显示在看板、侧栏和共享代码状态中，可随时恢复">🚫 屏蔽</button>` : ''}
              </div>
            </div>
          `;
          }).join('')
        : '<div class="collab-gd-empty">暂无工作流，新建两条隔离工作流后即可开启双主控对表。</div>';
      const blockedWfsHtml = (isGroupOwner && blockedWfs.length)
        ? `<details class="collab-gd-fold" data-fold-key="blocked-wfs" ${isFoldOpen('blocked-wfs', false) ? 'open' : ''} style="margin-top:10px;">
            <summary>🚫 已屏蔽的工作流（${blockedWfs.length} 条，仅组长可见）</summary>
            <div class="collab-gd-wf-grid" style="margin-top:8px;">
              ${blockedWfs.map((bw) => `
                <div class="collab-gd-wf-card is-offline">
                  <div class="collab-gd-wf-head">
                    <b>${esc(bw.label || bw.roomId)}</b>
                    <span class="collab-gd-badge">${esc(bw.hostName || bw.hostUserId || '机主')}</span>
                  </div>
                  <div class="collab-gd-wf-meta">${bw.workspaceDirName ? `📁 ${esc(bw.workspaceDirName)} · ` : ''}已屏蔽（仅隐藏展示与访问入口，不删对方文件）</div>
                  <div class="collab-gd-wf-actions">
                    <button type="button" class="collab-btn sm primary" data-gd-unblock-wf="${esc(bw.roomId)}" data-gd-wf-label="${esc(bw.label || '')}">↩️ 恢复显示</button>
                    <button type="button" class="collab-btn sm danger" data-gd-detach-wf="${esc(bw.roomId)}" data-gd-wf-label="${esc(bw.label || '')}">🗑️ 移出协作组</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </details>`
        : '';

      const wfOpts = wfs.map((wf) => `<option value="${esc(wf.id || wf.roomId)}">${esc(wf.label)}（${esc(wf.hostName || '机主')}）</option>`).join('');
      const syncStepNames = ['1. 拉取摘要', '2. 第1轮并行提案', '3. 第2轮交叉核对', '4. 收敛契约'];
      const curStepIdx = Number(latestSync?.stepIndex) || (effectiveSyncStatus === 'summarizing' ? 1 : 2);
      const syncStepsHtml = syncInProgress
        ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;align-items:center;">${syncStepNames.map((label, i) => {
            const idx = i + 1;
            const style = idx < curStepIdx
              ? 'background:rgba(16,185,129,.12);color:#047857;border:1px solid rgba(16,185,129,.35);'
              : (idx === curStepIdx
                ? 'background:rgba(79,110,247,.14);color:var(--airy-accent,#4f6ef7);border:1px solid rgba(79,110,247,.45);font-weight:600;'
                : 'background:rgba(148,163,184,.08);color:var(--airy-ink-muted);border:1px solid rgba(148,163,184,.2);');
            return `<span style="font-size:11.5px;padding:3px 8px;border-radius:999px;${style}">${idx < curStepIdx ? '✓ ' : (idx === curStepIdx ? '⚡ ' : '')}${esc(label)}</span>`;
          }).join('')}<span class="collab-sync-elapsed" style="font-size:11.5px;color:var(--airy-ink-muted);">已耗时 ${elapsedSec}s</span></div>
          <div style="margin-top:6px;font-size:12px;color:var(--airy-ink-muted);">⏳ ${esc(latestSync?.stepLabel || '两位主控正在隔空对齐边界（深度思考模型每轮约需 30~120 秒），页面每 3 秒自动刷新进度…')}</div>`
        : '';
      const syncGoalRaw = String(latestSync?.goal || '').trim();
      const syncGoalShort = syncGoalRaw.length > 48 ? `${syncGoalRaw.slice(0, 48)}…` : syncGoalRaw;
      const syncRounds = latestSync?.rounds || [];
      const syncRoundsKb = Math.max(1, Math.round(syncRounds.reduce((acc, rd) => acc + String(rd?.leadA || '').length + String(rd?.leadB || '').length, 0) / 1024));
      const syncRoundsHtml = syncRounds.length
        ? `<details class="collab-gd-fold" data-fold-key="sync-rounds" ${isFoldOpen('sync-rounds', false) ? 'open' : ''}>
            <summary>💬 双主控协商过程（共 ${syncRounds.length} 轮 · 约 ${syncRoundsKb} KB，默认折叠 · 点此展开）</summary>
            ${syncRounds.map((rd) => `
              <details class="collab-gd-round" data-fold-key="sync-round-${esc(rd.round)}" ${isFoldOpen(`sync-round-${rd.round}`, false) ? 'open' : ''}>
                <summary>${esc(rd.label)}</summary>
                <div class="collab-gd-round-cols">
                  <div><b>主控 A 意见</b><div class="collab-gd-md">${renderSimpleMarkdown(rd.leadA)}</div></div>
                  <div><b>主控 B 意见</b><div class="collab-gd-md">${renderSimpleMarkdown(rd.leadB)}</div></div>
                </div>
              </details>
            `).join('')}
          </details>`
        : '';
      const syncHtml = latestSync
        ? `<div class="collab-gd-sync-box">
            <div class="collab-gd-sync-status" title="${esc(syncGoalRaw)}">最近对表：<b>${esc(syncGoalShort)}</b> · 状态：${esc(syncStatusMap[effectiveSyncStatus] || effectiveSyncStatus)}</div>
            ${effectiveSyncStatus === 'error' && latestSync.error ? `<div style="margin-top:6px;font-size:12px;color:#b42318;">❌ 原因：${esc(latestSync.error)}</div>` : ''}
            ${syncStepsHtml}
            ${syncRoundsHtml}
          </div>`
        : '';

      const contractDigest = latestContract ? summarizeContractForHuman(latestContract) : null;
      const contractHtml = latestContract
        ? (() => {
            const fullChars = contractDigest?.fullChars || String(latestContract.fullText || '').length;
            const fullKb = (Math.max(1, Math.round(fullChars / 100)) / 10).toFixed(1);
            const digestListHtml = contractDigest?.bullets?.length
              ? `<ul class="collab-gd-digest">${contractDigest.bullets.map((b) => `<li class="collab-gd-digest-item"><b>${esc(b.label)}：</b><span>${esc(b.text)}</span></li>`).join('')}</ul>`
              : `<div class="collab-gd-wf-meta">${esc(contractDigest?.summaryText || '')}</div>`;
            const fullFoldHtml = `<details class="collab-gd-fold" data-fold-key="contract-full" ${isFoldOpen('contract-full', false) ? 'open' : ''}>
              <summary>📄 展开完整技术协议原文（供 Agent 执行参考 · ${fullChars} 字）</summary>
              <div class="collab-gd-md">${renderSimpleMarkdown(latestContract.fullText)}</div>
            </details>`;
            const isApproved = latestContract.status === 'approved';
            const bodyHtml = isApproved
              ? `<div class="collab-gd-wf-meta" title="${esc(contractDigest?.summaryText || '')}">${esc(extractReadableDigest(contractDigest?.summaryText || '', { maxItems: 2, maxChars: 96 }) || '已按双线接口契约协同推进')}</div>
                 <details class="collab-gd-fold" data-fold-key="contract-approved" ${isFoldOpen('contract-approved', false) ? 'open' : ''}>
                   <summary>📋 查看分工摘要与完整技术协议（${fullChars} 字 · 默认折叠）</summary>
                   ${digestListHtml}
                   ${fullFoldHtml}
                 </details>`
              : `${digestListHtml}
                 ${fullFoldHtml}
                 ${latestContract.status === 'awaiting_approval' ? `<div style="margin-top:8px;"><button type="button" class="collab-btn sm primary" id="gd-approve-contract" data-cid="${esc(latestContract.id)}">✅ 同意按契约双线开工</button></div>` : ''}`;
            return `<div class="collab-gd-contract-card">
              <div class="collab-gd-wf-head">
                <span><b>📜 ${esc(latestContract.title)}</b> <span class="collab-gd-badge">全文 ${fullKb} KB</span></span>
                <span class="collab-memory-state ${isApproved ? 'is-confirmed' : 'is-proposed'}">${isApproved ? '已批准开工' : '待真人拍板'}</span>
              </div>
              ${bodyHtml}
            </div>`;
          })()
        : '';

      const renderGitStatusCards = (items) => {
        if (!Array.isArray(items) || !items.length) {
          return '<div class="collab-gd-empty">正在检查各工作流的项目代码状态…</div>';
        }
        return items.map((it) => {
          const isLocalWf = localIds.has(it.roomId);
          const canOperate = isLocalWf || (viewerUid && String(it.hostUserId) === viewerUid);
          const blockBtnHtml = (isGroupOwner && !canOperate)
            ? `<div class="collab-gd-wf-actions"><button type="button" class="collab-btn sm" data-gd-block-wf="${esc(it.roomId)}" data-gd-wf-label="${esc(it.label || it.roomId)}" title="屏蔽后不再显示在看板、侧栏和代码状态列表中，不影响对方本机文件">🚫 屏蔽此工作流</button></div>`
            : '';
          const st = it.status;
          if (!it.hostOnline && !isLocalWf) {
            return `<div class="collab-gd-git-card is-offline">
              <div class="collab-gd-wf-head"><b>${esc(it.label || it.roomId)}</b><span class="collab-gd-badge">⚪ 队友离线</span></div>
              <div class="collab-gd-wf-meta">所属人：${esc(it.hostName || it.hostUserId || '队友')}</div>
              ${blockBtnHtml}
            </div>`;
          }
          if (!st || !st.isGitRepo || (sharedRepo?.remoteUrl && !st.remoteMatched)) {
            const detailHint = st?.reason || (st?.remoteUrl ? `当前绑定其他仓库：${st.remoteUrl}` : '当前是一般本地目录');
            const bindBtnHtml = (!st || !st.isGitRepo)
              ? `<button type="button" class="collab-btn sm" data-git-op="init-and-bind" data-git-room="${esc(it.roomId)}" title="保留现有文件，把当前目录关联到共享仓库">⚡ 关联当前目录</button>`
              : `<button type="button" class="collab-btn sm" data-git-op="bind-remote" data-git-room="${esc(it.roomId)}" title="保留现有文件，把当前目录改为关联共享仓库">🔗 改为关联共享仓库</button>`;
            const mainActionsHtml = isGroupOwner
              ? `<div class="collab-gd-wf-actions">
                  <button type="button" class="collab-btn sm primary" data-git-op="share-folder" data-git-room="${esc(it.roomId)}" title="把本机这个目录作为共享仓库的初始内容推送上去">⬆️ 推送此目录</button>
                  <button type="button" class="collab-btn sm" data-git-clone-from="${esc(it.roomId)}" title="克隆到新的空目录，不影响当前目录">📥 克隆到新目录</button>
                </div>`
              : `<div class="collab-gd-wf-actions">
                  <button type="button" class="collab-btn sm primary" data-git-clone-from="${esc(it.roomId)}" title="克隆到新的空目录并自动建好工作流，不影响当前目录">📥 克隆到新目录</button>
                </div>`;
            return `<div class="collab-gd-git-card">
              <div class="collab-gd-wf-head"><b>${esc(it.label || it.roomId)}</b><span class="collab-gd-badge">${isLocalWf ? '我方电脑' : '好友电脑'}</span></div>
              <div class="collab-gd-wf-meta" title="${esc(detailHint)}">📁 当前目录未关联共享仓库</div>
              ${canOperate && sharedRepo?.remoteUrl
                ? `${mainActionsHtml}
                   <details class="collab-gd-git-more" data-fold-key="git-bind-${esc(it.roomId)}" ${isFoldOpen(`git-bind-${it.roomId}`, false) ? 'open' : ''}>
                     <summary>⚙️ 高级</summary>
                     <div class="collab-gd-wf-actions">${bindBtnHtml}</div>
                   </details>`
                : (canOperate
                  ? '<div class="collab-gd-wf-meta">请先在右上角开启共享仓库</div>'
                  : `<div class="collab-gd-wf-meta">对方尚未克隆共享仓库（请对方点「📥 克隆到本机」）</div>${blockBtnHtml}`)}
            </div>`;
          }
          const changesTxt = st.totalChanges > 0
            ? `✏️ 未提交 ${st.totalChanges}`
            : '✅ 无未提交改动';
          const syncBadge = (st.ahead || st.behind)
            ? `${st.ahead ? `⬆️ 待推送 ${st.ahead}` : ''}${st.ahead && st.behind ? ' · ' : ''}${st.behind ? `⬇️ 可拉取 ${st.behind}` : ''}`
            : '✅ 已同步';
          const isMainLine = Boolean(sharedRepo?.baseBranch && st.branch === sharedRepo.baseBranch);
          const branchBadge = st.branch
            ? (isMainLine ? '📌 主分支' : '📂 个人分支')
            : '📂 分支准备中';
          return `<div class="collab-gd-git-card">
            <div class="collab-gd-wf-head">
              <b>${esc(it.label || it.roomId)}</b>
              <span class="collab-gd-badge" title="实际 Git 分支：${esc(st.branch || (st.detached ? 'detached HEAD' : 'unborn'))}${st.headSha ? ` @ ${esc(st.headSha)}` : ''}">${esc(branchBadge)}</span>
            </div>
            <div class="collab-gd-git-badges">
              <span class="collab-gd-badge">${esc(changesTxt)}</span>
              <span class="collab-gd-badge">${esc(syncBadge)}</span>
            </div>
            ${canOperate ? `<div class="collab-gd-wf-actions">
              <button type="button" class="collab-btn sm" data-git-op="pull" data-git-room="${esc(it.roomId)}" title="把共享仓库的最新提交同步到本机">⬇️ 拉取更新</button>
              <button type="button" class="collab-btn sm primary" data-git-op="commit-and-push" data-git-room="${esc(it.roomId)}" title="提交本机改动并推送到你的个人分支，互不覆盖">⬆️ 提交并同步</button>
            </div>
            <details class="collab-gd-git-more" data-fold-key="git-more-${esc(it.roomId)}" ${isFoldOpen(`git-more-${it.roomId}`, false) ? 'open' : ''}>
              <summary>⚙️ 高级</summary>
              <div class="collab-gd-wf-actions">
                <button type="button" class="collab-btn sm" data-git-op="checkout-branch" data-git-room="${esc(it.roomId)}">🌿 切分支</button>
                <button type="button" class="collab-btn sm" data-git-op="fetch" data-git-room="${esc(it.roomId)}" title="git fetch">🔍 检查更新</button>
                <button type="button" class="collab-btn sm" data-git-op="commit" data-git-room="${esc(it.roomId)}" title="git commit">📝 仅提交</button>
                <button type="button" class="collab-btn sm" data-git-op="push" data-git-room="${esc(it.roomId)}" title="git push">⬆️ 仅推送</button>
              </div>
            </details>` : `<div class="collab-gd-wf-meta">只能由对方在其本机操作</div>${blockBtnHtml}`}
          </div>`;
        }).join('');
      };

      const gitHelpHtml = `<details class="collab-gd-fold collab-gd-help" data-fold-key="git-help" ${isFoldOpen('git-help', false) ? 'open' : ''}>
        <summary>❓ 使用说明</summary>
        <ul>
          <li><b>组长</b>：点右上角 <b>✨ 开启共享仓库</b>；项目已在某个工作流目录里的，点 <b>⬆️ 推送此目录</b> 发布给全组。</li>
          <li><b>组员 / 换新目录</b>：点 <b>📥 克隆到本机</b>，自动克隆到新目录并复制你的 AI 团队，无需填地址或密码。</li>
          <li><b>日常</b>：开工前 <b>⬇️ 拉取更新</b>，改完 <b>⬆️ 提交并同步</b>；每人在个人分支上改，互不覆盖。</li>
        </ul>
      </details>`;

      const repoSummaryHtml = sharedRepo?.remoteUrl
        ? `<div class="collab-gd-repo-box">
            <div class="collab-gd-repo-meta">
              <span title="仅本组成员可同步，无需密码；每人在个人分支上改，互不覆盖">✅ <b>共享仓库已开启</b></span>
            </div>
          </div>`
        : '<div class="collab-gd-empty">尚未开启共享仓库。组长在右上角开启后，组员可一键克隆到本机。</div>';

      const cachedGitItems = studio.groupGitStatusCache.get(g.id) || null;
      const artsHtml = arts.length
        ? arts.slice().reverse().map((a) => {
            const isCloudStored = a.storageMode === 'relay-stored';
            const canDelete = isGroupOwner || (viewerUid && String(a.hostUserId) === viewerUid);
            return `
            <div class="collab-gd-art-card">
              <div class="collab-gd-wf-head">
                <span style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <b>📦 ${esc(a.name)}</b>
                  ${a.folder ? `<span class="collab-gd-folder-tag">📁 ${esc(a.folder)}</span>` : ''}
                  <span class="collab-gd-storage-badge ${isCloudStored ? 'is-cloud' : 'is-stream'}">${isCloudStored ? '☁️ 云端共享 · 离线可下' : '💻 机主按需流式'}</span>
                </span>
                <span class="collab-gd-badge">${esc(a.kind)} · ${Math.max(1, Math.round((Number(a.size) || 0) / 1024))} KB · ${esc(String(a.sha256 || '').slice(0, 8))}</span>
              </div>
              <div class="collab-gd-wf-meta">来自「${esc(a.fromWorkflowLabel || '工作流')}」（${esc(a.hostName || a.hostUserId)}）${a.summary ? ' · ' + esc(a.summary) : ''}</div>
              ${(a.annotations || []).length ? `<div class="collab-gd-anns">${a.annotations.map((ann) => `<div class="collab-gd-ann">💬 <b>${esc(ann.displayName)}</b>：${esc(ann.comment)}</div>`).join('')}</div>` : ''}
              <div class="collab-gd-wf-actions">
                <button type="button" class="collab-btn sm" data-art-dl="${esc(a.id)}" data-room="${esc(a.fromRoomId || '')}">⬇️ ${isCloudStored ? '下载文件' : '按需下载'}</button>
                ${localGroupWfs.length ? `<button type="button" class="collab-btn sm primary" data-art-pull="${esc(a.id)}">📥 拉入工作区</button>` : ''}
                <button type="button" class="collab-btn sm" data-art-ann="${esc(a.id)}">💬 批注</button>
                ${a.fromRoomId ? `<button type="button" class="collab-btn sm danger" data-art-rw="${esc(a.id)}">↩️ 打回返工</button>` : ''}
                ${canDelete ? `<button type="button" class="collab-btn sm danger" data-art-del="${esc(a.id)}">🗑️ 删除</button>` : ''}
              </div>
            </div>
          `;
          }).join('')
        : '<div class="collab-gd-empty">共享文件夹暂无文件（支持直接上传 ≤20MB 共享包离线互取，或分享本机 ≤100MB 工作区文件按需流式传输）。</div>';

      const memChips = (g.members || []).length
        ? `<div class="collab-gd-members" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;align-items:center;"><span style="font-size:12px;color:var(--airy-ink-muted);">协作组成员（${g.members.length} 人）：</span>${g.members.map((m) => `<span class="collab-gd-badge">${esc(m.displayName || m.userId)}${m.role === 'commander' ? ' · 组长' : ' · 成员'}</span>`).join('')}</div>`
        : '';

      const discStatusMap = DISCUSSION_STATUS_LABELS;
      const discCardsHtml = discSessions.length
        ? discSessions.slice().reverse().map((ds) => {
            const parts = Array.isArray(ds.participants) ? ds.participants.filter((p) => p && p.enabled !== false) : [];
            const roleChips = parts.map((p) => {
              const isAdv = p.role === 'advisor';
              return `<span class="collab-gd-role-pill ${isAdv ? 'is-advisor' : 'is-executor'}">${isAdv ? '🧠 仅参谋' : '🛠️ 可执行'} · ${esc(p.label)}</span>`;
            }).join('');
            const launchedLinks = (ds.dispatched?.launched || []).map((l) => (
              `<button type="button" class="collab-btn sm" data-gd-open-wf="${esc(l.roomId)}" data-gd-open-local="${localIds.has(l.roomId) ? '1' : '0'}">🚀 切到 ${esc(l.label)}</button>`
            )).join('');
            const statusText = ds.busy
              ? `⏳ ${ds.busyLabel || '发言中…'}`
              : (discStatusMap[ds.status] || ds.status || '研讨中');
            return `
              <div class="collab-gd-disc-card">
                <div class="collab-gd-wf-head">
                  <b>💬 ${esc(ds.title || '多视角议事讨论室')}</b>
                  <span class="collab-gd-badge">${esc(statusText)}</span>
                </div>
                ${roleChips ? `<div class="collab-gd-role-row">${roleChips}</div>` : ''}
                <div class="collab-gd-wf-meta">
                  ${(ds.messages || []).length} 条发言 · ${(ds.sourceContext?.files || []).length} 份已挂源码 · ${(ds.plan?.tasks || []).length} 项分工任务
                </div>
                <div class="collab-gd-wf-actions">
                  <button type="button" class="collab-btn sm primary" data-gd-open-disc="${esc(ds.id)}">💬 进入全屏讨论室</button>
                  ${launchedLinks}
                </div>
              </div>
            `;
          }).join('')
        : `<div class="collab-gd-empty">尚无议事讨论室。拉入组内或好友的工作流主控 AI（可选仅参谋不接活 / 可执行），共享只读源码探讨目标后再定分工派活。<div style="margin-top:8px;"><button type="button" class="collab-btn sm primary" id="gd-new-discussion-empty">💬 开启首场议事讨论室</button></div></div>`;

      dash.innerHTML = `
        <div class="collab-gd-wrap">
          <nav class="collab-gd-nav" aria-label="总看板快捷导航">
            <span class="collab-gd-nav-label">快速直达：</span>
            <button type="button" class="collab-gd-nav-btn" data-gd-jump="wfs">🖥️ 工作流 (${wfs.length})</button>
            <button type="button" class="collab-gd-nav-btn" data-gd-jump="discussion">💬 议事讨论室 (${discSessions.length})</button>
            <button type="button" class="collab-gd-nav-btn" data-gd-jump="sync">🤝 对表与合拢</button>
            <button type="button" class="collab-gd-nav-btn" data-gd-jump="git">☁️ 共享代码</button>
            <button type="button" class="collab-gd-nav-btn" data-gd-jump="arts">📦 共享文件夹 (${arts.length})</button>
          </nav>
          <div class="collab-gd-section" id="gd-sec-wfs">
            <div class="collab-gd-sec-head">
              <h3>🖥️ 隔离工作流矩阵（${wfs.length} 条）</h3>
              <div class="collab-gd-sec-actions">
                ${hasLocal || isRelayGroup ? '<button type="button" class="collab-btn sm" id="gd-invite-friend">👥 邀请好友进组</button>' : ''}
                ${hasLocal ? '<button type="button" class="collab-btn sm primary" id="gd-new-wf">＋ 在本组新建工作流</button>' : ''}
              </div>
            </div>
            ${memChips}
            <div class="collab-gd-wf-grid">${wfCards}</div>
            ${blockedWfsHtml}
          </div>

          <div class="collab-gd-section" id="gd-sec-discussion">
            <div class="collab-gd-sec-head">
              <h3>💬 独立议事讨论室（${discSessions.length} 场 · 多视角镜像讨论与分工）</h3>
              <div class="collab-gd-sec-actions">
                ${wfs.length ? '<button type="button" class="collab-btn sm primary" id="gd-new-discussion">＋ 新建讨论室</button>' : ''}
              </div>
            </div>
            <div class="collab-gd-disc-list">${discCardsHtml}</div>
          </div>

          <div class="collab-gd-section" id="gd-sec-sync">
            <details class="collab-gd-fold" data-fold-key="legacy-sync" ${isFoldOpen('legacy-sync', Boolean(syncInProgress || pmActive || latestSync?.status === 'awaiting_approval')) ? 'open' : ''}>
              <summary style="cursor:pointer;font-weight:600;font-size:13.5px;">🤝 双主控战前对表室 &amp; 战后合拢（旧版快捷入口${pmActive ? ' · 合拢进行中/可查看' : ''}）</summary>
              <div style="margin-top:10px;">
                ${wfs.length >= 2 ? `
                  <div class="collab-gd-sync-form">
                    <select id="gd-wf-a">${wfOpts}</select>
                    <span>×</span>
                    <select id="gd-wf-b">${wfOpts}</select>
                    <input id="gd-sync-goal" type="text" placeholder="输入大项目总目标（如：实现前后端双线联调）">
                    <button type="button" class="collab-btn sm primary" id="gd-start-sync">🤝 发起双主控对表</button>
                  </div>
                ` : '<div class="collab-gd-empty">挂载至少 2 条独立工作流后，即可拉两位主控进对表室敲定《双线接口契约》。</div>'}
                ${syncHtml}
                ${contractHtml}${pmStartHtml}${pmHtml}
              </div>
            </details>
          </div>

          <div class="collab-gd-section" id="gd-sec-git">
            <div class="collab-gd-sec-head">
              <h3>☁️ 共享仓库</h3>
              <div class="collab-gd-sec-actions">
                ${sharedRepo?.remoteUrl && hasLocal ? '<button type="button" class="collab-btn sm primary" id="gd-git-clone">📥 克隆到本机</button>' : ''}
                <button type="button" class="collab-btn sm" id="gd-git-refresh">↻ 刷新</button>
                ${isGroupOwner ? `<button type="button" class="collab-btn sm${sharedRepo?.remoteUrl ? '' : ' primary'}" id="gd-git-config">${sharedRepo?.remoteUrl ? '⚙️ 设置' : '✨ 开启共享仓库'}</button>` : ''}
              </div>
            </div>
            ${gitHelpHtml}
            ${repoSummaryHtml}
            <div class="collab-gd-git-grid" id="gd-git-status-grid">${cachedGitItems ? renderGitStatusCards(cachedGitItems) : '<div class="collab-gd-empty">正在检查项目代码同步状态…</div>'}</div>
          </div>

          <div class="collab-gd-section" id="gd-sec-arts">
            <div class="collab-gd-sec-head">
              <h3>📦 共享文件夹 / 公共产物区（${arts.length} 份）</h3>
              <div class="collab-gd-sec-actions">
                <button type="button" class="collab-btn sm primary" id="gd-art-upload">⬆️ 上传文件 (≤20MB)</button>
                ${localGroupWfs.length ? '<button type="button" class="collab-btn sm" id="gd-art-publish-local">📂 分享本机工作区文件</button>' : ''}
              </div>
            </div>
            <div class="collab-gd-art-list">${artsHtml}</div>
          </div>
        </div>
      `;

      dash.querySelectorAll('details[data-fold-key]').forEach((el) => {
        el.addEventListener('toggle', () => {
          studio.dashFoldState.set(`${g.id}:${el.dataset.foldKey}`, Boolean(el.open));
        });
      });
      dash.querySelectorAll('[data-gd-jump]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = dash.querySelector(`#gd-sec-${btn.dataset.gdJump}`);
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });

      const groupApiJson = makeGroupApiCaller(g.id, isRelayGroup);
      const handleCreateDiscussion = async () => {
        if (!wfs.length) {
          showToast('请先在协作组挂载至少 1 条工作流再开启讨论室', 'error');
          return;
        }
        const title = await openCollabInputModal({
          title: '💬 新建独立议事讨论室',
          description: '各工作流主控 AI 将以各自房间记忆镜像参会，共同查阅只读源码讨论目标并拟定可执行分工：',
          placeholder: '例如：下一阶段工作流升级与接口分工',
          defaultValue: `${g.name} · 协同研讨`,
          confirmText: '开启讨论室',
        });
        if (!title || !title.trim()) return;
        try {
          const res = await groupApiJson('/discussion', {
            method: 'POST',
            body: JSON.stringify({
              title: title.trim(),
              refWorkflowId: wfs[0]?.id || wfs[0]?.roomId || '',
            }),
          });
          if (res?.session?.id) {
            upsertGroupDiscussionInCache(g.id, res.session);
            await openGroupDiscussion(g.id, res.session.id);
          }
        } catch (err) {
          showToast('创建讨论室失败：' + err.message, 'error', 4500);
        }
      };
      const newDiscBtn = $('#gd-new-discussion', dash);
      if (newDiscBtn) newDiscBtn.onclick = handleCreateDiscussion;
      const newDiscEmptyBtn = $('#gd-new-discussion-empty', dash);
      if (newDiscEmptyBtn) newDiscEmptyBtn.onclick = handleCreateDiscussion;
      dash.querySelectorAll('[data-gd-open-disc]').forEach((btn) => {
        btn.onclick = () => openGroupDiscussion(g.id, btn.dataset.gdOpenDisc);
      });
      const invFriendBtn = $('#gd-invite-friend', dash);
      if (invFriendBtn) invFriendBtn.onclick = () => openInviteGroupFriendModal(g, isRelayGroup);
      const newWfBtn = $('#gd-new-wf', dash);
      if (newWfBtn) newWfBtn.onclick = () => renderNewRoomModal({ groupId: g.id, groupName: g.name, isRelayGroup });
      const selA = $('#gd-wf-a', dash);
      const selB = $('#gd-wf-b', dash);
      if (selA && prevWfA && [...selA.options].some((o) => o.value === prevWfA)) selA.value = prevWfA;
      if (selB) {
        if (prevWfB && [...selB.options].some((o) => o.value === prevWfB)) selB.value = prevWfB;
        else if (wfs.length >= 2) selB.selectedIndex = 1;
      }
      const goalIn = $('#gd-sync-goal', dash);
      if (goalIn && prevGoalVal) goalIn.value = prevGoalVal;
      if (goalIn && prevGoalFocused) {
        goalIn.focus();
        try {
          if (prevSelStart != null && prevSelEnd != null) goalIn.setSelectionRange(prevSelStart, prevSelEnd);
        } catch {}
      }
      const bindWorkflowMuteButtons = (rootEl) => {
        if (!rootEl) return;
        rootEl.querySelectorAll('[data-gd-del-wf]').forEach((btn) => {
          btn.onclick = () => {
            const rid = btn.dataset.gdDelWf;
            const lbl = btn.dataset.gdWfLabel || rid;
            if (!window.confirm(`确认删除本机工作流「${lbl}」吗？\n\n仅移除协作流记录并从协作组解绑，不会删除磁盘上的本地项目文件夹。`)) return;
            deleteRoom(rid, { groupId: g.id, isRelayGroup });
          };
        });
        rootEl.querySelectorAll('[data-gd-block-wf]').forEach((btn) => {
          btn.onclick = () => {
            const rid = btn.dataset.gdBlockWf;
            const lbl = btn.dataset.gdWfLabel || rid;
            if (!window.confirm(`确认屏蔽工作流「${lbl}」吗？\n\n屏蔽后它不会再出现在协作组看板、左侧栏和共享代码列表，对方也无法再通过此协作组访问；对方本机文件完全不受影响，你随时可在「已屏蔽的工作流」中恢复显示。`)) return;
            setGroupWorkflowBlocked(g, rid, true, lbl);
          };
        });
        rootEl.querySelectorAll('[data-gd-unblock-wf]').forEach((btn) => {
          btn.onclick = () => {
            setGroupWorkflowBlocked(g, btn.dataset.gdUnblockWf, false, btn.dataset.gdWfLabel || '');
          };
        });
        rootEl.querySelectorAll('[data-gd-detach-wf]').forEach((btn) => {
          btn.onclick = () => {
            const rid = btn.dataset.gdDetachWf;
            const lbl = btn.dataset.gdWfLabel || rid;
            if (!window.confirm(`确认将「${lbl}」永久移出本协作组吗？\n\n仅从协作组列表移除，不删除对方电脑上的文件（若对方客户端之后主动重新同步，仍可重新加入）。`)) return;
            detachGroupWorkflow(g, rid, lbl);
          };
        });
      };

      dash.querySelectorAll('[data-gd-open-wf]').forEach((btn) => {
        btn.onclick = () => {
          openWorkflowRoom(btn.dataset.gdOpenWf, btn.dataset.gdOpenLocal === '1');
        };
      });
      bindWorkflowMuteButtons(dash);
      $('#gd-start-post-merge', dash)?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '发起中…';
        try {
          await groupApiJson('/post-work-merge/start', { method: 'POST', body: '{}' });
          showToast('已发起战后合拢，双方主控正在沙盒里试合并…', 'ok');
          openGroupDashboard(g.id, { silent: false });
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '🚀 发起战后合拢';
          showToast('发起战后合拢失败：' + err.message, 'error');
        }
      });
      const readPmAfterTimeout = async () => {
        try {
          const fresh = await groupApiJson('', { method: 'GET' });
          return fresh?.group?.postWorkMerge || fresh?.postWorkMerge || null;
        } catch { return null; }
      };
      const pmDiffCache = new Map();
      dash.querySelectorAll('[data-pm-action]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const action = btn.dataset.pmAction;
          const rev = Number(btn.dataset.pmRev || pm?.revision || 0);
          if (btn.disabled) return;
          if (action === 'diff') {
            btn.disabled = true;
            try {
              const key = `${g.id}:${rev}`;
              let diffText = pmDiffCache.get(key);
              if (diffText == null) {
                const res = await groupApiJson(`/post-work-merge/diff?revision=${encodeURIComponent(rev)}`, { method: 'GET' });
                diffText = String(res?.diff || res?.patch || '');
                pmDiffCache.set(key, diffText);
              }
              openPostMergeDiffModal(diffText || '（无 Diff 内容）');
            } catch (err) {
              showToast('读取合并 Diff 失败：' + err.message, 'error');
            } finally { if (btn.isConnected) btn.disabled = false; }
            return;
          }
          const note = action === 'reject'
            ? await openCollabInputModal({
                title: '↩️ 退回重商',
                description: '请输入需要两位主控重新协商的焦点（会作为本轮锚点）：',
                placeholder: '例如：请优先解决 src/api.js 的字段冲突',
                confirmText: '确认退回',
                multiline: true,
              })
            : '确认应用';
          if (action === 'reject' && (!note || !note.trim())) return;
          btn.disabled = true;
          btn.textContent = action === 'apply' ? '应用中…' : '退回中…';
          try {
            if (action === 'apply') {
              await groupApiJson('/post-work-merge/apply', {
                method: 'POST',
                body: JSON.stringify({ revision: rev, note: (note || '').trim() }),
              });
            } else {
              await groupApiJson('/post-work-merge/reject', {
                method: 'POST',
                body: JSON.stringify({ revision: rev, note: (note || '').trim() }),
              });
            }
            showToast(action === 'apply' ? '已应用合并结果，改前快照可用于 /rollback。' : '已退回重商。', 'ok');
            openGroupDashboard(g.id, { silent: false });
          } catch (err) {
            const freshPm = await readPmAfterTimeout();
            if (action === 'apply' && freshPm?.applied && Number(freshPm.revision || 0) >= rev) {
              showToast('后端已实际应用成功，已同步最新状态，请勿重复点击。', 'ok');
              openGroupDashboard(g.id, { silent: false });
              return;
            }
            btn.disabled = false;
            btn.textContent = action === 'apply' ? '🚀 一键应用到项目' : '↩️ 退回重商';
            showToast(`${action === 'apply' ? '应用' : '退回'}失败：${err.message}`, 'error');
          }
        });
      });
      $('#gd-start-sync', dash)?.addEventListener('click', async () => {
        const workflowAId = $('#gd-wf-a', dash)?.value;
        const workflowBId = $('#gd-wf-b', dash)?.value;
        const goal = $('#gd-sync-goal', dash)?.value.trim();
        if (!goal) { showToast('请输入本次双线协作的总目标', 'warn'); return; }
        const btn = $('#gd-start-sync', dash);
        btn.disabled = true;
        btn.textContent = '对表中…';
        try {
          const sRes = await groupApiJson('/lead-sync', {
            method: 'POST',
            body: JSON.stringify({ workflowAId, workflowBId, goal, maxRounds: 3 }),
          });
          showToast('已拉起双主控对表室，正在提取只读摘要并交换接口边界…', 'ok');
          openGroupDashboard(g.id, { silent: false });
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '🤝 发起双主控对表';
          showToast('发起对表失败：' + err.message, 'error');
        }
      });
      $('#gd-approve-contract', dash)?.addEventListener('click', async (e) => {
        const cid = e.target.dataset.cid;
        e.target.disabled = true;
        try {
          await groupApiJson(`/contracts/${encodeURIComponent(cid)}/approve`, {
            method: 'POST',
            body: JSON.stringify({ autoStart: true }),
          });
          showToast('已批准《双线接口契约》，两条工作流已同步并行开工！', 'ok', 4200);
          openGroupDashboard(g.id, { silent: false });
        } catch (err) {
          e.target.disabled = false;
          showToast('批准失败：' + err.message, 'error');
        }
      });
      const gitGrid = $('#gd-git-status-grid', dash);
      const bindGitActionButtons = () => {
        if (!gitGrid) return;
        gitGrid.querySelectorAll('[data-git-op]').forEach((btn) => {
          btn.onclick = async () => {
            const op = btn.dataset.gitOp;
            const roomId = btn.dataset.gitRoom;
            let branch = '';
            let commitMessage = '';
            let replaceRemote = false;
            if (op === 'checkout-branch') {
              const defBranch = `${sharedRepo?.branchPrefix || 'collab/'}work`;
              const val = await openCollabInputModal({
                title: '🌿 切换 / 新建协作分支',
                description: '请输入要切换或新建的 Git 分支名（默认禁止向 main 直接推送）：',
                placeholder: defBranch,
                defaultValue: defBranch,
                confirmText: '执行切换',
              });
              if (!val || !val.trim()) return;
              branch = val.trim();
            } else if (op === 'commit') {
              const val = await openCollabInputModal({
                title: '📝 仅提交（不推送）',
                description: '提交说明（自动跳过 .collab-* 临时目录，拦截 .env / 密钥文件）：',
                placeholder: '更新协作代码',
                defaultValue: '更新协作代码',
                confirmText: '提交',
              });
              if (!val || !val.trim()) return;
              commitMessage = val.trim();
            } else if (op === 'commit-and-push') {
              const val = await openCollabInputModal({
                title: '⬆️ 提交并同步',
                description: '提交说明（可用默认值；自动跳过隐私文件，推送到个人分支，不覆盖主分支）：',
                placeholder: '更新项目代码',
                defaultValue: '更新项目代码',
                confirmText: '提交并同步',
              });
              if (!val || !val.trim()) return;
              commitMessage = val.trim();
            }
            const runGitOp = async (extra = {}) => {
              const payload = { action: op, roomId, branch, commitMessage, replaceRemote, ...extra };
              const preferLocal = hasLocal && localIds.has(roomId) && (isKnownLocal || !isRelayGroup);
              if (preferLocal) {
                return await apiJson(`/api/collab/groups/${encodeURIComponent(g.id)}/shared-repo/action`, {
                  method: 'POST',
                  body: JSON.stringify(payload),
                });
              }
              return await groupApiJson('/shared-repo/action', {
                method: 'POST',
                body: JSON.stringify(payload),
              });
            };
            btn.disabled = true;
            const origText = btn.textContent;
            btn.textContent = '执行中…';
            try {
              const res = await runGitOp();
              showToast(res?.summary || '操作完成', 'ok', 3800);
              await refreshGitStatusGrid(true);
            } catch (err) {
              if ((op === 'bind-remote' || op === 'init-and-bind' || op === 'share-folder') && /已指向其他地址|改连当前共享项目/.test(err.message)) {
                const okReplace = window.confirm(`${err.message}\n\n确认改连当前协作组的共享项目吗？`);
                if (okReplace) {
                  try {
                    const res2 = await runGitOp({ replaceRemote: true });
                    showToast(res2?.summary || '已更新远程地址', 'ok', 3600);
                    await refreshGitStatusGrid(true);
                    return;
                  } catch (err2) { showToast('覆盖远程失败：' + err2.message, 'error', 4500); }
                }
              } else {
                showToast('Git 操作失败：' + err.message, 'error', 4500);
              }
            } finally {
              if (btn.isConnected) {
                btn.disabled = false;
                btn.textContent = origText;
              }
            }
          };
        });
        gitGrid.querySelectorAll('[data-git-clone-from]').forEach((btn) => {
          btn.onclick = () => {
            openCloneSharedRepoModal(g, isRelayGroup, { defaultCopyRoomId: btn.dataset.gitCloneFrom || '' });
          };
        });
        bindWorkflowMuteButtons(gitGrid);
      };

      const refreshGitStatusGrid = async (forceToastErr = false) => {
        if (!gitGrid) return;
        try {
          const [localSt, relaySt] = await Promise.all([
            hasLocal && localGroupWfs.length
              ? apiJson(`/api/collab/groups/${encodeURIComponent(g.id)}/shared-repo/status`).catch(() => null)
              : Promise.resolve(null),
            isRelayGroup
              ? platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(g.id)}/shared-repo/status`).catch(() => null)
              : Promise.resolve(null),
          ]);
          const mergedMap = new Map();
          for (const it of (relaySt?.workflows || [])) {
            if (it?.roomId && !blockedRoomIds.has(it.roomId)) mergedMap.set(it.roomId, it);
          }
          for (const it of (localSt?.workflows || [])) {
            if (it?.roomId && !blockedRoomIds.has(it.roomId) && (it.status || !mergedMap.has(it.roomId))) mergedMap.set(it.roomId, it);
          }
          const items = [...mergedMap.values()];
          studio.groupGitStatusCache.set(g.id, items);
          if (gitGrid.isConnected && dash.dataset.groupId === g.id) {
            gitGrid.innerHTML = renderGitStatusCards(items);
            bindGitActionButtons();
          }
        } catch (err) {
          if (forceToastErr) showToast('刷新 Git 状态失败：' + err.message, 'error');
        }
      };

      bindGitActionButtons();
      if (!cachedGitItems || !preserveDraft) {
        refreshGitStatusGrid(false);
      }
      $('#gd-git-refresh', dash)?.addEventListener('click', () => refreshGitStatusGrid(true));
      $('#gd-git-clone', dash)?.addEventListener('click', () => {
        openCloneSharedRepoModal(g, isRelayGroup);
      });
      $('#gd-git-config', dash)?.addEventListener('click', () => {
        openSharedRepoConfigModal(g, isRelayGroup, isKnownLocal || localGroupWfs.length > 0, () => {
          studio.groupGitStatusCache.delete(g.id);
          openGroupDashboard(g.id, { silent: false });
        });
      });
      $('#gd-art-upload', dash)?.addEventListener('click', () => {
        openGroupFileUploadModal(g, isRelayGroup, () => {
          openGroupDashboard(g.id, { silent: false });
        });
      });
      $('#gd-art-publish-local', dash)?.addEventListener('click', () => {
        openWorkspacePublishModal(g, localGroupWfs, () => {
          openGroupDashboard(g.id, { silent: false });
        });
      });

      dash.querySelectorAll('[data-art-dl]').forEach((btn) => {
        btn.onclick = async () => {
          const aid = btn.dataset.artDl;
          const rid = btn.dataset.room;
          const artObj = arts.find((x) => x.id === aid);
          btn.disabled = true;
          try {
            if (!isRelayGroup) {
              try {
                const localTry = await collabFetch(`/api/collab/groups/${encodeURIComponent(g.id)}/artifacts/${encodeURIComponent(aid)}/download`);
                if (localTry.resp.ok) {
                  const blob = await localTry.resp.blob();
                  await triggerAttachmentDownload(blob, artObj?.name || 'artifact');
                  return;
                }
              } catch {}
            }
            await downloadRelayArtifact(aid, rid, artObj?.name || 'artifact', g.id);
          } catch (err) {
            showToast('按需拉取失败：' + err.message, 'error', 4500);
          } finally {
            if (btn.isConnected) btn.disabled = false;
          }
        };
      });
      dash.querySelectorAll('[data-art-pull]').forEach((btn) => {
        btn.onclick = async () => {
          const aid = btn.dataset.artPull;
          if (!localGroupWfs.length) return;
          let targetRoomId = localGroupWfs[0].roomId;
          if (localGroupWfs.length > 1) {
            const picked = await openCollabInputModal({
              title: '📥 选择拉入哪个本机工作流',
              description: `本机有多个工作流，请输入序号或房间 ID（${localGroupWfs.map((w, i) => `${i + 1}. ${w.label}`).join(' / ')}）：`,
              placeholder: '1',
              defaultValue: '1',
              confirmText: '拉入 .collab-shared/',
            });
            if (!picked || !picked.trim()) return;
            const num = Number(picked.trim());
            const matched = (Number.isInteger(num) && num >= 1 && num <= localGroupWfs.length)
              ? localGroupWfs[num - 1]
              : localGroupWfs.find((w) => w.roomId === picked.trim() || w.label === picked.trim());
            if (!matched) { showToast('未匹配到对应本机工作流', 'warn'); return; }
            targetRoomId = matched.roomId;
          }
          btn.disabled = true;
          const orig = btn.textContent;
          btn.textContent = '拉取中…';
          try {
            const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(targetRoomId)}/pull-shared-artifact`, {
              method: 'POST',
              body: JSON.stringify({ groupId: g.id, artifactId: aid, isRelayGroup }),
            });
            showToast(`已拉入工作区：${res?.relPath || '.collab-shared/'}`, 'ok', 4200);
          } catch (err) {
            showToast('拉入工作区失败：' + err.message, 'error', 4500);
          } finally {
            if (btn.isConnected) {
              btn.disabled = false;
              btn.textContent = orig;
            }
          }
        };
      });
      dash.querySelectorAll('[data-art-del]').forEach((btn) => {
        btn.onclick = async () => {
          const aid = btn.dataset.artDel;
          const artObj = arts.find((x) => x.id === aid);
          if (!window.confirm(`确认从共享文件夹移除「${artObj?.name || aid}」？`)) return;
          btn.disabled = true;
          try {
            if (isRelayGroup) {
              await platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(g.id)}/artifacts/${encodeURIComponent(aid)}`, { method: 'DELETE' });
            }
            if ((isKnownLocal || localGroupWfs.length) && hasLocal) {
              await apiJson(`/api/collab/groups/${encodeURIComponent(g.id)}/artifacts/${encodeURIComponent(aid)}`, { method: 'DELETE' }).catch((e) => {
                if (!isRelayGroup) throw e;
              });
            }
            showToast('已移除共享文件', 'ok');
            openGroupDashboard(g.id, { silent: false });
          } catch (err) {
            showToast('移除失败：' + err.message, 'error');
            if (btn.isConnected) btn.disabled = false;
          }
        };
      });
      dash.querySelectorAll('[data-art-ann]').forEach((btn) => {
        btn.onclick = async () => {
          const comment = await openCollabInputModal({
            title: '💬 添加产物批注',
            description: '请输入你对这份共享产物的批注意见：',
            placeholder: '例如：接口字段已核对，建议补充异常兜底…',
            confirmText: '提交批注',
            multiline: true,
          });
          if (!comment || !comment.trim()) return;
          try {
            await groupApiJson(`/artifacts/${encodeURIComponent(btn.dataset.artAnn)}/annotate`, {
              method: 'POST',
              body: JSON.stringify({ comment: comment.trim() }),
            });
            openGroupDashboard(g.id, { silent: false });
          } catch (err) { showToast(err.message, 'error'); }
        };
      });
      dash.querySelectorAll('[data-art-rw]').forEach((btn) => {
        btn.onclick = async () => {
          const note = await openCollabInputModal({
            title: '↩️ 打回源工作流返工',
            description: '请输入打回源工作流返工的具体修改要求：',
            placeholder: '例如：缺少 index.json 索引文件，请修复脚本并补跑验证',
            confirmText: '确认打回',
            multiline: true,
          });
          if (!note || !note.trim()) return;
          try {
            await groupApiJson(`/artifacts/${encodeURIComponent(btn.dataset.artRw)}/rework`, {
              method: 'POST',
              body: JSON.stringify({ note: note.trim() }),
            });
            showToast('已打回源工作流返工！', 'ok');
          } catch (err) { showToast('打回失败：' + err.message, 'error'); }
        };
      });
      if (studio.leadSyncPollTimer) {
        clearTimeout(studio.leadSyncPollTimer);
        studio.leadSyncPollTimer = 0;
      }
      if ((syncInProgress || pmInProgress) && studio.open && !document.hidden && studio.viewMode === 'group-dashboard' && studio.activeGroup?.id === g.id) {
        studio.leadSyncPollTimer = setTimeout(() => {
          studio.leadSyncPollTimer = 0;
          if (studio.open && !document.hidden && studio.viewMode === 'group-dashboard' && studio.activeGroup?.id === g.id) {
            openGroupDashboard(g.id, { silent: true });
          }
        }, 3000);
      }
    };

    let cachedGroup = null;
    if (!silent) {
      stopEventStream();
      cachedGroup = studio.groupCache.get(groupId) || mergedGroupsList().find((x) => x.id === groupId) || null;
      setStageViewMode('group-dashboard');
      if (cachedGroup) {
        const cachedRelay = Boolean(cachedGroup.hasRelay || cachedGroup.isRelay || isKnownRelay);
        studio.activeGroup = { ...cachedGroup, isRelayGroup: cachedRelay };
        if (!syncSidebarActiveState()) renderRoomsList();
        renderRoomHeader();
        if (window.innerWidth < 760) $('#workspace-collab')?.classList.remove('show-rail', 'show-inspector');
        paintDashboard(cachedGroup, cachedRelay, { preserveDraft: false });
      } else {
        syncSidebarActiveState();
      }
    }

    try {
      const [localRes, relayRes] = await Promise.all([
        hasLocal && (isKnownLocal || !isKnownRelay)
          ? apiJson(`/api/collab/groups/${encodeURIComponent(groupId)}`).catch(() => null)
          : Promise.resolve(null),
        platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(groupId)}`).catch(() => null),
      ]);
      if (seq !== studio.switchSeq) return;
      const g = mergeGroupRecords(localRes?.group || null, relayRes?.group || null);
      if (!g) throw new Error('协作组不存在或你无权访问');
      const isRelayGroup = Boolean(relayRes?.group);
      studio.groupCache.set(groupId, g);
      studio.activeGroup = { ...g, isRelayGroup };
      if (!silent) {
        if (!cachedGroup) {
          setStageViewMode('group-dashboard');
          if (!syncSidebarActiveState()) renderRoomsList();
          if (window.innerWidth < 760) $('#workspace-collab')?.classList.remove('show-rail', 'show-inspector');
        }
        renderRoomHeader();
      }
      paintDashboard(g, isRelayGroup, { preserveDraft: silent || Boolean(cachedGroup) });
    } catch (err) {
      if (!silent && seq === studio.switchSeq) showToast('加载协作组总看板失败：' + err.message, 'error');
    }
  }

  async function openGroupDiscussion(groupId, sessionId, { silent = false } = {}) {
    const discEl = $('#collab-group-discussion');
    if (!discEl || !groupId || !sessionId) return;
    const seq = silent ? studio.switchSeq : ++studio.switchSeq;
    const hasLocal = Boolean(studio.activeEngine);
    const isKnownRelay = (studio.relayGroups || []).some((x) => x.id === groupId);
    const isKnownLocal = (studio.groups || []).some((x) => x.id === groupId);

    const resolveGroupAndApi = async () => {
      if (silent && studio.activeGroup?.id === groupId) {
        const isRelay = Boolean(studio.activeGroup.isRelayGroup || studio.activeGroup.hasRelay || isKnownRelay);
        return { g: studio.activeGroup, isRelayGroup: isRelay };
      }
      const [localRes, relayRes] = await Promise.all([
        hasLocal && (isKnownLocal || !isKnownRelay)
          ? apiJson(`/api/collab/groups/${encodeURIComponent(groupId)}`).catch(() => null)
          : Promise.resolve(null),
        platformApiJson(`/api/collab-relay/groups/${encodeURIComponent(groupId)}`).catch(() => null),
      ]);
      const merged = mergeGroupRecords(localRes?.group || null, relayRes?.group || null);
      if (!merged) throw new Error('协作组不存在或你无权访问');
      const isRelayGroup = Boolean(relayRes?.group);
      studio.groupCache.set(groupId, merged);
      studio.activeGroup = { ...merged, isRelayGroup };
      return { g: studio.activeGroup, isRelayGroup };
    };

    const readPlanDraftFromDom = (panePlan, executors) => {
      const fallbackExec = executors[0] || null;
      const tasks = [];
      panePlan.querySelectorAll('.collab-disc-task-row').forEach((row, idx) => {
        const title = ($('[data-task-field="title"]', row)?.value || '').trim();
        const instruction = ($('[data-task-field="instruction"]', row)?.value || '').trim();
        const filesRaw = ($('[data-task-field="files"]', row)?.value || '').trim();
        const files = filesRaw ? filesRaw.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean) : [];
        const selId = ($('[data-task-field="assignee"]', row)?.value || '').trim();
        const picked = executors.find((e) => e.workflowId === selId || e.roomId === selId) || fallbackExec;
        const acceptance = ($('[data-task-field="acceptance"]', row)?.value || '').trim();
        tasks.push({
          id: row.dataset.taskId || `task_${idx + 1}`,
          title,
          instruction,
          files,
          assigneeWorkflowId: picked?.workflowId || selId,
          assigneeRoomId: picked?.roomId || '',
          assigneeLabel: picked?.label || '',
          reason: row.dataset.taskReason || '',
          acceptance,
        });
      });
      return {
        goal: ($('#gd-disc-plan-goal', panePlan)?.value || '').trim(),
        summary: ($('#gd-disc-plan-summary', panePlan)?.value || '').trim(),
        sharedContract: ($('#gd-disc-plan-contract', panePlan)?.value || '').trim(),
        tasks,
      };
    };

    const paintDiscussion = (g, s, groupApiJson, { isSilent = false, forcePlan = false } = {}) => {
      if (studio.viewMode !== 'group-discussion' || studio.activeDiscussionId !== s.id) return;
      const localIds = new Set((studio.rooms || []).map((r) => r.id));
      const wfs = Array.isArray(g.workflows) ? g.workflows : [];
      const parts = Array.isArray(s.participants) ? s.participants : [];
      const enabledParts = parts.filter((p) => p && p.enabled !== false);
      const executors = enabledParts.filter((p) => p.role !== 'advisor');
      const discStatusMap = DISCUSSION_STATUS_LABELS;

      const readSavedSideCollapsed = () => {
        try { return localStorage.getItem('ac_disc_side_collapsed') === '1'; } catch { return false; }
      };
      const syncDiscussionSideCollapse = () => {
        const collapsed = Boolean(studio.discussionUi?.sideCollapsed);
        $('.collab-disc-body', discEl)?.classList.toggle('is-side-collapsed', collapsed);
        const tglBtn = $('#gd-disc-toggle-side', discEl);
        if (tglBtn) {
          tglBtn.textContent = collapsed ? '◫ 展开参会与分工' : '◫ 收起右侧栏';
          tglBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        }
      };

      // 1. Mount persistent shell once per (groupId, sessionId)
      if (discEl.dataset.groupId !== g.id || discEl.dataset.sessionId !== s.id || !$('#gd-disc-messages', discEl)) {
        discEl.dataset.groupId = g.id;
        discEl.dataset.sessionId = s.id;
        studio.discussionUi = {
          activeTab: studio.discussionUi?.activeTab || 'context',
          sideCollapsed: studio.discussionUi?.sideCollapsed ?? readSavedSideCollapsed(),
          dir: '',
          wfId: s.sourceContext?.refWorkflowId || wfs[0]?.id || wfs[0]?.roomId || '',
          entries: null,
          browseLoading: false,
          browseErr: '',
          dirWfId: '',
        };
        discEl.innerHTML = `
          <div class="collab-disc-shell">
            <header class="collab-disc-topbar">
              <div class="collab-disc-topbar-l">
                <button type="button" class="collab-btn sm" id="gd-disc-back">← 返回总看板</button>
                <div class="collab-disc-title-wrap">
                  <h2 id="gd-disc-title"></h2>
                  <span class="collab-disc-status-pill" id="gd-disc-status"></span>
                </div>
              </div>
              <div class="collab-disc-topbar-r">
                <div id="gd-disc-dispatched-links" class="collab-disc-links-row"></div>
                <button type="button" class="collab-btn sm" id="gd-disc-toggle-side" title="收起或展开右侧「参会与源码 / 分工与派活」侧栏"></button>
              </div>
            </header>
            <div class="collab-disc-body">
              <section class="collab-disc-main">
                <div class="collab-disc-busy" id="gd-disc-busy-bar" hidden></div>
                <div class="collab-disc-messages" id="gd-disc-messages"></div>
                <form class="collab-disc-composer" id="gd-disc-composer">
                  <div class="collab-disc-comp-controls">
                    <select id="gd-disc-mode">
                      <option value="broadcast">💬 征询全部在席主控（并发）</option>
                      <option value="roundtable">🔁 下一轮互评 / 收敛（可留空）</option>
                      <option value="mention">👉 @点名单个主控发言</option>
                      <option value="chat">📌 仅发人类记录（不触发 AI）</option>
                    </select>
                    <select id="gd-disc-target-wf" hidden></select>
                    <span class="collab-disc-tip">主控镜像携带各自房间记忆 · Ctrl/Cmd+Enter 发送</span>
                  </div>
                  <div class="collab-disc-comp-row">
                    <textarea id="gd-disc-input" rows="3" placeholder="抛出讨论话题、请各工作流主控共同审查源码并提出分工方案…"></textarea>
                    <button type="submit" class="collab-btn primary" id="gd-disc-send">发送</button>
                  </div>
                </form>
              </section>
              <aside class="collab-disc-side">
                <div class="collab-disc-tabs">
                  <button type="button" class="collab-disc-tab" data-disc-tab="context">👥 参会与源码</button>
                  <button type="button" class="collab-disc-tab" data-disc-tab="plan">📋 分工与派活</button>
                  <button type="button" class="collab-disc-side-close" id="gd-disc-side-close" title="收起右侧栏">»</button>
                </div>
                <div class="collab-disc-pane" id="gd-disc-pane-context"></div>
                <div class="collab-disc-pane" id="gd-disc-pane-plan" hidden></div>
              </aside>
            </div>
          </div>
        `;

        $('#gd-disc-back', discEl).onclick = () => openGroupDashboard(g.id);
        const setSideCollapsed = (nextVal) => {
          studio.discussionUi.sideCollapsed = Boolean(nextVal);
          try { localStorage.setItem('ac_disc_side_collapsed', studio.discussionUi.sideCollapsed ? '1' : '0'); } catch {}
          syncDiscussionSideCollapse();
        };
        $('#gd-disc-toggle-side', discEl).onclick = () => setSideCollapsed(!studio.discussionUi?.sideCollapsed);
        $('#gd-disc-side-close', discEl).onclick = () => setSideCollapsed(true);
        discEl.querySelectorAll('[data-disc-tab]').forEach((btn) => {
          btn.onclick = () => {
            studio.discussionUi.activeTab = btn.dataset.discTab;
            if (studio.discussionUi.sideCollapsed) setSideCollapsed(false);
            const isPlanTab = studio.discussionUi.activeTab === 'plan';
            discEl.querySelectorAll('[data-disc-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.discTab === studio.discussionUi.activeTab));
            const ctxP = $('#gd-disc-pane-context', discEl);
            const planP = $('#gd-disc-pane-plan', discEl);
            if (ctxP) ctxP.hidden = isPlanTab;
            if (planP) planP.hidden = !isPlanTab;
          };
        });

        const modeSel = $('#gd-disc-mode', discEl);
        const targetSel = $('#gd-disc-target-wf', discEl);
        const inputEl = $('#gd-disc-input', discEl);
        modeSel.onchange = () => {
          const m = modeSel.value;
          if (targetSel) targetSel.hidden = m !== 'mention';
          if (inputEl) {
            inputEl.placeholder = m === 'roundtable'
              ? '可直接点发送让在席 AI 基于上轮继续互评（也可附带补充提示）…'
              : (m === 'chat'
                ? '写下一条人类记录 / 决议备注（不触发 AI 回复）…'
                : '输入研讨问题或架构改造需求，各主控将结合各自房间记忆与只读源码回答…');
          }
        };
        inputEl.addEventListener('keydown', (e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            $('#gd-disc-composer', discEl)?.requestSubmit?.();
          }
        });
        $('#gd-disc-composer', discEl).onsubmit = async (e) => {
          e.preventDefault();
          const sendBtn = $('#gd-disc-send', discEl);
          const mode = modeSel.value || 'broadcast';
          const text = inputEl.value.trim();
          if (mode !== 'roundtable' && !text) {
            showToast('请输入讨论内容', 'error');
            return;
          }
          const targetWorkflowId = mode === 'mention' ? (targetSel?.value || '') : '';
          sendBtn.disabled = true;
          try {
            const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/messages`, {
              method: 'POST',
              body: JSON.stringify({ mode, text, targetWorkflowId }),
            });
            inputEl.value = '';
            if (res?.session) {
              upsertGroupDiscussionInCache(g.id, res.session);
              paintDiscussion(g, res.session, groupApiJson, { isSilent: false });
            }
          } catch (err) {
            showToast('发送失败：' + err.message, 'error', 4500);
          } finally {
            if (sendBtn.isConnected) sendBtn.disabled = Boolean(studio.activeGroup?.discussionSessions?.find((x) => x.id === s.id)?.busy);
          }
        };
      }

      // 2. Sync top bar & busy status
      syncDiscussionSideCollapse();
      const titleEl = $('#gd-disc-title', discEl);
      if (titleEl && titleEl.textContent !== (s.title || '独立议事讨论室')) {
        titleEl.textContent = s.title || '独立议事讨论室';
      }
      const statusEl = $('#gd-disc-status', discEl);
      if (statusEl) {
        statusEl.textContent = s.busy ? '主控思考中…' : (discStatusMap[s.status] || s.status || '研讨中');
        statusEl.className = `collab-disc-status-pill is-${esc(s.status || 'active')}`;
      }
      const linksEl = $('#gd-disc-dispatched-links', discEl);
      if (linksEl) {
        const launched = Array.isArray(s.dispatched?.launched) ? s.dispatched.launched : [];
        const linksSig = launched.map((l) => `${l.roomId}:${l.label}:${l.taskCount}`).join('|');
        if (linksEl.dataset.sig !== linksSig) {
          linksEl.dataset.sig = linksSig;
          linksEl.innerHTML = launched.map((l) => (
            `<button type="button" class="collab-btn sm primary" data-disc-jump-wf="${esc(l.roomId)}" data-disc-jump-local="${localIds.has(l.roomId) ? '1' : '0'}">🚀 切到 ${esc(l.label)}（${Number(l.taskCount) || 1}项）</button>`
          )).join('');
          linksEl.querySelectorAll('[data-disc-jump-wf]').forEach((btn) => {
            btn.onclick = () => openWorkflowRoom(btn.dataset.discJumpWf, btn.dataset.discJumpLocal === '1');
          });
        }
      }

      const busyBar = $('#gd-disc-busy-bar', discEl);
      if (busyBar) {
        busyBar.hidden = !s.busy;
        if (s.busy) busyBar.textContent = `⏳ ${s.busyLabel || '主控正在基于镜像记忆与只读源码思考，每 2.5 秒自动刷新…'}`;
      }
      const sendBtn = $('#gd-disc-send', discEl);
      if (sendBtn) sendBtn.disabled = Boolean(s.busy);

      // Sync target @mention dropdown without clearing selection
      const targetSel = $('#gd-disc-target-wf', discEl);
      if (targetSel) {
        const optsSig = enabledParts.map((p) => `${p.workflowId}:${p.label}:${p.role}`).join('|');
        if (targetSel.dataset.sig !== optsSig) {
          const prevVal = targetSel.value;
          targetSel.dataset.sig = optsSig;
          targetSel.innerHTML = enabledParts.map((p) => (
            `<option value="${esc(p.workflowId)}">@${esc(p.label)}（${p.role === 'advisor' ? '仅参谋' : '可执行'}）</option>`
          )).join('');
          if (prevVal && [...targetSel.options].some((o) => o.value === prevVal)) targetSel.value = prevVal;
        }
      }

      // 3. Sync messages transcript
      const msgsEl = $('#gd-disc-messages', discEl);
      if (msgsEl) {
        const msgs = Array.isArray(s.messages) ? s.messages : [];
        const msgsSig = msgs.map((m) => `${m.id}:${m.status}:${String(m.text || '').length}`).join('|');
        if (msgsEl.dataset.sig !== msgsSig) {
          const nearBottom = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 90;
          const prevTop = msgsEl.scrollTop;
          msgsEl.dataset.sig = msgsSig;
          msgsEl.innerHTML = msgs.length
            ? msgs.map((m) => {
                const timeStr = m.at ? new Date(m.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '';
                if (m.senderType === 'human') {
                  return `
                    <article class="collab-disc-msg is-human">
                      <header class="collab-disc-msg-head">
                        <span>👤 <b>${esc(m.senderName || '成员')}</b></span>
                        <span class="collab-disc-msg-meta">${esc(timeStr)}</span>
                      </header>
                      <div class="collab-gd-md">${renderSimpleMarkdown(m.text || '')}</div>
                    </article>
                  `;
                }
                const roleBadge = m.role === 'advisor'
                  ? '<span class="collab-gd-role-pill is-advisor">🧠 仅参谋</span>'
                  : '<span class="collab-gd-role-pill is-executor">🛠️ 执行者</span>';
                const statusTxt = m.status === 'streaming'
                  ? '⏳ 思考中…'
                  : (m.status === 'error' ? '⚠️ 调用异常' : '');
                return `
                  <article class="collab-disc-msg is-agent">
                    <header class="collab-disc-msg-head">
                      <span class="collab-disc-agent-who">
                        <b>🤖 ${esc(m.senderName || '主控 AI')}</b>
                        ${roleBadge}
                        ${m.workflowId ? `<button type="button" class="collab-disc-mention-chip" data-disc-mention-wf="${esc(m.workflowId)}" title="点击点名追问">@追问</button>` : ''}
                      </span>
                      <span class="collab-disc-msg-meta">${esc(statusTxt ? `${statusTxt} · ` : '')}${esc(timeStr)}</span>
                    </header>
                    <div class="collab-gd-md">${renderSimpleMarkdown(m.text || '')}</div>
                  </article>
                `;
              }).join('')
            : '<div class="collab-disc-empty-stage"><h3>💬 讨论室已就绪</h3><p>右侧可调整各工作流的「仅参谋 / 可执行」身份并挂载共享只读源码，随后直接在下方提问即可同时召唤多方主控展开研讨。</p></div>';
          msgsEl.querySelectorAll('[data-disc-mention-wf]').forEach((btn) => {
            btn.onclick = () => {
              const modeSel = $('#gd-disc-mode', discEl);
              const tSel = $('#gd-disc-target-wf', discEl);
              const inp = $('#gd-disc-input', discEl);
              if (modeSel) {
                modeSel.value = 'mention';
                modeSel.dispatchEvent(new Event('change'));
              }
              if (tSel) tSel.value = btn.dataset.discMentionWf;
              inp?.focus();
            };
          });
          msgsEl.scrollTop = nearBottom || !isSilent ? msgsEl.scrollHeight : prevTop;
        }
      }

      // Sync active right tab
      const activeTab = studio.discussionUi?.activeTab || 'context';
      discEl.querySelectorAll('[data-disc-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.discTab === activeTab));
      const paneCtx = $('#gd-disc-pane-context', discEl);
      const panePlan = $('#gd-disc-pane-plan', discEl);
      if (paneCtx) paneCtx.hidden = activeTab === 'plan';
      if (panePlan) panePlan.hidden = activeTab !== 'plan';

      // 4. Sync right pane: participants & readonly source context
      if (paneCtx) {
        const refWfId = studio.discussionUi.wfId || s.sourceContext?.refWorkflowId || wfs[0]?.id || wfs[0]?.roomId || '';
        studio.discussionUi.wfId = refWfId;
        const mountedFiles = Array.isArray(s.sourceContext?.files) ? s.sourceContext.files : [];
        const mountedSet = new Set(mountedFiles.map((f) => f.relPath));
        const totalChars = mountedFiles.reduce((acc, f) => acc + String(f?.content || '').length, 0);
        const browseEntries = Array.isArray(studio.discussionUi.entries) ? studio.discussionUi.entries : null;
        const ctxSig = [
          parts.map((p) => `${p.workflowId}:${p.enabled ? 1 : 0}:${p.role}:${p.hostOnline ? 1 : 0}`).join(','),
          refWfId,
          String(s.sourceContext?.summary || '').length,
          mountedFiles.map((f) => `${f.relPath}:${String(f.content || '').length}`).join(','),
          studio.discussionUi.dir,
          studio.discussionUi.dirWfId,
          studio.discussionUi.browseLoading ? 1 : 0,
          studio.discussionUi.browseErr || '',
          browseEntries ? browseEntries.map((e) => `${e.relPath}:${(e.isDir || e.type === 'dir') ? 'd' : 'f'}`).join(',') : 'none',
        ].join('|');

        if (paneCtx.dataset.sig !== ctxSig) {
          const prevScroll = paneCtx.scrollTop;
          paneCtx.dataset.sig = ctxSig;
          const partRowsHtml = parts.map((p) => `
            <div class="collab-disc-part-row">
              <label class="collab-disc-part-chk">
                <input type="checkbox" data-disc-part-enable="${esc(p.workflowId)}" ${p.enabled !== false ? 'checked' : ''}>
                <span class="collab-disc-part-name">
                  <b>${esc(p.label)}</b>
                  <small>${esc(p.hostName || '机主')}${p.hostOnline === false ? ' · 离线' : ''}</small>
                </span>
              </label>
              <select class="collab-disc-role-sel" data-disc-part-role="${esc(p.workflowId)}">
                <option value="executor" ${p.role !== 'advisor' ? 'selected' : ''}>🛠️ 参与执行（可接活）</option>
                <option value="advisor" ${p.role === 'advisor' ? 'selected' : ''}>🧠 仅参谋讨论（不接活）</option>
              </select>
            </div>
          `).join('');

          const wfRefOpts = wfs.map((wf) => (
            `<option value="${esc(wf.id || wf.roomId)}" ${(wf.id === refWfId || wf.roomId === refWfId) ? 'selected' : ''}>${esc(wf.label)}（${esc(wf.hostName || '机主')}）</option>`
          )).join('');

          const mountedHtml = mountedFiles.length
            ? mountedFiles.map((f) => `
                <div class="collab-disc-file-chip">
                  <span title="${esc(f.relPath)}">📄 ${esc(f.relPath)} <small>(${Math.max(1, Math.round(String(f.content || '').length / 1024))}KB${f.truncated ? '·截断' : ''})</small></span>
                  <button type="button" class="collab-btn sm danger" data-disc-unmount="${esc(f.relPath)}">✕</button>
                </div>
              `).join('')
            : '<div class="collab-gd-empty">尚未挂载源码文件（AI 默认已可读目录摘要；需要深挖细节时从下方勾选文件挂载）。</div>';

          let browserHtml = '';
          if (studio.discussionUi.browseLoading) {
            browserHtml = '<div class="collab-gd-empty">⏳ 正在只读拉取工作区目录…</div>';
          } else if (studio.discussionUi.browseErr) {
            browserHtml = `<div class="collab-gd-empty" style="color:#dc2626;">⚠️ ${esc(studio.discussionUi.browseErr)}</div>`;
          } else if (browseEntries) {
            const curDir = studio.discussionUi.dir || '';
            const crumbs = curDir ? curDir.split('/').filter(Boolean) : [];
            const crumbHtml = `<div class="collab-disc-crumbs"><button type="button" class="collab-btn sm" data-disc-browse-dir="">🏠 根目录</button>${crumbs.map((seg, i) => {
              const upDir = crumbs.slice(0, i + 1).join('/');
              return `<span>/</span><button type="button" class="collab-btn sm" data-disc-browse-dir="${esc(upDir)}">${esc(seg)}</button>`;
            }).join('')}</div>`;
            const entRows = browseEntries.slice(0, 80).map((ent) => {
              const isDir = Boolean(ent?.isDir || ent?.type === 'dir');
              if (isDir) {
                return `<div class="collab-disc-ent"><span>📁 <b>${esc(ent.name)}</b></span><button type="button" class="collab-btn sm" data-disc-browse-dir="${esc(ent.relPath)}">进入</button></div>`;
              }
              const isMounted = mountedSet.has(ent.relPath);
              return `<div class="collab-disc-ent"><span>📄 ${esc(ent.name)}</span>${isMounted
                ? '<span class="collab-gd-badge">✓ 已挂载</span>'
                : `<button type="button" class="collab-btn sm" data-disc-mount="${esc(ent.relPath)}">+ 挂载</button>`
              }</div>`;
            }).join('');
            browserHtml = `${crumbHtml}<div class="collab-disc-ent-list">${entRows || '<div class="collab-gd-empty">空目录</div>'}</div>`;
          }

          paneCtx.innerHTML = `
            <div class="collab-disc-box">
              <h4>👥 参会主控与分工身份（${enabledParts.length}/${parts.length} 在席）</h4>
              <p class="collab-disc-hint">设为主控「仅参谋讨论」后，该 AI 仅参与研讨出谋划策，派发执行时绝不向其工作流派活。</p>
              <div class="collab-disc-part-list">${partRowsHtml || '<div class="collab-gd-empty">暂无可用工作流</div>'}</div>
            </div>
            <div class="collab-disc-box">
              <h4>📂 共享只读源码上下文（${mountedFiles.length}/12 · ${Math.round(totalChars / 1024)}/96 KB）</h4>
              <div class="collab-disc-ref-row">
                <select id="gd-disc-ref-wf">${wfRefOpts}</select>
                <button type="button" class="collab-btn sm" id="gd-disc-refresh-summary">↻ 摘要</button>
                <button type="button" class="collab-btn sm primary" id="gd-disc-browse-btn">📂 浏览文件</button>
              </div>
              <details class="collab-gd-fold" ${s.sourceContext?.summary ? '' : ''}>
                <summary>📑 参考仓库目录摘要（${s.sourceContext?.summary ? '点击展开/折叠' : '暂无，可点刷新摘要'}）</summary>
                <pre class="collab-disc-summary-pre">${esc(s.sourceContext?.summary || '（暂无摘要）')}</pre>
              </details>
              <div class="collab-disc-mounted-list">${mountedHtml}</div>
              ${browserHtml}
            </div>
          `;
          paneCtx.scrollTop = prevScroll;

          const pushParticipantsUpdate = async () => {
            const nextParts = [];
            paneCtx.querySelectorAll('[data-disc-part-enable]').forEach((chk) => {
              const wfId = chk.dataset.discPartEnable;
              const roleSel = paneCtx.querySelector(`[data-disc-part-role="${CSS.escape(wfId)}"]`);
              const orig = parts.find((p) => p.workflowId === wfId);
              nextParts.push({
                workflowId: wfId,
                roomId: orig?.roomId || '',
                enabled: chk.checked,
                role: roleSel?.value === 'advisor' ? 'advisor' : 'executor',
              });
            });
            try {
              const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ participants: nextParts }),
              });
              if (res?.session) {
                upsertGroupDiscussionInCache(g.id, res.session);
                paintDiscussion(g, res.session, groupApiJson, { isSilent: false });
              }
            } catch (err) {
              showToast('更新参会身份失败：' + err.message, 'error');
            }
          };
          paneCtx.querySelectorAll('[data-disc-part-enable], [data-disc-part-role]').forEach((el) => {
            el.onchange = pushParticipantsUpdate;
          });

          const refSel = $('#gd-disc-ref-wf', paneCtx);
          if (refSel) {
            refSel.onchange = () => {
              studio.discussionUi.wfId = refSel.value;
              studio.discussionUi.dirWfId = '';
              studio.discussionUi.entries = null;
              studio.discussionUi.dir = '';
              studio.discussionUi.browseErr = '';
              const cur = studio.activeGroup?.discussionSessions?.find((x) => x.id === s.id) || s;
              paintDiscussion(g, cur, groupApiJson, { isSilent: true });
            };
          }

          const loadDir = async (dirPath) => {
            const targetWf = $('#gd-disc-ref-wf', paneCtx)?.value || refWfId;
            studio.discussionUi.wfId = targetWf;
            studio.discussionUi.dirWfId = targetWf;
            studio.discussionUi.dir = dirPath;
            studio.discussionUi.browseLoading = true;
            studio.discussionUi.browseErr = '';
            paintDiscussion(g, s, groupApiJson, { isSilent: true });
            try {
              const res = await groupApiJson(
                `/discussion/${encodeURIComponent(s.id)}/context/browse?workflowId=${encodeURIComponent(targetWf)}&dir=${encodeURIComponent(dirPath)}`,
                { method: 'GET' },
              );
              studio.discussionUi.entries = Array.isArray(res?.entries) ? res.entries : [];
              studio.discussionUi.dir = res?.dir ?? dirPath;
            } catch (err) {
              studio.discussionUi.browseErr = err.message;
              studio.discussionUi.entries = null;
            } finally {
              studio.discussionUi.browseLoading = false;
              const cur = studio.activeGroup?.discussionSessions?.find((x) => x.id === s.id) || s;
              paintDiscussion(g, cur, groupApiJson, { isSilent: true });
            }
          };

          $('#gd-disc-browse-btn', paneCtx)?.addEventListener('click', () => loadDir(studio.discussionUi.dir || ''));
          paneCtx.querySelectorAll('[data-disc-browse-dir]').forEach((btn) => {
            btn.onclick = () => loadDir(btn.dataset.discBrowseDir || '');
          });
          $('#gd-disc-refresh-summary', paneCtx)?.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            const targetWf = $('#gd-disc-ref-wf', paneCtx)?.value || refWfId;
            btn.disabled = true;
            try {
              const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/context`, {
                method: 'POST',
                body: JSON.stringify({ action: 'refresh-summary', workflowId: targetWf }),
              });
              if (res?.session) {
                upsertGroupDiscussionInCache(g.id, res.session);
                paintDiscussion(g, res.session, groupApiJson, { isSilent: false });
              }
              showToast('已更新只读目录摘要', 'ok');
            } catch (err) {
              showToast('拉取摘要失败：' + err.message, 'error');
            } finally { if (btn.isConnected) btn.disabled = false; }
          });
          paneCtx.querySelectorAll('[data-disc-mount]').forEach((btn) => {
            btn.onclick = async () => {
              const targetWf = $('#gd-disc-ref-wf', paneCtx)?.value || refWfId;
              btn.disabled = true;
              try {
                const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/context`, {
                  method: 'POST',
                  body: JSON.stringify({ action: 'mount-file', workflowId: targetWf, relPath: btn.dataset.discMount }),
                });
                if (res?.session) {
                  upsertGroupDiscussionInCache(g.id, res.session);
                  paintDiscussion(g, res.session, groupApiJson, { isSilent: false });
                }
                showToast(`已挂载 ${btn.dataset.discMount}`, 'ok');
              } catch (err) {
                showToast('挂载失败：' + err.message, 'error', 4500);
                if (btn.isConnected) btn.disabled = false;
              }
            };
          });
          paneCtx.querySelectorAll('[data-disc-unmount]').forEach((btn) => {
            btn.onclick = async () => {
              try {
                const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/context`, {
                  method: 'POST',
                  body: JSON.stringify({ action: 'unmount-file', relPath: btn.dataset.discUnmount }),
                });
                if (res?.session) {
                  upsertGroupDiscussionInCache(g.id, res.session);
                  paintDiscussion(g, res.session, groupApiJson, { isSilent: false });
                }
              } catch (err) { showToast('移除失败：' + err.message, 'error'); }
            };
          });
        }
      }

      // 5. Sync right pane: synthesized plan & flexible executor dispatch (preserve edits across silent polls!)
      if (panePlan) {
        const focusedInPlan = panePlan.contains(document.activeElement);
        const isDirty = panePlan.dataset.dirty === '1';
        const planData = s.plan || { goal: s.title || '', summary: '', sharedContract: '', tasks: [] };
        const planRev = `${Number(planData.updatedAt) || 0}:${s.status}:${executors.map((e) => e.workflowId).join(',')}:${s.busy ? 1 : 0}`;
        const shouldSkipPlanOverwrite = panePlan.dataset.planRev === planRev
          || (isSilent && (focusedInPlan || isDirty) && !forcePlan);

        if (!shouldSkipPlanOverwrite) {
          panePlan.dataset.planRev = planRev;
          panePlan.dataset.dirty = '0';
          const synthOpts = enabledParts.map((p) => (
            `<option value="${esc(p.workflowId)}" ${executors[0]?.workflowId === p.workflowId ? 'selected' : ''}>由 ${esc(p.label)} 汇总收敛</option>`
          )).join('');
          const tasksArr = Array.isArray(planData.tasks) ? planData.tasks : [];
          const execOptsHtml = (selectedId) => executors.map((e) => (
            `<option value="${esc(e.workflowId)}" ${(e.workflowId === selectedId || e.roomId === selectedId) ? 'selected' : ''}>🛠️ ${esc(e.label)}</option>`
          )).join('');

          const taskRowsHtml = tasksArr.length
            ? tasksArr.map((t, idx) => `
                <div class="collab-disc-task-row" data-task-id="${esc(t.id || `task_${idx + 1}`)}" data-task-reason="${esc(t.reason || '')}">
                  <div class="collab-disc-task-top">
                    <input type="text" data-task-field="title" value="${esc(t.title || '')}" placeholder="子任务名称">
                    <button type="button" class="collab-btn sm danger" data-disc-del-task="${idx}" title="删除任务">🗑️</button>
                  </div>
                  <textarea data-task-field="instruction" rows="2" placeholder="具体执行指令与修改要点">${esc(t.instruction || '')}</textarea>
                  <div class="collab-disc-task-sub">
                    <select data-task-field="assignee">${executors.length ? execOptsHtml(t.assigneeWorkflowId || t.assigneeRoomId) : '<option value="">无可执行工作流</option>'}</select>
                    <input type="text" data-task-field="files" value="${esc(Array.isArray(t.files) ? t.files.join(', ') : (t.files || ''))}" placeholder="涉及文件（可选，逗号分隔）">
                    <input type="text" data-task-field="acceptance" value="${esc(t.acceptance || '')}" placeholder="验收标准（可选）">
                  </div>
                </div>
              `).join('')
            : '<div class="collab-gd-empty">可先点上方「✨ 收敛方案并拟定分工」自动提取，或手动「＋ 添加任务」。</div>';

          panePlan.innerHTML = `
            <div class="collab-disc-box">
              <h4>✨ 收敛讨论结论并生成可执行分工</h4>
              <div class="collab-disc-ref-row">
                <select id="gd-disc-synth-wf">${synthOpts}</select>
                <button type="button" class="collab-btn sm primary" id="gd-disc-synth-btn" ${s.busy ? 'disabled' : ''}>✨ 收敛并拟定分工</button>
              </div>
              ${executors.length === 0 ? '<div class="collab-gd-empty" style="color:#dc2626;">⚠️ 当前所有参会工作流均设为「仅参谋」，请先在「参会与源码」至少把 1 条设为「参与执行」再派发。</div>' : ''}
            </div>
            <form class="collab-disc-box collab-disc-plan-form" id="gd-disc-plan-form">
              <div class="collab-field"><label for="gd-disc-plan-goal">最终工作目标</label><input id="gd-disc-plan-goal" type="text" value="${esc(planData.goal || s.title || '')}"></div>
              <div class="collab-field"><label for="gd-disc-plan-summary">讨论结论摘要</label><textarea id="gd-disc-plan-summary" rows="2">${esc(planData.summary || '')}</textarea></div>
              <div class="collab-field"><label for="gd-disc-plan-contract">共享约束与接口契约</label><textarea id="gd-disc-plan-contract" rows="3">${esc(planData.sharedContract || '')}</textarea></div>
              <div class="collab-disc-tasks-head">
                <b>📋 分工清单（仅派发给「参与执行」工作流）</b>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  ${executors.length >= 1 ? `<button type="button" class="collab-btn sm" id="gd-disc-assign-all">⚡ 全部活交给 ${esc(executors[0].label)}</button>` : ''}
                  <button type="button" class="collab-btn sm" id="gd-disc-add-task">＋ 添加任务</button>
                </div>
              </div>
              <div id="gd-disc-plan-tasks">${taskRowsHtml}</div>
              <div class="collab-disc-plan-actions">
                <button type="button" class="collab-btn sm" id="gd-disc-save-plan">💾 保存调整</button>
                <button type="button" class="collab-btn sm primary" id="gd-disc-dispatch-plan" ${(s.busy || executors.length === 0) ? 'disabled' : ''}>🚀 确认并派发执行</button>
              </div>
            </form>
          `;

          const planForm = $('#gd-disc-plan-form', panePlan);
          planForm?.addEventListener('input', () => { panePlan.dataset.dirty = '1'; });
          planForm?.addEventListener('change', () => { panePlan.dataset.dirty = '1'; });

          $('#gd-disc-synth-btn', panePlan)?.addEventListener('click', async () => {
            const targetWorkflowId = $('#gd-disc-synth-wf', panePlan)?.value || '';
            try {
              panePlan.dataset.dirty = '0';
              const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/synthesize`, {
                method: 'POST',
                body: JSON.stringify({ targetWorkflowId }),
              });
              if (res?.session) {
                upsertGroupDiscussionInCache(g.id, res.session);
                paintDiscussion(g, res.session, groupApiJson, { isSilent: false, forcePlan: true });
              }
            } catch (err) {
              showToast('触发收敛失败：' + err.message, 'error', 4500);
            }
          });

          const reRenderDraftTasks = (draft) => {
            const nextSession = { ...s, plan: { ...planData, ...draft, updatedAt: Date.now() } };
            panePlan.dataset.planRev = '';
            paintDiscussion(g, nextSession, groupApiJson, { isSilent: false, forcePlan: true });
            panePlan.dataset.dirty = '1';
          };

          $('#gd-disc-add-task', panePlan)?.addEventListener('click', () => {
            const draft = readPlanDraftFromDom(panePlan, executors);
            draft.tasks.push({
              id: `task_${draft.tasks.length + 1}`,
              title: '',
              instruction: '',
              files: [],
              assigneeWorkflowId: executors[0]?.workflowId || '',
              assigneeRoomId: executors[0]?.roomId || '',
              assigneeLabel: executors[0]?.label || '',
              acceptance: '',
            });
            reRenderDraftTasks(draft);
          });
          $('#gd-disc-assign-all', panePlan)?.addEventListener('click', () => {
            if (!executors.length) return;
            const mainExec = executors[0];
            const draft = readPlanDraftFromDom(panePlan, executors);
            draft.tasks = draft.tasks.map((t) => ({
              ...t,
              assigneeWorkflowId: mainExec.workflowId,
              assigneeRoomId: mainExec.roomId,
              assigneeLabel: mainExec.label,
            }));
            reRenderDraftTasks(draft);
          });
          panePlan.querySelectorAll('[data-disc-del-task]').forEach((btn) => {
            btn.onclick = () => {
              const delIdx = Number(btn.dataset.discDelTask);
              const draft = readPlanDraftFromDom(panePlan, executors);
              draft.tasks = draft.tasks.filter((_, i) => i !== delIdx);
              reRenderDraftTasks(draft);
            };
          });

          const saveDraft = async () => {
            const draft = readPlanDraftFromDom(panePlan, executors);
            draft.tasks = draft.tasks.filter((t) => t.title || t.instruction);
            const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/plan`, {
              method: 'PATCH',
              body: JSON.stringify(draft),
            });
            panePlan.dataset.dirty = '0';
            if (res?.session) upsertGroupDiscussionInCache(g.id, res.session);
            return res?.session || s;
          };

          $('#gd-disc-save-plan', panePlan)?.addEventListener('click', async () => {
            try {
              const saved = await saveDraft();
              showToast('已保存分工方案', 'ok');
              paintDiscussion(g, saved, groupApiJson, { isSilent: false, forcePlan: true });
            } catch (err) {
              showToast('保存失败：' + err.message, 'error');
            }
          });
          $('#gd-disc-dispatch-plan', panePlan)?.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = '派发中…';
            try {
              if (panePlan.dataset.dirty === '1') await saveDraft();
              const res = await groupApiJson(`/discussion/${encodeURIComponent(s.id)}/dispatch`, {
                method: 'POST',
                body: '{}',
              });
              if (res?.session) {
                upsertGroupDiscussionInCache(g.id, res.session);
                paintDiscussion(g, res.session, groupApiJson, { isSilent: false, forcePlan: true });
              }
              const cnt = Array.isArray(res?.launched) ? res.launched.length : 0;
              showToast(`已成功派发 ${cnt} 条执行工作流！可点右上角按钮直接切到执行房间干活`, 'ok', 5000);
            } catch (err) {
              showToast('派发执行失败：' + err.message, 'error', 4500);
              if (btn.isConnected) {
                btn.disabled = false;
                btn.textContent = '🚀 确认并派发执行';
              }
            }
          });
        }
      }

      // 6. Auto-poll while AI turns / synthesis are busy
      if (studio.discussionPollTimer) {
        clearTimeout(studio.discussionPollTimer);
        studio.discussionPollTimer = 0;
      }
      if (s.busy && studio.open && !document.hidden && studio.viewMode === 'group-discussion' && studio.activeDiscussionId === s.id && studio.activeGroup?.id === g.id) {
        studio.discussionPollTimer = setTimeout(() => {
          studio.discussionPollTimer = 0;
          if (studio.open && !document.hidden && studio.viewMode === 'group-discussion' && studio.activeDiscussionId === s.id && studio.activeGroup?.id === g.id) {
            openGroupDiscussion(g.id, s.id, { silent: true });
          }
        }, 2500);
      }
    };

    try {
      const { g, isRelayGroup } = await resolveGroupAndApi();
      if (seq !== studio.switchSeq) return;
      const groupApiJson = makeGroupApiCaller(g.id, isRelayGroup);
      if (!silent) {
        stopEventStream();
        studio.activeDiscussionId = sessionId;
        setStageViewMode('group-discussion');
        if (!syncSidebarActiveState()) renderRoomsList();
        renderRoomHeader();
        if (window.innerWidth < 760) $('#workspace-collab')?.classList.remove('show-rail', 'show-inspector');
      }
      const sessRes = await groupApiJson(`/discussion/${encodeURIComponent(sessionId)}`, { method: 'GET' });
      if (seq !== studio.switchSeq || (studio.viewMode !== 'group-discussion' && silent)) return;
      const freshSession = sessRes?.session;
      if (!freshSession) throw new Error('议事讨论室不存在或已被清理');
      upsertGroupDiscussionInCache(g.id, freshSession);
      paintDiscussion(g, freshSession, groupApiJson, { isSilent: silent });
    } catch (err) {
      if (!silent && seq === studio.switchSeq) showToast('打开议事讨论室失败：' + err.message, 'error');
    }
  }

  function installAlt2Shortcut() {
    if (window.__agentChatCollabAlt2Bound) return;
    window.__agentChatCollabAlt2Bound = true;
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.code !== 'Digit2' && e.key !== '2') return;
      e.preventDefault();
      e.stopPropagation();
      if (studio.open) {
        closeStudio({ clearWorkspaceFlag: true });
      } else {
        openStudio({ fromShortcut: true });
      }
    }, true);
  }

  async function openComfyRoomBindModal() {
    const r = studio.currentRoom;
    const sec = document.getElementById('workspace-collab');
    if (!r || !sec) return;
    closeNewRoomModal();
    let workflows = [];
    try {
      const res = await apiJson('/api/collab/comfy/workflows');
      workflows = res?.workflows || [];
    } catch { /* ignore offline */ }

    const backdrop = document.createElement('div');
    backdrop.id = 'collab-modal-backdrop';
    backdrop.className = 'collab-modal-backdrop';
    backdrop.innerHTML = `
      <div class="collab-modal" role="dialog" aria-modal="true">
        <div class="collab-modal-head">
          <h3>🎨 ComfyUI 创作工作流联动</h3>
          <button type="button" class="collab-btn sm" id="cm-comfy-close">×</button>
        </div>
        <div class="collab-modal-body">
          <label class="collab-check" style="display:flex;align-items:center;gap:8px;">
            <input type="checkbox" id="cm-comfy-enabled" ${r.comfyStudioEnabled === true ? 'checked' : ''}>
            <span>允许本协作室里的 AI 调用 ComfyUI 创作工具（查显存 / 调工作流 / 挂 LoRA / 出图）</span>
          </label>
          <div class="collab-field">
            <label for="cm-comfy-wf">默认绑定的工作流（选填）</label>
            <select id="cm-comfy-wf">
              <option value="">（不指定，由 AI 列出或新建）</option>
              ${workflows.map((w) => `<option value="${esc(w.id)}" ${w.id === r.comfyWorkflowId ? 'selected' : ''}>${esc(w.name)} (${esc(w.kind || 'image')})</option>`).join('')}
            </select>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="collab-btn sm" id="cm-comfy-open-studio">打开 ComfyUI 创作台 →</button>
          </div>
        </div>
        <div class="collab-modal-foot">
          <button type="button" class="collab-btn" id="cm-comfy-cancel">取消</button>
          <button type="button" class="collab-btn primary" id="cm-comfy-save">保存联动设置</button>
        </div>
      </div>
    `;
    sec.appendChild(backdrop);
    const close = () => backdrop.remove();
    $('#cm-comfy-close', backdrop).onclick = close;
    $('#cm-comfy-cancel', backdrop).onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
    $('#cm-comfy-open-studio', backdrop).onclick = () => {
      const wfId = $('#cm-comfy-wf', backdrop)?.value || r.comfyWorkflowId || '';
      close();
      window.AgentChatComfyStudio?.openWorkflow?.(wfId);
    };
    $('#cm-comfy-save', backdrop).onclick = async () => {
      try {
        const nextEnabled = Boolean($('#cm-comfy-enabled', backdrop)?.checked);
        const nextWfId = String($('#cm-comfy-wf', backdrop)?.value || '');
        const res = await apiJson(`/api/collab/rooms/${encodeURIComponent(r.id)}`, {
          method: 'PUT',
          body: JSON.stringify({ comfyStudioEnabled: nextEnabled, comfyWorkflowId: nextWfId }),
        });
        if (res?.room) studio.currentRoom = { ...res.room, isRemote: false };
        renderRoomsList();
        renderRoomHeader();
        syncRoomChannelUi();
        if (isCreativeRoom(studio.currentRoom)) setActiveTab('comfy');
        else if (studio.activeTab === 'comfy') setActiveTab('deliverable');
        renderInspectorBody();
        if (studio.currentRoom?.id) window.AgentChatComfyStudio?.refreshCollabPanel?.(studio.currentRoom.id);
        close();
        showToast(nextEnabled ? '已为当前协作室开启 ComfyUI 创作联动与专属创作面板' : '已关闭当前协作室 ComfyUI 创作工具', 'ok');
      } catch (err) {
        showToast('保存失败：' + err.message, 'error');
      }
    };
  }

  window.AgentChatCollab = {
    open: openStudio,
    openRoom: (roomId) => openStudio({ roomId }),
    close: closeStudio,
    prewarm: prewarmStudio,
    isOpen: () => Boolean(studio.open),
  };

  window.__collabSyncTest = {
    roomRenderFingerprint,
    mergeGroupRecords,
    extractReadableDigest,
    summarizeContractForHuman,
    isCoCommanderView,
    isRemoteOwnerView,
    isLocalOwnerView,
    isCoCommanderPaused,
    getEffectiveViewerPermission,
    canViewerReadWorkspace,
    canViewerUploadWorkspace,
  };

  /* v8 第 4 步（12-06 · Claude）：协作室里的 Emoji → 线条图标
   * 副指挥：界面 + 模型回复里的 Emoji 塑料感重。只在「显示层」换：源码字符串、发给模型的提示词、
   * 消息原文、复制出去的内容一律不动；<pre>/<code>/输入框不碰。图标与对照表在 icons.js（v1.1）。
   * 对照表外的 Emoji 不硬换（怕丢意思），只去色压暗。 */
  const EMO_SCOPE = '#workspace-collab, .collab-memory-backdrop, .collab-file-modal, .collab-img-lightbox, .collab-toast';
  const EMO_SKIP = 'pre, code, textarea, input, script, style, svg, [contenteditable], .lx-emo';
  const EMO_RE = /[0-9#*]\uFE0F?\u20E3|\u{1F51F}|(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}])(?:\uFE0F|\u20E3|[\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic}\uFE0F?)*/gu;
  const EMO_TONE = { 'check-circle': 'ok', check: 'ok', 'x-circle': 'bad', x: 'bad', ban: 'bad', stop: 'bad', 'alert-triangle': 'warn' };
  // 圆点 Emoji：换成纯色小圆点（语义色），不画图标
  const EMO_DOT = { '\u{1F534}': 'bad', '\u{1F7E2}': 'ok', '\u{1F7E1}': 'warn', '\u{1F7E0}': 'warn', '\u{1F535}': 'info', '\u{26AA}': 'off', '\u{26AB}': 'off', '\u{1F7E3}': 'info' };

  function emojiIconName(seq) {
    const map = window.AgentChatIcons?.emoji;
    if (!map) return '';
    if (map[seq]) return map[seq];
    const base = seq.replace(/[\uFE0F\u20E3\u{1F3FB}-\u{1F3FF}]/gu, '');
    if (map[base]) return map[base];
    const cp = base.codePointAt(0);
    if (cp >= 0x1F550 && cp <= 0x1F567) return 'clock'; // 各种钟面
    return '';
  }

  function emojiToNodes(text) {
    EMO_RE.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let changed = false;
    let m;
    while ((m = EMO_RE.exec(text))) {
      const seq = m[0];
      const base = seq.replace(/\uFE0F/g, '');
      const name = emojiIconName(seq);
      const dot = EMO_DOT[base];
      // 数字键帽 1\uFE0F\u20E3 / \u{1F51F}：换成等宽小方块数字
      const key = /\u20E3$/.test(seq) ? seq[0] : (seq === '\u{1F51F}' ? '10' : '');
      // ©®™‼ 箭头等默认按文字显示的字符：对照表里没有就原样留着
      if (!name && !dot && !key && base.codePointAt(0) < 0x2300 && !seq.includes('\uFE0F')) continue;
      if (m.index > last) frag.append(text.slice(last, m.index));
      const span = document.createElement('span');
      span.className = 'lx-emo';
      span.dataset.emo = seq;
      if (dot || name || key) {
        if (key) {
          span.classList.add('is-key');
          span.dataset.k = key;
        } else if (dot) {
          span.classList.add('is-dot');
          span.dataset.tone = dot;
        } else {
          span.dataset.i = name;
          if (EMO_TONE[name]) span.dataset.tone = EMO_TONE[name];
          span.innerHTML = window.AgentChatIcons.svg(name, { size: 16 });
        }
        // 原字符藏在隐形文字里：textContent / 复制 / 读屏都和改前一致，业务代码读按钮文字不受影响
        const t = document.createElement('span');
        t.className = 'lx-emo-t';
        t.textContent = seq;
        span.append(t);
      } else {
        span.classList.add('is-raw');
        span.textContent = seq;
      }
      frag.append(span);
      last = m.index + seq.length;
      changed = true;
    }
    if (!changed) return null;
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function iconizeEmoji(root) {
    if (!root || !window.AgentChatIcons) return;
    if (root.nodeType === 3) {
      const p = root.parentElement;
      if (!p || p.closest(EMO_SKIP) || !p.closest(EMO_SCOPE)) return;
      EMO_RE.lastIndex = 0;
      if (!EMO_RE.test(root.data)) return; // 先判有没有，否则改写本身又触发观察器，死循环
      if (p.tagName === 'OPTION') {
        // <option> 里放不了 SVG：只把对照表里有的 Emoji 去掉；没变就不写，避免自触发
        const next = root.data.replace(EMO_RE, (s) => (emojiIconName(s) ? '' : s)).replace(/^\s+/, '');
        if (next !== root.data) root.data = next;
        return;
      }
      const frag = emojiToNodes(root.data);
      if (frag) root.replaceWith(frag);
      return;
    }
    if (root.nodeType !== 1 || root.closest(EMO_SKIP)) return;
    if (!root.closest(EMO_SCOPE) && !root.querySelector(EMO_SCOPE)) return;
    EMO_RE.lastIndex = 0;
    if (!EMO_RE.test(root.textContent || '')) return;
    // 已换过的 .lx-emo、代码块、输入框整棵跳过
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeType === 1
        ? (n.matches(EMO_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP)
        : NodeFilter.FILTER_ACCEPT),
    });
    const hits = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      EMO_RE.lastIndex = 0;
      if (EMO_RE.test(n.data)) hits.push(n);
    }
    hits.forEach(iconizeEmoji);
  }

  function installEmojiIcons(tries = 0) {
    if (window.__collabEmojiIcons) return;
    if (!window.AgentChatIcons) {
      // icons.js 由 ui-airy.js 异步加载；最多等 ~10s，等不到就保留原样
      if (tries < 40) setTimeout(() => installEmojiIcons(tries + 1), 250);
      return;
    }
    window.__collabEmojiIcons = true;
    const emoPending = new Set();
    let emoRaf = 0;
    let emoBusy = false;
    const flushEmoQueue = () => {
      emoRaf = 0;
      if (!emoPending.size) return;
      emoBusy = true;
      try {
        const batch = [...emoPending];
        emoPending.clear();
        for (const n of batch) {
          if (n && n.isConnected) iconizeEmoji(n);
        }
      } finally {
        emoBusy = false;
      }
    };
    new MutationObserver((records) => {
      if (emoBusy) return;
      for (const r of records) {
        if (r.type === 'characterData') {
          if (r.target?.parentElement?.closest?.(EMO_SCOPE)) emoPending.add(r.target);
        } else {
          const targetEl = r.target && r.target.nodeType === 1 ? r.target : r.target?.parentElement;
          const insideScope = Boolean(targetEl && targetEl.closest(EMO_SCOPE));
          for (const n of r.addedNodes) {
            if (!n || (n.nodeType !== 1 && n.nodeType !== 3)) continue;
            if (insideScope) {
              emoPending.add(n);
            } else if (n.nodeType === 1 && (n.matches?.(EMO_SCOPE) || n.querySelector?.(EMO_SCOPE))) {
              emoPending.add(n);
            }
          }
        }
      }
      if (emoPending.size && !emoRaf) {
        emoRaf = requestAnimationFrame(flushEmoQueue);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    document.querySelectorAll(EMO_SCOPE).forEach(iconizeEmoji);
  }

  // Local knowledge, tools and automations may carry private text. Do not
  // retry a failed POST on another engine or follow an HTTP redirect.
  async function privateLocalApi(route, options = {}, retryAuth = true) {
    if (!/^\/api\/collab\/comfy\/(?:kb|mcp|automation|compute|characters|model-vault|env-doctor)\/[\w/-]+$/.test(route) || route.includes('..')) throw new Error('本机请求路径无效');
    const isReadMethod = !options.method || String(options.method).toUpperCase() === 'GET';
    await ensureDesktopCollabBridge({ force: !retryAuth });
    const isLoopbackBase = (base) => {
      try {
        const u = new URL(base || location.origin);
        return ['http:', 'https:'].includes(u.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
          && !u.username && !u.password && u.pathname === '/' && !u.hash && !u.search;
      } catch { return false; }
    };
    // 优先直用桌面壳桥接（127.0.0.1:3323 / 3320），绝不被 studio.activeEngine 远程中继覆盖
    const pickLocalTarget = () => {
      if (studio.desktopBridge?.baseUrl && studio.desktopBridge?.token && isLoopbackBase(studio.desktopBridge.baseUrl)) {
        return { base: studio.desktopBridge.baseUrl, isLocalBridge: false, isDesktopCollab: true, bridgeToken: studio.desktopBridge.token };
      }
      return baseCandidates().find((row) => isLoopbackBase(row.base));
    };
    let target = pickLocalTarget();
    if (!target && retryAuth && typeof window.AgentChatDesktop?.collabBridge === 'function') {
      await ensureDesktopCollabBridge({ force: true });
      target = pickLocalTarget();
    }
    if (!target) throw new Error('请连接本机 Agent Chat 引擎');
    const auth = target.isDesktopCollab && target.bridgeToken ? { authorization: 'Bearer ' + target.bridgeToken } : authHeaderFor(target.isLocalBridge);
    const reqMethod = String(options.method || 'GET').toUpperCase();
    const reqHeaders = reqMethod === 'GET' || reqMethod === 'HEAD' ? { ...auth } : { ...auth, 'Content-Type': 'application/json' };
    const baseFetchOpts = {
      method: reqMethod,
      body: options.body,
      headers: reqHeaders,
      credentials: target.base ? 'omit' : 'same-origin',
      signal: options.signal || AbortSignal.timeout(150000),
      redirect: 'error',
      cache: 'no-store',
    };
    const url = (target.base || '').replace(/\/+$/, '') + route;
    let res;
    let lastNetErr = null;
    const attempts = target.base
      ? [{ ...baseFetchOpts, targetAddressSpace: 'loopback' }, baseFetchOpts]
      : [baseFetchOpts];
    for (const attemptOpts of attempts) {
      try {
        res = await fetch(url, attemptOpts);
        lastNetErr = null;
        break;
      } catch (netErr) {
        lastNetErr = netErr;
        if (netErr?.name === 'AbortError' || netErr?.name === 'TimeoutError') break;
      }
    }
    if (lastNetErr) {
      if (target.isDesktopCollab) {
        studio.desktopBridge = undefined;
        if (studio.activeEngine?.isDesktopCollab) studio.activeEngine = null;
        if (retryAuth && isReadMethod) return privateLocalApi(route, options, false);
      }
      throw new Error(`本机引擎连接失败 (${target.base || location.origin}): ${lastNetErr?.message || lastNetErr}`);
    }
    if ((res.status === 401 || res.status === 403) && retryAuth && target.isDesktopCollab) {
      studio.desktopBridge = undefined;
      if (studio.activeEngine?.isDesktopCollab) studio.activeEngine = null;
      return privateLocalApi(route, options, false);
    }
    if (typeof options.onStream === 'function' && res.ok && String(res.headers.get('content-type') || '').includes('text/event-stream') && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder('utf-8');
      let buf = '', finalResult = null, streamErr = null;
      const processLines = (lines) => {
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          let ev;
          try { ev = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
          if (ev?.type === 'delta' && typeof ev.delta === 'string') {
            try { options.onStream(ev.delta); } catch {}
          } else if (ev?.type === 'done') {
            finalResult = ev.result;
          } else if (ev?.type === 'error') {
            streamErr = Object.assign(new Error(ev.error || '流式生成失败'), { status: ev.status || 400 });
          }
        }
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || '';
          processLines(lines);
        }
        buf += dec.decode();
        if (buf.trim()) processLines(buf.split(/\r?\n/));
      } finally {
        reader.cancel().catch(() => {});
      }
      if (streamErr) throw streamErr;
      if (!finalResult || (finalResult.ok === false && !finalResult.run)) throw new Error(finalResult?.error || '本机流式请求未返回结果');
      return finalResult;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || (data.ok === false && !data.run)) throw new Error(data?.error || '本机请求失败 ' + res.status);
    return data;
  }
  window.AgentChatCollabBridge = { apiJson, collabFetch, ensureDesktopCollabBridge, privateLocalApi };

  function ensureComfyStudioAssets() {
    try {
      if (!document.head) return;
      if (!document.querySelector('link[href*="comfy-studio.css"]')) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        // Legacy shells without index tags must revalidate instead of pinning an old hash.
        link.href = '/comfy-studio.css';
        document.head.appendChild(link);
      }
      if (!window.__agentChatComfyStudioLoaded && !document.querySelector('script[src*="comfy-studio.js"],script[src*="comfy-studio.min.js"]')) {
        const script = document.createElement('script');
        script.src = '/comfy-studio.min.js';
        script.defer = true;
        document.head.appendChild(script);
      }
    } catch { /* ignore */ }
  }

  function boot() {
    if (!window.AgentChatComfyStudio?.lazy) ensureComfyStudioAssets();
    installAlt2Shortcut();
    installEmojiIcons();
    ensureNavAndSection();
    renderCollabDoneBadge();
    if (!studio.mounted) {
      const obs = new MutationObserver(() => {
        if (ensureNavAndSection()) {
          obs.disconnect();
          renderCollabDoneBadge();
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
    if (!window.__agentChatCollabScheduleTicker) {
      window.__agentChatCollabScheduleTicker = setInterval(() => {
        if (!studio.open || document.hidden || !studio.currentRoom) return;
        const hasSchedule = (studio.currentRoom.members || []).some((m) => Array.isArray(m?.modelSchedule) && m.modelSchedule.length > 0);
        if (!hasSchedule) return;
        renderRosterBar();
        const body = $('#collab-inspector-body');
        if (body) {
          body.querySelectorAll('.collab-member-card').forEach((card) => {
            if (typeof card.__refreshScheduleDisplay === 'function') card.__refreshScheduleDisplay();
          });
        }
      }, 30000);
    }
    setTimeout(async () => {
      try {
        if (!readLocalBinding() && !localStorage.getItem('agent-chat-token')) return;
        const r = await apiJson('/api/collab/rooms');
        for (const item of (r.rooms || [])) {
          if (item.running) trackRunningRoom(item.id, item.name, item.deliverable?.version || 0);
        }
      } catch { /* ignore unauthenticated boot */ }
    }, 1800);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
